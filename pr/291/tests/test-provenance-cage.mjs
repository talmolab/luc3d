/**
 * test-provenance-cage.mjs — the campy cage an .slp carries in its provenance
 * (campy-label-pack's "campy-cage" entry), moved onto the session's cameras
 * now (`cageFromProvenance`, `adoptProvenanceCage`, pose/cage-mirrors.js).
 *
 * The rule is campy's `CageNow` (olinesn/campy campy/labelpack.py): from the
 * first stored camera R = R_c'ᵀ·R_c, t = R_c'ᵀ·(t_c − t_c'); every stored camera
 * must agree within 1 mm and 0.1°; then corners' = R·corners + t, up' = R·up.
 * The moves here are the ones LUC3D's Set as New Calibration makes
 * (`rebaseExtrinsics`), so the cage it reads back is the one that re-base
 * gives the cage in memory.
 *
 * §6: the same move between two sets of LUC3D cameras (`moveCageWithCameras`),
 * which File ▸ Load Calibration uses to keep a session's cage.
 *
 * ESM, so `tests/run-mjs-tests.mjs` picks it up automatically.
 */

import { cageFromProvenance, moveCageWithCameras, adoptProvenanceCage, provenanceCageNote, parseCampyCage, CAMPY_CAGE_PROVENANCE_KEY,
    CAGE_REBASE_MM, CAGE_REBASE_DEG } from '../pose/cage-mirrors.js';
import { buildOriginFrame, rebaseExtrinsics, applyOriginFrame, mulMat3Vec3, rotationAboutAxis,
    rotationMatrixToAxisAngle } from '../pose/origin-frame.js';
import { Camera } from '../pose/pose-data.js';

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg); }
};
const near3 = (a, b, tol) => !!a && !!b && [0, 1, 2].every(k => !(Math.abs(a[k] - b[k]) > tol));

const K = [[820, 0, 639.5], [0, 820, 511.5], [0, 0, 1]];

/** A camera at `eye` looking at the floor's middle, as campy's look_at. */
function lookAt(name, eye, target = [0, 0, 0], up = [0, 0, 1]) {
    const f = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
    const n = Math.hypot(...f); const fwd = f.map(v => v / n);
    let r = [fwd[1] * up[2] - fwd[2] * up[1], fwd[2] * up[0] - fwd[0] * up[2], fwd[0] * up[1] - fwd[1] * up[0]];
    const rn = Math.hypot(...r); r = r.map(v => v / rn);
    const d = [fwd[1] * r[2] - fwd[2] * r[1], fwd[2] * r[0] - fwd[0] * r[2], fwd[0] * r[1] - fwd[1] * r[0]];
    const R = [r, d, fwd];
    const t = R.map(row => -(row[0] * eye[0] + row[1] * eye[1] + row[2] * eye[2]));
    const aa = rotationMatrixToAxisAngle(R);
    return new Camera(name, K, [0, 0, 0, 0, 0], aa.axis.map(v => v * aa.angleRad), t, [1280, 1024]);
}

/** World -> camera. */
function toCamera(cam, p) {
    const R = cam.rotationMatrix, t = cam.tvec;
    return [0, 1, 2].map(i => R[i][0] * p[0] + R[i][1] * p[1] + R[i][2] * p[2] + t[i]);
}

const CAMS = [lookAt('Camera0', [0, 30, 700], [0, 0, 0], [0, 1, 0]), lookAt('Camera1', [-550, -300, 450]),
    lookAt('Camera2', [550, -300, 450])];
const CAGE = { kind: 'campy cage', version: 1, units: "the calibration's (mm)",
    corners: [[-200, -150, 0], [200, -150, 0], [200, 150, 0], [-200, 150, 0]], up: [0, 0, 1], height: 180, margin: 30,
    clicks: { top: [[1, 2], [3, 4], [5, 6], null] }, reproj_px: 0.1 };
/** campy-label-pack's entry, measured against `cams`. */
function entryOf(cams, extra) {
    return Object.assign({ format: 1, cage: JSON.parse(JSON.stringify(CAGE)),
        cameras: cams.map((c, i) => ({ name: c.name, calibrationName: ['top', 'left', 'right'][i],
            rotation: c.rvec.slice(), translation: c.tvec.slice() })),
        calibration: { file: 'calibration.toml', sha256: 'ab' }, source: { file: 'calibration.cage.json', sha256: 'cd' } }, extra);
}
const prov = (entry) => ({ 'campy-label-pack': { sample: 'x' }, [CAMPY_CAGE_PROVENANCE_KEY]: entry });

/** Set as New Calibration's camera move (`rebaseExtrinsics`), keeping each camera's name. */
function moveAll(cams, frame) {
    return cams.map(c => {
        const reb = rebaseExtrinsics(c.rotationMatrix, c.tvec, frame);
        return new Camera(c.name, c.matrix, c.dist, reb.rvec, reb.tvec, c.size);
    });
}

console.log('\n1. No entry: nothing to say');
{
    check(cageFromProvenance(null, CAMS) === null, 'no provenance');
    check(cageFromProvenance({ 'campy-label-pack': {} }, CAMS) === null, 'a provenance without "campy-cage"');
    const s = { name: 's', cameras: CAMS, fileProvenance: { other: 1 }, campyCage: { keep: true } };
    check(adoptProvenanceCage(s) === null && s.campyCage.keep === true, 'adoptProvenanceCage leaves the session as it was');
}

console.log('\n2. Unmoved cameras: the cage as stored');
{
    const got = cageFromProvenance(prov(entryOf(CAMS)), CAMS);
    const want = parseCampyCage(CAGE);
    check(got && got.cage && got.reason === null, 'read');
    check(got.cage.corners.every((p, i) => near3(p, want.corners[i], 1e-9)), 'corners as stored');
    check(near3(got.cage.up, [0, 0, 1], 1e-12) && got.cage.height === 180, 'up and height as stored');
    check(JSON.stringify(Object.keys(got.cage)) === JSON.stringify(Object.keys(want)), 'the shape parseCampyCage gives');
    const s = { name: 's', cameras: CAMS, fileProvenance: prov(entryOf(CAMS)), campyCage: null };
    const before = JSON.stringify(s.fileProvenance);
    check(adoptProvenanceCage(s).cage === s.campyCage && s.campyCage.height === 180, 'adoptProvenanceCage puts it on the session');
    check(JSON.stringify(s.fileProvenance) === before, 'and leaves the provenance as it was');
    // The session's cameras in another order, or a 3x3 rotation (anipose): the same
    const asMatrix = CAMS.map(c => new Camera(c.name, c.matrix, c.dist, c.rotationMatrix, c.tvec, c.size)).reverse();
    const m = cageFromProvenance(prov(entryOf(CAMS)), asMatrix);
    check(m.cage && m.cage.corners.every((p, i) => near3(p, want.corners[i], 1e-9)), 'cameras by name, in any order, 3x3 rotations too');
    // A Float64Array translation, as some readers give
    const typed = CAMS.map(c => new Camera(c.name, c.matrix, c.dist, Float64Array.from(c.rvec), Float64Array.from(c.tvec), c.size));
    check(cageFromProvenance(prov(entryOf(CAMS)), typed).cage, 'typed-array rvec and tvec');
}

console.log('\n3. Cameras moved rigidly (Set as New Calibration): the cage follows');
{
    // A frame far from the old one: a corner of the floor, z along a tipped axis
    const frame = buildOriginFrame([120, -40, 90], [0.3, -0.8, 0.5], [1, 0.2, 0]);
    const moved = moveAll(CAMS, frame);
    const got = cageFromProvenance(prov(entryOf(CAMS)), moved);
    check(got && got.cage, 'read (' + (got && got.reason) + ')');
    // What Set as New Calibration does to a cage in memory (pose/origin-rebase.js)
    const want = CAGE.corners.map(p => applyOriginFrame(frame, p));
    check(got.cage.corners.every((p, i) => near3(p, want[i], 1e-6)), 'corners = the re-base\'s p\' = R·p + t');
    check(near3(got.cage.up, mulMat3Vec3(frame.R, CAGE.up), 1e-9), 'up = R·up');
    check(got.cage.corners.every((p, i) => CAMS.every((c, k) => near3(toCamera(moved[k], p), toCamera(c, CAGE.corners[i]), 1e-6))),
        'each corner stays where it was in front of every camera');
    // Twice: the file's cameras moved again, the provenance still the first world's
    const frame2 = buildOriginFrame([-30, 10, 5], [0, 0, -1]);
    const twice = moveAll(moved, frame2);
    const got2 = cageFromProvenance(prov(entryOf(CAMS)), twice);
    const want2 = want.map(p => applyOriginFrame(frame2, p));
    check(got2.cage && got2.cage.corners.every((p, i) => near3(p, want2[i], 1e-6)), 'moved twice: still on the same floor');
}

console.log('\n4. Not a rigid move of the same cameras: the cage is ignored');
{
    const frame = buildOriginFrame([10, 20, 30], [0, 1, 1]);
    const moved = moveAll(CAMS, frame);
    const e = prov(entryOf(CAMS));
    // One camera shifted on its own, just past the limit and just within it
    const shifted = (mm) => moved.map((c, i) => i !== 2 ? c : new Camera(c.name, c.matrix, c.dist, c.rvec,
        [c.tvec[0] + mm, c.tvec[1], c.tvec[2]], c.size));
    const off = cageFromProvenance(e, shifted(CAGE_REBASE_MM * 1.5));
    check(off && off.cage === null && /Camera2 moved apart/.test(off.reason), 'a camera 1.5 mm off: ignored (' + (off && off.reason) + ')');
    check(cageFromProvenance(e, shifted(CAGE_REBASE_MM * 0.5)).cage, 'a camera 0.5 mm off: kept');
    // One camera turned where it stands
    const turned = (deg) => moved.map((c, i) => {
        if (i !== 1) return c;
        const C = [0, 1, 2].map(j => -(c.rotationMatrix[0][j] * c.tvec[0] + c.rotationMatrix[1][j] * c.tvec[1] + c.rotationMatrix[2][j] * c.tvec[2]));
        const Rz = rotationAboutAxis([0, 0, 1], deg * Math.PI / 180);
        const R = Rz.map(row => [0, 1, 2].map(j => row[0] * c.rotationMatrix[0][j] + row[1] * c.rotationMatrix[1][j] + row[2] * c.rotationMatrix[2][j]));
        const t = R.map(row => -(row[0] * C[0] + row[1] * C[1] + row[2] * C[2]));
        return new Camera(c.name, c.matrix, c.dist, R, t, c.size);
    });
    const tw = cageFromProvenance(e, turned(CAGE_REBASE_DEG * 2));
    check(tw.cage === null && /Camera1 turned apart/.test(tw.reason), 'a camera turned 0.2°: ignored (' + tw.reason + ')');
    check(cageFromProvenance(e, turned(CAGE_REBASE_DEG * 0.5)).cage, 'a camera turned 0.05°: kept');
    // A camera missing (a calibration loaded in its place, a camera renamed)
    const gone = cageFromProvenance(e, moved.filter(c => c.name !== 'Camera0'));
    check(gone.cage === null && /Camera0 is not in the session/.test(gone.reason), 'a camera missing: ignored');
    // Another calibration altogether (same names)
    const other = [lookAt('Camera0', [0, 0, 650], [0, 0, 0], [0, 1, 0]), lookAt('Camera1', [-500, -300, 450]), lookAt('Camera2', [550, -310, 450])];
    check(cageFromProvenance(e, other).cage === null, 'the same names, other cameras: ignored');
    // A move that also scales (mm -> m): every centre lands elsewhere
    const scaled = moved.map(c => new Camera(c.name, c.matrix, c.dist, c.rvec, c.tvec.map(v => v / 1000), c.size));
    check(cageFromProvenance(e, scaled).cage === null, 'a move that also scales: ignored');
    // The session keeps no cage then, even one from beside the calibration
    const s = { name: 's', cameras: scaled, fileProvenance: e, campyCage: { from: 'folder' } };
    const r = adoptProvenanceCage(s);
    check(r && r.cage === null && s.campyCage === null, 'adoptProvenanceCage: the entry decides, no cage');
    // ... and the load's status says why the view is not on the floor
    const note = provenanceCageNote(s);
    check(s.campyCageRefused === r.reason && note.includes(r.reason) && /no longer fits its cameras/.test(note),
        'provenanceCageNote: ' + note);
    check(provenanceCageNote(s, true).startsWith('s: '), 'named, for a load of several sessions');
    // A session whose cage fits, or whose file has none, gets no note
    const fits = { name: 'f', cameras: moved, fileProvenance: e, campyCage: null, campyCageRefused: 'stale' };
    adoptProvenanceCage(fits);
    check(fits.campyCage && provenanceCageNote(fits) === '', 'a cage that fits: no note');
    const none = { name: 'n', cameras: moved, fileProvenance: { other: 1 }, campyCage: null, campyCageRefused: 'stale' };
    adoptProvenanceCage(none);
    check(provenanceCageNote(none) === '', 'a file without the entry: no note');
}

console.log('\n5. Entries it cannot read: ignored, with a reason');
{
    const cases = {
        'not an object': 'x',
        'another format': entryOf(CAMS, { format: 2 }),
        'no cage': entryOf(CAMS, { cage: { kind: 'campy cage', corners: [] } }),
        'no cameras': entryOf(CAMS, { cameras: [] }),
        'a stored camera with no pose': entryOf(CAMS, { cameras: [{ name: 'Camera0', rotation: [0, 0], translation: [0, 0, 0] }] }),
    };
    for (const [what, entry] of Object.entries(cases)) {
        const got = cageFromProvenance(prov(entry), CAMS);
        check(got && got.cage === null && typeof got.reason === 'string' && got.reason.length > 0, what + ': ' + (got && got.reason));
    }
    const placeholder = CAMS.map(c => ({ name: c.name }));
    check(cageFromProvenance(prov(entryOf(CAMS)), placeholder).cage === null, 'session cameras with no pose: ignored');
}

console.log('\n6. Camera to camera (File ▸ Load Calibration): moveCageWithCameras');
{
    const cage = parseCampyCage(CAGE);
    const same = moveCageWithCameras(cage, CAMS, CAMS.map(c => new Camera(c.name, c.matrix, c.dist, c.rvec.slice(), c.tvec.slice(), c.size)));
    check(same.cage && same.cage.corners.every((p, i) => near3(p, CAGE.corners[i], 1e-9)) && same.reason === null,
        'the same cameras again: the cage as it was');
    const frame = buildOriginFrame([120, -40, 90], [0.3, -0.8, 0.5], [1, 0.2, 0]);
    const moved = moveCageWithCameras(cage, CAMS, moveAll(CAMS, frame));
    check(moved.cage && moved.cage.corners.every((p, i) => near3(p, applyOriginFrame(frame, CAGE.corners[i]), 1e-6)),
        'a re-based calibration: moved with the cameras');
    const extra = moveCageWithCameras(cage, CAMS, CAMS.concat([lookAt('Camera3', [0, 600, 450])]));
    check(!!extra.cage, 'a camera added: still kept (only the cage\'s own cameras count)');
    const fewer = moveCageWithCameras(cage, CAMS, CAMS.slice(0, 2));
    check(fewer.cage === null && /Camera2/.test(fewer.reason), 'a camera gone: dropped, naming it (' + fewer.reason + ')');
    const apart = CAMS.map((c, i) => new Camera(c.name, c.matrix, c.dist, c.rvec.slice(), c.tvec.map((v, k) => v + (i === 1 && k === 0 ? 50 : 0)), c.size));
    const got = moveCageWithCameras(cage, CAMS, apart);
    check(got.cage === null && /moved apart/.test(got.reason), 'one camera 50 mm off: dropped (' + got.reason + ')');
    check(moveCageWithCameras(null, CAMS, CAMS).cage === null, 'no cage: nothing');
}

console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'PASS' : 'FAIL');
process.exit(failed === 0 ? 0 : 1);
