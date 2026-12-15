/**
 * test-view-frame.mjs — pose/view-frame.js: the frame the 3D view stands in
 * when a session has a campy cage. Its origin is the middle of the floor, +Z
 * the cage's up, +X along the first floor edge, so every floor corner lands at
 * height 0 and the walls rise along +Z. The cage numbers are a real 8-camera
 * mouse box's (calibration mm), whose calibration has camera 0 looking down:
 * the calibration's own +Z points INTO the floor, which is why the box showed
 * upside down.
 */
import { cageViewFrame, sameViewFrame } from '../pose/view-frame.js';
import { parseCampyCage, cagePlanes } from '../pose/cage-mirrors.js';
import { applyOriginFrame } from '../pose/origin-frame.js';

let passed = 0, failed = 0;
const check = (cond, msg) => { if (cond) { passed++; console.log('  ok   ' + msg); } else { failed++; console.log('  FAIL ' + msg); } };
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const BOX = parseCampyCage({
    kind: 'campy cage', version: 1, units: "the calibration's (mm)",
    corners: [[-253.145, 152.113, 717.528], [205.592, 160.022, 723.904], [210.367, -92.05, 693.036], [-248.37, -99.959, 686.661]],
    up: [0.011695, 0.121758, -0.992491], height: 317.5,
});

console.log('\n1. A cage gives an upright frame on its floor');
{
    const f = cageViewFrame(BOX);
    check(f && f.source === 'cage', 'a frame comes back, marked as the cage\'s');
    const mid = [0, 1, 2].map(k => BOX.corners.reduce((s, c) => s + c[k] / 4, 0));
    check(f.origin.every((v, k) => Math.abs(v - mid[k]) < 1e-9), 'its origin is the middle of the floor');
    check(f.zAxis.every((v, k) => Math.abs(v - BOX.up[k]) < 1e-12), 'its +Z is the cage\'s up');
    const edge = [0, 1, 2].map(k => BOX.corners[1][k] - BOX.corners[0][k]);
    const en = Math.hypot(...edge);
    check(dot(f.xAxis, edge) / en > 0.999, '+X runs along the first floor edge');
    check(Math.abs(dot(f.xAxis, f.zAxis)) < 1e-12 && Math.abs(dot(f.yAxis, f.zAxis)) < 1e-12 && Math.abs(dot(f.xAxis, f.yAxis)) < 1e-12,
        'the axes are perpendicular');
    const local = BOX.corners.map(c => applyOriginFrame(f, c));
    check(local.every(q => Math.abs(q[2]) < 1.5), `every floor corner is at height ~0 in the view (${local.map(q => q[2].toFixed(2)).join(', ')} mm)`);
    const top = cagePlanes(BOX)[1].quad[3];                 // a wall's top corner
    check(Math.abs(applyOriginFrame(f, top)[2] - 317.5) < 1.5, 'a wall\'s top is 317.5 up');
    check(dot([0, 0, 1], f.zAxis) < -0.99, 'the calibration\'s own +Z points down into this floor (why it showed upside down)');
}

console.log('\n2. No cage, no frame');
{
    check(cageViewFrame(null) === null, 'null');
    check(cageViewFrame({ corners: BOX.corners.slice(0, 3), up: BOX.up }) === null, 'three corners');
    check(cageViewFrame({ corners: BOX.corners, up: [0, 0, 0] }) === null, 'no up direction');
    check(cageViewFrame({ corners: [[NaN, 0, 0], ...BOX.corners.slice(1)], up: BOX.up }) === null, 'a corner that is not a number');
    const vertical = { corners: [[0, 0, 0], [0, 0, 10], [10, 0, 10], [10, 0, 0]], up: [0, 0, 1] };
    const f = cageViewFrame(vertical);
    check(f && Math.abs(dot(f.xAxis, f.zAxis)) < 1e-12, 'a first edge along up still gives a frame (X falls back to a level direction)');
}

console.log('\n3. sameViewFrame');
{
    const a = cageViewFrame(BOX), b = cageViewFrame(JSON.parse(JSON.stringify(BOX)));
    check(sameViewFrame(a, b), 'the same cage twice is the same frame');
    check(sameViewFrame(null, null) && !sameViewFrame(a, null) && !sameViewFrame(null, a), 'null only matches null');
    const moved = JSON.parse(JSON.stringify(BOX)); moved.corners[0][0] += 10;
    check(!sameViewFrame(a, cageViewFrame(moved)), 'a moved corner is another frame');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
