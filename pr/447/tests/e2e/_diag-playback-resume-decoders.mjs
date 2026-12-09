/**
 * _diag-playback-resume-decoders.mjs — investigation tool, not a test.
 *
 * When does a playback `<video>` pick a video decoder again after it loaded,
 * and is a playback claim (`claimPlaybackDecoders`) open at that moment?
 * Logs Chrome's media log (DevTools Media domain: "Selected … for video
 * decoding", suspend/resume events) next to every seek / play() / load the app
 * makes on a playback `<video>`, with the claim state and a short stack.
 *
 * Sequence (as the B50 harness's held-back stage): jump, 1 s, play 2 s, pause,
 * PAUSE_MS, 30 back-steps back to back, 0.5 s; 4 trials. PAUSE_MS=20000 lets
 * Chrome suspend the paused `<video>`s first.
 *
 * Run: PAUSE_MS=300 node tests/e2e/_diag-playback-resume-decoders.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const PAUSE_MS = Number(process.env.PAUSE_MS || 300);
const TRIALS = Number(process.env.TRIALS || 4);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-resume-'));
const vid = path.join(tmp, 'cam.mp4');
const ff = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x512:rate=60',
    '-frames:v', '7200', '-c:v', 'libx264', '-bf', '0', '-g', '250', '-keyint_min', '250', '-sc_threshold', '0',
    '-pix_fmt', 'yuv420p', vid]);
if (ff.status !== 0) { console.log('SKIP — no ffmpeg'); process.exit(0); }

const server = await startServer(repoRoot);
const CAMS = ['cam0', 'cam1', 'cam2', 'cam3', 'cam4', 'cam5', 'cam6', 'cam7'];
let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const cdp = await page.context().newCDPSession(page);
    const log = [];   // [wallMs, who, text]
    const vidOf = new Map(); let nV = 0;
    const isVideo = new Set();
    const name = (id) => isVideo.has(id) ? 'V' + (vidOf.has(id) ? vidOf.get(id) : (vidOf.set(id, nV++), vidOf.get(id))) : 'wc';
    cdp.on('Media.playerPropertiesChanged', e => { for (const q of e.properties) if (q.name === 'kRendererName') isVideo.add(e.playerId); });
    cdp.on('Media.playerMessagesLogged', e => { const t = Date.now(); for (const m of e.messages) if (/^Selected|TooMany|206/.test(m.message)) log.push([t, name(e.playerId), 'media: ' + m.message.slice(0, 60)]); });
    cdp.on('Media.playerEventsAdded', e => { for (const v of e.events) if (!/kDurationChanged|kBuffering|kVideoSizeChanged|kTimeUpdate/.test(v.value)) log.push([v.timestamp * 1000, name(e.playerId), 'event: ' + v.value.slice(0, 80)]); });
    await cdp.send('Media.enable');

    await page.addInitScript(() => {
        const L = window.__vlog = [];
        const V = () => window.__lucidVideoMod;
        const note = (el, what) => {
            if (!el.__lucidPlayback) return;
            const claim = V() ? V().playbackClaimOpen() : null;
            const st = String(new Error().stack).split('\n').slice(3, 7).map(s => s.trim().replace(/^at /, '').replace(/\(http[^)]*\/([^/]+:\d+):\d+\)/, '($1)')).join(' < ');
            L.push([Date.now(), el.__lucidPlayback, what + ' claim=' + claim + ' paused=' + el.paused + ' | ' + st]);
        };
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () { note(this, 'play()'); return play.apply(this, arguments); };
        const ct = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
        Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { configurable: true, get: ct.get,
            set(v) { note(this, 'seek ' + Number(v).toFixed(3)); ct.set.call(this, v); } });
        const load = HTMLMediaElement.prototype.load;
        HTMLMediaElement.prototype.load = function () { note(this, 'load()'); return load.apply(this, arguments); };
    });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO && window.SleapIO.MediaBunnyVideoBackend, null, { timeout: 30000 });
    await page.evaluate(() => { const i = document.createElement('input'); i.type = 'file'; i.id = '__vid'; document.body.appendChild(i); });
    await page.setInputFiles('#__vid', vid);
    const loadT = await page.evaluate(async (CAMS) => {
        window.__lucidVideoMod = await import('./loading/video.js');
        const loader = await import('./loading/session-loader.js');
        const blob = document.getElementById('__vid').files[0];
        const files = CAMS.map(cn => { const f = new File([blob], 'video.mp4', { type: 'video/mp4' }); Object.defineProperty(f, 'webkitRelativePath', { value: `S/${cn}/video.mp4` }); return f; });
        const t0 = Date.now();
        await loader.handleLoadSessionFolderPerCamera(files, false);
        window.__lucid.state.views.forEach((v, i) => { if (v.decoder && v.decoder._videoEl) v.decoder._videoEl.__lucidPlayback = 'el' + i; });
        return t0;
    }, CAMS);
    log.push([Date.now(), '--', 'loaded']);

    for (let k = 0; k < TRIALS; k++) {
        const marks = await page.evaluate(async ({ k, PAUSE_MS }) => {
            const vc = window.__lucid.videoController, st = window.__lucid.state, M = [];
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const raf = () => new Promise(r => requestAnimationFrame(r));
            const mark = (s) => M.push([Date.now(), '--', s]);
            mark(`trial ${k}: jump`); await vc.seekToFrame(1500 + 1100 * k); mark('jump done'); await sleep(1000);
            mark('play'); vc.startPlayback(); await sleep(2000); vc.stopPlayback(); mark('paused');
            await sleep(PAUSE_MS);
            mark('30 back-steps'); const t0 = performance.now();
            for (let i = 0; i < 30; i++) { const target = st.currentFrame - 1; vc.scrubToFrame(target);
                while (!(st.currentFrame === target && !vc._isSeeking)) { await raf(); } }
            mark(`back-steps done ${(performance.now() - t0).toFixed(0)} ms`); await sleep(500);
            return M;
        }, { k, PAUSE_MS });
        log.push(...marks);
    }
    await new Promise(r => setTimeout(r, 1500));   // media log batches ~1 s
    log.push(...await page.evaluate(() => window.__vlog));
    log.sort((a, b) => a[0] - b[0]);
    const t0 = loadT;
    let last = null, rep = 0;
    const flush = () => { if (last && rep > 0) console.log(`        … ×${rep + 1}`); };
    for (const [t, who, s] of log) {
        const key = who.replace(/\d+$/, '') + s.replace(/[\d.]+/g, '#').slice(0, 40);
        if (last === key) { rep++; continue; }
        flush(); last = key; rep = 0;
        console.log(`${((t - t0) / 1000).toFixed(2).padStart(7)} ${who.padEnd(5)} ${s}`);
    }
    flush();
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
}
