/**
 * test-rename-camera-settings.mjs — `Session.renameCameraInAllData` takes along everything
 * a project keeps by camera name besides its poses: brightness, contrast, rotation, hidden
 * rows, placed planes, outline flags and corrections, and what the checks noted.
 *
 * A session renamed must write the same `metadata.lucid` as one that had the new names
 * from the start. Section 1 also fails when a key is added to that metadata and nobody
 * says whether it is kept by camera name: one that is belongs in `_renameCameraSettings`.
 *
 * Run: node tests/test-rename-camera-settings.mjs
 */
import { Session, Camera, Skeleton } from '../pose/pose-data.js';
import { VISIBILITY_METADATA_KEYS, writeVisibilityMetadata, readVisibilityMetadata } from '../import-export/visibility-metadata.js';
import { OUTLINE_FLAGS_METADATA_KEYS, writeOutlineFlagsMetadata } from '../import-export/outline-flags-metadata.js';
import { PLANE_METADATA_KEYS, writePlaneMetadata, resetPlaneState } from '../import-export/plane-metadata.js';
import { SMOOTHING_METADATA_KEYS } from '../import-export/smoothing-metadata.js';
import { planeState } from '../ui/plane-state.js';
import { getSessionRotation, getSessionBrightness, getSessionContrast } from '../ui/video-filters.js';
import { isCameraVisible } from '../ui/timeline-visibility.js';
import { addOutlineFlag, outlineFlagsAt } from '../pose/outline-flags.js';
import { beginOutlineEdit, outlineEditAt } from '../pose/outline-edits.js';

let passed = 0, failed = 0;
const check = (cond, msg, got) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg + (got === undefined ? '' : ' — got ' + JSON.stringify(got))); }
};
const same = (got, want, msg) => check(JSON.stringify(got) === JSON.stringify(want), msg, got);

// Kept per project, per track or per identity: a camera's name is not in them.
const NOT_BY_CAMERA = ['hiddenTracks', 'hiddenIdentities', 'numAnimals', 'tailMarkedIdentity', 'identityMarks', 'imageModel',
    'planeNodes', 'planes', 'meshObjects', 'planeOrigin', ...SMOOTHING_METADATA_KEYS];

const camera = n => new Camera(n, [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [96, 64]);
/** A session whose cameras a and b each have a value of every setting kept by camera name. */
function session(a, b) {
    const s = new Session([a, b].map(camera), new Skeleton('mouse', ['nose'], []), ['t'], 'S');
    readVisibilityMetadata(s, {
        videoBrightness: { [a]: 150, [b]: 80 }, videoContrast: { [a]: 20, [b]: -10 }, videoRotation: { [a]: 90, [b]: -45 },
        hiddenCameras: [a], dataFileChoices: { [a]: 'dirA/poses.slp', [b]: null },
        idSwitchReview: { v: 1, reviewed: [], checks: { image: { encounters: 1, sampleHz: 5, step: 2, fps: 50, imageHz: 2, crops: 9,
            points: [[10, 'id_0', 'id_1', 1.5, '', -1, 0, -1, -1]], cameras: [a, b] } } },
    });
    for (const [cam, frame] of [[a, 3], [b, 3], [a, 7]]) {
        addOutlineFlag(s, { frame, camera: cam, animal: 'id_0', reason: 'tail', at: '2027-01-01T00:00:00Z' });
        const edit = beginOutlineEdit(s, frame, cam, 4, 2, Uint8Array.from([0, 1, 1, 0, 0, 0, cam === a ? 1 : 0, 0]), [{ name: 'id_0' }]);
        edit.at = '2027-01-01T00:00:00Z';
    }
    resetPlaneState();
    const model = planeState.model, floor = model.createPlane('floor');
    ['n0', 'n1', 'n2'].forEach(n => model.createNodeInPlane(n, floor));
    model.attachPlacements(s.planePlacements = new Map());
    model.placePlane(floor, a, 48, 32, 96, 64);
    model.placePlane(floor, b, 20, 30, 96, 64);
    return s;
}
/** What a save writes of it, in an order of its own. */
const saved = s => {
    const lucid = writePlaneMetadata(writeOutlineFlagsMetadata(writeVisibilityMetadata({}, s) || {}, s) || {}, s);
    const byCamera = (x, y) => (x.view || x.camera || '').localeCompare(y.view || y.camera || '') || (x.frame || 0) - (y.frame || 0);
    for (const list of [lucid.planePlacements, lucid.outlineFlags && lucid.outlineFlags.flags, lucid.outlineEdits && lucid.outlineEdits.edits]) if (list) list.sort(byCamera);
    return JSON.parse(JSON.stringify(lucid));
};
const ordered = v => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, ordered(v[k])])) : v);

console.log('\n1. Renamed, a session writes what one with the new name from the start writes');
{
    const before = saved(session('rigA', 'rigB'));
    const all = [...VISIBILITY_METADATA_KEYS, ...OUTLINE_FLAGS_METADATA_KEYS, ...PLANE_METADATA_KEYS, ...SMOOTHING_METADATA_KEYS];
    const unsaid = all.filter(k => !NOT_BY_CAMERA.includes(k) && !(k in before));
    same(unsaid, [], 'every saved key is set in this test, or listed as not kept by camera name');
    const s = session('rigA', 'rigB');
    s.renameCameraInAllData('rigA', 'top');
    const after = saved(s), want = saved(session('top', 'rigB'));
    for (const key of Object.keys(want)) same(ordered(after[key]), ordered(want[key]), key);
    check(!JSON.stringify(after).includes('rigA'), 'the old name is nowhere in it');
}

console.log('\n2. And the app finds each under the new name');
{
    const s = session('rigA', 'rigB');
    s.outOfStep = [{ name: 'rigA', kind: 'fewer', frames: 5 }, { name: 'rigB', kind: 'more', frames: 2 }];
    const edit = outlineEditAt(s, 3, 'rigA');
    s.renameCameraInAllData('rigA', 'top');
    same(['top', 'rigB', 'rigA'].map(c => [getSessionRotation(s, c), getSessionBrightness(s, c), getSessionContrast(s, c), isCameraVisible(s, c)]),
        [[90, 150, 20, false], [-45, 80, -10, true], [0, 100, 0, true]], 'its picture and its hidden rows; the other camera keeps its own');
    check(outlineEditAt(s, 3, 'top') === edit && edit.camera === 'top' && !outlineEditAt(s, 3, 'rigA'), 'the corrected outline');
    same([outlineFlagsAt(s, 7, 'top').length, outlineFlagsAt(s, 7, 'rigA').length, outlineFlagsAt(s, 3, 'rigB').length], [1, 0, 1], 'the flags');
    const model = planeState.model;
    same([model.placedViews(model.planes[0]).sort(), model.getInstance('top').viewName, model.getInstance('rigA')], [['rigB', 'top'], 'top', null], 'the placed plane, in the model the app edits');
    same(s.outOfStep.map(v => v.name), ['top', 'rigB'], 'the view named as out of step');
}

console.log('\n3. Where the new name already has a value');
{
    const s = session('rigA', 'top');
    s.renameCameraInAllData('rigA', 'top');
    same([getSessionRotation(s, 'top'), getSessionBrightness(s, 'top')], [90, 150], 'the renamed camera keeps its own, as its picture on screen does');
    const t = session('rigA', 'top');
    delete t.videoRotation.rigA;
    t.renameCameraInAllData('rigA', 'top');
    same([getSessionRotation(t, 'top'), getSessionBrightness(t, 'top')], [-45, 150], 'one it has no value for leaves the other alone');
    const bare = new Session([camera('rigA')], new Skeleton('mouse', ['nose'], []), ['t'], 'S');
    bare.renameCameraInAllData('rigA', 'top');
    same(saved(bare), saved(new Session([camera('top')], new Skeleton('mouse', ['nose'], []), ['t'], 'S')), 'a session with no settings still writes none');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
