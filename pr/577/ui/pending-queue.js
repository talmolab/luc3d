/**
 * ui/pending-queue.js — the controls of a running run's PENDING items, shared by the Training panel's
 * progress rows (`ui/training-panel.js`) and the Inference panel's view jobs (`ui/inference-panel.js`,
 * `ui/connect/remote-inference.js`): a drag handle and a remove ✕. The rules (what may move, where,
 * what may be removed) are DOM-free: `pose/pending-queue.js`.
 *
 *  - `queueGrip(o)`: the drag handle, a real `<button>` (`.pq-grip`). Drag it with the mouse (pointer
 *    events, so it works in WKWebView too), or focus it and press ↑ / ↓ (Alt+↑ / Alt+↓ as well) to move
 *    the item one place. `o.disabled` shows it greyed (`aria-disabled`, still focusable so its tip
 *    reads), e.g. a job already queued on a worker.
 *  - `queueRemoveButton(o)`: the ✕ (`.pq-remove`), which calls `o.onRemove`.
 *  - `confirmQueueRemoval(name, note)`: the small question, in-app on every build (`askConfirmInApp`:
 *    the browser's blocking `confirm()` would stop the run's progress handling): title + one sentence,
 *    Remove (danger) / Keep; Esc, Keep and a click outside keep the item.
 *  - `enableQueueDrag(list, o)`: wires a list ONCE (delegated, so a panel may rebuild its rows). Each
 *    element of a block carries `data-pq-block="<key>"` (a training model: its header and head rows; a
 *    view job: its row); blocks are contiguous. While dragging, the block is dimmed (`.pq-dragging`) and
 *    a line (`.pq-drop-line`) shows where it would land, only at the places `o.targets(key)` allows
 *    (`pose/pending-queue.js` `dropTargets`); a drop calls `o.onDrop(key, before)`. Esc cancels a drag.
 *    `isQueueDragging()` lets a panel hold off rebuilding its rows mid-drag.
 */
import { askConfirmInApp } from './ask.js?v=61521bdc0fe3';
import { railIconSvg } from './panel-rail-icons.js?v=61521bdc0fe3';

/** Pointer travel before a press on a handle becomes a drag. */
const DRAG_THRESHOLD_PX = 4;

let dragging = null;   // the drag in progress (one at a time, page-wide)

/** True while an item is being dragged (a panel keeps its rows until the drop). */
export function isQueueDragging() { return !!(dragging && dragging.active); }

function iconSpan(name) {
    const s = document.createElement('span');
    s.className = 'pq-icon';
    s.innerHTML = railIconSvg(name);
    return s;
}

/**
 * The drag handle of a pending item.
 * @param {{name: string, disabled?: boolean, tip?: string}} o  `name`: what the item is called ("cam2")
 * @returns {HTMLButtonElement}
 */
export function queueGrip(o) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pq-grip';
    b.appendChild(iconSpan('grip-vertical'));
    b.setAttribute('aria-label', 'Move ' + o.name + ' in the run order');
    b.title = o.tip || (o.disabled ? 'This item cannot move.' : 'Drag to change when it runs (or focus it and press ↑ / ↓).');
    if (o.disabled) b.setAttribute('aria-disabled', 'true');
    return b;
}

/**
 * The remove ✕ of a pending item.
 * @param {{name: string, onRemove: () => void, tip?: string}} o
 * @returns {HTMLButtonElement}
 */
export function queueRemoveButton(o) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pq-remove';
    b.appendChild(iconSpan('x'));
    b.setAttribute('aria-label', 'Remove ' + o.name + ' from this run');
    b.title = o.tip || 'Remove from this run (it has not started)';
    b.addEventListener('click', function (e) { e.stopPropagation(); o.onRemove(); });
    return b;
}

/**
 * Ask before removing a pending item. Resolves true for Remove.
 * @param {string} name  e.g. "Centroid · cam3"
 * @param {string} [note]  the second half of the sentence; default "It has not started."
 */
export function confirmQueueRemoval(name, note) {
    return askConfirmInApp('Remove ' + name + ' from this run? ' + (note || 'It has not started.'),
        { title: 'Remove from run', okLabel: 'Remove', cancelLabel: 'Keep', danger: true });
}

function blockKeyOf(el) {
    const b = el && el.closest ? el.closest('[data-pq-block]') : null;
    return b ? b.getAttribute('data-pq-block') : null;
}

/** The list's blocks in DOM order: `{key, els, top, bottom}` (viewport y). */
function blockRects(list) {
    const out = [];
    list.querySelectorAll('[data-pq-block]').forEach(function (el) {
        const key = el.getAttribute('data-pq-block');
        const r = el.getBoundingClientRect();
        let b = out[out.length - 1];
        if (!b || b.key !== key) { b = { key: key, els: [], top: r.top, bottom: r.bottom }; out.push(b); }
        b.els.push(el);
        b.top = Math.min(b.top, r.top);
        b.bottom = Math.max(b.bottom, r.bottom);
    });
    return out;
}

/** The grip of block `key` in `list`, if shown. */
function gripOf(list, key) {
    const sel = '[data-pq-block="' + (window.CSS && CSS.escape ? CSS.escape(key) : key) + '"] .pq-grip';
    return list.querySelector(sel);
}

/**
 * Wire drag-and-drop and the keyboard move on `list` (once).
 * @param {HTMLElement} list
 * @param {{
 *   targets: (key: string) => Array<{before: string|null, noop: boolean}>,
 *   onDrop: (key: string, before: string|null) => void,   // moves it (and re-renders); called only for a real move
 *   step: (key: string, dir: -1|1) => (string|null|undefined),  // the keyboard's target, undefined = cannot
 * }} o
 */
export function enableQueueDrag(list, o) {
    list.classList.add('pq-list');
    const line = document.createElement('div');
    line.className = 'pq-drop-line';
    line.hidden = true;

    function showLine(y) {
        if (line.parentNode !== list) list.appendChild(line);
        const lr = list.getBoundingClientRect();
        line.style.top = Math.round(y - lr.top - 1) + 'px';
        line.hidden = false;
    }

    function finish(drop) {
        const d = dragging;
        if (!d) return;
        dragging = null;
        document.removeEventListener('pointermove', onMove, true);
        document.removeEventListener('pointerup', onUp, true);
        document.removeEventListener('pointercancel', onCancel, true);
        document.removeEventListener('keydown', onKey, true);
        document.body.classList.remove('pq-drag-active');
        list.querySelectorAll('.pq-dragging').forEach(function (el) { el.classList.remove('pq-dragging'); });
        line.hidden = true;
        if (line.parentNode) line.parentNode.removeChild(line);
        if (drop && d.active && d.target && !d.target.noop) o.onDrop(d.key, d.target.before);
    }

    function onMove(e) {
        const d = dragging;
        if (!d || e.pointerId !== d.pointerId) return;
        if (!d.active) {
            if (Math.abs(e.clientY - d.y0) < DRAG_THRESHOLD_PX && Math.abs(e.clientX - d.x0) < DRAG_THRESHOLD_PX) return;
            d.active = true;
            document.body.classList.add('pq-drag-active');
            list.querySelectorAll('[data-pq-block]').forEach(function (el) {
                if (el.getAttribute('data-pq-block') === d.key) el.classList.add('pq-dragging');
            });
        }
        e.preventDefault();
        // The nearest allowed place to the pointer: before a block (its top) or the end (the last bottom).
        const rects = blockRects(list);
        const byKey = new Map(rects.map(function (b) { return [b.key, b]; }));
        let best = null, bestDist = Infinity, bestY = 0;
        d.targets.forEach(function (t) {
            let y;
            if (t.before == null) { if (!rects.length) return; y = rects[rects.length - 1].bottom; }
            else { const b = byKey.get(t.before); if (!b) return; y = b.top; }
            const dist = Math.abs(e.clientY - y);
            if (dist < bestDist) { bestDist = dist; best = t; bestY = y; }
        });
        d.target = best;
        if (best && !best.noop) {
            // Between two blocks: half-way through the gap.
            const i = best.before == null ? -1 : rects.findIndex(function (b) { return b.key === best.before; });
            const prev = i > 0 ? rects[i - 1] : null;
            showLine(best.before == null ? bestY + 2 : prev ? (prev.bottom + bestY) / 2 : bestY - 2);
        } else {
            line.hidden = true;
        }
    }
    function onUp(e) {
        if (!dragging || e.pointerId !== dragging.pointerId) return;
        if (dragging.active) e.preventDefault();
        finish(true);
    }
    function onCancel() { finish(false); }
    function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
    }

    list.addEventListener('pointerdown', function (e) {
        const grip = e.target.closest ? e.target.closest('.pq-grip') : null;
        if (!grip || !list.contains(grip) || e.button !== 0 || grip.getAttribute('aria-disabled') === 'true') return;
        const key = blockKeyOf(grip);
        if (key == null) return;
        const targets = o.targets(key) || [];
        if (!targets.some(function (t) { return !t.noop; })) return;
        if (dragging) finish(false);
        e.preventDefault();   // no text selection, no focus steal
        grip.focus({ preventScroll: true });
        dragging = { key: key, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, active: false, targets: targets, target: null };
        document.addEventListener('pointermove', onMove, true);
        document.addEventListener('pointerup', onUp, true);
        document.addEventListener('pointercancel', onCancel, true);
        document.addEventListener('keydown', onKey, true);
    });

    // The keyboard: ↑ / ↓ (or Alt+↑ / Alt+↓) on a focused handle moves its block one place.
    list.addEventListener('keydown', function (e) {
        const grip = e.target.closest ? e.target.closest('.pq-grip') : null;
        if (!grip || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        e.stopPropagation();
        if (grip.getAttribute('aria-disabled') === 'true') return;
        const key = blockKeyOf(grip);
        if (key == null) return;
        const before = o.step(key, e.key === 'ArrowUp' ? -1 : 1);
        if (before === undefined) return;
        o.onDrop(key, before);
        // The rows were rebuilt: keep the focus on the moved item's handle.
        const g = gripOf(list, key);
        if (g) g.focus({ preventScroll: false });
    });
}
