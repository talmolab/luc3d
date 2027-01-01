#!/usr/bin/env node
/**
 * track.mjs — the command-line LUCID: Track All, then Triangulate All, then
 * Temporal Smoothing, then save, in plain Node (no browser, no video). For
 * cluster array jobs.
 *
 * It runs the app's own code, not a copy: the readers that build sessions
 * (import-export/slp-session-build.js, slp-read.js, calibration-parse.js), Track
 * All's pass (pose/track-all-core.js), Triangulate All's (pose/triangulate-all-
 * core.js, routed as the toolbar routes it), the Smooth button's all-frames run
 * (pose/temporal-smoothing.js), and File ▸ Save's eager writer
 * (import-export/slp-labels-build.js through sleap-io.js's saveSlpToBytes).
 * cli/node-platform.mjs gives those readers the browser APIs they use (a Web
 * Worker on worker_threads, lazily read Files); cli/node-resolve.mjs gives Node
 * the page's import map.
 *
 * Run `node cli/track.mjs --help` for usage; cli/README.md for the cluster.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { registerImportMap } from './node-resolve.mjs';
import { outOfStepBesideSlps } from './frame-timing.mjs';
import { installNodePlatform, setWorkerConsoleQuiet, DiskFile } from './node-platform.mjs';

const HELP = `LUCID command line: Track All, then Triangulate All, then Temporal Smoothing, then save —
no browser, no video.

Usage:
  node cli/track.mjs --slp <project.slp> --num-animals <N|auto> --out <tracked.slp> [options]
  node cli/track.mjs --slp <cam1.slp> <cam2.slp> ... --calibration <calibration.toml>
                     --num-animals <N|auto> --out <tracked.slp> [options]

Input (--slp):
  One LUCID / SLEAP project .slp (3D session with its calibration inside), as
  File > Load SLP opens it; or one predictions .slp per camera with
  --calibration, as Load Session Folder opens <recording>/<camera>/<file>.slp:
  each file's camera is matched to a calibration camera by its folder name,
  then its file name (cam1, Cam1, camcam1 ... as the app matches folders).
  Write CAMERA=path to name the camera yourself.

Options:
  --slp <files...>          input (see above); repeat or list several
  --calibration <file>      calibration .toml (or LUCID .json) for per-camera files
  --num-animals <N|auto>    animals to track (the Track All dialog's answer);
                            saved with the project. Defaults to the number the
                            project already saved, if any.
  --out <file.slp>          output project (overwritten)
  --frames <a-b>            track frames a..b only (Track Frame Range: frames
                            outside keep what the input had); Triangulate All
                            still covers the project. FRAMES ARE 0-BASED, like
                            the .slp frame_idx and the sleap / sleap-nn CLIs
                            (the app's frame readout counts from 1).
  --fps <rate>              the recording's frame rate. Track All then checks
                            the new identities for switches by body size, as
                            the app does after Track All (Tracking Wizard:
                            "Check ID switches after tracking (body size)");
                            the result is the app's ID Switches tab. The app
                            reads the rate from the video; without --fps the
                            check is skipped. Needs 60 s or more of tracking.
  --no-size-check           do not run that check
  --no-triangulate          stop after Track All (no smoothing either)
  --no-smooth               do not run Temporal Smoothing after Triangulate All
                            (the toolbar's Smooth, all frames: by default the
                            Adaptive method, as Settings > Temporal Smoothing says)
  --ids-to-tracks           last, before the save: Tracks > Propagate IDs -> Tracks.
                            Every pose's track becomes its animal's identity (one
                            track per identity, named after it); a pose in no
                            group with an identity is left with no track. Off by
                            default: the poses keep the tracks they came with.
  --settings <file.json>    tracking / triangulation / smoothing settings: the JSON
                            the app keeps in its browser storage under
                            "lucid.settings.v1" (Settings > Tracking Wizard,
                            Triangulation, Temporal Smoothing): copy it
                            in the browser console with
                              copy(localStorage['lucid.settings.v1'])
                            Without it, the app's defaults.
  --quiet                   only errors
  --verbose                 also the app's own console output
  -h, --help                this help

The output opens in LUCID as if Track All, Triangulate All and Smooth had been
run and the project saved: the smoothed 3D shows, and Smooth > Remove smoothing
gives back the 3D from before it. Not run (it needs the videos): the ID-switch check by images.
`;

function fail(msg, code) {
    process.stderr.write('lucid-track: ' + msg + '\n');
    process.exit(code == null ? 2 : code);
}

/** Parse argv into options (exits on a usage error). */
export function parseArgs(argv) {
    const o = { slp: [], calibration: null, numAnimals: undefined, out: null, frames: null,
        triangulate: true, smooth: true, idsToTracks: false, settings: null, fps: null, sizeCheck: true, quiet: false, verbose: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const value = () => {
            if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) fail(a + ' needs a value');
            return argv[++i];
        };
        if (a === '-h' || a === '--help') o.help = true;
        else if (a === '--slp') {
            let n = 0;
            while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { o.slp.push(argv[++i]); n++; }
            if (!n) fail('--slp needs at least one file');
        } else if (a === '--calibration') o.calibration = value();
        else if (a === '--num-animals') {
            const v = value();
            if (v === 'auto') o.numAnimals = 'auto';
            else if (/^\d+$/.test(v) && Number(v) >= 1) o.numAnimals = Number(v);
            else fail('--num-animals must be a positive integer or "auto", not "' + v + '"');
        } else if (a === '--out') o.out = value();
        else if (a === '--frames') {
            const v = value(), m = /^(\d+)-(\d+)$/.exec(v);
            if (!m) fail('--frames must be a-b (0-based, inclusive), not "' + v + '"');
            o.frames = { start: Number(m[1]), end: Number(m[2]) };
            if (o.frames.end < o.frames.start) fail('--frames: the end is before the start');
        } else if (a === '--fps') {
            const v = value();
            if (!/^\d+(\.\d+)?$/.test(v) || !(Number(v) > 0)) fail('--fps must be a positive number, not "' + v + '"');
            o.fps = Number(v);
        } else if (a === '--no-size-check') o.sizeCheck = false;
        else if (a === '--no-triangulate') o.triangulate = false;
        else if (a === '--no-smooth') o.smooth = false;
        else if (a === '--ids-to-tracks') o.idsToTracks = true;
        else if (a === '--settings') o.settings = value();
        else if (a === '--quiet') o.quiet = true;
        else if (a === '--verbose') o.verbose = true;
        else fail('unknown argument "' + a + '" (see --help)');
    }
    return o;
}

/** "CAM=path" or "path" -> { camera, file }. */
function splitCameraArg(arg) {
    const eq = arg.indexOf('=');
    if (eq > 0 && !fs.existsSync(arg)) return { camera: arg.slice(0, eq), file: arg.slice(eq + 1) };
    return { camera: null, file: arg };
}

/** The settings object from a --settings file: the app's stored JSON, or a storage dump holding it. */
function readSettingsFile(file, key) {
    let obj;
    try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail('--settings: cannot read ' + file + ': ' + e.message); }
    if (obj && typeof obj[key] === 'string') obj = JSON.parse(obj[key]);
    else if (obj && obj[key] && typeof obj[key] === 'object') obj = obj[key];
    return obj;
}

export async function main(argv) {
    const opts = parseArgs(argv);
    if (opts.help) { process.stdout.write(HELP); return 0; }
    if (!opts.slp.length) fail('--slp is required (see --help)');
    if (!opts.out) fail('--out is required (see --help)');
    const log = opts.quiet ? () => {} : (msg) => process.stderr.write(msg + '\n');
    const t0 = performance.now();
    const secs = () => ((performance.now() - t0) / 1000).toFixed(1) + ' s';
    // The app's modules log progress to the console; the CLI reports its own,
    // and counts the app's warnings by their [tag] (one per frame can be many).
    const appConsole = { log: console.log, info: console.info, warn: console.warn };
    const warnings = new Map();   // tag -> { n, first }
    if (!opts.verbose) {
        console.log = console.info = () => {};
        console.warn = (...a) => {
            const text = a.map(x => (x && x.stack) || String(x)).join(' ');
            const tag = (/^\[[^\]]+\]/.exec(text) || ['[warning]'])[0];
            const w = warnings.get(tag) || { n: 0, first: text };
            w.n++;
            warnings.set(tag, w);
        };
    }

    // --- the platform: import map, Worker, sleap-io.js, base URI ---
    registerImportMap();
    const { baseURI } = installNodePlatform();
    setWorkerConsoleQuiet(!opts.verbose);
    const SIO = await import(new URL('lib/sleap-io/index.browser.js', baseURI).href);
    globalThis.SleapIO = SIO;   // the app reads it from window.SleapIO
    const { setAppBaseURI } = await import('../import-export/slp-read.js');
    setAppBaseURI(baseURI);

    const settings = await import('../ui/settings.js');
    if (opts.settings) settings.useSettingsSnapshot(readSettingsFile(opts.settings, settings.SETTINGS_STORAGE_KEY));
    const { Skeleton, Session } = await import('../pose/pose-data.js');
    const build = await import('../import-export/slp-session-build.js');
    const { parseSlpH5 } = await import('../import-export/slp-read.js');
    const { parseCalibrationTOML, parseCalibrationJSON } = await import('../import-export/calibration-parse.js');
    const { resetPlaneState } = await import('../import-export/plane-metadata.js');
    const { unionTrackNames } = await import('../loading/track-union.js');
    const { hasRealCalibration } = await import('../pose/placeholder-cameras.js');
    const trackCore = await import('../pose/track-all-core.js');
    const { checkSizeSwitches } = await import('../pose/id-switch-check.js');
    const switchReview = await import('../ui/id-switch-review.js');
    const { multiCameraReview } = await import('../pose/multi-camera-review.js');
    const { reviewResult } = await import('../pose/single-camera-tracking.js');
    const triCore = await import('../pose/triangulate-all-core.js');
    const smoothing = await import('../pose/temporal-smoothing.js');
    const { noteSmoothingRun } = await import('../import-export/smoothing-metadata.js');
    const { createGroupSolver } = await import('../pose/triangulation-pool.js');
    const { buildProjectSlpLabels } = await import('../import-export/slp-labels-build.js');
    const { cameraOfClaimedVideos } = await import('../import-export/slp-merge.js');
    const { readCameraPosesByName } = await import('../loading/folder-skeleton.js');
    const { keepCameraOnOtherNodes } = await import('../import-export/outside-frames.js');

    // --- load ---
    const inputs = opts.slp.map(splitCameraArg);
    for (const inp of inputs) if (!fs.existsSync(inp.file)) fail('no such file: ' + inp.file);
    resetPlaneState();
    let sessions = [];

    const projectMode = inputs.length === 1 && !inputs[0].camera && !opts.calibration;
    if (projectMode) {
        // File > Load SLP (import-export/slp-import.js handleLoadSlpFile).
        const file = new DiskFile(inputs[0].file);
        log('Reading ' + file.name + ' (' + (file.size / 1048576).toFixed(1) + ' MB)');
        const slpData = await build.parseSlpForImport(file, () => {});
        if (!slpData.sessions || !slpData.sessions.length) {
            fail(file.name + ' holds no 3D session (no calibration): pass one predictions .slp per camera with --calibration');
        }
        const skelData = slpData.skeleton || { name: 'skeleton', nodes: [], edges: [] };
        const skeleton = new Skeleton(skelData.name, skelData.nodes, skelData.edges);
        // Shared by the load's sessions, as handleLoadSlpFile shares them.
        const claimedVideos = new Set(), videoReaders = new Map(), opened = [];
        for (let si = 0; si < slpData.sessions.length; si++) {
            const built = await build.buildSessionFromSlpData(slpData, si, skeleton,
                { claimedVideos: claimedVideos, videoReaders: videoReaders });
            sessions.push(built.session);
            opened.push({ session: built.session, cameraByVideo: cameraOfClaimedVideos(built.videoIdxToCameraName, built.cameras) });
        }
        // What no session shows (other videos, other skeletons, suggestions), kept for the save.
        build.keepWhatNoSessionShows(sessions, slpData, claimedVideos, videoReaders, opened);
    } else {
        // Load Session Folder, one predictions file per camera
        // (loading/session-loader.js handleLoadSessionFolderPerCamera, eager).
        if (!opts.calibration) fail('per-camera .slp files need --calibration');
        const calText = fs.readFileSync(opts.calibration, 'utf8');
        const cameras = /\.json$/i.test(opts.calibration) ? parseCalibrationJSON(calText) : parseCalibrationTOML(calText);
        if (cameras.length < 2) fail(opts.calibration + ' holds ' + cameras.length + ' camera(s); tracking needs at least 2');
        // Each file's camera: named, else its folder, else its file name (lower-cased match).
        const byCam = new Map();
        for (const inp of inputs) {
            let cam = null;
            if (inp.camera) {
                cam = cameras.find(c => c.name === inp.camera);
                if (!cam) fail('camera "' + inp.camera + '" is not in ' + opts.calibration + ' (' + cameras.map(c => c.name).join(', ') + ')');
            } else {
                const abs = path.resolve(inp.file);
                const candidates = [path.basename(path.dirname(abs)), path.basename(abs).replace(/\..*$/, '')];
                for (const cand of candidates) {
                    cam = cameras.find(c => build.cameraDirMatches(cand.toLowerCase(), c.name.toLowerCase()));
                    if (cam) break;
                }
                if (!cam) fail('cannot tell which camera ' + inp.file + ' is (its folder and file name match none of ' +
                    cameras.map(c => c.name).join(', ') + '); write CAMERA=' + inp.file);
            }
            if (byCam.has(cam.name)) fail('two files for camera ' + cam.name + ': ' + byCam.get(cam.name) + ' and ' + inp.file);
            byCam.set(cam.name, inp.file);
        }
        const missing = cameras.filter(c => !byCam.has(c.name)).map(c => c.name);
        if (missing.length) log('No predictions for camera(s) ' + missing.join(', ') + ' (kept in the calibration, as the app does)');
        // In calibration order, as the folder loader matches folders to cameras.
        const jobs = cameras.filter(c => byCam.has(c.name)).map(c => ({ camName: c.name, file: new DiskFile(byCam.get(c.name)) }));
        // The app's warning when the recording's views do not match frame for frame.
        const outOfStep = await outOfStepBesideSlps(jobs.map(j => j.file.path));
        if (outOfStep) log('Warning: ' + outOfStep + ' (campy\'s alignment.json)');
        log('Reading ' + jobs.length + ' camera file(s)');
        const results = await Promise.all(jobs.map(j => parseSlpH5(j.file, null, { columnar: true })));
        // The skeleton the session shows, and what each camera does about it
        // (loading/folder-skeleton.js): a camera on other nodes is kept, not shown.
        const folderFits = build.folderCameraFits(jobs.map((j, k) => ({ camName: j.camName, slpData: results[k] })), null);
        const fits = folderFits.fits;
        const trackUnion = unionTrackNames(jobs.map((j, k) => ({ camName: j.camName, names: results[k].tracks || [] }))
            .filter((entry, k) => !fits[k].onOtherNodes));
        const roots = jobs.map(j => path.dirname(path.dirname(path.resolve(j.file.path))));
        const folderName = roots.every(r => r === roots[0]) ? path.basename(roots[0]) : null;
        const session = new Session(cameras, new Skeleton('skeleton', [], []), trackUnion.names, folderName || 'Session 1');
        const onOtherNodes = [];
        for (let k = 0; k < jobs.length; k++) {
            const slpData = results[k];
            const camName = jobs[k].camName;
            const ownVideo = build.noteCameraSlpFile(session, camName, slpData);
            if (fits[k].onOtherNodes) {
                // Not shown, and a save keeps them; read again with what the fast read leaves out.
                keepCameraOnOtherNodes(session, await build.parseSlpForImport(jobs[k].file, null, { poseDetail: true }), camName);
                onOtherNodes.push(camName);
                continue;
            }
            if (fits[k].empty) continue;
            if (fits[k].reorderMap) readCameraPosesByName(slpData, fits[k].reorderMap);
            build.addCameraSlpDataToSession(session, camName,
                slpData, trackUnion.remapByCam.get(camName) || new Int32Array(0), ownVideo);
        }
        const skeletonFromSlp = folderFits.skeleton;
        if (skeletonFromSlp && session.skeleton.nodes.length === 0) {
            session.skeleton = new Skeleton(skeletonFromSlp.name || 'skeleton', skeletonFromSlp.nodes || [], skeletonFromSlp.edges || []);
        }
        if (onOtherNodes.length) log('Camera(s) ' + onOtherNodes.join(', ') + ' on other skeleton nodes: not tracked, kept in the saved file (as the app does)');
        build.moveInstancesToUnlinked(session);
        sessions = [session];
    }
    let nInst = 0;
    for (const s of sessions) for (const [, fg] of s.frameGroups) {
        for (const [, l] of fg.instances) nInst += l.length;
        for (const [, l] of fg.unlinkedInstances) nInst += l.length;
    }
    log('Loaded ' + sessions.length + ' session(s), ' + sessions.map(s => s.cameras.length + ' cameras, ' +
        s.frameGroups.size.toLocaleString('en-US') + ' frames').join('; ') + ', ' + nInst.toLocaleString('en-US') + ' poses (' + secs() + ')');

    // --- Track All (pose/tracker.js runTrackingPass), each session ---
    for (const session of sessions) {
        const label = sessions.length > 1 ? '[' + session.name + '] ' : '';
        if (!session.cameras || session.cameras.length < 2) fail(label + 'needs at least 2 cameras');
        if (!hasRealCalibration(session)) fail(label + 'has no calibration');
        const cameras = session.cameras.filter(c => settings.isCameraTracked(c.name));
        if (cameras.length < 2) fail(label + 'needs at least 2 views included in tracking (settings cameraWeights)');
        // The Track All dialog's answer, saved with the project.
        if (opts.numAnimals !== undefined) session.numAnimals = opts.numAnimals;
        if (session.numAnimals == null) fail(label + '--num-animals is required (the project has no saved animal count)');
        const userNumAnimals = typeof session.numAnimals === 'number' ? session.numAnimals : null;
        const effectiveNumAnimals = userNumAnimals || trackCore.computeMaxInstancesPerView(session);

        let frameIndices = session.frameIndices;
        if (!frameIndices.length) fail(label + 'has no frames to track');
        let identityPool = null, lo = null, hi = null;
        if (opts.frames) {
            const bounds = trackCore.trackableFrameBounds(session);
            lo = Math.max(bounds.min, opts.frames.start);
            hi = Math.min(bounds.max, opts.frames.end);
            if (hi < lo) fail(label + 'frames ' + opts.frames.start + '-' + opts.frames.end + ' lie outside ' + bounds.min + '-' + bounds.max + ' (0-based)');
            frameIndices = frameIndices.filter(f => f >= lo && f <= hi);
            if (!frameIndices.length) fail(label + 'no frame data in ' + lo + '-' + hi);
        }
        // ID-switch results describe the identities this pass replaces
        // (ui/id-switch-modal.js clearIdSwitchResults).
        delete session._idSwitch;
        if (opts.frames) {
            identityPool = session.identities.map(id => id.id);
            trackCore.clearTrackingStateInRange(session, lo, hi);
        } else {
            trackCore.clearTrackingState(session);
        }
        const tt = performance.now();
        const run = trackCore.createTrackerRun(session, cameras, effectiveNumAnimals, identityPool);
        const res = trackCore.trackFramesInline(session, run, frameIndices);
        log(label + 'Track All: ' + res.numIdentities + ' identities (' + effectiveNumAnimals + ' animals' +
            (userNumAnimals ? '' : ', auto-detected') + ') across ' + frameIndices.length.toLocaleString('en-US') + ' frames' +
            (opts.frames ? ' (' + lo + '-' + hi + ', 0-based)' : '') + ' in ' + ((performance.now() - tt) / 1000).toFixed(1) + ' s');
        // The review list, as the app's Track All leaves it (pose/tracker.js, pose/multi-camera-review.js): where two
        // animals' 3D paths nearly cross, plus the check rows where every animal is first in view and at the end,
        // saved with the ID Switches checklist. Track All only, never a range; at the app's frame rate fallback (30).
        // The app runs it after the tail-mark pass, which the CLI skips (below), so with tail marks the lists differ.
        if (!opts.frames && res.numIdentities > 1) {
            const reviewFps = opts.fps || (session.fps > 0 ? session.fps : 30);
            const review = multiCameraReview(session, reviewFps);
            if (review.length) {
                switchReview.recordIdSwitchResults(session, { review: reviewResult(review, session, reviewFps) });
                const nCross = review.filter(r => r.cues.indexOf('crossing') >= 0).length;
                log(label + 'Review list: ' + review.length.toLocaleString('en-US') + ' place' + (review.length === 1 ? '' : 's') +
                    ' (' + nCross.toLocaleString('en-US') + ' where two animals\' 3D paths nearly cross), listed in the app\'s ID Switches tab');
            }
        }
        // Then the ID-switch check by body size, as Track All runs it (pose/tracker.js, Tracking Wizard
        // `autoSwitchCheck`, on by default), on the tracker's 3D, before Triangulate All. After a range it
        // covers the whole session, as in the app. The image check needs the videos and is not run.
        if (res.numIdentities > 1 && opts.sizeCheck && settings.getTrackingThreshold('autoSwitchCheck') > 0) {
            const head = label + 'ID-switch check (body size): ';
            const fps = opts.fps || (session.fps > 0 ? session.fps : 0);
            if (!fps) log(head + 'skipped — give the recording\'s frame rate with --fps (the app reads it from the video)');
            else if (!switchReview.hasTrackedIdentities(session)) log(head + 'skipped — no tracked 3D skeletons');
            else {
                const tc = performance.now();
                let r;
                try { r = await checkSizeSwitches(session, { fps }); }
                catch (e) { r = { ok: false, reason: 'failed — ' + e.message, failed: true }; }
                r.elapsedMs = performance.now() - tc;
                if (r.ok) {
                    r.fpsFromVideo = false;
                    switchReview.recordIdSwitchResults(session, { size: r });
                    const n = switchReview.idSwitchOnsets(r);
                    log(head + (n ? n + ' possible switch' + (n === 1 ? '' : 'es') : 'nothing flagged') + ' in ' +
                        r.encounters.length.toLocaleString('en-US') + ' close encounters at ' + fps + ' fps, in ' +
                        (r.elapsedMs / 1000).toFixed(1) + ' s' + (n ? ' (listed in the app\'s ID Switches tab)' : ''));
                } else {
                    log(head + (r.failed ? '' : 'skipped — ') + r.reason);
                }
            }
        }
        if (session.tailMarkedIdentity || session.identityMarks) {
            log(label + 'Skipped the tail-mark pass (it reads the videos): run Track All in the app for it');
        }
    }

    // --- Triangulate All (the toolbar's route, ui/ui-wiring.js) ---
    if (opts.triangulate) {
        const method = settings.getDefaultTriangulationMethod();
        for (const session of sessions) {
            const label = sessions.length > 1 ? '[' + session.name + '] ' : '';
            const route = triCore.triangulateAllRoute(method, session);
            const cameras = session.cameras;
            const tt = performance.now();
            if (route === 'identity') {
                // Group by Identity & Triangulate All (ui/export-modals.js), DLT.
                const solver = createGroupSolver(cameras, { method: 'dlt', triangulateOnly: true, expectedGroups: session.frameGroups.size });
                const r = await triCore.groupByIdentityAndTriangulateResident(session, cameras, 'dlt', solver);
                log(label + 'Triangulate All (DLT): ' + r.totalGrouped.toLocaleString('en-US') + ' groups across ' +
                    r.processedFrames.toLocaleString('en-US') + ' frames (' + r.reused3d + ' kept existing 3D) in ' +
                    ((performance.now() - tt) / 1000).toFixed(1) + ' s');
            } else {
                // Triangulate All (pose/triangulation.js triangulateAllFrames), eager.
                const frameIndices = triCore.framesToTriangulate(session);
                if (!frameIndices.length) { log(label + 'No frames to triangulate'); continue; }
                triCore.dropGroupsDerivedReprojections(session);
                const solver = createGroupSolver(cameras, { method: route, summaryOnly: true, expectedGroups: frameIndices.length });
                const st = await triCore.triangulateFramesEager(session, cameras, frameIndices, solver);
                log(label + 'Triangulate All (' + (route === 'ba' ? 'Refined' : 'DLT') + '): ' + st.totalGroups.toLocaleString('en-US') +
                    ' groups across ' + st.triangulatedFrames.length.toLocaleString('en-US') + ' frames, mean error ' +
                    (st.errN ? (st.errSum / st.errN).toFixed(2) + ' px' : 'n/a') + ' in ' + ((performance.now() - tt) / 1000).toFixed(1) + ' s');
            }
        }
    }

    // --- Temporal Smoothing, all frames (the toolbar's Smooth: ui/ui-wiring.js runTemporalSmoothing) ---
    // Each run filters the 3D from before any smoothing, and the save keeps that 3D
    // beside the smoothed (/session_data/unsmoothed_points_3d), so the app's
    // Smooth > Remove smoothing gives it back.
    if (opts.triangulate && opts.smooth) {
        const params = settings.getSmoothingParams();
        const cfg = smoothing.resolveSmoothingParams(params);
        const described = smoothing.describeSmoothingConfig(cfg);
        for (const session of sessions) {
            const label = sessions.length > 1 ? '[' + session.name + '] ' : '';
            if (!cfg.enabled) { log(label + 'Temporal Smoothing: skipped — off in the settings (Settings > Temporal Smoothing)'); continue; }
            const ts = performance.now();
            const st = await smoothing.smoothSessionAsync(session, params);
            if (st.frames === 0) { log(label + 'Temporal Smoothing: no triangulated tracks to smooth'); continue; }
            noteSmoothingRun(session, 'all', cfg);
            const windowNote = cfg.method === smoothing.SMOOTH_METHOD_ADAPTIVE && st.points
                ? '; mean window ' + st.meanWindow.toFixed(1) + ' frames' + (st.fallbackPoints
                    ? ', ' + st.fallbackPoints.toLocaleString('en-US') + ' of ' + st.points.toLocaleString('en-US') +
                      ' points weighed by their node\'s spread (under 2 views)' : '')
                : '';
            log(label + 'Temporal Smoothing: ' + st.frames.toLocaleString('en-US') + ' poses across ' +
                st.tracks.toLocaleString('en-US') + ' track' + (st.tracks === 1 ? '' : 's') + ' (' + described + windowNote +
                ') in ' + ((performance.now() - ts) / 1000).toFixed(1) + ' s');
        }
    }

    // --- Propagate IDs -> Tracks (Tracks menu, ui/ui-wiring.js menuPropagateIdsToTracks) ---
    if (opts.idsToTracks) {
        for (const session of sessions) {
            const label = sessions.length > 1 ? '[' + session.name + '] ' : '';
            const res = session.propagateIdentitiesToTracks();
            // With no identity assigned it changes nothing (the menu item says the same).
            if (res.tracks === 0) {
                log(label + 'Propagate IDs -> Tracks: skipped — no group has an identity; the tracks are left as they were');
                continue;
            }
            if (res.lazyErrorRows > 0) {
                fail(label + 'Propagate IDs -> Tracks: ' + res.lazyErrorRows + ' row(s) failed to remap; nothing written', 1);
            }
            log(label + 'Propagate IDs -> Tracks: ' + res.tracks + ' track' + (res.tracks === 1 ? '' : 's') + ' (' +
                session.tracks.join(', ') + '), ' + res.instances.toLocaleString('en-US') + ' poses changed track');
            // res.ambiguousRawKeys is always 0 here: it counts store rows left trackless,
            // and the CLI's sessions are eager (no store).
        }
    }

    // --- save (import-export/save-load.js buildSlpBytes, eager) ---
    // No videos are open, so each camera's video is written from the file's own
    // record of it (session.fileVideos), as the app saves a project opened without them.
    const labels = buildProjectSlpLabels(sessions, () => [], () => []);
    const bytes = await SIO.saveSlpToBytes(labels);
    const outAbs = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    const tmp = outAbs + '.partial-' + process.pid;
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, outAbs);
    Object.assign(console, appConsole);
    for (const [tag, w] of warnings) {
        log((w.n > 1 ? w.n.toLocaleString('en-US') + ' warnings ' + tag + ', the first: ' : 'Warning: ') +
            (w.first.length > 300 ? w.first.slice(0, 300) + '…' : w.first));
    }
    log('Wrote ' + outAbs + ' (' + (bytes.length / 1048576).toFixed(1) + ' MB) in ' + secs());
    return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    main(process.argv.slice(2)).then(code => process.exit(code), e => {
        process.stderr.write('lucid-track: ' + ((e && e.stack) || e) + '\n');
        process.exit(1);
    });
}
