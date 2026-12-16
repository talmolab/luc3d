// ui/rendering.js — overlay drawing, visibility settings, frame counters
// Pass 3d-1 extraction. Holds the canvas overlay-rendering pipeline:
// - getVisibilitySettings: collects user-controlled visibility/style settings from the DOM.
// - drawAllOverlays: per-frame multi-view overlay rendering (calls drawFrameOverlays).
// - setReprojErrorVisible: toggles reprojection-error column visibility in info panels.
// - updateFrameCounters: status-bar frame counters (labeled / triangulated / instances),
//   whole-project on a lazy project too (counting logic in ui/frame-counters.js).

import { state, interactionManager, timeline, isViewDocked, videoController } from './app-state.js?v=e3e1fb8881b6';
import { planOverlayWindow, overlayPlanCovers } from './overlay-window.js?v=e3e1fb8881b6';
import { points3dNodeCount, isPoints3dFromFile, isPoints3dSmoothed } from '../pose/pose-data.js?v=e3e1fb8881b6';
import {
    ensureLazyFrameData, ensureLazyTrailWindow, getInstanceGroupsForFrame,
    triangulateAndReproject, reprojectStoredPoints3d, storeReprojectedInstances,
} from '../pose/triangulation.js?v=e3e1fb8881b6';
import { dropDerivedReprojections } from '../pose/lazy-residency.js?v=e3e1fb8881b6';
import { drawFrameOverlays, makeVideoToCanvasTransform } from './overlays.js?v=e3e1fb8881b6';
import { syncViewLegends } from './view-legend.js?v=e3e1fb8881b6';
import { isCameraTracked, getTrackingThreshold } from './settings.js?v=e3e1fb8881b6';
// Plane placements draw on the same overlay canvas, so they must run AFTER
// drawFrameOverlays (which opens with a clearRect). Circular import — safe
// because the call site is inside drawAllOverlays' body.
import { drawPlaneOverlays, applyPlaneModeToolbarLock } from './plane-definition.js?v=e3e1fb8881b6';
import { drawAnimalOutlines } from './animal-outlines.js?v=e3e1fb8881b6';
// The toolbar's Animals field shows the ACTIVE session's count. Circular
// (it reaches pose/tracker.js, which imports this module) — safe for the same
// reason: the call site is inside drawAllOverlays' body.
import { syncAnimalCountField } from './animal-count-field.js?v=e3e1fb8881b6';
import { syncTailMarkField } from './tail-mark-field.js?v=e3e1fb8881b6';
import { syncNodeTooltipFrame } from './node-tooltip.js?v=e3e1fb8881b6';
import { syncDragMagnifierFrame } from './drag-magnifier.js?v=e3e1fb8881b6';
import { syncSmoothingButton } from './smoothing-button.js?v=e3e1fb8881b6';
import { syncRunButtons } from './run-buttons.js?v=e3e1fb8881b6';

// Pass 3f: editGroupState + finishEditGroup moved to ui/identity-assignment.js.
import { editGroupState, finishEditGroup } from './identity-assignment.js?v=e3e1fb8881b6';
import { updateFrameInfo } from './info-panel.js?v=e3e1fb8881b6';
import {
    computeFrameCounterBaseline, computeLazyCameraBaseline, createFrameCounterBaselineBuilder,
    countFrameCounters, nonResidentCameraCounts, refreshCountedFrame,
} from './frame-counters.js?v=e3e1fb8881b6';

// ============================================
// Reproj/Error visibility
// ============================================

/**
 * Show / hide the reprojection-error UI (Info Panel section + error columns).
 * Showing it also ticks the toolbar's Reprojections and Errors boxes — unless
 * `opts.checkBoxes === false`, which the Triangulate All paths pass because
 * they set the boxes themselves via `showReprojectionsOnly` (#243). Ticking
 * Errors here first would make every run look like a change (and flicker it).
 */
export function setReprojErrorVisible(visible, opts) {
    var display = visible ? '' : 'none';
    var el = document.getElementById('reprojErrorSection');
    if (el) el.style.display = display;
    // Error column header and cells
    var cols = document.querySelectorAll('.reproj-error-col');
    for (var i = 0; i < cols.length; i++) {
        cols[i].style.display = display;
    }
    // Check the checkboxes when triangulation data is available
    if (visible && !(opts && opts.checkBoxes === false)) {
        var reproj = document.getElementById('visReprojections');
        if (reproj) reproj.checked = true;
        var errors = document.getElementById('visErrors');
        if (errors) errors.checked = true;
    }
}

/**
 * After Triangulate All (#243): the next job is proofreading the 3D, so show
 * the reprojections and hide what competes with them — User, Predicted and
 * Errors off, Reprojections on (the toolbar checkboxes). Each change fires the
 * checkbox's own `change` event, exactly as a click would, so the existing
 * handler deselects an instance whose type just got hidden — but does NOT
 * redraw: the caller redraws once afterwards (see `setToolbarLayers`).
 *
 * Pair it with `setReprojErrorVisible(true, { checkBoxes: false })` so the
 * boxes are compared with what the USER had, not with Errors just re-ticked.
 *
 * @returns {boolean} whether any checkbox changed (for the status line)
 */
export function showReprojectionsOnly() {
    return setToolbarLayers([['visUser', false], ['visPredicted', false], ['visErrors', false], ['visReprojections', true]]);
}

// Suffix for a Triangulate All status line when `showReprojectionsOnly` hid
// anything, so the user knows where User / Predictions went.
export var REPROJ_ONLY_NOTE = ' · showing Reprojections only (toolbar)';

/**
 * After Track Frame / Track Frame Range / Track All: the run's product is the
 * tracked PREDICTIONS (now colored by identity), so show only those — Predictions
 * on; User, Reprojections and Errors off. Same mechanics as `showReprojectionsOnly`
 * (each box fires its own `change` event; the caller redraws). Returns whether
 * anything changed.
 */
export function showPredictedOnly() {
    return setToolbarLayers([['visUser', false], ['visPredicted', true], ['visReprojections', false], ['visErrors', false]]);
}

// Suffix for a tracking status line when `showPredictedOnly` changed anything.
export var PREDICTED_ONLY_NOTE = ' · showing Predictions only (toolbar)';

/**
 * While `depth` is above 0, `drawAllOverlays` returns at once and counts the
 * call in `held` (`holdOverlayDraws`). Exported for tests.
 */
export var overlayDrawHold = { depth: 0, held: 0 };

/**
 * Run `fn` with `drawAllOverlays` held: every redraw asked for meanwhile is
 * skipped, and the CALLER redraws once afterwards. For a run's end, where
 * several view switches (layer boxes, Color by ID, trails) each redraw every
 * view and each redraw forces a layout of the page the previous one changed
 * (the info panel's tables): at the end of a Triangulate All on an 8-camera
 * project, four redraws in a row, 23 ms, 14 ms of it layout. Only the overlay
 * redraw is held; the switches' other work (deselecting, menus, 3D, timeline)
 * still runs. Returns `fn`'s result.
 */
export function holdOverlayDraws(fn) {
    overlayDrawHold.depth++;
    try {
        return fn();
    } finally {
        overlayDrawHold.depth--;
    }
}

/**
 * Set toolbar layer checkboxes `[[id, checked], …]` as clicks would; true if
 * any changed. Their redraws are held (`holdOverlayDraws`): every caller of
 * `showReprojectionsOnly` / `showPredictedOnly` calls `drawAllOverlays` next.
 */
function setToolbarLayers(want) {
    return holdOverlayDraws(function () {
        var changed = false;
        for (var i = 0; i < want.length; i++) {
            var el = document.getElementById(want[i][0]);
            if (!el || el.checked === want[i][1]) continue;
            el.checked = want[i][1];
            el.dispatchEvent(new Event('change', { bubbles: true }));
            changed = true;
        }
        return changed;
    });
}

// ============================================
// Overlay Drawing
// ============================================

export function getVisibilitySettings() {
    // Read a `.line-style-options` (or node-style) button group's data-value,
    // tolerating a missing element (headless test runner).
    function styleVal(id, fallback) {
        var el = document.getElementById(id);
        return (el && el.getAttribute('data-value')) || fallback;
    }
    // Same tolerance as styleVal, for checkboxes added after the fact: the
    // headless runners build a partial DOM, and a bare `.checked` on a missing
    // element throws and takes the whole render down.
    function checkVal(id, fallback) {
        var el = document.getElementById(id);
        return el ? el.checked : fallback;
    }
    return {
        showLegend: document.getElementById('visLegend').checked,
        showUser: document.getElementById('visUser').checked,
        showPredicted: document.getElementById('visPredicted').checked,
        showReprojected: document.getElementById('visReprojections').checked,
        reprojNodeColor: document.getElementById('visReprojNodeColor').getAttribute('data-value') || 'white',
        showErrors: document.getElementById('visErrors').checked,
        // The "?" badge on unlinked instances. Defaults TRUE when the control is
        // absent, so the affordance is never lost by accident.
        showUnlinkedBadge: checkVal('visUnlinkedBadge', true),
        showSymmetryEdges: checkVal('visSymmetryEdges', false),
        symmetryEdgeWeight: parseInt((document.getElementById('visSymmetryEdgeWeight') || {}).value) || 1,
        userOpts: {
            nodeSize: parseInt(document.getElementById('visUserNodeSize').value) || 4,
            lineWidth: parseInt(document.getElementById('visUserEdgeWeight').value) || 2,
            alpha: parseInt(document.getElementById('visUserEdgeTrans').value) / 100,
            labelSize: parseInt(document.getElementById('visUserLabelSize').value) || 11,
            labelAlpha: parseFloat(document.getElementById('visUserLabelAlpha').value),
            showLabels: parseInt(document.getElementById('visUserLabelSize').value) > 0,
            preLineStyle: document.getElementById('visUserPreLineStyle').getAttribute('data-value') || 'dashed',
            postLineStyle: document.getElementById('visUserPostLineStyle').getAttribute('data-value') || 'solid',
            nodeStyle: styleVal('visUserNodeStyle', 'circle'),
        },
        predictedOpts: {
            nodeSize: parseInt(document.getElementById('visPredNodeSize').value) || 6,
            lineWidth: parseInt(document.getElementById('visPredEdgeWeight').value) || 2,
            alpha: parseInt(document.getElementById('visPredEdgeTrans').value) / 100,
            showLabels: false,
            preLineStyle: document.getElementById('visPredPreLineStyle').getAttribute('data-value') || 'solid',
            postLineStyle: document.getElementById('visPredPostLineStyle').getAttribute('data-value') || 'solid',
            nodeStyle: styleVal('visPredNodeStyle', 'x'),
        },
        reprojOpts: {
            nodeSize: parseInt(document.getElementById('visReprojNodeSize').value) || 4,
            lineWidth: parseInt(document.getElementById('visReprojEdgeWeight').value) || 2,
            alpha: parseInt(document.getElementById('visReprojEdgeTrans').value) / 100,
            brightness: parseInt(document.getElementById('visReprojBrightness').value) / 100,
            labelSize: parseInt(document.getElementById('visReprojLabelSize').value) || 11,
            labelAlpha: parseFloat(document.getElementById('visReprojLabelAlpha').value),
            showLabels: parseInt(document.getElementById('visReprojLabelSize').value) > 0,
            lineStyle: document.getElementById('visReprojLineStyle').getAttribute('data-value') || 'solid',
            nodeStyle: styleVal('visReprojNodeStyle', 'circle'),
        },
    };
}

// Throttle window (ms) for the info-panel + timeline playhead updates during
// playback — see the coalescing note at the bottom of drawAllOverlays.
let _lastAuxUpdate = 0;
const AUX_UPDATE_MS = 100;

// Hard limits on the overlay backing store (luc3d #200). Chrome refuses a
// canvas past 16384 px on a side or 2^28 px of area, and refuses it SILENTLY:
// `canvas.width` reads back as the size you asked for, every draw call
// succeeds, and the pixels come back transparent — so the entire annotation
// overlay disappears with nothing in the console. Clamped in drawAllOverlays.
const MAX_OVERLAY_DIM = 16384;
const MAX_OVERLAY_AREA = 268435456; // 2^28 px

// Lazily compute reprojections for groups that have points3d but no
// reprojected instances, on frame `fi` (whose groups are `instanceGroups`).
// Runs for every frame drawAllOverlays draws — during playback the views can
// be on different frames (see its `viewFrames`).
//
// Neither Triangulate All path keeps reprojections or per-frame results for
// the project (see `sweepTriangulateAllFrames`' docstring in
// pose/triangulation.js), so after one this fill is what produces them, one
// shown frame at a time. Two things keep that cheap:
//  - **It reprojects the stored 3D rather than re-solving**
//    (`reprojectStoredPoints3d`) whenever that 3D is current: the group was
//    triangulated (`triangulationMethod` set), has not been edited since
//    (`dirty` clear), and no reprojection-error threshold is set (with one the
//    solve drops observations the stored 3D does not record, and its
//    undistorted error leaves them out). Measured on a 17-camera project:
//    0.1 ms per frame with one animal and 0.2 ms with three, against 2.4 and
//    5.0 ms to re-solve Refined — at 120 fps a frame has 8.3 ms. 3D READ
//    FROM A FILE (`isPoints3dFromFile`: a loaded `.slp`'s, an imported
//    points3d `.h5`'s) is reprojected whenever the group is clean, threshold
//    or not, and with or without a method: a re-solve would show LUCID's
//    answer rather than the 3D the project holds. SMOOTHED 3D
//    (`isPoints3dSmoothed`) is reprojected the same way, or the display would
//    re-solve the unsmoothed answer from the 2D; so is 3D the skeleton check
//    REPAIRED (`group.skeletonRepaired`, pose/skeleton-check-run.js). Any other group (Track
//    All's provisional 3D, an edited group) is re-solved, as before.
//  - **It keeps what it made for at most DERIVED_FRAMES_KEEP frames per
//    session** (`noteDerivedFrame`), dropping the least recently filled
//    beyond that, so playing through the whole recording does not rebuild
//    the per-frame state Triangulate All no longer keeps.
//
// The paths that used to derive this state for EVERY frame they touched now
// leave it to this fill: both Triangulate All paths, the `.slp` load
// (`handleLoadSlpFile`), moving a view between sessions
// (`moveVideosToSession`), and the overlay video export, which calls it for
// each frame it draws so the video shows exactly what the app shows.
export function fillLazyReprojections(fi, instanceGroups) {
    if (instanceGroups && state.session.cameras.length >= 2) {
        var _lazyFrameResults = null;
        var _threshold = null;
        for (var _rg = 0; _rg < instanceGroups.length; _rg++) {
            var _grp = instanceGroups[_rg];
            if (points3dNodeCount(_grp.points3d) > 0 &&
                (!_grp.reprojectedInstances || _grp.reprojectedInstances.size === 0) &&
                (!_grp.reprojections || Object.keys(_grp.reprojections).length === 0)) {
                if (_threshold == null) _threshold = getTrackingThreshold('reprojErrorThreshold') || 0;
                var _triRes;
                if (!_grp.dirty && (isPoints3dFromFile(_grp.points3d) || isPoints3dSmoothed(_grp.points3d) ||
                    _grp.skeletonRepaired ||   // a re-solve would undo Triangulate's skeleton check
                    (_grp.triangulationMethod != null && !(_threshold > 0)))) {
                    _triRes = reprojectStoredPoints3d(_grp, state.session.cameras);
                } else {
                    // Re-solve with WHICHEVER METHOD this group was last triangulated
                    // with — same precondition as `reTriangulateGroup`. Passing no
                    // options makes the dispatcher silently default to 'dlt', which is
                    // how "Triangulate All ▸ Bundle Adjustment" appeared to do nothing:
                    // the windowed sweep deliberately drops `reprojections` /
                    // `state.triangulationResults` project-wide (~1.9 GB at 531,799
                    // groups — see sweepTriangulateAllFrames' docstring), so this fill
                    // is the ONLY thing that repopulates them, and a DLT re-solve here
                    // overwrote BA's error with DLT's while `group.triangulationMethod`
                    // still made the panel label it "Bundle Adjustment".
                    var _m = (_grp.triangulationMethod === 'ba') ? 'ba' : 'dlt';
                    _triRes = triangulateAndReproject(_grp, state.session.cameras, { method: _m });
                }
                _grp.reprojections = _triRes.reprojections;
                storeReprojectedInstances(_grp, _triRes, state.session.cameras);
                // Store in triangulationResults for info panel. `method` is carried
                // through so the panel's method label comes from the solve that
                // actually produced these numbers rather than falling back to
                // `group.triangulationMethod` (which is what let the two disagree).
                if (!_lazyFrameResults) _lazyFrameResults = [];
                _lazyFrameResults.push({
                    group: _grp,
                    points3d: _triRes.points3d,
                    reprojections: _triRes.reprojections,
                    errors: _triRes.errors,
                    errorsUndistorted: _triRes.errorsUndistorted,
                    meanError: _triRes.meanError,
                    meanErrorUndistorted: _triRes.meanErrorUndistorted,
                    method: _triRes.method,
                });
            }
        }
        if (_lazyFrameResults) {
            var _existing = state.triangulationResults.get(fi) || [];
            state.triangulationResults.set(fi, _existing.concat(_lazyFrameResults));
            noteDerivedFrame(state.session, fi);
        }
    }
}

/**
 * Most frames whose derived reprojection state the fill keeps per session.
 * About 75 KB a frame per animal on a 17-camera, 34-node project (the
 * reprojections, the reprojected instances and the per-camera errors), so 600
 * frames is ~45 MB per animal there — 5 s of 120 fps playback, and every frame
 * stepped through recently is still a cache hit.
 */
export const DERIVED_FRAMES_KEEP = 600;
// session -> Map(frameIdx -> true), least recently filled first
const _derivedFrames = new WeakMap();

/**
 * Record that the fill derived reprojection state for frame `fi`, and drop
 * the least recently filled frames' beyond DERIVED_FRAMES_KEEP
 * (`dropDerivedReprojections`; the fill re-derives a frame's when it is shown
 * again). Never drops the frame on screen, nor a frame holding an edited
 * group (`dirty`): an edited group deliberately keeps showing its old
 * reprojections until it is re-triangulated, and a re-derive would replace
 * them with a fresh solve. Exported for tests.
 */
export function noteDerivedFrame(session, fi) {
    var lru = _derivedFrames.get(session);
    if (!lru) { lru = new Map(); _derivedFrames.set(session, lru); }
    lru.delete(fi);
    lru.set(fi, true);
    if (lru.size <= DERIVED_FRAMES_KEEP) return;
    for (var old of lru.keys()) {
        if (lru.size <= DERIVED_FRAMES_KEEP) break;
        if (old === fi || old === state.currentFrame) continue;
        lru.delete(old);
        if (!frameHasDirtyGroup(session, old)) dropDerivedReprojections(session, old, state.triangulationResults);
    }
}

function frameHasDirtyGroup(session, fi) {
    var groups = session.instanceGroups ? session.instanceGroups.get(fi) : null;
    if (groups) for (var i = 0; i < groups.length; i++) if (groups[i].dirty) return true;
    return false;
}

/**
 * The video box of `view` in CSS px, before the zoom transform: the layout
 * size of its video canvas (the overlay canvas shares it unless it is a window
 * onto part of it). Falls back to an explicit px inline size while detached —
 * the stylesheet gives the canvases width:100%, and parseFloat('100%') would
 * happily hand back 100.
 */
function videoBoxSize(view) {
    var el = view.canvas || view.overlayCanvas;
    var w = el ? el.offsetWidth : 0, h = el ? el.offsetHeight : 0;
    if (!w || !h) {
        var els = [view.canvas, view.overlayCanvas];
        for (var i = 0; i < els.length && (!w || !h); i++) {
            var c = els[i];
            if (!c) continue;
            var sw = c.style.width || '', sh = c.style.height || '';
            if (!w && /px\s*$/.test(sw)) w = parseFloat(sw) || 0;
            if (!h && /px\s*$/.test(sh)) h = parseFloat(sh) || 0;
        }
    }
    return { w: w, h: h };
}

/**
 * Size and place `view`'s overlay canvas as `plan` says (`ui/overlay-window.js`)
 * and remember the plan on the view (`view._overlayPlan`: what
 * `noteOverlayViewTransform`, `overlayDrawSize` and the duplicate-pane mirror
 * read). A full plan leaves the element as `fitCanvasesToCells` laid it out.
 */
function applyOverlayPlan(view, plan) {
    var c = view.overlayCanvas;
    if (c.width !== plan.bw || c.height !== plan.bh) {
        c.width = plan.bw;
        c.height = plan.bh;
    }
    var prev = view._overlayPlan;
    if (plan.windowed) {
        c.style.left = plan.cssLeft + 'px';
        c.style.top = plan.cssTop + 'px';
        c.style.width = plan.cssW + 'px';
        c.style.height = plan.cssH + 'px';
    } else if (prev && prev.windowed) {
        c.style.left = '';
        c.style.top = '';
        var vc = view.canvas;
        c.style.width = (vc && vc.style.width) || (plan.boxW + 'px');
        c.style.height = (vc && vc.style.height) || (plan.boxH + 'px');
    }
    view._overlayPlan = plan;
}

var _coverRedrawPending = false;

/**
 * After a view's zoom transform changed (`VideoController.applyZoom` →
 * `callbacks.onViewTransform`): if its overlay is a window that no longer
 * covers what the cell shows — a pan or zoom out past its margin, a resize —
 * redraw on the next frame. A pan inside the margin costs nothing, and a zoom
 * IN keeps the drawn window covering (the zoom's own redraw, `noteOverlayZoomChange`,
 * redraws it at the new scale before the same paint).
 */
export function noteOverlayViewTransform(view) {
    if (!view || !view.overlayCanvas || !videoController) return;
    var plan = view._overlayPlan;
    var zs = view.zoom ? view.zoom.scale : 1;
    var box = videoBoxSize(view);
    var visible = zs > 1 ? videoController.visibleBoxRect(view) : null;
    var covered = plan && plan.windowed
        ? overlayPlanCovers(plan, visible, box.w, box.h)
        // A full canvas covers whatever is visible; it is only a window that
        // could now be due, which the zoom's own redraw handles.
        : true;
    // Playback redraws every frame anyway.
    if (covered || _coverRedrawPending || state.isPlaying) return;
    _coverRedrawPending = true;
    requestAnimationFrame(function () {
        _coverRedrawPending = false;
        drawAllOverlays(state.currentFrame);
    });
}

var _zoomRedrawPending = false;

/**
 * After a zoom (`VideoController` → `callbacks.onZoomChange`: a wheel step,
 * the + / − keys, a badge preset, a box zoom, native resolution on or off):
 * redraw, before the next paint, the overlay of every view whose zoom is not
 * the one its overlay was drawn at (`view._overlayDrawnZoom`). Names, node
 * radii and line widths are drawn for one zoom; the CSS transform `applyZoom`
 * puts on the wrapper magnifies the canvas with the picture, so until this
 * redraw lands they grow and shrink with the video. It used to wait for a
 * 200 ms debounce, so every wheel step showed names at the wrong size for
 * ~215 ms. Coalesced to one redraw per frame however many wheel events arrive,
 * and only of the views that zoomed: one wheel step over one camera of eight
 * redraws one overlay, not eight, and no info panel or timeline (the frame and
 * the selection are unchanged). Test: `tests/e2e/zoom-name-size-immediate.mjs`.
 */
export function noteOverlayZoomChange() {
    if (_zoomRedrawPending) return;
    _zoomRedrawPending = true;
    requestAnimationFrame(function () {
        _zoomRedrawPending = false;
        // Playback redraws every frame anyway.
        if (state.isPlaying || !state.session) return;
        var stale = [];
        for (var i = 0; i < state.views.length; i++) {
            var v = state.views[i];
            if (!v.overlayCanvas) continue;
            var zs = v.zoom ? v.zoom.scale : 1;
            if (v._overlayDrawnZoom !== zs) stale.push(v);
        }
        if (stale.length) drawAllOverlays(state.currentFrame, undefined, { views: stale });
    });
}

/**
 * Redraw every view's pose overlay.
 *
 * @param {number} frameIdx - the frame being shown (drives selection, the info
 *   panel, timeline, legend and the lazy-load gate).
 * @param {Object<string, number>} [viewFrames] - optional per-view frame
 *   indices, `{ viewName: frameIdx }`. Playback passes the frame each view's
 *   canvas ACTUALLY shows (from its captured VideoFrame — see
 *   `VideoController.startPlayback`), which can differ from `frameIdx` by a
 *   frame or two across cameras; each view's overlay is then drawn for its own
 *   frame so skeleton and video always agree. A view whose frame is not
 *   hydrated (lazy project) falls back to `frameIdx`. Omitted = every view at
 *   `frameIdx` (seek / step / edits).
 */
export function drawAllOverlays(frameIdx, viewFrames, opts) {
    if (overlayDrawHold.depth > 0) { overlayDrawHold.held++; return; }
    // `opts.views`: redraw only these views' overlays, and nothing else the
    // full draw refreshes (toolbar, legends, info panel, timeline) — for a
    // redraw that changes no frame and no selection (`noteOverlayZoomChange`).
    var onlyViews = opts && opts.views ? opts.views : null;
    if (!state.session) return;

    // A node tooltip names a node on the frame it was hovered on; on any other
    // frame that node has moved out from under the pointer.
    syncNodeTooltipFrame(frameIdx);
    // A magnifier left up after a drag shows the old frame's video.
    syncDragMagnifierFrame(frameIdx);

    // Lazy H5: fetch frame data on demand if not yet loaded
    if (state.session.lazyLoader && !state.session.frameGroups.has(frameIdx)) {
        ensureLazyFrameData(frameIdx).then(function () {
            if (state.currentFrame === frameIdx) {
                drawAllOverlays(frameIdx);
            }
        });
        return;
    }

    // Node trails draw resident frames only, and a seek hydrates the frames
    // ahead of its target, not behind it — so hydrate the trail's window first.
    // A no-op on every playback frame (those frames were just played).
    if (state.trailLength > 0 && state.session.lazyLoader) {
        // Worker-backed loader: one request at a time, so on landing redraw
        // whatever frame is on screen NOW — after another jump that redraw is
        // what requests the new frame's window.
        var trailLoad = ensureLazyTrailWindow(frameIdx, state.trailLength);
        if (trailLoad) trailLoad.then(function (n) {
            if (n > 0) drawAllOverlays(state.currentFrame);
        });
    }

    // Auto-finish edit group mode on frame change
    if (editGroupState && frameIdx !== state.currentFrame) {
        finishEditGroup();
    }

    const frameGroup = state.session.getFrameGroup(frameIdx);
    const instanceGroups = getInstanceGroupsForFrame(frameIdx);

    fillLazyReprojections(frameIdx, instanceGroups);

    var vis = getVisibilitySettings();

    // Get interaction state — only show selection highlight if the
    // selected group belongs to the current frame
    let selectedInstanceGroup = interactionManager ? interactionManager.selectedInstanceGroup : null;
    if (selectedInstanceGroup) {
        const currentGroups = getInstanceGroupsForFrame(frameIdx);
        if (currentGroups.indexOf(selectedInstanceGroup) < 0) {
            selectedInstanceGroup = null;
        }
    }
    const hoveredNode = interactionManager ? interactionManager.hoveredNode : null;
    // Where the dragged node IS: a drag started on a node's name keeps an
    // offset from the cursor (`InteractionManager._nodeDragTarget`).
    const dragInfo = !interactionManager ? null
        : (typeof interactionManager.dragPreviewInfo === 'function'
            ? interactionManager.dragPreviewInfo() : interactionManager.dragInfo || null);
    const assignmentMode = interactionManager ? interactionManager.assignmentMode : false;
    const assignmentSelectedIds = interactionManager ? interactionManager.getAssignmentSelectedIds() : [];
    const selectedUnlinked = interactionManager ? interactionManager.selectedUnlinked : null;

    // A views-only redraw changes no frame and no selection: the toolbar
    // state below is what it was.
    if (!onlyViews) {
        // Update toolbar state
        var tbGroup = document.getElementById('tbGroup');
        var hasGroupedSelection = interactionManager && interactionManager.selectedInstanceGroup && !interactionManager.selectedReprojected;
        if (tbGroup) {
            if (hasGroupedSelection && !assignmentMode) {
                tbGroup.textContent = 'Ungroup';
                tbGroup.classList.add('active');
                tbGroup.disabled = false;
            } else {
                tbGroup.textContent = 'Group';
                // A group needs ≥2 instances. Disable + de-highlight
                // the button when exactly one is selected so the user
                // can't form a degenerate single-instance group.
                var oneAssignmentSelected = assignmentMode && assignmentSelectedIds.length === 1;
                tbGroup.classList.toggle('active', assignmentMode && !oneAssignmentSelected);
                tbGroup.disabled = oneAssignmentSelected;
            }
        }
        var tbEditGroup = document.getElementById('tbEditGroup');
        if (tbEditGroup) {
            var editGroupActive = interactionManager ? interactionManager.editGroupMode : false;
            tbEditGroup.classList.toggle('active', editGroupActive || hasGroupedSelection);
            // Disable when a reprojected instance is selected
            var isReprojSelected = interactionManager ? interactionManager.selectedReprojected : false;
            tbEditGroup.disabled = isReprojSelected;
        }
        // Group and Edit Group live in the Group hover menu: its button turns blue
        // whenever either item is, so the mode shows without opening the menu.
        var tbGroupMenu = document.getElementById('tbGroupMenu');
        if (tbGroupMenu) {
            tbGroupMenu.classList.toggle('active',
                !!(tbGroup && tbGroup.classList.contains('active')) ||
                !!(tbEditGroup && tbEditGroup.classList.contains('active')));
        }
        syncSmoothingButton();
        syncRunButtons();
        // Defining Plane Mode blocks the pose-annotation buttons, and the two
        // above are recomputed on EVERY overlay draw — so the lock is re-asserted
        // here rather than only at `enterPlaneMode`, where it would survive until
        // the first mouse move. A no-op when the mode is off.
        applyPlaneModeToolbarLock();
        // Nothing announces a session change (each load path and the session
        // switch assign `state.session` themselves), and every one of them ends in
        // a draw — so the per-session Animals field catches up here. O(1) when the
        // session and its count are the ones already shown.
        syncAnimalCountField();
        syncTailMarkField();
    }

    var editGroupTarget = interactionManager ? interactionManager.editGroupTarget : null;

    // Frames other than `frameIdx` that this call draws (per-view playback
    // frames), each needing the same lazy reprojection fill — done once each.
    var filledFrames = null;

    // Views not on screen (another camera is solo'd, or the pane was closed)
    // have detached overlay canvases: skip them. Docking one again creates a
    // new canvas and redraws (`refreshPaneInteractions`), so nothing stale is
    // ever shown. With NO view docked, draw them all — the same fallback as
    // `VideoController._shownViews`.
    const anyDocked = state.views.some(isViewDocked);

    for (const view of state.views) {
        if (!view.overlayCtx || !view.overlayCanvas) continue;
        if (anyDocked && !isViewDocked(view)) continue;
        if (onlyViews && onlyViews.indexOf(view) < 0) continue;

        // This view's frame: during playback, the frame ITS canvas shows
        // (`viewFrames`); otherwise — or if that frame isn't hydrated in a lazy
        // project — the shared `frameIdx`.
        var vFrameGroup = frameGroup, vGroups = instanceGroups, vSelected = selectedInstanceGroup;
        var vFrame = viewFrames ? viewFrames[view.name] : undefined;
        var vIdx = frameIdx;
        if (vFrame != null && vFrame !== frameIdx &&
            !(state.session.lazyLoader && !state.session.frameGroups.has(vFrame))) {
            vIdx = vFrame;
            vFrameGroup = state.session.getFrameGroup(vFrame);
            vGroups = getInstanceGroupsForFrame(vFrame);
            if (!filledFrames) filledFrames = new Set();
            if (!filledFrames.has(vFrame)) { filledFrames.add(vFrame); fillLazyReprojections(vFrame, vGroups); }
            // Highlight the selection only where it exists on this view's frame.
            if (vSelected && (!vGroups || vGroups.indexOf(vSelected) < 0)) vSelected = null;
        }

        // The video box's LAYOUT size — deliberately NOT getBoundingClientRect(),
        // which reports the rotated element's axis-aligned bounding box and so
        // would shrink every label whenever Video Rotation is non-zero. Read off
        // the VIDEO canvas: the overlay canvas may be a window onto part of the
        // box (`ui/overlay-window.js`), and the two share the box otherwise.
        var box = videoBoxSize(view);
        var cssW = box.w, cssH = box.h;

        // Resize the overlay backing store for sharp rendering under zoom.
        //
        // The wrapper's CSS transform magnifies this canvas by `zs`, so what
        // governs sharpness is backing pixels per SCREEN pixel. Supersampling by
        // the full `zs` held that constant — but it grew the canvas as zs^2 while
        // the cell still shows only a cell-sized WINDOW onto it, so at zs=10 on a
        // 1280x1024 view it allocated 12800x10240 (524 MB) to display ~283x226
        // (luc3d #200). Off a GPU-accelerated 2D canvas that is enough to drop a
        // node drag from 120 to 74 fps, which is what the issue reports.
        //
        // So bound the supersample by what the display can actually resolve,
        // never below the video's own resolution. `ss === zs` whenever the cell
        // is wide enough to need it, so an unzoomed view is byte-for-byte what it
        // was before this change.
        //
        // OVERLAY_QUALITY is backing pixels per screen pixel, and the floor of 2
        // is not cosmetic: nodes and edges are vector shapes whose smoothness
        // comes from this ratio. A cell showing a 1280px video in 283px was
        // supersampling 4.5x for free (it is downscaling), so dropping straight
        // to 1:1 on a non-retina display made circles visibly chunkier the moment
        // you zoomed. 2x holds normal anti-aliasing on every display.
        var OVERLAY_QUALITY = Math.max(2, window.devicePixelRatio || 1);
        var zs = view.zoom ? view.zoom.scale : 1;
        // The zoom this overlay is drawn for (`noteOverlayZoomChange`).
        view._overlayDrawnZoom = zs;
        var ss = zs;
        if (cssW > 0) {
            // QUANTIZED to 1/4 steps, and that is not a detail. `ss` depends on
            // `cssW`, which the old `ss = zs` did not — so without this a pane
            // SASH DRAG (cssW changing by a pixel per frame) reallocates the
            // whole backing store on every redraw, which the old code never did
            // at any zoom. Measured at zoom 8 with canvas acceleration off: 59
            // reallocations over a 60-step drag, 3.49 ms per redraw against 0.32
            // unzoomed. Rounded UP so quantizing can never drop quality below
            // what OVERLAY_QUALITY asks for.
            var want = (OVERLAY_QUALITY * cssW * zs) / view.videoWidth;
            ss = Math.min(zs, Math.max(1, Math.ceil(want * 4) / 4));
        }

        // Only the VISIBLE part of a zoomed-in box is allocated and drawn. The
        // bound above holds backing px per screen px; it still sized a canvas
        // covering the WHOLE zoomed video, which grows as zoom², while the cell
        // shows a cell-sized window onto it: at zoom 10 in a solo pane of a
        // 1920x1200 camera, 13920x8700 (~480 MB), cleared and redrawn on every
        // mouse move of a node drag (1.4 fps against 47 unzoomed). So the
        // canvas element is placed over the visible part of the box plus a pan
        // margin, and drawing stays in the coordinates of the full virtual
        // canvas (`targetW` x `targetH`) through a context transform. Whenever the whole
        // box is on screen — every unzoomed view — the plan is the full canvas,
        // as before. See `ui/overlay-window.js`.
        //
        // The plan also clamps `ss` to Chrome's canvas limits, applied to the
        // canvas actually allocated. Past them the allocation reports the size
        // you asked for and every draw silently no-ops, so the whole annotation
        // overlay goes blank with no error — the old `ss = zs` reached that at
        // 2048x1536 video and zoom 10 (20480x15360).
        var visible = (zs > 1 && videoController && typeof videoController.visibleBoxRect === 'function')
            ? videoController.visibleBoxRect(view) : null;
        var plan = planOverlayWindow({
            videoW: view.videoWidth, videoH: view.videoHeight,
            boxW: cssW, boxH: cssH, ss: ss, visible: visible,
            maxDim: MAX_OVERLAY_DIM, maxArea: MAX_OVERLAY_AREA,
        });
        ss = plan.ss;
        var targetW = plan.fullW;
        var targetH = plan.fullH;
        applyOverlayPlan(view, plan);

        // Node radii and line widths are expressed in BACKING pixels and drawn
        // unscaled, which is what held them at a constant on-screen size while
        // the backing store tracked `zs` exactly. Now that it does not, they have
        // to be scaled by the ratio actually used or they grow with zoom.
        // Labels need no such term: `labelDisplayScale` below is derived from the
        // real `targetW`, so it self-corrects.
        var overlaySizeScale = zs > 0 ? ss / zs : 1;

        // Backing pixels per CSS pixel, for labels (the one screen-relative
        // size). The zoom factor must stay in the denominator: dropping it would
        // make labels grow with zoom instead of holding a fixed point size.
        var displayW = cssW * zs;
        var labelDisplayScale = displayW > 0 ? targetW / displayW : 1;

        // Labels cancel the view's rotation so they read horizontally (issue
        // #162). Quantized to whole degrees: the Shift+R+Arrow chord advances
        // `view.rotation` by a FRACTIONAL amount every animation frame, and the
        // redraw that keeps labels upright is triggered off this same rounded
        // value changing (ui/ui-wiring.js), so drawing the rounded angle is
        // what makes the two agree. The residual is under half a degree.
        var labelRotation = Math.round(view.rotation || 0);

        // Convert FrameGroup instances to the format expected by drawFrameOverlays
        let overlayFrameGroup = null;
        if (vFrameGroup) {
            overlayFrameGroup = {
                frameIdx: vFrameGroup.frameIdx,
                instances: {}
            };
            for (const [camName, instances] of vFrameGroup.instances) {
                overlayFrameGroup.instances[camName] = instances;
            }
        }

        // Get unlinked instances for this view, filtered by type visibility
        var viewUnlinked = [];
        if (vFrameGroup && (vis.showUser || vis.showPredicted)) {
            var allUnlinked = vFrameGroup.getUnlinkedInstances(view.name) || [];
            for (var _ui = 0; _ui < allUnlinked.length; _ui++) {
                var _ulType = allUnlinked[_ui].instance.type || 'user';
                if (_ulType === 'predicted' && vis.showPredicted) viewUnlinked.push(allUnlinked[_ui]);
                else if (_ulType !== 'predicted' && vis.showUser) viewUnlinked.push(allUnlinked[_ui]);
            }
        }

        // A windowed canvas is drawn through a transform from the full virtual
        // canvas; the context is put back to identity after the planes, so
        // anything else clearing it (`loading/video.js`) clears the real canvas.
        var octx = view.overlayCtx;
        octx.save();
        if (plan.windowed) octx.setTransform(plan.ax, 0, 0, plan.ay, plan.ex, plan.ey);
        // Where each node name was painted on this view's frame, so the hit
        // tests can grab a node by its name (`ui/node-label-hits.js`).
        var labelHits = [];
        view.nodeLabelHits = { frameIdx: vIdx, entries: labelHits };
        drawFrameOverlays(octx, view.name, overlayFrameGroup, vGroups, state.session, {
            labelHits: labelHits,
            colorByIdentity: state.colorByIdentity,
            trailLength: state.trailLength,
            trailShade: state.trailShade,
            // NOT vis.showLegend: the live legend is pane chrome now
            // (`syncViewLegends`, below), because anything painted on this
            // canvas rotates with the view. `drawFrameOverlays` keeps the
            // option for the overlay-video export, which has no DOM to use.
            showLegend: false,
            showUser: vis.showUser,
            showPredicted: vis.showPredicted,
            showReprojected: vis.showReprojected,
            reprojNodeColor: vis.reprojNodeColor,
            showErrors: vis.showErrors,
            showSymmetryEdges: vis.showSymmetryEdges,
            symmetryEdgeWeight: vis.symmetryEdgeWeight,
            userOpts: vis.userOpts,
            predictedOpts: vis.predictedOpts,
            reprojOpts: vis.reprojOpts,
            videoWidth: view.videoWidth,
            videoHeight: view.videoHeight,
            // The FULL virtual canvas, not the (possibly windowed) element.
            canvasWidth: targetW,
            canvasHeight: targetH,
            labelDisplayScale: labelDisplayScale,
            labelRotation: labelRotation,
            // Backing store no longer tracks `zs` exactly (luc3d #200); 1 at
            // zoom 1, so an unzoomed view draws exactly as it did.
            overlaySizeScale: overlaySizeScale,
            selectedInstanceGroup: vSelected,
            selectedReprojected: interactionManager ? interactionManager.selectedReprojected : false,
            hoveredNode: hoveredNode,
            dragInfo: dragInfo,
            unlinkedInstances: viewUnlinked,
            showUnlinkedBadge: vis.showUnlinkedBadge,
            assignmentSelectedIds: assignmentSelectedIds,
            assignmentMode: assignmentMode,
            selectedUnlinkedId: selectedUnlinked ? selectedUnlinked.id : null,
            editGroupTarget: editGroupTarget,
            trackingExcluded: !isCameraTracked(view.name),
        });

        // Visibility ▸ Animal Outlines: drawn BEHIND the skeletons just drawn
        // (`destination-over`), at the frame this view shows. A no-op when off.
        drawAnimalOutlines(view, vIdx, vFrameGroup, vGroups, { overlaySizeScale: overlaySizeScale });

        // Annotated planes (View ▸ Define Planes). Frame-independent, so they
        // are drawn on every frame regardless of the current FrameGroup.
        drawPlaneOverlays(view);

        // QC location indicator: draw an orange box around the flagged instance and
        // arrows pointing at flagged nodes for THIS view/frame (set on QC row click).
        drawQCHighlight(view.overlayCtx, view.name, view, frameIdx);
        octx.restore();
    }

    if (onlyViews) return;

    // The legend lives in the pane, outside the rotating `.canvas-wrapper`, so
    // it stays upright and anchored to the VIEW rather than to the video box.
    // Driven from here so it follows exactly the triggers the overlays do — the
    // Display Legend checkbox handler already ends in a redraw.
    syncViewLegends(vis.showLegend, {
        showDetected: vis.showUser || vis.showPredicted,
        showReprojected: vis.showReprojected,
        showErrors: vis.showErrors,
    });

    // Update info panel with current frame stats + the timeline playhead.
    // During playback these are THROTTLED to ~10 Hz: `updateFrameInfo` rebuilds
    // info-panel DOM and re-aggregates reprojection errors per frame — a human
    // can't read it at playback speed, and doing it every frame is a major
    // per-frame cost that caps buffered playback fps. (`timeline.setCurrentFrame`
    // only moves the playhead element now, ui/timeline.js, so it is cheap; it
    // shares the throttle because it always has.)
    // The skeleton overlays + video above still update every frame, so tracking
    // stays smooth and frame-accurate; only these two auxiliary updates coalesce.
    // When paused (seek/step) they always run so the panel/playhead are exact.
    var _auxNow = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (!state.isPlaying || (_auxNow - _lastAuxUpdate) >= AUX_UPDATE_MS) {
        _lastAuxUpdate = _auxNow;
        updateFrameInfo(frameIdx, instanceGroups);
        if (timeline) timeline.setCurrentFrame(frameIdx, state.isPlaying ? { playback: true } : undefined);
    }
}

// ============================================
// QC location indicator (orange box + node arrows)
// ============================================
//
// `state.qcHighlight` (set by ui/qc-panel.js on a flagged-row click) is:
//   { frameIdx, boxes:[{view,minx,miny,maxx,maxy}], nodes:[{view,x,y}] }
// Coordinates are in VIDEO pixels; we map them to the overlay canvas with the same
// transform the skeleton overlays use, so the box/arrows land exactly on the pose.
function drawQCHighlight(ctx, viewName, view, frameIdx) {
    const hl = state.qcHighlight;
    if (!ctx || !hl || hl.frameIdx !== frameIdx) return;
    const tf = makeVideoToCanvasTransform(view.videoWidth, view.videoHeight,
        view.overlayCanvas.width, view.overlayCanvas.height);
    const ORANGE = '#ff8c00';
    ctx.save();
    ctx.lineWidth = 3;
    ctx.strokeStyle = ORANGE;
    ctx.fillStyle = ORANGE;
    // Boxes around flagged instances.
    (hl.boxes || []).forEach(function (b) {
        if (b.view !== viewName) return;
        const p0 = tf(b.minx, b.miny), p1 = tf(b.maxx, b.maxy);
        const pad = 8;
        const x = Math.min(p0.x, p1.x) - pad, y = Math.min(p0.y, p1.y) - pad;
        const w = Math.abs(p1.x - p0.x) + pad * 2, h = Math.abs(p1.y - p0.y) + pad * 2;
        ctx.setLineDash([8, 4]);
        ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);
    });
    // Arrows pointing at flagged nodes (from up-left into the node).
    (hl.nodes || []).forEach(function (nd) {
        if (nd.view !== viewName) return;
        const p = tf(nd.x, nd.y);
        const len = 26, tip = 7;               // arrow shaft length + arrowhead size
        const ax = p.x - len, ay = p.y - len;  // tail up-and-left of the node
        // Shaft.
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(p.x - tip, p.y - tip); ctx.stroke();
        // Arrowhead.
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - tip * 2, p.y - tip);
        ctx.lineTo(p.x - tip, p.y - tip * 2);
        ctx.closePath();
        ctx.fill();
        // Ring on the node.
        ctx.beginPath(); ctx.arc(p.x, p.y, 9, 0, Math.PI * 2); ctx.stroke();
    });
    ctx.restore();
}

// ============================================
// Frame counters (status bar)
// ============================================

// Whole-project baselines for the counters (see ui/frame-counters.js), one per
// session: `{ loader, tri, cams: Map<camera, half>, lastFrame }`. A WeakMap so
// a closed project's baseline — and the session and store it was read from — is
// never kept alive by the status bar.
var _counterBaselines = new WeakMap();
// Rebuild this long after the last redraw that asked for one: coalesces a drag
// or a burst of edits into one rebuild, and lands well before anyone reads the
// counter after a bulk operation.
var COUNTER_REBUILD_DELAY_MS = 250;
// Frames per rebuild slice (a few ms each on a real project), so a rebuild never
// holds the page for the ~100 ms a 108,000-frame x 8-camera one takes in total.
var COUNTER_REBUILD_STEP = 8192;
// `pending`: asked for and not yet installed — survives a rebuild abandoned to
// playback, so the next paused update finishes the job.
var _counterRebuild = { timer: 0, running: false, again: false, pending: false };

function counterCamera() {
    var cam = interactionManager ? interactionManager.lastInteractedView : null;
    if (!cam && state.views.length > 0) cam = state.views[0].name;
    return cam || null;
}

/**
 * Give `baseline` a camera half for `cam` if it has none — synchronously, since
 * without it a lazy count would be the resident window, the very number this
 * replaces, and an eager one a walk of every frame on every step. Once per view
 * per session, or after a rebuild dropped it. Not for a lazy loader that cannot
 * enumerate rows: it has no camera half to build.
 */
function ensureCameraHalf(session, baseline, cam) {
    if (!cam || baseline.cams.has(cam)) return;
    var loader = session.lazyLoader;
    if (loader && typeof loader.forEachInstanceRow !== 'function') return;
    var half = computeLazyCameraBaseline(session, cam);
    if (half) baseline.cams.set(cam, half);
}

function renderFrameCounters(session, activeCam, baseline) {
    var c = countFrameCounters(session, activeCam, baseline);
    var labeledEl = document.getElementById('statusLabeledFrames');
    var triangulatedEl = document.getElementById('statusTriangulatedFrames');
    var instancesEl = document.getElementById('statusInstances');
    if (labeledEl) labeledEl.textContent = 'Labeled Frames: ' + c.labeled.toLocaleString('en-US');
    if (instancesEl) instancesEl.textContent = 'Instances: ' + c.instances.toLocaleString('en-US');
    if (triangulatedEl) triangulatedEl.textContent = 'Triangulated: ' + c.triangulated.toLocaleString('en-US');
}

function requestCounterRebuild() {
    _counterRebuild.pending = true;
    if (_counterRebuild.running) { _counterRebuild.again = true; return; }
    if (_counterRebuild.timer) clearTimeout(_counterRebuild.timer);
    _counterRebuild.timer = setTimeout(runCounterRebuild, COUNTER_REBUILD_DELAY_MS);
}

function runCounterRebuild() {
    _counterRebuild.timer = 0;
    var session = state.session;
    // Playback skips the counters (`updateStatusBarForFrame`); the redraw that
    // stops it sees `pending` and asks again.
    if (!session || state.isPlaying) return;
    var cam = counterCamera();
    var builder = createFrameCounterBaselineBuilder(session, cam);
    _counterRebuild.running = true;
    _counterRebuild.again = false;
    var slice = function () {
        if (state.session !== session || state.isPlaying) {
            _counterRebuild.timer = 0;
            _counterRebuild.running = false;   // abandoned; `pending` stays set
            return;
        }
        if (!builder.step(COUNTER_REBUILD_STEP)) {
            _counterRebuild.timer = setTimeout(slice, 0);
            return;
        }
        _counterRebuild.timer = 0;
        _counterRebuild.running = false;
        _counterRebuild.pending = false;
        var prev = _counterBaselines.get(session);
        var next = builder.result;
        next.loader = session.lazyLoader;
        if (prev && prev.loader === next.loader && next.eager) {
            // Eager: the other views' halves are DROPPED, each rebuilt (one
            // walk, ~10 ms on 36,000 frames x 17 cameras) when its view is next
            // active. A rebuild follows an edit or a bulk change, and on an
            // eager project nothing cheap can tell which: every frame is
            // resident, so `nonResidentCameraCounts` says nothing.
            next.lastFrame = prev.lastFrame;
        } else if (prev && prev.loader === next.loader) {
            next.lastFrame = prev.lastFrame;
            // The other views' halves can only be behind on frames that changed
            // while NOT resident — a bulk operation. If this view's own
            // non-resident part moved, one happened: drop them, so each is
            // rebuilt exactly when its view is next active instead of showing a
            // pre-operation count until then. An edit to the current frame
            // moves only resident frames, so annotating keeps view switches free.
            var oldHalf = prev.cams.get(cam), newHalf = next.cams.get(cam);
            var bulkChange = false;
            if (oldHalf && newHalf) {
                var a = nonResidentCameraCounts(session, oldHalf);
                var b = nonResidentCameraCounts(session, newHalf);
                bulkChange = a.labeled !== b.labeled || a.instances !== b.instances;
            }
            if (!bulkChange) {
                prev.cams.forEach(function (half, c) { if (!next.cams.has(c)) next.cams.set(c, half); });
            }
        }
        _counterBaselines.set(session, next);
        var shownCam = counterCamera();   // the view may have changed mid-build
        ensureCameraHalf(session, next, shownCam);
        refreshCountedFrame(session, next, state.currentFrame);   // an edit made mid-build
        renderFrameCounters(session, shownCam, next);
        if (_counterRebuild.again) requestCounterRebuild();
    };
    slice();
}

/**
 * Status-bar counters: Labeled Frames and Instances for the active camera, and
 * Triangulated, all over the WHOLE project.
 *
 * On a lazy project most frames are not resident, so the count is the live
 * count of the resident frames plus a cached whole-project baseline for the
 * rest (`countFrameCounters`) — O(resident frames) per call, like the
 * resident-only count it replaced. On an eager project every frame is resident,
 * so that would be a walk of the whole project per step (~10 ms at 36,000
 * frames x 17 cameras); there the count is the baseline alone, kept exact by
 * re-counting the drawn frame into it each call (`refreshCountedFrame`) — O(1).
 * Building the baseline is a walk of every frame's groups (~100 ms on a
 * 108,000-frame x 8-camera project), so:
 *
 * - It is built SYNCHRONOUSLY only when there is none: the first update of a
 *   session (or after its lazy loader changes), and the first time a view
 *   becomes active (its camera half).
 * - Otherwise it is REBUILT in the background, in slices, shortly after a
 *   redraw of the SAME frame as the previous update. Every operation that
 *   changes data redraws the current frame — an edit, Track All, Triangulate
 *   All, a session-wide delete — so the counts follow all of them without each
 *   having to invalidate anything (Track All does not even mark the project
 *   dirty). A redraw on a NEW frame is navigation, which changes no data:
 *   stepping and scrubbing cost no whole-project work at all.
 * - An edit to the current frame needs no rebuild to show: the current frame is
 *   resident, and resident frames are always counted live (on an eager
 *   project, re-counted into the baseline).
 */
export function updateFrameCounters() {
    var session = state.session;
    if (!session) return;

    var activeCam = counterCamera();
    var cameraEl = document.getElementById('statusCamera');
    if (cameraEl) cameraEl.textContent = 'Camera: ' + (activeCam || '-');

    var baseline = _counterBaselines.get(session);
    var fresh = false;
    if (!baseline || baseline.loader !== session.lazyLoader) {
        baseline = computeFrameCounterBaseline(session, activeCam);
        baseline.loader = session.lazyLoader;
        _counterBaselines.set(session, baseline);
        fresh = true;
    } else {
        ensureCameraHalf(session, baseline, activeCam);
    }
    // Eager: re-count the drawn frame into the baseline (O(1); a no-op on a
    // lazy project, whose resident frames are counted live).
    refreshCountedFrame(session, baseline, state.currentFrame);
    renderFrameCounters(session, activeCam, baseline);

    var sameFrame = baseline.lastFrame === state.currentFrame;
    baseline.lastFrame = state.currentFrame;
    if (!fresh && (sameFrame || _counterRebuild.pending)) requestCounterRebuild();
}
