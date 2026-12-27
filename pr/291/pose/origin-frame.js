// pose/origin-frame.js — the payload of the whole Define Planes feature.
//
// Turns "this annotated node is the origin, and +Z points THAT way" into the
// translation + rotation that re-express the calibration's world frame in the
// user's frame. Everything upstream (plane skeletons, placements,
// triangulation, plane fit, 3D node dragging) exists to produce the two
// inputs this module consumes: a point and a direction.
//
// DOM-free and dependency-free on purpose — this is the part worth testing
// directly, and the part a later step will want to call from a save path.
//
// CONVENTION (stated once, used everywhere):
//
//     p_new = R · p_old + t,    t = −R · origin
//
// `R`'s ROWS are the new frame's axes expressed in old-world coordinates, so
// `R · v` gives a world vector's components in the new frame. `t` is the
// translation of that mapping — NOT the origin's position. Both are reported,
// because they answer different questions and confusing them silently flips a
// sign: `origin` is "where the new origin sits in the old frame", `t` is "what
// to add after rotating". The inverse is `p_old = Rᵀ · p_new + origin`.

/** Squared length of a 3-vector. @private */
function len2(v) {
    return v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
}

/** Unit-length copy of `v`, or null if it is too short to have a direction. */
export function normalize3(v) {
    if (!v || v.length < 3) return null;
    if (!isFinite(v[0]) || !isFinite(v[1]) || !isFinite(v[2])) return null;
    var n = Math.sqrt(len2(v));
    if (!(n > 1e-12)) return null;
    return [v[0] / n, v[1] / n, v[2] / n];
}

/** Cross product a × b. */
export function cross3(a, b) {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ];
}

/** Dot product a · b. */
export function dot3(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/**
 * Build a right-handed frame from an origin point and a +Z direction.
 *
 * Z is what the user chose. X and Y are NOT — the user gave no in-plane
 * reference, so they have to be derived, and the derivation must be
 * deterministic or the same two clicks would produce a different rotation each
 * time. X is the old world +X projected onto the plane and renormalized
 * (Gram-Schmidt), falling back to old +Y when Z is within ~26° of X and the
 * projection would be numerically unstable. Y = Z × X closes the right-handed
 * triple.
 *
 * That choice fixes the roll about Z arbitrarily but consistently. If a later
 * step needs a meaningful X (say, "the direction of this plane edge"), it
 * belongs here as an optional hint rather than as a re-derivation elsewhere.
 *
 * @param {number[]} origin - new origin, in old-world coordinates
 * @param {number[]} zAxis - desired +Z direction (need not be unit length)
 * @param {number[]} [xHint] - optional in-plane direction to prefer for +X
 * @returns {{origin:number[], xAxis:number[], yAxis:number[], zAxis:number[],
 *            R:number[][], translation:number[], rotationVector:number[],
 *            axis:number[], angleDeg:number, angleRad:number}|null}
 *   null if the inputs do not define a frame (non-finite, or a zero-length Z).
 */
export function buildOriginFrame(origin, zAxis, xHint) {
    if (!origin || origin.length < 3) return null;
    if (!isFinite(origin[0]) || !isFinite(origin[1]) || !isFinite(origin[2])) return null;

    var z = normalize3(zAxis);
    if (!z) return null;

    // Pick the seed for X. `xHint` wins when it is usable; otherwise world +X,
    // or world +Y when X is too close to Z for the projection to be stable.
    var seed = null;
    if (xHint) {
        var h = normalize3(xHint);
        if (h && Math.abs(dot3(h, z)) < 0.9) seed = h;
    }
    if (!seed) seed = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];

    var d = dot3(seed, z);
    var x = normalize3([seed[0] - d * z[0], seed[1] - d * z[1], seed[2] - d * z[2]]);
    if (!x) return null;
    var y = cross3(z, x);

    // Rows are the new axes in old-world coords: (R·v)_i = axis_i · v.
    var R = [x.slice(), y.slice(), z.slice()];
    var t = [
        -(R[0][0] * origin[0] + R[0][1] * origin[1] + R[0][2] * origin[2]),
        -(R[1][0] * origin[0] + R[1][1] * origin[1] + R[1][2] * origin[2]),
        -(R[2][0] * origin[0] + R[2][1] * origin[1] + R[2][2] * origin[2]),
    ];

    var aa = rotationMatrixToAxisAngle(R);
    return {
        origin: [origin[0], origin[1], origin[2]],
        xAxis: x, yAxis: y, zAxis: z,
        R: R,
        translation: t,
        rotationVector: [aa.axis[0] * aa.angleRad, aa.axis[1] * aa.angleRad, aa.axis[2] * aa.angleRad],
        axis: aa.axis,
        angleRad: aa.angleRad,
        angleDeg: aa.angleRad * 180 / Math.PI,
    };
}

/**
 * Axis-angle (Rodrigues) form of a 3x3 rotation matrix.
 *
 * Goes through the quaternion, built from its largest component, so a matrix
 * written with a few digits loses no more than its own rounding at any angle.
 * The angle from acos(trace) does: near 0 and 180 degrees it turned a matrix
 * rounded to 8 digits into another rotation (a 180-degree camera's image 800 px
 * off), and a camera looking straight down sits near 180.
 *
 * No rotation has no axis: returns +X and 0, which makes the rotation vector
 * the zero vector.
 *
 * @param {number[][]} R - 3x3, rows-major
 * @returns {{axis:number[], angleRad:number}} the angle in [0, pi]
 */
export function rotationMatrixToAxisAngle(R) {
    var trace = R[0][0] + R[1][1] + R[2][2];
    var i = 0;
    if (R[1][1] > R[i][i]) i = 1;
    if (R[2][2] > R[i][i]) i = 2;

    // The quaternion (w, v), up to a positive factor.
    var w = 1 + trace;
    var v = [R[2][1] - R[1][2], R[0][2] - R[2][0], R[1][0] - R[0][1]];
    if (R[i][i] > trace) {
        var j = (i + 1) % 3, k = (i + 2) % 3;
        w = v[i];
        v[i] = 1 + R[i][i] - R[j][j] - R[k][k];
        v[j] = R[j][i] + R[i][j];
        v[k] = R[k][i] + R[i][k];
        // (w, v) and (-w, -v) are one rotation; w >= 0 is the angle up to pi.
        if (w < 0) { w = -w; v = [-v[0], -v[1], -v[2]]; }
    }

    var angle = 2 * Math.atan2(Math.sqrt(dot3(v, v)), w);
    if (angle < 1e-9) return { axis: [1, 0, 0], angleRad: 0 };
    return { axis: normalize3(v) || [1, 0, 0], angleRad: angle };
}

/**
 * A matrix further than this (largest entry) from the rotation it converts to is not a
 * rotation. One printed with 2 decimals is up to 0.016 off, a mirrored one at least 0.6.
 */
var NOT_A_ROTATION = 2e-2;

/**
 * A camera's rotation as the 3 numbers (Rodrigues vector) a `.slp` holds.
 *
 * A calibration may give it as a 3x3 matrix, and a `Camera` keeps it as given;
 * Python sleap-io refuses a whole file for one such camera. 3 numbers come back
 * as they are, the same array. So does a matrix that is not a rotation (mirrored,
 * or scaled by more than 2 %): no 3 numbers hold it, and the nearest would move
 * the camera with no word. One printed with few decimals is a rotation, and turns
 * by no more than its rounding.
 *
 * @param {number[]|number[][]|null|undefined} rotation - `Camera.rvec`
 * @returns {number[]|number[][]|null|undefined}
 */
export function rotationVectorOf(rotation) {
    if (!rotation || rotation.length !== 3 || !Array.prototype.every.call(rotation, Array.isArray)) return rotation;
    var aa = rotationMatrixToAxisAngle(rotation);
    var back = rotationAboutAxis(aa.axis, aa.angleRad);
    if (!back) return rotation;
    for (var r = 0; r < 3; r++) {
        for (var c = 0; c < 3; c++) {
            if (!(Math.abs(back[r][c] - rotation[r][c]) <= NOT_A_ROTATION)) return rotation;
        }
    }
    return [aa.axis[0] * aa.angleRad, aa.axis[1] * aa.angleRad, aa.axis[2] * aa.angleRad];
}

/**
 * Rotation matrix for `angleRad` about `axis`, the exact inverse of
 * `rotationMatrixToAxisAngle` — so the two are tested against each other and
 * neither can drift from the module's convention on its own.
 *
 * Rodrigues: `R = I + sin(t)·K + (1 - cos(t))·K²`, where `K` is the
 * skew-symmetric matrix of the UNIT axis. Row-major and applied as `R · v`,
 * like every other matrix here. The sense is right-handed: looking along `axis`
 * towards the origin, a positive angle turns counter-clockwise.
 *
 * The same formula already appears inline in `Camera.rotationMatrix`
 * (`pose/pose-data.js`), which bakes the angle into the vector's magnitude for
 * OpenCV-style `rvec` extrinsics. That one stays where it is; this is the
 * separate-axis-and-angle form the plane tools need, and it lives here because
 * this module already owns the convention and has no dependencies.
 *
 * @param {number[]} axis - need not be unit; normalized internally.
 * @param {number} angleRad
 * @returns {number[][]|null} 3x3 row-major, or null for a zero-length or
 *   non-finite axis — an arbitrary rotation is never invented.
 */
export function rotationAboutAxis(axis, angleRad) {
    var k = normalize3(axis);
    if (!k || !isFinite(angleRad)) return null;

    var c = Math.cos(angleRad);
    var s = Math.sin(angleRad);
    var t = 1 - c;
    var x = k[0], y = k[1], z = k[2];

    // Written out rather than multiplying K by K: the closed form is exactly
    // orthonormal for a unit axis, where two chained matrix products would
    // accumulate a little error in every entry.
    return [
        [t * x * x + c,     t * x * y - s * z, t * x * z + s * y],
        [t * x * y + s * z, t * y * y + c,     t * y * z - s * x],
        [t * x * z - s * y, t * y * z + s * x, t * z * z + c],
    ];
}

/**
 * `R · v` for a row-major 3x3 and a 3-vector, with no translation — what
 * rotating a DIRECTION (a plane normal, say) needs, as opposed to
 * `applyOriginFrame`, which is an affine map of a POINT.
 * @param {number[][]} R @param {number[]} v @returns {number[]}
 */
export function mulMat3Vec3(R, v) {
    return [
        R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2],
        R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2],
        R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2],
    ];
}

/**
 * Express an old-world point in the frame: `p_new = R · p_old + t`.
 * @param {Object} frame - from `buildOriginFrame`
 * @param {number[]} p
 * @returns {number[]}
 */
export function applyOriginFrame(frame, p) {
    var R = frame.R, t = frame.translation;
    return [
        R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2] + t[0],
        R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2] + t[1],
        R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2] + t[2],
    ];
}

/**
 * A campy cage (`session.campyCage`, as `parseCampyCage` reads it) expressed
 * in the frame: corners are points (`applyOriginFrame`), `up` is a direction
 * (`mulMat3Vec3`); height and margin are lengths and stay. The cage lives in
 * its calibration's world, so it moves wherever the calibration does: Set as
 * New Calibration (`planOriginRebase`) and Export New Calibration both write
 * this one beside the re-based calibration. A new object; null for no cage.
 * @param {?Object} cage @param {Object} frame - from `buildOriginFrame`
 * @returns {?Object}
 */
export function cageInOriginFrame(cage, frame) {
    if (!cage) return null;
    return Object.assign({}, cage, {
        corners: cage.corners.map(function (p) { return applyOriginFrame(frame, p); }),
        up: mulMat3Vec3(frame.R, cage.up),
    });
}

/**
 * The inverse: `p_old = Rᵀ · p_new + origin`.
 * @param {Object} frame - from `buildOriginFrame`
 * @param {number[]} q
 * @returns {number[]}
 */
export function unapplyOriginFrame(frame, q) {
    var R = frame.R, o = frame.origin;
    return [
        R[0][0] * q[0] + R[1][0] * q[1] + R[2][0] * q[2] + o[0],
        R[0][1] * q[0] + R[1][1] * q[1] + R[2][1] * q[2] + o[1],
        R[0][2] * q[0] + R[1][2] * q[1] + R[2][2] * q[2] + o[2],
    ];
}

/**
 * Re-express a camera's extrinsics in the frame — the calibration half of the
 * origin change.
 *
 * `setOriginFrame` moves only what is DRAWN; the annotation keeps its
 * calibration-world coordinates, on purpose (see `ui/origin-definition.js`).
 * That leaves one artifact still speaking the old frame: the calibration
 * itself. A downstream tool handed the user's 3D points and the ORIGINAL
 * `calibration.toml` would reproject them against the wrong world, so the file
 * has to be rewritten rather than the points.
 *
 * The derivation, since getting it backwards silently produces a calibration
 * that still almost works (it reprojects, just onto the wrong world):
 *
 *     p_cam = R_cam · p_old + t_cam          (what the file says today)
 *     p_old = Rᵀ · p_new + origin            (`unapplyOriginFrame`)
 *   ⇒ p_cam = (R_cam · Rᵀ) · p_new + (R_cam · origin + t_cam)
 *
 * So the new rotation is `R_cam · Rᵀ` and the new translation is
 * `R_cam · origin + t_cam`. Note the translation is built from `frame.origin`,
 * NOT from `frame.translation` — the two differ by a rotation (`t = −R·origin`)
 * and substituting one for the other is the mistake this comment exists to
 * prevent.
 *
 * Intrinsics and distortion are untouched: an origin change moves the world,
 * not the lens.
 *
 * @param {number[][]} camR - 3x3 world→camera rotation (`Camera.rotationMatrix`)
 * @param {number[]} camT - 3-element world→camera translation (`Camera.tvec`)
 * @param {Object} frame - from `buildOriginFrame`
 * @returns {{R:number[][], rvec:number[], tvec:number[]}|null} null on
 *   non-finite or malformed input — a wrong calibration is worse than none.
 */
export function rebaseExtrinsics(camR, camT, frame) {
    if (!camR || camR.length < 3 || !camT || camT.length < 3) return null;
    if (!frame || !frame.R || !frame.origin) return null;
    for (var i = 0; i < 3; i++) {
        if (!camR[i] || camR[i].length < 3) return null;
        for (var j = 0; j < 3; j++) if (!isFinite(camR[i][j])) return null;
        if (!isFinite(camT[i])) return null;
    }

    var R = frame.R, o = frame.origin;

    // R_new = camR · Rᵀ. Rᵀ's (k, c) entry is R[c][k], hence the transposed
    // index on the right-hand factor.
    var Rn = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (var r = 0; r < 3; r++) {
        for (var c = 0; c < 3; c++) {
            var s = 0;
            for (var k = 0; k < 3; k++) s += camR[r][k] * R[c][k];
            Rn[r][c] = s;
        }
    }

    var tn = [
        camR[0][0] * o[0] + camR[0][1] * o[1] + camR[0][2] * o[2] + camT[0],
        camR[1][0] * o[0] + camR[1][1] * o[1] + camR[1][2] * o[2] + camT[1],
        camR[2][0] * o[0] + camR[2][1] * o[1] + camR[2][2] * o[2] + camT[2],
    ];

    var aa = rotationMatrixToAxisAngle(Rn);
    return {
        R: Rn,
        rvec: [aa.axis[0] * aa.angleRad, aa.axis[1] * aa.angleRad, aa.axis[2] * aa.angleRad],
        tvec: tn,
    };
}
