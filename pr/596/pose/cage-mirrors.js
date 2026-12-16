// pose/cage-mirrors.js — the arena's walls and floor as mirrors, from a campy
// cage (`<calibration>.cage.json`, written by campy's `campy-cage` from the
// box's printed grid, in the calibration's units). DOM-free, and imports only
// pose/cage-file.js (import-free, the file's reader), so Node tests load it.
//
// An animal near a glossy wall or floor shows a mirror image of itself there,
// as bright as the animal. Where the image touches the animal (a mouse at the
// edge of the floor and its reflection in the front wall), brightness cannot
// tell them apart, and the image's pixels near the animal pass any distance
// limit wide enough for the animal itself. Its 3D pose mirrored across the
// wall and projected says exactly where the image is: `ui/animal-outlines.js`
// projects each animal's mirrored body (`mirroredPoint`, kept only where the
// line of sight meets the wall's own rectangle, `reflectionVisible`) and
// `pose/outline-core.js` leaves a pixel nobody's when it lies nearer a visible
// reflection than the animal's own body. Which surfaces reflect, in which
// camera, the sampled frames decide (`mirrorEvidence`): a mirror's predicted
// images land on bright pixels; a matt surface's on floor.
//
// The cage: `corners` (the floor's 4 corners, in order around it), `up` (unit,
// from the floor into the box), `height` (the walls' height). Planes: the
// floor, then one wall per floor edge, each {name, point, normal (into the
// box), quad: 4 corners}. Only a floor of 4 corners gives planes: campy takes
// 3 or more, and `cagePlanes` / `cageViewFrame` give none for the others.

import {
    readCage, movedCage, cameraPose, cageForCameras, sub, add, mul, dot, cross, unit, matMul, transpose, matVec,
    CAGE_REBASE_MM, CAGE_REBASE_DEG, CAGE_KIND, CAGE_VERSION,
} from './cage-file.js?v=4108abb6ad74';

/** Is `name` a campy cage file (`*.cage.json`)? Never a calibration. */
export function isCampyCageName(name) {
    return /\.cage\.json$/i.test(String(name || ''));
}

/**
 * Parse a campy cage file's text (or object), version 1 or 2
 * (`pose/cage-file.js` `readCage`). -> {corners: [[x,y,z] x 3 or more], up
 * (unit), height, units, margin, clicks, reproj_px, points, planes, cameras,
 * made} or null when it is not one. The mirrors and the 3D view use only a
 * floor of exactly 4 corners (`cagePlanes`, `cageViewFrame`).
 */
export function parseCampyCage(text) {
    return readCage(text);
}

/**
 * A cage (as `parseCampyCage` returns it) as the text of a campy cage file
 * (`docs/cage-file.md`): kind, version, units, corners, up, height, margin,
 * and, when the cage has them, its clicks, reproj_px, named points, planes,
 * the cameras it was measured against and who made it (version 2; a bare box
 * stays version 1). `parseCampyCage` reads it back as the same cage. Set as
 * New Calibration and Export New Calibration write the session's cage, moved
 * into the new frame (`cageInOriginFrame`), beside the re-based calibration
 * (`REBASED_CAGE_NAME`). Height and margin are lengths, so a rigid move keeps
 * them; clicks are pixels, which a rigid move of world and cameras keeps too.
 */
export function campyCageText(cage) {
    var hasClicks = cage.clicks && Object.keys(cage.clicks).length > 0;
    var v2 = !!(cage.points || cage.planes || cage.cameras || hasClicks);
    var j = { kind: CAGE_KIND, version: v2 ? CAGE_VERSION : 1 };
    if (cage.units) j.units = cage.units;
    j.corners = cage.corners.map(function (p) { return [+p[0], +p[1], +p[2]]; });
    j.up = [+cage.up[0], +cage.up[1], +cage.up[2]];
    j.height = cage.height;
    if (cage.margin !== undefined && isFinite(+cage.margin)) j.margin = +cage.margin;
    if (hasClicks) j.clicks = cage.clicks;
    if (cage.reproj_px != null && isFinite(+cage.reproj_px)) j.reproj_px = +cage.reproj_px;
    if (cage.points) j.points = cage.points;
    if (cage.planes) j.planes = cage.planes;
    if (cage.cameras) j.cameras = cage.cameras;
    if (cage.made) j.made = cage.made;
    return JSON.stringify(j, null, 2) + '\n';
}

/**
 * The cage's surfaces as planes: the floor (normal = up), then a wall per
 * floor edge (corners i, i+1), normal pointing into the box. Each {name,
 * point, normal, quad}.
 */
export function cagePlanes(cage) {
    if (!cage || !Array.isArray(cage.corners) || cage.corners.length !== 4) return [];
    var c = cage.corners, up = cage.up, top = mul(up, cage.height);
    var mid = mul(add(add(c[0], c[1]), add(c[2], c[3])), 0.25);
    var planes = [{ name: 'floor', point: c[0], normal: up, quad: c.slice() }];
    for (var i = 0; i < 4; i++) {
        var a = c[i], b = c[(i + 1) % 4];
        var n = unit(cross(sub(b, a), up));
        if (dot(sub(mid, a), n) < 0) n = mul(n, -1);
        planes.push({ name: 'wall ' + i, point: a, normal: n, quad: [a, b, add(b, top), add(a, top)] });
    }
    return planes;
}

/** `X` mirrored across `plane`. */
export function mirroredPoint(X, plane) {
    var d = dot(sub(X, plane.point), plane.normal);
    return sub(X, mul(plane.normal, 2 * d));
}

// Is point P (on the plane) inside the convex quad (its corners in order)?
function inQuad(P, quad, n) {
    var sign = 0;
    for (var i = 0; i < quad.length; i++) {
        var a = quad[i], b = quad[(i + 1) % quad.length];
        var s = dot(cross(sub(b, a), sub(P, a)), n);
        if (Math.abs(s) < 1e-9) continue;
        if (!sign) sign = s > 0 ? 1 : -1;
        else if ((s > 0 ? 1 : -1) !== sign) return false;
    }
    return true;
}

/**
 * Can a camera at `C` see the mirror image `Xm` of a point inside the box in
 * `plane`? Both the camera and the point are on the box's side of the plane
 * (the caller passes the real point as `X`), and the line from the camera to
 * the image crosses the plane inside the surface's own rectangle.
 */
export function reflectionVisible(C, X, Xm, plane) {
    var n = plane.normal;
    var sc = dot(sub(C, plane.point), n), sx = dot(sub(X, plane.point), n);
    if (!(sc > 0) || !(sx > 0)) return false;
    var sm = dot(sub(Xm, plane.point), n);
    if (!(sm < 0)) return false;
    var t = sc / (sc - sm);
    var P = add(C, mul(sub(Xm, C), t));
    return inQuad(P, plane.quad, n);
}

// ---- A cage carried in an .slp's provenance (campy-label-pack) ----
//
// campy's `campy-label-pack` (olinesn/campy `campy/labelpack.py`, "The cage";
// its `CageNow` is the reference for the rule below) puts the cage in the
// package's file-level provenance under "campy-cage": {format: 1, cage (the
// campy cage object, `parseCampyCage` reads it as it is), cameras: [{name (the
// session camera's), calibrationName, rotation (Rodrigues), translation}],
// calibration: {file, sha256}, source: {file, sha256}}. A LUC3D save keeps
// provenance as it is (import-export/slp-provenance.js), so after Set as New
// Calibration the stored cage and cameras are still in the old world while the
// file's cameras have moved. The stored cameras say how: the cage follows them
// only when every one moved with the same rigid motion.

/** The `.slp` provenance key campy-label-pack keeps its cage under. */
export const CAMPY_CAGE_PROVENANCE_KEY = 'campy-cage';
/** How close every camera must stay to the first camera's motion (campy's CAGE_REBASE_MM / _DEG). */
export { CAGE_REBASE_MM, CAGE_REBASE_DEG };

/**
 * The cage a provenance carries (campy-label-pack's "campy-cage" entry),
 * moved into the world of `cameras` (the session's cameras now, by name):
 * R = R_c'ᵀ·R_c and t = R_c'ᵀ·(t_c − t_c') from the first stored camera; every
 * stored camera's centre moved must land within `CAGE_REBASE_MM` of its centre
 * now and its rotation within `CAGE_REBASE_DEG`; then corners' = R·corners + t,
 * up' = R·up, and a version 2 cage's points and cameras with them
 * (`movedCage`). Unmoved cameras give the cage as stored.
 *
 * -> null when the provenance has no entry; else {cage, reason}: `cage` as
 * `parseCampyCage` returns it, or null with `reason` saying why it is ignored
 * (a camera missing, cameras that did not move together, an entry it cannot
 * read). A move that also scales disagrees, so drops the cage (campy's rule).
 */
export function cageFromProvenance(provenance, cameras) {
    if (!provenance || typeof provenance !== 'object') return null;
    var entry = provenance[CAMPY_CAGE_PROVENANCE_KEY];
    if (entry === undefined) return null;
    var refuse = function (reason) { return { cage: null, reason: reason }; };
    if (!entry || typeof entry !== 'object') return refuse('its entry is not an object');
    if (entry.format !== 1) return refuse('format ' + JSON.stringify(entry.format) + ', this reader knows 1');
    var cage = parseCampyCage(entry.cage);
    if (!cage) return refuse('it is not a campy cage');
    var stored = entry.cameras;
    if (!Array.isArray(stored) || !stored.length) return refuse('it names no cameras');
    return moveCageWithCameras(cage, stored, cameras);
}

/**
 * Move `cage` (`parseCampyCage`'s shape) from the world of the cameras it was
 * measured with (`wasCameras`: LUC3D `Camera`s or stored {name, rotation,
 * translation}) into the world of `nowCameras`, matched by name. Every camera
 * in `wasCameras` must be in `nowCameras`, and all of them must have moved by
 * the same rigid motion: R = R_c'ᵀ·R_c and t = R_c'ᵀ·(t_c − t_c') from the
 * first, each camera's centre moved within `CAGE_REBASE_MM` of where it is
 * now and its rotation within `CAGE_REBASE_DEG`. Unmoved cameras give the cage
 * as it is; a re-based calibration (Set as New Calibration) moves it with
 * them. -> {cage, reason}: the moved cage, or null with the reason (a camera
 * missing, cameras that did not move together, a camera with no pose).
 * Extra cameras in `nowCameras` do not count.
 */
export function moveCageWithCameras(cage, wasCameras, nowCameras) {
    var refuse = function (reason) { return { cage: null, reason: reason }; };
    if (!cage) return refuse('there is no cage');
    var stored = wasCameras;
    if (!Array.isArray(stored) || !stored.length) return refuse('it names no cameras');
    var byName = new Map();
    (nowCameras || []).forEach(function (c) { if (c && c.name != null && !byName.has(String(c.name))) byName.set(String(c.name), c); });
    var was = [], now = [];
    for (var i = 0; i < stored.length; i++) {
        var s = stored[i];
        var w = cameraPose(s);
        if (!w || !s || s.name == null) return refuse('stored camera ' + (i + 1) + ' has no pose');
        var cur = byName.get(String(s.name));
        if (!cur) return refuse('camera ' + s.name + ' is not in the session');
        var n = cameraPose(cur);
        if (!n) return refuse('camera ' + s.name + ' has no pose');
        was.push(w); now.push(n);
    }
    var R = matMul(transpose(now[0].R), was[0].R);
    var t = matVec(transpose(now[0].R), sub(was[0].t, now[0].t));
    for (var j = 0; j < was.length; j++) {
        var Cw = mul(matVec(transpose(was[j].R), was[j].t), -1);
        var Cn = mul(matVec(transpose(now[j].R), now[j].t), -1);
        var off = sub(add(matVec(R, Cw), t), Cn);
        var mm = Math.hypot(off[0], off[1], off[2]);
        if (!(mm <= CAGE_REBASE_MM)) return refuse('camera ' + stored[j].name + ' moved apart from the others (' + mm.toFixed(2) + ' mm)');
        // The angle between R_c·Rᵀ (where the stored camera's rotation went) and R_c'.
        var M = matMul(transpose(matMul(was[j].R, transpose(R))), now[j].R);
        var cos = Math.max(-1, Math.min(1, (M[0][0] + M[1][1] + M[2][2] - 1) / 2));
        var deg = Math.acos(cos) * 180 / Math.PI;
        if (!(deg <= CAGE_REBASE_DEG)) return refuse('camera ' + stored[j].name + ' turned apart from the others (' + deg.toFixed(3) + '°)');
    }
    return { cage: movedCage(cage, R, t), reason: null };
}

/**
 * Put the cage a session's `.slp` carries (`session.fileProvenance`) on
 * `session.campyCage`, re-based onto its cameras (`cageFromProvenance`).
 * When the file has the entry it decides: the cage, or none when it no longer
 * fits (a cage beside the calibration is then not read either: it has no
 * cameras to check against). -> null when the file has no entry (nothing is
 * changed), else {cage, reason}. A refusal's reason stays on
 * `session.campyCageRefused` (in memory only) for the load's status
 * (`provenanceCageNote`). Read, never written: the provenance goes back as it
 * came.
 */
export function adoptProvenanceCage(session) {
    if (!session) return null;
    session.campyCageRefused = null;
    session.campyCageRefusedFile = null;
    var got = cageFromProvenance(session.fileProvenance, session.cameras);
    if (!got) return null;
    session.campyCage = got.cage;
    session.campyCageRefused = got.cage ? null : got.reason;
    if (got.cage) console.log('[campy] ' + session.name + ': cage from the .slp (' + got.cage.corners.length + ' corners, ' + got.cage.height + ' high)');
    else console.warn('[campy] ' + session.name + ': the .slp\'s cage is ignored: ' + got.reason);
    return got;
}

/**
 * The cage file beside the calibration (`<calibration>.cage.json`, text) for
 * a session's `cameras` (the spec's reader rules, `cageForCameras`): moved
 * with its own `cameras` when 2 or more of them are the session's moved
 * rigidly (within `CAGE_REBASE_MM` / `CAGE_REBASE_DEG`), else as it is; then
 * refused when its corners land more than `reproj_px` + 10 px from their
 * clicks. -> {cage, reason, moved}: `cage` null with `reason` when the text is
 * not a cage or the cage is refused.
 */
export function cageFromFile(text, cameras) {
    var cage = readCage(text);
    if (!cage) return { cage: null, reason: 'it is not a campy cage', moved: false };
    var fit = cageForCameras(cage, cameras || []);
    if (fit.refused) return { cage: null, reason: fit.refused, moved: false };
    return { cage: fit.cage, reason: null, moved: fit.moved };
}

/**
 * The load's status line for a session whose `.slp` cage was ignored
 * (`adoptProvenanceCage`), or ''. Without it a labeller reopening a package
 * after a recalibration sees the view tipped again with nothing saying why.
 * `named`: start with the session's name (a load of several sessions).
 */
export function provenanceCageNote(session, named) {
    if (!session || !session.campyCageRefused) return '';
    var who = named ? session.name + ': ' : '';
    // A cage file beside the calibration (`cageFromFile`), refused by its clicks.
    if (session.campyCageRefusedFile) {
        return who + session.campyCageRefusedFile + ' is not used: ' + session.campyCageRefused
            + ', so the 3D view is not on its floor';
    }
    return who + 'the campy cage stored in the file no longer fits its cameras ('
        + session.campyCageRefused + '), so the 3D view is not on its floor';
}
