/**
 * test-folder-calibration-note.mjs — a folder whose calibration file and whose
 * `.slp`'s embedded calibration disagree says so when it loads.
 *
 * Set as New Calibration writes `calibration-rebased.toml` BEFORE the project's
 * auto-save. If that save never lands (the tab is killed mid-save, or a project
 * with no file handle is never saved), the folder holds the new frame's
 * calibration beside a `.slp` whose 3D is still in the old frame. Both folder
 * loaders use the folder's calibration file (and `pickCalibrationFile` prefers
 * the re-based one) without looking at the embedded one, so the project
 * reopened every reprojection ~115 px off with no word. They now append
 * `folderCalibrationNote` to their final status; which calibration is used does
 * not change. `session-loader.js` cannot load in Node (CDN Three.js), so the
 * note is pinned here and the source check at the end makes sure both loaders
 * still put it in their final status.
 *
 * The re-based calibration is built with the app's own `buildOriginFrame` +
 * `rebaseExtrinsics`, and the embedded one the way the savers write it
 * (`rotation`/`translation`/`distortions`, `size` sometimes `""`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { folderCalibrationNote } from '../pose/calibration-compare.js';
import { buildOriginFrame, rebaseExtrinsics, rotationMatrixToAxisAngle } from '../pose/origin-frame.js';
import { Camera } from '../pose/pose-data.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg); }
};

const K = (f) => [[f, 0, 639.5], [0, f, 511.5], [0, 0, 1]];
const RIG = [
    { name: 'back', f: 762.5, rvec: [0.357, 0.888, 1.683], tvec: [-555.5, -294.4, -190.8] },
    { name: 'mid', f: 757.9, rvec: [-0.372, -0.400, -1.009], tvec: [170.4, -465.7, -308.5] },
    { name: 'side', f: 754.7, rvec: [-0.865, -1.179, -1.022], tvec: [260.9, -1027.1, 279.4] },
    { name: 'top', f: 958.8, rvec: [0.149, -0.357, -1.572], tvec: [320.6, -113.3, -298.2] },
];
/** The cameras a calibration FILE gives the loader. */
const fileRig = (edit) => RIG.map((c) => {
    const o = { matrix: K(c.f), dist: [-0.288, 0, 0, 0, 0], rvec: c.rvec.slice(), tvec: c.tvec.slice(), size: [1280, 1024] };
    if (edit) edit(c.name, o);
    return new Camera(c.name, o.matrix, o.dist, o.rvec, o.tvec, o.size);
});
/** A 3x3 as a save writes it. */
const rvecOf = (R) => { const a = rotationMatrixToAxisAngle(R); return a.axis.map((v) => v * a.angleRad); };
/** A `.slp`'s embedded calibration dict, as the savers write it from cameras. */
const embedded = (cams, opts) => {
    const out = { metadata: {} };
    cams.forEach((c, i) => {
        const d = { name: c.name, rotation: c.rvec, translation: c.tvec, matrix: c.matrix, distortions: c.dist };
        if (!(opts && opts.noSize)) d.size = (opts && opts.emptySize) ? '' : c.size;
        out['cam_' + i] = d;
    });
    return out;
};

console.log('\n1. A re-based calibration file beside a .slp still in the old frame is said');
{
    // The lifecycle-5 state: the .slp kept the original calibration (its save
    // never landed), the folder has the re-based file.
    const original = fileRig();
    const frame = buildOriginFrame([40.2, -91.7, 62.5], [0.05, 0.02, 1]);
    const rebased = original.map((c) => {
        const r = rebaseExtrinsics(c.rotationMatrix, c.tvec, frame);
        return new Camera(c.name, c.matrix, c.dist, r.rvec, r.tvec, c.size);
    });
    const note = folderCalibrationNote('calibration-rebased.toml', rebased, 'project.slp', embedded(original));
    check(note !== '', `the load says something (got '${note}')`);
    check(note.includes('calibration-rebased.toml') && note.includes('project.slp'), 'it names both sources');
    check(/origin/.test(note) && /\d mm away/.test(note), 'it says the origin differs, and by how much');
    check(/calibration-rebased\.toml was used/.test(note), 'it says which one was used');
}

console.log('\n2. Agreeing calibrations stay silent');
{
    const cams = fileRig();
    check(folderCalibrationNote('calibration.toml', cams, 'project.slp', embedded(cams)) === '', 'the same calibration');
    // A re-saved file: the last digits move (TOML prints ~15 significant digits).
    const jitter = fileRig((n, o) => {
        o.rvec = o.rvec.map((v) => v * (1 + 1e-14));
        o.tvec = o.tvec.map((v) => v + 1e-12);
        o.matrix = o.matrix.map((row) => row.map((v) => v * (1 + 1e-14)));
    });
    check(folderCalibrationNote('calibration.toml', jitter, 'project.slp', embedded(cams)) === '', 'doubles formatted differently');
    // An anipose TOML can carry the rotation as a 3x3 matrix; the .slp an rvec.
    const asMatrix = cams.map((c) => new Camera(c.name, c.matrix, c.dist, c.rotationMatrix, c.tvec, c.size));
    check(folderCalibrationNote('calibration.toml', asMatrix, 'project.slp', embedded(cams)) === '', 'a rotation matrix against its rvec');
    // The project saved from such a file holds the rotation as 3 numbers, and a matrix
    // printed with 6 digits is not exactly the rotation those numbers say.
    const printed = asMatrix.map((c) => new Camera(c.name, c.matrix, c.dist, c.rvec.map((r) => r.map((v) => Number(v.toFixed(6)))), c.tvec, c.size));
    const saved = printed.map((c) => new Camera(c.name, c.matrix, c.dist, rvecOf(c.rvec), c.tvec, c.size));
    check(saved.every((c) => typeof c.rvec[0] === 'number')
        && folderCalibrationNote('calibration.toml', printed, 'project.slp', embedded(saved)) === '', 'a matrix printed with 6 digits against the project saved from it');
    check(folderCalibrationNote('calibration.toml', cams, 'project.slp', embedded(cams, { emptySize: true })) === '',
        "an embedded size of \"\" (sleap-io's 'none') is not a difference");
    check(folderCalibrationNote('calibration.toml', cams, 'project.slp', embedded(cams, { noSize: true })) === '',
        'no embedded size is not a difference');
}

console.log('\n3. Only one of the two, or no real calibration, stays silent');
{
    const cams = fileRig();
    check(folderCalibrationNote('calibration.toml', cams, 'labels.slp', null) === '', 'a .slp with no embedded calibration');
    check(folderCalibrationNote('calibration.toml', cams, 'labels.slp', { metadata: {} }) === '', 'an embedded dict with only metadata');
    check(folderCalibrationNote('calibration.toml', [], 'project.slp', embedded(cams)) === '', 'a calibration file with no cameras');
    const placeholders = RIG.map((c) => new Camera(c.name, K(c.f), [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [1280, 1024]));
    check(folderCalibrationNote('calibration.toml', cams, 'project.slp', embedded(placeholders)) === '',
        'a .slp saved without a calibration (placeholder cameras)');
}

console.log('\n4. Other disagreements are said too');
{
    const cams = fileRig();
    const lens = fileRig((n, o) => { if (n === 'top') o.matrix = K(990); });
    const nl = folderCalibrationNote('calibration.toml', lens, 'project.slp', embedded(cams));
    check(nl !== '' && /lens/.test(nl), `a re-focused camera (got '${nl}')`);
    const nc = folderCalibrationNote('calibration.toml', cams.slice(0, 3), 'project.slp', embedded(cams));
    check(nc !== '' && /cameras/.test(nc), `a camera only one of them has (got '${nc}')`);
    const moved = fileRig((n, o) => { if (n === 'mid') o.tvec = [o.tvec[0] + 30, o.tvec[1], o.tvec[2]]; });
    check(folderCalibrationNote('calibration.toml', moved, 'project.slp', embedded(cams)) !== '', 'one camera moved');
    const sized = fileRig((n, o) => { if (n === 'side') o.size = [640, 512]; });
    check(folderCalibrationNote('calibration.toml', sized, 'project.slp', embedded(cams)) !== '', 'another image size');
}

console.log('\n5. Both folder loaders put the note in their final status');
{
    const src = fs.readFileSync(path.join(ROOT, 'loading/session-loader.js'), 'utf8');
    const single = src.slice(src.indexOf('export async function handleLoadSessionFolderSingleSlp'),
        src.indexOf('export async function attachVideosForLazyReopen'));
    const perCam = src.slice(src.indexOf('export async function handleLoadSessionFolderPerCamera'));
    check(/calibSourcesNote = [^;]*folderCalibrationNote\(calibFile\.name, cameras, slpFile\.name, slpData\.sessions\[0\]\.calibration\)/.test(single)
        && /finalMsg \+= ' — ' \+ calibSourcesNote/.test(single),
        'the single-.slp folder loader compares with the .slp it opens');
    check(/calibSourcesNote = [^;]*folderCalibrationNote\(calibFile\.name, cameras, lazyLoader\.calibrationFile[^;]*lazyLoader\.calibration\)/.test(perCam)
        && /statusMsg \+= ' — ' \+ calibSourcesNote/.test(perCam),
        'the per-camera folder loader compares with the camera .slp it recovers a calibration from');
    // It must run before the embedded calibration is pushed into `cameras`.
    check(single.indexOf('folderCalibrationNote(') < single.indexOf('var _embCalib = slpData.sessions[0].calibration'),
        'the single-.slp loader compares before it falls back to the embedded calibration');
    const loader = fs.readFileSync(path.join(ROOT, 'loading/sio-lazy-loader.js'), 'utf8');
    check(/this\.calibration = rawSess\.calibration;[\s\S]{0,200}this\.calibrationFile = file\.name;/.test(loader),
        'the lazy loader records which file its calibration came from');
}

console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'PASS' : 'FAIL');
process.exit(failed === 0 ? 0 : 1);
