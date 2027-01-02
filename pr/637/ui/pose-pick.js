/**
 * Picking a pose by keyboard, as in SLEAP 1.6.5: keys 1–9 select the Nth
 * pose in a view, the backtick (`) selects the next one.
 *
 * SLEAP numbers the poses its video player draws, in the frame's order, and
 * counts a prediction only while it is drawn; a number past the last pose
 * selects nothing, and the backtick goes from the last pose back to the first
 * (with nothing selected, to the first). LUC3D numbers what one view draws on
 * the current frame: the grouped poses in the frame's group order, then the
 * ungrouped ones in theirs, each only while its kind (user / predicted) is
 * shown and only with at least one placed point. A reprojection is not a pose
 * of that view and is not numbered.
 *
 * Import-free and DOM-free so Node tests can load it. The caller
 * (`InteractionManager.selectPoseByNumber` / `selectNextPose`) gathers the
 * view's groups and ungrouped poses and selects the entry through the same
 * path a click takes.
 */

function hasPlacedPoint(inst) {
    if (!inst || !(inst.numNodes > 0)) return false;
    if (typeof inst.hasPoint !== 'function') return true;
    for (var n = 0; n < inst.numNodes; n++) {
        if (inst.hasPoint(n)) return true;
    }
    return false;
}

function kindShown(inst, shown) {
    var t = inst.type || 'user';
    if (t === 'predicted') return shown.predicted !== false;
    if (t === 'reprojected') return shown.reprojected !== false;
    return shown.user !== false;
}

/**
 * The poses drawn in `viewName`, in the order keys 1–9 count them.
 *
 * @param {Array<{getInstance: Function}>} groups - the frame's instance groups
 * @param {Array<{id: number, instance: object}>} unlinked - the view's
 *   ungrouped poses on that frame
 * @param {string} viewName
 * @param {{user?: boolean, predicted?: boolean, reprojected?: boolean}} [shown]
 *   which kinds are drawn (missing = drawn)
 * @returns {Array<{group: object}|{unlinked: object}>}
 */
export function posesInView(groups, unlinked, viewName, shown) {
    shown = shown || {};
    var out = [];
    var gs = groups || [];
    for (var g = 0; g < gs.length; g++) {
        var group = gs[g];
        var inst = group && group.getInstance ? group.getInstance(viewName) : null;
        if (hasPlacedPoint(inst) && kindShown(inst, shown)) out.push({ group: group });
    }
    var us = unlinked || [];
    for (var u = 0; u < us.length; u++) {
        var ul = us[u];
        if (ul && hasPlacedPoint(ul.instance) && kindShown(ul.instance, shown)) out.push({ unlinked: ul });
    }
    return out;
}

/** Whether entry `e` is the current selection. */
function isCurrent(e, current) {
    if (!current) return false;
    if (e.group) return !!current.group && current.group === e.group;
    return !!current.unlinked && current.unlinked.id === e.unlinked.id;
}

/**
 * The pose key `n` (1–9) picks, or null when the view has fewer poses.
 * @param {Array} poses - from `posesInView`
 * @param {number} n
 */
export function poseNumber(poses, n) {
    if (!Array.isArray(poses) || !(n >= 1) || n > poses.length) return null;
    return poses[Math.floor(n) - 1];
}

/**
 * The pose the backtick picks: the one after `current` in `poses`, wrapping
 * from the last to the first; the first when `current` is not among them.
 * Null when the view has no pose.
 *
 * @param {Array} poses - from `posesInView`
 * @param {{group?: object, unlinked?: object}|null} current
 */
export function nextPose(poses, current) {
    if (!Array.isArray(poses) || poses.length === 0) return null;
    for (var i = 0; i < poses.length; i++) {
        if (isCurrent(poses[i], current)) return poses[(i + 1) % poses.length];
    }
    return poses[0];
}
