/**
 * _bench-playback.mjs — PLAYBACK SMOOTHNESS benchmark on a real multi-camera
 * project, run HEADED in real Google Chrome.
 *
 * Why real Chrome and not Playwright's bundled Chromium: the real recordings are
 * HEVC, and the bundled Chromium has no proprietary codecs — native <video>
 * playback (the default playback path) would not decode at all.
 *
 * Why headed: headless Chrome has no real display, no vsync and no compositor
 * presentation, so rAF cadence, rVFC presentation and dropped-frame counts are
 * meaningless there. This must be measured on a real screen.
 *
 * What it does:
 *   1. Loads the per-camera session folder (calibration.toml + one Camera dir per view, each with an mp4 + slp)
 *      through the real folder loader, as DISK-BACKED Files (a webkitdirectory
 *      <input>), never fetched into memory.
 *   2. Brings the project to the state the user plays back in: if no instance
 *      group carries 3D, runs Triangulate All via the same routing the toolbar
 *      uses (ui/ui-wiring.js `triangulateAllDropdown`).
 *   3. Runs one or more playback SCENARIOS from the same start frame. Each
 *      scenario is the app's real native playback path (VideoController
 *      .startPlayback), with harness-side instrumentation only — NO app code is
 *      modified; the harness wraps `videoController.callbacks.drawOverlays` and
 *      each `decoder.drawCurrentFrame` instance method to time them.
 *        full       — as the user sees it: user + predicted + reprojections.
 *        noReproj   — Visibility ▸ Reprojections unchecked.
 *        noOverlay  — overlay drawing replaced by a no-op (video copy only).
 *   4. Captures a Chrome performance trace of a separate `full` pass (tracing
 *      perturbs timing, so the metrics pass is never the traced pass).
 *
 * Per scenario it reports:
 *   - rAF frame-time distribution (median / p95 / p99 / max, count > 33 ms),
 *     alongside an idle baseline so the display refresh (ProMotion 120 Hz vs
 *     60 Hz) is visible.
 *   - The APP's draw cadence: draw-to-draw interval distribution and the
 *     overlay frame-index step histogram (+1 = smooth, +2/+3 = a video frame the
 *     overlay never showed, 0 = repainted the same frame, <0 = went backwards).
 *   - Per-video getVideoPlaybackQuality() deltas (total / dropped / corrupted).
 *   - Inter-view drift: at every app draw, each secondary <video>'s own
 *     currentTime-derived frame vs the frame index being overlaid on it.
 *   - Per-draw cost of video canvas copies and overlay drawing; how many drawn
 *     frames hit the lazy re-triangulation path in drawAllOverlays.
 *   - Long tasks and Long Animation Frames (with script attribution).
 *
 * Output: verify/playback-bench/<LABEL>-<timestamp>/{summary.json,trace.json}
 * (verify/ is gitignored). Open trace.json in DevTools ▸ Performance ▸ Load.
 *
 * Not a test (needs the real dataset + a display). Usage:
 *     node tests/e2e/_bench-playback.mjs
 *   env:
 *     DATASET=<dir>          session folder (required)
 *     LABEL=baseline         run label used in the output folder name
 *     SCENARIOS=full,noReproj,noOverlay,noInfo,no3d,lean,rvfc
 *         overlayOnly = the same per-view overlay canvas drawing, minus
 *         drawAllOverlays' 10 Hz aux tail (info panel, status-bar counters,
 *         timeline) — isolates the overlay canvases' GPU cost;
 *         noInfo = info panel hidden; no3d = 3D viewer hidden; lean = both
 *         (user-reachable UI states, not code changes); domVideos = full with
 *         the <video> elements attached to the page (tiny, near-transparent);
 *         trails<N> = full with Tracks ▸ Node Trails at N frames (e.g. trails100,
 *         trails500); every other scenario runs with trails off;
 *         rvfcLoop = full on the previous primary-rVFC loop
 *         (window.LUCID_PLAYBACK_LOOP='rvfc'); rafFallback = rVFC hidden;
 *         rvfc = full + rVFC
 *         observers on every video;
 *         idswitch = full with an ID Switches row selected whose interval
 *         covers the whole run, so the animated box in every view, the
 *         row's progress bar and its playhead all update every frame
 *     (append #N to repeat a scenario, e.g. full#2; append @<frame> to start
 *     that scenario somewhere other than START, e.g. full#2@40000 — a region
 *     no earlier scenario played reads COLD video, which is what a run from a
 *     network share is about)
 *     TRI=0                  skip the explicit Triangulate All (measures the
 *                            lazy per-frame re-solve path after Track All)
 *     TRI_METHOD=dlt         Triangulate All's method as the toolbar routes it:
 *                            dlt (group by identity, then DLT) or ba (Refined).
 *                            The run records long tasks and long animation
 *                            frames (with script attribution) from its start
 *                            to 2 s after it ends, timed from its start, plus
 *                            the loading card's text: summary.triangulateAll
 *     TRI_TRACE=1            also take a Chrome trace (timeline, CPU profile,
 *                            GC) of the Triangulate All run, to
 *                            trace-triangulate-all.json (a 'tri-start' user
 *                            timing mark is its zero)
 *     TRACK_TRACE=1          a Chrome trace (same categories) of the Track All
 *                            run and the 2 s after it, to trace-track-all.json
 *                            (a 'track-start' user timing mark is its zero)
 *     START=3000             start frame for every scenario without an @<frame>
 *     SEEKS=0                after the scenarios, N paused random JUMPS (each
 *                            followed by STEPS single forward steps): time until
 *                            every view shows the frame (VideoController
 *                            .seekToFrame). Targets avoid every scenario's
 *                            played range, so each jump reads cold video.
 *     STEPS=5                forward steps after each jump
 *     SEED=12345             seed for the SEEKS targets (change it to get cold
 *                            targets on a second run against the same files)
 *     SEEK_TARGETS=f1,f2,…   explicit jump targets instead of seeded ones (e.g.
 *                            frames known to be unread on a network share)
 *     PREP=none              play the project as loaded: no Track All, no
 *                            Triangulate All (2D predictions only)
 *     SEEKS_FIRST=1          run the SEEKS test before the scenarios instead of
 *                            after (a fresh page rather than one that has
 *                            played every scenario)
 *     SCENARIOS=none         no playback scenarios (e.g. with EXPORT_FRAMES)
 *     EXPORT_FRAMES=0        after the scenarios, run File ▸ Export Video
 *                            Overlays (the real modal, default layout: every
 *                            view + 3D, stitched) over this many frames and
 *                            sample memory while it encodes: JS heap, resident
 *                            frame groups, groups carrying cached reprojections,
 *                            long tasks, and frames/s per quarter. Output goes
 *                            to a byte-counting stand-in for the save picker,
 *                            so the file itself never sits in memory.
 *     EXPORT_START=20000     first frame of the export (0-based)
 *     HEAPPROBE=1            after prep (and before any scenario), census the
 *                            live object graph — the session's structures
 *                            (members, their buffers, maps, sets,
 *                            frameIdentityMap keys) — and the time of a forced
 *                            full GC (`gc()`; launches with --expose-gc).
 *                            (Not `Runtime.queryObjects`: on Object.prototype
 *                            it materializes every object in the heap, which
 *                            crashed the renderer on the real project.)
 *     DUMP_IDS=<file>        after Track All, write its identity for every
 *                            detection (frameIdentityMap) to this JSON file,
 *                            e.g. to score it against proofread labels
 *     IDSWITCH=size,image    after prep, run Tracks ▸ Check ID Switches for each
 *                            listed cue (image needs WebGPU and downloads the
 *                            model) and record the ID Switches tab's rows to
 *                            idswitch.json
 *     THRESHOLDS=id=v,...    Tracking Wizard settings, applied at boot (so they reach
 *                            Track All too), e.g. matchGate=0 or imageCheckHz=4
 *     NODE_WEIGHTS=n=w,...   Tracking Wizard per-node weights, applied at boot,
 *                            e.g. TailTip=0,Tail_0=0,Tail_1=0,Tail_2=0
 *     TIMELINE_PROBE=1       after Track All and after Triangulate All, time the
 *                            timeline's segment rebuild (`_rebuildSegments`, per
 *                            phase, in tracks / identities / both modes) and
 *                            fingerprint `_trackSegments` / `_trackNames`
 *     TIMELINE_REF=<path>    with TIMELINE_PROBE: also rebuild with the Timeline
 *                            class of this repo-relative module (e.g. main's
 *                            ui/timeline.js copied into ui/) and compare its
 *                            rows with the live code's, value for value
 *     OPEN_PANELS=tabVideos  info-panel sections to open (expanded) at boot, by
 *                            pane id (ui/panel-rail.js PANEL_RAIL_PANELS), e.g.
 *                            to time a run with the Videos table on screen
 *     DIAG_JS=<file>         after prep, run the file's code in the page (an async
 *                            function body) and save its return value to diag.json
 *     GC_REPS=3              forced full GCs per measurement (median and min reported)
 *     STRIP=1                with HEAPPROBE: then DESTROY the graph one
 *                            structure at a time, timing a full GC after each,
 *                            to attribute GC cost per structure. Ends the run.
 * Every scenario also samples the JS heap (performance.memory, 1 Hz) and the
 * number of RESIDENT frame groups (lazy projects hydrate as they play).
 *     WARMUP=2               seconds of playback discarded before measuring
 *     DUR=20                 measured seconds per scenario
 *     TRACE_SECS=8           seconds of the traced `full` pass (0 = no trace)
 *     RVFC_ALL=1             also attach an rVFC observer to every secondary
 *                            <video> (off by default: it may itself change how
 *                            Chrome services an off-DOM element)
 *     EXECUTABLE=<path>      Chromium-based browser binary to drive instead of
 *                            Chrome (e.g. /Applications/Brave Browser.app/
 *                            Contents/MacOS/Brave Browser)
 *     PORT=8123
 *     SPEED=1                playback speed multiplier
 *     EXCLUDE=<regex>        relative paths to leave out of the folder pick
 *                            (default: dotfiles and any troubleshooting/ dir)
 *
 * Reading the "screen" lines: a display shows at most its refresh rate in
 * images/s, so video faster than the display (e.g. 150 fps on 120 or 60 Hz) is
 * judged against the IDEAL cadence fps*speed/Hz per refresh, not against
 * "every frame". holds = a refresh that didn't advance (stall); big-jumps = an
 * advance beyond the ideal cadence (visible skip). "proj. 60Hz" resamples the
 * same run at every other refresh (both phases) — a projection, not a
 * measurement on a 60 Hz panel.
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { answerTrackSetup } from './fixtures/track-setup.js';
import fs from 'node:fs';
import { acquireBrowserLock } from '../../scripts/browser-lock.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

const DATASET = process.env.DATASET;
if (!DATASET) { console.error('Set DATASET=<session folder> (e.g. a 3-mouse, 8-camera fight recording)'); process.exit(2); }
const LABEL = process.env.LABEL || 'baseline';
const SCENARIOS = process.env.SCENARIOS === 'none' ? [] :
    (process.env.SCENARIOS || 'full,noReproj,noOverlay,overlayOnly,noInfo,no3d,lean,rvfc').split(',').map(s => s.trim()).filter(Boolean);
const EXPORT_FRAMES = Number(process.env.EXPORT_FRAMES || 0);
const EXPORT_START = Number(process.env.EXPORT_START || 20000);
const HEAPPROBE = process.env.HEAPPROBE === '1';
const DUMP_IDS = process.env.DUMP_IDS || '';
const TIMELINE_PROBE = process.env.TIMELINE_PROBE === '1';
const TIMELINE_REF = process.env.TIMELINE_REF || '';
const IDSWITCH = (process.env.IDSWITCH || '').split(',').map(s => s.trim()).filter(s => s === 'size' || s === 'image');
const DIAG_JS = process.env.DIAG_JS || '';
// "a=1,b=2" -> {a: 1, b: 2}
const numberMap = (s) => Object.fromEntries((s || '').split(',').map(x => x.trim()).filter(Boolean)
    .map(x => x.split('=')).map(([k, v]) => [k.trim(), Number(v)]));
const THRESHOLDS = numberMap(process.env.THRESHOLDS);      // Tracking Wizard settings, e.g. matchGate=0
const NODE_WEIGHTS = numberMap(process.env.NODE_WEIGHTS);  // Tracking Wizard node weights, e.g. TailTip=0
const STRIP = process.env.STRIP === '1';
const START = Number(process.env.START || 3000);
// `name@frame` — a per-scenario start frame.
const startOf = (name) => { const m = /@(\d+)$/.exec(name); return m ? Number(m[1]) : START; };
const SEEKS = Number(process.env.SEEKS || 0);
const STEPS = Number(process.env.STEPS ?? 5);
const SEEKS_FIRST = process.env.SEEKS_FIRST === '1';
const SEED = Number(process.env.SEED || 12345);
const SEEK_TARGETS = (process.env.SEEK_TARGETS || '').split(',').map(x => x.trim()).filter(Boolean).map(Number);
const PREP = process.env.PREP || 'full';
const WARMUP = Number(process.env.WARMUP || 2);
const DUR = Number(process.env.DUR || 20);
const TRACE_SECS = Number(process.env.TRACE_SECS ?? 8);
const TRI_METHOD = process.env.TRI_METHOD === 'ba' ? 'ba' : 'dlt';
const TRI_TRACE = process.env.TRI_TRACE === '1';
const TRACK_TRACE = process.env.TRACK_TRACE === '1';
const TRACE_CATEGORIES = ['-*', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'toplevel',
    'v8.execute', 'disabled-by-default-v8.cpu_profiler', 'disabled-by-default-v8.gc', 'blink.user_timing'];
const RVFC_ALL = process.env.RVFC_ALL === '1';
const PORT = Number(process.env.PORT || 8123);
// Files the folder pick must NOT include (relative path regex): dotfiles and a
// stray `troubleshooting/` copy (a 150 fps benchmark set keeps a duplicate .slp there,
// which would raise the per-camera SLP-choice modal).
const EXCLUDE = new RegExp(process.env.EXCLUDE || '(^|/)\\.|/troubleshooting/');
const SPEED = Number(process.env.SPEED || 1);
// VFPROBE=1: at every app draw, capture `new VideoFrame(<video>)` per view and
// compare ITS timestamp to the overlaid frame index — the true "which video
// frame is under this overlay" measure (the currentTime-based `drift` is a
// proxy). Off by default: it adds 1 capture per view per draw.
const VFPROBE = process.env.VFPROBE === '1';

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT_DIR = path.join(repoRoot, 'verify', 'playback-bench', `${LABEL}-${stamp}`);
fs.mkdirSync(OUT_DIR, { recursive: true });

const log = (m) => process.stdout.write(m + '\n');
const t00 = Date.now();
const el = () => ((Date.now() - t00) / 1000).toFixed(1) + 's';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

if (!fs.existsSync(DATASET)) { console.error('DATASET not found: ' + DATASET); process.exit(2); }


// ---------------------------------------------------------------------------
// stats helpers (node side)
// ---------------------------------------------------------------------------
function dist(arr) {
    if (!arr.length) return { n: 0 };
    const s = Float64Array.from(arr).sort();
    const q = (p) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
    let sum = 0; for (const v of s) sum += v;
    return {
        n: s.length, mean: +(sum / s.length).toFixed(2), median: +q(0.5).toFixed(2),
        p95: +q(0.95).toFixed(2), p99: +q(0.99).toFixed(2), max: +s[s.length - 1].toFixed(2),
    };
}
const countOver = (arr, t) => arr.reduce((n, v) => n + (v > t ? 1 : 0), 0);

let browser;
const summary = {
    label: LABEL, dataset: DATASET, start: START, warmupS: WARMUP, durS: DUR,
    when: new Date().toISOString(), env: {}, scenarios: {}, trace: null,
};

// a visible browser window: one such run at a time across sessions (scripts/browser-lock.mjs)
const releaseBrowserLock = await acquireBrowserLock({ label: '_bench-playback' });
// The static server starts only once the lock is held: two queued runs on the
// default PORT used to collide — the waiting run's server failed to bind while
// the running one held the port, and found it gone when its turn came.
const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: repoRoot, stdio: 'ignore' });
await sleep(1200);
try {
    browser = await chromium.launch({
        // real Chrome (HEVC + hardware decode); EXECUTABLE=<path> drives another
        // Chromium-based browser instead (e.g. Brave) with a fresh profile.
        ...(process.env.EXECUTABLE ? { executablePath: process.env.EXECUTABLE } : { channel: 'chrome' }),
        headless: false,
        args: ['--window-size=1800,1120', '--window-position=0,0',
               '--enable-precise-memory-info',
               ...(HEAPPROBE ? ['--js-flags=--expose-gc'] : [])],
    });
    const context = await browser.newContext({ viewport: null });
    const page = await context.newPage();
    page.on('pageerror', e => log(`  [${el()}] [pageerror] ` + String(e).slice(0, 300)));
    page.on('crash', () => log(`  [${el()}] *** RENDERER CRASHED ***`));
    page.on('dialog', async d => { log(`  [${el()}] [dialog] ${d.message().slice(0, 120)}`); await d.accept(process.env.NANIMALS || '3'); });
    await answerTrackSetup(page, process.env.NANIMALS || '3');   // Track All's first-use dialog (animal count)
    page.on('console', m => {
        const t = m.text();
        if (/Playback (loop|started|stopped)|\[bench\]|error/i.test(t)) log(`  [${el()}] [console] ${t.slice(0, 220)}`);
    });

    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });
    if (Object.keys(THRESHOLDS).length) {
        // before anything runs, so tracker settings (e.g. matchGate=0) reach Track All too
        const applied = await page.evaluate(async (ov) => {
            const st = await import('/ui/settings.js');
            st.setTrackingThresholds({ ...st.getTrackingThresholds(), ...ov });
            return Object.fromEntries(Object.keys(ov).map(k => [k, st.getTrackingThreshold(k)]));
        }, THRESHOLDS);
        log(`[${el()}] Tracking Wizard settings applied: ${JSON.stringify(applied)}`);
    }
    if (Object.keys(NODE_WEIGHTS).length) {
        // the Tracking Wizard's per-node weights, as its Apply button commits them
        const applied = await page.evaluate(async (w) => {
            const st = await import('/ui/settings.js');
            st.setNodeWeights({ ...st.getNodeWeights(), ...w });
            return st.getNodeWeights();
        }, NODE_WEIGHTS);
        log(`[${el()}] node weights applied: ${JSON.stringify(applied)}`);
    }
    // Result fingerprints (A/B checks that a change kept results bit-identical):
    // FNV-1a over every group's points3d bits, in instanceGroups order, plus
    // its frame, identity and member cameras; and over frameIdentityMap.
    const resultHashes = () => page.evaluate(() => {
        const s = window.__lucid.state.session;
        let h = 0x811c9dc5 >>> 0, g = 0, nan = 0;
        const mix = (x) => { h ^= x; h = Math.imul(h, 0x01000193) >>> 0; };
        const f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);
        for (const [fi, gs] of s.instanceGroups) {
            mix(fi);
            for (const grp of gs) {
                g++; mix(grp.identityId == null ? 0xffffffff : grp.identityId >>> 0);
                for (const [cam] of grp.instances) for (let i = 0; i < cam.length; i++) mix(cam.charCodeAt(i));
                const p = grp.points3d; if (!p) { mix(0xdeadbeef); continue; }
                for (let i = 0; i < p.length; i++) { const v = p[i]; if (v !== v) nan++; f64[0] = v; mix(u32[0]); mix(u32[1]); }
            }
        }
        // Per frame, order-independent across frames (Map order moves when a
        // frame is regrouped): frame -> hash of its groups' points3d in list order.
        const perFrame = new Map();
        for (const [fi, gs] of s.instanceGroups) {
            let hf = 0x811c9dc5 >>> 0;
            const mixf = (x) => { hf ^= x; hf = Math.imul(hf, 0x01000193) >>> 0; };
            for (const grp of gs) {
                mixf(grp.identityId == null ? 0xffffffff : grp.identityId >>> 0);
                const p = grp.points3d; if (!p) { mixf(0xdeadbeef); continue; }
                for (let i = 0; i < p.length; i++) { f64[0] = p[i]; mixf(u32[0]); mixf(u32[1]); }
            }
            perFrame.set(fi, hf);
        }
        const frames = [...perFrame.keys()].sort((a, b) => a - b);
        let hs = 0x811c9dc5 >>> 0;
        for (const fi of frames) { hs ^= fi >>> 0; hs = Math.imul(hs, 0x01000193) >>> 0; hs ^= perFrame.get(fi); hs = Math.imul(hs, 0x01000193) >>> 0; }
        window.__benchPerFrameHash = frames.map(fi => [fi, perFrame.get(fi)]);
        let hi = 0x811c9dc5 >>> 0, ni = 0;
        for (const [k, v] of s.frameIdentityMap) { ni++; hi ^= (typeof k === 'number' ? k : 0) >>> 0; hi = Math.imul(hi, 0x01000193) >>> 0; hi ^= v >>> 0; hi = Math.imul(hi, 0x01000193) >>> 0; }
        return { groups: g, points3d: h.toString(16), points3dByFrame: hs.toString(16), nanCoords: nan, frameIdentities: ni, frameIdentityMap: hi.toString(16) };
    });
    // the per-frame hashes of the last resultHashes() call, to a file in OUT_DIR
    const savePerFrameHashes = async (name) => {
        const rows = await page.evaluate(() => window.__benchPerFrameHash);
        fs.writeFileSync(path.join(OUT_DIR, name), JSON.stringify(rows));
    };
    summary.env = await page.evaluate(() => ({
        ua: navigator.userAgent, dpr: devicePixelRatio,
        inner: [innerWidth, innerHeight], screen: [screen.width, screen.height],
        hevc: (document.createElement('video').canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"') || 'no'),
    }));
    log(`[${el()}] app booted: ${JSON.stringify(summary.env)}`);
    if (process.env.OPEN_PANELS) {
        const open = await page.evaluate(async (ids) => {
            const rail = await import('/ui/panel-rail.js');
            for (const id of ids) rail.showPanelTab(id);
            return rail.getOpenPanelTabs();
        }, process.env.OPEN_PANELS.split(',').map(x => x.trim()).filter(Boolean));
        log(`[${el()}] info-panel sections: ${JSON.stringify(open)}`);
    }

    // ---------------------------------------------------------------------
    // LOAD the per-camera folder, disk-backed.
    // ---------------------------------------------------------------------
    await page.evaluate(() => {
        const inp = document.createElement('input');
        inp.type = 'file'; inp.multiple = true; inp.webkitdirectory = true; inp.id = '__benchDir';
        inp.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(inp);
        // The loader can raise "Missing Camera Directories / Missing Video Files"
        // style popups; nothing clicks them under automation.
        window.__benchDismissed = [];
        window.__benchAutoDismiss = setInterval(() => {
            for (const b of document.querySelectorAll('button')) {
                const t = b.textContent.trim();
                if ((t === 'Continue' || t === 'OK') && b.offsetParent !== null) {
                    window.__benchDismissed.push(t); b.click();
                }
            }
        }, 300);
    });
    await page.setInputFiles('#__benchDir', DATASET);
    const nPicked = await page.evaluate(() => document.getElementById('__benchDir').files.length);
    log(`[${el()}] picked ${nPicked} files from ${path.basename(DATASET)}`);

    await page.evaluate((EXCLUDE_SRC) => {
        window.__benchLoad = { done: false, err: null, t0: performance.now(), ms: 0 };
        (async () => {
            try {
                const sl = await import('/loading/session-loader.js');
                const ex = new RegExp(EXCLUDE_SRC);
                const files = Array.from(document.getElementById('__benchDir').files)
                    .filter(f => !ex.test(f.webkitRelativePath || f.name));
                console.log('[bench] loading ' + files.length + ' files');
                await sl.handleLoadSessionFolderPerCamera(files, false);
                window.__benchLoad.done = true;
            } catch (e) { window.__benchLoad.err = String(e && e.stack || e).slice(0, 600); }
            window.__benchLoad.ms = Math.round(performance.now() - window.__benchLoad.t0);
        })();
    }, EXCLUDE.source);
    const loadDeadline = Date.now() + 10 * 60 * 1000;
    let lastModalLog = 0;
    for (;;) {
        const s = await page.evaluate(() => {
            const st = window.__lucid.state;
            const modals = Array.from(document.querySelectorAll('.modal, .modal-overlay, [role=dialog]'))
                .filter(m => m.offsetParent !== null).map(m => m.textContent.trim().replace(/\s+/g, ' ').slice(0, 160));
            return {
                ...window.__benchLoad,
                views: st.views.length, withDecoder: st.views.filter(v => v.decoder).length,
                hasSession: !!st.session, modals,
            };
        });
        if (s.err) throw new Error('load failed: ' + s.err);
        if (s.done) { log(`[${el()}] load done in ${s.ms} ms; views=${s.views} decoders=${s.withDecoder}`); break; }
        if (Date.now() > loadDeadline) throw new Error('load timed out: ' + JSON.stringify(s));
        if (s.modals.length && Date.now() - lastModalLog > 10000) {
            lastModalLog = Date.now();
            log(`  [${el()}] loading... open modal(s): ${JSON.stringify(s.modals)}`);
        }
        await sleep(1000);
    }

    const projState = () => page.evaluate(() => {
        const st = window.__lucid.state, s = st.session;
        let frames = 0, groups = 0, with3d = 0, withReproj = 0;
        if (s && s.instanceGroups) {
            for (const [, gs] of s.instanceGroups) {
                frames++;
                for (const g of gs) {
                    groups++;
                    if (g.points3d && g.points3d.length) with3d++;
                    if ((g.reprojections && Object.keys(g.reprojections).length) ||
                        (g.reprojectedInstances && g.reprojectedInstances.size)) withReproj++;
                }
            }
        }
        return {
            cameras: s ? s.cameras.map(c => c.name) : [],
            identities: s ? s.identities.length : 0, tracks: s ? s.tracks.length : 0,
            totalFrames: st.totalFrames, fps: st.fps, lazy: !!(s && s.lazyLoader),
            frameGroups: s ? s.frameGroups.size : 0,
            groupFrames: frames, groups, with3d, withReproj,
            decoderFps: st.views.filter(v => v.decoder).map(v => v.decoder._fps),
            mediabunny: st.views.filter(v => v.decoder).map(v => !!v.decoder._mbBackend),
            inDom: st.views.filter(v => v.decoder).map(v => !!(v.decoder._videoEl && v.decoder._videoEl.isConnected)),
        };
    });
    let ps = await projState();
    log(`[${el()}] project: ${JSON.stringify(ps)}`);

    // ---------------------------------------------------------------------
    // Bring the project to "has 3D + reprojections".
    // ---------------------------------------------------------------------
    // Raw per-camera predictions carry tracks but no cross-view identities, and
    // Triangulate All needs identity-linked groups — so Track All first, exactly
    // as a user would. Track All asks for the animal count in its first-use
    // dialog, answered by answerTrackSetup (NANIMALS, default 3: ~95% of frames in
    // the 3-mouse fight recording hold 3 instances per camera).
    // TIMELINE_PROBE: the timeline's segment rebuild as the end of a whole-
    // project run calls it (refreshTracks -> _rebuildSegments), timed per
    // phase, plus a fingerprint of the rows it builds (and, with TIMELINE_REF,
    // a value-for-value comparison with another Timeline class's rows).
    const timelineProbe = async (tag) => {
        if (!TIMELINE_PROBE) return;
        const r = await page.evaluate(async (REF) => {
            const tl = window.__lucid.timeline, s = window.__lucid.state.session;
            const P = Object.getPrototypeOf(tl);
            const phases = ['_buildTrackSegments', '_buildIdentitySegments', '_applyVisibilityFilter',
                '_finalizeTreeGrouping', '_recomputeLeftMargin'];
            const snap = () => JSON.stringify([tl._trackSegments, tl._trackNames]);
            const mode0 = tl._displayMode, out = { modes: {} };
            const timed = (fn) => {
                const acc = {}, saved = {};
                for (const ph of phases) {
                    saved[ph] = P[ph];
                    tl[ph] = function (...a) { const t = performance.now(); try { return saved[ph].apply(this, a); } finally { acc[ph] = (acc[ph] || 0) + performance.now() - t; } };
                }
                const t = performance.now();
                try { fn(); } finally { for (const ph of phases) delete tl[ph]; }
                acc.total = performance.now() - t;
                for (const k in acc) acc[k] = Math.round(acc[k]);
                return acc;
            };
            for (const mode of ['tracks', 'identities', 'both']) {
                tl._displayMode = mode;
                const runs = [];
                for (let i = 0; i < 3; i++) runs.push(timed(() => tl._rebuildSegments(s)));
                const live = snap();
                const m = out.modes[mode] = { runs, rows: tl._trackSegments.length, chars: live.length };
                if (REF) {
                    // A copy of the live timeline whose methods are ALL the
                    // reference class's (calling only its _rebuildSegments on
                    // the live object would run the live builders inside it).
                    const Ref = (await import('/' + REF)).Timeline;
                    const r = Object.assign(Object.create(Ref.prototype), tl);
                    const t = performance.now();
                    r._rebuildSegments(s);
                    m.refMs = Math.round(performance.now() - t);
                    const ref = JSON.stringify([r._trackSegments, r._trackNames]);
                    m.sameAsRef = ref === live;
                    if (!m.sameAsRef) {
                        let k = 0; while (k < ref.length && ref[k] === live[k]) k++;
                        m.firstDiff = { at: k, ref: ref.slice(Math.max(0, k - 80), k + 80), live: live.slice(Math.max(0, k - 80), k + 80) };
                    }
                }
            }
            tl._displayMode = mode0;
            tl.refreshTracks(s, { cap: true });
            return out;
        }, TIMELINE_REF);
        summary.timelineProbe = summary.timelineProbe || {};
        summary.timelineProbe[tag] = r;
        log(`[${el()}] timeline probe (${tag}): ${JSON.stringify(r)}`);
    };
    if (PREP === 'none') log(`\n[${el()}] PREP=none — playing the project as loaded (no Track All / Triangulate All)`);
    if (PREP !== 'none' && ps.with3d === 0 && ps.identities === 0 && ps.groups === 0) {
        log(`\n[${el()}] no identities — running Track All (NANIMALS=${process.env.NANIMALS || 3})`);
        const trackTracePath = TRACK_TRACE ? path.join(OUT_DIR, 'trace-track-all.json') : null;
        if (trackTracePath) await browser.startTracing(page, { path: trackTracePath, screenshots: false, categories: TRACE_CATEGORIES });
        const r = await page.evaluate(async () => {
            performance.mark('track-start');
            const t = performance.now();
            try {
                const tr = await import('/pose/tracker.js');
                await tr.trackAll();
            } catch (e) { return { err: String(e && e.stack || e).slice(0, 500) }; }
            return { ms: Math.round(performance.now() - t) };
        });
        log(`[${el()}] Track All: ${JSON.stringify(r)}`);
        if (trackTracePath) {
            await page.waitForTimeout(2000);   // the tasks it leaves queued
            await browser.stopTracing();
            log(`[${el()}] Track All trace: ${trackTracePath} (${(fs.statSync(trackTracePath).size / 1e6).toFixed(1)} MB)`);
        }
        summary.trackAll = { ...r, hashes: await resultHashes() };
        log(`[${el()}] result hashes after Track All: ${JSON.stringify(summary.trackAll.hashes)}`);
        ps = await projState();
        log(`[${el()}] project: ${JSON.stringify(ps)}`);
        await timelineProbe('afterTrackAll');
        if (DUMP_IDS) {
            // Track All's per-detection result, for scoring against proofread
            // labels: every frameIdentityMap entry as [frame, camIdx, trackIdx,
            // identityId]. Track All does not propagate IDs to tracks, so
            // trackIdx is still the loaded file's raw track (an index into
            // session.tracks, the per-camera union of track names).
            const d = await page.evaluate(() => {
                const s = window.__lucid.state.session, rows = [];
                const CAM = 2 ** 23, TRK = 2 ** 17;
                for (const [k, v] of s.frameIdentityMap) {
                    if (typeof k !== 'number') { rows.push(-1, -1, -1, v); continue; }
                    const f = Math.floor(k / CAM), rem = k - f * CAM, c = Math.floor(rem / TRK);
                    rows.push(f, c, (rem - c * TRK) - 1, v);
                }
                return { cameras: s.cameras.map(c => c.name), tracks: s.tracks.slice(),
                    identities: s.identities.map(i => ({ id: i.id, name: i.name })), rows };
            });
            fs.writeFileSync(DUMP_IDS, JSON.stringify(d));
            log(`[${el()}] identities dumped: ${d.rows.length / 4} detections -> ${DUMP_IDS}`);
        }
    }
    // Track All triangulates, but caches reprojections only for the frame it
    // lands on — every other frame would hit drawAllOverlays' lazy re-solve
    // during the first playback pass and not during later ones, making the
    // scenarios incomparable. So unless TRI=0, Triangulate All explicitly (the
    // "Track All -> Triangulate All" user state); TRI=0 measures the lazy path.
    const wantTri = process.env.TRI !== '0' && ps.withReproj < ps.groups * 0.9;
    if (PREP !== 'none' && (ps.with3d === 0 || wantTri)) {
        log(`\n[${el()}] running Triangulate All (toolbar routing, method ${TRI_METHOD})`);
        // Record the main thread for the whole run (TRI_LT): long tasks and
        // long animation frames (with script attribution), plus the loading
        // card's text as it changes, so a freeze can be placed in a phase.
        // Times are ms since the run started.
        await page.evaluate(() => {
            const T = window.__benchTri = { t0: 0, lt: [], loaf: [], card: [], obs: [] };
            const rel = (t) => Math.round(t - T.t0);
            try {
                const o = new PerformanceObserver(l => { for (const e of l.getEntries()) T.lt.push({ at: rel(e.startTime), dur: Math.round(e.duration) }); });
                o.observe({ type: 'longtask', buffered: false }); T.obs.push(o);
            } catch (e) { T.ltErr = String(e); }
            try {
                const o = new PerformanceObserver(l => {
                    for (const e of l.getEntries()) T.loaf.push({
                        at: rel(e.startTime), dur: Math.round(e.duration), blocking: Math.round(e.blockingDuration),
                        scripts: (e.scripts || []).map(s => ({ inv: s.invoker, fn: s.sourceFunctionName,
                            src: (s.sourceURL || '').replace(/^.*\/\/[^/]+/, '').replace(/\?.*$/, '') + ':' + s.sourceCharPosition,
                            dur: Math.round(s.duration), fsl: Math.round(s.forcedStyleAndLayoutDuration || 0) })),
                    });
                });
                o.observe({ type: 'long-animation-frame', buffered: false }); T.obs.push(o);
            } catch (e) { T.loafErr = String(e); }
            let last = '';
            const card = () => {
                const el = document.getElementById('loadingOverlay');
                const t = (id) => { const x = document.getElementById(id); return x ? x.textContent.replace(/\s+/g, ' ').trim() : ''; };
                const txt = el && !el.classList.contains('hidden')
                    ? (t('loadingStatus') + ' | ' + t('loadingSubstatus')).slice(0, 160) : '(hidden)';
                if (txt !== last) { last = txt; T.card.push({ at: rel(performance.now()), txt }); }
            };
            T.cardTimer = setInterval(card, 100);
        });
        const triTracePath = TRI_TRACE ? path.join(OUT_DIR, 'trace-triangulate-all.json') : null;
        if (triTracePath) {
            await browser.startTracing(page, { path: triTracePath, screenshots: false, categories: TRACE_CATEGORIES });
        }
        const r = await page.evaluate(async (METHOD) => {
            const st = window.__lucid.state;
            performance.mark('tri-start');
            const t = window.__benchTri.t0 = performance.now();
            let route;
            try {
                // ui/ui-wiring.js `triangulateDropdown`'s `all`: Refined ('ba')
                // always goes to triangulateAllFrames; DLT groups by identity first.
                if (METHOD === 'ba') {
                    route = 'triangulateAllFrames(ba)';
                    const tri = await import('/pose/triangulation.js');
                    await tri.triangulateAllFrames('ba');
                } else if (st.session.identities.length > 0) {
                    route = 'groupByIdentityAndTriangulateAll(dlt)';
                    const em = await import('/ui/export-modals.js');
                    await em.groupByIdentityAndTriangulateAll('dlt');
                } else {
                    route = 'triangulateAllFrames(dlt)';
                    const tri = await import('/pose/triangulation.js');
                    await tri.triangulateAllFrames('dlt');
                }
            } catch (e) { return { route, err: String(e && e.stack || e).slice(0, 500) }; }
            const ms = Math.round(performance.now() - t);
            // two more seconds: a freeze right after the await (a deferred draw) still counts
            await new Promise(res => setTimeout(res, 2000));
            return { route, ms };
        }, TRI_METHOD);
        if (triTracePath) {
            await browser.stopTracing();
            log(`[${el()}] Triangulate All trace: ${triTracePath} (${(fs.statSync(triTracePath).size / 1e6).toFixed(1)} MB)`);
        }
        const triLt = await page.evaluate(() => {
            const T = window.__benchTri; clearInterval(T.cardTimer);
            for (const o of T.obs) o.disconnect();
            return { lt: T.lt, loaf: T.loaf, card: T.card, ltErr: T.ltErr, loafErr: T.loafErr };
        });
        const triHash = await resultHashes();
        log(`[${el()}] result hashes after Triangulate All: ${JSON.stringify(triHash)}`);
        await savePerFrameHashes('points3d-by-frame-after-triangulate.json');
        summary.triangulateAll = { method: TRI_METHOD, ...r, hashes: triHash, ...triLt };
        const big = triLt.lt.filter(e => e.dur >= 200);
        log(`[${el()}] Triangulate All main thread: ${triLt.lt.length} long tasks (${triLt.lt.reduce((a, e) => a + e.dur, 0)} ms), ` +
            `${big.length} >= 200 ms: ${big.map(e => `${e.dur}@${(e.at / 1000).toFixed(1)}s`).join(', ')}`);
        for (const f of triLt.loaf.filter(e => e.dur >= 200)) {
            log(`  LoAF ${f.dur} ms @${(f.at / 1000).toFixed(1)}s blocking ${f.blocking}: ` +
                f.scripts.map(s => `${s.inv} ${s.fn || ''} ${s.src} ${s.dur}ms`).join(' | '));
        }
        log(`[${el()}] Triangulate All: ${JSON.stringify(r)}`);
        ps = await projState();
        log(`[${el()}] project: ${JSON.stringify(ps)}`);
        await timelineProbe('afterTriangulateAll');
    }
    summary.project = ps;
    if (ps.with3d === 0 && PREP !== 'none') log('  !! WARNING: still no 3D — reprojections will not be drawn; results will not reflect the user scenario');

    // IDSWITCH: run Tracks ▸ Check ID Switches per cue, as the two menu items do
    // (each its own run, so each is timed), then record the ID Switches tab's
    // rows: every change point, with "Both" where the image row agrees with a
    // size row (ui/id-switch-modal.js `listRows`).
    if (IDSWITCH.length) {
        log(`\n[${el()}] === ID-switch check: ${IDSWITCH.join(', ')} ===`);
        const r = await page.evaluate(async (cues) => {
            const m = await import('/ui/id-switch-modal.js'), rv = await import('/ui/id-switch-review.js');
            const s = window.__lucid.state.session, runs = {};
            for (const c of cues) {
                const t = performance.now();
                try { const res = await m.runIdSwitchChecks({ [c]: true }); const x = res && res[c];
                    runs[c] = { ms: Math.round(performance.now() - t), ok: !!(x && x.ok), reason: x && !x.ok ? x.reason : undefined,
                        encounters: x && x.encounters ? x.encounters.length : 0, model: x && x.model || null, timing: x && x.timing || null,
                        fps: x && x.fps, threshold: x && x.threshold,
                        // every scored contact: the threshold can be re-applied offline (markContactChanges)
                        all: x && x.encounters ? x.encounters.map(e => ({ frame: e.frame, startFrame: e.startFrame,
                            identityA: e.identityA, identityB: e.identityB, nameA: e.nameA, nameB: e.nameB, score: e.score })) : [] };
                } catch (e) { runs[c] = { err: String(e && e.stack || e).slice(0, 500) }; }
            }
            const st = s._idSwitch, rows = [];
            for (const c of ['size', 'image']) {
                const x = st && st.results[c]; if (!(x && x.ok)) continue;
                for (const f of rv.idSwitchPrimary(x)) {
                    if (c === 'image' && f.agree) continue;
                    rows.push({ cue: f.agree ? 'both' : c, frame: f.frame, startFrame: f.startFrame, a: f.nameA, b: f.nameB,
                        score: f.score, kind: f.kind || null, followOf: f.followOf ?? null,
                        switchBackAt: f.switchBackAt ?? null, switchedAt: f.switchedAt ?? null });
                }
            }
            rows.sort((p, q) => p.frame - q.frame);
            return { runs, rows, statusText: (document.getElementById('statusText') || {}).textContent || '' };
        }, IDSWITCH);
        summary.idSwitch = r;
        fs.writeFileSync(path.join(OUT_DIR, 'idswitch.json'), JSON.stringify(r, null, 1));
        const fps = ps.fps || 30, t = (f) => `${Math.floor(f / fps / 60)}:${(f / fps % 60).toFixed(1).padStart(4, '0')}`;
        for (const [c, x] of Object.entries(r.runs)) log(`  ${c.padEnd(5)}: ${JSON.stringify({ ...x, all: undefined }).slice(0, 400)}`);
        for (const w of r.rows) log(`  row ${w.cue.padEnd(5)} ${t(w.frame)} (f${w.frame})  ${w.a} <-> ${w.b}  score ${Number(w.score).toFixed(1)}  ${w.kind || ''}${w.followOf != null ? ' follow-on' : ''}${w.switchBackAt != null ? ' back@' + t(w.switchBackAt) : ''}`);
        log(`  status: ${r.statusText}`);
    }

    // DIAG_JS: run a file's code in the page (as an async function body) after
    // prep, and save what it returns to diag.json — for one-off investigations.
    if (DIAG_JS) {
        const body = fs.readFileSync(DIAG_JS, 'utf8');
        const r = await page.evaluate(async (body) => {
            const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
            try { return await new AsyncFn(body)(); } catch (e) { return { err: String(e && e.stack || e).slice(0, 800) }; }
        }, body);
        fs.writeFileSync(path.join(OUT_DIR, 'diag.json'), JSON.stringify(r));
        log(`\n[${el()}] DIAG_JS ${path.basename(DIAG_JS)} -> ${path.join(OUT_DIR, 'diag.json')}${r && r.err ? '  ERROR ' + r.err : ''}`);
    }

    // Make sure the Visibility state is the user's: everything on.
    await page.evaluate(() => {
        for (const id of ['visUser', 'visPredicted', 'visReprojections']) {
            const c = document.getElementById(id); if (c && !c.checked) { c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); }
        }
    });

    // ---------------------------------------------------------------------
    // In-page collector.
    // ---------------------------------------------------------------------
    await page.evaluate(async ({ RVFC_ALL, VFPROBE }) => {
        const B = window.__bench = {};
        // `overlayOnly` replays drawAllOverlays' per-view canvas work (same
        // modules, same options, ui/rendering.js's view loop) WITHOUT its 10 Hz
        // aux tail (updateFrameInfo / status-bar counters / timeline redraw) —
        // isolating the GPU/raster cost of the overlay canvases themselves.
        const [rmod, omod, tmod, smod] = await Promise.all([
            import('/ui/rendering.js'), import('/ui/overlays.js'),
            import('/pose/triangulation.js'), import('/ui/settings.js')]);
        B.overlayOnlyDraw = function (frameIdx) {
            const st = window.__lucid.state, session = st.session;
            if (!session) return;
            const frameGroup = session.getFrameGroup(frameIdx);
            const instanceGroups = tmod.getInstanceGroupsForFrame(frameIdx);
            const vis = rmod.getVisibilitySettings();
            for (const view of st.views) {
                if (!view.overlayCtx || !view.overlayCanvas) continue;
                const zs = view.zoom ? view.zoom.scale : 1;
                const cssW = view.overlayCanvas.offsetWidth;
                const displayW = cssW * zs;
                let ofg = null;
                if (frameGroup) {
                    ofg = { frameIdx: frameGroup.frameIdx, instances: {} };
                    for (const [cam, insts] of frameGroup.instances) ofg.instances[cam] = insts;
                }
                const viewUnlinked = [];
                if (frameGroup && (vis.showUser || vis.showPredicted)) {
                    for (const u of (frameGroup.getUnlinkedInstances(view.name) || [])) {
                        const t = u.instance.type || 'user';
                        if ((t === 'predicted' && vis.showPredicted) || (t !== 'predicted' && vis.showUser)) viewUnlinked.push(u);
                    }
                }
                omod.drawFrameOverlays(view.overlayCtx, view.name, ofg, instanceGroups, session, {
                    colorByIdentity: st.colorByIdentity, trailLength: st.trailLength, showLegend: false,
                    showUser: vis.showUser, showPredicted: vis.showPredicted, showReprojected: vis.showReprojected,
                    reprojNodeColor: vis.reprojNodeColor, showErrors: vis.showErrors,
                    userOpts: vis.userOpts, predictedOpts: vis.predictedOpts, reprojOpts: vis.reprojOpts,
                    videoWidth: view.videoWidth, videoHeight: view.videoHeight,
                    canvasWidth: view.overlayCanvas.width, canvasHeight: view.overlayCanvas.height,
                    labelDisplayScale: displayW > 0 ? view.overlayCanvas.width / displayW : 1,
                    labelRotation: Math.round(view.rotation || 0),
                    selectedInstanceGroup: null, selectedReprojected: false, selectedNodeIdx: -1,
                    hoveredNode: null, dragInfo: null, unlinkedInstances: viewUnlinked,
                    showUnlinkedBadge: vis.showUnlinkedBadge, assignmentSelectedIds: [], assignmentMode: false,
                    selectedUnlinkedId: null, editGroupTarget: null,
                    trackingExcluded: !smod.isCameraTracked(view.name),
                });
            }
        };
        const vc0 = () => window.__lucid.videoController;
        const liveViews = () => window.__lucid.state.views.filter(v => v.decoder && v.decoder._videoEl);

        // rAF sampler — runs independently of the app's loop.
        B.idleRaf = async (ms) => {
            const ts = [];
            await new Promise(res => {
                const t0 = performance.now();
                const f = (t) => { ts.push(t); if (performance.now() - t0 < ms) requestAnimationFrame(f); else res(); };
                requestAnimationFrame(f);
            });
            const d = []; for (let i = 1; i < ts.length; i++) d.push(ts[i] - ts[i - 1]);
            return d;
        };

        B.install = (scenario) => {
            const vc = vc0();
            const views = liveViews();
            const fps = views[0].decoder._fps || window.__lucid.state.fps || 30;
            const R = B.rec = {
                scenario, fps, measuring: false,
                raf: [], rafWall: [],
                draws: [],          // {t, f, ovMs, vidMs, lazyTri, drift:[...]} while measuring
                longtasks: [], loaf: [],
                rvfc: views.map(() => []),
                q0: null, q1: null,
                origDraw: vc.callbacks.drawOverlays,
                origCopy: views.map(v => v.decoder.drawCurrentFrame),
                origCap: views.map(v => v.decoder.captureCurrentFrame),
                // <video> ran out of data ('waiting') / its fetch stopped
                // progressing ('stalled'): during warm-up and while measuring.
                waiting: views.map(() => 0), stalled: views.map(() => 0), warmWaiting: views.map(() => 0),
                // startPlayback -> first draw past the start frame (set by the runner)
                startup: { t0: null, startFrame: window.__lucid.state.currentFrame, firstAdvanceMs: null },
            };
            R.mediaOff = views.map((v, i) => {
                const vel = v.decoder._videoEl;
                const w = () => { if (R.measuring) R.waiting[i]++; else R.warmWaiting[i]++; };
                const s = () => { if (R.measuring) R.stalled[i]++; };
                vel.addEventListener('waiting', w); vel.addEventListener('stalled', s);
                return () => { vel.removeEventListener('waiting', w); vel.removeEventListener('stalled', s); };
            });
            let pendingVidMs = 0, pendingTlMs = 0, pendingSeekMs = 0, tlCalled = false;
            // Index of the VideoFrame actually painted into each view's canvas
            // this draw (refresh loop only; drawImage(<video>) has no timestamp).
            let drawnIdx = new Array(views.length).fill(null);
            // Timeline playhead redraw (instance method; throttled to ~10 Hz by
            // drawAllOverlays) and updateSeekbar (incl. the ~10 Hz 3D viewport
            // update) — timed so the periodic "aux" draws can be told apart.
            const tl = window.__lucid.timeline;
            R.origTl = tl && tl.setCurrentFrame;
            if (tl && R.origTl) {
                tl.setCurrentFrame = function () {
                    const t = performance.now();
                    const r = R.origTl.apply(this, arguments);
                    pendingTlMs += performance.now() - t;
                    tlCalled = true;   // flag by call: a fast-path blit can time as 0 ms
                    return r;
                };
            }
            // 3D viewer: how often its scene gets a new frame (setFrame), what
            // that costs, and how often / how expensively it renders.
            R.v3 = { setFrame: [], render: [] };
            const v3 = window.__lucid.viewport3d;
            if (v3) {
                R.origV3Set = v3.setFrame;
                v3.setFrame = function () {
                    const t = performance.now();
                    const r = R.origV3Set.apply(this, arguments);
                    if (R.measuring) R.v3.setFrame.push({ t, ms: performance.now() - t, f: window.__lucid.state.currentFrame });
                    return r;
                };
                if (v3.renderer) {
                    R.origV3Render = v3.renderer.render;
                    v3.renderer.render = function () {
                        const t = performance.now();
                        const r = R.origV3Render.apply(this, arguments);
                        if (R.measuring) R.v3.render.push({ t, ms: performance.now() - t });
                        return r;
                    };
                }
            }
            R.origSeek = vc.callbacks.updateSeekbar;
            vc.callbacks.updateSeekbar = function () {
                const t = performance.now();
                const r = R.origSeek.apply(this, arguments);
                const dt = performance.now() - t;
                pendingSeekMs += dt;
                const last = R.draws[R.draws.length - 1];
                if (last && last.seekMs === null) { last.seekMs = dt; pendingSeekMs = 0; }
                return r;
            };
            // Time each view's video copy (decoder instance method).
            views.forEach((v, i) => {
                const orig = R.origCopy[i];
                v.decoder.drawCurrentFrame = function (ctx, w, h) {
                    const t = performance.now();
                    const r = orig.call(this, ctx, w, h);
                    pendingVidMs += performance.now() - t;
                    return r;
                };
                // Default (refresh) loop: capture the VideoFrame + drawImage it.
                // Time the capture here; the canvas draw via the ctx below.
                if (R.origCap[i]) {
                    const oc = R.origCap[i];
                    v.decoder.captureCurrentFrame = function () {
                        const t = performance.now();
                        const r = oc.call(this);
                        pendingVidMs += performance.now() - t;
                        return r;
                    };
                }
                if (v.ctx && !v.ctx.__benchWrapped) {
                    const od = v.ctx.drawImage;
                    v.ctx.drawImage = function (img) {
                        if (typeof VideoFrame === 'function' && img instanceof VideoFrame) {
                            drawnIdx[i] = Math.round(img.timestamp / 1e6 * fps);
                        }
                        const t = performance.now();
                        const r = od.apply(this, arguments);
                        pendingVidMs += performance.now() - t;
                        return r;
                    };
                    v.ctx.__benchWrapped = od;
                }
            });
            // Wrap the overlay callback (the loop reads self.callbacks.drawOverlays each tick).
            const realDraw = scenario === 'noOverlay' ? function () {}
                : scenario === 'overlayOnly' ? B.overlayOnlyDraw : R.origDraw;
            vc.callbacks.drawOverlays = function (f, viewFrames) {
                const st = window.__lucid.state;
                let lazyTri = 0;
                const gs = st.session && st.session.instanceGroups && st.session.instanceGroups.get(f);
                if (gs) for (const g of gs) {
                    if (g.points3d && g.points3d.length &&
                        !(g.reprojectedInstances && g.reprojectedInstances.size) &&
                        !(g.reprojections && Object.keys(g.reprojections).length)) lazyTri++;
                }
                const t = performance.now();
                const r = realDraw.apply(this, arguments);
                const ovMs = performance.now() - t;
                if (!R.measuring && st.isPlaying && R.startup.t0 != null && R.startup.firstAdvanceMs == null &&
                    f > R.startup.startFrame) R.startup.firstAdvanceMs = performance.now() - R.startup.t0;
                if (R.measuring && st.isPlaying) {
                    const drift = [];
                    for (let i = 1; i < views.length; i++) {
                        drift.push(Math.round(views[i].decoder._videoEl.currentTime * fps) - f);
                    }
                    let vf = null;
                    if (VFPROBE && typeof VideoFrame === 'function') {
                        vf = [];
                        for (let i = 0; i < views.length; i++) {
                            try {
                                const fr = new VideoFrame(views[i].decoder._videoEl);
                                // vs THIS view's overlay frame (per-view in the
                                // refresh loop; the shared f otherwise)
                                const ov = viewFrames && viewFrames[views[i].name] != null ? viewFrames[views[i].name] : f;
                                vf.push(Math.round(fr.timestamp / 1e6 * fps) - ov);
                                fr.close();
                            } catch (e) { vf.push(null); }
                        }
                    }
                    // drawn: (frame painted into the canvas) - (frame overlaid), per view.
                    let drawn = null;
                    if (viewFrames) {
                        drawn = views.map((vv, i) => (drawnIdx[i] == null || viewFrames[vv.name] == null) ? null : drawnIdx[i] - viewFrames[vv.name]);
                    }
                    const vfr = viewFrames ? views.map(vv => viewFrames[vv.name]).filter(x => x != null) : null;
                    const spread = vfr && vfr.length ? Math.max(...vfr) - Math.min(...vfr) : null;
                    R.draws.push({ t, f, vf, drawn, spread, ovMs, vidMs: pendingVidMs, tlMs: pendingTlMs, seekMs: null,
                        aux: tlCalled, lazyTri,
                        // Lazy project + frame not hydrated: drawAllOverlays
                        // clears the overlay and returns, i.e. a BLANK overlay.
                        blank: !!(st.session && st.session.lazyLoader && !st.session.frameGroups.has(f)),
                        primaryCT: Math.round(views[0].decoder._videoEl.currentTime * fps) - f, drift });
                }
                pendingVidMs = 0; pendingTlMs = 0; tlCalled = false;
                drawnIdx = new Array(views.length).fill(null);
                return r;
            };
            // rAF sampler.
            const rafLoop = (t) => {
                if (!B.rec || B.rec !== R) return;
                if (R.measuring) { R.raf.push(t); R.rafWall.push(performance.now()); }
                requestAnimationFrame(rafLoop);
            };
            requestAnimationFrame(rafLoop);
            // Long tasks + LoAF.
            R.obsLT = new PerformanceObserver(list => {
                if (!R.measuring) return;
                for (const e of list.getEntries()) R.longtasks.push({ start: e.startTime, dur: e.duration });
            });
            R.obsLT.observe({ type: 'longtask', buffered: false });
            try {
                R.obsLoaf = new PerformanceObserver(list => {
                    if (!R.measuring) return;
                    for (const e of list.getEntries()) {
                        R.loaf.push({
                            start: e.startTime, dur: e.duration, blocking: e.blockingDuration,
                            renderStart: e.renderStart, styleLayoutStart: e.styleAndLayoutStart,
                            scripts: (e.scripts || []).map(s => ({
                                inv: s.invoker, type: s.invokerType, fn: s.sourceFunctionName,
                                url: (s.sourceURL || '').replace(/^.*\/\/[^/]+/, ''), dur: s.duration,
                                fsl: s.forcedStyleAndLayoutDuration,
                            })),
                        });
                    }
                });
                R.obsLoaf.observe({ type: 'long-animation-frame', buffered: false });
            } catch (e) { R.loafErr = String(e); }
            // Optional rVFC on every view (incl. primary — rVFC callbacks are per request, so this
            // does not interfere with the app's own chain on view 0).
            if (RVFC_ALL || scenario === 'rvfc') {
                views.forEach((v, i) => {
                    const vel = v.decoder._videoEl;
                    const cb = (now, md) => {
                        if (!B.rec || B.rec !== R) return;
                        if (R.measuring) R.rvfc[i].push({ now, mt: md.mediaTime, pf: md.presentedFrames, edt: md.expectedDisplayTime });
                        vel.requestVideoFrameCallback(cb);
                    };
                    vel.requestVideoFrameCallback(cb);
                });
            }
            return { views: views.map(v => v.name), fps, primary: views[0].name };
        };

        B.quality = () => liveViews().map(v => {
            const q = v.decoder._videoEl.getVideoPlaybackQuality();
            return { name: v.name, total: q.totalVideoFrames, dropped: q.droppedVideoFrames, corrupted: q.corruptedVideoFrames };
        });

        B.beginMeasure = () => {
            const R = B.rec, su = R.startup;
            if (su.t0 != null) {   // how far warm-up got vs. a clean start
                su.warmupMs = performance.now() - su.t0;
                su.warmupFrames = window.__lucid.state.currentFrame - su.startFrame;
                su.warmupExpected = Math.round(su.warmupMs / 1000 * R.fps * (window.__lucid.state.speedMultiplier || 1));
            }
            R.mem = [B.memNow()];
            R.memTimer = setInterval(() => R.mem.push(B.memNow()), 1000);
            R.q0 = B.quality(); R.t0 = performance.now(); R.measuring = true;
        };
        B.memNow = () => {
            const m = performance.memory || {}, st = window.__lucid.state, s = st.session;
            return { used: m.usedJSHeapSize, total: m.totalJSHeapSize, limit: m.jsHeapSizeLimit,
                     resident: s && s.frameGroups ? s.frameGroups.size : null,
                     // frames holding cached per-frame reprojection results
                     reprojFrames: st.triangulationResults ? st.triangulationResults.size : null };
        };
        B.endMeasure = () => {
            const R = B.rec;
            R.measuring = false; R.t1 = performance.now(); R.q1 = B.quality();
            clearInterval(R.memTimer); delete R.memTimer; R.mem.push(B.memNow());
            R.endFrame = window.__lucid.state.currentFrame;
            return true;
        };
        B.uninstall = () => {
            const R = B.rec; if (!R) return;
            const vc = vc0();
            vc.callbacks.drawOverlays = R.origDraw;
            vc.callbacks.updateSeekbar = R.origSeek;
            const v3u = window.__lucid.viewport3d;
            if (v3u && R.origV3Set) v3u.setFrame = R.origV3Set;
            if (v3u && v3u.renderer && R.origV3Render) v3u.renderer.render = R.origV3Render;
            if (R.origTl && window.__lucid.timeline) window.__lucid.timeline.setCurrentFrame = R.origTl;
            liveViews().forEach((v, i) => {
                if (R.origCopy[i]) v.decoder.drawCurrentFrame = R.origCopy[i];
                if (R.origCap && R.origCap[i]) v.decoder.captureCurrentFrame = R.origCap[i];
                if (v.ctx && v.ctx.__benchWrapped) { v.ctx.drawImage = v.ctx.__benchWrapped; delete v.ctx.__benchWrapped; }
            });
            try { R.obsLT.disconnect(); } catch (e) {}
            try { R.obsLoaf && R.obsLoaf.disconnect(); } catch (e) {}
            for (const off of (R.mediaOff || [])) off();
            delete R.mediaOff;
            B.rec = null;
            return R;
        };
    }, { RVFC_ALL, VFPROBE });

    // ---------------------------------------------------------------------
    // HEAPPROBE: what is the live graph made of, and what does a full GC cost?
    // ---------------------------------------------------------------------
    if (HEAPPROBE) {
        log(`\n[${el()}] === heap probe ===`);
        const cdp = await page.context().newCDPSession(page);
        const GC_REPS = Number(process.env.GC_REPS || 3);
        const timedGc = () => page.evaluate((reps) => {
            const t = []; for (let i = 0; i < reps; i++) { const a = performance.now(); gc(); t.push(performance.now() - a); }
            const m = performance.memory || {};
            return { gcMs: t.map(x => Math.round(x)), usedMB: Math.round((m.usedJSHeapSize || 0) / 1048576) };
        }, GC_REPS);
        const heapUsage = async () => { const h = await cdp.send('Runtime.getHeapUsage'); return { v8UsedMB: Math.round(h.usedSize / 1048576), v8TotalMB: Math.round(h.totalSize / 1048576), embedderMB: h.embedderHeapUsedSize != null ? Math.round(h.embedderHeapUsedSize / 1048576) : null, backingStoreMB: h.backingStorageSize != null ? Math.round(h.backingStorageSize / 1048576) : null }; };
        await timedGc();
        const census = await page.evaluate(async () => {
            const pd = await import('/pose/pose-data.js');
            // A member on the shared all-NaN placeholder buffer (`_lazy2d`) owns no buffer.
            const isPlaceholder = (xy) => typeof pd.isLazyPlaceholderXY === 'function' && pd.isLazyPlaceholderXY(xy);
            const s = window.__lucid.state.session;
            const C = { nodes: s.skeleton ? s.skeleton.nodes.length : null, cams: s.cameras.length,
                groupFrames: s.instanceGroups.size, groups: 0, members: 0, membersLazy2d: 0,
                xyBytes: {}, xyOnHeap: 0, xyViews: 0, xyOwnBuffer: 0, xySharedPlaceholder: 0, occTypes: {}, originalXY: 0, nulledSets: 0,
                memberOwnKeys: {}, reprojMaps: 0, reprojEntries: 0, reprojObjs: 0, usedCameras: 0, usedCamerasPrevSame: 0,
                points3d: 0, points3dBytes: {}, p3dOwnBuffer: 0, groupOwnKeys: {},
                fimSize: s.frameIdentityMap.size, fimHeapNumberKeys: 0, fimStringKeys: 0, resident: s.frameGroups.size };
            let prevUc = null;
            for (const [, gs] of s.instanceGroups) {
                for (const g of gs) {
                    C.groups++;
                    const gk = Object.keys(g).length; C.groupOwnKeys[gk] = (C.groupOwnKeys[gk] || 0) + 1;
                    if (g.reprojectedInstances) { C.reprojMaps++; C.reprojEntries += g.reprojectedInstances.size; }
                    if (g.reprojections) C.reprojObjs++;
                    if (g.usedCameras) { C.usedCameras++; if (g.usedCameras === prevUc) C.usedCamerasPrevSame++; prevUc = g.usedCameras; }
                    if (g.points3d) { C.points3d++; const b = g.points3d.byteLength; C.points3dBytes[b] = (C.points3dBytes[b] || 0) + 1; if (g.points3d.buffer.byteLength === b) C.p3dOwnBuffer++; }
                    for (const [, m] of g.instances) {
                        C.members++;
                        if (m._lazy2d) C.membersLazy2d++;
                        const xy = m._xy;
                        if (xy) {
                            C.xyBytes[xy.byteLength] = (C.xyBytes[xy.byteLength] || 0) + 1;
                            if (xy.byteLength <= 64) C.xyOnHeap++;
                            if (isPlaceholder(xy)) C.xySharedPlaceholder++;
                            else if (xy.byteOffset !== 0 || xy.buffer.byteLength !== xy.byteLength) C.xyViews++;
                            else C.xyOwnBuffer++;
                        }
                        const ot = typeof m._occ; C.occTypes[ot] = (C.occTypes[ot] || 0) + 1;
                        if (m._originalXY) C.originalXY++;
                        if (m.nulledNodes) C.nulledSets++;
                        const mk = Object.keys(m).length; C.memberOwnKeys[mk] = (C.memberOwnKeys[mk] || 0) + 1;
                    }
                }
            }
            // A plain Map stores a non-Smi number key — every packed key past
            // frame 127 — as a heap Number; `fimStorage` names the map's class
            // so the count is only reported where that is how keys are kept.
            C.fimStorage = s.frameIdentityMap.constructor && s.frameIdentityMap.constructor.name;
            const plainMap = Object.getPrototypeOf(s.frameIdentityMap) === Map.prototype;
            for (const k of s.frameIdentityMap.keys()) {
                if (typeof k === 'string') C.fimStringKeys++;
                else if (plainMap && !(k <= 1073741823 && k >= -1073741824 && (k | 0) === k)) C.fimHeapNumberKeys++;
            }
            return C;
        });
        log(`  census: ${JSON.stringify(census)}`);
        const base = await timedGc();
        const hu = await heapUsage();
        { const so = base.gcMs.slice().sort((a, b) => a - b);
          log(`  forced full GC (x${so.length}): ${JSON.stringify(base.gcMs)} ms — median ${so[so.length >> 1]}, min ${so[0]} | usedJSHeapSize ${base.usedMB} MB | ${JSON.stringify(hu)}`); }
        summary.heapProbe = { census, gc: base, heapUsage: hu };
        if (STRIP) {
            const steps = [
                ['frameIdentityMap', () => { window.__lucid.state.session.frameIdentityMap.clear(); }],
                ['member _xy -> one shared buffer', () => {
                    const s = window.__lucid.state.session; const shared = new Float64Array(64);
                    for (const [, gs] of s.instanceGroups) for (const g of gs) for (const [, m] of g.instances) { m._xy = shared.subarray(0, m._xy ? m._xy.length : 0); m._originalXY = null; }
                }],
                ['member _xy views -> one shared view', () => {
                    const s = window.__lucid.state.session; const shared = new Float64Array(64);
                    for (const [, gs] of s.instanceGroups) for (const g of gs) for (const [, m] of g.instances) m._xy = shared;
                }],
                ['members (instances Maps emptied)', () => {
                    const s = window.__lucid.state.session;
                    for (const [, gs] of s.instanceGroups) for (const g of gs) g.instances = null;
                }],
                ['reprojectedInstances Maps', () => {
                    const s = window.__lucid.state.session;
                    for (const [, gs] of s.instanceGroups) for (const g of gs) g.reprojectedInstances = null;
                }],
                ['usedCameras Sets', () => {
                    const s = window.__lucid.state.session;
                    for (const [, gs] of s.instanceGroups) for (const g of gs) g.usedCameras = null;
                }],
                ['points3d', () => {
                    const s = window.__lucid.state.session;
                    for (const [, gs] of s.instanceGroups) for (const g of gs) g.points3d = null;
                }],
                ['instanceGroups', () => { window.__lucid.state.session.instanceGroups.clear(); }],
                ['frameGroups', () => { window.__lucid.state.session.frameGroups.clear(); }],
            ];
            summary.heapProbe.strip = [];
            let prev = base;
            for (const [label, fn] of steps) {
                await page.evaluate(`(${fn.toString()})()`);
                const r = await timedGc();
                const med = (a) => a.slice().sort((x, y) => x - y)[1];
                log(`  strip ${label.padEnd(36)} -> full GC ${JSON.stringify(r.gcMs)} ms (median ${med(r.gcMs)}, was ${med(prev.gcMs)}) | used ${r.usedMB} MB (was ${prev.usedMB})`);
                summary.heapProbe.strip.push({ label, gcMs: r.gcMs, usedMB: r.usedMB });
                prev = r;
            }
            fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
            throw new Error('STRIP=1 destroyed the session (by design) — run over');
        }
        fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
    }

    // Baseline display cadence while idle (no playback).
    const idle = await page.evaluate(() => window.__bench.idleRaf(3000));
    summary.idleRaf = dist(idle);
    log(`\n[${el()}] idle rAF interval: ${JSON.stringify(summary.idleRaf)}  ` +
        `(=> display ~${(1000 / summary.idleRaf.median).toFixed(0)} Hz)`);

    // Returns how long the (paused) seek took to show `start` in every view.
    async function seekStart(start = START) {
        const ms = await page.evaluate(async (start) => {
            const vc = window.__lucid.videoController;
            if (window.__lucid.state.isPlaying) vc.stopPlayback();
            const t = performance.now();
            await vc.seekToFrame(start);
            return performance.now() - t;
        }, start);
        await sleep(1500);
        return ms;
    }

    async function runScenario(name, { trace = false, secs = DUR } = {}) {
        const start = startOf(name);
        log(`\n[${el()}] === scenario ${name}${trace ? ' (TRACED)' : ''} === (start frame ${start})`);
        const seekMs = await seekStart(start);
        name = name.replace(/@\d+$/, '');
        await page.evaluate((name) => {
            const c = document.getElementById('visReprojections');
            const want = name !== 'noReproj';
            if (c && c.checked !== want) { c.checked = want; c.dispatchEvent(new Event('change', { bubbles: true })); }
        }, name.replace(/-traced$|#.*$/, ''));
        const base = name.replace(/-traced$|#.*$/, '');
        // trails<N> = full, with Tracks ▸ Node Trails set to N frames (issue #102
        // presets 10/50/100/250/500). Every other scenario runs with trails OFF,
        // so a trails run cannot leak into the next one.
        const trailMatch = /^trails(\d+)$/.exec(base);
        await page.evaluate((n) => { window.__lucid.state.trailLength = n; }, trailMatch ? Number(trailMatch[1]) : 0);
        const hideInfo = base === 'noInfo' || base === 'lean';
        const hide3d = base === 'no3d' || base === 'lean';
        await page.evaluate(async ({ hideInfo, hide3d }) => {
            const pv = await import('/ui/panel-visibility.js');
            const uw = await import('/ui/ui-wiring.js');
            window.__benchRestore = [];
            if (hideInfo && pv.isInfoPanelVisible()) { uw.toggleInfoPanel(); window.__benchRestore.push('info'); }
            const v3 = window.__lucid.viewport3d;
            if (hide3d && v3 && v3._visible) { uw.toggle3DViewport(); window.__benchRestore.push('3d'); }
        }, { hideInfo, hide3d });
        if (hideInfo || hide3d) await sleep(500);
        // domVideos: put each (normally detached) <video> element on the page —
        // a 4x3 px, near-transparent box in the corner — for this run only.
        // Tests whether Chrome presents/schedules an ATTACHED video differently.
        // rafFallback: hide requestVideoFrameCallback from the <video> elements
        // so startPlayback takes the app's EXISTING rAF fallback loop (redraw
        // every display refresh, index from the primary's currentTime) instead
        // of the rVFC loop driven by the primary's presented frames.
        // rvfcLoop: the previous playback loop (opt-in flag), for A/B.
        await page.evaluate((on) => { window.LUCID_PLAYBACK_LOOP = on ? 'rvfc' : undefined; }, base === 'rvfcLoop');
        if (base === 'rafFallback') {
            await page.evaluate(() => {
                for (const v of window.__lucid.state.views) {
                    const el = v.decoder && v.decoder._videoEl;
                    if (el) el.requestVideoFrameCallback = undefined;
                }
            });
        }
        if (base === 'domVideos') {
            await page.evaluate(() => {
                const box = document.createElement('div');
                box.id = '__benchVidBox';
                box.style.cssText = 'position:fixed;left:0;bottom:0;display:flex;gap:1px;opacity:0.02;pointer-events:none;z-index:99999';
                for (const v of window.__lucid.state.views) {
                    const el = v.decoder && v.decoder._videoEl; if (!el) continue;
                    el.style.cssText = 'width:4px;height:3px';
                    box.appendChild(el);
                }
                document.body.appendChild(box);
            });
            await sleep(500);
        }
        // idswitch: a synthetic ID-switch result on the first two identities whose
        // row interval (lead-in .. 1 s after) covers warm-up + measurement, selected,
        // with the tab showing — the per-frame work the ID Switches review adds.
        if (base === 'idswitch') {
            const sel = await page.evaluate(async ({ START, W }) => {
                const S = window.__lucid.state, s = S.session, fps = S.fps || 30;
                const ids = (s.identities || []).slice(0, 2);
                if (ids.length < 2) return 'needs two identities';
                const flag = { frame: START + Math.round((W + 2) * fps), startFrame: START + Math.round(fps),
                               nameA: ids[0].name, nameB: ids[1].name, identityA: ids[0].id, identityB: ids[1].id,
                               score: -80, cue: 'size', kind: 'onset', switchBackAt: null, flagged: true, continues: false };
                const key = 'size:' + flag.frame + ':' + flag.nameA + ':' + flag.nameB;
                s._idSwitch = { results: { size: { ok: true, flags: [flag], changes: [], encounters: [{}], sampleHz: 15, step: 2, fps, fpsFromVideo: true } },
                                reviewed: new Set(), fixes: [], showRepeats: false, current: key };
                const M = await import('/ui/id-switch-modal.js');
                M.refreshIdSwitchPanel(s); M.openIdSwitchPanel(); M.updateIdSwitchProgress(S.currentFrame);
                const H = await import('/ui/id-switch-highlight.js');
                return { target: H.getIdSwitchHighlight(), bar: !!document.querySelector('#idSwitchPanel .id-switch-row.is-current .id-switch-phead') };
            }, { START: start, W: WARMUP + secs });
            log(`  idswitch: ${JSON.stringify(sel)}`);
            await sleep(500);
        }
        const info = await page.evaluate((n) => window.__bench.install(n), base);
        await page.evaluate((SPEED) => {
            window.__lucid.state.speedMultiplier = SPEED;
            window.__bench.rec.startup.t0 = performance.now();
            window.__lucid.videoController.startPlayback();
        }, SPEED);
        await sleep(WARMUP * 1000);
        let tracePath = null;
        if (trace) {
            tracePath = path.join(OUT_DIR, 'trace.json');
            await browser.startTracing(page, {
                path: tracePath, screenshots: false,
                categories: [
                    '-*', 'devtools.timeline', 'disabled-by-default-devtools.timeline',
                    'disabled-by-default-devtools.timeline.frame', 'disabled-by-default-devtools.timeline.stack',
                    'v8.execute', 'blink.user_timing', 'toplevel', 'benchmark', 'cc', 'gpu', 'viz', 'media',
                    'disabled-by-default-v8.cpu_profiler', 'latencyInfo', 'loading', 'rail',
                    // GC: MajorGC/MinorGC (+ heap before/after) and V8's per-phase
                    // GC events, so `gc` in the trace summary can say how much of
                    // the main thread garbage collection takes.
                    'v8', 'disabled-by-default-v8.gc',
                ],
            });
        }
        await page.evaluate(() => window.__bench.beginMeasure());
        await sleep(secs * 1000);
        await page.evaluate(() => window.__bench.endMeasure());
        if (trace) await browser.stopTracing();
        const R = await page.evaluate(() => {
            const R = window.__bench.uninstall();
            window.__lucid.videoController.stopPlayback();
            // The status bar's project-wide counters are not recomputed during
            // playback; stopPlayback's final redraw must leave them correct.
            // Triangulated = frames with 3D over the WHOLE project
            // (`instanceGroups`), not the resident `frameGroups` window.
            {
                const s = window.__lucid.state.session;
                let tri = 0;
                for (const [, gs] of s.instanceGroups) if (gs.some(g => g.points3d)) tri++;
                const el = document.getElementById('statusTriangulatedFrames');
                R.statusBar = { expectedTriangulated: tri, shown: el ? el.textContent : null };
            }
            R.panels = {
                infoVisible: !(window.__benchRestore || []).includes('info'),
                viewer3dVisible: !!(window.__lucid.viewport3d && window.__lucid.viewport3d._visible),
            };
            delete R.origDraw; delete R.origCopy; delete R.origCap; delete R.origSeek; delete R.origTl; delete R.origV3Set; delete R.origV3Render; delete R.obsLT; delete R.obsLoaf;
            return R;
        });
        await page.evaluate(async () => {
            const uw = await import('/ui/ui-wiring.js');
            for (const k of (window.__benchRestore || [])) {
                if (k === 'info') uw.toggleInfoPanel();
                if (k === '3d') uw.toggle3DViewport();
            }
            window.__benchRestore = [];
            window.LUCID_PLAYBACK_LOOP = undefined;          // undo rvfcLoop
            const s = window.__lucid.state.session;
            if (s && s._idSwitch) { delete s._idSwitch; (await import('/ui/id-switch-modal.js')).refreshIdSwitchPanel(s); }   // undo idswitch
            for (const v of window.__lucid.state.views) {   // undo rafFallback's shadowing
                const el = v.decoder && v.decoder._videoEl;
                if (el && Object.prototype.hasOwnProperty.call(el, 'requestVideoFrameCallback')) delete el.requestVideoFrameCallback;
            }
            const box = document.getElementById('__benchVidBox');
            if (box) {   // detach the videos again (back to the app's normal state)
                for (const el of Array.from(box.children)) { el.style.cssText = ''; box.removeChild(el); }
                box.remove();
            }
        });
        return { info, R, tracePath, seekMs, start };
    }

    // What the SCREEN showed, refresh by refresh. The display can show at most
    // `hz` images/s, so 150 fps video at 1x must skip frames even when playback
    // is perfect: the ideal advance per refresh is fps*speed/hz (1.25 at 120 Hz
    // -> steps of 1,1,1,2; 2.5 at 60 Hz -> 2,3,2,3). So judge against THAT, not
    // against "every video frame". Each refresh slot on the vsync grid shows the
    // newest frame drawn before that refresh's rAF callback (rVFC callbacks run
    // before rAF in the same rendering step); a slot with no rAF (missed vsync)
    // repeats the previous image. `stride` 2 samples every other slot: a
    // PROJECTION of a 60 Hz display from a 120 Hz run (same draw timeline; a real
    // 60 Hz display would also halve the per-refresh work, so this is
    // conservative).
    function displayed(R, periodMs, stride, phase) {
        if (!R.raf.length || !R.draws.length) return null;
        const slots = [];
        let j = -1, lastF = null, lastSlot = -1;
        for (let k = 0; k < R.raf.length; k++) {
            while (j + 1 < R.draws.length && R.draws[j + 1].t <= R.rafWall[k]) j++;
            const slot = Math.round((R.raf[k] - R.raf[0]) / periodMs);
            for (let m = lastSlot + 1; m < slot; m++) slots.push(lastF);   // missed vsync: image held
            if (j >= 0) lastF = R.draws[j].f;
            slots.push(lastF);
            lastSlot = slot;
        }
        const seq = [];
        for (let i = phase; i < slots.length; i += stride) if (slots[i] != null) seq.push(slots[i]);
        const hz = 1000 / (periodMs * stride);
        const ideal = (R.fps * SPEED) / hz;
        const lo = Math.floor(ideal), hi = Math.ceil(ideal);
        const steps = {}; let holds = 0, bigJumps = 0, bigJumpFrames = 0, back = 0, onCadence = 0;
        for (let i = 1; i < seq.length; i++) {
            const d = seq[i] - seq[i - 1];
            const k = d < 0 ? '<0' : d >= hi + 3 ? '+' + (hi + 3) + '..' : '+' + d;
            steps[k] = (steps[k] || 0) + 1;
            if (d < 0) back++;
            else if (d < lo || (d === 0 && ideal > 0)) holds++;
            else if (d > hi) { bigJumps++; bigJumpFrames += d - hi; }
            else onCadence++;
        }
        const n = Math.max(1, seq.length - 1);
        // How many refreshes each shown frame stayed on screen. Ideal: the
        // display/content ratio r = hz / (fps*speed) rounded down/up (2,2,2…
        // for 60 fps on 120 Hz; 1,1,1… with regular skips for 150 fps). A
        // frame held 3 refreshes then the next for 1 is judder even though
        // every step is "on cadence".
        const r = hz / (R.fps * SPEED);
        const rr = Math.round(r);
        const idealRun = r < 1 ? [1] : Math.abs(r - rr) < 0.05 ? [rr] : [Math.floor(r), Math.ceil(r)];
        const runs = {}; let irregular = 0, nRuns = 0, run = 1;
        for (let i = 1; i <= seq.length; i++) {
            if (i < seq.length && seq[i] === seq[i - 1]) { run++; continue; }
            if (i > 1 || run > 0) {
                // skip the first and last (truncated) runs
                if (i - run > 0 && i < seq.length) {
                    nRuns++; const k = run >= 5 ? '5+' : String(run); runs[k] = (runs[k] || 0) + 1;
                    if (idealRun.indexOf(run) < 0) irregular++;
                }
            }
            run = 1;
        }
        return {
            idealFrameDuration: idealRun,
            frameDurations: runs,
            irregularDurationPct: +(100 * irregular / Math.max(1, nRuns)).toFixed(1),
            hz: +hz.toFixed(1), idealStep: +ideal.toFixed(3), idealSteps: lo === hi ? [lo] : [lo, hi],
            refreshes: seq.length, steps,
            onCadencePct: +(100 * onCadence / n).toFixed(1),
            holds,            // refresh showed the same (or too-little-advanced) image: a stall
            bigJumps,         // advanced more than the ideal cadence allows: a visible skip
            bigJumpFrames,
            backwards: back,
            newImagesPerSec: +((n - (steps['+0'] || 0)) / (seq.length / hz)).toFixed(1),
        };
    }

    function analyze(name, info, R) {
        const wall = (R.t1 - R.t0) / 1000;
        const rafD = []; for (let i = 1; i < R.raf.length; i++) rafD.push(R.raf[i] - R.raf[i - 1]);
        const drawD = []; for (let i = 1; i < R.draws.length; i++) drawD.push(R.draws[i].t - R.draws[i - 1].t);
        const steps = {}; let skippedFrames = 0, repeats = 0, backwards = 0;
        for (let i = 1; i < R.draws.length; i++) {
            const d = R.draws[i].f - R.draws[i - 1].f;
            const k = d >= 4 ? '+4..' : d < 0 ? '<0' : (d > 0 ? '+' : '') + d;
            steps[k] = (steps[k] || 0) + 1;
            if (d > 1) skippedFrames += d - 1;
            if (d === 0) repeats++;
            if (d < 0) backwards++;
        }
        // Attribute each overlay frame-skip to the cost of the draw before it.
        let skipAfterAux = 0, skipAfterExpensive = 0, skipEvents = 0;
        for (let i = 1; i < R.draws.length; i++) {
            if (R.draws[i].f - R.draws[i - 1].f <= 1) continue;
            skipEvents++;
            const p = R.draws[i - 1];
            if (p.aux) skipAfterAux++;
            if (p.ovMs + p.vidMs + (p.seekMs || 0) > 8) skipAfterExpensive++;
        }
        const advanced = R.draws.length ? R.draws[R.draws.length - 1].f - R.draws[0].f : 0;
        const quality = R.q1.map((q, i) => ({
            name: q.name,
            presented: q.total - R.q0[i].total,
            dropped: q.dropped - R.q0[i].dropped,
            corrupted: q.corrupted - R.q0[i].corrupted,
        }));
        // drift: per secondary view, distribution of (its frame - overlaid frame)
        const driftPerView = info.views.slice(1).map((vn, j) => {
            const vals = R.draws.map(d => d.drift[j]);
            const hist = {}; for (const v of vals) { const k = v > 3 ? '>3' : v < -3 ? '<-3' : String(v); hist[k] = (hist[k] || 0) + 1; }
            const abs = vals.map(Math.abs);
            return { view: vn, meanAbs: +(abs.reduce((a, b) => a + b, 0) / (abs.length || 1)).toFixed(2), maxAbs: Math.max(0, ...abs), hist };
        });
        const primaryCT = {}; for (const d of R.draws) { const k = String(d.primaryCT); primaryCT[k] = (primaryCT[k] || 0) + 1; }
        // LoAF attribution
        const byScript = {};
        let loafTotal = 0, loafBlocking = 0;
        for (const e of R.loaf) {
            loafTotal += e.dur; loafBlocking += e.blocking || 0;
            for (const s of e.scripts) {
                const k = `${s.type}:${s.inv} ${s.fn || ''} ${s.url || ''}`.trim();
                const o = byScript[k] || (byScript[k] = { n: 0, ms: 0, fslMs: 0 });
                o.n++; o.ms += s.dur; o.fslMs += s.fsl || 0;
            }
        }
        const loafTop = Object.entries(byScript).sort((a, b) => b[1].ms - a[1].ms).slice(0, 10)
            .map(([k, v]) => ({ script: k.slice(0, 160), n: v.n, ms: Math.round(v.ms), forcedStyleLayoutMs: Math.round(v.fslMs) }));
        const rvfc = R.rvfc.map((arr, i) => {
            if (!arr.length) return null;
            const iv = []; let pfGaps = 0, mtSkips = 0;
            for (let k = 1; k < arr.length; k++) {
                iv.push(arr[k].now - arr[k - 1].now);
                if (arr[k].pf - arr[k - 1].pf > 1) pfGaps += arr[k].pf - arr[k - 1].pf - 1;
                const df = Math.round((arr[k].mt - arr[k - 1].mt) * R.fps);
                if (df > 1) mtSkips += df - 1;
            }
            return { view: info.views[i], callbacks: arr.length, hz: +(arr.length / wall).toFixed(1),
                interval: dist(iv), presentedFrameGaps: pfGaps, mediaTimeSkippedFrames: mtSkips };
        }).filter(Boolean);

        return {
            wallS: +wall.toFixed(2),
            raf: { ...dist(rafD), over33: countOver(rafD, 33.4), over17: countOver(rafD, 17.0), hz: +(R.raf.length / wall).toFixed(1) },
            appDraws: {
                count: R.draws.length, hz: +(R.draws.length / wall).toFixed(1),
                interval: dist(drawD), over33: countOver(drawD, 33.4), over20: countOver(drawD, 20),
                frameSteps: steps, skippedVideoFramesInOverlay: skippedFrames,
                skipEvents, skipEventsAfterAuxDraw: skipAfterAux, skipEventsAfterDrawOver8ms: skipAfterExpensive, repeats, backwards,
                framesAdvanced: advanced, expectedFrames: Math.round(wall * R.fps),
                effectiveSpeed: +(advanced / (wall * R.fps)).toFixed(3),
                uniqueFramesShownPerSec: +((R.draws.length - repeats) / wall).toFixed(1),
            },
            cost: {
                overlayMs: dist(R.draws.map(d => d.ovMs)),
                videoCopyMs: dist(R.draws.map(d => d.vidMs)),
                // The ~10 Hz draws that also run updateFrameInfo + timeline redraw
                // (rendering.js AUX_UPDATE_MS) vs the plain per-frame draws.
                auxDraws: R.draws.filter(d => d.aux).length,
                overlayMsAux: dist(R.draws.filter(d => d.aux).map(d => d.ovMs)),
                overlayMsPlain: dist(R.draws.filter(d => !d.aux).map(d => d.ovMs)),
                timelineMsAux: dist(R.draws.filter(d => d.aux).map(d => d.tlMs)),
                seekbarMs: dist(R.draws.filter(d => d.seekMs != null).map(d => d.seekMs)),
                totalCallbackMs: dist(R.draws.map(d => d.ovMs + d.vidMs + (d.seekMs || 0))),
                drawsWithLazyRetriangulation: R.draws.filter(d => d.lazyTri > 0).length,
                lazyRetriangulatedGroups: R.draws.reduce((a, d) => a + d.lazyTri, 0),
            },
            videoQuality: quality,
            droppedTotal: quality.reduce((a, q) => a + q.dropped, 0),
            primaryCurrentTimeVsOverlaid: primaryCT,
            interViewDrift: driftPerView,
            longTasks: { count: R.longtasks.length, totalMs: Math.round(R.longtasks.reduce((a, e) => a + e.dur, 0)), ...(() => { const d = dist(R.longtasks.map(e => e.dur)); return { median: d.median, max: d.max }; })() },
            loaf: { count: R.loaf.length, totalMs: Math.round(loafTotal), blockingMs: Math.round(loafBlocking), err: R.loafErr || null, top: loafTop },
            rvfc,
            memory: (() => {
                const m = R.mem || []; if (!m.length || m[0].used == null) return null;
                const MB = (x) => Math.round(x / 1048576);
                const used = m.map(x => x.used);
                return { usedStartMB: MB(used[0]), usedEndMB: MB(used[used.length - 1]),
                         usedMaxMB: MB(Math.max(...used)), usedMinMB: MB(Math.min(...used)),
                         totalMaxMB: MB(Math.max(...m.map(x => x.total))), limitMB: MB(m[0].limit),
                         residentStart: m[0].resident, residentEnd: m[m.length - 1].resident,
                         reprojFramesStart: m[0].reprojFrames, reprojFramesEnd: m[m.length - 1].reprojFrames };
            })(),
            media: {   // per view: <video> 'waiting' (ran out of data) / 'stalled' events
                waiting: R.waiting, stalled: R.stalled, warmupWaiting: R.warmWaiting,
                waitingTotal: R.waiting.reduce((a, b) => a + b, 0),
                warmupWaitingTotal: R.warmWaiting.reduce((a, b) => a + b, 0),
            },
            startup: R.startup && {
                firstAdvanceMs: R.startup.firstAdvanceMs == null ? null : Math.round(R.startup.firstAdvanceMs),
                warmupMs: Math.round(R.startup.warmupMs || 0),
                warmupFrames: R.startup.warmupFrames, warmupExpected: R.startup.warmupExpected,
            },
            blankOverlayDraws: R.draws.filter(d => d.blank).length,
            // per view: (frame PAINTED into the canvas) - (frame overlaid on it)
            drawnVsOverlay: (() => {
                if (!R.draws.some(d => d.drawn)) return null;
                return info.views.map((vn, i) => {
                    let n = 0, exact = 0; const h = {};
                    for (const d of R.draws) {
                        const x = d.drawn && d.drawn[i]; if (x == null) continue;
                        n++; if (x === 0) exact++; const k = String(x); h[k] = (h[k] || 0) + 1;
                    }
                    return { view: vn, n, exactPct: +(100 * exact / Math.max(1, n)).toFixed(2), hist: h };
                });
            })(),
            // max - min of the per-view frames shown in one draw (cameras out of step)
            cameraSpread: (() => {
                const h = {}; let n = 0;
                for (const d of R.draws) { if (d.spread == null) continue; n++; const k = String(d.spread); h[k] = (h[k] || 0) + 1; }
                return n ? h : null;
            })(),
            // per view: (a FRESH VideoFrame capture taken after the draw) - (overlaid index)
            videoVsOverlay: (() => {
                if (!R.draws.length || !R.draws[0].vf) return null;
                return info.views.map((vn, i) => {
                    const h = {}; let n = 0, exact = 0, abs = 0;
                    for (const d of R.draws) {
                        const x = d.vf && d.vf[i]; if (x == null) continue;
                        n++; if (x === 0) exact++; abs += Math.abs(x);
                        const k = x > 4 ? '>4' : x < -4 ? '<-4' : String(x); h[k] = (h[k] || 0) + 1;
                    }
                    return { view: vn, exactPct: +(100 * exact / Math.max(1, n)).toFixed(1), meanAbs: +(abs / Math.max(1, n)).toFixed(2), hist: h };
                });
            })(),
            screen: (() => {
                const per = summary.idleRaf && summary.idleRaf.median ? summary.idleRaf.median : 8.33;
                const native = displayed(R, per, 1, 0);
                const p60a = per < 12 ? displayed(R, per, 2, 0) : null;
                const p60b = per < 12 ? displayed(R, per, 2, 1) : null;
                return { native, projected60: p60a, projected60altPhase: p60b };
            })(),
            viewer3d: (() => {
                const sf = R.v3 ? R.v3.setFrame : [], rn = R.v3 ? R.v3.render : [];
                const iv = []; for (let i = 1; i < sf.length; i++) iv.push(sf[i].t - sf[i - 1].t);
                const st = {}; for (let i = 1; i < sf.length; i++) {
                    const d = sf[i].f - sf[i - 1].f; const k = d >= 8 ? '+8..' : d < 0 ? '<0' : (d > 0 ? '+' : '') + d;
                    st[k] = (st[k] || 0) + 1;
                }
                return {
                    updates: sf.length, updateHz: +(sf.length / wall).toFixed(1),
                    updateInterval: dist(iv), updateMs: dist(sf.map(x => x.ms)), frameSteps: st,
                    renders: rn.length, renderHz: +(rn.length / wall).toFixed(1), renderMs: dist(rn.map(x => x.ms)),
                    renderMsTotal: Math.round(rn.reduce((a, x) => a + x.ms, 0)),
                };
            })(),
        };
    }

    function printScenario(name, a) {
        log(`  rAF        : ${a.raf.hz} Hz  median ${a.raf.median}  p95 ${a.raf.p95}  p99 ${a.raf.p99}  max ${a.raf.max} ms  | >33ms: ${a.raf.over33}  >17ms: ${a.raf.over17}  (n=${a.raf.n})`);
        log(`  app draws  : ${a.appDraws.hz} Hz  interval median ${a.appDraws.interval.median}  p95 ${a.appDraws.interval.p95}  max ${a.appDraws.interval.max} ms  | >20ms: ${a.appDraws.over20}  >33ms: ${a.appDraws.over33}`);
        log(`  frame steps: ${JSON.stringify(a.appDraws.frameSteps)}  skipped=${a.appDraws.skippedVideoFramesInOverlay} repeats=${a.appDraws.repeats} backwards=${a.appDraws.backwards}`);
        log(`  skip cause : ${a.appDraws.skipEvents} skip events; after an aux draw: ${a.appDraws.skipEventsAfterAuxDraw}; after a draw > 8 ms: ${a.appDraws.skipEventsAfterDrawOver8ms}`);
        log(`  advance    : ${a.appDraws.framesAdvanced}/${a.appDraws.expectedFrames} frames (speed ${a.appDraws.effectiveSpeed}x), unique frames shown ${a.appDraws.uniqueFramesShownPerSec}/s`);
        log(`  cost/draw  : overlay median ${a.cost.overlayMs.median} p95 ${a.cost.overlayMs.p95} max ${a.cost.overlayMs.max} ms | video copies median ${a.cost.videoCopyMs.median} p95 ${a.cost.videoCopyMs.p95} ms | lazy re-tri draws ${a.cost.drawsWithLazyRetriangulation}`);
        log(`  aux split  : ${a.cost.auxDraws} aux draws — overlay(aux) median ${a.cost.overlayMsAux.median} p95 ${a.cost.overlayMsAux.p95} max ${a.cost.overlayMsAux.max} [timeline ${a.cost.timelineMsAux.median}] | overlay(plain) median ${a.cost.overlayMsPlain.median} p95 ${a.cost.overlayMsPlain.p95} max ${a.cost.overlayMsPlain.max} | seekbar+3D p95 ${a.cost.seekbarMs.p95} max ${a.cost.seekbarMs.max} | whole callback median ${a.cost.totalCallbackMs.median} p95 ${a.cost.totalCallbackMs.p95}`);
        if (a.memory) log(`  JS heap    : used ${a.memory.usedStartMB} -> ${a.memory.usedEndMB} MB (min ${a.memory.usedMinMB}, max ${a.memory.usedMaxMB}; allocated max ${a.memory.totalMaxMB} of limit ${a.memory.limitMB} MB) | resident frame groups ${a.memory.residentStart} -> ${a.memory.residentEnd} | frames with cached reprojection results ${a.memory.reprojFramesStart} -> ${a.memory.reprojFramesEnd}`);
        if (a.startup) log(`  startup    : seek to start ${a.seekToStartMs != null ? Math.round(a.seekToStartMs) + ' ms' : '?'} | play -> first new frame ${a.startup.firstAdvanceMs} ms | warm-up advanced ${a.startup.warmupFrames}/${a.startup.warmupExpected} frames`);
        log(`  <video> wait: measured ${a.media.waitingTotal} 'waiting' (${a.media.waiting.join(' ')}), ${a.media.stalled.reduce((x, y) => x + y, 0)} 'stalled' | warm-up ${a.media.warmupWaitingTotal} 'waiting'`);
        log(`  dropped    : total ${a.droppedTotal} — ` + a.videoQuality.map(q => `${q.name.replace(/^Camera/, 'C')}:${q.dropped}/${q.presented}`).join(' '));
        {
            const sc = a.screen || {};
            const fmt = (lab, x) => x ? log(`  ${lab}: ${x.newImagesPerSec} new images/s, ideal step ${x.idealStep} (${x.idealSteps.join('/')}) | on-cadence ${x.onCadencePct}%  holds ${x.holds}  big-jumps ${x.bigJumps} (+${x.bigJumpFrames} fr)  back ${x.backwards} | steps ${JSON.stringify(x.steps)} | frame on screen (refreshes, ideal ${x.idealFrameDuration.join('/')}) ${JSON.stringify(x.frameDurations)} irregular ${x.irregularDurationPct}%`) : null;
            fmt(`screen ${sc.native ? sc.native.hz : '?'}Hz`, sc.native);
            fmt('proj. 60Hz ', sc.projected60);
            fmt('proj. 60Hz*', sc.projected60altPhase);
            if (a.drawnVsOverlay) log(`  painted/ovl: (frame painted into canvas - frame overlaid) ` + a.drawnVsOverlay.map(v => `${v.view}: ${v.exactPct}% exact of ${v.n}`).join('  '));
            if (a.cameraSpread) log(`  cam spread : (max - min frame across cameras per draw) ${JSON.stringify(a.cameraSpread)}`);
            if (a.videoVsOverlay) log(`  fresh/ovl  : (fresh capture after draw - frame overlaid) ` + a.videoVsOverlay.map(v => `${v.view}: ${v.exactPct}% exact, |${v.meanAbs}| ${JSON.stringify(v.hist)}`).join('  '));
            log(`  blank ovl  : ${a.blankOverlayDraws} draws hit a non-hydrated lazy frame (overlay cleared, nothing drawn)`);
        }
        log(`  primary ct : (currentTime frame - overlaid frame) ${JSON.stringify(a.primaryCurrentTimeVsOverlaid)}`);
        log(`  drift      : ` + a.interViewDrift.map(d => `${d.view.replace(/^Camera/, 'C')} |${d.meanAbs}| max ${d.maxAbs}`).join('  '));
        log(`  long tasks : ${a.longTasks.count} (total ${a.longTasks.totalMs} ms, max ${a.longTasks.max})  | LoAF ${a.loaf.count} (total ${a.loaf.totalMs} ms, blocking ${a.loaf.blockingMs} ms)`);
        for (const t of a.loaf.top.slice(0, 5)) log(`     LoAF ${String(t.ms).padStart(6)} ms  n=${t.n}  fsl=${t.forcedStyleLayoutMs}  ${t.script}`);
        { const v = a.viewer3d; log(`  3D viewer  : ${v.updateHz} updates/s (interval median ${v.updateInterval.median} p95 ${v.updateInterval.p95} ms), frame steps ${JSON.stringify(v.frameSteps)} | update cost median ${v.updateMs.median} p95 ${v.updateMs.p95} max ${v.updateMs.max} ms | ${v.renderHz} renders/s, render median ${v.renderMs.median} p95 ${v.renderMs.p95} ms (total ${v.renderMsTotal} ms)`); }
        for (const r of a.rvfc) log(`  rVFC ${r.view.replace(/^Camera/, 'C')}: ${r.hz} Hz  iv med ${r.interval.median} p95 ${r.interval.p95} max ${r.interval.max}  pfGaps ${r.presentedFrameGaps}  mtSkips ${r.mediaTimeSkippedFrames}`);
    }

    // DIAG3D=1: where are the 3D skeletons relative to the cameras and the 3D
    // view's camera? (Seeks to START, then fits the view like the app does.)
    if (process.env.DIAG3D === '1') {
        await seekStart();
        // What the user sees: Track All collapses the 3D viewer (#257), so open
        // it the way they would — the toolbar button — and measure BEFORE any
        // explicit fit; then again after a seek elsewhere.
        const wasVisible = await page.evaluate(() => !!(window.__lucid.viewport3d && window.__lucid.viewport3d._visible));
        // Close the Track All summary (or any modal) first, as a user would.
        for (let i = 0; i < 3 && await page.locator('.multi-frame-modal-overlay:visible').count(); i++) {
            await page.keyboard.press('Escape'); await sleep(300);
        }
        if (!wasVisible) { await page.click('#viewport3dToggleBtn'); await sleep(1500); }
        const inViewNow = () => page.evaluate(() => {
            const vp = window.__lucid.viewport3d;
            const nodes = [];
            vp._skeletonGroup.traverse(o => { if (o.name && o.name.indexOf('node_') === 0) nodes.push(o.position.clone()); });
            vp.threeCamera.updateMatrixWorld(); vp.threeCamera.updateProjectionMatrix();
            const fr = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(vp.threeCamera.projectionMatrix, vp.threeCamera.matrixWorldInverse));
            return { frame: window.__lucid.state.currentFrame, visible: vp._visible, nodes: nodes.filter(p => fr.containsPoint(p)).length + '/' + nodes.length };
        });
        const onOpen = await inViewNow();
        await seekStart(START + 600);
        const afterSeek = await inViewNow();
        await seekStart();
        log(`\n[${el()}] DIAG3D user view: viewer ${wasVisible ? 'already open' : 'opened via toolbar'} | on open ${JSON.stringify(onOpen)} | after seek ${JSON.stringify(afterSeek)}`);
        summary.diag3dUserView = { wasVisible, onOpen, afterSeek };
        const d = await page.evaluate(() => {
            const vp = window.__lucid.viewport3d, st = window.__lucid.state;
            if (!vp) return { err: 'no viewport3d' };
            const box = (pts) => {
                if (!pts.length) return null;
                const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
                for (const p of pts) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
                return { lo: lo.map(v => +v.toFixed(1)), hi: hi.map(v => +v.toFixed(1)) };
            };
            const cams = vp.cameras.map(c => vp._computeCameraPosition(c.rotationMatrix, c.tvec));
            const nodes = [];
            vp._skeletonGroup.traverse(o => { if (o.name && o.name.indexOf('node_') === 0) nodes.push([o.position.x, o.position.y, o.position.z]); });
            const groups = (st.session.instanceGroups.get(st.currentFrame) || []);
            const raw = groups.map(g => g.points3d ? Array.from(g.points3d).slice(0, 6).map(v => +(+v).toFixed(1)) : null);
            const before = { pos: vp.threeCamera.position.toArray().map(v => +v.toFixed(1)), target: vp.controls.target.toArray().map(v => +v.toFixed(1)) };
            const inView = () => {
                vp.threeCamera.updateMatrixWorld(); vp.threeCamera.updateProjectionMatrix();
                const fr = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(vp.threeCamera.projectionMatrix, vp.threeCamera.matrixWorldInverse));
                return { nodes: nodes.filter(p => fr.containsPoint(new THREE.Vector3(p[0], p[1], p[2]))).length + '/' + nodes.length,
                         cams: cams.filter(p => fr.containsPoint(new THREE.Vector3(p[0], p[1], p[2]))).length + '/' + cams.length };
            };
            const inViewBefore = inView();
            vp.fitToScene();
            return {
                frame: st.currentFrame, sceneScale: vp._sceneScale, nodeSize: vp.skeletonNodeSize,
                groupsAtFrame: groups.length, rawPoints3dHead: raw,
                cameraBox: box(cams), skeletonBox: box(nodes), nNodes: nodes.length,
                viewBefore: before, inViewBefore,
                viewAfterFit: { pos: vp.threeCamera.position.toArray().map(v => +v.toFixed(1)), target: vp.controls.target.toArray().map(v => +v.toFixed(1)), near: vp.threeCamera.near, far: vp.threeCamera.far },
                inViewAfterFit: inView(),
            };
        });
        log(`\n[${el()}] DIAG3D: ${JSON.stringify(d, null, 1)}`);
        summary.diag3d = d;
    }

    // ---------------------------------------------------------------------
    // SEEKS: paused random jumps (+ forward steps), each into video no
    // scenario played — what a jump costs when the bytes are not cached.
    // ---------------------------------------------------------------------
    async function runSeeks() {
        log(`\n[${el()}] === seeks: ${SEEK_TARGETS.length || SEEKS} ${SEEK_TARGETS.length ? 'listed' : 'random'} jumps x ${STEPS} forward steps (paused) ===`);
        const playedS = SCENARIOS.map(n => [startOf(n), (WARMUP + DUR + 3) * SPEED]);
        const r = await page.evaluate(async ({ SEEKS, STEPS, playedS, SEED, SEEK_TARGETS }) => {
            const st = window.__lucid.state, vc = window.__lucid.videoController;
            const played = playedS.map(([a, secs]) => [a, a + Math.ceil(secs * (st.fps || 30))]);
            if (st.isPlaying) vc.stopPlayback();
            let seed = SEED; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
            const n = st.totalFrames, targets = SEEK_TARGETS.length ? SEEK_TARGETS.slice() : [];
            // spread over the file: one target per equal slice, avoiding played ranges (+-600 frames)
            for (let i = 0; i < (SEEK_TARGETS.length ? 0 : SEEKS); i++) {
                for (let tries = 0; tries < 50; tries++) {
                    const f = Math.floor((i + rnd()) / SEEKS * (n - STEPS - 2));
                    if (!played.some(([a, b]) => f > a - 600 && f < b + 600)) { targets.push(f); break; }
                }
            }
            const jumps = [], steps = [];
            for (const f of targets) {
                let t = performance.now(); await vc.seekToFrame(f); jumps.push({ f, ms: performance.now() - t });
                for (let k = 1; k <= STEPS; k++) {
                    t = performance.now(); await vc.seekToFrame(f + k); steps.push(performance.now() - t);
                }
                await new Promise(r => setTimeout(r, 300));
            }
            const m = performance.memory || {};
            return { jumps, steps, usedMB: Math.round((m.usedJSHeapSize || 0) / 1048576), resident: st.session.frameGroups.size };
        }, { SEEKS, STEPS, playedS, SEED, SEEK_TARGETS });
        summary.seeks = { order: SEEKS_FIRST ? 'before scenarios' : 'after scenarios', heapUsedMBAfter: r.usedMB, residentAfter: r.resident, jumps: r.jumps.map(j => ({ f: j.f, ms: Math.round(j.ms) })), jumpMs: dist(r.jumps.map(j => j.ms)), stepMs: dist(r.steps) };
        log(`  jump (all views show a random frame): ${JSON.stringify(summary.seeks.jumpMs)}`);
        log(`  jumps: ` + summary.seeks.jumps.map(j => `${j.f}:${j.ms}`).join(' '));
        log(`  step (+1 frame after a jump)        : ${JSON.stringify(summary.seeks.stepMs)}`);
        log(`  (${summary.seeks.order}; JS heap used after ${r.usedMB} MB, resident frame groups ${r.resident})`);
        fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
    }

    if (SEEKS > 0 && SEEKS_FIRST) await runSeeks();

    for (const name of SCENARIOS) {
        const { info, R, seekMs, start } = await runScenario(name);
        const a = analyze(name, info, R);
        a.seekToStartMs = seekMs;
        summary.scenarios[name] = { start, views: info.views, primary: info.primary, panels: R.panels, statusBar: R.statusBar, ...a };
        if (process.env.RAW === '1') {
            fs.writeFileSync(path.join(OUT_DIR, `raw-${name.replace(/[^a-z0-9#-]/gi, '_')}.json`), JSON.stringify({
                fps: R.fps, speed: SPEED, idleRafMedian: summary.idleRaf && summary.idleRaf.median,
                raf: R.raf, rafWall: R.rafWall,
                draws: R.draws.map(d => ({ t: d.t, f: d.f, spread: d.spread, drawn: d.drawn })),
            }));
        }
        log(`  panels     : ${JSON.stringify(R.panels)}`);
        {
            const sb = R.statusBar || {};
            const ok = sb.shown === `Triangulated: ${sb.expectedTriangulated}`;
            log(`  status bar : ${ok ? 'OK' : 'STALE'} after stop — shows "${sb.shown}", expected ${sb.expectedTriangulated}`);
            if (!ok) summary.statusBarStale = (summary.statusBarStale || 0) + 1;
        }
        printScenario(name, a);
        fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
    }

    if (SEEKS > 0 && !SEEKS_FIRST) await runSeeks();

    // ---------------------------------------------------------------------
    // EXPORT_FRAMES: the overlay-video export over a long range, with memory
    // sampled while it runs. The export hydrates frames one at a time through
    // `ensureLazyFrameData` (playback stopped) and derives reprojections for
    // every exported frame (`ensureReprojections`), so this is where an
    // unbounded resident window shows up outside playback.
    // ---------------------------------------------------------------------
    if (EXPORT_FRAMES > 0) {
        log(`\n[${el()}] === overlay export: frames ${EXPORT_START}..${EXPORT_START + EXPORT_FRAMES - 1} (${EXPORT_FRAMES}) ===`);
        await page.evaluate(async ({ S, N }) => {
            const st = window.__lucid.state;
            if (st.isPlaying) window.__lucid.videoController.stopPlayback();
            // A destination that counts bytes and keeps none: the export streams
            // (it is far past `shouldStreamToDisk`), and no native picker opens.
            const X = window.__benchExport = { bytes: 0, closed: 0, longTasks: 0, longMs: 0 };
            const sink = () => ({
                kind: 'file', name: 'bench-null.mp4',
                async createWritable() {
                    return new WritableStream({
                        write(chunk) {
                            const d = (chunk && chunk.type === 'write') ? chunk.data : (chunk && chunk.type ? null : chunk);
                            if (d) X.bytes += (d.byteLength != null ? d.byteLength : (d.size || 0));
                        },
                        close() { X.closed++; }, abort() { X.closed++; },
                    });
                },
            });
            window.showSaveFilePicker = async () => sink();
            window.showDirectoryPicker = async () => ({ async getFileHandle() { return sink(); } });
            try {
                X.obs = new PerformanceObserver((l) => { for (const e of l.getEntries()) { X.longTasks++; X.longMs += e.duration; } });
                X.obs.observe({ type: 'longtask', buffered: false });
            } catch (e) { /* no longtask support */ }
            const m = await import('/ui/overlay-export-modal.js');
            m.showOverlayExportModal();
            for (let i = 0; i < 100 && !document.getElementById('ovStartField'); i++) await new Promise(r => setTimeout(r, 100));
            const sf = document.getElementById('ovStartField'), ef = document.getElementById('ovEndField');
            ef.value = String(S + N); ef.dispatchEvent(new Event('change', { bubbles: true }));
            sf.value = String(S + 1); sf.dispatchEvent(new Event('change', { bubbles: true }));
            ef.value = String(S + N); ef.dispatchEvent(new Event('change', { bubbles: true }));
            return { start: sf.value, end: ef.value };
        }, { S: EXPORT_START, N: EXPORT_FRAMES });
        const sample = () => page.evaluate(({ S, N }) => {
            const st = window.__lucid.state, s = st.session, mem = performance.memory || {};
            let cachedGroups = 0;
            for (let f = S; f < S + N; f++) {
                const gs = s.instanceGroups.get(f); if (!gs) continue;
                for (const g of gs) if (g.reprojections || (g.reprojectedInstances && g.reprojectedInstances.size)) cachedGroups++;
            }
            const lab = document.getElementById('ovProgressLabel');
            const mt = lab && /Encoding (\d+)/.exec(lab.textContent || '');
            const X = window.__benchExport;
            return {
                t: performance.now(), done: mt ? Number(mt[1]) : null, label: lab ? lab.textContent : null,
                open: !!document.getElementById('ovExportOverlay'),
                status: (document.getElementById('statusMessage') || document.getElementById('statusText') || {}).textContent || null,
                usedMB: Math.round((mem.usedJSHeapSize || 0) / 1048576), totalMB: Math.round((mem.totalJSHeapSize || 0) / 1048576),
                resident: s.frameGroups.size, cachedGroups, triResults: st.triangulationResults.size,
                bytes: X.bytes, longTasks: X.longTasks, longMs: Math.round(X.longMs),
            };
        }, { S: EXPORT_START, N: EXPORT_FRAMES });
        const before = await sample();
        await page.click('#ovExport');
        const series = [before];
        const t0 = Date.now();
        let last = before;
        for (;;) {
            await sleep(2000);
            const smp = await sample();
            series.push(smp);
            if (series.length % 15 === 0 || !smp.open) {
                log(`  [${el()}] encoded ${smp.done}/${EXPORT_FRAMES} | heap used ${smp.usedMB} MB (alloc ${smp.totalMB}) | resident ${smp.resident} | groups w/ cached reproj in range ${smp.cachedGroups} | long tasks ${smp.longTasks} (${smp.longMs} ms)`);
            }
            last = smp;
            if (!smp.open) break;
            if (Date.now() - t0 > 4 * 3600 * 1000) { log('  !! export timed out'); break; }
        }
        // frames/s per quarter of the range, from the samples' (time, encoded) pairs
        const pts = series.filter(x => x.done != null);
        const quarters = [];
        for (let q = 0; q < 4; q++) {
            const lo = EXPORT_FRAMES * q / 4, hi = EXPORT_FRAMES * (q + 1) / 4;
            const inQ = pts.filter(x => x.done >= lo && x.done <= hi);
            if (inQ.length >= 2) {
                const a = inQ[0], b = inQ[inQ.length - 1];
                quarters.push(+((b.done - a.done) / ((b.t - a.t) / 1000)).toFixed(1));
            } else quarters.push(null);
        }
        const maxOf = (k) => Math.max(...series.map(x => x[k] || 0));
        summary.export = {
            start: EXPORT_START, frames: EXPORT_FRAMES, wallS: Math.round((Date.now() - t0) / 1000),
            status: last.status, mbWritten: +(last.bytes / 1048576).toFixed(1),
            fpsByQuarter: quarters, heapUsedMB: { before: before.usedMB, max: maxOf('usedMB'), end: last.usedMB },
            heapAllocMaxMB: maxOf('totalMB'),
            resident: { before: before.resident, max: maxOf('resident'), end: last.resident },
            cachedGroupsInRange: { max: maxOf('cachedGroups'), end: last.cachedGroups },
            longTasks: last.longTasks, longTaskMs: last.longMs,
            series: series.map(x => ({ s: +((x.t - before.t) / 1000).toFixed(1), done: x.done, usedMB: x.usedMB, resident: x.resident, cachedGroups: x.cachedGroups })),
        };
        const E = summary.export;
        log(`  export     : ${E.status || '(no status)'} | ${E.wallS} s, ${E.mbWritten} MB written`);
        log(`  frames/s   : by quarter ${JSON.stringify(E.fpsByQuarter)}`);
        log(`  JS heap    : used ${E.heapUsedMB.before} -> max ${E.heapUsedMB.max} -> end ${E.heapUsedMB.end} MB (allocated max ${E.heapAllocMaxMB})`);
        log(`  resident   : frame groups ${E.resident.before} -> max ${E.resident.max} -> end ${E.resident.end}`);
        log(`  reproj     : groups in the range carrying cached reprojections: max ${E.cachedGroupsInRange.max}, end ${E.cachedGroupsInRange.end}`);
        log(`  long tasks : ${E.longTasks} (${E.longTaskMs} ms)`);
        fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
    }

    // ---------------------------------------------------------------------
    // Traced pass (separate, so tracing overhead never pollutes the metrics).
    // ---------------------------------------------------------------------
    if (TRACE_SECS > 0) {
        const { info, R, tracePath } = await runScenario('full-traced', { trace: true, secs: TRACE_SECS });
        const a = analyze('full-traced', info, R);
        summary.scenarios['full-traced'] = { views: info.views, ...a };
        printScenario('full-traced', a);
        summary.trace = { path: tracePath, ...analyzeTrace(tracePath) };
        log(`\n[${el()}] trace: ${tracePath} (${(fs.statSync(tracePath).size / 1e6).toFixed(1)} MB)`);
        log(JSON.stringify({ ...summary.trace, gc: undefined, cpuProfileSelfTop: undefined }, null, 1).slice(0, 6000));
        log(`  GC (main thread, inclusive): ${JSON.stringify(summary.trace.gc.main)}`);
        log(`  MajorGCs: ${JSON.stringify(summary.trace.gc.majorGCs)}`);
        log(`  CPU profile self time: ${JSON.stringify(summary.trace.cpuProfileSelfTop.slice(0, 20))}`);
    }
} catch (err) {
    console.error(`[${el()}] FATAL`, String(err && err.stack || err).slice(0, 1200));
    summary.fatal = String(err && err.stack || err).slice(0, 1200);
} finally {
    fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
    log(`\nsummary: ${path.join(OUT_DIR, 'summary.json')}`);
    if (browser && !process.env.KEEP_OPEN) { try { await browser.close(); } catch (e) {} }
    await releaseBrowserLock({ refocus: !process.env.KEEP_OPEN });
    server.kill();
}

// ---------------------------------------------------------------------------
// Trace analysis: per-thread busy time, renderer-main self time by event, JS
// function totals, and compositor frame outcomes (PipelineReporter states).
// ---------------------------------------------------------------------------
function analyzeTrace(p) {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const ev = Array.isArray(raw) ? raw : raw.traceEvents;
    const threadName = new Map(), procName = new Map();
    for (const e of ev) {
        if (e.ph === 'M' && e.name === 'thread_name') threadName.set(`${e.pid}:${e.tid}`, e.args.name);
        if (e.ph === 'M' && e.name === 'process_name') procName.set(e.pid, e.args.name);
    }
    let tMin = Infinity, tMax = -Infinity;
    const byThread = new Map();
    for (const e of ev) {
        if (e.ph !== 'X' || typeof e.dur !== 'number') continue;
        tMin = Math.min(tMin, e.ts); tMax = Math.max(tMax, e.ts + e.dur);
        const k = `${e.pid}:${e.tid}`;
        let a = byThread.get(k); if (!a) byThread.set(k, a = []);
        a.push(e);
    }
    const windowMs = (tMax - tMin) / 1000;
    // busy = union of top-level X events per thread
    function busyAndSelf(list) {
        list.sort((x, y) => x.ts - y.ts || y.dur - x.dur);
        let busy = 0, curEnd = -Infinity;
        const self = new Map();
        const stack = [];
        for (const e of list) {
            while (stack.length && stack[stack.length - 1].end <= e.ts) stack.pop();
            const end = e.ts + e.dur;
            if (!stack.length) { if (e.ts >= curEnd) { busy += e.dur; curEnd = end; } else if (end > curEnd) { busy += end - curEnd; curEnd = end; } }
            if (stack.length) { const par = stack[stack.length - 1]; par.childDur += e.dur; }
            const node = { e, end, childDur: 0 };
            stack.push(node);
            node.flush = true;
            e.__node = node;
        }
        for (const e of list) {
            const n = e.__node; const s = Math.max(0, e.dur - n.childDur);
            let label = e.name;
            if (e.name === 'FunctionCall' && e.args && e.args.data) {
                const d = e.args.data;
                label = `FunctionCall ${d.functionName || '(anon)'} ${(d.url || '').replace(/^.*\/\/[^/]+/, '')}:${d.lineNumber ?? ''}`;
            }
            self.set(label, (self.get(label) || 0) + s);
            delete e.__node;
        }
        return { busy, self };
    }
    const threads = [];
    let mainKey = null, mainBusy = -1;
    for (const [k, list] of byThread) {
        const name = threadName.get(k) || '?';
        const pid = Number(k.split(':')[0]);
        const { busy, self } = busyAndSelf(list);
        threads.push({ k, name, proc: procName.get(pid) || '?', busyMs: +(busy / 1000).toFixed(1), self });
        if (name === 'CrRendererMain' && busy > mainBusy) { mainBusy = busy; mainKey = k; }
    }
    threads.sort((a, b) => b.busyMs - a.busyMs);
    const main = threads.find(t => t.k === mainKey);
    const mainTop = main ? [...main.self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)
        .map(([n, us]) => ({ name: n.slice(0, 140), selfMs: +(us / 1000).toFixed(1) })) : [];
    // JS functions by inclusive FunctionCall time on main
    const fnIncl = new Map();
    for (const e of (byThread.get(mainKey) || [])) {
        if (e.name !== 'FunctionCall' || !e.args || !e.args.data) continue;
        const d = e.args.data;
        const k = `${d.functionName || '(anon)'} ${(d.url || '').replace(/^.*\/\/[^/]+/, '')}:${d.lineNumber ?? ''}`;
        const o = fnIncl.get(k) || { n: 0, us: 0 }; o.n++; o.us += e.dur; fnIncl.set(k, o);
    }
    const fnTop = [...fnIncl.entries()].sort((a, b) => b[1].us - a[1].us).slice(0, 15)
        .map(([k, o]) => ({ fn: k.slice(0, 140), n: o.n, inclMs: +(o.us / 1000).toFixed(1) }));
    // compositor frame outcomes
    const states = {}, reasons = {};
    for (const e of ev) {
        if (e.name !== 'PipelineReporter' || !e.args) continue;
        const r = e.args.chrome_frame_reporter || (e.args.data && e.args.data.chrome_frame_reporter);
        if (!r) continue;
        states[r.state] = (states[r.state] || 0) + 1;
        if (r.state && r.state !== 'STATE_PRESENTED_ALL' && r.reason) reasons[r.reason] = (reasons[r.reason] || 0) + 1;
    }
    const named = {};
    for (const e of ev) {
        if (/^(DroppedFrame|NeedsBeginFrameChanged|BeginFrame|DrawFrame|Commit|ActivateLayerTree|Screenshot|VideoFrameCompositor::|VideoRendererAlgorithm|PaintCanvasVideoRenderer|WebMediaPlayerImpl::Paint|VideoFrameSubmitter)/.test(e.name)) {
            named[e.name] = (named[e.name] || 0) + 1;
        }
    }
    return {
        windowMs: +windowMs.toFixed(0),
        threads: threads.slice(0, 18).map(t => ({ thread: t.name, proc: t.proc, busyMs: t.busyMs, busyPct: +(100 * t.busyMs / windowMs).toFixed(1) })),
        rendererMainSelfTop: mainTop,
        jsFunctionsInclusive: fnTop,
        pipelineReporterStates: states,
        pipelineReporterNonPresentedReasons: reasons,
        frameEventCounts: named,
        gc: gcSummary(ev, mainKey, threadName),
        cpuProfileSelfTop: cpuProfileSelf(ev, mainKey),
    };
}

// Garbage collection on the renderer main thread (and, separately, on V8's
// background threads, where concurrent marking runs). Every GC-named event is
// listed by name with its INCLUSIVE time — MajorGC contains V8.GC_* phases, so
// the rows overlap; read `MajorGC` + `MinorGC` for the total pause.
function gcSummary(ev, mainKey, threadName) {
    const isGc = (n) => /GC|Scavenge|MarkCompact|Mark-Compact|Sweep|Compactor/.test(n);
    const main = new Map(), bg = new Map();
    const majors = [];
    const open = new Map();   // B/E pairs
    const add = (m, name, us) => { const o = m.get(name) || { n: 0, ms: 0 }; o.n++; o.ms += us / 1000; m.set(name, o); };
    for (const e of ev) {
        if (!e.name || !isGc(e.name)) continue;
        const k = `${e.pid}:${e.tid}`;
        let dur = null;
        if (e.ph === 'X' && typeof e.dur === 'number') dur = e.dur;
        else if (e.ph === 'B') { open.set(k + e.name, e.ts); continue; }
        else if (e.ph === 'E') { const t = open.get(k + e.name); if (t == null) continue; open.delete(k + e.name); dur = e.ts - t; }
        if (dur == null) continue;
        if (k === mainKey) {
            add(main, e.name, dur);
            if (e.name === 'MajorGC' && e.args) majors.push({ ms: +(dur / 1000).toFixed(1), beforeMB: Math.round((e.args.usedHeapSizeBefore || 0) / 1048576), afterMB: Math.round((e.args.usedHeapSizeAfter || 0) / 1048576), type: e.args.type || null });
        } else add(bg, (threadName.get(k) || '?') + ' ' + e.name, dur);
    }
    const top = (m) => [...m.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 18).map(([name, o]) => ({ name, n: o.n, ms: +o.ms.toFixed(1) }));
    return { main: top(main), background: top(bg), majorGCs: majors.slice(0, 40) };
}

// Self time per JS function from the sampling CPU profiler's ProfileChunks
// (the main thread's profile = the one with the most samples). Includes V8's
// synthetic nodes — `(garbage collector)` is GC time as the profiler saw it.
function cpuProfileSelf(ev) {
    const profiles = new Map();   // id -> { nodes: Map, self: Map, samples }
    for (const e of ev) {
        if (e.name !== 'ProfileChunk' || !e.args || !e.args.data) continue;
        const id = `${e.pid}:${e.id}`;
        let p = profiles.get(id); if (!p) profiles.set(id, p = { nodes: new Map(), self: new Map(), samples: 0 });
        const cp = e.args.data.cpuProfile || {};
        for (const n of (cp.nodes || [])) p.nodes.set(n.id, n);
        const samples = cp.samples || [], deltas = e.args.data.timeDeltas || [];
        for (let i = 0; i < samples.length; i++) {
            const d = deltas[i] || 0;
            p.self.set(samples[i], (p.self.get(samples[i]) || 0) + d);
            p.samples++;
        }
    }
    let best = null; for (const p of profiles.values()) if (!best || p.samples > best.samples) best = p;
    if (!best) return [];
    const byFn = new Map();
    for (const [nid, us] of best.self) {
        const n = best.nodes.get(nid); const cf = (n && n.callFrame) || {};
        const k = `${cf.functionName || '(anon)'} ${(cf.url || '').replace(/^.*\/\/[^/]+/, '').replace(/\?.*$/, '')}:${cf.lineNumber ?? ''}`;
        byFn.set(k, (byFn.get(k) || 0) + us);
    }
    let total = 0; for (const v of byFn.values()) total += v;
    return [...byFn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30)
        .map(([fn, us]) => ({ fn: fn.slice(0, 140), selfMs: +(us / 1000).toFixed(1), pct: +(100 * us / Math.max(1, total)).toFixed(1) }));
}
