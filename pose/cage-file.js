// pose/cage-file.js — the cage file campy and LUC3D share
// (`<calibration>.cage.json`, version 1 or 2; campy's docs/cage-file.md, its
// reference code `campy/pose3d.py` `Cage`, `RigidMove`, and `campy/cagefile.py`
// `ArenaFromLuc3d`). Import-free and DOM-free, so Node tests load it.
//
// The file holds one cage three ways, and a reader takes what it needs:
//   - the box (version 1's keys): `corners` (the floor's, in order around it),
//     `up`, `height`, `margin`, `clicks` ({camera: [[x, y] or null per
//     corner]}), `reproj_px`. The cage mirrors and the 3D view use it.
//   - since version 2, the same cage as named `points` ({id, name, xyz,
//     clicks: {camera: [x, y]}, color, pin}) and `planes` ({id, name, role,
//     points: [ids], color}): what Define Planes opens as nodes and planes.
//   - since version 2, `cameras` ({name, rotation (Rodrigues), translation},
//     world -> camera): the cameras it was measured against, so a reader whose
//     cameras were moved rigidly (Set as New Calibration) moves the cage with
//     them, and one whose cameras are others refuses it by its clicks.
//
// A file with only points and planes gets its box from them (`boxFromArena`,
// campy's `Cage.FromArena`); a version 1 file gets its points and planes from
// its box (`cageArena`, campy's `Cage.Arena`). Rotations are rows of 3x3
// arrays; a camera is a LUC3D `Camera` (rvec a Rodrigues vector or a 3x3) or a
// stored entry ({rotation, translation}).

/** The file's `kind`, and the version this module writes. */
export const CAGE_KIND = 'campy cage';
export const CAGE_VERSION = 2;
/** campy's defaults: height with no wall to say (mm), margin (mm). */
export const CAGE_HEIGHT = 200;
export const CAGE_MARGIN = 30;
/** How much worse than when it was made a cage's corners may land on their clicks (px). */
export const CAGE_CHECK_PX = 10;
/** How close every camera must stay to the first camera's motion (campy's CAGE_REBASE_MM / _DEG). */
export const CAGE_REBASE_MM = 1;
export const CAGE_REBASE_DEG = 0.1;
/** The `units` campy writes. */
export const CAGE_UNITS = "the calibration's (mm)";

// ---- small vector and matrix helpers ----

export function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
export function add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
export function mul(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
export function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
export function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
export function unit(a) { var n = Math.hypot(a[0], a[1], a[2]); return n > 0 ? mul(a, 1 / n) : a; }

function isNum(x) { return typeof x === 'number' && isFinite(x); }

export function isVec3(v) {
    return Array.isArray(v) && v.length === 3 && v.every(isNum);
}

function isMat3(m) {
    return Array.isArray(m) && m.length === 3 && m.every(isVec3);
}

function isXY(v) {
    return Array.isArray(v) && v.length >= 2 && isNum(v[0]) && isNum(v[1]);
}

/** Rodrigues vector -> 3x3 rotation matrix (rows). */
export function rodrigues(r) {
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

/** A rotation matrix's Rodrigues vector (campy's `RotationVector`, with its half-turn branch). */
export function rotationVector(R) {
    var tr = R[0][0] + R[1][1] + R[2][2];
    var theta = Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2)));
    if (theta < 1e-12) return [0, 0, 0];
    if (Math.PI - theta < 1e-4) {
        // Near half a turn the antisymmetric part vanishes: the axis from (R + I) / 2 = k kᵀ
        var M = [0, 1, 2].map(function (i) { return [0, 1, 2].map(function (j) { return (R[i][j] + (i === j ? 1 : 0)) / 2; }); });
        var i0 = 0;
        for (var d = 1; d < 3; d++) if (M[d][d] > M[i0][i0]) i0 = d;
        var s = Math.sqrt(Math.max(M[i0][i0], 1e-300));
        var k = unit([M[0][i0] / s, M[1][i0] / s, M[2][i0] / s]);
        return mul(k, theta);
    }
    var w = [R[2][1] - R[1][2], R[0][2] - R[2][0], R[1][0] - R[0][1]];
    return mul(w, theta / (2 * Math.sin(theta)));
}

export function matMul(A, B) {
    var out = [];
    for (var i = 0; i < 3; i++) {
        out.push([]);
        for (var j = 0; j < 3; j++) out[i].push(A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j]);
    }
    return out;
}

export function transpose(A) {
    return [[A[0][0], A[1][0], A[2][0]], [A[0][1], A[1][1], A[2][1]], [A[0][2], A[1][2], A[2][2]]];
}

export function matVec(A, v) {
    return [dot(A[0], v), dot(A[1], v), dot(A[2], v)];
}

/**
 * A camera's world-to-camera pose {R, t}: a LUC3D `Camera` (rvec a Rodrigues
 * vector or a 3x3, typed arrays allowed) or a stored entry ({rotation,
 * translation}). Null when it has none.
 */
export function cameraPose(cam) {
    if (!cam) return null;
    var r = cam.rvec !== undefined ? cam.rvec : cam.rotation;
    var t = cam.tvec !== undefined ? cam.tvec : cam.translation;
    if (t && !Array.isArray(t) && typeof t.length === 'number') t = Array.from(t);
    if (r && !Array.isArray(r) && typeof r.length === 'number') r = Array.from(r);
    if (Array.isArray(t) && t.length === 3 && Array.isArray(t[0])) t = t.map(function (row) { return row[0]; });
    if (!isVec3(t)) return null;
    if (isMat3(r)) return { R: r, t: t };
    if (isVec3(r)) return { R: rodrigues(r), t: t };
    return null;
}

/** A camera's centre in the world, from its pose. */
function cameraCentre(pose) {
    return mul(matVec(transpose(pose.R), pose.t), -1);
}

/**
 * Where camera `cam` (a LUC3D `Camera`, or anything with matrix / dist and a
 * pose) shows world point `X`, in its own (distorted) pixels; null behind it.
 */
export function projectToPixel(cam, X) {
    var pose = cameraPose(cam);
    if (pose && !(dot(pose.R[2], X) + pose.t[2] > 0)) return null;
    if (typeof cam.project === 'function') {
        var uv = cam.project(X);
        return typeof cam.distortPoint === 'function' ? cam.distortPoint(uv) : uv;
    }
    var K = cam.matrix, d = cam.dist || cam.distortions || [];
    if (!pose || !K) return null;
    var p = add(matVec(pose.R, X), pose.t);
    var x = p[0] / p[2], y = p[1] / p[2];
    var k1 = d[0] || 0, k2 = d[1] || 0, p1 = d[2] || 0, p2 = d[3] || 0, k3 = d[4] || 0;
    var r2 = x * x + y * y, radial = 1 + r2 * (k1 + r2 * (k2 + r2 * k3));
    var xd = x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x);
    var yd = y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y;
    return [xd * K[0][0] + K[0][2], yd * K[1][1] + K[1][2]];
}

function round(v, n) { var s = Math.pow(10, n); return Math.round(v * s) / s; }
function roundVec(v, n) { return v.map(function (x) { return round(x, n); }); }

function median(a) {
    var s = a.slice().sort(function (x, y) { return x - y; });
    var m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Eigen-decomposition of a symmetric 3x3 (Jacobi): -> {values, vectors}, the
// vectors as rows, largest value first (numpy's SVD `vt` of the centred points).
function symEigen3(A) {
    var a = A.map(function (r) { return r.slice(); });
    var V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (var sweep = 0; sweep < 60; sweep++) {
        var off = a[0][1] * a[0][1] + a[0][2] * a[0][2] + a[1][2] * a[1][2];
        if (off < 1e-30) break;
        for (var p = 0; p < 2; p++) {
            for (var q = p + 1; q < 3; q++) {
                if (Math.abs(a[p][q]) < 1e-300) continue;
                var th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
                var t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1));
                var c = 1 / Math.sqrt(t * t + 1), s = t * c;
                for (var k = 0; k < 3; k++) {
                    var akp = a[k][p], akq = a[k][q];
                    a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq;
                }
                for (k = 0; k < 3; k++) {
                    var apk = a[p][k], aqk = a[q][k];
                    a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk;
                }
                for (k = 0; k < 3; k++) {
                    var vkp = V[k][p], vkq = V[k][q];
                    V[k][p] = c * vkp - s * vkq; V[k][q] = s * vkp + c * vkq;
                }
            }
        }
    }
    var order = [0, 1, 2].sort(function (i, j) { return a[j][j] - a[i][i]; });
    return {
        values: order.map(function (i) { return a[i][i]; }),
        vectors: order.map(function (i) { return [V[0][i], V[1][i], V[2][i]]; }),
    };
}

// The convex hull's vertices of 2D points, in order around it: Andrew's
// monotone chain, as campy's `_Hull` (collinear and inside points left out).
function hull(uv) {
    var order = uv.map(function (_p, k) { return k; }).sort(function (i, j) {
        return (uv[i][0] - uv[j][0]) || (uv[i][1] - uv[j][1]);
    });
    function half(seq) {
        var h = [];
        for (var n = 0; n < seq.length; n++) {
            var k = seq[n];
            while (h.length >= 2) {
                var o = uv[h[h.length - 2]], e = uv[h[h.length - 1]], f = uv[k];
                var ax = e[0] - o[0], ay = e[1] - o[1], bx = f[0] - o[0], by = f[1] - o[1];
                if (ax * by - ay * bx > 1e-9) break;
                h.pop();
            }
            h.push(k);
        }
        return h;
    }
    var lower = half(order), upper = half(order.slice().reverse());
    return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/**
 * A plane's role in the cage file, from its name (campy's `cagefile.Role`):
 * floor or ground (also base, bottom) the floor, a name with "wall" a wall,
 * lid / top / ceiling / roof the lid, anything else "other".
 */
export function planeRole(name) {
    var n = String(name == null ? '' : name).trim().toLowerCase();
    if (n === 'floor' || n === 'ground' || n === 'base' || n === 'bottom') return 'floor';
    if (n.indexOf('wall') >= 0) return 'wall';
    if (n === 'lid' || n === 'top' || n === 'ceiling' || n === 'roof') return 'lid';
    return 'other';
}

// The floor among planes: role "floor", else named floor or ground (campy's `_FloorPlane`).
export function floorPlane(planes) {
    var tests = [
        function (p) { return p.role === 'floor'; },
        function (p) { var n = String(p.name == null ? '' : p.name).trim().toLowerCase(); return n === 'floor' || n === 'ground'; },
    ];
    for (var i = 0; i < tests.length; i++) {
        for (var j = 0; j < planes.length; j++) if (tests[i](planes[j])) return planes[j];
    }
    return null;
}

// ---- reading ----

function readPoints(list) {
    if (!Array.isArray(list)) return null;
    var out = [], seen = new Set();
    for (var i = 0; i < list.length; i++) {
        var p = list[i];
        if (!p || typeof p !== 'object' || !Number.isInteger(p.id) || seen.has(p.id)) continue;
        seen.add(p.id);
        var q = { id: p.id, name: typeof p.name === 'string' && p.name ? p.name : 'node ' + p.id };
        if (isVec3(p.xyz)) q.xyz = p.xyz.slice();
        if (p.clicks && typeof p.clicks === 'object') {
            var c = {};
            Object.keys(p.clicks).forEach(function (cam) {
                if (isXY(p.clicks[cam])) c[cam] = [+p.clicks[cam][0], +p.clicks[cam][1]];
            });
            if (Object.keys(c).length) q.clicks = c;
        }
        if (typeof p.color === 'string' && p.color) q.color = p.color;
        if (p.pin === 'plane-locked' || p.pin === 'locked') q.pin = p.pin;
        out.push(q);
    }
    return out.length ? out : null;
}

function readPlanes(list) {
    if (!Array.isArray(list)) return null;
    var out = [], seen = new Set();
    for (var i = 0; i < list.length; i++) {
        var p = list[i];
        if (!p || typeof p !== 'object' || !Number.isInteger(p.id) || seen.has(p.id)) continue;
        seen.add(p.id);
        var name = typeof p.name === 'string' && p.name ? p.name : 'plane ' + p.id;
        var q = {
            id: p.id, name: name,
            role: ['floor', 'wall', 'lid', 'other'].indexOf(p.role) >= 0 ? p.role : planeRole(name),
            points: Array.isArray(p.points) ? p.points.filter(Number.isInteger) : [],
        };
        if (typeof p.color === 'string' && p.color) q.color = p.color;
        out.push(q);
    }
    return out.length ? out : null;
}

function readCameras(list) {
    if (!Array.isArray(list)) return null;
    var out = list.filter(function (c) {
        return c && typeof c === 'object' && c.name != null && isVec3(c.rotation) && isVec3(c.translation);
    }).map(function (c) { return { name: String(c.name), rotation: c.rotation.slice(), translation: c.translation.slice() }; });
    return out.length ? out : null;
}

function readClicks(clicks) {
    if (!clicks || typeof clicks !== 'object') return {};
    var out = {};
    Object.keys(clicks).forEach(function (cam) {
        if (!Array.isArray(clicks[cam])) return;
        out[cam] = clicks[cam].map(function (p) { return isXY(p) ? [+p[0], +p[1]] : null; });
    });
    return out;
}

/**
 * The box from named points and planes (the spec's "box from points and
 * planes", campy's `Cage.FromArena`):
 *   - the floor: the plane whose role is "floor", else the one named floor or
 *     ground;
 *   - the corners: its points on its outline, in order around it (a point
 *     inside it, such as an `origin` node, is left out), flat on its plane;
 *   - up: the side of the floor the cameras are on, else the side the walls'
 *     other points are on;
 *   - the height: the median of how far above the floor the walls' other
 *     points are (the walls: planes with 2 or more of its corners), else
 *     `height`, else `CAGE_HEIGHT`;
 *   - the clicks: the corners'.
 * Throws an Error saying what is missing.
 *
 * @param {Object[]} points - [{id, name, xyz, clicks}]
 * @param {Object[]} planes - [{id, name, role, points}]
 * @param {Object[]|null} cameras - poses the points are in (stored or `Camera`s)
 * @param {number} [height]
 * @returns {{corners:number[][], up:number[], height:number, clicks:Object, cornerIds:number[], floor:Object}}
 */
export function boxFromArena(points, planes, cameras, height) {
    var byId = new Map();
    (points || []).forEach(function (p) { if (p && isVec3(p.xyz)) byId.set(p.id, p); });
    var floor = floorPlane(planes || []);
    if (!floor) throw new Error('no floor: no plane has the role "floor" or is named floor or ground');
    var ids = floor.points.filter(function (i) { return byId.has(i); });
    if (ids.length < 3) throw new Error('the floor (' + floor.name + ') needs 3 or more points with a 3D position');
    var P = ids.map(function (i) { return byId.get(i).xyz; });
    var c = [0, 0, 0];
    P.forEach(function (p) { c = add(c, mul(p, 1 / P.length)); });
    var S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    P.forEach(function (p) {
        var d = sub(p, c);
        for (var i = 0; i < 3; i++) for (var j = 0; j < 3; j++) S[i][j] += d[i] * d[j];
    });
    var vt = symEigen3(S).vectors, normal = vt[2];
    var ring = hull(P.map(function (p) { var d = sub(p, c); return [dot(d, vt[0]), dot(d, vt[1])]; }));
    if (ring.length < 3) throw new Error('the floor (' + floor.name + ')\'s points are in a line');
    var cornerIds = ring.map(function (k) { return ids[k]; });
    var cornerSet = new Set(cornerIds), floorSet = new Set(floor.points);
    var walls = planes.filter(function (p) {
        return p !== floor && p.points.filter(function (i) { return cornerSet.has(i); }).length >= 2;
    });
    var others = [];
    walls.forEach(function (w) {
        w.points.forEach(function (i) { if (byId.has(i) && !floorSet.has(i)) others.push(byId.get(i).xyz); });
    });
    var poses = (cameras || []).map(cameraPose).filter(Boolean);
    var side;
    if (poses.length) {
        var mean = [0, 0, 0];
        poses.forEach(function (ps) { mean = add(mean, mul(cameraCentre(ps), 1 / poses.length)); });
        side = dot(sub(mean, c), normal);
    } else if (others.length) {
        side = median(others.map(function (X) { return dot(sub(X, c), normal); }));
    } else {
        throw new Error('which way is up: the cage has neither cameras nor walls');
    }
    var up = side >= 0 ? normal : mul(normal, -1);
    var above = others.map(function (X) { return dot(sub(X, c), up); }).filter(function (h) { return h > 1.0; });
    var h = above.length ? median(above) : (isNum(+height) && +height > 0 ? +height : CAGE_HEIGHT);
    // Flat on the floor, as campy's Cage keeps its corners.
    var corners = ring.map(function (k) { return P[k]; });
    var off = 0;
    corners.forEach(function (p) { off += dot(sub(p, c), up) / corners.length; });
    var origin = add(c, mul(up, off));
    corners = corners.map(function (p) { return sub(p, mul(up, dot(sub(p, origin), up))); });
    var cams = new Set();
    cornerIds.forEach(function (i) { Object.keys(byId.get(i).clicks || {}).forEach(function (n) { cams.add(n); }); });
    var clicks = {};
    Array.from(cams).sort().forEach(function (cam) {
        clicks[cam] = cornerIds.map(function (i) {
            var ck = byId.get(i).clicks;
            return ck && isXY(ck[cam]) ? [+ck[cam][0], +ck[cam][1]] : null;
        });
    });
    return { corners: corners, up: up, height: h, clicks: clicks, cornerIds: cornerIds, floor: floor };
}

/**
 * Read a cage file's content (text or parsed), version 1 or 2. -> the cage
 * {corners, up, height, units, margin, clicks, reproj_px, points, planes,
 * cameras, made}, or null when it is not one (wrong kind, no box and no floor
 * to make one from, fewer than 3 corners, no up, no height). `points`,
 * `planes`, `cameras` are null when the file has none; the box is the file's
 * when it has `corners`, else made from its points and planes
 * (`boxFromArena`). A file without `kind` still reads (older test files).
 */
export function readCage(text) {
    var j;
    try { j = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { return null; }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    if (j.kind && j.kind !== CAGE_KIND) return null;
    var points = readPoints(j.points), planes = readPlanes(j.planes), cameras = readCameras(j.cameras);
    var margin = isNum(j.margin) ? j.margin : CAGE_MARGIN;
    var base = {
        units: j.units || null, margin: margin,
        reproj_px: isNum(j.reproj_px) ? j.reproj_px : null,
        points: points, planes: planes, cameras: cameras,
        made: typeof j.made === 'string' ? j.made : null,
    };
    if (j.corners == null) {
        if (!points || !planes) return null;
        var box;
        try { box = boxFromArena(points, planes, cameras, j.height); } catch (e) { return null; }
        return Object.assign({ corners: box.corners, up: box.up, height: box.height }, base, { clicks: box.clicks });
    }
    var c = j.corners;
    if (!Array.isArray(c) || c.length < 3 || !c.every(isVec3)) return null;
    var u = j.up;
    if (!isVec3(u)) return null;
    var n = Math.hypot(u[0], u[1], u[2]);
    if (!(n > 0)) return null;
    var h = +j.height;
    if (!(h > 0)) return null;
    return Object.assign({
        corners: c.map(function (p) { return p.map(Number); }),
        up: [u[0] / n, u[1] / n, u[2] / n], height: h,
    }, base, { clicks: readClicks(j.clicks) });
}

/**
 * The cage as named points and planes: the file's own, or made from the box
 * (campy's `Cage.Arena`): "floor k" at corner k (with its clicks), "top k"
 * `height` above it, the floor, and a wall per floor edge (corners k, k+1,
 * then the tops above k+1 and k). -> {points, planes}
 */
export function cageArena(cage) {
    if (cage.points && cage.planes) return { points: cage.points, planes: cage.planes };
    var k = cage.corners.length, clicks = cage.clicks || {};
    var points = [];
    for (var i = 0; i < k; i++) {
        var p = { id: i + 1, name: 'floor ' + (i + 1), xyz: roundVec(cage.corners[i], 3) };
        var seen = {};
        Object.keys(clicks).forEach(function (cam) {
            var xy = clicks[cam];
            if (i < xy.length && xy[i]) seen[cam] = xy[i].slice();
        });
        if (Object.keys(seen).length) p.clicks = seen;
        points.push(p);
    }
    for (i = 0; i < k; i++) {
        points.push({ id: k + i + 1, name: 'top ' + (i + 1), xyz: roundVec(add(cage.corners[i], mul(cage.up, cage.height)), 3) });
    }
    var planes = [{ id: 1, name: 'floor', role: 'floor', points: points.slice(0, k).map(function (q) { return q.id; }) }];
    for (i = 0; i < k; i++) {
        planes.push({ id: i + 2, name: 'wall ' + (i + 1), role: 'wall',
            points: [i + 1, (i + 1) % k + 1, k + (i + 1) % k + 1, k + i + 1] });
    }
    return { points: points, planes: planes };
}

// ---- moving and checking ----

/**
 * How the world moved between the cameras a cage was measured against and
 * the same cameras now (campy's `RigidMove`): `stored` [{name, rotation,
 * translation}], `now` [Camera or {name, rotation, translation}]. -> {R, t}
 * (X_now = R·X_then + t, from the first camera both have) once every camera
 * both have agrees: its centre within `CAGE_REBASE_MM` of where the move puts
 * it, its rotation within `CAGE_REBASE_DEG`. Otherwise the reason (a string):
 * fewer than 2 cameras in both, or one that doesn't agree.
 */
export function cageRigidMove(stored, now) {
    var byName = new Map();
    (now || []).forEach(function (c) {
        var pose = cameraPose(c);
        if (c && c.name != null && pose && !byName.has(String(c.name))) byName.set(String(c.name), pose);
    });
    var both = (stored || []).filter(function (c) { return c && byName.has(String(c.name)) && cameraPose(c); });
    if (both.length < 2) return 'fewer than 2 of its cameras are in this calibration';
    var was = both.map(cameraPose), are = both.map(function (c) { return byName.get(String(c.name)); });
    var R = matMul(transpose(are[0].R), was[0].R);
    var t = matVec(transpose(are[0].R), sub(was[0].t, are[0].t));
    for (var j = 0; j < both.length; j++) {
        var off = sub(add(matVec(R, cameraCentre(was[j])), t), cameraCentre(are[j]));
        var mm = Math.hypot(off[0], off[1], off[2]);
        if (!(mm <= CAGE_REBASE_MM)) return both[j].name + ' is ' + mm.toFixed(1) + ' mm from where its cameras put it';
        var M = matMul(transpose(matMul(was[j].R, transpose(R))), are[j].R);
        var deg = Math.acos(Math.max(-1, Math.min(1, (M[0][0] + M[1][1] + M[2][2] - 1) / 2))) * 180 / Math.PI;
        if (!(deg <= CAGE_REBASE_DEG)) return both[j].name + ' is turned ' + deg.toFixed(2) + '° from where its cameras put it';
    }
    return { R: R, t: t };
}

/**
 * The same cage with the world moved, X -> R·X + t (campy's `Cage.Moved`):
 * corners, up, every point's xyz (to 0.001), and its stored cameras (R_c·Rᵀ,
 * t_c − R_c'·t) so they still describe it. Its clicks are pixels: unchanged.
 * Every other key is kept.
 */
export function movedCage(cage, R, t) {
    var move = function (X) { return add(matVec(R, X), t); };
    var out = Object.assign({}, cage, {
        corners: cage.corners.map(move),
        up: matVec(R, cage.up),
    });
    if (cage.points) {
        out.points = cage.points.map(function (p) {
            return isVec3(p.xyz) ? Object.assign({}, p, { xyz: roundVec(move(p.xyz), 3) }) : Object.assign({}, p);
        });
    }
    if (cage.cameras) {
        out.cameras = cage.cameras.map(function (c) {
            var pose = cameraPose(c);
            if (!pose) return Object.assign({}, c);
            var Rn = matMul(pose.R, transpose(R));
            return Object.assign({}, c, {
                rotation: roundVec(rotationVector(Rn), 9),
                translation: roundVec(sub(pose.t, matVec(Rn, t)), 6),
            });
        });
    }
    return out;
}

/**
 * How far (px) the cage's corners, projected into `cameras`, land from their
 * clicks there, at worst (0: none clicked in them; campy's `ClickError`).
 */
export function cageClickError(cage, cameras) {
    var worst = 0, clicks = cage.clicks || {};
    (cameras || []).forEach(function (cam) {
        var pts = cam && clicks[cam.name];
        if (!pts) return;
        for (var k = 0; k < Math.min(pts.length, cage.corners.length); k++) {
            if (!pts[k]) continue;
            var uv = projectToPixel(cam, cage.corners[k]);
            var e = uv ? Math.hypot(uv[0] - pts[k][0], uv[1] - pts[k][1]) : Infinity;
            if (!(e <= worst)) worst = e;
        }
    });
    return worst;
}

/**
 * The cage for `cameras` (the session's), as campy's `Cage.For`: moved with
 * them when they are its own cameras moved rigidly (`cageRigidMove`; an
 * unmoved one, to the file's rounding, stays as it is), then checked by its
 * clicks: its corners must land within `reproj_px` + `CAGE_CHECK_PX` of them.
 * -> {cage, refused: null, moved, why} or {cage: null, refused: reason,
 * moved: false}. `why`: why it was not moved, when it has cameras and they
 * did not agree (it is then judged as it is).
 */
export function cageForCameras(cage, cameras) {
    var cur = cage, moved = false, why = null;
    if (cage.cameras) {
        var mv = cageRigidMove(cage.cameras, cameras);
        if (typeof mv === 'string') why = mv;
        else if (!(Math.hypot.apply(null, rotationVector(mv.R)) < 1e-6 && Math.hypot(mv.t[0], mv.t[1], mv.t[2]) < 1e-3)) {
            cur = movedCage(cage, mv.R, mv.t);
            moved = true;
        }
    }
    var worst = cageClickError(cur, cameras);
    if (worst > (cur.reproj_px || 0) + CAGE_CHECK_PX) {
        return { cage: null, refused: 'its corners land ' + (isFinite(worst) ? worst.toFixed(0) + ' px' : 'behind a camera, not')
            + ' from where they were clicked: drawn on another calibration', moved: false, why: why };
    }
    return { cage: cur, refused: null, moved: moved, why: why };
}

// ---- Define Planes, both ways (the spec's "In LUC3D's Define Planes") ----

/**
 * The cage as Define Planes state, in `pose/plane-serialization.js`'s on-disk
 * shapes, with the file's ids: {planeNodes, planes, planePlacements,
 * meshObject: {name: 'cage', planeIds}, dropped: [camera names clicked but not
 * in `cameras`]}.
 *   - a node per point (id, name, xyz, color, pin), a plane per plane
 *     (`points` -> `nodeIds`, a point the file does not list left out), with
 *     its outline as `edges`, a closed loop (`planeOutline`), so the cage
 *     draws as campy-live-view draws it: lines, not only nodes;
 *   - a placement per camera of `cameras`: each point clicked in it at its
 *     click; every plane with a point it shows is placed there, and its
 *     other points with a 3D position are written where they project, marked
 *     `derived` (reprojected, never a click), so the whole cage draws in
 *     every view, as campy-live-view draws it.
 * A version 1 file uses its box's points and planes (`cageArena`).
 *
 * @param {Object} cage - from `readCage`
 * @param {Object[]} cameras - the session's `Camera`s (their `name` is a view's)
 */
export function cageToPlaneData(cage, cameras) {
    var arena = cageArena(cage);
    var pts = arena.points, byId = new Map();
    pts.forEach(function (p) { byId.set(p.id, p); });
    var planeNodes = pts.map(function (p) {
        var n = { id: p.id, name: p.name };
        if (p.color) n.color = p.color;
        if (p.pin) n.pin = p.pin;
        if (isVec3(p.xyz)) n.xyz = p.xyz.slice();
        return n;
    });
    var planes = arena.planes.map(function (q) {
        var o = { id: q.id, name: q.name, nodeIds: q.points.filter(function (i, k, a) { return byId.has(i) && a.indexOf(i) === k; }) };
        o.edges = planeOutline(o.nodeIds, byId);
        if (q.color) o.color = q.color;
        return o;
    });
    var camNames = (cameras || []).map(function (c) { return c && c.name != null ? String(c.name) : null; });
    var dropped = new Set();
    pts.forEach(function (p) { Object.keys(p.clicks || {}).forEach(function (n) { if (camNames.indexOf(n) < 0) dropped.add(n); }); });
    var placements = [];
    (cameras || []).forEach(function (cam, ci) {
        var name = camNames[ci];
        if (name == null) return;
        // Every plane, in every camera that shows any of its points, as
        // Triangulate places a solved plane (`reprojectPlaneIntoUnplacedViews`):
        // the whole cage is drawn in every view, as campy-live-view draws it.
        var placed = planes;
        var entries = new Map();
        pts.forEach(function (p) { if (p.clicks && p.clicks[name]) entries.set(p.id, { n: p.id, xy: p.clicks[name].slice(0, 2) }); });
        var placedIds = [];
        placed.forEach(function (q) {
            var anyShown = false;
            q.nodeIds.forEach(function (i) {
                if (entries.has(i)) { anyShown = true; return; }
                var p = byId.get(i);
                if (!isVec3(p.xyz)) return;
                var uv = projectToPixel(cam, p.xyz);
                if (!uv || !isNum(uv[0]) || !isNum(uv[1])) return;
                entries.set(i, { n: i, xy: [uv[0], uv[1]], derived: true });
                anyShown = true;
            });
            if (anyShown) placedIds.push(q.id);
        });
        if (!placedIds.length && !entries.size) return;
        var rec = { view: name };
        if (placedIds.length) rec.planes = placedIds.sort(function (a, b) { return a - b; });
        var list = [];
        pts.forEach(function (p) { if (entries.has(p.id)) list.push(entries.get(p.id)); });
        if (list.length) rec.points = list;
        placements.push(rec);
    });
    return {
        planeNodes: planeNodes, planes: planes, planePlacements: placements,
        meshObject: { name: 'cage', planeIds: planes.map(function (q) { return q.id; }) },
        dropped: Array.from(dropped),
    };
}

/**
 * A plane's outline as node connections: a closed loop round the points
 * that are on its edge, in order, as campy draws a cage (the floor's ring,
 * each wall's four sides). With 3 or more points in 3D, the loop is the
 * convex hull of the points in the plane they span, so a point inside (the
 * floor's "origin") is left off and a wall listed corner, corner, top, top
 * in any order still draws as its sides. Points in a line, or without 3D,
 * keep the file's order. The cage file has no edges: saving ignores these.
 * -> [[id, id], ...], none for fewer than 2 points, one for 2.
 */
export function planeOutline(ids, byId) {
    var ring = ids.slice();
    var withXyz = ids.filter(function (i) { var p = byId.get(i); return p && isVec3(p.xyz); });
    if (withXyz.length >= 3) {
        var P = withXyz.map(function (i) { return byId.get(i).xyz; });
        var c = [0, 0, 0];
        P.forEach(function (p) { c = add(c, mul(p, 1 / P.length)); });
        var S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
        P.forEach(function (p) {
            var d = sub(p, c);
            for (var i = 0; i < 3; i++) for (var j = 0; j < 3; j++) S[i][j] += d[i] * d[j];
        });
        var vt = symEigen3(S).vectors;
        var h = hull(P.map(function (p) { var d = sub(p, c); return [dot(d, vt[0]), dot(d, vt[1])]; }));
        if (h.length >= 3) ring = h.map(function (k) { return withXyz[k]; });
    }
    if (ring.length < 2) return [];
    if (ring.length === 2) return [[ring[0], ring[1]]];
    return ring.map(function (id, k) { return [id, ring[(k + 1) % ring.length]]; });
}

/**
 * The cameras' poses as the cage file keeps them (campy's `CameraPoses`):
 * [{name, rotation (Rodrigues, to 1e-9), translation (to 1e-6)}].
 */
export function cameraPoses(cameras) {
    var out = [];
    (cameras || []).forEach(function (c) {
        var pose = cameraPose(c);
        if (!c || c.name == null || !pose) return;
        var r = c.rvec !== undefined ? c.rvec : c.rotation;
        if (r && !Array.isArray(r) && typeof r.length === 'number') r = Array.from(r);
        var rv = isVec3(r) ? r : rotationVector(pose.R);
        out.push({ name: String(c.name), rotation: roundVec(rv, 9), translation: roundVec(pose.t, 6) });
    });
    return out;
}

/**
 * A version 2 cage file from Define Planes state (the spec's mapping, campy's
 * `ArenaFromLuc3d` then `Cage.FromArena`): `lucid` holds
 * `pose/plane-serialization.js`'s shapes {planeNodes, planes,
 * planePlacements} (one session's placements, its views named as its
 * cameras).
 *   - a point per node with a 3D position (id, name, xyz, color, pin), its
 *     clicks the 2D it was placed at in each view (not `derived`, not `off`);
 *   - a plane per plane, `role` from its name (`planeRole`), its points the
 *     nodes listed (a node without 3D left out);
 *   - `cameras`: the session's;
 *   - the box made again from the floor and walls (`boxFromArena`), and how
 *     far its corners land from their clicks (`reproj_px`, to 0.01 px);
 *   - `made: "luc3d"`.
 * Throws an Error (from `boxFromArena`) when there is no floor to make a box
 * from. `opts.margin` (else 30), `opts.by`.
 *
 * @returns {Object} the file's content, keys in campy's order
 */
export function cageFileFromPlaneData(lucid, cameras, opts) {
    var o = opts || {};
    var nodes = Array.isArray(lucid && lucid.planeNodes) ? lucid.planeNodes : [];
    var planesIn = Array.isArray(lucid && lucid.planes) ? lucid.planes : [];
    var clicks = new Map();
    (Array.isArray(lucid && lucid.planePlacements) ? lucid.planePlacements : []).forEach(function (rec) {
        if (!rec || typeof rec.view !== 'string') return;
        (rec.points || []).forEach(function (pt) {
            if (!pt || pt.derived || pt.off || !isXY(pt.xy)) return;
            if (!clicks.has(pt.n)) clicks.set(pt.n, {});
            clicks.get(pt.n)[rec.view] = [+pt.xy[0], +pt.xy[1]];
        });
    });
    var points = [], have = new Set();
    nodes.forEach(function (n) {
        if (!n || !isVec3(n.xyz)) return;
        var p = { id: n.id, name: n.name || 'node ' + n.id, xyz: n.xyz.map(Number) };
        if (clicks.has(n.id)) p.clicks = clicks.get(n.id);
        if (n.color) p.color = n.color;
        if (n.pin === 'plane-locked' || n.pin === 'locked') p.pin = n.pin;
        points.push(p);
        have.add(n.id);
    });
    var planes = planesIn.map(function (pl) {
        var q = { id: pl.id, name: pl.name || 'plane ' + pl.id, role: planeRole(pl.name),
            points: (pl.nodeIds || []).filter(function (i) { return have.has(i); }) };
        if (pl.color) q.color = pl.color;
        return q;
    });
    var poses = cameraPoses(cameras);
    var box = boxFromArena(points, planes, poses.length ? poses : null);
    var cage = { corners: box.corners, up: box.up, height: box.height, clicks: box.clicks, reproj_px: 0 };
    var err = cageClickError(cage, cameras);
    var out = {
        kind: CAGE_KIND, version: CAGE_VERSION, units: CAGE_UNITS,
        corners: box.corners.map(function (p) { return roundVec(p, 3); }),
        up: roundVec(box.up, 6), height: box.height,
        margin: isNum(o.margin) ? o.margin : CAGE_MARGIN,
        clicks: box.clicks, reproj_px: isFinite(err) ? round(err, 2) : null,
        points: points, planes: planes,
    };
    if (poses.length) out.cameras = poses;
    out.made = 'luc3d';
    out.by = o.by || 'LUC3D Define Planes';
    return out;
}
