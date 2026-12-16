/**
 * _bench-image-stages.mjs — where the time goes in one image ID-switch check (Tracks ▸ Check
 * ID Switches (Images)), stage by stage, with how busy each resource is. Measurement only:
 * the app is unchanged; page-side wrappers time it (_bench-image-stages.instrument.page.js,
 * installed before the app loads; _bench-image-stages.page.js, the runners).
 *
 * Loads a per-camera session folder in real Chrome (headed: run under the browser lock),
 * Track All + Triangulate All, then (STEPS=, comma-separated; default all but crop):
 *   first     one modal run, cache cold (the page's first: model compile included)
 *   modal     REPS x: modal cold, modal warm (cache kept), direct cold (no dialog: UI cost; NODIRECT=1 skips)
 *   stub      REPS x: modal with a stand-in model (decode + crop alone)
 *   replay    REPS x: decode replay (the last run's frames, per camera, nothing else)
 *   model     the model alone, batches of 8/16/32/64 back to back
 *   crop      one crop worker cutting one camera's frames, each way it can (CROPOPTS='{...}')
 *   profile   one more cold modal run under the CDP CPU profiler (main thread self time)
 *
 *   DATASET=<session folder> NANIMALS=3 LABEL=cd1 REPS=2 node tests/e2e/_bench-image-stages.mjs
 *   node tests/e2e/_bench-image-stages.aggregate.mjs scratch/image-stages/<LABEL>-<stamp>   (tables)
 * Output: BENCH_OUT (default <repo>/scratch/image-stages, gitignored)/<LABEL>-<stamp>/:
 * run-*.json raw, summary.json, report.txt. On a Mac each run records the power source and
 * Low Power Mode: never pool AC and battery runs.
 *
 * A/B: REPO=<another checkout or an unpacked `git archive` of the base> serves that copy's app
 * with this bench; run base and branch alternately in ONE rig run, so both see the same load.
 * Other knobs: DEVICE=cpu (CPU model workers), CPU_WORKERS=n, EXCLUDE=<regex of files to skip>,
 * CHROME_PATH=<chrome binary> (else Playwright's channel 'chrome'), CHROME_ARGS='<more flags>' (on
 * Linux, HEVC needs hardware decoding: e.g. '--enable-features=AcceleratedVideoDecodeLinuxGL'), USE_CORE=1 (playwright-core
 * from wherever node resolves it, without the harness's download cache: for a machine with
 * only the bench copied over).
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { analyzeRun, describe } from './_bench-image-stages.analyze.mjs';
import { execSync } from 'node:child_process';
// The Mac's power source and Low Power Mode, recorded with every run (on battery it may run slower).
const power = () => {
    if (process.platform !== 'darwin') return null;
    try {
        const b = execSync('pmset -g batt', { encoding: 'utf8' }), lp = /lowpowermode\s+(\d)/.exec(execSync('pmset -g', { encoding: 'utf8' }));
        return { source: /'AC Power'/.test(b) ? 'AC' : /'Battery Power'/.test(b) ? 'battery' : 'unknown',
                 charge: (/(\d+)%/.exec(b) || [])[1] ? Number(/(\d+)%/.exec(b)[1]) : null, lowPowerMode: lp ? lp[1] === '1' : null };
    } catch { return null; }
};

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.REPO || path.resolve(here, '..', '..');
const { pathToFileURL } = await import('node:url');
const H = await import(pathToFileURL(path.join(REPO, 'tests/e2e/lib/harness.mjs')).href);
const { startServer } = H;
// USE_CORE=1 (the VM): playwright-core from the bench folder's node_modules, no CDN disk cache
const launchBrowser = process.env.USE_CORE ? async (o) => (await import('playwright-core')).chromium.launch(o) : H.launchBrowser;
const { answerTrackSetup } = await import(pathToFileURL(path.join(REPO, 'tests/e2e/fixtures/track-setup.js')).href);
// DEVICE=cpu forces the CPU model workers (opts.device); CPU_WORKERS=n their count
const EMB = Object.assign({}, process.env.DEVICE ? { device: process.env.DEVICE } : {}, process.env.CPU_WORKERS ? { cpuWorkers: Number(process.env.CPU_WORKERS) } : {});

const DATASET = process.env.DATASET;
if (!DATASET) throw new Error('DATASET=<session folder>');
const NANIMALS = String(process.env.NANIMALS || 2);
const LABEL = process.env.LABEL || path.basename(DATASET);
const REPS = Number(process.env.REPS || 2);
const STEPS = (process.env.STEPS || 'first,modal,stub,replay,model,profile').split(',');
const EXCLUDE = new RegExp(process.env.EXCLUDE || '(^|/)\\.|/troubleshooting/|static\\.externals|\\.proofread\\.slp$|reprojections');
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.join(process.env.BENCH_OUT || path.join(here, '..', '..', 'scratch', 'image-stages'), `${LABEL}-${stamp}`);
fs.mkdirSync(OUT, { recursive: true });
const report = fs.createWriteStream(path.join(OUT, 'report.txt'));
const clock = () => new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const log = (m) => { const l = `[${clock()}] ${m}\n`; process.stdout.write(l); report.write(l); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = await startServer(REPO, { port: process.env.PORT ? Number(process.env.PORT) : 0 });
const summary = { dataset: DATASET, emb: EMB, nanimals: NANIMALS, repoHead: null, runs: [], ceilings: {} };
try { summary.repoHead = fs.readFileSync(path.join(REPO, '.git'), 'utf8'); } catch { /* worktree: .git is a file */ }
const save = () => fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 1));
let browser;
try {
    browser = await launchBrowser({ headless: false, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
        args: ['--window-size=1500,950', '--enable-unsafe-webgpu', '--js-flags=--expose-gc',
            ...(process.env.CHROME_ARGS ? process.env.CHROME_ARGS.split(' ').filter(Boolean) : [])] });
    const page = await browser.newPage({ viewport: { width: 1480, height: 860 } });
    page.on('pageerror', (e) => log('pageerror: ' + String(e).slice(0, 300)));
    page.on('console', (m) => { const t = m.text(); if (/\[ID switches|\[image-embedder|\[id-switch/.test(t)) log('console: ' + t.slice(0, 500)); });
    await page.addInitScript({ content: fs.readFileSync(path.join(here, '_bench-image-stages.instrument.page.js'), 'utf8') });
    await answerTrackSetup(page, NANIMALS);
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 60000 });
    summary.browser = await page.evaluate(() => navigator.userAgent);
    await page.evaluate(async () => {
        const st = await import('./ui/settings.js');
        st.setTrackingThresholds({ autoImageSwitchCheck: 0 });
        const inp = document.createElement('input');
        inp.type = 'file'; inp.multiple = true; inp.webkitdirectory = true; inp.id = '__dir';
        inp.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(inp);
    });
    await page.setInputFiles('#__dir', DATASET);
    let t0 = Date.now();
    await page.evaluate((src) => {
        window.__load = { done: false, err: null };
        (async () => {
            try {
                const sl = await import('./loading/session-loader.js');
                const ex = new RegExp(src);
                const files = Array.from(document.getElementById('__dir').files).filter((f) => !ex.test(f.webkitRelativePath || f.name));
                await sl.handleLoadSessionFolderPerCamera(files, false);
                window.__load.done = true;
            } catch (e) { window.__load.err = String((e && e.stack) || e).slice(0, 600); }
        })();
    }, EXCLUDE.source);
    await page.waitForFunction(() => window.__load.done || window.__load.err, null, { timeout: 30 * 60000, polling: 1000 });
    const lerr = await page.evaluate(() => window.__load.err);
    if (lerr) throw new Error('load failed: ' + lerr);
    log(`loaded in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await sleep(2000);
    // Track All + Triangulate All through the toolbar (status line says when each is done)
    const waitStatus = async (re, what) => {
        const prev = await page.evaluate(() => document.getElementById('statusText').textContent);
        return async () => {
            const t = Date.now();
            for (;;) {
                const s = await page.evaluate(() => ({ status: document.getElementById('statusText').textContent,
                    hidden: document.getElementById('loadingOverlay').classList.contains('hidden') })).catch(() => null);
                if (s && s.hidden && s.status !== prev && re.test(s.status)) { log(`${what}: ${s.status.slice(0, 160)} (${((Date.now() - t) / 1000).toFixed(0)} s)`); return; }
                if (Date.now() - t > 60 * 60000) throw new Error(what + ' timed out');
                await sleep(1000);
            }
        };
    };
    let done = await waitStatus(/Assigned \d+ identities/, 'Track All');
    await page.evaluate(() => document.getElementById('tbTrackAll').click());
    await done();
    await page.evaluate(async () => (await import('./ui/settings.js')).setDefaultTriangulationMethod('dlt'));
    done = await waitStatus(/^(Triangulated|Grouped) /, 'Triangulate All');
    await page.evaluate(() => document.getElementById('tbTriangulateAll').click());
    await done();
    await sleep(1500);
    summary.session = await page.evaluate(() => {
        const s = window.__lucid.state.session; let groups = 0; for (const [, gs] of s.instanceGroups) groups += gs.length;
        return { identities: s.identities.length, frames: s.instanceGroups.size, groups, fps: window.__lucid.state.fps,
                 views: window.__lucid.state.views.length, lazy: !!s.lazyLoader };
    });
    log('session: ' + JSON.stringify(summary.session));
    // A camera whose video did not open is no view (on Linux, Chrome plays HEVC only with hardware decoding):
    // stop here rather than time a check with nothing to crop.
    if (!(summary.session.views > 0)) throw new Error(`no camera's video opened (views ${summary.session.views}): check the browser can decode this recording's codec`);
    await page.evaluate(fs.readFileSync(path.join(here, '_bench-image-stages.page.js'), 'utf8'));
    save();

    let n = 0;
    const run = async (name, opts, cdp) => {
        await page.bringToFront();
        const vis = await page.evaluate(() => document.visibilityState);
        if (vis !== 'visible') log(`WARNING: page ${vis} before ${name}`);
        // the ID Switches results from the last run stay; close any leftover dialog
        const pw0 = power();
        const raw = await page.evaluate((o) => window.__runCheck(o), Object.assign({ embOpts: EMB }, opts));
        raw.name = name; raw.power = { before: pw0, after: power() };
        fs.writeFileSync(path.join(OUT, `run-${String(++n).padStart(2, '0')}-${name}.json`), JSON.stringify(raw));
        const A = analyzeRun(raw); A.name = name; A.power = raw.power;
        if (A.power && A.power.before) log(`power: ${A.power.before.source} ${A.power.before.charge}% -> ${A.power.after && A.power.after.source} ${A.power.after && A.power.after.charge}%${A.power.before.lowPowerMode ? ' LOW POWER MODE' : ''}`);
        summary.runs.push(A); save();
        log(`== ${name}\n${describe(A)}`);
        await sleep(1500);
        return A;
    };
    if (STEPS.includes('first')) await run('first-cold', { mode: 'modal', cold: true });
    if (STEPS.includes('modal')) {
        for (let i = 1; i <= REPS; i++) {
            await run(`cold${i}`, { mode: 'modal', cold: true });
            await run(`warm${i}`, { mode: 'modal', cold: false });
            if (!process.env.NODIRECT) await run(`direct-cold${i}`, { mode: 'direct', cold: true });
        }
    }
    if (STEPS.includes('stub')) for (let i = 1; i <= REPS; i++) await run(`nomodel${i}`, { mode: 'modal', cold: true, stub: true });
    if (STEPS.includes('replay')) {
        summary.ceilings.decodeReplay = [];
        for (let i = 1; i <= REPS; i++) {
            const d = await page.evaluate(() => window.__decodeReplay({}));
            summary.ceilings.decodeReplay.push({ ms: d.ms, decodedFrames: d.decodedFrames, rounds: d.rounds, decs: d.decs });
            log(`decode replay ${i}: ${(d.ms / 1000).toFixed(1)} s, ${d.decodedFrames} frames decoded (${(d.decodedFrames / (d.ms / 1000)).toFixed(0)}/s); per camera s: ` +
                d.rounds.map((r) => r.perCam.map((c) => (c.ms / 1000).toFixed(1) + '(' + c.frames + ')').join(' ')).join(' | '));
            save(); await sleep(1000);
        }
    }
    if (STEPS.includes('model')) {
        summary.ceilings.model = [];
        for (let i = 1; i <= REPS; i++) {
            const m = await page.evaluate(() => window.__modelCeiling({}));
            summary.ceilings.model.push(m);
            log(`model alone ${i} (${m.dtype}, ${m.input} px): ` + Object.entries(m.sizes).map(([b, v]) => `b${b} ${v.cropsPerS.toFixed(0)}/s (${v.msPerBatch.toFixed(1)} ms)`).join(', '));
            save();
        }
    }
    if (STEPS.includes('crop')) {
        summary.ceilings.crop = [];
        for (let i = 1; i <= REPS; i++) {
            const c = await page.evaluate((o) => window.__cropBench(o), process.env.CROPOPTS ? JSON.parse(process.env.CROPOPTS) : {});
            summary.ceilings.crop.push(c);
            log(`crop bench ${i} (${c.frames} frames, ${c.crops} crops, one worker): ` + Object.entries(c).filter(([, v]) => v && typeof v === 'object').map(([k, v]) =>
                `${k} ${v.medianMs.toFixed(1)} ms (p90 ${v.p90Ms.toFixed(1)}${v.importMedianMs != null ? `, import ${v.importMedianMs.toFixed(1)}` : ''})` +
                (v.identical ? ` same ${v.identical.cropsSame}/${v.identical.cropsAll} (edge ${v.identical.edgeSame}/${v.identical.edgeAll}) px-diff ${(100 * v.identical.pxDiffFrac).toFixed(3)}% max ${v.identical.maxAbs} interior ${v.identical.interiorDiff}` : '')).join('; '));
            save();
        }
    }
    if (STEPS.includes('profile')) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
        await cdp.send('Profiler.start');
        const A = await run('profiled-cold', { mode: 'modal', cold: true });
        const { profile } = await cdp.send('Profiler.stop');
        fs.writeFileSync(path.join(OUT, 'profiled-cold.cpuprofile'), JSON.stringify(profile));
        // self time by function @ file
        const self = new Map(), byId = new Map(profile.nodes.map((nd) => [nd.id, nd]));
        const dt = profile.timeDeltas; let total = 0;
        profile.samples.forEach((id, i) => {
            const nd = byId.get(id), cf = nd.callFrame, d = (dt[i] || 0) / 1000; total += d;
            const k = (cf.functionName || '(anon)') + ' @' + (cf.url || '').split('/').pop().split('?')[0] + ':' + cf.lineNumber;
            self.set(k, (self.get(k) || 0) + d);
        });
        const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40);
        summary.profile = { totalMs: total, top };
        log(`profile: ${(total / 1000).toFixed(1)} s sampled; top self:\n` + top.map(([k, v]) => `   ${v.toFixed(0).padStart(7)} ms  ${k}`).join('\n'));
        save();
        void A;
    }
} catch (e) {
    log('FAILED: ' + String((e && e.stack) || e).slice(0, 1500));
    process.exitCode = 1;
} finally {
    save();
    log('wrote ' + OUT);
    report.end();
    if (browser) await browser.close().catch(() => {});
    await server.close?.();
    process.exit(process.exitCode || 0);
}
