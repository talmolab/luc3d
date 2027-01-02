/**
 * video-encode-frame-copy.mjs — video export where Chrome draws with Vulkan (ui/frame-copy.js).
 *
 * In that mode the encoder's own readback of a GPU canvas gives a solid green video or stops, so the
 * writer copies each frame to memory first. The fault needs a Vulkan GPU, which no test machine has, so
 * this gives the page such a machine's WebGL renderer string and checks that (1) the export copies every
 * frame, and (2) the decoded video is the same picture as the direct path's, frame by frame, colours and
 * timestamps included, at sizes that are not multiples of 16, at 1080p, and on a canvas with alpha.
 * It also checks that a renderer without Vulkan is left on the direct path.
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const server = await startServer(path.resolve(__dirname, '..', '..'));

let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

const VULKAN = 'ANGLE (NVIDIA, Vulkan 1.4.312 (NVIDIA NVIDIA RTX 4000 Ada Generation), NVIDIA)';
const OPENGL = 'ANGLE (NVIDIA Corporation, NVIDIA RTX 4000 Ada/PCIe/SSE2, OpenGL ES 3.2)';

async function run(browser, renderer, override) {
    const page = await browser.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    await page.addInitScript(({ renderer, override }) => {
        const get = WebGLRenderingContext.prototype.getParameter;
        // 0x9246 = UNMASKED_RENDERER_WEBGL
        WebGLRenderingContext.prototype.getParameter = function (p) { return p === 0x9246 ? renderer : get.call(this, p); };
        if (override) window.LUCID_VIDEO_FRAME_COPY = override;
        window.__copies = 0;
        const copyTo = VideoFrame.prototype.copyTo;
        VideoFrame.prototype.copyTo = function (...a) { window.__copies++; return copyTo.apply(this, a); };
    }, { renderer, override });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });

    const out = await page.evaluate(async () => {
        const { createMp4Writer } = await import('/ui/video-encode.js');
        const { Input, BlobSource, ALL_FORMATS, VideoSampleSink } = await import('mediabunny');
        const results = [];
        for (const [W, H, N, alpha] of [[322, 242, 65, false], [1920, 1080, 4, false], [322, 242, 4, true]]) {
            const canvas = document.createElement('canvas');
            canvas.width = W; canvas.height = H;
            const ctx = canvas.getContext('2d');
            const colours = ['#d02020', '#20c030', '#2040e0', '#e0c060', '#ffffff', '#000000'];
            const paint = (i) => {
                ctx.clearRect(0, 0, W, H);
                colours.forEach((c, k) => {
                    ctx.fillStyle = c;
                    ctx.globalAlpha = alpha && k % 2 ? 0.5 : 1;
                    ctx.fillRect(Math.floor(k * W / colours.length), 0, Math.ceil(W / colours.length), H);
                });
                ctx.globalAlpha = 1;
                ctx.fillStyle = '#808080';
                ctx.fillRect((i * 9) % (W - 40), H / 2, 40, 40);
            };
            window.__copies = 0;
            const writer = await createMp4Writer({ canvas, width: W, height: H, fps: 30, bitrate: 8e6, frameCount: N });
            for (let i = 0; i < N; i++) { paint(i); await writer.addFrame(i); }
            const { blob } = await writer.finish();
            const copies = window.__copies;

            const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
            const track = await input.getPrimaryVideoTrack();
            const read = document.createElement('canvas');
            read.width = W; read.height = H;
            const rctx = read.getContext('2d', { willReadFrequently: true });
            const points = [...colours.map((_, k) => [Math.floor((k + 0.5) * W / colours.length), 20])];
            const frames = [];
            for await (const sample of new VideoSampleSink(track).samples()) {
                const i = frames.length;
                sample.draw(rctx, 0, 0, W, H);
                const px = (x, y) => Array.from(rctx.getImageData(x, y, 1, 1).data.slice(0, 3));
                frames.push({
                    t: Math.round(sample.timestamp * 1e4),
                    colours: points.map(([x, y]) => px(x, y)),
                    square: px(((i * 9) % (W - 40)) + 20, H / 2 + 20),
                });
                sample.close();
            }
            const stats = await track.computePacketStats();
            results.push({ W, H, N, alpha, copies, copiesFrames: writer.copiesFrames, packets: stats.packetCount,
                width: track.displayWidth, height: track.displayHeight, frames });
        }
        return results;
    });
    check(errs.length === 0, 'no page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
    await page.close();
    return out;
}

const near = (a, b, tol) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
let browser;
try {
    browser = await launchBrowser();
    console.log('\n-- a renderer without Vulkan: the direct path --');
    const direct = await run(browser, OPENGL);
    for (const r of direct) {
        check(r.copiesFrames === false && r.copies === 0, `${r.W}x${r.H}: no frame is copied (${r.copies} copyTo calls)`);
    }
    console.log('\n-- a Vulkan renderer: each frame copied to memory --');
    const copied = await run(browser, VULKAN);
    copied.forEach((r, n) => {
        const d = direct[n];
        const name = `${r.W}x${r.H}${r.alpha ? ' with alpha' : ''}`;
        check(r.copiesFrames === true && r.copies === r.N, `${name}: every frame is copied (${r.copies} of ${r.N})`);
        check(r.width === r.W && r.height === r.H && r.frames.length === r.N && r.packets === r.N,
            `${name}: ${r.N} frames of that size (got ${r.frames.length} of ${r.width}x${r.height})`);
        check(r.frames.every((f, i) => f.t === d.frames[i]?.t), `${name}: same timestamps as the direct path`);
        const off = r.frames.findIndex((f, i) => !(near(f.square, d.frames[i].square, 4) &&
            f.colours.every((c, k) => near(c, d.frames[i].colours[k], 4))));
        check(off === -1, `${name}: same pixels as the direct path` +
            (off === -1 ? '' : ` (frame ${off}: ${JSON.stringify(r.frames[off])} vs ${JSON.stringify(d.frames[off])})`));
        if (!r.alpha) {
            const red = r.frames[0].colours[0], blue = r.frames[0].colours[2];
            check(red[0] > 170 && red[2] < 70 && blue[2] > 180 && blue[0] < 70,
                `${name}: red stays red and blue stays blue (${red} / ${blue})`);
        }
    });
    console.log('\n-- the override --');
    const forcedOff = await run(browser, VULKAN, 'off');
    check(forcedOff.every((r) => r.copies === 0), "LUCID_VIDEO_FRAME_COPY = 'off' keeps the direct path");
} finally {
    if (browser) await browser.close();
    server.kill('SIGTERM');
}
console.log(fails ? `\nFAIL (${fails})` : '\nPASS');
process.exit(fails ? 1 : 0);
