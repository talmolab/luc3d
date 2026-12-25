/**
 * _diag-step-decoder-count.mjs — the page's raw WebCodecs decoders next to
 * LUC3D's own count of stepping decoders (`openStepDecoderCount`), while a
 * person plays, scrubs the seekbar (which stops playback), hovers it (seekbar
 * previews: `peekFrame`) and steps.
 *
 * Samples every 5 ms in the page: raw open (`VideoDecoder`s constructed and not
 * closed, the browser's own state), LUC3D's count, its budget
 * (`stepDecoderBudget`), and the raw decoders closed in the last 500 ms (Chrome
 * frees a closed decoder's slot late: an open one plus a recently closed one
 * is what Chrome's cap sees). Each raw decoder keeps the stack it was made from,
 * so one LUC3D does not count can be traced. Also counts the `<video>`
 * elements with a source (playback ones and peekFrame's `_peekEl`).
 *
 * Not a test (needs a real recording and real Chrome, headed). Usage:
 *     DATASET=<session folder> LABEL=main node tests/e2e/_diag-step-decoder-count.mjs
 *   env: CYCLES=4, RANDOM_S=<s> (random actions instead of the cycles), SEED=11, PLAY_MS=2000, OUT=verify/step-decoder-count,
 *        FAIL_AT=<n> (refuse a decoder made while n raw decoders are open or
 *        closed in the last FREE_MS, as Chrome's cap would; 0 = never),
 *        NO_REUSE=1 (window.LUCID_STEP_DECODER_REUSE = false: stepping decoders closed, not reused),
 *        URL=<app url> (default: served from this tree), CHROME_PATH=<chrome binary>, CHROME_ARGS='[json]'
 *        (in a container: the app served there, its Chrome with Wayland flags).
 *   Prints, from Chrome's media log (DevTools Media domain), which decoder every player got
 *   (VA-API, or software such as dav1d) and how many were refused for too many decoders.
 *        SLOW_MS=<ms> (hand out at most one decoded frame per SLOW_MS per decoder, as a
 *        slower or busier GPU does; 0 = full speed)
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
const CYCLES = Number(process.env.CYCLES || 4);
const PLAY_MS = Number(process.env.PLAY_MS || 2000);
const FAIL_AT = Number(process.env.FAIL_AT || 0);
const FREE_MS = Number(process.env.FREE_MS || 500);
const SLOW_MS = Number(process.env.SLOW_MS || 0);
const NO_REUSE = process.env.NO_REUSE === '1';
const OUT = path.resolve(repoRoot, process.env.OUT || 'verify/step-decoder-count');
fs.mkdirSync(OUT, { recursive: true });
const t00 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)}s] ${m}`);

const server = process.env.URL ? { port: 0, kill() {} } : await startServer(repoRoot);
const release = await acquireBrowserLock({ label: '_diag-step-decoder-count ' + LABEL });
let browser;
try {
    const extra = JSON.parse(process.env.CHROME_ARGS || '[]');
    browser = await chromium.launch(Object.assign({ headless: false, args: ['--window-size=1500,1000', ...extra] },
        process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }));
    const page = await browser.newPage({ viewport: { width: 1480, height: 900 } });
    page.on('pageerror', e => log('pageerror: ' + String(e).slice(0, 300)));
    let tooMany = 0, tooManyByKind = {};
    page.on('console', m => { const t = m.text(); if (/too many decoders/.test(t)) { tooMany++; const k = t.replace(/ for frame \d+/, '').replace(/\[video\] /, '').slice(0, 40); tooManyByKind[k] = (tooManyByKind[k] || 0) + 1; } if (/too many|Preview decode failed|Back-step prefetch failed|software/i.test(t)) log('console: ' + t.slice(0, 200)); });
    // one media-log player per <video> or WebCodecs decoder: which decoder Chrome gave it
    const cdp = await page.context().newCDPSession(page);
    const players = new Map();
    const P = (id) => { if (!players.has(id)) players.set(id, { id, t: Date.now(), props: {}, errors: [] }); return players.get(id); };
    cdp.on('Media.playerPropertiesChanged', e => { const p = P(e.playerId); for (const q of e.properties) p.props[q.name] = q.value; });
    cdp.on('Media.playerErrorsRaised', e => { const p = P(e.playerId); for (const v of e.errors) p.errors.push(JSON.stringify(v).slice(0, 200)); });
    await cdp.send('Media.enable').catch(() => {});

    await page.addInitScript(({ FAIL_AT, FREE_MS, SLOW_MS, NO_REUSE }) => {
        if (NO_REUSE) window.LUCID_STEP_DECODER_REUSE = false;
        const W = window.VideoDecoder;
        const all = new Set();
        const closes = [];
        const D = window.__vd = { made: 0, refused: 0, all, closes, failAt: FAIL_AT, freeMs: FREE_MS, slowMs: SLOW_MS };
        const isOpen = (d) => { try { return d.state !== 'closed'; } catch (_) { return false; } };
        D.open = () => { for (const d of all) if (!isOpen(d)) { all.delete(d); closes.push(performance.now()); } return all.size; };
        D.recent = () => { const now = performance.now(); while (closes.length && closes[0] < now - FREE_MS) closes.shift(); return closes.length; };
        class Counted extends W {
            constructor(init) {
                const self = { d: null, closed: false, gen: 0 };
                let q = Promise.resolve();
                const output = (f) => {
                    if (!D.slowMs) return init.output(f);
                    const gen = self.gen;   // dropped once reset(), as Chrome drops outputs from before a reset
                    q = q.then(() => new Promise(r => setTimeout(r, gen === self.gen ? D.slowMs : 0)))
                        .then(() => { if (self.d.state === 'closed' || gen !== self.gen) f.close(); else init.output(f); });
                };
                super({ output, error: (e) => { init.error(e); } });
                self.d = this; D.made++;
                this.reset = function () { self.gen++; return W.prototype.reset.call(this); };
                this.__stack = new Error().stack.split('\n').slice(2, 9).map(s => s.trim()).join(' | ');
                this.__t = performance.now();
                all.add(this);
                if (D.failAt > 0 && D.open() - 1 + D.recent() >= D.failAt) {
                    // as Chrome's cap: the error arrives after configure, the decoder closes
                    D.refused++;
                    const cfg = this.configure.bind(this);
                    this.configure = (c) => { cfg(c); queueMicrotask(() => { try { super.close(); } catch (_) {} init.error(new DOMException('Decoder initialization failed, too many decoders in use.', 'EncodingError')); }); };
                }
            }
        }
        Counted.isConfigSupported = W.isConfigSupported.bind(W);
        window.VideoDecoder = Counted;
    }, { FAIL_AT, FREE_MS, SLOW_MS, NO_REUSE });

    await page.goto(process.env.URL || `http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });
    await page.evaluate(() => {
        const inp = document.createElement('input');
        inp.type = 'file'; inp.multiple = true; inp.webkitdirectory = true; inp.id = '__benchDir';
        inp.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(inp);
        setInterval(() => {
            for (const b of document.querySelectorAll('button')) {
                const t = b.textContent.trim();
                if ((t === 'Continue' || t === 'OK' || t === 'Skip') && b.offsetParent !== null) b.click();
            }
        }, 300);
    });
    await page.setInputFiles('#__benchDir', DATASET);
    const load = await page.evaluate(async () => {
        const sl = await import('./loading/session-loader.js');
        const files = Array.from(document.getElementById('__benchDir').files).filter(f => !/\.slp$/i.test(f.name) && !/(^|\/)\./.test(f.webkitRelativePath || f.name));
        await sl.handleLoadSessionFolderPerCamera(files, false);
        const st = window.__lucid.state;
        return { views: st.views.filter(v => v.decoder).length, frames: st.totalFrames };
    });
    log(`loaded ${load.views} views, ${load.frames} frames`);
    await page.waitForTimeout(3000);

    // Sampler: every 5 ms, raw vs counted.
    await page.evaluate(async () => {
        const V = await import('./loading/video.js');
        const D = window.__vd;
        D.samples = [];
        D.untracked = [];
        D.phase = 'idle';
        setInterval(() => {
            const raw = D.open(), counted = V.openStepDecoderCount(), recent = D.recent();
            const videos = Array.from(document.querySelectorAll('video')).filter(v => v.currentSrc || v.src).length;
            const s = { t: performance.now(), wall: Date.now(), phase: D.phase, raw, counted, recent, budget: V.stepDecoderBudget(), videos, claim: V.playbackClaimOpen() };
            D.samples.push(s);
            if (raw > counted && D.untracked.length < 40) {
                // which raw decoders, and their stacks (the newest ones first)
                const list = Array.from(D.all).sort((a, b) => b.__t - a.__t).slice(0, raw - counted).map(d => ({ age: +(performance.now() - d.__t).toFixed(0), stack: d.__stack }));
                D.untracked.push({ t: s.t, phase: s.phase, raw, counted, list });
            }
        }, 5);
    });

    const box = await page.locator('#seekbar').boundingBox();
    const y = box.y + box.height / 2;
    const xAt = (frac) => box.x + box.width * frac;
    let seed = Number(process.env.SEED || 11); const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    const phase = (p) => page.evaluate((p) => { window.__vd.phase = p; }, p);

    // RANDOM_S=<s>: instead of the cycles, that long of random actions a person might take,
    // 100-700 ms apart: click the seekbar, drag it, hover it, step, jump 10, play / pause.
    const RANDOM_S = Number(process.env.RANDOM_S || 0);
    const counts = {};
    const tEnd = Date.now() + RANDOM_S * 1000;
    while (RANDOM_S > 0 && Date.now() < tEnd) {
        const a = rnd();
        const act = a < 0.15 ? 'click' : a < 0.25 ? 'drag' : a < 0.45 ? 'hover' : a < 0.65 ? 'back' : a < 0.75 ? 'fwd' : a < 0.82 ? 'back10' : a < 0.9 ? 'fwd10' : 'playpause';
        counts[act] = (counts[act] || 0) + 1;
        await phase(act);
        if (act === 'click') { await page.mouse.move(xAt(0.05 + 0.9 * rnd()), y); await page.mouse.down(); await page.mouse.up(); }
        else if (act === 'drag') { await page.mouse.move(xAt(0.05 + 0.9 * rnd()), y); await page.mouse.down(); for (let i = 0; i < 4; i++) { await page.mouse.move(xAt(0.05 + 0.9 * rnd()), y, { steps: 3 }); await page.waitForTimeout(80); } await page.mouse.up(); }
        else if (act === 'hover') { for (let i = 0; i < 3; i++) { await page.mouse.move(xAt(rnd()), y); await page.waitForTimeout(120); } }
        else {
            await page.mouse.move(box.x + box.width / 2, box.y - 200);
            if (act === 'back') { const n = 1 + Math.floor(rnd() * 6); for (let i = 0; i < n; i++) { await page.keyboard.press('ArrowLeft'); await page.waitForTimeout(40); } }
            else if (act === 'fwd') { const n = 1 + Math.floor(rnd() * 4); for (let i = 0; i < n; i++) { await page.keyboard.press('ArrowRight'); await page.waitForTimeout(60); } }
            else if (act === 'back10') await page.keyboard.press('Shift+ArrowLeft');
            else if (act === 'fwd10') await page.keyboard.press('Shift+ArrowRight');
            else await page.keyboard.press(' ');
        }
        await page.waitForTimeout(100 + Math.floor(rnd() * 600));
    }
    if (RANDOM_S > 0) {
        await page.evaluate(() => window.__lucid.videoController.stopPlayback());
        await page.waitForTimeout(1500);
        log('random actions: ' + JSON.stringify(counts));
    }

    for (let c = 0; c < (RANDOM_S > 0 ? 0 : CYCLES); c++) {
        const start = 2000 + Math.floor(rnd() * (load.frames - 6000));
        await phase('jump');
        await page.evaluate((f) => window.__lucid.videoController.seekToFrame(f), start);
        await page.waitForTimeout(600);
        await phase('play');
        await page.evaluate(() => window.__lucid.videoController.startPlayback());
        // hover the seekbar while it plays (previews)
        for (let i = 0; i < 4; i++) { await page.mouse.move(xAt(rnd()), y); await page.waitForTimeout(PLAY_MS / 4); }
        // press on the seekbar: stops playback and scrubs; drag a little
        await phase('scrub');
        await page.mouse.move(xAt(0.2 + 0.6 * rnd()), y);
        await page.mouse.down();
        for (let i = 0; i < 6; i++) { await page.mouse.move(xAt(0.1 + 0.8 * rnd()), y, { steps: 3 }); await page.waitForTimeout(120); }
        await page.mouse.up();
        // keep hovering (previews) while the scrub lands
        await phase('hover');
        for (let i = 0; i < 8; i++) { await page.mouse.move(xAt(rnd()), y); await page.waitForTimeout(150); }
        await page.mouse.move(box.x + box.width / 2, box.y - 200);   // off the seekbar: preview hidden
        await phase('steps');
        for (let i = 0; i < 5; i++) { await page.keyboard.press('ArrowRight'); await page.waitForTimeout(150); }
        for (let i = 0; i < 20; i++) { await page.keyboard.press('ArrowLeft'); await page.waitForTimeout(30); }
        await page.waitForTimeout(1500);
        const r = await page.evaluate(async () => {
            const V = await import('./loading/video.js');
            const D = window.__vd, S = D.samples;
            const max = (k, ph) => Math.max(0, ...S.filter(s => !ph || s.phase === ph).map(s => s[k]));
            return {
                made: D.made, refused: D.refused,
                maxRaw: max('raw'), maxCounted: max('counted'), maxRawMinusCounted: Math.max(0, ...S.map(s => s.raw - s.counted)),
                maxRawPlusRecent: Math.max(0, ...S.map(s => s.raw + s.recent)), maxVideos: max('videos'), budget: S.length ? S[S.length - 1].budget : null,
                overBudget: S.filter(s => s.counted > s.budget).length,
                gate: V.stepGateStats ? Object.assign(V.stepGateStats(), V.stepDecoderReuseStats ? { reuse: V.stepDecoderReuseStats() } : {}) : null,
            };
        });
        log(`cycle ${c + 1}/${CYCLES} @${start}: tooMany ${tooMany} ${JSON.stringify(r)}`);
    }

    const res = await page.evaluate(async () => {
        const D = window.__vd;
        const V = await import('./loading/video.js');
        return { made: D.made, refused: D.refused, samples: D.samples, untracked: D.untracked, gate: V.stepGateStats ? Object.assign(V.stepGateStats(), V.stepDecoderReuseStats ? { reuse: V.stepDecoderReuseStats() } : {}) : null };
    });
    const S = res.samples;
    const byPhase = {};
    for (const s of S) {
        const p = byPhase[s.phase] || (byPhase[s.phase] = { n: 0, overBudget: 0, maxRaw: 0, maxCounted: 0, maxRawMinusCounted: 0, maxRawPlusRecent: 0, maxVideos: 0, maxRawPlusRecentPlusVideos: 0 });
        p.n++;
        if (s.counted > s.budget) p.overBudget++;
        p.maxRaw = Math.max(p.maxRaw, s.raw);
        p.maxCounted = Math.max(p.maxCounted, s.counted);
        p.maxRawMinusCounted = Math.max(p.maxRawMinusCounted, s.raw - s.counted);
        p.maxRawPlusRecent = Math.max(p.maxRawPlusRecent, s.raw + s.recent);
        p.maxVideos = Math.max(p.maxVideos, s.videos);
        p.maxRawPlusRecentPlusVideos = Math.max(p.maxRawPlusRecentPlusVideos, s.raw + s.recent + s.videos);
    }
    const file = path.join(OUT, `${LABEL}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify({ label: LABEL, dataset: path.basename(DATASET), CYCLES, PLAY_MS, FAIL_AT, FREE_MS, SLOW_MS, NO_REUSE, gate: res.gate, tooMany, tooManyByKind, players: [...players.values()], made: res.made, refused: res.refused, byPhase, untracked: res.untracked, samples: S }, null, 0));
    console.log('\nby phase: ' + JSON.stringify(byPhase, null, 1));
    console.log('gate: ' + JSON.stringify(res.gate, null, 0));
    const byDec = {};
    for (const p of players.values()) { const k = (p.props.kVideoDecoderName || '?') + (String(p.props.kIsPlatformVideoDecoder) === 'true' ? ' (platform)' : ''); byDec[k] = (byDec[k] || 0) + 1; }
    console.log('players by decoder: ' + JSON.stringify(byDec) + '; with errors: ' + [...players.values()].filter(p => p.errors.length).length);
    console.log('too many decoders: ' + tooMany + ' ' + JSON.stringify(tooManyByKind));
    console.log(`made ${res.made}, refused (FAIL_AT=${FAIL_AT}) ${res.refused}; samples with raw > counted: ${res.untracked.length}`);
    for (const u of res.untracked.slice(0, 6)) console.log(JSON.stringify(u).slice(0, 1500));
    console.log('wrote ' + file);
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
    release();
}
