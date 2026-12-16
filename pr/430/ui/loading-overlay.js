// ui/loading-overlay.js — the loading overlay (#loadingOverlay) and its
// determinate progress bar, shared by every long-running bulk operation
// (Track All, Triangulate All, Group by Identity, …): an opaque card styled
// like the image ID-switch check's dialog — optional title, message, bar with a
// playhead, a large percentage — on a transparent layer that blocks the app
// without greying it out.
//
// Two pieces:
//   - `showLoading` / `showLoadingProgress` / `hideLoading` own the overlay DOM.
//     `showLoading(msg)` is the indeterminate form (spinner + text) and hides
//     the bar; `showLoadingProgress(label, done, total)` writes the standard
//     "<label>: done/total frames…" line, the percentage under the bar, and
//     drives the bar.
//   - `createProgressPacer()` decides WHEN a chunked main-thread loop should
//     report and yield. It is time-based, not every-N-frames: a frame count is
//     either too chatty on fast work (each yield waits for a paint) or too
//     sparse on slow work (the bar sits still), while a clock check costs the
//     same tens of nanoseconds per iteration whatever the work is.
//
// Why the bar moves smoothly between infrequent updates: the fill is scaled
// with `transform`, glided to each new fraction for up to about the pacer
// interval (ui/progress-delta.js, which moves the fill, its playhead and the
// lit stretch together; the `.loading-progress-fill` transition in styles.css
// sets that longest glide). Transform animations run on the compositor thread,
// so the bar keeps gliding while the main thread is busy computing the next
// chunk — the same reason the spinner keeps spinning.
//
// An operation that can clock its CPU time (Triangulate All's worker pool) — or
// that runs on the main thread alone (Track All) — also gets a CPU line and a
// graph of the last minute under the detail line: `setLoadingCpu`, built from
// ui/load-graph.js like the image check's dialog. In Brave with its
// fingerprinting protection on, a note under it explains that the core count is
// a random one and how to stop that (ui/browser-hints.js).
//
// An operation that can stop part-way (a session-folder load) offers Cancel:
// `setLoadingCancel(onCancel)` (or `opts.onCancel` on either show call) shows
// the card's Cancel button and takes Esc, until `hideLoading` or
// `setLoadingCancel(null)`. A cancel calls `onCancel` once and the line reads
// "Cancelling…" until the card hides; the operation stops at its own next
// checkpoint. A card without it looks exactly as before.

import { noteProgress } from './progress-delta.js?v=84456a0ad5e8';
import { MODAL_LAYER_SELECTOR } from './keyboard-target.js?v=84456a0ad5e8';
import { createLoadMeter, createBusyClock, createLoadGraph, formatCpuLoad, setLoadLine, cpuCores } from './load-graph.js?v=84456a0ad5e8';
import { renderBraveFingerprintingHint } from './browser-hints.js?v=84456a0ad5e8';

/** Default pacer interval. Each yield waits for one paint (~one display frame),
 *  so this bounds the overhead at roughly frame-time / interval (a few %). The
 *  `.loading-progress-fill` transition in styles.css (the longest glide) is matched to it. */
export var PROGRESS_INTERVAL_MS = 250;

/** Time-remaining estimate (the second text line, #loadingEta).
 *  The rate is measured over the last ETA_WINDOW_MS of the current stage, so
 *  the estimate follows the work if it speeds up or slows down part-way (a
 *  whole-run average would lag), while 10 s of samples is still long enough
 *  that one slow chunk does not make the number jump. Nothing is shown until
 *  the stage has run ETA_MIN_ELAPSED_MS and covered ETA_MIN_FRACTION —
 *  before that the rate is mostly start-up noise. */
var ETA_WINDOW_MS = 10000;
var ETA_MIN_ELAPSED_MS = 1500;
var ETA_MIN_FRACTION = 0.01;

var _clock = function () {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
};
/** Test hook: replace the clock the ETA reads (pass null to restore). */
export function __setLoadingOverlayClock(fn) {
    _clock = fn || function () {
        return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    };
}

// The stage the ETA samples belong to; a new label/step/total, or progress
// moving backwards, starts a new one.
var _eta = null;

function _etaReset() { _eta = null; }

/**
 * Estimated ms left in the current stage, or null while still estimating.
 * Exported for tests.
 */
export function estimateRemainingMs(samples, done, total) {
    if (!samples.length || total <= 0) return null;
    var first = samples[0], last = samples[samples.length - 1];
    if (last.t - first.t < ETA_MIN_ELAPSED_MS) return null;
    if (done / total < ETA_MIN_FRACTION) return null;
    // Base = the oldest sample inside the window (or the stage start).
    var base = first;
    for (var i = samples.length - 1; i >= 0; i--) {
        if (last.t - samples[i].t > ETA_WINDOW_MS) break;
        base = samples[i];
    }
    var dt = last.t - base.t, dd = last.done - base.done;
    if (dt <= 0 || dd <= 0) {
        // Stalled inside the window: fall back to the whole-stage rate.
        dt = last.t - first.t; dd = last.done - first.done;
        if (dt <= 0 || dd <= 0) return null;
    }
    return Math.max(0, (total - done) * dt / dd);
}

/**
 * "About 1 min 10 s remaining"-style text. Rounded so the line does not
 * flicker through every second: to 5 s under 10 min, to the minute above.
 */
export function formatRemaining(ms) {
    var sec = ms / 1000;
    if (sec < 10) return 'Less than 10 s remaining';
    if (sec < 600) {
        var r = Math.round(sec / 5) * 5;
        var m = Math.floor(r / 60), ss = r % 60;
        return 'About ' + (m ? m + ' min' + (ss ? ' ' + ss + ' s' : '') : ss + ' s') + ' remaining';
    }
    var mins = Math.round(sec / 60);
    if (mins < 60) return 'About ' + mins + ' min remaining';
    return 'About ' + Math.floor(mins / 60) + ' h ' + (mins % 60) + ' min remaining';
}

function _setEta(text, ms) {
    var el = _el('loadingEta');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
    if (el.dataset) {
        if (ms != null) el.dataset.ms = String(Math.round(ms));
        else delete el.dataset.ms;
    }
}

/** A count with thousands separators, as every frame count in the app is shown: 2000000 -> "2,000,000". */
function _count(n) {
    return typeof n === 'number' ? n.toLocaleString('en-US') : String(n);
}

function _el(id) {
    return (typeof document !== 'undefined' && document.getElementById)
        ? document.getElementById(id) : null;
}

function _setBarVisible(on) {
    var wrap = _el('loadingProgress');
    if (wrap) wrap.classList.toggle('hidden', !on);
    var pct = _el('loadingPct');
    if (pct) pct.classList.toggle('hidden', !on);
    // the spinner says "working" only where there is no bar to say how far
    var spinner = _el('loadingSpinner');
    if (spinner) spinner.classList.toggle('hidden', on);
    var sub = _el('loadingSubstatus');
    if (sub && !on) { sub.textContent = ''; sub.classList.add('hidden'); }
    if (!on) { _setEta(''); _etaReset(); }
}

/**
 * The card's title (#loadingTitle) — the operation, e.g. "Triangulate All" —
 * set by a call that passes `opts.title` and KEPT until `hideLoading` (or a
 * call passing another; '' clears it), so the progress calls deep inside a
 * run need not repeat it. Operations that never pass one show none.
 */
function _setTitle(opts) {
    if (!opts || opts.title == null) return;
    var el = _el('loadingTitle');
    if (!el) return;
    el.textContent = opts.title;
    el.classList.toggle('hidden', !opts.title);
}

/**
 * The card with a message and a spinner, no progress bar (an operation that
 * cannot say how far along it is). `opts.title`: see `_setTitle`.
 * `opts.step` / `opts.steps` / `opts.detail` fill the detail line exactly as
 * `showLoadingProgress` does, for a stage of a multi-step run that cannot
 * count its own work (Save's file-writing steps). `opts.onCancel`: offer
 * Cancel (see `setLoadingCancel`).
 */
export function showLoading(msg, opts) {
    var overlay = _el('loadingOverlay');
    if (overlay) overlay.classList.remove('hidden');
    _setTitle(opts);
    _setStatusText(msg || 'Loading...');
    _setBarVisible(false);
    _setSubstatus(opts || {});
    if (opts && opts.onCancel) _armCancel(opts.onCancel);
}

/** The main line — "Cancelling…" instead once the operation was cancelled. */
function _setStatusText(text) {
    var status = _el('loadingStatus');
    if (status) status.textContent = (_cancel && _cancel.requested) ? CANCELLING_TEXT : text;
}

/** What the main line says between a cancel and the card hiding. */
export var CANCELLING_TEXT = 'Cancelling…';

// The armed cancel: { onCancel, requested, fire, onKey } — null when the card offers none.
var _cancel = null;

/**
 * Offer Cancel on the card: its Cancel button (#loadingCancel) and Esc call
 * `onCancel` ONCE, the line then reads "Cancelling…" and the button is
 * disabled, until `hideLoading()` or `setLoadingCancel(null)` takes it away.
 * The operation itself stops at its next checkpoint (the loading card cannot
 * stop it). Esc is taken in the capture phase and stopped there, so no other
 * Esc handler (a selection clear, Define Planes) also acts on it — unless a
 * dialog is open over the card (`MODAL_LAYER_SELECTOR`), which keeps its own
 * Esc. Arming again with the same function keeps a cancel already asked for.
 * @param {?function(): void} onCancel  null: no Cancel
 */
export function setLoadingCancel(onCancel) {
    if (!onCancel) { _disarmCancel(); return; }
    _armCancel(onCancel);
}

function _armCancel(onCancel) {
    if (_cancel && _cancel.onCancel === onCancel) return;
    _disarmCancel();
    var c = { onCancel: onCancel, requested: false, fire: null, onKey: null };
    c.fire = function () {
        if (c.requested || _cancel !== c) return;
        c.requested = true;
        var status = _el('loadingStatus');
        if (status) status.textContent = CANCELLING_TEXT;
        var b = _el('loadingCancel');
        if (b) b.disabled = true;
        try { onCancel(); } catch (e) { console.error('[loading-overlay] cancel handler failed:', e); }
    };
    c.onKey = function (e) {
        if (e.key !== 'Escape' || e.defaultPrevented || _cancel !== c) return;
        var overlay = _el('loadingOverlay');
        if (!overlay || overlay.classList.contains('hidden')) return;
        if (_dialogOpen()) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        c.fire();
    };
    _cancel = c;
    var btn = _el('loadingCancel');
    if (btn) {
        btn.hidden = false;
        btn.disabled = false;
        btn.onclick = c.fire;
    }
    if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('keydown', c.onKey, true);
}

function _disarmCancel() {
    var c = _cancel;
    _cancel = null;
    if (c && typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('keydown', c.onKey, true);
    var btn = _el('loadingCancel');
    if (btn) {
        btn.hidden = true;
        btn.disabled = false;
        btn.onclick = null;
    }
}

/** A dialog on screen (it sits above the card, z-index 20000 vs 1000): it answers Esc, not the card. */
function _dialogOpen() {
    try {
        var layers = document.querySelectorAll(MODAL_LAYER_SELECTOR);
        for (var i = 0; i < layers.length; i++) {
            if (layers[i].getClientRects().length > 0) return true;
        }
    } catch (e) { /* no DOM: no dialog */ }
    return false;
}

/** The detail line under the bar: "Step k of n" (only when n > 1) · detail. */
function _setSubstatus(opts) {
    var sub = _el('loadingSubstatus');
    if (!sub) return;
    var parts = [];
    if (opts.steps > 1 && opts.step) parts.push('Step ' + opts.step + ' of ' + opts.steps);
    if (opts.detail) parts.push(opts.detail);
    sub.textContent = parts.join(' · ');
    sub.classList.toggle('hidden', parts.length === 0);
}

export function hideLoading() {
    var overlay = _el('loadingOverlay');
    if (overlay) overlay.classList.add('hidden');
    _disarmCancel();
    _setTitle({ title: '' });
    _setBarVisible(false);
    _setFill(0, false);
    setLoadingCpu(null);
}

/**
 * What the card shows, for a caller that only watches (the Memory panel marks
 * runs on its plot with it, `runName` in ui/memory-plot.js): `{ title,
 * message }` while the card is up, null while it is hidden. Two text reads.
 */
export function loadingCardText() {
    var overlay = _el('loadingOverlay');
    if (!overlay || overlay.classList.contains('hidden')) return null;
    var title = _el('loadingTitle'), status = _el('loadingStatus');
    return {
        title: title && !title.classList.contains('hidden') ? title.textContent : '',
        message: status ? status.textContent : '',
    };
}

/** How often the overlay's CPU line and graph refresh (ms). */
export var CPU_SAMPLE_MS = 1000;

var _cpuTimer = null, _cpuGraph = null;
// `{mainThread: true}`: the main thread's busy clock, and how many `yieldToPaint`s it is waiting in
var _mainClock = null, _mainYields = 0;

/**
 * Show how busy the running operation keeps the CPU, under the detail line:
 * "CPU: 12 cores · load 92%" and a graph of the last minute, sampled every
 * CPU_SAMPLE_MS as a share of all the cores. `source` has
 *   - `cpuBusyMs()`: busy thread-ms so far, summed over threads (e.g. a
 *     pose/triangulation-pool.js solver's, or Track All's tracker worker), and/or
 *   - `mainThread: true`: the overlay clocks the main thread itself — busy from
 *     this call on, except while it waits in `yieldToPaint` for a paint (its
 *     pacer's ~4 yields/s) or in `idleWhile` (on a worker), with `busyDuring`
 *     counting the work a wait's handlers do. Both given: their sum.
 * `counts` finishes the tooltip's "kept busy … by". Until `hideLoading()` or
 * `setLoadingCpu(null)`; a source that throws stops it. CPU only: no GPU series
 * — the operations that report here do not use one.
 */
export function setLoadingCpu(source) {
    if (_cpuTimer) clearInterval(_cpuTimer);
    _cpuTimer = null;
    if (_mainClock) _mainClock.close();
    _mainClock = null; _mainYields = 0;
    var box = _el('loadingHardware'), line = _el('loadingCpu'), gbox = _el('loadingGraph'), hint = _el('loadingBraveHint');
    if (box) box.classList.add('hidden');
    if (line) setLoadLine(line, '', '', false);          // nothing of the last operation's left behind
    if (hint) hint.hidden = true;
    if (!source || !box || !line || !gbox) return;
    var busyMs = source.cpuBusyMs;
    if (source.mainThread) {
        var main = _mainClock = createBusyClock(function () { return _clock(); }), other = source.cpuBusyMs;
        main.begin('main');
        busyMs = other ? function () { return main.ms() + other(); } : function () { return main.ms(); };
    }
    _cpuGraph = _cpuGraph || createLoadGraph(gbox);       // built once: the overlay's DOM is static
    _cpuGraph.clear();
    _cpuGraph.show(true);
    var meter = createLoadMeter(), cores = cpuCores();
    var tick = function () {
        var now = _clock(), c;
        try { c = formatCpuLoad(cores, meter(now, busyMs() / Math.max(1, cores)), source.counts || 'this operation'); }
        catch (e) { setLoadingCpu(null); return; }
        setLoadLine(line, c.text, c.title, true);
        _cpuGraph.push(now, c.load, null);
    };
    tick();
    box.classList.remove('hidden');
    // In Brave with its fingerprinting protection on, the core count above is a random one: say so, and how to fix it
    renderBraveFingerprintingHint(hint, cores);
    _cpuTimer = setInterval(tick, CPU_SAMPLE_MS);
}

function _setFill(frac, animate) {
    var fill = _el('loadingProgressFill');
    if (!fill) return;
    // Snap (no transition) when starting a new stage or resetting, so the bar
    // does not visibly rewind from the previous stage's 100%.
    fill.classList.toggle('no-anim', !animate);
    fill.style.transform = 'scaleX(' + frac + ')';
    fill.dataset.fraction = String(frac);
    // the playhead at the fill's leading edge: its full-width wrapper translated by the same fraction
    var head = _el('loadingProgressHead');
    if (head) {
        head.classList.toggle('no-anim', !animate);
        head.style.transform = 'translateX(' + (100 * frac) + '%)';
    }
    // One glide for the fill, the playhead and the lit stretch just gained, so they stay together
    noteProgress(fill, frac, { animate: animate, head: head });
    var wrap = _el('loadingProgress');
    if (wrap) wrap.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
}

/**
 * Show the overlay with a determinate progress bar.
 *
 * @param {string} label   stage name, e.g. 'Assigning identities'
 * @param {number} done    units completed
 * @param {number} total   units in this stage
 * @param {Object} [opts]
 * @param {number} [opts.step]   1-based stage number — shown only when `steps > 1`
 * @param {number} [opts.steps]  how many stages the operation has
 * @param {string} [opts.detail] extra context for the line under the bar
 *                               (method, counts) — kept off the main line so it
 *                               always reads "<label>: done/total frames…"
 * @param {string} [opts.unit]   default 'frames'
 * @param {string} [opts.title]  the operation, as the card's title (kept until
 *                               hideLoading — see `_setTitle`)
 * @param {Function} [opts.onCancel] offer Cancel (see `setLoadingCancel`)
 *
 * The percentage is the large number under the bar (#loadingPct), as in the
 * image ID-switch check's dialog, so the main line does not repeat it.
 * A second text line (#loadingEta) estimates the time remaining in the CURRENT
 * stage (see `estimateRemainingMs`); in a multi-stage run it says so.
 */
export function showLoadingProgress(label, done, total, opts) {
    opts = opts || {};
    var frac = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
    var pct = Math.floor(frac * 100);
    var overlay = _el('loadingOverlay');
    if (overlay) overlay.classList.remove('hidden');
    _setTitle(opts);
    _setStatusText(label + ': ' + _count(done) + '/' + _count(total) + ' ' + (opts.unit || 'frames') + '…');
    var pctEl = _el('loadingPct');
    if (pctEl) pctEl.textContent = pct + '%';
    var wrap = _el('loadingProgress');
    // A stage starting over (bar hidden, or moving backwards) snaps; otherwise animate.
    var fill = _el('loadingProgressFill');
    var prev = fill ? parseFloat(fill.dataset.fraction) : NaN;
    var animate = !!(wrap && !wrap.classList.contains('hidden') &&
        Number.isFinite(prev) && frac >= prev);
    _setBarVisible(true);
    _setFill(frac, animate);
    _updateEta(label, done, total, opts);
    _setSubstatus(opts);
    if (opts.onCancel) _armCancel(opts.onCancel);
}

function _updateEta(label, done, total, opts) {
    var key = label + '|' + (opts.step || 1) + '|' + total;
    var now = _clock();
    if (!_eta || _eta.key !== key ||
        done < _eta.samples[_eta.samples.length - 1].done) {
        _eta = { key: key, samples: [] };
    }
    var s = _eta.samples;
    s.push({ t: now, done: done });
    // Bounded: keep the stage's first sample (the fallback base) plus enough
    // recent ones to span the window several times over at ~4 updates/s.
    if (s.length > 200) s.splice(1, s.length - 150);
    if (total > 0 && done >= total) { _setEta(''); return; }
    var ms = estimateRemainingMs(s, done, total);
    if (ms == null) { _setEta('Estimating time remaining…'); return; }
    var text = formatRemaining(ms);
    if (opts.steps > 1) text += ' in this step';
    _setEta(text, ms);
}

/**
 * Await `promise` as main-thread IDLE time for a `{mainThread}` CPU line — the
 * main thread waiting on a worker is not using the CPU (counted like the waits
 * in `yieldToPaint`; overlapping waits reopen the lane once). No line: just the
 * promise.
 * @template T @param {Promise<T>} promise @returns {Promise<T>}
 */
export function idleWhile(promise) {
    var mc = _mainClock;
    if (!mc) return promise;
    if (_mainYields++ === 0) mc.close('main');
    var reopen = function () { if (_mainClock === mc && --_mainYields === 0) mc.begin('main'); };
    return Promise.resolve(promise).then(function (v) { reopen(); return v; }, function (e) { reopen(); throw e; });
}

/**
 * Run `fn` counted as main-thread CPU time even inside an `idleWhile` /
 * `yieldToPaint` wait — a worker's results being written back from its message
 * handler is main-thread work.
 */
export function busyDuring(fn) {
    var mc = _mainClock;
    if (mc) mc.begin('main');
    try { return fn(); } finally { if (mc && _mainClock === mc) mc.end('main'); }
}

/**
 * Wait until the browser has had a chance to PAINT, then resume.
 *
 * `setTimeout(0)` alone does not guarantee a paint — the timer can fire before
 * the next display frame is due, and the loop then runs another whole chunk
 * with the overlay unpainted. So when the page is visible this waits for the
 * next animation frame and resumes in a task queued after it (rAF callbacks run
 * just before that frame's paint). The fallback timer keeps a throttled rAF
 * (occluded window) from stalling the operation. A hidden tab needs no paint,
 * so it yields through a MessageChannel, which — unlike chained timers — is not
 * throttled to 1/s in background tabs.
 *
 * While a main-thread operation's CPU line is up (`setLoadingCpu({mainThread})`),
 * the wait is not its CPU time: the main thread's lane closes for it (counted, so
 * overlapping yields reopen it once, when the last one ends).
 */
export function yieldToPaint() {
    var mc = _mainClock;
    if (mc && _mainYields++ === 0) mc.close('main');
    return new Promise(function (resolve) {
        var settled = false;
        function go() {
            if (settled) return;
            settled = true;
            if (mc && _mainClock === mc && --_mainYields === 0) mc.begin('main');
            resolve();
        }
        var visible = typeof document !== 'undefined' && document.visibilityState === 'visible';
        if (visible && typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(function () { setTimeout(go, 0); });
            setTimeout(go, 100);
        } else if (typeof MessageChannel === 'function') {
            var ch = new MessageChannel();
            ch.port1.onmessage = function () { ch.port1.close(); go(); };
            ch.port2.postMessage(0);
        } else {
            setTimeout(go, 0);
        }
    });
}

/**
 * Time-based throttle for chunked main-thread loops.
 *
 *     var pacer = createProgressPacer();
 *     for (...) {
 *         work();
 *         if (pacer.due()) { showLoadingProgress(...); await pacer.yield(); }
 *     }
 *
 * `due()` is true at most once per `intervalMs` (it resets the clock when it
 * returns true). `yield()` is `yieldToPaint`.
 */
export function createProgressPacer(intervalMs) {
    var interval = intervalMs != null ? intervalMs : PROGRESS_INTERVAL_MS;
    var now = (typeof performance !== 'undefined' && performance.now)
        ? function () { return performance.now(); } : Date.now;
    var last = now();
    return {
        due: function () {
            var t = now();
            if (t - last < interval) return false;
            last = t;
            return true;
        },
        yield: function () {
            return yieldToPaint().then(function () { last = now(); });
        },
    };
}
