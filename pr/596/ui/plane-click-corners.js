/**
 * ui/plane-click-corners.js — Define Planes ▸ Planes ▸ Actions ▸ Click corners
 * (K): click a plane's corners straight into the views, campy-live-view's way
 * of drawing a cage (campy/liveview.py, "The cage (k)").
 *
 * While it is on, for the selected plane (or a new one):
 *  - A left click in a view, released where it was pressed, puts the plane's
 *    next corner there: the first of its nodes this view has no click for,
 *    or a new node (A, B, C…) once every node has one. A press that moves
 *    pans the view, as it always does; poses are not edited.
 *  - A click on a node of another plane (a floor corner, for a wall) shares
 *    it as this plane's next corner, as walls share the floor's corners; a
 *    press on it that moves still drags it. When this plane still has a
 *    corner this view has no click for, the click places that one there.
 *  - A right click there says this view does not see the next corner (the
 *    node is turned off here). A right click on a node still turns it off or
 *    on, as everywhere in Define Planes.
 *  - Backspace takes back the last corner of the view last clicked (a node it
 *    made goes too). Esc or K stops.
 *  - After every change each corner in 2+ views is triangulated
 *    (`triangulatePlane`), and a cross (a reprojected, `derived` point) shows
 *    where it lands in every view without a click for it. A cross dragged, or
 *    clicked, is that view's corner there. Nodes the mode makes are linked in
 *    order and closed, so 3 corners draw the outline in every view and in 3D.
 *  - A corner whose views disagree by more than 12 px is ringed red in every
 *    view; with 3+ views, the one that is off (pose/plane-corner-check.js) gets
 *    a red cross where the others put the corner, with a line from its click,
 *    and clicking that cross moves its corner there. The panel says each
 *    corner's state, and in green when the plane is ready.
 *
 * Triangulate and Fit work as before. Nothing here is saved beyond the nodes,
 * planes and placements it writes, which save as any other.
 *
 * Depends on: ui/plane-definition.js (circular, call-time only),
 * ui/app-state.js, pose/plane-corner-check.js, pose/triangulation.js,
 * import-export/save-load.js, ui/keyboard-target.js.
 */
import { state, interactionManager } from './app-state.js?v=184fe74b2e70';
import {
    planeModel, planeState, getPlane, getSelectedPlane, createPlane,
    refreshPlanePanel, redraw, syncPlanes3D, triangulatePlane, isPlaneModeActive,
} from './plane-definition.js?v=184fe74b2e70';
import { setStatus, markDirty } from '../import-export/save-load.js?v=184fe74b2e70';
import { checkCorner, cornerLine, cornersSummary, CORNER_AGREE_PX } from '../pose/plane-corner-check.js?v=184fe74b2e70';
import { reprojectPointCamera, cameraDepth } from '../pose/triangulation.js?v=184fe74b2e70';
import { shouldIgnoreShortcut } from './keyboard-target.js?v=184fe74b2e70';

/** A press that moves more than this (screen px) pans instead of clicking (campy's CAGE_PAN_PX). */
export const CLICK_MOVE_PX = 4;
/** A click this near (screen px) a red cross moves its corner there (campy's CAGE_GRAB_PX). */
const CROSS_GRAB_PX = 12;
const RED = '#ff4d4d';

var _on = false;
var _planeId = null;
/** @type {{view:string, idx:number, id:number, before:Object, made:boolean, edges:Array|null}[]} */
var _history = [];
var _lastView = null;
/** @type {{id:number, name:string, cameras:string[], check:Object}[]} */
var _checks = [];
var _press = null;

/** Is Click corners on? */
export function isClickCornersActive() {
    if (!_on) return false;
    if (!isPlaneModeActive() || !getPlane(_planeId)) { stop(true); return false; }
    return true;
}

/** The plane being clicked, or null. */
export function clickCornersPlane() {
    return isClickCornersActive() ? getPlane(_planeId) : null;
}

/** Each corner's check, as the panel and the overlay show them (for tests). */
export function clickCornerChecks() {
    return _checks.map(function (c) {
        return { id: c.id, name: c.name, cameras: c.cameras.slice(), worst: c.check.worst,
            agree: c.check.agree, off: c.check.off ? { name: c.check.off.name, px: c.check.off.px, at: c.check.off.at } : null };
    });
}

/** K and the button: on, or off. */
export function toggleClickCorners() {
    if (_on) stop(); else start();
}

function start() {
    if (!isPlaneModeActive()) {
        setStatus('Click corners works in Define Planes (View ▸ Define Planes)', 'warning');
        return false;
    }
    var session = state.session;
    if (!session || !session.cameras || session.cameras.length < 2) {
        setStatus('Load a calibration for 2+ cameras first', 'warning');
        return false;
    }
    var plane = getSelectedPlane() || createPlane();
    planeState.selectedPlaneId = plane.id;
    _on = true;
    _planeId = plane.id;
    _history = [];
    _lastView = null;
    resolve();
    refreshPlanePanel();
    redraw();
    setStatus('Click corners: click the corners of "' + plane.name + '" in the same order in 2 or more views ' +
        '(right click: not seen there; Backspace: undo; Esc or K: stop)', 'success');
    return true;
}

function stop(quiet) {
    if (!_on) return;
    _on = false;
    _planeId = null;
    _history = [];
    _checks = [];
    _press = null;
    if (quiet) return;
    refreshPlanePanel();
    redraw();
    setStatus('Stopped clicking corners');
}

/** Turn it off (leaving Define Planes, a load). */
export function stopClickCorners() { stop(); }

// ---------------------------------------------------------------------------
// The corners
// ---------------------------------------------------------------------------

function cameraOf(name) {
    var cams = (state.session && state.session.cameras) || [];
    for (var i = 0; i < cams.length; i++) if (cams[i].name === name) return cams[i];
    return null;
}

function hasView(name) {
    return (state.views || []).some(function (v) { return v.name === name; });
}

/** Does `inst` say something of its own about pool index `pi`: a click, or "not seen"? */
function clickedHere(inst, pi) {
    return !!inst && ((inst.hasPoint(pi) && !inst.isNodeDerived(pi)) || inst.isNodeNulled(pi));
}

/** A free node name: A, B, … Z, then A2, B2, … */
function nextLetter(pool) {
    var taken = new Set(pool.nodes.map(function (n) { return n.name; }));
    for (var round = 1; ; round++) {
        for (var c = 0; c < 26; c++) {
            var name = String.fromCharCode(65 + c) + (round > 1 ? round : '');
            if (!taken.has(name)) return name;
        }
    }
}

/** The plane's first node `view` has no click for, or null. */
function unclickedCorner(plane, view) {
    var model = planeModel();
    var inst = model.getInstance(view);
    for (var k = 0; k < plane.nodeIds.length; k++) {
        if (!clickedHere(inst, model.pool.indexOf(plane.nodeIds[k]))) return plane.nodeIds[k];
    }
    return null;
}

/**
 * Node `id` joins the plane as its last corner, linked after the last one and
 * closing the ring. -> the plane's links before, to put back on Backspace.
 */
function appendCorner(plane, id) {
    var edges = plane.edges.map(function (e) { return e.slice(); });
    var n = plane.nodeIds.length;
    var last = n ? plane.nodeIds[n - 1] : null;
    var first = n ? plane.nodeIds[0] : null;
    plane.addNode(id);
    plane.clearTriangulation();
    if (last != null) {
        // last–first closes the ring once there are 3; the new node goes between.
        if (n >= 3 && plane.hasEdge(last, first)) plane.removeEdgeBetween(last, first);
        if (!plane.hasEdge(last, id)) plane.addEdge(last, id);
        if (n >= 2 && !plane.hasEdge(id, first)) plane.addEdge(id, first);
    }
    return edges;
}

/**
 * The plane's next corner in `view`: its first node this view has no click
 * for, else a new node, linked after the last one and closing the ring.
 * @returns {{id:number, made:boolean, edges:Array|null}}
 */
function nextCorner(plane, view) {
    var id = unclickedCorner(plane, view);
    if (id != null) return { id: id, made: false, edges: null };
    var node = planeModel().addNode(nextLetter(planeModel().pool));
    return { id: node.id, made: true, edges: appendCorner(plane, node.id) };
}

/** What `inst` holds for `pi`, to put back on Backspace. */
function snapshot(inst, pi) {
    return {
        had: inst.hasPoint(pi), xy: inst.hasPoint(pi) ? inst.getPoint(pi) : null,
        derived: inst.isNodeDerived(pi), nulled: inst.isNodeNulled(pi),
    };
}

/** Put corner `id` in `view` at `xy` (null: not seen there), remembered for Backspace. */
function setCorner(plane, view, id, xy, made, edges, joined) {
    var model = planeModel();
    var inst = model.ensureInstance(view);
    var pi = model.pool.indexOf(id);
    _history.push({ view: view, idx: pi, id: id, before: snapshot(inst, pi), made: !!made, joined: !!joined, edges: edges || null });
    if (xy) {
        inst.setPoint(pi, xy[0], xy[1]);
        inst.nulledNodes.delete(pi);
    } else {
        if (inst.isNodeDerived(pi)) inst.clearPoint(pi);
        inst.nulledNodes.add(pi);
    }
    inst.setNodeDerived(pi, false);
    inst.placedPlanes.add(plane.id);
    inst.modified = true;
    _lastView = view;
    changed();
}

/** Backspace: the last corner of the view last clicked, taken back. */
export function undoLastCorner() {
    if (!isClickCornersActive()) return false;
    var i = _history.length - 1;
    while (i >= 0 && _history[i].view !== _lastView) i--;
    if (i < 0) i = _history.length - 1;
    if (i < 0) { setStatus('No corner to take back'); return false; }
    var h = _history.splice(i, 1)[0];
    var model = planeModel();
    var plane = getPlane(_planeId);
    var inst = model.getInstance(h.view);
    var pi = model.pool.indexOf(h.id);
    if (inst && pi >= 0) {
        if (h.before.had && !h.before.derived) inst.setPoint(pi, h.before.xy[0], h.before.xy[1]);
        else inst.clearPoint(pi);
        inst.setNodeDerived(pi, false);
        if (h.before.nulled) inst.nulledNodes.add(pi); else inst.nulledNodes.delete(pi);
    }
    if (h.made && plane && !_history.some(function (o) { return o.id === h.id; })) {
        // A node this click made goes with it, and the links it brought.
        model.deleteNode(h.id);
        plane.edges = h.edges;
    } else if (h.joined && plane && !_history.some(function (o) { return o.id === h.id; })) {
        // Another plane's node this click shared leaves this plane (it stays in its own).
        plane.removeNode(h.id);
        plane.edges = h.edges;
        plane.clearTriangulation();
    }
    _lastView = h.view;
    changed();
    setStatus('Took back a corner in ' + h.view);
    return true;
}

/**
 * Re-solve after a change: each corner's 3D from its clicks, the crosses in
 * the views without one, and each corner's check.
 */
function resolve() {
    var plane = getPlane(_planeId);
    var session = state.session;
    _checks = [];
    if (!plane || !session) return;
    var model = planeModel();
    var pool = model.pool;
    var cams = (session.cameras || []).filter(function (c) { return hasView(c.name); });

    var solvable = false;
    for (var k = 0; k < plane.nodeIds.length; k++) {
        var id = plane.nodeIds[k];
        var pi = pool.indexOf(id);
        var obs = [];
        for (var c = 0; c < cams.length; c++) {
            var inst = model.getInstance(cams[c].name);
            if (!inst || !inst.isPlanePlaced(plane.id)) continue;
            if (inst.hasPoint(pi) && !inst.isNodeNulled(pi) && !inst.isNodeDerived(pi)) {
                obs.push({ name: cams[c].name, camera: cams[c], xy: inst.getPoint(pi) });
            }
        }
        var node = pool.getNode(id);
        var check = checkCorner(obs, CORNER_AGREE_PX);
        _checks.push({ id: id, name: node ? node.name : '?', cameras: obs.map(function (o) { return o.name; }), check: check });
        if (obs.length >= 2) solvable = true;
        else if (node && !node.immutable) model.invalidateNode3D(id);
    }
    if (solvable) triangulatePlane(plane);

    // A cross wherever a corner has 3D and no click.
    for (var v = 0; v < cams.length; v++) {
        var cam = cams[v];
        var at = model.getInstance(cam.name);
        for (var j = 0; j < plane.nodeIds.length; j++) {
            var pj = pool.indexOf(plane.nodeIds[j]);
            if (clickedHere(at, pj)) continue;
            var nd = pool.getNode(plane.nodeIds[j]);
            var xyz = nd && nd.hasPoint3d() ? Array.from(nd.getPoint3d()) : null;
            var uv = xyz && cameraDepth(xyz, cam) > 0 ? reprojectPointCamera(xyz, cam) : null;
            if (uv && isFinite(uv[0]) && isFinite(uv[1])) {
                at = model.ensureInstance(cam.name);
                at.setPoint(pj, uv[0], uv[1]);
                at.setNodeDerived(pj, true);
                at.placedPlanes.add(plane.id);
            } else if (at && at.isNodeDerived(pj)) {
                at.clearPoint(pj);
                at.setNodeDerived(pj, false);
            }
        }
    }
}

function changed() {
    resolve();
    markDirty();
    syncPlanes3D();
    refreshPlanePanel();
    redraw();
}

/** A plane node was dragged (`onPlaneChanged`): solve again. */
export function clickCornersEdited() {
    if (!isClickCornersActive()) return;
    resolve();
    syncPlanes3D();
}

// ---------------------------------------------------------------------------
// The mouse and the keys
// ---------------------------------------------------------------------------

function viewAt(target) {
    var cell = target && target.closest ? target.closest('.video-cell') : null;
    return cell ? cell.getAttribute('data-view-name') : null;
}

/** Video px per screen px at (x, y) of `view`. */
function videoPerScreenPx(view, x, y) {
    var a = interactionManager.canvasToVideo(x, y, view);
    var b = interactionManager.canvasToVideo(x + 10, y, view);
    return Math.hypot(b[0] - a[0], b[1] - a[1]) / 10;
}

/** The corner whose red cross in `view` is under (vx, vy), or null. */
function redCrossAt(view, vx, vy, tolVideo) {
    for (var i = 0; i < _checks.length; i++) {
        var off = _checks[i].check.off;
        if (!off || off.name !== view || !off.at) continue;
        if (Math.hypot(off.at[0] - vx, off.at[1] - vy) <= tolVideo) return { id: _checks[i].id, at: off.at };
    }
    return null;
}

function onMouseDown(e) {
    _press = null;
    if (!isClickCornersActive() || !interactionManager || (e.button !== 0 && e.button !== 2)) return;
    var view = viewAt(e.target);
    if (!view || !cameraOf(view)) return;
    var vxy = interactionManager.canvasToVideo(e.clientX, e.clientY, view);
    var hit = interactionManager.findNearestPlaneNode(vxy[0], vxy[1], view);
    var press = { view: view, x: e.clientX, y: e.clientY, vxy: vxy, button: e.button, node: null, cross: null, share: null };
    if (hit) {
        // A node under the press: the interaction manager drags it (or a right
        // click turns it off). A cross clicked without moving it is a click.
        if (e.button !== 0) return;
        var idx = hit.nodeIdx;
        if (idx === -1) return;
        var inst = planeModel().getInstance(view);
        var hitNode = planeModel().pool.nodeAt(idx);
        var own = getPlane(_planeId);
        if (hitNode && own && !own.hasNode(hitNode.id)) {
            // Another plane's node (a floor corner under a wall's): a click
            // shares it as this plane's next corner; a press that moves drags it.
            press.share = hitNode;
        } else {
            if (!inst || !inst.isNodeDerived(idx)) return;
            press.node = hitNode;
        }
    } else if (e.button === 0) {
        press.cross = redCrossAt(view, vxy[0], vxy[1], CROSS_GRAB_PX * videoPerScreenPx(view, e.clientX, e.clientY));
    }
    _press = press;
}

function onMouseUp(e) {
    var press = _press;
    _press = null;
    if (!press || !isClickCornersActive() || e.button !== press.button) return;
    if (Math.max(Math.abs(e.clientX - press.x), Math.abs(e.clientY - press.y)) > CLICK_MOVE_PX) return;
    var plane = getPlane(_planeId);
    if (press.node) {
        var inst = planeModel().getInstance(press.view);
        var pi = planeModel().pool.indexOf(press.node.id);
        // Still a cross (the interaction manager did not drag it): it is this view's corner, where clicked.
        if (inst && inst.isNodeDerived(pi)) setCorner(plane, press.view, press.node.id, press.vxy, false, null);
        return;
    }
    if (press.cross) {
        setCorner(plane, press.view, press.cross.id, press.cross.at.slice(), false, null);
        return;
    }
    if (press.share && plane && !plane.hasNode(press.share.id) && unclickedCorner(plane, press.view) == null) {
        var model = planeModel();
        var sInst = model.getInstance(press.view);
        var si = model.pool.indexOf(press.share.id);
        // Its click here stays where it is; a cross of it becomes a click where clicked.
        var at = sInst && sInst.hasPoint(si) && !sInst.isNodeDerived(si) && !sInst.isNodeNulled(si) ? sInst.getPoint(si) : press.vxy;
        setCorner(plane, press.view, press.share.id, at, false, appendCorner(plane, press.share.id), true);
        setStatus('Corner ' + plane.nodeIds.length + ' of "' + plane.name + '" is ' + press.share.name + ', shared with its other plane');
        return;
    }
    var next = nextCorner(plane, press.view);
    setCorner(plane, press.view, next.id, press.button === 0 ? press.vxy : null, next.made, next.edges);
}

function onKeyDown(e) {
    if (!isClickCornersActive() || e.ctrlKey || e.metaKey || e.altKey || shouldIgnoreShortcut(e)) return;
    if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        e.stopImmediatePropagation();
        undoLastCorner();
    } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        stop();
    }
}

// ---------------------------------------------------------------------------
// Drawing and the panel
// ---------------------------------------------------------------------------

/**
 * On `viewName`'s overlay, after the plane nodes (`drawPlaneOverlays`): the
 * crosses, a red ring on each corner whose views disagree, and in the view
 * that is off, its red cross with a line from its click.
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} viewName
 * @param {function(number, number):{x:number,y:number}} tf - video → canvas.
 */
export function drawClickCornerMarks(ctx, viewName, tf) {
    var plane = clickCornersPlane();
    if (!plane) return;
    var model = planeModel();
    var inst = model.getInstance(viewName);
    if (!inst) return;
    var r = planeState.nodeSize;
    ctx.save();
    for (var i = 0; i < _checks.length; i++) {
        var c = _checks[i];
        var pi = model.pool.indexOf(c.id);
        var node = model.pool.getNode(c.id);
        var bad = c.check.views >= 2 && !c.check.agree;
        if (pi >= 0 && inst.hasPoint(pi) && inst.isNodeDerived(pi)) {
            var q = tf(inst.getX(pi), inst.getY(pi));
            cross(ctx, q, 6, bad ? RED : (node && node.color) || '#ffeb3b', bad ? 2 : 1.5);
        }
        if (!bad) continue;
        if (pi >= 0 && inst.hasPoint(pi) && !inst.isNodeDerived(pi) && !inst.isNodeNulled(pi)) {
            var p = tf(inst.getX(pi), inst.getY(pi));
            ctx.beginPath();
            ctx.arc(p.x, p.y, r + 4, 0, Math.PI * 2);
            ctx.lineWidth = 2;
            ctx.strokeStyle = RED;
            ctx.stroke();
            var off = c.check.off;
            if (off && off.name === viewName && off.at) {
                var t = tf(off.at[0], off.at[1]);
                ctx.beginPath();
                ctx.moveTo(p.x, p.y);
                ctx.lineTo(t.x, t.y);
                ctx.lineWidth = 1.5;
                ctx.stroke();
                cross(ctx, t, 7, RED, 2);
            }
        }
    }
    ctx.restore();
}

function cross(ctx, p, s, color, width) {
    ctx.beginPath();
    ctx.moveTo(p.x - s, p.y - s); ctx.lineTo(p.x + s, p.y + s);
    ctx.moveTo(p.x - s, p.y + s); ctx.lineTo(p.x + s, p.y - s);
    ctx.lineWidth = width + 2;
    ctx.strokeStyle = 'rgba(0,0,0,0.7)';
    ctx.stroke();
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.stroke();
}

/** The Click corners button and, while on, each corner's line (`refreshPlanePanel`). */
export function renderClickCorners() {
    var btn = document.getElementById('btnPlaneClickCorners');
    var box = document.getElementById('planeClickCornersStatus');
    if (!btn || !box) return;
    var on = isClickCornersActive() && _planeId === planeState.selectedPlaneId;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.textContent = on ? 'Stop clicking corners' : 'Click corners';
    btn.disabled = !(state.session && state.session.cameras && state.session.cameras.length >= 2);
    box.textContent = '';
    box.style.display = on ? '' : 'none';
    if (!on) return;
    var lines = _checks.map(function (c, k) { return cornerLine(k, c.name, c.check, c.cameras, CORNER_AGREE_PX); });
    var all = [cornersSummary(lines)].concat(lines);
    for (var i = 0; i < all.length; i++) {
        var row = document.createElement('div');
        row.className = 'plane-corner-line ' + all[i].kind;
        row.textContent = all[i].text;
        box.appendChild(row);
    }
}

/** One-time wiring (`setupPlaneDefinition`). */
export function setupClickCorners() {
    var btn = document.getElementById('btnPlaneClickCorners');
    if (btn) btn.addEventListener('click', function () { toggleClickCorners(); });
    var dock = document.getElementById('videoDock');
    // Capture: the interaction manager stops a press on a plane node (a cross) from going further.
    if (dock) dock.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('mouseup', onMouseUp);
    window.addEventListener('keydown', onKeyDown, true);
}
