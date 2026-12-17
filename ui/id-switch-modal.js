/**
 * ui/id-switch-modal.js — Tracks ▸ "Check ID Switches (Body Size)…" / "(Images)…",
 * and the same checks run automatically after Track All / Track Frame Range.
 *
 * Runs the size and/or image check (pose/id-switch-check.js) over the active
 * session's tracked identities, puts every flagged close encounter on the
 * seekbar as a possible-switch tick (amber = size, cyan = images), and lists
 * the CHANGE POINTS in the right panel's "ID Switches" tab as a checklist —
 * click a row to jump there, tick it once reviewed, "Next unreviewed" walks the
 * list. Results (and what was reviewed) are kept per session until the check
 * runs again or "Clear". A change point both checks found (same pair, same
 * contact) is shown once as "Both". Repeats (other encounters of a pair that is
 * still swapped) are counted and can be shown — only results restored from files
 * saved before 2026-10-11 have any.
 *
 * The size check only reads the tracker's 3D skeletons (seconds, no video) — on a
 * single-camera session, the one view's 2D poses instead (pose/single-camera-tracking.js
 * `singleCameraCheckSession`), and a fix swaps the two TRACKS there. The
 * image check decodes video and embeds crops on the GPU (ui/image-embedder.js) —
 * or, with no GPU, on the CPU, ~15x slower but still run: minutes to hours. It
 * needs the session's videos, and runs under its own cancellable progress dialog
 * (Cancel / Esc) that says which device is doing the work, how busy the check
 * keeps the CPU and the GPU, and graphs both over the last minute.
 *
 * Kept a leaf: `navigateToFrame` is registered by ui-wiring
 * (setIdSwitchNavigator), so this module never imports pose/initialization.js.
 *
 * Depends on: pose/id-switch-check.js, ui/image-embedder.js, ui/load-graph.js, ui/browser-hints.js, ui/app-state.js,
 * ui/loading-overlay.js, ui/settings.js (getTrackingThreshold),
 * import-export/save-load.js (setStatus).
 */

import { noteProgress } from './progress-delta.js';
import { state, getActiveSession } from './app-state.js';
import { setSeekbarSwitchMarkers } from './seekbar-markers.js';
import { showPanelTab } from './panel-rail.js';
import { setIdSwitchHighlight, updateIdSwitchHighlight, refreshIdSwitchHighlight, ID_SWITCH_SECTION_RGB } from './id-switch-highlight.js';
import { setStatus, markDirty } from '../import-export/save-load.js';
import { showLoading, hideLoading, yieldToPaint } from './loading-overlay.js';
import { getTrackingThreshold } from './settings.js';
import { checkSizeSwitches, checkImageSwitches, checkBrightnessSwitches } from '../pose/id-switch-check.js';
import { scoreSizeGridOffThread } from '../pose/size-check-pool.js';
import { singleCameraName, singleCameraCheckSession, swapSingleCameraIdentities, singleCameraFixSwapsTracks, singleCameraCheckOptions, pairEncounters } from '../pose/single-camera-tracking.js';
import { pairEncounters3d } from '../pose/multi-camera-review.js';
import { formatFrameNumber } from './frame-readout.js';
import { fitViewsOffThread } from '../pose/image-fit-pool.js';
import { createImageEmbedder, IMAGE_MODEL_MB, formatEmbedTiming, formatEmbedDevice, formatEmbedCpu,
         inputTensorToPixels, INPUT, setActiveImageModel } from './image-embedder.js';
import { resolveSessionImageModel, imageModelLineHtml, wireImageModelLine, wireTrainingPrompt } from './image-model-dialog.js';
import { prejudgeFor, prejudgeSettings, PREJUDGE_DEFAULTS, PREJUDGE_BUILTIN } from '../pose/image-prejudge.js';
import { createLoadMeter, createLoadGraph, setLoadLine, cpuCores, createPressureWatch } from './load-graph.js';
import { renderBraveFingerprintingHint } from './browser-hints.js';
import { createBrightnessSampler } from './brightness-sampler.js';
import { idSwitchRowKey as rowKey, idSwitchMarkers as markersOf, idSwitchOnsets as countOnsets,
         idSwitchEncounterCount as encounterCount, linkIdSwitchResults as tagAndLink,
         idSwitchFixPlan, idSwitchFixFor, idSwitchRenameForFix, ID_SWITCH_CUES, idSwitchIsSecondary,
         idSwitchPlaceOf, idSwitchPrevPlaceEnd, hasTrackedIdentities, idSwitchRows as listRows,
         recordIdSwitchResults } from './id-switch-review.js';

const CUE_LABEL = { size: 'body size', image: 'images', brightness: 'coat brightness', review: 'review list' };

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
}

function ordinal(n) {
    var s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/** Seconds of lead-in before an encounter starts: a row lands here so pressing play shows the whole interaction. */
export const ID_SWITCH_LEAD_IN_SECONDS = 1;

/**
 * The same on a single-camera session, where a row's window (its progress bar, the in-view highlight, and
 * where a Fix takes the current frame as its boundary) reaches 2 s either side of the close spell. One view
 * places the spell less exactly than 3D does: on the 35 proofread SLAP videos the labels flipped 1.5–2.5 s
 * outside a ±1 s window on 2 rows that do name the swapped pair, so the boundary could not be put there —
 * with ±2 s both Fixes undo their swap (rows that do: 7 -> 9 of 24 for images, 8 -> 10 of 30 for coat
 * brightness); ±3 s adds none.
 */
export const ID_SWITCH_SINGLE_CAMERA_LEAD_SECONDS = 2;

/** A session's row window, in seconds either side of the close spell. */
export function idSwitchLeadSeconds(session) {
    return singleCameraName(session) ? ID_SWITCH_SINGLE_CAMERA_LEAD_SECONDS : ID_SWITCH_LEAD_IN_SECONDS;
}

/** Where a row lands: `seconds` (default `ID_SWITCH_LEAD_IN_SECONDS`) before its close spell starts (its end frame if the start is unknown). */
export function idSwitchLeadInFrame(m, fps, seconds) {
    var start = m.startFrame != null && m.startFrame <= m.frame ? m.startFrame : m.frame;
    return Math.max(0, start - Math.round((seconds != null ? seconds : ID_SWITCH_LEAD_IN_SECONDS) * (fps > 0 ? fps : 30)));
}

/** "2:00.3" from a 0-based frame index at the app's frame rate (tenths of a second). */
function fmtTenths(frame) {
    var t = Math.floor(10 * frame / (state.fps || 30)) / 10;
    var m = Math.floor(t / 60), s = t - 60 * m;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
}

/** "12:34" from a 0-based frame index at the app's frame rate. */
function fmtTime(frame) {
    var sec = frame / (state.fps || 30);
    var m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
}

/** "45 s", "12 min", "2 h 5 min" (hours: the image check on the CPU). */
function fmtDuration(sec) {
    if (!isFinite(sec)) return '';
    if (sec < 90) return Math.max(1, Math.round(sec)) + ' s';
    var min = Math.round(sec / 60);
    return min < 90 ? min + ' min' : Math.floor(min / 60) + ' h ' + (min % 60) + ' min';
}

// The viewer's frame navigation, registered once by ui-wiring (setIdSwitchNavigator) so that a
// check started by a tracking pass (pose/tracker.js, which cannot import pose/initialization.js) still
// gets clickable rows.
var _navigate = null;

/** Register `navigateToFrame` for result rows (called once from ui/ui-wiring.js). */
export function setIdSwitchNavigator(fn) { _navigate = fn; }

// What the app repaints after a fix changed identities (overlays, 3D, info panel, timeline), registered
// once by ui-wiring for the same reason as the navigator: this module stays a leaf.
var _refresh = null;

/** Register the repaint run after a fix / undo changes identities (called once from ui/ui-wiring.js). */
export function setIdSwitchRefresher(fn) { _refresh = fn; }

// Reopens a session's last Track All summary (`reopenTrackSummary`), registered by
// ui/track-summary-modal.js — which imports this module, so this one stays a leaf.
var _openSummary = null;

/** Register what the tab's "Show Track All summary" button runs (called once from ui/track-summary-modal.js). */
export function setTrackSummaryOpener(fn) { _openSummary = fn; }

// True only while the Track All summary's check button clicks its menu item (`clickCheckFromSummary`):
// `runIdSwitchChecks` reads and clears it before its first await, so only the check that click starts sees it.
var _backToSummary = false;

/**
 * Click a check's menu item (`menuId`) for the Track All summary's "Check by …" buttons. The check runs
 * exactly as it does from the menu, but ends by reopening the summary with its result — and the next step
 * that follows from it — instead of opening the ID Switches tab; the box's "Review switches" goes there
 * when something was flagged.
 */
export function clickCheckFromSummary(menuId) {
    var item = typeof document !== 'undefined' && document.getElementById(menuId);
    if (!item) return;
    _backToSummary = true;
    try { item.click(); } finally { _backToSummary = false; }
}

/**
 * Above "Possible ID switches": a button that reopens the session's Track All summary
 * once its box was closed — the box offers the checks not run yet. Only after a Track All
 * in this page: the summary is not saved with the project.
 */
function trackSummaryHtml(session) {
    return session && session._trackSummary && _openSummary
        ? '<div class="info-section id-switch-track-summary"><button class="panel-btn" id="idSwitchTrackSummary" ' +
          'title="Reopen the box Track All showed when it finished">Show Track All summary</button></div>'
        : '';
}
function wireTrackSummary(host, session) {
    var b = host.querySelector('#idSwitchTrackSummary');
    if (b) b.addEventListener('click', function () { if (_openSummary) _openSummary(session); });
}

/**
 * The recording's frame rate, and whether it was measured from the video. The
 * checks convert their time settings (and weight their scores) with it, so a
 * wrong value shifts every score — without video the rate is whatever the fps box
 * holds (30 by default), which the dialog calls out.
 */
function recordingFps(session) {
    var fromVideo = (state.views || []).some(function (v) {
        return v && v.decoder && v.decoder.samples && v.decoder.samples.length > 0;
    });
    var fps = state.fps > 0 ? state.fps : (session && session.fps > 0 ? session.fps : 0);
    return { fps: fps, fromVideo: fromVideo };
}

// ---------------------------------------------------------------------------
// A small cancellable progress dialog for the (long) image check
// ---------------------------------------------------------------------------

/** How often the progress dialog's sample crop changes (ms). */
const CROP_PREVIEW_MS = 400;
/** The image check's progress line changes at most this often while it embeds. */
export const PROGRESS_TEXT_MS = 100;
/** While it embeds, the check waits for a paint only when the page has gone this long without one. */
export const PAINT_GAP_MS = 50;

function identityOf(session, id) {
    var ids = (session && session.identities) || [];
    for (var i = 0; i < ids.length; i++) if (ids[i] && ids[i].id === id) return ids[i];
    return null;
}

/**
 * The skeleton over the sample crop (224 px canvas, shown at 128 px): edges then
 * nodes in the identity's colour over a dark outline, so it reads on light and
 * dark fur alike. Missing keypoints (NaN) and their edges are skipped; the tail
 * runs off the crop, which is cut around the body.
 */
function drawCropSkeleton(ctx, pts, edges, color) {
    var ok = function (i) { return i >= 0 && 2 * i + 1 < pts.length && isFinite(pts[2 * i]) && isFinite(pts[2 * i + 1]); };
    ctx.save();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (var pass = 0; pass < 2; pass++) {
        ctx.strokeStyle = pass ? (color || '#9e9e9e') : 'rgba(0, 0, 0, 0.7)';
        ctx.lineWidth = pass ? 2.5 : 5;
        ctx.beginPath();
        edges.forEach(function (e) {
            if (!ok(e[0]) || !ok(e[1])) return;
            ctx.moveTo(pts[2 * e[0]], pts[2 * e[0] + 1]); ctx.lineTo(pts[2 * e[1]], pts[2 * e[1] + 1]);
        });
        ctx.stroke();
    }
    for (var i = 0; 2 * i + 1 < pts.length; i++) {
        if (!ok(i)) continue;
        ctx.beginPath(); ctx.arc(pts[2 * i], pts[2 * i + 1], 3.5, 0, 2 * Math.PI);
        ctx.fillStyle = color || '#9e9e9e'; ctx.fill();
        ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(0, 0, 0, 0.7)'; ctx.stroke();
    }
    ctx.restore();
}

function openProgressDialog(title) {
    var ctl = new AbortController();
    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay id-switch-progress-overlay';   // no grey backdrop (styles.css)
    overlay.innerHTML = '<div class="multi-frame-modal id-switch-progress"><h3>' + escapeHtml(title) + '</h3>' +
        '<div class="id-switch-progress-text">Starting…</div>' +
        // the same playhead line as the ID Switches rows' bars, standing proud of an inner track that clips the fill
        '<div class="id-switch-progress-bar"><div class="id-switch-progress-track"><div class="id-switch-progress-fill"></div></div>' +
        '<div class="id-switch-phead"></div></div>' +
        // the percentage, then the CPU and GPU lines with their load graph to the right — all beside a sample of
        // the crops being embedded (above Cancel)
        '<div class="id-switch-progress-row"><div class="id-switch-progress-info">' +
        '<div class="id-switch-progress-pct">0%</div>' +
        '<div class="id-switch-progress-hw"><div class="id-switch-progress-lines">' +
        '<div class="id-switch-progress-cpu load-line is-cpu" hidden></div><div class="id-switch-progress-gpu load-line is-gpu"></div></div>' +
        '<div class="id-switch-progress-graph"></div></div></div>' +
        '<figure class="id-switch-progress-crop"><canvas width="' + INPUT + '" height="' + INPUT + '" role="img" aria-label="Sample crop"></canvas>' +
        '<figcaption>First crop…</figcaption></figure></div>' +
        // Brave hiding the real core count (and adding noise to canvas reads): what to do (ui/browser-hints.js)
        '<div class="progress-hint" hidden></div>' +
        '<div class="modal-actions"><button id="idSwitchCancel">Cancel</button></div></div>';
    document.body.appendChild(overlay);
    var textEl = overlay.querySelector('.id-switch-progress-text'), fill = overlay.querySelector('.id-switch-progress-fill'),
        head = overlay.querySelector('.id-switch-phead'), pctEl = overlay.querySelector('.id-switch-progress-pct'),
        gpuEl = overlay.querySelector('.id-switch-progress-gpu'), cropEl = overlay.querySelector('.id-switch-progress-crop'),
        cpuEl = overlay.querySelector('.id-switch-progress-cpu'), graph = createLoadGraph(overlay.querySelector('.id-switch-progress-graph')),
        hintEl = overlay.querySelector('.progress-hint'),
        cropCanvas = cropEl.querySelector('canvas'), cropCaption = cropEl.querySelector('figcaption'), cropPixels = null;
    var cancel = function () { if (!ctl.signal.aborted) { ctl.abort(); textEl.textContent = 'Cancelling…'; } };
    var onKey = function (e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); } };
    overlay.querySelector('#idSwitchCancel').addEventListener('click', cancel);
    document.addEventListener('keydown', onKey);
    return {
        signal: ctl.signal,
        update: function (text, frac) {
            if (ctl.signal.aborted) return;
            if (text != null) textEl.textContent = text;
            if (frac != null) {
                var pct = Math.round(100 * Math.min(1, Math.max(0, frac))) + '%';
                fill.style.width = head.style.left = pct;
                noteProgress(fill, parseFloat(pct) / 100, { head: head });   // one glide for fill, playhead and lit stretch
                pctEl.textContent = pct;
            }
        },
        /**
         * The CPU line (`{text, title}` from formatEmbedCpu; null: none) and the device line under it (`{text,
         * warn, title, metered}` from formatEmbedDevice, ui/image-embedder.js). A line with a series in the
         * graph wears its colour as a legend key; the graph shows once either line has one.
         */
        hardware: function (c, d) {
            if (ctl.signal.aborted) return;
            cpuEl.hidden = !c;
            if (c) setLoadLine(cpuEl, c.text, c.title, true);
            setLoadLine(gpuEl, d.text, d.title, !!d.metered);
            gpuEl.classList.toggle('is-warn', !!d.warn);
            graph.show(!!c || !!d.metered);
        },
        /** In Brave with its fingerprinting protection on: the note on its random core count (`cores`, as reported). */
        braveHint: function (cores) { if (!ctl.signal.aborted) renderBraveFingerprintingHint(hintEl, cores); },
        /** One point of the load graph, in percent (null: not measured, or no such series). */
        sample: function (cpuLoad, gpuLoad) { if (!ctl.signal.aborted) graph.push(performance.now(), cpuLoad, gpuLoad); },
        /**
         * Show a model input (`inputTensorToPixels`) captioned `label`, with `skeleton` — `{points, edges,
         * color}`, points in input pixels (cropPointsToInput) — drawn over it; null hides the square.
         * The skeleton is on this canvas only: the model's input is untouched.
         */
        crop: function (tensor, label, skeleton) {
            if (ctl.signal.aborted) return;
            cropEl.hidden = !tensor;
            if (!tensor) return;
            var ctx = cropCanvas.getContext('2d'), side = Math.round(Math.sqrt(tensor.length / 3));   // the model's input side
            if (cropCanvas.width !== side) { cropCanvas.width = cropCanvas.height = side; cropPixels = null; }
            cropPixels = cropPixels || ctx.createImageData(side, side);
            inputTensorToPixels(tensor, cropPixels.data);
            ctx.putImageData(cropPixels, 0, 0);
            if (skeleton && skeleton.points) drawCropSkeleton(ctx, skeleton.points, skeleton.edges || [], skeleton.color);
            cropEl.classList.add('has-crop');
            cropCaption.textContent = label;
            cropCanvas.setAttribute('aria-label', 'Sample crop: ' + label);
        },
        close: function () { document.removeEventListener('keydown', onKey); overlay.remove(); },
    };
}

// ---------------------------------------------------------------------------
// Running the checks
// ---------------------------------------------------------------------------

async function runSize(session, rate) {
    // The overlay's plain form (spinner + message), not a counter: the check (~0.5 s on an 8-camera,
    // 108,000-frame project) has no progress worth counting — the counter used to print "0/1 frames (0%)",
    // frozen until the overlay closed.
    showLoading('Comparing each animal\'s body size before and after its contacts…', { title: 'Checking ID switches (body size)' });
    await yieldToPaint();
    try {
        // Sampling the session runs here (it reads the InstanceGroups), in slices of ~25 ms with the
        // page painting between them (`pauseSampling`); the scoring goes to a worker
        // (pose/size-check-pool.js). Without one it scores here, and `onProgress` lets the page paint
        // between the two halves.
        var paint = function () { return yieldToPaint(); };
        return await checkSizeSwitches(session, { fps: rate.fps, scoreGrid: scoreSizeGridOffThread,
            pauseSampling: paint, onProgress: paint });
    } finally { hideLoading(); }
}

async function runImage(session, rate, inject, reviewRows) {
    inject = inject || {};
    var threshold = getTrackingThreshold('imageChangeThreshold');
    var views = (state.views || []).filter(function (v) { return v && v.decoder; });
    if (!views.length && !inject.createEmbedder) return { ok: false, reason: 'needs the session\'s videos to be loaded' };
    // The session's image model (Session.imageModel; null = the built-in one): a package must be loaded on
    // this page, or reloadable from its URL. Its own threshold replaces the Wizard's, which is calibrated
    // for the built-in model.
    var pkg = null;
    try { pkg = inject.imageModel !== undefined ? inject.imageModel : await resolveSessionImageModel(session); }
    catch (e) { return { ok: false, reason: (e && e.message) || String(e) }; }
    setActiveImageModel(pkg);
    var threshold = pkg ? pkg.threshold : getTrackingThreshold('imageChangeThreshold');
    // No GPU is not a reason to skip: the embedder then runs on the CPU, slowly, and the dialog says so
    var prog = openProgressDialog(pkg ? 'Checking ID switches (images, ' + pkg.name + ')' : 'Checking ID switches (images)');
    var t0 = 0, ticker = null, cropTicker = null, embedder = null, pressure = null;
    try {
        embedder = await (inject.createEmbedder || createImageEmbedder)(session, { onStatus: function (t) { prog.update(t, 0); }, imageModel: pkg,
            maxViewsPerAnimal: getTrackingThreshold('imageCheckMaxViews'),
            maxGpuPct: getTrackingThreshold('imageCheckGpuTimePct'),
            maxCpuPct: getTrackingThreshold('imageCheckCpuTimePct'),
            webnn: getTrackingThreshold('imageCheckWebNN') > 0 });
        // What runs the model, and — once embedding starts, every second — how busy the check keeps the CPU and
        // the GPU, as two lines and a graph. The CPU's busy time is the embedder's threads plus the fit, which runs
        // on the main thread between progress calls (fitMs, timed below); it is shared by all the cores. It counts
        // computing only, never a wait on the decoder or the GPU. The whole machine's CPU pressure (Compute Pressure
        // API, where the browser has it) goes beside it, other apps included.
        var meter = createLoadMeter(), cpuMeter = createLoadMeter(), fitMs = 0, fitFrom = 0, fitOnWorkers = false;
        var textAt = -Infinity, paintedAt = performance.now(), paintWatch = 0;
        // when the page last painted (a frame callback), so the progress calls wait for one only when it is overdue
        var watchPaints = function () {
            if (typeof requestAnimationFrame !== 'function') return;
            var tick = function paintWatchTick() { paintedAt = performance.now(); paintWatch = requestAnimationFrame(tick); };
            paintWatch = requestAnimationFrame(tick);
        };
        var fitLine = function (cam, n) { return 'Learning what tells the animals apart (camera ' + cam + ' of ' + n + ')…'; };
        var cores = cpuCores();
        var hasCpu = typeof embedder.cpuBusyMs === 'function';
        if (hasCpu) prog.braveHint(cores);
        if (hasCpu) pressure = (inject.createPressureWatch || createPressureWatch)();
        var showDevice = function () {
            if (typeof embedder.device !== 'function' && !hasCpu) return;
            var now = performance.now();
            var load = ticker && typeof embedder.busyMs === 'function' ? meter(now, embedder.busyMs()) : null;
            var cpuLoad = ticker && hasCpu ? cpuMeter(now, (embedder.cpuBusyMs() + fitMs) / Math.max(1, cores)) : null;
            var cpu = hasCpu ? formatEmbedCpu(cores, cpuLoad, pressure && pressure.state()) : null;
            var gpu = formatEmbedDevice(typeof embedder.device === 'function' ? embedder.device() : null, load);
            prog.hardware(cpu, gpu);
            if (ticker) prog.sample(cpu && cpu.load, gpu.load);
        };
        showDevice();
        // A sample of what the model is given, every CROP_PREVIEW_MS, cycling through the embedder's recent
        // crops — by time, not every nth crop, since crops/s differs ~15x between a GPU and the CPU. ~0.1 ms
        // a draw; the embedder only keeps references.
        if (typeof embedder.sampleCrops === 'function') {
            var shown = null, nextCrop = 0;
            cropTicker = setInterval(function () {
                var list = embedder.sampleCrops();
                if (!list || !list.length) return;
                var c = list[nextCrop++ % list.length];
                if (c === shown) return;
                shown = c;
                var who = identityOf(session, c.identityId);
                prog.crop(c.tensor, (who ? who.name : 'no ID') + ' · ' + c.camera,
                    { points: c.points, edges: session.skeleton && session.skeleton.edges, color: who && who.color });
            }, CROP_PREVIEW_MS);
        } else prog.crop(null);
        t0 = performance.now();
        var opts = {
            fps: rate.fps,
            imageHz: getTrackingThreshold('imageCheckHz') || 2,
            backgroundHz: getTrackingThreshold('imageCheckBackgroundHz'),
            threshold: threshold,
            getEmbeddings: embedder.getEmbeddings,
            prepareFrames: embedder.prepareFrames,
            croppable: embedder.croppable,
            keyframes: embedder.keyframes,
            inFlight: embedder.inFlight || 2,
            releaseFrames: embedder.releaseFrames,
            // with a review list: pre-judge its rows (pose/image-prejudge.js; embeds every sample)
            reviewRows: reviewRows || null,
            // ...with the settings measured for this kind of model: the built-in one has no gate and a wider margin
            prejudge: prejudgeSettings(!pkg),
            signal: prog.signal,
            // The fit, one worker per camera (pose/image-fit-pool.js). Their compute is added to the CPU line
            // as each camera is done; the main thread only waits meanwhile, which is not its CPU time.
            fitViews: function (views, ctx) {
                fitOnWorkers = true; fitFrom = 0;
                var t = views.length;
                return fitViewsOffThread(views, ctx, function (d, tt, ms) {
                    fitMs += ms || 0;
                    prog.update(fitLine(Math.min(d + 1, t), t), 0.9 + 0.1 * d / Math.max(1, t));
                }).finally(function () { fitOnWorkers = false; fitFrom = performance.now(); });
            },
            onProgress: function (stage, done, total) {
                var now = performance.now();
                if (stage === 'embed') {
                    if (!ticker) { ticker = setInterval(showDevice, 1000); showDevice(); watchPaints(); }
                    // The text at most every PROGRESS_TEXT_MS (and at the end). The loop must not wait for a
                    // paint every few frames: while it waits it starts no new frames. A run from the cache spent
                    // nearly all its embedding time waiting (1.5 s on an M2 Pro, 12 s on a slower machine; now
                    // 0.02-0.08 s). It waits only when the page has not painted for PAINT_GAP_MS — a run from the
                    // cache gets its embeddings without ever giving the page a turn.
                    if (done < total && now - textAt < PROGRESS_TEXT_MS) return;
                    textAt = now;
                    var el = (now - t0) / 1000, left = done ? el * (total - done) / done : NaN;
                    prog.update('Cropping and embedding ' + embedder.views.length + ' views: frame ' + done.toLocaleString() +
                        ' of ' + total.toLocaleString() + (done > 3 ? ' — about ' + fmtDuration(left) + ' left' : ''), 0.9 * done / total);
                    if (now - paintedAt < PAINT_GAP_MS) return;
                    return yieldToPaint();
                }
                if (fitFrom && !fitOnWorkers) fitMs += now - fitFrom;   // the fit since the last yield: main-thread CPU
                fitFrom = 0;
                prog.update(fitLine(Math.min(done + 1, total), total), 0.9 + 0.1 * done / Math.max(1, total));
                return yieldToPaint().then(function () { if (!fitOnWorkers) fitFrom = performance.now(); });
            },
        };
        var res = await checkImageSwitches(session, opts);
        if (res && embedder.backend) res.model = embedder.backend();   // after releaseFrames: the final word
        // which model made these results (named in "About these flags", saved with them)
        if (res) res.imageModel = pkg ? { key: pkg.key, name: pkg.name, threshold: threshold } : null;
        if (res && embedder.stats) {
            res.timing = embedder.stats();                 // where the time went, on THIS machine
            console.log('[ID switches, images] ' + formatEmbedTiming(res.timing), res.timing);
        }
        return res;
    } catch (e) {
        if (e && e.name === 'AbortError') return { ok: false, reason: 'cancelled', cancelled: true };
        // A check that cannot run here — no network for the model's first download, no Nose/TTI —
        // is a reason, like the gates above, not a failure (image-embedder.js `cannotRun`)
        if (e && e.cannotRun) {
            if (e.cause) console.warn('[id-switch-check:image] ' + e.message, e.cause);
            return { ok: false, reason: e.message };
        }
        throw e;
    } finally {
        clearInterval(ticker); clearInterval(cropTicker);
        if (paintWatch && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(paintWatch);
        if (pressure) pressure.stop();
        // checkImageSwitches releases it too, but not when it fails before its first frame — and the CPU
        // workers hold ~600 MB each. Releasing twice is harmless.
        if (embedder && typeof embedder.releaseFrames === 'function') { try { embedder.releaseFrames(); } catch (e) { /* ignore */ } }
        prog.close();
    }
}

/**
 * The coat-brightness check (pose/id-switch-check.js `checkBrightnessSwitches`, vectors from
 * ui/brightness-sampler.js): decodes the videos like the image check, but needs no model and no GPU.
 * Runs under the same cancellable progress dialog.
 */
async function runBrightness(session, rate, inject, moments, single) {
    inject = inject || {};
    var sampler;
    try { sampler = (inject.createBrightnessSampler || createBrightnessSampler)(session, {}); }
    catch (e) { return { ok: false, reason: e.message }; }
    var prog = openProgressDialog('Checking ID switches (coat brightness)');
    prog.crop(null);   // it reads grey levels at the keypoints and cuts no crops: no empty sample square
    var t0 = performance.now();
    try {
        var opts = {
            fps: rate.fps,
            imageHz: getTrackingThreshold('brightnessCheckHz') || 4,
            threshold: getTrackingThreshold('brightnessCheckThreshold'),
            moments: moments,
            getEmbeddings: sampler.getEmbeddings,
            prepareFrames: sampler.prepareFrames,
            releaseFrames: sampler.releaseFrames,
            inFlight: sampler.inFlight || 2,
            signal: prog.signal,
            onProgress: async function (stage, done, total) {
                if (stage === 'embed') {
                    var el = (performance.now() - t0) / 1000, left = done ? el * (total - done) / done : NaN;
                    prog.update('Reading coat brightness in ' + sampler.views.length + ' view' + (sampler.views.length === 1 ? '' : 's') +
                        ': frame ' + formatFrameNumber(done) + ' of ' + formatFrameNumber(total) + (done > 3 ? ' — about ' + fmtDuration(left) + ' left' : ''),
                        0.9 * done / total);
                } else {
                    prog.update('Learning each animal\'s coat (' + done + ' / ' + total + ')…', 0.9 + 0.1 * done / Math.max(1, total));
                }
                await yieldToPaint();
            },
        };
        if (single) Object.assign(opts, singleCameraCheckOptions('brightness'));
        return await checkBrightnessSwitches(session, opts);
    } catch (e) {
        if (e && e.name === 'AbortError') return { ok: false, reason: 'cancelled', cancelled: true };
        throw e;
    } finally { prog.close(); }
}

/**
 * Run the selected checks, mark the results on the seekbar and report them.
 *
 * From the menu (`auto` false) the ID Switches tab always opens — unless the
 * Track All summary started the check (`clickCheckFromSummary`): then the summary
 * reopens with the result instead. After Track All
 * or Track Frame Range (`auto: true`, pose/tracker.js) the results are appended
 * to the pass's own status line (`statusPrefix`), the tab opens only when a
 * possible switch was found, and a check that cannot run is reported as skipped —
 * never as an error of the tracking pass.
 *
 * @param {{size?: boolean, image?: boolean, auto?: boolean, statusPrefix?: string,
 *          navigateToFrame?: function(number), inject?: {createEmbedder?}}} opts
 *   `inject.createEmbedder` replaces the image model — for tests only
 *   `inject.imageModel` stands for the session's model package (null = the built-in one) — for tests only
 *   (tests/e2e/id-switch-image-check.mjs), so they need no GPU or model download.
 * @returns {Promise<{size?: object, image?: object}|null>}  each result carries `elapsedMs`
 */
export async function runIdSwitchChecks(opts) {
    opts = opts || {};
    var backToSummary = !opts.auto && _backToSummary;   // started by the Track All summary (clickCheckFromSummary)
    _backToSummary = false;
    var auto = !!opts.auto, cues = ID_SWITCH_CUES.filter(function (c) { return opts[c]; });
    if (!cues.length) return null;
    var deps = { navigateToFrame: opts.navigateToFrame || null };
    var session = getActiveSession();
    var head = function (cue) { return auto ? 'ID-switch check (' + CUE_LABEL[cue] + ')' : (cue === 'size' ? 'Check ID Switches' : 'Check ID Switches (' + CUE_LABEL[cue] + ')'); };
    var single = singleCameraName(session) != null;
    if (!hasTrackedIdentities(session)) {
        if (auto) setStatus((opts.statusPrefix ? opts.statusPrefix + ' · ' : '') + head(cues[0]) + ': skipped — no tracked ' +
            (single ? 'identities' : '3D skeletons'), 'success');
        else setStatus('Check ID Switches needs tracked identities' + (single ? '' : ' with 3D') + ' — run Track All first', 'warning');
        if (backToSummary && _openSummary) _openSummary(session);
        return null;
    }
    // A single-camera session has no 3D: the checks read a stand-in built from its 2D (see the module doc).
    var target = session;
    if (single) {
        target = singleCameraCheckSession(session);
        if (target.fail) {
            setStatus((auto && opts.statusPrefix ? opts.statusPrefix + ' · ' : '') + head(cues[0]) + ': ' +
                (auto ? 'skipped — ' : '') + target.fail, auto ? 'success' : 'warning');
            if (backToSummary && _openSummary) _openSummary(session);
            return null;
        }
    }
    // Single-camera Track All also leaves the moments where a switch could have happened outside an encounter
    // (pose/single-camera-tracking.js `candidateMoments`); the coat-brightness check scores those too (the
    // size and image checks score every contact without the tracker's labels, so they take no moments).
    var moments = single && session._idSwitchCandidates ? session._idSwitchCandidates : null;
    // ...and the review list, which the image check pre-judges (pose/image-prejudge.js): the rows' frames and pairs.
    // Always on one camera; on several only when the Tracking Wizard's imageCheckPrejudgeMultiCamera is on, since it
    // makes the check embed every sample and so changes what the check itself learns from.
    var reviewRows = single || getTrackingThreshold('imageCheckPrejudgeMultiCamera') ? reviewRowsOf(session) : null;
    var rate = recordingFps(session), results = {}, parts = [], level = 'success';
    for (var cue of cues) {
        var res, t0 = performance.now();
        try {
            res = cue === 'size' ? await runSize(target, rate)
                : cue === 'image' ? await runImage(target, rate, opts.inject, reviewRows)
                : await runBrightness(target, rate, opts.inject, moments, single);
        }
        catch (e) {
            console.error('[id-switch-check:' + cue + ']', e);
            res = { ok: false, reason: 'failed — ' + e.message, failed: true };
        }
        // Wall-clock time of this check, model download and video decoding included (the
        // Track All summary reports it). Not saved: the .slp checklist picks its fields.
        res.elapsedMs = performance.now() - t0;
        results[cue] = res;
        if (!res.ok) {
            parts.push(head(cue) + ': ' + (auto && !res.failed && !res.cancelled ? 'skipped — ' : '') + res.reason);
            if (!auto && !res.cancelled) level = 'warning';
            continue;
        }
        res.fpsFromVideo = rate.fromVideo;
        res.singleCamera = single;
        var n = countOnsets(res);
        parts.push(head(cue) + ': ' + (n
            ? n + ' possible switch' + (n === 1 ? '' : 'es') + ' in ' + res.encounters.length + ' close encounters'
            : 'nothing flagged in ' + res.encounters.length + ' close encounters'));
        if (n) level = 'warning';
    }
    // A cue that ran replaces its own earlier results; a cue that didn't run (or failed) keeps them
    // (recordIdSwitchResults, shared with the command line).
    var ran = recordIdSwitchResults(session, results, deps.navigateToFrame);
    if (ran.length) markDirty();                           // new results: the .slp's checklist is out of date
    refreshIdSwitchPanel(session);      // also when nothing ran: the tab and markers always show this session's results
    var anyFound = ran.some(function (c) { return countOnsets(results[c]) > 0; });
    setStatus((auto && opts.statusPrefix ? opts.statusPrefix + ' · ' : '') + parts.join('; ') +
        (anyFound ? ' — listed in the ID Switches tab' : ''), level);
    // Started from the Track All summary: back to it, with this outcome — a cancel or a skip included — in
    // its row. Without one to reopen (the box is not kept for this session), as from the menu.
    var reopened = backToSummary && _openSummary ? _openSummary(session, results) : null;
    if (!reopened && ((!auto && ran.length) || anyFound)) openIdSwitchPanel();
    return results;
}

/** Back-compat: the size check alone. */
export function runSizeSwitchCheck(opts) {
    return runIdSwitchChecks(Object.assign({}, opts || {}, { size: true, image: false }));
}

// ---------------------------------------------------------------------------
// The ID Switches tab (right panel): a per-session review checklist
// ---------------------------------------------------------------------------

function isReviewed(st, m) { return st.reviewed.has(rowKey(m)) || (m.agree ? st.reviewed.has(rowKey(m.agree)) : false); }

/** Put the session's markers on the seekbar (ui/seekbar-markers.js), reviewed ones dimmed (`reviewed`). */
function syncMarkers(session) {
    var st = session && session._idSwitch, all = [];
    if (st) ID_SWITCH_CUES.forEach(function (c) {
        var r = st.results[c];
        if (r && r.ok) markersOf(r).forEach(function (m) { m.reviewed = isReviewed(st, m); all.push(m); });
    });
    setSeekbarSwitchMarkers(all, state.totalFrames);
}

/** Open + expand the ID Switches section, showing the right panel if hidden. */
export function openIdSwitchPanel() {
    // Never a rail click: clicking the already-expanded panel would FOLD it.
    showPanelTab('tabIdSwitches');
}

/** Forget a session's results (a new tracking pass relabels everything) and clear its markers. */
export function clearIdSwitchResults(session) {
    session = session || getActiveSession();
    if (session && session._idSwitch) { delete session._idSwitch; markDirty(); }
    refreshIdSwitchPanel(session);
}

/**
 * Put Track All's review list (pose/single-camera-tracking.js `reviewResult`, from its own candidates on one camera
 * or pose/multi-camera-review.js `multiCameraReview` on several) on the session:
 * the places a switch is most likely, as rows of their own. A new tracking pass has just cleared the old
 * results, so this starts a fresh checklist; checks that run after it add their rows beside it.
 */
export function setReviewList(session, result, navigateToFrame) {
    if (!session) return;
    var st = session._idSwitch || (session._idSwitch = { results: {}, reviewed: new Set(), fixes: [], showRepeats: false, current: null });
    st.results.review = result;
    if (navigateToFrame) st.navigate = navigateToFrame;
    tagAndLink(st.results);
    markDirty();
    refreshIdSwitchPanel(session);
}

/**
 * The review list's rows, for the image check to pre-judge: frame, close-spell start and pair. Null without a list.
 * Leaves out the end-of-tracking row (cue 'videoEnd': nothing follows it, so it could never get a verdict) and the
 * row where every animal is first in view ('videoStart': a look at who is who, not a place a swap is suspected).
 */
function reviewRowsOf(session) {
    var rv = session && session._idSwitch && session._idSwitch.results.review;
    if (!rv || !rv.ok || !rv.flags.length) return null;
    var rows = rv.flags.filter(function (f) { return !(f.look && (f.look.indexOf('videoEnd') >= 0 || f.look.indexOf('videoStart') >= 0)); });
    if (!rows.length) return null;
    return rows.map(function (f) {
        return { frame: f.frame, startFrame: f.startFrame, identityA: f.identityA, identityB: f.identityB };
    });
}

/** The image check's pre-judge of a row that is (or agrees with) a review-list row; null when there is none. */
function prejudgeOfRow(st, f) {
    var im = st.results.image, pj = im && im.ok ? im.prejudge : null;
    if (!pj) return null;
    var rv = f.cue === 'review' ? f : f.agree && f.agree.cue === 'review' ? f.agree : null;
    return rv ? prejudgeFor(pj, rv) : null;
}

const PREJUDGE_TEXT = {
    swapped: 'images: <b>look swapped</b>', kept: 'images: look right', unsure: 'images: unsure',
    alike: 'images can\'t tell these two apart', sparse: 'images: too few crops to judge',
    unknown: 'images: too few frames with both animals',
};
/** Verdicts a row does not show (no image verdict was possible there); the review list's summary still counts them. */
const PREJUDGE_QUIET = { sparse: true, unknown: true };

/** A row's pre-judge, for its second line: the verdict, the numbers in its tooltip. */
function prejudgeNote(p, fixed, pj) {
    var num = function (v) { return (v < 0 ? '−' : '+') + Math.abs(v).toFixed(2); };
    var tip = 'Image pre-judge: ' + (p.score != null ? 'keep − swap score ' + num(p.score) + ' (below −' + pj.margin.toFixed(1) +
        ' looks swapped, above +' + pj.margin.toFixed(1) + ' looks right); ' : '') +
        (pj.gateCos == null ? 'the built-in model: no check of how alike the two animals look' :
         p.cos != null ? 'how alike the two animals look to the model: ' + p.cos.toFixed(2) + ' (a verdict only below ' + pj.gateCos.toFixed(2) + ')' : 'too few frames show both animals');
    return '<span class="id-switch-prejudge pj-' + p.verdict + '" title="' + escapeHtml(tip) + '">' + PREJUDGE_TEXT[p.verdict] +
        (fixed && (p.verdict === 'swapped' || p.verdict === 'kept') ? ' (before the Fix)' : '') + '</span>';
}

/** The review list's pre-judge summary line, plus the prompt to train a model when the built-in one made it. */
function prejudgeSummaryHtml(st) {
    var im = st.results.image, pj = im && im.ok ? im.prejudge : null;
    if (!pj || !pj.rows.length) return '';
    var n = { swapped: 0, kept: 0, unsure: 0, alike: 0, sparse: 0, unknown: 0 };
    pj.rows.forEach(function (p) { n[p.verdict]++; });
    var fmt = function (v) { return v.toLocaleString('en-US'); };
    var looks = function (v) { return v === 1 ? 'looks' : 'look'; };
    var allAlike = n.alike > 0 && n.alike === pj.rows.length;
    var cos = pj.pairs.filter(function (q) { return q.cos != null; }).map(function (q) { return q.cos.toFixed(2); });
    var line = allAlike
        ? 'Images can\'t tell ' + (pj.pairs.length > 1 ? 'these animals' : 'these two animals') + ' apart (how alike they look: ' + cos.join(', ') +
          '; a verdict needs under ' + pj.gateCos.toFixed(2) + '), so the rows have no image verdict'
        : 'Image pre-judge: <b>' + fmt(n.swapped) + '</b> ' + looks(n.swapped) + ' swapped · ' + fmt(n.kept) + ' ' + looks(n.kept) + ' right · ' + fmt(n.unsure) + ' unsure' +
          (n.alike ? ' · ' + fmt(n.alike) + ' can\'t tell apart' : '') + (n.sparse + n.unknown ? ' · ' + fmt(n.sparse + n.unknown) + ' too few crops' : '');
    var builtin = !im.imageModel;
    return '<div class="id-switch-summary id-switch-prejudge-summary">' + line + '</div>' +
        (builtin ? '<div class="id-switch-train-prompt">These come from the built-in image model, never trained on your recordings: ' +
            'it gives a verdict only where the images clearly lean one way, and is unsure at most places. ' +
            'A model fine-tuned on this rig\'s own videos tells its animals apart much better. ' +
            '<button class="panel-btn image-model-train-open" type="button">How to train one…</button></div>' : '');
}

function aboutHtml(st, ran) {
    var checks = ran.filter(function (c) { return c !== 'review'; });
    var rv = st.results.review && st.results.review.ok ? st.results.review : null;
    var multi = !singleCameraName(getActiveSession());
    var reviewAbout = rv ? (multi
        ? '<p><b>The review list</b> is where a switch is most likely across the cameras — where two animals\' 3D paths nearly ' +
          'cross, so the tracker could have paired them either way — plus a check of who is who where every animal is first in view ' +
          'and at the end. About one place a minute. On proofread 8-camera recordings, a simulated reviewer who always knew which ' +
          'animal was which, watching 2 s before to 5 s after each place and stepping back through earlier encounters, took accuracy ' +
          'from about 88% to over 99%: an upper bound, since a person cannot always tell look-alike animals apart. Rows have no score: look at ' +
          'each, and Fix the ones where the labels swap.</p>'
        : '<p><b>The review list</b> is where a switch is most likely on one camera — where the tracker nearly ' +
        'chose the other assignment, where the input file\'s own tracks disagree with Track All, or where a lone animal\'s track ' +
        'changes, plus a check of who is who where every animal is first in view and at the end. About one place a minute; on proofread videos most switches were within 2 s of one. Rows have ' +
        'no score: look at each, and Fix the ones where the labels swap.</p>') +
        (st.results.image && st.results.image.ok && st.results.image.prejudge ? '<p><b>Image pre-judge.</b> The image check also ' +
            'compares each animal\'s look in the ' + PREJUDGE_DEFAULTS.windowSeconds + ' s before a place with the ' + PREJUDGE_DEFAULTS.windowSeconds +
            ' s after it. ' + (st.results.image.imageModel
                ? 'It gives a verdict only where the model tells this video\'s two animals apart: where they look too alike, ' +
                  'the row says so instead. On proofread two-mouse videos, a model trained on that rig called about 2 swaps in 3, ' +
                  'with almost no false alarms. '
                : 'With the built-in model, never trained on your animals, it calls a place only when the score is past ±' +
                  PREJUDGE_BUILTIN.margin.toFixed(1) + ': on proofread two-mouse videos it called about 1 swap in 7 and was unsure at most ' +
                  'places; a model trained on the rig called about 2 in 3. ') +
            (multi ? 'On several cameras each animal\'s views at a moment are averaged first. On proofread 8-camera recordings ' +
                (st.results.image.imageModel
                    ? 'a model trained on the rig called about half the swaps on the list, ' : 'it called about 1 swap in 4, ') +
                'with no false alarm, but there were few swaps to go on. ' : '') +
            'Still watch each place: a verdict is a lead, not the answer.</p>'
        // several cameras, no pre-judge: it is opt-in there (imageCheckPrejudgeMultiCamera)
        : multi ? '<p><b>Image pre-judge</b> (optional on several cameras): the image check can also say at each place whether ' +
            'the two animals look swapped. Turn on "Image check: pre-judge the review list on several cameras" in Settings ▸ ' +
            'Tracking Wizard ▸ ID Switches; the check then takes longer.</p>' : '') : '';
    if (!checks.length) return reviewAbout;
    return reviewAbout + aboutChecksHtml(st, checks);
}

function aboutChecksHtml(st, ran) {
    var r0 = st.results[ran[0]], im = st.results.image, br = st.results.brightness;
    var sz = st.results.size, by = [sz && sz.ok ? (r0.singleCamera ? 'body size in the one camera view (which also changes with ' +
        'posture and distance from the camera)' : '3D body size') : '', im && im.ok ? 'appearance in the videos' : ''].filter(Boolean);
    return '<p>' + (by.length ? 'Each contact between two identities is scored by whether each animal still looks like itself ' +
            'just before and just after it — by ' + by.join(' and by ') + ' — so ' + (by.length > 1 ? 'these checks do' : 'this check does') +
            ' not rely on the tracker\'s labels being mostly right. ' : '') +
        (br && br.ok ? 'By <b>coat brightness</b>, each close encounter is scored by whether the animals leaving it have the coat ' +
            'brightness of the identities they now carry, learned from the tracker\'s own labels. ' : '') +
        'Flags are leads to review, not certainties: size cannot tell apart animals of near-equal size, and images and coat ' +
        'brightness cannot tell apart animals that look alike.' +
        (r0.singleCamera && br && br.ok ? ' On one camera the coat-brightness check also tests the moments where the tracker ' +
            'nearly chose the swap or the input\'s own tracklets change animal, comparing the evidence before and after each.' : '') +
        (sz && sz.ok && im && im.ok ? ' <b>Review "Both" rows first</b> — when both checks flag the same contact it was a real swap ' +
            'more often (on 8 proofread or tail-marked recordings: 5 of 5, against 5 of 7 for images alone and 1 of 8 ' +
            'for size alone).' : '') + '</p>' +
        '<p class="id-switch-rate">Analysed ' + r0.sampleHz.toFixed(1) + ' samples/s (every ' +
        (r0.step === 1 ? 'frame' : ordinal(r0.step) + ' frame') + ' at ' + r0.fps.toFixed(2).replace(/\.?0+$/, '') + ' fps' +
        (im && im.ok ? '; images at ' + im.imageHz.toFixed(1) + '/s, ' + im.crops.toLocaleString() + ' crops from ' + im.cameras.length + ' views' +
            (im.model && im.model.note ? ' (' + escapeHtml(im.model.note) + ')' : '') +
            (im.imageModel ? '; image model <b>' + escapeHtml(im.imageModel.name) + '</b>, flag threshold ' + escapeHtml(String(im.imageModel.threshold).replace('-', '−')) : '') : '') +
        (br && br.ok ? '; coat brightness at ' + br.imageHz.toFixed(1) + '/s, ' + br.crops.toLocaleString('en-US') + ' samples from ' +
            br.cameras.length + ' view' + (br.cameras.length === 1 ? '' : 's') : '') +
        (r0.fpsFromVideo ? ', measured from the video)'
            : ') — <b>no video is loaded, so this frame rate was not measured</b>. If the recording ran at a ' +
              'different rate, set it in the fps box and run the check again: its time windows are set in seconds.') + '</p>' +
        (im && im.ok && im.timing && im.timing.crops ? '<p class="id-switch-rate">Image check speed on this machine: ' +
            escapeHtml(formatEmbedTiming(im.timing)) + (im.timing.backend === 'cpu'
                ? '. There was no GPU, so the image model ran on the CPU — the same model, much slower.</p>'
                : '. GPU busy well under 100% means it waited on video decoding, ' +
                  'cropping or the browser\'s main thread rather than computing.</p>') : '');
}

// ---- The selected row's progress bar ------------------------------------------------
// Driven by the viewer's frame (ui-wiring's updateSeekbarVisual -> updateIdSwitchProgress):
// 0% at the row's landing frame (1 s before the animals come close), the close spell —
// where a swap would happen — red in the middle, 100% at 1 s after they separate; the
// lead-in and lead-out are orange. The box in the views wears the colour of the section
// the frame is in (ID_SWITCH_SECTION_RGB, shared with ui/id-switch-highlight.js). A playhead
// line marks the current frame (the fill's leading edge), standing proud of the bar so it reads
// at a glance — which is why the coloured track is an inner element: the bar itself must not
// clip, while the track keeps its rounded ends.
var _prog = null, _progStale = true;        // {fill, head, p0, p1} of the selected row's bar
var _scrubbing = false, _scrubTo = null;    // a press on the bar is in progress / the frame it last sent

/**
 * A row's interval: p0 (landing, `sec` before the close spell) .. s (close starts) .. f.frame (close ends) ..
 * p1 (`sec` after); `sec` = 1, or 2 on a single-camera session (`idSwitchLeadSeconds`).
 */
function rowRange(f) {
    var fps = state.fps > 0 ? state.fps : 30, sec = idSwitchLeadSeconds(getActiveSession()), lead = Math.round(sec * fps);
    var s = f.startFrame != null && f.startFrame <= f.frame ? f.startFrame : f.frame;
    return { p0: idSwitchLeadInFrame(f, fps, sec), s: s, p1: f.frame + lead, sec: sec };
}

/** Highlight a row's two animals in the views over its interval (ui/id-switch-highlight.js), or stop. */
function highlightRow(f) {
    if (!f) { setIdSwitchHighlight(null); return; }
    var r = rowRange(f);
    setIdSwitchHighlight({ nameA: f.nameA, nameB: f.nameB, p0: r.p0, s: r.s, e: f.frame, p1: r.p1 });
}

/** The bar for a row (the selected one). */
function progressHtml(f) {
    var r = rowRange(f), s = r.s, p0 = r.p0, p1 = r.p1, span = Math.max(1, p1 - p0);
    var pct = function (x) { return (100 * Math.min(1, Math.max(0, (x - p0) / span))).toFixed(2) + '%'; };
    var cur = state.currentFrame != null ? state.currentFrame : p0;
    var lead = 'rgba(' + ID_SWITCH_SECTION_RGB.lead + ', 0.5)';
    // the track: orange lead-in | (band) | orange lead-out, hard stops at the close spell's edges
    var track = 'linear-gradient(to right, ' + lead + ' 0 ' + pct(s) + ', transparent ' + pct(s) + ' ' + pct(f.frame) +
        ', ' + lead + ' ' + pct(f.frame) + ' 100%)';
    return '<div class="id-switch-pbar" data-p0="' + p0 + '" data-p1="' + p1 + '" title="' +
        r.sec + ' s before (orange) → close ' + fmtTenths(s) + '–' + fmtTenths(f.frame) + ' (red) → ' + r.sec + ' s after (orange) — click or drag to go to a frame">' +
        '<div class="id-switch-ptrack" style="background-image:' + track + '">' +
        // fill first, band over it: the red close spell stays visible as the fill passes it
        '<div class="id-switch-pfill" style="width:' + pct(cur) + '"></div>' +
        '<div class="id-switch-pband" style="left:' + pct(s) + ';width:calc(' + pct(f.frame) + ' - ' + pct(s) + ' + 2px);background:rgba(' +
        ID_SWITCH_SECTION_RGB.close + ', 0.75)"></div></div>' +
        '<div class="id-switch-phead" style="left:' + pct(cur) + '"></div></div>';
}

/** Move the selected row's bar to `frame` (called on every frame change; a no-op without a selected row). */
export function updateIdSwitchProgress(frame) {
    updateIdSwitchHighlight(frame);                 // the box around the pair in the views (same interval)
    if (_progStale) {
        _progStale = false;
        var el = typeof document !== 'undefined' && document.querySelector('#idSwitchPanel .id-switch-row.is-current .id-switch-pbar');
        _prog = el ? { fill: el.querySelector('.id-switch-pfill'), head: el.querySelector('.id-switch-phead'),
                       p0: +el.dataset.p0, p1: +el.dataset.p1 } : null;
    }
    if (!_prog) return;
    if (!_prog.fill.isConnected) { _prog = null; return; }
    var f = Math.min(1, Math.max(0, (frame - _prog.p0) / Math.max(1, _prog.p1 - _prog.p0)));
    _prog.fill.style.width = _prog.head.style.left = (100 * f).toFixed(2) + '%';
}

// ---- Fixing a switch ---------------------------------------------------------------
// "Fix switch…" on the selected row swaps the pair's identities over the stretch the detector says was
// crossed (idSwitchFixPlan, ui/id-switch-review.js), after a confirmation that names the frames. The
// row then stays, ticked and marked Fixed, and the view returns to its lead-in so playing it shows the
// corrected labels. Undo (the latest fix only — later fixes may build on it) swaps the same frames back.

function identityIdByName(session, name) {
    var ids = (session && session.identities) || [];
    for (var i = 0; i < ids.length; i++) if (ids[i] && ids[i].name === name) return ids[i].id;
    return null;
}

/** Repaint everything that shows identities, then this tab and the box in the views. */
function afterIdentityChange(session) {
    if (_refresh) _refresh();
    refreshIdSwitchPanel(session);
    refreshIdSwitchHighlight();
}

/**
 * The confirmation dialog for fixing row `f` — with `asPlace`, the place's own fix (from the frame you are on
 * to the end of the video), not the check's. Cancel / Esc change nothing.
 */
function openFixDialog(session, st, f, asPlace) {
    var res = st.results[f.cue] || st.results.size;
    var rr = rowRange(f);                          // the row's window: its progress bar, lead-in .. lead-out
    // after "Earlier encounter" on this place, its own fix may start anywhere back to the place before it
    var sb = asPlace || f.cue === 'review' ? stepBackOf(st, f) : null, w0 = sb ? Math.min(rr.p0, sb.bound) : rr.p0;
    var plan = idSwitchFixPlan(f, res, { currentFrame: state.currentFrame, totalFrames: state.totalFrames, window: [w0, rr.p1],
                                         place: asPlace, results: st.results });
    if (!plan) { setStatus('Nothing to fix here: the stretch this switch covers is empty', 'warning'); return; }
    var idA = identityIdByName(session, plan.nameA), idB = identityIdByName(session, plan.nameB);
    if (idA == null || idB == null) {
        setStatus('Cannot fix: identity "' + (idA == null ? plan.nameA : plan.nameB) + '" is not in this session', 'error');
        return;
    }
    var fr = function (x) { return 'frame ' + (x + 1).toLocaleString(); };
    var startWhy, endWhy;
    // A place's own fix (a review-list row's, or any row's that stands for a place) is not a scored change: it
    // swaps from the frame you are on (or just after the place) to the end of the video, and later rows fix
    // their own stretches in turn. With more than two tracks its pair is the cue's guess, so the two tracks to
    // swap can be chosen (on 3-4 mice the cue named the swapped pair in about a third to two thirds of the
    // switches it found).
    var isReview = !!asPlace || f.cue === 'review';
    var pickPair = isReview && (session.identities || []).length > 2;
    if (isReview) {
        startWhy = plan.start === 'current' ? (plan.from < rr.p0 ? 'the frame you are on, before this place (you went back to an earlier encounter)' : 'the frame you are on')
            : 'just after this place — the frame you are on is before it, or past the next place on the list';
        endWhy = 'the end of the video — later places on the list fix their own stretches';
    } else if (f.kind === 'end') {
        startWhy = plan.edge == null ? 'the start of the video, where the swapped stretch begins'
            : 'just after their encounter at ' + fmtTenths(plan.edge) + ', where the labels first look swapped';
        endWhy = plan.start === 'current' ? 'just before the frame you are on'
            : 'where they separate (the end of the red section) — the frame you are on is outside this switch';
    } else {
        startWhy = plan.start === 'current' ? 'the frame you are on' : 'where they separate (just after the red section) — the frame you are on is outside this switch';
        endWhy = plan.edge == null ? 'the end of the video'
            : 'the end of their next encounter (' + fmtTenths(plan.edge) + '), after which the labels look right again';
    }
    var single = !!singleCameraName(session);
    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';
    overlay.innerHTML = '<div class="multi-frame-modal id-switch-fix-modal" role="dialog" aria-labelledby="idSwitchFixTitle">' +
        '<h3 id="idSwitchFixTitle">Fix ID switch</h3>' +
        '<p>Swap ' + (pickPair ? pairSelect(session, 'idSwitchFixA', plan.nameA) + ' ↔ ' + pairSelect(session, 'idSwitchFixB', plan.nameB)
            : idName(session, plan.nameA) + ' ↔ ' + idName(session, plan.nameB)) + ' on <b>frames ' +
        formatFrameNumber(plan.from + 1) + '–' + formatFrameNumber(plan.to + 1) + '</b> (' + fmtTenths(plan.from) + '–' +
        fmtTenths(plan.to) + ')' + (single ? ' <span id="idSwitchFixWhere">(their tracks)</span>' : ', in every camera view') + '.</p>' +
        // One camera, an identity edited apart from its track: the Fix can swap identities only (swapSingleCameraIdentities).
        (single ? '<p class="id-switch-fix-warn" id="idSwitchFixIdsOnly" style="display:none">These two do not each keep one ' +
            'track over these frames (an identity was edited apart from its track), so this swaps their identities only: ' +
            'a file opened in SLEAP will not carry the fix.</p>' : '') +
        '<ul class="id-switch-fix-why"><li>Starts at ' + fr(plan.from) + ': ' + startWhy + '.</li>' +
        '<li>Ends at ' + fr(plan.to) + ': ' + endWhy + '.</li></ul>' +
        (f.followOf != null ? '<p class="id-switch-fix-warn">This flag follows the switch at ' + fmtTime(f.followOf) +
            ', and is often a side effect of it. Fix that one first if you have not.</p>' : '') +
        '<p class="id-switch-fix-tip">To ' + (f.kind === 'end' && !isReview ? 'end' : 'start') + ' somewhere else, go to that frame on the row\'s ' +
        'progress bar (click it, step or play) and click ' + (isReview ? 'this button' : 'Fix switch') + ' again.' + (isReview ? ' If the labels swap back before ' +
        'the next place, go to where they do and click Fix again on this row.' : '') + '</p>' +
        '<div class="modal-actions"><button id="idSwitchFixCancel">Cancel</button>' +
        '<button id="idSwitchFixOk" class="primary">Swap identities</button></div></div>';
    document.body.appendChild(overlay);
    var close = function () { document.removeEventListener('keydown', onKey, true); overlay.remove(); };
    // Capture phase, and every key stops here: the app's shortcuts must not act under an open dialog.
    // Enter / Space still press the focused button (a default action, not a listener).
    var onKey = function (e) {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); close(); }
    };
    document.addEventListener('keydown', onKey, true);
    overlay.querySelector('#idSwitchFixCancel').addEventListener('click', close);
    overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) close(); });
    // One camera: say whether this pair's Fix swaps their tracks or (identities edited apart) only the identities.
    var showWhere = function () {
        if (!single) return;
        var a = idA, b = idB;
        if (pickPair) {
            a = identityIdByName(session, overlay.querySelector('#idSwitchFixA').value);
            b = identityIdByName(session, overlay.querySelector('#idSwitchFixB').value);
        }
        var idsOnly = a != null && b != null && a !== b && singleCameraFixSwapsTracks(session, plan.from, plan.to, a, b) === false;
        overlay.querySelector('#idSwitchFixWhere').textContent = idsOnly ? '(their identities only)' : '(their tracks)';
        overlay.querySelector('#idSwitchFixIdsOnly').style.display = idsOnly ? '' : 'none';
    };
    showWhere();
    if (pickPair) ['#idSwitchFixA', '#idSwitchFixB'].forEach(function (sel) { overlay.querySelector(sel).addEventListener('change', showWhere); });
    overlay.querySelector('#idSwitchFixOk').addEventListener('click', function () {
        if (pickPair) {
            var a = overlay.querySelector('#idSwitchFixA').value, b = overlay.querySelector('#idSwitchFixB').value;
            if (a === b) { setStatus('Pick two different tracks to swap', 'warning'); return; }
            plan = Object.assign({}, plan, { nameA: a, nameB: b });
            idA = identityIdByName(session, a); idB = identityIdByName(session, b);
        }
        close();
        applyFix(session, st, f, plan, idA, idB);
    });
    overlay.querySelector('#idSwitchFixOk').focus();
}

/**
 * The swap itself: on a single camera the two TRACKS (so a saved .slp carries the fix), elsewhere the
 * identities. Returns {frames}. Its own inverse, so undo calls it again.
 */
function swapForFix(session, from, to, idA, idB) {
    // The stored candidate moments name identities too: keep them on the same animals for the next run.
    (session._idSwitchCandidates || []).forEach(function (m) {
        if (m.frame < from || m.frame > to) return;
        if (m.identityA === idA || m.identityA === idB) m.identityA = m.identityA === idA ? idB : idA;
        if (m.identityB === idA || m.identityB === idB) m.identityB = m.identityB === idA ? idB : idA;
    });
    return swapSingleCameraIdentities(session, from, to, idA, idB) || session.swapIdentitiesInRange(from, to, idA, idB);
}

// ---- Earlier encounter --------------------------------------------------------------
// A swap often happens at a close encounter with no place on the list near it: the reviewer finds
// the labels already swapped as the next place starts. "◂ Earlier encounter" goes to 1 s before the pair's latest
// close encounter before that (pairEncounters on one camera, pairEncounters3d on several), then the one before, …, no
// further back than the place before
// (whose stretch it is); and from then on this place's own fix may start anywhere back to there. On proofread data
// a reviewer doing this (with a check row at the end of the tracking) matched one who watches every frame between
// places (MODULES.md; on 8-camera recordings, without it the review lost 0.3–0.4 points). Kept in memory only
// (`st.stepBack`), never saved.
var EARLIER_LEAD_SECONDS = 1;

/** The step-back state of the place `f` stands for, or null. */
function stepBackOf(st, f) {
    var place = idSwitchPlaceOf(f) || f;
    return st.stepBack && st.stepBack.key === rowKey(place) ? st.stepBack : null;
}

/** Go to just before the pair's next earlier close encounter (see above), or say there is none. */
function stepBackToEncounter(session, st, f) {
    var place = idSwitchPlaceOf(f) || f, key = rowKey(place);
    var idA = identityIdByName(session, place.nameA), idB = identityIdByName(session, place.nameB);
    var fps = state.fps > 0 ? state.fps : 30, rr = rowRange(place), lead = Math.round(EARLIER_LEAD_SECONDS * fps);
    var bound = idSwitchPrevPlaceEnd(place, st.results) + 1, sb = stepBackOf(st, place);
    var cur = state.currentFrame != null ? state.currentFrame : rr.p0;
    // pressed again: the encounter before the last one it went to (or before where you are, if further back)
    var anchor = Math.min(cur, sb ? sb.start : rr.p0);
    var encounters = singleCameraName(session) ? pairEncounters : pairEncounters3d;   // in 2D on one camera, in 3D on several
    var encs = anchor > bound ? encounters(session, idA, idB, bound, anchor - 1, { fps: fps }) : [];
    st.stepBack = { key: key, bound: bound, start: sb ? sb.start : anchor, at: sb ? sb.at : null, n: sb ? sb.n : 0 };
    var since = bound > 0 ? ' since the place before (' + fmtTenths(bound - 1) + ')' : ' before this place';
    if (!encs.length) {
        setStatus('No earlier close encounter of ' + place.nameA + ' and ' + place.nameB + since +
            ' — if the labels are swapped there, the swap began elsewhere: go back to it and click Fix again', 'warning');
        return;
    }
    var e = encs[encs.length - 1], to = Math.max(bound, e.start - lead), nav = st.navigate || _navigate;
    st.stepBack = { key: key, bound: bound, start: e.start, at: to, n: st.stepBack.n + 1 };
    if (nav) nav(to);
    updateIdSwitchProgress(to);
    setStatus('Earlier encounter of ' + place.nameA + ' ↔ ' + place.nameB + ': ' + fmtTenths(e.start) + '–' + fmtTenths(e.end) +
        ' (' + st.stepBack.n + ' back). Play it: if they wear each other\'s labels already before it, press Earlier encounter ' +
        'again; otherwise stop where the labels swap and fix from there');
}

/** Swap, record, rename the rows the swap re-labels, then replay the row from its lead-in. */
function applyFix(session, st, f, plan, idA, idB) {
    var r = swapForFix(session, plan.from, plan.to, idA, idB);
    var fix = { key: plan.key, partnerKey: plan.partnerKey, nameA: plan.nameA, nameB: plan.nameB,
                from: plan.from, to: plan.to, idA: idA, idB: idB };
    (st.fixes || (st.fixes = [])).push(fix);
    idSwitchRenameForFix(st, fix);
    st.reviewed.add(fix.key);
    st.current = idSwitchIsSecondary(f) ? rowKey(f.agree) : fix.key;   // a place shown as a check's row: keep that row selected
    markDirty();
    var nav = st.navigate || _navigate;
    if (nav) nav(idSwitchLeadInFrame(f, state.fps, idSwitchLeadSeconds(session)));   // back to the lead-in: play to see the fixed labels
    afterIdentityChange(session);
    updateIdSwitchProgress(state.currentFrame);
    var span = ' on frames ' + formatFrameNumber(plan.from + 1) + '–' + formatFrameNumber(plan.to + 1) +
        ' (' + formatFrameNumber(r.frames || 0) + ' tracked frames changed)';
    if (r && r.tracks === false) {
        // One camera, but an identity was edited apart from its track: only the identity layer moved.
        setStatus('Fixed the identities only: swapped ' + plan.nameA + ' ↔ ' + plan.nameB + span + '. Their tracks are as they ' +
            'were (an identity had been edited apart from its track), so a file opened in SLEAP will not carry this fix — press play to check it', 'warning');
    } else {
        setStatus('Fixed: swapped ' + plan.nameA + ' ↔ ' + plan.nameB + span + ' — press play to check it', 'success');
    }
}

/** Swap the latest fix's frames back (the swap is its own inverse) and forget it. */
function undoLastFix(session, st) {
    var fix = st.fixes && st.fixes[st.fixes.length - 1];
    if (!fix) return;
    var idA = identityIdByName(session, fix.nameA), idB = identityIdByName(session, fix.nameB);
    if (idA == null || idB == null) { setStatus('Cannot undo: identity "' + (idA == null ? fix.nameA : fix.nameB) + '" is gone', 'error'); return; }
    swapForFix(session, fix.from, fix.to, idA, idB);
    idSwitchRenameForFix(st, fix);
    st.fixes.pop();
    markDirty();
    afterIdentityChange(session);
    updateIdSwitchProgress(state.currentFrame);
    setStatus('Undid the fix: ' + fix.nameA + ' ↔ ' + fix.nameB + ' swapped back on frames ' + (fix.from + 1).toLocaleString() + '–' +
        (fix.to + 1).toLocaleString(), 'success');
}

/** A select of the session's identities (by name), `name` selected: the Fix dialog's pair picker. */
function pairSelect(session, id, name) {
    return '<select id="' + id + '" class="id-switch-pair-pick">' + (session.identities || []).map(function (i) {
        return '<option value="' + escapeHtml(i.name) + '"' + (i.name === name ? ' selected' : '') + '>' + escapeHtml(i.name) + '</option>';
    }).join('') + '</select>';
}

/** An identity name in that identity's colour (the one the overlays and timeline use), when the session knows it. */
function idName(session, name) {
    var ids = (session && session.identities) || [], hit = null;
    for (var i = 0; i < ids.length; i++) if (ids[i] && ids[i].name === name) { hit = ids[i]; break; }
    var col = hit && typeof hit.color === 'string' && /^#[0-9a-f]{3,8}$|^rgb/i.test(hit.color) ? hit.color : null;
    return '<span class="id-switch-id"' + (col ? ' style="color:' + col + '"' : '') + '>' + escapeHtml(name) + '</span>';
}

/** A row's score: a cosine contrast (-4..4), to one decimal; coat-brightness scores, and results restored from older files, are summed evidence (whole numbers). */
function fmtScore(m) {
    return Math.abs(m.score) < 10 ? (Math.round(m.score * 10) / 10).toFixed(1) : String(Math.round(m.score));
}

function rowHtml(session, st, f, both) {
    var cue = f.agree ? 'both' : f.cue, key = rowKey(f), rev = isReviewed(st, f);
    // A review-list row has no score; a check's row it agrees with keeps the check's own.
    var scored = [f, f.agree].filter(function (x) { return x && x.cue !== 'review'; });
    var score = scored.map(fmtScore).join(' / ');
    var note = f.continues ? 'still swapped'
        : f.followOf != null ? 'follows the switch at ' + fmtTime(f.followOf)
        : f.kind === 'end' ? (f.cue === 'brightness' ? 'labelling changes here; earlier encounters look swapped' : 'labels change back here') : '';
    if (f.look && f.look.length) {
        // a candidate moment, not an encounter: say why it was looked at, and which side looks swapped
        note = lookNote(f.look) + (f.kind === 'end' ? ' · the labels BEFORE it look swapped' : '') +
            (f.followOf != null ? ' · follows the switch at ' + fmtTime(f.followOf) : '');
    }
    var fixed = idSwitchFixFor(st, f);
    var pj = prejudgeOfRow(st, f);
    // "too few crops" (about 4 rows in 10, mostly arrivals and tracklet changes) stays off the row: the summary counts it
    if (pj && !PREJUDGE_QUIET[pj.verdict]) note = (note ? note + ' · ' : '') + prejudgeNote(pj, fixed, st.results.image.prejudge);
    return '<div class="id-switch-row cue-' + cue + (f.agree ? ' cue-both-' + f.cue + '-' + f.agree.cue : '') +
        (f.continues || f.followOf != null ? ' is-repeat' : '') + (rev ? ' is-reviewed' : '') +
        (fixed ? ' is-fixed' : '') +
        (st.current === key ? ' is-current' : '') + '" data-frame="' + f.frame + '" data-go="' + idSwitchLeadInFrame(f, state.fps, idSwitchLeadSeconds(session)) +
        '" data-key="' + escapeHtml(key) + '">' +
        '<input type="checkbox" class="id-switch-tick" title="Reviewed"' + (rev ? ' checked' : '') + '>' +
        '<div class="id-switch-main"><div class="id-switch-line1"><span class="id-switch-time">' + fmtTime(f.frame) + '</span>' +
        '<span class="id-switch-pair">' + idName(session, f.nameA) + ' ↔ ' + idName(session, f.nameB) + '</span>' +
        (score ? '<span class="id-switch-score" title="Score">' + score + '</span>' : '') + '</div>' +
        '<div class="id-switch-line2">' + spanHtml(f) +
        (both ? ' · ' + (cue === 'both' ? (f.agree.cue === 'review' ? CUE_LABEL[f.cue] + ' · <b>on the review list</b>'
            : '<b title="' + CUE_LABEL[f.cue] + ' and ' + CUE_LABEL[f.agree.cue] + '">Both</b>') : CUE_LABEL[cue]) : '') +
        (fixed ? ' · <span class="id-switch-fixed">Fixed</span>' : '') +
        (note ? ' · ' + note : '') + '</div>' + (st.current === key ? selectedHtml(st, f) : '') + '</div></div>';
}

/** Why a row that is not a close encounter was looked at (its candidate moment's cues). */
function lookNote(cues) {
    return cues.map(function (c) {
        return c === 'ambiguity' ? 'tracker nearly chose the swap' : c === 'tracklet' ? 'input tracklet changes animal'
            : c === 'handover' ? 'a lone animal\'s track changes'
            : c === 'arrival' ? 'a second animal arrives (the one already there kept one track until here)'
            : c === 'return' ? 'an animal comes back after being out of sight'
            : c === 'videoEnd' ? 'the end of the tracking: check who is who (a swap after the last place shows only here)'
            : c === 'videoStart' ? 'every animal first in view: note who is who (a later swap is noticed against this)'
            : c === 'crossing' ? 'their 3D paths nearly cross (the tracker could have paired them either way)' : c;
    }).join(', ');
}

/**
 * What the selected row shows under its lines: the progress bar, then Fix switch… (or what was fixed, and Undo).
 * A row that stands for a place (idSwitchPlaceOf: a review-list place, or a check's row at a moment such as an
 * animal coming back) always offers the place's own fix, from the frame you are on to the end of the video:
 * unfixed, a check's row shows it as "Fix from here…" beside the check's own "Fix switch…"; once fixed, as
 * "Fix again…" (a swap that undoes itself before the next place takes two fixes), listing every fix made from it.
 */
function selectedHtml(st, f) {
    var fix = idSwitchFixFor(st, f), last = st.fixes && st.fixes.length ? st.fixes[st.fixes.length - 1] : null;
    var place = idSwitchPlaceOf(f), act;
    var two = singleCameraName(getActiveSession()) ? 'the two tracks' : 'the two identities in every view';   // what a place's fix swaps
    var placeBtn = function (label, title) { return '<button class="panel-btn id-switch-fix" data-place="1" title="' + title + '">' + label + '</button>'; };
    if (fix && place) {
        var keys = [rowKey(f)].concat(f.agree ? [rowKey(f.agree)] : []);
        var mine = (st.fixes || []).filter(function (x) { return keys.indexOf(x.key) >= 0 || keys.indexOf(x.partnerKey) >= 0; });
        act = '<span class="id-switch-fixed-note is-list">Fixed: ' + mine.map(function (x, i) {
            return (i ? 'again ' : escapeHtml(x.nameA) + ' ↔ ' + escapeHtml(x.nameB) + ' swapped ') + 'on frames ' +
                formatFrameNumber(x.from + 1) + '–' + formatFrameNumber(x.to + 1);
        }).join('; ') + '</span>' +
            placeBtn('Fix again…', 'Swap ' + two + ' again, from the frame you are on to the end of the video — for labels that swap back before the next place') +
            (mine.indexOf(last) >= 0 ? '<button class="panel-btn id-switch-undo" title="Swap the same frames back">Undo fix</button>' : '');
    } else if (fix) {
        act = '<span class="id-switch-fixed-note">Fixed: ' + escapeHtml(fix.nameA) + ' ↔ ' + escapeHtml(fix.nameB) +
            ' swapped on frames ' + (fix.from + 1).toLocaleString() + '–' + (fix.to + 1).toLocaleString() + '</span>' +
            (fix === last ? '<button class="panel-btn id-switch-undo" title="Swap the same frames back">Undo fix</button>' : '');
    } else if (!f.continues) {
        act = f.cue === 'review' ? placeBtn('Fix switch…', 'Swap ' + two + ' from the frame you are on to the end of the video — ' +
                'a dialog shows exactly which frames, before anything changes')
            : '<button class="panel-btn id-switch-fix" title="Swap these two identities over the frames this switch covers — ' +
                'a dialog shows exactly which, before anything changes">Fix switch…</button>' +
              (place ? placeBtn('Fix from here…', 'Swap ' + two + ' from the frame you are on to the end of the video — ' +
                'this place\'s own fix, for when the check\'s Fix switch… covers the wrong frames') : '');
    } else return progressHtml(f);
    // step back through the pair's earlier close encounters, for labels already swapped as the place starts
    if (place) act += '<button class="panel-btn id-switch-back" title="Already swapped when this place ' +
        'starts? Go to where these two were last close before it — press again to go further back. Then Fix from where the labels swap">' +
        '◂ Earlier encounter</button>';
    return progressHtml(f) + '<div class="id-switch-actions">' + act + '</div>';
}

/** "close 2:00.3–2:01.2 (frames 7,218–7,317) [end ⇥]": the encounter, and a jump to its end. */
function spanHtml(f) {
    var s = f.startFrame != null && f.startFrame <= f.frame ? f.startFrame : null;
    // A candidate moment (`look`) is not a close encounter: say "at", and what its end is.
    var what = f.look && f.look.length ? 'at' : 'close';
    var end = '<button class="id-switch-end" title="Jump to frame ' + (f.frame + 1).toLocaleString() +
        (f.look && f.look.length ? ', the end of this moment — where the labels after it are read'
            : ', the end of the encounter — where the animals separate and their labels are read') + '">end ⇥</button>';
    if (s == null || s === f.frame) return (what === 'at' ? 'at ' : 'close at ') + fmtTenths(f.frame) + ' (frame ' + formatFrameNumber(f.frame + 1) + ') ' + end;
    return what + ' ' + fmtTenths(s) + '–' + fmtTenths(f.frame) + ' (frames ' + formatFrameNumber(s + 1) + '–' + formatFrameNumber(f.frame + 1) + ') ' + end;
}

/**
 * (Re)render the ID Switches tab for `session` (default: the active one) and put
 * its markers on the seekbar. Cheap; called after a check, on every info-panel
 * refresh and on session switch.
 */
export function refreshIdSwitchPanel(session) {
    session = session || getActiveSession();
    syncMarkers(session);
    var host = typeof document !== 'undefined' && document.getElementById('idSwitchPanel');
    if (!host) return;
    var st = session && session._idSwitch;
    var ran = st ? ID_SWITCH_CUES.filter(function (c) { return st.results[c] && st.results[c].ok; }) : [];
    if (!ran.length) {
        host.innerHTML = trackSummaryHtml(session) + '<div class="info-section"><h3>Possible ID switches</h3><p class="table-empty id-switch-empty">' +
            (hasTrackedIdentities(session) ? 'No ID-switch check has run on this session yet.' : (singleCameraName(session) ? 'Run Track All first: the checks need tracked identities.' : 'Run Track All first: the checks need tracked identities with 3D.')) +
            '</p><div class="id-switch-run"><button class="panel-btn" data-run="menuCheckSizeSwitches">Check by body size</button>' +
            '<button class="panel-btn" data-run="menuCheckImageSwitches">Check by images…</button>' +
            '<button class="panel-btn" data-run="menuCheckBrightnessSwitches">Check by coat brightness…</button></div>' +
            imageModelLineHtml(session) + '</div>';
        setIdSwitchHighlight(null);
        wireImageModelLine(host, session, function () { refreshIdSwitchPanel(session); });
        host.querySelectorAll('[data-run]').forEach(function (b) {
            b.addEventListener('click', function () { var m = document.getElementById(b.dataset.run); if (m) m.click(); });
        });
        wireTrackSummary(host, session);
        return;
    }
    var both = ran.length >= 2, primary = listRows(st, false), all = listRows(st, true);
    var repeats = all.length - primary.length, done = primary.filter(function (m) { return isReviewed(st, m); }).length;
    var rows = st.showRepeats ? all : primary;
    host.innerHTML = trackSummaryHtml(session) +
        '<div class="info-section id-switch-head"><h3>Possible ID switches</h3>' +
        ran.map(function (c) {
            var r = st.results[c], n = countOnsets(r);
            if (c === 'review') {
                return '<div class="id-switch-summary">' + (both ? '<b>Review list:</b> ' : '') + '<b>' + n.toLocaleString('en-US') + '</b> place' +
                    (n === 1 ? '' : 's') + ' to look at</div>' + prejudgeSummaryHtml(st);
            }
            var mo = r.moments && r.moments.length;
            return '<div class="id-switch-summary">' + (both ? '<b>' + { size: 'Body size', image: 'Images', brightness: 'Coat brightness' }[c] + ':</b> ' : '') +
                encounterCount(r).toLocaleString('en-US') + ' close encounters' + (mo ? ' + ' + mo.toLocaleString('en-US') + ' moments' : '') + ' · ' +
                (n ? '<b>' + n + '</b> possible switch' + (n === 1 ? '' : 'es') : 'nothing flagged') + '</div>';
        }).join('') +
        '<details class="id-switch-about"><summary>About these flags</summary>' + aboutHtml(st, ran) + '</details>' +
        imageModelLineHtml(session) +
        '</div>' +
        '<div class="id-switch-toolbar">' +
        '<span class="id-switch-done"><b>' + done + '</b> of ' + primary.length + ' reviewed</span>' +
        '<button class="panel-btn id-switch-next" id="idSwitchNext"' + (done < primary.length ? '' : ' disabled') + '>Next unreviewed ▸</button>' +
        '<button class="panel-btn" id="idSwitchClear" title="Forget these results and remove their seekbar markers">Clear</button>' +
        (repeats ? '<label class="id-switch-repeats"><input type="checkbox" id="idSwitchRepeats"' + (st.showRepeats ? ' checked' : '') +
            '> Show ' + repeats + ' later encounter' + (repeats === 1 ? '' : 's') + ' that still look swapped</label>' : '') +
        '</div>' +
        '<div class="id-switch-list" id="idSwitchList">' +
        (rows.length ? rows.map(function (f) { return rowHtml(session, st, f, both); }).join('')
            : '<p class="table-empty">' + (ran.indexOf('review') >= 0 ? 'Nothing to review: no check flagged anything, and there is no place on the review list.'
                : 'No encounter scored below the threshold.') + '</p>') + '</div>';
    _progStale = true;                               // the list was rebuilt: re-find the selected row's bar
    wireTrackSummary(host, session);
    wireImageModelLine(host, session, function () { refreshIdSwitchPanel(session); });
    wireTrainingPrompt(host, session, function () { refreshIdSwitchPanel(session); });
    highlightRow(rows.filter(function (f) { return rowKey(f) === st.current; })[0] || null);
    var nav = st.navigate || _navigate;
    // A row lands its lead-in (1 s, 2 s on one camera) before the animals come close (data-go), so pressing play
    // shows the whole interaction — the swap happens WHILE they are close, and the encounter's own
    // frame (its end, data-frame) is after it. "end ⇥" jumps to that end instead.
    var byKey = new Map(rows.map(function (f) { return [rowKey(f), f]; }));
    var go = function (row, toEnd) {
        st.current = row.dataset.key;
        host.querySelectorAll('.id-switch-row.is-current').forEach(function (r) { r.classList.remove('is-current'); });
        host.querySelectorAll('.id-switch-pbar').forEach(function (b) { b.remove(); });
        row.classList.add('is-current');
        var f = byKey.get(row.dataset.key);
        host.querySelectorAll('.id-switch-actions').forEach(function (b) { b.remove(); });
        if (f) row.querySelector('.id-switch-main').insertAdjacentHTML('beforeend', selectedHtml(st, f));   // pops up at the selected row
        _progStale = true;
        highlightRow(f);
        if (nav) nav(parseInt(toEnd ? row.dataset.frame : row.dataset.go, 10));
        updateIdSwitchProgress(state.currentFrame);
    };
    host.querySelector('#idSwitchList').addEventListener('click', function (e) {
        var row = e.target.closest('.id-switch-row');
        if (!row || e.target.closest('.id-switch-pbar') || _scrubbing) return;    // the bar seeks (below), not re-lands
        var fixBtn = e.target.closest('.id-switch-fix');
        if (fixBtn) {
            var fr = byKey.get(row.dataset.key), asPlace = fixBtn.dataset.place === '1';
            // Fix from here / Fix again: the fix of the place the row stands for, from the frame you are on
            if (fr && asPlace) fr = idSwitchPlaceOf(fr) || fr;
            if (fr) openFixDialog(session, st, fr, asPlace);
            return;
        }
        if (e.target.closest('.id-switch-undo')) { undoLastFix(session, st); return; }
        if (e.target.closest('.id-switch-back')) { var fb = byKey.get(row.dataset.key); if (fb) stepBackToEncounter(session, st, fb); return; }
        if (e.target.classList.contains('id-switch-tick')) {
            if (e.target.checked) st.reviewed.add(row.dataset.key); else st.reviewed.delete(row.dataset.key);
            st.current = row.dataset.key;
            markDirty();                                   // the checklist is saved in the .slp
            refreshIdSwitchPanel(session);
            return;
        }
        go(row, e.target.classList.contains('id-switch-end'));
    });
    // Click or drag on the selected row's bar: go to that frame, like the transport seekbar. Moves
    // re-find the bar each time rather than holding the element, so a panel rebuilt mid-drag (an
    // info-panel refresh) cannot strand the drag on a detached node; the interval is fixed at the press.
    host.querySelector('#idSwitchList').addEventListener('pointerdown', function (e) {
        var bar = e.target.closest('.id-switch-pbar');
        if (!bar || e.button !== 0 || !nav) return;
        e.preventDefault();                                // no text selection while dragging
        var p0 = +bar.dataset.p0, p1 = +bar.dataset.p1;
        var seek = function (ev) {
            var b = host.querySelector('.id-switch-row.is-current .id-switch-pbar') || bar, r = b.getBoundingClientRect();
            if (!(r.width > 0)) return;
            var x = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
            var fr = Math.round(p0 + x * (p1 - p0));
            if (fr === _scrubTo) return;
            _scrubTo = fr;
            nav(fr);
            updateIdSwitchProgress(fr);                     // the bar follows the pointer, not the decode
        };
        var up = function () {
            window.removeEventListener('pointermove', seek);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
            setTimeout(function () { _scrubbing = false; }, 0);   // swallow the click that ends this press
        };
        _scrubbing = true; _scrubTo = null;
        seek(e);
        window.addEventListener('pointermove', seek);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
    });
    host.querySelector('#idSwitchNext').addEventListener('click', function () {
        var list = Array.from(host.querySelectorAll('.id-switch-row')), at = list.findIndex(function (r) { return r.dataset.key === st.current; });
        for (var i = 1; i <= list.length; i++) {
            var r = list[(at + i + list.length) % list.length];
            if (!r.classList.contains('is-reviewed')) {        // the next listed row not yet ticked, wrapping
                go(r); r.scrollIntoView({ block: 'nearest' }); return;
            }
        }
    });
    host.querySelector('#idSwitchClear').addEventListener('click', function () {
        clearIdSwitchResults(session);
        setStatus('Cleared the ID-switch results and markers', 'success');
    });
    var rep = host.querySelector('#idSwitchRepeats');
    if (rep) rep.addEventListener('change', function () { st.showRepeats = rep.checked; refreshIdSwitchPanel(session); });
}
