/**
 * Where each node's name label was drawn, so a label can be grabbed like its
 * node (SLEAP 1.6.5's `QtNodeLabel` hands its mouse events to its node: a
 * press, drag or right-click on the name acts on the node).
 *
 * The overlay draw (`drawSkeleton`, `drawUnlinkedInstances` in
 * `ui/overlays.js`) records one entry per label it paints into an array the
 * caller passes as `options.labelHits`; `ui/rendering.js` keeps the array per
 * view, and `ui/interaction.js`'s hit tests ask it when no node is under the
 * cursor.
 *
 * An entry holds the label's four corners as VIDEO-pixel offsets from its
 * node, not absolute positions: a drag moves the node between redraws, and
 * the label moves with it, so the box is always read off the node's current
 * position.
 *
 * Import-free and DOM-free (`tests/test-node-label-hits.mjs`).
 */

/**
 * The corners of a label's box as video-pixel offsets from its node.
 *
 * The label is drawn with `textAlign: 'left'`, `textBaseline: 'bottom'` at
 * (dx, dy) from the node, inside a frame rotated by `rad` (the upright frame
 * of `beginUprightFrame`, which cancels the view's rotation), on a canvas
 * where one video pixel is `scale` canvas pixels.
 *
 * @param {number} dx - label x offset from the node, canvas px, upright frame
 * @param {number} dy - label baseline offset from the node, canvas px
 * @param {number} width - the label's measured width, canvas px
 * @param {number} height - the font size, canvas px
 * @param {number} rad - the upright frame's rotation (0 = unrotated)
 * @param {number} scale - canvas px per video px
 * @param {number} [pad] - extra margin on every side, canvas px (the outline)
 * @returns {number[]} [x0, y0, x1, y1, x2, y2, x3, y3], video px
 */
export function labelCornerOffsets(dx, dy, width, height, rad, scale, pad) {
    var p = pad > 0 ? pad : 0;
    var left = dx - p, right = dx + width + p;
    var top = dy - height - p, bottom = dy + p;
    var c = rad ? Math.cos(rad) : 1, s = rad ? Math.sin(rad) : 0;
    var k = scale > 0 ? 1 / scale : 1;
    var xs = [left, right, right, left], ys = [top, top, bottom, bottom];
    var out = new Array(8);
    for (var i = 0; i < 4; i++) {
        out[2 * i] = (xs[i] * c - ys[i] * s) * k;
        out[2 * i + 1] = (xs[i] * s + ys[i] * c) * k;
    }
    return out;
}

/**
 * True when (px, py) lies inside the convex quad (x0, y0 … x3, y3), either
 * winding, edges included.
 * @param {number[]} q - 8 numbers
 * @param {number} px
 * @param {number} py
 * @returns {boolean}
 */
export function pointInQuad(q, px, py) {
    var sign = 0;
    for (var i = 0; i < 4; i++) {
        var ax = q[2 * i], ay = q[2 * i + 1];
        var j = (i + 1) % 4;
        var bx = q[2 * j], by = q[2 * j + 1];
        var cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
        if (!(cross === cross)) return false;          // NaN anywhere: no hit
        if (cross === 0) continue;
        var sg = cross > 0 ? 1 : -1;
        if (sign === 0) sign = sg;
        else if (sg !== sign) return false;
    }
    return true;
}

/**
 * The label under (vx, vy), topmost first: labels drawn later sit on top, so
 * the list is searched from its end. Only entries whose node is still placed
 * on the instance count, measured from where the node is NOW.
 *
 * @param {Array<{instance: Object, nodeIdx: number, corners: number[]}>|null} entries
 * @param {number} vx - video px
 * @param {number} vy - video px
 * @param {function(Object): boolean} [accept] - which instances to consider
 * @returns {{instance: Object, nodeIdx: number}|null}
 */
export function findLabelHit(entries, vx, vy, accept) {
    if (!entries || !entries.length) return null;
    for (var i = entries.length - 1; i >= 0; i--) {
        var e = entries[i];
        var inst = e.instance;
        if (!inst || !(e.nodeIdx < inst.numNodes) || !inst.hasPoint(e.nodeIdx)) continue;
        if (accept && !accept(inst)) continue;
        if (pointInQuad(e.corners, vx - inst.getX(e.nodeIdx), vy - inst.getY(e.nodeIdx))) {
            return { instance: inst, nodeIdx: e.nodeIdx };
        }
    }
    return null;
}
