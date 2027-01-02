/**
 * playback-video-gives-up.mjs — when the browser's player gives up on one camera's
 * video, playback goes on, for every camera, and the status bar says so.
 *
 * Playback runs on each camera's `<video>`. Chrome's software decoder can't start one
 * past the first keyframe group of an H.264 video with open GOPs (groups of pictures
 * whose first frames need the group before): the seek fails with an error, and once
 * the element is loaded again it ends up at the end of the video with no error at all.
 * LUC3D then held every camera still for 2 s, and after that played the others with
 * that camera frozen. When it was the first camera, Play did nothing: its "end" read
 * as the end of the recording. Nothing was said. Stepping and seeking decode another
 * way (WebCodecs) and get every frame, so playback now goes on that way
 * (`VideoController._playOnWithoutVideos`).
 *
 * The real app and real videos that show their own frame number, two cameras opened
 * as a recording folder. Asserted:
 *  1. One camera's player gives up, as the second camera and as the first: played from
 *     four places past the first group, both cameras move on, each picture is the one
 *     its poses are drawn for, the two stay on the same frame, and the status bar names
 *     the camera. Pause rests both on the current frame.
 *  2. Played to the end, it stops there, both cameras on the same last frame.
 *  3. From the start of the same videos, and with closed GOPs, the `<video>`s play and
 *     nothing is said.
 *
 * Where Chrome decodes the clip with the graphics card its `<video>` does play it; the
 * same must hold then, without the message. The cases no video makes on demand are in
 * tests/test-video-controller.js. Needs ffmpeg (libx264); skipped with a note if absent.
 *
 * Run: node tests/e2e/playback-video-gives-up.mjs
 */
import { startServer, launchBrowser, chromeUserAgent } from './lib/harness.mjs';
import { x264, makeNumberedVideo } from './fixtures/numbered-video.js';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const N = 240, GOP = 24;

let fails = 0;
const check = (c, m, extra) => { console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 400))); if (!c) fails++; };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-gives-up-'));
const clips = {
    closed: await makeNumberedVideo(path.join(tmp, 'closed.mp4'), { frames: N, scale: 4, encoder: x264(0, GOP) }),
    open: await makeNumberedVideo(path.join(tmp, 'open.mp4'), { frames: N, scale: 4, encoder: x264(1, GOP) }),
};
if (!clips.closed || !clips.open) {
    console.log('SKIP — ffmpeg with libx264 is not installed');
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
}
/** A recording folder in the layout the per-camera loader reads. */
function recording(name, kinds) {
    const dir = path.join(tmp, name);
    kinds.forEach((kind, i) => {
        fs.mkdirSync(path.join(dir, 'Camera' + i), { recursive: true });
        fs.copyFileSync(clips[kind], path.join(dir, 'Camera' + i, '0.mp4'));
    });
    fs.copyFileSync(path.join(repoRoot, 'tests/fixtures/campy-recording/calibration.toml'), path.join(dir, 'calibration.toml'));
    return dir;
}

const server = await startServer(repoRoot);
let browser;

/** The app with that recording open, and `window.__play` to play it. */
async function open(dir) {
    const context = await browser.newContext({ userAgent: chromeUserAgent(browser), viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page.goto(`${server.url}/index.html`);
    await page.waitForFunction(async () => window.__lucid && window.__lucid.state && window.SleapIO
        && !!(await import('/ui/app-state.js')).videoController, null, { timeout: 60000 });
    page.once('filechooser', fc => fc.setFiles(dir));
    await page.evaluate(async () => {
        await (await import('/loading/session-loader.js')).handleLoadSessionFolderPerCamera();
        const { state, videoController: vc } = await import('/ui/app-state.js');
        const read = (await import('/tests/e2e/fixtures/numbered-video.js')).numberReader();
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const status = () => document.getElementById('statusText').textContent;
        const shown = () => state.views.map(v => read(v.canvas).n);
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
                mismatched: draws.flatMap(d => d.filter(([f, n]) => f !== n)).slice(0, 6), apart: draws.filter(d => d[0][0] !== d[1][0]).length };
            vc.callbacks.drawOverlays = draw;
            if (!toEnd) {
                vc.pausePlayback();
                for (let k = 0; k < 100 && shown().some(n => n !== state.currentFrame); k++) await sleep(30);
            }
            return { ...out, rest: shown(), at: state.currentFrame, stillPlaying: state.isPlaying };
        };
    });
    return page;
}
const play = (page, o) => page.evaluate((o) => window.__play(o), o);

/** What must hold of any stretch of playback. Returns whether a player gave up. */
function plays(name, r, culprit) {
    check(r.playing && r.seen.every(n => n >= 12), `${name}: both cameras play on`, { picturesShown: r.seen, playing: r.playing, ms: r.ms });
    check(!r.mismatched.length, '…each picture is the one its poses are drawn for', r.mismatched);
    check(!r.stillPlaying && r.rest.every(n => n === r.at), '…and Pause rests both on the current frame', { at: r.at, rest: r.rest });
    if (culprit) {
        if (r.gaveUp) {
            check(r.gaveUp === 1 && /frame by frame/.test(r.status) && r.status.includes(culprit) && !r.status.includes(culprit === 'Camera0' ? 'Camera1' : 'Camera0'), `…the status bar says it is ${culprit}'s video`, r.status);
            check(!r.apart, '…the cameras stay on the same frame', r.apart);
        } else check(!r.status, '…its player managed it: nothing to say', r.status);
    } else check(!r.status && !r.gaveUp, '…and nothing is said', r.status);
    return r.gaveUp > 0;
}

try {
    browser = await launchBrowser();
    console.log(`  ${process.env.LUC3D_E2E_CHANNEL || 'chromium'} ${browser.version()}`);
    let gaveUp = 0, hardware = false;
    for (const [title, kinds, culprit] of [
        ["The second camera's player gives up", ['closed', 'open'], 'Camera1'],
        ["The first camera's player gives up", ['open', 'closed'], 'Camera0'],
    ]) {
        console.log('\n• ' + title);
        const page = await open(recording(culprit, kinds));
        plays('from the start', await play(page, { from: 0 }), null);
        // the first of these finds the player whole, the next ones find it broken already
        for (const from of [21, 24, 30, 100]) if (plays(`from frame ${from}`, await play(page, { from }), culprit)) gaveUp++;
        const end = await play(page, { from: N - 20, toEnd: true });
        check(!end.playing && end.at >= N - 3 && end.rest.every(n => n === end.at), 'played to the end: it stops there, both on the same frame', end);
        hardware = await page.evaluate(() => window.__hardware);
        await page.context().close();
    }
    console.log('');
    check(gaveUp > 0 || hardware, `the players did give up (${gaveUp} of 8 starts), so the way round them was used`, 'a software decoder should: did Chrome change?');

    console.log('\n• Two videos every player can play');
    const page = await open(recording('fine', ['closed', 'closed']));
    for (const from of [0, 30]) plays(`from frame ${from}`, await play(page, { from }), null);
} finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
