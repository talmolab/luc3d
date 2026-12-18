/**
 * Shift+click marks a pose done, as in SLEAP 1.6.5: every node of a user pose
 * becomes touched (`Instance.setUntouchedNodes(null)`), so its names turn green
 * and a save writes each placed node with `complete = 1`.
 *
 * SLEAP 1.6.5 (`QtNode.mousePressEvent`, `sleap/gui/widgets/video.py`): a
 * left press on a node, or on its name, with Shift alone selects the pose and
 * runs `updatePoints(complete=True)`, which sets `complete` on every node; a
 * prediction's node ignores the press. It never toggles: a second Shift+click
 * leaves a done pose done.
 *
 * LUC3D adds a one-step undo the owner asked for (Cmd/Ctrl+Z right after;
 * `undoMarkPoseDone`): it puts back the nodes that were untouched, as long as
 * the pose has not been edited since.
 *
 * DOM-free.
 */

/**
 * Is this mouse press the mark-done click? The left button with Shift and no
 * other modifier (Shift+Alt, Shift+Cmd and Shift+Ctrl are not it).
 * @param {MouseEvent} e
 * @returns {boolean}
 */
export function isMarkDoneClick(e) {
    return !!e && e.button === 0 && !!e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
}

/**
 * What an edit of `inst` would change: where each node is, which are hidden or
 * occluded, and its type. Compared at undo time, so an undo never applies to a
 * pose edited after it was marked done.
 * @param {import('./pose-data.js?v=bcc4aca2ce60').Instance} inst
 * @returns {string}
 */
export function poseEditSignature(inst) {
    var n = inst.numNodes;
    var pts = [];
    for (var k = 0; k < n; k++) {
        var hasPt = inst.hasPoint(k);
        pts.push(hasPt ? [inst.getX(k), inst.getY(k)] : null);
    }
    var nulled = inst.nulledNodes ? Array.from(inst.nulledNodes).sort(function (a, b) { return a - b; }) : [];
    var occ = [];
    if (typeof inst.isOccluded === 'function') {
        for (var j = 0; j < n; j++) if (inst.isOccluded(j)) occ.push(j);
    }
    return JSON.stringify([inst.type, n, pts, nulled, occ]);
}

/**
 * Mark every node of a user pose touched (Shift+click).
 *
 * @param {import('./pose-data.js?v=bcc4aca2ce60').Instance} inst
 * @returns {{instance: object, before: number[], signature: string}|null}
 *   the undo record, or null when nothing changed: not a user pose (a
 *   prediction or a reprojection is left alone, as SLEAP leaves a
 *   prediction), or every node already touched.
 */
export function markPoseDone(inst) {
    if (!inst || inst.type !== 'user' || typeof inst.untouchedNodes !== 'function') return null;
    var before = inst.untouchedNodes();
    if (!before) return null;
    inst.setUntouchedNodes(null);
    return { instance: inst, before: before, signature: poseEditSignature(inst) };
}

/**
 * Undo a `markPoseDone`: the nodes that were untouched are untouched again.
 * Refused (returns false, changes nothing) when there is no record, when the
 * pose was edited since (moved, hidden, shown, re-typed, or a node marked
 * untouched again), or when `stillThere` says the pose is no longer where it
 * was marked.
 *
 * @param {{instance: object, before: number[], signature: string}|null} rec
 * @param {() => boolean} [stillThere]
 * @returns {boolean} whether it was undone
 */
export function undoMarkPoseDone(rec, stillThere) {
    if (!rec || !rec.instance) return false;
    var inst = rec.instance;
    if (inst.anyUntouched()) return false;
    if (poseEditSignature(inst) !== rec.signature) return false;
    if (stillThere && !stillThere()) return false;
    inst.setUntouchedNodes(rec.before);
    return true;
}
