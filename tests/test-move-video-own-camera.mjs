/**
 * test-move-video-own-camera.mjs — a view moved to another session gives that
 * session its OWN camera, so Set as New Calibration on one session never moves
 * the other's.
 *
 * REGRESSION: `moveVideosToSession` (ui/sessions-panes.js) handed a calibrated
 * view's `Camera` object itself to a destination session that had no camera of
 * that name (e.g. an empty session made in the Sessions panel to split a
 * recording), and the origin session kept it too. Set as New Calibration on the
 * origin with the destination unchecked then re-based the shared camera
 * (`setExtrinsics`, pose/origin-rebase.js), so the session the dialog promised
 * keeps its extrinsics had one camera in the new frame and the rest in the old:
 * its 3D reprojected ~100 px off in that view, and its next save wrote a
 * calibration in two frames.
 *
 * This drives the REAL `showMoveVideoModal` → `moveVideosToSession` (its modal
 * clicked through a stand-in DOM) and the REAL `runSetCalibration`; only the
 * UI modules around them are stubbed.
 *
 * Run:  node tests/test-move-video-own-camera.mjs
 */
import { register } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (p) => import(pathToFileURL(path.join(ROOT, p)).href);

const noop = (names) => names.map(n => `export function ${n}() {}`).join('\n');
const STUBS = {
    '/__stub/dockview.js': `export class DockviewComponent {} export const themeDark = {};`,
    '/ui/app-state.js': `export const state = { session: null, sessions: [], views: [], videoFiles: [],
  isDirty: false, slpFileHandle: null, currentFrame: 0, triangulationResults: null, activeSessionIdx: 0 };
export let videoController = null, interactionManager = null, viewport3d = null, timeline = null;
export const paneManager = { clearAll() {}, addAllViewsAsGrid() {} };
export function setVideoController() {} export function setPaneManager() {}`,
    '/import-export/save-load.js': `export function setStatus(m, l) { (globalThis.__status ||= []).push([m, l]); }
${noop(['showLoading', 'hideLoading', 'markDirty'])}
export async function quickSave() {}`,
    '/import-export/file-io.js': `export function exportCalibrationTOML(cams) { return cams.map(c => c.name).join('\\n'); }
export function downloadTOML() { throw new Error('download not expected'); }
export function downloadText() { throw new Error('download not expected'); }`,
    '/ui/page-title.js': noop(['setPageProject']),
    '/pose/lazy-residency.js': `${noop(['releaseFrameMembers2d', 'dropGroupDerivedReprojections'])}
export function hydrateFrameMembers2d() { return 0; }`,
    '/pose/triangulation.js': `${noop(['triangulateAndReproject', 'getInstanceGroupsForFrame',
        'resolveTriangulationMethod', 'triangulationSettingsKey'])}
export function sessionHasCalibration() { return false; }`,
    '/loading/session-loader.js': `export const cellResizeObserver = null;
${noop(['createViewForVideoFile', 'rebuildVideoController', 'fitCanvasesToCells', 'updateTotalFrames'])}`,
    '/loading/video.js': `export class OnDemandVideoDecoder {} export const ZOOM_PRESET_PERCENTS = [];
${noop(['zoomRatioLabel', 'closeEmbeddedFrames'])}`,
    '/import-export/kept-suggestions.js': noop(['moveKeptSuggestions']),
    '/import-export/outside-frames.js': noop(['moveKeptCameraPoses']),
    '/ui/rendering.js': noop(['drawAllOverlays', 'setReprojErrorVisible']),
    '/ui/ui-wiring.js': noop(['setSoloView']),
    '/ui/frame-readout.js': noop(['clearReadout', 'refreshReadoutTotals']),
    '/ui/info-panel.js': noop(['updateInfoPanel', 'populateTimelineVisibility']),
    '/ui/id-switch-modal.js': noop(['refreshIdSwitchPanel']),
    '/ui/outline-flags-panel.js': noop(['refreshOutlinePanel']),
    '/ui/suggestions-panel.js': noop(['refreshSuggestionsPanel']),
    '/ui/toolbar-menu-keys.js': noop(['wireMenuReturn']),
    '/pose/initialization.js': noop(['setup3DViewport', 'update3DViewport']),
    '/ui/loading-progress-modal.js': `export function getLoadingProgressModal() { return null; }`,
    '/ui/origin-definition.js': `export const originState = { frame: null };
export function renderOriginResult() {}`,
    '/ui/plane-definition.js': `export function planeModel() { return null; }
${noop(['syncPlanes3D', 'refreshPlanePanel', 'refreshPlanePanelIfStale'])}`,
    '/ui/progress-delta.js': noop(['noteProgress']),
};
const HOOK = `const STUBS = ${JSON.stringify(STUBS)};
export async function resolve(spec, context, next) {
  if (spec.startsWith('https://cdn.jsdelivr.net/npm/dockview-core'))
    return { url: 'file:///__stub/dockview.js', shortCircuit: true };
  return next(spec, context);
}
export async function load(url, context, next) {
  for (const k in STUBS) if (url.endsWith(k)) return { format: 'module', source: STUBS[k], shortCircuit: true };
  return next(url, context);
}`;
register('data:text/javascript,' + encodeURIComponent(HOOK));

// ---- a stand-in DOM that absorbs whatever the modal and strips do ----
const made = [];
function fakeEl() {
    const store = { listeners: {} };
    const target = function () {};
    const p = new Proxy(target, {
        get(t, k) {
            if (k === Symbol.toPrimitive) return () => '';
            if (k === 'addEventListener') return (type, fn) => { (store.listeners[type] ||= []).push(fn); };
            if (k === '__listeners') return store.listeners;
            if (k === 'then') return undefined;
            if (k in store) return store[k];
            return fakeEl();
        },
        set(t, k, v) { store[k] = v; return true; },
        apply() { return fakeEl(); },
    });
    made.push(p);
    return p;
}
globalThis.document = {
    body: fakeEl(),
    createElement: () => fakeEl(), createTextNode: () => fakeEl(),
    getElementById: () => fakeEl(), querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
};
globalThis.window = globalThis;
globalThis.requestAnimationFrame = () => 0;
globalThis.showSaveFilePicker = async () => ({
    name: 'calibration-rebased.toml',
    async createWritable() { return { async write() {}, async close() {} }; },
});

const { state } = await imp('ui/app-state.js');
const { originState } = await imp('ui/origin-definition.js');
const { Session, Skeleton, Camera } = await imp('pose/pose-data.js');
const { buildOriginFrame } = await imp('pose/origin-frame.js');
const { showMoveVideoModal } = await imp('ui/sessions-panes.js');
const { runSetCalibration } = await imp('ui/origin-rebase.js');

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg); }
};

const K = [[1000, 0, 640], [0, 1000, 512], [0, 0, 1]];
const cam = (name, i) => new Camera(name, K, [0, 0, 0, 0, 0], [0.05 * i, 0.1 * i, 0], [10 * i, 0, 500], [1280, 1024]);
const skel = new Skeleton('sk', ['a', 'b'], [[0, 1]]);

console.log('\n§1 a calibrated view moved into an empty session gets its own camera');
// day1 is calibrated with three cameras; day2 is a new, empty session.
const day1 = new Session([cam('left', 0), cam('right', 1), cam('top', 2)], skel, [], 'day1');
const day2 = new Session([], skel, [], 'day2');
day1.videoFileIndices = [0, 1, 2];
day2.videoFileIndices = [];
state.videoFiles = ['left', 'right', 'top'].map(n => ({ name: n, assignedCamera: n, sessionIdx: 0 }));
state.views = ['left', 'right', 'top'].map(n => ({ name: n }));
state.sessions = [day1, day2];
state.session = day1;

const moving = showMoveVideoModal(['top'], 0, 1);
const cont = made.find(e => e.textContent === 'Continue');
check(!!cont, 'the Move Videos modal has a Continue button');
cont.__listeners.click.forEach(fn => fn());
await moving;

const srcTop = day1.cameras.find(c => c.name === 'top');
const dstTop = day2.cameras.find(c => c.name === 'top');
check(!!srcTop && !!dstTop, 'both sessions have a "top" camera after the move (the origin is calibrated, so it keeps its own)');
check(srcTop !== dstTop, 'they are two Camera objects, not one shared by both sessions');
check(dstTop instanceof Camera, 'the destination\'s is a real Camera');
check(JSON.stringify([dstTop.matrix, dstTop.dist, dstTop.rvec, dstTop.tvec, dstTop.size])
    === JSON.stringify([srcTop.matrix, srcTop.dist, srcTop.rvec, srcTop.tvec, srcTop.size]),
    'with the same calibration');
check(dstTop.matrix !== srcTop.matrix && dstTop.matrix[0] !== srcTop.matrix[0] && dstTop.dist !== srcTop.dist
    && dstTop.rvec !== srcTop.rvec && dstTop.tvec !== srcTop.tvec && dstTop.size !== srcTop.size,
    'and no array of it is shared either');

console.log('\n§2 Set as New Calibration with the destination deselected leaves its camera alone');
const P = [12, -30, 40];
const before = { px: dstTop.project(P), rvec: JSON.stringify(dstTop.rvec), tvec: JSON.stringify(dstTop.tvec) };
const srcBefore = JSON.stringify(srcTop.tvec);
originState.frame = buildOriginFrame([50, -20, 10], [0.2, 0.1, 0.97]);
const tally = await runSetCalibration([day1]);     // day2's checkbox unchecked
check(!!tally, 'Set as New Calibration ran on day1');
check(JSON.stringify(srcTop.tvec) !== srcBefore, 'day1\'s "top" camera was re-based (the action did run)');
const px = dstTop.project(P);
const moved = Math.hypot(px[0] - before.px[0], px[1] - before.px[1]);
check(moved === 0 && JSON.stringify(dstTop.rvec) === before.rvec && JSON.stringify(dstTop.tvec) === before.tvec,
    `day2 keeps its "top" camera's extrinsics, so its 3D reprojects where it did (moved ${moved.toFixed(2)} px)`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
