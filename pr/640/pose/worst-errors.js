/**
 * worst-errors.js — the places in a recording where a pose is furthest from its own
 * 3D, worst first: the Suggestions panel's "Reprojection error" method
 * (`ui/suggestions-panel.js`).
 *
 * A node one camera has wrong (a tail tip put on the other mouse) lies far from where
 * the 3D of all the cameras falls in that camera. Measured on two recordings of one rig
 * with 534 frames a person had corrected: the worst 5 % of frames by the worst node's
 * error held 70 % of them, by the model's confidence 17 %.
 *
 *  - **The measure**, per group (one animal on one frame): each node's stored 3D
 *    projected into each camera and compared with that camera's 2D; the group takes its
 *    worst node over all its cameras. Nothing is solved.
 *      - 3D: from before Temporal Smoothing (`unsmoothedPoints3d`). Smoothing moves
 *        points on purpose, and that is no mistake in the 2D.
 *      - 2D: the member's own when it has it (it may hold an edit), else its row in the
 *        lazy store (`SioLazyLoader.storeRowPoints`), so no frame is hydrated.
 *      - A camera the solver left out counts: it is often the wrong one. A nulled node
 *        does not, as in `triangulateAndReproject`: the user said it is not there.
 *  - **A place** is a run of frames where one animal's error is above the cut-off (gaps
 *    under 1 s joined), listed once, at its worst frame, camera and node. So an identity
 *    swap of several minutes is one place, and two animals wrong at once are two.
 *  - **The cut-off** is `AUTO_CUTOFF_FACTOR` times the recording's median error unless
 *    one is given, because a pixel means something else on every rig.
 *  - A node with no 3D (seen by one camera, or refused by the reprojection threshold)
 *    cannot be compared. These are counted, for the status line to say so.
 *
 * `worstErrorSteps` is a generator, so the page can paint between slices. The error of
 * one group (`createErrorReader`) is on its own for other checks to use.
 *
 * DOM-free. The idea of a whole-recording overview of tracking errors is from
 * moments-behavior/red (MIT); no code of it is used.
 */

import { unsmoothedPoints3d } from './pose-data.js?v=413589e8cc53';
import { isTailNode } from './id-switch-check.js?v=413589e8cc53';

/** Places listed when the user does not say. */
export const DEFAULT_PLACES = 50;
/** The cut-off, in medians of the recording's own error. */
export const AUTO_CUTOFF_FACTOR = 4;
/** The animal of a group without an identity (`InstanceGroup`'s own default). */
export const NO_ANIMAL = -1;

/** Frames per step: a few ms on 5 animals in 8 cameras, so a caller can stop often. */
const STEP_FRAMES = 128;

const animalOf = function (group) { return group.identityId == null ? NO_ANIMAL : group.identityId; };

/** Does this skeleton have a tail to leave out (and anything else)? */
export function hasTailNodes(skeleton) {
    var nodes = (skeleton && skeleton.nodes) || [];
    return nodes.some(isTailNode) && !nodes.every(isTailNode);
}

/** A camera as flat numbers: `Camera.projectionMatrix`, then `Camera.distortPoint`. */
function flatCamera(camera, index) {
    var P = camera.projectionMatrix, K = camera.matrix, d = camera.dist || [];
    return {
        index: index, name: camera.name,
        p: Float64Array.from([].concat(P[0], P[1], P[2])),
        distorted: [0, 1, 2, 3, 4].some(function (i) { return !!d[i]; }),
        fx: K[0][0], fy: K[1][1], cx: K[0][2], cy: K[1][2],
        k1: d[0] || 0, k2: d[1] || 0, p1: d[2] || 0, p2: d[3] || 0, k3: d[4] || 0,
    };
}

/** The distance in px between (u, v) and the 3D point at `X[o..o+2]` seen by `c`. */
function errorPx(c, X, o, u, v) {
    var p = c.p, x3 = X[o], y3 = X[o + 1], z3 = X[o + 2];
    var w = p[8] * x3 + p[9] * y3 + p[10] * z3 + p[11];
    var pu = (p[0] * x3 + p[1] * y3 + p[2] * z3 + p[3]) / w;
    var pv = (p[4] * x3 + p[5] * y3 + p[6] * z3 + p[7]) / w;
    if (c.distorted) {
        var x = (pu - c.cx) / c.fx, y = (pv - c.cy) / c.fy;
        var r2 = x * x + y * y, r4 = r2 * r2;
        var radial = 1 + c.k1 * r2 + c.k2 * r4 + c.k3 * r4 * r2;
        pu = (x * radial + 2 * c.p1 * x * y + c.p2 * (r2 + 2 * x * x)) * c.fx + c.cx;
        pv = (y * radial + c.p1 * (r2 + 2 * y * y) + 2 * c.p2 * x * y) * c.fy + c.cy;
    }
    var du = pu - u, dv = pv - v;
    return Math.sqrt(du * du + dv * dv);
}

/**
 * Reads the error of a session's groups, as they are now.
 *
 * @param {Session} session
 * @param {{leaveOutTail?: boolean}} [opts]
 * @returns {{
 *   read: function(number, InstanceGroup, string=): {px: number, camera: number, node: number,
 *     compared: number, nodesNo3d: number},
 *   cameraNames: string[], nodeNames: string[]}}
 *   `read(frameIdx, group, onlyCamera)` gives the group's worst node: `px` is NaN when
 *   nothing could be compared, `camera` and `node` index the two name lists. `compared`
 *   counts the poses with a node to compare (or none placed at all), `nodesNo3d` their
 *   placed nodes that have no 3D. The SAME object is returned by every call.
 */
export function createErrorReader(session, opts) {
    var nodeNames = session.skeleton.nodes.slice();
    var skip = nodeNames.map(function (n) { return !!(opts && opts.leaveOutTail) && isTailNode(n); });
    var cameras = new Map();
    session.cameras.forEach(function (c, i) { if (!cameras.has(c.name)) cameras.set(c.name, flatCamera(c, i)); });
    var loader = session.lazyLoader;
    var out = { px: NaN, camera: -1, node: -1, compared: 0, nodesNo3d: 0 };

    // A store row's nodes are in its own skeleton's order. Rows of one skeleton come
    // together, so the last answer is nearly always the next one.
    var columnsOf = new Map(), lastSkeleton, lastColumns = null;
    function storeColumns(skeleton) {
        if (skeleton === lastSkeleton) return lastColumns;
        var cols = columnsOf.get(skeleton);
        if (!cols) {
            cols = nodeNames.map(function (n, k) { return skeleton ? loader.storeNodeIndex(skeleton, n) : k; });
            columnsOf.set(skeleton, cols);
        }
        lastSkeleton = skeleton; lastColumns = cols;
        return cols;
    }

    function readPose(c, frameIdx, member, X) {
        var row = null, cols = null;
        if (member._lazy2d) {
            if (!loader || typeof loader.storeRowPoints !== 'function' || member._rawInstIndex == null) return;
            row = loader.storeRowPoints(c.name, frameIdx, member._rawInstIndex);
            if (!row) return;
            cols = storeColumns(row.skeleton);
        }
        // A user row's hidden nodes are the file's to say (`fileNulledNodes`).
        var nulled = row && row.visible ? null : member.nulledNodes;
        if (nulled && nulled.size === 0) nulled = null;
        var n3 = X.length / 3, placed = 0, compared = 0, no3d = 0;
        for (var k = 0; k < nodeNames.length; k++) {
            if (skip[k] || (nulled && nulled.has(k))) continue;
            var u, v;
            if (row) {
                var i = cols[k] < 0 ? row.end : row.start + cols[k];
                if (i >= row.end || (row.visible && !row.visible[i])) continue;
                u = Number(row.x[i]); v = Number(row.y[i]);
            } else {
                if (k >= member.numNodes || !member.hasPoint(k)) continue;
                u = member.getX(k); v = member.getY(k);
            }
            if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
            placed++;
            var px = k < n3 ? errorPx(c, X, 3 * k, u, v) : NaN;
            if (!(px >= 0 && px < Infinity)) { no3d++; continue; }
            compared++;
            if (!(px <= out.px)) { out.px = px; out.camera = c.index; out.node = k; }
        }
        if (compared || !placed) { out.compared++; out.nodesNo3d += no3d; }
    }

    return {
        cameraNames: session.cameras.map(function (c) { return c.name; }),
        nodeNames: nodeNames,
        read: function (frameIdx, group, onlyCamera) {
            out.px = NaN; out.camera = -1; out.node = -1; out.compared = 0; out.nodesNo3d = 0;
            var X = group.points3d && (unsmoothedPoints3d(group.points3d) || group.points3d);
            if (!X) return out;
            for (var [name, member] of group.instances) {
                if (!member || (onlyCamera !== undefined && name !== onlyCamera)) continue;
                var c = cameras.get(name);
                if (c) readPose(c, frameIdx, member, X);
            }
            return out;
        },
    };
}

/** One animal's error over the recording, in growing columns. */
function newTrace() {
    return { n: 0, frame: new Int32Array(1024), px: new Float64Array(1024), camera: new Int16Array(1024), node: new Int16Array(1024) };
}
function pushTrace(t, frameIdx, r) {
    // Two groups with one identity on a frame: the worse one speaks for the animal.
    if (t.n && t.frame[t.n - 1] === frameIdx) {
        if (!(r.px > t.px[t.n - 1])) return;
        t.n--;
    } else if (t.n === t.frame.length) {
        ['frame', 'px', 'camera', 'node'].forEach(function (k) {
            var a = new t[k].constructor(t.n * 2);
            a.set(t[k]);
            t[k] = a;
        });
    }
    t.frame[t.n] = frameIdx; t.px[t.n] = r.px; t.camera[t.n] = r.camera; t.node[t.n] = r.node;
    t.n++;
}

function medianOf(values) {
    if (!values.length) return NaN;
    values.sort();
    var h = values.length >> 1;
    return values.length % 2 ? values[h] : (values[h - 1] + values[h]) / 2;
}

/** Poses on one frame in the session's cameras: resident ones, else the store's rows. */
function poseCount(session, frameIdx, names) {
    var fg = session.frameGroups.get(frameIdx), loader = session.lazyLoader, n = 0;
    for (var i = 0; i < names.length; i++) {
        if (fg) n += (fg.instances.get(names[i]) || []).length + (fg.getUnlinkedInstances(names[i]) || []).length;
        else if (loader && typeof loader.shownPoseCount === 'function') n += loader.shownPoseCount(names[i], frameIdx);
    }
    return n;
}

/**
 * The session's worst places. A generator: each step yields `{done, total}` in frames;
 * the return value is the result (`findWorstErrors` runs it straight through).
 *
 * @param {Session} session
 * @param {Object} opts
 * @param {number} opts.fps - for the 1 s that joins two runs (30 when unknown)
 * @param {number} [opts.places] - how many to list (`DEFAULT_PLACES`)
 * @param {?number} [opts.cutoff] - px; null: `AUTO_CUTOFF_FACTOR` x the median
 * @param {boolean} [opts.leaveOutTail] - ignore tail nodes: named "tail..." or t0, t1… (`isTailNode`)
 * @param {?{from: number, to: number}} [opts.range] - 1-based, inclusive, as the panel's
 *   fields: only runs inside it are listed (the median is still the whole recording's)
 * @returns {Generator<{done: number, total: number}, {
 *   places: Array<{frameIdx: number, camera: string, node: string, animal: number, px: number,
 *     first: number, last: number}>,
 *   found: number, cutoff: number, median: number, groups: number,
 *   posesNo3d: number, nodesNo3d: number}>}
 *   `found` counts the places before `opts.places` cut the list; `groups` those compared,
 *   over the whole recording; the two `No3d` counts are the range's.
 */
export function* worstErrorSteps(session, opts) {
    var reader = createErrorReader(session, opts);
    var names = reader.cameraNames;
    var lo = opts.range ? opts.range.from - 1 : -Infinity, hi = opts.range ? opts.range.to - 1 : Infinity;

    // Every frame with a pose or a group: a pose in no group has no 3D, and is counted.
    var seen = new Set(session.instanceGroups.keys());
    for (var fi of session.frameGroups.keys()) seen.add(fi);
    var rowMaps = session.lazyLoader && session.lazyLoader.frameRowByCam;
    if (rowMaps) for (var rowMap of rowMaps.values()) for (var ri of rowMap.keys()) seen.add(ri);
    var frames = Float64Array.from(seen).sort();
    seen = null;

    var traces = new Map(), groups = 0, posesNo3d = 0, nodesNo3d = 0;
    for (var f = 0; f < frames.length; f++) {
        if (f % STEP_FRAMES === 0) yield { done: f, total: frames.length };
        var frameIdx = frames[f], compared = 0, no3d = 0;
        var here = session.instanceGroups.get(frameIdx) || [];
        for (var g = 0; g < here.length; g++) {
            var r = reader.read(frameIdx, here[g]);
            compared += r.compared; no3d += r.nodesNo3d;
            if (!(r.px >= 0)) continue;
            var animal = animalOf(here[g]), trace = traces.get(animal);
            if (!trace) traces.set(animal, trace = newTrace());
            pushTrace(trace, frameIdx, r);
        }
        if (frameIdx >= lo && frameIdx <= hi) {
            posesNo3d += Math.max(0, poseCount(session, frameIdx, names) - compared);
            nodesNo3d += no3d;
        }
    }

    for (var t0 of traces.values()) groups += t0.n;
    var all = new Float64Array(groups), at = 0;
    for (var t1 of traces.values()) { all.set(t1.px.subarray(0, t1.n), at); at += t1.n; }
    var median = medianOf(all);
    var cutoff = opts.cutoff != null ? opts.cutoff : AUTO_CUTOFF_FACTOR * median;
    var gap = Math.max(1, opts.fps > 0 ? opts.fps : 30);

    var places = [];
    for (var [id, t] of traces) {
        var place = null;
        for (var i = 0; i < t.n; i++) {
            var fr = t.frame[i];
            if (!(t.px[i] > cutoff) || fr < lo || fr > hi) continue;
            if (!place || fr - place.last >= gap) {
                place = { frameIdx: fr, camera: '', node: '', animal: id, px: -1, first: fr, last: fr };
                places.push(place);
            }
            place.last = fr;
            if (t.px[i] > place.px) {
                place.px = t.px[i]; place.frameIdx = fr;
                place.camera = names[t.camera[i]]; place.node = reader.nodeNames[t.node[i]];
            }
        }
    }
    places.sort(function (a, b) { return (b.px - a.px) || (a.frameIdx - b.frameIdx) || (a.animal - b.animal); });
    yield { done: frames.length, total: frames.length };
    return {
        places: places.slice(0, opts.places != null ? opts.places : DEFAULT_PLACES),
        found: places.length, cutoff: cutoff, median: median, groups: groups,
        posesNo3d: posesNo3d, nodesNo3d: nodesNo3d,
    };
}

/** `worstErrorSteps`, straight through. */
export function findWorstErrors(session, opts) {
    var steps = worstErrorSteps(session, opts), s;
    while (!(s = steps.next()).done);
    return s.value;
}

/**
 * What a listed place reads NOW: the worst node of its animal in its camera on its frame.
 * It drops as the node is moved to where the 3D says, whatever the list was made from.
 * `stale`: the group was edited and its 3D not solved since, so the mistake is still in
 * the 3D and the true distance is known only after it is triangulated.
 *
 * An animal the session no longer has (its identity was removed, or a file edited
 * elsewhere numbers them differently) gives the worst of any animal there instead.
 *
 * @param {Session} session
 * @param {{camera: string, frameIdx: number, animal: number, leaveOutTail: boolean}} place
 * @returns {{px: number, node: string, animal: number, stale: boolean}|null} null when the animal has no
 *   pose with 3D there any more
 */
export function placeErrorNow(session, place) {
    var groups = session.instanceGroups.get(place.frameIdx) || [];
    var known = place.animal === NO_ANIMAL || !!session.getIdentity(place.animal);
    var reader = createErrorReader(session, place), best = null;
    groups.forEach(function (g) {
        if (known && animalOf(g) !== place.animal) return;
        var r = reader.read(place.frameIdx, g, place.camera);
        if (r.px >= 0 && !(best && r.px <= best.px)) {
            best = { px: r.px, node: reader.nodeNames[r.node], animal: animalOf(g), stale: !!g.dirty };
        }
    });
    return best;
}
