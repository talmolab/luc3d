/**
 * Set as New Calibration that stops before writing must not say the chosen
 * calibration file is untouched when the save picker has already emptied it.
 *
 * Chrome's `showSaveFilePicker` creates the chosen file, or empties it when the
 * user accepts Replace, before it returns (Chromium creates-and-truncates on
 * accept). The picker has to run inside the Continue click (user activation),
 * so it runs before the plan; a Cancel during "Updating 3D points…", or a
 * failed write, then leaves the folder's calibration-rebased.toml (the file
 * `pickCalibrationFile` prefers) at 0 bytes. The status used to say only "the
 * calibration was not written". It must say the file is now empty and how to
 * get it back. A file that still holds its bytes gets no such note.
 *
 * Drives the real `runSetCalibration` (ui/origin-rebase.js) and the real
 * `planOriginRebase`; its UI neighbours are stubbed through an in-thread
 * module hook. The picker models Chrome's truncate-on-accept.
 *
 * Run: node tests/test-rebase-cancel-reports-emptied-file.mjs
 */
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const STUBS = {
    '/ui/app-state.js': `export const state = { session: null, sessions: [], isDirty: false, slpFileHandle: null, currentFrame: 0, triangulationResults: null };
export const viewport3d = null;`,
    '/import-export/save-load.js': `export function setStatus(m, l) { globalThis.__T.status.push([m, l]); }
export function markDirty() {}
export async function quickSave() {}`,
    '/import-export/file-io.js': `export function exportCalibrationTOML(cams) {
  return cams.map(c => '[cam]\\nname = "' + c.name + '"\\ntranslation = ' + JSON.stringify(Array.from(c.tvec)) + '\\n').join('\\n');
}
export function downloadTOML() { throw new Error('download not expected'); }
export function downloadText() { throw new Error('download not expected'); }`,
    '/ui/origin-definition.js': `export const originState = { frame: null };
export function renderOriginResult() {}`,
    '/ui/plane-definition.js': `export function planeModel() { return null; }
export function syncPlanes3D() {} export function refreshPlanePanel() {}`,
    '/ui/rendering.js': `export function drawAllOverlays() {}`,
    '/pose/initialization.js': `export function update3DViewport() {}`,
    '/ui/progress-delta.js': `export function noteProgress() {}`,
};
registerHooks({
    load(url, context, next) {
        for (const k in STUBS) if (url.endsWith(k)) return { format: 'module', source: STUBS[k], shortCircuit: true };
        return next(url, context);
    },
});

const watchdog = setTimeout(() => { console.error('FAIL timed out: runSetCalibration never settled'); process.exit(1); }, 30000);
watchdog.unref();

// ---- a minimal DOM, enough for the progress modal (Esc = its Cancel) ----
function el() {
    return {
        style: {}, dataset: {}, classList: { add() {} }, children: [], parentNode: null,
        appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
        remove() { this.parentNode = null; },
        addEventListener() {}, setAttribute() {},
        querySelector() { return el(); },
        set innerHTML(v) {}, textContent: '',
    };
}
const keyListeners = new Set();
globalThis.__T = { status: [] };
globalThis.document = {
    body: el(), createElement: el, getElementById: () => null,
    addEventListener(t, fn) { if (t === 'keydown') keyListeners.add(fn); },
    removeEventListener(t, fn) { keyListeners.delete(fn); },
};
globalThis.window = globalThis;
function pressEsc() {
    for (const fn of [...keyListeners]) fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
}

// ---- an in-memory disk and Chrome's save picker ----
const disk = {};
let failWrite = false;
function handleFor(p) {
    return {
        kind: 'file', name: path.basename(p),
        async getFile() { return { size: (disk[p] || '').length }; },
        async createWritable() {
            let buf = '';
            return {
                async write(s) { if (failWrite) throw new Error('disk full'); buf += s; },
                async close() { disk[p] = buf; }, async abort() {},
            };
        },
    };
}
let pickPath = null;
globalThis.showSaveFilePicker = async function () {
    disk[pickPath] = '';            // Chrome: create-and-truncate on accept
    return handleFor(pickPath);
};

const appState = await import(pathToFileURL(path.join(ROOT, 'ui/app-state.js')).href);
const originDef = await import(pathToFileURL(path.join(ROOT, 'ui/origin-definition.js')).href);
const { runSetCalibration } = await import(pathToFileURL(path.join(ROOT, 'ui/origin-rebase.js')).href);
const { Camera, InstanceGroup, makePoints3d, setPoint3d } = await import(pathToFileURL(path.join(ROOT, 'pose/pose-data.js')).href);
const { buildOriginFrame } = await import(pathToFileURL(path.join(ROOT, 'pose/origin-frame.js')).href);

const K = [[1000, 0, 640], [0, 1000, 512], [0, 0, 1]];
function project(name) {
    // Enough groups that planning yields, so Cancel is live.
    const ig = new Map();
    for (let f = 0; f < 5000; f++) {
        const g = new InstanceGroup(f, 0);
        g.points3d = makePoints3d(1); setPoint3d(g.points3d, 0, [f, 1, 2]);
        ig.set(f, [g]);
    }
    return {
        name, instanceGroups: ig, frameGroups: new Map(),
        cameras: ['top', 'side'].map((c, i) => new Camera(c, K, [0, 0, 0, 0, 0], [0, 0.1 * i, 0], [i, 0, 500], [1280, 1024])),
    };
}
function lastStatus() { return (globalThis.__T.status[globalThis.__T.status.length - 1] || [''])[0]; }

let failed = 0;
function check(cond, msg) { if (!cond) { failed++; console.error('  FAIL ' + msg); } else console.log('  ok ' + msg); }

// §1 Cancel while planning, over an existing calibration-rebased.toml.
const file = '/rigA/calibration-rebased.toml';
disk[file] = '[cam]\nname = "top"\n';
const A = project('A');
appState.state.session = A; appState.state.sessions = [A];
originDef.originState.frame = buildOriginFrame([1, 2, 3], [0, 0, 1]);
pickPath = file;
let run = runSetCalibration([A]);
setTimeout(pressEsc, 0);
check(await run === null, '§1 the run was cancelled');
let st = lastStatus();
check(disk[file] === '', '§1 (the picker emptied the chosen file, as Chrome does)');
check(/not written/.test(st) && /calibration-rebased\.toml is now empty/.test(st),
    '§1 the cancel status says the chosen file is now empty: ' + JSON.stringify(st));
check(/Export New Calibration/.test(st) && /backup/.test(st), '§1 and how to get it back');

// §2 A failed write leaves the file empty too, and says so.
const B = project('B');
appState.state.session = B; appState.state.sessions = [B];
pickPath = '/rigB/calibration-rebased.toml';
disk[pickPath] = 'old calibration';
failWrite = true;
check(await runSetCalibration([B]) === null, '§2 the failed write commits nothing');
failWrite = false;
st = lastStatus();
check(/Could not write the calibration/.test(st) && /calibration-rebased\.toml is now empty/.test(st),
    '§2 the failed-write status says the chosen file is now empty: ' + JSON.stringify(st));

// §3 A file that still holds its bytes (the remembered handle of a finished
// run, not emptied by a picker) gets no such note.
const C = project('C');
appState.state.session = C; appState.state.sessions = [C];
pickPath = '/rigC/calibration-rebased.toml';
await runSetCalibration([C]);
const written = disk[pickPath];
check(written && written.includes('top'), '§3 a first run writes the file');
originDef.originState.frame = buildOriginFrame([4, 5, 6], [0, 1, 0]);
run = runSetCalibration([C]);
setTimeout(pressEsc, 0);
check(await run === null, '§3 a second run is cancelled');
st = lastStatus();
check(disk[pickPath] === written, '§3 the file keeps its bytes');
check(/not written/.test(st) && !/empty/.test(st), '§3 and the status does not call it empty: ' + JSON.stringify(st));

if (failed) { console.error(failed + ' check(s) failed'); process.exit(1); }
console.log('all passed');
process.exit(0);
