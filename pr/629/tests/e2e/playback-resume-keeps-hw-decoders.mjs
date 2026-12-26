/**
 * playback-resume-keeps-hw-decoders.mjs — playback keeps its video decoders
 * when it resumes after paused stepping, not only on the first play
 * (loading/video.js `stepDecoderBudget`, `claimPlaybackDecoders`).
 *
 * Chrome lends ~24 hardware decoders per browser (VA-API); the rest decode in
 * software. Paused, Chrome suspends a `<video>` after a while, freeing its
 * decoder, and the next Play takes one again; on a busy machine the slots of the
 * stepping decoders the claim had just closed were not free yet, and the
 * `<video>`s were refused and played in software. So LUC3D plans with 16 slots
 * (`HW_DECODER_SLOTS`, what kept every `<video>` on hardware there): stepping
 * holds at most 16 minus one per loaded `<video>` decoders (8 at 8 cameras),
 * Play waits until at most that many closed in the last 500 ms, and the claim
 * lasts until each `<video>` has played on.
 * Hardware cannot be asked for in CI, so this checks LUC3D's half: how many
 * WebCodecs decoders it holds, and when.
 *
 * Eight cameras of a generated 60 fps H.264 video (P-frames, a keyframe every
 * 300 frames). A page wrapper of `VideoDecoder` counts the open WebCodecs
 * decoders and, in section 2, hands out decoded frames no faster than one per
 * 2 ms per decoder, as on a busy machine (so back-step chunks and prefetches
 * overlap, as they did there). Asserted:
 *  1. The budget is 8 with 8 cameras loaded; none when fewer slots are left
 *     than `<video>`s (as past 8 cameras).
 *  2. Four cycles of: jump, step forward, play 1 s, pause, 3 steps forward,
 *     30 back-steps back to back (a held key: the idle step streams, back-step
 *     chunks and prefetches; up to 24 open at once without the budget), Play
 *     again. At every seek / play() of a resume, at most 8 slots still taken (open + closed in the last 500 ms, as Chrome frees a
 *     closed decoder's slot late: `stepDecodersFreed`); at every seek / play() of each
 *     resume none is open, and none opens until every `<video>` has played on;
 *     playback advances; the frames the held back-steps land on are the frames
 *     decoded on their own.
 *  3. Decoding at full speed, with the default 16 slots (budget 8) and with
 *     Chrome's full 24 (`LUCID_HW_DECODER_SLOTS` = 24: budget 16): never more
 *     open than the budget, and jumps, steps forward and held back-steps land on
 *     the right frames. (In section 2, with decoding slowed, a decoder that
 *     waited STEP_BUDGET_WAIT_MS opens anyway, so the peak there is only shown.)
 *  4. Stepping decoders that fail (as Chrome fails an HEVC decoder it refuses:
 *     Linux has no software HEVC decoder) give their budget slot back at once:
 *     12 fail, more than the budget; steps don't wait out STEP_BUDGET_WAIT_MS,
 *     nothing stays counted once idle, frames right. (Before: each failed
 *     decoder kept its slot, and HEVC forward steps took ~2 s on an AMD
 *     Radeon 8060S with 6 users.)
 *  Chrome's own media log (DevTools Media domain): no player may report
 *  "too many decoders".
 *
 * Needs ffmpeg (libx264); skipped with a note if absent.
 * Run: node tests/e2e/playback-resume-keeps-hw-decoders.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-hwres-'));
const vid = path.join(tmp, 'cam.mp4');
const ff = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x256:rate=60',
    '-frames:v', '1800', '-c:v', 'libx264', '-bf', '0', '-g', '300', '-keyint_min', '300', '-sc_threshold', '0',
    '-pix_fmt', 'yuv420p', vid]);
if (ff.status !== 0 || !fs.existsSync(vid)) {
    console.log('SKIP — ffmpeg with libx264 is not installed');
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
}

const server = await startServer(repoRoot);
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };
const CAMS = ['cam0', 'cam1', 'cam2', 'cam3', 'cam4', 'cam5', 'cam6', 'cam7'];

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.on('pageerror', e => { if (!/reading 'error'/.test(String(e))) { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; } });

    const cdp = await page.context().newCDPSession(page);
    const players = new Map();
    const P = (id) => { if (!players.has(id)) players.set(id, { props: {}, errors: [] }); return players.get(id); };
    cdp.on('Media.playerPropertiesChanged', e => { const p = P(e.playerId); for (const q of e.properties) p.props[q.name] = q.value; });
    cdp.on('Media.playerErrorsRaised', e => { const p = P(e.playerId); for (const v of e.errors) p.errors.push(JSON.stringify(v)); });
    await cdp.send('Media.enable').catch(() => {});

    // Open WebCodecs decoders (and the most at once), and every moment a <video> takes a decoder.
    await page.addInitScript(() => {
        const W = window.VideoDecoder;
        const open = new Set(), taking = new Map();
        const H = window.__hw = { open, taking, max: 0, made: 0, madeWhileTaking: 0, openAtTake: [], closes: [], failNext: 0, failed: 0 };
        // `H.slowMs`: hand out at most one decoded frame per slowMs per decoder, as a busy
        // machine does (6 users on one GPU). Then a back-step chunk and the prefetch
        // behind it decode at the same time, as they did there; this tiny clip
        // otherwise decodes too fast for them ever to overlap.
        class Counted extends W {
            constructor(init) {
                const box = { gen: 0 };
                let q = Promise.resolve();
                const output = (f) => {
                    if (!H.slowMs) return init.output(f);
                    // a frame held back here when reset() is called is dropped, as Chrome drops
                    // every output from before a reset (LUC3D reuses stepping decoders through reset)
                    const gen = box.gen;
                    q = q.then(() => new Promise(r => setTimeout(r, gen === box.gen ? H.slowMs : 0)))
                        .then(() => { if (box.closed || gen !== box.gen) f.close(); else init.output(f); });
                };
                super({ output, error: (e) => { open.delete(box.d); init.error(e); } });
                box.d = this; box.q = () => q; box.init = init; open.add(this); H.made++;
                this._box = box;
                if (open.size > H.max) H.max = open.size;
                if (taking.size) H.madeWhileTaking++;
            }
            // `H.failNext`: the next decoders configured fail as Chrome fails one it refuses with no
            // software fallback (HEVC on Linux): configure() returns, then the error callback, and the
            // decoder is closed. Nothing calls close() on it.
            configure(c) {
                if (H.failNext > 0) {
                    H.failNext--; H.failed++;
                    const box = this._box;
                    setTimeout(() => {
                        try { W.prototype.close.call(this); } catch (e) { /* already closed */ }
                        open.delete(this); box.closed = true;
                        box.init.error(new DOMException('Decoder failed (simulated: no hardware slot)', 'NotSupportedError'));
                    }, 0);
                    return;
                }
                return super.configure(c);
            }
            flush() { return super.flush().then(() => this._box.q()); }
            reset() { this._box.gen++; return super.reset(); }
            close() { if (!this._box.closed && open.has(this)) H.closes.push(performance.now()); this._box.closed = true; open.delete(this); return super.close(); }
        }
        Counted.isConfigSupported = W.isConfigSupported.bind(W);
        window.VideoDecoder = Counted;
        const take = (el, what, done) => {
            // slots still taken: open decoders, and those closed in the last 500 ms (DECODER_FREE_MS)
            const now = performance.now();
            H.openAtTake.push({ what, t: now, open: open.size, taken: open.size + H.closes.filter(t => t > now - 500).length });
            taking.set(el, what);
            done(() => { if (taking.get(el) === what) taking.delete(el); });
        };
        const once = (el, evs) => (end) => { for (const ev of evs) el.addEventListener(ev, end, { once: true, capture: true }); };
        // a play() takes a decoder until its media time has moved on (as the claim: `playedOn`)
        const playedOn = (el) => (end) => {
            const t = el.currentTime;
            const tu = () => { if (el.currentTime !== t) { el.removeEventListener('timeupdate', tu, true); end(); } };
            el.addEventListener('timeupdate', tu, true);
            once(el, ['pause', 'error'])(end);
        };
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () { take(this, 'play', playedOn(this)); return play.apply(this, arguments); };
        const ct = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
        Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { configurable: true, get: ct.get,
            set(v) { take(this, 'seek', once(this, ['seeked', 'error'])); ct.set.call(this, v); } });
        const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
        Object.defineProperty(HTMLMediaElement.prototype, 'src', { configurable: true, get: src.get,
            set(v) { if (v) take(this, 'load', once(this, ['canplay', 'error'])); src.set.call(this, v); } });
        H.reset = () => { H.max = open.size; H.made = 0; H.madeWhileTaking = 0; H.openAtTake.length = 0; };
    });

    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO && window.SleapIO.MediaBunnyVideoBackend, null, { timeout: 30000 });
    await page.evaluate(() => { const i = document.createElement('input'); i.type = 'file'; i.id = '__vid'; document.body.appendChild(i); });
    await page.setInputFiles('#__vid', vid);

    // ---- 1. load 8 cameras; the budget
    const r1 = await page.evaluate(async (CAMS) => {
        const loader = await import('./loading/session-loader.js');
        const V = await import('./loading/video.js');
        const blob = document.getElementById('__vid').files[0];
        const files = CAMS.map(cn => { const f = new File([blob], 'video.mp4', { type: 'video/mp4' }); Object.defineProperty(f, 'webkitRelativePath', { value: `S/${cn}/video.mp4` }); return f; });
        await loader.handleLoadSessionFolderPerCamera(files, false);
        await new Promise(r => setTimeout(r, 500));
        const st = window.__lucid.state;
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const raf = () => new Promise(r => requestAnimationFrame(r));
        const vc = () => window.__lucid.videoController;
        const T = window.__t = {
            sleep, vc, V,
            decs: () => st.views.filter(v => v.decoder).map(v => v.decoder),
            step: async (f) => { await vc().seekToFrame(f); },
            // a held key: the next step is asked for as soon as the last one is drawn
            // every <video> playing and past its claim (played on), 8 s at most; then 0.5 s more
            playing: async () => {
                for (let i = 0; i < 400 && (T.decs().some(d => d._videoEl.paused) || V.playbackClaimOpen()); i++) await sleep(20);
                await sleep(500);
            },
            heldBack: async (n) => {
                const t0 = performance.now(), landed = [];
                for (let i = 0; i < n; i++) {
                    const target = st.currentFrame - 1; vc().scrubToFrame(target);
                    while (!(st.currentFrame === target && !vc()._isSeeking)) await raf();
                    landed.push(target);
                }
                return { ms: performance.now() - t0, landed };
            },
            px: (bm) => { const c = new OffscreenCanvas(bm.width, bm.height), x = c.getContext('2d'); x.drawImage(bm, 0, 0); return Array.from(x.getImageData(0, 0, bm.width, bm.height).data.subarray(0, 4096)); },
        };
        // fewer slots left than <video>s (as past 8 cameras at 16): no cap
        window.LUCID_HW_DECODER_SLOTS = 14;
        const uncapped = V.stepDecoderBudget();
        window.LUCID_HW_DECODER_SLOTS = undefined;
        return { views: T.decs().filter(d => d._mbBackend).length, budget: V.stepDecoderBudget(), slots: V.HW_DECODER_SLOTS, uncapped };
    }, CAMS);
    console.log('\n• 8 cameras loaded');
    check(r1.views === 8, `8 views with the frame-accurate (mediabunny) decoder (${r1.views})`);
    check(r1.slots === 16 && r1.budget === 8, `stepping budget: ${r1.budget} of ${r1.slots} (one slot per <video> left)`);
    check(r1.uncapped === Infinity, `no cap when fewer slots are left than <video>s (14 slots, 8 <video>s: ${r1.uncapped})`);

    // ---- 2. resume after stepping, four cycles
    const cycles = [];
    for (let c = 0; c < 4; c++) {
        cycles.push(await page.evaluate(async (c) => {
            const T = window.__t, H = window.__hw, vc = T.vc(), st = window.__lucid.state;
            H.reset();
            H.slowMs = 2;
            const start = 700 + 250 * c;
            await T.step(start);                       // a jump
            for (let i = 1; i <= 5; i++) await T.step(start + i);
            await T.sleep(400);                        // the jump's warm-up prefetch
            // resume #1: play 1 s, pause, a held back-step run right away
            H.openAtTake.length = 0; H.madeWhileTaking = 0;
            vc.startPlayback();
            await T.playing();
            const takes1 = H.openAtTake.filter(x => x.what !== 'load').map(x => x.open), made1 = H.madeWhileTaking;
            const taken1 = Math.max(...H.openAtTake.filter(x => x.what !== 'load').map(x => x.taken));
            const f0 = st.currentFrame;
            vc.stopPlayback();
            await T.sleep(300);
            // three steps forward (a step stream per camera, left idle), then a held back-step run:
            // stream + back-step chunk + prefetch, 3 per camera without the budget
            const p0 = st.currentFrame;
            for (let i = 1; i <= 3; i++) await T.step(p0 + i);
            const held = await T.heldBack(30);
            const stepsMax = H.max;
            const openBeforePlay = H.open.size;
            // resume #2: Play right after the held back-steps, with streams and prefetches open
            // and decoders just closed by the run (the claim closes the rest)
            H.openAtTake.length = 0; H.madeWhileTaking = 0;
            const tPlay = performance.now();
            vc.startPlayback();
            await T.playing();
            const takes2 = H.openAtTake.filter(x => x.what !== 'load').map(x => x.open), made2 = H.madeWhileTaking;
            const taken2 = Math.max(...H.openAtTake.filter(x => x.what !== 'load').map(x => x.taken));
            const closedBefore = H.closes.filter(t => t > tPlay - 500 && t <= tPlay).length;
            const seekDelay = Math.min(...H.openAtTake.filter(x => x.what === 'seek').map(x => x.t)) - tPlay;
            const playing = T.decs().every(d => !d._videoEl.paused);
            const a0 = st.currentFrame; await T.sleep(400); const advanced = st.currentFrame - a0;
            vc.stopPlayback();
            H.slowMs = 0;
            await T.vc().seekToFrame(st.currentFrame);
            const landed = held.landed[held.landed.length - 1];
            const bms = await Promise.all([T.decs()[0].getFrame(landed), T.decs()[7].getFrame(landed)]);
            return { c, f0, heldMs: held.ms, stepsMax, max: H.max, openBeforePlay, takes1, made1, taken1, takes2, made2, taken2, closedBefore, seekDelay, playing, advanced, landed, shown: bms.map(T.px) };
        }, c));
    }
    const refs = await page.evaluate(async (frames) => {
        const T = window.__t;
        const d = new T.V.OnDemandVideoDecoder({ cacheSize: 60 });
        await d.init(new File([document.getElementById('__vid').files[0]], 'ref.mp4', { type: 'video/mp4' }));
        const out = [];
        for (const f of frames) out.push(T.px(await d.getFrame(f)));
        d.close();
        return out;
    }, cycles.map(r => r.landed));
    const same = (a, b) => a.length === b.length && a.every((v, j) => v === b[j]);
    console.log('\n• play / pause / held back-steps / play, 4 cycles');
    for (const [i, r] of cycles.entries()) {
        const n = i + 1;
        // decoding slowed, a request waits for a slot STEP_BUDGET_WAIT_MS at most, then opens anyway: the peak is
        // shown, not asserted (section 3 asserts the budget at full speed); what must hold is the check below, at Play
        console.log(`    cycle ${n}: at most ${r.max} WebCodecs decoders open at once (budget 8; ${r.stepsMax} during the held back-steps)`);
        check(r.takes1.length >= 16 && r.takes1.every(x => x === 0) && r.made1 === 0,
            `cycle ${n}: Play after stepping forward: none open at any seek / play() (${JSON.stringify(r.takes1)}), none opened until each <video> played on (${r.made1})`);
        check(r.openBeforePlay >= 1 && r.takes2.length >= 16 && r.takes2.every(x => x === 0) && r.made2 === 0,
            `cycle ${n}: Play after held back-steps (${r.openBeforePlay} open before): none open at any seek / play() (${JSON.stringify(r.takes2)}), none opened until each <video> played on (${r.made2})`);
        check(r.taken1 <= 8 && r.taken2 <= 8,
            `cycle ${n}: at every seek / play() of a resume, at most 8 slots still taken by stepping (open + closed in the last 500 ms): ${r.taken1}, ${r.taken2} (${r.closedBefore} closed in the 500 ms before the second Play; its seeks started ${r.seekDelay.toFixed(0)} ms after it)`);
        check(r.playing && r.advanced > 5, `cycle ${n}: all 8 <video>s play, the frame advances (+${r.advanced} in 0.4 s)`);
        check(r.heldMs < 15000, `cycle ${n}: 30 held back-steps in ${r.heldMs.toFixed(0)} ms`);
        check(same(r.shown[0], refs[i]) && same(r.shown[1], refs[i]), `cycle ${n}: the held back-steps' last frame (${r.landed}) is the frame decoded on its own`);
    }

    // ---- 3. decoding at full speed: the budget holds, frames right (default 16 slots, then Chrome's 24)
    for (const slots of [undefined, 24]) {
        const r3 = await page.evaluate(async (slots) => {
            const T = window.__t, H = window.__hw, V = T.V, st = window.__lucid.state;
            window.LUCID_HW_DECODER_SLOTS = slots;
            const budget = V.stepDecoderBudget();
            T.decs().forEach(d => d.releaseFrames());
            await T.sleep(100);
            H.reset();
            await T.step(1500);
            for (let i = 1; i <= 4; i++) await T.step(1500 + i);
            await T.sleep(400);                    // the jump's warm-up prefetch
            const held = await T.heldBack(30);
            await T.step(400);
            await T.step(401);
            const landed = held.landed[held.landed.length - 1];
            const bm = await T.decs()[3].getFrame(landed);
            const shown = T.px(bm);
            const fwd = T.px(await T.decs()[5].getFrame(401));
            window.LUCID_HW_DECODER_SLOTS = undefined;
            return { budget, max: H.max, heldMs: held.ms, landed, shown, fwd, frame: st.currentFrame };
        }, slots);
        const refs3 = await page.evaluate(async (frames) => {
            const T = window.__t;
            const d = new T.V.OnDemandVideoDecoder({ cacheSize: 60 });
            await d.init(new File([document.getElementById('__vid').files[0]], 'ref.mp4', { type: 'video/mp4' }));
            const out = [];
            for (const f of frames) out.push(T.px(await d.getFrame(f)));
            d.close();
            return out;
        }, [r3.landed, 401]);
        const want = slots === 24 ? 16 : 8;
        console.log(`\n• decoding at full speed, ${slots || 16} slots`);
        check(r3.budget === want, `budget ${r3.budget}`);
        check(r3.max <= want, `at most ${r3.max} WebCodecs decoders open at once`);
        check(r3.heldMs < 20000 && same(r3.shown, refs3[0]), `30 held back-steps in ${r3.heldMs.toFixed(0)} ms; the last frame (${r3.landed}) is right`);
        check(r3.frame === 401 && same(r3.fwd, refs3[1]), 'a jump and a step forward land on the right frame');
    }

    // ---- 4. decoders that fail (as Chrome refuses an HEVC decoder it has no hardware slot for) give
    // their slot back: 12 fail, more than the budget (8); then stepping must not wait for slots
    const r4 = await page.evaluate(async () => {
        const T = window.__t, H = window.__hw, V = T.V, st = window.__lucid.state;
        T.decs().forEach(d => d.releaseFrames());
        await T.sleep(300);
        H.reset(); H.failed = 0;
        H.failNext = 12;
        await T.step(1100);
        const ms = [];
        for (let i = 1; i <= 12; i++) { const t = performance.now(); await T.step(1100 + i); ms.push(performance.now() - t); }
        const failed = H.failed;
        H.failNext = 0;
        // jumps: each needs a new decoder per camera, so a budget still full of failed decoders shows
        const after = [];
        for (const f of [337, 1537, 613, 1418]) { const t = performance.now(); await T.step(f); after.push(performance.now() - t); }
        await T.step(1118);
        const last = T.px(await T.decs()[2].getFrame(1118));
        await T.sleep(4000);                           // past STEP_CURSOR_IDLE_MS: every stream closed
        // parked decoders (kept for reuse, STEP_DECODER_PARK_MS) are healthy ones; a failed one is never parked
        const parked = V.stepDecoderReuseStats ? V.stepDecoderReuseStats().parked : 0;
        return { failed, ms, after, open: V.openStepDecoderCount() - parked, parked, frame: st.currentFrame, last };
    });
    const ref4 = await page.evaluate(async () => {
        const T = window.__t;
        const d = new T.V.OnDemandVideoDecoder({ cacheSize: 60 });
        await d.init(new File([document.getElementById('__vid').files[0]], 'ref.mp4', { type: 'video/mp4' }));
        const out = T.px(await d.getFrame(1118));
        d.close();
        return out;
    });
    const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
    console.log('\n• stepping decoders that fail (as a refused HEVC decoder) give their slot back');
    check(r4.failed >= 9, `${r4.failed} decoders failed (more than the budget of 8)`);
    check(r4.open === 0, `once idle, no stepping decoder still counted against the budget but the ${r4.parked} parked for reuse (${r4.open})`);
    check(med(r4.ms) < 1000 && med(r4.after) < 1000,
        `steps and jumps never wait out STEP_BUDGET_WAIT_MS (2 s): steps median ${med(r4.ms).toFixed(0)} ms while decoders failed, jumps after it ${r4.after.map(x => x.toFixed(0)).join(', ')} ms`);
    check(r4.frame === 1118 && same(r4.last, ref4), 'stepping lands on the right frame afterwards');

    // Chrome's media log
    const pl = [...players.values()];
    const byDec = {};
    for (const p of pl) { const k = (p.props.kVideoDecoderName || '?') + (String(p.props.kIsPlatformVideoDecoder) === 'true' ? ' (platform)' : ''); byDec[k] = (byDec[k] || 0) + 1; }
    console.log(`\n• Chrome media log: ${pl.length} players — ${JSON.stringify(byDec)}`);
    const tooMany = pl.filter(p => p.errors.some(e => /too many|"code":206|TooMany/i.test(e)));
    check(tooMany.length === 0, `no player refused for too many decoders (${tooMany.length})`);
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `\nFAIL (${fails})` : '\nPASS');
process.exit(fails ? 1 : 0);
