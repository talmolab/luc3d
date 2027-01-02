/**
 * numbered-recording.mjs — a recording folder of numbered videos (numbered-video.js),
 * opened in the real app and played, with what each camera showed on every draw against
 * the frame its poses were drawn for. For the e2e tests of playback:
 * playback-video-gives-up.mjs, playback-first-frame-time.mjs. Node only.
 */
import { chromeUserAgent } from '../lib/harness.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const CALIBRATION = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/campy-recording/calibration.toml');   // two cameras

/** A recording folder in `dir`, in the layout the per-camera loader reads: one video a camera. */
export function writeRecording(dir, videos) {
    videos.forEach((video, i) => {
        fs.mkdirSync(path.join(dir, 'Camera' + i), { recursive: true });
        fs.copyFileSync(video, path.join(dir, 'Camera' + i, '0.mp4'));
    });
    fs.copyFileSync(CALIBRATION, path.join(dir, 'calibration.toml'));
    return dir;
}

/**
 * Node: the app at `url` with that recording open, and `window.__play` to play it.
 * `firstNumbers[i]`: the number camera i's frame 0 shows (a video cut later than its start).
 */
export async function openRecording(browser, url, dir, { onPageError, firstNumbers = [] } = {}) {
    const context = await browser.newContext({ userAgent: chromeUserAgent(browser), viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); if (onPageError) onPageError(e); });
    await page.goto(`${url}/index.html`);
    await page.waitForFunction(async () => window.__lucid && window.__lucid.state && window.SleapIO
        && !!(await import('/ui/app-state.js')).videoController, null, { timeout: 60000 });
    page.once('filechooser', fc => fc.setFiles(dir));
    await page.evaluate(async (firstNumbers) => {
        await (await import('/loading/session-loader.js')).handleLoadSessionFolderPerCamera();
        const { state, videoController: vc } = await import('/ui/app-state.js');
        const read = (await import('/tests/e2e/fixtures/numbered-video.js')).numberReader();
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const status = () => document.getElementById('statusText').textContent;
        const shown = () => state.views.map((v, i) => { const { n } = read(v.canvas); return typeof n === 'number' && n >= 0 ? n - (firstNumbers[i] || 0) : n; });
        const gaveUp = [];
        window.logMessage = (m) => { if (/gave up/.test(m)) gaveUp.push(m); };
        // a decoder on the graphics card may play the clip after all
        window.__hardware = (await VideoDecoder.isConfigSupported({ codec: 'avc1.64000d', codedWidth: 384, codedHeight: 256, hardwareAcceleration: 'prefer-hardware' })).supported;
        /** Play from `from` until every camera has shown `pictures` more pictures, or 8 s, or (`toEnd`) it stops by itself; then pause. */
        window.__play = async ({ from, pictures = 12, toEnd = false }) => {
            await vc.seekToFrame(from);
            document.getElementById('statusText').textContent = '';
            gaveUp.length = 0;
            const draw = vc.callbacks.drawOverlays, draws = [], seen = state.views.map(() => new Set());
            vc.callbacks.drawOverlays = function (f, viewFrames) {
                if (state.isPlaying) {
                    const now = shown();
                    draws.push(state.views.map((v, i) => [viewFrames && viewFrames[v.name] != null ? viewFrames[v.name] : f, now[i]]));
                    now.forEach((n, i) => { if (n !== from) seen[i].add(n); });
                }
                return draw.apply(this, arguments);
            };
            const t0 = performance.now();
            vc.startPlayback();
            while (performance.now() - t0 < 8000 && (toEnd ? state.isPlaying : seen.some(s => s.size < pictures))) await sleep(20);
            const out = { ms: Math.round(performance.now() - t0), playing: state.isPlaying, seen: seen.map(s => s.size), status: status(), gaveUp: gaveUp.length,
                mismatched: draws.flatMap(d => d.filter(([f, n]) => f !== n)).slice(0, 6), apart: draws.filter(d => d.some(c => c[0] !== d[0][0])).length };
            vc.callbacks.drawOverlays = draw;
            if (!toEnd) {
                vc.pausePlayback();
                for (let k = 0; k < 100 && shown().some(n => n !== state.currentFrame); k++) await sleep(30);
            }
            return { ...out, rest: shown(), at: state.currentFrame, stillPlaying: state.isPlaying };
        };
    }, firstNumbers);
    return page;
}
