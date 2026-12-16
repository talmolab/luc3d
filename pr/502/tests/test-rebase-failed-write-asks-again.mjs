/**
 * Set as New Calibration must be able to succeed again after a write to the
 * remembered file failed.
 *
 * The first run asks where to write (say ~/Downloads/calibration-rebased.toml)
 * and remembers that handle for the session. The user then moves the file
 * into the session folder, where it takes effect. On the next run
 * `createWritable` on the remembered handle throws NotFoundError; the run
 * aborts with no points changed. The handle used to be kept, so every retry
 * failed the same way, never asking again, until a page reload. A failed write
 * must forget the handle, say the next run asks again, and the next run must
 * open the picker and write where the user points.
 *
 * Drives the real `runSetCalibration` (ui/origin-rebase.js) and the real
 * `planOriginRebase`; its UI neighbours are stubbed through an in-thread
 * module hook. The picker hands out FileSystemFileHandle-shaped objects.
 *
 * Run: node tests/test-rebase-failed-write-asks-again.mjs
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

// ---- a minimal DOM, enough for the progress modal ----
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
globalThis.__T = { status: [] };
globalThis.document = {
    body: el(), createElement: el, getElementById: () => null,
    addEventListener() {}, removeEventListener() {},
};
globalThis.window = globalThis;

// ---- an in-memory disk where a file can be moved away ----
const disk = {};
const gone = new Set();
let pickerCalls = 0;
let pickPath = null;
function handleFor(p) {
    return {
        kind: 'file', name: path.basename(p),
        async getFile() {
            if (gone.has(p)) { const e = new Error('not found'); e.name = 'NotFoundError'; throw e; }
            return { size: (disk[p] || '').length };
        },
        async createWritable() {
            if (gone.has(p)) {
                const e = new Error('A requested file or directory could not be found at the time an operation was processed.');
                e.name = 'NotFoundError';
                throw e;
            }
            let buf = '';
            return { async write(s) { buf += s; }, async close() { disk[p] = buf; }, async abort() {} };
        },
    };
}
globalThis.showSaveFilePicker = async function () {
    pickerCalls++;
    disk[pickPath] = '';            // Chrome: create-and-truncate on accept
    return handleFor(pickPath);
};

const appState = await import(pathToFileURL(path.join(ROOT, 'ui/app-state.js')).href);
const originDef = await import(pathToFileURL(path.join(ROOT, 'ui/origin-definition.js')).href);
const { runSetCalibration } = await import(pathToFileURL(path.join(ROOT, 'ui/origin-rebase.js')).href);
const { Camera } = await import(pathToFileURL(path.join(ROOT, 'pose/pose-data.js')).href);
const { buildOriginFrame } = await import(pathToFileURL(path.join(ROOT, 'pose/origin-frame.js')).href);

const K = [[1000, 0, 640], [0, 1000, 512], [0, 0, 1]];
const S = {
    name: 'rig', instanceGroups: new Map(), frameGroups: new Map(),
    cameras: ['left', 'right'].map((c, i) => new Camera(c, K, [0, 0, 0, 0, 0], [0, 0.1 * i, 0], [i, 0, 500], [1280, 1024])),
};
appState.state.session = S; appState.state.sessions = [S];
function lastStatus() { return (globalThis.__T.status[globalThis.__T.status.length - 1] || [''])[0]; }

let failed = 0;
function check(cond, msg) { if (!cond) { failed++; console.error('  FAIL ' + msg); } else console.log('  ok ' + msg); }

// §1 The first run asks and writes.
const first = '/Downloads/calibration-rebased.toml';
originDef.originState.frame = buildOriginFrame([1, 2, 3], [0, 0, 1]);
pickPath = first;
check(!!await runSetCalibration([S]) && !!disk[first] && pickerCalls === 1, '§1 the first run asks once and writes its file');

// §2 The user moves the file away; the next run's write to the remembered handle fails.
gone.add(first);
originDef.originState.frame = buildOriginFrame([-4, 7, 1], [0, 1, 0]);
pickPath = '/rig/calibration-rebased.toml';
check(await runSetCalibration([S]) === null, '§2 the write to the moved file fails and commits nothing');
check(pickerCalls === 1, '§2 (that run used the remembered handle, no picker)');
let st = lastStatus();
check(/Could not write the calibration/.test(st) && /no points were changed/.test(st),
    '§2 the status says the write failed: ' + JSON.stringify(st));
check(/next Set as New Calibration asks where to write it/.test(st), '§2 and that the next run asks again');

// §3 The retry opens the picker and writes where the user points.
const res = await runSetCalibration([S]);
check(pickerCalls === 2, '§3 the retry opens the save picker (picker calls: ' + pickerCalls + ')');
check(!!res && !!disk['/rig/calibration-rebased.toml'] && disk['/rig/calibration-rebased.toml'].includes('left'),
    '§3 and writes the re-based calibration there: ' + JSON.stringify(lastStatus()));

// §4 The new handle is remembered again: a further run does not ask.
originDef.originState.frame = buildOriginFrame([2, 0, 0], [0, 0, 1]);
check(!!await runSetCalibration([S]) && pickerCalls === 2, '§4 a successful pick is remembered for the session again');

if (failed) { console.error(failed + ' check(s) failed'); process.exit(1); }
console.log('all passed');
process.exit(0);
