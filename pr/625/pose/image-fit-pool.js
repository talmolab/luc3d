/**
 * image-fit-pool.js — the image ID-switch check's per-camera fit on workers
 * (pose/image-fit-worker.js), one camera each, in parallel.
 *
 * WHY: after the crops are embedded the check learns an identity metric per
 * camera (`fitFeatureView`: centring, PCA, the metric, the projection), one
 * camera after another on the main thread: 3.6-3.9 s on an 8-camera, 3-mouse
 * recording (Apple M2 Pro), 23-24 s on a 5-mouse one (a Windows VM on an Intel
 * Arc Pro B50), in frames of up to 0.9 s and 6.6 s the page could not paint
 * through. Each camera's fit reads only that camera's numbers, so the cameras
 * go to workers at once: 1.0-1.1 s and 5.9-6.9 s, the longest frame 0.3-0.4 s
 * and 2.1 s. Same code on the same numbers: the same result, bit for bit.
 *
 * Usage (ui/id-switch-modal.js): `checkImageSwitches(session, { …, fitViews:
 * fitViewsOffThread })`.
 *
 * Views are COPIED to the workers (structured clone), not transferred, so the
 * page still holds them if a worker cannot help: no `Worker`,
 * `window.LUCID_IMAGE_FIT_WORKERS === 0` (kill switch / A-B), workers that do not
 * say `ready` within IMAGE_FIT_READY_MS, or one that fails — that camera is
 * then fitted in the page, so a worker never costs a check. An abort
 * (`o.signal`) stops the workers and rejects with an AbortError.
 */
import { fitFeatureView, sizeScoreOptions } from './id-switch-check.js?v=c7221ad463bb';

/** How long the workers have to load before the page fits the cameras still waiting. */
export const IMAGE_FIT_READY_MS = 10000;

/** Where each camera was fitted, for tests and the console: on a worker / in the page / in the page after a worker failed. */
export const imageFitRuns = { worker: 0, inPage: 0, fellBack: 0 };

/**
 * How many workers to start for `nViews` cameras: one per camera, at most one per core but one
 * and 8 (`window.LUCID_IMAGE_FIT_WORKERS` = n forces n; 0 = fit in the page).
 */
export function imageFitWorkerCount(nViews) {
    if (typeof Worker !== 'function' || typeof document === 'undefined') return 0;
    var forced = typeof window !== 'undefined' ? window.LUCID_IMAGE_FIT_WORKERS : undefined;
    var hc = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2;
    var cap = forced != null ? Math.max(0, forced | 0) : Math.max(1, Math.min(hc - 1, 8));
    return Math.min(nViews, cap);
}

function abortError() {
    var e = new Error('Cancelled'); e.name = 'AbortError'; return e;
}

/**
 * `checkImageSwitches`' `fitViews`: fit every view (`fitFeatureView`) on workers, or here
 * for those the workers cannot (see above).
 * @param {Array<{rows, X: Float64Array, D: number, weights: ?Float64Array}>} views
 * @param {{K: number, every: number, unitRows: boolean, stretchOf: Int32Array, o: object}} ctx
 * @param {?function(number, number, number)} onFitted  (done, total, ms of compute) as each view is fitted (not awaited)
 * @returns {Promise<?Array<{U: Float64Array, Q: number}>>} in view order; null = no workers (the caller fits them)
 */
export function fitViewsOffThread(views, ctx, onFitted) {
    var o = ctx.o, total = views.length, out = new Array(total), done = 0;
    var inPage = function (i) {
        var t0 = performance.now();
        var f = fitFeatureView(views[i], ctx.K, ctx.every, ctx.unitRows, ctx.stretchOf, o);
        out[i] = f; done++;
        if (onFitted) onFitted(done, total, performance.now() - t0);
    };
    var nw = imageFitWorkerCount(total);
    if (!nw) { imageFitRuns.inPage += total; return Promise.resolve(null); }   // the check fits them itself, one at a time, painting between

    if (o.signal && o.signal.aborted) return Promise.reject(abortError());
    var opts = sizeScoreOptions(o);
    return new Promise(function (resolve, reject) {
        var workers = [], queue = [], settled = false, readyTimer = null, waiting = 0;
        for (var q = 0; q < total; q++) queue.push(q);
        var cleanup = function () {
            if (readyTimer) clearTimeout(readyTimer);
            if (o.signal) o.signal.removeEventListener('abort', onAbort);
            workers.forEach(function (w) { w.worker.onmessage = w.worker.onerror = w.worker.onmessageerror = null; w.worker.terminate(); });
        };
        var finish = function () {
            if (settled || done < total) return;
            settled = true; cleanup(); resolve(out);
        };
        var fail = function (e) {
            if (settled) return;
            settled = true; cleanup(); reject(e);
        };
        var onAbort = function () { fail(abortError()); };
        // a camera fitted in the page: a worker could not (or never got ready)
        var fallBack = function (i, why) {
            if (settled) return;
            imageFitRuns.fellBack++;
            console.warn('[image-fit] camera ' + (i + 1) + ' of ' + total + ' fitted in the page: ' + why);
            try { inPage(i); } catch (e) { fail(e); return; }
            finish();
        };
        var give = function (w) {
            if (settled) return;
            if (!queue.length) { w.busy = null; return; }
            var i = queue.shift(); w.busy = i;
            var v = views[i];
            w.worker.postMessage({ type: 'fit', i: i, view: { rows: v.rows, X: v.X, D: v.D, weights: v.weights },
                K: ctx.K, every: ctx.every, unitRows: ctx.unitRows, stretchOf: ctx.stretchOf, o: opts });
        };
        var drop = function (w, why) {           // a broken worker: its camera and, if none is left, the queue go to the page
            if (w.dead) return;
            w.dead = true; waiting -= w.ready ? 0 : 1;
            try { w.worker.terminate(); } catch (e) { /* ignore */ }
            var mine = w.busy; w.busy = null;
            if (mine != null) fallBack(mine, why);
            if (workers.every(function (x) { return x.dead; })) while (queue.length && !settled) fallBack(queue.shift(), 'no fit worker is running');
        };
        if (o.signal) o.signal.addEventListener('abort', onAbort);
        for (var k = 0; k < nw; k++) {
            var w = { worker: null, ready: false, dead: false, busy: null };
            try {
                w.worker = new Worker(new URL('pose/image-fit-worker.js?v=c7221ad463bb', document.baseURI), { type: 'module' });
            } catch (e) {
                continue;
            }
            workers.push(w); waiting++;
            (function (w) {
                w.worker.onerror = function (ev) {
                    if (ev && ev.preventDefault) ev.preventDefault();
                    drop(w, 'the worker failed (' + ((ev && ev.message) || 'error') + ')');
                };
                w.worker.onmessageerror = function () { drop(w, 'a message could not be read'); };
                w.worker.onmessage = function (ev) {
                    var m = ev.data || {};
                    if (m.type === 'ready') {
                        w.ready = true; waiting--;
                        if (!waiting && readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
                        give(w);
                    } else if (m.type === 'fitted') {
                        if (settled) return;
                        imageFitRuns.worker++;
                        out[m.i] = { U: m.U, Q: m.Q }; done++; w.busy = null;
                        if (onFitted) onFitted(done, total, m.ms);
                        finish(); give(w);
                    } else if (m.type === 'error') {
                        w.busy = null;
                        fallBack(m.i, 'the worker failed while fitting (' + m.message + ')');
                        give(w);
                    }
                };
            })(w);
        }
        if (!workers.length) {
            while (queue.length && !settled) fallBack(queue.shift(), 'no fit worker could start');
            return;
        }
        readyTimer = setTimeout(function () {
            readyTimer = null;
            workers.forEach(function (x) { if (!x.ready) drop(x, 'the worker did not start within ' + IMAGE_FIT_READY_MS + ' ms'); });
        }, IMAGE_FIT_READY_MS);
    });
}
