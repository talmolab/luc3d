/**
 * Ctrl+click copies a pose, as in SLEAP 1.6.5 (`QtInstance.duplicate_instance`,
 * `sleap/gui/widgets/video.py`; `AddInstance`, `sleap/gui/commands.py`).
 *
 * On a Mac it is Cmd+click: SLEAP runs on Qt, which reads the Command key as
 * `Qt.ControlModifier`, and Ctrl+click is the Mac's right-click, which hides and
 * shows a node in LUC3D (`isNodeToggleClick`).
 *
 * The copy is a new USER pose in the same view and frame, on the same spot,
 * ungrouped and with no identity (a group holds one pose per view, and that
 * view's place is the source's). It keeps a prediction's track and no other
 * (SLEAP: `if hasattr(copy_instance, "score") ... new_instance.track =
 * copy_instance.track`). Every node keeps its place and whether it is hidden; a
 * node the source lacks is placed beside the others and hidden, as a new
 * instance's are (`InteractionManager._addNewInstance`), so it can be dragged
 * in.
 *
 * DOM-free apart from reading `navigator` in `isApplePlatform`, which a caller
 * may skip by passing `apple`.
 */
import { Instance } from '../pose/pose-data.js?v=9ea7bce7d769';

/**
 * True on a Mac (or an iPad / iPhone), where the copy click is Cmd+click.
 * @param {Navigator} [nav] defaults to the page's `navigator`
 * @returns {boolean}
 */
export function isApplePlatform(nav) {
    if (nav === undefined) nav = (typeof navigator === 'undefined') ? null : navigator;
    if (!nav) return false;
    var plat = nav.platform ||
        (nav.userAgentData && nav.userAgentData.platform) ||
        nav.userAgent || '';
    return /Mac|iPhone|iPad|iPod/i.test(plat);
}

/**
 * Is this mouse press the copy-a-pose click? Left button with Cmd on a Mac,
 * Ctrl elsewhere, and no other modifier (Alt+drag moves a pose, Shift is kept
 * for SLEAP's Shift+click).
 * @param {MouseEvent} e
 * @param {boolean} [apple] defaults to `isApplePlatform()`
 * @returns {boolean}
 */
export function isCopyPoseClick(e, apple) {
    if (!e || e.button !== 0 || e.altKey || e.shiftKey) return false;
    if (apple === undefined) apple = isApplePlatform();
    return apple ? (!!e.metaKey && !e.ctrlKey) : (!!e.ctrlKey && !e.metaKey);
}

/**
 * Is this mouse press the hide / show a node click? The right button, and on a
 * Mac also Ctrl+left-click (the Mac's own right-click, e.g. on a trackpad).
 * Elsewhere Ctrl+left-click copies a pose instead.
 * @param {MouseEvent} e
 * @param {boolean} [apple] defaults to `isApplePlatform()`
 * @returns {boolean}
 */
export function isNodeToggleClick(e, apple) {
    if (!e) return false;
    if (e.button === 2) return true;
    if (apple === undefined) apple = isApplePlatform();
    return apple && e.button === 0 && !!e.ctrlKey;
}

/**
 * A new user pose copied from `source` (a user pose, a prediction or a
 * reprojection), or null when `source` has no node placed.
 *
 * - Placed nodes keep their place. A node hidden in the source (in
 *   `nulledNodes`, or occluded in a prediction or reprojection, which is how a
 *   file's invisible node reads there) is hidden in the copy; a user pose's
 *   occlusion bits are copied as they are, since every writer saves
 *   `visible = !nulled && !occluded`.
 * - A node the source lacks is placed around the middle of the placed ones and
 *   hidden.
 * - Track: a prediction's, else none (`null`). No identity, score 1, marked
 *   modified.
 * - Every node untouched (red name), as SLEAP 1.6.5's copies start with no
 *   point complete (`Instance.markAllUntouched`).
 *
 * @param {Instance} source
 * @returns {Instance|null}
 */
export function copyPose(source) {
    if (!source || !(source.numNodes > 0)) return null;
    var n = source.numNodes;
    var cx = 0, cy = 0, placed = 0, missing = 0;
    for (var i = 0; i < n; i++) {
        if (source.hasPoint(i)) { cx += source.getX(i); cy += source.getY(i); placed++; }
        else missing++;
    }
    if (placed === 0) return null;
    cx = Math.round(cx / placed); cy = Math.round(cy / placed);

    var hidden = new Set();
    var points = new Array(n);
    var seq = 0;
    var spread = 20;
    var userSource = source.type === 'user';
    for (var k = 0; k < n; k++) {
        if (source.hasPoint(k)) {
            points[k] = [source.getX(k), source.getY(k)];
            if ((source.nulledNodes && source.nulledNodes.has(k)) ||
                (!userSource && source.isOccluded(k))) hidden.add(k);
        } else {
            var angle = (2 * Math.PI * seq) / Math.max(missing, 1);
            seq++;
            points[k] = [Math.round(cx + Math.cos(angle) * spread),
                Math.round(cy + Math.sin(angle) * spread)];
            hidden.add(k);
        }
    }

    var track = (source.type === 'predicted' && source.trackIdx != null) ? source.trackIdx : null;
    var copy = new Instance(points, track, 'user', 1.0);
    if (userSource) {
        for (var j = 0; j < n; j++) {
            if (source.hasPoint(j) && source.isOccluded(j)) copy.setOccluded(j, true);
        }
    }
    if (hidden.size > 0) copy.nulledNodes = hidden;
    copy.markAllUntouched();
    copy.modified = true;
    return copy;
}
