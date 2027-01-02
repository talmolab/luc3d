/**
 * h264-open-gop-seeks.mjs — in an H.264 video with open GOPs, every seek, step
 * back, jump, preview and image-check read gives the picture of its own frame.
 *
 * A GOP (group of pictures) is a keyframe, a picture stored whole, and the frames
 * after it, stored as changes from other frames. A closed GOP stands on its own. In
 * an open one some frames shown BEFORE the keyframe are stored AFTER it, and need
 * the GOP before it too ("leading" frames). mediabunny starts decoding at such a
 * keyframe when the frame asked for is at or after it. It left the leading frames
 * out for HEVC, not for H.264: a hardware decoder dropped them without a word and
 * mediabunny, which gives the pictures that come out the times of the packets that
 * went in, put every later picture under an earlier number (frame 60 showed the
 * picture of frame 63); a software decoder failed, and the view kept an old picture or went blank. Fixed by
 * the `LUCID local patch (h264 leading)` in lib/mediabunny.
 *
 * The videos show their own frame number: blocks for the bits of the number and for
 * their complement, so a mixed-up picture is no number at all. H.264 with closed and
 * open GOPs, the open one also in a size that gets a hardware decoder where Chrome
 * has one (on a Mac), and HEVC closed and open (Google Chrome on a machine that
 * decodes HEVC). Asserted for each:
 *  1. getFrame straight to every frame with nothing cached, every frame backwards,
 *     and 80 jumps; peekFrame (previews, animal outlines); the image ID-switch
 *     check's reader, every frame and every 7th, with and without skipping
 *     unreferenced frames: each picture shows its own frame number.
 *  2. No seek fell back to the <video> element (nothing logged).
 *  3. A seek decodes at most the two GOPs it can need, not the video from its start.
 *  4. H.264: mediabunny takes the open-GOP keyframes for places to start, as it
 *     does in a user's Chrome. Under a headless user agent it does not, and this
 *     test would pass without the patch, hence `chromeUserAgent`.
 *
 * Needs ffmpeg (libx264; libx265 for HEVC); skipped with a note if absent.
 * Run: node tests/e2e/h264-open-gop-seeks.mjs
 */
import { startServer, launchBrowser, chromeUserAgent } from './lib/harness.mjs';
import { W, x264, x265, makeNumberedVideo } from './fixtures/numbered-video.js';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const N = 120, GOP = 24;

let fails = 0;
const check = (c, m, extra) => { console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || !extra ? '' : '  ' + extra)); if (!c) fails++; };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-open-gop-'));
const make = (name, scale, encoder) => makeNumberedVideo(path.join(tmp, name + '.mp4'), { frames: N, scale, encoder });
const h264 = [
    ['H.264, closed GOPs', await make('h264-closed', 4, x264(0, GOP)), false],
    ['H.264, open GOPs', await make('h264-open', 4, x264(1, GOP)), true],
    ['H.264, open GOPs, 1152x768', await make('h264-open-large', 12, x264(1, GOP)), true],
];
const hevc = [
    ['HEVC, closed GOPs', await make('hevc-closed', 4, x265(0, GOP)), false],
    ['HEVC, open GOPs', await make('hevc-open', 4, x265(1, GOP)), true],
];
if (h264.some(v => !v[1])) {
    console.log('SKIP — ffmpeg with libx264 is not installed');
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
}

const server = await startServer(repoRoot);

async function openPage(browser) {
    const context = await browser.newContext({ userAgent: chromeUserAgent(browser) });
    const page = await context.newPage();
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page.goto(`${server.url}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO && window.SleapIO.MediaBunnyVideoBackend, null, { timeout: 60000 });
    return page;
}

/** Read the video through each path; what each path got wrong, its log lines, and what one seek cost. */
const readVideo = (page, file) => page.evaluate(async ({ b64, W }) => {
    const V = await import('/loading/video.js'), E = await import('/ui/image-embedder.js'), mb = await import('mediabunny');
    const { numberedFrame, numberReader } = await import('/tests/e2e/fixtures/numbered-video.js');
    const clip = new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'clip.mp4', { type: 'video/mp4' });
    const logs = [];
    window.logMessage = (m, level) => { if (level === 'warn' || level === 'error') logs.push(m); };
    const read = numberReader();
    /** '' when `img` is frame f's picture, else what it is. */
    const wrong = (img, f) => {
        if (!img) return `${f}: no picture`;
        const { n, gray } = read(img);
        if (n !== f) return n === -1 || n === 'blank' ? `${f}: no frame's picture` : `${f} shows ${n}`;
        const want = numberedFrame(f);
        return gray.reduce((sum, v, i) => sum + Math.abs(v - want[i]), 0) / gray.length < 10 ? '' : `${f}: damaged`;
    };
    const d = new V.OnDemandVideoDecoder({ cacheSize: 60, lookahead: 10 });
    await d.init(clip);
    const be = d._mbBackend, n = d.samples.length, all = Array.from({ length: n }, (_, i) => i);
    const out = { frames: n, backend: !!be, paths: {} };
    if (!be) return out;
    const track = await be.input.getPrimaryVideoTrack();
    out.starts = [];   // what mediabunny makes of each of the container's keyframes
    for await (const p of new mb.EncodedPacketSink(track).packets()) if (p.type === 'key') out.starts.push(await track.determinePacketType(p));

    /** Ask `get` for each frame in turn. Without the fix a bad frame can take seconds (<video> fallback) or hang: stop at the 2nd. */
    const path = async (name, frames, get, close) => {
        logs.length = 0;
        const bad = []; let asked = 0;
        for (const f of frames) {
            let img = null, err = '', timer;
            try { img = await Promise.race([get(f), new Promise((_, no) => { timer = setTimeout(() => no(new Error('no answer in 10 s')), 10000); })]); } catch (e) { err = e.message; }
            clearTimeout(timer);
            asked++;
            const w = err ? `${f}: ${err}` : wrong(img, f);
            if (close && img) img.close();
            if (w) bad.push(w);
            if (bad.length === 2) break;
        }
        out.paths[name] = { asked, of: frames.length, bad, logs: [...new Set(logs)].slice(0, 2) };
        d.releaseFrames(); d._lastStepFrame = null;
    };
    await path('straight to each frame', all, (f) => { d.releaseFrames(); d._lastStepFrame = null; return d.getFrame(f); });
    await path('backwards', all.slice().reverse(), f => d.getFrame(f));
    let x = 7;
    await path('jumps', Array.from({ length: 80 }, () => (x = (x * 73 + 41) % 1009) % n), f => d.getFrame(f));
    await path('previews (peekFrame)', all, f => d.peekFrame(f, 4 * W), true);
    const skipper = await E.unreferencedSkipper(d);
    for (const [name, list] of [['every frame', all], ['every 7th frame', all.filter(f => f % 7 === 3)]]) {
        for (const sk of [null, skipper]) {
            const r = E.streamingReader(d, list, list, sk, { skipped: 0 });
            await path(`image check's reader, ${name}${sk ? ', skipping unreferenced' : ''}`, list, f => r.get(f), true);
            r.close();
        }
    }
    // What one seek decodes, from the end of the video and with nothing open
    let decoded = 0;
    const decode = VideoDecoder.prototype.decode;
    VideoDecoder.prototype.decode = function (c) { decoded++; return decode.call(this, c); };
    try { await be.getFrame(n - 2); } catch (e) { /* counted all the same */ }
    VideoDecoder.prototype.decode = decode;
    out.seekDecodes = decoded;
    d.close();
    return out;
}, { b64: fs.readFileSync(file).toString('base64'), W });

function report(name, r, h264Open) {
    console.log('\n• ' + name);
    check(r.backend && r.frames === N, `opened by the frame-accurate backend, ${r.frames} frames`);
    if (h264Open) {
        check(r.starts.length === N / GOP && r.starts.every(t => t === 'key'),
            'its keyframes are places to start decoding, as in a user\'s Chrome', 'this test covers nothing otherwise: ' + r.starts.join(' '));
    }
    for (const [p, x] of Object.entries(r.paths)) {
        check(!x.bad.length, `${p}: ${x.of} pictures, each of its own frame`, `${x.bad.join(', ')}${x.asked < x.of ? ` (stopped after ${x.asked} of ${x.of})` : ''}`);
        check(!x.logs.length, '…decoded without a fallback', x.logs.join(' | ').slice(0, 300));
    }
    check(r.seekDecodes > 0 && r.seekDecodes <= 2 * GOP, `one seek to frame ${N - 2} decodes ${r.seekDecodes} packets (at most two GOPs)`);
}

let browser;
try {
    browser = await launchBrowser();
    console.log(`  ${process.env.LUC3D_E2E_CHANNEL || 'chromium'} ${browser.version()}`);
    let page = await openPage(browser);
    for (const [name, file, open] of h264) report(name, await readVideo(page, file), open);
    await browser.close(); browser = null;

    console.log('\n• HEVC (unchanged by the patch)');
    if (hevc.some(v => !v[1])) console.log('  (ffmpeg without libx265 — skipped)');
    else {
        try { browser = await launchBrowser({ channel: 'chrome' }); } catch (e) { browser = null; }
        if (!browser) console.log('  (Google Chrome not installed — HEVC needs it; skipped)');
        else {
            page = await openPage(browser);
            const can = await page.evaluate(async () => (await VideoDecoder.isConfigSupported({ codec: 'hvc1.1.6.L93.90', codedWidth: 384, codedHeight: 256 })).supported);
            if (!can) console.log('  (this Chrome cannot decode HEVC — skipped)');
            else for (const [name, file] of hevc) report(name, await readVideo(page, file), false);
        }
    }
} finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
