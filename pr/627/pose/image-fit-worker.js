/**
 * image-fit-worker.js — fits one camera's identity metric for the image
 * ID-switch check off the main thread (module worker, spawned by
 * pose/image-fit-pool.js).
 *
 * The main thread collects each camera's crop embeddings; this runs
 * `fitFeatureView` on one camera's numbers — the SAME code the page runs
 * without a worker, on the same numbers, so the result is the same, bit for bit.
 *
 * Messages:
 *   out, once loaded:  { type: 'ready' }
 *   in:   { type: 'fit', i, view: {rows, X, D, weights}, K, every, unitRows, stretchOf, o }
 *   out:  { type: 'fitted', i, U (transferred), Q, ms (the fit's compute) }
 *      or { type: 'error', i, message }
 *
 * Imports only pose/id-switch-check.js (and through it pose/pose-data.js),
 * both DOM-free.
 */
import { fitFeatureView } from './id-switch-check.js?v=b18a2568ae22';

self.onmessage = function (ev) {
    var m = ev.data;
    if (!m || m.type !== 'fit') return;
    try {
        var t0 = performance.now();
        var f = fitFeatureView(m.view, m.K, m.every, m.unitRows, m.stretchOf, m.o);
        self.postMessage({ type: 'fitted', i: m.i, U: f.U, Q: f.Q, ms: performance.now() - t0 }, [f.U.buffer]);
    } catch (e) {
        self.postMessage({ type: 'error', i: m.i, message: String((e && e.message) || e) });
    }
};

self.postMessage({ type: 'ready' });
