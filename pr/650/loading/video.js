/**
 * video.js - Video decoding and multi-view playback for mv-gui
 *
 * OnDemandVideoDecoder: Hybrid decoder that uses HTML5 <video> for instant loading
 * and WebCodecs + mp4box.js for frame-accurate on-demand decoding.
 * VideoController: Synchronized multi-view playback controller with overlay support.
 *
 * Dependencies: mp4box.all.min.js (MP4Box)
 */

import { shouldIgnoreShortcut } from '../ui/keyboard-target.js?v=3433edcfa2a1';
import { diagnoseUnplayableVideo } from './video-codec-diagnosis.js?v=3433edcfa2a1';
import { readBlobRange, guardedRangeSource, createReadWatch, isWatchedReadFailure, FILE_RECHECK_MS } from './cold-read-guard.js?v=3433edcfa2a1';

// ---------------------------------------------------------------------------
// Logging helper
// ---------------------------------------------------------------------------
export function videoLog(msg, level) {
    level = level || "log";
    if (typeof window !== "undefined" && window.logMessage) {
        window.logMessage("[video] " + msg, level);
    } else {
        if (level === "error") {
            console.error("[video] " + msg);
        } else if (level === "warn") {
            console.warn("[video] " + msg);
        } else {
            console.log("[video] " + msg);
        }
    }
}

var videoReadListener = null;

/**
 * Who to tell when a decoder's file stops being readable (`failing` true), when a
 * frame or Play runs into that again, and when it can be read again (false).
 * The app has one (ui/video-read-status.js), for the status bar.
 * @param {?function(OnDemandVideoDecoder, boolean): void} fn
 */
export function setVideoReadListener(fn) {
    videoReadListener = fn;
}

var videoDiedListener = null;

/**
 * Who to tell when the browser's player gives up on shown views' videos, though their
 * files read, and whether playback goes on without it (`_playOnWithoutVideos`). One for
 * the page, not a VideoController callback: the app makes a controller in more than one
 * place. ui/video-read-status.js says it in the status bar.
 * @param {?function(Array<Object>, boolean): void} fn  the views, and whether it goes on
 */
export function setVideoDiedListener(fn) {
    videoDiedListener = fn;
}

/**
 * How far (CSS px) the pointer may get from the second press of an
 * Alt+double-click, at any moment before the release, and still reset the
 * zoom. The drag deadzone in `ui/interaction.js` (`_onDragMove`) is the same
 * 3 CSS px: at that distance an Alt+press on a pose has become an Alt+drag of
 * the whole pose, and a reset on top of it would be a second action nobody
 * asked for.
 */
const ALT_DOUBLE_SLOP = 3;

/**
 * True for the second press of a left double-click with Alt (Option on a Mac)
 * and no other modifier held — SLEAP 1.6.5's "clear zoom" gesture, which
 * checks `event.modifiers() == Qt.AltModifier`. `detail` is the browser's
 * click count, so a triple-click counts too, as in Qt.
 * @param {MouseEvent} e
 * @returns {boolean}
 */
function isAltDoubleClick(e) {
    return !!e && e.button === 0 && e.detail >= 2 && !!e.altKey &&
        !e.ctrlKey && !e.metaKey && !e.shiftKey;
}

function notifyVideoRead(decoder, failing) {
    if (!videoReadListener) return;
    try { videoReadListener(decoder, failing); }
    catch (e) { console.error('[video] read listener failed:', e); }
}

// mediabunny reads ahead, and rethrows a failed read-ahead nobody is waiting for "so it
// doesn't get swallowed" (its ReadOrchestrator.runWorker). When a file goes away at the
// wrong moment that is an uncaught error in the console, for a failure the file's watch
// has already dealt with. Only those: anything else stays uncaught.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('unhandledrejection', function (ev) {
        if (isWatchedReadFailure(ev.reason)) ev.preventDefault();
    });
}

/** A paused-stepping decode stream with no request for this long is closed (OnDemandVideoDecoder._mbGetFrame). */
export const STEP_CURSOR_IDLE_MS = 3000;

/**
 * Frames decoded and kept per backward step (OnDemandVideoDecoder._decodeBackChunk):
 * a step back must decode from the keyframe anyway, so it keeps up to this many
 * frames ending at the target and the next steps back are cache hits. Capped at
 * 40% of the decoder's frame cache (`_backChunkSize`), which the budget sets to
 * FRAME_CACHE_MIN–FRAME_CACHE_MAX frames. `window.LUCID_STEP_BACK_CHUNK`
 * overrides it; 0 or 1 turns it off.
 */
export const STEP_BACK_CHUNK = 24;

/**
 * After landing on a frame by a jump (not a step), wait this long and, if no
 * other frame was asked for meanwhile, decode the chunk before it in the
 * background so even the FIRST step back is a cache hit (OnDemandVideoDecoder._mbGetFrame).
 */
export const STEP_BACK_WARM_MS = 250;

/*
 * Playback gets its hardware video decoders first.
 *
 * Chrome lends a browser only so many hardware video decoders at once (~24
 * measured with VA-API on Intel Arc and AMD); past that it refuses with "too
 * many decoders" (status 206) and decodes in software. The playback `<video>`s
 * and the WebCodecs decoders that paused stepping opens (the step stream, the
 * back-step chunk and its prefetch, previews; up to 3 per camera) draw on the
 * same count. A `<video>` takes its decoder when it loads, and again when it
 * resumes after Chrome suspended it while paused (which frees its decoder), on
 * the seek or play that starts playback. If stepping decoders hold the slots
 * then, that `<video>` plays in software for as long as it plays: on an
 * 8-camera project with 6 users on one GPU, 7–8 of a user's 8 `<video>`s went
 * to software, ~2 cores each user, and every user drew 17–23 frames/s instead
 * of 37–38.
 *
 * So a `<video>` claims its decoder before stepping can (`claimPlaybackDecoders`):
 * from a load until `canplay`, and from the start of playback until every shown
 * `<video>` plays. A claim closes every stepping decoder open on the page
 * (`closeStepDecoders`), and none opens while a claim is open
 * (`waitForPlaybackClaims`, in front of every stepping decoder:
 * `_gateStepDecoders`, `_decodeRangeInternal`). Paused stepping never waits on
 * this: no claim is open while paused with the videos loaded. (Measured in
 * Chrome on a Mac, 8 cameras: each playback `<video>` picks a decoder at least
 * 8 times in 16 play/pause cycles, not only when it loads.)
 */
var stepDecoders = new Set();   // open stepping decoders (mediabunny's decoder wrappers, or VideoDecoders), page-wide
var playbackClaims = 0;
var claimsDone = null;          // promise resolved when the last open claim is released
var claimsDoneResolve = null;
var forcedCloses = 0;           // how many times a claim closed a stepping decoder (peekFrame: was that the failure?)

/** Longest a claim holds stepping off: a `<video>` that never answers must not stop stepping for good. */
export const PLAYBACK_CLAIM_MAX_MS = 10000;

/**
 * Hold off stepping decoders while a `<video>` gets its decoder, closing every
 * one open now. Returns the release function (safe to call more than once);
 * the claim also ends by itself after PLAYBACK_CLAIM_MAX_MS
 * (`window.LUCID_PLAYBACK_CLAIM_MAX_MS` overrides it, for tests).
 * @returns {function(): void}
 */
export function claimPlaybackDecoders() {
    if (playbackClaims++ === 0) {
        claimsDone = new Promise(function (resolve) { claimsDoneResolve = resolve; });
    }
    closeStepDecoders();
    var released = false;
    var maxMs = (typeof window !== 'undefined' && window.LUCID_PLAYBACK_CLAIM_MAX_MS > 0) ? window.LUCID_PLAYBACK_CLAIM_MAX_MS : PLAYBACK_CLAIM_MAX_MS;
    var timer = setTimeout(function () { releasePlaybackClaim(); }, maxMs);
    return releasePlaybackClaim;
    function releasePlaybackClaim() {
        if (released) return;
        released = true;
        clearTimeout(timer);
        if (--playbackClaims === 0) {
            var resolve = claimsDoneResolve;
            claimsDone = null;
            claimsDoneResolve = null;
            resolve();
        }
    }
}

/** Resolves once no playback claim is open (at once, without a tick, when none is). */
function waitForPlaybackClaims() {
    if (!claimsDone) return null;
    return (async function () { while (claimsDone) await claimsDone; })();
}

/**
 * Close every stepping decoder open on the page. Their owners' step streams,
 * prefetches and warm-ups are released first (`releaseStepCursor`), so the next
 * step opens a new stream rather than reading a closed one; anything else
 * reading one (a back-step chunk in flight, a preview) ends in an error its
 * caller handles.
 */
function closeStepDecoders() {
    if (stepDecoders.size === 0) return;
    forcedCloses++;
    var all = Array.from(stepDecoders);
    stepDecoders.clear();
    var owners = new Set();
    all.forEach(function (d) { if (d._lucidOwner) owners.add(d._lucidOwner); });
    owners.forEach(function (o) { try { o.releaseStepCursor(); } catch (_) { /* ignore */ } });
    all.forEach(function (d) { try { d.close(); } catch (_) { /* already closed by an error */ } });
}

/** Count `dec` (anything with close()) as an open stepping decoder of `owner` until it is closed; close() becomes idempotent. */
function trackStepDecoder(dec, owner) {
    dec._lucidOwner = owner || null;
    var close = dec.close, closed = false, released = false;
    // Its slot is given back once: at close(), or as soon as it fails (`_lucidReleaseSlot`).
    dec._lucidReleaseSlot = function () {
        if (released) return;
        released = true;
        stepDecoders.delete(dec);
        if (!dec._lucidKept) recentCloses.push(nowMs());
        if (recentCloses.length > 256) recentCloses.splice(0, recentCloses.length - 256);
        var waiting = slotWaiters;
        slotWaiters = [];
        waiting.forEach(function (w) { w(); });
    };
    dec.close = function () {
        if (closed) return;
        closed = true;
        // close first: a pooled decoder's real one is parked during it (`_lucidKept`), and
        // then its slot is still taken, so no close is noted for `stepDecodersFreed`
        try { return close.apply(dec, arguments); } finally { dec._lucidReleaseSlot(); }
    };
    stepDecoders.add(dec);
    return dec;
}

/*
 * Playback keeps its decoders on resume too, not only on the first play.
 *
 * Paused, Chrome suspends a `<video>` after a while (it frees its decoder), and
 * the next Play's pre-play seek takes one again, under the claim. On an Arc B50
 * VM (Chrome 158, VA-API), 6 users of 8 H.264 cameras each, 5 of the 12 such
 * re-takes were refused (status 206) and those users' `<video>`s played on in
 * software (37 refusals; 25 of the 48 in software at the end). With the
 * back-step prefetch off, 0 of 11 were. At those Plays LUC3D held 16 stepping
 * decoders (8 with the prefetch off), and 16 + 8 `<video>`s is still within
 * Chrome's ~24: so the slots of the
 * decoders the claim had just closed were not free yet. Chrome frees them
 * later, in its GPU process, the later the busier it is; with one user, no
 * re-take was refused. LUC3D seeks and plays a playback `<video>` only at Play,
 * under the claim (tests/e2e/_diag-playback-resume-decoders.mjs logs each one).
 *
 * So LUC3D plans with HW_DECODER_SLOTS (16) slots, not Chrome's ~24, and keeps
 * one per loaded `<video>` free. On that VM, at 6 users: 16 kept all 48
 * `<video>`s on VA-API to the end (0 refused) at 34–38 drawn/s, against 9 of 48
 * with 24 (as with no fix), with no clear slowdown of held back-steps. So:
 *  - stepping holds at most `stepDecoderBudget()` decoders at once (slots -
 *    videos: 8 at 8 cameras, 1 per camera; no cap once that is fewer than the
 *    videos, past 8 cameras, where a jump needs one per camera and the videos
 *    cannot all stay on hardware anyway). A stepping decoder asked for at
 *    the budget first makes room (`freeStepDecoderSlot`: the step stream idle
 *    longest, else a back-step prefetch), then waits for one to close; after
 *    STEP_BUDGET_WAIT_MS it opens anyway, as before;
 *  - Play's pre-play seeks wait until at most that many stepping decoders have
 *    closed in the last DECODER_FREE_MS (`stepDecodersFreed`), counting a closed
 *    decoder's slot as taken until then. After ordinary stepping that is no
 *    wait (the claim closes at most the budget); right after a burst of back-
 *    steps, up to DECODER_FREE_MS.
 */
/**
 * Hardware decoder slots LUC3D plans with: Chrome lends ~24 per browser with VA-API
 * (Intel Arc B50, AMD), but frees a closed decoder's slot late, and 16 is what kept
 * every playback `<video>` on hardware (see above). `window.LUCID_HW_DECODER_SLOTS`
 * overrides it.
 */
export const HW_DECODER_SLOTS = 16;
/** Longest a stepping decoder waits for a slot under the budget before opening anyway. */
export const STEP_BUDGET_WAIT_MS = 2000;
/** How long a closed stepping decoder's hardware slot is counted as still taken (`stepDecodersFreed`). `window.LUCID_DECODER_FREE_MS` overrides it. */
export const DECODER_FREE_MS = 500;
var recentCloses = [];            // when stepping decoders closed (nowMs), newest last
// Every loaded <video>, shown or not (an off-screen session's too): a paused one Chrome has
// not suspended yet still holds its decoder, and nothing here can tell which.
var playbackVideos = new Set();   // OnDemandVideoDecoders with a loaded <video> (each may hold a decoder)
var reservedStepDecoders = 0;     // being made right now (counted against the budget)
var slotWaiters = [];             // resolved when a stepping decoder closes

/**
 * Most stepping decoders open at once on this page: the hardware slots the loaded
 * `<video>`s leave (see above). No cap (Infinity) when that is fewer than the
 * `<video>`s (past 8 cameras): a jump decodes every camera at once, and with one
 * stepping decoder per camera the `<video>`s cannot all stay on hardware anyway,
 * so a cap would only slow stepping, on every platform.
 */
export function stepDecoderBudget() {
    var w = typeof window !== 'undefined' ? window : {};
    var slots = w.LUCID_HW_DECODER_SLOTS > 0 ? Math.floor(w.LUCID_HW_DECODER_SLOTS) : HW_DECODER_SLOTS;
    var videos = playbackVideos.size;
    return slots - videos >= Math.max(1, videos) ? slots - videos : Infinity;
}

function stepBudgetFull() {
    return stepDecoders.size + reservedStepDecoders >= stepDecoderBudget();
}

/**
 * Make room for one stepping decoder: close the step stream idle longest (any
 * camera's), else cancel a back-step prefetch. Both reopen as needed. Returns
 * whether it closed anything (its decoder closes a moment later).
 */
function freeStepDecoderSlot() {
    if (closeOldestParked()) return true;
    var owners = new Set();
    stepDecoders.forEach(function (d) { if (d._lucidOwner) owners.add(d._lucidOwner); });
    var idle = null;
    owners.forEach(function (o) {
        var c = o._stepCursor;
        if (c && c.timer && (!idle || c.idleSince < idle._stepCursor.idleSince)) idle = o;
    });
    if (idle) { idle._closeStepStream(); return true; }
    var fetching = null;
    // only a prefetch that holds a decoder: cancelling one still waiting for its
    // decoder frees nothing (it just gives up its place)
    stepDecoders.forEach(function (d) {
        var j = d._lucidJob, o = d._lucidOwner;
        if (!fetching && j && j.kind === 'prefetch' && o && o._backPrefetch === j) fetching = o;
    });
    if (fetching) { fetching._cancelBackPrefetch(); return true; }
    return false;
}

/*
 * Which job a stepping decoder is made for. mediabunny's sample sink asks for
 * its decoder (`_createDecoder`, gated by `_gateStepDecoders`) synchronously
 * inside `samples()` / `getSample()`, so `openStepStream` sets this around that
 * call and the gate takes it before its first await. A job whose `cancelled`
 * is set while its request waits for a slot makes no decoder; an `optional`
 * job, one no step waits on (`peekFrame`'s previews), waits for a slot however
 * long it takes, never opening past the budget. Not the back-step prefetch:
 * held back-steps need it, and made optional they took 16.4 s for 30 instead
 * of 13.9 s with decoding slowed (playback-resume-keeps-hw-decoders.mjs).
 *
 * Without this (measured, tests/e2e/_diag-step-decoder-count.mjs): a step
 * stream closed, or a prefetch cancelled, while its request waited still made
 * its decoder once a slot came free, or after STEP_BUDGET_WAIT_MS past the
 * budget, and that decoder was closed at once, unread.
 */
var openingJob = null;
var gateStats = { made: 0, dropped: 0, openedAnyway: 0, openedAnywayCancelled: 0 };

/*
 * mediabunny's VideoDecoderWrapper class, which the gate builds stepping
 * decoders with (pooled ones: see STEP_DECODER_PARK_MS). It is not exported.
 * It used to be learnt from each camera's first decoder, which mediabunny's own
 * `_createDecoder` made: a plain WebCodecs decoder, never parked. So the first
 * jump or drag after a project opened closed all 8 cameras' decoders and made
 * new ones at once, the churn reuse is there to stop. Measured (Arc B50 VM, 3
 * users x 8 HEVC cameras, tests/e2e/_diag-step-decoder-count.mjs): those 8
 * closes, within ~300 ms of the first drag, were where most of the 5-8 "too
 * many decoders in use" refusals per user that reuse left came from (4-14 per
 * user there; with one plain decoder per page, 2: one refused decoder, at that
 * drag).
 *
 * So it is learnt once for the page, with no WebCodecs decoder
 * (`probeStepWrapper`): `_createDecoder` is asked with a tagged copy of the
 * track's config, which only `StepWrapperProbe`, a registered mediabunny
 * CustomVideoDecoder that decodes nothing, supports; mediabunny then builds
 * its wrapper around that instead of a VideoDecoder. If that cannot be done
 * (a mediabunny bump), the page's first decoder is a plain one again. The
 * track's `getDecoderConfig` returns the tagged copy only during that one call;
 * nothing else asks this track for it then (mediabunny's `canDecode` reads the
 * backing's config, and the image check's `ui/image-embedder.js` opens its own
 * tracks). Measured: 8 cameras opened at once reach their first frame no later
 * than before (median 42 ms either way, headless Chromium, 8 runs each). While
 * the class is being learnt (`stepWrapperLearning`) other cameras wait for it,
 * at most STEP_BUDGET_WAIT_MS. A class of another arity is never used
 * (`stepWrapperUnknown`), and then every decoder goes through `_createDecoder`.
 */
var stepWrapper = null;
var stepWrapperLearning = null;   // a promise while the class is being learnt
var stepWrapperUnknown = false;
var STEP_WRAPPER_PROBE_KEY = '__lucidStepWrapperProbe';
var StepWrapperProbe = null;      // registered once (mediabunny keeps the list for the page)
var stepWrapperProbes = 0;        // wrappers built around the probe (tests)

/**
 * mediabunny's wrapper class for `sink` (whose `_createDecoder` was `create`),
 * learnt without making a WebCodecs decoder (see above), or null.
 */
async function probeStepWrapper(sink, track, create) {
    var mb = await import('mediabunny');
    if (typeof mb.registerDecoder !== 'function' || typeof mb.CustomVideoDecoder !== 'function') return null;
    if (!StepWrapperProbe) {
        StepWrapperProbe = class extends mb.CustomVideoDecoder {
            static supports(codec, config) { return !!(config && config[STEP_WRAPPER_PROBE_KEY] === true); }
            async init() {}
            async decode() {}
            async flush() {}
            close() {}
        };
        mb.registerDecoder(StepWrapperProbe);
    }
    var config = await track.getDecoderConfig();
    if (!config) return null;
    var tagged = Object.assign({}, config);
    Object.defineProperty(tagged, STEP_WRAPPER_PROBE_KEY, { value: true });
    var own = Object.prototype.hasOwnProperty.call(track, 'getDecoderConfig'), prev = track.getDecoderConfig;
    track.getDecoderConfig = function () { return Promise.resolve(tagged); };
    var dec;
    try {
        dec = await create.call(sink, function (sample) { try { sample.close(); } catch (_) { /* ignore */ } }, function () {});
    } finally {
        if (own) track.getDecoderConfig = prev; else delete track.getDecoderConfig;
    }
    var C = dec && dec.constructor;
    var probed = !!(dec && dec.customDecoder instanceof StepWrapperProbe);
    try { if (dec) dec.close(); } catch (_) { /* ignore */ }
    if (!probed || typeof C !== 'function' || C.length !== 6) return null;
    stepWrapperProbes++;
    return C;
}

/** Whether mediabunny's wrapper class has been learnt, and how (tests). */
export function stepWrapperState() {
    return { learnt: !!stepWrapper, probes: stepWrapperProbes, unknown: stepWrapperUnknown };
}

/**
 * Open a mediabunny stream (`open()` calls `sink.samples(...)` or `sink.getSample(...)`)
 * for `job` (see above). A stream that fails closes its decoder (`job.dec`): mediabunny
 * 1.30 closes a stream's decoder only when the stream ends, and a failed packet read
 * (a file gone, a share dropped) left it open, counted against the budget until Play.
 * Measured (tests/e2e/video-file-gone.mjs, one camera's file gone): 16 stepping
 * decoders open with a budget of 14, so every request waited STEP_BUDGET_WAIT_MS.
 */
function openStepStream(job, open) {
    openingJob = job;
    var r;
    try { r = open(); } finally { openingJob = null; }
    var failed = function (e) {
        var d = job.dec;
        job.dec = null;
        if (d) { try { d.close(); } catch (_) { /* closed by its error */ } }
        throw e;
    };
    if (r && typeof r.then === 'function') return r.then(null, failed);
    if (r && typeof r.next === 'function') {
        var next = r.next;
        r.next = function () { return next.apply(r, arguments).then(null, failed); };
    }
    return r;
}

/**
 * Counts since load (tests, benches): stepping decoders `made`, requests
 * `dropped` because their job was cancelled while they waited, and requests
 * that `openedAnyway` past the budget after STEP_BUDGET_WAIT_MS
 * (`openedAnywayCancelled`: of those, ones whose job was already cancelled).
 */
export function stepGateStats() {
    return Object.assign({}, gateStats);
}

function nowMs() {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Resolves once at most `stepDecoderBudget()` stepping decoders have closed in
 * the last DECODER_FREE_MS, i.e. once the slots of the decoders closed before
 * that are taken to be free again (see above). At once when that already holds.
 * @returns {Promise<void>|null} null when there is nothing to wait for
 */
export function stepDecodersFreed() {
    var w = typeof window !== 'undefined' ? window : {};
    var freeMs = w.LUCID_DECODER_FREE_MS >= 0 ? +w.LUCID_DECODER_FREE_MS : DECODER_FREE_MS;
    var budget = stepDecoderBudget();
    var now = nowMs();
    while (recentCloses.length && recentCloses[0] <= now - freeMs) recentCloses.shift();
    if (recentCloses.length <= budget) return null;
    // the (n - budget)th oldest close must age out: then at most `budget` are left
    var waitMs = recentCloses[recentCloses.length - budget - 1] + freeMs - now;
    return new Promise(function (resolve) { setTimeout(resolve, Math.max(0, Math.ceil(waitMs)) + 1); });
}

/** Resolves when a stepping decoder closes, or after `ms`. */
function stepDecoderSlotChange(ms) {
    return new Promise(function (resolve) {
        var t = setTimeout(done, ms);
        slotWaiters.push(done);
        function done() { clearTimeout(t); resolve(); }
    });
}

/*
 * A refused decoder waits and asks WebCodecs again; it does not fall back at once.
 * Chrome refuses a WebCodecs decoder when its hardware slots are full ("Decoder
 * initialization failed, too many decoders in use"; HEVC on Linux has no
 * software decoder to give instead). A refused decoder is closed by its error,
 * so it is never parked, and its camera has no decoder left to reuse. Each
 * fallback asked for another slot at once: the step cursor's failure decoded
 * the frame alone (`be.getFrame`, a new decoder), and that failure seeked a
 * `<video>` (getFrame's HTML5 path), which takes a decoder too. So the camera
 * asked for a new decoder at every step, always at the limit. Measured (Arc B50
 * VM, 3 users x 8 HEVC cameras, 90 s of random actions,
 * tests/e2e/_diag-step-decoder-count.mjs): on main, 4 of 24 users went on like
 * this for the rest of the run, 257-490 refusals each, 680 decoders made
 * against 40-180 for the others.
 *
 * Now a refusal (`noteDecoderRefusal`, from the decoder's error in the gate):
 *  - closes the oldest parked decoder: a slot nothing is using;
 *  - holds every new stepping decoder on the page off for REFUSAL_HOLD_MS,
 *    doubled at each refusal in a row up to REFUSAL_HOLD_MAX_MS (the slots of
 *    decoders that just closed free a moment later), and a frame that decodes
 *    ends the streak;
 *  - getFrame asks WebCodecs again after the hold instead of decoding the frame
 *    alone or seeking a `<video>`, for up to REFUSAL_RETRY_MS; only then the
 *    `<video>`, so a frame is always shown in the end. A step the user has
 *    moved past (`getFrame`'s `stillWanted`) stops asking and paints nothing;
 *  - a preview gives up (no `<video>` for it).
 */
/** First hold on new stepping decoders after a refusal; doubled at each refusal in a row. `window.LUCID_REFUSAL_HOLD_MS` overrides it. */
export const REFUSAL_HOLD_MS = 250;
/** Longest hold after refusals in a row. */
export const REFUSAL_HOLD_MAX_MS = 1000;
/** How long getFrame asks WebCodecs again after refusals before seeking the `<video>`. `window.LUCID_REFUSAL_RETRY_MS` overrides it. */
export const REFUSAL_RETRY_MS = 3000;
var refusals = { last: -Infinity, streak: 0, count: 0, retried: 0, html5: 0, superseded: 0 };

/** Whether `e` is Chrome refusing a decoder because its hardware slots are full. */
export function isDecoderRefusal(e) {
    var m = e && (e.message || (typeof e === 'string' ? e : ''));
    return typeof m === 'string' && /too many decoders/i.test(m);
}

function refusalHoldMs() {
    var w = typeof window !== 'undefined' ? window : {};
    var base = w.LUCID_REFUSAL_HOLD_MS >= 0 ? +w.LUCID_REFUSAL_HOLD_MS : REFUSAL_HOLD_MS;
    return Math.min(Math.max(base, REFUSAL_HOLD_MAX_MS), base * Math.pow(2, Math.max(0, refusals.streak - 1)));
}

/** A decoder was refused (see above). */
function noteDecoderRefusal() {
    refusals.count++;
    refusals.streak++;
    refusals.last = nowMs();
    closeOldestParked();
}

/** How long new stepping decoders are still held off after the last refusal (ms, 0 when not). */
function refusalHoldLeft() {
    if (!refusals.streak) return 0;
    return Math.max(0, refusals.last + refusalHoldMs() - nowMs());
}

/** Counts since load (tests, benches): refusals, getFrame's retries, `<video>` fallbacks after them, steps given up as moved past. */
export function decoderRefusalStats() {
    return { refused: refusals.count, retried: refusals.retried, html5: refusals.html5, superseded: refusals.superseded, streak: refusals.streak };
}

/** Stepping decoders open on the page right now (tests, benches). */
export function openStepDecoderCount() {
    return stepDecoders.size;
}

/*
 * Stepping decoders are reused, not closed and opened again. Every jump, drag
 * position and back-step chunk opens a new mediabunny stream, and each stream
 * asked for a new WebCodecs VideoDecoder and closed its old one: ~11 a second
 * per user while dragging. Chrome counts a closed decoder's hardware slot as
 * taken until its GPU process has torn it down, later the busier it is, so
 * with the budget respected a new decoder was still refused (H.264, HEVC:
 * "too many decoders in use") or, for AV1 on Linux, silently given software
 * dav1d. Measured on an EVO-X2 (3 users x 8 AV1 cameras, random seeking,
 * tests/e2e/_diag-step-decoder-count.mjs): a decoder made while this page's
 * open plus recently closed (500 ms) stepping decoders were 0-7 was never in
 * software; at 16 or more, 38 % were.
 * With reuse, same runs: 0 in software per user instead of 24-330 (EVO-X2,
 * AV1), and 5-8 "too many decoders" refusals per user instead of 29-679
 * (Arc B50 VM, HEVC).
 *
 * So a stepping stream's VideoDecoder, when its stream closes, is reset() and
 * parked (`parkedDecoders`) for STEP_DECODER_PARK_MS, and the next stream that
 * needs one configures a parked one (any camera's: configure() takes any
 * config) instead of making one. Chrome re-initializes the same platform
 * decoder, so no slot is freed or taken. A parked decoder is still an open
 * stepping decoder: it counts against the budget, room-making closes it first,
 * and Play's claim closes it.
 */
/** How long a stepping decoder is kept for reuse after its stream closed. */
export const STEP_DECODER_PARK_MS = 3000;
var parkedDecoders = [];          // { real, entry } newest last; each `entry` is tracked in stepDecoders
var pooledMakes = { made: 0, reused: 0 };

function reuseOff() {
    var w = typeof window !== 'undefined' ? window : {};
    return w.LUCID_STEP_DECODER_REUSE === false;
}

/** Take a parked real decoder (preferring `owner`'s), or null. */
function takeParkedDecoder(owner) {
    for (var pass = 0; pass < 2; pass++) {
        for (var i = parkedDecoders.length - 1; i >= 0; i--) {
            var p = parkedDecoders[i];
            if (pass === 0 && p.owner !== owner) continue;
            parkedDecoders.splice(i, 1);
            clearTimeout(p.timer);
            p.entry._lucidKept = true;          // handed on, not closed: no close to note
            p.entry._lucidReleaseSlot();
            if (p.real.state === 'closed') continue;
            return p.real;
        }
    }
    return null;
}

function hasParkedDecoder() {
    return parkedDecoders.some(function (p) { return p.real.state !== 'closed'; });
}

/** Close the oldest parked decoder (room-making). Whether there was one. */
function closeOldestParked() {
    var p = parkedDecoders[0];
    if (!p) return false;
    p.entry.close();
    return true;
}

/**
 * A VideoDecoder stand-in for mediabunny's wrapper: the real decoder is a
 * parked one (`takeParkedDecoder`) or a new one, and close() parks it (reset)
 * unless it failed. Only what mediabunny 1.30's VideoDecoderWrapper uses:
 * configure, decode, flush, decodeQueueSize, close.
 */
function makePooledDecoderClass(RealDecoder, owner) {
    return function PooledVideoDecoder(init) {
        var self = this, real = takeParkedDecoder(owner), holder;
        if (real) {
            pooledMakes.reused++;
            holder = real._lucidHolder;
        } else {
            pooledMakes.made++;
            holder = { cur: null };
            real = new RealDecoder({
                output: function (f) { if (holder.cur) holder.cur.output(f); else f.close(); },
                error: function (e) { if (holder.cur) holder.cur.error(e); },
            });
            real._lucidHolder = holder;
        }
        holder.cur = init;
        var mine = true;
        this.configure = function (c) { return real.configure(c); };
        this.decode = function (chunk) { return real.decode(chunk); };
        this.flush = function () { return real.flush(); };
        Object.defineProperty(this, 'decodeQueueSize', { get: function () { return real.decodeQueueSize; } });
        Object.defineProperty(this, 'state', { get: function () { return mine ? real.state : 'closed'; } });
        this.close = function () {
            if (!mine) return;
            mine = false;
            holder.cur = null;
            if (real.state !== 'configured' || claimsDone) { try { real.close(); } catch (_) { /* failed */ } return; }
            try { real.reset(); } catch (_) { try { real.close(); } catch (_) { /* ignore */ } return; }
            if (self._lucidWrapper) self._lucidWrapper._lucidKept = true;   // its slot passes to the parked entry
            var p = { real: real, owner: owner, timer: null, entry: null };
            p.entry = trackStepDecoder({
                close: function () {
                    clearTimeout(p.timer);
                    var i = parkedDecoders.indexOf(p);
                    if (i >= 0) parkedDecoders.splice(i, 1);
                    try { real.close(); } catch (_) { /* already closed */ }
                },
            }, null);
            p.timer = setTimeout(function () { p.entry.close(); }, STEP_DECODER_PARK_MS);
            parkedDecoders.push(p);
        };
    };
}

/** Stepping VideoDecoders made and reused since load (tests, benches). */
export function stepDecoderReuseStats() {
    return { made: pooledMakes.made, reused: pooledMakes.reused, parked: parkedDecoders.length };
}

/** Whether a playback claim is open right now (tests, benches). */
export function playbackClaimOpen() {
    return playbackClaims > 0;
}

/**
 * Decoded-frame cache budget, in MB, shared by the views on screen
 * (`VideoController._applyFrameCacheBudget`). Every decoder caches decoded
 * frames as ImageBitmaps for paused stepping, and those are big: 8 MB each at
 * 1680×1200. With 17 cameras at the old fixed 60 frames apiece that was ~8 GB
 * alive at once, and Chrome then spent 62–69% of the main thread
 * garbage-collecting — grid playback at ~5 redraws/s, steps at ~170 ms. Each
 * decoder now gets `budget / (sum of the shown views' frame sizes)` frames,
 * within [FRAME_CACHE_MIN, FRAME_CACHE_MAX]: 19 frames for those 17 cameras
 * (2.6 GB), 60 for one solo'd camera or for 8 cameras at 1280×1024. Measured
 * on that project, grid mode (sweep table in MODULES.md `loading/video.js`):
 * stepping stops garbage-collecting below ~5 GB of cached frames, playback
 * below ~3.3 GB, and under 12 frames held back-stepping falls off.
 * `window.LUCID_FRAME_CACHE_MB` overrides it.
 */
export const FRAME_CACHE_BUDGET_MB = 2560;
/** Most frames a decoder caches: the old fixed size, still what a few small views get. */
export const FRAME_CACHE_MAX = 60;
/**
 * Fewest frames a decoder caches, budget or not: below this the backward
 * chunk (40% of the cache, `_backChunkSize`) is too short to step back through
 * without a keyframe decode every few frames.
 */
export const FRAME_CACHE_MIN = 12;

/**
 * Frames per decoder so that views of these frame sizes stay within
 * `budgetMB` together, clamped to [FRAME_CACHE_MIN, FRAME_CACHE_MAX].
 * @param {number} budgetMB
 * @param {number[]} frameBytes - one decoded frame's bytes per view (w × h × 4)
 * @returns {number}
 */
export function frameCacheFrames(budgetMB, frameBytes) {
    var total = 0;
    for (var i = 0; i < frameBytes.length; i++) total += frameBytes[i] > 0 ? frameBytes[i] : 0;
    if (!(total > 0)) return FRAME_CACHE_MAX;
    var n = Math.floor(budgetMB * 1024 * 1024 / total);
    return Math.max(FRAME_CACHE_MIN, Math.min(FRAME_CACHE_MAX, n));
}

/**
 * `releaseFrames()` every decoder of these views — for a SESSION going off
 * screen (another session loaded over it). `VideoController._shownViews` only
 * sees the active session's views, so without this each loaded session keeps
 * its full caches: measured on 3 open 8-camera sessions, 3.1 GB of ImageBitmaps
 * held for the two not shown (GPU-backed, but counted by V8 as external
 * memory), and Track All on the third took 79–96 s instead of ~24 s, most of it
 * in back-to-back full GCs. Coming back re-decodes the current frame.
 * @param {Array} views
 */
export function releaseViewsFrames(views) {
    (views || []).forEach(function (v) {
        var d = v && v.decoder;
        if (d && typeof d.releaseFrames === 'function') d.releaseFrames();
    });
}

/** Index of the frame nearest timestamp `t` in the sorted `times` (within half a frame), or -1. */
function frameNearTime(times, t) {
    var lo = 0, hi = times.length - 1;
    while (lo < hi) { var m = (lo + hi) >> 1; if (times[m] < t) lo = m + 1; else hi = m; }
    if (lo > 0 && Math.abs(times[lo - 1] - t) < Math.abs(times[lo] - t)) lo--;
    var half = times.length > 1 ? (times[times.length - 1] - times[0]) / (times.length - 1) / 2 : Infinity;
    return Math.abs(times[lo] - t) <= half ? lo : -1;
}

/**
 * `src` (an ImageBitmap, VideoFrame or `<video>`) as a new ImageBitmap `width`
 * px wide, aspect kept; full size when `width` is missing or not smaller.
 */
export function scaledBitmap(src, width) {
    var w = src.displayWidth || src.videoWidth || src.width;
    var h = src.displayHeight || src.videoHeight || src.height;
    if (!(width > 0) || !(w > width) || !(h > 0)) return createImageBitmap(src);
    return createImageBitmap(src, {
        resizeWidth: Math.round(width),
        resizeHeight: Math.max(1, Math.round(h * width / w)),
        resizeQuality: "medium",
    });
}

/**
 * Resolve once a playing `el`'s media time has moved on (its first `timeupdate`:
 * frames decoded), or after `ms`. Never rejects. Not requestVideoFrameCallback:
 * registering it on every view changes how Chrome presents them (startPlayback).
 */
function playedOn(el, ms) {
    return new Promise(function (resolve) {
        if (!el || el.paused) { resolve(); return; }   // play() failed: nothing to wait for
        var t = el.currentTime;
        var timer = setTimeout(done, ms);
        function onTime() { if (el.currentTime !== t || el.paused) done(); }
        function done() {
            clearTimeout(timer);
            el.removeEventListener('timeupdate', onTime);
            el.removeEventListener('pause', done);
            resolve();
        }
        el.addEventListener('timeupdate', onTime);
        el.addEventListener('pause', done);
    });
}

/** Resolve on `el`'s next `type` event; reject on its `error` or after `ms` (5 s). */
function mediaEvent(el, type, ms) {
    return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { done(); reject(new Error(type + " timed out")); }, ms || 5000);
        function ok() { done(); resolve(); }
        function bad() { done(); reject(new Error("video error")); }
        function done() {
            clearTimeout(timer);
            el.removeEventListener(type, ok);
            el.removeEventListener("error", bad);
        }
        el.addEventListener(type, ok);
        el.addEventListener("error", bad);
    });
}

/** How long seekVideoFrame waits, after `seeked`, for the seek's frame to be presented. */
export var HTML5_FRAME_WAIT_MS = 1000;

/**
 * Seek `el` to `time` and resolve once `drawImage(el)` gives the frame there:
 * after `seeked` AND the seek's `requestVideoFrameCallback`. True once `seeked`
 * fired; false on a video error or no `seeked` within `seekMs` (5 s).
 *
 * `seeked` alone is not enough: Chrome fires it before the new frame reaches the
 * element's compositor, and a `drawImage` in between paints the frame the seek
 * LEFT. On Linux CI (Chrome, two test files at a time) html5-step-mid-frame got
 * the previous frame on about 1 step in 60, forward and back. The seek's
 * video-frame callback is the moment that frame becomes the one drawn.
 *
 * - The callback is registered BEFORE the seek starts, so a frame presented
 *   before `seeked` still counts. One that comes before `seeked` more than a
 *   frame from `time` is a frame still on its way from the old position (just
 *   after playback) and is skipped. Firefox's `mediaTime` echoes the seek
 *   target, which passes.
 * - No wait without `requestVideoFrameCallback`, in a hidden page (its callbacks
 *   run in rendering steps, which a hidden page does not take; the page going
 *   hidden mid-wait ends it), or when `time` is already `currentTime` (Chrome
 *   fires `seeked` but presents no frame).
 * - A frame that never comes ends the wait HTML5_FRAME_WAIT_MS after `seeked`,
 *   with a warning: long past the few-ms lag behind the stale picture, so the
 *   fallback does not bring it back. Measured: the callback comes 7–17 ms after
 *   the seek starts in Chromium on macOS, with and without load, on every seek
 *   that moves `currentTime`, the same frame's included.
 */
export function seekVideoFrame(el, time, fps, seekMs) {
    return new Promise(function (resolve) {
        var doc = typeof document !== "undefined" ? document : null;
        var period = fps > 0 ? 1 / fps : 1 / 30;
        var waitFrame = typeof el.requestVideoFrameCallback === "function"
            && !(doc && doc.visibilityState === "hidden")
            && el.currentTime !== time;
        var seeked = false, framed = !waitFrame, done = false;
        var rvfcId = null, frameTimer = null, seekTimer = null;
        function finish(ok) {
            if (done) return;
            done = true;
            el.removeEventListener("seeked", onSeeked);
            el.removeEventListener("error", onError);
            if (doc && waitFrame) doc.removeEventListener("visibilitychange", onVisibility);
            if (rvfcId != null && typeof el.cancelVideoFrameCallback === "function") el.cancelVideoFrameCallback(rvfcId);
            clearTimeout(seekTimer);
            clearTimeout(frameTimer);
            resolve(ok);
        }
        function settle() { if (seeked && framed) finish(true); }
        function onFrame(now, md) {
            rvfcId = null;
            if (done) return;
            if (seeked || !md || !(Math.abs(md.mediaTime - time) > period)) {
                framed = true;
                settle();
            } else {
                rvfcId = el.requestVideoFrameCallback(onFrame);
            }
        }
        function onSeeked() {
            seeked = true;
            if (!framed) {
                frameTimer = setTimeout(function () {
                    videoLog("No video frame " + HTML5_FRAME_WAIT_MS + " ms after the seek to "
                        + time.toFixed(4) + " s; drawing the <video> anyway", "warn");
                    finish(true);
                }, HTML5_FRAME_WAIT_MS);
            }
            settle();
        }
        function onError() { finish(false); }
        function onVisibility() {
            if (doc.visibilityState !== "hidden") return;
            framed = true;
            settle();
        }
        el.addEventListener("seeked", onSeeked);
        el.addEventListener("error", onError);
        if (waitFrame) {
            rvfcId = el.requestVideoFrameCallback(onFrame);
            if (doc) doc.addEventListener("visibilitychange", onVisibility);
        }
        seekTimer = setTimeout(function () { finish(false); }, seekMs || 5000);
        el.currentTime = time;
    });
}

/**
 * How long `_getFrameHTML5` waits for a `<video>` to get to a frame while its file
 * still reads, asking the file every HTML5_FILE_CHECK_MS (`_whileFileReads`).
 */
const HTML5_WAIT_LIMIT_MS = 20000;
const HTML5_FILE_CHECK_MS = 5000;

/**
 * Whether mp4box's `onReady` info describes a FRAGMENTED MP4, whose samples are
 * listed in the fragments still to come rather than in the moov. `isFragmented`
 * is mp4box's own answer (the moov has an `mvex`); a video track whose duration
 * is 0 says the same thing about a file that answer misses.
 */
export function isFragmentedInfo(info) {
    if (!info) return false;
    if (info.isFragmented) return true;
    var track = (info.tracks || []).find(function (t) { return t.type === 'video'; });
    return !!track && !(track.duration > 0);
}

/**
 * The mp4box samples whose bytes lie inside a file of `fileSize` bytes. A
 * truncated fragmented MP4's last moof can list samples past its end.
 */
export function samplesInFile(samples, fileSize) {
    var out = [];
    for (var i = 0; i < samples.length; i++) {
        var smp = samples[i];
        if (!(smp.offset >= 0 && smp.size >= 0) || smp.offset + smp.size <= fileSize) out.push(smp);
    }
    return out;
}

/** Sum of mp4box sample durations (track timescale units). */
export function sumSampleDurations(samples) {
    var total = 0;
    for (var i = 0; i < samples.length; i++) total += samples[i].duration || 0;
    return total;
}

// ---------------------------------------------------------------------------
// OnDemandVideoDecoder
// ---------------------------------------------------------------------------
/**
 * When a `<video>` shows an MP4's first frame, in seconds of its own clock.
 *
 * Usually 0, but not always. With B-frames (stored out of order) the first one is
 * stamped a frame or two late, and an "edit list" in the file says to start there. A
 * file without one starts late (ffmpeg's `empty_moov` without `delay_moov`, or
 * `-use_editlist 0`: 0.067 s at 30 fps). One cut without encoding it again starts
 * early: it holds the frames from the keyframe before the cut, which no player shows
 * (`ffmpeg -ss 1 -c copy`: -0.2 s). Playback that took the clock times the frame rate
 * for the frame number drew those pictures 2 frames behind their poses, and 6 ahead.
 *
 * From the file, as the players do it (Chrome 159 and WebKit 26.6 agree on twelve
 * layouts). Not from mediabunny's frame times: it leaves out the edit list of a
 * fragmented file, campy's kind, and is 2 frames off there.
 * @param {Array<{cts: number}>} samples  in stored order
 * @param {object} trak  mp4box's track box
 */
export function firstFrameTime(samples, trak, timescale, movieTimescale) {
    var first = Infinity;
    for (var i = 0; i < samples.length && i < 64; i++) first = Math.min(first, samples[i].cts);   // reordering reaches 16 back at most
    if (!(timescale > 0) || !isFinite(first)) return 0;
    var edits = (trak && trak.edts && trak.edts.elst && trak.edts.elst.entries) || [], wait = 0, start = 0;
    for (var e = 0; e < edits.length; e++) {
        if (edits[e].media_time !== -1) { start = edits[e].media_time; break; }
        if (movieTimescale > 0) wait += edits[e].segment_duration / movieTimescale;   // nothing shown for so long
    }
    return wait + (first - start) / timescale;
}

export class OnDemandVideoDecoder {
    constructor(options = {}) {
        this.cacheSize = options.cacheSize || 30;
        this.lookahead = options.lookahead || 5;
        this._onProgress = (options && typeof options.onProgress === 'function') ? options.onProgress : null;
        this.onProgress = null; // settable field; read by _emitProgress
        this.cache = new Map();
        this.samples = [];
        this.keyframeIndices = [];
        this.decoder = null;
        this.config = null;
        this.videoTrack = null;
        this.mp4boxFile = null;
        this.url = null;
        this.fileSize = 0;
        this.supportsRangeRequests = false;
        this.isDecoding = false;
        this.pendingFrame = null;
        this.CHUNK_SIZE = 1024 * 1024; // 1 MB
        // Read size after skipping more than a chunk of a fragment's mdat
        // (_nextFragmentOffset): room for the next moof (~0.5 KB per second of
        // 60 fps video; a bigger one costs one more read) without reading much
        // of the next mdat.
        this.FRAGMENT_PROBE_SIZE = 8 * 1024;

        // HTML5 video element for fast loading and fallback frame extraction
        this._videoEl = null;
        this._videoReady = false;
        this._offCanvas = null;
        this._offCtx = null;
        this._mp4Initialized = false;
        this._mp4InitPromise = null;
        this._html5SeekLock = null; // Prevent concurrent HTML5 seeks
        this._html5Moved = false;   // <video> played or frame-start-seeked since _getFrameHTML5 last positioned it
        this._frameLimit = null; // frames in a truncated fragmented MP4 (see _initMp4box), else null
        this._firstTime = 0;     // when the <video> shows frame 0, in s (see firstFrameTime)
        this._mbBackend = null; // Optional mediabunny frame-accurate backend (issue #115)
        this._mbUnavailable = null; // why there is no _mbBackend: { reason: 'codec'|'init', ... } (see _initMediabunny)
        this._stepCursor = null; // open decode stream for paused forward steps (see _mbGetFrame)
        this._keySink = null;    // mediabunny EncodedPacketSink: which keyframe a frame needs
        this._peekEl = null;     // peekFrame's own <video> (HTML5 path), never the playback one
        this._peekSource = null; // the File / URL _peekEl is loaded with (switchSource changes this.file)
        this._peekLock = null;   // serializes _peekHTML5's seeks of _peekEl
        this._readWatch = null;  // whether this.file can be read right now (see fileUnreadable)
        this._playCheck = null;  // interval asking the file while playing (_checkWhilePlaying)

        // Source reference for mp4box lazy init
        this._source = null;
    }

    /**
     * Await the <video> element's load; if the browser rejects the file, try to
     * say WHY (video-codec-diagnosis.js reads the codec from the MP4 and checks
     * it against this browser) and throw that instead of a bare "error code 4".
     * The diagnosis is attached as `err.codecDiagnosis`; the original error is
     * `err.cause`. Undiagnosable failures (corrupt file, …) rethrow unchanged.
     */
    async _awaitPlayable(metadataPromise, source) {
        try {
            await metadataPromise;
        } catch (loadErr) {
            var diag = null;
            try { diag = await diagnoseUnplayableVideo(source); } catch (e) { /* keep the original error */ }
            if (!diag) throw loadErr;
            videoLog('Cannot play ' + diag.codecName + ' video: ' + diag.message, 'error');
            var err = new Error(diag.message);
            err.codecDiagnosis = diag;
            err.cause = loadErr;
            throw err;
        }
    }

    async init(source) {
        this._source = source;

        // --- Phase 1: Instant load via HTML5 <video> element ---
        this._videoEl = document.createElement("video");
        playbackVideos.add(this);   // counts against the stepping budget (stepDecoderBudget)
        this._videoEl.muted = true;
        this._videoEl.playsInline = true;
        this._videoEl.preload = "auto";

        // Set up event listeners BEFORE setting src to avoid race condition.
        // Wait for 'canplay' (not just 'loadedmetadata') so the first frame is available to draw.
        // Read the error off the ELEMENT this listener was attached to, not
        // off `self._videoEl`. `close()` clears `src` and calls `load()`, which
        // fires a last `error` event — asynchronously, by which time `close()`
        // has already nulled `self._videoEl`, so reading through `self` threw
        // `Cannot read properties of null` out of an event handler. The
        // `once: true` listener outlives a successful load, so every decoder
        // that is closed rather than garbage-collected hits this.
        var el = this._videoEl;
        var metadataPromise = new Promise(function (resolve, reject) {
            if (el.readyState >= 3) {
                resolve();
                return;
            }
            el.addEventListener("canplay", function () { resolve(); }, { once: true });
            el.addEventListener("error", function () {
                var err = el.error;
                var msg = err ? ("Video error code " + err.code + ": " + (err.message || "unknown")) : "Browser could not load video";
                reject(new Error(msg));
            }, { once: true });
        });

        // Now set the src (triggers loading). The <video> gets its decoder
        // before any stepping decoder on the page can (claimPlaybackDecoders):
        // the claim lasts until canplay, by when its first frame is decoded.
        var releaseClaim = claimPlaybackDecoders();
        try {
            this._watchFile(source);
            if (source instanceof Blob || source instanceof File) {
                this.file = source;
                this.sourceType = "file";
                this.fileSize = source.size;
                this.supportsRangeRequests = true;
                this._videoEl.src = URL.createObjectURL(source);
            } else if (typeof source === "string") {
                this.url = source;
                this.sourceType = "url";
                this._videoEl.src = source;
                // Probe for file size and range support (non-blocking, don't delay metadata)
                try {
                    var headResp = await fetch(source, { method: "HEAD" });
                    if (headResp.ok) {
                        var acceptRanges = headResp.headers.get("Accept-Ranges");
                        this.supportsRangeRequests = acceptRanges === "bytes";
                        var contentLength = headResp.headers.get("Content-Length");
                        this.fileSize = contentLength ? parseInt(contentLength, 10) : 0;
                    }
                } catch (e) {
                    videoLog("HEAD request failed: " + e.message, "warn");
                }
            } else {
                throw new Error("Unsupported source type");
            }

            // Wait for video metadata (browser parses moov natively - very fast)
            this._emitProgress({ phase: 'canplay', ratio: 0 });
            await this._awaitPlayable(metadataPromise, source);
            this._emitProgress({ phase: 'canplay', ratio: 1 });
        } finally {
            releaseClaim();
        }
        var self = this;
        el.addEventListener("error", function () { self._onVideoElError(el); });

        var width = this._videoEl.videoWidth;
        var height = this._videoEl.videoHeight;
        var duration = this._videoEl.duration;

        // Use 30fps as default estimate; will be corrected once mp4box parses moov
        var fps = 30;
        this._fps = fps;
        var totalFrames = Math.round(duration * fps);

        // Create offscreen canvas for HTML5 frame capture
        this._offCanvas = document.createElement("canvas");
        this._offCanvas.width = width;
        this._offCanvas.height = height;
        this._offCtx = this._offCanvas.getContext("2d");

        // Build pseudo video track info for compatibility
        this.videoTrack = {
            video: { width: width, height: height },
            codec: "html5",
            timescale: fps,
            duration: Math.round(duration * fps),
        };
        this.config = {
            codec: "html5",
            codedWidth: width,
            codedHeight: height,
        };

        // Build pseudo-samples (frame index -> timing info)
        this.samples = new Array(totalFrames);
        for (var i = 0; i < totalFrames; i++) {
            this.samples[i] = {
                index: i,
                cts: Math.round(i * 1000000 / fps),
                duration: Math.round(1000000 / fps),
                is_sync: false,
                offset: 0,
                size: 0,
            };
        }

        // Mark estimated keyframes every ~1 second
        var kfInterval = Math.max(1, Math.round(fps));
        this.keyframeIndices = [];
        for (var j = 0; j < totalFrames; j += kfInterval) {
            this.samples[j].is_sync = true;
            this.keyframeIndices.push(j);
        }
        if (totalFrames > 0) {
            this.samples[0].is_sync = true;
            if (this.keyframeIndices[0] !== 0) {
                this.keyframeIndices.unshift(0);
            }
        }

        this._videoReady = true;

        // Initialize mp4box for frame-accurate WebCodecs decoding.
        // Without this, HTML5 fallback uses frameIndex/30 which drifts on non-30fps video.
        try {
            await this._initMp4box();
        } catch (e) {
            videoLog("MP4Box init failed (HTML5 fallback will be used): " + e.message, "warn");
            this._emitProgress({ phase: 'mp4box', error: e });
        }

        // Frame-accurate mediabunny backend (issue #115). HTML5
        // `<video>.currentTime` seeking is NOT frame-accurate — it can return a
        // frame a whole GOP behind the one requested, so the pose overlay ends
        // up drawn on a stale video frame. mediabunny (via sleap-io.js's
        // MediaBunnyVideoBackend) seeks + decodes exact frames via WebCodecs.
        // ON BY DEFAULT — only per-frame stepping/seeking (getFrame) goes
        // through mediabunny; playback still uses the HTML5 element, and any
        // init/decode failure falls back to the HTML5 path transparently. To
        // force the old (frame-inaccurate) HTML5 seek, set
        //   localStorage.LUCID_VIDEO_BACKEND = 'html5'   (then reload)
        // or window.LUCID_VIDEO_BACKEND = 'html5' before loading a session.
        this._mbUnavailable = null;
        if (this._mediabunnyEnabled() && (source instanceof Blob || source instanceof File)) {
            try {
                await this._initMediabunny(source);
            } catch (e) {
                videoLog("Mediabunny backend init failed (HTML5 seek will be used): " + e.message, "warn");
                this._mbBackend = null;
                this._mbUnavailable = { reason: 'init', message: e.message };
            }
        }

        if (this._readWatch) this._readWatch.arm();

        videoLog("Video loaded: " + width + "x" + height + " " + this.samples.length + " frames @ " + this._fps.toFixed(2) + "fps (" + (this.fileSize / 1048576).toFixed(1) + " MB)"
            + (this._mbBackend ? " [mediabunny frame-accurate]" : ""));
    }

    /**
     * True while this decoder's file can't be read: it was moved or changed, or its
     * share dropped. A cloud file still downloading only gets here once a read has
     * failed every retry (cold-read-guard.js `createReadWatch`).
     *
     * While it holds, `getFrame` and `peekFrame` give a picture only if they can
     * give the right one: a decoded frame already held or still readable, and
     * otherwise null at once, with no second decode and no `<video>` fallback. The
     * `<video>` cannot help. Measured on a real file moved away: in Chrome 156 a seek
     * it can't serve hangs, with `seeked` never fired and no error for ~30 s; in
     * WebKit 26.6 `seeked` fires at once; in Firefox 155 `error` does (code 3). In
     * all three, drawing it then gives the picture it last showed. A read that works
     * ends it, by itself: rechecks run every FILE_RECHECK_MS.
     */
    get fileUnreadable() {
        return !!(this._readWatch && this._readWatch.failing);
    }

    /** Watch `source` (a File) from now on. Not armed yet: reads made while opening it keep all their retries. */
    _watchFile(source) {
        this._checkWhilePlaying(false);
        if (this._readWatch) this._readWatch.stop();
        var self = this;
        this._readWatch = source instanceof Blob ? createReadWatch(source, {
            onChange: function (failing, err) { self._onFileReadChange(failing, err); },
        }) : null;
    }

    _onFileReadChange(failing, err) {
        var name = (this.file && this.file.name) || 'video';
        if (failing) {
            videoLog("Cannot read " + name + " (" + (err && err.message) + "): no picture for frames not already decoded", "error");
        } else {
            videoLog(name + " can be read again");
            // Nothing here came from the time it was away, but start clean: from
            // now on every frame comes from the file.
            for (var entry of this.cache) {
                if (entry[1] && typeof entry[1].close === "function") entry[1].close();
            }
            this.cache.clear();
            // Whatever the `<video>`s were left doing, start them clean too: a seek
            // hanging, given up (_reviveVideoEl), or parked on the old picture with
            // `currentTime` at the frame asked for, where in WebKit seeking to that
            // same frame again shows nothing new (measured).
            this._html5Moved = true;
            if (this._videoEl) this._videoEl.load();
            this._releasePeek();
        }
        notifyVideoRead(this, failing);
    }

    /**
     * A `<video>` that gave up reading stays dead, its seeks unanswered, until it
     * is loaded again (measured in Chrome 156: after ~30 s of failed reads it fires
     * `error`, code 2, PIPELINE_ERROR_READ; before that it comes back by itself).
     * Never draw one: from then on it taints any canvas it touches, for good, and
     * `new VideoFrame(el)` throws. `load()` cures that too.
     */
    _reviveVideoEl() {
        var el = this._videoEl;
        if (!el || !el.error) return;
        this._html5Moved = true;
        el.load();
    }

    /**
     * The playback `<video>` failed: is the file why? If it is gone, the element
     * comes back with it. If it reads and the element gave up reading (code 2), load
     * it now. Any other code (a decode error could come straight back on loading)
     * waits for whoever next needs the element.
     */
    _onVideoElError(el) {
        var watch = this._readWatch;
        if (el !== this._videoEl || !watch || !watch.armed || !el.error) return;
        var code = el.error.code, self = this;
        watch.check().then(function (readable) {
            if (readable && code === 2 && el === self._videoEl) self._reviveVideoEl();
        });
    }

    /**
     * Wait for `waiting` (a `mediaEvent` of the `<video>`), giving up as soon as the
     * file doesn't read. On a file that reads a slow seek is only slow (a busy machine,
     * a share over a VPN), and to give up on it would leave the view blank until the
     * next step, hence HTML5_WAIT_LIMIT_MS rather than the 5 s it was.
     */
    _whileFileReads(waiting) {
        var watch = this._readWatch;
        if (!watch) return waiting;
        return new Promise(function (resolve, reject) {
            var timer = null, done = false;
            function finish(fn, value) { done = true; clearTimeout(timer); fn(value); }
            function askLater() {
                timer = setTimeout(function () {
                    watch.check().then(function (readable) {
                        if (done) return;
                        if (readable) askLater();
                        else finish(reject, new Error("its file can't be read"));
                    });
                }, HTML5_FILE_CHECK_MS);
            }
            waiting.then(function (v) { finish(resolve, v); }, function (e) { finish(reject, e); });
            askLater();
        });
    }

    /**
     * While playing, ask the file itself every FILE_RECHECK_MS. Nothing else would
     * tell: a `<video>` whose file is gone plays on from what it has read, with no
     * event, and then stops short with nothing said (measured in Chrome 156: `error`
     * only 64 s later).
     */
    _checkWhilePlaying(on) {
        if (this._playCheck) { clearInterval(this._playCheck); this._playCheck = null; }
        var watch = this._readWatch;
        if (!on || !watch) return;
        watch.check();
        this._playCheck = setInterval(function () { watch.check(); }, FILE_RECHECK_MS);
    }

    /**
     * Whether to use the frame-accurate mediabunny backend (issue #115).
     * DEFAULT ON — only an explicit `LUCID_VIDEO_BACKEND` of `'html5'` (or
     * `'legacy'`) opts back out to the old HTML5 `<video>` seek. Read from
     * `window` first, then `localStorage`. Note: `localStorage` is per-origin,
     * so a default-off approach would silently disable the fix on any origin
     * where the flag wasn't set (e.g. a PR preview vs localhost) — hence
     * default-on with an explicit opt-out.
     */
    _mediabunnyEnabled() {
        try {
            var v = null;
            if (typeof window !== 'undefined' && window.LUCID_VIDEO_BACKEND) {
                v = String(window.LUCID_VIDEO_BACKEND).toLowerCase();
            } else if (typeof localStorage !== 'undefined') {
                var ls = localStorage.getItem('LUCID_VIDEO_BACKEND');
                if (ls) v = String(ls).toLowerCase();
            }
            return !(v === 'html5' || v === 'legacy');
        } catch (e) {
            // localStorage may throw in some sandboxes — default to the fix.
            return true;
        }
    }

    /**
     * Initialize the mediabunny frame-accurate backend for this source and adopt
     * its authoritative frame count / fps. Leaves the HTML5 `<video>` element in
     * place for playback + as the getFrame fallback.
     */
    async _initMediabunny(source) {
        var SIO = (typeof window !== 'undefined') ? window.SleapIO : null;
        var Backend = SIO && SIO.MediaBunnyVideoBackend;
        if (!Backend || typeof Backend.fromBlob !== 'function') {
            throw new Error('MediaBunnyVideoBackend unavailable (sleap-io.js not loaded)');
        }
        var name = (source && source.name) ? source.name : 'video.mp4';
        // Through the cold-read guard rather than mediabunny's own BlobSource:
        // a File in a cloud-synced folder (Google Drive for desktop) reads
        // parts not downloaded yet as errors or zeros, and every seek into an
        // unvisited part of a video is such a read (see cold-read-guard.js).
        this._mbBackend = typeof Backend.fromRangeSource === 'function'
            ? await Backend.fromRangeSource(guardedRangeSource(source, { watch: this._readWatch }), name, { cacheSize: this.cacheSize })
            : await Backend.fromBlob(source, name, { cacheSize: this.cacheSize });

        // Adopt mediabunny's authoritative frame count + fps. Keep `this.samples`
        // as the frame-count carrier the rest of the class reads (`.length`),
        // resizing it to match so bounds checks and the timeline agree.
        var n = this._mbBackend.numFrames;
        if (this._frameLimit != null && n > this._frameLimit) n = this._frameLimit;   // see _initMp4box: frames past a truncated file's end
        if (n && n !== this.samples.length) {
            var resized = new Array(n);
            for (var i = 0; i < n; i++) {
                resized[i] = this.samples[i] || { index: i, is_sync: false, offset: 0, size: 0 };
            }
            this.samples = resized;
        }
        if (this._mbBackend.fps && this._mbBackend.fps > 0) {
            this._fps = this._mbBackend.fps;
        }

        // Demuxing is not decoding: Firefox 157 reads an HEVC file's index fine
        // (so the backend above initializes) but has no WebCodecs HEVC decoder,
        // so EVERY decode then failed and fell back to the <video> seek anyway —
        // 1,544 "decode failed, falling back" warnings in one 8-camera stepping
        // run. Ask once. The frame count and fps adopted above are container
        // metadata and stay.
        var undecodable = await this._mbCannotDecode(this._mbBackend);
        if (undecodable) {
            try { this._mbBackend.close(); } catch (_) {}
            this._mbBackend = null;
            this._mbUnavailable = undecodable;
            videoLog("This browser cannot decode " + (undecodable.codecString || undecodable.codec || 'this codec')
                + " with WebCodecs: stepping uses <video> seeks instead", "warn");
            return;
        }
        this._gateStepDecoders(this._mbBackend);
        videoLog("Mediabunny ready: " + n + " frames, fps=" + (this._fps ? this._fps.toFixed(2) : '?')
            + " (frame-accurate decode)");
    }

    /**
     * Every decoder the backend's sample sink opens — the step stream, the
     * back-step chunk and prefetch, `getFrame`'s and `peekFrame`'s single
     * decodes: all are mediabunny `VideoSampleSink` streams, and each opens its
     * own WebCodecs decoder through `_createDecoder` — waits while a playback
     * claim is open and counts as a stepping decoder until closed (see
     * `claimPlaybackDecoders`). A claim opening while one was being made closes
     * it again and makes another once the claim is over.
     */
    _gateStepDecoders(be) {
        var sink = be && be.sink;
        if (!sink || typeof sink._createDecoder !== 'function' || sink._lucidGated) return;
        // The claim check and `new VideoDecoder` must happen in one synchronous
        // step: mediabunny's _createDecoder awaits canDecode() (a
        // VideoDecoder.isConfigSupported round trip) and the track's decoder config
        // first, and a claim opening in between (Play from a promise continuation:
        // the seekbar's resume, say) saw a decoder made anyway. So the class
        // _createDecoder builds with is learnt first (`stepWrapper`: once for the
        // page, with no WebCodecs decoder), and decoders are built here, right after the
        // check, with the class it returned (mediabunny 1.30's VideoDecoderWrapper,
        // `(onSample, onError, codec, decoderConfig, rotation, timeResolution)`,
        // the arguments _createDecoder passes it). A class of another arity (a
        // mediabunny bump) keeps going through _createDecoder.
        var track = sink._track;
        if (track && typeof track.canDecode === 'function') {
            var canDecode = track.canDecode, asked = null;   // cannot change: ask once
            track.canDecode = function () { return asked || (asked = canDecode.apply(track, arguments)); };
        }
        var create = sink._createDecoder, owner = this;
        sink._createDecoder = async function (onSample, onError) {
            // The job this stream was opened for (`openStepStream`): mediabunny calls this
            // synchronously from samples() / getSample(), so it is read before any await.
            var job = openingJob;
            openingJob = null;
            var t0 = Date.now(), freedAt = -Infinity, waitedForClass = false;
            var gone = function () { return job && job.cancelled; };
            // Under the budget (stepDecoderBudget), or waited STEP_BUDGET_WAIT_MS for it (not an
            // optional job: a preview, which no step waits on). One room-making per
            // 250 ms: a closed stream's decoder closes a moment later.
            var budgetOk = function () {
                if (!stepBudgetFull()) return true;
                if (stepWrapper && track && !reuseOff() && hasParkedDecoder()) return true;   // reuses a parked one: no new slot
                if (Date.now() - t0 >= STEP_BUDGET_WAIT_MS && !(job && job.optional)) {
                    gateStats.openedAnyway++;
                    if (job && job.cancelled) gateStats.openedAnywayCancelled++;
                    return true;
                }
                if (Date.now() - freedAt > 250 && freeStepDecoderSlot()) freedAt = Date.now();
                return false;
            };
            for (;;) {
                // A stream closed while it waited (the step stream moved on, a prefetch was
                // cancelled, a claim closed it) makes no decoder: nothing would read it.
                if (gone()) { gateStats.dropped++; throw new Error('stepping decoder no longer wanted'); }
                var wait = waitForPlaybackClaims();
                if (wait) { await wait; t0 = Date.now(); continue; }
                // a decoder was just refused: the slots are full whatever the budget says (noteDecoderRefusal)
                var hold = refusalHoldLeft();
                if (hold > 0) { await new Promise(function (r) { setTimeout(r, Math.min(hold, 50)); }); continue; }
                if (!budgetOk()) { await stepDecoderSlotChange(50); continue; }
                // another camera is making the page's first one (see `stepWrapper`): wait for it, but
                // not past STEP_BUDGET_WAIT_MS (then make one through _createDecoder, as before)
                if (!stepWrapper && !stepWrapperUnknown && stepWrapperLearning && track && !waitedForClass) {
                    var waitT0 = Date.now();
                    await Promise.race([stepWrapperLearning, new Promise(function (r) { setTimeout(r, STEP_BUDGET_WAIT_MS); })]);
                    if (Date.now() - waitT0 >= STEP_BUDGET_WAIT_MS) waitedForClass = true;
                    continue;
                }
                var dec;
                // A decoder that fails gives its slot back at once: the browser has closed it
                // (a WebCodecs error closes the decoder), but nothing may call close() on it.
                // Refused HEVC decoders fail this way (Chrome on Linux has no software HEVC
                // decoder), and each one kept a slot: 8 of them filled the budget, and every
                // stepping decoder after them waited STEP_BUDGET_WAIT_MS, ~2 s per step.
                var failed = { dec: null, yes: false };
                var onErr = (function (failed) {
                    return function (e) {
                        failed.yes = true;
                        if (isDecoderRefusal(e)) noteDecoderRefusal();
                        if (failed.dec) failed.dec._lucidReleaseSlot();
                        return onError.apply(this, arguments);
                    };
                })(failed);
                if (stepWrapper && track) {
                    var Wrapper = stepWrapper;
                    var config = await track.getDecoderConfig();
                    if (claimsDone || gone() || !budgetOk()) continue;
                    if (reuseOff() || typeof globalThis.VideoDecoder !== 'function') {
                        dec = new Wrapper(onSample, onErr, track.codec, config, track.rotation, track.timeResolution);
                    } else {
                        // the wrapper's `new VideoDecoder` gets a pooled one (see STEP_DECODER_PARK_MS)
                        var RealVD = globalThis.VideoDecoder, made = null;
                        var Pooled = makePooledDecoderClass(RealVD, owner);
                        globalThis.VideoDecoder = function (init) { made = new Pooled(init); return made; };
                        try {
                            dec = new Wrapper(onSample, onErr, track.codec, config, track.rotation, track.timeResolution);
                        } finally { globalThis.VideoDecoder = RealVD; }
                        if (made) made._lucidWrapper = dec;
                    }
                } else {
                    var learning = !stepWrapper && !stepWrapperUnknown && !stepWrapperLearning && !!track, learnt = null;
                    if (learning) {
                        stepWrapperLearning = new Promise(function (resolve) { learnt = resolve; });
                        var probed = null;
                        try { probed = await probeStepWrapper(sink, track, create); } catch (_) { probed = null; }
                        if (probed) {
                            stepWrapper = probed;
                            stepWrapperLearning = null;
                            learnt();
                            continue;   // and make a pooled one
                        }
                    }
                    reservedStepDecoders++;
                    try {
                        dec = await create.call(this, onSample, onErr);
                        var C = dec && dec.constructor;
                        if (learning) {
                            if (typeof C === 'function' && C.length === 6) stepWrapper = C;
                            else stepWrapperUnknown = true;
                        }
                    } finally {
                        reservedStepDecoders--;
                        if (learning) { stepWrapperLearning = null; learnt(); }
                    }
                }
                if (!claimsDone && !gone()) {
                    gateStats.made++;
                    failed.dec = trackStepDecoder(dec, owner);
                    failed.dec._lucidJob = job;
                    if (job) job.dec = failed.dec;
                    if (failed.yes) failed.dec._lucidReleaseSlot();
                    return failed.dec;
                }
                try { dec.close(); } catch (_) { /* ignore */ }
            }
        };
        sink._lucidGated = true;
    }

    /**
     * `{ reason: 'codec', codec, codecString }` when this browser's WebCodecs
     * reports it cannot decode the backend's video track, else null. Uses
     * mediabunny's `canDecode()` — `VideoDecoder.isConfigSupported` on the
     * track's full decoder config (codec string + hvcC/avcC description).
     * Measured (verify/seek-probe.html, barcode clips): false for HEVC in
     * Firefox 157 (whose decode then throws "cannot be decoded by this
     * browser"); true for H.264 there and for HEVC + H.264 in Chrome, Brave and
     * Safari. A check that cannot be asked (no `canDecode`, or it throws)
     * answers null: the per-frame fallback in getFrame still covers a failure.
     */
    async _mbCannotDecode(be) {
        try {
            var track = be && be.input && await be.input.getPrimaryVideoTrack();
            if (!track || typeof track.canDecode !== 'function') return null;
            if (await track.canDecode()) return null;
            var codecString = null;
            try { codecString = await track.getCodecParameterString(); } catch (_) { /* name only */ }
            return { reason: 'codec', codec: track.codec || null, codecString: codecString };
        } catch (e) {
            return null;
        }
    }

    _emitProgress(event) {
        var fn = this.onProgress || this._onProgress;
        if (typeof fn !== 'function') return;
        try {
            fn(event);
        } catch (e) {
            console.warn('[OnDemandVideoDecoder onProgress callback threw]:', e);
        }
    }

    /**
     * Background mp4box initialization for WebCodecs precise decoding.
     * Does not block the UI - video is already usable via HTML5 element.
     *
     * A FRAGMENTED MP4 (what campy writes by default: `empty_moov` +
     * `frag_keyframe`, so a crash leaves the file readable up to its last
     * fragment) lists its samples in the fragments (`moof`/`trun`), not in the
     * `moov`, and its `moov` says duration 0. mp4box fires `onReady` as soon as
     * the `moov` is parsed, so stopping there counted only the fragments in the
     * first chunk: a 1,200-frame 60 fps rig video loaded as 420 frames at 21 fps
     * (420 / the `<video>` element's 20 s). So for a fragmented file the scan
     * goes on to the end of the file and the fps comes from the sample
     * durations. It jumps over `mdat` payloads (`_nextFragmentOffset`), and
     * `createFile(false)` lets mp4box drop media bytes it was handed, since
     * this pass never extracts a sample. A regular MP4 still stops at
     * `onReady`. Measured locally (Chrome): a 30-min 60 fps file of 90 KB
     * fragments scans in ~0.15 s; a 1 GB 1-min one of 8.7 MB fragments in
     * ~25 ms, reading 1.9 MB of it.
     */
    async _initMp4box() {
        var self = this;
        this._frameLimit = null;
        this._firstTime = 0;
        this.mp4boxFile = MP4Box.createFile(false);

        var info = null;
        var ready = new Promise(function (resolve, reject) {
            self.mp4boxFile.onError = reject;
            self.mp4boxFile.onReady = function (i) { info = i; resolve(i); };
        });

        var offset = 0;
        var fragmented = false;   // decided once, by the append that parses the moov
        var jumped = 0;           // mdat bytes the last step skipped

        while (offset < this.fileSize && !(info && !fragmented)) {
            var start = offset;
            var chunkSize = Math.min(jumped > this.CHUNK_SIZE ? this.FRAGMENT_PROBE_SIZE : this.CHUNK_SIZE,
                this.fileSize - offset);
            var buffer = await this.readChunk(offset, chunkSize);
            buffer.fileStart = offset;
            var next = this.mp4boxFile.appendBuffer(buffer);
            offset = (next !== undefined) ? next : (offset + chunkSize);
            if (info && !fragmented) fragmented = isFragmentedInfo(info);
            if (fragmented) {
                var after = this._nextFragmentOffset(offset);
                jumped = after - offset;
                offset = after;
            }
            // mp4box asking again for bytes it was already given would loop
            // here forever (it does exactly that if handed the rest of an mdat
            // whose start it has discarded — see _nextFragmentOffset).
            if (offset <= start) throw new Error("MP4 parse stalled at byte " + start);
            await new Promise(function (r) { setTimeout(r, 0); });
            if (typeof self._onProgress === 'function') {
                self._onProgress({ phase: 'mp4box', ratio: Math.min(offset / self.fileSize, 0.999) });
            }
        }
        if (fragmented) this.mp4boxFile.flush();

        info = await ready;

        var videoTrackInfo = info.tracks.find(function (t) { return t.type === "video"; });
        if (!videoTrackInfo) {
            throw new Error("No video track found in MP4");
        }

        var trak = this.mp4boxFile.getTrackById(videoTrackInfo.id);
        var codec = videoTrackInfo.codec;
        var description = this.getCodecDescription(trak);

        this.config = {
            codec: codec,
            codedWidth: videoTrackInfo.video.width,
            codedHeight: videoTrackInfo.video.height,
        };
        if (description) {
            this.config.description = description;
        }

        // No WebCodecs support check here: this pass never decodes with
        // WebCodecs (see below — the <video> element decodes); it only reads the
        // container's sample table for the real frame count and FPS, which is
        // codec-independent. A check that returned early when WebCodecs can't
        // decode the codec (Firefox 157 + HEVC) left `_fps` at the 30 fps
        // placeholder, halving every frame index for 60 fps video — measured
        // with tests/e2e/_verify-playback-loop.html (barcode frame numbers).

        // Get real sample table for accurate frame count and FPS
        var mp4Samples = this.mp4boxFile.getTrackSamplesInfo(videoTrackInfo.id);
        // A recording cut off mid-write (the case campy fragments for) can end
        // inside its last fragment's media: its moof lists frames whose bytes
        // are not in the file. Count only the frames that are, and hold
        // mediabunny to the same count (_initMediabunny), since it lists them
        // too. Measured on a 1,200-frame clip cut at 47,000 / 46,000 bytes:
        // ffprobe decodes 1,194 / 1,165, both demuxers listed 1,200 / 1,182.
        if (fragmented && mp4Samples && mp4Samples.length > 0) {
            var whole = samplesInFile(mp4Samples, this.fileSize);
            if (whole.length < mp4Samples.length) {
                videoLog("Fragmented MP4 ends mid-fragment: " + (mp4Samples.length - whole.length)
                    + " frame(s) past the end of the file dropped", "warn");
                mp4Samples = whole;
                this._frameLimit = whole.length;
            }
        }
        if (mp4Samples && mp4Samples.length > 0) {
            this._firstTime = firstFrameTime(mp4Samples, trak, videoTrackInfo.timescale, info.timescale);
            // Update frame count and FPS from real sample data
            var realFrameCount = mp4Samples.length;
            // A fragmented MP4's container duration is 0 (empty moov, usually
            // no mehd): take the fps from the samples' own durations, and give
            // `videoTrack` the duration they add up to, since the fps readers
            // (updateTotalFrames, playback's nativeFps) divide by it and fall
            // back to 30 when it is 0.
            // The same for a file whose first frame is not at zero: its player's length
            // is not the time its frames take (a cut one has frames it never shows).
            var noDuration = !(videoTrackInfo.duration > 0);
            var sampleSpan = (noDuration || Math.abs(this._firstTime) > 0.001) ? sumSampleDurations(mp4Samples) : 0;
            if (sampleSpan > 0 && videoTrackInfo.timescale > 0) {
                this._fps = realFrameCount / (sampleSpan / videoTrackInfo.timescale);
                if (noDuration) videoTrackInfo = Object.assign({}, videoTrackInfo, { duration: sampleSpan });
            } else if (this._videoEl && this._videoEl.duration > 0) {
                this._fps = realFrameCount / this._videoEl.duration;
            }

            // Rebuild pseudo-samples with correct count (for samples.length)
            var width = this.videoTrack.video.width;
            var height = this.videoTrack.video.height;
            this.samples = new Array(realFrameCount);
            for (var si = 0; si < realFrameCount; si++) {
                this.samples[si] = {
                    index: si,
                    cts: Math.round(si * 1000000 / this._fps),
                    duration: Math.round(1000000 / this._fps),
                    is_sync: false,
                    offset: 0,
                    size: 0,
                };
            }
            var kfInterval = Math.max(1, Math.round(this._fps));
            this.keyframeIndices = [];
            for (var ki = 0; ki < realFrameCount; ki += kfInterval) {
                this.samples[ki].is_sync = true;
                this.keyframeIndices.push(ki);
            }
            if (realFrameCount > 0 && this.keyframeIndices[0] !== 0) {
                this.keyframeIndices.unshift(0);
            }

            // Update videoTrack with real info
            this.videoTrack = videoTrackInfo;

            // Do NOT enable WebCodecs decoding (_mp4Initialized stays false).
            // WebCodecs mp4box samples are in decode order which doesn't match
            // display order for videos with B-frames. The HTML5 <video> element
            // handles B-frame reordering natively and gives correct frames.
            // We only use mp4box for accurate FPS and frame count.

            videoLog("MP4Box ready: " + realFrameCount + " frames, fps=" + this._fps.toFixed(2)
                + (fragmented ? " (fragmented MP4, every fragment read)" : "") + " (using HTML5 decode with accurate FPS)");
        } else {
            videoLog("MP4Box returned no samples, keeping HTML5 mode", "warn");
        }
        if (typeof this._onProgress === 'function') {
            this._onProgress({ phase: 'mp4box', ratio: 1 });
        }
        // Release mp4box resources - we only needed it for metadata
        this.mp4boxFile = null;
    }

    /**
     * Where a fragmented-MP4 scan reads next, given the offset mp4box asked
     * for. When a read ends inside an `mdat`, mp4box asks for the bytes right
     * after it, i.e. the rest of the media; the next `moof` starts at the
     * `mdat`'s end, so the scan jumps there (mp4box finds a buffer that starts
     * there by position, `MultiBufferStream.seek`, as it does for a
     * moov-at-end file whose leading mdat it skips). The jump is also what
     * keeps the scan going at all: with `createFile(false)` mp4box drops the
     * mdat bytes it has used, and handed the rest of that mdat it asks for an
     * offset it already had, forever. `parsingMdat` is internal to mp4box
     * (0.5.2, pinned in index.html and offline-deps.json); without it the
     * scan's stall check throws and the decoder keeps its HTML5 estimate.
     * After a jump of more than a chunk the next read is a small probe, room
     * for the next moof; small fragments are still read a chunk at a time.
     */
    _nextFragmentOffset(offset) {
        var mdat = this.mp4boxFile && this.mp4boxFile.parsingMdat;
        if (mdat && mdat.start >= 0 && mdat.size > 0) {
            var end = Math.min(mdat.start + mdat.size, this.fileSize);
            if (end > offset) return end;
        }
        return offset;
    }

    async readChunk(offset, size) {
        if (this.sourceType === "file") {
            // cold-read guard: retries a failed read, re-reads zeroed pages (cold-read-guard.js)
            return (await readBlobRange(this.file, offset, offset + size, this._readWatch)).buffer;
        }

        // URL source
        if (this.supportsRangeRequests) {
            var end = Math.min(offset + size - 1, this.fileSize - 1);
            var resp = await fetch(this.url, {
                headers: { Range: "bytes=" + offset + "-" + end },
            });
            return await resp.arrayBuffer();
        } else {
            // No range requests - fetch entire file (only once, then cache)
            if (!this._fullBuffer) {
                var resp2 = await fetch(this.url);
                this._fullBuffer = await resp2.arrayBuffer();
                this.fileSize = this._fullBuffer.byteLength;
            }
            return this._fullBuffer.slice(offset, offset + size);
        }
    }

    getCodecDescription(trak) {
        // Extract codec-specific data (avcC / hvcC / etc.) from the sample entry
        for (var idx = 0; idx < trak.mdia.minf.stbl.stsd.entries.length; idx++) {
            var entry = trak.mdia.minf.stbl.stsd.entries[idx];
            // avcC for H.264
            if (entry.avcC) {
                var stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
                entry.avcC.write(stream);
                return new Uint8Array(stream.buffer, 8); // skip box header
            }
            // hvcC for H.265
            if (entry.hvcC) {
                var stream2 = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
                entry.hvcC.write(stream2);
                return new Uint8Array(stream2.buffer, 8);
            }
            // vpcC for VP9
            if (entry.vpcC) {
                var stream3 = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
                entry.vpcC.write(stream3);
                return new Uint8Array(stream3.buffer, 8);
            }
            // av1C for AV1
            if (entry.av1C) {
                var stream4 = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
                entry.av1C.write(stream4);
                return new Uint8Array(stream4.buffer, 8);
            }
        }
        return undefined;
    }

    findKeyframeBefore(frameIndex) {
        var best = 0;
        for (var i = 0; i < this.keyframeIndices.length; i++) {
            if (this.keyframeIndices[i] <= frameIndex) {
                best = this.keyframeIndices[i];
            } else {
                break;
            }
        }
        return best;
    }

    /**
     * One paused frame from the mediabunny backend, keeping a decode stream OPEN
     * between calls so stepping forward costs one decoded frame instead of every
     * frame since the keyframe. `MediaBunnyVideoBackend.getFrame` opens a fresh
     * decoder per frame and decodes from the frame's keyframe — on P-frame
     * recordings with a keyframe every 250 frames, ~125 frames per camera for
     * every arrow-key step. Here the stream (mediabunny `samples(t)`, which
     * decodes from the keyframe once and then keeps a few frames ahead) serves
     * every request at or after its position that needs no newer keyframe;
     * anything else (a step back, a jump past the next keyframe) reopens it at
     * the target — exactly the fresh decode it replaces. Results go into the
     * backend's frame cache like `getFrame`'s, so a step back over frames just
     * shown is still a cache hit. Idle streams close after STEP_CURSOR_IDLE_MS;
     * playback, a source switch and `close()` close them at once. Any failure
     * falls back to the backend's own `getFrame`. `window.LUCID_STEP_CURSOR = 0`
     * turns it off. Callers serialize (getFrame's `_mbSeekLock`).
     */
    async _mbGetFrame(frameIndex) {
        var prev = this._lastStepFrame;
        var bitmap = await this._mbGetFrameOnce(frameIndex);
        // landed by a jump (seekbar, a flagged switch, end of playback) and still there: once the frame
        // is on screen, warm the chunk behind it so even the first step back is a cache hit
        var jumped = !(prev != null && Math.abs(frameIndex - prev) <= 3);
        if (bitmap && jumped && this._lastStepFrame === frameIndex && this._stepCursorEnabled()) this._scheduleBackWarm(frameIndex);
        return bitmap;
    }

    _stepCursorEnabled() {
        return !(typeof window !== 'undefined' && window.LUCID_STEP_CURSOR === 0);
    }

    async _mbGetFrameOnce(frameIndex) {
        var be = this._mbBackend;
        var off = !this._stepCursorEnabled();
        if (off || !be.sink || typeof be.sink.samples !== 'function' || !be._frameTimes || !be.cache) return be.getFrame(frameIndex);
        var prev = this._lastStepFrame;
        this._lastStepFrame = frameIndex;
        var back = prev != null && prev - frameIndex >= 1 && prev - frameIndex <= 3;   // a step BACK
        // anything but a step back makes the background chunk moot: stop it (frees its decoder)
        if (!back) this._cancelBackPrefetch();
        if (this._backWarmTimer) { clearTimeout(this._backWarmTimer); this._backWarmTimer = null; }
        var hit = be.cache.get(frameIndex);
        if (hit) { be.cache.delete(frameIndex); be.cache.set(frameIndex, hit); if (back) this._prefetchBack(frameIndex); return hit; }
        if (be.decodingPromise) { await be.decodingPromise; if (be.cache.has(frameIndex)) return be.cache.get(frameIndex); }
        // the background prefetch is decoding this frame: wait for it rather than decode it twice
        var bp = this._backPrefetch;
        if (bp && !bp.cancelled && frameIndex <= bp.end && frameIndex > bp.end - this._backChunkSize()) {
            await bp.promise;
            hit = be.cache.get(frameIndex);
            if (hit) { be.cache.delete(frameIndex); be.cache.set(frameIndex, hit); if (back) this._prefetchBack(frameIndex); return hit; }
        }
        var ts = be._frameTimes[frameIndex];
        if (ts == null) return null;
        // a step back: decode the run up to it once and keep it, and start on the run before it
        if (back) {
            try {
                var chunkHit = await this._decodeBackChunk(frameIndex);
                if (chunkHit) { this._prefetchBack(frameIndex); return chunkHit; }
            } catch (e) {
                if (this.fileUnreadable) throw e;
                if (isDecoderRefusal(e)) throw e;   // getFrame asks again once the hold is over (noteDecoderRefusal)
                videoLog("Back-step chunk failed for frame " + frameIndex + " (" + e.message + "), decoding it alone", "warn");
            }
        }
        try {
            var c = this._stepCursor;
            if (!(c && c.backend === be && frameIndex >= c.next && await this._sameKeyframeRun(c, ts))) {
                this._closeStepStream();
                c = this._stepCursor = { kind: 'stream', backend: be, it: null, next: frameIndex, nextTs: ts, timer: null, cancelled: false };
                c.it = openStepStream(c, function () { return be.sink.samples(ts)[Symbol.asyncIterator](); });
            }
            if (c.timer) { clearTimeout(c.timer); c.timer = null; }
            var times = be._frameTimes, half = times.length > 1 ? (times[times.length - 1] - times[0]) / (times.length - 1) / 2 : Infinity;
            for (;;) {
                var r = await c.it.next();
                if (r.done || !r.value) throw new Error('stream ended before frame ' + frameIndex);
                var sample = r.value;
                if (sample.timestamp < ts - half) { sample.close(); continue; }   // passed over on the way
                if (sample.timestamp > ts + half) { sample.close(); throw new Error('stream skipped frame ' + frameIndex); }
                var vf = sample.toVideoFrame();
                var bitmap = await createImageBitmap(vf);
                vf.close(); sample.close();
                c.next = frameIndex + 1;
                c.nextTs = times[frameIndex + 1] != null ? times[frameIndex + 1] : Infinity;
                be.cacheFrame(frameIndex, bitmap);
                var self = this;
                c.timer = setTimeout(function () { if (self._stepCursor === c) self._closeStepStream(); }, STEP_CURSOR_IDLE_MS);
                c.idleSince = performance.now();   // freeStepDecoderSlot closes the one idle longest
                return bitmap;
            }
        } catch (e) {
            this._closeStepStream();
            if (this.fileUnreadable) throw e;   // a second decode would read the same file
            if (isDecoderRefusal(e)) throw e;   // not a second decoder at once: getFrame asks again (noteDecoderRefusal)
            videoLog("Step cursor failed for frame " + frameIndex + " (" + e.message + "), decoding it alone", "warn");
            return be.getFrame(frameIndex);
        }
    }

    /** Can the open stream reach `ts` without passing a newer keyframe (i.e. is advancing it no costlier than reopening)? */
    async _sameKeyframeRun(c, ts) {
        var keyTs = await this._keyTimestamp(c.backend, ts);
        return keyTs != null && keyTs <= c.nextTs;
    }

    /** Timestamp of the keyframe that frame time `ts` decodes from (mediabunny's packet index), or null. */
    async _keyTimestamp(be, ts) {
        if (!this._keySink) {
            var mb = await import('mediabunny');
            this._keySink = new mb.EncodedPacketSink(await be.input.getPrimaryVideoTrack());
        }
        var key = await this._keySink.getKeyPacket(ts);
        return key ? key.timestamp : null;
    }

    /**
     * A step back: frame `f` has to be decoded from its keyframe whatever happens,
     * so decode that run once and cache up to STEP_BACK_CHUNK frames ending at `f`
     * (never earlier than its keyframe — that would be a second run), making the
     * next steps back cache hits instead of one keyframe-to-frame decode EACH (up to
     * 250 frames per camera on the field recordings). Returns `f`'s bitmap, or null
     * when chunking is off (the caller then decodes `f` alone).
     */
    async _decodeBackChunk(f) {
        var be = this._mbBackend, n = this._backChunkSize();
        if (!(n > 1)) return null;
        var start = await this._backChunkStart(be, f, n);
        return this._decodeIntoCache(be, start, f);
    }

    /**
     * Frames per backward chunk: STEP_BACK_CHUNK (or `window.LUCID_STEP_BACK_CHUNK`),
     * at most 40% of the frame cache, so the chunk on screen and the one being
     * prefetched behind it (`_prefetchBack`) both fit without evicting each other.
     */
    _backChunkSize() {
        var n = (typeof window !== 'undefined' && window.LUCID_STEP_BACK_CHUNK != null) ? Math.floor(+window.LUCID_STEP_BACK_CHUNK) : STEP_BACK_CHUNK;
        return this._mbBackend ? Math.min(n, Math.floor(this._mbBackend.cacheSize * 0.4)) : 0;
    }

    /** First frame of the chunk ending at `f`: n frames back, but never before `f`'s keyframe. */
    async _backChunkStart(be, f, n) {
        var times = be._frameTimes, keyTs = await this._keyTimestamp(be, times[f]);
        var kf = keyTs == null ? -1 : frameNearTime(times, keyTs);
        return Math.max(kf >= 0 ? kf : 0, f - n + 1);
    }

    /** Decode frames [start, end] in one run into the backend's cache (skipping cached ones); returns `end`'s bitmap. `job.cancelled` stops it. */
    async _decodeIntoCache(be, start, end, job) {
        var times = be._frameTimes;
        var half = times.length > 1 ? (times[times.length - 1] - times[0]) / (times.length - 1) / 2 : 0;
        var out = null;
        if (job && job.cancelled) return null;
        var it = openStepStream(job || { kind: 'chunk' }, function () { return be.sink.samples(times[start], times[end] + half)[Symbol.asyncIterator](); });
        if (job) job.it = it;   // so a cancel can close it at once (`_cancelBackPrefetch`)
        for await (var sample of { [Symbol.asyncIterator]: function () { return it; } }) {
            if (this._mbBackend !== be || (job && job.cancelled)) { sample.close(); break; }   // closed / switched / moved on
            var i = frameNearTime(times, sample.timestamp);
            if (i < start || i > end || be.cache.has(i)) { sample.close(); continue; }
            var vf = sample.toVideoFrame();
            var bitmap = await createImageBitmap(vf);
            vf.close(); sample.close();
            this._cacheNear(be, i, bitmap);
            if (i === end) out = bitmap;
        }
        return out;
    }

    /**
     * Cache a chunk frame, evicting (when full) the cached frame FARTHEST from where
     * the user is, not the least recently used: while stepping back, the frames not
     * yet reached are the least recently used ones, and plain LRU evicted exactly
     * those (measured: a hitch every ~30 steps with keyframes every 30 frames).
     */
    _cacheNear(be, i, bitmap) {
        var here = this._lastStepFrame != null ? this._lastStepFrame : i;
        while (be.cache.size >= be.cacheSize) {
            var far = null, farD = -1;
            be.cache.forEach(function (_, k) { var d = Math.abs(k - here); if (d > farD) { farD = d; far = k; } });
            if (far === null) break;
            var old = be.cache.get(far);
            if (old && old.close) old.close();
            be.cache.delete(far);
        }
        be.cache.set(i, bitmap);
    }

    /**
     * While stepping back, decode the chunk BEFORE the cached run that ends at `f`
     * in the background (its own decoder; not under getFrame's lock), so that run's
     * first frame is not followed by a pause for the next chunk. One at a time;
     * nothing to do when a chunk's worth is already cached behind `f`. A request
     * for a frame it is decoding waits for it (`_mbGetFrame`).
     * `window.LUCID_STEP_BACK_PREFETCH = 0` turns it off.
     */
    /** After STEP_BACK_WARM_MS with no other request, prefetch the chunk behind landed frame `f`. */
    _scheduleBackWarm(f) {
        if (this._backWarmTimer) clearTimeout(this._backWarmTimer);
        var self = this;
        this._backWarmTimer = setTimeout(function () {
            self._backWarmTimer = null;
            if (self._lastStepFrame === f) self._prefetchBack(f);
        }, STEP_BACK_WARM_MS);
    }

    _prefetchBack(f) {
        var be = this._mbBackend, n = this._backChunkSize();
        if (this._backPrefetch || !be || !(n > 1) || this.fileUnreadable) return;
        if (typeof window !== 'undefined' && window.LUCID_STEP_BACK_PREFETCH === 0) return;
        var low = f;
        while (low > 0 && be.cache.has(low - 1) && f - low < n) low--;
        if (low <= 0 || f - low >= n) return;
        var self = this, job = { kind: 'prefetch', end: low - 1, promise: null };
        job.promise = (async function () {
            var start = await self._backChunkStart(be, job.end, n);
            await self._decodeIntoCache(be, start, job.end, job);
        })().catch(function (e) {
            videoLog("Back-step prefetch failed (" + e.message + ")", "warn");
        }).then(function () { if (self._backPrefetch === job) self._backPrefetch = null; });
        this._backPrefetch = job;
    }

    /**
     * Stop all paused-stepping work: the forward stream, a back-step prefetch and a
     * pending warm-up (frees their decoders and buffered frames). For playback,
     * source switches and close.
     */
    releaseStepCursor() {
        if (this._backWarmTimer) { clearTimeout(this._backWarmTimer); this._backWarmTimer = null; }
        this._cancelBackPrefetch();
        this._closeStepStream();
    }

    /**
     * Stop the background back-step prefetch NOW. Setting `cancelled` alone is not
     * enough: mediabunny's `samples(start, end)` decodes from the keyframe but yields
     * nothing before `start`, so the prefetch loop — which checks `cancelled` per
     * yielded frame — kept the decoder busy through the whole run (up to ~250 frames
     * per camera on the field recordings) and the next jump decoded alongside it.
     * Closing the stream stops mediabunny feeding packets and closes its decoder.
     */
    _cancelBackPrefetch() {
        var job = this._backPrefetch;
        this._backPrefetch = null;
        if (!job) return;
        job.cancelled = true;
        try {
            var closing = job.it && job.it.return ? job.it.return() : null;
            if (closing && closing.catch) closing.catch(function () { /* ignore */ });
        } catch (_) { /* ignore */ }
    }

    /**
     * Drop every decoded frame this decoder holds — the mediabunny backend's
     * frame cache, the HTML5/WebCodecs cache — and its paused-stepping streams,
     * keeping the decoder itself open. For a view that went OFF SCREEN
     * (`VideoController._shownViews`): a 1680×1200 frame is 8 MB, so 17 cameras
     * with full 60-frame caches hold ~8 GB of ImageBitmaps, and while that much
     * stays alive Chrome garbage-collects almost continuously — measured: with
     * one camera solo'd after using the grid, 68% of the main thread was GC and
     * playback reached 63 of 120 pictures/s (43% dropped); with the hidden
     * views' frames released, 115/s with none dropped. Nothing reads a hidden
     * view's cache, and docking it again re-decodes the current frame.
     */
    releaseFrames() {
        this.releaseStepCursor();
        var be = this._mbBackend;
        if (be && be.cache) {
            be.cache.forEach(function (bitmap) { if (bitmap && typeof bitmap.close === 'function') bitmap.close(); });
            be.cache.clear();
        }
        for (var entry of this.cache) {
            if (entry[1] && typeof entry[1].close === 'function') entry[1].close();
        }
        this.cache.clear();
    }

    /**
     * Change how many decoded frames this decoder keeps (the mediabunny
     * backend's cache and the HTML5/WebCodecs one), evicting at once down to
     * the new size: the backend cache's frames FARTHEST from the last stepped
     * frame go first, as `_cacheNear` evicts. Set by
     * `VideoController._applyFrameCacheBudget`; the backward chunk follows the
     * size by itself (`_backChunkSize`).
     * @param {number} n - frames, at least 1
     */
    setCacheSize(n) {
        n = Math.max(1, Math.floor(n));
        this.cacheSize = n;
        while (this.cache.size > n) {
            var oldest = this.cache.keys().next().value;
            var old = this.cache.get(oldest);
            if (old && typeof old.close === 'function') old.close();
            this.cache.delete(oldest);
        }
        var be = this._mbBackend;
        if (!be || !be.cache) return;
        be.cacheSize = n;
        var here = this._lastStepFrame;
        while (be.cache.size > n) {
            var far = null, farD = -1;
            if (here == null) {
                far = be.cache.keys().next().value;   // no stepped frame yet: the oldest entry
            } else {
                be.cache.forEach(function (_, k) {
                    var d = Math.abs(k - here);
                    if (d > farD) { farD = d; far = k; }
                });
            }
            if (far == null) break;
            var bm = be.cache.get(far);
            if (bm && typeof bm.close === 'function') bm.close();
            be.cache.delete(far);
        }
    }

    /** Close just the forward-stepping stream (reopened at a jump, or idle). */
    _closeStepStream() {
        var c = this._stepCursor;
        this._stepCursor = null;
        if (!c) return;
        c.cancelled = true;   // a decoder still being made for it is not made (openStepStream)
        if (c.timer) clearTimeout(c.timer);
        try { if (c.it && c.it.return) c.it.return(); } catch (_) { /* ignore */ }
    }

    /**
     * `_mbGetFrame`, asked again while Chrome refuses the decoder (see
     * `noteDecoderRefusal`): after each refusal it waits out the page's hold,
     * for up to REFUSAL_RETRY_MS, then throws the refusal (getFrame's `<video>`
     * fallback). Once `stillWanted()` says no (a newer step), it throws an error
     * with `lucidSuperseded` set instead.
     */
    async _mbGetFrameAskingAgain(frameIndex, stillWanted) {
        var w = typeof window !== 'undefined' ? window : {};
        var limit = w.LUCID_REFUSAL_RETRY_MS >= 0 ? +w.LUCID_REFUSAL_RETRY_MS : REFUSAL_RETRY_MS;
        var t0 = nowMs(), prevStep = this._lastStepFrame;
        for (;;) {
            try {
                this._lastStepFrame = prevStep;   // asked again as the same step (a step back, a jump)
                var frame = await this._mbGetFrame(frameIndex);
                if (frame) refusals.streak = 0;
                return frame;
            } catch (e) {
                if (!isDecoderRefusal(e) || this.fileUnreadable) throw e;
                if (nowMs() - t0 >= limit) { refusals.html5++; throw e; }
                // wait out the hold (at least a moment: the refused decoder's error may come first)
                var until = nowMs() + Math.max(50, refusalHoldLeft());
                while (nowMs() < until) {
                    if (stillWanted && !stillWanted()) {
                        refusals.superseded++;
                        var gone = new Error("frame " + frameIndex + " no longer wanted (" + e.message + ")");
                        gone.lucidSuperseded = true;
                        throw gone;
                    }
                    await new Promise(function (r) { setTimeout(r, 25); });
                }
                refusals.retried++;
            }
        }
    }

    /**
     * The picture of frame `frameIndex`, frame-accurate (null when there is none).
     * `opts.stillWanted`: while Chrome refuses decoders, a step asks WebCodecs
     * again (`_mbGetFrameAskingAgain`); once this returns false it stops and
     * rejects with `lucidSuperseded` set (seekToFrame then paints nothing for it).
     */
    async getFrame(frameIndex, opts) {
        if (frameIndex < 0 || frameIndex >= this.samples.length) {
            videoLog("Frame index out of range: " + frameIndex, "warn");
            return null;
        }

        // Frame-accurate mediabunny backend (opt-in, issue #115) — tried
        // BEFORE the shared this.cache below, not after. That cache is ALSO
        // written by the HTML5/WebCodecs fallback paths (_getFrameHTML5's
        // addToCache); if this exact frame EVER fell through to HTML5 for any
        // reason (a transient decode hiccup, the brief window before
        // mediabunny finished initializing, anything) it would get cached
        // there, and EVERY future request for that same index — even a
        // single, deliberate, non-racing re-visit — would return the cached,
        // frame-INACCURATE HTML5 bitmap forever, permanently bypassing
        // mediabunny for that one index. Mediabunny keeps its own internal
        // cache (`_mbBackend.cache`), so checking it first costs nothing extra
        // once it already has the frame, and guarantees a poisoned HTML5
        // cache entry can never permanently shadow the correct decode.
        //
        // Serialize concurrent calls into the backend (issue #115 followup) —
        // mirrors _getFrameHTML5's _html5SeekLock a few lines down, and for the
        // same reason. Rapid arrow-key stepping (or auto-repeat) fires overlapping
        // getFrame() calls before the previous one resolves; the mediabunny
        // backend's single-frame decode has no internal queue (only its
        // multi-frame decodeRange does), so two overlapping decodes racing the
        // same underlying WebCodecs decoder can return the WRONG frame or fail
        // outright for one of them — which then falls through to the HTML5 path
        // below for that one frame, i.e. it briefly LOOKS like the pre-#115
        // frame-inaccurate behavior for a single frame, then "snaps back" once
        // the race clears on the next step (unless the wrong result gets
        // cached below, per the above).
        if (this._mbBackend) {
            while (this._mbSeekLock) { await this._mbSeekLock; }
            var resolveMbLock;
            this._mbSeekLock = new Promise(function (r) { resolveMbLock = r; });
            try {
                var mbFrame = await this._mbGetFrameAskingAgain(frameIndex, opts && opts.stillWanted);
                if (mbFrame) return mbFrame;
                if (!this.fileUnreadable) videoLog("Mediabunny returned no frame for " + frameIndex + ", falling back to HTML5", "warn");
            } catch (e) {
                if (e && e.lucidSuperseded) throw e;
                if (!this.fileUnreadable) videoLog("Mediabunny decode failed for frame " + frameIndex + ": " + e.message + ", falling back to HTML5", "warn");
            } finally {
                this._mbSeekLock = null;
                resolveMbLock();
            }
        }

        // Shared HTML5/WebCodecs cache — mediabunny never writes here, so a
        // hit here only ever means a PRIOR fallback decode for this index.
        if (this.cache.has(frameIndex)) {
            var cached = this.cache.get(frameIndex);
            this.cache.delete(frameIndex);
            this.cache.set(frameIndex, cached);
            return cached;
        }

        // Nothing below can be trusted for this frame while the file can't be read (see fileUnreadable).
        if (this.fileUnreadable) return null;

        // Try WebCodecs path if mp4box is initialized
        if (this._mp4Initialized) {
            try {
                return await this._getFrameWebCodecs(frameIndex);
            } catch (e) {
                videoLog("WebCodecs decode failed for frame " + frameIndex + ": " + e.message + ", falling back to HTML5", "warn");
            }
        }

        // HTML5 video fallback (always works)
        return await this._getFrameHTML5(frameIndex);
    }

    /**
     * A copy of frame `frameIndex` scaled to `width` px wide (aspect kept), for
     * a preview (the seekbar's hover thumbnail, ui/seekbar-preview.js) — WITHOUT
     * touching anything playback or stepping relies on: no _mbSeekLock, step
     * cursor, back-prefetch, cache write or seek of the playback `<video>`. The
     * caller owns the result and closes it. Null when there is no such frame.
     *
     * mediabunny: a frame the backend already holds is copied (`Map.get`, so its
     * LRU order is untouched); any other is decoded by `sink.getSample` on its
     * own short-lived decoder, from its keyframe — the same frame-accurate
     * lookup as decodeSingleFrame, minus the cacheFrame. Without a backend (or
     * if that fails): a second, private `<video>` on the same source, seeked
     * like _getFrameHTML5 (`_peekHTML5`).
     */
    async peekFrame(frameIndex, width) {
        if (!(frameIndex >= 0 && frameIndex < this.samples.length)) return null;
        var be = this._mbBackend;
        if (be && be.sink && be._frameTimes && be._frameTimes[frameIndex] != null) {
            var closesBefore = forcedCloses;
            try {
                var hit = be.cache && be.cache.get(frameIndex);
                if (hit) return await scaledBitmap(hit, width);
                var sample = await openStepStream({ kind: 'peek', optional: true }, function () { return be.sink.getSample(be._frameTimes[frameIndex]); });
                if (!sample) return null;
                var vf = sample.toVideoFrame();
                try { return await scaledBitmap(vf, width); }
                finally { vf.close(); sample.close(); }
            } catch (e) {
                // Closed for playback starting (claimPlaybackDecoders): no preview, and
                // certainly not a second <video> loading while playback gets its decoders.
                if (forcedCloses !== closesBefore || claimsDone) return null;
                // Refused: the slots are full, and a <video> would take another (noteDecoderRefusal).
                if (isDecoderRefusal(e)) return null;
                if (!this.fileUnreadable) videoLog("Preview decode failed for frame " + frameIndex + ": " + e.message + ", trying HTML5", "warn");
            }
        }
        return this.fileUnreadable ? null : this._peekHTML5(frameIndex, width);
    }

    /** peekFrame's `<video>` path: its own element (`_peekEl`), never the playback one. */
    async _peekHTML5(frameIndex, width) {
        var source = this.file || this.url;
        if (!source || !this._videoReady) return null;
        while (this._peekLock) { await this._peekLock; }
        var release;
        this._peekLock = new Promise(function (r) { release = r; });
        try {
            if (this.fileUnreadable) return null;
            var el = this._peekEl;
            if (!el) {
                el = this._peekEl = document.createElement("video");
                el.muted = true;
                el.playsInline = true;
                el.preload = "auto";
            }
            if (this._peekSource !== source) {
                if (el.src.startsWith("blob:")) URL.revokeObjectURL(el.src);
                this._peekSource = source;
                el.src = source instanceof Blob ? URL.createObjectURL(source) : source;
            } else if (el.error) {
                el.load();   // gave up while the file was away (_reviveVideoEl)
            }
            if (el.readyState < 1) await mediaEvent(el, "loadedmetadata");
            var t = this.html5SeekTime(frameIndex);
            if (el.seeking || el.currentTime !== t || el.readyState < 2) {
                if (!(await seekVideoFrame(el, t, this._fps))) {
                    // It did not get there in time: if the file is why, say so (as below).
                    if (this._readWatch) await this._readWatch.check();
                    return null;
                }
            }
            // close() / switchSource() may have run while we waited
            if (el !== this._peekEl || this._peekSource !== source || el.readyState < 2 || el.seeking || el.error) return null;
            if (this._readWatch && !(await this._readWatch.check())) return null;   // as in _getFrameHTML5
            return await scaledBitmap(el, width);
        } catch (e) {
            // It did not get there in time: if the file is why, say so.
            if (this._readWatch) await this._readWatch.check();
            return null;
        } finally {
            this._peekLock = null;
            release();
        }
    }

    /** Drop peekFrame's private `<video>` (close / switchSource). */
    _releasePeek() {
        var el = this._peekEl;
        this._peekEl = null;
        this._peekSource = null;
        if (!el) return;
        var src = el.src;
        el.removeAttribute("src");
        el.load();
        if (src.startsWith("blob:")) URL.revokeObjectURL(src);
    }

    /**
     * The `<video>.currentTime` a stepping seek to `frameIndex` sets: the middle
     * of the frame's presentation interval, `(i + 0.5) / fps` (why: _getFrameHTML5)
     * after the first frame's time. Never before 0.
     */
    html5SeekTime(frameIndex) {
        var fps = this._fps > 0 ? this._fps : 30;
        return Math.max(0, (frameIndex + 0.5) / fps + this._firstTime);
    }

    /** The `<video>` time frame `frameIndex` begins at, never before 0. */
    html5FrameStart(frameIndex) {
        return Math.max(0, frameIndex / this._fps + this._firstTime);
    }

    /** The frame shown at `<video>` time `seconds`, as a fraction; never below 0. */
    html5FrameAt(seconds) {
        return Math.max(0, (seconds - this._firstTime) * this._fps);
    }

    /**
     * Get a frame using the HTML5 <video> element (slower than mediabunny; the
     * path for codecs this browser's WebCodecs cannot decode). Null when the element
     * does not get to the frame in time: what it would draw then is the picture it
     * last showed, and nothing says so (see fileUnreadable).
     */
    async _getFrameHTML5(frameIndex) {
        if (!this._videoEl || !this._videoReady) return null;

        // Serialize HTML5 seeks — concurrent seeks on the same <video> element
        // cause the browser to serve stale frames, leading to scrambled output
        while (this._html5SeekLock) {
            await this._html5SeekLock;
        }

        var resolveLock;
        this._html5SeekLock = new Promise(function (r) { resolveLock = r; });

        try {
            if (this.fileUnreadable) return null;   // found out while this one waited its turn
            var el = this._videoEl;
            this._reviveVideoEl();
            if (el.readyState < 1) await this._whileFileReads(mediaEvent(el, "loadedmetadata", HTML5_WAIT_LIMIT_MS));

            // Seek to the MIDDLE of the frame's interval, not its start. A seek
            // to exactly i/fps sits on the boundary with frame i-1, and browsers
            // round it either way: measured on barcode clips (verify/seek-probe.html,
            // 8 cameras), Firefox 157 showed i-1 for every frame with i % 3 == 2
            // at 60 and 150 fps (63–70% exact), Chrome, Brave and Safari for most
            // frames (7–33%). (i + 0.5)/fps was exact in all 2,160 Firefox seeks
            // (HEVC + H.264) and all H.264 seeks in the other three. rVFC cannot
            // verify it in Firefox: its mediaTime echoes the seek target.
            var time = this.html5SeekTime(frameIndex);

            // Only seek if we're not already at the target time. The tolerance
            // must scale with the frame rate: a fixed constant (e.g. 10 ms)
            // spans multiple frames on high-fps video (at 400 fps a 10 ms band
            // covers ~4 frames), so adjacent-frame requests never re-seek and
            // the display freezes. Half a frame period is the canonical
            // "already on this frame?" threshold — the gap between adjacent
            // frames (1/fps) always exceeds it, so every step re-seeks, while a
            // redundant request for the current frame still short-circuits.
            // Around the frame's middle, that band is the frame's own interval.
            // But only trust currentTime if THIS method put it there: after
            // playback (or a frame-start seek) the picture need not match it —
            // in Firefox the +0 pause re-decode drew the frame AFTER the paused
            // one on 1 pause in 10 by skipping the seek (`_html5Moved`).
            var framePeriod = (this._fps > 0) ? (1 / this._fps) : (1 / 30);
            var currentTime = el.currentTime;
            // Draw only once the seek's frame is presented, not at `seeked`:
            // Chrome can still paint the frame the seek left (seekVideoFrame). Give
            // up early when the file doesn't read (_whileFileReads); a seek that
            // only times out still draws, and the file check below says whether the
            // file is why.
            if (this._html5Moved || el.seeking || Math.abs(currentTime - time) > framePeriod / 2) {
                await this._whileFileReads(seekVideoFrame(el, time, this._fps, HTML5_WAIT_LIMIT_MS));
                this._html5Moved = false;
            }

            // Ensure the video has renderable data (readyState >= 2 = HAVE_CURRENT_DATA)
            if (el.readyState < 2) await this._whileFileReads(mediaEvent(el, "canplay", HTML5_WAIT_LIMIT_MS));

            // Getting there is no proof: with the file gone WebKit fires `seeked`
            // at once and shows the old picture. Nothing else has read this file
            // when there is no frame-accurate backend, so ask it.
            if (this._readWatch && !(await this._readWatch.check())) throw new Error("its file can't be read");
            if (el.error) throw new Error("the video element gave up");   // _reviveVideoEl
            this._offCtx.drawImage(el, 0, 0);
            var bitmap = await createImageBitmap(this._offCanvas);
            this.addToCache(frameIndex, bitmap);
            return bitmap;
        } catch (e) {
            // Its currentTime says the target now and its picture does not (the
            // next request must seek again). If the file is why, say so.
            this._html5Moved = true;
            videoLog("<video> did not get to frame " + frameIndex + " (" + e.message + ")", "warn");
            if (this._readWatch) await this._readWatch.check();
            return null;
        } finally {
            this._html5SeekLock = null;
            resolveLock();
        }
    }

    /**
     * Get a frame using WebCodecs (precise, requires mp4box init).
     */
    async _getFrameWebCodecs(frameIndex) {
        // Decode from nearest keyframe through requested frame + lookahead
        var keyframe = this.findKeyframeBefore(frameIndex);
        var endFrame = Math.min(frameIndex + this.lookahead, this.samples.length - 1);

        await this.decodeRange(keyframe, endFrame);

        // Return from cache
        if (this.cache.has(frameIndex)) {
            var frame = this.cache.get(frameIndex);
            this.cache.delete(frameIndex);
            this.cache.set(frameIndex, frame);
            return frame;
        }

        return null;
    }

    async decodeRange(startFrame, endFrame) {
        // Coalesce overlapping decode requests
        if (this.isDecoding) {
            // Wait for current decode to finish, then retry
            this.pendingFrame = { start: startFrame, end: endFrame };
            return;
        }

        this.isDecoding = true;
        try {
            await this._decodeRangeInternal(startFrame, endFrame);
        } finally {
            this.isDecoding = false;

            // Process pending request if any
            if (this.pendingFrame) {
                var pending = this.pendingFrame;
                this.pendingFrame = null;
                await this.decodeRange(pending.start, pending.end);
            }
        }
    }

    async _decodeRangeInternal(startFrame, endFrame) {
        // Check if all frames are already cached
        var allCached = true;
        for (var i = startFrame; i <= endFrame; i++) {
            if (!this.cache.has(i)) {
                allCached = false;
                break;
            }
        }
        if (allCached) return;

        // Read sample data for the range
        var sampleDataMap = await this.readSampleDataRange(startFrame, endFrame);
        // Never while a <video> is getting its decoder (claimPlaybackDecoders).
        var claims = waitForPlaybackClaims();
        if (claims) await claims;

        // Create a fresh decoder for this range
        var self = this;
        return new Promise(function (resolve, reject) {
            var framesToDecode = new Map(); // cts -> frameIndex
            for (var i = startFrame; i <= endFrame; i++) {
                var sample = self.samples[i];
                framesToDecode.set(sample.cts, i);
            }

            var decodedCount = 0;
            var totalExpected = endFrame - startFrame + 1;

            var decoder = new VideoDecoder({
                output: function (videoFrame) {
                    var cts = videoFrame.timestamp;
                    var matchedIndex = -1;

                    if (framesToDecode.has(cts)) {
                        matchedIndex = framesToDecode.get(cts);
                    } else {
                        var bestDist = Infinity;
                        for (var entry of framesToDecode) {
                            var dist = Math.abs(entry[0] - cts);
                            if (dist < bestDist) {
                                bestDist = dist;
                                matchedIndex = entry[1];
                            }
                        }
                    }

                    if (matchedIndex >= 0 && matchedIndex >= startFrame && matchedIndex <= endFrame) {
                        self.addToCache(matchedIndex, videoFrame);
                        framesToDecode.delete(self.samples[matchedIndex].cts);
                    } else {
                        videoFrame.close();
                    }

                    decodedCount++;
                    if (decodedCount >= totalExpected) {
                        resolve();
                    }
                },
                error: function (e) {
                    videoLog("Decoder error: " + e.message, "error");
                    reject(e);
                },
            });

            trackStepDecoder(decoder, self);
            decoder.configure(self.config);

            for (var i = startFrame; i <= endFrame; i++) {
                var sample = self.samples[i];
                var sampleData = sampleDataMap.get(i);
                if (!sampleData) {
                    videoLog("Missing sample data for frame " + i, "warn");
                    decodedCount++;
                    if (decodedCount >= totalExpected) {
                        resolve();
                    }
                    continue;
                }

                var chunk = new EncodedVideoChunk({
                    type: sample.is_sync ? "key" : "delta",
                    timestamp: sample.cts,
                    duration: sample.duration,
                    data: sampleData,
                });

                decoder.decode(chunk);
            }

            decoder.flush().then(function () {
                decoder.close();
                resolve();
            }).catch(function (e) {
                videoLog("Decoder flush error: " + e.message, "error");
                try { decoder.close(); } catch (_) {}
                resolve();
            });
        });
    }

    async readSampleDataRange(startFrame, endFrame) {
        var sampleDataMap = new Map();

        // Collect byte ranges needed
        var ranges = [];
        for (var i = startFrame; i <= endFrame; i++) {
            var sample = this.samples[i];
            ranges.push({
                index: i,
                offset: sample.offset,
                size: sample.size,
            });
        }

        // Sort by offset for sequential reading
        ranges.sort(function (a, b) { return a.offset - b.offset; });

        // Merge nearby ranges into larger reads to reduce I/O
        var mergedReads = [];
        var current = null;

        for (var j = 0; j < ranges.length; j++) {
            var range = ranges[j];
            if (!current) {
                current = {
                    offset: range.offset,
                    end: range.offset + range.size,
                    samples: [range],
                };
            } else {
                var gap = range.offset - current.end;
                if (gap < 65536) {
                    current.end = Math.max(current.end, range.offset + range.size);
                    current.samples.push(range);
                } else {
                    mergedReads.push(current);
                    current = {
                        offset: range.offset,
                        end: range.offset + range.size,
                        samples: [range],
                    };
                }
            }
        }
        if (current) {
            mergedReads.push(current);
        }

        // Read merged ranges and extract sample data
        for (var k = 0; k < mergedReads.length; k++) {
            var read = mergedReads[k];
            var readSize = read.end - read.offset;
            var buffer = await this.readChunk(read.offset, readSize);

            for (var m = 0; m < read.samples.length; m++) {
                var s = read.samples[m];
                var localOffset = s.offset - read.offset;
                var data = new Uint8Array(buffer, localOffset, s.size);
                sampleDataMap.set(s.index, data);
            }
        }

        return sampleDataMap;
    }

    addToCache(frameIndex, videoFrame) {
        // Evict oldest if at capacity
        if (this.cache.size >= this.cacheSize) {
            var oldest = this.cache.keys().next().value;
            var oldFrame = this.cache.get(oldest);
            if (oldFrame && typeof oldFrame.close === "function") {
                oldFrame.close();
            }
            this.cache.delete(oldest);
        }

        this.cache.set(frameIndex, videoFrame);
    }

    /**
     * Draw the current video frame directly to a canvas context (fast, no async).
     * Used during native playback to avoid the seek + createImageBitmap overhead.
     */
    drawCurrentFrame(ctx, width, height) {
        if (this._videoEl && this._videoEl.readyState >= 2 && !this._videoEl.error) {   // _reviveVideoEl
            ctx.drawImage(this._videoEl, 0, 0, width, height);
            return true;
        }
        return false;
    }

    /**
     * Snapshot the frame the <video> element would draw right now as a
     * WebCodecs `VideoFrame`, together with ITS frame index — derived from the
     * captured frame's own timestamp, so drawing `frame` and overlaying `index`
     * can never disagree (unlike `drawCurrentFrame` + a clock-derived index).
     * Used by the per-refresh playback loop (`VideoController.startPlayback`).
     *
     * Returns null when it can't (no WebCodecs, not enough data yet, capture
     * threw); the caller falls back to `drawCurrentFrame` + `getCurrentFrameIndex`.
     * The CALLER owns the returned frame and must `close()` it.
     *
     * @returns {{frame: VideoFrame, index: number}|null}
     */
    captureCurrentFrame() {
        var el = this._videoEl;
        if (!el || el.readyState < 2 || typeof VideoFrame !== 'function') return null;
        try {
            var frame = new VideoFrame(el);
            return { frame: frame, index: Math.round(this.html5FrameAt(frame.timestamp / 1e6)) };
        } catch (e) {
            return null;
        }
    }

    /**
     * Get the current frame index based on the video element's currentTime.
     *
     * Uses `floor` (not `round`): the <video> element displays the frame whose
     * presentation interval [i/fps, (i+1)/fps) contains `currentTime`, i.e.
     * `floor(currentTime * fps)`. `round` overshoots by one once `currentTime`
     * passes a frame's midpoint, which made the pose overlay run ONE FRAME AHEAD
     * of the video during playback and when paused (a pre-existing bug the
     * frame-accurate mediabunny backend exposed, since stepping is now exact so
     * the mismatch is visible). Only the playback loop calls this. The small
     * epsilon absorbs float error at exact frame boundaries.
     */
    getCurrentFrameIndex() {
        if (!this._videoEl) return 0;
        return Math.floor(this.html5FrameAt(this._videoEl.currentTime) + 1e-6);
    }

    /**
     * Start native HTML5 video playback (fast, no per-frame seeking).
     */
    playNative() {
        if (this._videoEl) {
            this._html5Moved = true;
            var playing = this._videoEl.play().catch(function () {});
            this._checkWhilePlaying(true);
            return playing;
        }
        return Promise.resolve();
    }

    /**
     * Pause native HTML5 video playback.
     */
    pauseNative() {
        this._checkWhilePlaying(false);
        if (this._videoEl) {
            this._videoEl.pause();
        }
    }

    /**
     * Seek the HTML5 video element to a specific frame time (for sync).
     */
    seekNative(frameIndex) {
        if (this._videoEl) {
            this._html5Moved = true;
            this._videoEl.currentTime = this.html5FrameStart(frameIndex);
        }
    }

    /**
     * Seek the HTML5 video element to a frame and resolve once the seek has
     * SETTLED (the `seeked` event), so a following `play()` isn't rejected for
     * racing an in-flight seek. Resolves immediately if already on the frame.
     *
     * This matters because the frame-accurate mediabunny backend decodes without
     * moving `_videoEl.currentTime`, so after scrubbing the element is stale and
     * `startPlayback`'s pre-play seek is a REAL seek. Calling `play()` while that
     * seek is in flight makes the browser reject it (silently, via playNative's
     * `.catch`), which left playback stuck — "play does nothing after scrubbing"
     * (issue #115 followup). Bounded by a timeout so a missing `seeked` never
     * wedges playback, and ended at once by `error`: every camera waits for this
     * one (see playbackVideoDead).
     */
    seekNativeSettled(frameIndex) {
        var self = this;
        return new Promise(function (resolve) {
            var el = self._videoEl;
            if (!el) return resolve();
            self._reviveVideoEl();
            var time = self.html5FrameStart(frameIndex);
            var framePeriod = (self._fps > 0) ? (1 / self._fps) : (1 / 30);
            // Also already there when _getFrameHTML5 parked the element on this
            // frame's middle: (i+0.5)/fps - i/fps comes out a hair over half a
            // frame for ~30% of frames in floating point, and re-seeking to the
            // frame START would land on i-1 in Firefox (see _getFrameHTML5).
            if (Math.abs(el.currentTime - time) <= framePeriod / 2
                || el.currentTime === self.html5SeekTime(frameIndex)) {
                return resolve();   // already on this frame — no seek needed
            }
            var done = false;
            function finish() {
                if (done) return;
                done = true;
                el.removeEventListener('seeked', finish);
                el.removeEventListener('error', finish);
                resolve();
            }
            el.addEventListener('seeked', finish, { once: true });
            el.addEventListener('error', finish, { once: true });
            setTimeout(finish, 2000);   // never hang if `seeked` doesn't fire
            self._html5Moved = true;
            el.currentTime = time;
        });
    }

    /**
     * Whether the playback `<video>` has given up on this video, as far as it can
     * tell. `at`: the frame it was just sent to, once that seek has settled. Without
     * it (while playing) only an error counts: a camera that recorded at another rate
     * reaches its own end well before the frame on screen is the last.
     *
     * It happens with a file that reads and frames WebCodecs decodes. Measured in
     * Chrome 159 (software decoder) on H.264 with open GOPs, groups of pictures
     * whose first frames need the group before: a seek past the first group fires
     * `error` (code 3, PIPELINE_ERROR_DECODE) within 3 ms, and no `seeked`. Loaded
     * again (_reviveVideoEl), the same seek says `seeked` and is at the END of the
     * video, with no error. Played, it stood still there; as the first camera it
     * read as "the video ended", and Play did nothing at all.
     *
     * Code 2 is a failed read: the file's own case (_onVideoElError). Firefox gives
     * code 3 for that too, so ask the file before acting on this.
     */
    playbackVideoDead(at) {
        var el = this._videoEl;
        if (!el) return false;
        if (el.error) return el.error.code !== 2;
        var fps = this._fps, last = this.samples.length - 1;
        if (at == null || !(fps > 0) || at > last) return false;
        // Right after `seeked` Chrome's `currentTime` still says the target when the
        // element is at the end; `ended` knows. A video that starts late can have its
        // last frames after the duration its file gives: sent there, it ends too.
        var target = this.html5FrameStart(at);
        if (el.ended) return at < last && !(target >= el.duration - 1 / fps);
        return !el.seeking && Math.abs(el.currentTime - target) > Math.max(0.25, 2 / fps);
    }

    /**
     * Switch to a new source, reusing the existing video element to avoid
     * Chrome browser-process crashes from repeated element creation/destruction.
     */
    async switchSource(source) {
        // Clear cached frames
        for (var entry of this.cache) {
            if (entry[1] && typeof entry[1].close === "function") {
                entry[1].close();
            }
        }
        this.cache.clear();

        // Close WebCodecs decoder if active
        if (this.decoder) {
            try { this.decoder.close(); } catch (_) {}
            this.decoder = null;
        }

        // Release the frame-accurate mediabunny backend bound to the OLD
        // source (issue #115 regression). Without this, `_mbBackend` keeps
        // pointing at the previous video after a pooled-decoder session
        // switch, so every subsequent getFrame() silently decodes from the
        // WRONG video — frame-accurate for a video nobody is looking at
        // anymore, which reads as the pose overlay drifting off the video.
        // Re-initialized below, after the new element's metadata loads.
        this.releaseStepCursor();
        this._keySink = null;
        if (this._mbBackend) {
            try { this._mbBackend.close(); } catch (_) {}
            this._mbBackend = null;
        }

        this._watchFile(source);
        this._source = source;
        this.file = source;
        this.sourceType = "file";
        this.fileSize = source.size;
        this.supportsRangeRequests = true;
        this.mp4boxFile = null;
        this._mp4boxReady = false;

        // Revoke old blob URL
        if (this._videoEl && this._videoEl.src && this._videoEl.src.startsWith("blob:")) {
            URL.revokeObjectURL(this._videoEl.src);
        }

        // Reuse existing video element — just change src. Captured locally for
        // the same reason as in `init()`: `close()` nulls `this._videoEl` while
        // a last `error` event is still in flight.
        var el = this._videoEl;
        var metadataPromise = new Promise(function (resolve, reject) {
            el.addEventListener("canplay", function () { resolve(); }, { once: true });
            el.addEventListener("error", function () {
                var err = el.error;
                reject(new Error(err ? "Video error " + err.code : "Video load failed"));
            }, { once: true });
        });

        this._html5Moved = false;   // a new source starts at 0, on frame 0
        var releaseClaim = claimPlaybackDecoders();   // as in init(): this <video>'s decoder first
        try {
            this._videoEl.src = URL.createObjectURL(source);
            this._emitProgress({ phase: 'canplay', ratio: 0 });
            await this._awaitPlayable(metadataPromise, source);
            this._emitProgress({ phase: 'canplay', ratio: 1 });
        } finally {
            releaseClaim();
        }

        var width = this._videoEl.videoWidth;
        var height = this._videoEl.videoHeight;
        var duration = this._videoEl.duration;
        var fps = 30;
        this._fps = fps;
        var totalFrames = Math.round(duration * fps);

        // Resize offscreen canvas if needed
        if (this._offCanvas.width !== width || this._offCanvas.height !== height) {
            this._offCanvas.width = width;
            this._offCanvas.height = height;
        }

        this.videoTrack = {
            video: { width: width, height: height },
            codec: "html5",
            timescale: fps,
            duration: Math.round(duration * fps),
        };
        this.config = { codec: "html5", codedWidth: width, codedHeight: height };

        this.samples = new Array(totalFrames);
        for (var i = 0; i < totalFrames; i++) {
            this.samples[i] = { index: i, cts: Math.round(i * 1000000 / fps), duration: Math.round(1000000 / fps), is_sync: false, offset: 0, size: 0 };
        }
        var kfInterval = Math.max(1, Math.round(fps));
        this.keyframeIndices = [];
        for (var j = 0; j < totalFrames; j += kfInterval) {
            this.samples[j].is_sync = true;
            this.keyframeIndices.push(j);
        }
        if (totalFrames > 0) {
            this.samples[0].is_sync = true;
            if (this.keyframeIndices[0] !== 0) this.keyframeIndices.unshift(0);
        }

        this._videoReady = true;
        this.isDecoding = false;
        this.pendingFrame = null;

        // Re-parse mp4 metadata so samples.length reflects the real sample
        // table (vs the duration-times-30-fps estimate computed above).
        try {
            await this._initMp4box();
        } catch (e) {
            videoLog("MP4Box re-init failed (HTML5 fallback will be used): " + e.message, "warn");
            this._emitProgress({ phase: 'mp4box', error: e });
        }

        // Re-initialize the frame-accurate mediabunny backend for the NEW
        // source (issue #115) — mirrors init()'s setup. Must happen for every
        // switchSource(), not just the first init(), or a reused pooled
        // decoder keeps stepping through the previous video after a session
        // switch/reopen.
        this._mbUnavailable = null;
        if (this._mediabunnyEnabled() && (source instanceof Blob || source instanceof File)) {
            try {
                await this._initMediabunny(source);
            } catch (e) {
                videoLog("Mediabunny backend init failed on source switch (HTML5 seek will be used): " + e.message, "warn");
                this._mbBackend = null;
                this._mbUnavailable = { reason: 'init', message: e.message };
            }
        }

        if (this._readWatch) this._readWatch.arm();

        videoLog("Source switched: " + (source.name || "file") + " (" + width + "x" + height + ", ~" + totalFrames + " frames)"
            + (this._mbBackend ? " [mediabunny frame-accurate]" : ""));
    }

    close() {
        this._watchFile(null);

        // Close all cached frames
        for (var entry of this.cache) {
            if (entry[1] && typeof entry[1].close === "function") {
                entry[1].close();
            }
        }
        this.cache.clear();

        if (this.decoder) {
            try {
                this.decoder.close();
            } catch (_) {}
            this.decoder = null;
        }

        // Release the mediabunny backend (frees its Input/decoder + cached frames)
        this.releaseStepCursor();
        this._keySink = null;
        if (this._mbBackend) {
            try { this._mbBackend.close(); } catch (_) {}
            this._mbBackend = null;
        }

        this._releasePeek();

        // Release HTML5 video element
        if (this._videoEl) {
            var src = this._videoEl.src;
            this._videoEl.pause();
            this._videoEl.src = "";
            this._videoEl.load();
            if (src.startsWith("blob:")) {
                URL.revokeObjectURL(src);
            }
            this._videoEl = null;
        }
        playbackVideos.delete(this);

        this.samples = [];
        this.keyframeIndices = [];
        this.mp4boxFile = null;
        this.config = null;
        this.videoTrack = null;
        videoLog("Decoder closed");
    }
}

// ---------------------------------------------------------------------------
// EmbeddedVideoDecoder - On-demand frame extraction from SLP via frame-worker
// ---------------------------------------------------------------------------

/**
 * Uncompressed pixels (format 'hdf5'), a row at a time, as a bitmap. Shown as stored,
 * whatever `channel_order` says, as Python reads them: that is about encoded images.
 * @param {Uint8Array} bytes - one frame, height x width x channels
 * @param {Object} info - the video (`SLPPackageReader.getVideos`)
 */
function rawPixelsBitmap(bytes, info) {
    var n = info.width * info.height;
    var channels = info.channels || Math.round(bytes.length / n);
    var rgba = new Uint8ClampedArray(n * 4);
    var green = channels === 1 ? 0 : 1;
    var blue = channels === 1 ? 0 : 2;
    for (var i = 0; i < n; i++) {
        var p = i * channels;
        rgba[i * 4] = bytes[p];
        rgba[i * 4 + 1] = bytes[p + green];
        rgba[i * 4 + 2] = bytes[p + blue];
        rgba[i * 4 + 3] = 255;
    }
    return createImageBitmap(new ImageData(rgba, info.width, info.height));
}

/** An image stored blue-first, as it should show. Closes the bitmap it is given. */
async function swapRedBlue(bitmap) {
    var canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    var image = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    var px = image.data;
    for (var i = 0; i < px.length; i += 4) {
        var r = px[i];
        px[i] = px[i + 2];
        px[i + 2] = r;
    }
    bitmap.close();
    return createImageBitmap(image);
}

export class EmbeddedVideoDecoder {
    /**
     * Decoder for embedded video frames in SLP files.
     * Uses a frame-worker.js Web Worker with SLPPackageReader for on-demand
     * frame extraction (one frame at a time, no bulk loading).
     *
     * @param {Object} options
     * @param {Worker} options.worker - frame-worker.js Worker instance
     * @param {Object} options.videoInfo - Video metadata from SLPPackageReader.getVideos()
     * @param {File} options.sourceFile - The file holding the images, which a save copies them from
     * @param {number} [options.cacheSize=60] - Number of decoded ImageBitmaps to cache
     * @param {number} [options.minFrames=0] - Frames to count even past the last image:
     *   the labeled frames, or those after it could not be reached
     */
    constructor(options) {
        this._worker = options.worker;
        this._videoInfo = options.videoInfo;
        this.sourceFile = options.sourceFile || null;
        this.cacheSize = options.cacheSize || 60;
        this.cache = new Map();
        this._pending = new Map();
        this._closed = false;
        /** A read of the `.slp` has failed: its worker reads nothing more, so frames not held stay blank until the project is opened again (frame-worker.js). */
        this.fileUnreadable = false;

        var info = this._videoInfo;
        var width = info.width || 0;
        var height = info.height || 0;
        // A grey image has nothing to swap, and a swap costs a pixel loop per frame.
        this._swapRedBlue = info.channelOrder === 'BGR' && info.channels !== 1;

        // Build display frame → embedded index lookup
        this._displayToEmbedded = new Map();
        var maxDisplayFrame = 0;
        /** The first frame with an image, or null when the video holds none. */
        this.firstFrame = null;
        var frameNumbers = info.frameNumbers || [];
        for (var i = 0; i < frameNumbers.length; i++) {
            var df = frameNumbers[i];
            this._displayToEmbedded.set(df, i);
            if (df > maxDisplayFrame) maxDisplayFrame = df;
            if (this.firstFrame === null || df < this.firstFrame) this.firstFrame = df;
        }
        if (frameNumbers.length === 0) {
            for (var j = 0; j < info.frameCount; j++) {
                this._displayToEmbedded.set(j, j);
            }
            maxDisplayFrame = Math.max(info.frameCount - 1, 0);
            if (info.frameCount > 0) this.firstFrame = 0;
        }

        var totalFrames = Math.max(maxDisplayFrame + 1, options.minFrames || 0);
        this.samples = new Array(totalFrames);
        for (var k = 0; k < totalFrames; k++) {
            this.samples[k] = { index: k };
        }

        this.videoTrack = {
            video: { width: width, height: height },
            codec: 'embedded',
            timescale: 30,
            duration: totalFrames,
        };

        this._fps = 30;

        // Listen for frame responses from the worker
        var self = this;
        this._messageHandler = function (e) {
            if (e.data.type === 'frame' && e.data.videoKey === self._videoInfo.key) {
                self._handleFrameResult(e.data);
            }
        };
        this._worker.addEventListener('message', this._messageHandler);

        videoLog("EmbeddedVideoDecoder: " + info.frameCount + " embedded frames, " +
            width + "x" + height + ", videoKey=" + info.key);
    }

    /** What the file says about this video (`SLPPackageReader.getVideos`). */
    get videoInfo() {
        return this._videoInfo;
    }

    /**
     * Read these same images from another file: one a save has just written them to,
     * same frames in the same order. A frame still on its way from the old worker comes
     * back empty, and the decoded frames stay, being the same pictures.
     *
     * @param {Worker} worker - frame-worker.js, open on `sourceFile`
     * @param {Object} videoInfo - this video's entry there
     * @param {File} sourceFile
     */
    readFrom(worker, videoInfo, sourceFile) {
        if (this._closed) return;
        this._worker.removeEventListener('message', this._messageHandler);
        for (var p of this._pending.values()) p.resolve(null);
        this._pending.clear();
        this._worker = worker;
        this._videoInfo = videoInfo;
        this.sourceFile = sourceFile;
        this._worker.addEventListener('message', this._messageHandler);
    }

    /** @private */
    async _handleFrameResult(data) {
        var embeddedIdx = data.embeddedIdx;
        var displayFrame = data.displayFrame;
        var pending = this._pending.get(embeddedIdx);
        if (!pending) return;

        if (data.error) {
            videoLog("Could not read embedded frame " + embeddedIdx + " of " + data.videoKey + ": " + data.error, "error");
            pending.resolve(null);
            this._pending.delete(embeddedIdx);
            if (data.failedRead && !this.fileUnreadable) {
                this.fileUnreadable = true;
                notifyVideoRead(this, true);
            }
            return;
        }

        try {
            var format = data.format || 'png';
            var bitmap;
            if (format === 'hdf5') {
                bitmap = await rawPixelsBitmap(data.pngBytes, this._videoInfo);
            } else {
                var mimeType = format === 'jpg' || format === 'jpeg' ? 'image/jpeg' : 'image/png';
                var blob = new Blob([data.pngBytes], { type: mimeType });
                bitmap = await createImageBitmap(blob);
                if (this._swapRedBlue) bitmap = await swapRedBlue(bitmap);
            }
            this._addToCache(displayFrame, bitmap);
            pending.resolve(bitmap);
        } catch (err) {
            pending.resolve(null);
        }
        this._pending.delete(embeddedIdx);
    }

    hasFrame(displayFrame) {
        return this._displayToEmbedded.has(displayFrame);
    }

    async getFrame(displayFrame) {
        if (this._closed) return null;
        if (displayFrame < 0 || displayFrame >= this.samples.length) return null;

        // Check cache
        if (this.cache.has(displayFrame)) {
            var cached = this.cache.get(displayFrame);
            this.cache.delete(displayFrame);
            this.cache.set(displayFrame, cached);
            return cached;
        }

        var embeddedIdx = this._displayToEmbedded.get(displayFrame);
        if (embeddedIdx === undefined) return null;

        // Check if already pending
        if (this._pending.has(embeddedIdx)) {
            return this._pending.get(embeddedIdx).promise;
        }

        // Request frame from worker
        var resolve;
        var promise = new Promise(function (res) { resolve = res; });
        this._pending.set(embeddedIdx, { promise: promise, resolve: resolve });

        this._worker.postMessage({
            type: 'getFrame',
            videoKey: this._videoInfo.key,
            embeddedIdx: embeddedIdx
        });

        return promise;
    }

    /** @private */
    _addToCache(displayFrame, bitmap) {
        if (this.cache.size >= this.cacheSize) {
            var oldest = this.cache.keys().next().value;
            var oldBitmap = this.cache.get(oldest);
            if (oldBitmap && typeof oldBitmap.close === "function") oldBitmap.close();
            this.cache.delete(oldest);
        }
        this.cache.set(displayFrame, bitmap);
    }

    /** OnDemandVideoDecoder's contract: drop the decoded frames, for a view going off screen. */
    releaseFrames() {
        for (var entry of this.cache) {
            if (entry[1] && typeof entry[1].close === "function") entry[1].close();
        }
        this.cache.clear();
    }

    /** OnDemandVideoDecoder's contract: `VideoController._applyFrameCacheBudget` sizes the cache. */
    setCacheSize(n) {
        this.cacheSize = Math.max(1, Math.floor(n));
        while (this.cache.size > this.cacheSize) {
            var oldest = this.cache.keys().next().value;
            var oldBitmap = this.cache.get(oldest);
            if (oldBitmap && typeof oldBitmap.close === "function") oldBitmap.close();
            this.cache.delete(oldest);
        }
    }

    /**
     * OnDemandVideoDecoder.peekFrame's contract (a caller-owned copy, scaled to
     * `width`): only frames embedded in the .slp have one. Goes through getFrame
     * — the worker has no playback position or cursor to disturb.
     */
    async peekFrame(displayFrame, width) {
        if (this._closed || !this.hasFrame(displayFrame)) return null;
        var bitmap = await this.getFrame(displayFrame);
        return bitmap ? scaledBitmap(bitmap, width) : null;
    }

    seekNative(frameIndex) {}
    playNative() {}
    pauseNative() {}
    drawCurrentFrame(ctx, width, height) { return false; }
    getCurrentFrameIndex() { return 0; }

    close() {
        this._closed = true;
        if (this._messageHandler && this._worker) {
            this._worker.removeEventListener('message', this._messageHandler);
            this._messageHandler = null;
        }
        for (var entry of this.cache) {
            if (entry[1] && typeof entry[1].close === "function") entry[1].close();
        }
        this.cache.clear();
        for (var p of this._pending.values()) p.resolve(null);
        this._pending.clear();
        this.samples = [];
        this.videoTrack = null;
        videoLog("EmbeddedVideoDecoder closed");
    }
}

/**
 * Close a project's embedded images before it is replaced. Their decoders are
 * not in the decoder pool, each keeps its decoded frames, and its worker's
 * message listener keeps it alive until that worker is stopped.
 */
export function closeEmbeddedFrames(state) {
    (state.videoFiles || []).forEach(function (vf) {
        if (vf.decoder instanceof EmbeddedVideoDecoder) vf.decoder.close();
    });
    (state.frameWorkers || []).forEach(function (worker) { worker.terminate(); });
    state.frameWorkers = [];
    state.embeddedImagesLeftOut = 0;
}

// ---------------------------------------------------------------------------
// Playback presentation schedule (per-refresh loop)
// ---------------------------------------------------------------------------

/**
 * Decides which frame index SHOULD be on screen at each display refresh during
 * native playback, from a frame clock locked to the refresh timestamps.
 *
 * Why: the per-refresh loop can only show whatever frame a `<video>` hands it
 * at that moment. Sampling a free-running video clock once per refresh makes
 * frames whose boundary falls near a refresh flip between being held 3 and 1
 * refreshes (60 fps on 120 Hz: ~30% of frames irregular, measured with
 * tests/e2e/_bench-playback.mjs). A clock that advances by exactly
 * `rate * refreshInterval` per refresh gives the ideal cadence instead (2,2,2…
 * for 60 fps on 120 Hz; 1,1,1,2… for 150 fps).
 *
 * The clock is anchored on the primary view's captured frame and its phase is
 * chosen so frame boundaries sit as far as possible from refresh instants
 * (a frame is `step` refreshes long with `step = rate * period`; for
 * `step <= 1` the boundary is put `step/2` into the refresh interval, e.g. a
 * quarter frame for 60 fps on 120 Hz). Clock drift is absorbed by a slow,
 * dead-banded correction (rare whole adjustments rather than continuous
 * nudges, which would themselves move boundaries back and forth); a large
 * disagreement (stall, seek, rate change) re-anchors.
 *
 * Pure (no DOM, no timers): `update()` is fed the refresh timestamp, the
 * primary's captured index and the content rate, and returns the target.
 */
export class PlaybackSchedule {
    constructor() {
        this.reset();
    }

    reset() {
        this._t0 = null;      // anchor time (ms, refresh timestamp)
        this._i0 = 0;         // continuous frame position p at the anchor
        this._rate = 0;       // frames per ms
        this._phase = 0.5;    // frac(p) chosen at the anchor (boundary margin)
        this._ea = 0;         // smoothed clock error (frames)
        this._lastNow = null;
        this._period = null;  // refresh interval (ms), measured before anchoring
        this._deltas = [];    // first few refresh intervals
    }

    /**
     * @param {number} now - refresh timestamp (ms; the rAF callback argument)
     * @param {number} capturedIdx - frame index the primary view handed us now
     * @param {number} rate - content frames per ms (fps * playbackRate / 1000)
     * @returns {number} the frame index that should be on screen this refresh
     */
    update(now, capturedIdx, rate) {
        if (this._lastNow != null) this._observeInterval(now - this._lastNow);
        this._lastNow = now;
        // The anchor phase depends on frames-per-refresh, so don't anchor until
        // the refresh interval is measured (a 60 Hz guess on a 120 Hz display
        // put frame boundaries exactly ON refresh instants, where microsecond
        // timestamp jitter flips frames between 1 and 3 refreshes for the whole
        // playback). Until then, show what was captured.
        if (this._period == null) return capturedIdx;

        // Only schedule when a frame spans MORE than one refresh (60 fps on
        // 120 Hz, 30 on 60): then the question is on WHICH refresh each frame
        // changes, which naive sampling answers irregularly. When the video is
        // as fast as the display or faster (60 on 60, 150 on 120), every
        // refresh simply shows the newest frame; a schedule there can only add
        // holds (simulated 59.94 fps on 60 Hz: 11–18% irregular scheduled vs
        // 5–8% naive).
        if (rate * this._period >= 0.9) {
            this._t0 = null;            // re-anchor if the ratio changes later
            return capturedIdx;
        }

        if (this._t0 == null || rate !== this._rate) {
            this._anchor(now, capturedIdx, rate);
        } else {
            // Error between where the captures say the video is and the model.
            // At the anchor p = capturedIdx + phase, so that is the expected
            // relation; quantization noise (±0.5) averages out in `_ea`.
            var err = (capturedIdx + this._phase) - this._position(now);
            var step = this._rate * this._period;
            if (Math.abs(err) > Math.max(3, 2 * step)) {
                this._anchor(now, capturedIdx, rate);
            } else {
                this._ea = 0.9 * this._ea + 0.1 * err;
                // Correct only GENUINE drift (the video and refresh clocks both
                // run off the system clock, so it is rare; stalls/seeks
                // re-anchor above): the anchor's single capture leaves a
                // constant offset of up to ~½ frame, which must not trigger a
                // correction — each one shifts the cadence by a refresh. Then
                // correct in units that keep frame boundaries where the anchor
                // put them (whole frames, or whole refresh-steps when a step is
                // under a frame).
                var unit = Math.min(step, 1);
                if (Math.abs(this._ea) > Math.max(0.8, 0.75 * unit)) {
                    this._i0 += Math.round(this._ea / unit) * unit;
                    this._ea = 0;
                }
            }
        }
        return Math.floor(this._position(now));
    }

    _observeInterval(dt) {
        if (!(dt > 3 && dt < 50)) return;
        if (this._period == null) {
            this._deltas.push(dt);
            // min of the first few: a missed vsync only ever makes one LONGER
            if (this._deltas.length >= 4) this._period = Math.min.apply(null, this._deltas);
            return;
        }
        if (Math.abs(dt - this._period) < 0.25 * this._period) {
            this._period = 0.95 * this._period + 0.05 * dt;
        }
    }

    _position(now) {
        return this._i0 + (now - this._t0) * this._rate;
    }

    _anchor(now, capturedIdx, rate) {
        this._rate = rate;
        // Refresh instants land at frac(p) = phase + k*step (mod 1). Put them
        // half a lattice spacing away from a boundary: ¼ frame for 60 fps on
        // 120 Hz (step ½), ⅛ for 150 on 120 (step 1¼), ½ for 60 on 60 (step 1).
        var step = rate * this._period;
        var fs = step - Math.floor(step);
        var frac = (fs < 0.02 || fs > 0.98) ? 0.5 : fs / 2;
        // …and run the clock one phase-preserving unit BEHIND the captures
        // (a refresh-step when steps are under a frame, else a whole frame),
        // so the frame each slot needs has normally been captured already —
        // otherwise capture jitter leaves it missing and the loop holds the old
        // frame a refresh then double-steps. Costs ≤ 1 frame of latency, never
        // alignment.
        var lag = Math.min(step, 1);
        this._t0 = now;
        this._i0 = capturedIdx + frac - lag;
        this._ea = 0;
        this._phase = frac - lag;
    }
}

/**
 * For one view at one refresh, pick which frame to show: the one already on
 * the canvas (`shownIdx`), one captured earlier and held (`pendingIdx`), or
 * this refresh's capture (`capIdx`). Any argument may be null.
 *
 * - The schedule hasn't moved past the shown frame (`target <= shownIdx`):
 *   keep it (never run ahead of the schedule).
 * - It has: show the NEWER candidate closest to `target` (lower on ties) —
 *   never hold the old frame while a newer one is available. With 150 fps on a
 *   120 Hz display the loop can only capture ~4 of every 5 frames, so the exact
 *   target frame is often missing; a plain "closest, ties keep the lower" rule
 *   then held the old frame whenever it and the next capture were equally far
 *   from the target (measured: ~20% of frames held twice in a bad pass).
 * - Nothing on screen yet: the candidate closest to `target`.
 *
 * @returns {'shown'|'pending'|'cap'|null}
 */
export function pickScheduledFrame(target, shownIdx, pendingIdx, capIdx) {
    if (shownIdx != null && target <= shownIdx) return 'shown';
    // Among frames newer than the one on screen: the largest not past the
    // target; failing that, the smallest past it (never run further ahead than
    // needed — running ahead makes the NEXT refresh hold).
    var below = null, belowIdx = -Infinity, above = null, aboveIdx = Infinity;
    var cands = [['pending', pendingIdx], ['cap', capIdx]];
    for (var i = 0; i < cands.length; i++) {
        var idx = cands[i][1];
        if (idx == null || (shownIdx != null && idx <= shownIdx)) continue;
        if (idx <= target) { if (idx > belowIdx) { below = cands[i][0]; belowIdx = idx; } }
        else if (idx < aboveIdx) { above = cands[i][0]; aboveIdx = idx; }
    }
    if (below) return below;
    if (above) return above;
    return shownIdx != null ? 'shown' : null;
}

/**
 * Whether this browser's requestVideoFrameCallback is COALESCED — fires at a
 * fixed low rate covering several presented pictures per callback — rather
 * than once per presented picture.
 *
 * Measured with tests/e2e/_probe-capabilities.mjs on real browsers: Firefox
 * fires ~24 callbacks/s whatever the video rate (2–6 pictures each, while the
 * picture itself changes 49–120×/s); Safari fires once per picture it shows
 * (callbacks/s == picture changes/s, even when it can only show ~24/s with 8
 * cameras); Chrome once per presented frame. rVFC exposes nothing that tells
 * the two cases apart (Safari also reports presentedFrames +2 per callback),
 * so this is the one engine check: Gecko.
 */
function rvfcCallbacksCoalesced() {
    try { return /\bFirefox\//.test(navigator.userAgent); } catch (e) { return false; }
}

/**
 * Whether `new VideoFrame(<video>)` is pointless, so never called: WebKit.
 * Measured in Safari 27 on off-DOM playing `<video>`s made like the decoder's
 * (verify/probe-paint.html, barcode clips): the timestamp is 0 or an exact
 * copy of `currentTime` — the CLOCK, never the captured frame's own time — and
 * named the captured picture in 0–3% of captures. A clock reading can still
 * pass `judgeVideoFrameTimestamps` (the old judge passed it at 150 fps, and
 * the picture then lagged the overlay by 1–13 frames; one on the frame grid
 * would pass the current one), while drawing the captures cost ~25% of the
 * pictures Safari presents. Skipping even the judging captures loses nothing,
 * and the engine is the only signal before the first one. (Every iOS browser
 * is WebKit, hence no `Safari/` test.)
 */
function videoFrameCaptureUnsafe() {
    try {
        var ua = navigator.userAgent;
        return /AppleWebKit\//.test(ua) && !/(Chrome|Chromium|Firefox)\//.test(ua);
    } catch (e) { return false; }
}

/**
 * How long `judgeVideoFrameTimestamps` may keep a decoder undecided (ms of
 * wall time since its first look) before a timestamp that stands still or
 * trails the clock counts as unusable. A slow playback start trails for a
 * while: on Chrome 156 (Windows, an integrated GPU, over Remote Desktop) the
 * first picture change came 359 and 799 ms after play, and the old one-look
 * verdict then sent all 8 views to the fallback for good (luc3d #411).
 * `window.LUCID_VF_JUDGE_MS` overrides it.
 */
export const VF_JUDGE_WINDOW_MS = 2000;

/**
 * Decide, per decoder, whether `new VideoFrame(<video>).timestamp` tracks the
 * picture — the per-refresh loop's frame index depends on it. Chrome: yes.
 * Safari 27: 0 or the clock (and never asked — `videoFrameCaptureUnsafe`).
 * Firefox 157: a constant. Looked at once the video clock has advanced a few
 * frames since the previous look: usable once the timestamp moved, agrees
 * with the clock to within max(3 frames, 50 ms) — the presented frame trails
 * the clock by the compositor's latency, which at 150 fps on a 60 Hz display
 * exceeds 3 frames and made Brave fall back mid-session — and is not simply
 * the clock itself (equal to `currentTime` to the microsecond while off the
 * frame grid: a real frame's timestamp sits on it).
 *
 * Only two signs are final at once: a clock copy (any browser) and a
 * timestamp that stands still in Firefox (its known constant). Elsewhere a
 * timestamp that stands still or trails the clock is what a slow start looks
 * like too (Chrome, luc3d #411), so the look is repeated until it agrees or
 * VF_JUDGE_WINDOW_MS has passed. Meanwhile a MOVING timestamp is the captured
 * picture's own, so the loop paints the captures at their own index
 * ('lagging'); a still one keeps the paused frame. Cached on the decoder as
 * `_vfTimestamps` ('ok' | 'bad'); undefined while undecided. A 'bad' reached
 * only by running out of time (`_vfTsWhy` 'timeout') is judged again at the
 * next `startPlayback`.
 *
 * @returns {'ok'|'bad'|'lagging'|undefined}
 */
function judgeVideoFrameTimestamps(dec, cap) {
    var el = dec._videoEl;
    if (!el || !cap || !cap.frame) return undefined;
    var fps = dec._fps || 30;
    var first = dec._firstTime || 0;
    var ctIdx = Math.floor((el.currentTime - first) * fps + 1e-6);
    var chk = dec._vfTsCheck;
    if (!chk || ctIdx < chk.ct) {   // first look (or the clock went back: a seek) — start over
        dec._vfTsCheck = { ts: cap.frame.timestamp, ct: ctIdx, t0: performance.now(), lagging: false };
        return undefined;
    }
    if (ctIdx - chk.ct < 4) return chk.lagging ? 'lagging' : undefined;
    var ts = cap.frame.timestamp;
    var moved = ts !== chk.ts;
    var agrees = Math.abs(cap.index - ctIdx) <= Math.max(3, Math.ceil(0.05 * fps));
    var pos = (ts / 1e6 - first) * fps;
    var isClock = Math.abs(ts - el.currentTime * 1e6) < 1 && Math.abs(pos - Math.round(pos)) > 0.02;
    var win = (typeof window !== 'undefined' && window.LUCID_VF_JUDGE_MS != null) ? +window.LUCID_VF_JUDGE_MS : VF_JUDGE_WINDOW_MS;
    var why = null;
    if (moved && agrees && !isClock) why = 'ok';
    else if (isClock) why = 'clock';
    else if (!moved && rvfcCallbacksCoalesced()) why = 'constant';
    else if (performance.now() - chk.t0 >= win) why = 'timeout';
    if (!why) {   // not yet: look again a few frames on, from here
        dec._vfTsCheck = { ts: ts, ct: ctIdx, t0: chk.t0, lagging: moved };
        return moved ? 'lagging' : undefined;
    }
    dec._vfTsCheck = null;
    dec._vfTimestamps = why === 'ok' ? 'ok' : 'bad';
    dec._vfTsWhy = why;
    videoLog('Playback: VideoFrame timestamps ' + (dec._vfTimestamps === 'ok'
        ? 'track the video — painting captured frames'
        : 'do NOT track the video in this browser (' + why + ') — drawing the <video> directly, frame index from '
          + (el.requestVideoFrameCallback ? 'requestVideoFrameCallback' : 'its clock')));
    return dec._vfTimestamps;
}

/**
 * Which frame `drawImage(<video>)` paints at a given instant, in a browser
 * whose requestVideoFrameCallback is COALESCED (Firefox — see
 * `rvfcCallbacksCoalesced`), from those callbacks alone.
 *
 * Firefox queues decoded frames with wall-clock due times T_k = T_0 + k/fps
 * and `drawImage` paints the last one due by the instant of the call, so the
 * painted frame is floor(t·r + φ) with r = frames/ms and one unknown phase φ
 * per element (measured: the picture-implied φ is constant to ~0.02 frame over
 * a 2.5 s playback, verify/ff-phase.mjs). Each callback bounds T_m of the
 * frame it reports: `expectedDisplayTime == now` ("composited") means
 * T_m ∈ (now − P, now]; `expectedDisplayTime > now` (the next frame, due by
 * the next refresh) means T_m ∈ (now, expectedDisplayTime] — P the refresh
 * interval, read off the latter. Every bound is one refresh wide and, since
 * callbacks fire on refreshes, 60 fps on 120 Hz keeps landing on the same two
 * phases, so the intersection stays ~½ frame wide: a draw is CERTAIN only when
 * no frame boundary can fall between the instant and the bound's edges.
 * With ≤ ~½ frame per refresh (60 fps at 120 Hz) `VideoController` skips an
 * uncertain refresh when the next would be certain — the frame lands one
 * refresh later, at no cost in cadence; with more (60 fps at 60 Hz, where
 * every bound is a whole refresh wide; 150 fps) it draws the midpoint guess.
 * The previous projection, `round(mediaTime + (now − callback))`, ran 1–3
 * frames AHEAD of the picture: it projected from the callback rather than the
 * frame's due time, and rounded.
 *
 * A bound that contradicts the others replaces them — frames arriving late
 * at once, a jump AHEAD only once the next callback confirms it (Firefox
 * sometimes reports a frame ~10 ahead that is never painted) — and a callback
 * that only re-reports a frame (the paused start frame, a stall) is ignored.
 * Pure — unit-tested in tests/test-playback-frame-sync.js.
 */
export class CoalescedFrameClock {
    constructor() { this.reset(); }

    reset() {
        this._lo = -Infinity;   // φ ∈ [_lo, _hi)
        this._hi = Infinity;
        this._rate = 0;         // frames per ms
        this._period = null;    // refresh interval (ms), from 'next-frame' callbacks
        this._fallbackPeriod = null;   // …or as measured by the caller, until then
        this._lastNow = null;
        this._suspect = null;   // an unconfirmed jump ahead: {lo, hi}
        this.lastIndex = null;  // frame index of the latest callback
    }

    /**
     * @param {number} now - the callback's `now` (ms)
     * @param {number} index - round(metadata.mediaTime * fps)
     * @param {number|undefined} expectedDisplayTime - metadata.expectedDisplayTime (ms)
     * @param {number} rate - frames per ms (fps * playbackRate / 1000)
     * @param {number} [fallbackPeriod] - refresh interval to assume until one is seen (ms)
     */
    observe(now, index, expectedDisplayTime, rate, fallbackPeriod) {
        if (rate !== this._rate) { this.reset(); this._rate = rate; }
        if (fallbackPeriod) this._fallbackPeriod = fallbackPeriod;
        var edt = (typeof expectedDisplayTime === 'number') ? expectedDisplayTime : now;
        var E = 0.25;   // ms of slack on every bound (vsync timestamp jitter; wider only lost certainty, measured)
        var L, H;
        if (edt - now > 0.5) {           // the next frame, due by the next refresh
            this._period = edt - now;
            L = index - (edt + E) * rate;
            H = index - (now - E) * rate;
        } else {
            // Already due (T_m <= now) while the NEXT frame isn't due by the
            // next refresh: T_m > now + P - 1/fps. When a frame is shorter than
            // a refresh that can't happen with frames queued on time — the
            // decoder is behind — so assume only that m is under a frame old.
            // Only for a NEW frame, though: the first callback of a playback
            // reports the paused start frame, which is on screen because of
            // the pause, not the frame clock — measured 1–20 ms outside this
            // bound, and on EITHER side (it pinned the phase ~6 ms early and
            // the frame one ahead for cameras drawn late in the refresh) — and
            // a stall keeps reporting one frame long after it was due. Such a
            // callback says nothing about the clock.
            if (this.lastIndex == null || index <= this.lastIndex) {
                // Reported frame went BACK (seek, decoder glitch — measured
                // once: 154 -> 147 mid-play): the clock is unknown again.
                if (this.lastIndex != null && index < this.lastIndex - 1) {
                    var keepRate = this._rate, keepP = this._period, keepFP = this._fallbackPeriod;
                    this.reset();
                    this._rate = keepRate; this._period = keepP; this._fallbackPeriod = keepFP;
                }
                this._suspect = null;
                this._lastNow = now;
                this.lastIndex = index;
                return;
            }
            var P = this._period || this._fallbackPeriod || 1000 / 60, F = 1 / rate;
            var back = F > P ? F - P : F;
            L = index - (now + E) * rate;
            H = index - (now - back - E) * rate;
        }
        // Slack for clock drift between callbacks (≤ 0.05 frame/s).
        if (this._lastNow != null) {
            var w = 5e-5 * Math.max(0, now - this._lastNow);
            this._lo -= w; this._hi += w;
        }
        var lo = Math.max(this._lo, L), hi = Math.min(this._hi, H);
        if (lo < hi) {
            this._lo = lo; this._hi = hi;
            this._suspect = null;
        } else if (L >= this._hi && !(this._suspect && L < this._suspect.hi && H > this._suspect.lo)) {
            // Puts the frame further AHEAD than the clock allows. Firefox
            // occasionally reports a frame ~10 ahead that is never painted
            // (measured, 8 HEVC cameras: 448 -> 460 -> 452 within 80 ms), so
            // adopt it only once the next callback agrees. Not its index
            // either, or the true frame after it would look like a step back.
            this._suspect = { lo: L, hi: H };
            this._lastNow = now;
            return;
        } else {
            // Behind the clock (frames arriving late), or an ahead jump the
            // next callback confirmed: start over from the latest evidence.
            if (this._suspect && L < this._suspect.hi && H > this._suspect.lo) {
                L = Math.max(L, this._suspect.lo); H = Math.min(H, this._suspect.hi);
            }
            this._lo = L; this._hi = H;
            this._suspect = null;
        }
        this._lastNow = now;
        this.lastIndex = index;
    }

    /**
     * The frame painted at wall time `t` (ms; performance.now()).
     * @param {number} t
     * @param {number} [slackMs] - uncertainty of `t` itself (Firefox rounds
     *   performance.now() to 1 ms)
     * @returns {{index: number, certain: boolean, step: number|null}|null} —
     *   `index` is the midpoint guess when not `certain`; `step` is frames per
     *   refresh (null until a refresh interval is seen); null until a
     *   callback has said something about the frame clock
     */
    frameAt(t, slackMs) {
        if (!isFinite(this._lo) || !isFinite(this._hi)) return null;
        var s = slackMs || 0, r = this._rate;
        var a = Math.floor((t - s) * r + this._lo + 1e-9);
        var b = Math.floor((t + s) * r + this._hi - 1e-9);
        var mid = Math.floor(t * r + (this._lo + this._hi) / 2);
        var P = this._period || this._fallbackPeriod;
        // With a jump ahead awaiting confirmation, nothing is certain.
        return { index: a === b ? a : mid, certain: a === b && !this._suspect, step: P ? r * P : null };
    }
}

// ---------------------------------------------------------------------------
// Native resolution (1:1) — one video pixel per device pixel
// ---------------------------------------------------------------------------

/**
 * A zoom step that ends within this fraction of a view's native (1:1) scale
 * lands exactly on it (`snapZoomToNative`).
 */
export const NATIVE_SNAP_TOL = 0.02;

/**
 * After a wheel step snaps a view to 1:1, further wheel input in the SAME
 * direction is swallowed until the wheel has rested this long. A fast spin or
 * a trackpad's momentum would otherwise carry straight through 1:1 in the next
 * event; a fresh gesture goes on past it.
 */
export const NATIVE_SNAP_HOLD_MS = 250;

/**
 * Where a zoom step from `oldScale` to `newScale` lands, given the view's
 * native scale: a step that crosses `nativeScale`, or ends within
 * `NATIVE_SNAP_TOL` of it, lands exactly on it. A step that STARTS on it is
 * leaving 1:1 and is not snapped back (the product below is zero).
 *
 * @param {number} oldScale
 * @param {number} newScale
 * @param {number} nativeScale - the view's 1:1 scale (`VideoController.nativeZoomScales(view).x`)
 * @returns {{scale: number, snapped: boolean}}
 */
export function snapZoomToNative(oldScale, newScale, nativeScale) {
    if (!(nativeScale > 0) || newScale === oldScale || oldScale === nativeScale) {
        return { scale: newScale, snapped: false };
    }
    var crossed = (oldScale - nativeScale) * (newScale - nativeScale) < 0;
    var near = Math.abs(newScale / nativeScale - 1) <= NATIVE_SNAP_TOL;
    return (crossed || near) ? { scale: nativeScale, snapped: true } : { scale: newScale, snapped: false };
}

/**
 * The pane badge's hover-menu presets, in % of native resolution (1:1). 100
 * is the exact 1:1 path (`setZoomPercent` → `_enterNative`).
 */
export const ZOOM_PRESET_PERCENTS = [50, 100, 150, 200];

/**
 * A zoom percentage as SCREEN pixels : VIDEO pixels, in lowest terms — the
 * badge menu's hint beside each preset: 50 → "1:2", 100 → "1:1",
 * 150 → "3:2", 200 → "2:1".
 */
export function zoomRatioLabel(pct) {
    var a = Math.round(pct), x = a, y = 100;
    while (y) { var t = x % y; x = y; y = t; } // x = gcd(a, 100)
    return (a / x) + ':' + (100 / x);
}

/**
 * The pane badge's zoom read-out, as a percentage of native resolution: 100%
 * is one video pixel per device pixel, 200% two, 50% half. Only a view that IS
 * held at 1:1 reads exactly "100%": one a hair off it (or at the scale but off
 * the pixel grid) is still resampled, so it reads "99.8%" or "≈100%" rather
 * than rounding into a claim it does not meet.
 *
 * @param {number} scale - the view's zoom scale
 * @param {number|null} nativeScale - its 1:1 scale, or null when unknown
 * @param {boolean} isNative - the view is held at 1:1
 * @returns {string} e.g. "100%", "125%", "99.8%", "≈100%"; "Zoomed" without a 1:1 scale
 */
export function zoomPercentLabel(scale, nativeScale, isNative) {
    if (isNative) return '100%';
    if (!(nativeScale > 0) || !(scale > 0)) return 'Zoomed';
    var pct = 100 * scale / nativeScale;
    if (Math.round(pct) !== 100) return Math.round(pct) + '%';
    var tenth = Math.round(pct * 10) / 10;
    return tenth === 100 ? '≈100%' : tenth.toFixed(1) + '%';
}

// ---------------------------------------------------------------------------
// VideoController - Synchronized multi-view playback with overlay support
// ---------------------------------------------------------------------------
export class VideoController {
    /**
     * @param {Object} state - Shared application state
     *   state.views: Array of { name, decoder, canvas, ctx, overlayCanvas, overlayCtx }
     *   state.currentFrame: number
     *   state.totalFrames: number
     *   state.fps: number
     *   state.isPlaying: boolean
     *   state.playInterval: number|null
     *   state.nativeResolution: boolean — written here: every shown view is at
     *     1:1 (`setNativeResolution`, `_syncNativeMode`)
     * @param {Object} callbacks
     *   callbacks.updateSeekbar: (frameIndex) => void
     *   callbacks.drawOverlays: (frameIndex) => void
     *   callbacks.onPlaybackStateChange: (isPlaying) => void
     *   callbacks.log: (msg, level) => void
     *   callbacks.isViewShown: (view) => boolean
     *   callbacks.onZoomChange: () => void
     *   callbacks.onViewTransform: (view) => void — after every applyZoom
     */
    constructor(state, callbacks) {
        this.state = state;
        this.callbacks = callbacks || {};
        this._scrubPending = false;
        this._scrubTarget = null;
        this._isSeeking = false;
        this._resume = null;           // a pending `resumeAfterScrub`, or null
        this._scrubWaiters = [];       // resolved when the scrub queue drains
    }

    /**
     * The views to decode, play and paint: those with a decoder that are on
     * screen, as `callbacks.isViewShown(view)` reports (the app passes
     * `isViewDocked`). Undocked views — the 16 others while one camera is solo'd,
     * or panes the user closed — are skipped, so their decoders cost nothing.
     * Without the callback, or when it reports none shown, every view with a
     * decoder (the previous behaviour).
     *
     * A decoder that WAS shown at the previous call and is not now has its
     * decoded frames released (`releaseFrames`): left alone, the hidden views'
     * full frame caches (~8 GB on 17 cameras at 1680×1200) keep Chrome
     * garbage-collecting so often that the one view still shown stutters.
     * Compared by decoder, not view object: decoders are pooled and reused
     * across session switches, and one still in use must keep its frames.
     * Any change of the shown decoders also re-sizes every frame cache from
     * the shared budget (`_applyFrameCacheBudget`).
     */
    _shownViews() {
        var all = this.state.views.filter(function (v) { return v.decoder; });
        var isShown = this.callbacks.isViewShown;
        var shown = typeof isShown === 'function' ? all.filter(function (v) { return isShown(v); }) : all;
        if (!shown.length) shown = all;
        var prev = this._lastShownDecoders;
        var now = new Set(shown.map(function (v) { return v.decoder; }));
        this._lastShownDecoders = now;
        var changed = !prev || prev.size !== now.size;
        if (prev) {
            prev.forEach(function (d) {
                if (now.has(d)) return;
                changed = true;
                if (typeof d.releaseFrames === 'function') d.releaseFrames();
            });
        }
        if (changed) this._applyFrameCacheBudget(all, now);
        return shown;
    }

    /**
     * Size every decoder's frame cache from the shared budget
     * (`FRAME_CACHE_BUDGET_MB`, or `window.LUCID_FRAME_CACHE_MB`): a shown
     * view gets `frameCacheFrames(budget, shown views' frame sizes)`, so the
     * views on screen together stay within it — 60 frames for one solo'd
     * camera, 19 each for 17 cameras at 1680×1200. A hidden view gets the
     * share it would have with EVERY view shown: nothing steps it, but the
     * overlay-export preview decodes every view, and that must not refill 17
     * full caches either. Run whenever the set of shown decoders changes
     * (`_shownViews`), including the first call after a load.
     *
     * @param {Array} all - views with a decoder
     * @param {Set} shownDecoders
     */
    _applyFrameCacheBudget(all, shownDecoders) {
        var budget = FRAME_CACHE_BUDGET_MB;
        try {
            if (typeof window !== 'undefined' && window.LUCID_FRAME_CACHE_MB > 0) budget = +window.LUCID_FRAME_CACHE_MB;
        } catch (_) { /* ignore */ }
        var bytes = function (v) { return (v.videoWidth || 0) * (v.videoHeight || 0) * 4; };
        var shownBytes = [], allBytes = [];
        for (var i = 0; i < all.length; i++) {
            allBytes.push(bytes(all[i]));
            if (shownDecoders.has(all[i].decoder)) shownBytes.push(bytes(all[i]));
        }
        var nShown = frameCacheFrames(budget, shownBytes);
        var nAll = frameCacheFrames(budget, allBytes);
        for (var j = 0; j < all.length; j++) {
            var d = all[j].decoder;
            if (typeof d.setCacheSize === 'function') d.setCacheSize(shownDecoders.has(d) ? nShown : nAll);
        }
    }

    /**
     * Seek the shown views (`_shownViews`) to the given frame in parallel,
     * render, and call callbacks.
     */
    async seekToFrame(frameIndex) {
        if (frameIndex < 0) frameIndex = 0;
        if (frameIndex >= this.state.totalFrames) frameIndex = this.state.totalFrames - 1;

        this.state.currentFrame = frameIndex;
        var seekNumber = this._seeksStarted = (this._seeksStarted || 0) + 1;

        // Decode the shown views in parallel. While Chrome refuses decoders a view asks
        // again (noteDecoderRefusal), but not once the user has moved on (a newer seek or
        // scrub target, or playback starting or about to): then it paints nothing for this
        // frame (`moved`), and what came next paints.
        var self = this, moved = {};
        var stillWanted = function () {
            return self._seeksStarted === seekNumber && self._scrubTarget == null && !self._resume && !self.state.isPlaying;
        };
        var views = this._shownViews();
        var framePromises = views.map(function (view) {
            return view.decoder.getFrame(frameIndex, { stillWanted: stillWanted }).catch(function (e) {
                if (e && e.lucidSuperseded) return moved;
                videoLog("Error decoding frame " + frameIndex + " for view " + view.name + ": " + e.message, "error");
                return null;
            });
        });

        var frames = await Promise.all(framePromises);

        // A later seek has already painted (its frame was cached, say): this one
        // must not put its older picture over it. Seeks finishing in order all
        // paint, so stepping faster than frames decode still shows them.
        if (seekNumber < this._lastSeekPainted) return;

        // A view stopped asking for its picture (`moved`): what took over paints, so this
        // seek paints nothing. Painting the others' pictures and this frame's poses would
        // leave that view's older picture under them until then. If what took over went
        // away without painting (playback stopped at once, a resume cancelled), ask again.
        if (frames.indexOf(moved) >= 0) {
            if (!stillWanted()) return;
            return this.seekToFrame(this.state.currentFrame);
        }
        this._lastSeekPainted = seekNumber;

        // Render each frame to its canvas and clear/redraw overlays
        var unreadable = null;
        for (var i = 0; i < views.length; i++) {
            var view = views[i];
            var videoFrame = frames[i];

            if (videoFrame && view.ctx && view.canvas) {
                // Draw video frame to the main canvas. A cached bitmap can have
                // been closed while this seek awaited the other views (its view
                // went off screen: `releaseFrames`) — skip it rather than throw.
                try { view.ctx.drawImage(videoFrame, 0, 0, view.canvas.width, view.canvas.height); }
                catch (e) { /* closed bitmap — the view is no longer shown */ }
            } else if (view.ctx && view.canvas && (view.decoder instanceof EmbeddedVideoDecoder
                    || (view.decoder.samples && frameIndex < view.decoder.samples.length))) {
                // A frame with no picture to show: a video file that can't be read
                // (fileUnreadable), or a .slp's embedded images, which cover only
                // some frames. Without this, the last picture stays up under this
                // frame's poses.
                view.ctx.clearRect(0, 0, view.canvas.width, view.canvas.height);
                if (view.decoder.fileUnreadable) unreadable = view.decoder;
            }

            // Clear the overlay canvas for fresh overlay drawing
            if (view.overlayCtx && view.overlayCanvas) {
                view.overlayCtx.clearRect(0, 0, view.overlayCanvas.width, view.overlayCanvas.height);
            }
        }

        // Call overlay drawing callback (e.g., render pose skeletons)
        // Wrapped in try-catch so seekbar always updates even if overlays fail
        if (this.callbacks.drawOverlays) {
            try {
                this.callbacks.drawOverlays(frameIndex);
            } catch (e) {
                console.error('[seekToFrame] drawOverlays error:', e);
            }
        }

        // Update seekbar position
        if (this.callbacks.updateSeekbar) {
            this.callbacks.updateSeekbar(frameIndex);
        }

        // Said again each time: another message may have replaced it, and the blank picture needs its reason.
        if (unreadable) notifyVideoRead(unreadable, true);
    }

    /**
     * Decode and draw the current frame again, once anything in flight is done (a
     * video file that could not be read is back). Never while playing, and never
     * in place of a frame the user has asked for since.
     */
    redrawCurrentFrame() {
        if (this.state.isPlaying || this._scrubTarget !== null) return;
        this._scrubTarget = this.state.currentFrame;
        if (!this._isSeeking) this._processScrub();
    }

    /**
     * Coalesced seeking during scrubbing - drops intermediate frames
     * to keep the UI responsive during fast mouse drags.
     */
    scrubToFrame(frame) {
        // Scrubbing implies pausing. Stop native playback first so the rAF play
        // loop and the scrub don't fight over the frame and `state.isPlaying`
        // stays consistent with reality (a stuck `isPlaying` makes the play
        // button no-op — issue #115 followup).
        if (this.state.isPlaying) this.stopPlayback();
        // A new scrub cancels a pending resume: whoever scrubs next decides
        // whether playback continues (the seekbar asks again on release).
        this._resume = null;

        this._scrubTarget = frame;

        if (this._isSeeking) {
            // Already seeking, the target is saved and will be processed
            return;
        }

        this._processScrub();
    }

    async _processScrub() {
        if (this._scrubTarget === null) return;

        this._isSeeking = true;
        var target = this._scrubTarget;
        this._scrubTarget = null;

        try {
            await this.seekToFrame(target);
        } catch (e) {
            videoLog("Scrub seek error: " + e.message, "error");
        }

        this._isSeeking = false;

        // If another scrub came in while we were seeking, process it
        if (this._scrubTarget !== null) {
            this._processScrub();
            return;
        }
        var waiters = this._scrubWaiters;
        this._scrubWaiters = [];
        for (var i = 0; i < waiters.length; i++) waiters[i]();
    }

    /** Resolves once no scrub is in flight or queued (immediately if none is). */
    _scrubSettled() {
        if (!this._isSeeking && this._scrubTarget === null) return Promise.resolve();
        var self = this;
        return new Promise(function (resolve) { self._scrubWaiters.push(resolve); });
    }

    /**
     * Play again from wherever the current scrub lands — what the seekbar does
     * on release when the video was playing before the click. A scrub always
     * stops playback (two loops must not fight over the frame), so this waits
     * for the scrub queue to drain, then for `prepare(frame)` if given (the app
     * hydrates a lazy project's frames ahead, as the Play button does), then
     * starts playback at `state.currentFrame`.
     *
     * Pending until playback starts. A later `scrubToFrame` or `stopPlayback`
     * cancels it, so an arrow-key step or a session switch in that window
     * leaves the video paused; `resumePending` lets the next seekbar press know
     * the video still counts as playing.
     */
    resumeAfterScrub(prepare) {
        var self = this;
        var token = {};
        this._resume = token;
        this._scrubSettled().then(function () {
            if (self._resume !== token) return;
            return prepare ? prepare(self.state.currentFrame) : null;
        }).then(function () {
            if (self._resume !== token) return;
            self._resume = null;
            if (!self.state.isPlaying) self.startPlayback();
        }).catch(function (e) {
            if (self._resume === token) self._resume = null;
            videoLog("Resume after scrub failed: " + (e && e.message), "error");
        });
    }

    /** True while a `resumeAfterScrub` is waiting to start playback. */
    get resumePending() {
        return this._resume !== null;
    }

    /**
     * Toggle playback on/off.
     */
    togglePlayback() {
        if (this.state.isPlaying) {
            this.stopPlayback();
        } else {
            this.startPlayback();
        }
    }

    /**
     * Whether buffered mediabunny playback is enabled. OPT-IN only
     * (`window.LUCID_PLAYBACK_BACKEND='buffered'` / `'mediabunny'`): the
     * buffered path is frame-accurate but DECODE-BOUND — WebCodecs can't
     * software-decode real-time multi-view HEVC, so it plays in choppy spurts.
     * The native <video> path (default) plays smoothly; frame-accurate STEPPING
     * still uses the mediabunny backend regardless of this setting, so only
     * continuous playback differs.
     */
    _bufferedPlaybackEnabled() {
        try {
            var flag = (typeof window !== 'undefined') && window.LUCID_PLAYBACK_BACKEND;
            return flag === 'buffered' || flag === 'mediabunny';
        } catch (_) { /* ignore */ }
        return false;
    }

    /**
     * Which loop drives NATIVE playback:
     * - `'refresh'` (default): redraw on every display refresh from per-view
     *   `VideoFrame` captures, each view overlaid at its own captured frame.
     * - `'rvfc'` (opt-in via `window.LUCID_PLAYBACK_LOOP='rvfc'`): the previous
     *   loop, driven by the PRIMARY view's requestVideoFrameCallback — every
     *   view redrawn at the primary's presented-frame index. Kept for A/B.
     * @returns {'refresh'|'rvfc'}
     */
    _playbackLoopMode() {
        try {
            if (typeof window !== 'undefined' && window.LUCID_PLAYBACK_LOOP === 'rvfc') return 'rvfc';
        } catch (_) { /* ignore */ }
        return 'refresh';
    }

    /**
     * Buffered, video-led playback off the mediabunny decode cache.
     *
     * Producer: `pump(view)` keeps decoding CHUNK-sized ranges ahead of the
     * playhead into each backend's LRU cache (serialized per backend via
     * `view._mbBusy` so two `decodeRange` streams never run on one sink at once).
     * The backend `cacheSize` is enlarged to `W + CHUNK + margin` so the whole
     * read-ahead window survives eviction, and restored on stop.
     *
     * Consumer: a wall-clock rAF loop computes the real-time target frame, then
     * advances `drawn` only to the newest frame <= target that is decoded in
     * EVERY view (`allCached`). `paint(f)` draws each view's cached bitmap and
     * the pose overlay for that SAME `f` synchronously — so the overlay can
     * never lead the video. Under decode pressure it drops frames (jumps `drawn`
     * forward to stay real-time) or holds the last frame during an underrun;
     * either way video and overlay share one index. Tunables:
     * `window.LUCID_PLAYBACK_BUFFER` (frames ahead), `LUCID_PLAYBACK_CHUNK`.
     */
    _startBufferedPlayback(views) {
        var self = this;
        var now = function () {
            return (typeof performance !== 'undefined' && performance.now)
                ? performance.now() : Date.now();
        };
        var fps = this.state.fps || (views[0].decoder && views[0].decoder._fps) || 30;
        var speed = this.state.speedMultiplier || 1.0;
        var startFrame = this.state.currentFrame;
        var total = this.state.totalFrames;

        var win = (typeof window !== 'undefined') ? window : {};
        var W = win.LUCID_PLAYBACK_BUFFER || Math.max(24, Math.round(fps));   // ~1s read-ahead
        var CHUNK = win.LUCID_PLAYBACK_CHUNK || 12;                            // decode granularity
        var MARGIN = 16;

        // Enlarge each backend's cache so the read-ahead window survives LRU
        // eviction; remember the original size to restore on stop.
        views.forEach(function (v) {
            var b = v.decoder._mbBackend;
            v._mbSavedCacheSize = b.cacheSize;
            b.cacheSize = Math.max(b.cacheSize, W + CHUNK + MARGIN);
            v._mbFrontier = startFrame;   // next frame index this view still needs decoded
            v._mbBusy = false;
        });
        self._bufViews = views;   // for stopPlayback cleanup

        self._playTarget = startFrame;
        var drawn = startFrame - 1;
        var startTime = now();

        function pump(v) {
            var b = v.decoder && v.decoder._mbBackend;
            if (!b || v._mbBusy || !self.state.isPlaying) return;
            var want = Math.min(self._playTarget + W, total - 1);
            var start = Math.max(v._mbFrontier, drawn + 1);   // skip frames already passed
            if (start > want) { v._mbFrontier = start; return; }   // buffer full enough
            var end = Math.min(start + CHUNK - 1, want);
            v._mbBusy = true;
            b.prefetch(start, end).then(function () {
                v._mbFrontier = end + 1;
                v._mbBusy = false;
                if (self.state.isPlaying) pump(v);   // keep filling toward `want`
            }).catch(function () { v._mbBusy = false; });
        }

        function allCached(f) {
            for (var i = 0; i < views.length; i++) {
                var b = views[i].decoder._mbBackend;
                if (!b || !b.cache || !b.cache.has(f)) return false;
            }
            return true;
        }

        // Optional instrumentation (window.LUCID_PLAYBACK_DEBUG) — one line/sec:
        // achieved fps, mean video-draw ms, mean overlay ms, underrun ratio and
        // buffer depth. This tells us whether playback is DECODE-bound (high
        // underrun, deep buffer never fills) or OVERLAY-bound (high overlay ms).
        var DEBUG = !!(win.LUCID_PLAYBACK_DEBUG);
        var dbg = { painted: 0, drawMs: 0, ovMs: 0, under: 0, ticks: 0, last: startTime };

        function paint(f) {
            var t0 = DEBUG ? now() : 0;
            for (var i = 0; i < views.length; i++) {
                var view = views[i];
                var b = view.decoder._mbBackend;
                var bmp = b.cache.get(f);
                if (bmp && view.ctx && view.canvas) {
                    // Touch LRU order so the just-shown frame isn't evicted next.
                    b.cache.delete(f); b.cache.set(f, bmp);
                    view.ctx.drawImage(bmp, 0, 0, view.canvas.width, view.canvas.height);
                }
                if (view.overlayCtx && view.overlayCanvas) {
                    view.overlayCtx.clearRect(0, 0, view.overlayCanvas.width, view.overlayCanvas.height);
                }
            }
            var t1 = DEBUG ? now() : 0;
            self.state.currentFrame = f;
            if (self.callbacks.drawOverlays) self.callbacks.drawOverlays(f);
            if (self.callbacks.updateSeekbar) self.callbacks.updateSeekbar(f);
            if (DEBUG) { dbg.painted++; dbg.drawMs += (t1 - t0); dbg.ovMs += (now() - t1); }
        }

        function loop() {
            if (!self.state.isPlaying) return;
            var elapsed = (now() - startTime) / 1000;
            var target = startFrame + Math.floor(elapsed * fps * speed);
            if (target > total - 1) target = total - 1;
            self._playTarget = target;

            if (target > drawn) {
                // Advance to the newest frame <= target decoded in ALL views.
                var f = target;
                while (f > drawn && !allCached(f)) f--;
                if (f > drawn) { drawn = f; paint(f); }
                else if (DEBUG) { dbg.under++; }   // underrun — held last frame
            }

            for (var i = 0; i < views.length; i++) pump(views[i]);

            if (DEBUG) {
                dbg.ticks++;
                var tn = now();
                if (tn - dbg.last >= 1000) {
                    var secs = (tn - dbg.last) / 1000;
                    var minFrontier = Infinity;
                    for (var vi = 0; vi < views.length; vi++) {
                        minFrontier = Math.min(minFrontier, views[vi]._mbFrontier);
                    }
                    videoLog('[buffered] ' + (dbg.painted / secs).toFixed(1) + ' fps'
                        + ' | draw ' + (dbg.painted ? (dbg.drawMs / dbg.painted).toFixed(1) : '0') + 'ms'
                        + ' overlay ' + (dbg.painted ? (dbg.ovMs / dbg.painted).toFixed(1) : '0') + 'ms'
                        + ' | underrun ' + dbg.under + '/' + dbg.ticks
                        + ' | buffered ' + (minFrontier - 1 - drawn) + ' ahead (drawn=' + drawn + ' target=' + target + ')');
                    dbg.painted = 0; dbg.drawMs = 0; dbg.ovMs = 0; dbg.under = 0; dbg.ticks = 0; dbg.last = tn;
                }
            }

            if (drawn >= total - 1 && target >= total - 1) { self.stopPlayback(); return; }
            self._playRAF = requestAnimationFrame(loop);
        }

        // Prime the buffer, then start the clock/loop.
        for (var i = 0; i < views.length; i++) pump(views[i]);
        self._playRAF = requestAnimationFrame(loop);
    }

    /**
     * Start playback using native HTML5 video play + requestAnimationFrame.
     * This is much faster than per-frame seeking because the browser handles
     * decoding natively and we just draw the current video frame each animation frame.
     */
    startPlayback() {
        if (this.state.isPlaying) return;

        // Each shown view plays its own <video>, and one whose file can't be read
        // only hangs: it would hold the others up with nothing moving. Its file
        // coming back, or taking it off screen, lets this start.
        var gone = this._shownViews().find(function (v) { return v.decoder.fileUnreadable; });
        if (gone) { notifyVideoRead(gone.decoder, true); return; }

        this.state.isPlaying = true;
        this._playRun = (this._playRun || 0) + 1;
        var self = this;
        // Playback decodes on its own: free the paused-stepping streams' decoders
        // AND every cached decoded frame. Playback never reads the caches, and
        // by the time it stops they hold frames from wherever stepping last
        // was. Held through playback they are what made it garbage-collect
        // most of the time: 17 cameras x 36 cached frames (4.9 GB) played at
        // ~13 redraws/s with 64% of the main thread in GC, 24 frames at ~54/s.
        this.state.views.forEach(function (v) {
            var d = v.decoder;
            if (!d) return;
            if (typeof d.releaseFrames === 'function') d.releaseFrames();
            else if (d.releaseStepCursor) d.releaseStepCursor();
            // VideoFrame timestamps (judgeVideoFrameTimestamps): a judgement
            // still open belongs to the last playback, and a 'bad' that only
            // ran out of time gets another look in this one.
            d._vfTsCheck = null;
            if (d._vfTimestamps === 'bad' && d._vfTsWhy === 'timeout') { d._vfTimestamps = undefined; d._vfTsWhy = null; }
        });

        // Images embedded in a .slp have no <video> to play.
        if (this._shownViews().some(function (v) { return v.decoder instanceof EmbeddedVideoDecoder; })) {
            this._playBySeeking();
            if (this.callbacks.onPlaybackStateChange) {
                this.callbacks.onPlaybackStateChange(true);
            }
            videoLog("Playback started (embedded images)");
            return;
        }

        // ------------------------------------------------------------------
        // Buffered mediabunny playback (issue #115 follow-up) — OPT-IN.
        //
        // The buffered path is VIDEO-LED and frame-accurate: it only advances to
        // a frame already decoded in the cache of EVERY view, then paints that
        // frame's video bitmap AND its pose overlay for the SAME index in one
        // synchronous pass, so the overlay can never lead the video. BUT it is
        // decode-bound — WebCodecs can't sustain real-time multi-view HEVC
        // decode, so it plays in choppy spurts. It is therefore OPT-IN only
        // (`_bufferedPlaybackEnabled()`, via `window.LUCID_PLAYBACK_BACKEND`);
        // the default is the smooth native <video> path below. Frame-accurate
        // stepping/seeking uses the mediabunny backend on BOTH paths, so only
        // continuous playback differs.
        // Only the views on screen play (`_shownViews`): every <video> playing
        // is a full-rate decode, and every refresh captures each playing view.
        var allViews = this._shownViews();
        var mbViews = allViews.filter(function (v) { return v.decoder._mbBackend; });
        if (allViews.length > 0 && mbViews.length === allViews.length
            && this._bufferedPlaybackEnabled()) {
            this._startBufferedPlayback(allViews);
            if (this.callbacks.onPlaybackStateChange) {
                this.callbacks.onPlaybackStateChange(true);
            }
            videoLog("Playback started (buffered mediabunny)");
            return;
        }

        // Start native playback on the shown views
        // Compute effective playback rate: (desired FPS / native FPS) * speed multiplier
        var speedMult = this.state.speedMultiplier || 1.0;
        var views = allViews;
        // Which views are playing. If that changes mid-playback (a different
        // camera solo'd, a pane closed or docked), the loops below restart
        // playback: a newly shown view's <video> is paused wherever it was
        // left, and a restart re-seeks and plays exactly the views now shown.
        var viewsKey = function (vs) { return vs.map(function (v) { return v.name; }).join('\n'); };
        var playingKey = viewsKey(views);
        var restartIfShownChanged = function (cur) {
            if (viewsKey(cur) === playingKey) return false;
            self.stopPlayback();
            self.startPlayback();
            return true;
        };
        var nativeFps = (views.length > 0 && views[0].decoder.videoTrack && views[0].decoder.videoTrack.duration > 0)
            ? views[0].decoder.samples.length / (views[0].decoder.videoTrack.duration / views[0].decoder.videoTrack.timescale)
            : (this.state.fps || 30);
        var rate = ((this.state.fps || 30) / nativeFps) * speedMult;
        // Seek every view to the current frame and WAIT for the seek to settle
        // before calling play(): play() while a seek is in flight is rejected by
        // the browser (swallowed by playNative's `.catch`), which left playback
        // stuck after scrubbing (issue #115 followup — mediabunny stepping no
        // longer moves `_videoEl.currentTime`, so this pre-play seek is real).
        var startFrame = this.state.currentFrame;
        // A paused <video> Chrome has suspended (it frees its decoder after a while
        // paused) takes a decoder again on this seek or on play(): no stepping
        // decoder may hold one meanwhile (claimPlaybackDecoders; the views' own
        // were released above, this also closes those still shutting down and
        // other views'). Held until every shown <video> plays.
        var releaseClaim = this._playClaim = claimPlaybackDecoders();
        var seekAll = function () {
            return Promise.all(views.map(function (v) {
                var d = v.decoder;
                if (d._videoEl) d._videoEl.playbackRate = rate;
                if (typeof d.seekNativeSettled === 'function') return d.seekNativeSettled(startFrame);
                if (d.seekNative) d.seekNative(startFrame);
                return Promise.resolve();
            }));
        };
        // ...and once the stepping decoders closed just now have given their slots back
        // (stepDecodersFreed: no wait after ordinary stepping; up to DECODER_FREE_MS after
        // a burst of back-steps)
        var freed = stepDecodersFreed();
        (freed ? freed.then(function () { return self.state.isPlaying ? seekAll() : null; }) : seekAll()).then(function () {
            if (!self.state.isPlaying) { releaseClaim(); return; }   // user paused during the seek wait
            var dead = self._deadVideos(views, startFrame);
            if (dead.length) { releaseClaim(); self._playOnWithoutVideos(dead); return; }
            var playing = [];
            for (var i = 0; i < views.length; i++) {
                var dv = views[i].decoder;
                if (dv.playNative) playing.push(Promise.resolve(dv.playNative()).then(playedOn.bind(null, dv._videoEl, 1000)));
            }
            // held until each has played on from where it was (decoding: its decoder exists by then)
            Promise.all(playing).then(releaseClaim, releaseClaim);
            startLoop();
        });

        // Draw one playback frame: paint the video and the pose overlay for the
        // SAME index — `frameIdx`, which is the presented-frame index from rVFC
        // `mediaTime` (so it tracks the frame actually on screen, not the clock).
        // Returns false if playback should stop (past the end / paused).
        function drawPlaybackFrame(frameIdx) {
            if (!self.state.isPlaying) return false;
            if (frameIdx >= self.state.totalFrames) { self.stopPlayback(); return false; }
            self.state.currentFrame = frameIdx;

            var currentViews = self._shownViews();
            if (restartIfShownChanged(currentViews)) return false;
            for (var j = 0; j < currentViews.length; j++) {
                var view = currentViews[j];
                if (view.decoder.drawCurrentFrame) {
                    view.decoder.drawCurrentFrame(view.ctx, view.canvas.width, view.canvas.height);
                }
                if (view.overlayCtx && view.overlayCanvas) {
                    view.overlayCtx.clearRect(0, 0, view.overlayCanvas.width, view.overlayCanvas.height);
                }
            }
            if (self.callbacks.drawOverlays) self.callbacks.drawOverlays(frameIdx);
            if (self.callbacks.updateSeekbar) self.callbacks.updateSeekbar(frameIdx);
            return true;
        }

        // Per-refresh playback (the default — see `_playbackLoopMode`). Each
        // display refresh, capture every view's current video frame as a
        // VideoFrame (`decoder.captureCurrentFrame`), and paint EXACTLY the
        // frame chosen for that view, overlaying it at that frame's own index:
        // video and overlay cannot disagree in any view, and the redraw rate is
        // the display's — not whatever rate Chrome happens to present the
        // (off-page) primary <video> at, which for high-fps video was measured
        // to vary at random between ~60 and ~120 Hz per playback start on a
        // 120 Hz display (tests/e2e/_bench-playback.mjs, 150 fps project).
        //
        // WHICH frame each view shows is set by a PlaybackSchedule — a frame
        // clock locked to the refresh timestamps — so frames are held for a
        // regular number of refreshes instead of whatever the sampling phase
        // gives. A capture that arrives a refresh early is held (`pending`) and
        // shown in its slot; all views aim at the same scheduled frame. A
        // refresh where no view's frame changes draws nothing.
        var schedule = new PlaybackSchedule();
        var shown = null;     // per view: index currently painted on its canvas
        var pending = null;   // per view: {frame, index} captured early, held for its slot
        function closeCap(c) {
            if (c && c.frame) { try { c.frame.close(); } catch (e) { /* ignore */ } }
        }
        // Fallback for views whose VideoFrame timestamps are unusable (Safari,
        // Firefox — see judgeVideoFrameTimestamps): draw the <video> directly
        // and take the frame index from its requestVideoFrameCallback
        // (Safari, one callback per shown picture: painted IN the callback at
        // its `mediaTime`; Firefox, ~24 coalesced callbacks/s: painted on the
        // refresh, indexed by a CoalescedFrameClock evaluated at the instant
        // of the draw), else from its clock when there is no rVFC.
        // rVFC is registered ONLY for those views: registering it on every
        // view changed Chrome's presentation behaviour.
        //
        // Until a view's first callback its index is UNKNOWN (null) and its
        // canvas keeps the paused frame it showed — `startFrame`. The clock is
        // not a stand-in: after the pre-play seek Safari's `drawImage` keeps
        // painting the PRE-seek picture until it presents a new one, which
        // overlaid frame 279 on a picture of frame 66 (verify/pause-xb.html).
        var coalesced = rvfcCallbacksCoalesced();
        var fallback = [];   // per view: { el, id, mt, clock|null, skips, firstIdx, trusted, painted }
        self._refreshFallback = fallback;   // diagnostics only (tests/e2e/_verify-playback-loop.html)
        var refreshMs = null;                // display refresh interval (ms), as PlaybackSchedule measures it
        var refreshDeltas = [], lastNow = null;
        function fallbackState(j, view) {
            var dec = view.decoder, el = dec._videoEl;
            var f = fallback[j];
            if (!f && el && typeof el.requestVideoFrameCallback === 'function') {
                f = fallback[j] = { el: el, id: null, mt: null, clock: coalesced ? new CoalescedFrameClock() : null,
                    skips: 0, firstIdx: null, trusted: false, painted: null };
                var onVF = function (cbNow, md) {
                    if (fallback[j] !== f || !self.state.isPlaying) return;
                    f.mt = md && typeof md.mediaTime === 'number' ? md.mediaTime : el.currentTime;
                    var fps = dec._fps || self.state.fps || 30;
                    var vi = Math.round(Math.max(0, f.mt - (dec._firstTime || 0)) * fps);
                    if (f.clock) {
                        f.clock.observe(cbNow, vi, md && md.expectedDisplayTime,
                            fps * (el.playbackRate || 1) / 1000, refreshMs);
                    } else {
                        // One callback per shown picture (Safari): paint it
                        // HERE, where `drawImage` and `mediaTime` are the same
                        // frame (measured 100%); by the refresh a 150 fps
                        // video could already be 1–2 frames on. But not until
                        // the reported frame first CHANGES: the first callback
                        // after the pre-play seek carries stale metadata —
                        // the pre-seek frame (541 over a picture of 210), or
                        // the seek target over the frame before it.
                        if (f.firstIdx == null) f.firstIdx = vi;
                        else if (vi !== f.firstIdx) f.trusted = true;
                        if (f.trusted && vi !== f.painted && view.ctx && view.canvas && dec.drawCurrentFrame
                            && dec.drawCurrentFrame(view.ctx, view.canvas.width, view.canvas.height) !== false) {
                            f.painted = vi;
                        }
                    }
                    f.id = el.requestVideoFrameCallback(onVF);
                };
                f.id = el.requestVideoFrameCallback(onVF);
            }
            return f;
        }
        // The frame a fallback view's `drawImage(<video>)` paints at time `t`
        // (performance.now(); {index, certain}), or null while unknown (above).
        function fallbackFrame(j, view, t) {
            var dec = view.decoder;
            var f = fallbackState(j, view);
            if (!f) {
                var ci = dec.getCurrentFrameIndex ? dec.getCurrentFrameIndex() : null;
                return ci == null ? null : { index: ci, certain: true };
            }
            if (f.clock) return f.mt == null ? null : f.clock.frameAt(t, 1);   // Firefox rounds now() to 1 ms
            return f.painted == null ? null : { index: f.painted, certain: true, painted: true };
        }
        // Held VideoFrames and fallback rVFCs must not outlive playback
        // (stopPlayback calls this).
        self._refreshCleanup = function () {
            if (pending) for (var p = 0; p < pending.length; p++) closeCap(pending[p]);
            pending = null;
            shown = null;
            for (var r = 0; r < fallback.length; r++) {
                var fb = fallback[r];
                if (fb && fb.id != null && fb.el.cancelVideoFrameCallback) {
                    try { fb.el.cancelVideoFrameCallback(fb.id); } catch (e) { /* ignore */ }
                }
            }
            fallback = [];
            self._refreshFallback = fallback;
        };
        function drawRefreshFrame(now) {
            if (!self.state.isPlaying) return false;
            var cur = self._shownViews();
            if (!cur.length) return false;
            if (restartIfShownChanged(cur)) return false;
            var dead = self._deadVideos(cur);
            if (dead.length) { self._playOnWithoutVideos(dead); return false; }
            var n = cur.length;
            if (!shown || shown.length !== n) {
                if (pending) for (var q = 0; q < pending.length; q++) closeCap(pending[q]);
                shown = new Array(n).fill(null);
                pending = new Array(n).fill(null);
                schedule.reset();
            }
            if (lastNow != null) {
                // min of the first few (a missed vsync only makes one longer), then tracked
                var dt = now - lastNow;
                if (dt > 3 && dt < 50) {
                    if (refreshMs == null) {
                        refreshDeltas.push(dt);
                        if (refreshDeltas.length >= 4) refreshMs = Math.min.apply(null, refreshDeltas);
                    } else if (Math.abs(dt - refreshMs) < 0.25 * refreshMs) {
                        refreshMs = 0.95 * refreshMs + 0.05 * dt;
                    }
                }
            }
            lastNow = now;
            var caps = new Array(n), idx = new Array(n);
            var live = new Array(n).fill(false);   // painted from the <video> itself (fallback)
            var keep = new Array(n).fill(false);   // capture retained as pending
            try {
                for (var j = 0; j < n; j++) {
                    var dec = cur[j].decoder;
                    if (dec._vfTimestamps === undefined && videoFrameCaptureUnsafe()) {
                        dec._vfTimestamps = 'bad';
                        videoLog('Playback: WebKit — never capturing VideoFrames from a <video> (their timestamps are the clock); '
                            + 'drawing the <video> directly, frame index from requestVideoFrameCallback');
                    }
                    var tsMode = dec._vfTimestamps;
                    caps[j] = (tsMode !== 'bad' && dec.captureCurrentFrame) ? dec.captureCurrentFrame() : null;
                    if (caps[j] && tsMode === undefined) tsMode = judgeVideoFrameTimestamps(dec, caps[j]);
                    if (caps[j] && (tsMode === 'ok' || tsMode === 'lagging')) {
                        // 'lagging': still judging, but the timestamp moves —
                        // it is this capture's own frame (judgeVideoFrameTimestamps).
                        idx[j] = caps[j].index;
                    } else if (caps[j] && tsMode === undefined) {
                        // Still judging the timestamps: nothing about this
                        // view's picture is known yet — keep the paused frame.
                        closeCap(caps[j]); caps[j] = null;
                        idx[j] = null;
                    } else {
                        // Unusable timestamps, or no capture: paint the
                        // <video> itself, index from rVFC / clock.
                        closeCap(caps[j]); caps[j] = null;
                        live[j] = true;
                        var ff = fallbackFrame(j, cur[j], performance.now());
                        idx[j] = ff ? ff.index : null;
                    }
                }
                var dec0 = cur[0].decoder, primaryEl = dec0._videoEl;
                if ((idx[0] != null && idx[0] >= self.state.totalFrames) || (primaryEl && primaryEl.ended)) {
                    self.stopPlayback();
                    return false;
                }
                var rate = (dec0._fps || self.state.fps || 30) *
                    ((primaryEl && primaryEl.playbackRate) || 1) / 1000;
                // The schedule follows the primary's CAPTURES; with none, every
                // captured view simply shows its newest frame.
                var target = (idx[0] != null && !live[0]) ? schedule.update(now, idx[0], rate) : Infinity;

                var changed = false;
                for (var k = 0; k < n; k++) {
                    var view = cur[k];
                    if (live[k]) {
                        // Painted live: the frame is whatever the <video> shows
                        // at the instant of the draw, so take the index THEN
                        // (8 views take milliseconds to draw). Firefox: when a
                        // frame boundary may fall right at that instant, a
                        // frame spans ~2+ refreshes (60 fps on 120 Hz) and the
                        // next refresh would be certain, keep the frame already
                        // on the canvas (before the first draw, the paused one)
                        // instead — the new one lands certain a refresh later,
                        // normally with every frame still shown for the same
                        // number of refreshes. With ~1 frame per refresh a skip
                        // would be a hold then a jump, so there it draws the
                        // midpoint guess. An estimate never steps backwards
                        // (Firefox's picture doesn't).
                        var tDraw = performance.now();
                        var fbk = idx[k] == null ? null : fallbackFrame(k, view, tDraw);
                        if (!fbk) continue;
                        var fs = fallback[k];
                        var est = !!(fs && fs.clock);
                        if (est && !fbk.certain && fbk.step != null && fbk.step <= 0.55 && fs.skips < 2) {
                            var nxt = fs.clock.frameAt(tDraw + (refreshMs || 1000 / 60), 1);
                            if (nxt && nxt.certain) { fs.skips++; continue; }
                        }
                        if (fs) fs.skips = 0;
                        if (shown[k] != null && (est ? fbk.index <= shown[k] : fbk.index === shown[k])) continue;
                        if (fbk.painted) { shown[k] = fbk.index; changed = true; continue; }   // drawn in its rVFC
                        if (view.ctx && view.canvas && view.decoder.drawCurrentFrame
                            && view.decoder.drawCurrentFrame(view.ctx, view.canvas.width, view.canvas.height) !== false) {
                            shown[k] = fbk.index;
                            changed = true;
                        }
                        continue;
                    }
                    var pend = pending[k];
                    // No SECONDARY view may run ahead of the primary: the
                    // schedule is a free-running clock, so on a >60 Hz display
                    // `target` can reach a frame only some views have captured
                    // yet, and those would paint it while the primary holds —
                    // cameras one frame apart, with the overlay drawn at the
                    // primary's index.
                    var tk = (k === 0 || shown[0] == null || live[0]) ? target : Math.min(target, shown[0]);
                    var pick = pickScheduledFrame(tk, shown[k], pend ? pend.index : null, idx[k]);
                    if (pick === 'cap' && idx[k] !== shown[k]) {
                        if (view.ctx && view.canvas) view.ctx.drawImage(caps[k].frame, 0, 0, view.canvas.width, view.canvas.height);
                        shown[k] = idx[k];
                        changed = true;
                    } else if (pick === 'pending' && pend.index !== shown[k]) {
                        if (view.ctx && view.canvas) view.ctx.drawImage(pend.frame, 0, 0, view.canvas.width, view.canvas.height);
                        shown[k] = pend.index;
                        changed = true;
                    }
                    // Hold at most ONE future frame (the earliest still ahead of
                    // the screen); everything else is released.
                    var cand = caps[k] && idx[k] > shown[k] ? caps[k] : null;
                    var curPend = pending[k] && pending[k].index > shown[k] ? pending[k] : null;
                    if (pending[k] && pending[k] !== curPend) { closeCap(pending[k]); pending[k] = null; }
                    if (cand && (!curPend || cand.index < curPend.index)) {
                        if (curPend) closeCap(curPend);
                        pending[k] = cand;
                        keep[k] = true;
                    }
                }
                if (!changed) return true;   // nothing new on screen: keep the last image

                // A view not yet drawn still shows the paused frame.
                var mainIdx = shown[0] != null ? shown[0] : startFrame;
                self.state.currentFrame = mainIdx;
                var viewFrames = {};
                for (var m = 0; m < n; m++) {
                    var v = cur[m];
                    if (v.overlayCtx && v.overlayCanvas) {
                        v.overlayCtx.clearRect(0, 0, v.overlayCanvas.width, v.overlayCanvas.height);
                    }
                    viewFrames[v.name] = shown[m] != null ? shown[m] : startFrame;
                }
                if (self.callbacks.drawOverlays) self.callbacks.drawOverlays(mainIdx, viewFrames);
                if (self.callbacks.updateSeekbar) self.callbacks.updateSeekbar(mainIdx);
                return true;
            } finally {
                // VideoFrames hold decoder/GPU buffers: release every capture
                // that wasn't kept as a pending frame.
                for (var c = 0; c < caps.length; c++) if (!keep[c]) closeCap(caps[c]);
            }
        }

        function startLoop() {
            var live = views;
            var primaryDec = live.length ? live[0].decoder : null;
            var primaryEl = primaryDec && primaryDec._videoEl;
            var fps = (primaryDec && primaryDec._fps) || self.state.fps || 30;

            if (self._playbackLoopMode() === 'refresh' && typeof requestAnimationFrame === 'function') {
                videoLog('Playback loop: per-refresh, scheduled per-view VideoFrame capture');
                var onRefresh = function (now) {
                    if (!self.state.isPlaying) return;
                    var keepGoing = true;
                    try { keepGoing = drawRefreshFrame(now); }
                    catch (e) { console.error('[playback] refresh draw failed:', e); }
                    if (keepGoing !== false && self.state.isPlaying) self._playRAF = requestAnimationFrame(onRefresh);
                };
                self._playRAF = requestAnimationFrame(onRefresh);
                return;
            }

            // Opt-in (`window.LUCID_PLAYBACK_LOOP='rvfc'`): the previous loop.
            // Prefer requestVideoFrameCallback: its `metadata.mediaTime` is the
            // timestamp of the frame ACTUALLY PRESENTED on screen. Deriving the
            // overlay frame from that (instead of the <video>.currentTime clock,
            // which leads the painted frame by the decode/compositor latency)
            // keeps the pose overlay locked to the displayed video frame — fixes
            // "the tracking leads the video during playback" (issue #115 followup).
            if (primaryEl && typeof primaryEl.requestVideoFrameCallback === 'function') {
                videoLog('Playback loop: requestVideoFrameCallback (presented-frame accurate)');
                var first = primaryDec._firstTime || 0;
                var onVF = function (now, metadata) {
                    if (!self.state.isPlaying) return;
                    var t = (metadata && typeof metadata.mediaTime === 'number')
                        ? metadata.mediaTime : primaryEl.currentTime;
                    if (typeof window !== 'undefined' && window.LUCID_PLAYBACK_DEBUG) {
                        videoLog('rVFC mediaTime=' + t.toFixed(4) + ' currentTime=' + primaryEl.currentTime.toFixed(4)
                            + ' → frame ' + Math.round((t - first) * fps));
                    }
                    if (drawPlaybackFrame(Math.round(Math.max(0, t - first) * fps))) {
                        self._playRVFCEl = primaryEl;
                        self._playRVFC = primaryEl.requestVideoFrameCallback(onVF);
                    }
                };
                self._playRVFCEl = primaryEl;
                self._playRVFC = primaryEl.requestVideoFrameCallback(onVF);
            } else {
                // Fallback (no rVFC): rAF loop; getCurrentFrameIndex uses floor.
                videoLog('Playback loop: requestAnimationFrame fallback (no requestVideoFrameCallback)');
                var onFrame = function () {
                    if (!self.state.isPlaying) return;
                    var d0 = primaryDec;
                    var frameIdx = (d0 && d0.getCurrentFrameIndex) ? d0.getCurrentFrameIndex() : self.state.currentFrame;
                    if (drawPlaybackFrame(frameIdx)) self._playRAF = requestAnimationFrame(onFrame);
                };
                self._playRAF = requestAnimationFrame(onFrame);
            }
        }

        if (this.callbacks.onPlaybackStateChange) {
            this.callbacks.onPlaybackStateChange(true);
        }

        videoLog("Playback started (native)");
    }

    /** The views whose `<video>` has given up (`playbackVideoDead`). */
    _deadVideos(views, at) {
        return views.filter(function (v) {
            return typeof v.decoder.playbackVideoDead === 'function' && v.decoder.playbackVideoDead(at);
        });
    }

    /**
     * Go on playing though the `<video>` of these views gave up: every shown view by
     * seeking (`_playBySeeking`), from the frame on screen. Every view, not only
     * these: the others' `<video>`s run on a clock of their own, and the cameras would
     * come apart. Each Play tries the `<video>`s first, so a video that failed once
     * (a graphics driver restarting) is back to normal at the next.
     *
     * Not when its file can't be read: playback stops then, and the reason is said
     * elsewhere (ui/video-read-status.js). And not for a view with no frame-accurate
     * backend: it has only its `<video>`, each frame of it would be a wait of seconds
     * for nothing. Playback stops there too. The app says which it was
     * (`setVideoDiedListener`).
     */
    _playOnWithoutVideos(dead) {
        var self = this, run = this._playRun;
        Promise.all(dead.map(function (v) {
            return v.decoder._readWatch ? v.decoder._readWatch.check() : true;
        })).then(function (reads) {
            if (!self.state.isPlaying || self._playRun !== run) return;   // paused or started again meanwhile
            if (reads.indexOf(false) >= 0) { self.pausePlayback(); return; }
            dead.forEach(function (v) {
                var err = v.decoder._videoEl && v.decoder._videoEl.error;
                videoLog("The <video> of " + v.name + " gave up (" + (err ? "code " + err.code + ": " + err.message : "its seek ended elsewhere") + ")", "warn");
            });
            var playsOn = dead.every(function (v) { return v.decoder._mbBackend; });
            if (playsOn) {
                self.stopPlayback();
                self.state.isPlaying = true;
                self._playRun++;
                self._playBySeeking();
                if (self.callbacks.onPlaybackStateChange) self.callbacks.onPlaybackStateChange(true);
                videoLog("Playback goes on frame by frame");
            } else {
                self.pausePlayback();
            }
            if (videoDiedListener) videoDiedListener(dead, playsOn);
        });
    }

    /**
     * Play by seeking, one frame at a time at the frame rate and speed, dropping
     * frames when a seek takes longer than a frame. For images embedded in a .slp,
     * which have no `<video>`, and when a `<video>` gave up (`_playOnWithoutVideos`).
     * Frames with no image show only their poses, as they do when stepped to
     * (`seekToFrame`).
     */
    _playBySeeking() {
        var self = this;
        var rate = (this.state.fps || 30) * (this.state.speedMultiplier || 1) / 1000;
        var startFrame = this.state.currentFrame;
        var startTime = performance.now();
        var tick = async function () {
            self._playRAF = null;
            if (!self.state.isPlaying) return;
            var frame = startFrame + Math.floor((performance.now() - startTime) * rate);
            if (frame >= self.state.totalFrames) {
                self.stopPlayback();
                return;
            }
            if (frame !== self.state.currentFrame) await self.seekToFrame(frame);
            if (self.state.isPlaying) self._playRAF = requestAnimationFrame(tick);
        };
        this._playRAF = requestAnimationFrame(tick);
    }

    /**
     * Stop playback.
     */
    stopPlayback() {
        var wasPlaying = this.state.isPlaying;
        this._resume = null;   // a stop also cancels a pending resumeAfterScrub
        // Paused: stepping may open decoders again (claimPlaybackDecoders).
        if (this._playClaim) { this._playClaim(); this._playClaim = null; }
        // Cancel animation frame
        if (this._playRAF) {
            cancelAnimationFrame(this._playRAF);
            this._playRAF = null;
        }
        // Cancel the requestVideoFrameCallback playback loop, if used.
        if (this._playRVFC != null) {
            try {
                if (this._playRVFCEl && typeof this._playRVFCEl.cancelVideoFrameCallback === 'function') {
                    this._playRVFCEl.cancelVideoFrameCallback(this._playRVFC);
                }
            } catch (e) { /* non-fatal */ }
            this._playRVFC = null;
            this._playRVFCEl = null;
        }
        // Release VideoFrames the per-refresh loop was holding for later slots.
        if (this._refreshCleanup) {
            try { this._refreshCleanup(); } catch (e) { /* non-fatal */ }
            this._refreshCleanup = null;
        }
        // Clear legacy interval if any
        if (this.state.playInterval) {
            clearInterval(this.state.playInterval);
            this.state.playInterval = null;
        }

        // Restore the mediabunny backend cache sizes bumped for buffered
        // playback (so idle/seek memory returns to the smaller working set).
        if (this._bufViews) {
            for (var b = 0; b < this._bufViews.length; b++) {
                var bv = this._bufViews[b];
                if (bv.decoder && bv.decoder._mbBackend && typeof bv._mbSavedCacheSize === 'number') {
                    bv.decoder._mbBackend.cacheSize = bv._mbSavedCacheSize;
                }
                bv._mbBusy = false;
            }
            this._bufViews = null;
        }

        // Pause all native video elements
        var views = this.state.views.filter(function (v) { return v.decoder; });
        for (var i = 0; i < views.length; i++) {
            if (views[i].decoder.pauseNative) {
                views[i].decoder.pauseNative();
            }
        }

        this.state.isPlaying = false;

        // Settle the info panel, timeline and status bar to the exact final
        // frame: during playback those auxiliary updates are throttled (~10 Hz)
        // or reduced (timeline playhead-only, status-bar counters skipped), so
        // on stop they can be stale. With isPlaying now false these run the
        // full, unthrottled updates. (The 3D viewport already follows every
        // frame.)
        if (wasPlaying) {
            try { if (this.callbacks.drawOverlays) this.callbacks.drawOverlays(this.state.currentFrame); } catch (e) { /* non-fatal */ }
            try { if (this.callbacks.updateSeekbar) this.callbacks.updateSeekbar(this.state.currentFrame); } catch (e) { /* non-fatal */ }
        }

        if (this.callbacks.onPlaybackStateChange) {
            this.callbacks.onPlaybackStateChange(false);
        }

        videoLog("Playback stopped");
    }

    /**
     * User-initiated pause. Stops playback, then re-decodes the frame it stopped
     * on (`state.currentFrame`) through `getFrame`'s frame-accurate path
     * (mediabunny, or the mid-frame `<video>` seek where WebCodecs cannot
     * decode), so every camera rests on exactly that frame with its overlay.
     *
     * In Chrome/Brave this repaints the picture already on screen: the
     * per-refresh loop paints each view's captured VideoFrame and overlays it
     * at that frame's own index. It is needed where playback is less exact —
     * the Safari/Firefox fallback loop (timestamps judged 'bad') can still
     * overlay a frame off the drawn picture (Firefox's index is an estimate:
     * CoalescedFrameClock), and on any browser a secondary camera can stop a
     * frame out of step with camera 0, whose index `stopPlayback` redraws
     * every overlay at.
     *
     * It used to step ONE FRAME FORWARD (current + 1), copying the manual
     * "press next frame after pausing" fix from the old loop, whose overlay
     * index came from `<video>.currentTime` and led the picture. With the
     * per-refresh loop that step was itself the jump on every pause: measured
     * with barcode clips in Chrome, Brave, Safari and Firefox at 60 and 120 Hz,
     * +1 moved the skeleton on 95–100% of pauses, while +0 ended aligned in
     * 100% of camera-pauses. Chrome/Brave's skeletons stayed still in 90–100%
     * at 120 Hz and on 60 fps video; for 150 fps video on a 60 Hz display it
     * was 68–95%, because there the cameras drift out of step during playback
     * and the re-decode brings each to camera 0's frame. (Firefox HEVC was the
     * one exception to alignment, at ~50%, until its stepping moved to
     * mid-frame `<video>` seeks — see `_getFrameHTML5`'s `_html5Moved` —
     * which brought +0 there to 100%.)
     *
     * Internal stops (scrub, teardown, end-of-video) call `stopPlayback()`
     * directly and skip this re-decode; only the explicit pause controls use it.
     */
    pausePlayback() {
        var wasPlaying = this.state.isPlaying;
        this.stopPlayback();
        if (!wasPlaying) return;
        // seekToFrame decodes via getFrame's frame-accurate path and redraws
        // the video + overlay for the SAME index → guaranteed aligned.
        this.seekToFrame(this.state.currentFrame);
    }

    /**
     * Setup seekbar for mouse-based scrubbing.
     * @param {HTMLElement} seekbar - The seekbar container element
     * @param {Function} updateVisual - (frameIndex) => void, updates seekbar visual position
     */
    setupSeekbar(seekbar, updateVisual) {
        var isDragging = false;
        var self = this;

        var getFrameFromEvent = function (e) {
            var rect = seekbar.getBoundingClientRect();
            var fraction = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            return Math.round(fraction * (self.state.totalFrames - 1));
        };

        seekbar.addEventListener("mousedown", function (e) {
            isDragging = true;
            var frame = getFrameFromEvent(e);
            if (updateVisual) updateVisual(frame);
            self.scrubToFrame(frame);
            e.preventDefault();
        });

        document.addEventListener("mousemove", function (e) {
            if (!isDragging) return;
            var frame = getFrameFromEvent(e);
            if (updateVisual) updateVisual(frame);
            self.scrubToFrame(frame);
            e.preventDefault();
        });

        document.addEventListener("mouseup", function () {
            if (!isDragging) return;
            isDragging = false;
        });
    }

    /**
     * Setup keyboard handlers for video navigation, playback, and zoom.
     */
    setupKeyboardHandlers() {
        var self = this;
        document.addEventListener("keydown", function (e) {
            if (shouldIgnoreShortcut(e)) return;

            switch (e.key) {
                case "ArrowRight":
                    e.preventDefault();
                    if (e.shiftKey) {
                        self.seekToFrame(self.state.currentFrame + 10);
                    } else {
                        self.seekToFrame(self.state.currentFrame + 1);
                    }
                    break;

                case "ArrowLeft":
                    e.preventDefault();
                    if (e.shiftKey) {
                        self.seekToFrame(self.state.currentFrame - 10);
                    } else {
                        self.seekToFrame(self.state.currentFrame - 1);
                    }
                    break;

                case " ":
                    e.preventDefault();
                    self.togglePlayback();
                    break;

                case "Home":
                    e.preventDefault();
                    self.seekToFrame(0);
                    break;

                case "End":
                    e.preventDefault();
                    self.seekToFrame(self.state.totalFrames - 1);
                    break;

                case "+":
                case "=":
                    e.preventDefault();
                    self.zoomAllVideos(1.2);
                    break;

                case "-":
                case "_":
                    e.preventDefault();
                    self.zoomAllVideos(1 / 1.2);
                    break;

                case "0":
                    e.preventDefault();
                    self.resetAllZoom();
                    break;
            }
        });

        videoLog("Keyboard handlers installed");
    }

    // -----------------------------------------------------------------------
    // Zoom and pan
    // -----------------------------------------------------------------------

    initZoom(view) {
        view.zoom = {
            scale: 1.0,
            offsetX: 0,
            offsetY: 0,
            baseW: 0,   // wrapper base display size the offsets are valid for;
            baseH: 0,   // set by applyZoom, used by reapplyZoom to anchor on resize
            // Held at native resolution (1:1). A view's first zoom state
            // starts there while the mode is on; its scale is computed by the
            // next reapplyZoom, once the canvas is laid out.
            native: !!(this.state && this.state.nativeResolution),
            scaleY: undefined, // vertical scale, set only while `native` (see nativeZoomScales)
        };
    }

    /** Vertical zoom scale: differs from `z.scale` only at native resolution. */
    _scaleY(z) {
        return (z.native && z.scaleY > 0) ? z.scaleY : z.scale;
    }

    applyZoom(view) {
        if (!view.zoom) return;

        var z = view.zoom;
        var rot = view.rotation || 0;
        var sx = z.scale, sy = this._scaleY(z);
        var scaleCss = sy === sx ? "scale(" + sx + ")" : "scale(" + sx + ", " + sy + ")";
        var transform;
        if (rot === 0) {
            if (z.native) this._alignNativeOffsets(z, 0, 0, 0);
            transform = "translate(" + z.offsetX + "px, " + z.offsetY + "px) " + scaleCss;
        } else {
            // Rotate around wrapper center using cached CSS dimensions (avoids reflow)
            var cX = view.canvas ? parseFloat(view.canvas.style.width) / 2 || 0 : 0;
            var cY = view.canvas ? parseFloat(view.canvas.style.height) / 2 || 0 : 0;
            if (z.native) this._alignNativeOffsets(z, rot, cX, cY);
            transform = "translate(" + z.offsetX + "px, " + z.offsetY + "px) translate(" + cX + "px, " + cY + "px) rotate(" + rot + "deg) translate(" + (-cX) + "px, " + (-cY) + "px) " + scaleCss;
        }

        var wrapper = view.wrapper || (view.canvas ? view.canvas.parentElement : null);
        if (wrapper && wrapper.classList.contains('canvas-wrapper')) {
            wrapper.style.transform = transform;
            wrapper.style.transformOrigin = "0 0";
        } else {
            if (view.canvas) {
                view.canvas.style.transform = transform;
                view.canvas.style.transformOrigin = "0 0";
            }
            if (view.overlayCanvas) {
                view.overlayCanvas.style.transform = transform;
                view.overlayCanvas.style.transformOrigin = "0 0";
            }
        }
        // A rotated view at 1:1 is drawn with nearest-neighbour sampling.
        // Unrotated, 1:1 is an integer translation, which Chrome's compositor
        // draws unfiltered. Rotated, it filters bilinearly, and once the
        // picture is clipped by its cell (panned past the cell's edge) the
        // texture coordinates of the clipped quad land off the texel centres:
        // every row came out a blend of two even with the scale and every
        // corner exactly on the device grid. Nearest sampling at 1:1 picks
        // the one texel under each device pixel. The video canvas only (the
        // property inherits, and the pose overlay must stay smooth).
        if (view.canvas) view.canvas.style.imageRendering = (z.native && rot !== 0) ? 'pixelated' : '';

        var cell = view.canvas ? view.canvas.closest('.video-cell') : null;
        if (cell) {
            // The badge reads the zoom as a percentage of 1:1 (`zoomPercentLabel`).
            // It shows at 1:1 even when 1:1 happens to be the fit: "100%" is
            // the only on-screen sign that a wheel zoom snapped there.
            var isZoomed = Math.abs(z.scale - 1.0) > 0.01 || !!z.native;
            cell.classList.toggle('zoomed', isZoomed);
            cell.classList.toggle('native-resolution', !!z.native);
            // The badge is `.zoom-badge` (the button plus its hover menu of
            // zoom presets, ui/sessions-panes.js); a bare `.unzoom-btn` is
            // still handled for any pane built without the wrapper.
            var unzoomBtn = cell.querySelector('.unzoom-btn');
            if (unzoomBtn) {
                var badge = unzoomBtn.closest('.zoom-badge') || unzoomBtn;
                badge.style.display = isZoomed ? '' : 'none';
                var nat = isZoomed ? this.nativeZoomScales(view) : null;
                var label = zoomPercentLabel(sx, nat ? nat.x : null, !!z.native);
                var labelEl = unzoomBtn.querySelector('.zoom-badge-label') || unzoomBtn;
                labelEl.textContent = label;
                unzoomBtn.title = (z.native
                    ? 'Native resolution: one video pixel per screen pixel (Shift+0).'
                    : 'Zoom relative to native resolution (100% = one video pixel per screen pixel).')
                    + ' Hover for presets; click to fit.';
            }
        }

        // Record the base display size the current offsets are valid for, so the
        // next reapplyZoom (after a cell resize) can rescale the pan offset to keep
        // the same region centered. Transform changes don't dirty layout, so this
        // offsetWidth read stays cheap except right after an actual resize.
        if (wrapper) {
            var bw = wrapper.offsetWidth;
            var bh = wrapper.offsetHeight;
            if (bw > 0 && bh > 0) { z.baseW = bw; z.baseH = bh; }
        }

        // The overlay canvas covers only the visible part of a zoomed-in view
        // (`ui/overlay-window.js`); a pan or zoom out past its margin needs a
        // redraw, which nothing else would trigger (a pan never redraws).
        if (this.callbacks && this.callbacks.onViewTransform) this.callbacks.onViewTransform(view);
    }

    // -----------------------------------------------------------------------
    // Native resolution (1:1)
    // -----------------------------------------------------------------------

    /**
     * The zoom at which `view` shows one video pixel per DEVICE pixel, per
     * axis — `{x, y}` — or null while its canvas is not laid out.
     *
     * Per axis because `fitCanvasesToCells` floors the canvas box to whole CSS
     * px, so the box's aspect is a hair off the video's (561x400 for
     * 1680x1200). One uniform scale leaves the other axis resampled by up to
     * ~0.3%, which blurs every row of the picture — exactly what 1:1 is for.
     * Device pixels, not CSS px: on a Retina display a CSS px is two, and 1:1
     * in CSS px would still upscale the video twofold.
     */
    nativeZoomScales(view) {
        var canvas = view && view.canvas;
        if (!canvas || !canvas.style || !(view.videoWidth > 0) || !(view.videoHeight > 0)) return null;
        var boxW = parseFloat(canvas.style.width) || canvas.offsetWidth;
        var boxH = parseFloat(canvas.style.height) || canvas.offsetHeight;
        if (!(boxW > 0) || !(boxH > 0)) return null;
        var dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
        return { x: view.videoWidth / (boxW * dpr), y: view.videoHeight / (boxH * dpr) };
    }

    /**
     * Nudge a 1:1 view's pan so the video's pixel grid lands ON the device
     * pixel grid. At 1:1 a half-pixel offset still resamples: every screen
     * pixel becomes the average of two video pixels. Chrome snaps the
     * wrapper's own layout position to whole device pixels before applying a
     * non-translation transform, so what is left to align is where the
     * transform puts the canvas's top-left corner — `off + c − R·c` for a
     * rotation R about the wrapper centre c (just `off` unrotated). R maps the
     * device grid onto itself for the 90° steps the UI offers.
     */
    _alignNativeOffsets(z, rot, cX, cY) {
        var dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
        var px = z.offsetX, py = z.offsetY;
        if (rot) {
            var a = rot * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
            px += cX - (ca * cX - sa * cY);
            py += cY - (sa * cX + ca * cY);
        }
        z.offsetX += (Math.round(px * dpr) - px * dpr) / dpr;
        z.offsetY += (Math.round(py * dpr) - py * dpr) / dpr;
    }

    /**
     * The geometry `applyZoom` draws `view` with, minus the zoom itself: the
     * canvas box's centre c = (cX, cY), the wrapper's flex-centring offset in
     * its `.video-cell` f = (fx, fy), and the rotation R as (ca, sa). A point
     * u of the canvas box is drawn at container point `f + off + c + R·(u∘s − c)`
     * (CSS px from the cell's top-left). Without a laid-out cell c and f are
     * zero, which reduces that to the plain `off + u∘s` when unrotated.
     */
    _zoomFrame(view) {
        var canvas = view.canvas;
        var container = canvas && canvas.closest ? canvas.closest('.video-cell') : null;
        var wW = 0, wH = 0, fx = 0, fy = 0;
        if (container) {
            wW = parseFloat(canvas.style.width) || canvas.offsetWidth || 0;
            wH = parseFloat(canvas.style.height) || canvas.offsetHeight || 0;
            fx = (container.clientWidth - wW) / 2;
            fy = (container.clientHeight - wH) / 2;
        }
        var a = (view.rotation || 0) * Math.PI / 180;
        return { cX: wW / 2, cY: wH / 2, fx: fx, fy: fy, ca: Math.cos(a), sa: Math.sin(a) };
    }

    /**
     * The canvas-box point `view` currently draws at container point (qx, qy):
     * the inverse of the whole `applyZoom` transform (see `_zoomFrame`),
     * per-axis scale included.
     */
    _boxPointAt(view, qx, qy, fr) {
        var z = view.zoom;
        var dx = qx - fr.fx - z.offsetX - fr.cX, dy = qy - fr.fy - z.offsetY - fr.cY;
        return [(fr.ca * dx + fr.sa * dy + fr.cX) / z.scale,
            (-fr.sa * dx + fr.ca * dy + fr.cY) / this._scaleY(z)];
    }

    /**
     * Set `view`'s pan so that, at scale (sx, sy), canvas-box point (ux, uy)
     * is drawn at container point (qx, qy). Writes the offsets only.
     */
    _panToDraw(view, ux, uy, sx, sy, qx, qy, fr) {
        var z = view.zoom;
        var vx = ux * sx - fr.cX, vy = uy * sy - fr.cY;
        z.offsetX = qx - fr.fx - fr.cX - (fr.ca * vx - fr.sa * vy);
        z.offsetY = qy - fr.fy - fr.cY - (fr.sa * vx + fr.ca * vy);
    }

    /**
     * Rescale `view` to (sx, sy), keeping the video point under container
     * point (qx, qy) — CSS px from the cell's top-left — exactly where it is.
     * Accounts for the wrapper's flex-centring offset and its rotation about
     * its own centre, i.e. the whole `applyZoom` transform (`_zoomFrame`).
     * Without a laid-out cell both terms are zero and this is the plain
     * `q − (q − off)·s/s0`. Sets `z.scale` (and `z.scaleY`); the caller
     * constrains and applies.
     */
    _zoomAbout(view, sx, sy, qx, qy) {
        var z = view.zoom;
        var fr = this._zoomFrame(view);
        var u = this._boxPointAt(view, qx, qy, fr);
        this._panToDraw(view, u[0], u[1], sx, sy, qx, qy, fr);
        z.scale = sx;
        z.scaleY = sy;
    }

    /**
     * The part of `view`'s canvas box its cell shows, as `{x0, y0, x1, y1}` in
     * box CSS px (before the zoom transform; may extend past the box when the
     * video does not fill the cell), or null while the view has no zoom state
     * or is not laid out. The inverse of the whole `applyZoom` transform applied to the
     * cell's four corners (`_boxPointAt`), so rotation and per-axis scale are
     * included; under rotation it is the bounding box of those corners. What
     * `ui/rendering.js` sizes the overlay window to (`ui/overlay-window.js`).
     */
    visibleBoxRect(view) {
        var z = view && view.zoom;
        if (!z || !view.canvas || !view.canvas.closest) return null;
        var cell = view.canvas.closest('.video-cell');
        if (!cell) return null;
        var cw = cell.clientWidth, ch = cell.clientHeight;
        if (!(cw > 0) || !(ch > 0) || !(z.scale > 0)) return null;
        var fr = this._zoomFrame(view);
        if (!(fr.cX > 0) || !(fr.cY > 0)) return null;
        var corners = [[0, 0], [cw, 0], [0, ch], [cw, ch]];
        var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (var i = 0; i < 4; i++) {
            var u = this._boxPointAt(view, corners[i][0], corners[i][1], fr);
            if (u[0] < x0) x0 = u[0];
            if (u[0] > x1) x1 = u[0];
            if (u[1] < y0) y0 = u[1];
            if (u[1] > y1) y1 = u[1];
        }
        return { x0: x0, y0: y0, x1: x1, y1: y1 };
    }

    /** Container-centre point of `view`'s cell, in cell CSS px. */
    _cellCentre(view) {
        var cell = view.canvas && view.canvas.closest ? view.canvas.closest('.video-cell') : null;
        return cell ? [cell.clientWidth / 2, cell.clientHeight / 2] : [0, 0];
    }

    /**
     * The views a zoom-everything command acts on: laid out in a cell and on
     * screen (`callbacks.isViewShown`, the app's `isViewDocked`).
     */
    _zoomableViews() {
        var isShown = this.callbacks.isViewShown;
        return this.state.views.filter(function (v) {
            if (!v.canvas || !v.canvas.closest || !v.canvas.closest('.video-cell')) return false;
            return typeof isShown !== 'function' || isShown(v);
        });
    }

    /**
     * Native resolution is ON exactly when every shown view is at 1:1. Derived
     * rather than latched, so the menu tick cannot disagree with the screen: a
     * wheel zoom that snaps the solo view to 1:1 turns it on, one that leaves
     * turns it off. A pane rebuild (switching the solo camera, grid ↔ solo)
     * reads it too: while it is on, a view coming on screen joins it at 1:1
     * (`refreshPaneInteractions`, which then re-derives it).
     */
    _syncNativeMode() {
        var views = this._zoomableViews();
        this.state.nativeResolution = views.length > 0 && views.every(function (v) {
            return !!(v.zoom && v.zoom.native);
        });
        return this.state.nativeResolution;
    }

    /** Whether native resolution is on (see `_syncNativeMode`). */
    nativeResolutionActive() {
        return this._syncNativeMode();
    }

    /**
     * Put `view` at 1:1, keeping the video point at the cell centre where it
     * is. A view not laid out yet keeps the flag and is scaled by the next
     * `reapplyZoom`.
     */
    _enterNative(view) {
        if (!view.zoom) this.initZoom(view);
        var z = view.zoom;
        var nat = this.nativeZoomScales(view);
        if (!nat) { z.native = true; return; }
        var q = this._cellCentre(view);
        this._zoomAbout(view, nat.x, nat.y, q[0], q[1]);
        z.native = true;
        this._constrainOffsets(z, view);
        this.applyZoom(view);
    }

    /**
     * View ▸ Native Resolution / Shift+0. ON puts every shown view at one
     * video pixel per device pixel and holds it there through resizes, pane
     * rebuilds and devicePixelRatio changes (`reapplyZoom`); OFF fits them
     * back into their panes. Pixel-exact at an integer devicePixelRatio. At
     * some fractional ones (2.2 — 110% browser zoom on a Retina display) the
     * video is shown at its native size, but Chrome's compositor resamples it
     * whatever the transform says.
     * @returns {boolean} whether native resolution is now on
     */
    setNativeResolution(on) {
        // Every view, shown or not: a hidden view keeps its zoom through a
        // pane rebuild (`refreshPaneInteractions`), so one left flagged would
        // come back at 1:1 after OFF. ON flags them too, so they are already
        // 1:1 when they come back. Hidden views get their scale from
        // `reapplyZoom` once they are laid out again.
        var shown = this._zoomableViews();
        for (var i = 0; i < this.state.views.length; i++) {
            var view = this.state.views[i];
            if (on) {
                if (shown.indexOf(view) >= 0) this._enterNative(view);
                else { if (!view.zoom) this.initZoom(view); view.zoom.native = true; }
            } else if (view.zoom && view.zoom.native) {
                this._clearZoom(view);
            }
        }
        this._syncNativeMode();
        if (this.callbacks.onZoomChange) this.callbacks.onZoomChange();
        return this.state.nativeResolution;
    }

    /** Flip native resolution (see `setNativeResolution`). */
    toggleNativeResolution() {
        return this.setNativeResolution(!this._syncNativeMode());
    }

    /**
     * `view`'s zoom as a percentage of 1:1 (`100 × scale / nativeScale`), or
     * null while its canvas is not laid out. What the pane badge reads.
     */
    zoomPercent(view) {
        if (!view || !view.zoom) return null;
        var nat = this.nativeZoomScales(view);
        return nat ? 100 * view.zoom.scale / nat.x : null;
    }

    /**
     * The pane badge's presets: zoom `view` — this view only — to `pct` % of
     * 1:1, keeping the video point at the cell centre where it is. 100 puts it
     * AT 1:1 (per-axis scale, on the pixel grid, held through resizes) exactly
     * like Shift+0 does for every view; any other value is a plain zoom of
     * `pct/100 × ` the 1:1 scale. A preset is not clamped to the wheel's range:
     * picking 50% on a video whose fit is 80% gets 50%.
     * @returns {boolean} false when the view has no 1:1 scale yet
     */
    setZoomPercent(view, pct) {
        if (!view || !(pct > 0)) return false;
        if (!view.zoom) this.initZoom(view);
        var nat = this.nativeZoomScales(view);
        if (!nat) return false;
        var z = view.zoom;
        if (pct === 100) {
            this._enterNative(view);
        } else {
            var s = nat.x * pct / 100;
            var q = this._cellCentre(view);
            this._zoomAbout(view, s, s, q[0], q[1]);
            z.native = false;
            z.scaleY = undefined;
            this._constrainOffsets(z, view);
            this.applyZoom(view);
        }
        this._syncNativeMode();
        if (this.callbacks.onZoomChange) this.callbacks.onZoomChange();
        return true;
    }

    /**
     * Compute the axis-aligned bounding box of the wrapper after the
     * `translate(cX,cY) rotate(rot) translate(-cX,-cY) scale(s)` CSS
     * transform used by `applyZoom` (without the outer pan translation).
     *
     * Returns {width, height, left, top} where `left`/`top` are offsets
     * from the wrapper's pre-transform top-left corner — i.e., add
     * `flexOff{X,Y} + offsetX/Y` to get the on-screen bbox edges.
     *
     * For 90° / 270° rotations the effective width and height are
     * swapped (and the bbox shifts when scale != 1), which is why
     * clamping offsetX/Y against `wW * scale` / `wH * scale` used to
     * cut off the rotated edges at high zoom.
     *
     * @param {number} wW - wrapper CSS width (px)
     * @param {number} wH - wrapper CSS height (px)
     * @param {number} scale - zoom scale (horizontal, when `scaleY` is given)
     * @param {number} rot - rotation in degrees
     * @param {number} [scaleY] - vertical zoom scale; defaults to `scale`
     *   (they differ only at native resolution, see `nativeZoomScales`)
     * @returns {{width:number, height:number, left:number, top:number}}
     */
    _rotatedBBox(wW, wH, scale, rot, scaleY) {
        var r = ((rot || 0) % 360 + 360) % 360;
        var s = scale;
        var t = scaleY > 0 ? scaleY : scale;
        var cX = wW / 2, cY = wH / 2;

        // Fast paths for the four cardinal rotations (the only ones the
        // UI exposes today). Formulas derived from applying the CSS
        // transform to the wrapper's four corners and taking min/max.
        if (r === 0) {
            return { width: wW * s, height: wH * t, left: 0, top: 0 };
        }
        if (r === 90) {
            return {
                width: wH * t, height: wW * s,
                left: cX + cY - wH * t,
                top: cY - cX,
            };
        }
        if (r === 180) {
            return {
                width: wW * s, height: wH * t,
                left: 2 * cX - wW * s,
                top: 2 * cY - wH * t,
            };
        }
        if (r === 270) {
            return {
                width: wH * t, height: wW * s,
                left: cX - cY,
                top: cX + cY - wW * s,
            };
        }
        // Arbitrary angle — general bbox via the 4 corners.
        var a = r * Math.PI / 180;
        var ca = Math.cos(a), sa = Math.sin(a);
        var corners = [[-cX, -cY], [wW * s - cX, -cY],
                       [wW * s - cX, wH * t - cY], [-cX, wH * t - cY]];
        var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (var i = 0; i < 4; i++) {
            var rx = ca * corners[i][0] - sa * corners[i][1];
            var ry = sa * corners[i][0] + ca * corners[i][1];
            if (rx < minX) minX = rx;
            if (rx > maxX) maxX = rx;
            if (ry < minY) minY = ry;
            if (ry > maxY) maxY = ry;
        }
        return {
            width: maxX - minX,
            height: maxY - minY,
            left: cX + minX,
            top: cY + minY,
        };
    }

    /**
     * Compute the minimum zoom scale for a view. Allows zooming out
     * until BOTH dimensions of the rotated bounding box are smaller than
     * the cell — for 90°/270° rotations the effective dimensions are
     * swapped, so a pre-rotation portrait that fits the cell vertically
     * may still overflow horizontally post-rotation (or vice versa).
     */
    _getMinScale(view) {
        var wrapper = view.wrapper || (view.canvas ? view.canvas.parentElement : null);
        var container = view.canvas ? view.canvas.closest('.video-cell') : null;
        if (!wrapper || !container) return 1.0;
        var wW = wrapper.offsetWidth;
        var wH = wrapper.offsetHeight;
        var cW = container.clientWidth;
        var cH = container.clientHeight;
        if (wW <= 0 || wH <= 0) return 1.0;
        // Effective dims at scale=1 under the current rotation. Use the
        // rotated bbox so 90°/270° and off-axis rotations all work.
        var bboxAtOne = this._rotatedBBox(wW, wH, 1.0, view.rotation || 0);
        var scaleW = cW / bboxAtOne.width;
        var scaleH = cH / bboxAtOne.height;
        return Math.max(0.25, Math.min(scaleW, scaleH));
    }

    /**
     * Constrain offsets so the video content stays reasonably positioned.
     * When scaled content covers a dimension: allow panning within it.
     * When it doesn't cover: center in that dimension.
     *
     * Uses the rotated bounding box so 90°/270° rotations can be panned
     * far enough to reveal the rotated edges — the previous version
     * clamped against `wW*scale` / `wH*scale`, which is wrong whenever
     * rotation swaps the effective width and height.
     */
    _constrainOffsets(z, view) {
        var wrapper = view.wrapper || (view.canvas ? view.canvas.parentElement : null);
        var container = view.canvas ? view.canvas.closest('.video-cell') : null;
        if (!wrapper || !container) return;
        var wW = wrapper.offsetWidth;
        var wH = wrapper.offsetHeight;
        var cW = container.clientWidth;
        var cH = container.clientHeight;
        if (wW <= 0 || wH <= 0) return;
        // The wrapper is flex-centered. Its CSS top-left is at:
        var flexOffX = (cW - wW) / 2;
        var flexOffY = (cH - wH) / 2;
        // On-screen bbox (excluding the outer offset translation):
        //   bbox_left = flexOffX + bbox.left + z.offsetX
        //   bbox_top  = flexOffY + bbox.top  + z.offsetY
        var bbox = this._rotatedBBox(wW, wH, z.scale, view.rotation || 0, this._scaleY(z));
        var bboxLeft0 = flexOffX + bbox.left;
        var bboxTop0 = flexOffY + bbox.top;

        if (bbox.width >= cW) {
            // Allow panning so bbox edges can reach container edges.
            var maxOx = -bboxLeft0;
            var minOx = cW - bboxLeft0 - bbox.width;
            z.offsetX = Math.max(minOx, Math.min(maxOx, z.offsetX));
        } else {
            // Bbox fits — center it within the container.
            z.offsetX = (cW - bbox.width) / 2 - bboxLeft0;
        }
        if (bbox.height >= cH) {
            var maxOy = -bboxTop0;
            var minOy = cH - bboxTop0 - bbox.height;
            z.offsetY = Math.max(minOy, Math.min(maxOy, z.offsetY));
        } else {
            z.offsetY = (cH - bbox.height) / 2 - bboxTop0;
        }
    }

    /**
     * Zoom `view` by `factor`, about container point (cssX, cssY) when given.
     * A step that passes through the view's native (1:1) scale stops on it
     * (`snapZoomToNative`) and holds it there; a step from 1:1 leaves it. The
     * usual [fit, 10x] range stretches to include 1:1, so a video smaller than
     * its pane can be zoomed down to it and a tiny pane up to it.
     * @returns {boolean} true when this step snapped to 1:1
     */
    zoomVideo(view, factor, cssX, cssY) {
        if (!view.zoom) this.initZoom(view);

        var z = view.zoom;
        var oldScale = z.scale;
        var minScale = this._getMinScale(view);
        var nat = this.nativeZoomScales(view);
        // The range also stretches to wherever the view already is — a badge
        // preset (`setZoomPercent`) is not clamped — so a wheel step from 50%
        // below fit moves on from 50% instead of jumping back up to fit.
        var lo = Math.min(minScale, nat ? nat.x : Infinity, oldScale);
        var hi = Math.max(10, nat ? nat.x : 0, oldScale);
        var newScale = Math.max(lo, Math.min(hi, oldScale * factor));
        if (newScale === oldScale) return false; // pinned at a limit: nothing moves

        var snapped = false;
        if (nat && !z.native) {
            var snap = snapZoomToNative(oldScale, newScale, nat.x);
            newScale = snap.scale;
            snapped = snap.snapped;
        }
        var newScaleY = snapped ? nat.y : newScale;

        if (cssX !== undefined && cssY !== undefined) {
            // Through the whole transform, flex-centring and rotation included:
            // the plain `q − (q − off)·s/s0` ignored the wrapper's letterbox
            // offset, so the picture slid out from under the cursor along the
            // letterboxed axis by that offset × 10% on every wheel notch.
            this._zoomAbout(view, newScale, newScaleY, cssX, cssY);
        }

        z.scale = newScale;
        z.native = snapped;
        z.scaleY = snapped ? newScaleY : undefined;
        this._constrainOffsets(z, view);
        this.applyZoom(view);
        this._syncNativeMode();
        if (this.callbacks.onZoomChange) this.callbacks.onZoomChange();
        return snapped;
    }

    /** Back to the fitted view, without the change callbacks. */
    _clearZoom(view) {
        if (!view.zoom) this.initZoom(view);
        view.zoom.scale = 1.0;
        view.zoom.offsetX = 0;
        view.zoom.offsetY = 0;
        view.zoom.native = false;
        view.zoom.scaleY = undefined;
        this.applyZoom(view);
    }

    resetZoom(view) {
        this._clearZoom(view);
        this._syncNativeMode();
        if (this.callbacks.onZoomChange) this.callbacks.onZoomChange();
    }

    reapplyZoom(view) {
        if (!view.zoom) return;
        var z = view.zoom;
        // If the wrapper's base display size changed (the cell was resized),
        // rescale the pan offset proportionally so the same image region stays
        // centered. Preserving the centered content point across a base-size
        // change of wW -> wW' (scale fixed) works out to offset *= wW'/wW, so a
        // zoomed image no longer jumps when the camera view is resized.
        var wrapper = view.wrapper || (view.canvas ? view.canvas.parentElement : null);
        if (wrapper && z.baseW > 0 && z.baseH > 0) {
            var newW = wrapper.offsetWidth;
            var newH = wrapper.offsetHeight;
            if (newW > 0 && newH > 0 && (newW !== z.baseW || newH !== z.baseH)) {
                z.offsetX *= newW / z.baseW;
                z.offsetY *= newH / z.baseH;
            }
        }
        // A view held at 1:1 has a scale that depends on the canvas box and on
        // devicePixelRatio, so a resize — or the window moving to a display
        // with another DPR — moves its 1:1 scale. Re-derive it, about the cell
        // centre, so the picture stays 1:1 and the region in view stays put.
        var nativeMoved = false;
        if (z.native) {
            var nat = this.nativeZoomScales(view);
            if (nat && (nat.x !== z.scale || nat.y !== this._scaleY(z))) {
                var q = this._cellCentre(view);
                this._zoomAbout(view, nat.x, nat.y, q[0], q[1]);
                nativeMoved = true;
            }
        }
        this._constrainOffsets(z, view);
        this.applyZoom(view);
        if (nativeMoved && this.callbacks.onZoomChange) this.callbacks.onZoomChange();
    }

    /**
     * Box zoom: fit the rectangle (x1, y1)–(x2, y2) — container CSS px, as the
     * drag handler reports it — to `container`, its centre at the container's
     * centre. The rectangle goes through the inverse of the whole `applyZoom`
     * transform (`_boxPointAt`): flex-centring offset, rotation and a per-axis
     * 1:1 scale. The plain `(x − off) / s` ignored the first two, so along a
     * letterboxed axis the rectangle's centre landed f·(1 − s) px off the
     * centre (f = that axis's flex offset; ~900 px for f = 304, s = 4), and a
     * rotated view zoomed somewhere else entirely.
     */
    zoomToRect(view, x1, y1, x2, y2, container) {
        if (!view.zoom) this.initZoom(view);

        var z = view.zoom;
        var rectW = Math.abs(x2 - x1);
        var rectH = Math.abs(y2 - y1);
        if (rectW < 5 || rectH < 5) return;

        var containerW = container.clientWidth;
        var containerH = container.clientHeight;

        // The box points under the rectangle's corners, turned back into screen
        // axes: at one uniform scale S a box point u is drawn at a fixed point
        // plus S·R·u, so the rectangle is drawn S × the extent of R·u wide/tall.
        var fr = this._zoomFrame(view);
        var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        var corners = [[x1, y1], [x2, y1], [x1, y2], [x2, y2]];
        for (var i = 0; i < 4; i++) {
            var u = this._boxPointAt(view, corners[i][0], corners[i][1], fr);
            var rx = fr.ca * u[0] - fr.sa * u[1];
            var ry = fr.sa * u[0] + fr.ca * u[1];
            if (rx < minX) minX = rx;
            if (rx > maxX) maxX = rx;
            if (ry < minY) minY = ry;
            if (ry > maxY) maxY = ry;
        }

        var newScale = Math.min(containerW / (maxX - minX), containerH / (maxY - minY));
        var minScale = this._getMinScale(view);
        var clampedScale = Math.max(minScale, Math.min(10, newScale));

        var centre = this._boxPointAt(view, (x1 + x2) / 2, (y1 + y2) / 2, fr);
        this._panToDraw(view, centre[0], centre[1], clampedScale, clampedScale,
            containerW / 2, containerH / 2, fr);
        z.scale = clampedScale;
        z.native = false;
        z.scaleY = undefined;
        this._constrainOffsets(z, view);

        this.applyZoom(view);
        this._syncNativeMode();
        if (this.callbacks.onZoomChange) this.callbacks.onZoomChange();
    }

    zoomAllVideos(factor) {
        for (var i = 0; i < this.state.views.length; i++) {
            this.zoomVideo(this.state.views[i], factor);
        }
    }

    resetAllZoom() {
        for (var i = 0; i < this.state.views.length; i++) {
            this.resetZoom(this.state.views[i]);
        }
        videoLog("Zoom reset on all views");
    }

    setupZoomHandlers(view, container) {
        if (!view.zoom) this.initZoom(view);
        var self = this;

        // Remove previous document-level handlers to prevent stacking
        if (view._zoomDocMoveHandler) {
            document.removeEventListener("mousemove", view._zoomDocMoveHandler);
        }
        if (view._zoomDocUpHandler) {
            document.removeEventListener("mouseup", view._zoomDocUpHandler);
        }
        if (view._zoomKeyHandler) {
            document.removeEventListener("keydown", view._zoomKeyHandler);
        }
        if (view._zoomContextHandler && view._zoomContainer) {
            view._zoomContainer.removeEventListener("contextmenu", view._zoomContextHandler);
        }
        if (view._zoomAltDoubleHandler && view._zoomContainer) {
            view._zoomContainer.removeEventListener("mousedown", view._zoomAltDoubleHandler, true);
            view._zoomContainer.removeEventListener("dblclick", view._zoomAltDblclickHandler, true);
        }

        // ---- Alt+double-click resets this view's zoom (SLEAP 1.6.5) ----
        // SLEAP's `GraphicsView.mouseDoubleClickEvent` clears the zoom on a
        // left double-click with exactly Alt held, wherever it lands in the
        // view, and the double-click still goes to the pose under the pointer.
        //
        // The second PRESS goes to the overlay (`ui/interaction.js`) as usual,
        // so a pose under the pointer gets its double-click where it is drawn.
        // The zoom resets only on the `dblclick` that follows the release.
        // Never during the press: an Alt+press on a user pose or a plane node
        // starts a whole-pose drag whose start is in video pixels, and a zoom
        // change under a live drag carries the whole pose off. The press is
        // marked in the capture phase (the overlay stops propagation when it
        // takes a pose or plane node), with `e._viewZoomReset` so the
        // overlay's empty-space double-click leaves the reset to this one. A
        // press whose pointer got `ALT_DOUBLE_SLOP` CSS px or more away from
        // where it went down, at any moment, was a drag and resets nothing.
        // That is tracked in the capture phase on window, ahead of a drag's
        // own capture handler on document, which stops propagation. The cell's letterbox margin counts; its chrome
        // (legend, zoom badge, magnifier) does not.
        var onViewSurface = function (e) {
            var wrap = view.wrapper || (view.canvas ? view.canvas.parentElement : null);
            return e.target === container || !!(wrap && wrap.contains(e.target));
        };
        var endAltDoublePress = function () {
            var press = view._altDoublePress;
            view._altDoublePress = null;
            if (press) window.removeEventListener("mousemove", press.track, true);
            return press;
        };
        view._zoomAltDoubleHandler = function (e) {
            endAltDoublePress();
            if (!isAltDoubleClick(e) || shouldIgnoreShortcut(e) || !onViewSurface(e)) return;
            var press = { x: e.clientX, y: e.clientY, far: 0 };
            press.track = function (m) {
                var d = Math.hypot(m.clientX - press.x, m.clientY - press.y);
                if (d > press.far) press.far = d;
            };
            window.addEventListener("mousemove", press.track, true);
            view._altDoublePress = press;
            e._viewZoomReset = true;
        };
        view._zoomAltDblclickHandler = function (e) {
            var press = endAltDoublePress();
            if (!press || !isAltDoubleClick(e)) return;
            press.track(e);
            if (press.far >= ALT_DOUBLE_SLOP) return;
            self.resetZoom(view);
        };
        container.addEventListener("mousedown", view._zoomAltDoubleHandler, true);
        container.addEventListener("dblclick", view._zoomAltDblclickHandler, true);

        // ---- Mouse wheel zoom (cursor-centered) ----
        container.addEventListener("wheel", function (e) {
            e.preventDefault();
            // Alt/Option turns the wheel into the instance-rotation control
            // (`ui/interaction.js` `onWheel`, issue #198), so zoom stands down
            // for as long as the key is held. The rotation handler lives on the
            // OVERLAY CANVAS, which does not fill this cell — a video narrower
            // or shorter than its pane leaves letterbox margin where no canvas
            // sits under the cursor. Without this guard, an Option+scroll that
            // strayed into that margin mid-gesture zoomed instead, yanking the
            // view out from under the skeleton being rotated. Releasing Option
            // brings zoom straight back.
            if (e.altKey) return;
            var dir = e.deltaY < 0 ? 1 : -1;
            // A step that snapped to 1:1 holds there: more wheel in the same
            // direction is swallowed until it rests NATIVE_SNAP_HOLD_MS, so a
            // fast spin or trackpad momentum stops at 1:1 instead of sailing
            // past it in the next event. Each swallowed event extends the hold;
            // reversing direction is never held.
            var now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
            var hold = view._nativeSnapHold;
            if (hold) {
                if (dir === hold.dir && now - hold.last < NATIVE_SNAP_HOLD_MS) {
                    hold.last = now;
                    return;
                }
                view._nativeSnapHold = null;
            }
            var factor = dir > 0 ? 1.10 : 1 / 1.10;
            var rect = container.getBoundingClientRect();
            var cssX = e.clientX - rect.left;
            var cssY = e.clientY - rect.top;
            if (self.zoomVideo(view, factor, cssX, cssY)) {
                view._nativeSnapHold = { dir: dir, last: now };
            }
        }, { passive: false });

        // ---- Drag state for pan / box zoom ----
        var isPanning = false;
        var isBoxZooming = false;
        var lastX = 0;
        var lastY = 0;
        var boxStartX = 0;
        var boxStartY = 0;
        var boxOverlay = null;
        var dragStartX = 0;
        var dragStartY = 0;
        var leftDragPending = false;

        container.addEventListener("mousedown", function (e) {
            // Skip ALL zoom logic if the interaction manager is handling a drag
            // TODO(Pass 3): replace window.__mvguiDragging with explicit
            // callback/event from InteractionManager once video.js is a module.
            if (window.__mvguiDragging || e._consumedByInteraction) return;

            if (e.button === 1) {
                isPanning = true;
                lastX = e.clientX;
                lastY = e.clientY;
                e.preventDefault();
                return;
            }

            if (e.button === 0) {
                leftDragPending = true;
                dragStartX = e.clientX;
                dragStartY = e.clientY;
                lastX = e.clientX;
                lastY = e.clientY;

                var rect = container.getBoundingClientRect();
                boxStartX = e.clientX - rect.left;
                boxStartY = e.clientY - rect.top;
            }
        });

        var isZoomed = function () {
            if (!view.zoom) return false;
            // Consider zoomed if scale is meaningfully different from 1.0
            // (either zoomed in OR zoomed out from CSS-fit)
            return Math.abs(view.zoom.scale - 1.0) > 0.05;
        };

        view._zoomDocMoveHandler = function (e) {
            // Skip if interaction manager owns the mouse
            if (window.__mvguiDragging) {
                leftDragPending = false;
                return;
            }

            if (isPanning) {
                var dx = e.clientX - lastX;
                var dy = e.clientY - lastY;
                lastX = e.clientX;
                lastY = e.clientY;

                view.zoom.offsetX += dx;
                view.zoom.offsetY += dy;
                self._constrainOffsets(view.zoom, view);
                self.applyZoom(view);
                return;
            }

            if (leftDragPending && !window.__mvguiDragging) {
                var dx2 = e.clientX - dragStartX;
                var dy2 = e.clientY - dragStartY;
                if (Math.abs(dx2) < 3 && Math.abs(dy2) < 3) return;

                leftDragPending = false;

                if (isZoomed()) {
                    isPanning = true;
                    lastX = e.clientX;
                    lastY = e.clientY;
                } else {
                    isBoxZooming = true;
                    boxOverlay = document.createElement("div");
                    boxOverlay.className = "box-zoom-overlay";
                    boxOverlay.style.left = boxStartX + "px";
                    boxOverlay.style.top = boxStartY + "px";
                    boxOverlay.style.width = "0px";
                    boxOverlay.style.height = "0px";
                    container.appendChild(boxOverlay);
                }
            }

            if (isBoxZooming && boxOverlay) {
                var rect = container.getBoundingClientRect();
                var currentX = e.clientX - rect.left;
                var currentY = e.clientY - rect.top;

                var x = Math.min(boxStartX, currentX);
                var y = Math.min(boxStartY, currentY);
                var w = Math.abs(currentX - boxStartX);
                var h = Math.abs(currentY - boxStartY);

                boxOverlay.style.left = x + "px";
                boxOverlay.style.top = y + "px";
                boxOverlay.style.width = w + "px";
                boxOverlay.style.height = h + "px";
            }
        };

        view._zoomDocUpHandler = function (e) {
            leftDragPending = false;

            // Skip zoom actions if interaction manager owns the mouse
            if (window.__mvguiDragging) return;

            if (e.button === 1 && isPanning) {
                isPanning = false;
            }

            if (e.button === 0 && isPanning) {
                isPanning = false;
            }

            if (e.button === 0 && isBoxZooming) {
                isBoxZooming = false;
                var rect = container.getBoundingClientRect();
                var endX = e.clientX - rect.left;
                var endY = e.clientY - rect.top;

                if (boxOverlay && boxOverlay.parentNode) {
                    boxOverlay.parentNode.removeChild(boxOverlay);
                }
                boxOverlay = null;

                self.zoomToRect(view, boxStartX, boxStartY, endX, endY, container);
            }
        };

        // Escape key cancels an in-progress box zoom
        view._zoomKeyHandler = function (e) {
            if (e.key === 'Escape' && isBoxZooming) {
                isBoxZooming = false;
                if (boxOverlay && boxOverlay.parentNode) {
                    boxOverlay.parentNode.removeChild(boxOverlay);
                }
                boxOverlay = null;
            }
        };

        // Right-click cancels an in-progress box zoom
        view._zoomContextHandler = function (e) {
            if (isBoxZooming) {
                e.preventDefault();
                isBoxZooming = false;
                if (boxOverlay && boxOverlay.parentNode) {
                    boxOverlay.parentNode.removeChild(boxOverlay);
                }
                boxOverlay = null;
            }
        };

        document.addEventListener("mousemove", view._zoomDocMoveHandler);
        document.addEventListener("mouseup", view._zoomDocUpHandler);
        document.addEventListener("keydown", view._zoomKeyHandler);
        view._zoomContainer = container;
        container.addEventListener("contextmenu", view._zoomContextHandler);
    }
}
