/**
 * ui/image-crop-worker.js — cuts the image ID-switch check's crops off the main
 * thread (module worker, spawned by ui/image-embedder.js's crop pool).
 *
 * One message = one camera view of one sampled frame:
 *   IN  {id, image: VideoFrame|ImageBitmap (transferred), crops: [{g, others}], input}
 *       where g = cropGeometry(...) and others = the other animals' hulls there
 *   OUT {id, tensors: [Float32Array(3 x input x input)] (transferred), cpuMs} — one
 *       model input per crop, in order — or {id, error, cpuMs}. `cpuMs` is the
 *       job's compute (createSyncTimer, ui/load-graph.js: cutting and writing the
 *       inputs), NOT the time it waited in this worker's queue or for the read
 *       token — what the pool adds to the check's CPU load.
 * The worker owns and closes the image. It runs the very same `cutCrop` /
 * `writeInputTensor` the main thread would, so its output is identical.
 *
 * Reading a frame is SERIALISED across the pool: Chrome on an M2 Pro
 * (2026-10-28) sometimes gave a worker another picture's pixels when two workers
 * drew hardware-decoded VideoFrames at once — about one frame per run of a
 * 10-minute 8-camera recording, never with one worker or on the main thread. So a
 * job first asks the pool for the read token (`{want: id}`, answered by
 * `{grant: true}`), reads the frame, closes it and hands the token back
 * (`{release: id}`); turning the crops into model inputs (`writeInputTensor`) runs
 * in parallel with the other workers.
 *
 * Reading the frame = ONE copy of it into this worker's own full-size canvas
 * (`copyFrame`, 1:1), from which the crops that lie wholly inside the frame
 * (`cropInsideFrame`) are cut after the token is handed back, in parallel with the
 * other workers. Drawing the frame once costs about what one crop did (each
 * `cutCrop` from a hardware frame read the whole frame back: 2-25 ms a crop,
 * Apple M2 Pro to Intel Arc), so a job no longer holds the token once per crop.
 * A crop that reaches past the frame's border is still cut from the frame itself,
 * under the token: from the copy, its border pixels differ (up to 128 grey levels
 * along the frame's edge). Inside the frame the copy gives the very same pixels on
 * the machines measured, but this is a property of the browser's drawing, not a
 * promise: for its first `COPY_CHECK_JOBS` jobs of each kind of frame (class,
 * pixel format, size) a worker cuts every inside crop BOTH ways and keeps the
 * frame's; if any differs, that kind of frame is cut from the frame only, as before.
 * (A software-made VideoFrame, as the tests build, has differed everywhere.)
 * The reply's `copied` = how many crops came from the copy.
 */

import { cutCrop, cropInsideFrame, writeInputTensor, CROP, BUILTIN_INPUT } from './image-embedder.js?v=f531c286fc74';
import { createSyncTimer } from './load-graph.js?v=f531c286fc74';

let canvas = null;
const jobs = [];
let busy = false, granted = null;
const timer = createSyncTimer();   // this job's compute, reported as cpuMs

/** Jobs per kind of frame whose inside crops are cut both ways (from the frame and from the copy) and compared. */
const COPY_CHECK_JOBS = 3;
/**
 * A job copies the frame only when at least this many of its crops lie inside it: one copy
 * costs about 1.5 crops cut from the frame (3.4 vs 2.3 ms on an Apple M2 Pro, 11.7 vs 7.5 ms
 * on an Intel Arc Pro B50), so a one-crop job is cut from the frame, as before.
 */
const COPY_MIN_CROPS = 2;
// kind of frame -> jobs still to compare (a number), true (the copy gives the same pixels), false (it does not)
const copyState = new Map();
const copies = new Map();          // 'WxH' -> this worker's full-size canvas for a frame of that size

self.onmessage = function (e) {
    if (e.data && e.data.grant) { const g = granted; granted = null; if (g) g(); return; }
    jobs.push(e.data);
    if (!busy) run();
};

function frameSize(image) {
    return [image.displayWidth || image.width || 0, image.displayHeight || image.height || 0];
}

function frameKind(image, w, h) {
    return ((image.constructor && image.constructor.name) || '') + ' ' + (image.format || '') + ' ' + w + 'x' + h;
}

/** The frame drawn 1:1 into this worker's canvas of its size, rasterised now (while the token is held). */
function copyFrame(image, w, h) {
    const key = w + 'x' + h;
    let c = copies.get(key);
    if (!c) { c = new OffscreenCanvas(w, h); copies.set(key, c); }
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(image, 0, 0);
    ctx.getImageData(0, 0, 1, 1);  // a canvas draws lazily: make it read the frame before the token goes back
    return c;
}

function samePixels(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

/**
 * Every crop's grey pixels (cutCrop). The frame is read while holding the pool's
 * read token (see the header): the crops reaching past its border are cut from it,
 * the rest from one copy of it, cut once the token is back. The frame is closed
 * before the token is handed back. Returns {grey, copied}.
 */
async function cutAll(id, image, crops) {
    await new Promise(function (resolve) { granted = resolve; self.postMessage({ want: id }); });
    const grey = new Array(crops.length), fromCopy = [];
    let copy = null, state;
    try {
        timer.time(function () {
            const [w, h] = frameSize(image), kind = frameKind(image, w, h);
            state = copyState.has(kind) ? copyState.get(kind) : COPY_CHECK_JOBS;
            if (state !== false && w > 0 && h > 0) crops.forEach(function (c, i) { if (cropInsideFrame(c.g, w, h)) fromCopy.push(i); });
            if (fromCopy.length < COPY_MIN_CROPS) fromCopy.length = 0;     // one crop: cutting it from the frame is cheaper than a copy
            const copying = new Set(fromCopy);
            crops.forEach(function (c, i) {
                if (!copying.has(i) || state !== true) grey[i] = cutCrop(image, c.g, c.others, canvas);   // still comparing: the frame's pixels are kept
            });
            if (fromCopy.length) copy = copyFrame(image, w, h);
            state = { kind: kind, was: state };
        });
    } finally {
        try { if (image && image.close) image.close(); } catch (err) { /* ignore */ }
        self.postMessage({ release: id });
    }
    let copied = 0;
    timer.time(function () {
        if (!copy) return;
        if (state.was === true) {
            fromCopy.forEach(function (i) { grey[i] = cutCrop(copy, crops[i].g, crops[i].others, canvas); });
            copied = fromCopy.length;
            return;
        }
        const same = fromCopy.every(function (i) { return samePixels(cutCrop(copy, crops[i].g, crops[i].others, canvas), grey[i]); });
        copyState.set(state.kind, !same ? false : state.was <= 1 ? true : state.was - 1);
    });
    return { grey: grey, copied: copied };
}

async function run() {
    busy = true;
    while (jobs.length) {
        const { id, image, crops, input } = jobs.shift();
        const side = input || BUILTIN_INPUT;              // the active model's input side, sent with each job
        try {
            canvas = canvas || new OffscreenCanvas(CROP, CROP);
            let cut;
            try { cut = await cutAll(id, image, crops); } finally { try { if (image && image.close) image.close(); } catch (err) { /* ignore */ } }
            const grey = cut.grey;
            const tensors = timer.time(function () {
                return grey.map(function (px) {
                    const t = new Float32Array(3 * side * side);
                    writeInputTensor(px, t, 0, side);
                    return t;
                });
            });
            self.postMessage({ id: id, tensors: tensors, cpuMs: timer.take(), copied: cut.copied }, tensors.map(function (t) { return t.buffer; }));
        } catch (err) {
            self.postMessage({ id: id, error: String((err && err.message) || err), cpuMs: timer.take() });
        }
    }
    busy = false;
}
