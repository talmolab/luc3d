/**
 * test-origin-frame.mjs — the origin transform, tested away from the UI.
 *
 * `pose/origin-frame.js` is the payload of the whole Define Planes feature: it
 * turns "this corner is the origin, +Z points that way" into the translation +
 * rotation that re-express the calibration frame in the user's frame. The e2e
 * (`tests/e2e/define-plane-mode.mjs` section 14) drives it through the wizard,
 * which covers the happy path but only ever exercises ONE geometry. The failure
 * modes here are numerical and live in the branches the wizard rarely reaches:
 * the 180-degree case, the near-parallel X fallback, and degenerate input.
 *
 * ESM, so `tests/run-mjs-tests.mjs` picks it up automatically. The module is
 * dependency-free by design, so it imports directly with no DOM and no stubs.
 */

import {
    buildOriginFrame, rotationMatrixToAxisAngle, rotationAboutAxis, mulMat3Vec3,
    applyOriginFrame, unapplyOriginFrame, rebaseExtrinsics, normalize3, cross3, dot3, cageInOriginFrame,
} from '../pose/origin-frame.js';
import * as originFrame from '../pose/origin-frame.js';   // by name below: a missing export fails its own checks

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg); }
};
const near = (a, b, tol) => Math.abs(a - b) <= (tol === undefined ? 1e-12 : tol);
const vnear = (a, b, tol) => a.length === b.length && a.every((v, i) => near(v, b[i], tol));

/** A frame is only a frame if R is orthonormal and right-handed. */
function assertProperFrame(f, label) {
    const R = f.R;
    const orthonormal = [0, 1, 2].every(i => near(dot3(R[i], R[i]), 1))
        && near(dot3(R[0], R[1]), 0) && near(dot3(R[1], R[2]), 0) && near(dot3(R[0], R[2]), 0);
    check(orthonormal, `${label}: R is orthonormal`);
    const det = R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1])
        - R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0])
        + R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);
    check(near(det, 1), `${label}: R is right-handed (det ${det.toFixed(15)})`);
    // The whole point: the picked corner IS the new origin.
    check(vnear(applyOriginFrame(f, f.origin), [0, 0, 0], 1e-9),
        `${label}: the origin maps to (0,0,0)`);
}

console.log('\n1. The identity case (already the world frame)');
{
    const f = buildOriginFrame([0, 0, 0], [0, 0, 1]);
    assertProperFrame(f, 'identity');
    check(vnear(f.xAxis, [1, 0, 0]) && vnear(f.yAxis, [0, 1, 0]) && vnear(f.zAxis, [0, 0, 1]),
        'the axes come back as the world axes');
    check(vnear(f.translation, [0, 0, 0]), 't is zero');
    check(near(f.angleDeg, 0), `the rotation angle is 0 (got ${f.angleDeg})`);
    check(vnear(f.rotationVector, [0, 0, 0]),
        'the rotation vector is exactly zero, not an arbitrary axis times ~0');
}

console.log('\n2. Pure translation');
{
    const O = [10, -20, 30];
    const f = buildOriginFrame(O, [0, 0, 1]);
    assertProperFrame(f, 'translated');
    check(vnear(f.origin, O), 'the origin is reported in old-world coordinates');
    // t = -R*origin, which for R = I is just -origin. The two are DIFFERENT
    // vectors in general and confusing them silently flips a sign.
    check(vnear(f.translation, [-10, 20, -30]), 't = -R*origin, not the origin itself');
    check(vnear(applyOriginFrame(f, [11, -20, 30]), [1, 0, 0]),
        'a point 1mm along +x lands at (1,0,0)');
}

console.log('\n3. The 180-degree case (the branch the generic formula divides by zero on)');
{
    // +Z flipped: exactly the "user picked the blue arrow" case.
    const f = buildOriginFrame([1, 2, 3], [0, 0, -1]);
    assertProperFrame(f, '180deg');
    check(near(f.angleDeg, 180, 1e-9), `the angle is 180 (got ${f.angleDeg})`);
    check(near(Math.hypot(...f.axis), 1), 'the axis is still unit length');
    // A pi rotation's axis must be perpendicular to the flip.
    check(near(dot3(f.axis, [0, 0, 1]), 0, 1e-9),
        'the axis is perpendicular to the flipped Z, as a pi rotation requires');
    check(vnear(f.zAxis, [0, 0, -1]), '+Z is the direction that was asked for');
}

console.log('\n4. The near-parallel fallback for +X');
{
    // Z along world +X: projecting world +X onto the plane would be degenerate.
    const f = buildOriginFrame([0, 0, 0], [1, 0, 0]);
    assertProperFrame(f, 'z-along-x');
    check(near(dot3(f.xAxis, f.zAxis), 0, 1e-15),
        'X is still perpendicular to Z (the fallback seed was used)');
    check(near(Math.hypot(...f.xAxis), 1), 'and still unit length');

    // Just inside the switch-over, where the projection is still usable.
    const tilt = normalize3([0.85, 0, Math.sqrt(1 - 0.85 * 0.85)]);
    const g = buildOriginFrame([0, 0, 0], tilt);
    assertProperFrame(g, 'near-threshold');
    check(near(dot3(g.xAxis, g.zAxis), 0, 1e-15), 'X stays perpendicular either side of the switch');
}

console.log('\n5. A tilted plane, end to end');
{
    const z = normalize3([0.3, -0.5, 0.81]);
    const O = [12.5, -7.25, 301.75];
    const f = buildOriginFrame(O, z);
    assertProperFrame(f, 'tilted');
    check(vnear(f.zAxis, z, 1e-15), '+Z is exactly the requested direction, normalized');
    check(vnear(f.yAxis, cross3(f.zAxis, f.xAxis), 1e-15), 'Y = Z x X closes the triple');

    // Anything on the plane through O with normal z must land at w = 0.
    const inPlane = [
        [O[0] + f.xAxis[0] * 40, O[1] + f.xAxis[1] * 40, O[2] + f.xAxis[2] * 40],
        [O[0] + f.yAxis[0] * -17, O[1] + f.yAxis[1] * -17, O[2] + f.yAxis[2] * -17],
    ];
    const worstW = Math.max(...inPlane.map(p => Math.abs(applyOriginFrame(f, p)[2])));
    check(worstW < 1e-12, `in-plane points land at z=0 (worst ${worstW.toExponential(2)})`);

    // A point one unit along the normal is at exactly z = 1: the transform is
    // rigid, so distances are preserved.
    const off = [O[0] + z[0] * 5, O[1] + z[1] * 5, O[2] + z[2] * 5];
    check(vnear(applyOriginFrame(f, off), [0, 0, 5], 1e-12),
        '5mm along the normal lands at (0,0,5) — the transform is rigid');

    // Round-trip.
    const probe = [-88.125, 4.5, 210.0625];
    check(vnear(unapplyOriginFrame(f, applyOriginFrame(f, probe)), probe, 1e-9),
        'apply then unapply is the identity');
    // Rigidity, stated directly: distances survive.
    const a = [1, 2, 3], b = [-4, 5, -6];
    const dBefore = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    const qa = applyOriginFrame(f, a), qb = applyOriginFrame(f, b);
    const dAfter = Math.hypot(qa[0] - qb[0], qa[1] - qb[1], qa[2] - qb[2]);
    check(near(dBefore, dAfter, 1e-12), `distances are preserved (${dBefore} vs ${dAfter})`);
}

console.log('\n6. The rotation vector really is the rotation');
{
    const f = buildOriginFrame([0, 0, 0], normalize3([0.2, 0.4, 0.9]));
    const aa = rotationMatrixToAxisAngle(f.R);
    check(near(Math.hypot(...f.rotationVector), aa.angleRad, 1e-12),
        'its magnitude is the rotation angle in radians');
    check(vnear(f.axis, aa.axis, 1e-12), 'its direction is the rotation axis');
    check(near(f.angleDeg, f.angleRad * 180 / Math.PI, 1e-12), 'degrees and radians agree');
    // Rodrigues: rotating the axis by the rotation leaves it fixed.
    const spun = [
        dot3(f.R[0], f.axis), dot3(f.R[1], f.axis), dot3(f.R[2], f.axis),
    ];
    check(vnear(spun, f.axis, 1e-12), 'R leaves its own axis fixed');
}

console.log('\n7. Degenerate input is refused, not guessed at');
{
    check(buildOriginFrame([0, 0, 0], [0, 0, 0]) === null,
        'a zero-length +Z has no direction, so there is no frame');
    check(buildOriginFrame([0, 0, 0], [1e-20, 0, 0]) === null,
        'and neither does a vanishingly short one');
    check(buildOriginFrame([NaN, 0, 0], [0, 0, 1]) === null, 'a non-finite origin is refused');
    check(buildOriginFrame([0, 0, 0], [0, NaN, 1]) === null, 'a non-finite +Z is refused');
    check(buildOriginFrame(null, [0, 0, 1]) === null, 'a missing origin is refused');
    check(buildOriginFrame([0, 0], [0, 0, 1]) === null, 'a 2D origin is refused');
    check(normalize3([0, 0, 0]) === null, 'normalize3 refuses the zero vector');
}

console.log('\n8. An in-plane hint steers +X when it is usable');
{
    const z = [0, 0, 1];
    // A hint 45 degrees round from world +X, in the plane.
    const f = buildOriginFrame([0, 0, 0], z, [1, 1, 0]);
    check(vnear(f.xAxis, normalize3([1, 1, 0]), 1e-15), 'a usable hint becomes +X');
    assertProperFrame(f, 'hinted');
    // A hint along Z has no in-plane component, so it must be ignored rather
    // than producing a zero-length X.
    const g = buildOriginFrame([0, 0, 0], z, [0, 0, 1]);
    check(g !== null && vnear(g.xAxis, [1, 0, 0]),
        'a hint parallel to Z is ignored and the default seed is used');
}

console.log('\n9. rotationAboutAxis is the inverse of rotationMatrixToAxisAngle');
{
    // A proper rotation: orthonormal rows, det +1, and its own axis fixed.
    const assertProperRotation = (R, label) => {
        check(R !== null, label + ': built');
        if (!R) return;
        for (let i = 0; i < 3; i++) {
            check(near(dot3(R[i], R[i]), 1, 1e-14), label + ': row ' + i + ' is unit');
        }
        check(near(dot3(R[0], R[1]), 0, 1e-14), label + ': rows 0,1 orthogonal');
        check(near(dot3(R[0], R[2]), 0, 1e-14), label + ': rows 0,2 orthogonal');
        check(near(dot3(R[1], R[2]), 0, 1e-14), label + ': rows 1,2 orthogonal');
        const det = dot3(R[0], cross3(R[1], R[2]));
        check(near(det, 1, 1e-14), label + ': det = +1 (a rotation, not a reflection)');
    };

    // Round trip through the axis-angle form, over axes and angles that hit
    // every branch of rotationMatrixToAxisAngle including the pi case.
    const axes = [[0, 0, 1], [1, 0, 0], [0, 1, 0], [1, 1, 0], [-2, 3, 6]];
    const angles = [0.1, Math.PI / 6, Math.PI / 2, 2.4, Math.PI - 1e-3];
    for (const a of axes) {
        const u = normalize3(a);
        for (const th of angles) {
            const R = rotationAboutAxis(a, th);
            assertProperRotation(R, 'axis ' + JSON.stringify(a) + ' @ ' + th.toFixed(3));
            const aa = rotationMatrixToAxisAngle(R);
            check(near(aa.angleRad, th, 1e-9),
                'angle survives the round trip (' + th.toFixed(3) + ')');
            // The axis may come back negated together with the angle; both
            // describe the same rotation, so compare up to that sign.
            const sameAxis = vnear(aa.axis, u, 1e-9);
            const flipped = vnear(aa.axis, u.map(v => -v), 1e-9);
            check(sameAxis || flipped, 'axis survives the round trip up to sign');
        }
    }

    // The defining property: the axis itself does not move.
    const R1 = rotationAboutAxis([1, 2, 3], 0.77);
    const u1 = normalize3([1, 2, 3]);
    check(vnear(mulMat3Vec3(R1, u1), u1, 1e-14), 'the axis is fixed by its own rotation');

    // A concrete, hand-checkable case: +90 deg about +Z sends +X to +Y
    // (right-handed, counter-clockwise looking down the axis at the origin).
    const Rz = rotationAboutAxis([0, 0, 1], Math.PI / 2);
    check(vnear(mulMat3Vec3(Rz, [1, 0, 0]), [0, 1, 0], 1e-15), '+90 about +Z: +X -> +Y');
    check(vnear(mulMat3Vec3(Rz, [0, 1, 0]), [-1, 0, 0], 1e-15), '+90 about +Z: +Y -> -X');
    check(vnear(mulMat3Vec3(Rz, [0, 0, 1]), [0, 0, 1], 1e-15), '+90 about +Z: +Z fixed');

    // Composition: two halves equal the whole, so the sense is consistent.
    const half = rotationAboutAxis([0, 1, 0], 0.5);
    const whole = rotationAboutAxis([0, 1, 0], 1.0);
    const v = [0.3, -0.7, 1.1];
    check(vnear(mulMat3Vec3(half, mulMat3Vec3(half, v)), mulMat3Vec3(whole, v), 1e-14),
        'rotating twice by t equals once by 2t');

    // Rotation preserves length and angle — it is what makes moving a plane
    // rigid rather than a deformation.
    const w = [2, -3, 5];
    check(near(dot3(mulMat3Vec3(R1, w), mulMat3Vec3(R1, w)), dot3(w, w), 1e-12),
        'length is preserved');

    // A zero angle is the identity, not a near-identity.
    const R0 = rotationAboutAxis([0, 0, 1], 0);
    check(vnear(R0[0], [1, 0, 0]) && vnear(R0[1], [0, 1, 0]) && vnear(R0[2], [0, 0, 1]),
        'a zero angle gives exactly the identity');

    // Degenerate input is refused rather than guessed at, matching normalize3.
    check(rotationAboutAxis([0, 0, 0], 1) === null, 'a zero-length axis is refused');
    check(rotationAboutAxis([1, 0, 0], NaN) === null, 'a non-finite angle is refused');
    check(rotationAboutAxis(null, 1) === null, 'a missing axis is refused');
    check(rotationAboutAxis([NaN, 0, 1], 1) === null, 'a non-finite axis is refused');
}

console.log('\n10. rebaseExtrinsics — the calibration half of the origin change');
{
    // The invariant that makes the whole thing correct, and the only one worth
    // testing: a point projects to the SAME camera coordinates whether you use
    //   (old extrinsics, old-world point)  or  (new extrinsics, new-frame point).
    // Everything else about the rewrite is bookkeeping.
    const project = (R, t, p) => [
        R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2] + t[0],
        R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2] + t[1],
        R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2] + t[2],
    ];

    // A camera that is neither axis-aligned nor at the origin, so a dropped or
    // transposed rotation cannot pass by coincidence.
    const camR = rotationAboutAxis([0.3, -0.8, 0.5], 1.17);
    const camT = [140, -35, 900];
    // …and a frame that both moves and turns.
    const f = buildOriginFrame([-10.5, 11.25, 1216.5], [0.2, -0.31, 0.93]);

    const reb = rebaseExtrinsics(camR, camT, f);
    check(reb !== null, 'a well-formed camera and frame give a result');

    const probes = [
        [0, 0, 0], [1, 2, 3], [-400, 250, 90], [12.5, -7.25, 1300], [1e4, -1e4, 1e4],
    ];
    let worst = 0;
    for (const p of probes) {
        const before = project(camR, camT, p);
        const after = project(reb.R, reb.tvec, applyOriginFrame(f, p));
        for (let i = 0; i < 3; i++) worst = Math.max(worst, Math.abs(before[i] - after[i]));
    }
    check(worst < 1e-8,
        `the re-based camera sees every probe point unmoved (worst ${worst.toExponential(2)} mm)`);

    // The new rotation is still a rotation — a camera whose extrinsics have
    // drifted off SO(3) reprojects subtly wrong everywhere rather than failing.
    const Rn = reb.R;
    check([0, 1, 2].every(i => near(dot3(Rn[i], Rn[i]), 1, 1e-12))
        && near(dot3(Rn[0], Rn[1]), 0, 1e-12)
        && near(dot3(Rn[1], Rn[2]), 0, 1e-12)
        && near(dot3(Rn[0], Rn[2]), 0, 1e-12),
        'the re-based rotation is orthonormal');

    // `rvec` and `R` are the same rotation in two notations, because the TOML
    // writer picks between them based on the source file's shape.
    check(vnear(mulMat3Vec3(rotationAboutAxis(reb.rvec, Math.hypot(...reb.rvec)), [0.4, 0.5, 0.77]),
                mulMat3Vec3(Rn, [0.4, 0.5, 0.77]), 1e-12),
        'the returned rvec and R are the same rotation');

    // The translation is built from `frame.origin`, NOT `frame.translation` —
    // the two differ by a rotation and substituting one silently offsets every
    // camera. Pinned by the closed form.
    check(vnear(reb.tvec, [
        camR[0][0] * f.origin[0] + camR[0][1] * f.origin[1] + camR[0][2] * f.origin[2] + camT[0],
        camR[1][0] * f.origin[0] + camR[1][1] * f.origin[1] + camR[1][2] * f.origin[2] + camT[1],
        camR[2][0] * f.origin[0] + camR[2][1] * f.origin[1] + camR[2][2] * f.origin[2] + camT[2],
    ], 1e-9), 't_new = camR * origin + t_old');
    check(!vnear(reb.tvec, [
        camR[0][0] * f.translation[0] + camR[0][1] * f.translation[1] + camR[0][2] * f.translation[2] + camT[0],
        camR[1][0] * f.translation[0] + camR[1][1] * f.translation[1] + camR[1][2] * f.translation[2] + camT[1],
        camR[2][0] * f.translation[0] + camR[2][1] * f.translation[1] + camR[2][2] * f.translation[2] + camT[2],
    ], 1e-6), 'NEGATIVE CONTROL: using frame.translation instead gives a different answer');

    // An identity frame must leave the calibration byte-for-byte alone, or
    // "define an origin at the calibration origin" would perturb every camera.
    const idf = buildOriginFrame([0, 0, 0], [0, 0, 1]);
    const same = rebaseExtrinsics(camR, camT, idf);
    check(vnear(same.tvec, camT, 1e-12)
        && [0, 1, 2].every(i => vnear(same.R[i], camR[i], 1e-12)),
        'the identity frame leaves the extrinsics unchanged');

    // Degenerate input is refused rather than returning a plausible-looking
    // calibration — a wrong calibration is worse than no file.
    check(rebaseExtrinsics(null, camT, f) === null, 'a missing rotation is refused');
    check(rebaseExtrinsics(camR, null, f) === null, 'a missing translation is refused');
    check(rebaseExtrinsics(camR, camT, null) === null, 'a missing frame is refused');
    check(rebaseExtrinsics(camR, [NaN, 0, 0], f) === null, 'a non-finite translation is refused');
    check(rebaseExtrinsics([[1, 0, 0], [0, 1, 0], [0, 0]], camT, f) === null,
        'a malformed rotation row is refused');
}

console.log('\n11. Edge cases found by mutation testing');
{
    // A short but real direction still has one. Calibration units are often
    // metres, where a difference of two nearby points can be ~1e-6 long.
    check(vnear(normalize3([1e-6, 0, 0]), [1, 0, 0], 1e-15),
        'a short direction (1e-6) is normalized, not refused');
    const fs = buildOriginFrame([0, 0, 0], [0, 0, 2e-6]);
    check(fs !== null && vnear(fs.zAxis, [0, 0, 1], 1e-15),
        'a frame is built from a short +Z');

    // Infinity is not NaN: sqrt(len2) is Infinity, which passes the length
    // test, and Infinity / Infinity would hand back a NaN axis.
    check(normalize3([Infinity, 0, 0]) === null, 'normalize3 refuses an infinite component');
    check(buildOriginFrame([0, 0, 0], [0, -Infinity, 1]) === null, 'an infinite +Z is refused');

    // A hint almost along Z (|cos| 0.95, just past the 0.9 limit) is ignored:
    // its in-plane part is too short to be a stable +X.
    const nearZ = normalize3([0, 0.3, 0.95]);
    const g = buildOriginFrame([0, 0, 0], [0, 0, 1], nearZ);
    check(g !== null && vnear(g.xAxis, [1, 0, 0], 1e-15),
        'a hint within the near-parallel limit of Z is ignored');

    // Small rotations are reported as they are, not rounded to none: a
    // calibration that is 1e-4 rad off is still a different calibration.
    for (const th of [1e-4, 5e-4]) {
        const aa = rotationMatrixToAxisAngle(rotationAboutAxis([0, 0, 1], th));
        check(near(aa.angleRad, th, 1e-9) && vnear(aa.axis, [0, 0, 1], 1e-6),
            `a rotation of ${th} rad about +Z is recovered (got ${aa.angleRad}, axis ${aa.axis.map(v => v.toFixed(6))})`);
    }

    // 180 degrees about each world axis: the pi branch reads the axis off the
    // largest diagonal entry of R + I, which is a different one for each.
    for (const ax of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
        const aa = rotationMatrixToAxisAngle(rotationAboutAxis(ax, Math.PI));
        check(near(aa.angleRad, Math.PI, 1e-12)
            && (vnear(aa.axis, ax, 1e-12) || vnear(aa.axis, ax.map(v => -v), 1e-12)),
            `180 about [${ax}] is recovered (axis ${aa.axis})`);
    }
    // The same through buildOriginFrame: a hint of -X spins the frame half a
    // turn about its own +Z.
    const h = buildOriginFrame([0, 0, 0], [0, 0, 1], [-1, 0, 0]);
    check(near(h.angleDeg, 180, 1e-9) && vnear(h.axis.map(Math.abs), [0, 0, 1], 1e-12),
        `a -X hint is a 180-degree turn about +Z (axis ${h.axis})`);
    check(vnear(h.rotationVector.map(Math.abs), [0, 0, Math.PI], 1e-12),
        'and its rotation vector says so');
}

console.log('\n12. cageInOriginFrame — a campy cage moves with the calibration');
{
    const f = buildOriginFrame([30, -20, 480], [0.2, 0.1, -1]);
    const cage = { corners: [[-100, -80, 500], [100, -80, 500], [100, 80, 500], [-100, 80, 500]], up: [0, 0, -1], height: 150, units: 'mm', margin: 30 };
    const before = JSON.stringify(cage);
    const m = cageInOriginFrame(cage, f);
    check(m.corners.every((p, i) => vnear(p, applyOriginFrame(f, cage.corners[i]), 0)), 'corners move as points');
    check(vnear(m.up, mulMat3Vec3(f.R, cage.up), 0) && near(Math.hypot(...m.up), 1), 'up turns as a direction and stays a unit vector');
    check(m.height === 150 && m.margin === 30 && m.units === 'mm', 'height, margin and units stay');
    check(JSON.stringify(cage) === before && m !== cage, 'a new object; the cage it was given is unchanged');
    // The floor's middle, moved, is the moved corners' middle: what the view stands on.
    const mid = (c) => [0, 1, 2].map(k => (c[0][k] + c[1][k] + c[2][k] + c[3][k]) / 4);
    check(vnear(mid(m.corners), applyOriginFrame(f, mid(cage.corners)), 1e-9), 'the floor\'s middle moves with it');
    check(cageInOriginFrame(null, f) === null, 'no cage, none back');
}

console.log('\n13. A matrix printed with a few digits is still its rotation, at any angle');
{
    // The angle from acos(trace) lost far more than the digits did near 0 and 180:
    // a 180-degree turn printed with 8 digits came back as another rotation.
    const axes = [[1, 0.4, 0.2], [-0.2, 1, 0.1], [0.1, 0.2, 1], [-1, -1, 0.3]];
    for (const digits of [4, 6, 8, 17]) {
        const print = (v) => (digits === 17 ? v : Number(v.toFixed(digits)));
        const limit = digits === 17 ? 1e-14 : 1.5 * 10 ** -digits;   // the largest entry's own rounding is half of 10^-digits
        let worst = 0, at = '';
        for (const ax of axes) {
            for (const off of [0, 1e-8, 1e-6, 1e-4, 1e-3, 1e-2, 0.1]) {
                for (const th of [off, Math.PI / 2 + off, Math.PI - off]) {
                    const R = rotationAboutAxis(ax, th);
                    const aa = rotationMatrixToAxisAngle(R.map((row) => row.map(print)));
                    const back = rotationAboutAxis(aa.axis, aa.angleRad);
                    for (let i = 0; i < 9; i++) {
                        const d = Math.abs(back[i / 3 | 0][i % 3] - R[i / 3 | 0][i % 3]);
                        if (!(d <= worst)) { worst = d; at = `${th} rad about [${ax}]`; }
                    }
                }
            }
        }
        // No rotation below 1e-9 rad is reported, so 1e-8 is the smallest one here.
        check(worst <= limit, `${digits} digits: the rotation comes back within ${limit.toExponential(1)} (worst ${worst.toExponential(1)}, ${at})`);
    }
}

console.log('\n14. rotationVectorOf: a camera\'s rotation as the 3 numbers a .slp holds');
{
    const vec = originFrame.rotationVectorOf || (() => undefined);
    const three = [0.1, -0.2, 0.3];
    check(vec(three) === three, '3 numbers come back as they are, the same array');
    check(vec(null) === null && vec(undefined) === undefined, 'none stays none');
    check(vnear(vec(rotationAboutAxis([1, 2, -2], 0.9)) || [], [0.3, 0.6, -0.6], 1e-14), 'a 3x3 is its axis times its angle');
    check(JSON.stringify(vec([[1, 0, 0], [0, 1, 0], [0, 0, 1]])) === '[0,0,0]', 'the identity is no rotation');
    check(vnear(vec([[1, 0, 0], [0, -1, 0], [0, 0, -1]]) || [], [Math.PI, 0, 0], 1e-15), 'a half turn');
    // Printed with 2 or 3 decimals: still a rotation, turned by no more than its rounding.
    for (const digits of [2, 3]) {
        let kept = 0, off = 0, n = 0;
        for (const ax of [[1, 0.4, 0.2], [-0.2, 1, 0.1], [0.1, 0.2, 1], [-1, -1, 0.3], [1, 1, 1], [0.7, -0.3, -0.6]]) {
            for (let th = 0.05; th <= Math.PI; th += 0.05, n++) {
                const R = rotationAboutAxis(ax, th);
                const v = vec(R.map((r) => r.map((x) => Number(x.toFixed(digits)))));
                if (!v || typeof v[0] !== 'number') { kept++; continue; }
                const back = rotationAboutAxis(v, Math.hypot(...v));
                for (let i = 0; i < 9; i++) {
                    const d = Math.abs(back[i / 3 | 0][i % 3] - R[i / 3 | 0][i % 3]);
                    if (!(d <= off)) off = d;
                }
            }
        }
        check(kept === 0 && off <= 2 * 10 ** -digits, `${digits} decimals: all ${n} are 3 numbers, within ${2 * 10 ** -digits} of the rotation (${kept} left as 3x3, worst ${off.toExponential(1)})`);
    }
    const mirrored = [[1, 0, 0], [0, 1, 0], [0, 0, -1]];
    const scaled = [[2, 0, 0], [0, 2, 0], [0, 0, 2]];
    const column = [[0.1], [-0.2], [0.3]], row = [[0.1, -0.2, 0.3]];
    for (const [what, m] of [['mirrored', mirrored], ['scaled', scaled], ['a 3x1 column', column], ['a 1x3 row', row]]) {
        check(vec(m) === m, `not a rotation (${what}): kept as given`);
    }
}

console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'PASS' : 'FAIL');
process.exit(failed === 0 ? 0 : 1);
