// ui/ui-wiring.js — Pass 3e-1 extraction
//
// Hosts the main UI wiring layer: menu setup, top-level UI setup
// (transport controls, keyboard handlers, visibility tab), UI update
// helpers (seekbar, playback state, info-panel/3D/timeline toggles,
// fitTimelineToData), grid/single view-mode switching, and the
// playback-rate helper. Extracted from app.js per the consolidated
// Pass 3 plan, Module 9.

import { triangulateAllRoute } from '../pose/triangulate-all-core.js?v=43e1c317bcd9';
import { state, videoController, interactionManager, viewport3d, timeline, paneManager,
         setVideoController, setInteractionManager, setViewport3D, setTimeline, VIEW_NAMES,
         getActiveSession, hasRealVideo, setInstanceClipboard, getInstanceClipboard } from './app-state.js?v=43e1c317bcd9';
// Block 1 (Prompt 4): the timeline collapse/fit/sync helpers and the
// Ctrl/Cmd+J keyboard shortcut installer live in `timeline-controller.js`.
// Import them explicitly so the local call sites in this file (menu
// items, toolbar button) resolve to the new implementation.
import {
    toggleTimeline,
    collapseTimeline,
    fitTimelineToData,
    syncTimelineToggleButton,
    installTimelineShortcuts,
    getCachedTimelineHeight,
    setCachedTimelineHeight,
} from './timeline-controller.js?v=43e1c317bcd9';
import { Skeleton, Camera, Instance, InstanceGroup, FrameGroup, UnlinkedInstance, Identity, Session,
         someValidPoint3d } from '../pose/pose-data.js?v=43e1c317bcd9';
import { ensureLazyFrameData, batchLoadLazyFrames, getInstanceGroupsForFrame, evictLazyFrames,
         loadAllLazyFrames, updateTimelineForFrame, triangulateAndReproject,
         resolveTriangulationMethod, frameHasGroupedUserInstances } from '../pose/triangulation.js?v=43e1c317bcd9';
import { LAZY_PLAYBACK_AHEAD } from '../pose/lazy-residency.js?v=43e1c317bcd9';
import { drawAllOverlays, getVisibilitySettings, updateFrameCounters, setReprojErrorVisible } from './rendering.js?v=43e1c317bcd9';
import { updateInfoPanel, updateFrameInfo, updateTriangulationBadge,
         populateVideosTable, populateCamerasTable, populateSkeletonTable,
         setupSkeletonEditing, exportSkeletonJSON,
         ensureSession, populateSessionAssignTable, populateUnassignedVideos,
         populateTimelineVisibility } from './info-panel.js?v=43e1c317bcd9';
import { consumeInfoPanelStale, collapseViewport3D, isViewport3DVisible } from './panel-visibility.js?v=43e1c317bcd9';
import { alignToCageEnabled, setAlignToCage, activeViewFrame } from './view-frame-3d.js?v=43e1c317bcd9';
import { originState } from './plane-state.js?v=43e1c317bcd9';
// Block 2 (Prompt 4): rename migration for the per-session hidden-track
// / hidden-identity Sets when the user renames an entity.
import { renameHiddenTrack, renameHiddenIdentity } from './timeline-visibility.js?v=43e1c317bcd9';
// View ▸ Define Planes — "Defining Plane Mode".
import { togglePlaneMode, syncPlanes3D } from './plane-definition.js?v=43e1c317bcd9';
// The Visibility panel's `Planes` section — the four ids, named from the one
// module that reads them so this file cannot drift from it.
import { PLANE_VIS_IDS } from './plane-visibility.js?v=43e1c317bcd9';
import { newProject, markDirty, clearDirty, quickSave, saveAs, saveCompactCopy, saveProjectSlp, saveProject,
         handleLoadProject, showLoading, hideLoading, setStatus } from '../import-export/save-load.js?v=43e1c317bcd9';
import { handleLoadSlpFile, handleAddSlp, handleLoadPoints3dH5 } from '../import-export/slp-import.js?v=43e1c317bcd9';
import { isNewerSlpFormatError } from '../loading/slp-format-check.js?v=43e1c317bcd9';
import { pickFiles, parseCalibrationJSON, exportCalibrationTOML, downloadTOML, parseSlpH5 } from '../import-export/file-io.js?v=43e1c317bcd9';
import { handleLoadCalibration, handleLoadVideos, handleLoadMultiSession,
         loadSingleSessionFromCache, handleEmptySession, showSessionModeModal, autoAssignVideosToCameras } from '../loading/session-loader.js?v=43e1c317bcd9';
import { OnDemandVideoDecoder, VideoController } from '../loading/video.js?v=43e1c317bcd9';
import { loadDemoProject } from '../loading/demo-project.js?v=43e1c317bcd9';

// Pass 3i-1: tracker functions moved out of app.js.
import { trackCurrentFrame, trackAll, findMatchForSelected } from '../pose/tracker.js?v=43e1c317bcd9';
// The toolbar's Animals field, beside Track Frame / Track All.
import { wireAnimalCountField } from './animal-count-field.js?v=43e1c317bcd9';
import { wireTailMarkField } from './tail-mark-field.js?v=43e1c317bcd9';
import { wireReprojThresholdField } from './reproj-threshold-field.js?v=43e1c317bcd9';
import { wireSkeletonCheckField } from './skeleton-check-field.js?v=43e1c317bcd9';
import { wireToolbarMenuKeys, keyboardFocus, returnFocusTo } from './toolbar-menu-keys.js?v=43e1c317bcd9';
// Track Frame Range (#212): the Track Frame split button's dropdown entry.
import { showTrackRangeModal } from './track-range-modal.js?v=43e1c317bcd9';
import { showAlignViewsModal } from './view-align-modal.js?v=43e1c317bcd9';
// The deployed release beside the menu bar's Settings button.
import { showVersionLabel } from './version-label.js?v=43e1c317bcd9';
import { onColorByChange, setColorByIdentity } from './color-by.js?v=43e1c317bcd9';
import { TRAIL_PRESETS, MAX_TRAIL_FRAMES, trailPresetFor, trailLabel, trailFrames, trailRate,
         formatTrailSeconds, trailSecondsForFrames, parseTrailSeconds, parseTrailFrames,
         setTrailSeconds, onTrailSecondsChange } from './trail-presets.js?v=43e1c317bcd9';
import { TRAIL_SHADES, TRACK_COLORS, trailShadeFor, trailColor, symmetryEdgesFor } from './overlays.js?v=43e1c317bcd9';
import { installSeekbarTooltip } from './seekbar-tooltip.js?v=43e1c317bcd9';
import { installSeekbarPreview } from './seekbar-preview.js?v=43e1c317bcd9';
import { showReadoutFrame, refreshReadoutTotals } from './frame-readout.js?v=43e1c317bcd9';
import { installSeekbarMarkers, seekbarMarkerAt, describeSwitchMarker, setSeekbarMarkerFrames } from './seekbar-markers.js?v=43e1c317bcd9';
import { installSeekbarTicks, refreshSeekbarTicks } from './seekbar-ticks.js?v=43e1c317bcd9';
// Pass 3i-2: triangulation orchestration moved out of app.js.
import { triangulateCurrentFrame, triangulateAllFrames } from '../pose/triangulation.js?v=43e1c317bcd9';
// User settings: default triangulation method + editable keyboard bindings.
import { getDefaultTriangulationMethod, setDefaultTriangulationMethod, onDefaultTriangulationMethodChange, setHandler,
         dispatchEvent, matchesBinding, getActions, formatBinding, getSmoothingParams, setSmoothingParams,
         onSmoothingParamsChange } from './settings.js?v=43e1c317bcd9';
// luc3d #134: post-triangulation temporal smoothing of the 3D tracks.
import { smoothSessionAsync, smoothFrame, unsmoothSession, resolveSmoothingParams, hasSmoothed3d,
    removeSmoothing, restoreSmoothing, describeSmoothingConfig, SMOOTH_METHOD_ADAPTIVE } from '../pose/temporal-smoothing.js?v=43e1c317bcd9';
import { syncSmoothingButton, noteSmoothingScope } from './smoothing-button.js?v=43e1c317bcd9';
import { smoothingRunOf } from '../import-export/smoothing-metadata.js?v=43e1c317bcd9';
import { showLoadingProgress, createProgressPacer, yieldToPaint } from './loading-overlay.js?v=43e1c317bcd9';
import { shouldIgnoreShortcut, installFocusRelease } from './keyboard-target.js?v=43e1c317bcd9';
import { showSettingsModal } from './settings-modal.js?v=43e1c317bcd9';
// Pass 3i-3: addNewInstanceSmart and update3DViewport moved to pose/initialization.js.
import { addNewInstanceSmart, update3DViewport, navigateToFrame } from '../pose/initialization.js?v=43e1c317bcd9';
import { runIdSwitchChecks, setIdSwitchNavigator, setIdSwitchRefresher, updateIdSwitchProgress } from './id-switch-modal.js?v=43e1c317bcd9';
import { openModelCheckFile, setModelCheckNavigator, stepModelCheck, updateModelCheckFrame, refreshModelCheckPanel } from './model-check-panel.js?v=43e1c317bcd9';
import { setTrackSummaryNavigator } from './track-summary-modal.js?v=43e1c317bcd9';
// Pass 3f / 3i-4: identity-assignment workflow symbols moved out of app.js.
// (`swapTracks` joined this module in 3i-4; `seekToLabeledFrame` is now in-module.)
import {
    assignTrackToSelected, assignIdentityToSelected, propagateIdentityForward, swapAssignTrack,
    startEditGroup, finishEditGroup,
    startManualAssignment,
    purgeTriangulationDataForGroup,
    swapTracks,
} from './identity-assignment.js?v=43e1c317bcd9';
// Custom Instance Delete: DOM-free matching/cascade/durability logic. Imports no
// project modules itself, which is why it can also be unit tested in isolation.
import { collectDeletionTargets, executeDeletion, deleteTargetsFromStore, groupMemberTargets } from './custom-delete-ops.js?v=43e1c317bcd9';
// Pass 3g: export-modals workflow symbols moved out of app.js.
import {
    exportLabels, exportPoints3dH5, exportReprojH5,
    showSlpExportModal, showSlpExportAllModal, showSlpExportByCamModal,
    showSlpExportPerSessionModal,
    showTriangulateMultiFrameModal,
    showGroupByTrackModal, groupByIdentityAndTriangulateAll, showExport3DVideoModal,
} from './export-modals.js?v=43e1c317bcd9';
import { showOverlayExportModal } from './overlay-export-modal.js?v=43e1c317bcd9';
// Pass 3h: sessions-panes workflow symbols moved out of app.js.
import {
    panelRenderers, multiSelectViews, activatePanelForView, scrollViewStripTo,
    refreshPaneInteractions, clearMultiSelect, clampRotation, syncRotationUI,
    populateViewStrip, populateSessionsPanel, populateSessionStrip,
    showMoveVideoModal, removeSession, switchSession,
} from './sessions-panes.js?v=43e1c317bcd9';
import {
    nameExists, countNulledByCamera, deleteTrackAt, deleteIdentityAt,
} from './track-identity-ops.js?v=43e1c317bcd9';
import { setSessionRotation } from './video-filters.js?v=43e1c317bcd9';
import { stepSuggestionNav, selectSuggestionOnScreen } from './suggestions-panel.js?v=43e1c317bcd9';
import { stepToSuggestedFrame } from './suggested-frame-nav.js?v=43e1c317bcd9';
import { refreshOutlinePanel, flagOutlineUnderPointer } from './outline-flags-panel.js?v=43e1c317bcd9';
import { toggleOutlineBrush } from './outline-brush.js?v=43e1c317bcd9';
import { hideDragMagnifiers } from './drag-magnifier.js?v=43e1c317bcd9';

/**
 * The handle File ▸ Save may write back to for a file opened with
 * `showOpenFilePicker`: an `.slp` only (Save writes `.slp` bytes, so never over
 * a `.json` or an analysis `.h5`), else null.
 */
function saveTargetHandle(handle, file) {
    return file && /\.slp$/i.test(file.name) ? handle : null;
}

// ============================================
// Rename Track / Identity modal
// ============================================

/**
 * Modal for renaming a track or an identity. The same layout serves both;
 * `kind` selects the data source, the title, and the apply binding. Shows a
 * scrollable single-select list (selection highlighted in yellow), a
 * "New name for …" text entry below it, and Cancel / Apply buttons. Esc closes
 * the modal; Enter applies (per the app-wide modal convention, CLAUDE.md).
 *
 * @param {'track'|'identity'} kind
 */
function showRenameModal(kind) {
    if (!state.session) { setStatus('No session', 'warning'); return; }
    var isTrack = kind === 'track';
    var items = isTrack
        ? state.session.tracks.map(function (name, i) { return { idx: i, name: name }; })
        : state.session.identities.map(function (id, i) { return { idx: i, name: id.name }; });
    if (items.length === 0) {
        setStatus(isTrack ? 'No tracks' : 'No identities', 'warning');
        return;
    }

    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';
    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal';
    modal.innerHTML =
        '<h3>' + (isTrack ? 'Rename Track' : 'Rename Identity') + '</h3>' +
        '<div class="rename-list" id="renameList"></div>' +
        '<label class="rename-name-label" id="renameNameLabel" style="display:none;"></label>' +
        '<input type="text" class="rename-name-input" id="renameNameInput" placeholder="New name" disabled>' +
        '<div class="modal-actions">' +
        '<button id="renameCancel">Cancel</button>' +
        '<button class="primary" id="renameApply" disabled>Apply</button>' +
        '</div>';
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    var listEl = modal.querySelector('#renameList');
    var nameLabel = modal.querySelector('#renameNameLabel');
    var nameInput = modal.querySelector('#renameNameInput');
    var applyBtn = modal.querySelector('#renameApply');
    var selectedIdx = null;

    function currentName(idx) {
        return isTrack ? state.session.tracks[idx] : state.session.identities[idx].name;
    }

    function selectItem(idx) {
        selectedIdx = idx;
        var rows = listEl.querySelectorAll('.rename-list-item');
        rows.forEach(function (el) {
            el.classList.toggle('selected', parseInt(el.getAttribute('data-idx')) === idx);
        });
        var name = currentName(idx);
        nameLabel.textContent = 'New name for "' + name + '"';
        nameLabel.style.display = '';
        nameInput.disabled = false;
        nameInput.value = name;
        applyBtn.disabled = false;
        nameInput.focus();
        nameInput.select();
    }

    // Build the list with textContent (names are user-provided — no innerHTML).
    items.forEach(function (it) {
        var row = document.createElement('div');
        row.className = 'rename-list-item';
        row.setAttribute('data-idx', it.idx);
        row.textContent = it.name;
        row.addEventListener('click', function () { selectItem(it.idx); });
        listEl.appendChild(row);
    });

    function close() {
        document.removeEventListener('keydown', onKey);
        overlay.remove();
    }

    function apply() {
        if (selectedIdx == null) return;
        var newName = nameInput.value.trim();
        if (!newName) { setStatus('Enter a name', 'warning'); return; }
        if (isTrack) {
            var oldName = state.session.tracks[selectedIdx];
            if (newName === oldName) { close(); return; }
            if (nameExists(state.session, 'track', newName)) {
                setStatus('Track "' + newName + '" already exists', 'warning'); return;
            }
            state.session.tracks[selectedIdx] = newName;
            renameHiddenTrack(state.session, oldName, newName);
            setStatus('Renamed track to: ' + newName, 'success');
        } else {
            var idObj = state.session.identities[selectedIdx];
            var oldIdName = idObj.name;
            if (newName === oldIdName) { close(); return; }
            idObj.name = newName;
            renameHiddenIdentity(state.session, oldIdName, newName);
            setStatus('Renamed identity to: ' + newName, 'success');
        }
        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        if (timeline) timeline.refreshTracks(state.session, { keepSize: true });
        populateTimelineVisibility(state.session);
        close();
    }

    function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        else if (e.key === 'Enter' && selectedIdx != null) { e.preventDefault(); apply(); }
    }
    document.addEventListener('keydown', onKey);

    modal.querySelector('#renameCancel').addEventListener('click', close);
    applyBtn.addEventListener('click', apply);

    // Pre-select the first entry for convenience.
    selectItem(items[0].idx);
}

/**
 * Modal for creating a new track or identity. Same layout for both; `kind`
 * selects the data source, title, and create binding. Shows a scrollable
 * (read-only) list of the current tracks/identities for reference and a text
 * entry for the new name. Cancel / Create buttons; Esc closes, Enter creates.
 *
 * @param {'track'|'identity'} kind
 */
function showCreateModal(kind) {
    if (!state.session) { setStatus('No session', 'warning'); return; }
    var isTrack = kind === 'track';
    var names = isTrack
        ? state.session.tracks.slice()
        : state.session.identities.map(function (id) { return id.name; });

    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';
    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal';
    modal.innerHTML =
        '<h3>' + (isTrack ? 'New Track' : 'New Identity') + '</h3>' +
        '<label class="rename-name-label">Current ' + (isTrack ? 'tracks' : 'identities') + '</label>' +
        '<div class="rename-list readonly" id="createList"></div>' +
        '<label class="rename-name-label">New ' + (isTrack ? 'track' : 'identity') + ' name</label>' +
        '<input type="text" class="rename-name-input" id="createNameInput">' +
        '<div class="modal-actions">' +
        '<button id="createCancel">Cancel</button>' +
        '<button class="primary" id="createApply">Create</button>' +
        '</div>';
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    var listEl = modal.querySelector('#createList');
    if (names.length === 0) {
        var empty = document.createElement('div');
        empty.className = 'rename-list-item';
        empty.style.color = 'var(--text-muted)';
        empty.textContent = isTrack ? '(no tracks yet)' : '(no identities yet)';
        listEl.appendChild(empty);
    } else {
        names.forEach(function (nm) {
            var row = document.createElement('div');
            row.className = 'rename-list-item';
            row.textContent = nm;            // user-provided — textContent, not innerHTML
            listEl.appendChild(row);
        });
    }

    var nameInput = modal.querySelector('#createNameInput');
    nameInput.value = isTrack
        ? ('track_' + state.session.tracks.length)
        : ('identity_' + state.session.identities.length);
    nameInput.focus();
    nameInput.select();

    function close() {
        document.removeEventListener('keydown', onKey);
        overlay.remove();
    }
    function apply() {
        var name = nameInput.value.trim();
        if (!name) { setStatus('Enter a name', 'warning'); return; }
        if (isTrack) {
            if (nameExists(state.session, 'track', name)) {
                setStatus('Track "' + name + '" already exists', 'warning'); return;
            }
            state.session.tracks.push(name);
            setStatus('Created track: ' + name, 'success');
        } else {
            if (nameExists(state.session, 'identity', name)) {
                setStatus('Identity "' + name + '" already exists', 'warning'); return;
            }
            state.session.addIdentity(name);
            setStatus('Created identity: ' + name, 'success');
        }
        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        if (timeline) timeline.refreshTracks(state.session, { keepSize: true });
        populateTimelineVisibility(state.session);
        close();
    }
    function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        else if (e.key === 'Enter') { e.preventDefault(); apply(); }
    }
    document.addEventListener('keydown', onKey);
    modal.querySelector('#createCancel').addEventListener('click', close);
    modal.querySelector('#createApply').addEventListener('click', apply);
}

/**
 * Modal for deleting a track or identity. Same layout for both; `kind` selects
 * the data source, title, warning text, and delete binding. Shows a scrollable
 * single-select list (yellow highlight), a red warning line, and — in place of
 * a text entry — a per-camera breakdown of how many instances will be nulled
 * (with a Total row). Cancel / Delete buttons; Esc closes. Deletion is an
 * explicit Delete-button click (not bound to Enter) since it is destructive.
 *
 * @param {'track'|'identity'} kind
 */
function showDeleteModal(kind) {
    if (!state.session) { setStatus('No session', 'warning'); return; }
    var isTrack = kind === 'track';
    var items = isTrack
        ? state.session.tracks.map(function (name, i) { return { idx: i, name: name }; })
        : state.session.identities.map(function (id, i) { return { idx: i, name: id.name }; });
    if (items.length === 0) {
        setStatus(isTrack ? 'No tracks' : 'No identities', 'warning');
        return;
    }

    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';
    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal';
    modal.innerHTML =
        '<h3>' + (isTrack ? 'Delete Track' : 'Delete Identity') + '</h3>' +
        '<div class="rename-list" id="deleteList"></div>' +
        '<div class="delete-warning" id="deleteWarning"></div>' +
        '<label class="rename-name-label">Instances nulled by camera</label>' +
        '<div class="slp-export-table-container">' +
        '<table class="data-table"><thead><tr><th>Camera</th><th style="text-align:right;">Instances</th></tr></thead>' +
        '<tbody id="deleteCamBody"></tbody></table>' +
        '</div>' +
        '<div class="modal-actions">' +
        '<button id="deleteCancel">Cancel</button>' +
        '<button class="danger" id="deleteApply">Delete</button>' +
        '</div>';
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    var listEl = modal.querySelector('#deleteList');
    var warnEl = modal.querySelector('#deleteWarning');
    var camBody = modal.querySelector('#deleteCamBody');
    var selectedIdx = null;

    function selectItem(idx) {
        selectedIdx = idx;
        listEl.querySelectorAll('.rename-list-item').forEach(function (el) {
            el.classList.toggle('selected', parseInt(el.getAttribute('data-idx')) === idx);
        });
        var name = isTrack ? state.session.tracks[idx] : state.session.identities[idx].name;
        warnEl.textContent = isTrack
            ? ('Current track "' + name + '" instances will have null track')
            : ('Current identity "' + name + '" instances will have null identity');

        // Per-camera breakdown of the instances that will be nulled.
        var res = countNulledByCamera(state.session, kind, idx);
        camBody.textContent = '';
        state.session.cameras.forEach(function (c) {
            var n = res.perCamera[c.name] || 0;
            var tr = document.createElement('tr');
            var td1 = document.createElement('td'); td1.textContent = c.name;
            var td2 = document.createElement('td');
            td2.style.textAlign = 'right'; td2.className = 'mono'; td2.textContent = String(n);
            tr.appendChild(td1); tr.appendChild(td2);
            camBody.appendChild(tr);
        });
        var trT = document.createElement('tr');
        trT.className = 'delete-total-row';
        var tdL = document.createElement('td'); tdL.textContent = 'Total';
        var tdR = document.createElement('td');
        tdR.style.textAlign = 'right'; tdR.className = 'mono'; tdR.textContent = String(res.total);
        trT.appendChild(tdL); trT.appendChild(tdR);
        camBody.appendChild(trT);
    }

    items.forEach(function (it) {
        var row = document.createElement('div');
        row.className = 'rename-list-item';
        row.setAttribute('data-idx', it.idx);
        row.textContent = it.name;
        row.addEventListener('click', function () { selectItem(it.idx); });
        listEl.appendChild(row);
    });

    function close() {
        document.removeEventListener('keydown', onKey);
        overlay.remove();
    }

    function doDelete() {
        if (selectedIdx == null) return;
        var deletedName = isTrack
            ? deleteTrackAt(state.session, selectedIdx)
            : deleteIdentityAt(state.session, selectedIdx);
        setStatus('Deleted ' + (isTrack ? 'track' : 'identity') + ': ' + deletedName, 'success');
        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        if (timeline) timeline.refreshTracks(state.session, { keepSize: true });
        populateTimelineVisibility(state.session);
        close();
    }

    function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); close(); }
    }
    document.addEventListener('keydown', onKey);
    modal.querySelector('#deleteCancel').addEventListener('click', close);
    modal.querySelector('#deleteApply').addEventListener('click', doDelete);

    // Pre-select the first entry so the warning + counts populate immediately.
    selectItem(items[0].idx);
}

/**
 * Edit ▸ "Custom Instance Delete…" — LUCID's equivalent of SLEAP's
 * Labels ▸ Custom Instance Delete… (`sleap/gui/dialogs/delete.py`), adapted to
 * the multi-view model. All the matching/cascade/durability logic lives in the
 * DOM-free `ui/custom-delete-ops.js`; this is only the dialog.
 *
 * Axes, in LUCID's own vocabulary:
 *   Delete       user / predicted / all       (SLEAP's instance-type axis)
 *   Grouping     any / grouped / ungrouped    (ORTHOGONAL to type — a grouped
 *                                              instance is still user or
 *                                              predicted; no SLEAP analogue)
 *   in           current frame / current session   (SLEAP's "video" axis; a
 *                                              LUCID session shares one frame
 *                                              index space across its cameras)
 *   in view      all views / one camera       (no SLEAP analogue)
 *   with track / with identity                (SLEAP has the track axis only)
 *
 * Deliberate divergences from SLEAP, all safety-driven: SLEAP's dialog has no
 * confirmation, leaves the deleted instance selected, and its `labels.clean()`
 * also prunes unused TRACKS and SKELETONS project-wide. LUCID does none of that —
 * it has an explicit `Delete Track…` and enforces one skeleton per project, so
 * silently dropping a track because its last instance went would be data loss by
 * surprise. Instead: a live match count, a per-camera breakdown (matching the
 * Delete Track modal), an explicit cascade warning, and selection cleared.
 *
 * The cascade line is not decoration. A group must have >=2 members, so a delete
 * can dissolve a group, auto-ungroup it (losing its 3D), and silently PROMOTE a
 * predicted survivor of a formerly-mixed group to `type='user'`. Reporting only
 * "N instances" hides two irreversible side effects.
 *
 * Esc closes (CLAUDE.md UI convention). Deletion is an explicit Delete-button
 * click, never bound to Enter, since it cannot be undone.
 */
function showCustomDeleteModal() {
    if (!state.session) { setStatus('No session', 'warning'); return; }
    var session = state.session;
    var hasTracks = !!(session.tracks && session.tracks.length);
    var hasIdentities = !!(session.identities && session.identities.length);

    function opt(value, label, sel) {
        return '<option value="' + value + '"' + (sel ? ' selected' : '') + '>' + label + '</option>';
    }
    var rowStyle = 'style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin:8px 0;"';
    var selStyle = 'style="flex:1;max-width:62%;"';

    var viewOpts = opt('', 'All views', true);
    session.cameras.forEach(function (c) { viewOpts += opt('cam:' + c.name, c.name); });

    var trackRow = '';
    if (hasTracks) {
        var trackOpts = opt('any', 'Any (incl. none)', true) + opt('none', 'No track set');
        session.tracks.forEach(function (name, i) { trackOpts += opt('idx:' + i, name); });
        trackRow = '<div ' + rowStyle + '><label>with track</label>' +
            '<select id="cdTrack" ' + selStyle + '>' + trackOpts + '</select></div>';
    }
    var idRow = '';
    if (hasIdentities) {
        var idOpts = opt('any', 'Any (incl. none)', true) + opt('none', 'No identity set');
        session.identities.forEach(function (id) { idOpts += opt('id:' + id.id, id.name); });
        idRow = '<div ' + rowStyle + '><label>with identity</label>' +
            '<select id="cdIdentity" ' + selStyle + '>' + idOpts + '</select></div>';
    }

    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';
    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal';
    modal.innerHTML =
        '<h3>Custom Instance Delete</h3>' +
        '<div ' + rowStyle + '><label>Delete</label><select id="cdType" ' + selStyle + '>' +
        opt('predicted', 'Predicted instances', true) +
        opt('user', 'User instances') +
        opt('all', 'All instances (user + predicted)') +
        '</select></div>' +
        '<div ' + rowStyle + '><label>Grouping</label><select id="cdGrouping" ' + selStyle + '>' +
        opt('any', 'Any', true) + opt('grouped', 'Grouped only') + opt('ungrouped', 'Ungrouped only') +
        '</select></div>' +
        '<div ' + rowStyle + '><label>in</label><select id="cdFrames" ' + selStyle + '>' +
        opt('currentFrame', 'Current frame', true) + opt('currentSession', 'Current session') +
        '</select></div>' +
        '<div ' + rowStyle + '><label>in view</label><select id="cdView" ' + selStyle + '>' + viewOpts + '</select></div>' +
        trackRow + idRow +
        '<div id="cdBreakdown" style="margin:10px 0 4px;max-height:120px;overflow-y:auto;"></div>' +
        '<div class="delete-warning" id="cdCount">No instances match.</div>' +
        '<div class="delete-warning" id="cdCascade" style="display:none;"></div>' +
        '<div class="delete-warning" style="opacity:0.85;">This cannot be undone.</div>' +
        '<div class="modal-actions">' +
        '<button id="cdCancel">Cancel</button>' +
        '<button class="danger" id="cdApply" disabled>Delete</button>' +
        '</div>';
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    var typeSel = modal.querySelector('#cdType');
    var groupingSel = modal.querySelector('#cdGrouping');
    var framesSel = modal.querySelector('#cdFrames');
    var viewSel = modal.querySelector('#cdView');
    var trackSel = modal.querySelector('#cdTrack');
    var idSel = modal.querySelector('#cdIdentity');
    var countEl = modal.querySelector('#cdCount');
    var cascadeEl = modal.querySelector('#cdCascade');
    var breakdownEl = modal.querySelector('#cdBreakdown');
    var applyBtn = modal.querySelector('#cdApply');

    function buildFilters() {
        var trackMode = 'any', trackIdx = null;
        if (trackSel) {
            var tv = trackSel.value;
            if (tv === 'none') trackMode = 'none';
            else if (tv.indexOf('idx:') === 0) { trackMode = 'specific'; trackIdx = parseInt(tv.slice(4)); }
        }
        var identityMode = 'any', identityId = null;
        if (idSel) {
            var iv = idSel.value;
            if (iv === 'none') identityMode = 'none';
            else if (iv.indexOf('id:') === 0) { identityMode = 'specific'; identityId = parseInt(iv.slice(3)); }
        }
        return {
            type: typeSel.value,
            grouping: groupingSel.value,
            view: viewSel.value.indexOf('cam:') === 0 ? viewSel.value.slice(4) : null,
            trackMode: trackMode, trackIdx: trackIdx,
            identityMode: identityMode, identityId: identityId,
            frameScope: framesSel.value,
        };
    }

    var lastFound = null;
    function recompute() {
        lastFound = collectDeletionTargets(session, buildFilters(), { currentFrame: state.currentFrame });
        var n = lastFound.count;
        countEl.textContent = n === 0
            ? 'No instances match.'
            : (n + ' instance' + (n === 1 ? '' : 's') + ' will be deleted.');
        applyBtn.disabled = n === 0;

        // Per-camera breakdown, same shape as the Delete Track modal's.
        breakdownEl.textContent = '';
        if (n > 0) {
            var tbl = document.createElement('table');
            tbl.style.cssText = 'font-size:11px;width:100%;border-collapse:collapse;';
            var head = document.createElement('tr');
            ['Camera', 'Instances'].forEach(function (h, i) {
                var th = document.createElement('th');
                th.textContent = h;
                th.style.cssText = 'text-align:' + (i === 0 ? 'left' : 'right') +
                    ';padding:2px 4px;border-bottom:1px solid var(--border-color);color:var(--text-muted);';
                head.appendChild(th);
            });
            tbl.appendChild(head);
            session.cameras.forEach(function (c) {
                var v = lastFound.byCamera[c.name] || 0;
                if (!v) return;
                var tr = document.createElement('tr');
                var td0 = document.createElement('td');
                td0.textContent = c.name;
                td0.style.cssText = 'padding:1px 4px;color:var(--text-secondary);';
                var td1 = document.createElement('td');
                td1.textContent = String(v);
                td1.style.cssText = 'padding:1px 4px;text-align:right;font-family:monospace;';
                tr.appendChild(td0); tr.appendChild(td1);
                tbl.appendChild(tr);
            });
            var trT = document.createElement('tr');
            var tdL = document.createElement('td');
            tdL.textContent = 'Total';
            tdL.style.cssText = 'padding:2px 4px;font-weight:700;border-top:1px solid var(--border-color);';
            var tdV = document.createElement('td');
            tdV.textContent = String(n);
            tdV.style.cssText = 'padding:2px 4px;text-align:right;font-family:monospace;font-weight:700;border-top:1px solid var(--border-color);';
            trT.appendChild(tdL); trT.appendChild(tdV);
            tbl.appendChild(trT);
            breakdownEl.appendChild(tbl);
        }

        // Cascade consequences — surfaced because they are surprising and
        // irreversible, not because they are errors.
        var bits = [];
        if (lastFound.groupsDissolved) bits.push(lastFound.groupsDissolved + ' group(s) removed');
        if (lastFound.groupsUngrouped) bits.push(lastFound.groupsUngrouped + ' group(s) ungrouped');
        if (lastFound.groupsLosing3d) bits.push(lastFound.groupsLosing3d + ' group(s) lose their 3D');
        if (lastFound.instancesPromoted) {
            bits.push(lastFound.instancesPromoted + ' predicted instance(s) promoted to User');
        }
        if (bits.length) {
            cascadeEl.textContent = 'Also: ' + bits.join(' · ') + '.';
            cascadeEl.style.display = '';
        } else {
            cascadeEl.style.display = 'none';
        }
    }

    function close() {
        document.removeEventListener('keydown', onKey);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    }
    function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); close(); }
    }
    document.addEventListener('keydown', onKey);

    [typeSel, groupingSel, framesSel, viewSel, trackSel, idSel].forEach(function (el) {
        if (el) el.addEventListener('change', recompute);
    });

    function doDelete() {
        // Re-collect rather than trusting `lastFound`: the model can have moved
        // under us (a background sweep, a scrub) since the last recompute.
        var found = collectDeletionTargets(session, buildFilters(), { currentFrame: state.currentFrame });
        if (found.count === 0) { close(); return; }

        // Selection must go before the model changes — a stale
        // selectedInstanceGroup/selectedUnlinked would point at a deleted object,
        // and viewport3d.selectedInstanceIdx is a positional index into the
        // per-frame group list, so it re-indexes under any group removal.
        if (interactionManager) interactionManager.clearSelection();

        var res = executeDeletion(session, found.targets);

        // App-level triangulation caches are the caller's job (the ops module is
        // import-free by design).
        for (var i = 0; i < res.purgedGroups.length; i++) {
            purgeTriangulationDataForGroup(res.purgedGroups[i].frameIdx, res.purgedGroups[i].group);
        }

        markDirty();
        // Each frame's "modified" tick, then ONE rebuild of the track rows (a
        // rebuild walks every group of the project; updateTimelineForFrame per
        // touched frame would do it once per frame).
        if (timeline) {
            for (var f = 0; f < res.touchedFrames.length; f++) {
                timeline.setFrameModified(res.touchedFrames[f], frameHasGroupedUserInstances(res.touchedFrames[f]));
            }
            timeline.refreshTracks(session, { cap: true });
        }
        if (viewport3d) viewport3d.setFrame(getInstanceGroupsForFrame(state.currentFrame));
        drawAllOverlays(state.currentFrame);
        updateInfoPanel();

        // Report the DURABLE count when a store exists — "deleted 12" while the
        // store still holds 12,000 is precisely the silence this bug class lives
        // in (the swapTracks convention).
        var shown = (res.durable != null) ? res.durable : res.deleted;
        if (res.errorRows > 0) {
            setStatus('Deleted ' + shown + ', but ' + res.errorRows +
                ' row(s) FAILED and are still in the project — see the console', 'warning');
        } else {
            setStatus('Deleted ' + shown + ' instance' + (shown === 1 ? '' : 's'), 'success');
        }
        close();
    }

    modal.querySelector('#cdCancel').addEventListener('click', close);
    applyBtn.addEventListener('click', doDelete);
    recompute();
}

// The Keyboard Shortcuts help, rendered from the same catalog (getActions())
// that drives Settings ▸ Keyboard Shortcuts.
//
// At MODULE scope deliberately. It has two callers in two different closures —
// the Hot Keys menu item (wired in `setupMenus`) and the `showHotkeys` catalog
// action (wired in `setupUI`) — and declaring it inside `setupMenus` meant the
// second one threw `ReferenceError: showHotkeysHelp is not defined`, so `?` had
// never opened the help at all. Nothing in here reads a closure variable: it
// needs `getActions` / `formatBinding` and the DOM, both module-level.
function showHotkeysHelp() {
    // One at a time. `?` arrives through the catalog dispatcher, which does not
    // consume the keydown for the listeners after it, so a second press while
    // the help is already up would otherwise stack a second overlay.
    if (document.getElementById('hotkeysClose')) return;

    // Generated from the same catalog (ACTION_CATALOG via getActions) that
    // drives Settings ▸ Keyboard Shortcuts, so this list stays in sync with
    // the Settings page and any user rebindings.
    function esc(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';
    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal';
    modal.style.maxWidth = '550px';

    var rows = '';
    var lastCategory = null;
    getActions().forEach(function (a) {
        if (a.category !== lastCategory) {
            if (rows) rows += '<tr><td colspan="2" style="height:8px;"></td></tr>';
            lastCategory = a.category;
            rows += '<tr><td><b>' + esc(a.category) + '</b></td><td></td></tr>';
        }
        rows += '<tr><td><code>' + esc(formatBinding(a.binding)) + '</code></td><td>' + esc(a.label) + '</td></tr>';
    });

    modal.innerHTML =
        '<h3>Keyboard Shortcuts</h3>' +
        '<div style="max-height:60vh;overflow-y:auto;">' +
        '<table class="data-table" style="font-size:12px;">' +
        '<thead><tr><th>Key</th><th>Action</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table></div>' +
        '<div class="modal-actions"><button id="hotkeysClose" class="primary">Close</button></div>';
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    function teardown() {
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
    }
    function onKey(ev) {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); teardown(); }
    }
    document.addEventListener('keydown', onKey, true);
    document.getElementById('hotkeysClose').addEventListener('click', teardown);
    overlay.addEventListener('click', function (ev) { if (ev.target === overlay) teardown(); });
}

// ============================================
// Menu Setup
// ============================================

export function setupMenus() {
    // Menu bar toggle behavior
    const menuItems = document.querySelectorAll('.menu-item');
    let activeMenu = null;

    menuItems.forEach(function (item) {
        item.addEventListener('click', function (e) {
            e.stopPropagation();
            const dropdown = item.querySelector('.menu-dropdown');
            if (!dropdown) return;

            if (activeMenu === dropdown) {
                dropdown.style.display = 'none';
                activeMenu = null;
            } else {
                // Close any open menu
                document.querySelectorAll('.menu-dropdown').forEach(function (d) {
                    d.style.display = 'none';
                });
                dropdown.style.display = 'block';
                activeMenu = dropdown;
            }
        });
    });

    // Close menus when clicking elsewhere
    document.addEventListener('click', function (e) {
        document.querySelectorAll('.menu-dropdown').forEach(function (d) {
            d.style.display = 'none';
        });
        document.querySelectorAll('.toolbar-dropdown').forEach(function (d) {
            d.style.display = 'none';
        });
        document.querySelectorAll('.tri-dropdown.open').forEach(function (d) {
            d.classList.remove('open');
        });
        hideGroupContextMenu();
        activeMenu = null;
        // Clear multi-select when clicking outside the view strip
        if (typeof multiSelectViews !== 'undefined' && multiSelectViews.size > 0) {
            var viewStrip = document.getElementById('viewStripList');
            if (viewStrip && !viewStrip.contains(e.target)) {
                clearMultiSelect();
            }
        }
    });

    // Prevent dropdown clicks from closing the menu immediately
    document.querySelectorAll('.menu-dropdown').forEach(function (d) {
        d.addEventListener('click', function (e) { e.stopPropagation(); });
    });

    // Menu actions
    document.getElementById('menuAddInstance').addEventListener('click', function () {
        closeMenus();
        if (interactionManager) interactionManager._addNewInstance();
    });

    document.getElementById('menuDeleteInstance').addEventListener('click', function () {
        closeMenus();
        if (interactionManager) interactionManager._deleteSelected();
    });

    document.getElementById('menuCustomDeleteInstance').addEventListener('click', function () {
        closeMenus();
        showCustomDeleteModal();
    });

    document.getElementById('menuUnlinkGroup').addEventListener('click', function () {
        closeMenus();
        if (interactionManager && interactionManager.selectedInstanceGroup) {
            unlinkGroup(interactionManager.selectedInstanceGroup);
        }
    });

    document.getElementById('menuTriangulate').addEventListener('click', function () {
        closeMenus();
        // Implicit triangulation (menu/keyboard) uses the Settings default method.
        triangulateCurrentFrame(getDefaultTriangulationMethod());
    });

    // Help menu: Documentation (external docs) and Settings (preferences modal),
    // each also a direct button at the right end of the menu bar (#138).
    function openDocs() {
        closeMenus();
        window.open('https://talmolab.github.io/luc3d-docs/', '_blank', 'noopener');
    }
    function openSettings() {
        closeMenus();
        showSettingsModal();
    }
    document.getElementById('menuDocumentation').addEventListener('click', openDocs);
    document.getElementById('menuSettings').addEventListener('click', openSettings);
    document.getElementById('menuBarDocs').addEventListener('click', openDocs);
    document.getElementById('menuBarSettings').addEventListener('click', openSettings);
    showVersionLabel();

    // Tracks ▸ Tracking Wizard: opens the same Settings modal focused on the
    // Tracking Wizard panel (node weights, etc.).
    document.getElementById('menuTrackingWizard').addEventListener('click', function () {
        closeMenus();
        showSettingsModal('wizard');
    });

    document.getElementById('menuTriangulateMulti').addEventListener('click', function () {
        closeMenus();
        showTriangulateMultiFrameModal();
    });

    document.getElementById('menuGroupByTrack').addEventListener('click', function () {
        closeMenus();
        showGroupByTrackModal();
    });
    document.getElementById('menuGroupByIdentity').addEventListener('click', function () {
        closeMenus();
        groupByIdentityAndTriangulateAll();
    });

    // Tracks ▸ Check ID Switches (Body Size): flag close encounters whose
    // post-encounter body sizes favour swapped identities (ui/id-switch-modal.js).
    setIdSwitchNavigator(navigateToFrame);   // also used when a tracking pass runs the checks itself
    setTrackSummaryNavigator(navigateToFrame);   // the Track All summary's Identities samples and maps
    // After the tab fixes (or un-fixes) a switch, repaint everything that shows identities.
    setIdSwitchRefresher(function () {
        drawAllOverlays(state.currentFrame);
        update3DViewport(state.currentFrame);
        updateInfoPanel();
        if (timeline) timeline.refreshTracks(state.session, { keepSize: true });
    });
    document.getElementById('menuCheckSizeSwitches').addEventListener('click', function () {
        closeMenus();
        runIdSwitchChecks({ size: true, navigateToFrame: navigateToFrame });
    });
    // File ▸ Load Prediction Error Report…: the Prediction Errors tab (ui/model-check-panel.js) steps
    // through the animals a model predicted with errors. An entry goes to its session, its camera (solo'd in single-view
    // mode, else the focused pane) and its frame.
    setModelCheckNavigator({
        goToFrame: navigateToFrame,
        showView: function (name) { if (!setSoloView(name)) activatePanelForView(name); },
        switchSession: switchSession,
        zoomTo: function (camera, x0, y0, x1, y1) {
            var v = (state.views || []).find(function (w) { return (w.cameraName || w.name) === camera; });
            if (v && videoController) videoController.zoomToVideoRect(v, x0, y0, x1, y1);
        },
        redraw: function () { drawAllOverlays(state.currentFrame); },
        reviewLayout: modelCheckReviewLayout,
    });
    refreshModelCheckPanel();
    document.getElementById('menuLoadModelCheck').addEventListener('click', function () {
        closeMenus();
        openModelCheckFile(function () { return pickFiles({ accept: '.json' }); });
    });
    // Tracks ▸ Check ID Switches (Images): the same, by appearance — minutes, needs the videos (GPU, else CPU).
    document.getElementById('menuCheckImageSwitches').addEventListener('click', function () {
        closeMenus();
        runIdSwitchChecks({ image: true, navigateToFrame: navigateToFrame });
    });

    // Propagate Tracks → IDs (one-shot): each track label becomes an identity,
    // stamped per-frame on every instance. (Was the "Trust Track Labels"
    // toggle; now a single action.)
    document.getElementById('menuPropagateTracksToIds').addEventListener('click', function () {
        closeMenus();
        if (!state.session) { setStatus('No session loaded', 'warning'); return; }
        var session = state.session;
        var res = session.propagateTracksToIdentities();
        // Mark tracks as trusted (persisted in project metadata) and show IDs.
        session.trustTracks = true;
        setColorByIdentity(state, true);
        drawAllOverlays(state.currentFrame);
        update3DViewport(state.currentFrame);  // recolor 3D instances instantly
        updateInfoPanel();
        if (timeline) timeline.refreshTracks(session, { cap: true });
        setStatus('Propagate Tracks → IDs: ' + res.identities + ' identities from tracks (' +
            res.instances + ' instances)', 'success');
    });

    // Propagate IDs → Tracks (one-shot): identity/grouping is the source of
    // truth — overwrite every instance's track with its identity, rewriting the
    // session track list to one uniquely-named track per used identity.
    document.getElementById('menuPropagateIdsToTracks').addEventListener('click', function () {
        closeMenus();
        if (!state.session) { setStatus('No session loaded', 'warning'); return; }
        var res = state.session.propagateIdentitiesToTracks();
        if (res.tracks === 0) {
            setStatus('Propagate IDs → Tracks: no identities are assigned to any group', 'warning');
            return;
        }
        drawAllOverlays(state.currentFrame);
        update3DViewport(state.currentFrame);  // recolor 3D instances instantly
        updateInfoPanel();
        if (timeline) timeline.refreshTracks(state.session, { cap: true });
        if (res.lazyErrorRows > 0) {
            // Surfaced, not silently eaten: some rows in the persistent
            // columnar store failed to remap (see console for exactly which)
            // and were left with their OLD track index — those will show as
            // trackless in the exported .slp once session.tracks is replaced
            // with the shorter identity-derived list.
            setStatus('Propagate IDs → Tracks: ' + res.tracks + ' tracks, but ' + res.lazyErrorRows +
                ' row(s) failed to remap — export will be INCOMPLETE. See console for details.', 'error');
        } else if (res.ambiguousRawKeys > 0) {
            // Two different identities genuinely share one raw (frame, camera,
            // trackIdx) and neither the grouping nor the store can say which row
            // is which, so those rows stay trackless (luc3d #203). Reported rather
            // than left as an unexplained gap near the start of the video.
            setStatus('Propagate IDs → Tracks: ' + res.tracks + ' tracks from identities (' +
                res.instances + ' instances updated), but ' + res.ambiguousRawKeys +
                ' (frame, camera, track) key(s) are shared by two identities and stayed trackless. ' +
                'See console.', 'warning');
        } else {
            setStatus('Propagate IDs → Tracks: ' + res.tracks + ' tracks from identities (' +
                res.instances + ' instances updated)', 'success');
        }
    });

    // Color by Tracks / Identity toolbar toggle
    var colorByTracksBtn = document.getElementById('colorByTracks');
    var colorByIdBtn = document.getElementById('colorById');

    function updateColorByToggle() {
        colorByTracksBtn.classList.toggle('active', !state.colorByIdentity);
        colorByIdBtn.classList.toggle('active', state.colorByIdentity);
    }
    updateColorByToggle();

    // Every change of the setting — these buttons, or the tracker switching to
    // ID after Track All (#242) via ui/color-by.js — lands here.
    onColorByChange(function () {
        updateColorByToggle();
        drawAllOverlays(state.currentFrame);
        update3DViewport(state.currentFrame);  // recolor 3D instances instantly
        // Track colors change palette with the mode (getTrackColor), so the
        // timeline's track rows and the Visibility tab's track swatches too.
        if (timeline) timeline.recolorTracks();
        populateTimelineVisibility(state.session);
    });

    colorByTracksBtn.addEventListener('click', function () {
        setColorByIdentity(state, false);
        setStatus('Coloring by Track', 'success');
    });

    colorByIdBtn.addEventListener('click', function () {
        setColorByIdentity(state, true);
        setStatus('Coloring by Identity', 'success');
    });

    // Node Trails presets — issue #102. A single active length, picked from
    // the Tracks ▸ Node Trails submenu or the toolbar's Trails button; both are
    // built from TRAIL_PRESETS (ui/trail-presets.js) plus a "Custom…" item, and
    // go through pickTrailSeconds, so their checkmarks and the button's tooltip
    // always show state.trailSeconds. Track All also turns trails on when it
    // finishes (pose/tracker.js): it goes through the same `setTrailSeconds`
    // (ui/trail-presets.js), whose change handler, registered below, is what
    // syncs the menus and redraws. A length is a span of TIME: its frame
    // count, state.trailLength, is derived from state.fps, and the labels
    // re-read it each time a menu opens — the rate changes when a video loads
    // or the FPS pill is edited, and nothing here is told.
    // The toolbar's menu opens on HOVER (pure CSS, like the Triangulate split
    // buttons), so the only wiring it needs is its items. That is also why a
    // custom length is typed into a dialog rather than into the menu: a field
    // in a hover menu closes under the user the moment the pointer drifts.
    // Both menus also carry the trail's SHADE (TRAIL_SHADES, ui/overlays.js), a
    // second choice below the lengths: how much darker or lighter than its
    // track a trail is drawn, so the skeleton on the current frame stands out
    // from the history behind it. Unlike the length it is remembered in
    // localStorage — display taste, like the Visibility panel's appearance
    // prefs, so it never reaches the .slp.
    var trailsBtn = document.getElementById('tbTrails');
    var trailsDropdown = document.getElementById('trailsDropdown');
    var trailsMenu = document.getElementById('trailsMenu');
    var trailsParent = document.getElementById('menuTrailsParent');
    var trailsSubmenu = document.getElementById('menuTrailsSubmenu');
    var trailItems = [];    // { preset, el } for both menus; preset null = Custom…
    var shadeItems = [];    // { shade, el } for both menus
    var TRAIL_SHADE_STORAGE_KEY = 'nodeTrailShade';
    try {
        var storedShade = localStorage.getItem(TRAIL_SHADE_STORAGE_KEY);
        if (trailShadeFor(storedShade)) state.trailShade = storedShade;
    } catch (e) { /* storage unavailable: keep the default */ }
    function updateTrailChecks() {
        // A length no preset matches is custom — typed, or set in frames
        // (state.trailLength = n).
        var custom = state.trailSeconds > 0 && !trailPresetFor(state.trailSeconds);
        trailItems.forEach(function (it) {
            var on = it.preset ? state.trailSeconds === it.preset.seconds : custom;
            it.el.querySelector('.trail-check').textContent = on ? '✓' : '';
            it.el.querySelector('.trail-label').textContent = it.preset
                ? trailLabel(it.preset.seconds, state.fps)
                : (custom ? 'Custom: ' + trailLabel(state.trailSeconds, state.fps) + '…' : 'Custom…');
            it.el.setAttribute('aria-checked', on ? 'true' : 'false');
        });
        shadeItems.forEach(function (it) {
            var on = state.trailShade === it.shade.key;
            it.el.querySelector('.trail-check').textContent = on ? '✓' : '';
            it.el.setAttribute('aria-checked', on ? 'true' : 'false');
        });
        // The label is a bare "Trails ▾" to save toolbar width; the current
        // length rides in the tooltip instead. While a trail is on the button
        // wears the toolbar's `.active` blue (like 3D / Panel / Identity), so
        // "trails are on" reads without hovering it.
        if (trailsBtn) {
            trailsBtn.title = 'Node trails: ' +
                (state.trailSeconds > 0 ? trailLabel(state.trailSeconds, state.fps) : 'off');
            trailsBtn.classList.toggle('active', state.trailSeconds > 0);
        }
    }
    onTrailSecondsChange(function () {
        updateTrailChecks();
        drawAllOverlays(state.currentFrame);
    });
    function pickTrailSeconds(seconds) {
        setTrailSeconds(state, seconds);
        setStatus(seconds > 0 ? ('Node trails: ' + trailLabel(seconds, state.fps)) : 'Node trails off', 'success');
    }
    function setTrailShade(key) {
        state.trailShade = key;
        try { localStorage.setItem(TRAIL_SHADE_STORAGE_KEY, key); } catch (e) { /* not remembered */ }
        updateTrailChecks();
        drawAllOverlays(state.currentFrame);
        setStatus('Node trail shade: ' + trailShadeFor(key).name +
            (state.trailSeconds > 0 ? '' : ' (trails are off)'), 'success');
    }
    // A titled radio group: "Length" or "Shade". The heading is a label, not
    // an item — the group's aria-label carries it for assistive tech.
    function addTrailGroup(menu, heading, ariaLabel) {
        var h = document.createElement('div');
        h.className = 'trail-menu-heading';
        h.setAttribute('aria-hidden', 'true');
        h.textContent = heading;
        menu.appendChild(h);
        var group = document.createElement('div');
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', ariaLabel);
        menu.appendChild(group);
        return group;
    }
    // `itemTag`: the toolbar's items are <button>s like the rest of its menus, so
    // Tab reaches them and Enter and Space pick them without also reaching the
    // shortcuts (ui/keyboard-target.js). The menu bar's stay <div>s, like every
    // other item there: nothing opens those menus by keyboard.
    function addTrailItems(menu, itemTag, className, idPrefix, onPick) {
        if (!menu) return;
        var lengths = addTrailGroup(menu, 'Length', 'Trail length');
        TRAIL_PRESETS.concat([null]).forEach(function (p) {
            var item = document.createElement(itemTag);
            item.className = className;
            if (idPrefix) item.id = idPrefix + (p ? p.key : 'Custom');
            item.setAttribute('role', 'menuitemradio');
            if (p) item.setAttribute('data-trail-sec', String(p.seconds));
            else item.setAttribute('data-trail-custom', '');
            item.innerHTML = '<span><span class="trail-check"></span><span class="trail-label"></span></span>';
            item.addEventListener('click', function () {
                onPick();
                if (p) pickTrailSeconds(p.seconds);
                else showCustomTrailModal();
            });
            lengths.appendChild(item);
            trailItems.push({ preset: p, el: item });
        });
        var sep = document.createElement('div');
        sep.className = 'menu-separator';
        sep.setAttribute('role', 'separator');
        menu.appendChild(sep);
        // Each shade shows a sample: a stretch of track color (the skeleton on
        // the current frame) running into the trail drawn in that shade, from
        // its newest segment to its oldest — the contrast this choice is about.
        var sample = TRACK_COLORS[0];
        var shades = addTrailGroup(menu, 'Shade', 'Trail shade');
        TRAIL_SHADES.forEach(function (shade) {
            var item = document.createElement(itemTag);
            item.className = className;
            if (idPrefix) item.id = idPrefix + 'Shade' + shade.key.charAt(0).toUpperCase() + shade.key.slice(1);
            item.setAttribute('role', 'menuitemradio');
            item.setAttribute('data-trail-shade', shade.key);
            item.innerHTML = '<span><span class="trail-check"></span><span class="trail-label"></span></span>' +
                '<span class="trail-shade-swatch" aria-hidden="true"></span>';
            item.querySelector('.trail-label').textContent = shade.name;
            item.querySelector('.trail-shade-swatch').style.background =
                'linear-gradient(to right, ' + sample + ' 30%, ' + trailColor(sample, shade.key, 0) +
                ' 30%, ' + trailColor(sample, shade.key, 1) + ')';
            item.addEventListener('click', function () {
                onPick();
                setTrailShade(shade.key);
            });
            shades.appendChild(item);
            shadeItems.push({ shade: shade, el: item });
        });
    }
    addTrailItems(trailsMenu, 'button', 'tri-dropdown-item', '', function () {});
    addTrailItems(trailsSubmenu, 'div', 'menu-dropdown-item', 'menuTrails', closeMenus);
    // Opening either menu (or hovering the button, whose tooltip names the
    // frame count) re-reads state.fps.
    [trailsDropdown, trailsParent].forEach(function (el) {
        if (!el) return;
        el.addEventListener('mouseenter', updateTrailChecks);
        el.addEventListener('focusin', updateTrailChecks);
    });
    updateTrailChecks();

    // Custom… — a length typed in SECONDS or in FRAMES. The two fields are the
    // same length at the current rate: typing in either fills the other, and
    // the field typed in last is the one applied. Either way it is stored in
    // seconds, so a custom length follows the frame rate exactly like a preset
    // (a length typed in frames is stored as frames / fps, exactly, so it draws
    // the frames typed). Enter applies, Esc cancels.
    function showCustomTrailModal() {
        if (document.getElementById('trailCustomModal')) return;
        // Keyboard focus comes back to the item that opened the dialog, or the
        // next Tab would start over at the top of the page. A pointer's was released.
        var opener = keyboardFocus();
        var rate = trailRate(state.fps);
        var overlay = document.createElement('div');
        overlay.className = 'multi-frame-modal-overlay';
        overlay.id = 'trailCustomModal';
        var modal = document.createElement('div');
        modal.className = 'multi-frame-modal trail-custom-modal';
        modal.innerHTML =
            '<h3>Custom Node Trail</h3>' +
            '<div class="trail-custom-fields">' +
            '<label class="trail-custom-field">Seconds' +
            '<input type="text" inputmode="decimal" autocomplete="off" id="trailCustomSeconds"></label>' +
            '<label class="trail-custom-field">Frames' +
            '<input type="text" inputmode="numeric" autocomplete="off" id="trailCustomFrames"></label>' +
            '</div>' +
            '<p class="trail-custom-note" id="trailCustomNote"></p>' +
            '<div class="modal-error" id="trailCustomError"></div>' +
            '<div class="modal-actions">' +
            '<button id="trailCustomCancel">Cancel</button>' +
            '<button class="primary" id="trailCustomApply">Apply</button>' +
            '</div>';
        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        var secInput = modal.querySelector('#trailCustomSeconds');
        var frameInput = modal.querySelector('#trailCustomFrames');
        var noteEl = modal.querySelector('#trailCustomNote');
        var errorEl = modal.querySelector('#trailCustomError');
        var applyBtn = modal.querySelector('#trailCustomApply');
        var fpsText = (Math.round(rate * 100) / 100) + ' fps';
        // The length Apply would set, or null. It opens on the CURRENT length,
        // stored exactly: a length set from frames re-applies as itself, not as
        // its 3-decimal display.
        var seconds = state.trailSeconds > 0 ? state.trailSeconds : 1;
        var error = '';
        secInput.value = formatTrailSeconds(seconds);
        frameInput.value = String(trailFrames(seconds, state.fps));

        // `from` is the field just typed in. The OTHER field is rewritten, and
        // only from a valid entry — an invalid one blanks it rather than
        // leaving a stale equivalent beside it.
        function refresh(from) {
            if (from === 'seconds') {
                seconds = parseTrailSeconds(secInput.value);
                error = seconds == null ? 'Enter a number of seconds above 0.' : '';
                frameInput.value = seconds == null ? '' : String(trailFrames(seconds, state.fps));
            } else if (from === 'frames') {
                var frames = parseTrailFrames(frameInput.value);
                seconds = frames == null ? null : trailSecondsForFrames(frames, state.fps);
                error = frames == null ? 'Enter a whole number of frames, 1 or more.' : '';
                secInput.value = seconds == null ? '' : formatTrailSeconds(seconds);
            }
            // An emptied field disables Apply without scolding.
            var typed = from === 'frames' ? frameInput : secInput;
            errorEl.textContent = typed.value.trim() === '' ? '' : error;
            applyBtn.disabled = seconds == null;
            noteEl.textContent = 'At ' + fpsText + '.' +
                (seconds != null && seconds * rate > MAX_TRAIL_FRAMES + 0.5
                    ? ' A trail draws at most ' + MAX_TRAIL_FRAMES.toLocaleString('en-US') + ' frames.' : '');
        }
        function close() {
            document.removeEventListener('keydown', onKey, true);
            returnFocusTo(opener);
            overlay.remove();
        }
        function apply() {
            if (seconds == null) return;
            var sec = seconds;
            close();
            pickTrailSeconds(sec);
        }
        function onKey(e) {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
            else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); apply(); }
        }
        secInput.addEventListener('input', function () { refresh('seconds'); });
        frameInput.addEventListener('input', function () { refresh('frames'); });
        document.addEventListener('keydown', onKey, true);
        modal.querySelector('#trailCustomCancel').addEventListener('click', close);
        applyBtn.addEventListener('click', apply);
        refresh();
        secInput.focus();
        secInput.select();
    }

    // ============================================
    // Tracks Menu Handlers
    // ============================================

    document.getElementById('menuNewTrack').addEventListener('click', function () {
        closeMenus();
        showCreateModal('track');
    });

    document.getElementById('menuRenameTrack').addEventListener('click', function () {
        closeMenus();
        showRenameModal('track');
    });

    document.getElementById('menuDeleteTrack').addEventListener('click', function () {
        closeMenus();
        showDeleteModal('track');
    });

    // Track/identity helpers are now top-level functions (above setupMenus)

    // "Assign Track" / "Assign Identity" were removed from the Track menu UI.
    // Per-instance track/identity assignment now lives in the Instance panel
    // dropdowns (ui/info-panel.js). The reusable assignment helpers
    // (assignTrackToSelected / assignIdentityToSelected) remain exported from
    // ui/identity-assignment.js.

    document.getElementById('menuSwapTracks').addEventListener('click', function () {
        closeMenus();
        if (!state.session || state.session.tracks.length < 2) { setStatus('Need at least 2 tracks', 'warning'); return; }
        var trackList = state.session.tracks.map(function (t, i) { return (i + 1) + '. ' + t; }).join('\n');
        var a = parseInt(prompt('Swap track A?\n\n' + trackList + '\n\nEnter number:')) - 1;
        if (isNaN(a) || a < 0 || a >= state.session.tracks.length) return;
        var b = parseInt(prompt('Swap with track B?\n\n' + trackList + '\n\nEnter number:')) - 1;
        if (isNaN(b) || b < 0 || b >= state.session.tracks.length || b === a) return;

        var frameStart = parseInt(prompt('Start frame (1-indexed):', state.currentFrame + 1)) - 1;
        var frameEnd = parseInt(prompt('End frame (1-indexed, or 0 for all):', 0)) - 1;
        if (frameEnd < 0) frameEnd = state.totalFrames;

        var count = swapTracks(a, b, frameStart, frameEnd);
        setStatus('Swapped ' + state.session.tracks[a] + ' ↔ ' + state.session.tracks[b] +
            ' (' + count.toLocaleString('en-US') + ' instances, frames ' + (frameStart + 1).toLocaleString('en-US') + '–' + (frameEnd + 1).toLocaleString('en-US') + ')', 'success');
        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        if (timeline) timeline.refreshTracks(state.session);
    });

    // ============================================
    // Identity Menu Handlers
    // ============================================

    document.getElementById('menuNewIdentity').addEventListener('click', function () {
        closeMenus();
        showCreateModal('identity');
    });

    document.getElementById('menuRenameIdentity').addEventListener('click', function () {
        closeMenus();
        showRenameModal('identity');
    });

    document.getElementById('menuDeleteIdentity').addEventListener('click', function () {
        closeMenus();
        showDeleteModal('identity');
    });

    // Set Env / Clear Env buttons on 3D viewport
    document.getElementById('btnSetEnv').addEventListener('click', async function (e) {
        e.stopPropagation();
        if (!viewport3d || !state.session) return;

        var session = state.session;
        var cameras = session.cameras;

        // Use cached env groups if available (skip re-parse + re-triangulate)
        if (session._envGroups && session._envGroups.length > 0) {
            if (session.envSkeleton) {
                var saved = viewport3d.skeleton;
                viewport3d.skeleton = session.envSkeleton;
                viewport3d.setEnvironment(session._envGroups);
                viewport3d.skeleton = saved;
            } else {
                viewport3d.setEnvironment(session._envGroups);
            }
            document.getElementById('btnClearEnv').style.display = '';
            setStatus('Environment restored (' + session._envGroups.length + ' group(s))', 'success');
            return;
        }

        var envFiles = session._envFiles;
        if (!envFiles || Object.keys(envFiles).length === 0) {
            setStatus('No environment (.externals.) files found in session folder', 'warning');
            return;
        }
        if (cameras.length < 2) {
            setStatus('Need at least 2 cameras for env triangulation', 'warning');
            return;
        }

        showLoading('Loading environment...');

        // 1. Parse all env files, collecting instances per frame per camera
        var envSkeleton = null;
        var envRefusal = null;
        var envFrames = new Map();
        var totalInstances = 0;

        for (var camName in envFiles) {
            var files = envFiles[camName];
            for (var fi = 0; fi < files.length; fi++) {
                try {
                    var envData = await parseSlpH5(files[fi]);
                    if (envData.skeleton && !envSkeleton) envSkeleton = envData.skeleton;
                    if (envData.frames) {
                        for (var fri = 0; fri < envData.frames.length; fri++) {
                            var eFrame = envData.frames[fri];
                            var frameIdx = eFrame.frameIdx !== undefined ? eFrame.frameIdx : fri;
                            if (!envFrames.has(frameIdx)) envFrames.set(frameIdx, {});
                            var ef = envFrames.get(frameIdx);
                            if (!ef[camName]) ef[camName] = [];
                            if (eFrame.instances) {
                                for (var ii = 0; ii < eFrame.instances.length; ii++) {
                                    ef[camName].push(eFrame.instances[ii]);
                                    totalInstances++;
                                }
                            }
                        }
                    }
                } catch (err) {
                    console.error('[set-env] Failed to parse', files[fi].name, err);
                    if (isNewerSlpFormatError(err)) envRefusal = err;
                }
            }
        }

        // Not triangulated from whichever cameras' files happened to be readable.
        if (envRefusal) {
            hideLoading();
            setStatus(envRefusal.message, 'error');
            return;
        }

        if (totalInstances === 0) {
            hideLoading();
            setStatus('No instances found in env files', 'warning');
            return;
        }

        // 2. Group by track on first frame with 2+ cameras, triangulate
        var envGroups = [];
        var bestFrameIdx = null;
        for (var [fIdx, camMap] of envFrames) {
            if (Object.keys(camMap).length >= 2) { bestFrameIdx = fIdx; break; }
        }

        if (bestFrameIdx === null) {
            hideLoading();
            setStatus('Env instances need 2+ cameras on same frame', 'warning');
            return;
        }

        var frameCamMap = envFrames.get(bestFrameIdx);
        var trackBuckets = {};
        for (var cn in frameCamMap) {
            var insts = frameCamMap[cn];
            for (var i = 0; i < insts.length; i++) {
                var tid = insts[i].trackIdx !== undefined ? insts[i].trackIdx : 0;
                if (!trackBuckets[tid]) trackBuckets[tid] = {};
                if (!trackBuckets[tid][cn]) {
                    trackBuckets[tid][cn] = new Instance(insts[i].points || [], tid, 'predicted', insts[i].score || 1.0);
                }
            }
        }

        for (var tidStr in trackBuckets) {
            var bucket = trackBuckets[tidStr];
            var bucketCamNames = Object.keys(bucket);
            if (bucketCamNames.length < 2) continue;
            var group = new InstanceGroup(Date.now() + parseInt(tidStr), parseInt(tidStr)); // identityId = trackIdx for backwards compat
            for (var bci = 0; bci < bucketCamNames.length; bci++) {
                group.addInstance(bucketCamNames[bci], bucket[bucketCamNames[bci]]);
            }
            var groupCams = cameras.filter(function (c) { return bucketCamNames.indexOf(c.name) >= 0; });
            if (groupCams.length < 2) continue;
            // Brand-new group (built from the environment file's instances), so
            // there is no prior method to preserve — take the user's Settings
            // choice rather than hardcoding DLT. This 3D is displayed in the
            // viewport, and "displayed == exported" has to start at the solve.
            var result = triangulateAndReproject(group, groupCams,
                { method: resolveTriangulationMethod(group) });
            group.points3d = result.points3d;
            group.triangulationMethod = result.method;
            if (someValidPoint3d(group.points3d)) {
                envGroups.push(group);
            }
        }

        hideLoading();

        if (envGroups.length === 0) {
            setStatus('Could not triangulate environment', 'warning');
            return;
        }

        // Cache on session for instant re-use
        session._envGroups = envGroups;
        if (envSkeleton) {
            session.envSkeleton = new Skeleton(
                envSkeleton.name || 'env_skeleton',
                envSkeleton.nodes || [],
                envSkeleton.edges || []
            );
        }

        // 3. Set env skeleton on viewport and display
        if (session.envSkeleton) {
            var savedSkeleton = viewport3d.skeleton;
            viewport3d.skeleton = session.envSkeleton;
            viewport3d.setEnvironment(envGroups);
            viewport3d.skeleton = savedSkeleton;
        } else {
            viewport3d.setEnvironment(envGroups);
        }

        document.getElementById('btnClearEnv').style.display = '';
        setStatus('Environment set: ' + envGroups.length + ' group(s) from ' +
            Object.keys(envFiles).length + ' cameras', 'success');
    });

    document.getElementById('btnClearEnv').addEventListener('click', function (e) {
        e.stopPropagation();
        if (viewport3d) viewport3d.clearEnvironment();
        document.getElementById('btnClearEnv').style.display = 'none';
        setStatus('Environment cleared', 'success');
    });

    document.getElementById('menuToggle3D').addEventListener('click', function () {
        closeMenus();
        toggle3DViewport();
    });

    document.getElementById('menuToggleTimeline').addEventListener('click', function () {
        closeMenus();
        toggleTimeline();
    });

    document.getElementById('menuToggleInfo').addEventListener('click', function () {
        closeMenus();
        toggleInfoPanel();
    });

    // View ▸ Native Resolution (1:1). The tick is refreshed each time the menu
    // opens rather than pushed on every zoom: whether it is on is derived from
    // the views (a wheel zoom that snaps to 1:1 turns it on, one that leaves
    // turns it off), so asking at open time cannot go stale.
    document.getElementById('menuNativeResolution').addEventListener('click', function () {
        closeMenus();
        if (videoController) videoController.toggleNativeResolution();
    });
    var viewMenuEl = document.querySelector('.menu-item[data-menu="view"]');
    if (viewMenuEl) {
        viewMenuEl.addEventListener('click', function () {
            var check = document.querySelector('#menuNativeResolution .trail-check');
            if (check) check.textContent = (videoController && videoController.nativeResolutionActive()) ? '✓' : '';
            var cageCheck = document.querySelector('#menuAlignToCage .trail-check');
            if (cageCheck) cageCheck.textContent = alignToCageEnabled() ? '✓' : '';
        });
    }

    // View ▸ Align 3D View to Cage: stand the 3D view on the session's campy
    // cage floor (ui/view-frame-3d.js). Browser-local; on by default.
    document.getElementById('menuAlignToCage').addEventListener('click', function () {
        closeMenus();
        var on = !alignToCageEnabled();
        setAlignToCage(on);
        if (viewport3d) {
            viewport3d.setViewFrame(activeViewFrame());
            viewport3d.fitToScene();
        }
        var hasCage = !!(state.session && state.session.campyCage);
        var msg = on
            ? (hasCage ? '3D view stands on the cage floor' : 'Align 3D View to Cage is on: this session has no cage, so the 3D view keeps the calibration\'s frame')
            : '3D view shows the calibration\'s own frame';
        // A Set Origin frame wins over both (Viewport3D.shownFrame).
        if (originState.frame) msg = (on ? 'Align 3D View to Cage is on' : 'Align 3D View to Cage is off')
            + ': the origin you set stays in front until you reset it';
        setStatus(msg, 'info');
    });

    document.getElementById('menuResetView').addEventListener('click', function () {
        closeMenus();
        if (viewport3d) viewport3d.resetCamera();
    });

    document.getElementById('menuFitScene').addEventListener('click', function () {
        closeMenus();
        if (viewport3d) viewport3d.fitToScene();
    });

    document.getElementById('menuDefinePlanes').addEventListener('click', function () {
        closeMenus();
        togglePlaneMode();
    });

    document.getElementById('menuAlignViews').addEventListener('click', function () {
        closeMenus();
        showAlignViewsModal();
    });

    document.getElementById('menuNewProject').addEventListener('click', function () {
        closeMenus();
        newProject();
    });

    document.getElementById('menuSaveProject').addEventListener('click', function () {
        closeMenus();
        quickSave();
    });

    document.getElementById('menuSaveAs').addEventListener('click', function () {
        closeMenus();
        saveAs();
    });

    document.getElementById('menuSaveCompact').addEventListener('click', function () {
        closeMenus();
        saveCompactCopy();
    });

    document.getElementById('menuLoadProject').addEventListener('click', async function () {
        closeMenus();
        if (window.showOpenFilePicker) {
            try {
                var handles = await window.showOpenFilePicker({
                    types: [{
                        description: 'Project Files',
                        accept: {
                            'application/x-hdf5': ['.slp', '.h5'],
                            'application/json': ['.json']
                        }
                    }]
                });
                if (handles.length === 0) { setStatus('No file selected', 'warning'); return; }
                var file = await handles[0].getFile();
                // The loader adopts the handle (File ▸ Save's target) only once it
                // replaces the open project: a cancelled load keeps the old one.
                // Awaited, so the embedded-images check below sees the new project.
                await handleLoadProject(file, saveTargetHandle(handles[0], file));
            } catch (e) {
                if (e.name === 'AbortError') { setStatus('Cancelled', 'warning'); return; }
                handleLoadProject();
            }
            // Never a file with images no session holds: a save leaves them out, so it would
            // destroy them. The next Save asks where to save instead.
            if (state.embeddedImagesLeftOut > 0) state.slpFileHandle = null;
        } else {
            handleLoadProject();
        }
    });

    document.getElementById('menuOpenDemo').addEventListener('click', function () {
        closeMenus();
        loadDemoProject();
    });

    document.getElementById('menuSessionFolderWizard').addEventListener('click', function () {
        closeMenus();
        showSessionModeModal(true).then(function (mode) {
            if (!mode) return;
            localStorage.setItem('sessionFolderType', mode);
            setStatus('Session folder type set to: ' + mode, 'success');
        });
    });

    document.getElementById('menuLoadVideos').addEventListener('click', function () {
        closeMenus();
        handleLoadVideos();
    });

    document.getElementById('menuLoadCalibration').addEventListener('click', function () {
        closeMenus();
        handleLoadCalibration();
    });

    document.getElementById('menuLoadSessionFolder').addEventListener('click', function () {
        closeMenus();
        loadSingleSessionFromCache();
    });

    document.getElementById('menuLoadMultiSessionFolder').addEventListener('click', function () {
        closeMenus();
        handleLoadMultiSession();
    });

    document.getElementById('menuLoadSlp').addEventListener('click', async function () {
        closeMenus();
        if (state.session) {
            handleAddSlp();
        } else {
            setStatus('Pick SLP file...', 'warning');
            // Use File System Access API if available to get a handle for save-back
            if (window.showOpenFilePicker) {
                try {
                    var handles = await window.showOpenFilePicker({
                        types: [{
                            description: 'SLEAP Labels',
                            accept: { 'application/x-hdf5': ['.slp', '.h5'] }
                        }]
                    });
                    if (handles.length === 0) { setStatus('No file selected', 'warning'); return; }
                    var file = await handles[0].getFile();
                    await handleLoadSlpFile(file, saveTargetHandle(handles[0], file));   // awaited: see menuLoadProject
                } catch (e) {
                    if (e.name === 'AbortError') { setStatus('Cancelled', 'warning'); return; }
                    // Fallback to input picker
                    var slpFiles = await pickFiles({ accept: '.slp,.h5' });
                    if (slpFiles.length === 0) { setStatus('No file selected', 'warning'); return; }
                    handleLoadSlpFile(slpFiles[0]);
                }
                if (state.embeddedImagesLeftOut > 0) state.slpFileHandle = null;   // see menuLoadProject
            } else {
                var slpFiles = await pickFiles({ accept: '.slp,.h5' });
                if (slpFiles.length === 0) { setStatus('No file selected', 'warning'); return; }
                handleLoadSlpFile(slpFiles[0]);
            }
        }
    });

    document.getElementById('menuLoadPoints3dH5').addEventListener('click', function () {
        closeMenus();
        handleLoadPoints3dH5();
    });

    document.getElementById('menuLoadSkeletonMenu').addEventListener('click', function () {
        closeMenus();
        document.getElementById('btnLoadSkeleton').click();
    });

    document.getElementById('menuHotkeys').addEventListener('click', showHotkeysHelp);

    // Calibrate menu: calibrat3 (browser-based multi-camera ChArUco calibration)
    // is a separate static app, not a panel inside luc3d, so we link out to it.
    document.getElementById('menuCalibrateNewTab').addEventListener('click', function () {
        closeMenus();
        window.open('https://talmolab.github.io/calibrat3/', '_blank', 'noopener');
    });

    document.getElementById('menuSaveSkeleton').addEventListener('click', function () {
        closeMenus();
        document.getElementById('btnSaveSkeleton').click();
    });

    document.getElementById('menuExportLabels').addEventListener('click', function () {
        closeMenus();
        // `exportLabels` became async when it started streaming through a windowed
        // sweep (luc3d #195) — catch here so a failure surfaces instead of becoming
        // an unhandled rejection.
        Promise.resolve(exportLabels()).catch(function (e) {
            console.error('[menuExportLabels] export failed:', e);
        });
    });

    // Deprecated: "Export 2D SLP (All Views)" was removed from the File menu.
    // The handler and showSlpExportAllModal are retained but no longer wired.
    // document.getElementById('menuExportSlp').addEventListener('click', function () {
    //     closeMenus();
    //     if (state.sessions.length === 0) { setStatus('No sessions to export', 'error'); return; }
    //     showSlpExportAllModal();
    // });

    // "Export SLEAP File" (single-camera modal, showSlpExportModal) was replaced
    // in the File menu by "Export SLEAP File Per Session". showSlpExportModal is
    // retained (still exported) but no longer wired.
    document.getElementById('menuExportSlpPerSession').addEventListener('click', function () {
        closeMenus();
        if (!state.sessions || state.sessions.length === 0) { setStatus('No sessions to export', 'error'); return; }
        showSlpExportPerSessionModal();
    });

    document.getElementById('menuExportSlpByCam').addEventListener('click', function () {
        closeMenus();
        if (!state.sessions || state.sessions.length === 0) { setStatus('No sessions to export', 'error'); return; }
        showSlpExportByCamModal();
    });

    document.getElementById('menuExportOverlayVideo').addEventListener('click', function () {
        closeMenus();
        if (!state.session) { setStatus('No session to export', 'error'); return; }
        showOverlayExportModal();
    });

    document.getElementById('menuExportVideo3d').addEventListener('click', function () {
        closeMenus();
        if (!state.session) { setStatus('No session to export', 'error'); return; }
        showExport3DVideoModal();
    });

    document.getElementById('menuExportPoints3dH5').addEventListener('click', function () {
        closeMenus();
        if (!state.session) { setStatus('No session to export', 'error'); return; }
        exportPoints3dH5();
    });

    document.getElementById('menuExportReprojH5').addEventListener('click', function () {
        closeMenus();
        if (!state.session) { setStatus('No session to export', 'error'); return; }
        exportReprojH5();
    });

    document.getElementById('menuExportCalib').addEventListener('click', function () {
        closeMenus();
        if (!state.session) { setStatus('No session to export', 'error'); return; }
        const toml = exportCalibrationTOML(state.session.cameras);
        downloadTOML(toml, 'calibration.toml');
        setStatus('Calibration exported', 'success');
    });

    function closeMenus() {
        document.querySelectorAll('.menu-dropdown').forEach(function (d) {
            d.style.display = 'none';
        });
        document.querySelectorAll('.toolbar-dropdown').forEach(function (d) {
            d.style.display = 'none';
        });
        activeMenu = null;
    }
}

export function unlinkGroup(group) {
    if (!state.session) return;
    var frameIdx = state.currentFrame;

    if (!group) {
        if (interactionManager && interactionManager.selectedInstanceGroup) {
            group = interactionManager.selectedInstanceGroup;
        } else {
            return;
        }
    }

    // Clear selection if this group is selected
    if (interactionManager && interactionManager.selectedInstanceGroup === group) {
        interactionManager.clearSelection();
    }

    var trackName = state.session.tracks[group.identityId] || 'Track ' + group.identityId;
    state.session.unlinkGroup(frameIdx, group);
    purgeTriangulationDataForGroup(frameIdx, group);
    setStatus('Unlinked ' + trackName, 'success');

    // Refresh everything
    updateTimelineForFrame(frameIdx);
    if (viewport3d) {
        var groups = getInstanceGroupsForFrame(frameIdx);
        viewport3d.setFrame(groups);
    }
    drawAllOverlays(state.currentFrame);
    updateInfoPanel();
}

/**
 * Context-sensitive Group action shared by the toolbar Group button and the
 * Shift+G shortcut, so the key does exactly what the button does:
 *  - a grouped instance selected (not mid-assignment) → ungroup it
 *  - in assignment mode with ≥2 picked → create the group
 *  - in assignment mode with <2 → cancel assignment mode
 *  - otherwise → enter assignment mode
 */
export function performGroupButtonAction() {
    if (!interactionManager) return;
    // Ungroup: a grouped instance is selected and we're not mid-assignment.
    if (interactionManager.selectedInstanceGroup && !interactionManager.selectedReprojected && !interactionManager.assignmentMode) {
        unlinkGroup(interactionManager.selectedInstanceGroup);
        return;
    }
    if (interactionManager.assignmentMode && interactionManager.assignmentSelection.length >= 2) {
        interactionManager._createGroupFromAssignment();
    } else if (interactionManager.assignmentMode) {
        interactionManager.setAssignmentMode(false);
    } else {
        interactionManager.setAssignmentMode(true);
    }
}

/**
 * Show context menu for an InstanceGroup row.
 */
export function showGroupContextMenu(x, y, group) {
    var menu = document.getElementById('groupContextMenu');
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
    menu.style.display = 'block';
    menu._targetGroup = group;
}

export function hideGroupContextMenu() {
    var menu = document.getElementById('groupContextMenu');
    menu.style.display = 'none';
    menu._targetGroup = null;
}

// ============================================
// UI Setup
// ============================================

// --- Video-less playback (skeleton + imported 3D points) ---------------------
// A timer-driven frame stepper used when there is no videoController to drive
// native playback. Steps through [0, totalFrames-1] at state.fps, rendering
// each frame's overlays + 3D viewport via navigateToFrame.
var _noVideoPlayTimer = null;

function stopNoVideoPlayback() {
    if (_noVideoPlayTimer) { clearTimeout(_noVideoPlayTimer); _noVideoPlayTimer = null; }
    state.isPlaying = false;
    onPlaybackStateChange(false);
}

function startNoVideoPlayback() {
    if ((state.totalFrames || 1) <= 1) return;
    state.isPlaying = true;
    onPlaybackStateChange(true);
    var tick = function () {
        if (!state.isPlaying) return;
        var fps = state.fps && state.fps > 0 ? state.fps : 30;  // re-read so FPS edits apply
        var next = state.currentFrame + 1;
        if (next >= state.totalFrames) { stopNoVideoPlayback(); return; }  // stop at last frame
        navigateToFrame(next);
        _noVideoPlayTimer = setTimeout(tick, 1000 / fps);
    };
    var fps0 = state.fps && state.fps > 0 ? state.fps : 30;
    _noVideoPlayTimer = setTimeout(tick, 1000 / fps0);
}

function toggleNoVideoPlayback() {
    if (_noVideoPlayTimer) { stopNoVideoPlayback(); return; }
    if (state.currentFrame >= (state.totalFrames - 1)) navigateToFrame(0);  // restart from 0 at the end
    startNoVideoPlayback();
}

// --- Instance copy / paste (Cmd/Ctrl+C / Cmd/Ctrl+V) -------------------------
// Copy the selected UserInstance in the focused view to the in-app clipboard as
// a skeleton-agnostic, name-keyed snapshot. Works on either a grouped selection
// (the instance in the last-interacted view) or a selected unlinked instance.
function copySelectedInstance() {
    if (!interactionManager || !state.session || !state.session.skeleton) {
        setStatus('No instance selected to copy', 'warning');
        return;
    }
    var inst = null;
    var viewName = null;
    if (interactionManager.selectedUnlinked) {
        inst = interactionManager.selectedUnlinked.instance;
        viewName = interactionManager.selectedUnlinked.cameraName;
    } else if (interactionManager.selectedInstanceGroup) {
        var grp = interactionManager.selectedInstanceGroup;
        viewName = interactionManager.lastInteractedView;
        inst = viewName ? grp.getInstance(viewName) : null;
        if (!inst) {
            // Focused view has no instance in this group — fall back to any view.
            var cams = grp.cameraNames;
            if (cams.length) { viewName = cams[0]; inst = grp.getInstance(viewName); }
        }
    }
    if (!inst || !viewName) {
        setStatus('No instance selected to copy', 'warning');
        return;
    }

    var skel = state.session.skeleton;
    var pointsByName = {};
    for (var i = 0; i < skel.nodes.length; i++) {
        // hasPoint/getX/getY instead of getPoint: the boxed row would be
        // thrown away immediately (the clipboard entry gets its own array).
        pointsByName[skel.nodes[i]] = {
            point: inst.hasPoint(i) ? [inst.getX(i), inst.getY(i)] : null,
            occluded: inst.isOccluded(i)
        };
    }
    setInstanceClipboard({
        compatKey: skel.compatibilityKey(),
        pointsByName: pointsByName,
        sourceView: viewName,
        sourceFrame: state.currentFrame
    });
    setStatus('UserInstance copied in Video ' + viewName + ' Frame ' + (state.currentFrame + 1).toLocaleString('en-US'), 'success');
}

// Paste the clipboard instance into the focused video at the current frame,
// reusing the exact copied coordinates (may land out-of-bounds if the target
// video has different dimensions). Only allowed when the target session's
// skeleton matches the copied one (same node names + edges, any ordering);
// points are remapped into the target skeleton's node order by name.
function pasteInstance() {
    if (!interactionManager || !state.session || !state.session.skeleton) return;
    var clip = getInstanceClipboard();
    if (!clip) { setStatus('Nothing to paste', 'warning'); return; }

    var skel = state.session.skeleton;
    if (skel.compatibilityKey() !== clip.compatKey) {
        setStatus('Paste not supported for different skeletons!', 'error');
        return;
    }

    var targetView = interactionManager.lastInteractedView;
    if (!targetView && state.views && state.views.length) targetView = state.views[0].name;
    if (!targetView) { setStatus('No video to paste into', 'warning'); return; }

    var points = skel.nodes.map(function (name) {
        var entry = clip.pointsByName[name];
        return (entry && entry.point) ? [entry.point[0], entry.point[1]] : null;
    });

    // Reuse the smart-add path: targets lastInteractedView at the current frame,
    // creates a 'user' instance, fires onUserInstanceCreated, and redraws.
    interactionManager._addNewInstance(points);
    setStatus('UserInstance pasted in Video ' + targetView + ' Frame ' + (state.currentFrame + 1).toLocaleString('en-US'), 'success');
}

export function setupUI() {
    // Hand focus back to the document after a POINTER activates a checkbox,
    // radio or button, so the key it shares with a shortcut goes to the
    // shortcut. Clicking the User checkbox used to leave it focused, which made
    // spacebar toggle it instead of playing the video and — because every
    // keydown guard read `tagName === 'INPUT'` — killed every other shortcut
    // too (issue #163). Keyboard focus is left alone: Tab to the checkbox and
    // Space still toggles it.
    installFocusRelease(document);

    // Transport controls
    document.getElementById('btnFirst').addEventListener('click', function () { if (!hasRealVideo()) stopNoVideoPlayback(); navigateToFrame(0); });
    document.getElementById('btnPrev').addEventListener('click', function () { if (!hasRealVideo()) stopNoVideoPlayback(); navigateToFrame(state.currentFrame - 1); });
    document.getElementById('btnPlay').addEventListener('click', function () {
        if (!hasRealVideo()) { toggleNoVideoPlayback(); return; }
        if (state.isPlaying) { videoController.pausePlayback(); return; }
        // Pre-load frames before starting playback for lazy sessions
        if (state.session && state.session.lazyLoader) {
            showLoading('Loading frames...');
            batchLoadLazyFrames(state.currentFrame, LAZY_PLAYBACK_AHEAD).then(function () {
                hideLoading();
                if (videoController) videoController.startPlayback();
            }).catch(function(e) { hideLoading(); });
        } else {
            videoController.togglePlayback();
        }
    });
    document.getElementById('btnNext').addEventListener('click', function () { if (!hasRealVideo()) stopNoVideoPlayback(); navigateToFrame(state.currentFrame + 1); });
    document.getElementById('btnLast').addEventListener('click', function () { if (!hasRealVideo()) stopNoVideoPlayback(); navigateToFrame(state.totalFrames - 1); });

    // Timeline toggle button — fully collapse / expand the timeline.
    document.getElementById('timelineToggleBtn').addEventListener('click', function () {
        toggleTimeline();
    });

    // Seekbar scrubbing (delegates to current videoController)
    (function () {
        var isDragging = false;
        var seekbar = document.getElementById('seekbar');

        // [0,1] along the bar -> 0-based frame. Shared with the hover tooltip
        // so it names exactly the frame a click there would seek to.
        var frameAtFraction = function (fraction) {
            return Math.round(fraction * (state.totalFrames - 1));
        };
        // A possible-ID-switch tick under the cursor (ui/seekbar-markers.js) wins: a click or
        // drag there lands on that exact frame, and the tooltip names it.
        var getFrameFromEvent = function (e) {
            var rect = seekbar.getBoundingClientRect();
            var frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            var m = seekbarMarkerAt(frac, rect.width);
            return m ? m.frame : frameAtFraction(frac);
        };
        installSeekbarMarkers(document.getElementById('seekbarMarks'), state.totalFrames,
            document.getElementById('seekbarSuggestionMarks'));
        // The time ruler under the bar (ui/seekbar-ticks.js).
        installSeekbarTicks(document.getElementById('seekbarRuler'), {
            getTotalFrames: function () { return state.totalFrames; },
            getFps: function () { return state.fps; },
        });

        // Hover tooltip with the frame (and timestamp) under the cursor (#142).
        installSeekbarTooltip(seekbar, {
            frameAtFraction: frameAtFraction,
            getTotalFrames: function () { return state.totalFrames; },
            getFps: function () { return state.fps; },
            markerAt: function (frac, widthPx) {
                var m = seekbarMarkerAt(frac, widthPx);
                return m ? { frame: m.frame, text: describeSwitchMarker(m) } : null;
            },
            hoverLine: document.getElementById('seekbarHoverLine'),
            // The selected view at that frame: the solo view, else the active
            // pane's (.video-selected), else the first — not lastInteractedView,
            // which follows the pointer across whichever views it passed on its
            // way down to the bar.
            preview: installSeekbarPreview(seekbar, {
                getView: function () {
                    if (state.viewMode === 'single' && state.views[state.singleViewIndex]) return state.views[state.singleViewIndex];
                    return getActiveView() || state.views[0] || null;
                },
            }),
        });

        var _seekThrottle = { lastRender: 0, timer: null, pendingFrame: null };

        // A click or drag on the bar leaves the video playing or paused, as it
        // was. A scrub always stops playback (the play loop and the scrub must
        // not fight over the frame), so a press that began while playing plays
        // on from the new position on release. `resumePending` counts too: a
        // second click before the first one's resume has started is still a
        // click on a playing video.
        var resumeOnRelease = false;

        seekbar.addEventListener('mousedown', function (e) {
            isDragging = true;
            resumeOnRelease = state.isPlaying || !!(videoController && videoController.resumePending);
            if (!hasRealVideo() && state.isPlaying) stopNoVideoPlayback();
            var frame = getFrameFromEvent(e);
            updateSeekbarVisual(frame);
            _seekThrottle.lastRender = performance.now();
            if (videoController) videoController.scrubToFrame(frame);
            e.preventDefault();
        });

        document.addEventListener('mousemove', function (e) {
            if (!isDragging) return;
            var frame = getFrameFromEvent(e);
            updateSeekbarVisual(frame);
            _seekThrottle.pendingFrame = frame;
            var now = performance.now();
            if (now - _seekThrottle.lastRender >= 100) {
                _seekThrottle.lastRender = now;
                if (_seekThrottle.timer) { clearTimeout(_seekThrottle.timer); _seekThrottle.timer = null; }
                if (videoController) videoController.scrubToFrame(frame);
            } else if (!_seekThrottle.timer) {
                _seekThrottle.timer = setTimeout(function () {
                    _seekThrottle.timer = null;
                    _seekThrottle.lastRender = performance.now();
                    if (videoController && _seekThrottle.pendingFrame !== null) {
                        videoController.scrubToFrame(_seekThrottle.pendingFrame);
                    }
                }, 100 - (now - _seekThrottle.lastRender));
            }
            e.preventDefault();
        });

        document.addEventListener('mouseup', function () {
            if (isDragging) {
                isDragging = false;
                // Cancel any pending throttled render and immediately render final frame
                if (_seekThrottle.timer) { clearTimeout(_seekThrottle.timer); _seekThrottle.timer = null; }
                if (_seekThrottle.pendingFrame !== null && videoController) {
                    videoController.scrubToFrame(_seekThrottle.pendingFrame);
                    _seekThrottle.pendingFrame = null;
                }
                if (resumeOnRelease) {
                    resumeOnRelease = false;
                    if (!hasRealVideo()) startNoVideoPlayback();
                    else if (videoController) videoController.resumeAfterScrub(function (frame) {
                        // A lazy project hydrates the frames ahead first, as Play does.
                        if (state.session && state.session.lazyLoader) {
                            return batchLoadLazyFrames(frame, LAZY_PLAYBACK_AHEAD);
                        }
                    });
                }
            }
        });
    })();

    // Video navigation keyboard shortcuts (delegates to current videoController)
    // Enter key dismisses any visible dismiss button
    document.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter') return;
        if (shouldIgnoreShortcut(e)) return;
        var btn = document.querySelector('button[data-dismiss]:not([style*="display:none"])');
        if (btn && btn.offsetParent !== null) {
            e.preventDefault();
            btn.click();
        }
    });

    // --- Video Rotation (Shift + R + Arrow chord) ---
    var _rotState = { active: false, direction: 0, lastTime: 0, rafId: 0, view: null, drawnDeg: null };
    var _rKeyDown = false; // tracks the `R` modifier for the rotation chord

    document.addEventListener('keydown', function (e) {
        if (shouldIgnoreShortcut(e)) return;
        if (e.code === 'KeyR') _rKeyDown = true;
    });
    document.addEventListener('keyup', function (e) {
        if (e.code === 'KeyR') _rKeyDown = false;
    });

    function getActiveView() {
        if (!paneManager || !paneManager.api) return null;
        var ap = paneManager.api.activePanel;
        if (!ap) return null;
        var r = panelRenderers.get(ap.id);
        if (!r) return null;
        var vn = r.getViewName();
        for (var i = 0; i < state.views.length; i++) {
            if (state.views[i].name === vn) return state.views[i];
        }
        return null;
    }

    /**
     * Redraw the overlays if this gesture has crossed into a new whole degree.
     * `_rotState.drawnDeg` is what the labels on screen were last drawn for;
     * null means "nothing drawn yet this gesture", so the first call always
     * paints.
     */
    function redrawForRotationDegree(view) {
        var deg = Math.round(view.rotation || 0);
        if (_rotState.drawnDeg === deg) return;
        _rotState.drawnDeg = deg;
        drawAllOverlays(state.currentFrame);
    }

    function rotationLoop(now) {
        if (!_rotState.active) return;
        var view = getActiveView();
        if (!view) { _rotState.active = false; return; }
        var dt = (now - _rotState.lastTime) / 1000;
        var degrees = 60 * dt * _rotState.direction;
        // `view.rotation` keeps the FRACTIONAL value so the animation stays
        // smooth; the session store takes the rounded degree (see
        // `clampRotationSetting`). Persisted on keyup, not per frame — see the
        // handler below.
        view.rotation = clampRotation((view.rotation || 0) + degrees);
        _rotState.lastTime = now;
        // The CSS transform is the cheap part and gets every frame, so the video
        // stays smooth. The overlays cost a full redraw, so they are spent only
        // when the WHOLE DEGREE changes — which is the granularity labels are
        // drawn at (`Math.round(view.rotation)` in ui/rendering.js), so a skipped
        // redraw could not have changed a label's angle anyway. Before issue
        // #162 this loop redrew nothing at all and waited for keyup; it has to
        // repaint now, or the labels would spin with the video for the whole
        // gesture and only snap upright when the key came up.
        if (videoController) videoController.applyZoom(view);
        syncRotationUI(view);
        redrawForRotationDegree(view);
        _rotState.rafId = requestAnimationFrame(rotationLoop);
    }

    document.addEventListener('keydown', function (e) {
        if (shouldIgnoreShortcut(e)) return;
        if (e.shiftKey && _rKeyDown && !e.ctrlKey && !e.metaKey && !e.altKey &&
            (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
            e.preventDefault();
            var view = getActiveView();
            if (!view) return;
            var dir = e.key === 'ArrowRight' ? 1 : -1;
            if (!_rotState.active) {
                view.rotation = clampRotation((view.rotation || 0) + dir);
                if (videoController) videoController.applyZoom(view);
                syncRotationUI(view);
                _rotState.drawnDeg = null;   // new gesture: force the first paint
                redrawForRotationDegree(view);
                _rotState.active = true;
                _rotState.direction = dir;
                _rotState.lastTime = performance.now();
                // Remember which view this gesture is rotating so keyup persists
                // the right one even if the active pane changed meanwhile.
                _rotState.view = view;
                _rotState.rafId = requestAnimationFrame(rotationLoop);
            }
            return;
        }
    });

    document.addEventListener('keyup', function (e) {
        if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Shift' || e.code === 'KeyR') && _rotState.active) {
            _rotState.active = false;
            if (_rotState.rafId) { cancelAnimationFrame(_rotState.rafId); _rotState.rafId = 0; }
            // Commit the gesture's final angle to the session ONCE, here, rather
            // than on every animation frame — rotation is project state saved
            // into the .slp, and a 60 Hz markDirty() would be pure churn.
            var rotated = _rotState.view;
            _rotState.view = null;
            if (rotated) {
                var finalDeg = setSessionRotation(state.session, rotated.name, rotated.rotation);
                // Snap the view off the fractional animation value onto the
                // integer the session actually stored, so what renders after the
                // gesture is exactly what a reopen will render.
                rotated.rotation = finalDeg;
                if (videoController) videoController.applyZoom(rotated);
                syncRotationUI(rotated);
                markDirty();
            }
            // Redraw overlays once at the final rotation angle. Unconditional,
            // not via `redrawForRotationDegree`: keyup SNAPS `view.rotation`
            // off its fractional animation value onto the integer the session
            // stored, and that integer is usually the one already drawn — but
            // the frame may have advanced, or the snap may have moved the angle
            // by up to half a degree, so this is the one paint that must not be
            // skipped.
            _rotState.drawnDeg = null;
            drawAllOverlays(state.currentFrame);
        }
    });

    document.addEventListener('keydown', function (e) {
        if (shouldIgnoreShortcut(e)) return;
        // Shift+R+Arrow is the rotation chord — don't also step frames. Checked
        // BEFORE the video-less branch below, not just inside the real-video
        // one: this guard used to sit after that branch's `return`, so on a
        // project with no decoder (skeleton + imported 3D points) every arrow
        // press of the chord both rotated the view AND advanced the frame.
        if (e.shiftKey && _rKeyDown) return;
        if (!hasRealVideo()) {
            // Video-less project (skeleton + imported 3D points): support frame
            // stepping + play/pause over the points3d duration even though
            // there's no decoder. The suggested-frame keys (Opt+Shift+← / →) are
            // the catalog dispatcher's: not a frame step too.
            if (matchesBinding('prevSuggestedFrame', e) || matchesBinding('nextSuggestedFrame', e)) return;
            switch (e.key) {
                case 'ArrowRight': e.preventDefault(); stopNoVideoPlayback(); navigateToFrame(state.currentFrame + 1); break;
                case 'ArrowLeft': e.preventDefault(); stopNoVideoPlayback(); navigateToFrame(state.currentFrame - 1); break;
                case 'Home': e.preventDefault(); stopNoVideoPlayback(); navigateToFrame(0); break;
                case 'End': e.preventDefault(); stopNoVideoPlayback(); navigateToFrame(state.totalFrames - 1); break;
                case ' ': e.preventDefault(); if (!e.repeat) toggleNoVideoPlayback(); break;
            }
            return;
        }

        // Shift+0: View ▸ Native Resolution (1:1) on / off — the `0` that
        // resets zoom, shifted. Matched by physical key: Shift+0 is ')' on a
        // US layout and something else elsewhere.
        if (e.code === 'Digit0' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            videoController.toggleNativeResolution();
            return;
        }

        switch (e.key) {
            case 'ArrowRight':
                if (e.shiftKey) return; // Shift+Arrow is unbound
                e.preventDefault();
                if (e.altKey) { seekToLabeledFrame(1); }
                else { videoController.scrubToFrame(state.currentFrame + 1); }
                break;
            case 'ArrowLeft':
                if (e.shiftKey) return; // Shift+Arrow is unbound
                e.preventDefault();
                if (e.altKey) { seekToLabeledFrame(-1); }
                else { videoController.scrubToFrame(state.currentFrame - 1); }
                break;
            case ' ':
                e.preventDefault();
                // One press, one toggle. A key held past the system's repeat
                // delay sends repeated keydowns, and each used to toggle again,
                // so a slightly long press started Play and stopped it at once.
                // A remote desktop (sway's repeat starts at 125 ms there) made
                // an ordinary tap long enough.
                if (e.repeat) break;
                if (state.isPlaying) { videoController.pausePlayback(); }
                else if (state.session && state.session.lazyLoader) {
                    batchLoadLazyFrames(state.currentFrame, LAZY_PLAYBACK_AHEAD).then(function () {
                        if (videoController) videoController.startPlayback();
                    });
                } else { videoController.togglePlayback(); }
                break;
            case 'Home':
                e.preventDefault();
                videoController.scrubToFrame(0);
                break;
            case 'End':
                e.preventDefault();
                videoController.scrubToFrame(state.totalFrames - 1);
                break;
            case '+':
            case '=':
                e.preventDefault();
                videoController.zoomAllVideos(1.2);
                break;
            case '-':
            case '_':
                e.preventDefault();
                videoController.zoomAllVideos(1 / 1.2);
                break;
            case '0':
                e.preventDefault();
                videoController.resetAllZoom();
                break;
        }
    });

    // Additional keyboard shortcuts
    // (Info-panel `i` and 3D-viewport `\` toggles are now catalog-dispatched and
    // rebindable — see the setHandler('toggleInfoPanel'/'toggle3D') calls.)

    // --- Identity & Track hotkeys ---
    document.addEventListener('keydown', function (e) {
        if (shouldIgnoreShortcut(e)) return;

        // Identity assignment: Alt+1-9 (Option on a Mac) — works on groups AND
        // unlinked. By key code: Option+digit types another character on a
        // Mac. The bare digits pick a pose (selectPose1-9, as in SLEAP).
        if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code >= 'Digit1' && e.code <= 'Digit9') {
            if (!state.session || !interactionManager) return;
            var selectedGroup = interactionManager.selectedInstanceGroup;
            var selectedUl = interactionManager.selectedUnlinked;
            if (!selectedGroup && !selectedUl) return; // Nothing selected
            e.preventDefault();
            var identityNum = parseInt(e.code.replace('Digit', '')) - 1;
            while (state.session.identities.length <= identityNum) {
                state.session.addIdentity('id_' + state.session.identities.length);
            }
            var identity = state.session.identities[identityNum];
            assignIdentityToSelected(identity.id, identity.name);
            return;
        }

        // Track assignment: Shift+1 through Shift+9 — works on groups AND unlinked
        if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.code >= 'Digit1' && e.code <= 'Digit9') {
            e.preventDefault();
            if (!state.session || !interactionManager) return;
            var selectedGroup = interactionManager.selectedInstanceGroup;
            var selectedUl = interactionManager.selectedUnlinked;
            if (!selectedGroup && !selectedUl) {
                setStatus('Select an instance first', 'warning');
                return;
            }
            var newTrackIdx = parseInt(e.code.replace('Digit', '')) - 1;
            var trackName = state.session.tracks[newTrackIdx] || 'track_' + newTrackIdx;
            if (selectedGroup) {
                // Swap-assign per camera with propagation
                var totalProp = 0;
                for (var [camName, inst] of selectedGroup.instances) {
                    totalProp += swapAssignTrack(state.currentFrame, camName, inst, newTrackIdx, state.session);
                }
                state.session.assignIdentityToGroup(selectedGroup, newTrackIdx);
                setStatus('Set track to ' + trackName + (totalProp > 0 ? ' (swapped ' + totalProp + ')' : ''), 'success');
            } else if (selectedUl) {
                // Swap-assign with propagation (same as assignTrackToSelected)
                var propagated = swapAssignTrack(state.currentFrame, selectedUl.cameraName, selectedUl.instance, newTrackIdx, state.session);
                setStatus('Set track to ' + trackName + (propagated > 0 ? ' (propagated ' + propagated + ')' : ''), 'success');
            }
            drawAllOverlays(state.currentFrame);
            updateInfoPanel();
            if (timeline) timeline.refreshTracks(state.session);
            return;
        }
    });

    // Attach runtime handlers for the centrally-dispatched keyboard actions
    // declared in the settings catalog (ui/settings.js). Their bindings are the
    // source of truth and are editable via Settings ▸ Keyboard Shortcuts; the
    // dedicated dispatcher below resolves each keydown to its action.
    function toggleVisCheckbox(id) {
        var cb = document.getElementById(id);
        if (cb) { cb.checked = !cb.checked; cb.dispatchEvent(new Event('change', { bubbles: true })); }
    }
    setHandler('nextSuggestion', function () { stepSuggestionNav(1); });
    setHandler('prevSuggestion', function () { stepSuggestionNav(-1); });
    // The suggested FRAMES, every view at once, in the list's order (ui/suggested-frame-nav.js).
    setHandler('nextSuggestedFrame', function () { stepToSuggestedFrame(1, jumpToSuggestedFrame); });
    setHandler('prevSuggestedFrame', function () { stepToSuggestedFrame(-1, jumpToSuggestedFrame); });
    setHandler('toggleUser', function () { toggleVisCheckbox('visUser'); });
    setHandler('togglePredicted', function () { toggleVisCheckbox('visPredicted'); });
    setHandler('toggleReproj', function () { toggleVisCheckbox('visReprojections'); });
    setHandler('toggleErrors', function () { toggleVisCheckbox('visErrors'); });
    setHandler('toggleOutlines', function () { toggleVisCheckbox('visOutlines'); });
    setHandler('flagOutline', function () { flagOutlineUnderPointer(); });
    setHandler('outlineBrush', function () { toggleOutlineBrush(); });
    setHandler('singleViewMode', function () { enterSingleViewMode(); showViewIndicator(); });
    setHandler('gridMode', function () { setGridMode(); showViewIndicator(); });
    // Triangulate uses the Settings default method (DLT/BA).
    setHandler('triangulate', function () { triangulateCurrentFrame(getDefaultTriangulationMethod()); });
    setHandler('addInstance', function () { if (interactionManager) interactionManager._addNewInstance(); });
    setHandler('ungroup', function () {
        if (interactionManager && interactionManager.selectedInstanceGroup) {
            unlinkGroup(interactionManager.selectedInstanceGroup);
        }
    });
    // Group shortcut (Shift+G): do exactly what the toolbar Group button does.
    setHandler('group', performGroupButtonAction);
    setHandler('showHotkeys', function () { showHotkeysHelp(); });
    // Standard single-action shortcuts, now catalog-dispatched (and rebindable).
    setHandler('openSettings', function () { showSettingsModal(); });
    setHandler('openTrackingWizard', function () { showSettingsModal('wizard'); });
    setHandler('loadSession', function () { loadSingleSessionFromCache(); });
    setHandler('addInstanceSmart', function () { addNewInstanceSmart(); });
    setHandler('copyInstance', copySelectedInstance);
    setHandler('pasteInstance', pasteInstance);
    // Cmd/Ctrl+Z: undo the last Shift+click mark-done (pose/pose-done.js), the
    // one pose edit with an undo. The outline brush takes Cmd/Ctrl+Z first
    // while it is out (its capture-phase listener).
    setHandler('undoMarkPoseDone', function () {
        if (!interactionManager || !state.session) return;
        var res = interactionManager.undoMarkPoseDone();
        if (!res.undone) {
            setStatus('Nothing to undo: only the last Shift+click (mark done) can be undone, on its frame, before the pose is edited');
            return;
        }
        markDirty();
        if (timeline) timeline.setFrameModified(state.currentFrame, true);
        drawAllOverlays(state.currentFrame);
        setStatus('Undid mark done in ' + res.viewName + ': ' + res.count.toLocaleString('en-US') +
            ' node' + (res.count === 1 ? '' : 's') + ' untouched again', 'success');
    });
    setHandler('trackFrame', function () { trackCurrentFrame(); });
    setHandler('trackAll', function () { trackAll(); });
    setHandler('findMatch', function () {
        if (interactionManager && (interactionManager.selectedUnlinked || interactionManager.selectedInstanceGroup)) {
            findMatchForSelected();
        }
    });
    setHandler('toggleInfoPanel', function () { toggleInfoPanel(); });
    setHandler('toggle3D', function () { toggle3DViewport(); });
    // Same call the View ▸ Define Planes menu item makes, so entering and
    // leaving the mode is one code path however it is triggered — `exitPlaneMode`
    // has unwinding to do (Set Origin Mode, the angle dialog, the toolbar lock)
    // and a second entry point would be a second place to forget it.
    setHandler('definePlanes', function () { togglePlaneMode(); });
    setHandler('modelCheckNext', function () { stepModelCheck(1); });
    setHandler('modelCheckPrev', function () { stepModelCheck(-1); });

    // Picking a pose by keyboard, as in SLEAP 1.6.5 (ui/pose-pick.js): 1-9
    // select the Nth pose drawn in the view, ` the next one. The view is the
    // one under the pointer, else the solo view, else the active pane.
    function poseKeyView() {
        if (!interactionManager) return null;
        var names = state.views.map(function (v) { return v.name; });
        var lv = interactionManager.lastInteractedView;
        if (interactionManager.lastCursorPos && lv && names.indexOf(lv) >= 0) return lv;
        if (state.viewMode === 'single' && state.views[state.singleViewIndex]) return state.views[state.singleViewIndex].name;
        var av = getActiveView();
        if (av) return av.name;
        if (lv && names.indexOf(lv) >= 0) return lv;
        return names.length ? names[0] : null;
    }
    // Edit Group mode takes clicks on poses as membership edits, not as
    // selections, so the keys pick nothing there.
    function poseKeysBlocked() {
        if (!interactionManager || !interactionManager.editGroupMode) return false;
        setStatus('Finish editing the group first (Enter), or cancel it (Esc)', 'info');
        return true;
    }
    function afterPosePick(entry, view, what) {
        if (!entry) {
            setStatus('No ' + what + ' in ' + view, 'info');
            return;
        }
        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
    }
    for (var _pk = 1; _pk <= 9; _pk++) {
        (function (n) {
            setHandler('selectPose' + n, function () {
                var view = poseKeyView();
                if (!view || !state.session || poseKeysBlocked()) return;
                afterPosePick(interactionManager.selectPoseByNumber(view, n), view, 'pose ' + n);
            });
        })(_pk);
    }
    setHandler('selectNextPose', function () {
        var view = poseKeyView();
        if (!view || !state.session || poseKeysBlocked()) return;
        afterPosePick(interactionManager.selectNextPose(view), view, 'pose');
    });

    // Single dispatcher for catalog-driven shortcuts. Runs before the structural
    // handlers below; if a catalog action matches it consumes the event.
    document.addEventListener('keydown', function (e) {
        if (dispatchEvent(e)) e.preventDefault();
    });

    // Single-view ("solo") mode: up / down step through the view strip's order,
    // wrapping at both ends. Deliberately NOT catalog-dispatched — that
    // dispatcher preventDefault()s every binding it matches, which would swallow
    // the arrow keys app-wide including in grid mode, where they are unbound.
    document.addEventListener('keydown', function (e) {
        if (shouldIgnoreShortcut(e)) return;
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
        if (state.viewMode !== 'single') return;
        if (e.key === 'ArrowUp') { e.preventDefault(); cycleSingleView(-1); }
        else if (e.key === 'ArrowDown') { e.preventDefault(); cycleSingleView(1); }
    });

    // --- New keyboard shortcuts (Prompt 36) ---
    document.addEventListener('keydown', function (e) {
        // Ctrl+S / Cmd+S = Quick Save (kept as a dedicated handler so it works
        // even while typing in a field; not catalog-rebindable).
        if (e.key === 's' && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
            e.preventDefault();
            quickSave();
            return;
        }
        // NOTE: Settings (Mod+,), Tracking Wizard (Mod+I), Load session (Mod+O),
        // Add-instance-smart (Mod+Shift+I), Track Frame (Shift+T), Track All
        // (Mod+Shift+T) and Find Match (f) are now catalog-dispatched and
        // rebindable — their handlers are attached via setHandler() above and run
        // through dispatchEvent(). Mod+J / Mod+Shift+J still belong to the
        // timeline handler (`ui/timeline-controller.js`).

        // --- Plain key shortcuts (skip when typing in inputs or any modifier held) ---
        if (shouldIgnoreShortcut(e)) return;
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;

        switch (e.key) {
            case 'Enter': {
                // Click the visible Continue/Group button in any active modal/toast
                var continueBtn = null;
                ['tfContinue', 'manualAssignGroup'].forEach(function (id) {
                    if (continueBtn) return;
                    var btn = document.getElementById(id);
                    if (btn && btn.offsetParent !== null) continueBtn = btn;
                });
                if (continueBtn) {
                    e.preventDefault();
                    continueBtn.click();
                }
                break;
            }
            // NO `case '?'` here. This switch is behind
            // `if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;`, and
            // `?` is Shift+/ on a US layout — so the case could never run, and on a
            // layout where `?` is unshifted it would have opened a SECOND copy on
            // top of the catalog dispatcher's. `showHotkeys` is dispatched from
            // ACTION_CATALOG (see `setHandler('showHotkeys', ...)` above), which is
            // also what makes it rebindable.

            case 'Escape': {
                // Click the visible Cancel button in any active modal/toast
                var cancelBtn = null;
                ['tfCancel', 'manualAssignCancel'].forEach(function (id) {
                    if (cancelBtn) return;
                    var btn = document.getElementById(id);
                    if (btn && btn.offsetParent !== null) cancelBtn = btn;
                });
                if (cancelBtn) {
                    e.preventDefault();
                    cancelBtn.click();
                }
                break;
            }
            // Other plain-key shortcuts (visibility toggles, view modes,
            // triangulate, add-instance, ungroup, help, …) are handled by the
            // catalog dispatcher installed above (ui/settings.js dispatchEvent).
        }
    });

    // Zoom handlers for each view (track to avoid duplicates)
    if (videoController) {
        for (const view of state.views) {
            if (!view._zoomSetup) {
                view._zoomSetup = true;
                videoController.initZoom(view);
                const cell = view.canvas.closest('.video-cell');
                if (cell) videoController.setupZoomHandlers(view, cell);
            }
        }
    }

    // ============================================
    // Visibility Tab
    // ============================================

    // Slider value display + redraw (throttled to ~10fps during drag)
    function setupVisSlider(sliderId, valId, format) {
        var slider = document.getElementById(sliderId);
        var val = document.getElementById(valId);
        if (!slider || !val) return;
        var lastRender = 0;
        var throttleTimer = null;
        function updateLabel() {
            if (format === 'alpha') {
                val.textContent = (parseInt(slider.value) / 100).toFixed(1);
            } else if (format === 'pct') {
                val.textContent = slider.value + '%';
            } else if (format === 'float') {
                val.textContent = parseFloat(slider.value).toFixed(2);
            } else {
                val.textContent = slider.value;
            }
        }
        slider.addEventListener('input', function() {
            updateLabel();
            var now = performance.now();
            if (now - lastRender >= 100) {
                lastRender = now;
                drawAllOverlays(state.currentFrame);
            } else if (!throttleTimer) {
                throttleTimer = setTimeout(function() {
                    throttleTimer = null;
                    lastRender = performance.now();
                    drawAllOverlays(state.currentFrame);
                }, 100 - (now - lastRender));
            }
        });
        slider.addEventListener('change', function() {
            updateLabel();
            if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = null; }
            drawAllOverlays(state.currentFrame);
        });
    }

    setupVisSlider('visUserNodeSize', 'visUserNodeSizeVal');
    setupVisSlider('visUserEdgeWeight', 'visUserEdgeWeightVal');
    setupVisSlider('visUserEdgeTrans', 'visUserEdgeTransVal', 'alpha');
    setupVisSlider('visUserLabelSize', 'visUserLabelSizeVal');
    setupVisSlider('visUserLabelAlpha', 'visUserLabelAlphaVal', 'float');
    setupVisSlider('visPredNodeSize', 'visPredNodeSizeVal');
    setupVisSlider('visPredEdgeWeight', 'visPredEdgeWeightVal');
    setupVisSlider('visPredEdgeTrans', 'visPredEdgeTransVal', 'alpha');
    setupVisSlider('visReprojNodeSize', 'visReprojNodeSizeVal');
    setupVisSlider('visReprojEdgeWeight', 'visReprojEdgeWeightVal');
    setupVisSlider('visReprojEdgeTrans', 'visReprojEdgeTransVal', 'alpha');
    setupVisSlider('visReprojBrightness', 'visReprojBrightnessVal', 'pct');
    setupVisSlider('visReprojLabelSize', 'visReprojLabelSizeVal');
    setupVisSlider('visReprojLabelAlpha', 'visReprojLabelAlphaVal', 'float');
    setupVisSlider('visSymmetryEdgeWeight', 'visSymmetryEdgeWeightVal');

    // Symmetry edges come from the node names, so a skeleton without left/right
    // names draws nothing: say so, or the toggle looks broken.
    var symmetryToggle = document.getElementById('visSymmetryEdges');
    if (symmetryToggle) {
        symmetryToggle.addEventListener('change', function() {
            drawAllOverlays(state.currentFrame);
            if (!symmetryToggle.checked || !state.session || !state.session.skeleton) return;
            var nPairs = symmetryEdgesFor(state.session.skeleton).length;
            setStatus(nPairs > 0
                ? 'Symmetry edges: ' + nPairs.toLocaleString('en-US') + (nPairs === 1 ? ' pair' : ' pairs')
                : 'Symmetry edges: no left/right node pairs to add in this skeleton',
                nPairs > 0 ? 'info' : 'warning');
        });
    }
    setupVisSlider('visOutlineFill', 'visOutlineFillVal', 'pct');
    // Animal outlines: what is painted only, plus the Outlines tab's on/off line.
    var visOutlinesEl = document.getElementById('visOutlines');
    if (visOutlinesEl) visOutlinesEl.addEventListener('change', function () {
        drawAllOverlays(state.currentFrame);
        refreshOutlinePanel();
    });

    // The drag magnifier: turning it off hides one still showing.
    var visDragMagnifierEl = document.getElementById('visDragMagnifier');
    if (visDragMagnifierEl) visDragMagnifierEl.addEventListener('change', function () {
        if (!visDragMagnifierEl.checked) hideDragMagnifiers();
    });

    // Checkbox toggles. `visUnlinkedBadge` only changes what is PAINTED — it
    // cannot hide the instance a selection points at, so the deselect sweep below
    // is a no-op for it; it rides along purely for the redraw.
    ['visLegend', 'visUser', 'visPredicted', 'visReprojections', 'visErrors',
     'visUnlinkedBadge'].forEach(function(id) {
        var el = document.getElementById(id);
        if (el) {
            el.addEventListener('change', function() {
                // Deselect if selected instance type is now hidden
                if (interactionManager && interactionManager.selectedInstanceGroup) {
                    var showUser = document.getElementById('visUser').checked;
                    var showPredicted = document.getElementById('visPredicted').checked;
                    var showReproj = document.getElementById('visReprojections').checked;
                    if (interactionManager.selectedReprojected && !showReproj) {
                        interactionManager.clearSelection();
                    } else if (!interactionManager.selectedReprojected) {
                        var firstInst = interactionManager.selectedInstanceGroup.instances.values().next().value;
                        if (firstInst) {
                            var t = firstInst.type || 'user';
                            if ((t === 'user' && !showUser) || (t === 'predicted' && !showPredicted)) {
                                interactionManager.clearSelection();
                            }
                        }
                    }
                }
                drawAllOverlays(state.currentFrame);
            });
        }
    });

    // The `Planes` section: the annotated planes and their nodes, in 2D and in
    // 3D. Wired apart from the block above because they need BOTH repaints —
    // `drawAllOverlays` for the 2D overlays and `syncPlanes3D` for the 3D
    // scene, which is rebuilt rather than redrawn — and because no selection
    // can point at a plane, so the deselect sweep above has nothing to do here
    // (`interactionManager.selectedPlane` is a Defining-Plane-Mode selection,
    // and in that mode all four toggles are overridden on anyway).
    var planeVisCheckIds = Object.keys(PLANE_VIS_IDS).map(function(k) {
        return PLANE_VIS_IDS[k];
    });
    planeVisCheckIds.forEach(function(id) {
        var el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', function() {
            drawAllOverlays(state.currentFrame);
            syncPlanes3D();
        });
    });

    // Line style buttons
    document.querySelectorAll('.line-style-btn').forEach(function(btn) {
        btn.addEventListener('click', function() {
            var container = btn.closest('.line-style-options');
            container.querySelectorAll('.line-style-btn').forEach(function(b) { b.classList.remove('active'); });
            btn.classList.add('active');
            container.setAttribute('data-value', btn.getAttribute('data-style'));
            // 3D node style: rebuild the 3D skeleton with the new node geometry.
            if (container.id === 'vis3dNodeStyle') {
                if (viewport3d) {
                    viewport3d.skeletonNodeShape = btn.getAttribute('data-style');
                    var g3d = (typeof getInstanceGroupsForFrame === 'function')
                        ? getInstanceGroupsForFrame(state.currentFrame) : [];
                    viewport3d.setFrame(g3d);
                }
            }
            drawAllOverlays(state.currentFrame);
        });
    });

    // --- Visibility settings cache (localStorage) ---
    var VIS_CACHE_KEY = 'visibilitySettings';
    // Bumped when a default changes, so a value a browser cached under the OLD
    // default is not mistaken for a deliberate choice. Every control is saved on
    // any panel edit, so without this a changed default would never reach a
    // browser that had touched the panel. On restore, a blob older than a
    // version drops each key still holding that version's OLD default.
    var VIS_CACHE_VERSION = 3;
    var VIS_CACHE_OLD_DEFAULTS = [
        { v: 2, values: { visReprojBrightness: '100' } },
        { v: 3, values: { visReprojNodeSize: '16', visPredNodeSize: '20', visReprojLineStyle: 'dashed' } },
    ];
    var visSliderIds = [
        'visUserNodeSize', 'visUserEdgeWeight', 'visUserEdgeTrans',
        'visUserLabelSize', 'visUserLabelAlpha',
        'visPredNodeSize', 'visPredEdgeWeight', 'visPredEdgeTrans',
        'visReprojNodeSize', 'visReprojEdgeWeight', 'visReprojEdgeTrans',
        'visReprojBrightness', 'visReprojLabelSize', 'visReprojLabelAlpha',
        'vis3dLabelSize', 'vis3dSphereSize', 'vis3dPyramidLength',
        'vis3dNodeSize', 'vis3dEdgeWeight', 'vis3dBrightness',
        'visSymmetryEdgeWeight',
        'visOutlineFill',
    ];
    var visCheckIds = ['visLegend', 'visUser', 'visPredicted', 'visReprojections', 'visErrors',
        'visUnlinkedBadge', 'visSymmetryEdges', 'visOutlines', 'visDragMagnifier',
        'vis3dLabelShow', 'vis3dSphereShow', 'vis3dPyramidShow',
        'vis3dNodeShow', 'vis3dEdgeShow'].concat(planeVisCheckIds);
    var visStyleIds = [
        'visUserPreLineStyle', 'visUserPostLineStyle',
        'visPredPreLineStyle', 'visPredPostLineStyle',
        'visReprojLineStyle', 'visReprojNodeColor',
        'visUserNodeStyle', 'visPredNodeStyle', 'visReprojNodeStyle', 'vis3dNodeStyle',
    ];

    function saveVisSettings() {
        var data = {};
        visSliderIds.forEach(function(id) {
            var el = document.getElementById(id);
            if (el) data[id] = el.value;
        });
        visCheckIds.forEach(function(id) {
            var el = document.getElementById(id);
            if (el) data[id] = el.checked;
        });
        visStyleIds.forEach(function(id) {
            var el = document.getElementById(id);
            if (el) data[id] = el.getAttribute('data-value');
        });
        data._v = VIS_CACHE_VERSION;
        localStorage.setItem(VIS_CACHE_KEY, JSON.stringify(data));
    }

    function restoreVisSettings() {
        var raw = localStorage.getItem(VIS_CACHE_KEY);
        if (!raw) return;
        try { var data = JSON.parse(raw); } catch(e) { return; }
        VIS_CACHE_OLD_DEFAULTS.forEach(function(m) {
            if (data._v >= m.v) return;
            Object.keys(m.values).forEach(function(id) {
                if (String(data[id]) === m.values[id]) delete data[id];
            });
        });
        visSliderIds.forEach(function(id) {
            if (data[id] == null) return;
            var el = document.getElementById(id);
            if (el) {
                el.value = data[id];
                // Update paired display label
                var valEl = document.getElementById(id + 'Val');
                if (valEl) {
                    if (id.indexOf('LabelAlpha') >= 0) valEl.textContent = parseFloat(data[id]).toFixed(2);
                    else if (id.indexOf('Trans') >= 0) valEl.textContent = (parseInt(data[id]) / 100).toFixed(1);
                    else if (id.indexOf('Brightness') >= 0) valEl.textContent = data[id] + '%';
                    else valEl.textContent = data[id];
                }
            }
        });
        visCheckIds.forEach(function(id) {
            if (data[id] == null) return;
            var el = document.getElementById(id);
            if (el) el.checked = data[id];
        });
        visStyleIds.forEach(function(id) {
            if (!data[id]) return;
            var container = document.getElementById(id);
            if (!container) return;
            container.setAttribute('data-value', data[id]);
            container.querySelectorAll('.line-style-btn').forEach(function(b) {
                b.classList.toggle('active', b.getAttribute('data-style') === data[id]);
            });
        });
    }

    restoreVisSettings();

    // --- 3D Viewer visibility controls ---
    (function() {
        var camSizeIds = {
            'vis3dLabelSize': { prop: 'cameraLabelSize', parse: parseInt },
            'vis3dSphereSize': { prop: 'cameraSphereSize', parse: parseFloat },
            'vis3dPyramidLength': { prop: 'pyramidLength', parse: parseFloat },
        };
        var skelSizeIds = {
            'vis3dNodeSize': { prop: 'skeletonNodeSize', parse: parseFloat },
            'vis3dEdgeWeight': { prop: 'skeletonEdgeWeight', parse: parseFloat },
            // Entered as a percentage; the viewport takes a 0..1 factor.
            'vis3dBrightness': { prop: 'skeletonBrightness', parse: parseFloat, scale: 0.01 },
        };
        var showIds = {
            'vis3dLabelShow': { prop: 'showCameraLabels' },
            'vis3dSphereShow': { prop: 'showCameraSpheres' },
            'vis3dPyramidShow': { prop: 'showCameraPyramids' },
            'vis3dNodeShow': { prop: 'showSkeletonNodes' },
            'vis3dEdgeShow': { prop: 'showSkeletonEdges' },
        };
        function rebuildCams() {
            if (viewport3d) viewport3d.addCameraPyramids();
        }
        function rebuildSkel() {
            if (!viewport3d) return;
            var groups = typeof getInstanceGroupsForFrame === 'function'
                ? getInstanceGroupsForFrame(state.currentFrame) : [];
            viewport3d.setFrame(groups);
        }
        function parseVal(el, parseFn) {
            var v = el.value.trim() === '' ? 0 : parseFn(el.value);
            if (isNaN(v) || v < 0) v = 0;
            var step = parseFloat(el.step) || 1;
            v = Math.round(v / step) * step;
            // Fix floating-point noise
            var decimals = (step.toString().split('.')[1] || '').length;
            v = parseFloat(v.toFixed(decimals));
            el.value = v;
            return v;
        }
        // Enter to blur + stepper arrows on all 3D number inputs
        document.querySelectorAll('#tabVisibility table input[type="number"]').forEach(function(el) {
            if (!el.id.startsWith('vis3d')) return;
            el.addEventListener('keydown', function(e) {
                if (e.key === 'Enter') { e.preventDefault(); el.blur(); }
            });
        });
        document.querySelectorAll('.vis3d-stepper button').forEach(function(btn) {
            btn.addEventListener('click', function(e) {
                e.preventDefault();
                var input = btn.closest('span').parentElement.querySelector('input[type="number"]');
                if (!input) return;
                var step = parseFloat(input.step) || 1;
                var min = input.min !== '' ? parseFloat(input.min) : -Infinity;
                var max = input.max !== '' ? parseFloat(input.max) : Infinity;
                var cur = parseFloat(input.value) || 0;
                var val = btn.dataset.dir === 'up' ? cur + step : cur - step;
                if (val < min) val = min;
                if (val > max) val = max;
                if (val < 0) val = 0;
                var decimals = (step.toString().split('.')[1] || '').length;
                input.value = parseFloat(val.toFixed(decimals));
                input.dispatchEvent(new Event('input', { bubbles: true }));
            });
        });
        Object.keys(camSizeIds).forEach(function(id) {
            var el = document.getElementById(id);
            if (!el) return;
            el.addEventListener('input', function() {
                var val = parseVal(el, camSizeIds[id].parse);
                if (viewport3d) viewport3d[camSizeIds[id].prop] = val;
                rebuildCams();
                saveVisSettings();
            });
        });
        Object.keys(skelSizeIds).forEach(function(id) {
            var el = document.getElementById(id);
            if (!el) return;
            el.addEventListener('input', function() {
                var val = parseVal(el, skelSizeIds[id].parse);
                if (skelSizeIds[id].scale) val = Math.min(1, val * skelSizeIds[id].scale);
                if (viewport3d) viewport3d[skelSizeIds[id].prop] = val;
                rebuildSkel();
                saveVisSettings();
            });
        });
        Object.keys(showIds).forEach(function(id) {
            var el = document.getElementById(id);
            if (!el) return;
            el.addEventListener('change', function() {
                if (viewport3d) viewport3d[showIds[id].prop] = el.checked;
                if (id.indexOf('Node') >= 0 || id.indexOf('Edge') >= 0) rebuildSkel();
                else rebuildCams();
                saveVisSettings();
            });
        });
    })();

    // Hook save into all vis controls
    var visTab = document.getElementById('tabVisibility');
    if (visTab) {
        visTab.addEventListener('change', saveVisSettings);
        visTab.addEventListener('input', saveVisSettings);
    }
    document.querySelectorAll('.line-style-btn').forEach(function(btn) {
        btn.addEventListener('click', saveVisSettings);
    });

    // Sessions sidebar toggle
    var _sessionStripSavedWidth = null;
    document.getElementById('tbSessions').addEventListener('click', function () {
        var strip = document.getElementById('sessionStrip');
        var btn = document.getElementById('tbSessions');
        if (strip.classList.contains('session-strip-hidden')) {
            // Reveal: restore saved width
            strip.classList.remove('session-strip-hidden');
            if (_sessionStripSavedWidth) strip.style.width = _sessionStripSavedWidth;
            btn.classList.add('active');
        } else {
            // Hide: save current width, clear inline style so CSS class takes effect
            _sessionStripSavedWidth = strip.style.width || null;
            strip.style.width = '';
            strip.classList.add('session-strip-hidden');
            btn.classList.remove('active');
        }
    });

    // Hover-to-reveal: show sidebar when cursor hits left edge
    (function () {
        var hoverZone = document.createElement('div');
        hoverZone.id = 'sessionHoverZone';
        document.body.appendChild(hoverZone);
        hoverZone.addEventListener('mouseenter', function () {
            var strip = document.getElementById('sessionStrip');
            if (strip.classList.contains('session-strip-hidden')) {
                strip.classList.remove('session-strip-hidden');
                if (_sessionStripSavedWidth) strip.style.width = _sessionStripSavedWidth;
                document.getElementById('tbSessions').classList.add('active');
            }
        });
    })();

    // Session strip resize handle
    (function () {
        var handle = document.getElementById('sessionStripResize');
        var strip = document.getElementById('sessionStrip');
        var startX, startW;
        handle.addEventListener('mousedown', function (e) {
            e.preventDefault();
            startX = e.clientX;
            startW = strip.offsetWidth;
            handle.classList.add('dragging');
            strip.style.transition = 'none';
            function onMove(ev) {
                var newW = Math.max(40, startW + (ev.clientX - startX));
                strip.style.width = newW + 'px';
            }
            function onUp() {
                handle.classList.remove('dragging');
                strip.style.transition = '';
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
            }
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        });
    })();

    // Toolbar buttons
    document.getElementById('tbAddInstance').addEventListener('click', function () {
        // Sync selected view from active panel before creating instance
        if (interactionManager && paneManager && paneManager.api) {
            var ap = paneManager.api.activePanel;
            if (ap) {
                var r = panelRenderers.get(ap.id);
                if (r) interactionManager.lastInteractedView = r.getViewName();
            }
        }
        addNewInstanceSmart();
    });
    document.getElementById('tbDeleteInstance').addEventListener('click', function () {
        if (interactionManager) interactionManager._deleteSelected();
    });
    document.getElementById('btnPrevLabeled').addEventListener('click', function() { seekToLabeledFrame(-1); });
    document.getElementById('btnNextLabeled').addEventListener('click', function() { seekToLabeledFrame(1); });
    // Group button: toggle assignment mode, create group, or ungroup.
    // Shares performGroupButtonAction() with the Shift+G shortcut.
    document.getElementById('tbGroup').addEventListener('click', performGroupButtonAction);
    // Edit Group button
    document.getElementById('tbEditGroup').addEventListener('click', function () {
        if (!interactionManager) return;
        // If already in edit mode, finish
        if (interactionManager.editGroupMode) {
            finishEditGroup();
            return;
        }
        // Need a grouped instance selected
        var selectedGroup = interactionManager.selectedInstanceGroup;
        if (!selectedGroup) {
            setStatus('Error: No Grouped Instance Selected to Edit.', 'error');
            return;
        }
        // Block editing when a reprojected instance is selected
        if (interactionManager.selectedReprojected) {
            setStatus('Error: Cannot edit a reprojected instance.', 'error');
            return;
        }
        startEditGroup(selectedGroup);
    });
    // Triangulate / Triangulate All are split buttons: hovering reveals a menu
    // with DLT and Ref (shown purely via CSS :hover) for
    // picking a method explicitly, while *clicking the button itself* runs the
    // Settings default method. Choosing a menu item runs that specific method.
    // Implicit triangulation (the keyboard shortcut and the Edit menu) also uses
    // the Settings default method.
    // Temporal Smoothing (luc3d #134) — the post-triangulation pass behind the
    // toolbar button of that name, next to Triangulate All. `currentFrameOnly`
    // is its "This frame" item (`smoothFrame`): it reads only the frames within
    // the filter windows of the current one and writes that frame alone, with
    // the same values an All frames run would give it. `toggle` is the menu's
    // Remove smoothing / Restore smoothing: Remove puts back the 3D from before
    // smoothing on every frame and keeps the smoothed values
    // (`removeSmoothing`); Restore copies them back with no recompute, unless
    // the settings or the 3D changed since, when it smooths again with the
    // current settings in the removed run's scope (`restoreSmoothing`).
    //
    // Touches only `points3d` on the already-resident `session.instanceGroups`
    // — no 2D hydration, no lazy sweep (the adaptive method reads the members'
    // 2D for its covariances: resident, or straight from a lazy store). On the
    // main thread; All frames runs in steps (`smoothSessionAsync`) with the
    // shared progress card.
    var smoothingRunning = false;
    async function runTemporalSmoothing(currentFrameOnly, toggle) {
        var session = state.session;
        if (!session) { setStatus('No session loaded'); return; }
        if (smoothingRunning) return;

        var params = getSmoothingParams();
        var cfg = resolveSmoothingParams(params);
        // Frames a this-frame style run smooths (null = all frames), and the
        // frames whose info-panel results the write can leave stale.
        var frameList = currentFrameOnly ? [state.currentFrame] : null;
        var writeFrames = currentFrameOnly ? new Set([state.currentFrame]) : null;
        var resmooth = false;
        var stats, summary;
        if (toggle && hasSmoothed3d(session)) {
            // Remove: keep what it takes off, with the settings as they are
            // now, so Restore can tell whether they changed.
            var run = smoothingRunOf(session);
            stats = removeSmoothing(session, { scope: run ? run.scope : 'all', config: cfg });
            summary = 'Removed temporal smoothing from ' + stats.frames.toLocaleString('en-US') + ' pose' +
                (stats.frames === 1 ? '' : 's');
        } else if (toggle) {
            var back = restoreSmoothing(session, params);
            if (!back.restored && !back.stale) {
                setStatus('Nothing is smoothed');
                syncSmoothingButton();
                return;
            }
            if (back.restored) {
                writeFrames = new Set(back.smoothedFrames);
                summary = 'Restored temporal smoothing on ' + back.frames.toLocaleString('en-US') + ' pose' +
                    (back.frames === 1 ? '' : 's');
            } else {
                // The settings or the 3D changed since Remove: smooth again,
                // with the current settings, where the removed run did.
                resmooth = true;
                if (back.scope === 'frame') {
                    frameList = back.smoothedFrames;
                    writeFrames = new Set(frameList);
                }
            }
        }
        if (summary) {
            // Remove / Restore done above.
        } else if (!cfg.enabled) {
            // Both kernels off: put back the 3D from before any smoothing (each
            // run filters that, so this is the "window 0" result). With nothing
            // smoothed there is nothing to do, so point at the settings.
            stats = unsmoothSession(session, { writeFrames: writeFrames });
            if (stats.frames === 0) {
                setStatus(cfg.method === SMOOTH_METHOD_ADAPTIVE
                    ? 'Temporal smoothing is off — set a longest half-window above 0 in Settings ▸ Temporal Smoothing'
                    : 'Temporal smoothing is off — set a median or Gaussian window in Settings ▸ Temporal Smoothing');
                showSettingsModal('smoothing');
                syncSmoothingButton();
                return;
            }
            summary = 'Removed temporal smoothing from ' + stats.frames.toLocaleString('en-US') + ' pose' +
                (stats.frames === 1 ? '' : 's');
        } else {
            var described = describeSmoothingConfig(cfg);
            // Each run filters the 3D from before ANY smoothing
            // (`unsmoothedPoints3d`), so it replaces the last run, never stacks.
            // All frames shows the progress card at once and paints it before
            // the pass holds the thread. This frame reads a few dozen frames
            // (well under a millisecond), so it shows no card.
            if (frameList) {
                stats = { frames: 0, tracks: 0, points: 0, windowSum: 0, fallbackPoints: 0 };
                frameList.forEach(function (fi) {
                    var r = smoothFrame(session, params, fi);
                    stats.frames += r.frames;
                    stats.tracks = Math.max(stats.tracks, r.tracks);
                    if (r.points) {
                        stats.points += r.points;
                        stats.windowSum += r.meanWindow * r.points;
                        stats.fallbackPoints += r.fallbackPoints;
                    }
                });
                if (stats.points) stats.meanWindow = stats.windowSum / stats.points;
            } else {
                var title = { title: 'Temporal Smoothing', unit: 'poses', detail: described };
                smoothingRunning = true;
                try {
                    showLoadingProgress('Smoothing', 0, 1, title);
                    await yieldToPaint();
                    var pacer = createProgressPacer();
                    stats = await smoothSessionAsync(session, params, {
                        onProgress: async function (done, total) {
                            if (!pacer.due()) return;
                            showLoadingProgress('Smoothing', Math.round(done), total, title);
                            await pacer.yield();
                        },
                    });
                } finally {
                    smoothingRunning = false;
                    hideLoading();
                }
            }
            if (stats.frames === 0) {
                setStatus(currentFrameOnly
                    ? 'Temporal smoothing: nothing to smooth on this frame'
                    : 'Temporal smoothing: no triangulated tracks to smooth');
                syncSmoothingButton();
                return;
            }
            noteSmoothingScope(session, frameList ? 'frame' : 'all', cfg);
            // `frames` counts groups written: one pose per animal per frame.
            // The adaptive method also says how long its windows came out, and
            // how many points had too few views and took their node's sigma.
            var windowNote = '';
            if (cfg.method === SMOOTH_METHOD_ADAPTIVE && stats.points) {
                windowNote = '; mean window ' + stats.meanWindow.toFixed(1) + ' frames' +
                    (stats.fallbackPoints
                        ? ', ' + stats.fallbackPoints.toLocaleString('en-US') + ' of ' + stats.points.toLocaleString('en-US') +
                          ' points weighed by their node\'s spread (under 2 views)'
                        : '');
            }
            summary = 'Smoothed ' + stats.frames.toLocaleString('en-US') + ' pose' + (stats.frames === 1 ? '' : 's') +
                ' across ' + stats.tracks.toLocaleString('en-US') + ' track' + (stats.tracks === 1 ? '' : 's') +
                ' (' + described + windowNote + ')' +
                (resmooth ? ' — recomputed, since the settings or 3D changed after Remove smoothing' : '');
        }

        // The info panel's per-frame results still hold the pre-smoothing 3D
        // and errors of every group the pass wrote (its reprojections are now
        // null), and the reprojection fill APPENDS a fresh entry for each, so
        // drop the stale ones or the panel would average both. A this-frame
        // run (or a Restore) wrote only its frames, so only those can be stale.
        var staleFrames = writeFrames ? Array.from(writeFrames) : Array.from(state.triangulationResults.keys());
        staleFrames.forEach(function (fi) {
            var results = state.triangulationResults.get(fi);
            if (!results) return;
            var kept = results.filter(function (r) { return !r.group || !!r.group.reprojections; });
            if (kept.length === 0) state.triangulationResults.delete(fi);
            else if (kept.length !== results.length) state.triangulationResults.set(fi, kept);
        });

        markDirty();
        drawAllOverlays(state.currentFrame);
        // With no frame it would hand the 3D view frame `undefined`'s groups
        // (none) and blank the skeletons until the next frame change.
        update3DViewport(state.currentFrame);
        updateInfoPanel();
        syncSmoothingButton();
        setStatus(summary);
    }

    // Track ▾, Triangulate ▾ and Smooth ▾ share one shape
    // (index.html): a click on the button runs ALL frames; the hover menu has
    // This frame / All frames (Track: Frame range…), the action's quick
    // settings, and Settings…. The All frames item forwards to the button, so
    // the two can never differ (and a disabled button disables both). The other
    // items call `handlers[data-scope]`; a scope with no handler is wired
    // elsewhere — Track's button and This frame are pose/tracker.js's.
    function wireActionMenu(dropdownId, handlers) {
        var dropdown = document.getElementById(dropdownId);
        if (!dropdown) return;
        var button = dropdown.querySelector(':scope > .toolbar-btn');
        if (button && handlers.all) {
            button.addEventListener('click', function (e) {
                e.stopPropagation();
                handlers.all();
            });
        }
        dropdown.querySelectorAll('button.tri-dropdown-item[data-scope]').forEach(function (item) {
            var scope = item.getAttribute('data-scope');
            item.addEventListener('click', function (e) {
                e.stopPropagation();
                if (scope === 'all') { if (button) button.click(); return; }
                if (handlers[scope]) handlers[scope]();
            });
        });
    }

    // The Triangulate button's tooltip says which method it runs (#138); its
    // label stays a bare "Triangulate" to save toolbar width, and the menu's
    // Method radios show and set the method. All follow Settings ▸ Default
    // Triangulation, the one setting behind them (and behind `t`).
    function updateTriangulateButtonLabels() {
        var method = getDefaultTriangulationMethod();
        var long = method === 'ba' ? 'Ref (slower; helps when one view is clearly wrong)' : 'DLT (fast)';
        var btn = document.getElementById('tbTriangulateAll');
        if (btn) {
            btn.title = 'Triangulate all frames with instance groups, with ' + long + '. ' +
                'Hover for this frame, the method and the settings.';
        }
        var frameItem = document.getElementById('tbTriangulate');
        if (frameItem) frameItem.title = 'Triangulate the current frame (t), with ' + long;
        document.querySelectorAll('#triangulateDropdown input[name="tbTriMethod"]').forEach(function (r) {
            r.checked = r.value === method;
        });
    }
    updateTriangulateButtonLabels();
    onDefaultTriangulationMethodChange(updateTriangulateButtonLabels);
    document.querySelectorAll('#triangulateDropdown input[name="tbTriMethod"]').forEach(function (r) {
        r.addEventListener('change', function () {
            if (r.checked) setDefaultTriangulationMethod(r.value);
        });
    });

    // All frames: DLT keeps the existing "group by identity first" behavior; BA
    // triangulates every group with bundle adjustment (auto-grouping from
    // identities as needed). The DLT branch passes its method EXPLICITLY:
    // `groupByIdentityAndTriangulateAll` is GOVERNED by the method it is given
    // (or the default when given none).
    wireActionMenu('triangulateDropdown', {
        all: function () {
            // pose/triangulate-all-core.js `triangulateAllRoute` (the CLI reads it too).
            var route = triangulateAllRoute(getDefaultTriangulationMethod(), state.session);
            if (route === 'ba') {
                triangulateAllFrames('ba');
            } else if (route === 'identity') {
                groupByIdentityAndTriangulateAll('dlt');
            } else {
                triangulateAllFrames('dlt');
            }
        },
        frame: function () { triangulateCurrentFrame(getDefaultTriangulationMethod()); },
        settings: function () { showSettingsModal('triangulation'); },
    });

    // The Smooth menu's Method radios show and set Settings ▸ Temporal
    // Smoothing's Method (`smoothingMethod`), the one setting behind them, and
    // follow its Apply.
    function wireSmoothMethodRadios() {
        var radios = document.querySelectorAll('#smoothingDropdown input[name="tbSmoothMethod"]');
        function sync() {
            var m = getSmoothingParams().smoothingMethod === 1 ? '1' : '0';
            radios.forEach(function (r) { r.checked = r.value === m; });
        }
        radios.forEach(function (r) {
            r.addEventListener('change', function () {
                if (!r.checked) return;
                setSmoothingParams(Object.assign(getSmoothingParams(), { smoothingMethod: Number(r.value) }));
            });
        });
        sync();
        onSmoothingParamsChange(sync);
    }
    wireSmoothMethodRadios();

    // Temporal Smoothing; its blue state is `syncSmoothingButton`
    // (ui/smoothing-button.js).
    wireActionMenu('smoothingDropdown', {
        all: function () { runTemporalSmoothing(false); },
        frame: function () { runTemporalSmoothing(true); },
        toggle: function () { runTemporalSmoothing(false, true); },
        settings: function () { showSettingsModal('smoothing'); },
    });

    // Track: the button (Track All) and This frame are wired in pose/tracker.js.
    wireActionMenu('trackDropdown', {
        // `navigateToFrame` is injected rather than imported by the modal: it
        // lives in initialization.js, which imports THIS module, which imports
        // the modal — so importing it there would close the loop. Parks the
        // viewer on the last frame the run actually tracked.
        range: function () { showTrackRangeModal({ onTracked: navigateToFrame }); },
        settings: function () { showSettingsModal('wizard'); },
    });

    wireAnimalCountField();
    wireTailMarkField();
    wireReprojThresholdField();
    wireSkeletonCheckField();
    wireToolbarMenuKeys();

    // Context menu for instance groups
    document.getElementById('ctxUnlinkGroup').addEventListener('click', function () {
        var menu = document.getElementById('groupContextMenu');
        var group = menu._targetGroup;
        hideGroupContextMenu();
        if (group) unlinkGroup(group);
    });
    document.getElementById('ctxDeleteGroup').addEventListener('click', function () {
        var menu = document.getElementById('groupContextMenu');
        var group = menu._targetGroup;
        hideGroupContextMenu();
        if (group && state.session) {
            if (interactionManager && interactionManager.selectedInstanceGroup === group) {
                interactionManager.clearSelection();
            }
            // The store rows first, exactly as the Delete key does — on a lazy
            // project removing the group from memory alone is undone by the next
            // re-hydration or save (see `_deleteSelected`, ui/interaction.js).
            deleteTargetsFromStore(state.session, groupMemberTargets(state.currentFrame, group));
            state.session.removeInstanceGroup(state.currentFrame, group);
            markDirty();
            setStatus('Deleted group', 'success');
            updateTimelineForFrame(state.currentFrame);
            if (viewport3d) viewport3d.setFrame(getInstanceGroupsForFrame(state.currentFrame));
            drawAllOverlays(state.currentFrame);
            updateInfoPanel();
        }
    });

    // Add session button — create a fresh empty session directly (inherits the
    // shared project skeleton). The user then loads videos into it via
    // File ▸ Load Videos. Folder-based loading lives on the File menu
    // (Load Single/Multi-Session Folder).
    document.getElementById('btnAddSession').addEventListener('click', function() {
        handleEmptySession();
    });
    // Remove session button
    document.getElementById('btnRemoveSession').addEventListener('click', function() {
        removeSession(state.activeSessionIdx);
    });

    // Frame counter and FPS
    refreshReadoutTotals();
    document.getElementById('fpsDisplay').textContent = state.fps.toFixed(1) + ' fps';

    window.addEventListener('beforeunload', function(e) {
        if (state.isDirty) {
            e.preventDefault();
            e.returnValue = '';
        }
    });
}


// ============================================
// UI Updates
// ============================================

export function updateSeekbar(frameIdx) {
    if (frameIdx === undefined) frameIdx = state.currentFrame;
    updateSeekbarVisual(frameIdx);   // also writes the frame/time readout

    // Update the 3D viewport on EVERY frame, playback included, so the 3D
    // skeleton moves as smoothly as the video and its 2D overlays. This used to
    // be throttled to ~10 Hz during playback because `updateSkeleton` rebuilt
    // the whole Three.js scene (new materials + a new cylinder geometry per
    // edge) each call; it now moves pooled meshes in place (p95 0.1 ms), so the
    // throttle — which made the 3D view jump 6–7 frames at a time — is gone.
    update3DViewport(frameIdx);
}

export function updateSeekbarVisual(frameIdx) {
    const pct = state.totalFrames > 1 ? (frameIdx / (state.totalFrames - 1)) * 100 : 0;
    document.getElementById('seekbarProgress').style.width = pct + '%';
    document.getElementById('seekbarThumb').style.left = pct + '%';
    showReadoutFrame(frameIdx);
    setSeekbarMarkerFrames(state.totalFrames);       // no-op unless the frame count changed
    refreshSeekbarTicks();                           // no-op unless the frame count or FPS changed
    updateIdSwitchProgress(frameIdx);                // the ID Switches tab's selected-row bar (no-op without one)
    updateModelCheckFrame(frameIdx);                 // the selected prediction error's mark in its view (no-op without one)
}

export function onPlaybackStateChange(isPlaying) {
    const btn = document.getElementById('btnPlay');
    btn.textContent = isPlaying ? '\u275A\u275A' : '\u25B6';
    btn.classList.toggle('active', isPlaying);

    // Lazy H5: batch-load frames during playback
    if (state.session && state.session.lazyLoader) {
        if (isPlaying) {
            // Background batch loader: keeps LAZY_PLAYBACK_AHEAD frames hydrated
            // ahead of the playhead, and lets the eviction drop what playback
            // left behind (pose/lazy-residency.js) — without it every played
            // frame stayed resident and the heap grew for as long as the video
            // played. The lookahead was 5000 frames; eviction protects exactly
            // this window, so the two must stay in step.
            (async function lazyPlaybackLoader() {
                var session = state.session;
                if (!session || !session.lazyLoader) return;
                while (state.isPlaying && state.session === session) {
                    var cur = state.currentFrame;
                    var loaded = await batchLoadLazyFrames(cur, LAZY_PLAYBACK_AHEAD);
                    evictLazyFrames(cur);
                    if (loaded === 0) {
                        // All nearby frames loaded, wait before checking again
                        await new Promise(function(r) { setTimeout(r, 100); });
                    }
                }
            })();
        } else {
            // Stopped — ensure current frame data is loaded and overlays drawn
            ensureLazyFrameData(state.currentFrame).then(function () {
                drawAllOverlays(state.currentFrame);
            });
        }
    }
}

/**
 * Show/hide the info panel.
 *
 * The freed (or reclaimed) width goes to the VIDEO GRID and nothing else:
 * `.video-grid-section` is the only `flex: 1` child of `.main-content`, so
 * collapsing `#infoPanelWrapper` hands it the space automatically and the 3D
 * viewport keeps the width the user gave it. The two panels' sizes are
 * independent — toggling one never resizes the other.
 *
 * This used to hand the width to the 3D viewport explicitly, via
 * `viewport3dEl.style.width = offsetWidth + infoPanelWidth`, plus a temporary
 * `flex` lock on the video grid to stop it absorbing the space. Two bugs came
 * out of that. The visible one: with the 3D viewport COLLAPSED its
 * `offsetWidth` is 0, and an inline width beats the `.collapsed { width: 0 }`
 * rule — so hiding the info panel re-opened the hidden 3D viewport at ~300px
 * in the space the panel had just vacated. The subtler one: writing a pixel
 * width to a `width`-transitioned element on one side while the flex lock let
 * go on the other made the 3D viewport jitter on every info-panel toggle.
 */
export function toggleInfoPanel() {
    var wrapper = document.getElementById('infoPanelWrapper');
    var panel = document.getElementById('infoPanel');
    var isCollapsing = !wrapper.classList.contains('collapsed');

    if (isCollapsing) {
        // Park any dragged-in width (splitHandle2 writes inline width AND
        // min-width onto #infoPanel) so the `.collapsed .info-panel { width: 0 }`
        // rule can win — an inline width outranks it, which would leave a
        // "hidden" panel still holding its column. Same reason
        // `toggle3DViewport` parks `_savedWidth`.
        panel._savedWidth = panel.style.width || '';
        panel._savedMinWidth = panel.style.minWidth || '';
        panel.style.width = '';
        panel.style.minWidth = '';
        wrapper.classList.add('collapsed');
    } else {
        wrapper.classList.remove('collapsed');
        if (panel._savedWidth) panel.style.width = panel._savedWidth;
        if (panel._savedMinWidth) panel.style.minWidth = panel._savedMinWidth;
    }

    updateInfoPanelToggleBtn();
    if (!isCollapsing) refreshInfoPanelAfterShow();
}

/**
 * Rebuild the info panel after it becomes visible again, but only if a
 * refresh was actually skipped while it was hidden (`updateInfoPanel` /
 * `updateFrameInfo` mark it stale). Every populate function is a stateless
 * full rebuild from current `state`, so one call catches up on any number of
 * skipped ones — and skipping the call when nothing went stale avoids a
 * pointless full-session walk in `populateVideosTable`.
 */
export function refreshInfoPanelAfterShow() {
    if (!consumeInfoPanelStale()) return;
    updateInfoPanel();
}

// The two toolbar panel toggles (issue #151) carry short FIXED labels, "3D"
// and "Panel", and are highlighted (`.active`) while their panel is shown —
// the same kind of toggle as the Sessions button at the toolbar's left edge.
// The tooltip says what a click will do. They used to swap "Hide 3D View" /
// "Show 3D View" and "Hide Panel" / "Show Panel", which cost ~95px of toolbar
// width and needed each button pinned to its wider label so the swap did not
// shove its neighbour sideways; a fixed label cannot resize.
function syncPanelToggleBtn(btn, collapsed, what, key) {
    btn.classList.toggle('active', !collapsed);
    btn.setAttribute('aria-pressed', collapsed ? 'false' : 'true');
    btn.title = (collapsed ? 'Show ' : 'Hide ') + what + ' (' + key + ')';
}

export function updateInfoPanelToggleBtn() {
    var wrapper = document.getElementById('infoPanelWrapper');
    var btn = document.getElementById('infoPanelToggleBtn');
    if (wrapper && btn) syncPanelToggleBtn(btn, wrapper.classList.contains('collapsed'), 'info panel', 'I');
}

/**
 * Keep the toolbar's 3D-viewer toggle in sync with the panel's actual
 * collapse state (issue #151).
 *
 * The button is only one of three ways to toggle the viewport — the `\`
 * shortcut and View ▸ Toggle 3D Viewport are the others — so its state is
 * driven off the DOM rather than off whoever did the toggling.
 * `ui/layout-controls.js` also calls this from the `MutationObserver` that
 * already watches the container's class, which covers the initial state and
 * any collapse that happens without going through `toggle3DViewport`.
 */
export function update3DViewportToggleBtn() {
    var container = document.getElementById('viewport3dContainer');
    var btn = document.getElementById('viewport3dToggleBtn');
    if (container && btn) syncPanelToggleBtn(btn, container.classList.contains('collapsed'), '3D viewer', '\\');
}

/**
 * The prediction error review's layout: loading a report hides the 3D viewer and the
 * Timeline, so the video gets the room (the review steps through 2D labels);
 * Close brings back only what it hid, and only if it is still hidden. Either
 * can be reopened meanwhile with its own button. Nothing is stored.
 */
var _modelCheckHid = null;
function modelCheckReviewLayout(on) {
    if (on) {
        if (_modelCheckHid) return;
        _modelCheckHid = { timeline: collapseTimeline(), viewport3d: false };
        if (isViewport3DVisible()) { toggle3DViewport(); _modelCheckHid.viewport3d = true; }
    } else if (_modelCheckHid) {
        var tl = document.getElementById('timelineContainer');
        if (_modelCheckHid.timeline && tl && tl.classList.contains('collapsed')) toggleTimeline();
        if (_modelCheckHid.viewport3d && !isViewport3DVisible()) toggle3DViewport();
        _modelCheckHid = null;
    }
}

/**
 * Show/hide the 3D viewport.
 *
 * The width goes to (and comes back from) the video grid — `.video-grid-section`
 * is the only `flex: 1` child of `.main-content` — so the info panel keeps its
 * own width either way.
 *
 * Hiding also STOPS the 3D work, which is the point of the toggle: the user
 * hides the viewport either to reclaim screen space or to stop paying for 3D
 * rendering. `Viewport3D.setVisible(false)` pauses the render loop and defers
 * every scene rebuild; `update3DViewport` (pose/initialization.js) then skips
 * the per-frame update entirely, and won't create a WebGL context for a
 * collapsed panel. Re-showing replays the deferred work and re-syncs to the
 * current frame — the viewport itself is kept alive (not disposed) so the
 * user's orbit pose survives the round trip.
 */
export function toggle3DViewport() {
    const container = document.getElementById('viewport3dContainer');
    var isCollapsing = !container.classList.contains('collapsed');
    if (isCollapsing) {
        collapseViewport3D(viewport3d);
    } else {
        // Class off + width back FIRST: everything below reads the container's
        // collapse state (via ui/panel-visibility.js) or its size.
        container.classList.remove('collapsed');
        // Restore the inline width that was set before collapsing
        if (container._savedWidth) {
            container.style.width = container._savedWidth;
        }
        if (viewport3d) {
            viewport3d.setVisible(true);
            setTimeout(function () { viewport3d.resize(); }, 300);
        }
        // Re-sync to the current frame — and auto-init the viewport if it was
        // never created (or was released by a session load while collapsed).
        update3DViewport(state.currentFrame);
    }

    update3DViewportToggleBtn();
}

// Block 1 (Prompt 4): toggleTimeline / syncTimelineToggleButton /
// fitTimelineToData moved into `ui/timeline-controller.js`. The
// controller caches the prior height across collapse/expand cycles,
// adds the Ctrl/Cmd+J (and Shift+J) shortcuts, and is bridgeable into
// the test runner (no transitive app.js imports). We re-export the
// public surface here so existing call sites that import from
// `ui-wiring.js` continue to work.
export {
    toggleTimeline,
    fitTimelineToData,
    syncTimelineToggleButton,
    installTimelineShortcuts,
    getCachedTimelineHeight,
    setCachedTimelineHeight,
};


// ============================================
// View Mode Switching (grid / single)
// ============================================

var savedGridLayout = null; // cached dockview layout JSON from grid mode

/**
 * Is the cached grid layout still a layout of THIS set of views?
 *
 * `savedGridLayout` is a snapshot taken when `v` was pressed, and the view list
 * can change while solo: removing a video (`removeVideoFile`) or loading one,
 * and switching sessions replaces the list wholesale. Restoring the snapshot
 * then re-created a pane for a view that no longer exists — an empty pane
 * wearing the removed camera's name, which is the state the user sees as "the
 * video went blank" (luc3d #216). A view that was ADDED while solo is the same
 * mistake in the other direction: `g` would restore a grid missing it.
 *
 * Validated HERE, at the point of use, rather than invalidated at each site
 * that mutates `state.views` — a list of invalidation call sites is a list
 * something can be left off, and this cache has exactly one reader. A layout
 * that fails is dropped so `setGridMode` falls back to a fresh
 * `addAllViewsAsGrid()`, which is the honest answer: the arrangement the user
 * saved is not an arrangement of the views they now have.
 *
 * Reads `params.viewName` off the SERIALIZED panel records — the `params` every
 * pane is added with, part of dockview's documented `toJSON` shape, not one of
 * the private internals `ui/overlay-export-modal.js` depends on.
 */
function savedGridLayoutMatchesViews() {
    if (!savedGridLayout || !savedGridLayout.panels) return false;
    var saved = [];
    for (var id in savedGridLayout.panels) {
        var rec = savedGridLayout.panels[id];
        var name = rec && rec.params && rec.params.viewName;
        if (name && saved.indexOf(name) < 0) saved.push(name);
    }
    if (saved.length !== state.views.length) return false;
    for (var i = 0; i < state.views.length; i++) {
        if (saved.indexOf(state.views[i].name) < 0) return false;
    }
    return true;
}

/**
 * Enter single-view ("solo") mode — the dock shows exactly ONE camera.
 *
 * Pressing the shortcut again while already solo is a deliberate NO-OP. It used
 * to advance to the next camera, which made `v` both the mode switch and the
 * cycler: you could never press it just to be sure you were solo without
 * landing on a different view. Cycling now lives on the arrow keys
 * (`cycleSingleView`) and on a single click in the view strip (`setSoloView`).
 */
export function enterSingleViewMode() {
    if (state.views.length === 0) return;
    if (state.viewMode === 'single') return;
    // Save grid layout before switching to single view
    if (paneManager.api) {
        savedGridLayout = paneManager.api.toJSON();
    }
    state.viewMode = 'single';
    // Start at the last-interacted view
    var startIdx = 0;
    if (interactionManager && interactionManager.lastInteractedView) {
        for (var i = 0; i < state.views.length; i++) {
            if (state.views[i].name === interactionManager.lastInteractedView) {
                startIdx = i;
                break;
            }
        }
    }
    state.singleViewIndex = startIdx;
    updateVideoGridDisplay();
}

/**
 * Step the solo view by `direction` (-1 up / +1 down) through the view strip's
 * order, wrapping at both ends. `state.views` IS that order — `populateViewStrip`
 * renders the strip straight off it — so this matches what the user sees.
 *
 * Only meaningful in single-view mode: in grid mode the arrow keys stay unbound,
 * so this is a no-op there rather than an implicit way into solo.
 */
export function cycleSingleView(direction) {
    if (state.viewMode !== 'single' || state.views.length === 0) return;
    var n = state.views.length;
    var next = (state.singleViewIndex + direction + n) % n;
    if (next === state.singleViewIndex) return; // only one view — nothing to cycle
    state.singleViewIndex = next;
    updateVideoGridDisplay();
    showViewIndicator();
    scrollViewStripTo(state.views[next].name);
}

/**
 * Show `viewName` as the solo view, replacing whichever view is solo'd now.
 * Returns false (changing nothing) when we are not in single-view mode or the
 * name is not a loaded view, which is how the view strip's click handler knows
 * to fall back to its normal "focus that pane" behaviour.
 */
export function setSoloView(viewName) {
    if (state.viewMode !== 'single') return false;
    for (var i = 0; i < state.views.length; i++) {
        if (state.views[i].name !== viewName) continue;
        if (i !== state.singleViewIndex) {
            state.singleViewIndex = i;
            updateVideoGridDisplay();
        } else {
            // Already solo'd — re-focus it, so clicking the current view in the
            // strip still restores the selection after the focus moved elsewhere.
            activatePanelForView(viewName);
        }
        showViewIndicator();
        return true;
    }
    return false;
}

export function setGridMode() {
    // Already in grid mode: do NOTHING. The restore below is a full
    // `clearAll()` + `fromJSON()`, which tears down and rebuilds every pane —
    // so repeating the shortcut used to move the selection to whichever panel
    // dockview activated on the way back, for no visible reason. The `v`
    // counterpart is a no-op when already solo for the same reason.
    if (state.viewMode === 'grid') return;
    // Whichever view was solo'd keeps the selection highlight once the grid is
    // back, so `v` … `g` returns you to the pane you were just working in
    // instead of to whatever panel dockview happens to activate on restore.
    var soloName = state.views[state.singleViewIndex]
        ? state.views[state.singleViewIndex].name
        : null;
    state.viewMode = 'grid';
    // A snapshot of a view list that no longer exists is worse than no
    // snapshot: `fromJSON` would rebuild a pane for every view it names,
    // including ones that have since been removed.
    if (savedGridLayout && !savedGridLayoutMatchesViews()) savedGridLayout = null;
    if (savedGridLayout && paneManager.api) {
        // Restore saved grid layout. Each view's zoom rides through the rebuild
        // on the view itself (`refreshPaneInteractions` keeps it and rescales
        // its pan to the new cell).
        paneManager.clearAll();
        paneManager.api.fromJSON(savedGridLayout);
        // `fromJSON` builds panels behind `addVideoPanel`'s back, so the docked
        // bookkeeping that method maintains is stale until we re-derive it.
        paneManager.syncDockedViews();
        var emptyMsg = document.getElementById('videoDockEmpty');
        if (emptyMsg) emptyMsg.classList.add('hidden');
        refreshPaneInteractions();
    } else {
        updateVideoGridDisplay();
    }
    if (soloName) activatePanelForView(soloName);
}

export function updateVideoGridDisplay() {
    if (state.views.length === 0) return;
    // No zoom save/restore around the rebuild: the zoom lives on the view, and
    // `refreshPaneInteractions` keeps it and rescales its pan to the new cell.
    // Writing saved offsets back afterwards would undo that rescale.
    if (state.viewMode === 'single') {
        // Show only the selected view
        var targetView = state.views[state.singleViewIndex];
        if (targetView) {
            paneManager.clearAll();
            paneManager.addVideoPanel(targetView.name);
            refreshPaneInteractions();
        }
    } else {
        // Grid mode: show all views
        paneManager.clearAll();
        paneManager.addAllViewsAsGrid();
        refreshPaneInteractions();
    }
}

export function showViewIndicator() {
    var existing = document.getElementById('viewModeIndicator');
    if (existing) existing.remove();
    var dockEl = document.getElementById('videoDock');
    if (state.viewMode !== 'single' || state.views.length === 0) {
        // The class drives the per-pane legend's top offset (styles.css) —
        // clear it whenever the chip goes away, or the legend would sit one
        // slot low in grid mode forever.
        if (dockEl) dockEl.classList.remove('has-view-indicator');
        return;
    }

    var indicator = document.createElement('div');
    indicator.id = 'viewModeIndicator';
    indicator.style.cssText = 'position:absolute;top:8px;right:8px;z-index:20;background:rgba(0,0,0,0.7);color:#fff;padding:4px 10px;border-radius:4px;font-size:12px;pointer-events:none;';
    indicator.textContent = state.views[state.singleViewIndex].name +
        ' (' + (state.singleViewIndex + 1) + '/' + state.views.length + ')';

    if (dockEl) {
        dockEl.style.position = 'relative';
        dockEl.appendChild(indicator);
        // In single-view mode the sole pane fills the dock, so this chip lands
        // exactly where a pane's legend wants to be. Tell the legend to step
        // down instead of hiding under it.
        dockEl.classList.add('has-view-indicator');
    }
}



export function applyPlaybackRate() {
    var speedMult = state.speedMultiplier || 1.0;
    var views = state.views.filter(function (v) { return v.decoder; });
    var nativeFps = (views.length > 0 && views[0].decoder.videoTrack && views[0].decoder.videoTrack.duration > 0)
        ? views[0].decoder.samples.length / (views[0].decoder.videoTrack.duration / views[0].decoder.videoTrack.timescale)
        : (state.fps || 30);
    var rate = ((state.fps || 30) / nativeFps) * speedMult;
    for (var i = 0; i < views.length; i++) {
        var d = views[i].decoder;
        if (d._videoEl) {
            d._videoEl.playbackRate = rate;
        }
    }
}

// ============================================
// seekToLabeledFrame (Pass 3i-4: moved from app.js)
// ============================================

/**
 * Navigate to the next or previous frame that has labeled data.
 * direction > 0: next labeled frame; direction < 0: previous labeled frame.
 */
export function seekToLabeledFrame(direction) {
    if (!state.session) return;
    var indices = state.session.frameIndices;
    if (!indices || indices.length === 0) return;
    var cur = state.currentFrame;
    var target = null;
    if (direction > 0) {
        for (var i = 0; i < indices.length; i++) {
            if (indices[i] > cur) { target = indices[i]; break; }
        }
    } else {
        for (var i = indices.length - 1; i >= 0; i--) {
            if (indices[i] < cur) { target = indices[i]; break; }
        }
    }
    if (target != null && videoController) {
        // Snap timeline/seekbar synchronously so the bar moves on the
        // same keystroke — videoController.seekToFrame is async
        // (awaits frame decode before calling drawOverlays/timeline),
        // which is noticeable on labeled-frame jumps that skip many
        // frames at once.
        if (timeline) timeline.setCurrentFrame(target);
        updateSeekbarVisual(target);
        videoController.scrubToFrame(target);
        setStatus('Frame ' + (target + 1).toLocaleString('en-US'), 'info');
    }
}

// Previous / Next suggested frame lands on a frame far from this one: like the
// labeled-frame jump, the timeline and seekbar move on the same keystroke; a
// video-less project draws the frame statically. The Suggestions panel's Prev /
// Next then go on from the focused view's row there.
function jumpToSuggestedFrame(target) {
    if (!hasRealVideo() || !videoController) navigateToFrame(target);
    else {
        if (timeline) timeline.setCurrentFrame(target);
        updateSeekbarVisual(target);
        videoController.scrubToFrame(target);
    }
    selectSuggestionOnScreen(target);
}

// ============================================
// Editable Frame Number / FPS Pill / Speed Control IIFEs
// (Pass 3i-4: moved from app.js)
// ============================================

// ============================================
// Editable Frame Number
// ============================================

(function () {
    var frameEl = document.getElementById('currentFrame');
    if (!frameEl) return;
    frameEl.addEventListener('dblclick', function (e) {
        e.stopPropagation();
        var currentVal = state.currentFrame + 1;
        var input = document.createElement('input');
        input.type = 'text';
        input.value = currentVal;
        input.style.cssText = 'width:60px;font-family:inherit;font-size:inherit;' +
            'color:var(--text-primary);background:var(--bg-tertiary);border:1px solid var(--accent);' +
            'border-radius:3px;padding:0 4px;text-align:center;outline:none;';

        frameEl.textContent = '';
        frameEl.appendChild(input);
        input.focus();
        input.select();

        function commit() {
            // The readout shows "1,234", so accept it typed back that way.
            var raw = input.value.trim().replace(/[,\s]/g, '');
            var num = parseInt(raw, 10);
            if (!isNaN(num) && num >= 1 && num <= state.totalFrames) {
                if (videoController) videoController.seekToFrame(num - 1);
            }
            showReadoutFrame(state.currentFrame);
        }

        function cancel() {
            showReadoutFrame(state.currentFrame);
        }

        input.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
            if (ev.key === 'Escape') { ev.preventDefault(); cancel(); }
        });
        input.addEventListener('blur', commit);
    });
})();

// ============================================
// Editable FPS Pill
// ============================================


(function () {
    var fpsEl = document.getElementById('fpsDisplay');
    if (!fpsEl) return;
    fpsEl.addEventListener('dblclick', function (e) {
        e.stopPropagation();
        var currentFps = state.fps || 30;
        var input = document.createElement('input');
        input.type = 'text';
        input.value = currentFps.toFixed(1);
        input.style.cssText = 'width:50px;font-family:inherit;font-size:inherit;' +
            'color:var(--text-primary);background:var(--bg-tertiary);border:1px solid var(--accent);' +
            'border-radius:3px;padding:0 4px;text-align:center;outline:none;';

        fpsEl.textContent = '';
        fpsEl.appendChild(input);
        input.focus();
        input.select();

        function commit() {
            var raw = input.value.trim();
            var num = parseFloat(raw);
            if (raw !== '' && !isNaN(num) && num > 0 && num <= 1000) {
                state.fps = num;
                applyPlaybackRate();
                if (videoController && state.isPlaying) {
                    videoController.stopPlayback();
                    videoController.startPlayback();
                }
            }
            fpsEl.textContent = (state.fps || 30).toFixed(1) + ' fps';
            refreshReadoutTotals();   // the times are frame / fps
            if (state.trailSeconds > 0) drawAllOverlays(state.currentFrame);   // trail frames are seconds × fps
        }

        function cancel() {
            fpsEl.textContent = (state.fps || 30).toFixed(1) + ' fps';
        }

        input.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
            if (ev.key === 'Escape') { ev.preventDefault(); cancel(); }
        });
        input.addEventListener('blur', commit);
    });
})();

// ============================================
// Speed Control
// ============================================

state.speedMultiplier = 1.0;

(function () {
    var speedBtn = document.getElementById('speedBtn');
    var popover = document.getElementById('speedPopover');
    if (!speedBtn || !popover) return;

    function buildPopover() {
        popover.innerHTML = '';

        var label = document.createElement('div');
        label.className = 'speed-label';
        label.textContent = state.speedMultiplier.toFixed(2) + 'x';
        popover.appendChild(label);

        var sliderRow = document.createElement('div');
        sliderRow.className = 'speed-slider-row';

        var minusBtn = document.createElement('button');
        minusBtn.textContent = '\u2212';
        var plusBtn = document.createElement('button');
        plusBtn.textContent = '+';

        var slider = document.createElement('input');
        slider.type = 'range';
        slider.min = '0.25';
        slider.max = '4.0';
        slider.step = '0.05';
        slider.value = state.speedMultiplier;

        minusBtn.addEventListener('click', function () {
            var v = Math.max(0.25, parseFloat(slider.value) - 0.05);
            slider.value = v;
            applySpeed(v);
        });
        plusBtn.addEventListener('click', function () {
            var v = Math.min(4.0, parseFloat(slider.value) + 0.05);
            slider.value = v;
            applySpeed(v);
        });
        slider.addEventListener('input', function () {
            applySpeed(parseFloat(slider.value));
        });

        sliderRow.appendChild(minusBtn);
        sliderRow.appendChild(slider);
        sliderRow.appendChild(plusBtn);
        popover.appendChild(sliderRow);

        var presets = document.createElement('div');
        presets.className = 'speed-presets';
        // 0.25x / 0.5x for stepping through fast motion (#138).
        [0.25, 0.5, 1.0, 1.25, 1.5, 2.0, 3.0].forEach(function (val) {
            var btn = document.createElement('button');
            btn.textContent = val.toFixed(val % 1 === 0 ? 1 : 2);
            if (Math.abs(state.speedMultiplier - val) < 0.01) btn.classList.add('active');
            btn.addEventListener('click', function () {
                slider.value = val;
                applySpeed(val);
            });
            presets.appendChild(btn);
        });
        popover.appendChild(presets);

        function applySpeed(v) {
            state.speedMultiplier = Math.round(v * 100) / 100;
            label.textContent = state.speedMultiplier.toFixed(2) + 'x';
            var btnVal = document.getElementById('speedBtnValue');
            if (btnVal) btnVal.textContent = state.speedMultiplier.toFixed(2) + 'x';
            presets.querySelectorAll('button').forEach(function (b) {
                b.classList.toggle('active', Math.abs(parseFloat(b.textContent) - state.speedMultiplier) < 0.01);
            });
            applyPlaybackRate();
        }
    }

    speedBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (popover.style.display === 'none') {
            buildPopover();
            popover.style.display = '';
        } else {
            popover.style.display = 'none';
        }
    });

    document.addEventListener('click', function (e) {
        if (popover.style.display !== 'none' && !popover.contains(e.target) && e.target !== speedBtn) {
            popover.style.display = 'none';
        }
    });
})();
