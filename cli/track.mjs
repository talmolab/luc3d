#!/usr/bin/env node
/**
 * track.mjs — the command-line LUCID. In plain Node (no browser, no video) it
 * runs what you would click in the app, in this order:
 *
 *   1. Load      File ▸ Load Single Session Folder (or Load SLP)
 *   2. Track     Track All, with the number of animals (and its ID-switch check by body size)
 *   3. IDs       Tracks ▸ Propagate IDs → Tracks
 *   4. 3D        Triangulate All (DLT by default)
 *   5. Smooth    Temporal Smoothing, all frames (only with --smooth)
 *   6. Save      the project .slp (and, with --save, the 3D H5 exports), named _v1, _v2, ...
 *
 * It runs the app's own code, not a copy: the readers that build sessions
 * (import-export/slp-session-build.js, slp-read.js, calibration-parse.js), Track
 * All's pass (pose/track-all-core.js), Session.propagateIdentitiesToTracks,
 * Triangulate All's pass (pose/triangulate-all-core.js, routed as the toolbar
 * routes it), the Smooth button's all-frames run (pose/temporal-smoothing.js),
 * File ▸ Save's eager writer (import-export/slp-labels-build.js through
 * sleap-io.js's saveSlpToBytes) and the H5 exports (import-export/points-h5.js).
 * cli/node-platform.mjs gives those readers the browser APIs they use;
 * cli/node-resolve.mjs gives Node the page's import map;
 * cli/session-folder.mjs finds a session folder's files as the app does.
 *
 * Run `node cli/track.mjs --help` for usage; cli/README.md for more.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { registerImportMap } from './node-resolve.mjs';
import { installNodePlatform, installH5wasmGlobal, setWorkerConsoleQuiet, DiskFile } from './node-platform.mjs';

const HELP = `LUCID command line: Track All -> Propagate IDs -> Tracks -> Triangulate All -> save,
as you would click them in the app. No browser, no video.

Usage:
  node cli/track.mjs --session <folder> --num-animals <N> [options]
  node cli/track.mjs --slp <cam1.slp> <cam2.slp> ... --calibration <calibration.toml> --num-animals <N> [options]
  node cli/track.mjs --slp <project.slp> [--num-animals <N>] [options]

Input:
  --session <folder>        a session folder, as File > Load Single Session Folder opens it:
                            <folder>/<camera>/<predictions>.slp, one folder per camera, and a
                            calibration .toml in <folder> (or give --calibration)
  --calibration <file>      calibration .toml (or LUCID .json). Optional with --session
  --slp <files...>          instead of --session: one predictions .slp per camera (needs
                            --calibration; each file's camera is found from its folder name,
                            then its file name; write CAMERA=path to name it), or one LUCID /
                            SLEAP project .slp with its calibration inside (File > Load SLP).
                            With --session, CAMERA=path picks that camera's file.

Steps:
  --num-animals <N|auto>    animals to track (the Track All dialog's answer). Required unless
                            the project .slp already saved one
  --node-weights <list>     Tracking Wizard > node weights, e.g.
                              --node-weights TailTip=0,Tail_0=0,Tail_1=0,Tail_2=0
                            (0 = the tracker ignores that keypoint; 1 = default)
  --method <dlt|ba>         Triangulate All's method (default dlt; ba = Refined)
  --frames <a-b>            track frames a..b only (Track Frame Range); FRAMES ARE 0-BASED,
                            like the .slp frame_idx (the app's frame readout counts from 1).
                            Triangulate All still covers every frame
  --trim-to-min             track and triangulate only the frames EVERY camera recorded: 0 to
                            N-1, N the fewest frames of any camera (its .slp's video frame
                            count), as usv-playpen's total_frame_number_least. Later frames get
                            no tracking and no 3D; their 2D poses stay in the saved .slp
  --fps <rate>              the recording's frame rate: turns on Track All's ID-switch check by
                            body size (needs 60 s or more and the size nodes); without it the
                            check is skipped (the app reads the rate from the video)
  --no-size-check           do not run that check
  --no-ids-to-tracks        skip Propagate IDs -> Tracks (poses keep the tracks they came with)
  --no-triangulate          stop after Track All (and Propagate IDs -> Tracks)
  --smooth                  also run Temporal Smoothing (all frames) after Triangulate All
  --settings <file.json>    the app's settings JSON (Tracking Wizard, Triangulation, Temporal
                            Smoothing), copied in the app's browser console with
                              copy(localStorage['lucid.settings.v1'])
                            --node-weights and --method override what it says

Output:
  --save <list>             what to write, comma-separated (default: slp):
                              slp            the project .slp (File > Save)
                              points3d       3D points .h5 (File > Export 3D Points (H5))
                              reprojections  reprojections .h5 (File > Export Reprojections (H5))
                              all            all three
  --out-dir <dir>           where to write (default: the session folder; for --slp the
                            input's folder). Files are named <name>_v1.slp, <name>_v1.points3d.h5,
                            ... with N one past the highest _vN already there, so nothing is
                            overwritten (an existing file stops the run before tracking)
  --name <name>             <name> above (default: the session folder's name)
  --out <file.slp>          write exactly this file instead; H5 exports beside it. An existing file
                            is not replaced unless you add --overwrite
  --overwrite               with --out: replace existing files (never an input file)
  --quiet                   only errors
  --verbose                 also the app's own console output
  -h, --help                this help

Not available on the command line: video exports (they need the videos and a browser's
video encoder; use File > Export Video Overlays in the app) and the ID-switch check by images.
`;

const SAVE_KINDS = ['slp', 'points3d', 'reprojections'];

function fail(msg, code) {
    process.stderr.write('lucid-track: ' + msg + '\n');
    process.exit(code == null ? 2 : code);
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

/** "TailTip=0,Tail_0=0.5" -> { TailTip: 0, Tail_0: 0.5 } (exits on a bad entry). */
function parseNodeWeights(text) {
    const out = {};
    for (const part of text.split(',').map(s => s.trim()).filter(Boolean)) {
        const m = /^(.+?)=([0-9.]+)$/.exec(part);
        const w = m ? Number(m[2]) : NaN;
        if (!m || !(w >= 0 && w <= 1)) fail('--node-weights: "' + part + '" must be NODE=weight, a weight from 0 to 1');
        out[m[1]] = w;
    }
    return out;
}

/** Parse argv into options (exits on a usage error). */
export function parseArgs(argv) {
    const o = {
        session: null, slp: [], calibration: null, numAnimals: undefined, nodeWeights: null, method: null,
        frames: null, trimToMin: false, fps: null, sizeCheck: true, idsToTracks: true, triangulate: true, smooth: false,
        settings: null, save: ['slp'], out: null, overwrite: false, outDir: null, name: null, quiet: false, verbose: false, help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const value = () => {
            if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) fail(a + ' needs a value');
            return argv[++i];
        };
        if (a === '-h' || a === '--help') o.help = true;
        else if (a === '--session') o.session = value();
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
        } else if (a === '--node-weights') o.nodeWeights = Object.assign(o.nodeWeights || {}, parseNodeWeights(value()));
        else if (a === '--method') {
            o.method = value().toLowerCase();
            if (o.method !== 'dlt' && o.method !== 'ba') fail('--method must be dlt or ba, not "' + o.method + '"');
        } else if (a === '--frames') {
            const v = value(), m = /^(\d+)-(\d+)$/.exec(v);
            if (!m) fail('--frames must be a-b (0-based, inclusive), not "' + v + '"');
            o.frames = { start: Number(m[1]), end: Number(m[2]) };
            if (o.frames.end < o.frames.start) fail('--frames: the end is before the start');
        } else if (a === '--trim-to-min' || a === '--trim_to_min') o.trimToMin = true;
        else if (a === '--fps') {
            const v = value();
            if (!/^\d+(\.\d+)?$/.test(v) || !(Number(v) > 0)) fail('--fps must be a positive number, not "' + v + '"');
            o.fps = Number(v);
        } else if (a === '--no-size-check') o.sizeCheck = false;
        else if (a === '--no-ids-to-tracks') o.idsToTracks = false;
        else if (a === '--ids-to-tracks') o.idsToTracks = true;     // the default; kept for older scripts
        else if (a === '--no-triangulate') o.triangulate = false;
        else if (a === '--smooth') o.smooth = true;
        else if (a === '--no-smooth') o.smooth = false;             // the default; kept for older scripts
        else if (a === '--settings') o.settings = value();
        else if (a === '--save') {
            const kinds = value().split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
            if (kinds.includes('video')) {
                fail('--save video: video exports need the videos and a browser\'s video encoder; ' +
                    'open the saved .slp in the app and use File > Export Video Overlays');
            }
            const bad = kinds.filter(k => k !== 'all' && !SAVE_KINDS.includes(k));
            if (bad.length || !kinds.length) fail('--save takes ' + SAVE_KINDS.join(', ') + ' or all, not "' + bad.join(',') + '"');
            o.save = kinds.includes('all') ? SAVE_KINDS.slice() : SAVE_KINDS.filter(k => kinds.includes(k));
        } else if (a === '--out') {
            o.out = value();
            if (!/\.slp$/i.test(o.out)) fail('--out must name a .slp file, not "' + o.out + '"');
        } else if (a === '--overwrite') o.overwrite = true;
        else if (a === '--out-dir') o.outDir = value();
        else if (a === '--name') o.name = value();
        else if (a === '--quiet') o.quiet = true;
        else if (a === '--verbose') o.verbose = true;
        else if (/^[‐-―−﹘﹣－]/.test(a)) {
            // A word processor or chat app turned "--" into a dash that only looks like one.
            fail('"' + a + '" starts with a dash that is not "-" (U+' + a.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') +
                ', from copying text out of a document, e-mail or chat?): type it as "--' + a.replace(/^[‐-―−﹘﹣－-]+/, '') + '"');
        } else fail('unknown argument "' + a + '" (see --help)');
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

// ---------------------------------------------------------------------------
// Output names: <name>_v<N>.<ext>, N one past the highest already in the folder
// (the app's _vN convention), so a run never overwrites an earlier file.
// ---------------------------------------------------------------------------

/** A name safe as a file stem (the app's `suggestedSaveName` rule), without any _vN of its own. */
function outputStem(name) {
    return String(name || 'project').replace(/\.slp$/i, '').replace(/_v\d+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * One past the highest N of any `<stem>_v<N>...` file in `dir`. Case is ignored:
 * on Windows and macOS `REC_v1.slp` and `rec_v1.slp` are the same file.
 */
function nextVersion(dir, stem) {
    const re = new RegExp('^' + stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '_v(\\d+)(\\.|$)', 'i');
    let max = 0;
    if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) { const m = re.exec(f); if (m) max = Math.max(max, Number(m[1])); }
    return max + 1;
}

/** A path as the file system tells files apart (case-insensitive on Windows and macOS). */
function samePathKey(p) {
    let abs = path.resolve(p);
    try { abs = fs.realpathSync.native(abs); } catch (e) { /* not there yet */ }
    return process.platform === 'win32' || process.platform === 'darwin' ? abs.toLowerCase() : abs;
}

/**
 * Write bytes to `file` through a temporary name, so a failed run leaves no half
 * file. Unless `overwrite`, the file is created only if nothing is there at that
 * moment (an exclusive create, so two runs at once cannot both take one name);
 * an existing file stops the run with nothing replaced.
 */
function writeFileSafely(file, bytes, overwrite) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.partial-' + process.pid;
    fs.writeFileSync(tmp, bytes);
    let error = null;
    try {
        if (overwrite) fs.renameSync(tmp, file);
        else fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL);
    } catch (e) {
        error = e;
    }
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);   // before fail(): process.exit skips `finally`
    if (error && error.code === 'EEXIST') {
        fail(file + ' already exists (another run took that name?); nothing was replaced. Run again for the next _vN', 1);
    }
    if (error) throw error;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export async function main(argv) {
    const opts = parseArgs(argv);
    if (opts.help) { process.stdout.write(HELP); return 0; }
    if (!opts.session && !opts.slp.length) fail('give a session folder with --session (or files with --slp); see --help');
    if (opts.session && !fs.existsSync(opts.session)) fail('no such folder: ' + opts.session);
    const log = opts.quiet ? () => {} : (msg) => process.stderr.write(msg + '\n');
    const t0 = performance.now();
    const secs = (t) => ((performance.now() - (t == null ? t0 : t)) / 1000).toFixed(1) + ' s';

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

    // --- settings: --settings, then --node-weights and --method on top ---
    const settings = await import('../ui/settings.js');
    const settingsObj = opts.settings ? readSettingsFile(opts.settings, settings.SETTINGS_STORAGE_KEY) || {} : {};
    if (opts.nodeWeights) settingsObj.nodeWeights = Object.assign({}, settingsObj.nodeWeights, opts.nodeWeights);
    if (opts.method) settingsObj.triangulationMethod = opts.method;
    settings.useSettingsSnapshot(settingsObj);

    const ctx = { opts, log, secs, settings, SIO };

    // 1. Load
    const { sessions, outDefaults, inputFiles } = await loadSessions(ctx);
    // Where each output goes, settled (and checked) before the long steps run.
    const outputs = planOutputs(ctx, sessions, outDefaults, inputFiles);
    ctx.sessions = sessions;
    const label = (s) => sessions.length > 1 ? '[' + s.name + '] ' : '';
    for (const s of sessions) reportNodeWeights(ctx, s, label(s));

    // 2. Track All
    for (const s of sessions) await trackAll(ctx, s, label(s));
    // 3. Propagate IDs -> Tracks
    if (opts.idsToTracks) for (const s of sessions) propagateIdsToTracks(ctx, s, label(s));
    // 4. Triangulate All
    if (opts.triangulate) for (const s of sessions) await triangulateAll(ctx, s, label(s));
    // 5. Temporal Smoothing (opt-in)
    if (opts.triangulate && opts.smooth) for (const s of sessions) await smooth(ctx, s, label(s));
    // 6. Save
    await save(ctx, outputs);

    Object.assign(console, appConsole);
    for (const [tag, w] of warnings) {
        log((w.n > 1 ? w.n.toLocaleString('en-US') + ' warnings ' + tag + ', the first: ' : 'Warning: ') +
            (w.first.length > 300 ? w.first.slice(0, 300) + '…' : w.first));
    }
    log('Done in ' + secs());
    return 0;
}

// ---------------------------------------------------------------------------
// 1. Load
// ---------------------------------------------------------------------------

/**
 * The sessions to run on, and where their output goes by default.
 * @returns {Promise<{sessions: Session[], outDefaults: {dir: string, name: string}}>}
 */
async function loadSessions(ctx) {
    const { opts, log } = ctx;
    const { resetPlaneState } = await import('../import-export/plane-metadata.js');
    resetPlaneState();
    const inputs = opts.slp.map(splitCameraArg);
    for (const inp of inputs) if (!fs.existsSync(inp.file)) fail('no such file: ' + inp.file);

    let sessions, outDefaults, inputFiles;
    if (opts.session) {
        // File > Load Single Session Folder.
        const folder = path.resolve(opts.session);
        const { findCalibration, findCameraFiles } = await import('./session-folder.mjs');
        let calibration = opts.calibration;
        if (!calibration) {
            const found = findCalibration(folder);
            if (!found.file) fail('no calibration in ' + folder + ' (a .toml or .json with "calib" in its name): give --calibration');
            if (found.ignored.length) log('Using ' + path.basename(found.file) + '; ignoring ' + found.ignored.join(', '));
            calibration = found.file;
        }
        const cameras = await readCalibration(calibration);
        const scan = findCameraFiles(folder, cameras.map(c => c.name));
        for (const note of scan.notes) log(note);
        // --slp CAMERA=path picks a camera's file instead of the folder's.
        const byCam = new Map(scan.files.map(f => [f.camera, f.file]));
        for (const inp of inputs) {
            if (!inp.camera) fail('with --session, --slp takes CAMERA=path (which camera is ' + inp.file + '?)');
            byCam.set(inp.camera, inp.file);
        }
        if (!byCam.size) fail('no camera folder in ' + folder + ' matches a camera of ' + path.basename(calibration) +
            ' (' + cameras.map(c => c.name).join(', ') + ')');
        const files = [...byCam].map(([camera, file]) => ({ camera, file }));
        sessions = [await loadPerCameraFiles(ctx, files, calibration, cameras, path.basename(folder))];
        outDefaults = { dir: folder, name: path.basename(folder) };
        inputFiles = [calibration, ...files.map(f => f.file)];
    } else if (inputs.length === 1 && !inputs[0].camera && !opts.calibration) {
        // File > Load SLP: one project .slp.
        sessions = await loadProjectSlp(ctx, inputs[0].file);
        outDefaults = { dir: path.dirname(path.resolve(inputs[0].file)), name: path.basename(inputs[0].file) };
        inputFiles = [inputs[0].file];
    } else {
        // One predictions .slp per camera, with --calibration.
        if (!opts.calibration) fail('per-camera .slp files need --calibration');
        const cameras = await readCalibration(opts.calibration);
        const session = await loadPerCameraFiles(ctx, inputs, opts.calibration, cameras, null);
        const roots = inputs.map(inp => path.dirname(path.dirname(path.resolve(inp.file))));
        const oneRoot = roots.every(r => r === roots[0]);
        outDefaults = { dir: oneRoot ? roots[0] : process.cwd(), name: session.name };
        sessions = [session];
        inputFiles = [opts.calibration, ...inputs.map(inp => inp.file)];
    }

    let nInst = 0;
    for (const s of sessions) for (const [, fg] of s.frameGroups) {
        for (const [, l] of fg.instances) nInst += l.length;
        for (const [, l] of fg.unlinkedInstances) nInst += l.length;
    }
    log('Loaded ' + sessions.length + ' session(s), ' + sessions.map(s => s.cameras.length + ' cameras, ' +
        s.frameGroups.size.toLocaleString('en-US') + ' frames').join('; ') + ', ' + nInst.toLocaleString('en-US') +
        ' poses (' + ctx.secs() + ')');
    return { sessions, outDefaults, inputFiles };
}

/** A calibration file's cameras (at least 2). */
async function readCalibration(file) {
    if (!fs.existsSync(file)) fail('no such file: ' + file);
    const { parseCalibrationTOML, parseCalibrationJSON } = await import('../import-export/calibration-parse.js');
    const text = fs.readFileSync(file, 'utf8');
    const cameras = /\.json$/i.test(file) ? parseCalibrationJSON(text) : parseCalibrationTOML(text);
    if (cameras.length < 2) fail(file + ' holds ' + cameras.length + ' camera(s); tracking needs at least 2');
    return cameras;
}

/** File > Load SLP (import-export/slp-import.js handleLoadSlpFile): every session in the file. */
async function loadProjectSlp(ctx, filePath) {
    const build = await import('../import-export/slp-session-build.js');
    const { Skeleton } = await import('../pose/pose-data.js');
    const { cameraOfClaimedVideos } = await import('../import-export/slp-merge.js');
    const file = new DiskFile(filePath);
    ctx.log('Reading ' + file.name + ' (' + (file.size / 1048576).toFixed(1) + ' MB)');
    const slpData = await build.parseSlpForImport(file, () => {});
    if (!slpData.sessions || !slpData.sessions.length) {
        fail(file.name + ' holds no 3D session (no calibration): use --session, or --slp per camera with --calibration');
    }
    const skelData = slpData.skeleton || { name: 'skeleton', nodes: [], edges: [] };
    const skeleton = new Skeleton(skelData.name, skelData.nodes, skelData.edges);
    // Shared by the load's sessions, as handleLoadSlpFile shares them.
    const sessions = [], claimedVideos = new Set(), videoReaders = new Map(), opened = [];
    for (let si = 0; si < slpData.sessions.length; si++) {
        const built = await build.buildSessionFromSlpData(slpData, si, skeleton,
            { claimedVideos: claimedVideos, videoReaders: videoReaders });
        sessions.push(built.session);
        opened.push({ session: built.session, cameraByVideo: cameraOfClaimedVideos(built.videoIdxToCameraName, built.cameras) });
    }
    // What no session shows (other videos, other skeletons, suggestions), kept for the save.
    build.keepWhatNoSessionShows(sessions, slpData, claimedVideos, videoReaders, opened);
    return sessions;
}

/**
 * One predictions file per camera into one session, as the per-camera folder
 * loader does (loading/session-loader.js handleLoadSessionFolderPerCamera, eager).
 * @param {Array<{camera: string|null, file: string}>} inputs  camera null = find it from the path
 * @param {?string} folderName  the session's name (null: the files' common recording folder)
 */
async function loadPerCameraFiles(ctx, inputs, calibrationPath, cameras, folderName) {
    const { log } = ctx;
    const build = await import('../import-export/slp-session-build.js');
    const { Skeleton, Session } = await import('../pose/pose-data.js');
    const { parseSlpH5 } = await import('../import-export/slp-read.js');
    const { unionTrackNames } = await import('../loading/track-union.js');
    const { readCameraPosesByName } = await import('../loading/folder-skeleton.js');
    const { keepCameraOnOtherNodes } = await import('../import-export/outside-frames.js');

    // Each file's camera: named, else its folder, else its file name (lower-cased match).
    const byCam = new Map();
    for (const inp of inputs) {
        let cam = null;
        if (inp.camera) {
            cam = cameras.find(c => c.name === inp.camera);
            if (!cam) fail('camera "' + inp.camera + '" is not in ' + calibrationPath + ' (' + cameras.map(c => c.name).join(', ') + ')');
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
    log('Reading ' + jobs.length + ' camera file(s): ' + jobs.map(j => j.camName + '=' + j.file.name).join(', '));
    const results = await Promise.all(jobs.map(j => parseSlpH5(j.file, null, { columnar: true })));

    // The skeleton the session shows, and what each camera does about it
    // (loading/folder-skeleton.js): a camera on other nodes is kept, not shown.
    const folderFits = build.folderCameraFits(jobs.map((j, k) => ({ camName: j.camName, slpData: results[k] })), null);
    const fits = folderFits.fits;
    const trackUnion = unionTrackNames(jobs.map((j, k) => ({ camName: j.camName, names: results[k].tracks || [] }))
        .filter((entry, k) => !fits[k].onOtherNodes));
    if (folderName == null) {
        const roots = jobs.map(j => path.dirname(path.dirname(path.resolve(j.file.path))));
        folderName = roots.every(r => r === roots[0]) ? path.basename(roots[0]) : null;
    }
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
    return session;
}

/** Say which node weights tracking uses, and name any that is not a node of the skeleton (a typo). */
function reportNodeWeights(ctx, session, label) {
    const weights = ctx.settings.getNodeWeights();
    const names = Object.keys(weights);
    if (!names.length) return;
    const nodes = new Set(session.skeleton.nodes.map(n => (typeof n === 'string' ? n : n.name)));
    ctx.log(label + 'Node weights: ' + names.map(n => n + ' ' + weights[n]).join(', '));
    const unknown = names.filter(n => !nodes.has(n));
    if (unknown.length && ctx.opts.nodeWeights && unknown.some(n => n in ctx.opts.nodeWeights)) {
        ctx.log(label + 'Warning: not a node of the skeleton, so no effect: ' + unknown.join(', ') +
            ' (nodes: ' + [...nodes].join(', ') + ')');
    }
}

// ---------------------------------------------------------------------------
// 2. Track All (pose/tracker.js runTrackingPass), then its ID-switch check by body size
// ---------------------------------------------------------------------------

async function trackAll(ctx, session, label) {
    const { opts, log, settings } = ctx;
    const trackCore = await import('../pose/track-all-core.js');
    const { hasRealCalibration } = await import('../pose/placeholder-cameras.js');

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
    // --trim-to-min: frames from `trimEnd` on are left out (not every camera recorded them).
    const trimEnd = opts.trimToMin ? trimToMinFrames(ctx, session, label) : null;
    if (trimEnd != null) frameIndices = frameIndices.filter(f => f < trimEnd);
    let identityPool = null, lo = null, hi = null;
    if (opts.frames) {
        const bounds = trackCore.trackableFrameBounds(session);
        lo = Math.max(bounds.min, opts.frames.start);
        hi = Math.min(bounds.max, opts.frames.end, trimEnd != null ? trimEnd - 1 : Infinity);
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
    // No groups, so no 3D, past the trim (a project .slp may hold some from an earlier run).
    if (trimEnd != null) trackCore.clearTrackingStateInRange(session, trimEnd, Infinity);
    const tt = performance.now();
    const run = trackCore.createTrackerRun(session, cameras, effectiveNumAnimals, identityPool);
    const res = trackCore.trackFramesInline(session, run, frameIndices);
    log(label + 'Track All: ' + res.numIdentities + ' identities (' + effectiveNumAnimals + ' animals' +
        (userNumAnimals ? '' : ', auto-detected') + ') across ' + frameIndices.length.toLocaleString('en-US') + ' frames' +
        (opts.frames ? ' (' + lo + '-' + hi + ', 0-based)' : '') + ' in ' + ctx.secs(tt));

    // The ID-switch check by body size, as Track All runs it (pose/tracker.js, Tracking Wizard
    // `autoSwitchCheck`, on by default), on the tracker's 3D, before Triangulate All. After a range it
    // covers the whole session, as in the app. The image check needs the videos and is not run.
    if (res.numIdentities > 1 && opts.sizeCheck && settings.getTrackingThreshold('autoSwitchCheck') > 0) {
        await sizeCheck(ctx, session, label);
    }
    if (session.tailMarkedIdentity || session.identityMarks) {
        log(label + 'Skipped the tail-mark pass (it reads the videos): run Track All in the app for it');
    }
}

/**
 * --trim-to-min: N, the fewest frames any camera recorded (usv-playpen's
 * total_frame_number_least), so frames 0..N-1 are the ones every camera has.
 * A camera's count is its video's frame count as its .slp records it; a file
 * without one counts to its last frame with poses (+1), a lower bound, and the
 * log says so. A camera with neither (no predictions) is left out.
 */
function trimToMinFrames(ctx, session, label) {
    const lastPose = new Map();
    for (const [fi, fg] of session.frameGroups) {
        for (const byCam of [fg.instances, fg.unlinkedInstances]) {
            for (const [cam, list] of byCam) if (list.length && !(lastPose.get(cam) >= fi)) lastPose.set(cam, fi);
        }
    }
    const counts = [];
    for (const cam of session.cameras) {
        const video = session.fileVideos ? session.fileVideos.get(cam.name) : null;
        const fromVideo = video ? Number((video.shape || [])[0]) || Number(video.fileFrames) || 0 : 0;
        if (fromVideo > 0) counts.push({ camera: cam.name, frames: fromVideo, from: 'video' });
        else if (lastPose.has(cam.name)) counts.push({ camera: cam.name, frames: lastPose.get(cam.name) + 1, from: 'poses' });
    }
    if (!counts.length) fail(label + '--trim-to-min: no camera says how many frames it recorded');
    const n = Math.min(...counts.map(c => c.frames));
    const guessed = counts.filter(c => c.from === 'poses').map(c => c.camera);
    ctx.log(label + 'Trim to the shortest camera: frames 0-' + (n - 1) + ' (' + n.toLocaleString('en-US') + ' frames; ' +
        counts.map(c => c.camera + ' ' + c.frames.toLocaleString('en-US')).join(', ') + ')' +
        (guessed.length ? '; no video frame count in ' + guessed.join(', ') + "'s file, so its last frame with poses was used" : ''));
    return n;
}

async function sizeCheck(ctx, session, label) {
    const { opts, log } = ctx;
    const { checkSizeSwitches } = await import('../pose/id-switch-check.js');
    const switchReview = await import('../ui/id-switch-review.js');
    const head = label + 'ID-switch check (body size): ';
    const fps = opts.fps || (session.fps > 0 ? session.fps : 0);
    if (!fps) { log(head + 'skipped — give the recording\'s frame rate with --fps (the app reads it from the video)'); return; }
    if (!switchReview.hasTrackedIdentities(session)) { log(head + 'skipped — no tracked 3D skeletons'); return; }
    const tc = performance.now();
    let r;
    try { r = await checkSizeSwitches(session, { fps }); }
    catch (e) { r = { ok: false, reason: 'failed — ' + e.message, failed: true }; }
    r.elapsedMs = performance.now() - tc;
    if (!r.ok) { log(head + (r.failed ? '' : 'skipped — ') + r.reason); return; }
    r.fpsFromVideo = false;
    switchReview.recordIdSwitchResults(session, { size: r });
    const n = switchReview.idSwitchOnsets(r);
    log(head + (n ? n + ' possible switch' + (n === 1 ? '' : 'es') : 'nothing flagged') + ' in ' +
        r.encounters.length.toLocaleString('en-US') + ' close encounters at ' + fps + ' fps, in ' +
        ctx.secs(tc) + (n ? ' (listed in the app\'s ID Switches tab)' : ''));
}

// ---------------------------------------------------------------------------
// 3. Propagate IDs -> Tracks (Tracks menu, ui/ui-wiring.js menuPropagateIdsToTracks)
// ---------------------------------------------------------------------------

function propagateIdsToTracks(ctx, session, label) {
    const res = session.propagateIdentitiesToTracks();
    // With no identity assigned it changes nothing (the menu item says the same).
    if (res.tracks === 0) {
        ctx.log(label + 'Propagate IDs -> Tracks: skipped — no group has an identity; the tracks are left as they were');
        return;
    }
    if (res.lazyErrorRows > 0) {
        fail(label + 'Propagate IDs -> Tracks: ' + res.lazyErrorRows + ' row(s) failed to remap; nothing written', 1);
    }
    // res.ambiguousRawKeys is always 0 here: it counts store rows left trackless,
    // and the CLI's sessions are eager (no store).
    ctx.log(label + 'Propagate IDs -> Tracks: ' + res.tracks + ' track' + (res.tracks === 1 ? '' : 's') + ' (' +
        session.tracks.join(', ') + '), ' + res.instances.toLocaleString('en-US') + ' poses changed track');
}

// ---------------------------------------------------------------------------
// 4. Triangulate All (the toolbar's route, ui/ui-wiring.js)
// ---------------------------------------------------------------------------

async function triangulateAll(ctx, session, label) {
    const triCore = await import('../pose/triangulate-all-core.js');
    const { createGroupSolver } = await import('../pose/triangulation-pool.js');
    const route = triCore.triangulateAllRoute(ctx.settings.getDefaultTriangulationMethod(), session);
    const cameras = session.cameras;
    const tt = performance.now();
    if (route === 'identity') {
        // Group by Identity & Triangulate All (ui/export-modals.js), DLT.
        const solver = createGroupSolver(cameras, { method: 'dlt', triangulateOnly: true, expectedGroups: session.frameGroups.size });
        const r = await triCore.groupByIdentityAndTriangulateResident(session, cameras, 'dlt', solver);
        ctx.log(label + 'Triangulate All (DLT): ' + r.totalGrouped.toLocaleString('en-US') + ' groups across ' +
            r.processedFrames.toLocaleString('en-US') + ' frames (' + r.reused3d + ' kept existing 3D) in ' + ctx.secs(tt));
        return;
    }
    // Triangulate All (pose/triangulation.js triangulateAllFrames), eager.
    const frameIndices = triCore.framesToTriangulate(session);
    if (!frameIndices.length) { ctx.log(label + 'No frames to triangulate'); return; }
    triCore.dropGroupsDerivedReprojections(session);
    const solver = createGroupSolver(cameras, { method: route, summaryOnly: true, expectedGroups: frameIndices.length });
    const st = await triCore.triangulateFramesEager(session, cameras, frameIndices, solver);
    ctx.log(label + 'Triangulate All (' + (route === 'ba' ? 'Refined' : 'DLT') + '): ' + st.totalGroups.toLocaleString('en-US') +
        ' groups across ' + st.triangulatedFrames.length.toLocaleString('en-US') + ' frames, mean error ' +
        (st.errN ? (st.errSum / st.errN).toFixed(2) + ' px' : 'n/a') + ' in ' + ctx.secs(tt));
}

// ---------------------------------------------------------------------------
// 5. Temporal Smoothing, all frames (the toolbar's Smooth: ui/ui-wiring.js runTemporalSmoothing)
// Each run filters the 3D from before any smoothing, and the save keeps that 3D
// beside the smoothed (/session_data/unsmoothed_points_3d), so the app's
// Smooth > Remove smoothing gives it back.
// ---------------------------------------------------------------------------

async function smooth(ctx, session, label) {
    const smoothing = await import('../pose/temporal-smoothing.js');
    const { noteSmoothingRun } = await import('../import-export/smoothing-metadata.js');
    const params = ctx.settings.getSmoothingParams();
    const cfg = smoothing.resolveSmoothingParams(params);
    if (!cfg.enabled) { ctx.log(label + 'Temporal Smoothing: skipped — off in the settings (Settings > Temporal Smoothing)'); return; }
    const ts = performance.now();
    const st = await smoothing.smoothSessionAsync(session, params);
    if (st.frames === 0) { ctx.log(label + 'Temporal Smoothing: no triangulated tracks to smooth'); return; }
    noteSmoothingRun(session, 'all', cfg);
    const windowNote = cfg.method === smoothing.SMOOTH_METHOD_ADAPTIVE && st.points
        ? '; mean window ' + st.meanWindow.toFixed(1) + ' frames' + (st.fallbackPoints
            ? ', ' + st.fallbackPoints.toLocaleString('en-US') + ' of ' + st.points.toLocaleString('en-US') +
              ' points weighed by their node\'s spread (under 2 views)' : '')
        : '';
    ctx.log(label + 'Temporal Smoothing: ' + st.frames.toLocaleString('en-US') + ' poses across ' +
        st.tracks.toLocaleString('en-US') + ' track' + (st.tracks === 1 ? '' : 's') + ' (' +
        smoothing.describeSmoothingConfig(cfg) + windowNote + ') in ' + ctx.secs(ts));
}

// ---------------------------------------------------------------------------
// 6. Save
// ---------------------------------------------------------------------------

/**
 * Every file this run will write: `[{ kind, session, file }]`. Names: --out as
 * given (H5 exports beside it); otherwise <out-dir>/<name>_v<N>.slp,
 * <name>_v<N>.points3d.h5, <name>_v<N>.reprojections.h5, one N for the run, one
 * past the highest in the folder. Checked here, before any tracking: no two
 * outputs share a name, none is an input file, and none exists already (unless
 * --overwrite with --out). The write itself checks again (`writeFileSafely`).
 */
function planOutputs(ctx, sessions, outDefaults, inputFiles) {
    const { opts } = ctx;
    let base, slpFile;   // the output path without its extension; the .slp
    if (opts.out) {
        slpFile = path.resolve(opts.out);
        base = slpFile.replace(/\.slp$/i, '');
    } else {
        const dir = path.resolve(opts.outDir || outDefaults.dir);
        const stem = outputStem(opts.name || outDefaults.name);
        base = path.join(dir, stem + '_v' + nextVersion(dir, stem));
        slpFile = base + '.slp';
    }
    const outputs = [];
    if (opts.save.includes('slp')) outputs.push({ kind: 'slp', session: null, file: slpFile });
    // H5 exports: the active session in the app; here each session, named after it when there are several.
    const sessionParts = new Set();
    for (const session of sessions) {
        let part = sessions.length > 1 ? '.' + outputStem(session.name) : '';
        // Two sessions whose names clean up alike ("sess 1", "sess_1") get distinct files.
        for (let k = 2; sessionParts.has(part.toLowerCase()); k++) part = '.' + outputStem(session.name) + '-' + k;
        sessionParts.add(part.toLowerCase());
        for (const kind of opts.save.filter(k => k !== 'slp')) outputs.push({ kind, session, file: base + part + '.' + kind + '.h5' });
    }

    const inputKeys = new Set(inputFiles.map(samePathKey));
    const seen = new Set();
    for (const o of outputs) {
        const key = samePathKey(o.file);
        if (inputKeys.has(key)) fail('refusing to write ' + o.file + ': it is one of the input files');
        if (seen.has(key)) fail('two outputs would both be ' + o.file);
        seen.add(key);
        if (fs.existsSync(o.file) && !(opts.out && opts.overwrite)) {
            fail(o.file + ' already exists' + (opts.out ? ' (give --overwrite to replace it, or another --out)' : ''));
        }
    }
    return outputs;
}

/** Write the planned outputs. */
async function save(ctx, outputs) {
    const { opts, log } = ctx;
    const replace = !!(opts.out && opts.overwrite);
    for (const o of outputs) {
        let bytes;
        if (o.kind === 'slp') {
            // File > Save (import-export/save-load.js buildSlpBytes, eager). No videos are open, so each
            // camera's video is written from the file's own record of it (session.fileVideos), as the
            // app saves a project opened without them.
            const { buildProjectSlpLabels } = await import('../import-export/slp-labels-build.js');
            bytes = await ctx.SIO.saveSlpToBytes(buildProjectSlpLabels(ctx.sessions, () => [], () => []));
        } else {
            // File > Export 3D Points (H5) / Export Reprojections (H5).
            installH5wasmGlobal();
            const { buildPoints3dH5, buildReprojH5 } = await import('../import-export/points-h5.js');
            const blob = o.kind === 'points3d' ? await buildPoints3dH5(o.session) : await buildReprojH5(o.session);
            bytes = new Uint8Array(await blob.arrayBuffer());
        }
        writeFileSafely(o.file, bytes, replace);
        log('Wrote ' + o.file + ' (' + (bytes.length / 1048576).toFixed(1) + ' MB)');
    }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    main(process.argv.slice(2)).then(code => process.exit(code), e => {
        process.stderr.write('lucid-track: ' + ((e && e.stack) || e) + '\n');
        process.exit(1);
    });
}
