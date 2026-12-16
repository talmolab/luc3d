/**
 * test-drag-magnifier.mjs — the drag magnifier's arithmetic
 * (`ui/drag-magnifier.js`): where a video pixel lands in the inset, and how
 * − / + step the zoom. The inset itself (real drags, painted pixels) is
 * `tests/e2e/drag-magnifier.mjs`.
 */
import {
    magnifierTransform, stepMagnifierZoom, magnifierSide, MAGNIFIER_ZOOM_STEPS, MAGNIFIER_DEFAULT_ZOOM,
    MAGNIFIER_SIZE, MAGNIFIER_MIN_SIZE,
} from '../ui/drag-magnifier.js';

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ✓ ' + msg); } else { failed++; console.log('  ✗ ' + msg); }
};
const near = (a, b, tol = 1e-9) => !(Math.abs(a - b) > tol);
const apply = (t, x, y) => [t[0] * x + t[2] * y + t[4], t[1] * x + t[3] * y + t[5]];

console.log('1. magnifierTransform, unrotated');
{
    const t = magnifierTransform({ px: 300, py: 200, cssPerVideo: 0.5, zoom: 2, size: 180, dpr: 2 });
    const c = apply(t, 300, 200);
    check(near(c[0], 180) && near(c[1], 180), `the node lands in the centre (${c})`);
    const r = apply(t, 301, 200);
    // one video px = 0.5 CSS px on screen, x2 zoom = 1 CSS px = 2 backing px.
    check(near(r[0] - c[0], 2) && near(r[1] - c[1], 0), `one video px right is 2 backing px right (${r})`);
    const d = apply(t, 300, 201);
    check(near(d[0] - c[0], 0) && near(d[1] - c[1], 2), 'one video px down is 2 backing px down');
}

console.log('2. magnifierTransform, rotated like the view (CSS rotate, clockwise)');
{
    const t = magnifierTransform({ px: 50, py: 60, cssPerVideo: 1, zoom: 3, rotationDeg: 90, size: 100, dpr: 1 });
    const c = apply(t, 50, 60);
    check(near(c[0], 50) && near(c[1], 50), 'the node still lands in the centre');
    const r = apply(t, 51, 60);
    // Rotated 90° clockwise on screen, video +x points down.
    check(near(r[0] - c[0], 0, 1e-9) && near(r[1] - c[1], 3, 1e-9), `video +x shows pointing down (${r.map(v => +v.toFixed(6))})`);
    const d = apply(t, 50, 61);
    check(near(d[0] - c[0], -3, 1e-9) && near(d[1] - c[1], 0, 1e-9), 'video +y shows pointing left');
    const u = magnifierTransform({ px: 0, py: 0, cssPerVideo: 1, zoom: 1, rotationDeg: 0, size: 10 });
    check(near(u[0], 1) && near(u[1], 0) && near(u[2], 0) && near(u[3], 1), 'dpr defaults to 1, no rotation is the identity scale');
}

console.log('3. stepMagnifierZoom');
{
    check(MAGNIFIER_ZOOM_STEPS.indexOf(MAGNIFIER_DEFAULT_ZOOM) >= 0, 'the default is a step');
    check(stepMagnifierZoom(2, 1) === 3 && stepMagnifierZoom(2, -1) === 1.5, '2 -> 3 up, 1.5 down');
    const top = MAGNIFIER_ZOOM_STEPS[MAGNIFIER_ZOOM_STEPS.length - 1];
    check(stepMagnifierZoom(top, 1) === top, 'clamped at the top');
    check(stepMagnifierZoom(MAGNIFIER_ZOOM_STEPS[0], -1) === MAGNIFIER_ZOOM_STEPS[0], 'clamped at the bottom');
    check(stepMagnifierZoom(2.5, 1) === 3 && stepMagnifierZoom(2.5, -1) === 2, 'between steps: to the next step that way');
    check(stepMagnifierZoom(NaN, 1) === MAGNIFIER_DEFAULT_ZOOM && stepMagnifierZoom(-1, -1) === MAGNIFIER_DEFAULT_ZOOM,
        'nonsense goes back to the default');
}

console.log('4. magnifierSide');
{
    check(MAGNIFIER_SIZE === 270, `the full size is 270 CSS px, 1.5x the old 180 (got ${MAGNIFIER_SIZE})`);
    check(magnifierSide(1200, 900) === MAGNIFIER_SIZE, 'a big pane gets the full size');
    check(magnifierSide(800, 600) === 270, `a 600-px-high pane fits the full size (got ${magnifierSide(800, 600)})`);
    check(magnifierSide(900, 500) === 225, `a 500-px-high pane gets 45% of it, not the full size (got ${magnifierSide(900, 500)})`);
    check(magnifierSide(300, 400) === 135, `a small pane gets 45% of its smaller side (got ${magnifierSide(300, 400)})`);
    check(magnifierSide(100, 100) === MAGNIFIER_MIN_SIZE, 'never below the least size');
    check(magnifierSide(0, 0) === MAGNIFIER_SIZE && magnifierSide(NaN, 5) === MAGNIFIER_SIZE,
        'an unmeasured pane gets the full size');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
