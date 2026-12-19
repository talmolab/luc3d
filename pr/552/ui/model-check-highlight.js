/**
 * ui/model-check-highlight.js — marks the selected prediction error in its
 * camera's view: a box around the hand-labelled animal with prediction errors, a
 * ring on each node error, and, where the node was predicted on another labelled node, a
 * dashed line to that node (and a thin box around the neighbour it belongs to).
 *
 * Each ring carries its node's name; the overlay's own node names are left out
 * on that view and frame (`modelCheckQuietsLabels`, read by ui/rendering.js), as
 * five animals' names buried the mark.
 *
 * Drawn on its OWN canvas in the view's `.canvas-wrapper` (`.model-check-canvas`),
 * like ui/id-switch-highlight.js: the wrapper's CSS transform carries zoom / pan /
 * rotation, the overlay redraws never clear it, and the overlay-video export does
 * not include it. Static, so it repaints only on the signals the app already
 * sends when something it depends on changes, one repaint per animation frame at
 * most, and none while nothing changes:
 *  - a frame change (`updateModelCheckHighlight`, from ui/ui-wiring.js
 *    `updateSeekbarVisual`, beside the ID Switches bar);
 *  - every overlay redraw (`modelCheckBeforeDraw`, from ui/rendering.js
 *    `drawAllOverlays`): an edit, a lazy frame arriving, a session switch;
 *  - a view's zoom, pan or resize (`modelCheckViewTransformed`, from
 *    `noteOverlayViewTransform`), since the canvas follows the zoom's scale.
 * Where the animal is (`locate()`) is computed at most once per overlay redraw
 * and shared by the repaint and `modelCheckQuietsLabels` (every view's draw).
 *
 * Driven by ui/model-check-panel.js: `setModelCheckHighlight(target)` on
 * selection; `setModelCheckDrawListener(fn)` hears each overlay redraw's frame,
 * so the panel can drop what it worked out for that frame's rows.
 */

import { state } from './app-state.js?v=43e1c317bcd9';
import { makeVideoToCanvasTransform } from './overlays.js?v=43e1c317bcd9';
import { spreadLabels } from '../import-export/model-check.js?v=43e1c317bcd9';

var _target = null;     // {session, camera, frame, label, locate: () => {target, nodes, others} | null, onLocated?}
var _raf = 0;
var _loc;               // locate()'s answer for this redraw (undefined = not asked yet)
var _drawListener = null;
var _canvases = new WeakMap();
var _drawn = null;      // {canvas, sig} — what is on screen
var _lastSig = '';

/** Colours: the animal with errors (orange), its node errors (red), the neighbours they were predicted on (grey). */
export var MODEL_CHECK_COLORS = Object.freeze({ animal: '255, 140, 40', node: '255, 70, 60', other: '220, 220, 220' });

/**
 * Select what to mark, or `null` to stop.
 * `onLocated(loc, view)` (optional) runs once, the first time `locate()` finds the
 * animal on its frame (a lazy frame may arrive later than the seek).
 * @param {?{session, camera: string, frame: number, label: string, onLocated?: Function,
 *   locate: () => ?{target: Instance, nodes: Array<{k: number, name: string, ref?: {inst: Instance, j: number}}>,
 *   others: Array<{inst: Instance, label: string}>}}} target
 */
export function setModelCheckHighlight(target) {
    _target = target ? Object.assign({}, target, { located: false }) : null;
    _loc = undefined;
    _lastSig = '';
    clear();
    updateModelCheckHighlight(state.currentFrame);
}

/**
 * True while `view` draws the selected entry's frame and the animal is there to
 * mark: ui/rendering.js then leaves out the overlay's node names (user and
 * reprojected) on that view for that draw, so the rings name the node errors
 * and nothing else does. Every other view and frame keeps the Visibility
 * settings; nothing is written to them.
 */
export function modelCheckQuietsLabels(view, frame) {
    if (!_target || frame !== _target.frame || state.session !== _target.session) return false;
    if ((view.cameraName || view.name) !== _target.camera) return false;
    var loc = currentLoc();
    return !!(loc && loc.target);
}

/** Where the animal is: worked out once per overlay redraw (`modelCheckBeforeDraw` forgets it). */
function currentLoc() {
    if (_loc === undefined) _loc = _target ? _target.locate() : null;
    return _loc;
}

/** ui/model-check-panel.js hears each overlay redraw's frame (to drop what it cached for that frame's rows). */
export function setModelCheckDrawListener(fn) { _drawListener = fn || null; }

/**
 * Called by ui/rendering.js `drawAllOverlays` before it draws `frame`: whatever
 * changed (an edit, a lazy frame arriving) is read afresh, and the mark repaints
 * once after the draw if it is on that frame.
 */
export function modelCheckBeforeDraw(frame) {
    if (_drawListener) _drawListener(frame);
    if (!_target) return;
    _loc = undefined;
    if (frame === _target.frame && state.session === _target.session) schedule();
}

/** Called on a view's zoom, pan or resize (ui/rendering.js `noteOverlayViewTransform`): the canvas follows the zoom. */
export function modelCheckViewTransformed(view) {
    if (!_target || !view || (view.cameraName || view.name) !== _target.camera) return;
    if (state.currentFrame === _target.frame && state.session === _target.session) schedule();
}

/** @returns {?{camera, frame, label}} (tests) */
export function getModelCheckHighlight() {
    return _target ? { camera: _target.camera, frame: _target.frame, label: _target.label, drawn: !!_drawn } : null;
}

/** Every frame change: repaint on the entry's frame, clear it elsewhere. */
export function updateModelCheckHighlight(frame) {
    if (!_target || frame !== _target.frame || state.session !== _target.session) { stopLoop(); clear(); return; }
    schedule();
}

/** One repaint on the next animation frame (several asks in one frame make one). */
function schedule() {
    if (!_raf && typeof requestAnimationFrame === 'function') _raf = requestAnimationFrame(tick);
}

function stopLoop() {
    if (_raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(_raf);
    _raf = 0;
}

function clear() {
    if (_drawn) {
        var c = _drawn.canvas;
        c.getContext('2d').clearRect(0, 0, c.width, c.height);
        _drawn = null;
    }
    _lastSig = '';
}

function viewOf(camera) {
    var views = state.views || [];
    for (var i = 0; i < views.length; i++) if ((views[i].cameraName || views[i].name) === camera) return views[i];
    return null;
}

function canvasFor(v) {
    if (!v.wrapper || typeof document === 'undefined') return null;
    var c = _canvases.get(v);
    if (!c || c.parentNode !== v.wrapper) {
        c = document.createElement('canvas');
        c.className = 'model-check-canvas';
        v.wrapper.appendChild(c);
        _canvases.set(v, c);
    }
    var zs = v.zoom && v.zoom.scale ? v.zoom.scale : 1, vw = v.videoWidth || 1, vh = v.videoHeight || 1;
    // The overlay's own limits (ui/rendering.js): a zoomed-in 4K view would pass a canvas's maximum side.
    zs = Math.min(zs, 16384 / vw, 16384 / vh, Math.sqrt(268435456 / (vw * vh)));
    var w = Math.max(1, Math.round(vw * zs)), h = Math.max(1, Math.round(vh * zs));
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
    return c;
}

function pt(inst, k) {
    if (!inst || !(inst.hasPoint ? inst.hasPoint(k) : true)) return null;
    var x = inst.getX(k), y = inst.getY(k);
    return isFinite(x) && isFinite(y) ? { x: x, y: y } : null;
}

function bbox(inst) {
    var b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (var k = 0; k < (inst.numNodes || 0); k++) {
        var p = pt(inst, k);
        if (!p) continue;
        if (p.x < b.x0) b.x0 = p.x; if (p.y < b.y0) b.y0 = p.y;
        if (p.x > b.x1) b.x1 = p.x; if (p.y > b.y1) b.y1 = p.y;
    }
    return b.x1 >= b.x0 ? b : null;
}

function tick() {
    _raf = 0;
    if (!_target || state.currentFrame !== _target.frame || state.session !== _target.session) { clear(); return; }
    var v = viewOf(_target.camera);
    var c = v && canvasFor(v);
    var loc = c ? currentLoc() : null;
    // Once per selection, the first time the animal is there to draw: let the panel frame it.
    if (loc && loc.target && !_target.located) {
        _target.located = true;
        if (_target.onLocated) _target.onLocated(loc, v);
    }
    // What the picture depends on; nothing to do when it has not changed.
    var sig = c ? [c.width, c.height, c.offsetWidth, v.zoom && v.zoom.scale].join(',') : '';
    if (loc && loc.target) {
        var b = bbox(loc.target);
        sig += '|' + (b ? [b.x0, b.y0, b.x1, b.y1].join(',') : '') + '|' + loc.nodes.map(function (n) {
            var p = pt(loc.target, n.k), q = n.ref ? pt(n.ref.inst, n.ref.j) : null;
            return (p ? p.x + ',' + p.y : '') + (q ? '>' + q.x + ',' + q.y : '');
        }).join(';') + '|' + loc.others.map(function (o) { var ob = bbox(o.inst); return ob ? ob.x0 + ',' + ob.y0 : ''; }).join(';');
    }
    if (sig !== _lastSig || !_drawn || _drawn.canvas !== c) {
        clear();
        if (c && loc && loc.target) paint(v, c, loc);
        _lastSig = sig;
    }
}

function label(ctx, text, x, y, fs, s, rgb) {
    ctx.font = '600 ' + fs + 'px system-ui, sans-serif';
    ctx.textBaseline = 'alphabetic';
    var tw = ctx.measureText(text).width;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
    ctx.fillRect(x, y - fs, tw + 8 * s, fs + 5 * s);
    ctx.fillStyle = 'rgb(' + rgb + ')';
    ctx.fillText(text, x + 4 * s, y);
}

function paint(v, c, loc) {
    var ctx = c.getContext('2d');
    var toC = makeVideoToCanvasTransform(v.videoWidth, v.videoHeight, c.width, c.height);
    var zs = v.zoom && v.zoom.scale ? v.zoom.scale : 1;
    // Lines and text in SCREEN pixels, as ui/id-switch-highlight.js does (holds with the size cap too).
    var s = c.offsetWidth > 0 ? c.width / (c.offsetWidth * zs) : (toC.scale || 1), pad = 8 * s, fs = Math.round(12 * s);
    var box = function (inst, rgb, dash, width, text) {
        var b = bbox(inst);
        if (!b) return;
        var p0 = toC(b.x0, b.y0), p1 = toC(b.x1, b.y1);
        var x = p0.x - pad, y = p0.y - pad, w = p1.x - p0.x + 2 * pad, h = p1.y - p0.y + 2 * pad;
        ctx.setLineDash([]); ctx.lineWidth = width + 2 * s; ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'; ctx.strokeRect(x, y, w, h);
        ctx.setLineDash(dash); ctx.lineWidth = width; ctx.strokeStyle = 'rgb(' + rgb + ')'; ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);
        // The animal's label above its box, a neighbour's below it: the two seldom collide.
        if (text) label(ctx, text, x, below ? y + h + fs + 4 * s : Math.max(fs + 2 * s, y - 5 * s), fs, s, rgb);
        return { x0: x, y0: y, x1: x + w, y1: y + h };
    };
    var below = true;
    ctx.save();
    var area = null, grow = function (b) {
        if (!b) return;
        area = area ? { x0: Math.min(area.x0, b.x0), y0: Math.min(area.y0, b.y0), x1: Math.max(area.x1, b.x1), y1: Math.max(area.y1, b.y1) } : b;
    };
    loc.others.forEach(function (o) { grow(box(o.inst, MODEL_CHECK_COLORS.other, [6 * s, 5 * s], 1.5 * s, o.label)); });
    below = false;
    grow(box(loc.target, MODEL_CHECK_COLORS.animal, [], 2.5 * s, _target.label));
    var rings = [];
    loc.nodes.forEach(function (n) {
        var p = pt(loc.target, n.k);
        if (!p) return;
        var cp = toC(p.x, p.y), r = 7 * s;
        rings.push({ name: n.name, x: cp.x, y: cp.y, r: r });
        var q = n.ref ? pt(n.ref.inst, n.ref.j) : null;
        if (q && (q.x !== p.x || q.y !== p.y)) {
            var cq = toC(q.x, q.y);
            ctx.setLineDash([4 * s, 3 * s]); ctx.lineWidth = 1.5 * s; ctx.strokeStyle = 'rgb(' + MODEL_CHECK_COLORS.node + ')';
            ctx.beginPath(); ctx.moveTo(cp.x, cp.y); ctx.lineTo(cq.x, cq.y); ctx.stroke();
            ctx.setLineDash([]); ctx.beginPath(); ctx.arc(cq.x, cq.y, 4 * s, 0, 2 * Math.PI); ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.lineWidth = 4 * s; ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
        ctx.beginPath(); ctx.arc(cp.x, cp.y, r, 0, 2 * Math.PI); ctx.stroke();
        ctx.lineWidth = 2 * s; ctx.strokeStyle = 'rgb(' + MODEL_CHECK_COLORS.node + ')';
        ctx.beginPath(); ctx.arc(cp.x, cp.y, r, 0, 2 * Math.PI); ctx.stroke();
    });
    // The names, in a column beside the animals, each joined to its ring: node errors
    // cluster, so names written beside their rings covered each other and the boxes.
    if (rings.length && area) {
        var lfs = Math.round(fs * 0.9), gapX = 16 * s, lineH = lfs + 7 * s;
        ctx.font = '600 ' + lfs + 'px system-ui, sans-serif';
        var wMax = Math.max.apply(null, rings.map(function (g) { return ctx.measureText(g.name).width; })) + 8 * s;
        var right = area.x1 + gapX + wMax <= c.width || area.x0 - gapX - wMax < 0;
        var colX = right ? area.x1 + gapX : area.x0 - gapX - wMax;
        var ys = spreadLabels(rings.map(function (g) { return g.y; }), lineH, lineH, c.height - 4 * s);
        rings.forEach(function (g, i) {
            var ly = ys[i], ax = right ? colX : colX + wMax;
            var dx = ax - g.x, dy = ly - g.y, d = Math.hypot(dx, dy) || 1;
            ctx.setLineDash([]); ctx.lineWidth = 1 * s; ctx.strokeStyle = 'rgba(' + MODEL_CHECK_COLORS.node + ', 0.85)';
            ctx.beginPath(); ctx.moveTo(g.x + dx / d * g.r, g.y + dy / d * g.r); ctx.lineTo(ax, ly); ctx.stroke();
            label(ctx, g.name, colX, ly + lfs / 2 - s, lfs, s, MODEL_CHECK_COLORS.node);
        });
    }
    ctx.restore();
    _drawn = { canvas: c };
}
