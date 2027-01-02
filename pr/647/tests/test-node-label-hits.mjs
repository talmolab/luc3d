/**
 * test-node-label-hits.mjs — the box a node's name label covers, as
 * `ui/node-label-hits.js` records it for grabbing a node by its name.
 *
 * The overlay draws the name with `textAlign: 'left'`, `textBaseline:
 * 'bottom'` at (dx, dy) canvas px from its node, inside a frame rotated by
 * the view's upright angle, on a canvas `scale` px per video px. The box is
 * kept as video-px offsets from the node, so a node that moved since the draw
 * still finds its label. The browser side (real drags) is
 * `tests/e2e/node-label-drag.mjs`.
 */
import { labelCornerOffsets, pointInQuad, findLabelHit } from '../ui/node-label-hits.js';

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ✓ ' + msg); } else { failed++; console.log('  ✗ ' + msg); }
};
const near = (a, b, tol = 1e-9) => !(Math.abs(a - b) > tol);

// A stand-in for `Instance`: flat points, some missing.
function inst(points, type = 'user') {
    return {
        type,
        numNodes: points.length,
        hasPoint: (n) => points[n] != null,
        getX: (n) => points[n][0],
        getY: (n) => points[n][1],
        points,
    };
}

console.log('1. corners, unrotated');
{
    // dx 5, baseline dy -3, 40 wide, 12 high, scale 2 (2 canvas px per video px).
    const q = labelCornerOffsets(5, -3, 40, 12, 0, 2);
    const want = [2.5, -7.5, 22.5, -7.5, 22.5, -1.5, 2.5, -1.5];
    check(q.length === 8 && q.every((v, i) => near(v, want[i])),
        `box is [dx, dx+w] x [dy-h, dy] in video px (got ${q.map(v => +v.toFixed(3))})`);
    const padded = labelCornerOffsets(5, -3, 40, 12, 0, 2, 2);
    check(near(padded[0], 1.5) && near(padded[1], -8.5) && near(padded[4], 23.5) && near(padded[5], -0.5),
        'pad widens every side by pad/scale');
    check(pointInQuad(q, 10, -5), 'a point inside the text is in');
    check(!pointInQuad(q, 0, 0), 'the node itself is not in its label');
    check(!pointInQuad(q, 23, -5) && !pointInQuad(q, 10, -8), 'just past the right / top edge is out');
}

console.log('2. corners, rotated (the upright frame of a rotated view)');
{
    // A view rotated +90°: labels are drawn in a frame rotated -90°
    // (`uprightLabelRadians`). Canvas point = R(rad)·(x, y).
    const rad = -Math.PI / 2;
    const q = labelCornerOffsets(0, 0, 10, 4, rad, 1);
    // (x, y) -> (x cos - y sin, x sin + y cos) = (y, -x) for -90°.
    // top-left (0,-4) -> (-4, 0); top-right (10,-4) -> (-4,-10);
    // bottom-right (10,0) -> (0,-10); bottom-left (0,0) -> (0,0).
    const want = [-4, 0, -4, -10, 0, -10, 0, 0];
    check(q.every((v, i) => near(v, want[i], 1e-9)),
        `rotated with the frame, as ctx.rotate does (got ${q.map(v => +v.toFixed(3))})`);
    check(pointInQuad(q, -2, -5), 'inside the rotated box is in');
    check(!pointInQuad(q, 5, -2), 'where the unrotated box would be is out');
}

console.log('3. pointInQuad');
{
    const sq = [0, 0, 1, 0, 1, 1, 0, 1];
    const rev = [0, 0, 0, 1, 1, 1, 1, 0];
    check(pointInQuad(sq, 0.5, 0.5) && pointInQuad(rev, 0.5, 0.5), 'either winding');
    check(pointInQuad(sq, 0, 0.5) && pointInQuad(sq, 1, 1), 'edges and corners count');
    check(!pointInQuad(sq, 1.0001, 0.5), 'outside is out');
    check(!pointInQuad(sq, NaN, 0.5) && !pointInQuad([0, 0, NaN, 0, 1, 1, 0, 1], 0.5, 0.5),
        'NaN is never a hit');
}

console.log('4. findLabelHit');
{
    const box = labelCornerOffsets(2, -2, 20, 8, 0, 1);   // x 2..22, y -10..-2 from the node
    const a = inst([[100, 100], [200, 100], null]);
    const b = inst([[105, 100]]);
    const entries = [
        { instance: a, nodeIdx: 0, corners: box },
        { instance: a, nodeIdx: 1, corners: box },
        { instance: b, nodeIdx: 0, corners: box },
    ];
    let h = findLabelHit(entries, 210, 95);
    check(h && h.instance === a && h.nodeIdx === 1, 'finds the label under the point');
    h = findLabelHit(entries, 112, 95);
    check(h && h.instance === b, 'overlapping labels: the one drawn last (on top) wins');
    check(findLabelHit(entries, 100, 100) === null, 'the node itself is not a label hit');
    h = findLabelHit(entries, 112, 95, (i) => i !== b);
    check(h && h.instance === a && h.nodeIdx === 0, '`accept` skips an instance');

    // The node moved after the draw (a drag): the box moves with it.
    a.points[1] = [300, 150];
    check(findLabelHit(entries, 210, 95) === null, 'the old place no longer hits');
    h = findLabelHit(entries, 310, 145);
    check(h && h.instance === a && h.nodeIdx === 1, 'the box follows the node');

    // A node removed since the draw has no label.
    a.points[1] = null;
    check(findLabelHit(entries, 310, 145) === null, 'a node with no point has no label');
    check(findLabelHit([{ instance: a, nodeIdx: 7, corners: box }], 0, 0) === null,
        'a node index past the instance is ignored');
    check(findLabelHit(null, 0, 0) === null && findLabelHit([], 0, 0) === null, 'no entries: null');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
