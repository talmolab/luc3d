/**
 * drag-magnifier.js — while a node is dragged, a zoomed inset in the view's
 * top-right corner shows the video under it.
 *
 * The node's own marker covers the feature being labelled (a paw, the tail's
 * base) just when it has to be placed. The inset shows the VIDEO around the
 * node, without the overlay, magnified relative to what is on screen (2x by
 * default), with a crosshair where the node is, turned the way the view is
 * turned. Its − / + buttons step the zoom through `MAGNIFIER_ZOOM_STEPS`.
 *
 * - It is pane chrome: a child of the `.video-cell`, a sibling of
 *   `.canvas-wrapper` (which `applyZoom` rotates and scales), so it stays
 *   upright and the same size at every view zoom, like the legend.
 * - It appears once a drag passes the dead zone (`InteractionManager`'s
 *   `_onDragMove`), and stays `MAGNIFIER_LINGER_MS` after the release so the
 *   buttons can be clicked (the button is held during the drag); the pointer
 *   resting on its button bar keeps it. The picture lets clicks through to
 *   the video under it, so a lingering inset never blocks a node; only the
 *   small − / + bar takes the mouse. A frame change hides it (`syncDragMagnifierFrame`,
 *   from `drawAllOverlays`), since the video behind it has moved on.
 * - When the cursor comes within reach of the top-right corner it moves to
 *   the top-left, so it never covers the node being placed. Its side is at
 *   most `MAGNIFIER_PANE_SHARE` of the pane's (`magnifierSide`), and its
 *   − / + bar sits along its top edge, by the pane's other corner controls.
 *   A new press on the video hides one left up from the last drag
 *   (`InteractionManager.onMouseDown`).
 * - Display taste, so browser-local: the zoom in `localStorage`
 *   (`MAGNIFIER_ZOOM_KEY`), on/off in the Visibility panel (`visDragMagnifier`,
 *   saved with the other Visibility settings). Never in the `.slp`.
 *
 * `magnifierTransform` and `stepMagnifierZoom` are pure (Node test:
 * `tests/test-drag-magnifier.mjs`); the rest needs a DOM (e2e:
 * `tests/e2e/drag-magnifier.mjs`). Nothing here runs at import.
 */

/** The zoom levels − and + step through (x what the view shows). */
export const MAGNIFIER_ZOOM_STEPS = [1.5, 2, 3, 4, 6, 8];
export const MAGNIFIER_DEFAULT_ZOOM = 2;
/** How long the inset stays after a drag ends, unless the pointer is on it. */
export const MAGNIFIER_LINGER_MS = 2500;
/**
 * The inset's largest side, CSS px; in a small pane it is smaller. 270 (was
 * 180): at the same zoom it shows 1.5x as much video around the node.
 */
export const MAGNIFIER_SIZE = 270;
/** The inset's side as a share of the pane's smaller side, and its least. */
export const MAGNIFIER_PANE_SHARE = 0.45;
export const MAGNIFIER_MIN_SIZE = 96;

/**
 * The inset's side for a pane `w` x `h` CSS px: `MAGNIFIER_PANE_SHARE` of the
 * smaller side, between `MAGNIFIER_MIN_SIZE` and `MAGNIFIER_SIZE`, so a small
 * pane is not mostly inset.
 * @param {number} w
 * @param {number} h
 * @returns {number}
 */
export function magnifierSide(w, h) {
    const m = Math.min(w, h);
    if (!(m > 0)) return MAGNIFIER_SIZE;
    return Math.round(Math.max(MAGNIFIER_MIN_SIZE, Math.min(MAGNIFIER_SIZE, m * MAGNIFIER_PANE_SHARE)));
}
export const MAGNIFIER_ZOOM_KEY = 'lucidDragMagnifierZoom';

/**
 * The next zoom level from `zoom` in direction `dir` (+1 / -1), clamped to the
 * ends. A value between steps goes to the next step in that direction.
 * @param {number} zoom
 * @param {number} dir
 * @returns {number}
 */
export function stepMagnifierZoom(zoom, dir) {
    const s = MAGNIFIER_ZOOM_STEPS;
    if (!(zoom > 0)) return MAGNIFIER_DEFAULT_ZOOM;
    if (dir > 0) {
        for (let i = 0; i < s.length; i++) if (s[i] > zoom + 1e-9) return s[i];
        return s[s.length - 1];
    }
    for (let i = s.length - 1; i >= 0; i--) if (s[i] < zoom - 1e-9) return s[i];
    return s[0];
}

/**
 * The canvas transform [a, b, c, d, e, f] taking VIDEO px to the inset's
 * backing px: the point `(px, py)` lands in the centre, one video px is
 * `cssPerVideo * zoom` CSS px (times `dpr` backing px), and the picture is
 * turned by `rotationDeg` clockwise, as CSS `rotate()` turns the view.
 *
 * @param {Object} o
 * @param {number} o.px - the node, video px
 * @param {number} o.py
 * @param {number} o.cssPerVideo - CSS px per video px on screen now
 * @param {number} o.zoom - the magnifier's zoom
 * @param {number} [o.rotationDeg] - the view's rotation
 * @param {number} o.size - the inset's side, CSS px
 * @param {number} [o.dpr] - backing px per CSS px
 * @returns {number[]}
 */
export function magnifierTransform(o) {
    const dpr = o.dpr > 0 ? o.dpr : 1;
    const k = o.cssPerVideo * o.zoom * dpr;
    const r = (o.rotationDeg || 0) * Math.PI / 180;
    const c = Math.cos(r) * k, s = Math.sin(r) * k;
    const half = o.size * dpr / 2;
    // x' = c*x - s*y + e ; y' = s*x + c*y + f, with (px, py) -> (half, half).
    return [c, s, -s, c, half - (c * o.px - s * o.py), half - (s * o.px + c * o.py)];
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

/** viewName -> { el, canvas, label, view, point, frameIdx, timer, hovered } */
const insets = new Map();

function storage() {
    try { return globalThis.localStorage || null; } catch (e) { return null; }
}

/** The zoom the user last chose, or the default. */
export function magnifierZoom() {
    const st = storage();
    let v = NaN;
    try { v = st ? parseFloat(st.getItem(MAGNIFIER_ZOOM_KEY)) : NaN; } catch (e) { /* best effort */ }
    return MAGNIFIER_ZOOM_STEPS.indexOf(v) >= 0 ? v : MAGNIFIER_DEFAULT_ZOOM;
}

function saveZoom(z) {
    const st = storage();
    try { if (st) st.setItem(MAGNIFIER_ZOOM_KEY, String(z)); } catch (e) { /* best effort */ }
}

/** Whether the Visibility panel's switch is on (on when the panel is absent). */
export function magnifierEnabled() {
    const el = typeof document !== 'undefined' ? document.getElementById('visDragMagnifier') : null;
    return el ? !!el.checked : true;
}

function lingerMs() {
    const v = globalThis.__lucidMagnifierLingerMs;   // test knob
    return typeof v === 'number' && v >= 0 ? v : MAGNIFIER_LINGER_MS;
}

function cellOf(view) {
    const c = view && (view.canvas || view.overlayCanvas);
    return c && c.closest ? c.closest('.video-cell') : null;
}

function buildInset(viewName, cell) {
    const el = document.createElement('div');
    el.className = 'drag-magnifier';
    el.setAttribute('data-view-name', viewName);
    el.hidden = true;

    const canvas = document.createElement('canvas');
    canvas.className = 'drag-magnifier-canvas';
    el.appendChild(canvas);

    const bar = document.createElement('div');
    bar.className = 'drag-magnifier-bar';
    const minus = document.createElement('button');
    minus.className = 'drag-magnifier-btn';
    minus.setAttribute('data-step', '-1');
    minus.textContent = '−';
    minus.title = 'Zoom the magnifier out';
    const label = document.createElement('span');
    label.className = 'drag-magnifier-zoom';
    const plus = document.createElement('button');
    plus.className = 'drag-magnifier-btn';
    plus.setAttribute('data-step', '1');
    plus.textContent = '+';
    plus.title = 'Zoom the magnifier in';
    bar.appendChild(minus);
    bar.appendChild(label);
    bar.appendChild(plus);
    el.appendChild(bar);
    // The picture lets clicks through (CSS `pointer-events: none`), so a node
    // under a lingering inset stays clickable; only this bar takes the mouse,
    // and its clicks are for its buttons, not the cell's pan / box zoom.
    bar.addEventListener('mousedown', function (e) { e.stopPropagation(); });

    const rec = { el: el, canvas: canvas, label: label, view: null, point: null,
        cssPerVideo: 1, color: null, frameIdx: null, timer: 0, hovered: false, dragging: false };
    [minus, plus].forEach(function (btn) {
        btn.addEventListener('click', function (e) {
            e.stopPropagation();
            const z = stepMagnifierZoom(magnifierZoom(), parseInt(btn.getAttribute('data-step'), 10));
            saveZoom(z);
            paint(rec);
        });
    });
    bar.addEventListener('mouseenter', function () {
        rec.hovered = true;
        if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
    });
    bar.addEventListener('mouseleave', function () {
        rec.hovered = false;
        if (!rec.dragging && !el.hidden) armHide(rec);
    });
    cell.appendChild(el);
    return rec;
}

function paint(rec) {
    const view = rec.view, p = rec.point;
    if (!view || !p) return;
    const zoom = magnifierZoom();
    rec.label.textContent = zoom + '×';
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const cell = rec.el.parentElement;
    const css = cell ? magnifierSide(cell.clientWidth, cell.clientHeight) : MAGNIFIER_SIZE;
    if (rec.el.style.width !== css + 'px') {
        rec.el.style.width = css + 'px';
        rec.canvas.style.width = css + 'px';
        rec.canvas.style.height = css + 'px';
    }
    const side = Math.round(css * dpr);
    const canvas = rec.canvas;
    if (canvas.width !== side) canvas.width = side;
    if (canvas.height !== side) canvas.height = side;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#111111';
    ctx.fillRect(0, 0, side, side);

    const src = view.canvas;
    const vw = view.videoWidth || (src ? src.width : 0);
    const vh = view.videoHeight || (src ? src.height : 0);
    if (src && vw > 0 && vh > 0 && src.width > 0 && src.height > 0) {
        const t = magnifierTransform({ px: p[0], py: p[1], cssPerVideo: rec.cssPerVideo,
            zoom: zoom, rotationDeg: view.rotation || 0, size: css, dpr: dpr });
        ctx.save();
        ctx.setTransform(t[0], t[1], t[2], t[3], t[4], t[5]);
        // Square pixels: placing a node is about which pixel, not a blur.
        ctx.imageSmoothingEnabled = false;
        // Brightness / contrast are a CSS filter on the video canvas.
        ctx.filter = (src.style && src.style.filter) || 'none';
        ctx.drawImage(src, 0, 0, src.width, src.height, 0, 0, vw, vh);
        ctx.restore();
    }

    // Crosshair with a gap, so the pixel under the node stays visible.
    const c = side / 2, gap = 5 * dpr, arm = 16 * dpr;
    ctx.lineCap = 'butt';
    const segs = [[c - gap - arm, c, c - gap, c], [c + gap, c, c + gap + arm, c],
        [c, c - gap - arm, c, c - gap], [c, c + gap, c, c + gap + arm]];
    for (const pass of [{ w: 3 * dpr, col: 'rgba(0,0,0,0.85)' }, { w: 1.25 * dpr, col: rec.color || '#ffffff' }]) {
        ctx.lineWidth = pass.w;
        ctx.strokeStyle = pass.col;
        ctx.beginPath();
        for (const s of segs) { ctx.moveTo(s[0], s[1]); ctx.lineTo(s[2], s[3]); }
        ctx.stroke();
    }
}

function armHide(rec) {
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = setTimeout(function () {
        rec.timer = 0;
        if (!rec.hovered && !rec.dragging) rec.el.hidden = true;
    }, lingerMs());
}

/** Keep the inset off the cursor: top-right, or top-left when the cursor is near there. */
function placeAwayFrom(rec, clientX, clientY) {
    if (!(clientX === clientX) || !(clientY === clientY)) return;
    const margin = 24;
    const r = rec.el.getBoundingClientRect();
    const near = clientX >= r.left - margin && clientX <= r.right + margin &&
        clientY >= r.top - margin && clientY <= r.bottom + margin;
    if (near) rec.el.classList.toggle('drag-magnifier-left');
}

/**
 * Show (or update) the inset for a drag on `view`, centred on video point
 * `point`.
 *
 * @param {Object} view - a `state.views` entry
 * @param {number[]} point - [x, y], video px: where the dragged node is
 * @param {Object} [opts]
 * @param {number} [opts.cssPerVideo] - CSS px per video px on screen now
 * @param {number} [opts.frameIdx] - the frame shown
 * @param {string} [opts.color] - the crosshair's colour
 * @param {number} [opts.clientX] - the cursor, to keep the inset off it
 * @param {number} [opts.clientY]
 */
export function showDragMagnifier(view, point, opts) {
    if (!view || !point || !magnifierEnabled()) return;
    const cell = cellOf(view);
    if (!cell) return;
    opts = opts || {};
    let rec = insets.get(view.name);
    if (!rec || !rec.el.isConnected || rec.el.parentNode !== cell) {
        if (rec && rec.el.parentNode) rec.el.remove();
        rec = buildInset(view.name, cell);
        insets.set(view.name, rec);
    }
    // One inset at a time: a drag on another view ends this one's.
    for (const [name, other] of insets) {
        if (name !== view.name && !other.el.hidden) { other.el.hidden = true; other.dragging = false; }
    }
    rec.view = view;
    rec.point = [point[0], point[1]];
    if (opts.cssPerVideo > 0) rec.cssPerVideo = opts.cssPerVideo;
    rec.frameIdx = opts.frameIdx != null ? opts.frameIdx : null;
    rec.color = opts.color || null;
    rec.dragging = true;
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
    const wasHidden = rec.el.hidden;
    rec.el.hidden = false;
    if (wasHidden) rec.el.classList.remove('drag-magnifier-left');
    placeAwayFrom(rec, opts.clientX, opts.clientY);
    paint(rec);
}

/** The drag on `viewName` ended: keep the inset a little while, then hide it. */
export function releaseDragMagnifier(viewName) {
    const rec = insets.get(viewName);
    if (!rec || rec.el.hidden) return;
    rec.dragging = false;
    if (!rec.hovered) armHide(rec);
}

/** Hide every inset now (switch turned off, project replaced). */
export function hideDragMagnifiers() {
    for (const rec of insets.values()) {
        if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
        rec.dragging = false;
        rec.el.hidden = true;
    }
}

/**
 * A lingering inset shows a frame that is no longer on screen once the frame
 * changes: hide it. Called by `drawAllOverlays`. A drag in progress keeps its
 * inset (it repaints on the next move).
 * @param {number} frameIdx
 */
export function syncDragMagnifierFrame(frameIdx) {
    for (const rec of insets.values()) {
        if (rec.el.hidden || rec.dragging) continue;
        if (rec.frameIdx != null && rec.frameIdx !== frameIdx) {
            if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
            rec.el.hidden = true;
        }
    }
}
