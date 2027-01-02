/**
 * _diag-single-view-memory.mjs — investigation tool, not a test.
 *
 * What one user's Chrome holds when proofreading ONE camera of a multi-camera
 * project, and how much of it the hidden cameras account for. Loads a
 * per-camera session folder (videos + per-camera .slp + calibration, as the
 * proofreading containers do) in real Chrome, headed, through the folder
 * loader, then measures:
 *   - every Chrome process of this browser (by `--type`: browser, gpu-process,
 *     renderer, utility…): its physical footprint on macOS (`footprint`), its
 *     PSS on Linux (/proc/<pid>/smaps_rollup). Not `ps` RSS: macOS leaves
 *     compressed pages out of it, and a lazy pose store nobody reads is exactly
 *     what gets compressed (RSS showed ~1 GB where the store alone is 1.1 GB);
 *   - the page's JS heap (CDP Runtime.getHeapUsage, after a forced GC), which
 *     leaves out ArrayBuffers, and `performance.memory.usedJSHeapSize`;
 * at these states, each building on the last:
 *   A  grid (every camera shown), after a jump and 10 s
 *   B  one camera soloed (enterSingleViewMode + setSoloView), played 5 s, paused, 20 s
 *   C  + the hidden cameras' playback <video>s unloaded (src removed)
 *   D  + their mediabunny backends closed (decoders, packet index, frame cache)
 *   E  + their mp4box sample tables dropped (samples, keyframeIndices, mp4boxFile)
 * C–E are what LUC3D could drop for hidden cameras; they break the app for
 * those cameras, so this only measures. After B it also adds up every typed
 * array under `state.session` by where it hangs (each buffer once), and lists
 * one camera's pose-store columns with their types and lengths.
 *
 * Measured on 3 December 2026 (MacBook Pro, M2 Pro; 8 cameras, 108,000 frames,
 * per-camera prediction files of ~240 MB): the typed arrays total 1,132 MB,
 * ~136 MB per camera's lazy store (7.26 M points × x, y, score float32 +
 * visible, complete uint8); the hidden cameras' <video>s cost nothing
 * measurable, their mediabunny backends and mp4box tables ~115 MB together.
 *
 * Usage (headed, takes the browser lock; run under the rig lock):
 *   DATASET=<session folder> node tests/e2e/_diag-single-view-memory.mjs
 *   env: SOLO=0 (index of the camera to show), OUT=<file.json>
 */
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './lib/harness.mjs';
import { acquireBrowserLock } from '../../scripts/browser-lock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const DATASET = process.env.DATASET;
if (!DATASET || !fs.existsSync(DATASET)) { console.error('set DATASET=<session folder>'); process.exit(2); }
const SOLO = Number(process.env.SOLO || 0);
const t00 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t00) / 1000).toFixed(0)}s] ${m}`);

// Files the containers load: each camera folder's video and .slp, and the calibration (not root-level .slp files).
function datasetFiles(dir) {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { for (const f of fs.readdirSync(p)) if (!f.startsWith('.')) out.push(path.join(p, f)); }
        else if (/calib.*\.(toml|json)$/i.test(e.name)) out.push(p);
    }
    return out;
}

/** Bytes a process really holds: physical footprint on macOS, PSS on Linux; left out when neither can be read. */
function processBytes(pids) {
    const out = new Map();
    if (process.platform === 'darwin') {
        try {
            const fp = execFileSync('footprint', ['-f', 'bytes', ...pids.map(String)], { encoding: 'utf8', maxBuffer: 64 << 20 });
            for (const m of fp.matchAll(/\[(\d+)\]:[^\n]*?Footprint: (\d+) B/g)) out.set(Number(m[1]), Number(m[2]));
        } catch (e) { /* not allowed or not there: left out */ }
    } else {
        for (const pid of pids) {
            try {
                const m = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+) kB/m);
                if (m) out.set(pid, Number(m[1]) * 1024);
            } catch (e) { /* gone or not readable */ }
        }
    }
    return out;
}

/** MB held by each process of the Chrome using `profile`, summed by its --type (footprint / PSS; see the header). */
function chromeMemory(profile) {
    const ps = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 << 20 });
    const procs = [];
    for (const line of ps.split('\n')) {
        if (!line.includes(profile)) continue;
        const m = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!m) continue;
        const sub = m[2].match(/--utility-sub-type=([\w.]+)/);
        procs.push({ pid: Number(m[1]), type: (m[2].match(/--type=([\w-]+)/) || [, 'browser'])[1] + (sub ? ':' + sub[1].split('.').pop() : '') });
    }
    const bytes = processBytes(procs.map(p => p.pid));
    const by = {};
    let total = 0;
    for (const p of procs) {
        if (!bytes.has(p.pid)) continue;
        const mb = bytes.get(p.pid) / 1048576;
        by[p.type] = Math.round((by[p.type] || 0) + mb);
        total += mb;
    }
    return { totalMB: Math.round(total), by };
}

const server = await startServer(repoRoot);
const release = await acquireBrowserLock({ label: '_diag-single-view-memory' });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-mem-'));
let ctx;
const states = [];
try {
    ctx = await chromium.launchPersistentContext(profile, { headless: false, channel: 'chrome', viewport: { width: 1480, height: 900 },
        args: ['--window-size=1500,1000'] });
    const page = ctx.pages()[0] || await ctx.newPage();
    page.on('pageerror', e => log('pageerror: ' + String(e).slice(0, 200)));
    const cdp = await ctx.newCDPSession(page);
    const measure = async (name) => {
        await cdp.send('HeapProfiler.collectGarbage');
        await page.waitForTimeout(1500);
        await cdp.send('HeapProfiler.collectGarbage');
        const heap = await cdp.send('Runtime.getHeapUsage');
        const pg = await page.evaluate(() => {
            const st = window.__lucid.state;
            const decs = st.views.filter(v => v.decoder).map(v => v.decoder);
            return {
                videos: decs.filter(d => d._videoEl && d._videoEl.getAttribute('src')).length,
                backends: decs.filter(d => d._mbBackend).length,
                samples: decs.reduce((s, d) => s + (d.samples ? d.samples.length : 0), 0),
                cached: decs.reduce((s, d) => s + (d._mbBackend && d._mbBackend.cache ? d._mbBackend.cache.size : 0) + (d.cache ? d.cache.size : 0), 0),
                usedJSHeapSizeMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
            };
        });
        const proc = chromeMemory(profile);
        const s = { name, heapMB: Math.round(heap.usedSize / 1048576), heapTotalMB: Math.round(heap.totalSize / 1048576), ...proc, page: pg };
        states.push(s);
        log(`${name}: Chrome ${proc.totalMB} MB ${JSON.stringify(proc.by)}; JS heap ${s.heapMB} MB; ${JSON.stringify(pg)}`);
    };

    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });
    await page.evaluate(() => {
        const inp = document.createElement('input');
        inp.type = 'file'; inp.multiple = true; inp.id = '__memFiles';
        inp.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(inp);
        setInterval(() => {   // load popups: nothing clicks them under automation
            for (const b of document.querySelectorAll('button')) {
                const t = b.textContent.trim();
                if ((t === 'Continue' || t === 'OK') && b.offsetParent !== null && !b.closest('.track-setup-modal')) b.click();
            }
        }, 300);
    });
    const files = datasetFiles(DATASET);
    await page.setInputFiles('#__memFiles', files);
    const rel = files.map(f => path.relative(path.dirname(DATASET), f));
    const load = await page.evaluate(async (rel) => {
        const t0 = performance.now();
        const sl = await import('./loading/session-loader.js');
        const fl = Array.from(document.getElementById('__memFiles').files);
        fl.forEach((f, i) => Object.defineProperty(f, 'webkitRelativePath', { value: rel[i] }));
        await sl.handleLoadSessionFolderPerCamera(fl, false);
        const st = window.__lucid.state;
        const se = st.session;
        const lazy = se && se.lazyLoader;
        return { ms: Math.round(performance.now() - t0), views: st.views.filter(v => v.decoder).length, frames: st.totalFrames,
            lazy: !!lazy, frameGroups: se && se.frameGroups ? se.frameGroups.size : null,
            storeRows: lazy && typeof lazy.forEachInstanceRow === 'function' ? (() => { let n = 0; try { lazy.forEachInstanceRow(() => { n++; }); } catch (e) { n = -1; } return n; })() : null,
            status: (document.getElementById('statusText') || {}).textContent };
    }, rel);
    log(`loaded ${load.views} views, ${load.frames} frames in ${load.ms} ms (${files.length} files; lazy ${load.lazy}, ${load.frameGroups} frame groups resident, ${load.storeRows} store rows): ${String(load.status).slice(0, 160)}`);
    if (!(load.views > 1)) throw new Error('not a multi-camera load');

    await page.evaluate(async () => { await window.__lucid.videoController.seekToFrame(60137); });
    await page.waitForTimeout(10000);
    await measure('A grid');

    const solo = await page.evaluate(async (SOLO) => {
        const ui = await import('./ui/ui-wiring.js');
        const st = window.__lucid.state, vc = window.__lucid.videoController;
        ui.enterSingleViewMode();
        const v = st.views[SOLO % st.views.length];
        ui.setSoloView(v.name);
        await new Promise(r => setTimeout(r, 2000));
        vc.startPlayback();
        await new Promise(r => setTimeout(r, 5000));
        vc.pausePlayback();
        return { view: v.name, shown: vc._shownViews().map(x => x.name) };
    }, SOLO);
    log(`solo ${solo.view}; shown ${JSON.stringify(solo.shown)}`);
    await page.waitForTimeout(20000);
    await measure('B one camera shown');

    // What the page's typed arrays hold, by where they hang off state.session (each buffer counted once).
    const typed = await page.evaluate(() => {
        const seen = new WeakSet(), bufs = new WeakSet(), by = {};
        let total = 0, visited = 0;
        const add = (key, n) => { by[key] = (by[key] || 0) + n; total += n; };
        const walk = (o, pathKey, depth) => {
            if (!o || typeof o !== 'object' || seen.has(o) || visited > 3e6) return;
            seen.add(o); visited++;
            if (ArrayBuffer.isView(o)) {
                if (!bufs.has(o.buffer)) { bufs.add(o.buffer); add(pathKey, o.buffer.byteLength); }
                return;
            }
            if (o instanceof ArrayBuffer) { if (!bufs.has(o)) { bufs.add(o); add(pathKey, o.byteLength); } return; }
            if (o instanceof Node || o instanceof Window) return;
            const entries = o instanceof Map ? Array.from(o.entries()) : (Array.isArray(o) ? o.map((v, i) => [i, v]) : Object.entries(o));
            for (const [k, v] of entries) {
                const deep = pathKey.includes('_lazyFrameList') ? 9 : 4;   // the stores: down to each column
                const key = depth < deep && typeof k === 'string' ? pathKey + '.' + k : pathKey;
                walk(v, key, depth + 1);
            }
        };
        const se = window.__lucid.state.session;
        try { walk(se, 'session', 0); } catch (e) { return { error: String(e) }; }
        const top = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, n]) => [k, Math.round(n / 1048576)]);
        // one camera's store, column by column, with each array's type and length
        const cam0 = window.__lucid.state.session.lazyLoader.labelsByCam.values().next().value;
        const cols = [];
        const seen2 = new WeakSet();
        const walk2 = (o, p, d) => {
            if (!o || typeof o !== 'object' || seen2.has(o) || d > 8) return;
            seen2.add(o);
            if (ArrayBuffer.isView(o)) { cols.push([p, o.constructor.name, o.length, Math.round(o.byteLength / 1048576)]); return; }
            if (o instanceof Node) return;
            const entries = o instanceof Map ? Array.from(o.entries()) : (Array.isArray(o) ? (o.length > 64 ? [] : o.map((v, i) => [i, v])) : Object.entries(o));
            for (const [k, v] of entries) walk2(v, p + '.' + k, d + 1);
        };
        walk2(cam0 && cam0._lazyFrameList, '_lazyFrameList', 0);
        cols.sort((a, b) => b[3] - a[3]);
        var cam0Cols = cols.slice(0, 30);
        const pm = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
        return { totalMB: Math.round(total / 1048576), visited, usedJSHeapSizeMB: pm, top, cam0Cols };
    });
    log('typed arrays under state.session: ' + JSON.stringify(typed));
    states.push({ name: 'typed arrays', typed });

    const hidden = (fn) => page.evaluate((src) => {
        const vc = window.__lucid.videoController;
        const shown = new Set(vc._shownViews().map(v => v.decoder));
        const f = new Function('d', src);
        window.__lucid.state.views.filter(v => v.decoder && !shown.has(v.decoder)).forEach(v => f(v.decoder));
    }, fn);
    await hidden(`var el = d._videoEl; if (!el) return; el.pause(); var s = el.src; el.removeAttribute('src'); el.load(); if (s.startsWith('blob:')) URL.revokeObjectURL(s);`);
    await page.waitForTimeout(5000);
    await measure('C + hidden <video>s unloaded');

    await hidden(`d.releaseStepCursor(); d._keySink = null; if (d._mbBackend) { try { d._mbBackend.close(); } catch (e) {} d._mbBackend = null; }`);
    await page.waitForTimeout(3000);
    await measure('D + hidden mediabunny backends closed');

    await hidden(`d.samples = []; d.keyframeIndices = []; d.mp4boxFile = null; d.cache.forEach(b => b && b.close && b.close()); d.cache.clear();`);
    await page.waitForTimeout(3000);
    await measure('E + hidden mp4box sample tables dropped');

    const out = process.env.OUT || path.join(repoRoot, 'verify', `single-view-memory-${Date.now()}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ dataset: path.basename(DATASET), load, solo, states }, null, 1));
    log('wrote ' + out);
} finally {
    if (ctx) await ctx.close().catch(() => {});
    server.kill();
    await release();
    fs.rmSync(profile, { recursive: true, force: true });
}
