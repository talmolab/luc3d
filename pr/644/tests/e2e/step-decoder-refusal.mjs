/**
 * step-decoder-refusal.mjs — a refused stepping decoder waits and asks WebCodecs
 * again; it does not take another hardware slot at once
 * (loading/video.js `noteDecoderRefusal`, `_mbGetFrameAskingAgain`).
 *
 * Chrome refuses a WebCodecs decoder when its hardware slots are full ("Decoder
 * initialization failed, too many decoders in use"; HEVC on Linux has nothing
 * else to give). The step used to fall back at once: the frame decoded alone
 * (a second new decoder), then a seek of the camera's `<video>`, which takes a
 * slot too. So one refusal asked for more slots right when there were none,
 * and on the Arc B50 VM 4 of 24 users went on refusing for the rest of a 90 s
 * run (257-490 refusals each).
 *
 * The page's `VideoDecoder` is wrapped to refuse as Chrome does: a decoder is
 * refused when the open ones, the ones closed in the last FREE_MS (Chrome frees a
 * closed decoder's slot late) and the `<video>`s seeked while paused in the last
 * VIDEO_HOLD_MS (a seek wakes it, and it takes a decoder) reach LIMIT. Refused:
 * configure() returns, then the decoder closes with that error.
 * Four cameras of a generated H.264 video (keyframe every 300 frames) as the
 * app's OnDemandVideoDecoder. Asserted:
 *  1. Play then Pause at once (a playback claim opened and released: every
 *     stepping decoder closes, and the four reopen while the closed ones still
 *     count): some are refused, and then 40 steps and jumps on every camera
 *     seek no `<video>`, are refused only a few times, and every frame is
 *     pixel-identical to the same frames decoded with nothing refused.
 *  2. A step asked for while decoders are refused, and moved past (its
 *     `stillWanted` turns false): it rejects with `lucidSuperseded` within the
 *     hold, seeking no `<video>`.
 *  3. Refused for longer than LUCID_REFUSAL_RETRY_MS: the frame still comes,
 *     from the `<video>` (a frame is always shown in the end).
 *  4. A preview (peekFrame) refused: null, and no `<video>` made or seeked.
 *
 * Needs ffmpeg (libx264); skipped with a note if absent.
 * Run: node tests/e2e/step-decoder-refusal.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-decrefuse-'));
const vid = path.join(tmp, 'gop300.mp4');
const ff = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x256:rate=60',
    '-frames:v', '900', '-c:v', 'libx264', '-bf', '0', '-g', '300', '-keyint_min', '300', '-sc_threshold', '0',
    '-pix_fmt', 'yuv420p', vid]);
if (ff.status !== 0 || !fs.existsSync(vid)) {
    console.log('SKIP — ffmpeg with libx264 is not installed');
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
}

const server = await startServer(repoRoot);
let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage();
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page.addInitScript(() => {
        // Chrome's slot limit, as above. D.limit = Infinity: nothing refused.
        const D = window.__slots = { limit: Infinity, freeMs: 300, videoHoldMs: 3000, made: 0, refused: 0,
            open: new Set(), closedAt: [], seeks: [], videoSeeks: 0, videosMade: 0 };
        const now = () => performance.now();
        D.held = () => {
            const t = now();
            D.closedAt = D.closedAt.filter(c => t - c < D.freeMs);
            const woken = new Set(D.seeks.filter(s => t - s.t < D.videoHoldMs).map(s => s.el));
            return D.open.size + D.closedAt.length + woken.size;
        };
        const W = window.VideoDecoder;
        class Slotted extends W {
            constructor(init) {
                const box = {};
                super({ output: f => init.output(f), error: e => { box.self && D.open.delete(box.self); init.error(e); } });
                box.self = this;
                D.made++;
                this.__err = init.error;
                if (D.held() >= D.limit) { this.__refused = true; D.refused++; } else D.open.add(this);
            }
            configure(c) {
                W.prototype.configure.call(this, c);
                if (!this.__refused) return;
                setTimeout(() => {
                    if (this.state === 'closed') return;
                    W.prototype.close.call(this);
                    this.__err(new DOMException('Decoder initialization failed, too many decoders in use.', 'OperationError'));
                }, 2);
            }
            close() {
                if (this.state !== 'closed' && D.open.delete(this)) D.closedAt.push(now());
                return W.prototype.close.call(this);
            }
        }
        Slotted.isConfigSupported = W.isConfigSupported.bind(W);
        window.VideoDecoder = Slotted;
        // a seek of a paused <video> wakes it: it takes a decoder
        const ct = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
        Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
            configurable: true, get() { return ct.get.call(this); },
            set(v) { if (D.counting && this.paused) { D.videoSeeks++; D.seeks.push({ el: this, t: now() }); } ct.set.call(this, v); },
        });
        const ce = Document.prototype.createElement;
        Document.prototype.createElement = function (tag) { if (D.counting && /^video$/i.test(tag)) D.videosMade++; return ce.apply(this, arguments); };
    });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.SleapIO && window.SleapIO.MediaBunnyVideoBackend, null, { timeout: 30000 });
    await page.evaluate(() => { const inp = document.createElement('input'); inp.type = 'file'; inp.id = '__vid'; document.body.appendChild(inp); });
    await page.setInputFiles('#__vid', vid);

    const r = await page.evaluate(async () => {
        const V = await import('./loading/video.js');
        const D = window.__slots;
        const file = document.getElementById('__vid').files[0];
        const sleep = (ms) => new Promise(z => setTimeout(z, ms));
        const px = (bm) => { const c = new OffscreenCanvas(bm.width, bm.height), x = c.getContext('2d'); x.drawImage(bm, 0, 0); return Array.from(x.getImageData(0, 0, bm.width, bm.height).data.filter((_, i) => i % 97 === 0)); };
        const stats = () => (V.decoderRefusalStats ? V.decoderRefusalStats() : null);
        const cams = [];
        for (let i = 0; i < 4; i++) {
            const dec = new V.OnDemandVideoDecoder({ cacheSize: 4 });
            await dec.init(new File([file], `cam${i}.mp4`, { type: 'video/mp4' }));
            cams.push(dec);
        }
        // steps and jumps: forward steps, jumps across the keyframe runs, steps back
        const frames = [];
        for (let k = 0; k < 40; k++) {
            const base = [40, 340, 640][Math.floor(k / 5) % 3] + (k % 5) * 3;
            frames.push(k % 7 === 6 ? base - 1 : base);
        }
        const out = {};

        // reference: the same frames, nothing refused, on fresh decoders
        const refCams = [];
        for (let i = 0; i < 4; i++) {
            const dec = new V.OnDemandVideoDecoder({ cacheSize: 4 });
            await dec.init(new File([file], `ref${i}.mp4`, { type: 'video/mp4' }));
            refCams.push(dec);
        }
        const want = [];
        for (const f of frames) want.push(px(await refCams[0].getFrame(f)));
        refCams.forEach(d => d.close());
        await sleep(V.STEP_DECODER_PARK_MS + 300);

        // 1. Play then Pause at once
        await Promise.all(cams.map(d => d.getFrame(10)));
        await sleep(3200);                         // the <video>s' loads are long past
        D.limit = 6;                               // 4 stepping decoders + 2
        D.counting = true;
        const made0 = D.made, refused0 = D.refused, seeks0 = D.videoSeeks, vids0 = D.videosMade;
        const release = V.claimPlaybackDecoders();  // Play: every stepping decoder closes
        release();                                  // Pause at once
        const got = [];
        for (const f of frames) {
            const bms = await Promise.all(cams.map(d => d.getFrame(f).catch(e => null)));
            got.push(bms.map(b => (b ? px(b) : null)));
        }
        out.s1 = {
            steps: frames.length, made: D.made - made0, refused: D.refused - refused0,
            videoSeeks: D.videoSeeks - seeks0, videosMade: D.videosMade - vids0, stats: stats(),
            missing: got.reduce((n, row) => n + row.filter(x => !x).length, 0),
            wrong: got.reduce((n, row, i) => n + row.filter(x => x && (x.length !== want[i].length || x.some((v, j) => v !== want[i][j]))).length, 0),
        };

        // 2. a step moved past while refused
        D.limit = Infinity;
        await sleep(1500);
        let wanted = true;
        const seeks2 = D.videoSeeks;
        D.limit = 0;                               // every new decoder refused
        V.claimPlaybackDecoders()();               // and none left open
        const t2 = performance.now();
        const p2 = cams[0].getFrame(700, { stillWanted: () => wanted }).then(() => ({ ok: true }), e => ({ superseded: !!(e && e.lucidSuperseded), msg: e && e.message }));
        await sleep(120);
        wanted = false;
        const r2 = await p2;
        out.s2 = { ...r2, ms: Math.round(performance.now() - t2), videoSeeks: D.videoSeeks - seeks2 };

        // 3. refused for longer than the retry limit: the <video> shows it
        window.LUCID_REFUSAL_RETRY_MS = 600;
        const seeks3 = D.videoSeeks;
        const t3 = performance.now();
        const bm3 = await cams[1].getFrame(720).catch(() => null);
        out.s3 = { frame: !!bm3, ms: Math.round(performance.now() - t3), videoSeeks: D.videoSeeks - seeks3 };
        window.LUCID_REFUSAL_RETRY_MS = undefined;

        // 4. a preview refused
        const seeks4 = D.videoSeeks, vids4 = D.videosMade;
        const pv = await cams[2].peekFrame(810, 80).catch(() => 'threw');
        out.s4 = { preview: pv === null ? null : typeof pv, videoSeeks: D.videoSeeks - seeks4, videosMade: D.videosMade - vids4 };

        D.limit = Infinity;
        D.counting = false;
        cams.forEach(d => d.close());
        return out;
    });

    console.log('\n• 1. Play then Pause at once: the stepping decoders reopen while the closed ones still count');
    console.log(`    ${JSON.stringify(r.s1)}`);
    check(r.s1.refused >= 1, `some decoders refused as they reopened (${r.s1.refused})`);
    check(r.s1.videoSeeks === 0 && r.s1.videosMade === 0, `no <video> seeked or made for a refused decoder (${r.s1.videoSeeks} seeks, ${r.s1.videosMade} made)`);
    check(r.s1.refused <= 6, `refused only a few times over ${r.s1.steps} steps x 4 cameras (${r.s1.refused})`);
    check(r.s1.missing === 0 && r.s1.wrong === 0, `every frame shown and pixel-identical to a decode with nothing refused (${r.s1.missing} missing, ${r.s1.wrong} wrong)`);
    console.log('\n• 2. a step moved past while refused');
    check(r.s2.superseded === true, `rejects with lucidSuperseded (${JSON.stringify(r.s2)})`);
    check(r.s2.ms < 600 && r.s2.videoSeeks === 0, `within the hold, no <video> seeked (${r.s2.ms} ms, ${r.s2.videoSeeks} seeks)`);
    console.log('\n• 3. refused past LUCID_REFUSAL_RETRY_MS');
    check(r.s3.frame && r.s3.videoSeeks >= 1, `the frame still comes, from the <video> (${JSON.stringify(r.s3)})`);
    check(r.s3.ms >= 550, `only after asking WebCodecs again for the retry time (${r.s3.ms} ms)`);
    console.log('\n• 4. a preview refused');
    check(r.s4.preview === null && r.s4.videoSeeks === 0 && r.s4.videosMade === 0, `null, no <video> made or seeked (${JSON.stringify(r.s4)})`);
} finally {
    if (browser) await browser.close();
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} check(s) FAILED` : '\nAll checks passed');
process.exit(fails ? 1 : 0);
