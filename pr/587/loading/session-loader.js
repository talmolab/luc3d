/**
 * session-loader.js — orchestrator for all session-loading workflows.
 *
 * Owns the workflows for empty/per-camera/single-SLP/multi-session/video-only/
 * calibration-only loading paths, plus their helpers (filesystem enumeration,
 * video selection prompts, view/grid layout, decoder rebuild). Backend lazy H5
 * loading lives in `pose/triangulation.js` (Pass 3b-1); this module wires it
 * into the session-load paths via `LazyFrameLoader`.
 *
 * IMPORTANT: this module imports a few helpers from `app.js` (status/loading
 * UI, controller setup, info-panel + strip refresh, parseSkeletonJSON,
 * switchSession). That's a deliberate circular ESM import — `app.js` imports
 * the public surface of this module, and this module imports back the
 * UI-side hooks that haven't yet been extracted into their own modules.
 * Circular ESM imports work as long as nothing is invoked at module-load
 * time, and every reference here is inside a function body. The intra-app
 * helpers will move to dedicated modules in Pass 3c–3e and these imports
 * can then be retargeted.
 */

import { withCompactNote } from '../import-export/compact-save.js?v=17d4a82dd52c';
import {
    state, videoController, interactionManager, viewport3d, timeline, paneManager,
    setVideoController, VIEW_NAMES, buildRememberedSkeleton, setProjectSkeleton,
    isViewDocked,
} from '../ui/app-state.js?v=17d4a82dd52c';

import { Session, Skeleton, Camera, Instance, FrameGroup, Identity } from '../pose/pose-data.js?v=17d4a82dd52c';
import {
    makePlaceholderCamera, hasRealCalibration, ensurePlaceholderCameras, cameraNamesFromVideos, cameraNamesInUse,
} from '../pose/placeholder-cameras.js?v=17d4a82dd52c';

import { OnDemandVideoDecoder, VideoController, releaseViewsFrames, closeEmbeddedFrames } from './video.js?v=17d4a82dd52c';
import { videoLoadFailureText } from './video-codec-diagnosis.js?v=17d4a82dd52c';
import { withHev1RetagNote } from './hev1-retag.js?v=17d4a82dd52c';
import { fileSystemAccessHint, canReadDirectoryHandles } from '../ui/browser-hints.js?v=17d4a82dd52c';
import { directoryHandleFromFileList } from './file-list-directory.js?v=17d4a82dd52c';
import { confirmFolderPick } from '../ui/folder-confirm-tip.js?v=17d4a82dd52c';
import { enumerateDirectoryHandle, pickRecordingFolder } from './recording-folder.js?v=17d4a82dd52c';
import {
    createFolderLoadCancel, isFolderLoadCancelled, snapshotForFolderLoad, rollbackFolderLoad,
    FOLDER_LOAD_CANCELLED,
} from './folder-load-cancel.js?v=17d4a82dd52c';

import {
    pickFiles, pickFolder, pickVideoFiles,
    parseCalibrationTOML, parseCalibrationJSON, parseSlpH5, parseSlpViaSleapIO, parseSlpWithRawFallback, checkSlpFileFormat,
    loadCalibrationFile, convertAnalysisH5ToSlp,
} from '../import-export/file-io.js?v=17d4a82dd52c';

import { resolveImportTrackIdx, nulledNodesFromOcclusion } from '../import-export/import-track-resolve.js?v=17d4a82dd52c';
import {
    groupsAcrossSkeletonsRefusal, keepCameraOnOtherNodes, keepOtherSkeletonFrames,
    keepOutsideFrames, keptOutsideCounts, noteVideoReaders, outsideFramesNote,
    outsideGroupCount, sessionSkeletonEntry,
} from '../import-export/outside-frames.js?v=17d4a82dd52c';
// Which skeleton a per-camera folder shows, on either route.
import {
    camerasOnOtherNodesNote, camerasRefusedNote, readCameraPosesByName,
} from './folder-skeleton.js?v=17d4a82dd52c';
import { keepSuggestions } from '../import-export/kept-suggestions.js?v=17d4a82dd52c';
// Pure `.slp`-per-camera selection rule. Extracted so it can be bridged into
// the browser test runner (session-loader itself pulls app.js) — same reason
// and same shape as `resolveImportTrackIdx` above.
import { chooseCameraSlp } from './percam-slp-choice.js?v=17d4a82dd52c';
// Which data file each camera loads, settled before anything loads (#413).
import { resolveDataFiles } from './data-file-resolve.js?v=17d4a82dd52c';
import { isNewerSlpFormatError, slpReadErrorStatus } from './slp-format-check.js?v=17d4a82dd52c';
// Shared SLP grouped-reconstruction (identities + InstanceGroups + nulledNodes/
// occlusion + 3D points). Circular ESM import (slp-import imports back
// recomputeUploadedCameras); only invoked inside a function body.
import { parseSlpForImport, restoreGroupingAndUnlink, reconstructInstanceGroupsFromSessionLazy, stampFrameIdentitiesFromGroups, handleLoadSlpFile } from '../import-export/slp-import.js?v=17d4a82dd52c';
import { readFrameIdentityMetadata } from '../import-export/frame-identity-metadata.js?v=17d4a82dd52c';
import {
    applyMovedGroupIdentities, lazyTrackSlotMap, reconcileSessionIdentities,
    remapFrameIdentityTrackSlots, typedSessionGroups,
} from '../import-export/file-edits.js?v=17d4a82dd52c';
import { REBASED_CALIBRATION_NAME, pickCalibrationFile, calibrationReadNote } from './calibration-pick.js?v=17d4a82dd52c';
import { parseCampyCage, adoptProvenanceCage, provenanceCageNote, moveCageWithCameras } from '../pose/cage-mirrors.js?v=17d4a82dd52c';
import { adoptIdentityMetadata } from '../import-export/detection-labels.js?v=17d4a82dd52c';
import {
    isCalibrationImagesVideo, preferNonCalibrationVideos, matchVideoToCamera,
    isVideoFileName,
} from './video-file-pick.js?v=17d4a82dd52c';

import {
    LazyFrameLoader, shouldUseLazyH5, shouldUseLazySlp, shouldUseLazySlpFolder, getInstanceGroupsForFrame,
    ensureLazyFrameData,
} from '../pose/triangulation.js?v=17d4a82dd52c';
import { SioLazyLoader } from './sio-lazy-loader.js?v=17d4a82dd52c';
import { fileSessionNames, fileSessionProvenance } from '../import-export/slp-provenance.js?v=17d4a82dd52c';
import {
    keepUnopenedSessions, keepUnopenedSessionsOfRead, readKeepsUnopenedSessions, seatMembersOnOpenVideos,
    hasMembersOnOpenVideos, renumberUnopenedMembers, unopenedSessionsNote,
} from '../import-export/unopened-sessions.js?v=17d4a82dd52c';
import { unionTrackNames } from './track-union.js?v=17d4a82dd52c';
// Per-camera `.slp` data into a session (DOM-free, shared with the command-line LUCID).
import {
    addColumnarFramesToSession, noteCameraSlpFile, addCameraSlpDataToSession, moveInstancesToUnlinked, cameraDirMatches,
    folderCameraFits,
} from '../import-export/slp-session-build.js?v=17d4a82dd52c';
export { addColumnarFramesToSession };
import {
    readCampyRecording, campyCameraFor, orderByCampyCameras, preferCampyVideo, campyVideoFile,
    compareCampyCameraNames, compareCalibrationSha256, sha256Hex, frameRatesDisagree,
    withCampyWarnings, findCampyManifestFiles,
} from './campy-session.js?v=17d4a82dd52c';
import { readBlobArrayBuffer } from './cold-read-guard.js?v=17d4a82dd52c';
import { projectFolderStart } from './folder-picker-start.js?v=17d4a82dd52c';

// Status UI moved to import-export/save-load.js in Pass 3c-1.
import {
    setStatus, showLoading, hideLoading, ensureNo3dImportBlockingLoad,
} from '../import-export/save-load.js?v=17d4a82dd52c';
import { showLoadingProgress, createProgressPacer, yieldToPaint } from '../ui/loading-overlay.js?v=17d4a82dd52c';

// Circular import — these are still defined in app.js for now. See module
// header note. They are only invoked inside function bodies, never at
// module-init time, so live-binding lookup keeps them functional.
import { drawAllOverlays, setReprojErrorVisible, noteOverlayViewTransform, noteOverlayZoomChange } from '../ui/rendering.js?v=17d4a82dd52c';
import { updateInfoPanel, promptImportSkeletonForAllSessions } from '../ui/info-panel.js?v=17d4a82dd52c';
import { noteSessionCalibrationDivergence } from '../ui/calibration-notice.js?v=17d4a82dd52c';
import { folderCalibrationNote } from '../pose/calibration-compare.js?v=17d4a82dd52c';
import { noteUnplayableVideos } from '../ui/video-codec-notice.js?v=17d4a82dd52c';
import { refreshReadoutTotals } from '../ui/frame-readout.js?v=17d4a82dd52c';
import { setPageProject } from '../ui/page-title.js?v=17d4a82dd52c';
import { parseSkeletonJSON } from '../import-export/skeleton-json.js?v=17d4a82dd52c';
// Pass 3i-3: setupInteraction / setup3DViewport / setupTimeline / updateFpsDisplay /
// hideWelcomeOverlay moved to pose/initialization.js.
import {
    setupInteraction, setup3DViewport, setupTimeline,
    updateFpsDisplay,
    hideWelcomeOverlay,
} from '../pose/initialization.js?v=17d4a82dd52c';
// Pass 3h: populateViewStrip / populateSessionStrip / switchSession moved to sessions-panes.js.
import {
    populateViewStrip, populateSessionStrip, switchSession, multiSelectViews,
} from '../ui/sessions-panes.js?v=17d4a82dd52c';
// Pass 3e-1: updateSeekbar / fitTimelineToData / onPlaybackStateChange moved to ui-wiring.js.
import {
    updateSeekbar, fitTimelineToData, onPlaybackStateChange, updateVideoGridDisplay,
} from '../ui/ui-wiring.js?v=17d4a82dd52c';
import { getLoadingProgressModal } from '../ui/loading-progress-modal.js?v=17d4a82dd52c';
import { readVisibilityMetadata } from '../import-export/visibility-metadata.js?v=17d4a82dd52c';
import { readOutlineFlagsMetadata } from '../import-export/outline-flags-metadata.js?v=17d4a82dd52c';
import { readSmoothingMetadata } from '../import-export/smoothing-metadata.js?v=17d4a82dd52c';
import { readPlaneMetadata, resetPlaneState, planeMetadataConflict } from '../import-export/plane-metadata.js?v=17d4a82dd52c';

/**
 * Block 1 (Prompt 4): annotate the session with the list of cameras that
 * currently have an uploaded video assigned. The Timeline reads this via
 * `session._uploadedCameras` to filter out calibration-only cameras from
 * the label gutter and tree-grouping API.
 *
 * Called from every code path that mutates `state.views` or `state.videoFiles`:
 * `handleLoadCalibration`, `handleLoadVideos`, `createViewForVideoFile`, and
 * `handleEmptySession`. Each session-switch path must also call it (the
 * timeline points at `state.session`, so the right session's annotation
 * must be in sync at refresh time).
 *
 * @param {Session} session
 * @param {Object}  appState - shape `{ views: [{name, ...}, ...], ... }`
 */
export function recomputeUploadedCameras(session, appState) {
    if (!session) return;
    var views = appState && appState.views ? appState.views : [];
    session._uploadedCameras = views.map(function (v) {
        return v.cameraName || v.name;
    });
}

export async function handleLoadCalibration() {
    try {
        setStatus('Loading calibration...', 'warning');
        const calibResult = await loadCalibrationFile();
        if (!calibResult || !calibResult.cameras || calibResult.cameras.length === 0) {
            setStatus('No calibration loaded', 'warning');
            return;
        }
        const cameras = calibResult.cameras;

        // If we have a session, replace its cameras; otherwise create a new session
        var cageNote = '';
        if (state.session) {
            var oldCameras = state.session.cameras;
            state.session.cameras = cameras;
            // A campy cage is measured in the calibration it was made with. It
            // stays when the new cameras are the old ones (the same file again)
            // or the old ones moved together (a re-based calibration), moved
            // with them; otherwise its floor is somewhere else, so it goes rather
            // than stand the 3D view (and the outlines' mirrors) on the wrong floor.
            if (state.session.campyCage) {
                var movedCage = moveCageWithCameras(state.session.campyCage, oldCameras, cameras);
                state.session.campyCage = movedCage.cage;
                if (movedCage.cage) {
                    console.log('[campy] ' + state.session.name + ': cage kept, moved with the cameras');
                } else {
                    console.log('[campy] ' + state.session.name + ': cage dropped with the old calibration (' + movedCage.reason + ')');
                    cageNote = '; the campy cage no longer fits these cameras (' + movedCage.reason + '), so the 3D view is not on its floor';
                }
            }
        } else {
            const skeleton = buildRememberedSkeleton() || new Skeleton('skeleton', [], []);
            var sessionName = calibResult.fileName
                ? calibResult.fileName.replace(/\.[^.]+$/, '')
                : ('Session ' + (state.sessions.length + 1));
            state.session = new Session(cameras, skeleton, ['track_0'], sessionName);
            if (state.sessions.indexOf(state.session) < 0) {
                state.sessions.push(state.session);
                state.activeSessionIdx = state.sessions.length - 1;
            }
        }

        // Re-assign videos to the new calibration cameras
        // First clear existing assignments so auto-assign can re-match
        var cameraNames = cameras.map(function (c) { return c.name; });
        for (var vi = 0; vi < state.videoFiles.length; vi++) {
            var vf = state.videoFiles[vi];
            // Keep assignment if camera name still exists in new calibration
            if (vf.assignedCamera && cameraNames.indexOf(vf.assignedCamera) < 0) {
                vf.assignedCamera = null;
            }
        }
        autoAssignVideosToCameras();

        // Update view names to match new camera assignments
        // Also update all instance/group data to use the new camera names
        for (var vi2 = 0; vi2 < state.videoFiles.length; vi2++) {
            var vf2 = state.videoFiles[vi2];
            if (vf2.assignedCamera) {
                // Find the view that was created for this video and rename it
                for (var vIdx = 0; vIdx < state.views.length; vIdx++) {
                    if (state.views[vIdx].name === vf2.name ||
                        state.views[vIdx].decoder === vf2.decoder) {
                        var oldName = state.views[vIdx].name;
                        if (oldName !== vf2.assignedCamera) {
                            console.log('[calibration] Renaming view "' + oldName + '" -> "' + vf2.assignedCamera + '"');
                            state.views[vIdx].name = vf2.assignedCamera;
                            // Update dock panel data attributes and tab titles
                            var cells = document.querySelectorAll('.video-cell[data-view-name="' + oldName + '"]');
                            cells.forEach(function (cell) {
                                cell.setAttribute('data-view-name', vf2.assignedCamera);
                            });
                            // Update dockview panel titles
                            if (paneManager.api) {
                                for (var panel of paneManager.api.panels) {
                                    if (panel.params?.viewName === oldName) {
                                        panel.api.updateParameters({ viewName: vf2.assignedCamera });
                                        panel.setTitle(vf2.assignedCamera);
                                    }
                                }
                            }
                            // Rename camera keys in all session data (FrameGroups, InstanceGroups, etc.)
                            if (state.session) {
                                state.session.renameCameraInAllData(oldName, vf2.assignedCamera);
                            }
                        }
                        break;
                    }
                }
            }
        }

        // 2D still under a name this calibration does not have, with no view to
        // rename it through: a plain SLEAP file's cameras are named after their
        // videos, attached or not. A save writes a camera's poses only under its name.
        if (state.session) {
            var camsWith2d = cameraNamesInUse(state.session);
            var freeCameras = cameraNames.filter(function (n) { return camsWith2d.indexOf(n) < 0; });
            camsWith2d.forEach(function (oldCam) {
                if (cameraNames.indexOf(oldCam) >= 0) return;
                if (state.views.some(function (v) { return v.name === oldCam; })) return;
                var newCam = matchVideoToCamera({ name: oldCam + '.mp4' }, freeCameras);
                if (!newCam) return;
                console.log('[calibration] Renaming 2D camera "' + oldCam + '" -> "' + newCam + '"');
                state.session.renameCameraInAllData(oldCam, newCam);
                freeCameras.splice(freeCameras.indexOf(newCam), 1);
            });
        }

        // Re-attach interaction handlers with updated view names
        // (closures from attach() capture view names, so stale names would break
        //  _addNewInstance, overlay lookups, etc.)
        if (interactionManager) {
            interactionManager.detach();
            interactionManager.attach(state.views);
        }

        // Rebuild the 3D viewport with new cameras
        if (viewport3d) {
            viewport3d.cameras = cameras;
            viewport3d.skeleton = state.session.skeleton;
            viewport3d.addCameraPyramids();
            viewport3d.setFrame(getInstanceGroupsForFrame(state.currentFrame));
            viewport3d.fitToScene();
        } else {
            setup3DViewport();
        }

        // Re-draw overlays to reflect any camera name changes
        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        // Block 1: refresh the per-session uploaded-camera filter so the
        // timeline reflects the latest video-to-camera assignments. If a
        // calibration load adds cameras with no matching video, those
        // cameras are excluded from the timeline gutter.
        recomputeUploadedCameras(state.session, state);
        if (timeline) timeline.refreshTracks(state.session);
        // A campy recording: is this the calibration campy-live tracked with,
        // and does it name the recording's cameras?
        var calRec = state.session.campyRecording;
        if (calRec) {
            calRec.cameraMismatch = compareCampyCameraNames(calRec, cameraNames);
            calRec.calibrationCheck = null;
            await checkCampyCalibration(state.session, calibResult.file);
            updateInfoPanel();
        }
        var calStatus = withCampyWarnings('Loaded ' + cameras.length + ' cameras' + cageNote, cageNote ? 'warning' : 'success', calRec,
            { status: false });
        setStatus(calStatus.message, calStatus.kind);
    } catch (err) {
        console.error('Failed to load calibration:', err);
        setStatus('Calibration error: ' + err.message, 'error');
    }
}

export async function handleLoadVideos() {
    try {
        setStatus('Picking videos...', 'warning');
        const files = await pickVideoFiles();
        if (files.length === 0) {
            setStatus('No videos selected', 'warning');
            return;
        }

        showLoading('Loading videos...');

        var hlvModal = getLoadingProgressModal({ title: 'Loading videos' });
        hlvModal.reset();
        hlvModal.show();

        // Append new files to state.videoFiles (skip duplicates). Track the
        // entries created by THIS call in `newVideoFiles` so camera/view
        // creation below is scoped to the active session — `state.videoFiles`
        // is global across all sessions, so iterating it would re-create other
        // sessions' videos as views in (and skip cameras for) the current
        // session. That left a manually-populated session with a view but no
        // matching `session.cameras` entry, so the timeline (which builds rows
        // from `session.cameras`) drew nothing for instances added there.
        var failedVideos = [];
        var codecFailures = [];   // { name, error } for ui/video-codec-notice.js
        var newVideoFiles = [];
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            const stem = file.name.replace(/\.[^.]+$/, '');

            // Skip if already loaded
            const isDup = state.videoFiles.some(function (vf) { return vf.name === stem; });
            if (isDup) {
                console.log('Skipping duplicate video: ' + stem);
                continue;
            }

            showLoading('Loading ' + file.name + '...');
            const hlvTaskId = hlvModal.addTask({ label: file.name || ('camera ' + i) });
            const hlvOnProgress = (function (tid) {
                return function (ev) {
                    if (ev && ev.error) hlvModal.failTask(tid, ev.error);
                    else hlvModal.updateTask(tid, ev);
                };
            })(hlvTaskId);
            try {
                const decoder = new OnDemandVideoDecoder({ cacheSize: 60, lookahead: 10, onProgress: hlvOnProgress });
                await decoder.init(file);

                const vw = decoder.videoTrack.video.width;
                const vh = decoder.videoTrack.video.height;
                const frameCount = decoder.samples.length;

                var newVf = {
                    file: file,
                    name: stem,
                    decoder: decoder,
                    videoWidth: vw,
                    videoHeight: vh,
                    frameCount: frameCount,
                    assignedCamera: null,
                    videoPath: file.webkitRelativePath || file.name,
                };
                state.videoFiles.push(newVf);
                newVideoFiles.push(newVf);
                hlvModal.completeTask(hlvTaskId);
            } catch (videoErr) {
                console.error('Failed to load ' + file.name + ':', videoErr);
                hlvModal.failTask(hlvTaskId, videoErr);
                // The decoder attaches a codec diagnosis (e.g. "HEVC tagged hev1 —
                // re-tag with …") when the browser can't play the file.
                failedVideos.push(videoLoadFailureText(stem, videoErr));
                codecFailures.push({ name: file.name, error: videoErr });
            }
        }

        // If no session exists yet, create one with cameras for each video
        if (!state.session) {
            var cameras = state.videoFiles.map(function (vf) {
                return new Camera(vf.name, [[600, 0, 320], [0, 600, 240], [0, 0, 1]],
                    [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
            });
            var skeleton = buildRememberedSkeleton() || new Skeleton('skeleton', [], []);
            state.session = new Session(cameras, skeleton, ['track_0']);
            if (state.sessions.indexOf(state.session) < 0) {
                state.sessions.push(state.session);
                state.activeSessionIdx = state.sessions.length - 1;
            }
        }

        // Tag the freshly-loaded videos with the active session so
        // switchSession's `videoFileIndices` fallback (matching on
        // `vf.sessionIdx`) can re-associate them after a session swap.
        for (var ti = 0; ti < newVideoFiles.length; ti++) {
            newVideoFiles[ti].sessionIdx = state.activeSessionIdx;
        }

        // Auto-assign videos to existing calibration cameras first
        if (state.session.cameras.length > 0) {
            autoAssignVideosToCameras();
        }

        // For any still-unassigned NEW video, create a dummy camera and assign
        // it. Scoped to `newVideoFiles`, not global `state.videoFiles`, so we
        // never skip a camera for the active session just because another
        // session already owns a same-named (already-assigned) video.
        for (var vi = 0; vi < newVideoFiles.length; vi++) {
            var vf = newVideoFiles[vi];
            if (!vf.assignedCamera) {
                // Check if a camera with this name already exists
                var cameraExists = state.session.cameras.some(function (c) { return c.name === vf.name; });
                if (!cameraExists) {
                    state.session.cameras.push(
                        new Camera(vf.name, [[600, 0, 320], [0, 600, 240], [0, 0, 1]],
                            [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])
                    );
                }
                vf.assignedCamera = vf.name;
            }
        }

        // Create views for the newly-assigned videos that don't have views yet.
        // Iterating `newVideoFiles` (not global `state.videoFiles`) keeps other
        // sessions' videos from being re-created as views in this session.
        var newViewNames = [];
        for (var vi2 = 0; vi2 < newVideoFiles.length; vi2++) {
            var vf2 = newVideoFiles[vi2];
            if (vf2.assignedCamera) {
                var hasView = state.views.some(function (v) { return v.name === vf2.assignedCamera; });
                if (!hasView) {
                    createViewForVideoFile(vf2);
                    newViewNames.push(vf2.assignedCamera);
                }
            }
        }

        // Update total frames before rebuilding controller so seekToFrame works correctly
        updateTotalFrames();
        // If nothing decoded on a project loaded without video, keep it sized
        // by its labels rather than collapsing to frame 0.
        adoptLabeledFrameCount();

        if (newViewNames.length > 0) {
            populateViewStrip();
            populateSessionStrip();
            // First load (nothing docked yet): lay out a fresh grid of all views.
            // Subsequent load: panels for previously-loaded videos already exist.
            // Re-running addAllViewsAsGrid would add a SECOND, non-interactable
            // panel for each existing view (it deliberately bypasses the
            // duplicate guard for grid init), and that new panel would steal the
            // `view.canvas` reference — leaving the original panel as a
            // non-interactable mirror. Add only the NEW views via the
            // dedup-aware addVideoPanel so existing videos aren't duplicated.
            var alreadyDocked = paneManager.dockedViews && paneManager.dockedViews.size > 0;
            if (alreadyDocked) {
                for (var nv = 0; nv < newViewNames.length; nv++) {
                    paneManager.addVideoPanel(newViewNames[nv], { direction: 'right' });
                }
            } else {
                paneManager.addAllViewsAsGrid();
            }
            rebuildVideoController();
            fitCanvasesToCells();
        }

        // Seek to frame 0 to display the first frame (await ensures it renders)
        if (videoController && state.views.length > 0) {
            await videoController.seekToFrame(0);
        }

        // Block 1: views are now settled — annotate the session with the
        // uploaded-camera list so the timeline excludes calibration-only
        // cameras from its gutter, and refresh the timeline to pick it up.
        recomputeUploadedCameras(state.session, state);
        if (timeline) timeline.refreshTracks(state.session);

        hideLoading();
        updateInfoPanel();

        if (failedVideos.length > 0 && state.views.length === 0) {
            setStatus('All videos failed to load: ' + failedVideos.join('; '), 'error');
        } else if (failedVideos.length > 0) {
            setStatus('Loaded ' + state.views.length + ' view(s), ' + failedVideos.length + ' failed: ' + failedVideos.join('; '), 'warning');
        } else {
            // + "played N HEVC video(s) tagged hev1 as hvc1" where the engine
            // needed it (loading/hev1-retag.js)
            setStatus(withHev1RetagNote('Loaded ' + files.length + ' video(s), ' + state.views.length + ' views active', newVideoFiles), 'success');
        }
        noteUnplayableVideos(codecFailures, files.length);
    } catch (err) {
        console.error('Failed to load videos:', err);
        hideLoading();
        setStatus('Video error: ' + err.message, 'error');
    }
}

/**
 * True if a picked file is a per-camera CALIBRATION video rather than a
 * session recording. Calibration clips live in a `calibration_images/`
 * subfolder of each camera folder (e.g.
 * `.../back/calibration_images/<date>-back-calibration.mp4`) and must never be
 * loaded as a session video. Their filenames embed the camera name, so the
 * substring matcher in autoAssignVideosToCameras (and the SLP-import camera
 * matcher) would otherwise bind them to a real camera and surface them as an
 * extra view. Detected by path segment, so the answer does not depend on which
 * directory the user picked as the root.
 *
 * This used to ALSO exclude any `-calibration` / `_calibration` filename stem,
 * which silently dropped `cam1-calibration.mp4` — an ordinary session video an
 * alpha tester had named that way (#199). That stem is now a de-prioritizing
 * hint instead of an exclusion, applied per camera by
 * `preferNonCalibrationVideos`; see `loading/video-file-pick.js`.
 */
export function isCalibrationVideoFile(file) {
    return isCalibrationImagesVideo(file);
}

export function autoAssignVideosToCameras() {
    if (!state.session) return;
    var cameraNames = state.session.cameras.map(function (c) { return c.name; });

    for (var i = 0; i < state.videoFiles.length; i++) {
        var vf = state.videoFiles[i];
        if (vf.assignedCamera) continue; // already assigned

        // Try exact match
        if (cameraNames.indexOf(vf.name) >= 0) {
            vf.assignedCamera = vf.name;
            continue;
        }
        // Try case-insensitive match
        var lower = vf.name.toLowerCase();
        for (var j = 0; j < cameraNames.length; j++) {
            if (cameraNames[j].toLowerCase() === lower) {
                vf.assignedCamera = cameraNames[j];
                break;
            }
        }
        if (vf.assignedCamera) continue;

        // Try substring match: video name contains camera name or vice versa
        for (var j2 = 0; j2 < cameraNames.length; j2++) {
            var camLower = cameraNames[j2].toLowerCase();
            // Check if already assigned to another video
            var alreadyUsed = state.videoFiles.some(function (other) {
                return other !== vf && other.assignedCamera === cameraNames[j2];
            });
            if (alreadyUsed) continue;

            if (lower.indexOf(camLower) >= 0 || camLower.indexOf(lower) >= 0) {
                vf.assignedCamera = cameraNames[j2];
                console.log('[auto-assign] Matched video "' + vf.name + '" to camera "' + cameraNames[j2] + '" (substring)');
                break;
            }
        }
    }
}

/**
 * Show a full-screen overlay asking the user to select video files.
 * Returns the selected File[], or [] when the user continues without video
 * (the "Continue Without Video" button or Esc) — the caller then finishes
 * loading with no views, and videos can be attached via File → Load Videos.
 * A cancelled file picker leaves the overlay up.
 *
 * @param {string} refInfo - Video names to expect; the "Expected:" line is
 *   omitted when empty.
 * @param {object} [options]
 * @param {string} [options.title] - Overlay title (default is neutral, since
 *   callers load both `.slp` and project `.json` files).
 * @param {boolean} [options.folder] - Also offer "Select Session Folder": every
 *   camera's video at once when each sits in its own camera folder (a file
 *   picker cannot multi-select across folders). It resolves to
 *   `pickSessionFolderVideos`'s list — the folder's videos plus any campy
 *   manifests — so the caller must keep only the videos it can place on a
 *   camera (`assignFolderVideos`, `loading/video-file-pick.js`).
 */
export function forceVideoSelection(refInfo, options) {
    return new Promise(function (resolve) {
        var overlay = document.createElement('div');
        overlay.id = 'videoSelectOverlay';
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.85);z-index:10000;display:flex;flex-direction:column;align-items:center;justify-content:center;';

        // Esc continues without video (UI convention: modals close on Esc).
        function onKeyDown(ev) {
            if (ev.key === 'Escape') {
                ev.preventDefault();
                finish([]);
            }
        }
        function finish(files) {
            document.removeEventListener('keydown', onKeyDown);
            overlay.remove();
            resolve(files);
        }
        document.addEventListener('keydown', onKeyDown);

        var title = document.createElement('div');
        title.style.cssText = 'color:#fff;font-size:20px;font-weight:600;margin-bottom:8px;';
        title.textContent = (options && options.title) || 'Select the video file(s)';
        overlay.appendChild(title);

        if (refInfo) {
            var sub = document.createElement('div');
            sub.style.cssText = 'color:#aaa;font-size:14px;margin-bottom:24px;max-width:600px;text-align:center;word-break:break-all;';
            sub.textContent = 'Expected: ' + refInfo;
            overlay.appendChild(sub);
        }

        var btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex;gap:16px;flex-wrap:wrap;justify-content:center;';

        var withFolder = !!(options && options.folder);
        if (withFolder) {
            var btnFolder = document.createElement('button');
            btnFolder.style.cssText = 'padding:14px 40px;font-size:16px;font-weight:600;cursor:pointer;background:#4a9eff;color:#fff;border:none;border-radius:8px;';
            btnFolder.textContent = 'Select Session Folder';
            btnRow.appendChild(btnFolder);
            btnFolder.addEventListener('click', async function () {
                var picked = null;
                try { picked = await pickSessionFolderVideos(); } catch (e) { /* cancelled */ }
                if (picked) finish(picked);
                // A cancelled pick, or a folder with no video, leaves the overlay up.
            });
        }

        var btn = document.createElement('button');
        btn.style.cssText = withFolder
            ? 'padding:14px 40px;font-size:16px;font-weight:600;cursor:pointer;background:var(--bg-tertiary,#333);color:#fff;border:1px solid var(--border-color,#555);border-radius:8px;'
            : 'padding:14px 40px;font-size:16px;font-weight:600;cursor:pointer;background:#4a9eff;color:#fff;border:none;border-radius:8px;';
        btn.textContent = 'Select Video Files';
        btnRow.appendChild(btn);

        btn.addEventListener('click', async function () {
            var files = [];
            try { files = await pickVideoFiles(); } catch (e) { /* cancelled */ }
            if (files.length > 0) finish(files);
            // If cancelled / empty, overlay stays — Continue Without Video / Esc leave it
        });

        var btnSkip = document.createElement('button');
        btnSkip.style.cssText = 'padding:14px 40px;font-size:16px;font-weight:600;cursor:pointer;background:transparent;color:#aaa;border:1px solid var(--border-color,#555);border-radius:8px;';
        btnSkip.textContent = 'Continue Without Video';
        btnRow.appendChild(btnSkip);
        btnSkip.addEventListener('click', function () { finish([]); });

        overlay.appendChild(btnRow);
        document.body.appendChild(overlay);
    });
}

/**
 * The files a session-folder pick keeps: every video in the picked folder or
 * below it, except calibration clips (`isCalibrationVideoFile`), plus the
 * root-level campy manifests (`campyManifestsAmong`) so the caller can read the
 * recording's details. The videos are ALL of them — cameras the project does
 * not name included; matching them to cameras is the caller's job.
 *
 * @param {ArrayLike<File>} allFiles - what `pickFolder` returned
 * @returns {File[]} videos first (in the order given), then the manifests
 */
export function sessionFolderVideos(allFiles) {
    var videos = [];
    for (var fi = 0; fi < allFiles.length; fi++) {
        var file = allFiles[fi];
        var parts = (file.webkitRelativePath || file.name).split('/');
        if (parts.length < 2) continue;
        if (isVideoFileName(parts[parts.length - 1]) && !isCalibrationVideoFile(file)) videos.push(file);
    }
    return videos.length ? videos.concat(campyManifestsAmong(allFiles)) : [];
}

/**
 * "Select Session Folder", shared by both video prompts: the folder-pick tip
 * (`confirmFolderPick`), the folder picker, then `sessionFolderVideos`.
 *
 * @param {FileSystemHandle} [startIn] - open the picker in the folder holding
 *   this (`folderPickerStartFor`, `pickFolderNear`) instead: no tip, and a
 *   failure other than a cancel goes on the status.
 * @returns {Promise<File[]|null>} null when the pick was cancelled or the
 *   folder holds no video.
 */
export async function pickSessionFolderVideos(startIn) {
    var allFiles;
    if (startIn) {
        // Opens in the project's own folder (folderPickerStartFor): confirm it, no navigating.
        try { allFiles = await pickFolderNear(startIn); } catch (e) {
            if (!e || e.name !== 'AbortError') {
                console.warn('[videos] folder picker failed:', e);
                setStatus('Could not open that folder (' + ((e && e.message) || e) + ') — try Select Video Files', 'warning');
            }
            return null;
        }
    } else {
        if (!(await confirmFolderPick())) return null;
        allFiles = await pickFolder();
    }
    if (!allFiles || allFiles.length === 0) return null;
    var kept = sessionFolderVideos(allFiles);
    return kept.length ? kept : null;
}

/**
 * Match a folder name to a session name using exact, case-insensitive, and contains matching.
 * Returns true if a match is found.
 */
export function matchSessionFolder(folderName, sessionName) {
    if (folderName === sessionName) return true;
    var fLower = folderName.toLowerCase();
    var sLower = sessionName.toLowerCase();
    if (fLower === sLower) return true;
    if (fLower.indexOf(sLower) >= 0 || sLower.indexOf(fLower) >= 0) return true;
    return false;
}

/**
 * Pick a parent directory and match subdirectories to session names.
 * Uses File System Access API (showDirectoryPicker) to scan subdirs,
 * then matches each subdir to a session name. Where its handles cannot be
 * read (`canReadDirectoryHandles`: no API, or the desktop app's write-only
 * polyfill) it picks with webkitdirectory and groups the files by subfolder.
 *
 * @param {string[]} sessionNames - Names of sessions to match
 * @returns {Promise<{matched: Map<string, File[]>, unmatched: string[]}>}
 *   matched: Map of sessionName → files from that session's folder
 *   unmatched: session names with no matching folder
 */
export async function pickParentDirectoryForSessions(sessionNames) {
    if (!(await confirmFolderPick())) return null;
    if (!canReadDirectoryHandles()) {
        // Fall back to pickFolder (webkitdirectory) — can't enumerate subdirs individually
        var allFiles = await pickFolder();
        if (!allFiles || allFiles.length === 0) return null;

        // Group files by top-level subdirectory
        var dirFiles = {};
        for (var i = 0; i < allFiles.length; i++) {
            var relPath = allFiles[i].webkitRelativePath || allFiles[i].name;
            var parts = relPath.split('/');
            // parts[0] = parent dir, parts[1] = session subdir, parts[2] = camera subdir, parts[3+] = files
            // Skip files at session root (only include files inside camera subdirs)
            // ...except a campy recording's manifests (session.json,
            // campy-live-session*.json), kept for adoptCampyRecording.
            var isCampyManifest = parts.length === 3
                && (parts[2] === 'session.json' || /^campy-live-session.*\.json$/.test(parts[2]));
            if (parts.length < 4 && !isCampyManifest) continue;
            // Skip per-camera calibration clips (back/calibration_images/...).
            if (isCalibrationVideoFile(allFiles[i])) continue;
            var dirName = parts[1];
            if (!dirFiles[dirName]) dirFiles[dirName] = [];
            dirFiles[dirName].push(allFiles[i]);
        }

        var matched = new Map();
        var usedDirs = new Set();
        for (var si = 0; si < sessionNames.length; si++) {
            var sessName = sessionNames[si];
            for (var dirName in dirFiles) {
                if (usedDirs.has(dirName)) continue;
                if (matchSessionFolder(dirName, sessName)) {
                    matched.set(sessName, dirFiles[dirName]);
                    usedDirs.add(dirName);
                    break;
                }
            }
        }
        var unmatched = sessionNames.filter(function (n) { return !matched.has(n); });
        return { matched: matched, unmatched: unmatched };
    }

    // Use File System Access API for reliable enumeration
    var parentHandle;
    try {
        parentHandle = await window.showDirectoryPicker({ mode: 'read' });
    } catch (e) {
        if (e.name === 'AbortError') return null;
        throw e;
    }

    // Scan immediate subdirectories
    var subdirs = [];
    for await (var [name, handle] of parentHandle) {
        if (handle.kind === 'directory') {
            subdirs.push({ name: name, handle: handle });
        }
    }

    // Match subdirs to session names
    var matched = new Map();
    var usedDirs = new Set();
    for (var si = 0; si < sessionNames.length; si++) {
        var sessName = sessionNames[si];
        // Try exact first, then case-insensitive, then contains
        var bestMatch = null;
        for (var di = 0; di < subdirs.length; di++) {
            if (usedDirs.has(di)) continue;
            if (subdirs[di].name === sessName) { bestMatch = di; break; }
        }
        if (bestMatch === null) {
            for (var di = 0; di < subdirs.length; di++) {
                if (usedDirs.has(di)) continue;
                if (subdirs[di].name.toLowerCase() === sessName.toLowerCase()) { bestMatch = di; break; }
            }
        }
        if (bestMatch === null) {
            for (var di = 0; di < subdirs.length; di++) {
                if (usedDirs.has(di)) continue;
                var dLower = subdirs[di].name.toLowerCase();
                var sLower = sessName.toLowerCase();
                if (dLower.indexOf(sLower) >= 0 || sLower.indexOf(dLower) >= 0) { bestMatch = di; break; }
            }
        }
        if (bestMatch !== null) {
            usedDirs.add(bestMatch);
            showLoading('Scanning folder: ' + subdirs[bestMatch].name + '...');
            var allFiles = await enumerateDirectoryHandle(subdirs[bestMatch].handle, subdirs[bestMatch].name, null);
            // Only include files inside camera subdirectories (not at session root)
            // Root files have paths like "Session/file.mp4" (2 parts)
            // Camera subdir files have "Session/CamA/file.mp4" (3+ parts)
            var files = allFiles.filter(function (f) {
                var rp = f.webkitRelativePath || f.name;
                if (rp.split('/').length < 3) return false;
                // Exclude per-camera calibration clips (calibration_images/).
                return !isCalibrationVideoFile(f);
            });
            // A campy recording's manifests sit at the session root; keep them
            // for adoptCampyRecording (callers' video filters drop them).
            matched.set(sessName, files.concat(campyManifestsAmong(allFiles)));
        }
    }

    var unmatched = sessionNames.filter(function (n) { return !matched.has(n); });
    return { matched: matched, unmatched: unmatched };
}

/**
 * Show a summary of matched/unmatched sessions after parent directory scan.
 * Returns a promise that resolves when the user clicks Continue.
 */
export function showParentDirMatchSummary(matched, unmatched) {
    return new Promise(function (resolve) {
        var overlay = document.createElement('div');
        overlay.id = 'parentDirSummaryOverlay';
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.85);z-index:10000;display:flex;flex-direction:column;align-items:center;justify-content:center;';

        var box = document.createElement('div');
        box.style.cssText = 'background:#1e1e2e;border-radius:12px;padding:32px;max-width:500px;width:90%;color:#fff;';

        var title = document.createElement('div');
        title.style.cssText = 'font-size:18px;font-weight:600;margin-bottom:16px;';
        title.textContent = 'Session Folder Matching';
        box.appendChild(title);

        // Matched list
        if (matched.size > 0) {
            var matchLabel = document.createElement('div');
            matchLabel.style.cssText = 'color:#4caf50;font-weight:600;margin-bottom:6px;';
            matchLabel.textContent = 'Matched (' + matched.size + '):';
            box.appendChild(matchLabel);
            matched.forEach(function (files, sessName) {
                var row = document.createElement('div');
                row.style.cssText = 'color:#ccc;font-size:13px;padding:2px 0 2px 12px;';
                row.textContent = '\u2713 ' + sessName;
                box.appendChild(row);
            });
        }

        // Unmatched list
        if (unmatched.length > 0) {
            var unmatchLabel = document.createElement('div');
            unmatchLabel.style.cssText = 'color:#ff9800;font-weight:600;margin-top:12px;margin-bottom:6px;';
            unmatchLabel.textContent = 'Unmatched (' + unmatched.length + '):';
            box.appendChild(unmatchLabel);
            for (var i = 0; i < unmatched.length; i++) {
                var row = document.createElement('div');
                row.style.cssText = 'color:#ccc;font-size:13px;padding:2px 0 2px 12px;';
                row.textContent = '\u2717 ' + unmatched[i] + ' — will prompt individually';
                box.appendChild(row);
            }
        }

        var btnContinue = document.createElement('button');
        btnContinue.style.cssText = 'margin-top:20px;padding:12px 36px;font-size:15px;font-weight:600;cursor:pointer;background:#4a9eff;color:#fff;border:none;border-radius:8px;';
        btnContinue.textContent = 'Continue';
        btnContinue.addEventListener('click', function () {
            overlay.remove();
            resolve();
        });
        box.appendChild(btnContinue);

        overlay.appendChild(box);
        document.body.appendChild(overlay);
    });
}

/**
 * Video selection dialog with "Select Session Folder" option.
 * Scans the folder for videos in camera subdirectories and matches them
 * to the manifest entries by camera name or filename.
 *
 * @param {string} refInfo - Camera info string
 * @param {string} sessionName - Current session name
 * @param {object} [options] - Optional settings
 * @param {string[]} [options.allSessionNames] - All session names (enables parent dir option)
 * @returns {Promise<File[]|{parentResult: {matched: Map, unmatched: string[]}}>}
 */
/**
 * Where the videos prompt's folder picker should open: the folder of the `.slp` being
 * opened, when it was picked with the File System Access picker (Load Project, Load SLP
 * keep its handle in `state.slpFileHandle`) and the browser's `showDirectoryPicker` can
 * READ a folder (`canReadDirectoryHandles`: not the desktop app's write-only polyfill).
 * A page given one file cannot read the folder around it, but it can open the folder
 * picker there, so the user confirms the folder instead of finding it again. The
 * handle must be this file's: one left from an earlier project would open its folder.
 * @param {?File} file  the `.slp` being opened
 * @returns {?FileSystemFileHandle}
 */
export function folderPickerStartFor(file) {
    var h = projectFolderStart();
    if (!h || !file || h.name !== file.name || !canReadDirectoryHandles()) return null;
    return h;
}

/**
 * Pick a folder with `showDirectoryPicker`, opening in the folder holding `startIn`,
 * and list its files as `pickFolder` does (each with `webkitRelativePath`, e.g.
 * "session/cam1/cam1.mp4"), down to `maxDepth` levels.
 * Where handles cannot be read (`canReadDirectoryHandles`; `folderPickerStartFor`
 * then gives no `startIn`, so this is a guard) it is `pickFolder` instead, which
 * resolves `[]` on cancel.
 * @param {FileSystemHandle} startIn
 * @param {number} [maxDepth]  3: the folder, camera folders, their files
 * @returns {Promise<File[]>}  rejects with AbortError on cancel
 */
export async function pickFolderNear(startIn, maxDepth) {
    if (!canReadDirectoryHandles()) return pickFolder();
    maxDepth = maxDepth || 3;
    var dir = await window.showDirectoryPicker({ id: 'lucid-session-folder', startIn: startIn, mode: 'read' });
    var out = [];
    async function walk(handle, prefix, depth) {
        for await (var entry of handle.values()) {
            var rel = prefix + '/' + entry.name;
            if (entry.kind === 'file') {
                var f = await entry.getFile();
                Object.defineProperty(f, 'webkitRelativePath', { value: rel });
                out.push(f);
            } else if (depth < maxDepth) {
                await walk(entry, rel, depth + 1);
            }
        }
    }
    await walk(dir, dir.name, 1);
    return out;
}

export function forceVideoSelectionWithFolder(refInfo, sessionName, options) {
    var allSessionNames = options && options.allSessionNames;
    var allowSkip = options && options.allowSkip;
    var startIn = options && options.startIn;
    return new Promise(function (resolve) {
        var overlay = document.createElement('div');
        overlay.id = 'videoSelectOverlay';
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.85);z-index:10000;display:flex;flex-direction:column;align-items:center;justify-content:center;';

        // Esc skips the prompt (UI convention: modals close on Esc). Every
        // caller treats a null result as "no videos picked" and continues.
        function onKeyDown(ev) {
            if (ev.key === 'Escape') {
                ev.preventDefault();
                finish(null);
            }
        }
        function finish(result) {
            document.removeEventListener('keydown', onKeyDown);
            overlay.remove();
            resolve(result);
        }
        document.addEventListener('keydown', onKeyDown);

        var title = document.createElement('div');
        title.style.cssText = 'color:#fff;font-size:20px;font-weight:600;margin-bottom:8px;';
        title.textContent = 'Select folder for: ' + sessionName;
        overlay.appendChild(title);

        if (refInfo) {
            var sub = document.createElement('div');
            sub.style.cssText = 'color:#aaa;font-size:14px;margin-bottom:24px;max-width:600px;text-align:center;word-break:break-all;';
            sub.textContent = refInfo;
            overlay.appendChild(sub);
        }

        var btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex;gap:16px;flex-wrap:wrap;justify-content:center;';

        // Parent directory button (only when multiple sessions)
        if (allSessionNames && allSessionNames.length > 1) {
            var btnParent = document.createElement('button');
            btnParent.style.cssText = 'padding:14px 40px;font-size:16px;font-weight:600;cursor:pointer;background:#7c4dff;color:#fff;border:none;border-radius:8px;';
            btnParent.textContent = 'Select Parent Directory';
            btnRow.appendChild(btnParent);

            btnParent.addEventListener('click', async function () {
                var result;
                try { result = await pickParentDirectoryForSessions(allSessionNames); } catch (e) { console.error(e); return; }
                if (!result) return; // cancelled
                finish({ parentResult: result });
            });
        }

        var btnFolder = document.createElement('button');
        btnFolder.style.cssText = 'padding:14px 40px;font-size:16px;font-weight:600;cursor:pointer;background:#4a9eff;color:#fff;border:none;border-radius:8px;';
        btnFolder.textContent = 'Select Session Folder';
        btnRow.appendChild(btnFolder);

        var btnFiles = document.createElement('button');
        btnFiles.style.cssText = 'padding:14px 40px;font-size:16px;font-weight:600;cursor:pointer;background:var(--bg-tertiary,#333);color:#fff;border:1px solid var(--border-color,#555);border-radius:8px;';
        btnFiles.textContent = 'Select Video Files';
        btnRow.appendChild(btnFiles);

        overlay.appendChild(btnRow);

        // Folder button — scan for videos in camera subdirs
        btnFolder.addEventListener('click', async function () {
            var picked = null;
            try { picked = await pickSessionFolderVideos(startIn); } catch (e) { return; }
            if (picked) finish(picked);
        });

        // Files button — fallback to individual file picker
        btnFiles.addEventListener('click', async function () {
            var files = [];
            try { files = await pickVideoFiles(); } catch (e) { /* cancelled */ }
            if (files.length > 0) {
                finish(files);
            }
        });

        // Optional explicit skip (lazy project reopen: videos can be attached
        // later via File → Load Videos).
        if (allowSkip) {
            var btnSkip = document.createElement('button');
            btnSkip.style.cssText = 'padding:14px 40px;font-size:16px;font-weight:600;cursor:pointer;background:transparent;color:#aaa;border:1px solid var(--border-color,#555);border-radius:8px;';
            btnSkip.textContent = 'Skip — Load Videos Later';
            btnRow.appendChild(btnSkip);
            btnSkip.addEventListener('click', function () { finish(null); });
        }

        document.body.appendChild(overlay);
    });
}

export function createViewForVideoFile(videoFile) {
    var name = videoFile.assignedCamera || videoFile.name;
    if (!name) return null;

    // Create view data object (canvases created by VideoPaneRenderer)
    var view = {
        name: name,
        decoder: videoFile.decoder,
        canvas: null,
        ctx: null,
        overlayCanvas: null,
        overlayCtx: null,
        videoWidth: videoFile.videoWidth,
        videoHeight: videoFile.videoHeight,
        wrapper: null,
    };

    state.views.push(view);

    // Register this video's index in the active session
    if (state.session) {
        var vfIdx = state.videoFiles.indexOf(videoFile);
        if (vfIdx >= 0 && state.session.videoFileIndices.indexOf(vfIdx) < 0) {
            state.session.videoFileIndices.push(vfIdx);
        }
        // Block 1: refresh the uploaded-camera list so the timeline
        // picks up the newly-added view immediately.
        recomputeUploadedCameras(state.session, state);
    }

    return view;
}

/**
 * Undo `createViewForVideoFile` + the `state.videoFiles` entry behind it:
 * take one loaded video out of the project entirely (luc3d #216).
 *
 * The Videos tab's `Remove Video` used to splice the video out of
 * `state.videoFiles` and remove the view's `.video-cell` ELEMENT, which left
 * the dockview panel and the view-strip thumbnail in place — so the viewer
 * showed an empty, still-titled pane for a video that no longer existed. The
 * whole teardown has to happen, in this order:
 *
 *  - the dock pane closes (`removeVideoPanel`), which is also what clears the
 *    strip item's in-dock dot;
 *  - the view leaves `state.views`, which is what `populateViewStrip` renders
 *    the thumbnails from, so the strip item goes with it;
 *  - the DECODER is closed. Nothing will ask it for a frame again, and it
 *    holds a WebCodecs `VideoDecoder`, a mediabunny `Input` and a cache of
 *    decoded frames — all of which survive the view being dropped, since the
 *    pool keeps its own reference.
 *
 * The session's CAMERA is deliberately kept: it carries the calibration and
 * every annotation made against it, and "this camera has no video loaded" is
 * an ordinary state (`recomputeUploadedCameras` is what keeps the timeline
 * from drawing a gutter row for it).
 *
 * Accepts an entry of `state.videoFiles`, or any `{name, assignedCamera}`
 * descriptor naming a view — the Videos table falls back to synthesising rows
 * from `state.views` when `state.videoFiles` is empty, and a row the user can
 * select has to be a row they can remove. A descriptor that matches a real
 * `state.videoFiles` entry by name is resolved to it first, so the file entry
 * is never left behind.
 *
 * @param {Object} videoFile - an entry of `state.videoFiles`, or a view descriptor
 * @returns {boolean} true if the video was found and removed
 */
export function removeVideoFile(videoFile) {
    if (!videoFile) return false;
    var viewName = videoFile.assignedCamera || videoFile.name;
    if (!viewName) return false;
    var vfIdx = state.videoFiles.indexOf(videoFile);
    if (vfIdx < 0) {
        for (var ri = 0; ri < state.videoFiles.length; ri++) {
            var cand = state.videoFiles[ri];
            if ((cand.assignedCamera || cand.name) === viewName) { vfIdx = ri; videoFile = cand; break; }
        }
    }
    var hasView = state.views.some(function (v) { return v.name === viewName; });
    if (vfIdx < 0 && !hasView) return false;
    var decoder = videoFile.decoder;
    // Single-view mode names its view by POSITION in `state.views`, so the
    // splice below has to be followed by a re-derivation, not a clamp. Noted
    // before anything moves.
    var soloView = state.views[state.singleViewIndex];
    var soloName = soloView ? soloView.name : null;

    // 1. Close the dock pane(s) for this view — the whole panel, not just its
    //    canvases, so the viewer area loses it rather than going blank.
    if (paneManager && typeof paneManager.removeVideoPanel === 'function') {
        paneManager.removeVideoPanel(viewName);
    }

    // 2. Drop the view. Matched by NAME (what the pane, the strip and every
    //    overlay key off), and by decoder identity as a fallback for a view
    //    whose camera was renamed out from under `assignedCamera`.
    for (var i = state.views.length - 1; i >= 0; i--) {
        var v = state.views[i];
        if (v.name !== viewName && !(decoder && v.decoder === decoder)) continue;
        if (v.wrapper && v.wrapper.parentNode) v.wrapper.remove();
        v.canvas = null; v.ctx = null;
        v.overlayCanvas = null; v.overlayCtx = null;
        v.wrapper = null; v.decoder = null;
        state.views.splice(i, 1);
    }

    // 3. Splice the video file out, then REMAP every session's
    //    `videoFileIndices` — they are indices INTO `state.videoFiles`, so a
    //    splice shifts every later one down by one. Leaving them alone
    //    re-associates each session with its neighbour's video on the next
    //    session switch.
    if (vfIdx >= 0) {
        state.videoFiles.splice(vfIdx, 1);
        for (var si = 0; si < state.sessions.length; si++) {
            var sess = state.sessions[si];
            if (!sess || !sess.videoFileIndices) continue;
            var remapped = [];
            for (var fi = 0; fi < sess.videoFileIndices.length; fi++) {
                var idx = sess.videoFileIndices[fi];
                if (idx === vfIdx) continue;
                remapped.push(idx > vfIdx ? idx - 1 : idx);
            }
            sess.videoFileIndices = remapped;
        }
    }

    // 4. Release the decoder. It is reachable from the cross-session pool too,
    //    so drop it there first or the next session switch hands a closed
    //    decoder to `switchSource`.
    if (decoder) {
        var poolIdx = state.decoderPool ? state.decoderPool.indexOf(decoder) : -1;
        if (poolIdx >= 0) state.decoderPool.splice(poolIdx, 1);
        var coldIdx = state._decoderPoolCold ? state._decoderPoolCold.indexOf(decoder) : -1;
        if (coldIdx >= 0) {
            if (decoder._coldTimer) { clearTimeout(decoder._coldTimer); decoder._coldTimer = null; }
            state._decoderPoolCold.splice(coldIdx, 1);
        }
        if (typeof decoder.close === 'function') {
            try { decoder.close(); } catch (_e) { /* already closed */ }
        }
        videoFile.decoder = null;
    }

    // 5. Re-seat `singleViewIndex` on the view it was NAMING, not on the
    //    position it happened to hold. Removing a video that sits BEFORE the
    //    solo'd one shifts every later view down a slot, so a clamp (which
    //    only catches a dangling index) left the index in range and pointing
    //    at the next camera along — solo silently showed a different view
    //    from the one the user put it on. Removing the solo'd view itself has
    //    no right answer, so it falls back to the clamp.
    var soloIdx = soloName === null ? -1
        : state.views.findIndex(function (v) { return v.name === soloName; });
    state.singleViewIndex = soloIdx >= 0
        ? soloIdx
        : Math.min(state.singleViewIndex, Math.max(0, state.views.length - 1));
    if (state.views.length === 0) state.viewMode = 'grid';
    if (interactionManager && interactionManager.lastInteractedView === viewName) {
        interactionManager.lastInteractedView = state.views.length > 0 ? state.views[0].name : null;
    }
    // A stale name in the strip's multi-selection is not merely cosmetic: a
    // non-empty `multiSelectViews` is what suppresses the active-pane
    // highlight, so one left behind would mute it for the rest of the session.
    multiSelectViews.delete(viewName);

    // 6. Resettle everything derived from the view list.
    updateTotalFrames();
    populateViewStrip();
    populateSessionStrip();
    rebuildVideoController();
    if (state.session) {
        recomputeUploadedCameras(state.session, state);
        if (timeline) timeline.refreshTracks(state.session);
    }
    var soloNow = state.viewMode === 'single' ? state.views[state.singleViewIndex] : null;
    if (soloNow && !(paneManager.dockedViews.get(soloNow.name) > 0)) {
        // Single-view mode shows exactly one pane, and that pane was the one
        // just closed — so the dock is empty while views remain. Re-render it
        // on the view solo now falls to, rather than leaving the user in solo
        // mode staring at nothing with no way back but `g`.
        // `updateVideoGridDisplay` ends in `refreshPaneInteractions`, which
        // subsumes the fit/seek/redraw below.
        updateVideoGridDisplay();
    } else if (state.views.length > 0) {
        fitCanvasesToCells();
        if (videoController) videoController.seekToFrame(state.currentFrame);
    } else {
        var emptyMsg = document.getElementById('videoDockEmpty');
        if (emptyMsg) emptyMsg.classList.remove('hidden');
    }
    drawAllOverlays(state.currentFrame);
    updateInfoPanel();

    return true;
}

/**
 * Update grid layout — no-op with dockview (layout managed by dock system).
 */
export function updateGridLayout() {
    // Dockview manages panel layout
}

/**
 * Create a per-cell video prompt in the grid for a camera that needs a video loaded.
 */
export function createVideoPromptCell(cameraName, referencedFilename) {
    var dockEl = document.getElementById('videoDock');

    var cell = document.createElement('div');
    cell.className = 'video-cell video-prompt-cell';
    cell.id = 'cell-' + cameraName;
    cell.style.cssText = 'display:flex;align-items:center;justify-content:center;min-height:200px;';

    var promptDiv = document.createElement('div');
    promptDiv.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100%;background:var(--bg-secondary,#1e1e1e);border:1px dashed var(--border,#444);border-radius:4px;';

    var camLabel = document.createElement('div');
    camLabel.style.cssText = 'font-size:16px;font-weight:600;color:var(--text-primary,#e0e0e0);margin-bottom:4px;';
    camLabel.textContent = cameraName;
    promptDiv.appendChild(camLabel);

    if (referencedFilename && referencedFilename !== '.') {
        var fnEl = document.createElement('div');
        fnEl.style.cssText = 'font-size:12px;color:var(--text-muted,#888);margin-bottom:12px;';
        fnEl.textContent = referencedFilename;
        promptDiv.appendChild(fnEl);
    }

    var btn = document.createElement('button');
    btn.className = 'btn btn-primary';
    btn.textContent = 'Load Video';
    btn.style.cssText = 'padding:10px 24px;font-size:14px;cursor:pointer;background:var(--accent,#4a9eff);color:#fff;border:none;border-radius:6px;';
    btn.addEventListener('click', async function () {
        try {
            var files = await pickVideoFiles();
            if (files.length === 0) return;

            var vf = files[0];
            showLoading('Loading ' + vf.name + '...');
            var decoder = new OnDemandVideoDecoder({ cacheSize: 60, lookahead: 10 });
            await decoder.init(vf);

            var videoFileEntry = {
                file: vf,
                name: vf.name.replace(/\.[^.]+$/, ''),
                decoder: decoder,
                videoWidth: decoder.videoTrack.video.width,
                videoHeight: decoder.videoTrack.video.height,
                frameCount: decoder.samples.length,
                assignedCamera: cameraName,
                videoPath: vf.webkitRelativePath || vf.name,
            };
            state.videoFiles.push(videoFileEntry);

            // Remove prompt cell and create real view
            cell.remove();
            createViewForVideoFile(videoFileEntry);
            updateTotalFrames();

            rebuildVideoController();
            requestAnimationFrame(function () { fitCanvasesToCells(); });

            if (videoController) {
                if (state.views.length === 1) {
                    var firstFrame = 0;
                    for (var [fIdx] of state.session.frameGroups) {
                        firstFrame = fIdx;
                        break;
                    }
                    state.currentFrame = firstFrame;
                    await videoController.seekToFrame(firstFrame);
                } else {
                    await videoController.seekToFrame(state.currentFrame);
                }
            }
            drawAllOverlays(state.currentFrame);
            updateInfoPanel();

            hideLoading();
            setStatus('Video loaded for ' + cameraName, 'success');
        } catch (e) {
            hideLoading();
            console.error('Failed to load video:', e);
            setStatus('Video load error: ' + e.message, 'error');
        }
    });

    promptDiv.appendChild(btn);
    cell.appendChild(promptDiv);

    // Hide the dock empty message and append the prompt cell directly
    hideWelcomeOverlay();
    dockEl.appendChild(cell);
}

/**
 * Fit all canvases to their cells while maintaining video aspect ratio.
 * With dockview, CSS handles basic sizing via max-width/max-height,
 * but we still need to ensure canvas display dimensions are correct.
 */
export function fitCanvasesToCells() {
    for (var i = 0; i < state.views.length; i++) {
        var view = state.views[i];
        if (!view.canvas || !view.wrapper) continue;

        var cell = view.canvas.closest('.video-cell');
        if (!cell) continue;

        var cellW = cell.clientWidth;
        var cellH = cell.clientHeight;
        if (cellW <= 0 || cellH <= 0) continue;

        var videoAR = view.videoWidth / view.videoHeight;
        var cellAR = cellW / cellH;

        var cssW, cssH;
        if (videoAR > cellAR) {
            cssW = cellW;
            cssH = cellW / videoAR;
        } else {
            cssH = cellH;
            cssW = cellH * videoAR;
        }

        cssW = Math.floor(cssW);
        cssH = Math.floor(cssH);

        view.canvas.style.width = cssW + 'px';
        view.canvas.style.height = cssH + 'px';
        if (view.overlayCanvas) {
            if (view._overlayPlan && view._overlayPlan.windowed) {
                // A zoomed-in overlay is a WINDOW onto the box, sized and placed
                // by `applyOverlayPlan` (`ui/rendering.js`): stretching it to the
                // whole box would smear the skeleton until the next redraw. If
                // the box changed, the window no longer covers it, so this
                // queues the redraw that re-plans it; otherwise nothing to do.
                noteOverlayViewTransform(view);
            } else {
                view.overlayCanvas.style.width = cssW + 'px';
                view.overlayCanvas.style.height = cssH + 'px';
            }
        }
    }
    if (viewport3d) viewport3d.resize();
}

/**
 * Re-derive every view's zoom against its current canvas box and
 * devicePixelRatio: preserves the scale (re-constraining the pan), except that
 * a view at native resolution gets its 1:1 scale recomputed.
 */
export function reapplyAllZoom() {
    if (!videoController) return;
    for (var i = 0; i < state.views.length; i++) {
        videoController.reapplyZoom(state.views[i]);
    }
}

export var cellResizeObserver = new ResizeObserver(function (entries) {
    requestAnimationFrame(function () {
        fitCanvasesToCells();
        reapplyAllZoom();
    });
});

window.addEventListener('resize', fitCanvasesToCells);

// A view at native resolution shows one video pixel per DEVICE pixel, so its
// scale depends on devicePixelRatio. Dragging the window to a display with
// another DPR changes it without resizing anything, so no ResizeObserver
// fires; re-derive every view's zoom when it changes. (Browser zoom changes
// DPR too, but that one also resizes the cells.)
(function watchDevicePixelRatio() {
    if (typeof window.matchMedia !== 'function') return;
    var mq = window.matchMedia('(resolution: ' + window.devicePixelRatio + 'dppx)');
    if (!mq || typeof mq.addEventListener !== 'function') return;
    mq.addEventListener('change', function onDprChange() {
        mq.removeEventListener('change', onDprChange);
        reapplyAllZoom();
        watchDevicePixelRatio();
    });
})();

export function rebuildVideoController() {
    // Detach old interaction handlers
    if (interactionManager) {
        interactionManager.detach();
    }

    // Recreate video controller
    setVideoController(new VideoController(state, {
        updateSeekbar: updateSeekbar,
        drawOverlays: drawAllOverlays,
        isViewShown: isViewDocked,
        onPlaybackStateChange: onPlaybackStateChange,
        log: window.logMessage,
        // Redraws the views that zoomed before the next paint, so names keep
        // their size through a wheel zoom (was a 200 ms debounce).
        onZoomChange: noteOverlayZoomChange,
        onViewTransform: noteOverlayViewTransform,
    }));

    // Set up zoom handlers for views that have been docked (have canvases)
    for (const view of state.views) {
        if (!view._zoomSetup && view.canvas) {
            view._zoomSetup = true;
            videoController.initZoom(view);
            const cell = view.canvas.closest('.video-cell');
            if (cell) videoController.setupZoomHandlers(view, cell);
        }
    }

    setupInteraction();
    if (timeline) {
        timeline.setData(state.session);
    }

    refreshReadoutTotals();
    document.getElementById('fpsDisplay').textContent = state.fps.toFixed(1) + ' fps';

    // Surface frame-accurate mediabunny backend failures in the status bar
    // (issue #115) — previously only a console.warn, invisible without
    // opening devtools. `_mediabunnyEnabled()` defaults ON for every decoder,
    // so a decoder with a real video but no `_mbBackend` means its init
    // silently failed and it's falling back to less-precise HTML5 seeking;
    // this makes that visible at a glance instead of requiring the user to
    // dig through the console to confirm which backend is actually active.
    //
    // A decoder whose codec this browser's WebCodecs cannot decode (Firefox +
    // HEVC) dropped its backend ON PURPOSE (`_mbUnavailable.reason === 'codec'`,
    // see OnDemandVideoDecoder._initMediabunny); it is told apart from a failed
    // init, since its stepping is exact (mid-frame <video> seeks), just slower.
    var missing = state.views.filter(function (v) {
        return v.decoder && !v.decoder._mbBackend;
    });
    var undecodable = missing.filter(function (v) {
        return v.decoder._mbUnavailable && v.decoder._mbUnavailable.reason === 'codec';
    });
    var initFailed = missing.length - undecodable.length;
    var parts = [];
    if (undecodable.length > 0) {
        var CODEC_NAMES = { avc: 'H.264', hevc: 'HEVC', vp8: 'VP8', vp9: 'VP9', av1: 'AV1' };
        var u = undecodable[0].decoder._mbUnavailable;
        var codecName = CODEC_NAMES[u.codec] || u.codecString || 'this video';
        parts.push(undecodable.length + ' of ' + state.views.length
            + ' camera(s) step with <video> seeks: this browser cannot decode ' + codecName
            + ' with WebCodecs, so stepping is slower');
    }
    if (initFailed > 0) {
        parts.push(initFailed + ' of ' + state.views.length
            + ' camera(s) fell back to HTML5 seeking (frame-accurate mediabunny init failed) — stepping may be a frame or two off');
    }
    if (parts.length) setStatus(parts.join('; '), 'warning');
}

export function updateTotalFrames() {
    var maxFrames = 0;
    var bestFps = 30;
    var estimated = false;
    for (var i = 0; i < state.views.length; i++) {
        var d = state.views[i].decoder;
        if (d && d.samples && d.samples.length > maxFrames) {
            maxFrames = d.samples.length;
            estimated = !!(d.videoTrack && d.videoTrack.duration > 0);
            bestFps = estimated
                ? d.samples.length / (d.videoTrack.duration / d.videoTrack.timescale)
                : 30;
        }
    }
    // A campy recording says its frame rate (session.json); the video's own
    // estimate is kept only to say when the two disagree.
    var rec = state.session && state.session.campyRecording;
    var campyFps = rec && rec.frameRate ? rec.frameRate : 0;
    if (campyFps && maxFrames > 0) {
        rec.videoFrameRate = estimated && frameRatesDisagree(campyFps, bestFps) ? bestFps : null;
        if (rec.videoFrameRate) {
            console.warn('[campy] session.json says ' + campyFps + ' fps, the video ' + bestFps.toFixed(3)
                + ' fps: using session.json');
        }
    }
    var fpsEl = document.getElementById('fpsDisplay');
    fpsEl.title = campyFps ? 'Frame rate from the recording\'s session.json' : '';
    if (maxFrames > 0) {
        state.totalFrames = maxFrames;
        state.fps = campyFps || bestFps;
        refreshReadoutTotals();
        fpsEl.textContent = state.fps.toFixed(1) + ' fps';
        if (timeline) {
            timeline.setTotalFrames(maxFrames);
        }
    } else {
        // No decoders — empty session. Reset so previous session's
        // frame count cannot leak into this one.
        state.totalFrames = 0;
        state.fps = campyFps || 30;
        refreshReadoutTotals();
        fpsEl.textContent = state.fps.toFixed(1) + ' fps';
        if (timeline) {
            timeline.setTotalFrames(1);
        }
    }
}

/**
 * Read a campy recording's manifests (session.json and campy-live-session*.json,
 * `loading/campy-session.js`) from a picked folder's files onto
 * `session.campyRecording`. A folder without session.json leaves the session
 * untouched and returns null. Never throws: an unreadable manifest is logged
 * and the load goes on as if there were none.
 *
 * In memory only — never written to the .slp; picking the folder again reads
 * it again.
 *
 * @param {Session} session
 * @param {ArrayLike<File>} files
 * @param {{calibFile?: File, calibrationNames?: string[]}} [opts] — the
 *   calibration file this load read (its SHA-256 is compared with
 *   campy-live's), and the calibration's camera names (compared with
 *   session.json's cameras). `record`: one this load already read with
 *   `readCampyRecording(files)`, so it is not read twice.
 */
/**
 * The arena's floor and walls from the campy cage beside the calibration this
 * load read (`pickCalibrationFile`'s `cage`: `<calibration>.cage.json`, made
 * by campy's `campy-cage`), on `session.campyCage` (pose/cage-mirrors.js):
 * animal outlines use them as mirrors. Read, never written; a file that does
 * not parse leaves none. A cage the session's `.slp` carries in its provenance
 * (campy-label-pack, `adoptProvenanceCage`) wins over the file. -> the cage or null
 */
export async function adoptCampyCage(session, file) {
    if (!session) return null;
    // A cage the `.slp` carries wins (campy-label-pack's, re-based onto the
    // session's cameras): the file beside the calibration has no cameras to
    // check it against.
    if (adoptProvenanceCage(session)) {
        if (file) console.log('[campy] ' + session.name + ': ' + file.name + ' not read; the .slp carries its own cage');
        return session.campyCage;
    }
    session.campyCage = null;
    if (!file) return null;
    try {
        session.campyCage = parseCampyCage(await file.text());
    } catch (e) {
        console.warn('[campy] could not read ' + file.name + ':', e);
    }
    if (session.campyCage) console.log('[campy] ' + session.name + ': cage from ' + file.name + ' (floor and 4 walls, ' + session.campyCage.height + ' high)');
    else console.warn('[campy] ' + file.name + ' is not a campy cage: ignored');
    return session.campyCage;
}

export async function adoptCampyRecording(session, files, opts) {
    if (!session || !files) return null;
    var rec;
    try {
        rec = (opts && opts.record) || await readCampyRecording(files);
    } catch (e) {
        console.warn('[campy] could not read session.json:', e);
        rec = null;
    }
    if (!rec) return null;
    session.campyRecording = rec;
    console.log('[campy] ' + session.name + ': session.json (' + (rec.status || 'no status') + ', '
        + (rec.frameRate || '?') + ' fps, ' + rec.cameras.length + ' camera(s)), '
        + rec.live.length + ' campy-live manifest(s)');
    var names = opts && opts.calibrationNames;
    if (names && names.length) rec.cameraMismatch = compareCampyCameraNames(rec, names);
    if (opts && opts.calibFile) await checkCampyCalibration(session, opts.calibFile);
    return rec;
}

/**
 * Compare a calibration file's SHA-256 with the calibrations campy-live
 * tracked this recording with (`campy-live-session*.json`). Sets
 * `session.campyRecording.calibrationCheck`; a no-op for a session that is no
 * campy recording, or whose campy-live runs had no calibration.
 */
export async function checkCampyCalibration(session, calibFile) {
    var rec = session && session.campyRecording;
    if (!rec || !calibFile || !rec.live.some(function (l) { return l.calibration; })) return null;
    try {
        var sha = await sha256Hex(await readBlobArrayBuffer(calibFile));
        rec.calibrationCheck = compareCalibrationSha256(rec, sha, calibFile.name);
        if (rec.calibrationCheck && !rec.calibrationCheck.matches) {
            console.warn('[campy] ' + calibFile.name + ' SHA-256 ' + sha + ' is not campy-live\'s:',
                rec.calibrationCheck.live);
        }
    } catch (e) {
        console.warn('[campy] could not hash ' + calibFile.name + ':', e);
    }
    return rec.calibrationCheck;
}

/**
 * The root-level campy manifests among a picked folder's files, for a folder
 * prompt that otherwise keeps only videos: appended to its result so the
 * caller can `adoptCampyRecording` them (they are JSON, so every caller's
 * video filter drops them again).
 */
function campyManifestsAmong(files) {
    var found = findCampyManifestFiles(files);
    return found ? [found.session].concat(found.live) : [];
}

/**
 * Size a project that has labels but no video (#337): with no decoder,
 * updateTotalFrames() leaves totalFrames at 0 and only frame 0 is reachable,
 * so adopt the last labeled frame instead, as the no-video points3d import
 * does. Call it right after updateTotalFrames(). A no-op when any view exists
 * (the video sizes the project) or on a lazy session, whose frameGroups is
 * only the resident window and would give a plausible, too-small count.
 *
 * @returns {number} the first labeled frame index, or -1 when nothing was done.
 */
export function adoptLabeledFrameCount() {
    var session = state.session;
    if (state.views.length > 0 || !session || session.lazyLoader) return -1;
    var lastLabeled = -1;
    var firstLabeled = -1;
    for (var [fIdx] of session.frameGroups) {
        if (fIdx > lastLabeled) lastLabeled = fIdx;
        if (firstLabeled < 0 || fIdx < firstLabeled) firstLabeled = fIdx;
    }
    if (lastLabeled < 0) return -1;
    state.totalFrames = lastLabeled + 1;
    refreshReadoutTotals();
    if (timeline) timeline.setTotalFrames(state.totalFrames);
    return firstLabeled;
}

// `enumerateDirectoryHandle` moved to ./recording-folder.js; re-exported for existing importers.
export { enumerateDirectoryHandle };

/**
 * The final status of a multi-session load (#415). Each session's own status
 * is replaced by the next one's, so this one says it all: how many sessions
 * loaded (`Loaded k of N` when some did not), each session that FAILED with
 * its own reason, then — across the sessions that loaded — the annotation
 * files that could not be read (`slpFailuresStatus`, the refusal reason once),
 * each refused-camera note once, and `outsideNote`.
 *
 * @param {Array<{name: string, outcome: {ok: boolean, message: string, kind: string,
 *     slpFailures?: Array, refusedNote?: string}}>} outcomes
 * @param {string} [outsideNote] - `outsideFramesNote` over every session
 * @returns {{message: string, kind: string}}
 */
export function multiSessionStatus(outcomes, outsideNote) {
    var loaded = outcomes.filter(function (o) { return o.outcome.ok; });
    var failed = outcomes.filter(function (o) { return !o.outcome.ok; });
    var unread = [];
    var refusedNotes = [];
    loaded.forEach(function (o) {
        unread = unread.concat(o.outcome.slpFailures || []);
        if (o.outcome.refusedNote && refusedNotes.indexOf(o.outcome.refusedNote) < 0) refusedNotes.push(o.outcome.refusedNote);
    });
    var message = (failed.length === 0
        ? 'Loaded ' + outcomes.length + ' sessions'
        : 'Loaded ' + loaded.length + ' of ' + outcomes.length + ' sessions')
        + failed.map(function (o) { return ' — ' + o.name + ': ' + o.outcome.message; }).join('')
        + slpFailuresStatus(unread)
        + refusedNotes.map(function (note) { return ' — ' + note; }).join('')
        + (outsideNote ? ' — ' + outsideNote : '');
    var kind = failed.length > 0 || unread.length > 0 || refusedNotes.length > 0 ? 'error'
        : outsideNote ? 'warning' : 'success';
    return { message: message, kind: kind };
}

export async function handleLoadMultiSession() {
    try {
        setStatus('Pick parent folder containing session subfolders...', 'warning');

        // Use File System Access API to get directory handle
        // This lets us enumerate each session individually, avoiding
        // the browser dropping files when webkitdirectory returns too many
        // (seen in Chromium). Where handles cannot be read — Safari, Firefox,
        // and the desktop app's WebKit webviews, whose showDirectoryPicker is a
        // write-only polyfill (`canReadDirectoryHandles`) — the folder is picked
        // with webkitdirectory and `directoryHandleFromFileList` rebuilds the
        // tree, so the walk below runs unchanged over the original Files.
        var parentHandle;
        if (canReadDirectoryHandles()) {
            if (!(await confirmFolderPick())) {
                setStatus('No folder selected', 'warning');
                return;
            }
            try {
                parentHandle = await window.showDirectoryPicker({ mode: 'read' });
            } catch (e) {
                if (e.name === 'AbortError') {
                    setStatus('No folder selected', 'warning');
                    return;
                }
                throw e;
            }
        } else {
            // Brave has the API but OFF by default, and is Chromium, where
            // webkitdirectory drops files on big trees — so it still refuses
            // and says how to turn the API on.
            var fsaHint = fileSystemAccessHint();
            if (fsaHint) {
                setStatus('Loading several sessions needs a folder picker. ' + fsaHint, 'error');
                return;
            }
            if (!(await confirmFolderPick())) {
                setStatus('No folder selected', 'warning');
                return;
            }
            var pickedFiles = await pickFolder();
            if (!pickedFiles || pickedFiles.length === 0) {
                setStatus('No folder selected', 'warning');
                return;
            }
            parentHandle = directoryHandleFromFileList(pickedFiles);
        }

        showLoading('Scanning for sessions...');

        // Find session subdirectories (directories that contain calibration or
        // camera subdirs), and a parent-level skeleton .json (e.g. skeleton.json)
        // that unifies all sessions (one skeleton per project).
        var sessionDirs = [];  // { name, handle }
        var parentSkeletonHandle = null;
        for await (var [name, handle] of parentHandle) {
            if (handle.kind === 'directory') {
                // Quick check: does this look like a session?
                var isSession = false;
                for await (var [subName, subHandle] of handle) {
                    if (subHandle.kind === 'file' && subName.toLowerCase().indexOf('calib') >= 0) {
                        isSession = true;
                        break;
                    }
                    if (subHandle.kind === 'directory') {
                        isSession = true;
                        break;
                    }
                }
                if (isSession) {
                    sessionDirs.push({ name: name, handle: handle });
                }
            } else if (handle.kind === 'file'
                && name.toLowerCase().indexOf('skeleton') >= 0
                && name.toLowerCase().endsWith('.json')) {
                parentSkeletonHandle = handle; // e.g. skeleton.json / handSkeleton.json
            }
        }

        sessionDirs.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });

        if (sessionDirs.length === 0) {
            hideLoading();
            setStatus('No session subfolders found in selected folder', 'error');
            return;
        }

        showLoading('Loading ' + sessionDirs.length + ' sessions...');
        console.log('[multi-session] Found sessions:', sessionDirs.map(function (d) { return d.name; }));
        // Scan every session first, so ONE data-file dialog covers them all
        // (one tab per session) before anything loads — Cancel leaves the app
        // as it was (#413).
        var sessionFilesList = [];
        var dataFilePlans = [];
        for (var sci = 0; sci < sessionDirs.length; sci++) {
            showLoading('Scanning session ' + (sci + 1) + '/' + sessionDirs.length + ': ' + sessionDirs[sci].name + '...');
            console.log('[multi-session] Enumerating session:', sessionDirs[sci].name);
            var scFiles = await enumerateDirectoryHandle(sessionDirs[sci].handle, sessionDirs[sci].name, null);
            console.log('[multi-session] Session', sessionDirs[sci].name, '— files:', scFiles.length);
            sessionFilesList.push(scFiles);
            var scScan = await scanPerCameraFolder(scFiles);
            dataFilePlans.push(sessionDataFilePlan(sessionDirs[sci].name, sessionDirs[sci].name, scScan.matchedCameraDirs));
        }
        var dataFilesBySession = await resolveDataFiles(dataFilePlans, {
            onAsk: hideLoading,
            onAnswered: function () { showLoading('Loading ' + sessionDirs.length + ' sessions...'); },
        });
        if (!dataFilesBySession) {
            hideLoading();
            setStatus('Load cancelled — no data files chosen', 'warning');
            return;
        }
        // Starting a project: the tab takes the parent folder's name. Added to
        // an open project, the sessions keep that project's name. (After the
        // chooser, so a Cancel there changes nothing.)
        if (state.sessions.length === 0) setPageProject(parentHandle.name);

        // Read first: it is what every session must show, so it decides which cameras do.
        var parentSk = null;
        if (parentSkeletonHandle) {
            try {
                parentSk = parseSkeletonJSON(await (await parentSkeletonHandle.getFile()).text());
                if (parentSk && parentSk.nodes.length === 0) parentSk = null;
            } catch (e) {
                console.warn('[multi-session] parent skeleton auto-load failed:', e);
            }
        }

        // Load each session — first gets full video init, rest defer decoders
        var sessionOutcomes = [];
        for (var si = 0; si < sessionDirs.length; si++) {
            var sess = sessionDirs[si];
            showLoading('Loading session ' + (si + 1) + '/' + sessionDirs.length + ': ' + sess.name + '...');

            // Reset frame count so each session computes its own video length
            state.totalFrames = 0;
            state.fps = 0;

            // Only a real (readable) handle is a recording folder for Save's
            // `startIn`; one rebuilt from Files by `directoryHandleFromFileList` is not.
            // Not cancellable session by session: a cancel would undo one
            // session of the several this load adds.
            var outcome = await handleLoadSessionFolderPerCamera(sessionFilesList[si], si > 0,
                canReadDirectoryHandles() ? sess.handle : null,
                { declaredSkeleton: parentSk, dataFiles: dataFilesBySession[sess.name], cancellable: false });
            sessionOutcomes.push({ name: sess.name, outcome: outcome || { ok: false, message: 'no result', kind: 'error' } });
        }

        hideLoading();
        // Each session's own status named its unreadable files and what it hid, but
        // only until the next session's replaced it; and a plain "Loaded N
        // sessions" hid a session that failed outright (#415).
        var msStatus = multiSessionStatus(sessionOutcomes, outsideFramesNote(keptOutsideCounts(state.sessions)));
        var sessionsStatus = msStatus.message;
        var sessionsKind = msStatus.kind;
        setStatus(sessionsStatus, sessionsKind);

        // Display first session's grid (it has live decoders from eager load)
        if (state.sessions.length > 1) {
            state.activeSessionIdx = state.sessions.length - 1;
            await switchSession(0);
        }

        populateSessionStrip();

        // One skeleton per project. If the parent folder contains a skeleton
        // .json, auto-load it for every session; otherwise prompt the user for a
        // unifying skeleton file. (Multi-session projects otherwise carry a
        // per-session skeleton each → duplicate-skeleton errors downstream.)
        // Each session folder carried its OWN calibration and nothing made them
        // agree — see `ui/calibration-notice.js`. The check runs LAST, once every
        // session is in `state.sessions`: comparing while they are still arriving
        // one at a time would report a divergence that the next session resolves,
        // and a modal raised mid-load would sit over the loading overlay. It is
        // queued behind the skeleton prompt for the same reason — two stacked
        // modals, and the user answers whichever is on top.
        var noteCalibrations = function () {
            noteSessionCalibrationDivergence(state.sessions);
            // Last, so the skeleton steps' own status can't replace it.
            if (sessionsKind !== 'success') setStatus(sessionsStatus, sessionsKind);
        };

        if (state.sessions.length > 1) {
            var autoLoadedSkeleton = false;
            if (parentSk) {
                setProjectSkeleton(parentSk);
                autoLoadedSkeleton = true;
                drawAllOverlays(state.currentFrame);
                updateInfoPanel();
                setStatus('Loaded skeleton from ' + parentSkeletonHandle.name +
                    ' for all ' + state.sessions.length + ' sessions', 'success');
            }
            if (autoLoadedSkeleton) noteCalibrations();
            else promptImportSkeletonForAllSessions(noteCalibrations);
        } else {
            noteCalibrations();
        }

    } catch (err) {
        console.error('[multi-session] Error:', err);
        hideLoading();
        setStatus('Multi-session error: ' + err.message, 'error');
    }
}

// ============================================
// Session Folder Import
// ============================================

/**
 * Show a popup listing calibration cameras that have no matching directory.
 * Returns a Promise that resolves when the user dismisses the popup.
 */
/**
 * Show a popup with one or more sections of missing files, each with per-item Import buttons.
 * Continue (or Enter) goes on with what was imported. With `opts.cancellable`
 * it also has Cancel (or Esc), which resolves null: the load stops (a wrong
 * folder picked by accident usually shows here first, as a list of cameras).
 * @param {Array<{title: string, subtitle: string, items: Array<{name: string, type: string}>}>} sections
 * @param {{cancellable?: boolean}} [opts]
 * @returns {Promise<?Map<string, File>>} Map of item name -> imported File; null when cancelled
 */
export function showMissingFilesPopup(sections, opts) {
    var cancellable = !!(opts && opts.cancellable);
    return new Promise(function (resolve) {
        var imported = new Map();

        var overlay = document.createElement('div');
        overlay.className = 'missing-files-overlay';
        // a modal that owns the keyboard: no app shortcut or playback key acts under it (ui/keyboard-target.js)
        overlay.setAttribute('data-shortcut-modal', '');
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.85);z-index:10000;display:flex;flex-direction:column;align-items:center;justify-content:center;';

        var card = document.createElement('div');
        card.style.cssText = 'background:var(--bg-secondary,#1e1e1e);border-radius:8px;padding:24px;max-width:600px;width:90%;max-height:80vh;overflow-y:auto;';

        for (var si = 0; si < sections.length; si++) {
            var section = sections[si];
            if (section.items.length === 0) continue;

            if (si > 0) {
                var spacer = document.createElement('div');
                spacer.style.cssText = 'margin-top:16px;';
                card.appendChild(spacer);
            }

            var titleEl = document.createElement('div');
            titleEl.style.cssText = 'color:#fff;font-size:16px;font-weight:600;margin-bottom:4px;';
            titleEl.textContent = section.title;
            card.appendChild(titleEl);

            var sub = document.createElement('div');
            sub.style.cssText = 'color:#aaa;font-size:13px;margin-bottom:12px;';
            sub.textContent = section.subtitle;
            card.appendChild(sub);

            var listEl = document.createElement('div');
            listEl.style.cssText = 'margin:0 0 8px 0;';

            for (var i = 0; i < section.items.length; i++) {
                (function (item) {
                    var row = document.createElement('div');
                    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:6px 8px;border-bottom:1px solid var(--border-color,#333);';

                    var nameSpan = document.createElement('span');
                    nameSpan.style.cssText = 'color:#e0e0e0;font-size:13px;';
                    nameSpan.textContent = item.name;
                    row.appendChild(nameSpan);

                    var importBtn = document.createElement('button');
                    importBtn.style.cssText = 'padding:4px 12px;font-size:12px;cursor:pointer;background:var(--bg-tertiary,#2a2a2a);color:var(--text-primary,#e0e0e0);border:1px solid var(--border-color,#444);border-radius:4px;';
                    importBtn.textContent = 'Import...';
                    importBtn.addEventListener('click', async function () {
                        var accept = item.type === 'video' ? '.mp4,.avi,.webm,.mov,.mkv' : '*';
                        var files = await pickFiles({ accept: accept });
                        if (files.length > 0) {
                            imported.set(item.name, files[0]);
                            nameSpan.textContent = item.name + '  \u2714 ' + files[0].name;
                            nameSpan.style.color = '#4caf50';
                            importBtn.textContent = 'Replace...';
                        }
                    });
                    row.appendChild(importBtn);

                    listEl.appendChild(row);
                })(section.items[i]);
            }
            card.appendChild(listEl);
        }

        var btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:16px;';

        var continueBtn = document.createElement('button');
        continueBtn.className = 'missing-files-continue';
        continueBtn.style.cssText = 'padding:10px 24px;font-size:14px;font-weight:600;cursor:pointer;background:var(--accent,#4a9eff);color:#fff;border:none;border-radius:6px;';
        continueBtn.textContent = 'Continue';

        var done = false;
        function close(result) {
            if (done) return;
            done = true;
            overlay.remove();
            window.removeEventListener('keydown', onKeyDown, true);
            resolve(result);
        }
        function dismiss() { close(imported); }
        continueBtn.addEventListener('click', dismiss);
        // Capture phase, stopped there: Enter / Esc answer the popup and nothing under it.
        function onKeyDown(e) {
            if (e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); dismiss(); }
            else if (e.key === 'Escape' && cancellable) { e.preventDefault(); e.stopImmediatePropagation(); close(null); }
        }
        window.addEventListener('keydown', onKeyDown, true);

        if (cancellable) {
            var cancelBtn = document.createElement('button');
            cancelBtn.className = 'missing-files-cancel';
            cancelBtn.style.cssText = 'padding:10px 24px;font-size:14px;cursor:pointer;background:var(--bg-tertiary,#2a2a2a);color:var(--text-primary,#e0e0e0);border:1px solid var(--border-color,#444);border-radius:6px;';
            cancelBtn.textContent = 'Cancel';
            cancelBtn.title = 'Stop loading this folder';
            cancelBtn.addEventListener('click', function () { close(null); });
            btnRow.appendChild(cancelBtn);
        }
        btnRow.appendChild(continueBtn);
        card.appendChild(btnRow);
        overlay.appendChild(card);
        document.body.appendChild(overlay);
    });
}

export function showSessionModeModal(showAllOptions) {
    return new Promise(function (resolve) {
        var overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.85);z-index:10000;display:flex;align-items:center;justify-content:center;';

        var card = document.createElement('div');
        card.style.cssText = 'background:var(--bg-secondary,#1e1e1e);border-radius:10px;padding:28px;max-width:90vw;';

        var title = document.createElement('div');
        title.style.cssText = 'color:#fff;font-size:18px;font-weight:600;margin-bottom:20px;text-align:center;';
        title.textContent = 'Choose Session Folder Structure';
        card.appendChild(title);

        function makeOption(name, desc, iconLines, mode) {
            var opt = document.createElement('div');
            opt.dataset.mode = mode;
            opt.style.cssText = 'padding:14px 16px;border:2px solid var(--border-color,#333);border-radius:8px;cursor:pointer;transition:border-color 0.15s,background 0.15s;white-space:nowrap;';
            opt.addEventListener('mouseenter', function () {
                opt.style.borderColor = 'var(--accent,#4a9eff)';
                opt.style.background = 'rgba(74,158,255,0.08)';
            });
            opt.addEventListener('mouseleave', function () {
                opt.style.borderColor = 'var(--border-color,#333)';
                opt.style.background = 'none';
            });

            var optTitle = document.createElement('div');
            optTitle.style.cssText = 'color:#fff;font-size:12px;font-weight:600;margin-bottom:3px;';
            optTitle.textContent = name;
            opt.appendChild(optTitle);

            var optDesc = document.createElement('div');
            optDesc.style.cssText = 'color:#aaa;font-size:10px;margin-bottom:8px;';
            optDesc.textContent = desc;
            opt.appendChild(optDesc);

            var iconBlock = document.createElement('pre');
            iconBlock.style.cssText = 'margin:0;padding:6px;background:rgba(0,0,0,0.3);border-radius:6px;font-size:9px;line-height:1.5;color:#ccc;font-family:monospace;overflow-x:auto;';
            iconBlock.textContent = iconLines;
            opt.appendChild(iconBlock);

            opt.addEventListener('click', function () {
                overlay.remove();
                document.removeEventListener('keydown', onKeyNav);
                resolve(mode);
            });
            return opt;
        }

        // Two-column layout
        var columns = document.createElement('div');
        columns.style.cssText = 'display:flex;gap:14px;justify-content:center;';

        var bubbleStyle = 'padding:14px;border:1px solid var(--border-color,#333);border-radius:10px;background:rgba(255,255,255,0.02);';
        var groupTitleStyle = 'color:var(--text-muted,#888);font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:10px;text-align:center;';

        // Left bubble: Single Session
        var leftBubble = document.createElement('div');
        leftBubble.style.cssText = bubbleStyle;

        var leftTitle = document.createElement('div');
        leftTitle.style.cssText = groupTitleStyle;
        leftTitle.textContent = 'Single Session';
        leftBubble.appendChild(leftTitle);

        var leftOptions = document.createElement('div');
        leftOptions.style.cssText = 'display:flex;gap:10px;justify-content:center;';

        if (showAllOptions) {
            leftOptions.appendChild(makeOption(
                'Empty Session',
                'Blank session, no imports.',
                '\u{1F4C1} empty session/\n\u2514\u2500\u2500 (no files)',
                'empty'
            ));
        }

        var perCameraOpt = makeOption(
            'Per-Camera SLP',
            'One SLP + one video per camera.',
            '\u{1F4C1} session/\n\u251C\u2500\u2500 \u{1F4C4} calibration.toml\n\u251C\u2500\u2500 \u{1F4C4} skeleton.json\n\u251C\u2500\u2500 \u{1F4C1} cam1/\n\u2502   \u251C\u2500\u2500 \u{1F3AC} video.mp4\n\u2502   \u2514\u2500\u2500 \u{1F4C4} cam1.slp\n\u2514\u2500\u2500 \u{1F4C1} cam2/\n    \u251C\u2500\u2500 \u{1F3AC} video.mp4\n    \u2514\u2500\u2500 \u{1F4C4} cam2.slp',
            'per-camera'
        );
        // Recommended highlight
        perCameraOpt.style.borderColor = 'rgba(255,200,50,0.6)';
        perCameraOpt.style.background = 'rgba(255,200,50,0.05)';
        var recLabel = document.createElement('div');
        recLabel.style.cssText = 'color:rgba(255,200,50,0.85);font-size:9px;font-weight:600;margin-bottom:4px;';
        recLabel.textContent = '\u2605 Recommended';
        perCameraOpt.insertBefore(recLabel, perCameraOpt.firstChild);
        // Update hover to preserve yellow theme
        perCameraOpt.addEventListener('mouseenter', function () {
            perCameraOpt.style.borderColor = 'rgba(255,200,50,0.9)';
            perCameraOpt.style.background = 'rgba(255,200,50,0.1)';
        });
        perCameraOpt.addEventListener('mouseleave', function () {
            perCameraOpt.style.borderColor = 'rgba(255,200,50,0.6)';
            perCameraOpt.style.background = 'rgba(255,200,50,0.05)';
        });
        leftOptions.appendChild(perCameraOpt);

        leftOptions.appendChild(makeOption(
            'Single SLP',
            'One SLP in root. Videos in videos/ folder, or one folder per camera.',
            '\u{1F4C1} session/\n\u251C\u2500\u2500 \u{1F4C4} calibration.toml\n\u251C\u2500\u2500 \u{1F4C4} skeleton.json\n\u251C\u2500\u2500 \u{1F4C4} labels.slp\n\u2514\u2500\u2500 \u{1F4C1} videos/\n    \u251C\u2500\u2500 \u{1F3AC} cam1_s1.mp4\n    \u251C\u2500\u2500 \u{1F3AC} cam1_s2.mp4\n    \u251C\u2500\u2500 \u{1F3AC} cam2_s1.mp4\n    \u2514\u2500\u2500 \u{1F3AC} cam2_s2.mp4',
            'single-slp'
        ));

        leftBubble.appendChild(leftOptions);
        columns.appendChild(leftBubble);

        // Right bubble: Multi-Session
        var rightBubble = document.createElement('div');
        rightBubble.style.cssText = bubbleStyle;

        var rightTitle = document.createElement('div');
        rightTitle.style.cssText = groupTitleStyle;
        rightTitle.textContent = 'Multi-Session';
        rightBubble.appendChild(rightTitle);

        var rightOptions = document.createElement('div');
        rightOptions.style.cssText = 'display:flex;gap:10px;justify-content:center;';

        var parentOpt = makeOption(
            'Parent Folder',
            'Session subfolders + optional skeleton.json (one skeleton for all sessions).',
            '\u{1F4C1} parent/\n\u251C\u2500\u2500 \u{1F4C4} skeleton.json  \u2190 one skeleton for all\n\u251C\u2500\u2500 \u{1F4C1} sess1/\n\u2502   \u251C\u2500\u2500 \u{1F4C4} calib.toml\n\u2502   \u251C\u2500\u2500 \u{1F4C1} cam1/\n\u2502   \u2514\u2500\u2500 \u{1F4C1} cam2/\n\u2514\u2500\u2500 \u{1F4C1} sess2/\n    \u251C\u2500\u2500 \u{1F4C4} calib.toml\n    \u251C\u2500\u2500 \u{1F4C1} cam1/\n    \u2514\u2500\u2500 \u{1F4C1} cam2/',
            'multi-session'
        );
        // Not selectable from wizard (use Load Multi-Session Folder instead)
        parentOpt.style.cursor = 'default';
        parentOpt.style.pointerEvents = 'none';
        parentOpt.dataset.disabled = 'true';
        rightOptions.appendChild(parentOpt);

        rightBubble.appendChild(rightOptions);
        columns.appendChild(rightBubble);

        card.appendChild(columns);

        // Mark the currently saved option
        var savedMode = localStorage.getItem('sessionFolderType') || 'per-camera';
        var allOpts = Array.from(card.querySelectorAll('[data-mode]')).filter(function (o) { return o.dataset.disabled !== 'true'; });
        allOpts.forEach(function (o) {
            if (o.dataset.mode === savedMode) {
                var badge = document.createElement('div');
                badge.style.cssText = 'color:var(--accent,#4a9eff);font-size:9px;font-weight:600;margin-bottom:4px;';
                badge.textContent = '\u2714 Current';
                o.insertBefore(badge, o.firstChild);
                o.style.borderColor = 'var(--accent,#4a9eff)';
                o.style.background = 'rgba(74,158,255,0.05)';
            }
        });

        // Keyboard navigation (skip disabled options)
        var focusIdx = allOpts.findIndex(function (o) { return o.dataset.mode === savedMode; });
        if (focusIdx < 0) focusIdx = allOpts.findIndex(function (o) { return o.dataset.mode === 'per-camera'; });
        if (focusIdx < 0) focusIdx = 0;

        function setFocus(idx) {
            allOpts.forEach(function (o) { o.style.outline = 'none'; });
            focusIdx = idx;
            var el = allOpts[focusIdx];
            el.style.outline = '2px solid var(--accent,#4a9eff)';
            el.style.outlineOffset = '2px';
            el.scrollIntoView({ block: 'nearest' });
        }
        setFocus(focusIdx);

        // Cancel button
        var btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex;justify-content:flex-end;margin-top:16px;';
        var cancelBtn = document.createElement('button');
        cancelBtn.style.cssText = 'padding:8px 20px;font-size:13px;font-weight:600;cursor:pointer;background:var(--bg-tertiary,#2a2a2a);color:var(--text-primary,#e0e0e0);border:1px solid var(--border-color,#444);border-radius:6px;';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', function () {
            overlay.remove();
            document.removeEventListener('keydown', onKeyNav);
            resolve(null);
        });
        btnRow.appendChild(cancelBtn);
        card.appendChild(btnRow);

        function onKeyNav(e) {
            if (e.key === 'Escape') {
                e.preventDefault();
                overlay.remove();
                document.removeEventListener('keydown', onKeyNav);
                resolve(null);
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                setFocus((focusIdx + 1) % allOpts.length);
            } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                setFocus((focusIdx - 1 + allOpts.length) % allOpts.length);
            } else if (e.key === 'Enter') {
                e.preventDefault();
                allOpts[focusIdx].click();
            }
        }
        document.addEventListener('keydown', onKeyNav);

        overlay.appendChild(card);
        document.body.appendChild(overlay);
    });
}

export function loadSingleSessionFromCache() {
    var mode = localStorage.getItem('sessionFolderType') || 'per-camera';
    if (mode === 'empty') {
        handleEmptySession();
    } else if (mode === 'single-slp') {
        handleLoadSessionFolderSingleSlp();
    } else {
        handleLoadSessionFolderPerCamera();
    }
}

export async function handleLoadSessionFolder(showAllOptions) {
    // Warn + reset if 3D points were imported into a skeleton-only project.
    if (!(await ensureNo3dImportBlockingLoad())) return;
    var mode = await showSessionModeModal(!!showAllOptions);
    if (!mode) return; // cancelled
    if (mode === 'single-slp') {
        await handleLoadSessionFolderSingleSlp();
    } else if (mode === 'per-camera') {
        await handleLoadSessionFolderPerCamera();
    } else if (mode === 'multi-session') {
        await handleLoadMultiSession();
    } else if (mode === 'empty') {
        handleEmptySession();
    }
}

export function handleEmptySession() {
    // Save current session state before switching
    if (state.sessions.length > 0) {
        var oldSession = state.sessions[state.activeSessionIdx];
        oldSession.lastFrame = state.currentFrame;
        oldSession.triangulationResults = state.triangulationResults;
        oldSession._views = state.views;
        oldSession._videoController = videoController;
        releaseViewsFrames(state.views);   // off screen now: drop its decoded frames
        if (viewport3d && viewport3d.threeCamera && viewport3d.controls) {
            oldSession._viewport3dState = {
                cameraPosition: viewport3d.threeCamera.position.toArray(),
                cameraUp: viewport3d.threeCamera.up.toArray(),
                controlsTarget: viewport3d.controls.target.toArray(),
            };
        }
    }

    var sessionName = 'Session ' + (state.sessions.length + 1);
    // One skeleton per project: inherit the shared project skeleton so a
    // manually-created empty session stays in sync with the others (matches
    // handleLoadVideos / handleLoadCalibration). Only mint a fresh blank
    // skeleton when this is the very first session, and register it via
    // setProjectSkeleton so subsequent sessions share it.
    var skeleton = buildRememberedSkeleton();
    if (!skeleton) {
        skeleton = new Skeleton('skeleton', [], []);
        if (state.sessions.length === 0) setProjectSkeleton(skeleton);
    }
    var session = new Session([], skeleton, ['track_0'], sessionName);

    state.sessions.push(session);
    state.activeSessionIdx = state.sessions.length - 1;
    state.session = session;
    state.triangulationResults = new Map();
    state.views = [];

    if (videoController && state.isPlaying) videoController.stopPlayback();
    setVideoController(null);
    paneManager.clearAll();
    populateViewStrip();
    populateSessionStrip();

    // Show 3D message, clear viewport
    var vp3dMsg = document.getElementById('viewport3dMessage');
    if (vp3dMsg) vp3dMsg.classList.remove('hidden');
    if (viewport3d) {
        viewport3d.cameras = [];
        viewport3d.addCameraPyramids();
        viewport3d.setFrame([]);
    }

    updateInfoPanel();
    // Block 1: empty session has no uploaded cameras yet. Set the marker
    // to an empty array so the timeline filter applies (showing nothing).
    recomputeUploadedCameras(session, state);
    if (timeline) timeline.setData(session);
    setStatus('Created empty session "' + sessionName + '"', 'success');
}

/**
 * Load Single Session Folder in its single-.slp mode: the project file at the
 * folder's root, the videos in `videos/` (or where a campy session.json says).
 *
 * Cancellable (the loading card's Cancel / Esc, `loading/folder-load-cancel.js`)
 * while it scans the folder, reads the .slp and the calibration: nothing in
 * the app has changed yet then, so a cancel just stops. From the first change
 * (the skeleton file, the plane state) the Cancel button goes away and the
 * load finishes; a large .slp hands over to `handleLoadProjectSlpLazy`, which
 * has no Cancel.
 */
export async function handleLoadSessionFolderSingleSlp() {
    var cancel = createFolderLoadCancel();
    var showCard = function (msg) { showLoading(msg); cancel.arm(); };
    // a read a cancel stopped waiting for still reports: not onto a card that is gone
    var progress = function (msg) { if (!cancel.cancelled) showLoading(msg); };
    try {
        if (!(await confirmFolderPick())) {
            setStatus('No folder selected', 'warning');
            return;
        }
        setStatus('Pick session folder...', 'warning');
        // With showDirectoryPicker the folder's handle comes too: Save opens there.
        var picked = await cancel.race(pickRecordingFolder(pickFolder, {
            signal: cancel.signal,
            onPicked: function () { showCard('Scanning folder...'); },
            onFile: function (n) {
                if (n % 50 === 0) progress('Scanning folder: ' + n.toLocaleString('en-US') + ' files…');
            },
        }));
        cancel.check();
        var allFiles = picked.files;
        if (allFiles.length === 0) {
            hideLoading();
            setStatus('No folder selected', 'warning');
            return;
        }

        showCard('Scanning folder...');

        // Find root-level SLP, calibration, skeleton, and videos/ subdirectory
        var calibFile = null, skeletonFile = null, slpFile = null;
        // COLLECTED, not overwritten — see `pickCalibrationFile`.
        var calibMatches = [];
        var videoFiles = [];
        var rootPoseFiles = [];
        var videoExtensions = ['.mp4', '.avi', '.webm', '.mov', '.mkv'];

        for (var fi = 0; fi < allFiles.length; fi++) {
            var file = allFiles[fi];
            var relPath = file.webkitRelativePath || file.name;
            var parts = relPath.split('/');
            var fnLower = parts[parts.length - 1].toLowerCase();

            if (parts.length === 2) {
                // Root-level files
                if ((fnLower.endsWith('.toml') || fnLower.endsWith('.json')) && fnLower.indexOf('calib') >= 0) {
                    calibMatches.push(file);
                } else if (fnLower.endsWith('.json') && fnLower.indexOf('skeleton') >= 0) {
                    skeletonFile = file;
                } else if (fnLower.endsWith('.slp') || fnLower.endsWith('.h5')) {
                    slpFile = file;
                    rootPoseFiles.push(file);
                }
            } else if (parts.length === 3 && parts[1].toLowerCase() === 'videos') {
                var ext = fnLower.substring(fnLower.lastIndexOf('.'));
                if (videoExtensions.indexOf(ext) >= 0) {
                    videoFiles.push(file);
                }
            }
        }

        if (!slpFile) {
            hideLoading();
            setStatus('No SLP file found in root of folder', 'error');
            return;
        }

        // A campy recording (session.json, `loading/campy-session.js`) has no
        // videos/ folder: its videos are where session.json says
        // (<Camera>/0.mp4), in campy's camera order. `campyVideoCam` maps each
        // such video to its campy camera's name. A folder with videos/ (or
        // without session.json) loads exactly as before.
        var campyRec = null;
        try { campyRec = await readCampyRecording(allFiles); } catch (e) { campyRec = null; }
        cancel.check();
        // campy-live-export also leaves points3d.h5 beside campy-live.slp: the
        // .slp is the project, whichever the folder listed last.
        if (campyRec && /\.h5$/i.test(slpFile.name)) {
            var campySlp = rootPoseFiles.filter(function (f) { return /\.slp$/i.test(f.name); });
            if (campySlp.length) slpFile = campySlp[campySlp.length - 1];
        }
        // Two project files at the root (one saved, then Saved As beside it): picking by
        // folder cannot say which, and a guess opens the wrong one silently. Ask for the file.
        var rootSlps = rootPoseFiles.filter(function (f) { return /\.slp$/i.test(f.name); });
        if (!campyRec && rootSlps.length > 1) {
            hideLoading();
            setStatus('This folder has ' + rootSlps.length + ' project files (' +
                rootSlps.map(function (f) { return f.name; }).join(', ') +
                ') — open the one you want with File ▸ Load Project', 'warning');
            return;
        }
        // A large project .slp (one saved by LUCID from a long recording) must not be
        // read eagerly: its whole object graph does not fit the tab. Open it as Load
        // Project does, and take its videos from THIS folder pick — wherever they sit
        // in it, e.g. one folder per camera — so nobody picks the same folder twice.
        if (!campyRec && shouldUseLazySlp(slpFile)) {
            hideLoading();
            var lazyFolder = allFiles[0].webkitRelativePath ? allFiles[0].webkitRelativePath.split('/')[0] : '';
            await handleLoadProjectSlpLazy(slpFile, { folderFiles: allFiles, projectName: lazyFolder });
            return;
        }
        var campyVideoCam = new Map();
        if (campyRec && videoFiles.length === 0) {
            for (var cvi = 0; cvi < campyRec.cameras.length; cvi++) {
                var cvFile = campyVideoFile(campyRec, campyRec.cameras[cvi], allFiles);
                if (cvFile) {
                    videoFiles.push(cvFile);
                    campyVideoCam.set(cvFile, campyRec.cameras[cvi].name);
                }
            }
        }

        // Resolve the ONE calibration to use, and say so when the folder held
        // more than one: a silently-chosen stale calibration puts every camera
        // in the wrong frame while every number still looks plausible.
        var _calibPick = pickCalibrationFile(calibMatches);
        calibFile = _calibPick.file;
        if (_calibPick.ambiguous.length) {
            console.warn('[single-slp] ' + calibMatches.length + ' calibration files in the folder — using ' + calibFile.name + ', ignoring ' + _calibPick.ambiguous.join(', '));
            setStatus('Using ' + calibFile.name + ' — ' + _calibPick.ambiguous.length +
                ' other calibration file(s) in the folder were ignored', 'warning');
        }

        console.log('[single-slp] Found:', {
            slp: slpFile.name,
            calibration: calibFile ? calibFile.name : null,
            skeleton: skeletonFile ? skeletonFile.name : null,
            videos: videoFiles.length
        });

        // Load the SLP. Use the typed sleap-io.js reader (same as File → Load
        // SLP) so the project's sessions_json — InstanceGroup grouping,
        // per-instance nulledNodes/occlusion, identities, 3D points — is
        // available to restoreGroupingAndUnlink below. Loading a project .slp
        // must reflect the changes saved in THAT file, not rebuild flat poses
        // from it. Fall back to the raw worker only if the typed reader throws
        // on a file the raw worker can read in full.
        showLoading('Reading SLP: ' + slpFile.name + '...');
        var slpData;
        // A read cannot be stopped: a cancel stops waiting for it, and its result is dropped.
        try {
            slpData = await cancel.race(parseSlpWithRawFallback(slpFile, progress));
        } catch (parseErr) {
            if (isFolderLoadCancelled(parseErr)) throw parseErr;
            hideLoading();
            setStatus(slpReadErrorStatus('SLP parse error', parseErr), 'error');
            return;
        }
        // This loader opens only the file's first session.
        var acrossSkeletons = groupsAcrossSkeletonsRefusal(slpData, 1);
        if (acrossSkeletons) {
            hideLoading();
            setStatus(acrossSkeletons, 'error');
            return;
        }

        // Load calibration
        var cameras = [];
        var hasCalibration = false;
        if (calibFile) {
            showLoading('Loading calibration...');
            var calibText = await calibFile.text();
            cancel.check();
            try {
                if (calibFile.name.toLowerCase().endsWith('.toml')) {
                    cameras = parseCalibrationTOML(calibText);
                } else {
                    cameras = parseCalibrationJSON(calibText);
                }
                hasCalibration = cameras.length > 0;
            } catch (e) {
                console.error('[single-slp] Calibration parse error:', e);
                var calibError = e;
            }
        }
        // A present calibration file that threw or gave no cameras is said in the final status.
        var calibNote = calibrationReadNote(calibFile ? calibFile.name : null, cameras.length, calibError, calibText);
        // The calibration file is used, but a .slp whose own calibration disagrees
        // (a re-based file written before a save that never landed) is said.
        var calibSourcesNote = cameras.length > 0 && slpData.sessions && slpData.sessions.length > 0
            ? folderCalibrationNote(calibFile.name, cameras, slpFile.name, slpData.sessions[0].calibration) : '';

        // No calibration.toml? Recover the calibration EMBEDDED in the project
        // .slp's sessions_json (#134). A LUCID project .slp carries its full
        // calibration there, but this loader previously read calibration only
        // from a separate .toml — so reopening a saved project (which has no
        // .toml) dropped the cameras entirely and lost calibration + 3D. This
        // mirrors handleLoadSlpFile's embedded-calibration read.
        if (cameras.length === 0 && slpData.sessions && slpData.sessions.length > 0) {
            var _embCalib = slpData.sessions[0].calibration || {};
            var _embKeys = Object.keys(_embCalib).filter(function (k) { return k !== 'metadata'; });
            for (var _eki = 0; _eki < _embKeys.length; _eki++) {
                var _cd = _embCalib[_embKeys[_eki]];
                if (!_cd || typeof _cd !== 'object') continue;
                cameras.push(new Camera(
                    _cd.name || _embKeys[_eki],
                    _cd.matrix || [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
                    _cd.distortions || _cd.dist || [0, 0, 0, 0, 0],
                    _cd.rotation || _cd.rvec || [0, 0, 0],
                    _cd.translation || _cd.tvec || [0, 0, 0],
                    _cd.size || [640, 480]
                ));
            }
            if (cameras.length > 0) {
                // A project saved WITHOUT a calibration embeds its placeholder
                // cameras (`pose/placeholder-cameras.js`): they still name the
                // views, but they are not a calibration, so 3D stays off.
                hasCalibration = hasRealCalibration({ cameras: cameras });
                console.log('[single-slp] Recovered embedded ' + (hasCalibration ? 'calibration' : 'placeholder (uncalibrated) cameras') +
                    ' for', cameras.length, 'camera(s) from project .slp');
            }
        }

        // The last chance to cancel: the steps below change the project (its
        // skeleton, its plane state), and the load then finishes.
        cancel.commit();

        // Build session from SLP data: the poses on its own skeleton.
        var singleEntry = sessionSkeletonEntry(slpData, 0);
        var skeleton = new Skeleton(singleEntry.name, singleEntry.nodes, singleEntry.edges);

        // Override skeleton if skeleton.json is present (same folder as
        // calibration.toml). One skeleton per project — register it so it
        // propagates to every session.
        if (skeletonFile) {
            try {
                var skelText = await skeletonFile.text();
                var loadedSkel = parseSkeletonJSON(skelText);
                if (loadedSkel && loadedSkel.nodes.length > 0) {
                    skeleton = loadedSkel;
                    setProjectSkeleton(loadedSkel);
                }
            } catch (e) { /* ignore */ }
        }

        // This loader opens the file's first session. The others stay whole on it,
        // when this read has them and the poses it shows are all there are
        // (`import-export/unopened-sessions.js`).
        var keepsOtherSessions = readKeepsUnopenedSessions(slpData) && singleEntry.frames === slpData.frames;

        // Build video index to name mapping
        var videoIdxToCameraName = {};
        if (cameras.length === 0) {
            // No calibration — map video indices to names from SLP metadata for frame loading,
            // but do NOT create Camera objects. No camera assignments or 3D functionality.
            cameraNamesFromVideos(slpData.videos.length > 0 ? slpData.videos : [null]).forEach(function (dName, dvi) {
                videoIdxToCameraName[dvi] = dName;
            });
        } else {
            // Map SLP video indices to calibration camera names
            if (slpData.sessions && slpData.sessions.length > 0) {
                var camMap = slpData.sessions[0].camcorder_to_video_idx_map || {};
                for (var cmk in camMap) {
                    var camIdx = parseInt(cmk.replace(/[^0-9]/g, ''));
                    if (cameras[camIdx]) videoIdxToCameraName[camMap[cmk]] = cameras[camIdx].name;
                }
            }
            // Fallback: match by video filename. Only to a camera no video has:
            // a second video would merge its poses into that camera's.
            var camsWithVideo = new Set(Object.values(videoIdxToCameraName));
            for (var vi = 0; vi < slpData.videos.length; vi++) {
                if (videoIdxToCameraName[vi]) continue;
                var vfn = slpData.videos[vi] ? (slpData.videos[vi].sourceFilename || slpData.videos[vi].filename || '') : '';
                var vStem = vfn.replace(/\.[^.]+$/, '').split('/').pop().split('\\').pop().toLowerCase();
                for (var ci = 0; ci < cameras.length; ci++) {
                    if (camsWithVideo.has(cameras[ci].name)) continue;
                    if (vStem.indexOf(cameras[ci].name.toLowerCase()) >= 0) {
                        videoIdxToCameraName[vi] = cameras[ci].name;
                        camsWithVideo.add(cameras[ci].name);
                        break;
                    }
                }
            }
        }

        var tracks = slpData.tracks.length > 0 ? slpData.tracks : ['track_0'];
        var folderName = allFiles[0].webkitRelativePath ? allFiles[0].webkitRelativePath.split('/')[0] : 'Session';
        var session = new Session(cameras, skeleton, tracks, folderName);
        // The file's provenance (e.g. campy-live-export's records), written back
        // on save. This loader opens the file's first session only.
        session.fileProvenance = fileSessionProvenance(slpData.provenance,
            fileSessionNames(slpData.sessions), 0);
        // What the file says about each camera's video, for a save with none loaded.
        session.fileVideos = new Map();
        for (var fvk in videoIdxToCameraName) {
            var fileVideo = slpData.videos[parseInt(fvk)];
            if (fileVideo && !fileVideo.embedded) session.fileVideos.set(videoIdxToCameraName[fvk], fileVideo);
        }

        // The session's own `metadata.lucid`: restoreGroupingAndUnlink (below)
        // reads its grouping and identity keys, these two readers the rest —
        // the per-session Visibility settings and the Define Planes state —
        // exactly as the other project readers do.
        //
        // This loader ADDS a session to whatever is open (it is also the
        // Sessions list's "Add session folder"), so unlike them it tears no
        // project down — except when nothing is open, where it starts one and
        // must start from an empty plane model: `readPlaneMetadata` only
        // restores into an EMPTY model, so without the reset leftover planes
        // would survive and this file's be dropped. When a project IS open its
        // planes stay, and this session's 2D is seated onto them by node ID —
        // unless the file's planes are not the open project's
        // (`planeMetadataConflict`), where it would land on the wrong nodes.
        var sessLucid = (slpData.sessions && slpData.sessions[0] && slpData.sessions[0].metadata
            && slpData.sessions[0].metadata.lucid) || {};
        // This session's tracks are the file's own: keys written against LUC3D's copy may
        // need to follow another tool's edits (file-edits.js).
        var folderTrackSlots = sessLucid.tracks ? lazyTrackSlotMap(sessLucid.tracks, tracks) : null;
        if (folderTrackSlots) remapFrameIdentityTrackSlots(sessLucid, folderTrackSlots);
        var startsProject = state.sessions.length === 0;
        if (startsProject) resetPlaneState();
        if (startsProject) setPageProject(folderName);
        readVisibilityMetadata(session, sessLucid);
        readOutlineFlagsMetadata(session, sessLucid);   // flags on bad outlines
        readSmoothingMetadata(session, sessLucid);   // Temporal Smoothing's last run
        var planeConflict = startsProject ? null : planeMetadataConflict(sessLucid);
        if (planeConflict) {
            console.warn('[single-slp] not reading the plane state in ' + slpFile.name +
                ' — ' + planeConflict + '; the open project\'s planes are kept');
            session.planePlacements = new Map();
        } else {
            readPlaneMetadata(session, sessLucid);
        }

        // Populate frames
        showLoading('Building session...');
        for (var fri = 0; fri < singleEntry.frames.length; fri++) {
            var fd = singleEntry.frames[fri];
            // A video no camera has (kept aside below) would sit under a camera
            // key the session does not have, and the writer drops those.
            if (cameras.length > 0 && !videoIdxToCameraName[fd.videoIdx]) continue;
            var camName = videoIdxToCameraName[fd.videoIdx] || ('cam_' + fd.videoIdx);
            var fg = session.frameGroups.get(fd.frameIdx);
            if (!fg) { fg = new FrameGroup(fd.frameIdx); session.addFrameGroup(fg); }
            for (var ii = 0; ii < fd.instances.length; ii++) {
                var instData = fd.instances[ii];
                var resolvedTrackIdx = resolveImportTrackIdx(session, instData.trackIdx, instData.type);
                var inst = new Instance(instData.points, resolvedTrackIdx, instData.type || 'user', instData.score || 0);
                if (instData.occluded) inst.setOccludedFrom(instData.occluded);
                if (instData.pointScores) inst.setPointScores(instData.pointScores);
                if (instData.trackingScore) inst.trackingScore = instData.trackingScore;
                if (instData.fileLabels) inst.fileLabels = instData.fileLabels;
                // Restore the occlusion flag for an unlinked user label (its
                // occluded node was saved finite-xy + not-visible; the
                // nulledNodes flag itself isn't persisted for ungrouped
                // instances). See nulledNodesFromOcclusion.
                var _nn = nulledNodesFromOcclusion(instData.points, instData.occluded, inst.type);
                if (_nn) inst.nulledNodes = _nn;
                fg.addInstance(camName, inst);
            }
        }
        // Poses on a video no camera has (a video in no session, or a later
        // session of the file, which this loader does not open), or on another
        // skeleton: not shown, kept for the save.
        if (cameras.length > 0) {
            keepOutsideFrames(session, Object.assign({}, slpData, { frames: singleEntry.frames }), new Set(Object.keys(videoIdxToCameraName).map(Number)), null,
                { ownFile: keepsOtherSessions });
        }
        // Into columns before the first session's groups are built, so their object
        // graphs are not resident on top of those. Planes that are not the open
        // project's stay as the file has them: the file's node ids mean other nodes here.
        if (keepsOtherSessions) {
            var videoIdByCam = new Map();
            for (var ovk in videoIdxToCameraName) videoIdByCam.set(videoIdxToCameraName[ovk], Number(ovk));
            session.unopenedSessions = await keepUnopenedSessionsOfRead(slpData, {
                videoIdByCam: videoIdByCam,
                keepOwnPlanes: !!planeConflict,
            });
        }
        var singleReaders = new Map();
        noteVideoReaders(singleReaders, session, singleEntry, new Set(Object.keys(videoIdxToCameraName).map(Number)), videoIdxToCameraName, cameras);
        keepOtherSkeletonFrames(slpData, singleReaders, session, singleEntry);
        keepSuggestions(slpData, [{ session: session, cameraByVideo: videoIdxToCameraName }]);

        // Restore the project's saved state from the SLP's sessions_json —
        // InstanceGroup grouping, per-instance nulledNodes/occlusion,
        // identities, and 3D points — then move ungrouped instances to the
        // unlinked pool. Shared with File → Load SLP (handleLoadSlpFile). When
        // the file has no sessions_json (a flat 2D SLP) the helper moves every
        // instance to unlinked, matching the previous behavior of this path.
        await restoreGroupingAndUnlink(session, slpData, 0,
            { onProgress: function (msg) { showLoading(msg); } });
        // A closed session's member on a video this one has too follows the pose.
        if (keepsOtherSessions) {
            seatMembersOnOpenVideos(session.unopenedSessions, slpData.frames, function (frame) {
                var openFrame = session.frameGroups.get(frame.frameIdx);
                var openCam = videoIdxToCameraName[frame.videoIdx];
                return !openFrame ? [] : openFrame.getInstances(openCam).concat(
                    openFrame.getUnlinkedInstances(openCam).map(function (ul) { return ul.instance; }));
            });
        }

        // Save current session state before switching
        if (state.sessions.length > 0 && state.session) {
            var oldSession = state.sessions[state.activeSessionIdx];
            oldSession.lastFrame = state.currentFrame;
            oldSession.triangulationResults = state.triangulationResults;
            oldSession._views = state.views;
            oldSession._videoController = videoController;
            releaseViewsFrames(state.views);   // off screen now: drop its decoded frames
            if (viewport3d && viewport3d.threeCamera && viewport3d.controls) {
                oldSession._viewport3dState = {
                    cameraPosition: viewport3d.threeCamera.position.toArray(),
                    cameraUp: viewport3d.threeCamera.up.toArray(),
                    controlsTarget: viewport3d.controls.target.toArray(),
                };
            }
        }

        // Set as active session
        state.sessions.push(session);
        state.activeSessionIdx = state.sessions.length - 1;
        state.session = session;
        state.triangulationResults = new Map();

        // Load videos — match to cameras by filename
        showLoading('Loading videos...');
        state.views = [];
        if (videoController && state.isPlaying) videoController.stopPlayback();
        setVideoController(null);
        paneManager.clearAll();

        // Within each camera, a `-calibration` stem loses to a plainly-named
        // sibling but is loaded when it is that camera's only candidate (#199).
        if (cameras.length > 0) {
            var _camNames = cameras.map(function (c) { return c.name; });
            var _vPref = preferNonCalibrationVideos(videoFiles, function (f) {
                return matchVideoToCamera(f, _camNames);
            });
            if (_vPref.dropped.length) {
                console.log('[single-slp] preferring plainly-named videos over calibration-named ' +
                    _vPref.dropped.map(function (f) { return '"' + f.name + '"'; }).join(', '));
                videoFiles = _vPref.kept;
            }
        }

        // Order videos by calibration camera index so the 2D viewers appear in
        // the project's camera order, not the folder's file-enumeration order
        // (pickFolder returns files in an OS-dependent order, which made the
        // 2D panes reshuffle on reload). Videos that match no camera keep their
        // relative order, placed after the matched ones.
        if (cameras.length > 0 && campyVideoCam.size === 0) {
            var camOrderIndex = function (vf) {
                var stem = vf.name.replace(/\.[^.]+$/, '').toLowerCase();
                for (var ci = 0; ci < cameras.length; ci++) {
                    if (stem.indexOf(cameras[ci].name.toLowerCase()) >= 0) return ci;
                }
                return cameras.length;
            };
            videoFiles = videoFiles
                .map(function (vf, i) { return { vf: vf, key: camOrderIndex(vf), i: i }; })
                .sort(function (a, b) { return (a.key - b.key) || (a.i - b.i); })
                .map(function (o) { return o.vf; });
        }

        var failedVideos = [];
        var codecFailures = [];   // { name, error } for ui/video-codec-notice.js
        for (var vfi = 0; vfi < videoFiles.length; vfi++) {
            var vFile = videoFiles[vfi];
            var vStemName = vFile.name.replace(/\.[^.]+$/, '');
            // Match to a camera only if calibration provides cameras
            var matchedCam = null;
            var campyCamName = campyVideoCam.get(vFile) || null;
            for (var mci = 0; mci < cameras.length; mci++) {
                if (campyCamName
                    ? cameras[mci].name.toLowerCase() === campyCamName.toLowerCase()
                    : vStemName.toLowerCase().indexOf(cameras[mci].name.toLowerCase()) >= 0) {
                    matchedCam = cameras[mci].name;
                    break;
                }
            }
            var viewName = matchedCam || campyCamName || vStemName;

            try {
                var decoder = new OnDemandVideoDecoder({ cacheSize: 60, lookahead: 10 });
                await decoder.init(vFile);
                var vw = decoder.videoTrack.video.width;
                var vh = decoder.videoTrack.video.height;
                state.videoFiles.push({
                    file: vFile, name: viewName, decoder: decoder,
                    videoWidth: vw, videoHeight: vh, frameCount: decoder.samples.length,
                    assignedCamera: matchedCam,
                    videoPath: vFile.webkitRelativePath || vFile.name,
                    sessionIdx: state.activeSessionIdx,
                });
                session.videoFileIndices.push(state.videoFiles.length - 1);
                var hasView = state.views.some(function (v) { return v.name === viewName; });
                if (!hasView) {
                    state.views.push({
                        name: viewName, decoder: decoder,
                        canvas: null, ctx: null, overlayCanvas: null, overlayCtx: null,
                        videoWidth: vw, videoHeight: vh, wrapper: null,
                    });
                }
                if (state.totalFrames === 0 || decoder.samples.length > state.totalFrames) {
                    state.totalFrames = decoder.samples.length;
                }
            } catch (e) {
                console.error('[single-slp] Failed to load video:', vFile.name, e);
                failedVideos.push(videoLoadFailureText(vFile.name, e));
                codecFailures.push({ name: vFile.name, error: e });
            }
        }

        // The folder Save opens in (in memory only; see loading/recording-folder.js).
        if (picked.dirHandle) session._recordingFolder = picked.dirHandle;

        // The recording's details, before updateTotalFrames takes its fps.
        if (campyRec) {
            await adoptCampyRecording(session, allFiles, {
                record: campyRec,
                calibFile: calibFile,
                calibrationNames: cameras.map(function (c) { return c.name; }),
            });
        }
        // The arena's floor and walls, when campy saved a cage beside this calibration.
        await adoptCampyCage(session, hasCalibration && _calibPick ? _calibPick.cage : null);

        // No calibration (no .toml, nothing embedded): give every view and
        // every 2D camera key a placeholder camera and assign the videos, so
        // the session can be saved — the .slp writer drops any view or pose
        // whose camera is not in `session.cameras`. After the campy step, which
        // compares `cameras` against campy-live's calibration.
        if (!hasCalibration) {
            var _sessVfs = session.videoFileIndices.map(function (i) { return state.videoFiles[i]; });
            var _added = ensurePlaceholderCameras(session, state.views, _sessVfs);
            if (_added.length > 0) {
                console.log('[single-slp] No calibration: placeholder camera(s) for', _added.join(', '));
            }
        }

        // Finalize
        if (state.views.length > 0) {
            paneManager._suppressActiveHighlight = true;
            populateViewStrip();
            populateSessionStrip();
            paneManager.addAllViewsAsGrid();
            paneManager._suppressActiveHighlight = false;
            rebuildVideoController();
            updateTotalFrames();
            fitCanvasesToCells();
        }

        if (state.session && hasCalibration) {
            var vp3dMsg = document.getElementById('viewport3dMessage');
            if (vp3dMsg) vp3dMsg.classList.add('hidden');
            if (viewport3d) {
                viewport3d.cameras = session.cameras;
                viewport3d.skeleton = session.skeleton;
                viewport3d.addCameraPyramids();
                viewport3d.setFrame([]);
                viewport3d.fitToScene();
            } else {
                setup3DViewport();
            }
        }

        if (!interactionManager) setupInteraction();
        if (interactionManager && state.views.length > 0) {
            interactionManager.detach();
            interactionManager.attach(state.views);
        }

        hideLoading();
        updateInfoPanel();
        if (timeline) {
            timeline.setData(session);
            fitTimelineToData();
        }
        if (videoController) await videoController.seekToFrame(0);
        var finalMsg, finalKind;
        if (failedVideos.length > 0 && state.views.length === 0) {
            finalMsg = 'All videos failed to load: ' + failedVideos.join('; '); finalKind = 'error';
        } else if (failedVideos.length > 0) {
            finalMsg = 'Loaded ' + state.views.length + ' video(s), ' + failedVideos.length + ' failed: ' + failedVideos[0];
            finalKind = 'warning';
        } else if (planeConflict) {
            finalMsg = 'Loaded session from ' + slpFile.name + ' — its planes were not added: ' + planeConflict;
            finalKind = 'warning';
        } else {
            finalMsg = withHev1RetagNote('Loaded session from ' + slpFile.name + ' (' + videoFiles.length + ' videos)', videoFiles);
            finalKind = 'success';
        }
        if (calibNote) {
            finalMsg += ' — ' + calibNote;
            if (finalKind === 'success') finalKind = 'warning';
        }
        if (calibSourcesNote) {
            finalMsg += ' — ' + calibSourcesNote;
            if (finalKind === 'success') finalKind = 'warning';
        }
        var singleOutsideNote = keepsOtherSessions ? unopenedSessionsNote(slpData.sessions.length)
            : outsideFramesNote(keptOutsideCounts(session), slpData.sessions ? slpData.sessions.length : 0);
        if (singleOutsideNote) {
            finalMsg += ' — ' + singleOutsideNote;
            if (finalKind === 'success') finalKind = 'warning';
        }
        var singleCageNote = provenanceCageNote(session);
        if (singleCageNote) {
            finalMsg += ' — ' + singleCageNote;
            if (finalKind === 'success') finalKind = 'warning';
        }
        var campyFinal = withCampyWarnings(finalMsg, finalKind, session.campyRecording);
        campyFinal = withCompactNote(campyFinal.message, campyFinal.kind, session);
        setStatus(campyFinal.message, campyFinal.kind);
        noteUnplayableVideos(codecFailures, videoFiles.length);
    } catch (err) {
        if (cancel.cancelled || isFolderLoadCancelled(err)) {
            // Cancelled before the load changed anything: nothing to undo.
            hideLoading();
            setStatus(FOLDER_LOAD_CANCELLED);
            return;
        }
        console.error('[single-slp] Error:', err);
        hideLoading();
        setStatus('Load error: ' + err.message, 'error');
    }
}

/**
 * Prompt for + attach the videos of a lazily-reopened project session — the
 * video-finalization step of `handleLoadProjectSlpLazy`, mirroring
 * `handleLoadSlpFile`'s external-video flow. A project `.slp` references its
 * videos by path only, so the user picks the session folder (or files); each
 * picked video is matched to a session camera by parent-directory name, by
 * camera-name-in-stem, or against the video filename referenced in the
 * reopened file (`loader.videos`). Matched videos get decoders + views + the
 * dock grid; unmatched ones are skipped. The prompt is skippable (Esc or the
 * Skip button) — the session then stays video-less exactly like before this
 * step existed, and File → Load Videos still works later.
 *
 * `pickedFilesOverride` (tests/automation): bypasses the prompt and uses the
 * given File list directly.
 *
 * @returns {Promise<boolean>} true if at least one video view was attached.
 */
export async function attachVideosForLazyReopen(session, loader, pickedFilesOverride, opts) {
    var cameras = session.cameras || [];
    var camNames = cameras.map(function (c) { return c.name; });

    // Referenced video basenames from the reopened file — shown in the prompt
    // and used as a filename-matching fallback.
    var refBaseByCam = new Map();
    for (var rci = 0; rci < camNames.length; rci++) {
        var lv = loader.videos && loader.videos.get(camNames[rci]);
        if (lv && lv.filename) {
            refBaseByCam.set(camNames[rci],
                String(lv.filename).replace(/^.*[\/\\]/, '').replace(/\.[^.]+$/, '').toLowerCase());
        }
    }
    var refInfo = 'Cameras: ' + camNames.join(', ');
    if (refBaseByCam.size > 0) {
        refInfo += ' — referenced videos: ' + Array.from(refBaseByCam.values()).join(', ');
    }

    var picked = pickedFilesOverride
        || await forceVideoSelectionWithFolder(refInfo, session.name || 'Session', { allowSkip: true, startIn: opts && opts.startIn });
    if (!picked || picked.parentResult || picked.length === 0) return false;

    // A campy recording folder: its session.json (frame rate, camera order,
    // the video campy wrote for each camera). Null otherwise.
    var campyRec = await adoptCampyRecording(session, picked, { calibrationNames: camNames });

    // Filter to real session videos and match each to a camera.
    var vidExts = ['.mp4', '.avi', '.mov', '.mkv', '.webm'];
    var candidates = [];
    for (var cfi = 0; cfi < picked.length; cfi++) {
        var cFile = picked[cfi];
        if (!cFile || !cFile.name) continue;
        var cExt = cFile.name.substring(cFile.name.lastIndexOf('.')).toLowerCase();
        if (vidExts.indexOf(cExt) < 0 || isCalibrationVideoFile(cFile)) continue;
        var cStem = cFile.name.replace(/\.[^.]+$/, '');
        if (state.videoFiles.some(function (vf) { return vf.name === cStem; })) continue;
        candidates.push(cFile);
    }

    // De-prioritize a `-calibration` stem WITHIN its camera, so a plainly-named
    // sibling wins the first-wins pick below whatever the enumeration order is,
    // while a camera whose only candidate is calibration-named still loads it
    // (#199).
    var _lrPref = preferNonCalibrationVideos(candidates, function (f) {
        return matchVideoToCamera(f, camNames, refBaseByCam);
    });
    if (_lrPref.dropped.length) {
        console.log('[lazy-reopen] preferring plainly-named videos over calibration-named ' +
            _lrPref.dropped.map(function (f) { return '"' + f.name + '"'; }).join(', '));
        candidates = _lrPref.kept;
    }

    // campy's own video for each camera wins the first-wins pick below.
    if (campyRec) {
        var campyOwn = new Set();
        campyRec.cameras.forEach(function (c) {
            var f = campyVideoFile(campyRec, c, candidates);
            if (f) campyOwn.add(f);
        });
        candidates = candidates.filter(function (f) { return campyOwn.has(f); })
            .concat(candidates.filter(function (f) { return !campyOwn.has(f); }));
    }

    var toLoad = [];
    var unmatched = 0;
    for (var pfi = 0; pfi < candidates.length; pfi++) {
        var pFile = candidates[pfi];
        var pStem = pFile.name.replace(/\.[^.]+$/, '');
        var pRel = pFile.webkitRelativePath || pFile.name;
        var assignedCam = matchVideoToCamera(pFile, camNames, refBaseByCam);
        if (!assignedCam) { unmatched++; continue; }
        if (toLoad.some(function (e) { return e.assignedCam === assignedCam; })) continue;
        toLoad.push({ file: pFile, stem: pStem, rel: pRel, assignedCam: assignedCam });
    }
    if (toLoad.length === 0) {
        if (unmatched > 0) {
            setStatus(unmatched + ' video(s) matched no camera (' + camNames.join(', ') + ') — use File → Load Videos', 'warning');
        }
        return false;
    }

    showLoading('Loading ' + toLoad.length + ' video(s)...');
    var modal = getLoadingProgressModal({ title: 'Loading videos' });
    modal.reset();
    modal.show();

    await Promise.allSettled(toLoad.map(async function (entry) {
        var taskId = modal.addTask({ label: entry.file.name });
        try {
            var decoder = new OnDemandVideoDecoder({
                cacheSize: 60, lookahead: 10,
                onProgress: function (ev) {
                    if (ev && ev.error) modal.failTask(taskId, ev.error);
                    else modal.updateTask(taskId, ev);
                },
            });
            await decoder.init(entry.file);
            entry.decoder = decoder;
            modal.completeTask(taskId);
        } catch (decErr) {
            console.error('[load-project-lazy] Failed to load video:', entry.file.name, decErr);
            entry.error = decErr;
            modal.failTask(taskId, decErr);
        }
    }));

    // Views in campy's camera order.
    if (campyRec) {
        toLoad = orderByCampyCameras(campyRec, toLoad, function (e) { return { name: e.assignedCam }; });
    }

    var attachedNames = [];
    var failed = [];
    var codecFailures = [];   // { name, error } for ui/video-codec-notice.js
    for (var li = 0; li < toLoad.length; li++) {
        var lEntry = toLoad[li];
        if (!lEntry.decoder) {
            failed.push(lEntry.error ? videoLoadFailureText(lEntry.file.name, lEntry.error) : lEntry.file.name);
            if (lEntry.error) codecFailures.push({ name: lEntry.file.name, error: lEntry.error });
            continue;
        }
        var vfEntry = {
            file: lEntry.file, name: lEntry.stem, decoder: lEntry.decoder,
            videoWidth: lEntry.decoder.videoTrack.video.width,
            videoHeight: lEntry.decoder.videoTrack.video.height,
            frameCount: lEntry.decoder.samples.length,
            assignedCamera: lEntry.assignedCam,
            videoPath: lEntry.rel,
            sessionIdx: state.activeSessionIdx,
        };
        state.videoFiles.push(vfEntry);
        var hasView = state.views.some(function (v) { return v.name === lEntry.assignedCam; });
        if (!hasView) createViewForVideoFile(vfEntry);
        attachedNames.push(lEntry.assignedCam);
    }
    if (attachedNames.length === 0) {
        hideLoading();
        if (failed.length > 0) setStatus('All videos failed to load: ' + failed.join('; '), 'error');
        noteUnplayableVideos(codecFailures, toLoad.length);
        return false;
    }

    paneManager._suppressActiveHighlight = true;
    populateViewStrip();
    populateSessionStrip();
    paneManager.addAllViewsAsGrid();
    paneManager._suppressActiveHighlight = false;
    rebuildVideoController();
    updateTotalFrames();
    fitCanvasesToCells();
    hideWelcomeOverlay();

    if (!interactionManager) setupInteraction();
    if (interactionManager && state.views.length > 0) {
        interactionManager.detach();
        interactionManager.attach(state.views);
    }
    recomputeUploadedCameras(session, state);
    // Capped, as after Track All: uncapped, a project with many tracks grew the
    // timeline past the window and squeezed the videos it had just attached into a strip.
    if (timeline) timeline.refreshTracks(session, { cap: true });

    // Render the images (the current frame's 2D is already hydrated).
    if (videoController) await videoController.seekToFrame(state.currentFrame);
    drawAllOverlays(state.currentFrame);
    hideLoading();
    if (failed.length > 0) {
        setStatus('Attached ' + attachedNames.length + ' video(s), ' + failed.length + ' failed: ' + failed[0], 'warning');
        noteUnplayableVideos(codecFailures, toLoad.length);
    }
    return true;
}

/**
 * Reopen a large project `.slp` LAZILY (the memory-bounded "Load Project" path).
 *
 * The eager path (`handleLoadSlpFile` / `parseSlpViaSleapIO`) materializes every
 * frame's 2D (21.7M points on a real cage5 project) plus a full grouping
 * reconstruct duplicate and OOMs the tab. This instead:
 *  - opens the single multi-camera file lazily (`SioLazyLoader.openProjectSlp`) so
 *    2D frames materialize on demand;
 *  - restores calibration + identities + `frameIdentityMap` from the embedded
 *    `sessions_json`;
 *  - rebuilds `session.instanceGroups` with LIGHTWEIGHT members (3D + refs, no 2D)
 *    via `reconstructInstanceGroupsFromSessionLazy` (~2.5s, ~1 GB) — 2D hydrates
 *    on scrub (`ensureLazyFrameData` → `finalizeLazyFrameGroup`);
 *  - opens the file's first session only. The others stay whole on
 *    `session.unopenedSessions`, and a save writes them back
 *    (`import-export/unopened-sessions.js`).
 *
 * A project `.slp` only references videos by path, so after the data comes up
 * the user is prompted to attach them (`attachVideosForLazyReopen`, skippable —
 * File → Load Videos still works later).
 *
 * A `.slp` with no recording session (a plain SLEAP file, routed here by size) gets
 * a placeholder camera per video and no groups. Eager cannot hold a big one (a real
 * 8-video file crashes the tab), but it does hold what this store cannot, so a file
 * like that goes there (`openProjectSlp`'s `eagerReason`), with a warning.
 */
// ---- The Open project card ----
// Opening a large project used to show one changing line ("Reading frames",
// "Reading points", …) with nothing saying how far along it was — over a
// network share, "Reading points" alone sat for minutes. It now shows the
// shared progress card (ui/loading-overlay.js), titled "Open project", one step
// per stage. Reading the file counts megabytes (the vendored reader reads the
// big tables in counted slices — LUCID local patch, open progress); restoring
// the 3D groups counts frames; the two short stages show the spinner.
var OPEN_STEP = { read: 1, sessions: 2, groups: 3, identities: 3, first: 4 };
var OPEN_STEPS = 4;
var OPEN_STEP_LABELS = {
    read: 'Reading the project file',
    sessions: 'Reading 3D groups and points',
    groups: 'Restoring 3D groups',
    identities: 'Restoring identities',
    first: 'Drawing the first frame',
};

/**
 * `progress(stage, done, total, unit)`: a counted stage moves the bar
 * (repainting at most every `PROGRESS_INTERVAL_MS`), an uncounted one shows the
 * spinner with its step; a call that changes the card returns a promise for the
 * next paint, so the step is on screen before its work. `progress.readerStage(msg)`
 * maps the vendored reader's stage messages onto the steps.
 */
export function createOpenProgress(fileName) {
    var pacer = createProgressPacer();
    var shown = null;
    var opts = function (stage, unit) {
        return { title: 'Open project', step: OPEN_STEP[stage], steps: OPEN_STEPS, unit: unit, detail: fileName };
    };
    var progress = function (stage, done, total, unit) {
        if (total == null) {
            if (shown === stage) return null;
            shown = stage;
            showLoading(OPEN_STEP_LABELS[stage] + '…', opts(stage));
            return yieldToPaint();
        }
        // A stage's first count is always shown, even after its own spinner.
        var key = stage + ':counted';
        if (shown === key && done < total && !pacer.due()) return null;
        shown = key;
        showLoadingProgress(OPEN_STEP_LABELS[stage], done, total, opts(stage, unit || 'frames'));
        return pacer.yield();
    };
    progress.readerStage = function (msg) {
        // "Building labeled frames" / "Reading identities" / "Reading sessions":
        // the big tables are in; what is left of the read is the 3D groups.
        if (/^(Building labeled frames|Reading identities|Reading sessions)/.test(msg || '')) progress('sessions');
    };
    progress.bytes = async function (done, total) {
        // Whole megabytes for a big file; one decimal below 100 MB, so a small one still counts up.
        var MB = 1048576, k = total >= 100 * MB ? 1 : 10;
        var painted = progress('read', Math.round(done / MB * k) / k, Math.max(0.1, Math.round(total / MB * k) / k), 'MB');
        if (painted) await painted;
        // The big tables are in: step 2 starts here, inside a call the reader
        // awaits, so it is painted before the reader goes on (its own stage
        // messages are not awaited).
        if (total > 0 && done >= total) await progress('sessions');
    };
    return progress;
}

/**
 * @param {File} slpFile
 * @param {{folderFiles?: File[], projectName?: string, fileHandle?: FileSystemFileHandle}} [opts]
 *   `folderFiles`: the files of a folder the user already picked (the session-folder
 *   loader); the videos are matched from them instead of asking for a folder again.
 *   `projectName`: the tab's name for the project (that folder's), else the file's name.
 *   `fileHandle`: the `.slp`'s own handle, File ▸ Save's target from then on (none: Save
 *   asks where to write).
 */
export async function handleLoadProjectSlpLazy(slpFile, opts) {
    try {
        if (!(await ensureNo3dImportBlockingLoad())) { setStatus('Load cancelled', 'warning'); return false; }
        var openProgress = createOpenProgress(slpFile.name);
        openProgress('read');

        // Everything below frees the open project first, so a file too new to read
        // has to be refused before any of it, or refusing it costs that project.
        await checkSlpFileFormat(slpFile);

        // Free the PREVIOUS project's memory BEFORE opening the new one. A large
        // lazy session holds ~1 GB in its loader + GBs of grouping/3D; opening a
        // second project on top OOMs the tab (user-reported). Evict every resident
        // session's lazyLoader + grouping, close decoders, and start fresh.
        if (videoController) {
            if (state.isPlaying && typeof videoController.pause === 'function') videoController.pause();
            setVideoController(null);
        }
        for (var _psi = 0; _psi < (state.sessions || []).length; _psi++) {
            var _ps = state.sessions[_psi];
            if (!_ps) continue;
            if (_ps.lazyLoader && typeof _ps.lazyLoader.close === 'function') {
                try { _ps.lazyLoader.close(); } catch (e) { /* ignore */ }
            }
            _ps.lazyLoader = null;
            _ps.instanceGroups = new Map();
            _ps.frameGroups = new Map();
        }
        if (Array.isArray(state.decoderPool)) {
            for (var _dpi = 0; _dpi < state.decoderPool.length; _dpi++) {
                var _dp = state.decoderPool[_dpi];
                if (_dp && typeof _dp.close === 'function') { try { _dp.close(); } catch (e) { /* ignore */ } }
            }
        }
        state.decoderPool = [];
        if (Array.isArray(state._decoderPoolCold)) {
            for (var _dci = 0; _dci < state._decoderPoolCold.length; _dci++) {
                var _dc = state._decoderPoolCold[_dci];
                if (_dc && _dc._coldTimer) { clearTimeout(_dc._coldTimer); _dc._coldTimer = null; }
                if (_dc && typeof _dc.close === 'function') { try { _dc.close(); } catch (e) { /* ignore */ } }
            }
        }
        state._decoderPoolCold = [];
        state.sessions = [];
        // Save writes back to THIS file (when opened with its handle), never
        // the replaced project's.
        state.slpFileHandle = (opts && opts.fileHandle) || null;
        state.session = null;
        state.views = [];
        closeEmbeddedFrames(state);
        state.videoFiles = [];
        // The tab: the folder it was picked from (opts.projectName), else the file.
        setPageProject((opts && opts.projectName) || slpFile.name);
        state.triangulationResults = new Map();
        // Plane state is project-scoped and lives on a module singleton, so
        // it does NOT go away with `state.sessions`. `readPlaneMetadata`
        // only restores into an EMPTY model, so without this the previous
        // project's planes would survive and the new one's be dropped.
        resetPlaneState();
        paneManager.clearAll();

        var loader = new SioLazyLoader();
        var opened = await loader.openProjectSlp(slpFile, openProgress.readerStage, openProgress.bytes);
        if (opened.eagerReason) {
            var eagerReason = opened.eagerReason;
            // Let this read's columns go before the eager path reads the file.
            loader.close();
            loader = opened = null;
            if (await handleLoadSlpFile(slpFile)) {
                var inFullNote = outsideFramesNote(keptOutsideCounts(state.sessions));
                setStatus('Opened ' + slpFile.name + ' in full, not on demand: ' + eagerReason
                    + '. A file this large can run out of memory.' + (inFullNote ? ' ' + inFullNote : ''), 'warning');
            }
            return;
        }
        var labels = opened.labels;
        var typedSession = opened.typedSession;
        // This loader opens a file's first session. The others go into columns now,
        // before the first one's groups are built, so their object graphs are not
        // resident on top of those: a save writes them back whole.
        var unopened = await keepUnopenedSessions(labels, {
            openVideoIds: new Set(loader.videoIdByCam ? loader.videoIdByCam.values() : []),
        });

        // Cameras from the embedded calibration.
        var cameras = [];
        if (loader.calibration) {
            var calKeys = Object.keys(loader.calibration).filter(function (k) { return k !== 'metadata'; });
            for (var cki = 0; cki < calKeys.length; cki++) {
                var cd = loader.calibration[calKeys[cki]];
                if (!cd || typeof cd !== 'object') continue;
                cameras.push(new Camera(
                    cd.name || calKeys[cki],
                    cd.matrix || [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
                    cd.distortions || cd.dist || [0, 0, 0, 0, 0],
                    cd.rotation || cd.rvec || [0, 0, 0],
                    cd.translation || cd.tvec || [0, 0, 0],
                    cd.size || [640, 480]
                ));
            }
        } else {
            // No recording session (a plain SLEAP file): a camera per video,
            // from the loader's video records.
            for (var pCam of loader.videoIdByCam.keys()) {
                var pShape = (loader.videos.get(pCam) || {}).shape;
                cameras.push(pShape ? makePlaceholderCamera(pCam, Number(pShape[2]), Number(pShape[1]))
                    : makePlaceholderCamera(pCam));
            }
        }
        // Placeholder cameras (a project saved with no calibration) name the
        // views but are not a calibration: 3D stays off.
        var hasCalibration = hasRealCalibration({ cameras: cameras });

        var skeleton = new Skeleton(loader.skeleton.name, loader.skeleton.nodes, loader.skeleton.edges);
        var tracks = loader.trackNames.length ? loader.trackNames.slice() : ['track_0'];

        var lucid = ((labels.rawSessionsJson || [])[0] || {}).metadata;
        lucid = (lucid && lucid.lucid) || {};
        // This project's tracks are the file's own, so another tool's edits already
        // show. Only the keys written against LUC3D's copy may need to follow them.
        var trackSlots = lucid.tracks ? lazyTrackSlotMap(lucid.tracks, tracks) : null;
        if (trackSlots) remapFrameIdentityTrackSlots(lucid, trackSlots);
        var sessName = lucid.sessionName || slpFile.name.replace(/\.slp$/i, '');
        var session = new Session(cameras, skeleton, tracks, sessName);
        // The file's provenance (e.g. campy-live-export's records), written back on save.
        session.fileProvenance = fileSessionProvenance(labels.provenance,
            fileSessionNames(labels.rawSessionsJson), 0);
        // A campy cage the file carries (campy-label-pack), moved onto these cameras.
        adoptProvenanceCage(session);
        // Identities: LUC3D's per-session list, else the file's `/identity`
        // catalog (as the eager `restoreGroupingAndUnlink` does). A file from
        // another tool (campy-live-export) has only the catalog, with each
        // group's identity on the group itself — read per group below.
        var identitiesFromFile = false;
        if (lucid.identities && lucid.identities.length) {
            session.identities = lucid.identities.map(function (id, i) {
                return new Identity(i, id.name || ('id_' + i), id.color || null);
            });
        } else if (labels.identities && labels.identities.length) {
            session.identities = labels.identities.map(function (id, i) {
                return new Identity(i, id.name || ('id_' + i), id.color || null);
            });
            identitiesFromFile = true;
        }
        // Another tool's edits to the identities (file-edits.js), as on the eager path.
        var identityEdits = null;
        var rawSessionForIds = (labels.rawSessionsJson || [])[0] || {};
        if (typedSession && typedSession.frameGroups && lucid.identities && lucid.identities.length
            && !(rawSessionForIds.frame_group_dicts && rawSessionForIds.frame_group_dicts.length)) {
            identityEdits = reconcileSessionIdentities(lucid.identities, typedSessionGroups(typedSession));
        }
        if (identityEdits) {
            console.log('[load-slp] identities edited outside LUC3D; following the file');
            session.identities = identityEdits.identities.map(function (id, i) {
                return new Identity(i, id.name || ('id_' + i), id.color || null);
            });
        }
        if (lucid.frameIdentityMap) session.ingestFrameIdentityEntries(lucid.frameIdentityMap);
        if (lucid.trustTracks != null) session.trustTracks = lucid.trustTracks;
        // Session-scoped Visibility-panel state — the lazy-reopen mirror of the
        // eager read in import-export/slp-import.js.
        readVisibilityMetadata(session, lucid);
        readOutlineFlagsMetadata(session, lucid);   // flags on bad outlines
        readSmoothingMetadata(session, lucid);   // Temporal Smoothing's last run
        // Define Planes state — the lazy-reopen mirror of the eager read in
        // `import-export/slp-import.js`.
        readPlaneMetadata(session, lucid);
        adoptIdentityMetadata(session.identities, labels.identities);

        session.lazyLoader = loader;
        session._lazyReopened = true;
        session.unopenedSessions = unopened;
        if (hasMembersOnOpenVideos(unopened)) {
            loader.onInstanceRowsDeleted = function (framesData, kill, survBefore) {
                renumberUnopenedMembers(unopened, framesData, kill, survBefore);
            };
        }

        // Rebuild grouping + 3D (lightweight, memory-bounded).
        var nodeNames = skeleton.nodes.map(function (n) { return typeof n === 'string' ? n : (n.name || ''); });
        var nGroupFrames = typedSession && typedSession.frameGroups ? typedSession.frameGroups.size : 0;
        if (nGroupFrames > 0) await openProgress('groups', 0, nGroupFrames);
        var lazyRecon = await reconstructInstanceGroupsFromSessionLazy(session, typedSession, loader, nodeNames, {
            onCount: function (done, total) { return openProgress('groups', done, total); },
            fileIdentities: identitiesFromFile ? labels.identities : null,
            identityOf: identityEdits ? identityEdits.identityOf : null,
            labels: labels, // members are read from its lazy store's rows
        });
        if (session.outsideGroups) loader.refreshProjectOccupancy();
        // With nothing grouped, only this says which tracks fill the frames that
        // are not resident (the Tracks timeline; as the per-camera loader does).
        if (session.instanceGroups.size === 0 && loader.trackOccupancy.size > 0) {
            session.trackOccupancy = loader.trackOccupancy;
        }
        // A LUC3D project that stored only the identities its groups do not
        // imply: rebuild the rest from the groups just restored.
        await readFrameIdentityMetadata(session, lucid, {
            onCount: function (done, total) { return openProgress('identities', done, total); },
        });
        if (lazyRecon.movedGroups.length) applyMovedGroupIdentities(session, lazyRecon.movedGroups);
        // Group-only identities → the per-detection map the Identity timeline
        // and colour-by-identity read (LUC3D projects bring their own map).
        if (identitiesFromFile && !lucid.frameIdentityMap && !lucid.trackIdentityMap) {
            await stampFrameIdentitiesFromGroups(session, {
                onCount: function (done, total) { return openProgress('identities', done, total); },
            });
        }

        // Activate the reopened session (the previous project was already evicted
        // + state reset at the top, so this is the sole session).
        state.sessions.push(session);
        state.activeSessionIdx = state.sessions.length - 1;
        state.session = session;
        state.totalFrames = loader.nFrames;
        // No decoders yet, so updateTotalFrames() (which reads decoder sample
        // counts, and resets to 0 when there are none) can't be used here —
        // write the frame counter + timeline span from the labeled-frame count
        // directly. attachVideosForLazyReopen refines both from the real
        // decoders once videos are attached.
        refreshReadoutTotals();

        // 3D viewport (needs a live session).
        if (hasCalibration) {
            var vp3dMsg = document.getElementById('viewport3dMessage');
            if (vp3dMsg) vp3dMsg.classList.add('hidden');
            if (!viewport3d) setup3DViewport();
            if (viewport3d) {
                viewport3d.cameras = session.cameras;
                viewport3d.skeleton = session.skeleton;
                viewport3d.addCameraPyramids();
                viewport3d.setFrame([]);
                viewport3d.fitToScene();
            }
        }
        if (!interactionManager) setupInteraction();
        if (!timeline) setupTimeline();
        if (timeline) {
            timeline.setData(session);
            // setData does not propagate the frame span (other load paths pair
            // it with setTotalFrames) — without this the timeline clamps to 1.
            timeline.setTotalFrames(state.totalFrames);
            // Fit to the rows: setData only grows or caps, so a taller
            // height left by a bigger project would otherwise stay.
            fitTimelineToData();
        }

        // Same as the eager load: predictions a toggle left off would silently not
        // draw (a plain prediction file then looks empty).
        var visPredEl = document.getElementById('visPredicted');
        var predRows = labels._lazyDataStore && labels._lazyDataStore.predPointsData
            && labels._lazyDataStore.predPointsData.x;
        if (visPredEl && !visPredEl.checked && predRows && predRows.length > 0) visPredEl.checked = true;

        // Land on the first grouped frame, else the first labeled one, + render
        // it (hydrates its 2D).
        await openProgress('first');
        var gk = Array.from(session.instanceGroups.keys());
        gk.sort(function (a, b) { return a - b; });
        var firstFrame = gk.length ? gk[0] : Math.max(0, loader.firstLabeledFrame);
        state.currentFrame = firstFrame;
        await ensureLazyFrameData(firstFrame);
        // Reveal the reprojection-error section BEFORE drawing — every other
        // path that populates 3D/reprojection data (Triangulate All, group
        // edits, propagate) calls this, but the lazy-reopen path never did.
        // The underlying computation (drawAllOverlays's lazy-reproject block,
        // driven by each group's restored points3d) was already correct —
        // the section just stayed at its HTML default (display:none) forever
        // after a reopen, so the error text was there but invisible. Matches
        // the report: "reprojections show in the 2D/3D viewer [independent
        // of this section] but the Instance panel's reprojection error never
        // populates."
        if (session.instanceGroups.size > 0) setReprojErrorVisible(true);
        drawAllOverlays(firstFrame);
        if (viewport3d) viewport3d.setFrame(getInstanceGroupsForFrame(firstFrame));
        if (typeof updateSeekbar === 'function') updateSeekbar();

        hideLoading();
        updateInfoPanel();

        // Attach the project's videos (prompt; Esc/Skip keeps them deferred).
        var videosAttached = false;
        try {
            videosAttached = await attachVideosForLazyReopen(session, loader, opts && opts.folderFiles,
                { startIn: folderPickerStartFor(slpFile) });
        } catch (vErr) {
            console.error('[load-project-lazy] Video attach failed:', vErr);
            hideLoading();
        }
        updateInfoPanel();
        var lazyCounts = loader.outsideFrameCounts();
        lazyCounts.groups = outsideGroupCount(session);
        // With the file's other sessions kept, its frames are theirs: only this session's
        // poses on another skeleton and groups kept aside are left to say.
        var lazyOutsideNote = unopened
            ? [unopenedSessionsNote(unopened.sessions.length + 1),
                outsideFramesNote({ cameraPoses: lazyCounts.cameraPoses, cameraSkeletons: lazyCounts.cameraSkeletons, groups: lazyCounts.groups }, 1)]
                .filter(Boolean).join(' ')
            : outsideFramesNote(lazyCounts, (labels.sessions || []).length);
        // A campy cage the file carries that no longer fits its cameras (pose/cage-mirrors.js).
        var lazyCageNote = provenanceCageNote(session);
        if (lazyCageNote) lazyOutsideNote = lazyOutsideNote ? lazyOutsideNote + '; ' + lazyCageNote : lazyCageNote;
        if (videosAttached) {
            var lazyStatus = withCampyWarnings(withHev1RetagNote('Reopened ' + slpFile.name + ' — '
                + session.instanceGroups.size.toLocaleString('en-US')
                + ' grouped frames, ' + state.views.length + ' videos'
                + (lazyOutsideNote ? ' — ' + lazyOutsideNote : ''), state.videoFiles), lazyOutsideNote ? 'warning' : 'success', session.campyRecording);
            lazyStatus = withCompactNote(lazyStatus.message, lazyStatus.kind, session);
            setStatus(lazyStatus.message, lazyStatus.kind);
        } else {
            var noVideoStatus = withCompactNote('Reopened ' + slpFile.name + ' — ' + session.instanceGroups.size.toLocaleString('en-US')
                + ' grouped frames, ' + loader.nFrames.toLocaleString('en-US') + ' frames. File → Load Videos to show images.'
                + (lazyOutsideNote ? ' ' + lazyOutsideNote : ''), lazyOutsideNote ? 'warning' : 'success', session);
            setStatus(noVideoStatus.message, noVideoStatus.kind);
        }
        if (!typedSession) {
            // A plain SLEAP file: nothing was reopened, and nothing is grouped yet.
            var plainStatus = withCampyWarnings('Opened ' + slpFile.name + ' — '
                + session.cameras.length + (session.cameras.length === 1 ? ' video, ' : ' videos, ')
                + loader.nFrames.toLocaleString('en-US') + (loader.nFrames === 1 ? ' frame' : ' frames')
                + (videosAttached ? '' : '. File → Load Videos to show images.'), 'success', session.campyRecording);
            setStatus(plainStatus.message, plainStatus.kind);
        }
    } catch (err) {
        console.error('[load-project-lazy] Error:', err);
        hideLoading();
        setStatus(slpReadErrorStatus('Lazy reopen error', err), 'error');
        // A load that fails part way has already replaced the open project with part of
        // this one: Save must not write that over the file.
        if (opts && opts.fileHandle && state.slpFileHandle === opts.fileHandle) state.slpFileHandle = null;
        if (isNewerSlpFormatError(err)) return false;
    }
}

/**
 * Status-line text for the annotation files a folder load could not read. The
 * names alone don't say why, and the way past a file too new to read is the
 * user's to take, so that reason goes first, once: a folder's files all come from
 * the same tool, and the names can run past the end of the status bar.
 *
 * @param {Array<{camName:string, file:File, message:string, refused?:boolean}>} slpFailures
 * @returns {string} Text to append, or `''` with no failures.
 */
function slpFailuresStatus(slpFailures) {
    if (slpFailures.length === 0) return '';
    var refused = slpFailures.find(function (f) { return f.refused; });
    return (refused ? ' — ' + refused.message : '')
        + ' — ' + slpFailures.length + ' annotation file(s) could not be read: '
        + slpFailures.map(function (f) { return f.camName + ' (' + f.file.name + ')'; }).join(', ');
}

/**
 * A folder's skeleton becomes the project's: every session shares it, unless another
 * session already shows other nodes. Re-pointing that one would put its poses under
 * these names by position.
 */
function adoptFolderSkeleton(skeleton) {
    var names = JSON.stringify(skeleton.nodes);
    var others = state.sessions.filter(function (s) { return s && s !== state.session && s.skeleton && s.skeleton.nodes.length > 0; });
    if (others.every(function (s) { return JSON.stringify(s.skeleton.nodes) === names; })) setProjectSkeleton(skeleton);
    else state.session.skeleton = skeleton;
}

/**
 * Scan a per-camera session folder's files WITHOUT touching app state: the
 * folder name, its calibration (chosen by `pickCalibrationFile` and parsed),
 * a root skeleton `.json`, and each camera directory's videos and data files,
 * matched to the calibration's cameras (or, with no calibration, one entry per
 * directory holding a video or a data file). `handleLoadSessionFolderPerCamera`
 * loads from this, and `handleLoadMultiSession` scans every session with it
 * first so one data-file dialog can cover them all (`resolveDataFiles`).
 *
 * @param {File[]} allFiles - files with `webkitRelativePath` = `<root>/...`
 * @returns {Promise<{folderName: string|null, calibFile: File|null,
 *     calibIgnored: string[], calibCage: Object|null, calibParseError: boolean,
 *     calibError: Error|null, calibText: string|null, skeletonFile: File|null,
 *     cameraDirs: Object, campyRec: Object|null, cameras: Camera[],
 *     hasCalibration: boolean, matchedCameraDirs: Array, missingCameras: string[]}>}
 */
export async function scanPerCameraFolder(allFiles) {
    // Derive folder name from first file's relative path
    var folderName = null;
    if (allFiles.length > 0) {
        var firstRelPath = allFiles[0].webkitRelativePath || '';
        var firstParts = firstRelPath.split('/');
        if (firstParts.length > 1) {
            folderName = firstParts[0];
        }
    }

    // Categorize files into per-camera directories
    var calibFile = null;
    // COLLECTED, not overwritten — see `pickCalibrationFile`.
    var calibMatches = [];
    var skeletonFile = null;
    var videoExtensions = ['.mp4', '.avi', '.webm', '.mov', '.mkv'];

    // Log all files for debugging
    console.log('[session-folder] All files in folder (' + allFiles.length + '):');
    for (var di = 0; di < allFiles.length; di++) {
        console.log('  ' + (allFiles[di].webkitRelativePath || allFiles[di].name));
    }

    // Build per-directory map
    var cameraDirs = {};  // dirName -> { videos: [File], slps: [File], envSlps: [File], dirNameLower: string }
    for (var fi = 0; fi < allFiles.length; fi++) {
        var file = allFiles[fi];
        var relPath = file.webkitRelativePath || file.name;
        var parts = relPath.split('/');

        // Root-level files (parts.length === 2)
        if (parts.length === 2) {
            var fileNameLower = parts[1].toLowerCase();
            if ((fileNameLower.endsWith('.toml') || fileNameLower.endsWith('.json'))
                && fileNameLower.indexOf('calib') >= 0) {
                calibMatches.push(file);
            } else if (fileNameLower.endsWith('.json') && fileNameLower.indexOf('skeleton') >= 0) {
                skeletonFile = file;
            }
            continue;
        }

        // Subdirectory files (parts.length === 3: root/dirName/file)
        if (parts.length === 3) {
            var dirName = parts[1];  // camera directory name (preserve original case)
            var fileName = parts[2];
            var fnLower = fileName.toLowerCase();

            if (!cameraDirs[dirName]) {
                cameraDirs[dirName] = { videos: [], slps: [], envSlps: [], dirNameLower: dirName.toLowerCase() };
            }

            var ext = fnLower.substring(fnLower.lastIndexOf('.'));
            if (videoExtensions.indexOf(ext) >= 0) {
                cameraDirs[dirName].videos.push(file);
            } else if (fnLower.endsWith('.slp') || fnLower.endsWith('.h5')) {
                // Separate environment files from main annotation files
                if (fnLower.indexOf('.externals.') >= 0) {
                    cameraDirs[dirName].envSlps.push(file);
                } else {
                    cameraDirs[dirName].slps.push(file);
                }
            }
        }
    }

    // One camera directory is one camera, so the directory IS the group a
    // `-calibration` stem is de-prioritized within: a dir holding both
    // `cam1.mp4` and `cam1-calibration.mp4` loads the former, a dir holding
    // only the latter loads it. Applied before the counts below so the
    // "no video" popup and the progress total see the real candidates.
    for (var pdn in cameraDirs) {
        var _pref = preferNonCalibrationVideos(cameraDirs[pdn].videos, function () { return pdn; });
        if (_pref.dropped.length) {
            console.log('[session-folder] ' + pdn + ': preferring "' + _pref.kept[0].name +
                '" over calibration-named ' + _pref.dropped.map(function (f) { return '"' + f.name + '"'; }).join(', '));
            cameraDirs[pdn].videos = _pref.kept;
        }
    }

    // A campy recording's session.json (`loading/campy-session.js`): the
    // video campy wrote for each camera goes first in its directory. Null
    // for any other folder, which then loads exactly as before.
    var campyRec = null;
    try { campyRec = await readCampyRecording(allFiles); } catch (e) { campyRec = null; }
    if (campyRec) {
        for (var cpd in cameraDirs) {
            var cpCam = campyCameraFor(campyRec, cpd, cpd);
            if (cpCam) cameraDirs[cpd].videos = preferCampyVideo(campyRec, cpCam, cameraDirs[cpd].videos);
        }
    }

    // Resolve the ONE calibration to use (the caller says so in the status
    // bar when the folder held more than one).
    var _calibPick = pickCalibrationFile(calibMatches);
    calibFile = _calibPick.file;
    if (_calibPick.ambiguous.length) {
        console.warn('[session-folder] ' + calibMatches.length + ' calibration files in the folder — using ' + calibFile.name + ', ignoring ' + _calibPick.ambiguous.join(', '));
    }

    console.log('[session-folder] Categorization result:', {
        calibration: calibFile ? calibFile.name : null,
        skeleton: skeletonFile ? skeletonFile.name : null,
        cameraDirs: Object.keys(cameraDirs).map(function (d) {
            return d + ' (' + cameraDirs[d].videos.length + ' videos, ' + cameraDirs[d].slps.length + ' slps, ' + cameraDirs[d].envSlps.length + ' env)';
        }),
    });

    // 1. Load calibration if found
    var cameras = [];
    var hasCalibration = false;
    var calibParseError = false;
    var calibError = null;
    var calibText = null;
    if (calibFile) {
        calibText = await calibFile.text();
        try {
            if (calibFile.name.toLowerCase().endsWith('.toml')) {
                cameras = parseCalibrationTOML(calibText);
            } else {
                cameras = parseCalibrationJSON(calibText);
            }
            console.log('[session-folder] Loaded ' + cameras.length + ' cameras from calibration');
            hasCalibration = cameras.length > 0;
        } catch (calibErr) {
            console.error('[session-folder] Calibration parse error:', calibErr);
            calibParseError = true;
            calibError = calibErr;
        }
    } else {
        console.log('[session-folder] No calibration file found — can be loaded separately');
    }

    // 2. Match camera dirs to calibration cameras
    var matchedCameraDirs = [];  // { dirName, camName, videos, slps }
    var missingCameras = [];

    console.log('[session-folder] Camera names from calibration:', cameras.map(function(c) { return c.name; }));
    console.log('[session-folder] Directory names found:', Object.keys(cameraDirs));

    if (cameras.length > 0) {
        for (var ci = 0; ci < cameras.length; ci++) {
            var cam = cameras[ci];
            var camLower = cam.name.toLowerCase();
            var found = false;
            for (var mdn in cameraDirs) {
                var dirLower = cameraDirs[mdn].dirNameLower;
                console.log('[session-folder] Matching cam "' + cam.name + '" (lower: "' + camLower + '") vs dir "' + mdn + '" (lower: "' + dirLower + '"): exact=' + (dirLower === camLower) + ' cam+=' + (dirLower === 'cam' + camLower) + ' strip=' + (dirLower.replace('cam', '') === camLower));
                if (cameraDirMatches(dirLower, camLower)) {
                    // Include even if no videos — will show as "None" in assignment panel
                    matchedCameraDirs.push({
                        dirName: mdn,
                        camName: cam.name,
                        videos: cameraDirs[mdn].videos,
                        slps: cameraDirs[mdn].slps,
                        envSlps: cameraDirs[mdn].envSlps
                    });
                    found = true;
                    break;
                }
            }
            if (!found) missingCameras.push(cam.name);
        }

    } else {
        // No calibration — every camera directory with a video or a .slp
        // becomes a view named after the directory (or campy's camera), with
        // a PLACEHOLDER camera (all-zero extrinsics, created in the video
        // loop below; `pose/placeholder-cameras.js`). 3D stays off until a
        // real calibration is loaded (`hasCalibration` is false). Creating
        // no camera here made File ▸ Save write an EMPTY .slp: the writer
        // writes one video per `session.cameras` entry and drops every pose
        // whose camera is not in that list.
        for (var ndn in cameraDirs) {
            if (cameraDirs[ndn].videos.length > 0 || cameraDirs[ndn].slps.length > 0) {
                // A campy recording names its cameras (session.json); the
                // view is then that name, not the video's stem (campy's
                // videos are all called 0.mp4).
                var ncCampy = campyCameraFor(campyRec, ndn, ndn);
                matchedCameraDirs.push({
                    dirName: ndn,
                    camName: ncCampy ? ncCampy.name : ndn,
                    campyName: ncCampy ? ncCampy.name : null,
                    videos: cameraDirs[ndn].videos,
                    slps: cameraDirs[ndn].slps,
                    envSlps: cameraDirs[ndn].envSlps,
                    noCalibration: true
                });
            }
        }
    }

    return {
        folderName: folderName, calibFile: calibFile, calibIgnored: _calibPick.ambiguous,
        calibCage: _calibPick.cage || null,
        calibParseError: calibParseError, calibError: calibError, calibText: calibText, skeletonFile: skeletonFile, cameraDirs: cameraDirs,
        campyRec: campyRec, cameras: cameras, hasCalibration: hasCalibration,
        matchedCameraDirs: matchedCameraDirs, missingCameras: missingCameras,
    };
}

/** One session's input to `resolveDataFiles`, from its matched camera dirs. */
export function sessionDataFilePlan(key, folderName, matchedCameraDirs) {
    return {
        key: key,
        title: folderName || key,
        folderName: folderName,
        cameras: matchedCameraDirs.map(function (d) {
            return {
                camName: d.camName, dirName: d.dirName,
                videoName: d.videos && d.videos.length ? d.videos[0].name : null,
                files: d.slps || [],
            };
        }),
    };
}

/**
 * Load a per-camera session folder (`<session>/<cam>/<video + data file>`),
 * as a new session.
 *
 * @param {File[]} [preloadedFiles]
 * @param {boolean} [deferVideos]
 * @param {?FileSystemDirectoryHandle} [folderHandle] - the picked folder, which File ▸ Save
 *   opens in (picked here when not given)
 * @param {{declaredSkeleton?: Skeleton, dataFiles?: Object}} [opts] - `declaredSkeleton`:
 *   the skeleton this session must show, from a parent folder's `skeleton.json`; it wins
 *   over one in this folder. `dataFiles`: this session's entry of `resolveDataFiles`'
 *   answer (the multi-session loader settles every session up front).
 * @returns {Promise<{ok: boolean, cancelled?: boolean, message: string, kind: string,
 *     slpFailures: Array, refusedNote: string}>} how the load ended, with the status it
 *   set — so a multi-session load can say which session failed (#415).
 */
export async function handleLoadSessionFolderPerCamera(preloadedFiles, deferVideos, folderHandle, opts) {
    opts = opts || {};
    // Set once this load has ended — finished, failed or cancelled. Late
    // worker completions check it before touching the loading card, which a
    // failed load used to have reopened over its own error (#415).
    var loadEnded = false;
    var previousSession = state.session;
    var lazyLoader = null;
    var videoInits = null;
    // Cancel (`loading/folder-load-cancel.js`): from the pick to the end of the
    // video step (`opts.cancellable`, default true; a multi-session load passes
    // false): the loading card's Cancel and Esc, and the missing-files popup's
    // Cancel. The scan, the calibration and the camera matching change nothing
    // in the app, so a cancel there just stops; from the first change on (the
    // previous session's detach) a cancel rolls everything back
    // (`rollbackFolderLoad`). Past the video step (`commit`) the load finishes.
    var cancel = opts.cancellable === false ? null : createFolderLoadCancel();
    var checkpoint = function () { if (cancel) cancel.check(); };
    var race = function (p) { return cancel ? cancel.race(p) : p; };
    var showCard = function (msg) { showLoading(msg); if (cancel) cancel.arm(); };
    // Work a cancel stopped waiting for (a parse, a lazy open, a decoder init,
    // a file of the scan) still reports when it lands: after a cancel or a
    // finished load that must not bring the card back. `committed`: past the
    // last cancel point (a rollback no longer applies).
    var committed = false;
    var live = function () { return !loadEnded && !(cancel && cancel.cancelled); };
    var snap = null;                                    // the app as it was, just before the first change
    var owned = { lazyLoader: null, lazyOpening: null, decoders: [] };   // opened by this load
    // End the load: set the status and say how it went (see @returns).
    var ended = function (ok, message, kind, cancelled, extra) {
        loadEnded = true;
        setStatus(message, kind);
        return Object.assign({ ok: ok, cancelled: !!cancelled, message: message, kind: kind,
            slpFailures: [], refusedNote: '' }, extra || {});
    };
    // A load that fails after the open session was stashed (its views taken
    // off screen, `state.session` cleared) must put that session back, panes
    // and all — otherwise the app is left with no active session and an empty
    // grid under the error.
    var restorePreviousSession = function () {
        if (state.session || !previousSession) return;
        state.session = previousSession;
        state.triangulationResults = previousSession.triangulationResults || new Map();
        if (!previousSession._views) return;
        state.views = previousSession._views;
        setVideoController(previousSession._videoController);
        if (previousSession.totalFrames) state.totalFrames = previousSession.totalFrames;
        if (previousSession.fps) state.fps = previousSession.fps;
        try {
            paneManager.clearAll();
            populateViewStrip();
            populateSessionStrip();
            if (state.views.length > 0) {
                paneManager.addAllViewsAsGrid();
                rebuildVideoController();
                updateTotalFrames();
                fitCanvasesToCells();
                if (interactionManager) { interactionManager.detach(); interactionManager.attach(state.views); }
                if (videoController) Promise.resolve(videoController.seekToFrame(state.currentFrame)).catch(function () { });
            }
        } catch (e) {
            console.warn('[session-folder] Could not re-show the previous session:', e);
        }
    };
    try {
        var allFiles;
        if (preloadedFiles) {
            allFiles = preloadedFiles;
        } else {
            if (!(await confirmFolderPick())) {
                return ended(false, 'No folder selected', 'warning', true);
            }
            setStatus('Pick session folder...', 'warning');
            // With showDirectoryPicker the folder's handle comes too: Save opens there.
            // Its files are read after the pick, behind the card: a deep folder
            // picked by mistake can be cancelled while it is being read.
            // `race`: a cancel ends the wait at once, even on a directory read
            // that hangs (the walk then stops at its next entry).
            var picked = await race(pickRecordingFolder(pickFolder, cancel ? {
                signal: cancel.signal,
                onPicked: function () { showCard('Scanning folder...'); },
                onFile: function (n) {
                    if (n % 50 === 0 && live()) showLoading('Scanning folder: ' + n.toLocaleString('en-US') + ' files…');
                },
            } : null));
            checkpoint();
            allFiles = picked.files;
            folderHandle = picked.dirHandle;
            if (allFiles.length === 0) {
                hideLoading();
                return ended(false, 'No folder selected', 'warning', true);
            }
        }

        showCard('Scanning folder...');

        var scan = await scanPerCameraFolder(allFiles);
        var folderName = scan.folderName;
        var calibFile = scan.calibFile;
        var skeletonFile = scan.skeletonFile;
        var campyRec = scan.campyRec;
        checkpoint();
        var cameras = scan.cameras;
        var hasCalibration = scan.hasCalibration;
        var matchedCameraDirs = scan.matchedCameraDirs;
        var missingCameras = scan.missingCameras;
        // Say so when the folder held more than one calibration: a
        // silently-chosen stale calibration puts every camera in the wrong
        // frame while every number still looks plausible.
        if (scan.calibIgnored.length) {
            setStatus('Using ' + calibFile.name + ' — ' + scan.calibIgnored.length +
                ' other calibration file(s) in the folder were ignored', 'warning');
        }
        if (scan.calibParseError) {
            setStatus('Warning: calibration parse failed — load separately later', 'warning');
        }
        // A present calibration file that threw or gave no cameras is said in the final status.
        var calibNote = calibrationReadNote(calibFile ? calibFile.name : null, cameras.length, scan.calibError, scan.calibText);

        // The skeleton file is read now, while a cancel still has nothing to
        // undo; it is applied after the cameras' poses.
        var skeletonText = null, skeletonReadErr = null;
        if (skeletonFile) {
            try { skeletonText = await skeletonFile.text(); } catch (e) { skeletonReadErr = e; }
            checkpoint();
        }

        // Which data file each camera loads (#413/#414/#214). Settled BEFORE
        // anything is touched, so Cancel in the chooser leaves the app as it
        // was. A multi-session load settles every session up front and hands
        // its answer in (`opts.dataFiles`).
        var dataFiles = opts.dataFiles || null;
        if (!dataFiles) {
            var dfKey = folderName || 'session';
            var resolvedAll = await resolveDataFiles([sessionDataFilePlan(dfKey, folderName, matchedCameraDirs)], {
                onAsk: hideLoading,
                onAnswered: function () { showLoading('Loading session...'); },
            });
            if (!resolvedAll) {
                hideLoading();
                return ended(false, 'Load cancelled — no data files chosen', 'warning', true);
            }
            dataFiles = resolvedAll[dfKey];
        }
        // A folder that starts a project names the tab; the multi-session
        // loader (preloadedFiles) names it after the parent folder instead.
        if (!preloadedFiles && !previousSession && state.sessions.length === 0 && folderName) {
            setPageProject(folderName);
        }

        // Paused, as every load does (the session itself is detached further down).
        if (videoController && state.isPlaying) videoController.stopPlayback();

        // Collect all missing items and show a single combined popup
        var missingDirItems = missingCameras.map(function (n) { return { name: n, type: 'video' }; });
        var missingVideoItems = [];
        for (var mvi = 0; mvi < matchedCameraDirs.length; mvi++) {
            var mcd = matchedCameraDirs[mvi];
            if (mcd.videos.length === 0) {
                missingVideoItems.push({ name: mcd.camName, type: 'video' });
            }
        }

        if (missingDirItems.length > 0 || missingVideoItems.length > 0) {
            hideLoading();
            var popupSections = [];
            if (missingDirItems.length > 0) {
                popupSections.push({
                    title: 'Missing Camera Directories' + (folderName ? ' — ' + folderName : ''),
                    subtitle: 'The following cameras from calibration have no matching directory.',
                    items: missingDirItems
                });
            }
            if (missingVideoItems.length > 0) {
                popupSections.push({
                    title: 'Missing Video Files' + (folderName ? ' — ' + folderName : ''),
                    subtitle: 'The following cameras have SLP annotations but no video file.',
                    items: missingVideoItems
                });
            }
            // Cancel there (or Esc) stops the load: a wrong folder shows here first.
            var allImported = await showMissingFilesPopup(popupSections, { cancellable: !!cancel });
            if (allImported === null) {
                cancel.cancel();
                checkpoint();
            }

            // Apply imported files
            for (var [impName, impFile] of allImported) {
                // Check if it's a missing directory camera — add new entry
                var isMissingDir = missingDirItems.some(function (d) { return d.name === impName; });
                if (isMissingDir) {
                    matchedCameraDirs.push({
                        dirName: impName,
                        camName: impName,
                        videos: [impFile],
                        slps: [],
                        envSlps: []
                    });
                } else {
                    // Missing video — add to existing entry
                    for (var mvj = 0; mvj < matchedCameraDirs.length; mvj++) {
                        if (matchedCameraDirs[mvj].camName === impName) {
                            matchedCameraDirs[mvj].videos.push(impFile);
                            break;
                        }
                    }
                }
            }
            showCard('Loading session...');
        }

        if (matchedCameraDirs.length === 0) {
            // Nothing changed yet (the previous session is detached below), so
            // the session that was open stays open.
            hideLoading();
            restorePreviousSession();
            return ended(false, 'No camera directories with videos found in folder', 'error');
        }

        // Views in campy's camera order (session.json), not the calibration's
        // or the folder listing's. The calibration's own camera list keeps its
        // order: 3D and the saved file use it.
        if (campyRec) {
            matchedCameraDirs = orderByCampyCameras(campyRec, matchedCameraDirs, function (d) {
                return { name: d.camName, dirName: d.dirName };
            });
        }

        console.log('[session-folder] Matched camera dirs:', matchedCameraDirs.length);

        // ---- From here the load changes the app: a cancel (or the lazy-open
        // failure below) restores this snapshot (`rollbackFolderLoad`). ----
        snap = snapshotForFolderLoad();

        // For multi-session: save previous session's UI state before loading new one
        if (previousSession) {
            previousSession.lastFrame = state.currentFrame;
            previousSession.triangulationResults = state.triangulationResults;
            previousSession._views = state.views;
            previousSession._videoController = videoController;
            releaseViewsFrames(state.views);   // off screen now: drop its decoded frames
        }
        // Start fresh for the new session
        state.session = null;
        state.views = [];
        state.triangulationResults = new Map();
        if (videoController && state.isPlaying) videoController.stopPlayback();
        setVideoController(null);

        // Cache camera-to-subdirectory mapping for export
        state.cameraDirMap = {};
        for (var mci = 0; mci < matchedCameraDirs.length; mci++) {
            state.cameraDirMap[matchedCameraDirs[mci].camName] = matchedCameraDirs[mci].dirName;
        }

        // Cache env files on the session for later "Set Env" loading
        var envFilesByCam = {};
        for (var eci = 0; eci < matchedCameraDirs.length; eci++) {
            var ecd = matchedCameraDirs[eci];
            if (ecd.envSlps && ecd.envSlps.length > 0) {
                envFilesByCam[ecd.camName] = ecd.envSlps;
            }
        }

        // 3. Load each camera directory
        // Reset views/UI for new session but keep global videoFiles (other sessions need them)
        if (videoController && state.isPlaying) videoController.pause();
        setVideoController(null);
        state.views = [];
        paneManager.clearAll();
        var stripList = document.getElementById('viewStripList');
        if (stripList) stripList.innerHTML = '';

        // What a `skeleton.json` declares decides which cameras show, so it comes first.
        var declaredSkeleton = (opts && opts.declaredSkeleton) || null;
        if (skeletonFile && !declaredSkeleton) {
            try {
                if (skeletonReadErr) throw skeletonReadErr;
                var loadedSkeleton = parseSkeletonJSON(skeletonText);
                if (loadedSkeleton && loadedSkeleton.nodes.length > 0) declaredSkeleton = loadedSkeleton;
            } catch (skelErr) {
                console.error('[session-folder] Skeleton file parse error:', skelErr);
            }
        }

        var firstSession = null;
        var skeletonFromSlp = null;
        var slpVersionsLoaded = {}; // camName -> version number loaded
        var camerasOnOtherNodes = [];   // their poses are kept, not shown (folder-skeleton.js)
        var camerasRefused = [];        // no way to keep them: not read

        // Launch all SLP/H5 parses — use lazy loading for large H5 files
        showLoading('Parsing annotations (' + matchedCameraDirs.length + ' cameras)...');
        var parseJobs = [];
        var lazyJobs = [];
        var slpFailures = [];   // { camName, file, message } — surfaced, never swallowed
        var videoFailures = []; // { text, kind } — codec diagnosis; surfaced, never swallowed

        // Pass 1 — the ONE data file per camera, as settled above
        // (`resolveDataFiles`: a saved choice, the rule in `planCameraDataFile`,
        // or the user's answer in the chooser). A camera set to "None" loads
        // no annotations.
        var slpChoices = [];
        // camName -> the data file it loads: what the session records as each
        // video's `slpFilename` (the Videos table's source, and the stem File ▸
        // Export SLEAP File By Cam names `<source>_proofread.slp` after).
        var loadedDataFileByCam = {};
        for (var cdi = 0; cdi < matchedCameraDirs.length; cdi++) {
            var camDir = matchedCameraDirs[cdi];
            if (camDir.slps.length === 0) continue;
            var chosenFile = dataFiles && dataFiles.files ? dataFiles.files[camDir.camName] : null;
            if (!chosenFile) {
                console.log('[session-folder] ' + camDir.camName + ': no data file chosen — loading no annotations.');
                continue;
            }
            var chosenVer = chosenFile.name.replace(/\.[^.]+$/, '').match(/_(?:3D_)?v(\d+)$/);
            slpVersionsLoaded[camDir.camName] = chosenVer ? parseInt(chosenVer[1]) : 0;
            if (camDir.slps.length > 1) {
                console.log('[session-folder] ' + camDir.camName + ': ' + camDir.slps.length
                    + ' data files found — loading only "' + chosenFile.name + '" ('
                    + ((dataFiles.how && dataFiles.how[camDir.camName]) || 'auto') + ').');
            }
            slpChoices.push({ camName: camDir.camName, file: chosenFile });
            loadedDataFileByCam[camDir.camName] = chosenFile.name;
        }

        // Pass 2 — route the WHOLE FOLDER one way. Deciding per file let one
        // folder come back part eager and part lazy, and that combination is
        // silently lossy: the eager cameras populate `session.frameGroups`
        // during load, and `ensureLazyFrameData` skips any frame that already
        // has a FrameGroup, so the lazy cameras were never hydrated — on any
        // frame, ever. All the panes appeared and only some carried
        // annotations. Replacing prediction files with LUCID exports is exactly
        // what moves a camera across the fixed 150 MB threshold, which is why
        // it showed up on a reload and not on the original load.
        //
        // Unify toward LAZY, never toward eager: eager is what OOMs the tab on
        // a 100k-frame prediction, so pulling a big file onto that path to match
        // a small sibling would trade a display bug for a crash. A small file on
        // the lazy path just hydrates on scrub. `pose/triangulation.js`'s
        // `ensureLazyFrameData` also handles a partially-hydrated frame now, so
        // a mix that arrives some other way degrades instead of losing views.
        // The folder's TOTAL counts too (`shouldUseLazySlpFolder`): it all becomes one
        // session, and five cameras each under the limit crashed File ▸ Save.
        var anyLazy = shouldUseLazySlpFolder(slpChoices.map(function (c) { return c.file; }));
        for (var sci = 0; sci < slpChoices.length; sci++) {
            var choice = slpChoices[sci];
            if (anyLazy) {
                lazyJobs.push({ camName: choice.camName, file: choice.file });
            } else {
                parseJobs.push({
                    camName: choice.camName,
                    file: choice.file,
                    // Columnar: flat transferred typed arrays, consumed by the
                    // build loop below — not ~1.6M structured-cloned [x, y] arrays.
                    promise: parseSlpH5(choice.file, null, { columnar: true }).then((function (file) {
                        // Identities and categories on detections: only the typed reader has them.
                        return function (r) { return r && r.hasDetectionLabels ? parseSlpViaSleapIO(file) : r; };
                    })(choice.file)).catch((function (job) {
                        return function (e) {
                            // Record instead of discarding: a `null` here used to
                            // `continue` past the camera, leaving that view empty
                            // under a "Loaded N camera(s)" success message.
                            slpFailures.push({
                                camName: job.camName, file: job.file,
                                message: (e && e.message) || String(e),
                                refused: isNewerSlpFormatError(e),
                            });
                            console.error('[session-folder] ' + job.camName
                                + ': failed to parse "' + job.file.name + '":', e);
                            return null;
                        };
                    })({ camName: choice.camName, file: choice.file })),
                });
            }
        }
        if (anyLazy && slpChoices.length > lazyJobs.length) {
            console.log('[session-folder] Mixed file sizes — loading all '
                + lazyJobs.length + ' camera(s) lazily so none are silently skipped.');
        }

        // Progress: up to three labelled steps on the loading overlay —
        // 1. parse (eager) / open (lazy) the annotation files, counted per camera
        //    as each worker's result lands (separate tasks, so each one paints);
        // 2. build the session from the parsed results, per camera;
        // 3. open the videos, per video (absent when videos are deferred).
        var nVideosToLoad = deferVideos ? 0 : matchedCameraDirs.filter(function (d) {
            return d.videos.length > 0;
        }).length;
        var LOAD_STEPS = nVideosToLoad > 0 ? 3 : 2;
        var loadStep = function (step, unit, detail) {
            return { step: step, steps: LOAD_STEPS, unit: unit, detail: detail };
        };
        var nAnnotations = anyLazy ? lazyJobs.length : parseJobs.length;
        var annotationsDone = 0;
        var annotationsLabel = anyLazy ? 'Opening annotation files' : 'Parsing annotations';
        var onAnnotationDone = function () {
            // A camera finishing after the load has already ended (failed or
            // returned) must not bring the loading card back over the result:
            // nothing would ever hide it again (#415).
            if (loadEnded) return;
            annotationsDone++;
            if (!live()) return;
            showLoadingProgress(annotationsLabel, annotationsDone, nAnnotations,
                loadStep(1, 'cameras', anyLazy ? 'Lazy mode' : null));
        };
        if (nAnnotations > 0) {
            showLoadingProgress(annotationsLabel, 0, nAnnotations,
                loadStep(1, 'cameras', anyLazy ? 'Lazy mode' : null));
            for (var pji = 0; pji < parseJobs.length; pji++) {
                parseJobs[pji].promise = parseJobs[pji].promise.then(function (r) {
                    onAnnotationDone();
                    return r;
                });
            }
        }

        // Open lazy files (metadata only — fast). Large `.slp` predictions use the
        // sleap-io.js streaming lazy reader (SioLazyLoader); a folder of SLEAP
        // analysis `.h5` only uses the worker-backed LazyFrameLoader.
        //
        // A MIX of the two (#414) goes through SioLazyLoader as well: each
        // analysis `.h5` is first converted to an in-memory `.slp`
        // (`convertAnalysisH5ToSlp`, one worker per file, no per-instance
        // objects), so one reader serves every camera. Choosing the reader by
        // "are they ALL `.slp`" used to hand the `.slp` files to the `.h5`-only
        // reader, and the whole load failed.
        //
        // Each camera opens on its own: one that cannot be read is reported
        // (`slpFailures`; a file too new to read is `refused`, as on the eager
        // path) and the rest still load. Only when NO camera opens, and not
        // every failure was a refusal, does the load stop.
        if (lazyJobs.length > 0) {
            var lazyAllH5 = lazyJobs.every(function (job) {
                return !/\.slp$/i.test(job.file.name);
            });
            lazyLoader = lazyAllH5 ? new LazyFrameLoader() : new SioLazyLoader();
            owned.lazyLoader = lazyLoader;
            lazyLoader.declareSkeleton(declaredSkeleton);
            var lazyOpened = 0;
            var lazyFirstError = null;
            // Conversions run one at a time: each holds a whole .h5's arrays
            // plus the .slp it writes, and these are the big files.
            var convertQueue = Promise.resolve();
            var lazyOpens = lazyJobs.map(function (job) {
                var source;
                if (!lazyAllH5 && !/\.slp$/i.test(job.file.name)) {
                    source = convertQueue.then(function () {
                        return convertAnalysisH5ToSlp(job.file);
                    }).then(function (converted) {
                        console.log('[session-folder] ' + job.camName + ': read analysis .h5 "'
                            + job.file.name + '" as .slp (' + (converted.size / 1048576).toFixed(1) + ' MB) — mixed-format folder.');
                        return converted;
                    });
                    convertQueue = source.catch(function () { /* the next one still runs */ });
                } else {
                    source = Promise.resolve(job.file);
                }
                return source.then(function (file) {
                    return lazyLoader.open(job.camName, file);
                }).then(function () {
                    lazyOpened++;
                    onAnnotationDone();
                }, function (e) {
                    var refused = isNewerSlpFormatError(e);
                    if (!refused && !lazyFirstError) lazyFirstError = e;
                    slpFailures.push({ camName: job.camName, file: job.file, message: (e && e.message) || String(e), refused: refused });
                    console.error('[session-folder] ' + job.camName + ': failed to open "' + job.file.name + '" (lazy):', e);
                    onAnnotationDone();
                });
            });
            owned.lazyOpening = Promise.allSettled(lazyOpens);
            // A cancel stops waiting for the opens; the rollback closes the loader once they settle.
            await race(Promise.all(lazyOpens));
            if (lazyOpened === 0 && lazyFirstError) {
                // Do NOT fall back to eager parseSlpH5 — a 100+ MB file would OOM
                // the tab (the very thing lazy mode avoids). Surface the error,
                // with the session that was open put back (it was detached above).
                loadEnded = true;   // the other opens may have finished: their progress must not re-show the card
                rollbackFolderLoad(snap, owned);
                lazyLoader = null;
                restorePreviousSession();
                hideLoading();
                return ended(false, 'Failed to load annotations (lazy): ' + (lazyFirstError.message || lazyFirstError), 'error',
                    false, { slpFailures: slpFailures });
            }
            if (!lazyAllH5 && lazyLoader.labelsByCam.size === 0) lazyLoader = null;
            if (lazyLoader && lazyLoader.settleCameraSkeletons) camerasRefused = lazyLoader.settleCameraSkeletons();
        }

        // A worker parse cannot be stopped: a cancel stops waiting for it, and its result is dropped.
        var parseResults = await race(Promise.all(parseJobs.map(function (j) { return j.promise; })));
        // Building runs on the main thread (~0.25 s per 36k-frame camera on an
        // 8-camera fight recording), so report + yield between cameras on the pacer's clock.
        var buildPacer = createProgressPacer();
        if (parseJobs.length > 0) {
            showLoadingProgress('Building session', 0, parseJobs.length, loadStep(2, 'cameras'));
            await yieldToPaint();
            checkpoint();
        } else {
            showLoading('Building session data...');
        }

        // The skeleton this session shows, and what each camera does about it
        // (`loading/folder-skeleton.js`, the same rule `SioLazyLoader` applies).
        // (DOM-free, import-export/slp-session-build.js, shared with the command-line LUCID).
        var folderFits = folderCameraFits(parseJobs.map(function (job, j) {
            return { camName: job.camName, slpData: parseResults[j] };
        }), declaredSkeleton);
        skeletonFromSlp = folderFits.skeleton;
        var cameraFits = folderFits.fits;

        // ONE session track list for the whole folder, built before any camera's
        // instances: the union of every shown camera's own track names, cameras
        // in sorted name order (`loading/track-union.js` — the same rule both
        // lazy loaders apply, so a folder gives the same `session.tracks` on
        // either path). Each camera's own indices are mapped into it below.
        var trackUnion = unionTrackNames(parseJobs.map(function (job, j) {
            return { camName: job.camName, names: (parseResults[j] && parseResults[j].tracks) || [] };
        }).filter(function (entry, j) { return !!parseResults[j] && !cameraFits[j].onOtherNodes; }));

        for (var pri = 0; pri < parseJobs.length; pri++) {
            if (pri > 0 && buildPacer.due()) {
                showLoadingProgress('Building session', pri, parseJobs.length, loadStep(2, 'cameras'));
                await buildPacer.yield();
                checkpoint();
            }
            var slpData = parseResults[pri];
            if (!slpData) continue;
            var camName = parseJobs[pri].camName;

            if (!state.session) {
                var skeleton = new Skeleton('skeleton', [], []);
                var tracks = trackUnion.names;
                var sessionName = folderName || ('Session ' + (state.sessions.length + 1));
                state.session = new Session(cameras.length > 0 ? cameras : [], skeleton, tracks, sessionName);
                firstSession = state.session;
                if (state.sessions.indexOf(state.session) < 0) {
                    state.sessions.push(state.session);
                    state.activeSessionIdx = state.sessions.length - 1;
                }
            }

            // Its file's video record and suggestions, kept for the save
            // (DOM-free, import-export/slp-session-build.js, shared with the
            // command-line LUCID).
            var ownVideo = noteCameraSlpFile(state.session, camName, slpData);

            var cameraFit = cameraFits[pri];
            if (cameraFit.onOtherNodes) {
                // Not shown, and a save keeps them. This read has what the fast one
                // leaves out (a tracking score, `complete`, `from_predicted`).
                try {
                    keepCameraOnOtherNodes(state.session, await parseSlpForImport(parseJobs[pri].file, null, { poseDetail: true }), camName);
                    camerasOnOtherNodes.push(camName);
                } catch (keepErr) {
                    slpFailures.push({ camName: camName, file: parseJobs[pri].file, message: (keepErr && keepErr.message) || String(keepErr) });
                    console.error('[session-folder] ' + camName + ': failed to read "' + parseJobs[pri].file.name + '":', keepErr);
                }
                continue;
            }
            if (cameraFit.empty) continue;
            if (cameraFit.reorderMap) readCameraPosesByName(slpData, cameraFit.reorderMap);

            var trackRemap = trackUnion.remapByCam.get(camName) || new Int32Array(0);

            // Its instances into the session's FrameGroups, with its poses on other
            // videos or skeletons kept for the save (slp-session-build.js).
            addCameraSlpDataToSession(state.session, camName, slpData, trackRemap, ownVideo);
        }

        // Integrate lazy loader metadata into session. The folder is routed as ONE
        // unit (above), so a lazy load has no eager cameras and no session yet.
        if (lazyLoader) {
            if (!state.session) {
                var lazySkel = lazyLoader.skeleton || { name: 'skeleton', nodes: [], edges: [] };
                var lazySkeleton = new Skeleton(lazySkel.name || 'skeleton', lazySkel.nodes || [], lazySkel.edges || []);
                // The union of every camera's own tracks, each camera's store
                // already re-indexed into it — the same list whichever camera's
                // file finished opening first (`_unifyTracks` in both loaders).
                var lazyTracks = lazyLoader.trackNames.length > 0 ? lazyLoader.trackNames : ['track_0'];
                var sessionName = folderName || ('Session ' + (state.sessions.length + 1));
                state.session = new Session(cameras.length > 0 ? cameras : [], lazySkeleton, lazyTracks, sessionName);
                firstSession = state.session;
                skeletonFromSlp = lazySkel;
                if (state.sessions.indexOf(state.session) < 0) {
                    state.sessions.push(state.session);
                    state.activeSessionIdx = state.sessions.length - 1;
                }
            }
            state.session.lazyLoader = lazyLoader;
            if (lazyLoader.trackOccupancy.size > 0) {
                state.session.trackOccupancy = lazyLoader.trackOccupancy;
            }
            if (lazyLoader.nFrames > state.totalFrames) {
                state.totalFrames = lazyLoader.nFrames;
            }
        }

        // The calibration file is used, but a camera .slp whose own calibration
        // disagrees (a re-based file written before a save that never landed) is said.
        var calibSourcesNote = cameras.length > 0 && calibFile && lazyLoader && lazyLoader.calibration
            ? folderCalibrationNote(calibFile.name, cameras, lazyLoader.calibrationFile || 'the cameras\' .slp files', lazyLoader.calibration) : '';

        // Recover embedded calibration (#134 / eric/fix-save): a LUCID project
        // .slp carries its calibration inside sessions_json, but this loader
        // otherwise reads calibration ONLY from a separate calibration.toml — so
        // reopening a saved project with no .toml fell back to placeholder
        // identity cameras (calibration silently lost). When no .toml cameras
        // were parsed, build real Camera objects from the lazy loader's captured
        // embedded calibration BEFORE the video loop, so it finds them and does
        // not synthesize placeholders.
        if (cameras.length === 0 && lazyLoader && lazyLoader.calibration && state.session) {
            var _embCal = lazyLoader.calibration;
            var _embKeys = Object.keys(_embCal).filter(function (k) { return k !== 'metadata'; });
            for (var _eki = 0; _eki < _embKeys.length; _eki++) {
                var _cd = _embCal[_embKeys[_eki]];
                if (!_cd || typeof _cd !== 'object') continue;
                var _cn = _cd.name || _embKeys[_eki];
                if (state.session.cameras.some(function (c) { return c.name === _cn; })) continue;
                state.session.cameras.push(new Camera(
                    _cn,
                    _cd.matrix || [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
                    _cd.distortions || _cd.dist || [0, 0, 0, 0, 0],
                    _cd.rotation || _cd.rvec || [0, 0, 0],
                    _cd.translation || _cd.tvec || [0, 0, 0],
                    _cd.size || [640, 480]
                ));
            }
            if (_embKeys.length > 0) {
                console.log('[session-folder] Recovered embedded calibration for', _embKeys.length, 'camera(s) from project .slp');
            }
        }

        // Load videos for each camera directory.
        //
        // The decoders are opened IN PARALLEL: every camera's `decoder.init` is
        // started here, up front, and the loop below awaits its own camera's
        // promise in place of calling `init` itself. Everything the loop does
        // with the result (videoFiles / views / decoderPool / cameras /
        // totalFrames / fps) still happens strictly in camera order, so the
        // resulting state is identical to the old one-at-a-time loop. This is the
        // pattern `switchSession` (ui/sessions-panes.js) already uses. Measured
        // on an 8-camera fight recording: 8 sequential inits ~1.7 s.
        // Each promise resolves to `{ decoder }` or `{ error }` — never rejects,
        // so a failed camera cannot become an unhandled rejection while an
        // earlier camera is still being awaited.
        var videosLoaded = 0;
        videoInits = matchedCameraDirs.map(function (cd) {
            if (deferVideos || cd.videos.length === 0) return null;
            var dec = new OnDemandVideoDecoder({ cacheSize: 60, lookahead: 10 });
            var settled = dec.init(cd.videos[0]).then(function () {
                return { decoder: dec };
            }, function (err) {
                return { error: err };
            }).then(function (r) {
                videosLoaded++;
                // A video finishing after the load has ended (a throw sent it
                // to the catch below) must not reopen the card (#415).
                if (live()) {
                    showLoadingProgress('Loading videos', videosLoaded, nVideosToLoad,
                        loadStep(LOAD_STEPS, 'videos'));
                }
                return r;
            });
            // a cancel closes it, once its init settles if it is still opening
            owned.decoders.push({ decoder: dec, settled: settled });
            return settled;
        });
        if (nVideosToLoad > 0) {
            showLoadingProgress('Loading videos', 0, nVideosToLoad, loadStep(LOAD_STEPS, 'videos'));
        }
        for (var vdi = 0; vdi < matchedCameraDirs.length; vdi++) {
            var camDir = matchedCameraDirs[vdi];
            var camName = camDir.camName;

            // The file this camera loaded. With none ("None", or a camera with
            // no data file), the highest `_vN` in the folder, as before. The
            // scan alone used to name a file the chooser had NOT picked (the
            // first one listed when nothing is versioned, e.g. a reprojection
            // file), and By Cam then named its export after that file.
            var slpFilenameForCam = loadedDataFileByCam[camName] || null;
            var highestVersion = 0;
            for (var sfi = 0; !loadedDataFileByCam[camName] && sfi < camDir.slps.length; sfi++) {
                var slpName = camDir.slps[sfi].name;
                if (!slpFilenameForCam) slpFilenameForCam = slpName;
                var slpStem = slpName.replace(/\.[^.]+$/, '');
                var verMatch = slpStem.match(/_(?:3D_)?v(\d+)$/);
                if (verMatch) {
                    var ver = parseInt(verMatch[1]);
                    if (ver > highestVersion) {
                        highestVersion = ver;
                        slpFilenameForCam = slpName;
                    }
                }
            }

            // Load video (first in directory)
            if (camDir.videos.length > 0) {
                var videoFile = camDir.videos[0];

                if (!state.session) {
                    var sessionName = folderName || ('Session ' + (state.sessions.length + 1));
                    state.session = new Session(cameras.length > 0 ? cameras : [], buildRememberedSkeleton() || new Skeleton('skeleton', [], []), ['track_0'], sessionName);
                    if (state.sessions.indexOf(state.session) < 0) {
                        state.sessions.push(state.session);
                        state.activeSessionIdx = state.sessions.length - 1;
                    }
                }

                var sessionIdx = state.sessions.indexOf(state.session);
                // The view, the video's camera and the 2D data (keyed by
                // `camName` in the .slp loop above) all use ONE name, with or
                // without calibration. The uncalibrated branch used to name the
                // view by the video's stem and assign no camera, so the folder's
                // own poses (under `cam1`) never reached a view, two cameras
                // whose videos share a stem (`cam1/video.mp4`, `cam2/video.mp4`)
                // collapsed into one view name, and nothing was saved.
                var assignCam = camName;
                var viewName = camName;

                if (deferVideos) {
                    // Store file ref only — decoder created on session switch
                    state.videoFiles.push({
                        file: videoFile,
                        name: viewName,
                        decoder: null,
                        videoWidth: 0, videoHeight: 0,
                        frameCount: 0,
                        assignedCamera: assignCam,
                        slpFilename: slpFilenameForCam,
                        videoPath: videoFile.webkitRelativePath || videoFile.name,
                        sessionIdx: sessionIdx,
                    });
                    var loadedVfIdx = state.videoFiles.length - 1;
                    if (state.session.videoFileIndices.indexOf(loadedVfIdx) < 0) {
                        state.session.videoFileIndices.push(loadedVfIdx);
                    }
                } else {
                    // Outside the try below: a cancel is not a video failure.
                    var initResult = await race(videoInits[vdi]);
                    checkpoint();
                    try {
                        if (initResult.error) throw initResult.error;
                        var decoder = initResult.decoder;
                        state.decoderPool.push(decoder);
                        var vw = decoder.videoTrack.video.width;
                        var vh = decoder.videoTrack.video.height;

                        state.videoFiles.push({
                            file: videoFile,
                            name: viewName,
                            decoder: decoder,
                            videoWidth: vw, videoHeight: vh,
                            frameCount: decoder.samples.length,
                            assignedCamera: assignCam,
                            slpFilename: slpFilenameForCam,
                            videoPath: videoFile.webkitRelativePath || videoFile.name,
                            sessionIdx: sessionIdx,
                        });
                        var loadedVfIdx = state.videoFiles.length - 1;
                        if (state.session.videoFileIndices.indexOf(loadedVfIdx) < 0) {
                            state.session.videoFileIndices.push(loadedVfIdx);
                        }

                        // Uncalibrated only: never mix a stand-in into a session
                        // that recovered a real calibration (it would join
                        // triangulation at the world origin).
                        if (assignCam && !hasRealCalibration(state.session) &&
                            !state.session.cameras.some(function (c) { return c.name === camName; })) {
                            state.session.cameras.push(makePlaceholderCamera(camName, vw, vh));
                        }

                        state.views.push({
                            name: viewName,
                            decoder: decoder,
                            canvas: null, ctx: null,
                            overlayCanvas: null, overlayCtx: null,
                            videoWidth: vw, videoHeight: vh,
                            wrapper: null,
                        });

                        if (state.totalFrames === 0 || decoder.samples.length > state.totalFrames) {
                            state.totalFrames = decoder.samples.length;
                        }
                        if (state.fps === 0 || state.fps === 30) {
                            state.fps = decoder.videoTrack.duration > 0
                                ? decoder.samples.length / (decoder.videoTrack.duration / decoder.videoTrack.timescale)
                                : 30;
                        }
                    } catch (vidErr) {
                        // Was console-only: a camera whose video the browser
                        // can't play (Safari + hev1-tagged HEVC, AV1 without
                        // hardware decode) loaded its poses with NO video and no
                        // message. Reported in the final status below.
                        console.error('[session-folder] Failed to load video ' + videoFile.name + ':', vidErr);
                        videoFailures.push({ text: videoLoadFailureText(videoFile.name, vidErr),
                            kind: (vidErr && vidErr.codecDiagnosis && vidErr.codecDiagnosis.kind) || null,
                            name: videoFile.name, error: vidErr });
                    }
                }
            }
        }

        // No calibration: a camera directory whose video is deferred, failed to
        // decode, or is missing (a .slp only) still holds poses under its name,
        // so it needs its placeholder camera too — sized by the video when one
        // was decoded above, else the default. Calibrated loads never get here
        // (their cameras all come from the calibration).
        if (state.session && cameras.length === 0 && !hasRealCalibration(state.session)) {
            for (var pci = 0; pci < matchedCameraDirs.length; pci++) {
                var pcDir = matchedCameraDirs[pci];
                if (!pcDir.noCalibration) continue;
                if (state.session.cameras.some(function (c) { return c.name === pcDir.camName; })) continue;
                state.session.cameras.push(makePlaceholderCamera(pcDir.camName));
            }
            // Folder order, whichever loop made each camera: it is the order
            // the cameras (and so the videos) are written and reopened in.
            var pcOrder = matchedCameraDirs.map(function (d) { return d.camName; });
            var pcRank = function (c) { var r = pcOrder.indexOf(c.name); return r < 0 ? pcOrder.length : r; };
            state.session.cameras.sort(function (a, b) { return pcRank(a) - pcRank(b); });
        }

        // Paint the finished video step, naming the tail: what follows (instance
        // prep — ~0.45 s for 865k instances on an 8-camera recording — skeleton, views) is
        // synchronous and would otherwise sit unexplained on a full bar.
        if (nVideosToLoad > 0) {
            showLoadingProgress('Loading videos', videosLoaded, nVideosToLoad,
                loadStep(LOAD_STEPS, 'videos', 'Preparing instances…'));
            await yieldToPaint();
        }

        // The last chance to cancel: from here the load finishes (the steps
        // below change the project skeleton, the 3D view and the timeline,
        // which a rollback does not restore).
        if (cancel) cancel.commit();
        committed = true;

        // Check SLP version consistency across cameras
        var loadedVersions = Object.values(slpVersionsLoaded);
        if (loadedVersions.length > 1) {
            var allSame = loadedVersions.every(function (v) { return v === loadedVersions[0]; });
            if (!allSame) {
                var versionDetails = Object.keys(slpVersionsLoaded).map(function (cam) {
                    return cam + ': v' + slpVersionsLoaded[cam];
                }).join(', ');
                console.warn('[session-folder] Inconsistent SLP versions across cameras:', versionDetails);
                setStatus('Warning: SLP versions differ across cameras (' + versionDetails + ')', 'warning');
            }
        }

        // 4. Apply skeleton from SLP if session has empty skeleton.
        // One skeleton per project: propagate to ALL sessions (shared reference),
        // unless another session already shows other nodes.
        if (state.session && skeletonFromSlp && state.session.skeleton.nodes.length === 0) {
            adoptFolderSkeleton(new Skeleton(
                skeletonFromSlp.name || 'skeleton',
                skeletonFromSlp.nodes || [],
                skeletonFromSlp.edges || []
            ));
        }

        // 5. Move all loaded instances to the unlinked pool.
        // Identity assignment is NOT run automatically — user triggers it
        // through the Assign menu. All instances start as unlinked.
        // Instance type (user/predicted) is preserved on the Instance object.
        if (state.session) {
            showLoading('Preparing instances...');
            var ulCounts = moveInstancesToUnlinked(state.session);
            console.log('[session-folder] Prepared unlinked instances:', ulCounts.user, 'user,', ulCounts.predicted, 'predicted');
        }

        // 5b. The skeleton this folder declares (read above). One skeleton per
        // project, unless another session already shows other nodes.
        if (declaredSkeleton && state.session) {
            adoptFolderSkeleton(declaredSkeleton);
            console.log('[session-folder] Skeleton from ' + (skeletonFile ? skeletonFile.name : 'the parent folder') +
                ': ' + declaredSkeleton.nodes.length + ' nodes, ' + declaredSkeleton.edges.length + ' edges');
        }

        // The folder Save opens in (in memory only; see loading/recording-folder.js).
        if (folderHandle && state.session) state.session._recordingFolder = folderHandle;

        // 5c. The recording's details, before the frame count and fps are set
        // (updateTotalFrames takes campy's frame rate from them).
        if (campyRec && state.session) {
            await adoptCampyRecording(state.session, allFiles, {
                record: campyRec,
                calibFile: hasCalibration ? calibFile : null,
                calibrationNames: hasCalibration ? cameras.map(function (c) { return c.name; }) : null,
            });
        }
        // The arena's floor and walls, when campy saved a cage beside this calibration.
        if (state.session) await adoptCampyCage(state.session, hasCalibration ? scan.calibCage : null);

        // 6. Finalize
        if (state.views.length > 0) {
            paneManager._suppressActiveHighlight = true;
            paneManager.clearAll();
            populateViewStrip();
            populateSessionStrip();
            paneManager.addAllViewsAsGrid();
            paneManager._suppressActiveHighlight = false;
            rebuildVideoController();
            updateTotalFrames();
            fitCanvasesToCells();
        }

        // Set up or update 3D viewport only if real calibration was loaded
        if (state.session && hasCalibration) {
            var vp3dMsg = document.getElementById('viewport3dMessage');
            if (vp3dMsg) vp3dMsg.classList.add('hidden');
            if (viewport3d) {
                viewport3d.cameras = state.session.cameras;
                viewport3d.skeleton = state.session.skeleton;
                viewport3d.addCameraPyramids();
                viewport3d.setFrame([]);
                viewport3d.fitToScene();
            } else {
                setup3DViewport();
            }
            // Mark cameras without video as red in 3D viewer
            if (viewport3d) {
                var noVideoCams = [];
                var viewNames = state.views.map(function (v) { return v.name; });
                for (var nvi = 0; nvi < state.session.cameras.length; nvi++) {
                    if (viewNames.indexOf(state.session.cameras[nvi].name) < 0) {
                        noVideoCams.push(state.session.cameras[nvi].name);
                    }
                }
                viewport3d.setMissingVideoCameras(noVideoCams);
            }
        }

        // Set up interaction manager for pose editing
        if (state.session && !interactionManager) {
            setupInteraction();
        }
        if (interactionManager && state.views.length > 0) {
            interactionManager.detach();
            interactionManager.attach(state.views);
        }

        // Set up timeline
        if (state.session && !timeline) {
            setupTimeline();
        } else if (timeline) {
            timeline.setData(state.session);
            timeline.setTotalFrames(state.totalFrames);
            fitTimelineToData();
        }

        // Triangulation is NOT run automatically — user triggers it
        updateInfoPanel();
        updateFpsDisplay();

        hideLoading();

        loadEnded = true;

        // Save this session's UI state for switching
        if (state.session) {
            // The data files the user decided (now, or saved earlier) — what a
            // project saved from here carries as `metadata.lucid.dataFileChoices`.
            if (dataFiles && dataFiles.chosen && Object.keys(dataFiles.chosen).length > 0) {
                state.session.dataFileChoices = Object.assign({}, dataFiles.chosen);
            }
            state.session.totalFrames = state.totalFrames;
            state.session.fps = state.fps;
            state.session._views = state.views;
            state.session._videoController = videoController;
            // Store env file references for "Set Env" loading
            if (Object.keys(envFilesByCam).length > 0) {
                state.session._envFiles = envFilesByCam;
                console.log('[session-folder] Env files cached for Set Env:',
                    Object.keys(envFilesByCam).map(function (c) {
                        return c + ' (' + envFilesByCam[c].length + ')';
                    }).join(', '));
            }
        }

        // The count is of matched DIRECTORIES, which is not the same as
        // "cameras whose annotations loaded" — a camera whose `.slp` the reader
        // choked on contributes a view and no data. Reporting plain success
        // there is what made a lost view look like a mystery rather than a
        // failure, so an unreadable file downgrades this to a warning that
        // names the camera and the file.
        var statusMsg = 'Loaded ' + matchedCameraDirs.length + ' camera(s)';
        if (!calibFile) statusMsg += ' (no calibration — load separately via File > Load Calibration)';
        var statusKind = 'success';
        if (slpFailures.length > 0) {
            statusMsg += slpFailuresStatus(slpFailures);
            statusKind = 'error';
        }
        if (videoFailures.length > 0) {
            // One message per distinct diagnosis (8 cameras with the same codec
            // problem should read as one line, not eight).
            var shown = [], sameAs = 0;
            videoFailures.forEach(function (f) {
                if (f.kind && shown.some(function (x) { return x.kind === f.kind; })) { sameAs++; return; }
                shown.push(f);
            });
            statusMsg += ' — ' + videoFailures.length + ' video(s) could not be played: '
                + shown.map(function (f) { return f.text; }).join(' | ')
                + (sameAs > 0 ? ' (same for the other ' + sameAs + ')' : '');
            statusKind = 'error';
        }
        if (lazyLoader && lazyLoader.hiddenCameras) camerasOnOtherNodes = Array.from(lazyLoader.hiddenCameras).sort();
        var refusedNote = camerasRefusedNote(camerasRefused, state.session && state.session.skeleton);
        if (refusedNote) {
            statusMsg += ' — ' + refusedNote;
            statusKind = 'error';
        }
        var onOtherNodesNote = camerasOnOtherNodesNote(camerasOnOtherNodes, state.session && state.session.skeleton);
        var folderOutsideNote = state.session ? outsideFramesNote(keptOutsideCounts(state.session)) : '';
        if (onOtherNodesNote || folderOutsideNote) {
            statusMsg += ' — ' + (onOtherNodesNote ? onOtherNodesNote + ' ' : '') + folderOutsideNote;
            if (statusKind === 'success') statusKind = 'warning';
        }
        if (calibNote) {
            statusMsg += ' — ' + calibNote;
            if (statusKind === 'success') statusKind = 'warning';
        }
        if (calibSourcesNote) {
            statusMsg += ' — ' + calibSourcesNote;
            if (statusKind === 'success') statusKind = 'warning';
        }
        // Videos played through a hev1 -> hvc1 re-tagged view (hev1-retag.js):
        // one short clause, last, so it never pushes a failure off the line.
        // Counted over the videos that LOADED (a failed one played nothing).
        statusMsg = withHev1RetagNote(statusMsg, (state.session && state.session.videoFileIndices || [])
            .map(function (i) { return state.videoFiles[i]; }));
        var campyStatus = withCampyWarnings(statusMsg, statusKind, state.session && state.session.campyRecording);
        var done = ended(true, campyStatus.message, campyStatus.kind, false,
            { slpFailures: slpFailures, refusedNote: refusedNote || '' });
        noteUnplayableVideos(videoFailures, nVideosToLoad);
        return done;

    } catch (err) {
        loadEnded = true;
        if ((cancel && cancel.cancelled) || isFolderLoadCancelled(err)) {
            // Cancelled: the app goes back to exactly what it was (nothing to
            // undo before the snapshot). Not an error, so no error status.
            if (snap) rollbackFolderLoad(snap, owned);
            hideLoading();
            return ended(false, FOLDER_LOAD_CANCELLED, 'info', true);
        }
        console.error('[session-folder] Error:', err);
        // An error before the last cancel point undoes the load as a cancel does (the whole
        // snapshot: the half-built session, its decoders, views, panes); after it, the steps
        // that ran (skeleton, 3D, timeline) are not undone, so the session stays.
        if (snap && !committed) rollbackFolderLoad(snap, owned);
        // Close the loader unless the new session already holds it (a throw
        // after the session went live must not empty its frames).
        if (lazyLoader && !(state.session && state.session.lazyLoader === lazyLoader)) {
            try { lazyLoader.close(); } catch (e) { /* nothing open */ }
        }
        // Decoders still opening, or opened and never handed to a view, would
        // otherwise run on with nothing to close them.
        (videoInits || []).forEach(function (p) {
            if (!p) return;
            p.then(function (r) {
                if (r && r.decoder && state.decoderPool.indexOf(r.decoder) < 0) {
                    try { r.decoder.close(); } catch (e) { /* closed */ }
                }
            });
        });
        restorePreviousSession();
        hideLoading();
        return ended(false, 'Session folder error: ' + err.message, 'error');
    }
}

// resolveImportTrackIdx moved to ../import-export/import-track-resolve.js (a
// dependency-free module) so it can be unit tested headlessly. Re-exported here
// (and used internally below) so the three import paths keep their import site.
export { resolveImportTrackIdx };
// Re-exported so the import site is unchanged for anything reaching for it
// here, and so `handleLoadSessionFolderPerCamera`'s rule stays discoverable
// from this module. See ./percam-slp-choice.js.
export { chooseCameraSlp };
