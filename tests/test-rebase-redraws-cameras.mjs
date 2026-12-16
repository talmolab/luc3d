/**
 * Set as New Calibration must redraw the 3D viewport's cameras at their NEW
 * extrinsics.
 *
 * The re-base moves the 3D points, the plane nodes and the cameras together,
 * so that no pixel moves. `finishRebase` rebuilt the skeletons and planes but
 * never the camera pyramids, which are meshes built from the old extrinsics:
 * the drawn cameras sat off the re-based points until a session switch or a
 * reload. This test hands the viewport stub's `addCameraPyramids` a snapshot
 * of each camera's pose (world position -Rᵀt and rotation) at the moment it
 * draws, and checks that the last drawing matches the re-based
 * `session.cameras`, not the cameras from before the re-base.
 *
 * Drives the real `runSetCalibration` / `finishRebase` (ui/origin-rebase.js)
 * and the real `planOriginRebase` / `applyOriginRebase`; its UI neighbours and
 * the WebGL viewport are stubbed through an in-thread module hook.
 *
 * Run: node tests/test-rebase-redraws-cameras.mjs
 */
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const STUBS = {
    '/ui/app-state.js': `export const state = { session: null, sessions: [], isDirty: false, slpFileHandle: null, currentFrame: 0, triangulationResults: null };
export const viewport3d = {
  cameras: [], drawn: null, draws: 0,
  setOriginFrame() {}, fitToScene() {},
  addCameraPyramids() {
    this.draws++;
    this.drawn = this.cameras.map(c => {
      const R = c.rotationMatrix, t = c.tvec;
      const pos = [0, 1, 2].map(j => -(R[0][j] * t[0] + R[1][j] * t[1] + R[2][j] * t[2]));
      return { name: c.name, pos, R: R.map(r => Array.from(r)) };
    });
  },
};`,
    '/import-export/save-load.js': `export function setStatus(m, l) { globalThis.__T.status.push([m, l]); }
export function markDirty() {}
export async function quickSave() {}`,
    '/import-export/file-io.js': `export function exportCalibrationTOML(cams) { return cams.map(c => c.name).join('\\n'); }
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

let written = '';
globalThis.showSaveFilePicker = async function () {
    return {
        kind: 'file', name: 'calibration-rebased.toml',
        async getFile() { return { size: written.length }; },
        async createWritable() {
            let buf = '';
            return { async write(s) { buf += s; }, async close() { written = buf; }, async abort() {} };
        },
    };
};

const appState = await import(pathToFileURL(path.join(ROOT, 'ui/app-state.js')).href);
const originDef = await import(pathToFileURL(path.join(ROOT, 'ui/origin-definition.js')).href);
const { runSetCalibration } = await import(pathToFileURL(path.join(ROOT, 'ui/origin-rebase.js')).href);
const { Camera } = await import(pathToFileURL(path.join(ROOT, 'pose/pose-data.js')).href);
const { buildOriginFrame } = await import(pathToFileURL(path.join(ROOT, 'pose/origin-frame.js')).href);

const K = [[1000, 0, 640], [0, 1000, 512], [0, 0, 1]];
const S = {
    name: 'rig', instanceGroups: new Map(), frameGroups: new Map(),
    cameras: ['left', 'right', 'top'].map((c, i) =>
        new Camera(c, K, [0, 0, 0, 0, 0], [0.05 * i, 0.1 * i, -0.02 * i], [100 * i - 50, 20 * i, 500 + 10 * i], [1280, 1024])),
};
appState.state.session = S; appState.state.sessions = [S];
const vp = appState.viewport3d;

// The viewport draws the session's cameras as a load does.
vp.cameras = S.cameras;
vp.addCameraPyramids();
const before = vp.drawn;

let failed = 0;
function check(cond, msg) { if (!cond) { failed++; console.error('  FAIL ' + msg); } else console.log('  ok ' + msg); }
function maxDiff(a, b) {
    let worst = 0;
    for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i]);
        if (!(d <= worst)) worst = d;   // NaN-safe: NaN becomes the worst
    }
    return worst;
}
function poseOf(c) { return vp.drawn.find(d => d.name === c.name); }

originDef.originState.frame = buildOriginFrame([40, -30, 120], [0.2, 0.3, 1]);
const tally = await runSetCalibration([S]);
check(!!tally && tally.cameras === S.cameras.length, '§1 the re-base commits and re-bases every camera');

// The truth: the re-based cameras' own poses, computed the same way.
const truth = S.cameras.map(c => {
    const R = c.rotationMatrix, t = c.tvec;
    return { name: c.name, pos: [0, 1, 2].map(j => -(R[0][j] * t[0] + R[1][j] * t[1] + R[2][j] * t[2])), R };
});
// Guard the fixture: the re-base must actually move the cameras, or the test proves nothing.
check(truth.every((t, i) => !(maxDiff(t.pos, before[i].pos) <= 1)),
    '§1 (fixture) the re-base moves every camera by more than 1 unit');

check(vp.draws >= 2, '§2 the viewport redrew its cameras after the re-base (draws: ' + vp.draws + ')');
check(vp.cameras === S.cameras, '§2 the viewport draws the active session\'s cameras');
for (const t of truth) {
    const d = poseOf(t);
    const posErr = d ? maxDiff(d.pos, t.pos) : NaN;
    const rotErr = d ? maxDiff(d.R.flat(), t.R.map(r => Array.from(r)).flat()) : NaN;
    check(posErr <= 1e-9 && rotErr <= 1e-12,
        '§3 camera "' + t.name + '" is drawn at its NEW extrinsics (position off by ' + posErr + ', rotation by ' + rotErr + ')');
}

if (failed) { console.error(failed + ' check(s) failed'); process.exit(1); }
console.log('all passed');
process.exit(0);
