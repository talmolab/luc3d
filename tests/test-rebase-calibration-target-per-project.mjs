/**
 * Set as New Calibration on a second project, opened in the same tab, must not
 * write into the first project's re-based calibration file.
 *
 * Open project A, Set as New Calibration (the picker gives
 * A/calibration-rebased.toml). Then open project B in the same tab, define an
 * origin and Set as New Calibration again. B must be asked where its file goes;
 * A's calibration-rebased.toml (the file `pickCalibrationFile` prefers when A
 * is reopened) must keep A's cameras.
 *
 * Drives the real `runSetCalibration` (ui/origin-rebase.js) and the real
 * `planOriginRebase` / `rebaseExtrinsics` / `Camera`; only its UI neighbours
 * are stubbed through a module-loader hook. A fake `showSaveFilePicker` hands
 * out FileSystemFileHandle-shaped objects over an in-memory disk.
 *
 * Run: node tests/test-rebase-calibration-target-per-project.mjs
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
// In-thread hooks (no loader thread to keep the process alive), as
// test-image-model-revision.mjs does.
registerHooks({
    load(url, context, next) {
        for (const k in STUBS) if (url.endsWith(k)) return { format: 'module', source: STUBS[k], shortCircuit: true };
        return next(url, context);
    },
});

// Fail loudly rather than hang the runner if a re-base never settles.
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

// ---- the file system: a folder per project, a picker that records calls ----
const disk = {};
let pickerCalls = 0;
let nextPickPath = null;
function handleFor(p) {
    return {
        name: path.basename(p), path: p,
        async createWritable() {
            let buf = '';
            return { async write(s) { buf += s; }, async close() { disk[p] = buf; } };
        },
    };
}
globalThis.showSaveFilePicker = async function () {
    pickerCalls++;
    return handleFor(nextPickPath);
};

const appState = await import(pathToFileURL(path.join(ROOT, 'ui/app-state.js')).href);
const originDef = await import(pathToFileURL(path.join(ROOT, 'ui/origin-definition.js')).href);
const { runSetCalibration } = await import(pathToFileURL(path.join(ROOT, 'ui/origin-rebase.js')).href);
const { Camera } = await import(pathToFileURL(path.join(ROOT, 'pose/pose-data.js')).href);
const { buildOriginFrame } = await import(pathToFileURL(path.join(ROOT, 'pose/origin-frame.js')).href);

const K = [[1000, 0, 640], [0, 1000, 512], [0, 0, 1]];
function session(name, camNames, tz) {
    return {
        name, instanceGroups: new Map(), frameGroups: new Map(),
        cameras: camNames.map((c, i) => new Camera(c, K, [0, 0, 0, 0, 0], [0, 0.1 * i, 0], [i, 0, tz], [1280, 1024])),
    };
}

let failed = 0;
function check(cond, msg) { if (!cond) { failed++; console.error('  FAIL ' + msg); } else console.log('  ok ' + msg); }

// ---- project A ----
const A = session('projA', ['A_left', 'A_right'], 500);
appState.state.session = A; appState.state.sessions = [A];
originDef.originState.frame = buildOriginFrame([1, 2, 3], [0, 0, 1]);
nextPickPath = '/rigA/calibration-rebased.toml';
await runSetCalibration([A]);
check(disk['/rigA/calibration-rebased.toml'] && disk['/rigA/calibration-rebased.toml'].includes('A_left'),
    'project A wrote its re-based calibration into its own folder');
const aFile = disk['/rigA/calibration-rebased.toml'];

// ---- File ▸ Open project B in the same tab ----
const B = session('projB', ['B_top', 'B_side', 'B_front'], 900);
appState.state.session = B; appState.state.sessions = [B];
originDef.originState.frame = buildOriginFrame([-4, 7, 1], [0, 1, 0]);
nextPickPath = '/rigB/calibration-rebased.toml';
await runSetCalibration([B]);

check(disk['/rigA/calibration-rebased.toml'] === aFile,
    'C5/C6: project A\'s calibration-rebased.toml must not be overwritten by project B\'s Set as New Calibration ' +
    '(it now holds: ' + JSON.stringify((disk['/rigA/calibration-rebased.toml'] || '').match(/name = "[^"]+"/g)) + ')');
check(pickerCalls === 2,
    'a new project gets asked where its re-based calibration goes (picker calls: ' + pickerCalls + ')');
check(!!disk['/rigB/calibration-rebased.toml'],
    'project B\'s re-based calibration exists somewhere the user chose for B');
console.log('  last status: ' + JSON.stringify(globalThis.__T.status[globalThis.__T.status.length - 1]));

if (failed) { console.error(failed + ' check(s) failed'); process.exit(1); }
console.log('all passed');
process.exit(0);
