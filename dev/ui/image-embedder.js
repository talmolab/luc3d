/**
 * ui/image-embedder.js — appearance embeddings for the image ID-switch check
 * (pose/id-switch-check.js `checkImageSwitches`).
 *
 * For a sampled frame and the identities present, this decodes that frame in
 * every camera (`view.decoder.getFrame`), cuts a MASKED, POSE-ALIGNED crop of
 * each identity from its own 2D keypoints, and embeds the crops with DINOv3
 * ViT-S/16 (the CLS token, 384 values) on the GPU.
 *
 * The crop reproduces the offline pipeline the check was calibrated with
 * (2026-10-03; cosine 0.991 between this model's fp16 WebGPU output and the
 * PyTorch/timm model on the same crop): rotate so nose points right (Nose − TTI
 * direction), centre on the mean of the body keypoints, side = 1.3 × body length
 * (Nose–TTI), 160 × 160, greyscale; everything outside the animal's convex hull
 * dilated by a quarter body length is black, and so are the other animals' hulls
 * in that view (so an overlapping neighbour is not learned as this animal); then
 * resized to the model input, 192 × 192 (bilinear), and normalised with the
 * ImageNet mean/SD: 12 × 12 of DINOv3's 16-px patches, the token count
 * DINOv2-small had at its 168-px input (it was the model until 2026-11-03; 224 px
 * until 2026-10-22). DINOv3 separates look-alike animals better (MODULES.md
 * `pose/id-switch-check.js` has the recalibration).
 *
 * The model and runtime (transformers.js, pinned to 4.3.0, + IMAGE_MODEL_ID:
 * fp16 ~43 MB, or fp32 ~86 MB on GPUs without 'shader-f16' and on the CPU) are
 * fetched from the CDN on FIRST USE and cached by
 * the browser; nothing about the user's data is sent anywhere. It runs on a
 * hardware GPU through WebGPU when there is one (`pickImageDevice`); otherwise on
 * the CPU — the fp32 model on WebAssembly, in module workers
 * (ui/image-model-worker.js, `createCpuModelPool`), ~8x slower with 4 workers on
 * an M2 Pro (19 vs ~150-170 crops/s in the check; at 224 it was 9.7-11), and the same embeddings (cosine 1.00000 vs the
 * WebGPU fp32 model; the CPU runtime's default int8 model is what drifted).
 * Without the network on that first use (offline, or either host blocked) the
 * check reports MODEL_OFFLINE_REASON as the reason it cannot run, instead of the
 * browser's bare "Failed to fetch" (`asModelDownloadFailure`).
 *
 * Decoding: the frames are STREAMED per camera (`prepareFrames`), and on
 * recordings whose keyframes are about as dense as the samples (e.g. one every
 * 0.5 s) each sample is moved to its nearest keyframe and decoded as that ONE
 * frame — see `planKeyframeSamples` (pose/id-switch-check.js) and keyframeIndices.
 * A camera decodes only the frames where it has a crop to cut, and frames that no
 * other frame is predicted from (B-frames, in most H.264/HEVC encodes with them)
 * are not decoded unless they are a sample — see `referenceFormat`.
 *
 * Repeat runs: every crop's embedding is remembered (pose/embedding-cache.js,
 * keyed on everything the crop's pixels depend on — see `embeddingCacheScope`
 * and `planFrameCrops` in createImageEmbedder), so after Track All re-runs only
 * the crops whose keypoints or masks changed are decoded, cut and embedded again.
 *
 * Depends on: ui/app-state.js (state.views, state.sessions), pose/id-switch-check.js
 * (planKeyframeSamples, KEYFRAME_GAP_TOLERANCE), loading/cold-read-guard.js (isWatchedReadFailure), pose/embedding-cache.js, ui/load-graph.js (the busy clock, the
 * load meter and the CPU line, for the progress dialog), mediabunny (EncodedPacketSink, VideoSampleSink, imported lazily: the keyframe index, `referenceFormat`);
 * spawns ui/image-crop-worker.js and ui/image-model-worker.js.
 */

import { state } from './app-state.js?v=6d4a25536558';
import { planKeyframeSamples, KEYFRAME_GAP_TOLERANCE } from '../pose/id-switch-check.js?v=6d4a25536558';
import { hydrateFrameMembers2d, releaseFrameMembers2d } from '../pose/lazy-residency.js?v=6d4a25536558';
import { createLoadMeter, createBusyClock, formatCpuLoad, LOAD_WINDOW_MS } from './load-graph.js?v=6d4a25536558';
import { EmbeddingCache, cropKeyHash, hullsReachingCrop } from '../pose/embedding-cache.js?v=6d4a25536558';
import { isWatchedReadFailure } from '../loading/cold-read-guard.js?v=6d4a25536558';
import { installModelPackageFetch, withPackageCachePolicy, modelPackageTransfer, checkCachedPackageFiles } from './image-model-package.js?v=6d4a25536558';

// The load meter now lives in ui/load-graph.js (shared with the loading overlay); still exported from here.
export { createLoadMeter };

export const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.0/+esm';
/**
 * DINOv3 ViT-S/16 (Meta, DINOv3 License), converted from onnx-community/dinov3-vits16-pretrain-lvd1689m-ONNX
 * for this check: model_fp16.onnx keeps layer 0's attention in fp32 (its logits reach ~2.5e6, past fp16's
 * range, so a plain fp16 copy returns garbage on WebGPU), the export's SplitToSequence ops are plain Split
 * (no WebGPU kernel: each went through the CPU) and only last_hidden_state is output. model.onnx is the fp32
 * model with the same graph changes. The conversion script and its checks are in the model repo.
 */
export const IMAGE_MODEL_ID = 'olinesn/dinov3-vits16-lucid';
/**
 * The commit of IMAGE_MODEL_ID that the built-in model loads, pinned like TRANSFORMERS_URL: without it
 * from_pretrained follows the repo's `main`, so a push to the repo would change the weights for every user
 * on their next cold load, under a threshold calibrated on these files (2026-11-03's upload, the repo's
 * only one with files). Carried by BUILTIN_IMAGE_MODEL.revision, never applied to a package.
 */
export const IMAGE_MODEL_REVISION = '8f8b666d951d95412d4990b8ae3a28f6e015c57e';
export const IMAGE_MODEL_MB = 43;

/**
 * Crop side (px) and model input side (px). The check is calibrated to THESE sizes:
 * changing either changes the embeddings and needs a recalibration of
 * `imageChangeThreshold` (MODULES.md). INPUT must be a multiple of the model's
 * 16-px patch.
 */
export const CROP = 160;
/** The built-in model's input side (px). */
export const BUILTIN_INPUT = 192;

/**
 * The model the app ships: `key` 'builtin', loaded at `revision` (IMAGE_MODEL_REVISION). A package
 * (ui/image-model-package.js) has the same fields, with its own key, repo id, input side, recommended
 * threshold and fp16 flag, and no `revision` (its files are named by its key: see `pretrainedOptions`);
 * `threshold: null` here means the Tracking Wizard's `imageChangeThreshold`, which is calibrated for this model.
 */
export const BUILTIN_IMAGE_MODEL = Object.freeze({
    key: 'builtin', id: IMAGE_MODEL_ID, revision: IMAGE_MODEL_REVISION, builtin: true, name: 'DINOv3 ViT-S/16 (built-in)', base: 'facebook/dinov3-vits16-pretrain-lvd1689m',
    license: 'DINOv3 License', input: BUILTIN_INPUT, threshold: null, fp16: true, mb: Object.freeze({ fp16: IMAGE_MODEL_MB, fp32: 2 * IMAGE_MODEL_MB }),
});

let _active = BUILTIN_IMAGE_MODEL;
/**
 * The model input side (px) of the ACTIVE model (`setActiveImageModel`): a live binding, so every importer
 * reads the current value. Workers are separate module instances: the crop pool and the CPU model pool pass
 * the side with each job instead.
 */
export let INPUT = BUILTIN_INPUT;

/**
 * The prefix of every embedding-cache tag of `pkg`'s vectors: `builtin@<first 12 hex of its revision>` for the
 * built-in model, the first 16 hex of the key for a package (whose key hashes its weights).
 */
export function cacheModelKey(pkg) {
    if (!pkg || pkg.builtin) return 'builtin' + (pkg && pkg.revision ? '@' + String(pkg.revision).slice(0, 12) : '');
    return String(pkg.key).slice(0, 16);
}

/** The model the next check embeds with: BUILTIN_IMAGE_MODEL or a package. */
export function activeImageModel() { return _active; }

/**
 * Make `pkg` (a package, or null for the built-in model) the model the check loads and embeds with. Takes
 * effect for the next `createImageEmbedder`; a loaded model of another key is dropped (it is reloaded,
 * from the browser cache, when switched back).
 */
export function setActiveImageModel(pkg) {
    const next = pkg || BUILTIN_IMAGE_MODEL;
    if (next.key === _active.key) { _active = next; return; }
    _active = next;
    INPUT = next.input;
    _modelPromise = null;
}

/**
 * `options` for `from_pretrained` of `pkg`'s files, with `revision: pkg.revision` first when the model has one
 * (the built-in model: IMAGE_MODEL_REVISION). Every load — WebGPU, WebNN, the CPU workers — goes through it,
 * so none can follow the repo's `main` (tests/test-image-model-revision.mjs). A package has no revision: a
 * folder package's bytes are in memory, and a URL package is the user's own repo, named by its key.
 */
export function pretrainedOptions(pkg, options) {
    return pkg && pkg.revision ? Object.assign({ revision: pkg.revision }, options) : options;
}

/** The download size (MB) of the active model in `dtype`, for status lines ('' when unknown). */
function activeModelMb(dtype) {
    const mb = _active.mb && (dtype === 'fp16' ? _active.mb.fp16 : _active.mb.fp32);
    return mb ? mb + ' MB' : 'its weights';
}
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
const NOSE = 'Nose', TTI = 'TTI';

/**
 * An Error meaning the check cannot run here, whose message is the reason it
 * reports: `runImage` (ui/id-switch-modal.js) returns it as a skip, like its own
 * preflight gates, rather than as a failure. `cause` keeps the original error.
 */
export function cannotRun(reason, cause) {
    const e = new Error(reason, cause !== undefined ? { cause: cause } : undefined);
    e.cannotRun = true;
    return e;
}

/** What the check says when the runtime or the model cannot be downloaded. */
export const MODEL_OFFLINE_REASON = 'needs an internet connection to download the image model (huggingface.co and cdn.jsdelivr.net; cached after the first run)';
// A failed fetch or module import, as Chrome / Firefox / Safari word it. Both downloads fail
// with a bare TypeError that names no cause: "Failed to fetch dynamically imported module:
// <url>" for the runtime and "Failed to fetch" for the weights (Chrome, measured).
const NETWORK_FAILURE = /failed to fetch|networkerror|load failed|importing a module script failed|error loading dynamically imported module/i;

/** `err` as MODEL_OFFLINE_REASON (a `cannotRun` error) when it is a failed download; else `err` unchanged. */
export function asModelDownloadFailure(err) {
    if (!err || err.cannotRun || !NETWORK_FAILURE.test(String(err.message || err))) return err;
    return cannotRun(MODEL_OFFLINE_REASON, err);
}

let _transformers = null, _importFailures = 0;
/**
 * The transformers.js module, imported once. Chrome keeps a failed dynamic import
 * failed for the page's lifetime — importing the same URL again rejects even once
 * the network is back (measured) — so a retry imports it under a new FRAGMENT: the
 * same request (a fragment is never sent), but a new module-map entry. Workers each
 * have their own module map.
 */
export function importTransformers() {
    if (!_transformers) {
        _transformers = import(_importFailures ? TRANSFORMERS_URL + '#retry' + _importFailures : TRANSFORMERS_URL);
        _transformers.catch(function () { _transformers = null; _importFailures++; });
    }
    return _transformers;
}


/**
 * fp16 when the GPU supports 16-bit floats in shaders ('shader-f16'; fastest: 155
 * crops/s measured at the old 224-px input), else fp32 on the GPU (103 crops/s, and as close to the
 * calibrated embeddings: cosine 0.992 vs 0.991).
 */
async function gpuDtype() {
    if (!_active.fp16) return 'fp32';
    try {
        const a = navigator.gpu && await navigator.gpu.requestAdapter();
        return a && a.features && a.features.has('shader-f16') ? 'fp16' : 'fp32';
    } catch (e) { return 'fp32'; }
}

let _modelPromise = null;
/** Load (once per active model) the runtime + the active model. `onStatus(text)` reports the download. */
export function loadImageModel(onStatus) {
    if (_modelPromise) return _modelPromise;
    const pkg = _active;
    const p = _modelPromise = (async function () {
        const dtype = await gpuDtype();
        if (onStatus) onStatus(pkg.builtin ? 'Loading the image model (' + activeModelMb(dtype) + ' on first use, cached afterwards)…'
            : 'Loading the image model "' + pkg.name + '" (' + activeModelMb(dtype) + ')…');
        const T = await importTransformers();
        installModelPackageFetch(T);
        const model = await withPackageCachePolicy(T, pkg, function () { return T.AutoModel.from_pretrained(pkg.id, pretrainedOptions(pkg, {
            device: 'webgpu', dtype: dtype,
            // Keep the output ON THE GPU: the model's only output is last_hidden_state [n, 1 + 4 + (INPUT/16)², 384]
            // (CLS, 4 register tokens, the patches: [n, 149, 384] at 192, 3.4 MB for 15 crops in fp32) and the check
            // uses 1 of those tokens — clsFromGpu copies just it.
            session_options: { preferredOutputLocation: 'gpu-buffer' },
            progress_callback: function (p) {
                if (onStatus && p && p.status === 'progress' && p.total) {
                    onStatus('Downloading the image model: ' + Math.round(100 * p.loaded / p.total) + '% (first use only)');
                }
            },
        })); });
        let device = null, ortAdapter = null;
        try { device = await T.env.backends.onnx.webgpu.device; } catch (e) { /* clsFromGpu falls back to a full read */ }
        try { ortAdapter = await T.env.backends.onnx.webgpu.adapter; } catch (e) { /* gpuAdapterInfo asks for one */ }
        return { T: T, model: model, dtype: dtype, device: device, adapter: await gpuAdapterInfo(device, ortAdapter) };
    })().catch(function (e) { throw asModelDownloadFailure(e); });
    p.catch(function () { if (_modelPromise === p) _modelPromise = null; });   // allow a retry after a failure
    return p;
}

const GPU_VENDORS = { nvidia: 'NVIDIA', amd: 'AMD', ati: 'AMD', intel: 'Intel', apple: 'Apple', qualcomm: 'Qualcomm', arm: 'Arm', google: 'Google', microsoft: 'Microsoft' };

/**
 * A GPUAdapterInfo as a name for the progress dialog: its `description` when the
 * browser exposes one (often withheld for privacy), else vendor + architecture
 * ("Apple metal-3", "NVIDIA lovelace"); '' when it says nothing.
 */
export function describeAdapter(info) {
    if (!info) return '';
    if (info.description) return String(info.description);
    const v = String(info.vendor || '');
    return [GPU_VENDORS[v.toLowerCase()] || v, String(info.architecture || '')].filter(Boolean).join(' ');
}

/**
 * The adapter WebGPU runs the model on: `{name, fallback}`. `fallback` is a
 * SOFTWARE adapter (e.g. SwiftShader, in a VM with no GPU): WebGPU, but on the
 * CPU — which `pickImageDevice` routes to the CPU workers instead.
 * Read from the model's own device (`GPUDevice.adapterInfo`), else onnxruntime's
 * adapter, else a fresh default one; whichever is missing `isFallbackAdapter`
 * (older Chrome kept it on the adapter) falls through to the next.
 */
export async function gpuAdapterInfo(device, adapter) {
    try {
        let info = device && device.adapterInfo, fallback = info ? info.isFallbackAdapter : undefined;
        if (fallback === undefined) {
            const a = adapter || (typeof navigator !== 'undefined' && navigator.gpu ? await navigator.gpu.requestAdapter() : null);
            const ai = a && (a.info || (a.requestAdapterInfo ? await a.requestAdapterInfo() : null));
            if (!info) info = ai;
            if (a) fallback = !!(a.isFallbackAdapter || (ai && ai.isFallbackAdapter));
        }
        return { name: describeAdapter(info), fallback: !!fallback };
    } catch (e) { return { name: '', fallback: false }; }
}

/**
 * Where the image model runs: a HARDWARE WebGPU adapter, else the CPU — no
 * WebGPU, no adapter, or only a software one. The last is SwiftShader (headless
 * Chromium's default, and what a VM with no GPU gets): it ran the model at 0.27
 * crops/s, 10x slower than ONE CPU worker, so a software adapter is never used.
 * `why` says, for the dialog, why there is no GPU.
 * @returns {Promise<{kind: 'webgpu'|'cpu', adapter: ?{name, fallback}, why: string}>}
 */
export async function pickImageDevice() {
    const gpu = typeof navigator !== 'undefined' ? navigator.gpu : null;
    let a = null;
    try { a = gpu ? await gpu.requestAdapter() : null; } catch (e) { a = null; }
    const adapter = a ? await gpuAdapterInfo(null, a) : null;
    if (adapter && !adapter.fallback) return { kind: 'webgpu', adapter: adapter, why: '' };
    return { kind: 'cpu', adapter: adapter,
             why: !gpu ? 'this browser has no WebGPU' : !a ? 'WebGPU found no GPU' : 'WebGPU offers only a software adapter' };
}

/**
 * Most CPU model workers (each holds its own ~600 MB model + runtime): one per
 * 2 GB of the most memory Chrome reports (`navigator.deviceMemory` tops out at 32).
 */
export const CPU_MODEL_MAX_WORKERS = 16;
/** Most CPU model workers when the browser does not say how much memory it has (Firefox, Safari). */
export const CPU_MODEL_WORKERS_MEMORY_UNKNOWN = 4;

/**
 * How many CPU model workers to run. One model per worker, because WebAssembly
 * gets ONE thread without cross-origin isolation (which GitHub Pages cannot
 * turn on). Measured on a 12-core M2 Pro: 1 -> 2.8, 2 -> 5.1, 4 -> 9.7, 6 -> 13.8,
 * 8 -> 14.6 crops/s; on a 32-thread GMKtec EVO-X2 (Linux) still rising at 12
 * (4 -> 13, 8 -> 25, 12 -> 35 crops/s), at ~600 MB each. So half the cores beyond
 * two (decoding and cropping need the rest), at most one per 2 GB the browser
 * reports (`navigator.deviceMemory`: Chrome 153-159 report up to 32, older
 * Chrome up to 8), at most CPU_MODEL_MAX_WORKERS, and at least one. A browser
 * that reports no memory gets at most CPU_MODEL_WORKERS_MEMORY_UNKNOWN.
 */
export function cpuModelWorkerCount(cores, memoryGB) {
    let k = Math.floor(((cores > 0 ? cores : 4) - 2) / 2);
    k = memoryGB > 0 ? Math.min(k, Math.floor(memoryGB / 2)) : Math.min(k, CPU_MODEL_WORKERS_MEMORY_UNKNOWN);
    return Math.max(1, Math.min(CPU_MODEL_MAX_WORKERS, k));
}

/**
 * The CPU model: `count` module workers (ui/image-model-worker.js), each running
 * the fp32 model on WebAssembly off the main thread — on it, one run blocks the
 * page for its whole duration (2.6 s for 8 crops). The first worker downloads the
 * model (reported through `onStatus`) and the rest load it from the browser cache,
 * so it is fetched once. A worker that fails to start is dropped; if none starts,
 * this throws. `run(data, n)` splits the n crops evenly over the workers and
 * resolves to n CLS vectors in order; a worker that dies rejects its share.
 * `clock` (createBusyClock, optional) is told while each worker has a run, for the CPU load.
 * @returns {Promise<{size: number, run: function(Float32Array, number): Promise<Float32Array[]>, terminate: function}>}
 */
export async function createCpuModelPool(count, onStatus, clock) {
    const SZ = 3 * INPUT * INPUT, slots = [];
    const model = { id: _active.id, revision: _active.revision || null, input: INPUT, pkg: modelPackageTransfer(_active) };
    // a URL package's cached files are checked here, once, not by each worker (they share the cache): a wrong
    // copy is deleted, and the workers download it again, checked as it streams (ui/image-model-package.js)
    await checkCachedPackageFiles(null, _active);
    let nextId = 0;
    const start = function (reportProgress) {
        return new Promise(function (resolve, reject) {
            const slot = { w: null, pending: new Map(), dead: null };
            const fail = function (err) {                        // before 'loaded': a failed start; after: a crash
                slot.dead = err;
                if (clock) clock.close(slot);
                slot.pending.forEach(function (p) { p.reject(err); });
                slot.pending.clear();
                try { slot.w.terminate(); } catch (e) { /* ignore */ }
                reject(err);                                     // no-op once started
            };
            try { slot.w = new Worker(new URL('./image-model-worker.js?v=6d4a25536558', import.meta.url), { type: 'module' }); }
            catch (e) { reject(e); return; }
            slot.w.onerror = function (e) {
                if (e && e.preventDefault) e.preventDefault();
                fail(new Error('the CPU model worker failed' + (e && e.message ? ': ' + e.message : '')));
            };
            slot.w.onmessage = function (e) {
                const m = e.data;
                if (m.type === 'progress') {
                    if (reportProgress && onStatus) onStatus('Downloading the image model: ' + Math.round(100 * m.loaded / m.total) + '% (first use only)');
                } else if (m.type === 'loaded') resolve(slot);
                else if (m.id == null) fail(m.cannotRun ? cannotRun(m.message) : new Error(m.message));   // the worker classified it
                else {
                    const p = slot.pending.get(m.id);
                    if (!p) return;
                    slot.pending.delete(m.id);
                    if (clock) clock.end(slot);
                    if (m.type === 'result') p.resolve(m); else p.reject(new Error(m.message));
                }
            };
            slot.w.postMessage({ type: 'load', model: model });
        });
    };
    slots.push(await start(true));
    if (count > 1) {
        if (onStatus) onStatus('Starting ' + count + ' CPU workers for the image model…');
        const rest = await Promise.allSettled(Array.from({ length: count - 1 }, function () { return start(false); }));
        rest.forEach(function (r) { if (r.status === 'fulfilled') slots.push(r.value); });
    }
    const runOn = function (slot, data, n) {
        return new Promise(function (resolve, reject) {
            const id = nextId++;
            slot.pending.set(id, { resolve: resolve, reject: reject });
            if (clock) clock.begin(slot);
            slot.w.postMessage({ type: 'run', id: id, data: data, n: n }, [data.buffer]);
        });
    };
    return {
        size: slots.length,
        run: async function (data, n) {
            const live = slots.filter(function (s) { return !s.dead; });
            if (!live.length) throw new Error('no CPU model worker is running');
            const k = Math.min(live.length, n), base = Math.floor(n / k), extra = n % k, parts = [];
            for (let i = 0, at = 0; i < k; i++) {
                const m = base + (i < extra ? 1 : 0);
                parts.push(runOn(live[i], data.slice(at * SZ, (at + m) * SZ), m));
                at += m;
            }
            const out = [];
            (await Promise.all(parts)).forEach(function (r) {
                for (let i = 0; i < r.cls.length / r.dim; i++) out.push(r.cls.slice(i * r.dim, (i + 1) * r.dim));
            });
            return out;
        },
        terminate: function () {
            slots.forEach(function (s) { if (clock) clock.close(s); try { s.w.terminate(); } catch (e) { /* ignore */ } });
            slots.length = 0;
        },
    };
}

/** Does this browser expose WebNN? (Chrome: behind chrome://flags/#web-machine-learning-neural-network.) */
export function hasWebNN() {
    return typeof navigator !== 'undefined' && !!navigator.ml;
}

/** WebNN compiles a static graph, so it runs fixed batches of this many crops (the last one padded). */
export const WEBNN_BATCH = 8;
/** Frames on which both backends embed the same crops before the faster consistent one is kept. */
export const WEBNN_TRIAL_FRAMES = 6;

/**
 * Load the model on WebNN ('gpu' device hint, fp16, input fixed to WEBNN_BATCH
 * crops) and run it once to compile. Not cached: a model the trial rejects is
 * disposed. On Windows, Chrome's WebNN runs through Windows ML / DirectML, which
 * can use NVIDIA tensor cores; on macOS (Chrome 154) it measured CPU-only.
 */
export async function loadWebNNModel(onStatus) {
    if (!_active.fp16) throw new Error('this model has no fp16 build, which WebNN needs');
    if (onStatus) onStatus('Compiling the image model for WebNN (experimental)…');
    const T = await importTransformers();
    installModelPackageFetch(T);
    const pkg = _active;
    const model = await withPackageCachePolicy(T, pkg, function () { return T.AutoModel.from_pretrained(pkg.id, pretrainedOptions(pkg, {
        device: 'webnn-gpu', dtype: 'fp16',
        session_options: { freeDimensionOverrides: { batch_size: WEBNN_BATCH, num_channels: 3, height: INPUT, width: INPUT } },
    })); });
    await model({ pixel_values: new T.Tensor('float32', new Float32Array(WEBNN_BATCH * 3 * INPUT * INPUT), [WEBNN_BATCH, 3, INPUT, INPUT]) });
    return model;
}

/**
 * Keep WebNN only if it agrees with the calibrated WebGPU embeddings (median
 * cosine >= 0.998, worst >= 0.98 — WebGPU fp16 itself is 0.991 from the reference)
 * and is at least 10% faster on this machine.
 * @param {{gpuMs: number, nnMs: number, crops: number, cos: number[]}} t  timed trial (warm-up frame excluded)
 * @returns {{backend: 'webgpu'|'webnn', note: string}}
 */
export function chooseBackend(t) {
    if (!t.crops || !t.cos.length) return { backend: 'webgpu', note: 'WebNN: too few frames to compare — used WebGPU' };
    const c = t.cos.slice().sort(function (a, b) { return a - b; }), med = c[c.length >> 1], min = c[0];
    const gpu = t.crops / (t.gpuMs / 1000), nn = t.crops / (t.nnMs / 1000);
    const rates = 'WebNN ' + Math.round(nn) + ' vs WebGPU ' + Math.round(gpu) + ' crops/s';
    if (!(med >= 0.998 && min >= 0.98)) {
        return { backend: 'webgpu', note: 'WebNN embeddings differ from the calibrated model (cosine median ' + med.toFixed(4) + ', worst ' + min.toFixed(3) + ') — used WebGPU' };
    }
    if (!(nn >= 1.1 * gpu)) return { backend: 'webgpu', note: rates + ' — WebNN not faster here, used WebGPU' };
    return { backend: 'webnn', note: rates + ' — using WebNN (embeddings agree: cosine ' + med.toFixed(4) + ')' };
}

/** The CLS token (post-layernorm) of the first `n` items of a model output. */
function clsVectors(res, n) {
    const hs = res.last_hidden_state, tokens = hs.dims[1], dim = hs.dims[2], flat = hs.data, out = [];
    for (let i = 0; i < n; i++) {
        const v = new Float32Array(dim);
        for (let d = 0; d < dim; d++) v[d] = Number(flat[(i * tokens) * dim + d]);
        out.push(v);
    }
    return out;
}

/**
 * The CLS token of each of the first `n` items of a model output that stayed on
 * the GPU (`preferredOutputLocation: 'gpu-buffer'`): one small copy per crop of
 * row 0 into a staging buffer, mapped once — 1/145 of the full readback. Falls
 * back to reading the whole tensor when the output or the device isn't a GPU
 * buffer. Disposes the output either way. Bit-identical to `clsVectors`.
 */
async function clsFromGpu(res, n, device) {
    const t = res.last_hidden_state, ort = (t && t.ort_tensor) || t;
    try {
        if (!device || !ort || ort.location !== 'gpu-buffer' || !ort.gpuBuffer) {
            if (ort && ort.location === 'gpu-buffer' && ort.getData) {   // no device handle: download it all
                const data = await ort.getData();
                return clsVectors({ last_hidden_state: { dims: ort.dims, data: data } }, n);
            }
            return clsVectors(res, n);
        }
        const tokens = ort.dims[1], dim = ort.dims[2], bpe = ort.type === 'float16' ? 2 : 4, row = dim * bpe;
        const staging = device.createBuffer({ size: n * row, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const enc = device.createCommandEncoder();
        for (let i = 0; i < n; i++) enc.copyBufferToBuffer(ort.gpuBuffer, i * tokens * row, staging, i * row, row);
        device.queue.submit([enc.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        const raw = staging.getMappedRange().slice(0);
        staging.unmap(); staging.destroy();
        const out = [];
        if (bpe === 4) { const a = new Float32Array(raw); for (let i = 0; i < n; i++) out.push(a.slice(i * dim, (i + 1) * dim)); }
        else { const h = new Float16Array(raw); for (let i = 0; i < n; i++) out.push(Float32Array.from(h.subarray(i * dim, (i + 1) * dim))); }
        return out;
    } finally {
        if (ort && ort.dispose && ort.location === 'gpu-buffer') { try { ort.dispose(); } catch (e) { /* ignore */ } }
    }
}

function cosine(a, b) {
    let ab = 0, aa = 0, bb = 0;
    for (let d = 0; d < a.length; d++) { ab += a[d] * b[d]; aa += a[d] * a[d]; bb += b[d] * b[d]; }
    return ab / Math.sqrt(aa * bb);
}

/** Body-node indices of a skeleton (everything but the tail), plus Nose / TTI. */
export function skeletonIndex(nodes) {
    const names = nodes.map(function (n) { return typeof n === 'string' ? n : n && n.name; });
    return {
        nose: names.indexOf(NOSE), tti: names.indexOf(TTI),
        body: names.map(function (n, i) { return i; }).filter(function (i) { return names[i] && !/^tail/i.test(names[i]); }),
        n: names.length,
    };
}

/** Convex hull (monotone chain) of [x, y] points. */
export function convexHull(pts) {
    const p = pts.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    if (p.length < 3) return p;
    const cross = function (o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); };
    const lo = [], hi = [];
    for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
    for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], q) <= 0) hi.pop(); hi.push(q); }
    hi.pop(); lo.pop();
    return lo.concat(hi);
}

function pointsOf(inst, idx) {
    const out = [];
    for (const i of idx) { const p = inst.getPoint ? inst.getPoint(i) : null; if (p && isFinite(p[0]) && isFinite(p[1])) out.push([p[0], p[1]]); }
    return out;
}

/**
 * The crop geometry for one instance, or null when the keypoints don't allow one.
 * @returns {{cx, cy, angle, scale, L, hull}} angle in radians (nose direction), scale = CROP / side
 */
export function cropGeometry(inst, sk) {
    const nose = inst.getPoint(sk.nose), tti = inst.getPoint(sk.tti);
    const body = pointsOf(inst, sk.body);
    if (!nose || !tti || body.length < 6) return null;
    const vx = nose[0] - tti[0], vy = nose[1] - tti[1], L = Math.hypot(vx, vy);
    if (!(L >= 15)) return null;
    let cx = 0, cy = 0; for (const q of body) { cx += q[0]; cy += q[1]; }
    cx /= body.length; cy /= body.length;
    // every keypoint (NaN when missing), for the dialog's skeleton overlay (cropPointsToInput); not used by the crop
    const pts = new Float64Array(2 * (sk.n || 0));
    for (let i = 0; i < (sk.n || 0); i++) {
        const p = inst.getPoint(i), ok = p && isFinite(p[0]) && isFinite(p[1]);
        pts[2 * i] = ok ? p[0] : NaN; pts[2 * i + 1] = ok ? p[1] : NaN;
    }
    return { cx: cx, cy: cy, angle: Math.atan2(vy, vx), scale: CROP / (1.3 * L), L: L, hull: convexHull(body), pts: pts };
}

/** identity -> its InstanceGroup at `frame` (an identity seen twice there is ambiguous: left out). */
export function identityGroupsAt(session, frame) {
    const out = new Map(), dup = new Set();
    for (const g of (session.instanceGroups && session.instanceGroups.get(frame)) || []) {
        if (g.identityId == null) continue;
        if (out.has(g.identityId)) dup.add(g.identityId); else out.set(g.identityId, g);
    }
    dup.forEach(function (id) { out.delete(id); });
    return out;
}

/**
 * Crop geometry (`cropGeometry`, or null) for each camera `cams[vi]` and each
 * item (`{ group }`, an InstanceGroup at `frame`), from the 2D keypoints alone.
 * `atFrames[vi]` is the frame view vi actually decodes: a keyframe sample may
 * move it, and that view then crops each animal (same identity) from THAT
 * frame's keypoints.
 *
 * On a lazy project the group members of a frame that is not resident hold no
 * 2D — it has been given back to the store (`releaseFrameMembers2d`,
 * pose/lazy-residency.js), as a reopened project's members never had it — so
 * each frame read is hydrated for the read and released after it. Reading the
 * members directly found no keypoints on every such frame, i.e. the check
 * silently embedded nothing there.
 *
 * @param {Session} session
 * @param {number} frame
 * @param {Array<{group: Object}>} items
 * @param {string[]} cams
 * @param {number[]} atFrames
 * @param {Object} sk - `skeletonIndex(...)`
 * @returns {Array<Array<Object|null>>} geo[vi][itemIndex]
 */
export function frameCropGeometry(session, frame, items, cams, atFrames, sk) {
    const touched = new Set([frame]);
    atFrames.forEach(function (f) { touched.add(f); });
    const hydrated = [];
    touched.forEach(function (f) { if (hydrateFrameMembers2d(session, f) > 0) hydrated.push(f); });
    try {
        return cams.map(function (cam, vi) {
            const at = atFrames[vi];
            const groups = at === frame ? null : identityGroupsAt(session, at);
            return items.map(function (it) {
                const g = groups ? groups.get(it.group.identityId) : it.group;
                const inst = g && g.instances && g.instances.get(cam);
                return inst ? cropGeometry(inst, sk) : null;
            });
        });
    } finally {
        hydrated.forEach(function (f) { releaseFrameMembers2d(session, f); });
    }
}

/**
 * Whether every source pixel `cutCrop` reads for crop `g` lies inside a w x h frame:
 * the crop's rotated square mapped back to the frame (half-side CROP/2/scale),
 * plus a margin for the resampling filter (4 px + 8 crop px, generous). The crop
 * workers cut such a crop from a copy of the frame; one reaching past the border
 * they cut from the frame itself (ui/image-crop-worker.js).
 */
export function cropInsideFrame(g, w, h) {
    if (!g || !(g.scale > 0)) return false;
    const r = (CROP / 2 / g.scale) * (Math.abs(Math.cos(g.angle)) + Math.abs(Math.sin(g.angle))) + 4 + 8 / g.scale;
    return g.cx - r >= 0 && g.cy - r >= 0 && g.cx + r <= w && g.cy + r <= h;
}

/**
 * Cut one masked, pose-aligned greyscale crop (Uint8Array CROP*CROP) from `image`.
 * `others` = hulls of the other animals in this view (source pixel coords).
 */
export function cutCrop(image, g, others, canvas) {
    canvas = canvas || new OffscreenCanvas(CROP, CROP);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const toCrop = function (c) {      // source px -> crop px: translate, rotate by -angle, scale
        c.setTransform(1, 0, 0, 1, 0, 0);
        c.translate(CROP / 2, CROP / 2); c.scale(g.scale, g.scale); c.rotate(-g.angle); c.translate(-g.cx, -g.cy);
    };
    const hullPath = function (c, hull) { c.beginPath(); hull.forEach(function (q, i) { i ? c.lineTo(q[0], q[1]) : c.moveTo(q[0], q[1]); }); c.closePath(); };
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, CROP, CROP);
    // 1. the mask: this animal's hull, dilated by a quarter body length (round-joined stroke of width L/2)
    toCrop(ctx);
    ctx.fillStyle = '#fff'; ctx.strokeStyle = '#fff'; ctx.lineJoin = 'round'; ctx.lineWidth = g.L / 2;
    hullPath(ctx, g.hull); ctx.fill(); ctx.stroke();
    // 2. minus the other animals' (undilated) hulls
    ctx.globalCompositeOperation = 'destination-out';
    for (const h of others) if (h.length >= 3) { hullPath(ctx, h); ctx.fill(); }
    // 3. the frame, kept only where the mask is
    ctx.globalCompositeOperation = 'source-in';
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = 'source-over';
    const px = ctx.getImageData(0, 0, CROP, CROP).data, out = new Uint8Array(CROP * CROP);
    for (let i = 0, j = 0; i < out.length; i++, j += 4) {
        out[i] = px[j + 3] ? Math.round(0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]) : 0;
    }
    return out;
}

// Bilinear CROP -> D sample positions, fixed per D, so computed once per input side (same arithmetic as per pixel).
const _resizeLUTs = new Map();
function resizeLUT(D) {
    if (_resizeLUTs.has(D)) return _resizeLUTs.get(D);
    const S = CROP, i0 = new Int32Array(D), i1 = new Int32Array(D), f = new Float64Array(D);
    for (let k = 0; k < D; k++) {
        const sk = Math.min(Math.max((k + 0.5) * S / D - 0.5, 0), S - 1);
        i0[k] = Math.floor(sk); i1[k] = Math.min(i0[k] + 1, S - 1); f[k] = sk - i0[k];
    }
    const lut = { i0: i0, i1: i1, f: f };
    _resizeLUTs.set(D, lut);
    return lut;
}

/**
 * A model input back to grey pixels, for showing the crop: channel 0 of the
 * normalised tensor (the crop is greyscale, so all three are the same image)
 * into `rgba`, INPUT x INPUT x 4. The inverse of writeInputTensor's
 * normalisation — what the model sees, after the CROP -> INPUT resize.
 */
export function inputTensorToPixels(tensor, rgba) {
    const n = INPUT * INPUT, m = MEAN[0], sd = STD[0];
    for (let i = 0; i < n; i++) {
        const v = Math.round((tensor[i] * sd + m) * 255);
        rgba[4 * i] = rgba[4 * i + 1] = rgba[4 * i + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
        rgba[4 * i + 3] = 255;
    }
    return rgba;
}

/**
 * Keypoints (`g.pts`, source pixels) where they land in the model input, for
 * drawing the skeleton over the progress dialog's sample crop: cutCrop's
 * transform — about the body centre, rotated by -angle so the nose points
 * right, scaled — then the CROP -> INPUT resize, which with align_corners=false
 * scales continuous coordinates by exactly INPUT / CROP. Float32Array(2N) of
 * INPUT-pixel x, y; NaN where a keypoint is missing.
 */
export function cropPointsToInput(g) {
    const pts = g.pts || [], out = new Float32Array(pts.length), k = g.scale * INPUT / CROP;
    const c = Math.cos(g.angle), s = Math.sin(g.angle);
    for (let i = 0; i < pts.length; i += 2) {
        const dx = pts[i] - g.cx, dy = pts[i + 1] - g.cy;
        out[i] = INPUT / 2 + k * (c * dx + s * dy);
        out[i + 1] = INPUT / 2 + k * (-s * dx + c * dy);
    }
    return out;
}

/**
 * Bilinear CROP -> `size` resize (align_corners=false, like torch interpolate) + ImageNet normalisation, into
 * `data` at `offset`. `size` defaults to INPUT (the active model's); a worker passes the side it was sent.
 */
export function writeInputTensor(crop, data, offset, size) {
    const S = CROP, D = size || INPUT, plane = D * D, L = resizeLUT(D);
    const m0 = MEAN[0], m1 = MEAN[1], m2 = MEAN[2], s0 = STD[0], s1 = STD[1], s2 = STD[2];
    for (let y = 0; y < D; y++) {
        const r0 = L.i0[y] * S, r1 = L.i1[y] * S, fy = L.f[y], o = offset + y * D;
        for (let x = 0; x < D; x++) {
            const x0 = L.i0[x], x1 = L.i1[x], fx = L.f[x];
            const v = ((crop[r0 + x0] * (1 - fx) + crop[r0 + x1] * fx) * (1 - fy) +
                       (crop[r1 + x0] * (1 - fx) + crop[r1 + x1] * fx) * fy) / 255;
            data[o + x] = (v - m0) / s0; data[o + plane + x] = (v - m1) / s1; data[o + 2 * plane + x] = (v - m2) / s2;
        }
    }
}

/** Index of `t` in the sorted timestamps `times` (nearest, within half a frame), or -1. */
function frameAtTime(times, t) {
    let lo = 0, hi = times.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < t) lo = m + 1; else hi = m; }
    let i = lo;
    if (i > 0 && Math.abs(times[i - 1] - t) < Math.abs(times[i] - t)) i--;
    const half = times.length > 1 ? (times[times.length - 1] - times[0]) / (times.length - 1) / 2 : Infinity;
    return Math.abs(times[i] - t) <= half ? i : -1;
}

const _keyframes = new WeakMap();   // mediabunny backend -> Promise<?Int32Array>
/**
 * A decoder's keyframe indices (increasing), read from the container's packet
 * index — metadata only, no frame data — once per video. null when the decoder
 * has no mediabunny backend (the HTML5 fallback) or the index can't be read.
 * @returns {Promise<?Int32Array>}
 */
export function keyframeIndices(decoder) {
    const be = decoder && decoder._mbBackend;
    if (!be || !be.input || !be._frameTimes || !be._frameTimes.length) return Promise.resolve(null);
    if (!_keyframes.has(be)) {
        _keyframes.set(be, (async function () {
            const { EncodedPacketSink } = await import('mediabunny');   // lazily: keeps this module loadable in Node tests
            const track = await be.input.getPrimaryVideoTrack();
            const out = [];
            for await (const pk of new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly: true })) {
                if (pk.type === 'key') { const i = frameAtTime(be._frameTimes, pk.timestamp); if (i >= 0) out.push(i); }
            }
            return Int32Array.from(out.sort(function (a, b) { return a - b; }));
        })().catch(function () { return null; }));
    }
    return _keyframes.get(be);
}

/**
 * How to tell, from an encoded packet's bytes, that no other picture is predicted
 * from it, for a decoder config (`VideoDecoderConfig`: `codec`, `description`) — or
 * null (another codec, no avcC/hvcC, or anything unexpected: every packet is then
 * decoded). The rule (`isUnreferenced`), on the packet's first slice NAL unit:
 *   - HEVC: a sub-layer non-reference type (TRAIL_N, TSA_N, STSA_N, RADL_N, RASL_N,
 *     or a reserved _N type: even, below 16) at the HIGHEST temporal sub-layer the
 *     SPS declares — such a picture is never in a reference picture set (a lower
 *     layer's _N picture can still be a higher layer's reference, so those are kept);
 *   - H.264: `nal_ref_idc` 0.
 * Every picture that IS referenced (keyframes included) is decoded as before, so a
 * frame decodes to the same pixels with or without the skipped ones before it.
 * x265's defaults (the SLAP recordings) make ~59% of frames TRAIL_N.
 * @returns {?{codec: 'hevc'|'avc', lengthSize: number, maxTid: number}}
 */
export function referenceFormat(config) {
    const codec = config && typeof config.codec === 'string' ? config.codec : '';
    const d = config && config.description;
    if (!d) return null;
    const b = d instanceof Uint8Array ? d : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d);
    if (/^(hev1|hvc1)\./.test(codec)) {
        if (b.length < 23 || b[0] !== 1) return null;
        const lengthSize = (b[21] & 3) + 1;
        let at = 23, maxTid = -1;                 // hvcC arrays: the SPS's sps_max_sub_layers_minus1
        for (let a = 0, na = b[22]; a < na && at + 3 <= b.length; a++) {
            const type = b[at] & 0x3f, n = (b[at + 1] << 8) | b[at + 2];
            at += 3;
            for (let k = 0; k < n && at + 2 <= b.length; k++) {
                const len = (b[at] << 8) | b[at + 1];
                if (type === 33 && len >= 3 && at + 4 < b.length) maxTid = Math.max(maxTid, (b[at + 4] >> 1) & 7);
                at += 2 + len;
            }
        }
        return maxTid >= 0 ? { codec: 'hevc', lengthSize: lengthSize, maxTid: maxTid } : null;
    }
    if (/^avc[13]\./.test(codec)) {
        if (b.length < 7 || b[0] !== 1) return null;
        return { codec: 'avc', lengthSize: (b[4] & 3) + 1, maxTid: 0 };
    }
    return null;
}

/** Is the picture in `data` (length-prefixed NAL units, `fmt` from referenceFormat) one no other picture is
 *  predicted from? false when unsure (no slice found, or a malformed length). */
export function isUnreferenced(data, fmt) {
    const L = fmt.lengthSize;
    for (let at = 0; at + L < data.length;) {
        let len = 0;
        for (let i = 0; i < L; i++) len = len * 256 + data[at + i];
        const h = at + L;
        if (len < 1 || h + len > data.length) return false;
        if (fmt.codec === 'hevc') {
            if (len < 2) return false;
            const type = (data[h] >> 1) & 0x3f;
            if (type < 32) return type < 16 && type % 2 === 0 && (data[h + 1] & 7) - 1 === fmt.maxTid;   // first slice
        } else {
            const type = data[h] & 0x1f;
            if (type >= 1 && type <= 5) return ((data[h] >> 5) & 3) === 0;
        }
        at = h + len;
    }
    return false;
}

const _refFormats = new WeakMap();   // mediabunny backend -> Promise<?{VideoSampleSink, track, fmt}>
/**
 * What streamingReader needs to skip unreferenced frames in a decoder's video:
 * mediabunny's VideoSampleSink class, the video track and its referenceFormat —
 * or null (no mediabunny backend, a codec it does not read, or
 * `window.LUCID_IMAGE_SKIP_UNREFERENCED` = 0): every frame is decoded then.
 */
export function unreferencedSkipper(decoder) {
    const be = decoder && decoder._mbBackend;
    if (!be || !be.input || (typeof window !== 'undefined' && window.LUCID_IMAGE_SKIP_UNREFERENCED === 0)) return Promise.resolve(null);
    if (!_refFormats.has(be)) {
        _refFormats.set(be, (async function () {
            const { VideoSampleSink } = await import('mediabunny');
            const track = await be.input.getPrimaryVideoTrack();
            const fmt = referenceFormat(await track.getDecoderConfig());
            const probe = fmt && new VideoSampleSink(track);   // the two methods streamingReader wraps
            return probe && typeof probe._createDecoder === 'function' && typeof probe._createPacketSink === 'function'
                ? { VideoSampleSink: VideoSampleSink, track: track, fmt: fmt } : null;
        })().catch(function () { return null; }));
    }
    return _refFormats.get(be);
}

/**
 * `samplesAtTimestamps(ts)` on a sink of its own that does not decode the packets
 * no other picture is predicted from, unless they are one of `ts` (`skipper` from
 * unreferencedSkipper). mediabunny reads each target's packet (`getPacket`) before
 * decoding up to it, so the targets are known by packet before any is decoded; the
 * rest of mediabunny's streaming is unchanged. `count.skipped` counts the packets
 * left out.
 */
export function skippingSamples(skipper, ts, count) {
    const sink = new skipper.VideoSampleSink(skipper.track), targets = new Set(), fmt = skipper.fmt;
    const makePackets = sink._createPacketSink, makeDecoder = sink._createDecoder;
    sink._createPacketSink = function () {
        const ps = makePackets.call(this), get = ps.getPacket;
        ps.getPacket = async function () {
            const p = await get.apply(this, arguments);
            if (p) targets.add(p.sequenceNumber);
            return p;
        };
        return ps;
    };
    sink._createDecoder = async function () {
        const d = await makeDecoder.apply(this, arguments), decode = d.decode;
        d.decode = function (p) {
            if (!targets.has(p.sequenceNumber) && p.type !== 'key' && isUnreferenced(p.data, fmt)) { count.skipped++; return; }
            return decode.call(this, p);
        };
        return d;
    };
    return sink.samplesAtTimestamps(ts);
}

/**
 * A per-camera reader that STREAMS a known, increasing list of frames instead of
 * seeking to each one. `decoder.getFrame(i)` asks mediabunny for one sample at a
 * time, which decodes from the previous keyframe every call (up to a whole GOP —
 * 250 frames in the recordings measured); `samplesAtTimestamps` over the whole
 * list decodes forward once, and jumps straight to a later keyframe when a target
 * sits in a later GOP. `decode[i]` is the frame actually decoded for `frames[i]`
 * (planKeyframeSamples: a keyframe up to half a sample spacing away, so each
 * sample is ONE decoded frame; or the frame itself). With `skipper`
 * (unreferencedSkipper) it skips the frames nothing is predicted from
 * (skippingSamples, counted in `count.skipped`). Returns null when the
 * decoder has no mediabunny backend (the HTML5 fallback), so the caller uses
 * `getFrame`.
 *
 * One packet that doesn't decode ends mediabunny's whole stream, with the samples it
 * had decoded ahead, and every later `next()` throws the same error. So after one the
 * frame asked for is decoded on its own, and the next one that decodes starts a new
 * stream: only the frames that need the damaged packet are lost. A failed READ is the
 * file's, not a frame's: nothing is tried again, and that `get` and all later ones reject
 * with its error.
 */
export function streamingReader(decoder, frames, decode, skipper, count) {
    decode = decode || frames;
    if (!canStream(decoder, decode)) return null;
    const be = decoder._mbBackend;
    const ts = decode.map(function (f) { return be._frameTimes[f]; });
    const pos = new Map(frames.map(function (f, i) { return [f, i]; }));
    const open = function (list) { return (skipper ? skippingSamples(skipper, list, count) : be.sink.samplesAtTimestamps(list))[Symbol.asyncIterator](); };
    const end = function (iter) { try { const p = iter.return && iter.return(); if (p && p.catch) p.catch(function () {}); } catch (e) { /* ignore */ } };
    // ptr: the first index not asked for yet, which is also the next one the open stream gives
    let it = open(ts), ptr = 0, chain = Promise.resolve(), closed = false;
    let damaged = false, readError = null;   // the last frame asked for didn't decode; the read that failed
    const fromStream = async function (want) {
        if (!it) { it = open(ts.slice(want)); ptr = want; }
        while (ptr < want) { const r = await it.next(); ptr++; if (r.value) r.value.close(); }   // skipped
        const r = await it.next();
        return r.value || null;
    };
    const alone = async function (want) {
        const one = open([ts[want]]);
        try { return (await one.next()).value || null; } finally { end(one); }
    };
    // `decoding`'s sample; a failed read is kept, so every later frame fails with it
    const orReadError = function (decoding) {
        return decoding.catch(function (e) {
            if (isWatchedReadFailure(e) || decoder.fileUnreadable) readError = e;
            throw e;
        });
    };
    return {
        /** The frame decoded (and to crop keypoints from) for requested `frame`. */
        decodedFrame: function (frame) { const i = pos.get(frame); return i == null ? frame : decode[i]; },
        // resolves to a VideoFrame (caller closes it) or null; rejects for a frame that doesn't decode; frames must be requested in order
        get: function (frame) {
            const want = pos.get(frame);
            const p = chain.then(async function () {
                if (readError) throw readError;
                if (closed || want == null || want < ptr) return null;
                let sample = null;
                try {
                    try {
                        if (!damaged) sample = await orReadError(fromStream(want));
                    } catch (e) {
                        if (it) end(it);
                        it = null;
                        if (readError || closed) throw e;
                        damaged = true;
                    }
                    if (damaged) { sample = await orReadError(alone(want)); damaged = false; }
                } finally { ptr = want + 1; }
                if (!sample) return null;
                const vf = sample.toVideoFrame(); sample.close();
                return vf;
            });
            chain = p.catch(function () {});
            return p;
        },
        close: function () { closed = true; if (it) end(it); },
    };
}

/**
 * The error that ends a check when a view gave no picture of `frame` because its file can't be read: it
 * was moved, or its drive dropped (`fileUnreadable`, loading/video.js). null when only that frame has none.
 * Skipping the frame instead would skip the rest of the video with it, and a check that saw a third of the
 * video would read "nothing flagged". `err` is what the read threw: a file that is back by now counts too,
 * since a streaming reader gives nothing more after a failed read.
 * @param {{decoder: object}} view
 * @param {?string} camera  its name, when several views are read
 * @returns {?Error}
 */
export function unreadableVideo(view, camera, frame, err) {
    if (!view.decoder.fileUnreadable && !isWatchedReadFailure(err)) return null;
    return new Error((camera ? camera + '\'s' : 'the') + ' video can\'t be read from about frame ' + (frame + 1).toLocaleString('en-US') +
        ' on (its file was moved or changed, or its drive isn\'t answering)');
}

/**
 * Frame `frame` of every view, from its streaming reader where it has one, else `getFrame`. A view whose
 * picture doesn't decode gives null; one whose FILE can't be read any more ends the lot: it rejects with
 * `unreadableVideo`'s error, which names the camera when there are several.
 * @param {Array<{decoder: object, cameraName?: string, name?: string}>} views
 * @param {?Array} readers  per view, a streamingReader or null
 * @param {number} frame
 * @param {function(number): boolean} [wanted]  by view index: false = not read, null. Default: all
 * @returns {Promise<Array<?{img: object, owned: boolean}>>}  `owned`: a streamed frame, the caller's to close;
 *   a getFrame one belongs to the decoder's cache
 */
export async function readPictures(views, readers, frame, wanted) {
    const got = await Promise.all(views.map(async function (v, vi) {
        if (wanted && !wanted(vi)) return null;
        const r = readers && readers[vi];
        let img = null, err = null;
        try { img = r ? await r.get(frame) : await v.decoder.getFrame(frame); } catch (e) { err = e; }
        if (img) return { img: img, owned: !!r };
        const gone = unreadableVideo(v, views.length > 1 ? v.cameraName || v.name : null, frame, err);
        return gone && { gone: gone };
    }));
    const lost = got.find(function (p) { return p && p.gone; });
    if (!lost) return got;
    got.forEach(function (p) { if (p && p.owned && p.img.close) p.img.close(); });
    throw lost.gone;
}

/** Can `streamingReader` stream these frames from this decoder (a mediabunny backend that knows every one's timestamp)? */
export function canStream(decoder, decode) {
    const be = decoder && decoder._mbBackend;
    if (!be || !be.sink || typeof be.sink.samplesAtTimestamps !== 'function' || !be._frameTimes) return false;
    return decode.every(function (f) { return be._frameTimes[f] != null; });
}

/**
 * Which views to embed for one animal, given its crop geometry per view (null =
 * not croppable there): all croppable views, or with `maxViews` > 0 only the
 * `maxViews` where it appears largest (Nose–TTI length in pixels, `g.L`) — a
 * close, side-on view shows more coat than a distant or foreshortened one.
 * @param {Array<?{L: number}>} geos  per view
 * @param {number} maxViews  0 = all
 * @returns {Set<number>} view indices
 */
export function selectViews(geos, maxViews) {
    const vis = [];
    geos.forEach(function (g, vi) { if (g) vis.push(vi); });
    if (maxViews > 0 && vis.length > maxViews) {
        vis.sort(function (a, b) { return geos[b].L - geos[a].L || a - b; });
        vis.length = maxViews;
    }
    return new Set(vis);
}

/** Sample crops an embedder keeps for the progress dialog (~0.6 MB each). */
export const SAMPLE_CROPS = 12;

/** Most crops one model run takes (memory: ~38 MB of input at 64). */
export const EMBED_MAX_BATCH = 64;
/**
 * Frames the image check keeps in flight, so the next batch fills while the GPU runs this one.
 * 8: 16 was tried (2026-10-04) on an RTX 2000 Ada PC and an RTX 4000 Ada VM and changed nothing
 * (131 -> 124 and 161 -> 160 crops/s) — frame supply is limited by decode THROUGHPUT, not latency,
 * so more in flight only doubled each frame's wait — while the PC's dedicated GPU memory climbed
 * from ~2.5 to 10.6 GB within a minute (vs ~2.2 GB steady at 8).
 */
export const EMBED_IN_FLIGHT = 8;

/** The lowest cap the image check takes (%; the `imageCheckGpuTimePct` / `imageCheckCpuTimePct` settings' minimum). */
export const IMAGE_CAP_MIN = 1;

/** A cap as a percentage in IMAGE_CAP_MIN..100; anything not a positive number is 100, the uncapped check. */
export function capPct(pct) {
    const p = Number(pct);
    return p > 0 ? Math.min(100, Math.max(IMAGE_CAP_MIN, p)) : 100;
}

/*
 * The compute caps. The share of the GPU's time and of the CPU's time the image
 * check may use is the user's to set (`imageCheckGpuTimePct`, `imageCheckCpuTimePct`:
 * whole percentages, 100 — uncapped — by default), so that what it does not take is left for other
 * work on the machine — held even when nothing else wants it. No browser API gives a
 * page a share of either, so the check takes its share as a duty cycle: whatever
 * runs idles after each piece of work for paceRestMs of it. The GPU idles after each
 * full model batch (createModelQueue); on the CPU each crop worker idles after each
 * job (createCropPool), and the CPU model workers after each model run, whose batches
 * are cut to CPU_CAP_CROPS_PER_WORKER crops a worker so the idle comes every second
 * or two rather than after many seconds of work. Every thread runs, each part of the
 * time — the same meaning on every machine, hyperthreaded or not.
 */

/**
 * The duty cycle of a cap: how long to idle after `runMs` of work, so the work holds
 * its device (the GPU, or one CPU thread) at most `maxPct`% of the time — busy /
 * (busy + idle) = pct. 100 (or not a number) idles 0 ms: the uncapped check. The GPU's
 * batches stay FULL (EMBED_MAX_BATCH) at every cap: scaling them with the cap (64 x
 * pct, an earlier version) bought shorter holds of the GPU at the cost of throughput —
 * small batches run each crop slower — while the idle time alone already sets the
 * share. So a run is as efficient capped as uncapped.
 */
export function paceRestMs(runMs, maxPct) {
    const p = capPct(maxPct);
    if (p >= 100 || !(runMs > 0)) return 0;
    return runMs * (100 / p - 1);
}

/*
 * The rests' timer. A page that is hidden — its tab in the background, or its window
 * covered by another app's, which is exactly when the user is doing something else —
 * has its timers throttled by the browser: a rest of a few milliseconds fires after
 * ~1 s. Measured on an M5 MacBook Pro (Chrome 154) with LUCID's window behind the
 * Claude app's: the 80% GPU cap ran the check at 26 crops/s instead of 124, the GPU
 * busy 23% of the time, because every few-ms rest had become a second. A worker's
 * timers are not throttled, and a message from it reaches a hidden page at once, so
 * the rests are timed there. Without workers it falls back to setTimeout.
 */
let _restWorker = null, _restNext = 0;
const _restWaiting = new Map();
function restWorker() {
    if (_restWorker !== null) return _restWorker;
    _restWorker = false;
    // a page only (Node tests stub Worker with a crop-worker fake): elsewhere nothing throttles setTimeout
    if (typeof document === 'undefined' || typeof Worker !== 'function' || typeof Blob !== 'function' || typeof URL === 'undefined' || !URL.createObjectURL) return false;
    try {
        const src = 'onmessage=function(e){var d=e.data;setTimeout(function(){postMessage(d.id)},d.ms)};';
        const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
        w.onmessage = function (e) { const fn = _restWaiting.get(e.data); if (fn) { _restWaiting.delete(e.data); fn(); } };
        w.onerror = function () { _restWorker = false; _restWaiting.forEach(function (fn) { setTimeout(fn, 0); }); _restWaiting.clear(); };
        _restWorker = w;
    } catch (e) { _restWorker = false; }
    return _restWorker;
}

/** Call `fn` after `ms`, on a clock a hidden page does not throttle (see above). Returns a cancel function. */
export function restTimer(ms, fn) {
    const w = restWorker();
    if (!w) { const t = setTimeout(fn, ms); return function () { clearTimeout(t); }; }
    const id = ++_restNext;
    _restWaiting.set(id, fn);
    w.postMessage({ id: id, ms: ms });
    return function () { _restWaiting.delete(id); };
}

/**
 * Crops a CPU model worker takes per run while the CPU is capped (the batch is this x
 * the workers): one worker embeds ~2.4 crops/s, so ~2 s of work between idles. Uncapped,
 * the CPU path batches like the GPU (EMBED_MAX_BATCH): ~7 s a run on 4 workers.
 */
export const CPU_CAP_CROPS_PER_WORKER = 4;

/**
 * The model queue. Runs are serialised, but each takes EVERY crop queued up
 * meanwhile, up to `maxBatch`: the first frame runs alone, and while it runs the
 * next frames' crops accumulate into a bigger batch. While paced (`maxPct` < 100) a
 * frame with more crops than `maxBatch` is split across runs; uncapped it runs alone
 * as one batch, as it always did. After each run the queue rests for
 * `paceRestMs(run, maxPct)` before starting the next — the GPU cap, or the CPU cap on the
 * CPU path (whose workers run each batch together); 100 never rests.
 * `embed(data, n)` -> Promise<Float32Array[]> runs the model on `n` crops of `sz` floats.
 * Each frame's vectors carry the batch's `tag` (the model that made them) when `embed`'s result has one.
 * `tm` (the run's timing) gets `queueMs`, `batches`, `maxBatch` and `restMs` added to.
 * `endRest()` ends a rest in progress at once (queued work then runs or fails at once).
 * @returns {{enqueue: function(Float32Array[]): Promise<Float32Array[]>, endRest: function()}}
 */
export function createModelQueue(embed, sz, tm, limits) {
    const maxBatch = Math.max(1, Math.floor((limits && limits.maxBatch) || EMBED_MAX_BATCH));
    const maxPct = capPct(limits && limits.maxPct);
    const queue = [];
    let running = false, restCancel = null, restResume = null;
    const pump = function () {
        if (running || !queue.length) return;
        const take = [];
        let n = 0;
        while (queue.length && (n === 0 || n + queue[0].tensors.length <= maxBatch)) { const q = queue.shift(); take.push(q); n += q.tensors.length; }
        running = true;
        const now = performance.now();
        take.forEach(function (q) { tm.queueMs += now - q.at; });
        const data = new Float32Array(n * sz);
        let at = 0;
        take.forEach(function (q) { q.tensors.forEach(function (t) { data.set(t, at); at += sz; }); });
        tm.batches++; tm.maxBatch = Math.max(tm.maxBatch, n);
        const runFrom = performance.now();
        embed(data, n).then(function (vecs) {
            let k = 0;
            take.forEach(function (q) {
                const part = vecs.slice(k, k + q.tensors.length);
                if (vecs.tag !== undefined) part.tag = vecs.tag;   // the model that made them (the cache keys on it)
                q.resolve(part); k += q.tensors.length;
            });
        }, function (err) {
            take.forEach(function (q) { q.reject(err); });
        }).then(function () {
            const rest = paceRestMs(performance.now() - runFrom, maxPct);
            if (!(rest > 0)) { running = false; pump(); return; }
            const restFrom = performance.now();
            restResume = function () {
                if (restCancel) restCancel(); restCancel = null; restResume = null;
                tm.restMs += performance.now() - restFrom;
                running = false; pump();
            };
            restCancel = restTimer(rest, restResume);
        });
    };
    const enqueueOne = function (tensors) {
        return new Promise(function (resolve, reject) { queue.push({ tensors: tensors, resolve: resolve, reject: reject, at: performance.now() }); pump(); });
    };
    return {
        enqueue: function (tensors) {
            if (tensors.length <= maxBatch || maxPct >= 100) return enqueueOne(tensors);
            const parts = [];
            for (let i = 0; i < tensors.length; i += maxBatch) parts.push(enqueueOne(tensors.slice(i, i + maxBatch)));
            return Promise.all(parts).then(function (rs) {
                const out = [].concat.apply([], rs);
                // one tag only if every part agrees: a split across the WebNN trial's switch has none
                if (rs.every(function (r) { return r.tag === rs[0].tag; })) out.tag = rs[0].tag;
                return out;
            });
        },
        endRest: function () { if (restResume) restResume(); },
    };
}

/**
 * A run's timing as numbers a person can act on. `gpuBusyPct` is the share of the
 * run's wall time spent inside model runs + readback: near 100% means the GPU is
 * the limit; well below means it waits on decode / crop / the main thread (then
 * see `decodeMsPerFrame` and `cropMsPerFrame`, which overlap across in-flight
 * frames, and `queueMsPerFrame`, the wait for a model slot — high when GPU-bound).
 */
export function summarizeEmbedTiming(tm, backend, dtype) {
    const wall = Math.max(1, tm.t1 - tm.t0), busy = tm.runMs + tm.readMs, per = function (x, d) { return d ? x / d : 0; };
    return {
        backend: backend || 'webgpu', dtype: dtype || null, frames: tm.frames, crops: tm.crops, seconds: wall / 1000,
        cropsPerS: per(tm.crops, wall / 1000), batches: tm.batches, avgBatch: per(tm.crops, tm.batches), maxBatch: tm.maxBatch,
        // submitMs: the model call (upload + queueing — it returns before the GPU finishes); gpuWaitMs: waiting
        // for the results + the CLS copy, which is where the GPU's compute time shows up
        gpuBusyPct: 100 * Math.min(1, busy / wall), modelMsPerCrop: per(busy, tm.crops), submitMs: tm.runMs, gpuWaitMs: tm.readMs,
        decodeMsPerFrame: per(tm.decodeMs, tm.frames), cropMsPerFrame: per(tm.cropMs, tm.frames), queueMsPerFrame: per(tm.queueMs, tm.frames),
        // reused from an earlier run (pose/embedding-cache.js): crops, and frames with nothing left to decode
        cachedCrops: tm.cachedCrops || 0, cachedFrames: tm.cachedFrames || 0, cacheLookupMs: tm.cacheLookupMs || 0,
        // frames no other frame is predicted from, left undecoded (unreferencedSkipper)
        skippedFrames: tm.skipped || 0,
    };
}

/** How far back the progress dialog's GPU load — and its CPU load — looks (ms): ui/load-graph.js LOAD_WINDOW_MS.
 *  The GPU load is THIS check's share of the GPU's time (the run summary's `gpuBusyPct`, but recent rather than
 *  whole-run), fed to createLoadMeter from `busyMs()`: no browser API reports a GPU's total utilisation. */
export const GPU_LOAD_WINDOW_MS = LOAD_WINDOW_MS;

/**
 * The progress dialog's device line, from the embedder's `device()` and the
 * current load (null: not measured yet): `{text, warn, title, metered, load}`.
 * "GPU: Apple metal-3 (WebGPU, fp16) · load 87%". Without a GPU it says so in
 * the warning colour — the CPU workers, or a software adapter if WebGPU was forced
 * onto one — with no load; WebNN, whose device the browser picks, is not claimed
 * to be a GPU. `metered`: the line carries a load (once measured), so it has a
 * series in the load graph; `load` is the load it shows, null when none.
 */
export function formatEmbedDevice(d, load) {
    if (!d) return { text: '', warn: false, title: '', metered: false, load: null };
    if (d.backend === 'cpu') {
        return { text: 'No GPU: running on the CPU (' + d.workers + ' worker' + (d.workers === 1 ? '' : 's') + ') — slow', warn: true,
                 title: (d.why ? d.why.charAt(0).toUpperCase() + d.why.slice(1) + ', so the' : 'The') +
                        ' image model runs on the CPU instead — the same model, much slower.', metered: false, load: null };
    }
    const shown = load == null ? null : load;
    const pct = function (label) { return shown == null ? '' : ' · ' + label + ' ' + Math.round(shown) + '%'; };
    const title = shown == null ? '' : 'The share of the last ' + Math.round(GPU_LOAD_WINDOW_MS / 1000) +
        ' s spent running the image model for this check. Browsers do not report the GPU\'s total load, so other apps are not included.';
    if (d.backend === 'webnn') return { text: 'WebNN, fp16 (the browser picks the GPU or the CPU)' + pct('model busy'), warn: false, title: title, metered: true, load: shown };
    if (d.fallback) return { text: 'No GPU: WebGPU is running on the CPU (software adapter) — very slow', warn: true, title: '', metered: false, load: null };
    const how = 'WebGPU' + (d.dtype ? ', ' + d.dtype : '') + (d.comparing ? '; comparing with WebNN' : '');
    return { text: 'GPU: ' + (d.adapter ? d.adapter + ' (' + how + ')' : how) + pct('load'), warn: false, title: title, metered: true, load: shown };
}

/**
 * The progress dialog's CPU line, above the device line: `{text, title, load}`
 * (formatCpuLoad, ui/load-graph.js). "CPU: 12 cores · load 7%" — `load` (null: not
 * measured yet) is the share of ALL the cores this check kept computing over the
 * last GPU_LOAD_WINDOW_MS: its threads' compute time (`cpuBusyMs()`, plus the
 * dialog's own timing of the fit) / cores through createLoadMeter, so one saturated
 * thread on 12 cores reads 8%. Video decoding and waits for the GPU are not in it,
 * and the tooltip says so. `pressure` (optional, createPressureWatch's state) adds
 * the whole machine's CPU pressure: "· fair".
 */
export function formatEmbedCpu(cores, load, pressure) {
    return formatCpuLoad(cores, load, 'this check: cropping, the image model when it runs on the CPU, and fitting (not video decoding)', pressure);
}

/**
 * How the samples were decoded, per camera: `cameras` decoded at keyframes (of
 * `of` streamed), `snappedPct` of their samples moved, and the median keyframe
 * gap in frames (the slowest camera's) — what to fix when it is 0 of N.
 */
export function summarizeKeyframePlans(plans) {
    const used = plans.filter(function (p) { return p && p.streamed; });
    const on = used.filter(function (p) { return p.snapped > 0; });
    const tot = on.reduce(function (a, p) { return a + p.decode.length; }, 0), moved = on.reduce(function (a, p) { return a + p.snapped; }, 0);
    const gaps = used.map(function (p) { return p.keyframeGap; }).filter(isFinite);
    return { cameras: on.length, of: used.length, snappedPct: tot ? 100 * moved / tot : 0,
             keyframeGap: gaps.length ? Math.max.apply(null, gaps) : null, spacing: used.length ? used[0].spacing : null };
}

/** One line for the dialog / console: "155 crops/s over 15 s · GPU busy 98% (41 batches of ~55, 6.3 ms/crop) · per frame: decode 37 ms, crop 146 ms, queue 199 ms · WebGPU fp16". */
export function formatEmbedTiming(t) {
    if (!t) return '';
    if (!t.crops) return t.cachedCrops ? 'all ' + t.cachedCrops.toLocaleString('en-US') + ' crops from the cache (' + t.seconds.toFixed(1) + ' s)' : '';
    const cpu = t.backend === 'cpu';
    return Math.round(t.cropsPerS) + ' crops/s over ' + t.seconds.toFixed(0) + ' s · ' + (cpu ? 'model busy ' : 'GPU busy ') + Math.round(t.gpuBusyPct) + '% (' +
        t.batches + ' batches of ~' + Math.round(t.avgBatch) + ', ' + t.modelMsPerCrop.toFixed(1) + ' ms/crop) · per frame: decode ' +
        Math.round(t.decodeMsPerFrame) + ' ms, crop ' + Math.round(t.cropMsPerFrame) + ' ms, queue ' + Math.round(t.queueMsPerFrame) + ' ms' +
        ' · ' + (cpu ? 'CPU (' + t.workers + ' workers)' : t.backend === 'webnn' ? 'WebNN' : 'WebGPU') + (t.dtype ? ' ' + t.dtype : '') +
        (t.maxGpuPct != null && t.maxGpuPct < 100 ? ' · GPU time capped at ' + Math.round(t.maxGpuPct) + '% (' + Math.round(t.restS || 0) + ' s idle)' : '') +
        (t.maxCpuPct != null && t.maxCpuPct < 100 ? ' · CPU time capped at ' + Math.round(t.maxCpuPct) + '%' : '') +
        formatKeyframes(t.keyframes) + formatSkipped(t) + formatCached(t);
}

function formatSkipped(t) {
    return t.skippedFrames ? ' · ' + t.skippedFrames.toLocaleString('en-US') + ' unreferenced frames not decoded' : '';
}

function formatCached(t) {
    if (!t.cachedCrops) return '';
    const all = t.cachedCrops + t.crops;
    return ' · ' + t.cachedCrops.toLocaleString('en-US') + ' of ' + all.toLocaleString('en-US') + ' crops (' + Math.round(100 * t.cachedCrops / all) +
        '%) from the cache, ' + t.cachedFrames.toLocaleString('en-US') + ' frames not decoded';
}

function formatKeyframes(k) {
    if (!k || !k.of) return '';
    if (k.cameras) return ' · decoded at keyframes in ' + k.cameras + '/' + k.of + ' cameras (' + Math.round(k.snappedPct) + '% of samples)';
    return ' · every frame decoded' + (k.keyframeGap != null ? ' (keyframe every ' + Math.round(k.keyframeGap).toLocaleString('en-US') + ' frames; a keyframe every 0.5 s — ' +
        Math.floor(KEYFRAME_GAP_TOLERANCE * k.spacing).toLocaleString('en-US') + ' frames or fewer — would decode only the samples)' : '');
}

/**
 * A pool of crop workers (ui/image-crop-worker.js), or null to crop inline:
 * no Worker support, or `window.LUCID_CROP_WORKERS` = 0. Size: one per core but
 * one, at most 8 (one camera view per job, and a frame has at most a few views
 * per animal). `run(image, crops)` transfers the image (the worker closes it) and
 * resolves to one input tensor per crop; a failed worker rejects its job and
 * the pool stops taking new ones (`broken`), so the caller falls back inline.
 * The pool hands out the read token: one worker at a time cuts crops from a frame
 * (two at once sometimes got another picture's pixels — see ui/image-crop-worker.js);
 * turning crops into model inputs stays parallel.
 * Uncapped (`maxCpuPct` 100, the default) each job goes at once to the least-loaded
 * worker, which queues it. Under the CPU cap the pool keeps the queue instead: a
 * worker takes one job at a time and, after it, idles `paceRestMs(job, maxCpuPct)`
 * before the next; a failed worker's job is rejected and the others finish the queue.
 * `clock` (createBusyClock, optional) gets each job's compute as its worker timed it (`cpuMs`: cutting
 * and writing the inputs), for the CPU load — not the time the job held a worker, which includes its
 * wait in the worker's queue and for the read token (the token makes the pool's workers wait on each
 * other: 8 workers holding jobs read as 8 busy cores while one of them cut crops).
 */
export function createCropPool(clock, maxCpuPct) {
    const forced = typeof window !== 'undefined' ? window.LUCID_CROP_WORKERS : undefined;
    const hc = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 1;
    const n = forced != null ? Math.max(0, forced | 0) : Math.max(0, Math.min(hc - 1, 8));
    if (n < 1 || typeof Worker !== 'function') return null;
    const pct = capPct(maxCpuPct), capped = pct < 100;
    const workers = [], pending = new Map(), queue = [];   // queue: capped only
    let nextId = 1, closed = false;
    // the read token (see ui/image-crop-worker.js): one worker at a time cuts crops from a frame
    let holder = null;
    const wanting = [];
    const grantNext = function () {
        while (!holder && wanting.length) {
            const w = wanting.shift();
            if (w.dead) continue;
            holder = w; w.worker.postMessage({ grant: true });
        }
    };
    const post = function (w, job) {
        const id = nextId++;
        w.load++; w.from = performance.now();
        pending.set(id, { resolve: job.resolve, reject: job.reject, w: w });
        w.worker.postMessage({ id: id, image: job.image, crops: job.crops, input: INPUT }, [job.image]);
    };
    // capped: hand queued jobs to the workers that are neither working, idling nor dead
    const dispatch = function () {
        if (closed) return;
        workers.forEach(function (w) {
            if (w.load || w.idle || w.dead || !queue.length) return;
            post(w, queue.shift());
        });
        if (queue.length && workers.every(function (w) { return w.dead; })) {
            queue.splice(0).forEach(function (j) { if (j.image && j.image.close) j.image.close(); j.reject(new Error('no crop worker is running')); });
        }
    };
    const pool = {
        broken: false,
        run: function (image, crops) {
            if (closed) return Promise.reject(new Error('crop pool closed'));
            return new Promise(function (resolve, reject) {
                const job = { image: image, crops: crops, resolve: resolve, reject: reject };
                if (!capped) post(workers.reduce(function (a, b) { return b.load < a.load ? b : a; }), job);
                else { queue.push(job); dispatch(); }
            });
        },
        terminate: function () {
            closed = true;
            const err = new Error('crop pool closed');
            workers.forEach(function (w) {
                if (w.idle) w.idle(); w.idle = null;
                w.worker.terminate();
            });
            pending.forEach(function (p) { p.reject(err); });
            pending.clear();
            queue.splice(0).forEach(function (j) { if (j.image && j.image.close) j.image.close(); j.reject(err); });
        },
    };
    const fail = function (w, msg) {
        pool.broken = true;
        w.dead = true;
        if (holder === w) { holder = null; grantNext(); }
        pending.forEach(function (p, id) { if (p.w === w) { pending.delete(id); p.reject(new Error(msg)); } });
        dispatch();
    };
    try {
        for (let i = 0; i < n; i++) {
            const w = { worker: new Worker(new URL('./image-crop-worker.js?v=6d4a25536558', import.meta.url), { type: 'module' }),
                        load: 0, idle: null, dead: false, from: 0 };
            w.worker.onmessage = function (e) {
                if (e.data.want) { wanting.push(w); grantNext(); return; }
                if (e.data.release) { if (holder === w) holder = null; grantNext(); return; }
                const p = pending.get(e.data.id); if (!p) return;
                pending.delete(e.data.id); w.load--;
                if (clock) clock.add(e.data.cpuMs);
                if (e.data.error) p.reject(new Error(e.data.error)); else p.resolve(e.data.tensors);
                if (!capped) return;
                const rest = paceRestMs(performance.now() - w.from, pct);
                if (rest > 0 && !closed) w.idle = restTimer(rest, function () { w.idle = null; dispatch(); });
                dispatch();
            };
            w.worker.onerror = function (e) { e.preventDefault(); fail(w, 'crop worker failed: ' + (e.message || 'error')); };
            workers.push(w);
        }
    } catch (e) {
        workers.forEach(function (w) { w.worker.terminate(); });
        return null;
    }
    return pool;
}

// ---- The embedding cache, shared by every session (one LRU bound for all of them), each session's
// entries under its own key prefix. Entries die with their session (`embeddingCacheScope` drops the
// sessions no longer open), when its videos change, and by LRU when the cache is full.
const _embedCache = new EmbeddingCache();
const _filledScopes = new Set();               // key prefixes (session + model) that have had entries stored
const _sessionUid = new WeakMap(), _objectUid = new WeakMap();
const _sessionVideos = new Map();              // session uid -> the video signature its entries were cut from
let _nextUid = 1;
function uidOf(map, o) {
    if (!map.has(o)) map.set(o, _nextUid++);
    return map.get(o);
}

/**
 * Which video a view shows, for the cache: its decoder's source File (or URL) —
 * the same File object is the same bytes — else the decoder object itself. A
 * new File (re-picked video, `switchSource`) or a new decoder is a new video.
 */
export function viewVideoId(view) {
    const d = view && view.decoder;
    if (!d) return 'none';
    const src = d.file || d._source || d.url || d;
    return typeof src === 'string' ? 'url:' + src : 'obj:' + uidOf(_objectUid, src);
}

/**
 * The key prefix of `session`'s cache entries under the videos `views` show
 * ('<uid>|'). Drops the entries of sessions that are no longer open (not in
 * state.sessions: closed or reloaded projects), and this session's entries when
 * its videos changed since they were stored.
 */
export function embeddingCacheScope(session, views) {
    const uid = uidOf(_sessionUid, session);
    const sig = views.map(function (v) { return (v.cameraName || v.name) + '=' + viewVideoId(v); }).join('\u0001');
    const open = new Set([uid]);
    (state.sessions || []).forEach(function (s) { if (s && typeof s === 'object') open.add(uidOf(_sessionUid, s)); });
    const drop = function (u) {
        const pre = u + '|';
        _embedCache.deleteWhere(function (k) { return k.startsWith(pre); });
        _samplePixels.forEach(function (v, k) { if (k.startsWith(pre)) _samplePixels.delete(k); });
        _filledScopes.forEach(function (sc) { if (sc.startsWith(pre)) _filledScopes.delete(sc); });
    };
    _sessionVideos.forEach(function (s, u) { if (!open.has(u)) { drop(u); _sessionVideos.delete(u); } });
    if (_sessionVideos.has(uid) && _sessionVideos.get(uid) !== sig) drop(uid);
    _sessionVideos.set(uid, sig);
    return uid + '|';
}

// ---- Sample crops for the progress dialog on cached runs: a frame answered from the cache cuts no crop,
// so the grey pixels of one crop per sample frame (SAMPLE_FRAMES_PER_RUN evenly spaced frames a run) are
// kept beside the vectors, under the same key, and shown when that frame comes from the cache again.
/** Frames per run whose sample crop's pixels are kept for a later cached run's dialog. */
export const SAMPLE_FRAMES_PER_RUN = 200;
/** Most sample crops kept, all sessions together (INPUT x INPUT grey bytes each: 37 KB at 192, so 9.4 MB). */
export const SAMPLE_PIXELS_MAX = 256;
const _samplePixels = new Map();               // full cache key -> Uint8Array(INPUT * INPUT), least recently used first

/** A model input's channel 0 as grey bytes (what `inputTensorToPixels` shows). */
export function tensorToGrey(tensor) {
    const n = INPUT * INPUT, m = MEAN[0], sd = STD[0], out = new Uint8Array(n);
    for (let i = 0; i < n; i++) { const v = Math.round((tensor[i] * sd + m) * 255); out[i] = v < 0 ? 0 : v > 255 ? 255 : v; }
    return out;
}

/** Grey bytes back to channel 0 of a model input — all `inputTensorToPixels` reads; it shows the same bytes. */
export function greyToTensor(grey) {
    const n = INPUT * INPUT, m = MEAN[0], sd = STD[0], out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = (grey[i] / 255 - m) / sd;
    return out;
}

function putSamplePixels(key, tensor) {
    _samplePixels.delete(key);
    _samplePixels.set(key, tensorToGrey(tensor));
    while (_samplePixels.size > SAMPLE_PIXELS_MAX) _samplePixels.delete(_samplePixels.keys().next().value);
}

/** Forget every cached embedding (tests, benchmarks; `window.__lucid` debugging). */
export function clearEmbeddingCache() {
    _embedCache.clear(); _filledScopes.clear(); _sessionVideos.clear(); _samplePixels.clear();
}

/** How full the embedding cache is: `{entries, bytes, maxEntries, samples}` (samples: sample crops kept for the dialog). */
export function embeddingCacheInfo() {
    return { entries: _embedCache.size, bytes: _embedCache.bytes, maxEntries: _embedCache.maxEntries, samples: _samplePixels.size };
}

/** Per item, its crops' `{camera, vector}` (+ `cached: true` for a cache hit) in view order — the order the
 *  model path has always returned them in, so a run that mixes hits and new crops returns the same lists. */
function assembleItems(nItems, entries, cams) {
    entries.sort(function (a, b) { return a.ii - b.ii || a.vi - b.vi; });
    const out = [];
    for (let i = 0; i < nItems; i++) out.push([]);
    entries.forEach(function (e) {
        out[e.ii].push(e.cached ? { camera: cams[e.vi], vector: e.vector, cached: true } : { camera: cams[e.vi], vector: e.vector });
    });
    return out;
}

/**
 * Build the provider `checkImageSwitches` needs over the active session's loaded
 * videos: `getEmbeddings(frame, items)`, plus `prepareFrames(frames)` /
 * `releaseFrames()` so the frames are STREAMED per camera (see streamingReader)
 * rather than sought one by one. Loads the model first. Model calls are queued,
 * so the check's one-ahead request decodes and crops the next frame while the
 * GPU embeds the current one.
 * `opts.webnn` (true) tries WebNN on the first WEBNN_TRIAL_FRAMES frames beside
 * WebGPU and keeps it only per chooseBackend; 'force' uses it untested (for
 * benchmarking). `backend()` reports the outcome.
 * `opts.device` ('auto', default: `pickImageDevice`) can force 'webgpu' or 'cpu'
 * (tests, benchmarking); `opts.cpuWorkers` overrides `cpuModelWorkerCount`.
 * `opts.maxViewsPerAnimal` (0 = all) embeds only each animal's N largest views
 * (see selectViews): the model, not decoding, is the bottleneck once frames are
 * streamed, so time scales with the number of crops.
 * `opts.cache` (default true; `window.LUCID_IMAGE_CACHE = 0` also turns it off)
 * reuses the embeddings of crops cut identically on an earlier run (see the
 * cache section below). `getEmbeddings` skips a view whose picture doesn't decode, and
 * rejects when a view's file can't be read any more (readPictures), which ends the
 * check as failed. `opts.model` (tests, benchmarks) replaces the model: an
 * async `(data, n) -> n vectors`, tagged 'test' in the cache.
 * @param {Session} session
 * @param {{onStatus?: function(string), maxViewsPerAnimal?: number, webnn?: boolean|'force',
 *          device?: 'auto'|'webgpu'|'cpu', cpuWorkers?: number, cache?: boolean, model?: function,
 *          maxGpuPct?: number, maxCpuPct?: number}} [opts]
 *   `maxGpuPct` / `maxCpuPct`: the compute caps (%, IMAGE_CAP_MIN..100; default 100 = uncapped) — the
 *   share of the GPU's / each CPU thread's time, see paceRestMs.
 * @returns {Promise<{getEmbeddings: function, prepareFrames: function, releaseFrames: function, backend: function,
 *          device: function, busyMs: function, cpuBusyMs: function, sampleCrops: function, views: string[]}>}
 */
export async function createImageEmbedder(session, opts) {
    opts = opts || {};
    if (opts.imageModel !== undefined) setActiveImageModel(opts.imageModel);
    const modelInfo = { key: _active.key, name: _active.name, input: INPUT, builtin: !!_active.builtin };
    // every cache tag starts with the model's key, so a vector is never served for another model: the built-in
    // model's names its pinned revision too (`builtin@8f8b666d951d`), so a re-pinned model is another model
    const modelKey = cacheModelKey(_active);
    const views = (state.views || []).filter(function (v) { return v && v.decoder && typeof v.decoder.getFrame === 'function'; });
    if (!views.length) throw cannotRun('needs the session\'s videos to be loaded');
    const sk = skeletonIndex((session.skeleton && session.skeleton.nodes) || []);
    if (sk.nose < 0 || sk.tti < 0) throw cannotRun('needs Nose and TTI nodes in the skeleton to align crops');
    // A hardware GPU through WebGPU, else the CPU workers (pickImageDevice)
    const testModel = typeof opts.model === 'function' ? opts.model : null;
    const where = testModel ? { kind: 'test', adapter: null, why: '' }
        : opts.device === 'cpu' ? { kind: 'cpu', adapter: null, why: 'the CPU was requested' }
        : opts.device === 'webgpu' ? { kind: 'webgpu' } : await pickImageDevice();
    let T = null, model = null, device = null, dtype = 'fp32', adapter = where.adapter, cpu = null, cpuWorkers = 0;
    // the CPU threads' compute time (cpuBusyMs): crop workers (each job's cutting and input writing, timed in the
    // worker), CPU model workers (while each has a run: pure WebAssembly compute), and crops cut on the main thread.
    // Never the time a thread waits for the decoder, the GPU or the crop pool's read token
    const cpuClock = createBusyClock();
    // the compute caps (paceRestMs): the user's share of the GPU's time and of the CPU's
    const maxGpuPct = capPct(opts.maxGpuPct), maxCpuPct = capPct(opts.maxCpuPct);
    if (where.kind === 'webgpu') ({ T, model, device, dtype, adapter } = await loadImageModel(opts.onStatus));
    else if (testModel) dtype = null;
    else {
        if (opts.onStatus) opts.onStatus('No GPU (' + where.why + ') — loading the image model to run on the CPU (' + activeModelMb('fp32') + (_active.builtin ? ' on first use, cached afterwards' : '') + ')…');
        const nav = typeof navigator !== 'undefined' ? navigator : {};
        cpu = await createCpuModelPool(opts.cpuWorkers > 0 ? Math.floor(opts.cpuWorkers) : cpuModelWorkerCount(nav.hardwareConcurrency, nav.deviceMemory),
                                       opts.onStatus, cpuClock);
        cpuWorkers = cpu.size;
    }
    // WebNN (opt-in, experimental): embed the first frames on both backends, then keep the faster consistent one
    let nnModel = null, trial = null, backend = testModel ? 'test' : cpu ? 'cpu' : 'webgpu';
    let note = cpu ? 'no GPU — ' + where.why + ': ran on the CPU, ' + cpuWorkers + ' worker' + (cpuWorkers === 1 ? '' : 's') : '';
    if (opts.webnn && !cpu && !testModel) {                           // WebNN is judged against WebGPU, so not without it
        if (!hasWebNN()) note = 'WebNN is not available in this browser (Chrome: enable chrome://flags/#web-machine-learning-neural-network) — used WebGPU';
        else {
            try {
                nnModel = await loadWebNNModel(opts.onStatus);
                if (opts.webnn === 'force') { backend = 'webnn'; note = 'WebNN forced (benchmarking; no comparison)'; }
                else { trial = { frames: 0, gpuMs: 0, nnMs: 0, crops: 0, cos: [] }; note = 'WebNN: comparing…'; }
            } catch (e) { note = 'WebNN could not run the model (' + String((e && e.message) || e).slice(0, 120) + ') — used WebGPU'; }
        }
    }
    const dropWebNN = function () { if (nnModel) { try { nnModel.dispose(); } catch (e) { /* ignore */ } } nnModel = null; };
    const SZ = 3 * INPUT * INPUT;
    // timing breakdown for this run (stats()): where the time goes, measured on the user's machine
    const tm = { frames: 0, crops: 0, batches: 0, t0: 0, t1: 0, decodeMs: 0, cropMs: 0, queueMs: 0, runMs: 0, readMs: 0, maxBatch: 0, busySince: 0,
                 restMs: 0, cachedCrops: 0, cachedFrames: 0, cacheLookupMs: 0, skipped: 0 };
    // which model produced a batch of vectors: the cache keeps each vector under its producer
    const tagged = function (vecs, tag) { vecs.tag = modelKey + ':' + tag; return vecs; };
    // busySince: when the model run in flight started (0: none) — busyMs() counts it while it runs
    const runWebGPU = async function (data, n) {
        const a = tm.busySince = performance.now();
        try {
            const res = await model({ pixel_values: new T.Tensor('float32', data, [n, 3, INPUT, INPUT]) });
            const b = performance.now();
            const out = await clsFromGpu(res, n, device);
            tm.runMs += b - a; tm.readMs += performance.now() - b;
            return tagged(out, 'webgpu/' + dtype);
        } finally { tm.busySince = 0; }
    };
    // `timed`: count it in the run's timing (not during the WebNN trial, where the WebGPU run is the timed one)
    const runWebNN = async function (data, n, timed) {
        const out = [], B = WEBNN_BATCH, t0 = performance.now();
        if (timed) tm.busySince = t0;
        try {
            for (let i = 0; i < n; i += B) {
                const m = Math.min(B, n - i), buf = new Float32Array(B * SZ);   // the last batch zero-padded
                buf.set(data.subarray(i * SZ, (i + m) * SZ));
                clsVectors(await nnModel({ pixel_values: new T.Tensor('float32', buf, [B, 3, INPUT, INPUT]) }), m).forEach(function (v) { out.push(v); });
            }
            if (timed) tm.runMs += performance.now() - t0;   // WebNN returns results on the CPU: run + readback in one
        } finally { if (timed) tm.busySince = 0; }
        return tagged(out, 'webnn/fp16');
    };
    const runCpu = async function (data, n) {
        const a = tm.busySince = performance.now();
        try {
            const out = await cpu.run(data, n);
            tm.runMs += performance.now() - a;           // the workers return results on the CPU: run + readback in one
            return tagged(out, 'cpu/fp32');
        } finally { tm.busySince = 0; }
    };
    const runTest = async function (data, n) {
        const a = tm.busySince = performance.now();
        try {
            const out = await testModel(data, n);
            tm.runMs += performance.now() - a;
            return tagged(out, 'test');
        } finally { tm.busySince = 0; }
    };
    const embed = async function (data, n) {
        if (testModel) return runTest(data, n);
        if (cpu) return runCpu(data, n);
        if (trial) {
            try {
                const t0 = performance.now(), a = await runWebGPU(data, n), t1 = performance.now(), b = await runWebNN(data, n), t2 = performance.now();
                if (trial.frames++ > 0) { trial.gpuMs += t1 - t0; trial.nnMs += t2 - t1; trial.crops += n; }   // first frame: warm-up
                a.forEach(function (v, i) { trial.cos.push(cosine(v, b[i])); });
                // full trial, or stop early once WebNN is clearly the slower one (2 timed frames at under half speed)
                if (trial.frames >= WEBNN_TRIAL_FRAMES || (trial.frames >= 3 && trial.nnMs > 2 * trial.gpuMs)) {
                    const d = chooseBackend(trial); backend = d.backend; note = d.note; trial = null;
                    if (backend !== 'webnn') dropWebNN();
                }
                return a;                                  // the calibrated backend's output during the trial
            } catch (e) {
                trial = null; dropWebNN(); backend = 'webgpu';
                note = 'WebNN failed while running (' + String((e && e.message) || e).slice(0, 120) + ') — used WebGPU';
                return runWebGPU(data, n);
            }
        }
        return backend === 'webnn' ? runWebNN(data, n, true) : runWebGPU(data, n);
    };
    const canvas = new OffscreenCanvas(CROP, CROP);
    let readers = null, pool;   // pool: undefined = not made yet, null = inline
    // per view: how its samples were decoded (keyframe sampling or streamed), for stats()
    let plans = [];
    const useKeyframes = opts.keyframes !== false &&
        !(typeof window !== 'undefined' && window.LUCID_IMAGE_KEYFRAMES === 0);
    const maxViews = opts.maxViewsPerAnimal > 0 ? Math.floor(opts.maxViewsPerAnimal) : 0;
    const cams = views.map(function (v) { return v.cameraName || v.name; });
    // per view, set by prepareFrames: frame -> the frame decoded for it (planKeyframeSamples; absent = itself),
    // and 's' (streamed) or 'g' (getFrame) — the two paths hand the crop a different kind of image
    let decodeOf = null, srcKind = null;
    const decodedAt = function (vi, frame) { const m = decodeOf && decodeOf[vi]; const d = m ? m.get(frame) : undefined; return d === undefined ? frame : d; };
    // ---- The cache (pose/embedding-cache.js). A crop's pixels depend on the video (the scope's signature),
    // the camera, the frame decoded and how, the animal's crop geometry and the hulls masked out of it
    // (cropKeyHash: their exact bits — of the masks, only those that reach the crop square, since a hull
    // drawn off the canvas changes no pixel); its vector also on the model, so each vector is stored under the
    // backend + dtype that produced it. prepareFrames looks every crop of the run up BEFORE decoding:
    // a frame whose crops are all cached is answered without decoding, cropping or the model, and is
    // left out of the streaming readers; a partly cached frame decodes and embeds only its missing views'
    // crops. The hits are copied out then, so nothing evicted mid-run can turn a planned hit into a miss.
    const cacheOn = opts.cache !== false && !(typeof window !== 'undefined' && window.LUCID_IMAGE_CACHE === 0);
    const cachePrefix = cacheOn ? embeddingCacheScope(session, views) : null;
    // the tag of the model that answers from now on; null while the WebNN trial may still switch it
    const modelTag = function () {
        return trial ? null : modelKey + ':' + (backend === 'webnn' ? 'webnn/fp16' : backend === 'cpu' ? 'cpu/fp32' : backend === 'test' ? 'test' : 'webgpu/' + dtype);
    };
    let cachedFrames = null, cachedCrops = null;   // frame -> its finished answer; key body -> vector (partly cached frames)
    // frame -> the crops prepareFrames planned there (planFrameCrops), so getEmbeddings cuts exactly the crops whose
    // cameras' readers decode that frame
    let plannedCrops = null;
    // sampleFrames: the frames whose sample crop's pixels are kept (SAMPLE_FRAMES_PER_RUN a run);
    // cachedSamples: frame -> the stored sample crop shown when that frame is answered from the cache
    let sampleFrames = null, cachedSamples = null, cachedSampleSeq = 0;
    /**
     * The crops to cut on one frame, view-major then item order (the order the model path has always
     * used): `{ii, vi, g, others, body}`, `body` being the cache key less its scope and model tag.
     * Every other croppable animal in the view is masked out, picked for this view or not (`others` is
     * what cutCrop gets — all of them; only the key leaves out the ones that cannot reach the crop).
     */
    const planFrameCrops = function (geo, items, at) {
        const want = items.map(function (it, ii) { return selectViews(geo.map(function (g) { return g[ii]; }), maxViews); });
        const crops = [];
        views.forEach(function (v, vi) {
            const gv = geo[vi];
            items.forEach(function (it, ii) {
                if (!want[ii].has(vi)) return;
                const others = gv.filter(function (g2, j) { return j !== ii && g2; }).map(function (g2) { return g2.hull; });
                crops.push({ ii: ii, vi: vi, g: gv[ii], others: others,
                             body: cachePrefix ? vi + '|' + at[vi] + '|' + (srcKind ? srcKind[vi] : 'g') + '|' + cropKeyHash(gv[ii], hullsReachingCrop(gv[ii], others, CROP)) : null });
            });
        });
        return crops;
    };
    // ---- Batching (createModelQueue): with the check keeping EMBED_IN_FLIGHT frames in flight, the GPU gets
    // the next batch as soon as it finishes one instead of waiting on one frame's decode + crop. The GPU cap
    // idles after each full batch; on the CPU path the CPU cap does, after batches of CPU_CAP_CROPS_PER_WORKER
    // crops a worker. Each frame's vectors come back tagged with the model that made them (`tag`), which
    // the cache stores them under.
    const modelQueue = createModelQueue(embed, SZ, tm, cpu
        ? { maxBatch: maxCpuPct < 100 ? Math.min(EMBED_MAX_BATCH, CPU_CAP_CROPS_PER_WORKER * cpuWorkers) : EMBED_MAX_BATCH, maxPct: maxCpuPct }
        : { maxBatch: EMBED_MAX_BATCH, maxPct: maxGpuPct });
    const enqueue = modelQueue.enqueue;
    // A view's keyframes (null: off or unknown). opts.keyframes may be a function (decoder -> keyframe indices):
    // a test / benchmark hook
    const viewKeyframes = function (v) {
        return !useKeyframes ? Promise.resolve(null)
            : typeof opts.keyframes === 'function' ? Promise.resolve(opts.keyframes(v.decoder)) : keyframeIndices(v.decoder);
    };
    // Per view, the frame each of `frames` decodes (planKeyframeSamples), planned over EVERY image sample
    // (`gridFrames`), asked for or not, cached or not, so a sample decodes the frame it would in a run that
    // embeds them all: the same crop, the same cache key.
    const planDecode = function (frames, gridFrames) {
        const tracked = function (f) { return !!(session.instanceGroups && session.instanceGroups.has(f)); };
        const grid = Array.isArray(gridFrames) && gridFrames.length >= frames.length ? gridFrames : frames;
        const gridIndex = new Map(grid.map(function (f, i) { return [f, i]; }));
        return Promise.all(views.map(async function (v) {
            const kf = await viewKeyframes(v);
            const p = planKeyframeSamples(grid, kf, tracked);
            if (grid === frames) return p;
            const decode = frames.map(function (f) { const i = gridIndex.get(f); return i == null ? f : p.decode[i]; });
            return Object.assign({}, p, { decode: decode, snapped: decode.filter(function (d, i) { return d !== frames[i]; }).length });
        }));
    };
    const getEmbeddings = async function (frame, items) {
        const tStart = performance.now();
        if (!tm.t0) tm.t0 = tStart;
        const done = cachedFrames && cachedFrames.get(frame);
        if (done) {                              // every crop cached (prepareFrames): nothing to decode, cut or embed
            cachedFrames.delete(frame);
            const smp = cachedSamples && cachedSamples.get(frame);
            if (smp) {                           // the dialog's sample crop: the pixels kept when this crop was cut
                cachedSamples.delete(frame);
                const who = items[smp.ii];
                samples.push({ tensor: greyToTensor(smp.grey), frame: frame, camera: cams[smp.vi],
                               identityId: who && who.group ? who.group.identityId : null, points: smp.points, cached: true });
                if (samples.length > SAMPLE_CROPS) samples.shift();
            }
            tm.frames++; tm.cachedFrames++;
            done.forEach(function (l) { tm.cachedCrops += l.length; });
            tm.t1 = performance.now();
            return done;
        }
        // crop geometry comes from the 2D keypoints alone, so the crops to cut are known before decoding
        let crops = plannedCrops && plannedCrops.get(frame);
        if (crops) plannedCrops.delete(frame);
        else {
            const at = views.map(function (v, vi) { return decodedAt(vi, frame); });
            crops = planFrameCrops(frameCropGeometry(session, frame, items, cams, at, sk), items, at);
        }
        const hits = [], byView = new Map();     // byView: vi -> the crops still to cut there
        crops.forEach(function (c) {
            const v = cachedCrops && c.body !== null ? cachedCrops.get(c.body) : undefined;
            if (v) { cachedCrops.delete(c.body); hits.push({ ii: c.ii, vi: c.vi, vector: v, cached: true }); return; }
            if (!byView.has(c.vi)) byView.set(c.vi, []);
            byView.get(c.vi).push(c);
        });
        // fetch only the cameras with a crop to cut (a streamed reader steps past a frame nobody asks for). Rejects, and
        // so ends the check, when one of their files can't be read any more
        const images = await readPictures(views, readers, frame, function (vi) { return byView.has(vi); });
        const tFrames = performance.now();
        tm.decodeMs += tFrames - tStart;
        // per view: the crops to cut there
        const jobs = [];
        views.forEach(function (v, vi) {
            if (!images[vi]) return;
            const list = byView.get(vi);
            jobs.push({ vi: vi, list: list, crops: list.map(function (c) { return { g: c.g, others: c.others }; }) });
        });
        const inline = function (job) {
            cpuClock.begin('main');
            try {
                return job.crops.map(function (c) {
                    const t = new Float32Array(SZ);
                    writeInputTensor(cutCrop(images[job.vi].img, c.g, c.others, canvas), t, 0);
                    return t;
                });
            } finally { cpuClock.end('main'); }
        };
        let tensors;
        try {
            if (jobs.length && !pool && pool !== null) pool = createCropPool(cpuClock, maxCpuPct);
            tensors = await Promise.all(jobs.map(async function (job) {
                if (!pool || pool.broken) return inline(job);
                const im = images[job.vi];
                // hand the worker a frame it may close: ours as is; a cached VideoFrame as a clone (same
                // pixels — an ImageBitmap of a VideoFrame is colour-converted differently); else a copy
                const send = im.owned ? im.img
                    : (typeof VideoFrame !== 'undefined' && im.img instanceof VideoFrame) ? im.img.clone()
                    : await createImageBitmap(im.img);
                if (im.owned) im.img = null;              // transferred: the worker closes it
                return pool.run(send, job.crops).catch(function (e) {
                    console.warn('[image-embedder] crop worker failed, skipping one view of frame ' + frame + ':', e.message);
                    return [];
                });
            }));
        } finally {
            images.forEach(function (im) { if (im && im.owned && im.img && im.img.close) im.img.close(); });
        }
        tm.cropMs += performance.now() - tFrames;
        return finishFrame(frame, items, { jobs: jobs, tensors: tensors, hits: hits });
    };
    // The crops the progress dialog cycles through (sampleCrops): one per frame, rotating through the
    // frame's animals and cameras, the last SAMPLE_CROPS kept. Only references — the tensors are on the
    // main thread anyway, before their batch goes to the model — and nothing is converted unless the
    // dialog asks. Several, not just the latest: on the CPU frames arrive in bursts (8 cut at once,
    // then ~6 s of model time), so a single latest crop would sit still between them.
    const samples = [];
    let sampleSeq = 0;
    // Queue the frame's new crops for the model, store their vectors, and hand back {camera, vector} per
    // item — the cache hits and the new vectors together, in view order.
    const finishFrame = async function (frame, items, cut) {
        const entries = cut.hits.slice();
        const owner = [];   // owner[i] = the planned crop (ii, vi, g, body) of the i-th tensor
        cut.jobs.forEach(function (job, j) {
            if (cut.tensors[j].length) job.list.forEach(function (c) { owner.push(c); });
        });
        tm.frames++;
        tm.cachedCrops += cut.hits.length;
        if (owner.length) {
            const flat = [];
            cut.tensors.forEach(function (ts) { ts.forEach(function (t) { flat.push(t); }); });
            const pick = sampleSeq++ % flat.length, who = items[owner[pick].ii];
            samples.push({ tensor: flat[pick], frame: frame, camera: cams[owner[pick].vi], identityId: who && who.group ? who.group.identityId : null,
                           points: cropPointsToInput(owner[pick].g) });
            if (samples.length > SAMPLE_CROPS) samples.shift();
            const vecs = await enqueue(flat);
            if (cachePrefix && vecs.tag && sampleFrames && sampleFrames.has(frame) && owner[pick].body !== null) {
                putSamplePixels(cachePrefix + vecs.tag + '|' + owner[pick].body, flat[pick]);
            }
            tm.crops += vecs.length;
            vecs.forEach(function (v, i) {
                const c = owner[i];
                entries.push({ ii: c.ii, vi: c.vi, vector: v });
                if (cachePrefix && c.body !== null && vecs.tag) {
                    _embedCache.put(cachePrefix + vecs.tag + '|' + c.body, v);
                    _filledScopes.add(cachePrefix + vecs.tag);
                }
            });
        }
        if (owner.length || cut.hits.length) tm.t1 = performance.now();
        return assembleItems(items.length, entries, cams);
    };
    return {
        getEmbeddings: getEmbeddings,
        /** How many frames the check should keep in flight (so batches can fill while the GPU works). */
        inFlight: EMBED_IN_FLIGHT,
        /** Where the time went in this run — see `summarizeEmbedTiming`. */
        // the precision that actually ran: WebGPU runs fp16 only where the GPU offers 'shader-f16'
        // (fp32 measured ~1.5x slower on an M2 Pro); the WebNN path always loads fp16
        stats: function () {
            const t = summarizeEmbedTiming(tm, backend, backend === 'webnn' ? 'fp16' : dtype);
            t.keyframes = summarizeKeyframePlans(plans);
            t.maxGpuPct = cpu ? null : maxGpuPct; t.restS = tm.restMs / 1000;
            t.maxCpuPct = maxCpuPct;
            if (cpu) t.workers = cpuWorkers;
            return t;
        },
        /** Called with every frame getEmbeddings will be asked for next (increasing) and, optionally, the items
         *  it will be asked for at each, and every image sample's frame (`gridFrames`, a superset): plans the
         *  decode, looks the round's crops up in the cache, and opens one streaming reader per camera over the
         *  frames that still need decoding there. The check calls it once per round (planImageSamples). */
        prepareFrames: async function (frames, itemsPerFrame, gridFrames) {
            if (readers) readers.forEach(function (r) { if (r) r.close(); });
            const round = await planDecode(frames, gridFrames);
            // stats() reports the whole run (like its timing): this round's plan added to the earlier rounds'
            const prev = plans;
            plans = round.map(function (p, vi) {
                const q = prev[vi];
                return Object.assign({}, p, { decode: q ? q.decode.concat(p.decode) : p.decode, snapped: (q ? q.snapped : 0) + p.snapped,
                                               decodedFrames: q ? q.decodedFrames : 0 });
            });
            decodeOf = round.map(function (p) { return new Map(frames.map(function (f, i) { return [f, p.decode[i]]; })); });
            srcKind = views.map(function (v, vi) { return canStream(v.decoder, round[vi].decode) ? 's' : 'g'; });
            cachedFrames = new Map(); cachedCrops = new Map(); cachedSamples = new Map();
            const sampleEvery = Math.max(1, Math.ceil(frames.length / SAMPLE_FRAMES_PER_RUN));
            sampleFrames = new Set(frames.filter(function (f, i) { return i % sampleEvery === 0; }));
            // per view: the indices (into frames) it has to decode — the frames where it has a crop to cut, less the
            // cached ones; null = all of them (no items given). A camera with no crop on a frame skips it, and a whole
            // keyframe gap when it has none there: streaming decodes every frame from the keyframe up to the last one asked
            let need = null;
            plannedCrops = null;
            const tag = modelTag();
            if (Array.isArray(itemsPerFrame) && itemsPerFrame.length === frames.length) {
                const lookup = !!(cachePrefix && tag && _filledScopes.has(cachePrefix + tag));
                const t0 = performance.now(), scope = lookup ? cachePrefix + tag + '|' : null;
                need = views.map(function () { return []; });
                plannedCrops = new Map();
                frames.forEach(function (f, i) {
                    const items = itemsPerFrame[i] || [];
                    const at = views.map(function (v, vi) { return round[vi].decode[i]; });
                    const crops = planFrameCrops(frameCropGeometry(session, f, items, cams, at, sk), items, at);
                    if (!lookup) {
                        plannedCrops.set(f, crops);
                        new Set(crops.map(function (c) { return c.vi; })).forEach(function (vi) { need[vi].push(i); });
                        return;
                    }
                    const hits = [], missing = new Set();
                    crops.forEach(function (c) {
                        const v = _embedCache.get(scope + c.body);
                        if (v) hits.push({ c: c, v: v }); else missing.add(c.vi);
                    });
                    if (!missing.size) {
                        cachedFrames.set(f, assembleItems(items.length, hits.map(function (h) { return { ii: h.c.ii, vi: h.c.vi, vector: h.v, cached: true }; }), cams));
                        if (sampleFrames.has(f) && hits.length) {     // its sample crop, rotating through animals and cameras
                            for (let k = 0, o = cachedSampleSeq++; k < hits.length; k++) {
                                const c = hits[(o + k) % hits.length].c, grey = _samplePixels.get(scope + c.body);
                                // the overlay from TODAY's keypoints (the tail is not in the key)
                                if (grey) { cachedSamples.set(f, { grey: grey, ii: c.ii, vi: c.vi, points: cropPointsToInput(c.g) }); break; }
                            }
                        }
                    } else {
                        plannedCrops.set(f, crops);
                        hits.forEach(function (h) { cachedCrops.set(h.c.body, h.v); });
                        missing.forEach(function (vi) { need[vi].push(i); });
                    }
                });
                if (lookup) tm.cacheLookupMs += performance.now() - t0;
            }
            const skippers = await Promise.all(views.map(function (v, vi) { return srcKind[vi] === 's' ? unreferencedSkipper(v.decoder) : null; }));
            readers = views.map(function (v, vi) {
                if (srcKind[vi] !== 's') return null;
                if (!need) return streamingReader(v.decoder, frames, round[vi].decode, skippers[vi], tm);
                if (!need[vi].length) return null;            // every crop of this view cached: nothing to decode
                return streamingReader(v.decoder, need[vi].map(function (i) { return frames[i]; }), need[vi].map(function (i) { return round[vi].decode[i]; }),
                                       skippers[vi], tm);
            });
            plans.forEach(function (p, vi) {                   // (stats() runs after releaseFrames)
                p.streamed = srcKind[vi] === 's';
                p.decodedFrames += need ? need[vi].length : frames.length;
            });
        },
        /** Per view, its keyframes' frame indices (increasing; null = unknown): where decoding is cheap. */
        keyframes: function () { return Promise.all(views.map(viewKeyframes)); },
        /** Per frame, per item: will getEmbeddings return a crop of it (a croppable view — from the keypoints of the
         *  frame each view decodes, so before decoding)? Lets the check plan in one round (planImageSamples). */
        croppable: async function (frames, itemsPerFrame, gridFrames) {
            const round = await planDecode(frames, gridFrames);
            return frames.map(function (f, i) {
                const items = itemsPerFrame[i] || [];
                const geo = frameCropGeometry(session, f, items, cams, views.map(function (v, vi) { return round[vi].decode[i]; }), sk);
                return items.map(function (it, ii) { return geo.some(function (g) { return !!g[ii]; }); });
            });
        },
        releaseFrames: function () {
            if (readers) readers.forEach(function (r) { if (r) r.close(); });
            readers = null; decodeOf = null; srcKind = null; cachedFrames = null; cachedCrops = null; plannedCrops = null; cachedSamples = null; sampleFrames = null;
            if (pool) pool.terminate();
            pool = undefined;
            if (trial) { const d = chooseBackend(trial); note = d.note.replace(/ — using WebNN/, ' — WebNN would have been used'); trial = null; }
            dropWebNN();
            if (cpu) cpu.terminate();                      // ~600 MB each: not kept between runs (reloading is ~1 s from cache)
            // a rest in progress ends now, so work queued behind it settles instead of waiting out the timer. LAST:
            // ended before the CPU workers are terminated, it would start a run on a worker terminate() then
            // kills — and the pool does not reject a job in flight, so that run would never settle
            modelQueue.endRest();
        },
        /** Which model backend embedded the crops, and why (for the dialog). */
        backend: function () { return { name: backend, note: note }; },
        /** The model this embedder runs: `{key, name, input, builtin}`. */
        imageModel: function () { return modelInfo; },
        /** What is running the model right now, for the progress dialog's device line (formatEmbedDevice). */
        device: function () {
            return { backend: backend, comparing: !!trial, dtype: backend === 'webnn' ? 'fp16' : dtype,
                     adapter: adapter ? adapter.name : '', fallback: !!(adapter && adapter.fallback),
                     workers: cpuWorkers, why: where.why || '' };
        },
        /** The latest sample crops, oldest first: `[{tensor, frame, camera, identityId, points, cached?}]`, at most SAMPLE_CROPS —
         *  see inputTensorToPixels; `points` are the keypoints in the crop (cropPointsToInput). A `cached` one is a
         *  frame answered from the cache: its `tensor` is channel 0 only, rebuilt from the pixels kept when it was cut. */
        sampleCrops: function () { return samples; },
        /** Milliseconds spent running the model so far, the run in flight included (feeds createLoadMeter). */
        busyMs: function () { return tm.runMs + tm.readMs + (tm.busySince ? performance.now() - tm.busySince : 0); },
        /** Milliseconds of CPU thread time spent computing so far, SUMMED over threads (so it can grow up to cores x
         *  as fast as the clock): crop workers (each job's cutting and input writing, added when the job comes back),
         *  CPU model workers (a run in flight included) and inline crops. Never a wait: a crop job queued in its
         *  worker or waiting for the read token, the video decoder, the GPU model. (A synchronous section still
         *  counts whole, so drawing a hardware-decoded frame includes its readback.) */
        cpuBusyMs: function () { return cpuClock.ms(); },
        views: views.map(function (v) { return v.cameraName || v.name; }),
    };
}
