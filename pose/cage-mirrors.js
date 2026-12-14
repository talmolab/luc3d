// pose/cage-mirrors.js — the arena's walls and floor as mirrors, from a campy
// cage (`<calibration>.cage.json`, written by campy's `campy-cage` from the
// box's printed grid, in the calibration's units). Import-free and DOM-free, so
// Node tests load it.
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
// box), quad: 4 corners}.

/** Is `name` a campy cage file (`*.cage.json`)? Never a calibration. */
export function isCampyCageName(name) {
    return /\.cage\.json$/i.test(String(name || ''));
}

/**
 * Parse a campy cage file's text. -> {corners: [[x,y,z] x4], up: [x,y,z]
 * (unit), height, units} or null when it is not one (wrong kind, missing or
 * non-finite corners, no up direction, no height).
 */
export function parseCampyCage(text) {
    var j;
    try { j = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { return null; }
    if (!j || typeof j !== 'object') return null;
    if (j.kind && j.kind !== 'campy cage') return null;
    var c = j.corners;
    if (!Array.isArray(c) || c.length !== 4) return null;
    for (var i = 0; i < 4; i++) {
        if (!Array.isArray(c[i]) || c[i].length !== 3 || !c[i].every(isFinite)) return null;
    }
    var u = j.up;
    if (!Array.isArray(u) || u.length !== 3 || !u.every(isFinite)) return null;
    var n = Math.hypot(u[0], u[1], u[2]);
    if (!(n > 0)) return null;
    var h = +j.height;
    if (!(h > 0)) return null;
    var out = { corners: c.map(function (p) { return p.map(Number); }), up: [u[0] / n, u[1] / n, u[2] / n], height: h, units: j.units || null };
    // Kept so a cage written back (`campyCageText`) says what campy's did.
    if (j.margin !== undefined && isFinite(+j.margin)) out.margin = +j.margin;
    return out;
}

/**
 * A cage (as `parseCampyCage` returns it) as the text of a campy cage file:
 * kind "campy cage", version 1, units, corners, up, height, and margin when
 * the cage has one. `parseCampyCage` reads it back as the same cage. Set as
 * New Calibration writes the session's cage, moved into the new frame, beside
 * the re-based calibration (`REBASED_CAGE_NAME`). Height and margin are
 * lengths, so a rigid move keeps them.
 */
export function campyCageText(cage) {
    var j = { kind: 'campy cage', version: 1 };
    if (cage.units) j.units = cage.units;
    j.corners = cage.corners.map(function (p) { return [+p[0], +p[1], +p[2]]; });
    j.up = [+cage.up[0], +cage.up[1], +cage.up[2]];
    j.height = cage.height;
    if (cage.margin !== undefined && isFinite(+cage.margin)) j.margin = +cage.margin;
    return JSON.stringify(j, null, 2) + '\n';
}

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function mul(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function unit(a) { var n = Math.hypot(a[0], a[1], a[2]); return n > 0 ? mul(a, 1 / n) : a; }

/**
 * The cage's surfaces as planes: the floor (normal = up), then a wall per
 * floor edge (corners i, i+1), normal pointing into the box. Each {name,
 * point, normal, quad}.
 */
export function cagePlanes(cage) {
    if (!cage) return [];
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
export const CAGE_REBASE_MM = 1;
export const CAGE_REBASE_DEG = 0.1;

function isVec3(v) {
    return Array.isArray(v) && v.length === 3 && v.every(function (x) { return typeof x === 'number' && isFinite(x); });
}

function isMat3(m) {
    return Array.isArray(m) && m.length === 3 && m.every(isVec3);
}

/** Rodrigues vector -> 3x3 rotation matrix (rows). */
function rodrigues(r) {
    var a = Math.hypot(r[0], r[1], r[2]);
    if (a < 1e-12) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    var k = [r[0] / a, r[1] / a, r[2] / a], s = Math.sin(a), c1 = 1 - Math.cos(a);
    var K = [[0, -k[2], k[1]], [k[2], 0, -k[0]], [-k[1], k[0], 0]];
    var KK = matMul(K, K);
    var out = [];
    for (var i = 0; i < 3; i++) {
        out.push([]);
        for (var j = 0; j < 3; j++) out[i].push((i === j ? 1 : 0) + s * K[i][j] + c1 * KK[i][j]);
    }
    return out;
}

function matMul(A, B) {
    var out = [];
    for (var i = 0; i < 3; i++) {
        out.push([]);
        for (var j = 0; j < 3; j++) out[i].push(A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j]);
    }
    return out;
}

function transpose(A) {
    return [[A[0][0], A[1][0], A[2][0]], [A[0][1], A[1][1], A[2][1]], [A[0][2], A[1][2], A[2][2]]];
}

function matVec(A, v) {
    return [dot(A[0], v), dot(A[1], v), dot(A[2], v)];
}

// A camera's world-to-camera pose {R, t}: a LUC3D `Camera` (rvec a Rodrigues
// vector or a 3x3, as calibrations arrive) or a stored entry ({rotation,
// translation}). Null when it has none.
function cameraPose(cam) {
    if (!cam) return null;
    var r = cam.rvec !== undefined ? cam.rvec : cam.rotation;
    var t = cam.tvec !== undefined ? cam.tvec : cam.translation;
    if (t && !Array.isArray(t) && typeof t.length === 'number') t = Array.from(t);
    if (r && !Array.isArray(r) && typeof r.length === 'number') r = Array.from(r);
    if (!isVec3(t)) return null;
    if (isMat3(r)) return { R: r, t: t };
    if (isVec3(r)) return { R: rodrigues(r), t: t };
    return null;
}

/**
 * The cage a provenance carries (campy-label-pack's "campy-cage" entry),
 * moved into the world of `cameras` (the session's cameras now, by name):
 * R = R_c'ᵀ·R_c and t = R_c'ᵀ·(t_c − t_c') from the first stored camera; every
 * stored camera's centre moved must land within `CAGE_REBASE_MM` of its centre
 * now and its rotation within `CAGE_REBASE_DEG`; then corners' = R·corners + t,
 * up' = R·up. Unmoved cameras give the cage as stored.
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
    return { cage: Object.assign({
        corners: cage.corners.map(function (p) { return add(matVec(R, p), t); }),
        up: unit(matVec(R, cage.up)),
        height: cage.height,
        units: cage.units,
    }, cage.margin !== undefined ? { margin: cage.margin } : {}), reason: null };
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
    var got = cageFromProvenance(session.fileProvenance, session.cameras);
    if (!got) return null;
    session.campyCage = got.cage;
    session.campyCageRefused = got.cage ? null : got.reason;
    if (got.cage) console.log('[campy] ' + session.name + ': cage from the .slp (floor and 4 walls, ' + got.cage.height + ' high)');
    else console.warn('[campy] ' + session.name + ': the .slp\'s cage is ignored: ' + got.reason);
    return got;
}

/**
 * The load's status line for a session whose `.slp` cage was ignored
 * (`adoptProvenanceCage`), or ''. Without it a labeller reopening a package
 * after a recalibration sees the view tipped again with nothing saying why.
 * `named`: start with the session's name (a load of several sessions).
 */
export function provenanceCageNote(session, named) {
    if (!session || !session.campyCageRefused) return '';
    return (named ? session.name + ': ' : '') + 'the campy cage stored in the file no longer fits its cameras ('
        + session.campyCageRefused + '), so the 3D view is not on its floor';
}
