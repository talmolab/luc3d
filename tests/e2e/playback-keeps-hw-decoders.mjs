/**
 * playback-keeps-hw-decoders.mjs — the playback `<video>`s get their video
 * decoders before any decoder paused stepping opens (loading/video.js
 * `claimPlaybackDecoders`).
 *
 * Chrome lends only so many hardware decoders (~24 with VA-API); the rest
 * decode in software. A `<video>` takes its decoder when it loads, and again
 * when it resumes after Chrome suspended it while paused — on the seek or play
 * that starts playback. Whatever WebCodecs decoders stepping holds at that
 * moment come off the playback's count: measured on an 8-camera project with
 * 6 users on one GPU, 7–8 of a user's 8 `<video>`s went to software.
 * Hardware cannot be asked for in CI, so this checks LUC3D's half of it: at
 * every moment a `<video>` may take a decoder, LUC3D holds no WebCodecs
 * decoder, and opens none until that `<video>` has its own.
 *
 * Eight cameras of a generated 60 fps H.264 video (P-frames, a keyframe every
 * 300 frames), loaded through the per-camera folder loader. A page wrapper of
 * `VideoDecoder` counts the open WebCodecs decoders; a `<video>` "takes a
 * decoder" from `src` until `canplay`, from a seek until `seeked`, from
 * `play()` until `playing`. Asserted:
 *  1. Loading: no WebCodecs decoder open or opened while any `<video>` loads.
 *  2. A camera loaded (`init`) and one switched (`switchSource`) while the other
 *     cameras step, with their step streams and back-step prefetches open:
 *     those close first, and stepping waits for the `<video>`, then goes on.
 *  3. Play right after stepping forward and back (streams and prefetches
 *     open): none open at any seek or play() of the play start, none opened
 *     until every `<video>` plays; playback advances.
 *  4. Pause, then step: the first step after pausing reopens a step stream at
 *     once (nothing left waiting), and stepped frames are the frames asked for
 *     (pixel-identical to a fresh decode). Three play/step/pause cycles.
 *  5. A preview (`peekFrame`) asked for during the play start opens no second
 *     `<video>`.
 *  6. A claim never released ends by itself (`LUCID_PLAYBACK_CLAIM_MAX_MS`), so
 *     a `<video>` that never answers cannot stop stepping for good.
 *  Chrome's own media log (DevTools Media domain) is printed: which decoder each
 *  player got; no player may report "too many decoders".
 *
 * Needs ffmpeg (libx264); skipped with a note if absent.
 * Run: node tests/e2e/playback-keeps-hw-decoders.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-hwdec-'));
const vid = path.join(tmp, 'cam.mp4');
const ff = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x256:rate=60',
    '-frames:v', '900', '-c:v', 'libx264', '-bf', '0', '-g', '300', '-keyint_min', '300', '-sc_threshold', '0',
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
    page.on('console', m => { if (m.text().startsWith('STACK')) console.log(m.text().slice(0, 2500)); });
    page.on('pageerror', e => { if (!/reading 'error'/.test(String(e))) { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; } });

    const cdp = await page.context().newCDPSession(page);
    const players = new Map();
    const P = (id) => { if (!players.has(id)) players.set(id, { props: {}, errors: [] }); return players.get(id); };
    cdp.on('Media.playerPropertiesChanged', e => { const p = P(e.playerId); for (const q of e.properties) p.props[q.name] = q.value; });
    cdp.on('Media.playerErrorsRaised', e => { const p = P(e.playerId); for (const v of e.errors) p.errors.push(JSON.stringify(v)); });
    await cdp.send('Media.enable').catch(() => {});

    // Open WebCodecs decoders, and every moment a <video> takes a decoder.
    await page.addInitScript(() => {
        const W = window.VideoDecoder;
        const open = new Set(), taking = new Map();   // <video> → what it is doing
        const H = window.__hw = { open, taking, made: 0, madeWhileTaking: [], openAtTake: [], log: [] };
        class Counted extends W {
            constructor(init) {
                const box = {};
                super({ output: init.output, error: (e) => { open.delete(box.d); init.error(e); } });
                box.d = this; open.add(this); H.made++;
                if (taking.size) { H.madeWhileTaking.push([...taking.values()].join(',')); H.stacks = (H.stacks || []).concat([String(new Error().stack).split('\n').slice(1, 12).join(' | ')]); }
            }
            close() { open.delete(this); return super.close(); }
        }
        Counted.isConfigSupported = W.isConfigSupported.bind(W);
        window.VideoDecoder = Counted;
        const take = (el, what, until) => {
            H.openAtTake.push({ what, open: open.size });
            taking.set(el, what);
            const done = () => { if (taking.get(el) === what) taking.delete(el); };
            // capture: at the target, before the app's own listeners (and the microtasks run after each)
            for (const ev of until) el.addEventListener(ev, done, { once: true, capture: true });
        };
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () { take(this, 'play', ['playing', 'pause', 'error']); return play.apply(this, arguments); };
        const ct = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
        Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { configurable: true, get: ct.get,
            set(v) { take(this, 'seek', ['seeked', 'error']); ct.set.call(this, v); } });
        const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
        Object.defineProperty(HTMLMediaElement.prototype, 'src', { configurable: true, get: src.get,
            set(v) { if (v) take(this, 'load', ['canplay', 'error']); src.set.call(this, v); } });
        H.reset = () => { H.made = 0; H.madeWhileTaking.length = 0; H.openAtTake.length = 0; };
    });

    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO && window.SleapIO.MediaBunnyVideoBackend, null, { timeout: 30000 });
    await page.evaluate(() => { const i = document.createElement('input'); i.type = 'file'; i.id = '__vid'; document.body.appendChild(i); });
    await page.setInputFiles('#__vid', vid);

    // ---- 1. load 8 cameras through the per-camera folder loader
    const r1 = await page.evaluate(async (CAMS) => {
        const loader = await import('./loading/session-loader.js');
        const blob = document.getElementById('__vid').files[0];
        const files = CAMS.map(cn => { const f = new File([blob], 'video.mp4', { type: 'video/mp4' }); Object.defineProperty(f, 'webkitRelativePath', { value: `S/${cn}/video.mp4` }); return f; });
        window.__hw.reset();
        await loader.handleLoadSessionFolderPerCamera(files, false);
        await new Promise(r => setTimeout(r, 500));
        const H = window.__hw, st = window.__lucid.state;
        return { views: st.views.filter(v => v.decoder && v.decoder._mbBackend).length,
            loads: H.openAtTake.filter(x => x.what === 'load').map(x => x.open), madeWhileTaking: H.madeWhileTaking.filter(w => /load/.test(w)).length };
    }, CAMS);
    console.log('\n• loading 8 cameras');
    check(r1.views === 8, `8 views with the frame-accurate (mediabunny) decoder (${r1.views})`);
    check(r1.loads.length >= 8 && r1.loads.every(n => n === 0), `no WebCodecs decoder open when a <video> starts loading (${JSON.stringify(r1.loads)})`);
    check(r1.madeWhileTaking === 0, `none opened while a <video> was loading (${r1.madeWhileTaking})`);

    // Helpers in the page: step, the frames' pixels, the open decoders.
    await page.evaluate(() => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const vc = () => window.__lucid.videoController;
        window.__t = {
            sleep, vc,
            decs: () => window.__lucid.state.views.filter(v => v.decoder).map(v => v.decoder),
            step: async (f) => { const t = performance.now(); await vc().seekToFrame(f); return performance.now() - t; },
            // step forward three, back four (the first back step decodes a chunk and starts a prefetch)
            stepAbout: async (f) => { const S = window.__t; for (let i = 1; i <= 3; i++) await S.step(f + i); for (let i = 2; i >= -1; i--) await S.step(f + i); },
            px: (bm) => { const c = new OffscreenCanvas(bm.width, bm.height), x = c.getContext('2d'); x.drawImage(bm, 0, 0); return x.getImageData(0, 0, bm.width, bm.height).data; },
        };
    });

    // ---- 2. a camera loading / switching while the others step
    const r2 = await page.evaluate(async () => {
        const T = window.__t, H = window.__hw, V = await import('./loading/video.js');
        const blob = document.getElementById('__vid').files[0];
        await T.step(450);
        await T.stepAbout(450);                     // streams + prefetches open on every camera
        const openBefore = H.open.size;
        H.reset();
        const extra = new V.OnDemandVideoDecoder({ cacheSize: 60 });
        const loading = extra.init(new File([blob], 'extra.mp4', { type: 'video/mp4' }));
        let canplayAt = Infinity;
        extra._videoEl.addEventListener('canplay', () => { canplayAt = performance.now(); }, { once: true });
        // a step asked for while that <video> loads (a jump: it needs a new stream) waits for it, then decodes
        const d0 = T.decs()[0];
        const stepping = d0.getFrame(700).then(bm => ({ ok: !!bm, at: performance.now() }));
        await loading;
        const st = await stepping;
        const atInit = H.openAtTake.filter(x => x.what === 'load').map(x => x.open);
        const madeInit = H.madeWhileTaking.length;
        // switchSource on a shown camera, others stepping again
        await T.stepAbout(470);
        const openBefore2 = H.open.size;
        H.reset();
        await T.decs()[3].switchSource(new File([blob], 'video.mp4', { type: 'video/mp4' }));
        const atSwitch = H.openAtTake.filter(x => x.what === 'load').map(x => x.open);
        const madeSwitch = H.madeWhileTaking.length;
        const after = !!(await T.vc().seekToFrame(471).then(() => true));
        extra.close();
        return { openBefore, atInit, madeInit, stepOk: st.ok, stepAfterLoad: st.at >= canplayAt, openBefore2, atSwitch, madeSwitch, after };
    });
    console.log('\n• a camera loading while the others step');
    // at least 4: the stepping budget (16 at 8 cameras) closes idle step streams to make room for chunks and prefetches
    check(r2.openBefore >= 4, `stepping held WebCodecs decoders before the load (${r2.openBefore})`);
    check(r2.atInit.length === 1 && r2.atInit[0] === 0, `init(): none open when its <video> starts loading (${JSON.stringify(r2.atInit)})`);
    check(r2.madeInit === 0, `none opened until it could play (${r2.madeInit})`);
    check(r2.stepOk && r2.stepAfterLoad, 'a step asked for meanwhile waited for the <video>, then decoded its frame');
    check(r2.openBefore2 >= 4 && r2.atSwitch.length === 1 && r2.atSwitch[0] === 0 && r2.madeSwitch === 0,
        `switchSource(): ${r2.openBefore2} open before, ${JSON.stringify(r2.atSwitch)} when its <video> started loading, ${r2.madeSwitch} opened meanwhile`);
    check(r2.after, 'stepping goes on afterwards');

    // ---- 3–5. play right after stepping; pause; step. Three cycles.
    const cycles = [];
    for (let c = 0; c < 3; c++) {
        cycles.push(await page.evaluate(async (c) => {
            const T = window.__t, H = window.__hw, V = await import('./loading/video.js'), vc = T.vc();
            const start = 120 + c * 200;
            await T.step(start);
            await T.stepAbout(start);
            const openAtPlay = H.open.size;
            H.reset();
            vc.startPlayback();
            // a preview asked for during the play start (the seekbar's hover thumbnail)
            const d5 = T.decs()[5];
            const peek = d5.peekFrame(start + 300, 64).then(bm => { if (bm) bm.close(); return true; }, () => true);
            for (let i = 0; i < 100 && T.decs().some(d => d._videoEl.paused); i++) await T.sleep(20);
            await T.sleep(300);
            const playing = T.decs().every(d => !d._videoEl.paused);
            const take = H.openAtTake.filter(x => x.what !== 'load').map(x => x.open);
            const made = H.madeWhileTaking.slice();
            if (made.length) console.log('STACK ' + (H.stacks || []).slice(-made.length).join(' || '));
            const f0 = vc.state.currentFrame; await T.sleep(500); const f1 = vc.state.currentFrame;
            await peek;
            const peekEl = T.decs()[5]._peekEl;
            vc.pausePlayback();
            await vc.seekToFrame(vc.state.currentFrame);
            const p = vc.state.currentFrame;
            const claim = V.playbackClaimOpen();
            const first = await T.step(p + 1);
            const openAfterStep = V.openStepDecoderCount();
            const bms = await Promise.all(T.decs().map(d => d.getFrame(p + 1)));
            const shown = [T.px(bms[0]), T.px(bms[7])];
            for (let i = 0; i < 5; i++) await T.step(p - i);
            return { c, openAtPlay, take, made, playing, advanced: f1 - f0, peekEl: !!peekEl, claim, first, openAfterStep, p, shown: shown.map(a => Array.from(a.subarray(0, 4096))) };
        }, c));
    }
    // reference: the same frames from a decoder of its own (nothing shared)
    const refs = await page.evaluate(async (frames) => {
        const V = await import('./loading/video.js'), T = window.__t;
        const d = new V.OnDemandVideoDecoder({ cacheSize: 60 });
        await d.init(new File([document.getElementById('__vid').files[0]], 'ref.mp4', { type: 'video/mp4' }));
        const out = [];
        for (const f of frames) out.push(Array.from(T.px(await d.getFrame(f)).subarray(0, 4096)));
        d.close();
        return out;
    }, cycles.map(r => r.p + 1));
    console.log('\n• play right after stepping (3 cycles)');
    for (const [i, r] of cycles.entries()) {
        check(r.openAtPlay >= 8, `cycle ${i + 1}: stepping held ${r.openAtPlay} WebCodecs decoders when Play was pressed`);
        check(r.take.length >= 8 && r.take.every(n => n === 0), `cycle ${i + 1}: none open at any seek / play() of the play start (${JSON.stringify(r.take)})`);
        check(r.made.length === 0, `cycle ${i + 1}: none opened until every <video> played (${JSON.stringify(r.made)})`);
        check(r.playing && r.advanced > 5, `cycle ${i + 1}: all 8 <video>s play, the frame advances (+${r.advanced} in 0.5 s)`);
        check(!r.peekEl, `cycle ${i + 1}: a preview during the play start loads no second <video>`);
        check(!r.claim && r.openAfterStep >= 8, `cycle ${i + 1}: paused, the first step reopens a stream per camera at once (${r.openAfterStep} open; ${r.first.toFixed(0)} ms)`);
        const same = (a, b) => a.length === b.length && a.every((v, j) => v === b[j]);
        check(same(r.shown[0], refs[i]) && same(r.shown[1], refs[i]), `cycle ${i + 1}: the stepped frame ${r.p + 1} is the frame decoded on its own`);
    }

    // ---- 6. a claim nobody releases ends by itself
    const r6 = await page.evaluate(async () => {
        const V = await import('./loading/video.js'), T = window.__t;
        window.LUCID_PLAYBACK_CLAIM_MAX_MS = 400;
        const d = T.decs()[2];
        d.releaseFrames();
        const t0 = performance.now();
        V.claimPlaybackDecoders();                 // never released
        const bm = await d.getFrame(333);
        const ms = performance.now() - t0;
        window.LUCID_PLAYBACK_CLAIM_MAX_MS = undefined;
        return { ok: !!bm, ms, open: V.playbackClaimOpen() };
    });
    console.log('\n• a claim nobody releases');
    check(r6.ok && r6.ms >= 380 && r6.ms < 3000 && !r6.open, `ends after LUCID_PLAYBACK_CLAIM_MAX_MS; the step waiting on it then decodes (${r6.ms.toFixed(0)} ms)`);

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
