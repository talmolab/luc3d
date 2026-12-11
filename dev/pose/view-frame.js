// pose/view-frame.js — the frame the 3D view is DRAWN in when a session knows
// its arena's floor: a campy cage (`session.campyCage`, pose/cage-mirrors.js).
//
// A calibration's world frame is usually its first camera's, so a box filmed
// from above shows upside down (camera 0 looks down, and its +Z is the view's
// up). The cage says where the floor is and which way is up, so the view can
// stand the box upright without touching any data: `Viewport3D.setViewFrame`
// moves only the grid, the axes and the orbit, as Set Origin does
// (ui/origin-definition.js). A user's own origin wins over this one.
//
// DOM-free; imports only origin-frame.js, so Node tests load it.

import { buildOriginFrame } from './origin-frame.js?v=d3395b205ec9';

/**
 * The view frame a cage gives: origin at the middle of its floor, +Z its up,
 * +X along its first floor edge (corner 0 -> corner 1), so the grid lines run
 * along the box's walls. Same shape as `buildOriginFrame`'s result, plus
 * `source: 'cage'`. -> the frame, or null for no usable cage.
 *
 * @param {{corners:number[][], up:number[]}|null} cage - from `parseCampyCage`
 */
export function cageViewFrame(cage) {
    if (!cage || !Array.isArray(cage.corners) || cage.corners.length !== 4 || !Array.isArray(cage.up)) return null;
    var c = cage.corners, mid = [0, 0, 0];
    for (var i = 0; i < 4; i++) {
        if (!Array.isArray(c[i]) || c[i].length !== 3) return null;
        for (var k = 0; k < 3; k++) {
            if (!isFinite(c[i][k])) return null;
            mid[k] += c[i][k] / 4;
        }
    }
    var edge = [c[1][0] - c[0][0], c[1][1] - c[0][1], c[1][2] - c[0][2]];
    var frame = buildOriginFrame(mid, cage.up, edge);
    if (!frame) return null;
    frame.source = 'cage';
    return frame;
}

/** Do two view frames draw the same? (Both null counts as the same.) */
export function sameViewFrame(a, b) {
    if (!a || !b) return !a && !b;
    var keys = ['origin', 'xAxis', 'yAxis', 'zAxis'];
    for (var i = 0; i < keys.length; i++) {
        for (var k = 0; k < 3; k++) {
            if (Math.abs(a[keys[i]][k] - b[keys[i]][k]) > 1e-9) return false;
        }
    }
    return true;
}
