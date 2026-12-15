/**
 * step-decoder-reuse.mjs — paused stepping reuses its WebCodecs decoders
 * (loading/video.js `makePooledDecoderClass`, `STEP_DECODER_PARK_MS`).
 *
 * Every jump opens a new mediabunny stream. Each stream used to make a new
 * `VideoDecoder` and close the old one, and Chrome frees a closed decoder's
 * hardware slot late when busy, so new ones were refused ("too many decoders
 * in use") or given a software decoder. Now a stream's decoder is reset and
 * parked, and the next stream configures it again.
 *
 * A generated 60 fps H.264 video, a keyframe every 300 frames, opened as the
 * app's OnDemandVideoDecoder. 20 jumps between keyframe runs, each opening a
 * new stream; the page counts `new VideoDecoder` calls. Asserted:
 *  1. With reuse, the 20 jumps make at most 4 decoders; with
 *     `LUCID_STEP_DECODER_REUSE = false`, about one per jump (the old way).
 *  2. Every frame is pixel-identical either way: a reused decoder never shows
 *     a frame of the stream it served before.
 *  3. Parked decoders count as open stepping decoders, and close by
 *     themselves after STEP_DECODER_PARK_MS once the stream is idle.
 *  4. Four cameras opened at once on a fresh page (as a project opens), then
 *     jumped together five times (as a drag does): no decoder is really
 *     closed. mediabunny's wrapper class is learnt once for the page, from a
 *     probe that makes no WebCodecs decoder (`stepWrapper`). When it was learnt
 *     from each camera's first decoder, which mediabunny made itself and so was
 *     never parked, every camera's first decoder closed at the first jump.
 *
 * Needs ffmpeg (libx264); skipped with a note if absent.
 * Run: node tests/e2e/step-decoder-reuse.mjs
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-decreuse-'));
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
    const openPage = async () => {
        const page = await browser.newPage();
        page.on('pageerror', e => { if (!/reading 'error'/.test(String(e))) { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; } });
        // count the decoders the browser makes (constructor calls) and the close() calls on
        // them, whatever the page wraps around them
        await page.addInitScript(() => {
            const W = window.VideoDecoder;
            window.__made = 0;
            window.__closed = 0;
            class Counted extends W {
                constructor(init) { super(init); window.__made++; }
                close() { if (this.state !== 'closed') window.__closed++; return super.close(); }
            }
            Counted.isConfigSupported = W.isConfigSupported.bind(W);
            window.VideoDecoder = Counted;
        });
        await page.goto(`http://localhost:${server.port}/index.html`);
        await page.waitForFunction(() => window.__lucid && window.SleapIO && window.SleapIO.MediaBunnyVideoBackend, null, { timeout: 30000 });
        await page.evaluate(() => { const inp = document.createElement('input'); inp.type = 'file'; inp.id = '__vid'; document.body.appendChild(inp); });
        await page.setInputFiles('#__vid', vid);
        return page;
    };
    const page = await openPage();

    const r = await page.evaluate(async () => {
        const V = await import('./loading/video.js');
        const file = document.getElementById('__vid').files[0];
        const px = (bm) => { const c = new OffscreenCanvas(bm.width, bm.height), x = c.getContext('2d'); x.drawImage(bm, 0, 0); return Array.from(x.getImageData(0, 0, bm.width, bm.height).data.filter((_, i) => i % 97 === 0)); };
        const sleep = (ms) => new Promise(z => setTimeout(z, ms));
        // 20 jumps across the three keyframe runs (0, 300, 600): each opens a new stream
        const jumps = [];
        for (let i = 0; i < 20; i++) jumps.push((i % 3) * 300 + 40 + i * 7);
        const run = async (reuse) => {
            window.LUCID_STEP_DECODER_REUSE = reuse ? undefined : false;
            const dec = new V.OnDemandVideoDecoder({ cacheSize: 4 });
            await dec.init(new File([file], 'v.mp4', { type: 'video/mp4' }));
            await dec.getFrame(10);                    // the first stream
            const made0 = window.__made;
            const out = [];
            for (const f of jumps) { const bm = await dec.getFrame(f); out.push(px(bm)); }
            const made = window.__made - made0;
            const reuseStats = V.stepDecoderReuseStats ? V.stepDecoderReuseStats() : null;
            // idle: the stream closes after STEP_CURSOR_IDLE_MS, its decoder is parked, then closed
            await sleep(V.STEP_CURSOR_IDLE_MS + 300);
            const parkedIdle = V.stepDecoderReuseStats ? V.stepDecoderReuseStats().parked : 0;
            const openIdle = V.openStepDecoderCount();
            await sleep((V.STEP_DECODER_PARK_MS || 0) + 500);
            const openLater = V.openStepDecoderCount();
            dec.close();
            return { made, out, reuseStats, parkedIdle, openIdle, openLater };
        };
        const off = await run(false);
        const on = await run(true);
        window.LUCID_STEP_DECODER_REUSE = undefined;
        const same = off.out.length === on.out.length && off.out.every((a, i) => a.length === on.out[i].length && a.every((v, j) => v === on.out[i][j]));
        return { jumps: jumps.length, off: { ...off, out: undefined }, on: { ...on, out: undefined }, same };
    });

    console.log(`\n• ${r.jumps} jumps, each opening a new stream`);
    check(r.off.made >= r.jumps - 2, `reuse off: about one new decoder per jump (${r.off.made})`);
    check(r.on.made <= 4, `reuse on: at most 4 new decoders for ${r.jumps} jumps (${r.on.made}; ${JSON.stringify(r.on.reuseStats)})`);
    check(r.same, 'every frame pixel-identical with and without reuse');
    console.log('\n• parked decoders');
    check(r.on.parkedIdle >= 1 && r.on.openIdle >= r.on.parkedIdle, `once idle, the stream's decoder is parked and counted as open (${r.on.parkedIdle} parked, ${r.on.openIdle} open)`);
    check(r.on.openLater === 0, `parked decoders close by themselves after STEP_DECODER_PARK_MS (${r.on.openLater} open)`);

    // 4. a fresh page (nothing learnt yet): four cameras open at once, then jump together
    const page4 = await openPage();
    const m = await page4.evaluate(async () => {
        const V = await import('./loading/video.js');
        const file = document.getElementById('__vid').files[0];
        const cams = [];
        for (let i = 0; i < 4; i++) {
            const dec = new V.OnDemandVideoDecoder({ cacheSize: 4 });
            await dec.init(new File([file], `cam${i}.mp4`, { type: 'video/mp4' }));
            cams.push(dec);
        }
        await Promise.all(cams.map(d => d.getFrame(10)));      // every camera's first stream at once
        const made0 = window.__made, closed0 = window.__closed;
        for (const f of [340, 640, 70, 370, 670]) await Promise.all(cams.map(d => d.getFrame(f)));
        const out = { cams: cams.length, madeFirst: made0, made: window.__made - made0, closed: window.__closed - closed0,
            reuse: V.stepDecoderReuseStats(), open: V.openStepDecoderCount(),
            wrapper: V.stepWrapperState ? V.stepWrapperState() : null };
        cams.forEach(d => d.close());
        return out;
    });
    console.log(`\n• ${m.cams} cameras opened at once, then 5 jumps together`);
    check(m.closed === 0, `no decoder really closed by the jumps (${m.closed} closed, ${m.made} made after the ${m.madeFirst} first; ${JSON.stringify(m.reuse)})`);
    check(m.madeFirst === m.cams, `one decoder per camera to open them (${m.madeFirst})`);
    check(!!(m.wrapper && m.wrapper.learnt && m.wrapper.probes === 1), `the wrapper class learnt once, by the probe (${JSON.stringify(m.wrapper)})`);
    check(m.open <= m.cams + 1, `stepping decoders open stay within one per camera plus one (${m.open})`);
    await page4.close();
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `\nFAIL (${fails})` : '\nPASS');
process.exit(fails ? 1 : 0);
