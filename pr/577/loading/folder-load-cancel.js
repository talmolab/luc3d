/**
 * folder-load-cancel.js — cancelling a session-folder load (File ▸ Load Single
 * Session Folder, the Sessions list's Add session folder), so a folder picked
 * by accident (a folder of training runs that loads as a session of a dozen
 * bogus cameras) can be stopped and leaves the app exactly as it was.
 *
 * Three pieces, used by `loading/session-loader.js`:
 *   - `createFolderLoadCancel()`: the load's cancel. `arm()` offers Cancel on
 *     the loading card (its button and Esc, `ui/loading-overlay.js`
 *     `setLoadingCancel`); `check()` throws once the user cancelled, and the
 *     load calls it after every wait (a checkpoint); `race(promise)` ends a wait
 *     on work that cannot be aborted (a worker parse, a lazy open, a video
 *     decoder's init) the moment the user cancels, the work's result is then
 *     ignored; `commit()` takes Cancel away at the point past which the load
 *     finishes regardless.
 *   - `snapshotForFolderLoad()`: what the load may change, taken just before it
 *     first changes anything (the scan, the calibration and the camera matching
 *     change nothing, so a cancel there needs no restore).
 *   - `rollbackFolderLoad(snap, owned)`: puts it back. A load only APPENDS
 *     (sessions, `state.videoFiles`, `state.decoderPool`), so what it added is
 *     what lies past the snapshot's lengths: sessions not in the snapshot lose
 *     their lazy loader, the new video entries are dropped and the new decoders
 *     closed. `owned` names what the load opened that may not be in the state
 *     yet: its lazy loader, and every decoder it created (one still opening is
 *     closed once its init settles: an init cannot be aborted). Then the
 *     previous session's views, video controller, triangulation results, frame,
 *     frame count, fps and camera-folder map come back, and the dock is rebuilt
 *     from the layout it had (`toJSON` / `fromJSON`, as View ▸ Grid restores
 *     one) and repainted at the same frame.
 *
 * The project's dirty flag is not touched: a folder load never marks it.
 */

import {
    state, videoController, setVideoController, paneManager,
} from '../ui/app-state.js?v=368fa94a358c';
import { setLoadingCancel } from '../ui/loading-overlay.js?v=368fa94a358c';
import {
    populateViewStrip, populateSessionStrip, populateSessionsPanel, refreshPaneInteractions,
} from '../ui/sessions-panes.js?v=368fa94a358c';
import { updateInfoPanel } from '../ui/info-panel.js?v=368fa94a358c';
import { refreshReadoutTotals } from '../ui/frame-readout.js?v=368fa94a358c';

/** The status line after a cancelled folder load. */
export var FOLDER_LOAD_CANCELLED = 'Folder load cancelled.';

/** The error a checkpoint throws once the load was cancelled. */
export function folderLoadCancelledError() {
    var e = new Error('Folder load cancelled');
    e.name = 'AbortError';
    e.folderLoadCancelled = true;
    return e;
}

/** @returns {boolean} whether `err` is a checkpoint's cancel */
export function isFolderLoadCancelled(err) {
    return !!(err && err.folderLoadCancelled);
}

/**
 * One load's cancel (see the module header).
 * @returns {{signal: AbortSignal, cancelled: boolean, arm: function(): void, cancel: function(): void,
 *   check: function(): void, race: function(Promise): Promise, commit: function(): void}}
 */
export function createFolderLoadCancel() {
    var ctl = new AbortController();
    var committed = false;
    var onCancel = function () { if (!committed) ctl.abort(); };
    var aborted = new Promise(function (resolve, reject) {
        ctl.signal.addEventListener('abort', function () { reject(folderLoadCancelledError()); }, { once: true });
    });
    aborted.catch(function () { /* only raced */ });
    return {
        signal: ctl.signal,
        get cancelled() { return ctl.signal.aborted; },
        /** Offer Cancel on the card now showing (again after anything hid it). */
        arm: function () { if (!committed && !ctl.signal.aborted) setLoadingCancel(onCancel); },
        /** Cancel from elsewhere (the missing-files popup's Cancel). */
        cancel: onCancel,
        check: function () { if (ctl.signal.aborted) throw folderLoadCancelledError(); },
        race: function (promise) {
            if (ctl.signal.aborted) return Promise.reject(folderLoadCancelledError());
            return Promise.race([promise, aborted]);
        },
        commit: function () {
            if (ctl.signal.aborted) throw folderLoadCancelledError();
            committed = true;
            setLoadingCancel(null);
        },
    };
}

/**
 * What a folder load may change, taken just before it first changes anything.
 * @returns {Object}
 */
export function snapshotForFolderLoad() {
    var prev = state.session;
    var layout = null;
    try {
        if (paneManager && paneManager.api && state.views.length > 0) layout = paneManager.api.toJSON();
    } catch (e) { layout = null; }
    return {
        sessions: state.sessions.slice(),
        activeSessionIdx: state.activeSessionIdx,
        session: prev,
        // the fields the load's detach writes on the session it leaves
        sessionFields: prev ? {
            lastFrame: prev.lastFrame, triangulationResults: prev.triangulationResults,
            _views: prev._views, _videoController: prev._videoController,
        } : null,
        views: state.views,
        videoController: videoController,
        triangulationResults: state.triangulationResults,
        currentFrame: state.currentFrame,
        totalFrames: state.totalFrames,
        fps: state.fps,
        cameraDirMap: state.cameraDirMap,
        videoFilesLength: (state.videoFiles || []).length,
        decoderPoolLength: (state.decoderPool || []).length,
        layout: layout,
    };
}

var _closed = typeof WeakSet === 'function' ? new WeakSet() : null;

function closeOnce(obj, what) {
    if (!obj || typeof obj.close !== 'function') return;
    if (_closed) {
        if (_closed.has(obj)) return;
        _closed.add(obj);
    }
    try { obj.close(); } catch (e) { console.warn('[folder-load] closing ' + what + ' failed:', e); }
}

/**
 * Put the app back as `snap` found it, and close what the load opened.
 * @param {Object} snap   from `snapshotForFolderLoad`
 * @param {{lazyLoader?: Object, lazyOpening?: Promise, decoders?: Array<{decoder: Object, settled: Promise}>}} [owned]
 */
export function rollbackFolderLoad(snap, owned) {
    owned = owned || {};
    var kept = new Set(snap.sessions);

    // What the load opened. A decoder or lazy loader still opening is closed
    // once that settles (an init / open cannot be aborted).
    (owned.decoders || []).forEach(function (d) {
        Promise.resolve(d.settled).then(function () { closeOnce(d.decoder, 'a video decoder'); },
            function () { closeOnce(d.decoder, 'a video decoder'); });
    });
    var lazyOnKept = owned.lazyLoader && snap.sessions.some(function (s) { return s && s.lazyLoader === owned.lazyLoader; });
    if (owned.lazyLoader && !lazyOnKept) {
        var ll = owned.lazyLoader;
        Promise.resolve(owned.lazyOpening).then(function () { closeOnce(ll, 'a lazy loader'); },
            function () { closeOnce(ll, 'a lazy loader'); });
    }

    // Sessions the load added.
    for (var i = 0; i < state.sessions.length; i++) {
        var s = state.sessions[i];
        if (!s || kept.has(s)) continue;
        if (s.lazyLoader && s.lazyLoader !== owned.lazyLoader) closeOnce(s.lazyLoader, 'a lazy loader');
        if (s.triangulationResults && typeof s.triangulationResults.clear === 'function') s.triangulationResults.clear();
    }
    state.sessions.splice.apply(state.sessions, [0, state.sessions.length].concat(snap.sessions));

    // Video entries and decoders the load appended (loads only append).
    if (state.videoFiles && state.videoFiles.length > snap.videoFilesLength) {
        state.videoFiles.splice(snap.videoFilesLength);
    }
    if (state.decoderPool && state.decoderPool.length > snap.decoderPoolLength) {
        state.decoderPool.splice(snap.decoderPoolLength).forEach(function (d) { closeOnce(d, 'a video decoder'); });
    }

    // The previous session, as it was.
    if (videoController && state.isPlaying && videoController !== snap.videoController &&
        typeof videoController.stopPlayback === 'function') {
        videoController.stopPlayback();
    }
    state.activeSessionIdx = snap.activeSessionIdx;
    state.session = snap.session;
    if (snap.session && snap.sessionFields) {
        snap.session.lastFrame = snap.sessionFields.lastFrame;
        snap.session.triangulationResults = snap.sessionFields.triangulationResults;
        snap.session._views = snap.sessionFields._views;
        snap.session._videoController = snap.sessionFields._videoController;
    }
    state.views = snap.views;
    setVideoController(snap.videoController);
    state.triangulationResults = snap.triangulationResults;
    state.currentFrame = snap.currentFrame;
    state.totalFrames = snap.totalFrames;
    state.fps = snap.fps;
    state.cameraDirMap = snap.cameraDirMap;

    // The dock as it was (the load cleared it), repainted at the same frame.
    if (paneManager) {
        paneManager.clearAll();
        if (state.views.length > 0) {
            var restored = false;
            if (snap.layout && paneManager.api) {
                try {
                    paneManager.api.fromJSON(snap.layout);
                    // `fromJSON` builds panels behind `addVideoPanel`'s back
                    paneManager.syncDockedViews();
                    restored = true;
                } catch (e) {
                    console.warn('[folder-load] restoring the dock layout failed — laying the views out as a grid:', e);
                    paneManager.clearAll();
                }
            }
            if (!restored) paneManager.addAllViewsAsGrid();
            var emptyMsg = document.getElementById('videoDockEmpty');
            if (emptyMsg) emptyMsg.classList.add('hidden');
        }
    }
    populateViewStrip();
    populateSessionStrip();
    populateSessionsPanel();
    if (state.views.length > 0) refreshPaneInteractions();
    refreshReadoutTotals();
    updateInfoPanel();
}
