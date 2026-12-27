/**
 * _bench-step-latency.mjs — how long PAUSED stepping takes on a real
 * multi-camera recording, right after pausing playback and after a while
 * paused, and which decoders Chrome gave the playback `<video>` elements.
 *
 * Loads a per-camera session folder (videos + calibration; the .slp files are
 * left out, so only decoding is timed) through the real folder loader, as
 * disk-backed Files, then drives the app's own VideoController:
 *   1. jump to a frame, play PLAY_MS, pause (`pausePlayback`, as the button);
 *   2. wait 300 ms ("right after pausing") or IDLE_S seconds ("after a while
 *      paused": past the step stream's idle close and Chrome's idle suspend
 *      of paused players);
 *   3. ten single steps one way, ten the other (STEP_GAP_MS apart, a person
 *      pressing the key), then 30 steps back back-to-back (a held key).
 * A step's time is `seekToFrame` from call to every shown view drawn.
 * Trials alternate forward-first / back-first, and short / long waits.
 *
 * Also records, through Chrome DevTools' Media domain, every player Chrome
 * made (the `<video>` elements and every WebCodecs decoder) with its decoder
 * name and whether it is a platform (hardware) decoder, and, through a page
 * wrapper of `VideoDecoder`, how many WebCodecs decoders were open whenever a
 * `<video>` was loaded, seeked or played.
 *
 * Not a test (needs a real recording and real Chrome, headed). Usage:
 *     DATASET=<session folder> LABEL=main node tests/e2e/_bench-step-latency.mjs
 *   env: TRIALS=4 (per kind: 4 kinds), PLAY_MS=2000, IDLE_S=20, STEP_GAP_MS=200,
 *        OUT=verify/step-latency (results: OUT/LABEL-<time>.json)
 */
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer } from './lib/harness.mjs';
import { acquireBrowserLock } from '../../scripts/browser-lock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const DATASET = process.env.DATASET;
if (!DATASET || !fs.existsSync(DATASET)) { console.error('set DATASET=<session folder>'); process.exit(2); }
const LABEL = process.env.LABEL || 'run';
const TRIALS = Number(process.env.TRIALS || 4);
const PLAY_MS = Number(process.env.PLAY_MS || 2000);
const IDLE_S = Number(process.env.IDLE_S || 20);
const STEP_GAP_MS = Number(process.env.STEP_GAP_MS || 200);
const OUT = path.resolve(repoRoot, process.env.OUT || 'verify/step-latency');
fs.mkdirSync(OUT, { recursive: true });
const t00 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)}s] ${m}`);

const server = await startServer(repoRoot);
const release = await acquireBrowserLock({ label: '_bench-step-latency ' + LABEL });
let browser;
try {
    browser = await chromium.launch({ headless: false, channel: 'chrome', args: ['--window-size=1500,1000'] });
    const page = await browser.newPage({ viewport: { width: 1480, height: 900 } });
    page.on('pageerror', e => log('pageerror: ' + String(e).slice(0, 300)));
    page.on('console', m => { const t = m.text(); if (/too many|206|Back-step prefetch failed|software/i.test(t)) log('console: ' + t.slice(0, 300)); });

    // Every Chrome media player (a <video> or a WebCodecs decoder): its properties and errors.
    const cdp = await page.context().newCDPSession(page);
    const players = new Map();
    const P = (id) => { if (!players.has(id)) players.set(id, { id, props: {}, events: [], errors: [], msgs: [] }); return players.get(id); };
    cdp.on('Media.playerPropertiesChanged', e => { const p = P(e.playerId); for (const q of e.properties) p.props[q.name] = q.value; });
    cdp.on('Media.playerEventsTriggered', e => { const p = P(e.playerId); for (const v of e.events) p.events.push(v.value); });
    cdp.on('Media.playerErrorsRaised', e => { const p = P(e.playerId); for (const v of e.errors) p.errors.push(JSON.stringify(v).slice(0, 300)); });
    cdp.on('Media.playerMessagesLogged', e => { const p = P(e.playerId); for (const v of e.messages) if (p.msgs.length < 40) p.msgs.push(v.message.slice(0, 200)); });
    await cdp.send('Media.enable');

    // WebCodecs decoders open (constructed, not closed) whenever a <video> loads, seeks or plays.
    await page.addInitScript(() => {
        const W = window.VideoDecoder;
        const open = new Set();
        window.__wc = { open, made: 0, atVideo: [] };
        class Counted extends W {
            constructor(init) {
                const self = { d: null };
                super({ output: init.output, error: (e) => { open.delete(self.d); init.error(e); } });
                self.d = this; open.add(this); window.__wc.made++;
            }
            close() { open.delete(this); return super.close(); }
        }
        Counted.isConfigSupported = W.isConfigSupported.bind(W);
        window.VideoDecoder = Counted;
        const note = (what, el) => { if (el.__lucidBench !== false) window.__wc.atVideo.push({ what, open: open.size, t: performance.now() }); };
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () { note('play', this); return play.apply(this, arguments); };
        const ct = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
        Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { get: ct.get, set(v) { note('seek', this); ct.set.call(this, v); }, configurable: true });
        const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
        Object.defineProperty(HTMLMediaElement.prototype, 'src', { get: src.get, set(v) { if (v) note('load', this); src.set.call(this, v); }, configurable: true });
    });

    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });
    await page.evaluate(() => {
        const inp = document.createElement('input');
        inp.type = 'file'; inp.multiple = true; inp.webkitdirectory = true; inp.id = '__benchDir';
        inp.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(inp);
        setInterval(() => {   // "missing files" style popups: nothing clicks them under automation
            for (const b of document.querySelectorAll('button')) {
                const t = b.textContent.trim();
                if ((t === 'Continue' || t === 'OK' || t === 'Skip') && b.offsetParent !== null) b.click();
            }
        }, 300);
    });
    await page.setInputFiles('#__benchDir', DATASET);
    const load = await page.evaluate(async () => {
        const t0 = performance.now();
        const sl = await import('./loading/session-loader.js');
        const files = Array.from(document.getElementById('__benchDir').files).filter(f => !/\.slp$/i.test(f.name));
        await sl.handleLoadSessionFolderPerCamera(files, false);
        const st = window.__lucid.state;
        return { ms: Math.round(performance.now() - t0), views: st.views.filter(v => v.decoder).length, frames: st.totalFrames, atVideo: window.__wc.atVideo.slice() };
    });
    log(`loaded ${load.views} views, ${load.frames} frames in ${load.ms} ms; WebCodecs open at each <video> load: ${JSON.stringify(load.atVideo.filter(a => a.what === 'load').map(a => a.open))}`);
    if (!(load.views > 0)) throw new Error('no views loaded');
    await page.waitForTimeout(3000);

    const kinds = [];
    for (let i = 0; i < TRIALS; i++) for (const k of [['fwd', false], ['back', false], ['fwd', true], ['back', true]]) kinds.push(k);
    const trials = [];
    let seed = 7; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (let ti = 0; ti < kinds.length; ti++) {
        const [first, idle] = kinds[ti];
        const start = 2000 + Math.floor(rnd() * (load.frames - 6000));
        const r = await page.evaluate(async ({ start, first, idleMs, PLAY_MS, STEP_GAP_MS }) => {
            const vc = window.__lucid.videoController;
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const step = async (f) => { const t = performance.now(); await vc.seekToFrame(f); return performance.now() - t; };
            await vc.seekToFrame(start);
            await sleep(500);
            window.__wc.atVideo.length = 0;
            const openAtPlay = window.__wc.open.size;
            vc.startPlayback();
            await sleep(PLAY_MS);
            const playStart = window.__wc.atVideo.slice();
            const tp = performance.now();
            vc.pausePlayback();
            await vc.seekToFrame(vc.state.currentFrame);   // waits for the pause's own redraw (then a cache hit)
            const pauseMs = performance.now() - tp;
            const p = vc.state.currentFrame;
            await sleep(idleMs);
            const out = { start, p, first, idle: idleMs > 1000, pauseMs, openAtPlay, playStart, single1: [], single2: [], held: [] };
            let f = p;
            const dir1 = first === 'fwd' ? 1 : -1;
            for (let i = 0; i < 10; i++) { f += dir1; out.single1.push(await step(f)); await sleep(STEP_GAP_MS); }
            for (let i = 0; i < 10; i++) { f -= dir1; out.single2.push(await step(f)); await sleep(STEP_GAP_MS); }
            const th = performance.now();
            for (let i = 0; i < 30; i++) { f -= 1; out.held.push(await step(f)); }
            out.heldTotalMs = performance.now() - th;
            out.openAfter = window.__wc.open.size;
            return out;
        }, { start, first, idleMs: idle ? IDLE_S * 1000 : 300, PLAY_MS, STEP_GAP_MS });
        const seeks = r.playStart.filter(a => a.what !== 'load');
        log(`trial ${ti + 1}/${kinds.length} ${first}-first ${idle ? 'idle' : 'now'} @${r.p}: pause ${r.pauseMs.toFixed(0)} ms, first step ${r.single1[0].toFixed(0)} ms, held 30 back ${r.heldTotalMs.toFixed(0)} ms; WebCodecs open at play start ${r.openAtPlay}, at <video> seek/play ${JSON.stringify(seeks.map(a => a.open))}`);
        trials.push(r);
    }

    const q = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
    const sum = (a) => ({ n: a.length, median: +q(a, 0.5).toFixed(1), p90: +q(a, 0.9).toFixed(1), max: +Math.max(...a).toFixed(1) });
    const pick = (fn) => trials.flatMap(fn);
    const groups = {};
    for (const idle of [false, true]) {
        const T = trials.filter(t => t.idle === idle), w = idle ? 'idle' : 'now';
        groups[`${w} first step fwd`] = sum(T.filter(t => t.first === 'fwd').map(t => t.single1[0]));
        groups[`${w} first step back`] = sum(T.filter(t => t.first === 'back').map(t => t.single1[0]));
        groups[`${w} single fwd`] = sum(T.flatMap(t => t.first === 'fwd' ? t.single1 : t.single2));
        groups[`${w} single back`] = sum(T.flatMap(t => t.first === 'back' ? t.single1 : t.single2));
        groups[`${w} held back (per step)`] = sum(T.flatMap(t => t.held));
        groups[`${w} held back (30 steps, total)`] = sum(T.map(t => t.heldTotalMs));
    }
    groups['pause redraw'] = sum(pick(t => [t.pauseMs]));
    const playStartOpen = pick(t => t.playStart.filter(a => a.what !== 'load').map(a => a.open));
    const pl = [...players.values()];
    const media = {
        players: pl.length,
        byDecoder: pl.reduce((m, p) => { const k = (p.props.kVideoDecoderName || '?') + (p.props.kIsPlatformVideoDecoder === true || p.props.kIsPlatformVideoDecoder === 'true' ? ' (platform)' : ''); m[k] = (m[k] || 0) + 1; return m; }, {}),
        withErrors: pl.filter(p => p.errors.length).map(p => ({ id: p.id, decoder: p.props.kVideoDecoderName, errors: p.errors.slice(0, 3) })).slice(0, 20),
        eventKinds: [...new Set(pl.flatMap(p => p.events))].slice(0, 40),
    };
    const result = { label: LABEL, dataset: path.basename(DATASET), trials: trials.length, PLAY_MS, IDLE_S, STEP_GAP_MS, load: { ms: load.ms, views: load.views, openAtLoads: load.atVideo.filter(a => a.what === 'load').map(a => a.open) }, groups, playStartOpenMax: Math.max(0, ...playStartOpen), media, raw: trials, playersRaw: pl };
    const file = path.join(OUT, `${LABEL}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify(result, null, 1));
    console.log('\n' + Object.entries(groups).map(([k, v]) => `${k.padEnd(34)} n=${String(v.n).padStart(3)} median ${String(v.median).padStart(7)} ms  p90 ${String(v.p90).padStart(7)} ms  max ${String(v.max).padStart(7)} ms`).join('\n'));
    console.log(`\nWebCodecs decoders open at a <video> seek/play during play start: max ${result.playStartOpenMax}`);
    console.log('Chrome media players by decoder: ' + JSON.stringify(media.byDecoder));
    if (media.withErrors.length) console.log('players with errors: ' + JSON.stringify(media.withErrors).slice(0, 1500));
    console.log('wrote ' + file);
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
    release();
}
