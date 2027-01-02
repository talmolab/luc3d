// import-export/slp-import.js — full SLP/H5 project import + 3D points overlay import
// Pass 3c-2 extraction. Holds the three SLP-import workflows:
// - handleLoadSlpFile: load a fresh SLP project (replaces current state)
// - handleAddSlp: additive merge of an SLP into the current session
// - handleLoadPoints3dH5: overlay reprojected 3D points from an H5 file

import { withCompactNote, compactRoundingOf } from './compact-save.js?v=14796ca30dfa';
import { provenanceCageNote } from '../pose/cage-mirrors.js?v=14796ca30dfa';
import { Skeleton, Camera, InstanceGroup, Session, pooledPoints3d, markPoints3dFromFile } from '../pose/pose-data.js?v=14796ca30dfa';
import {
    getInstanceGroupsForFrame, ensureLazyFrameData,
} from '../pose/triangulation.js?v=14796ca30dfa';
import { hasRealCalibration, cameraNamesFromVideos } from '../pose/placeholder-cameras.js?v=14796ca30dfa';
import { imageListOf, imageListNote } from './image-list-video.js?v=14796ca30dfa';
import { parseSlpViaSleapIO, parsePoints3dH5, pickFiles } from './file-io.js?v=14796ca30dfa';
import {
    validateSkeletonCompatibility, mergeTracksIntoSession,
    mergeSlpFramesIntoSession, rebuildInstanceGroupsForFrames, videosClaimedBy, cameraOfClaimedVideos,
    slpVideoByCamera, slpVideoFramesByCamera, camerasAlreadyInSession, camerasPerhapsInSession,
} from './slp-merge.js?v=14796ca30dfa';
import { OnDemandVideoDecoder, EmbeddedVideoDecoder, closeEmbeddedFrames } from '../loading/video.js?v=14796ca30dfa';
import { embeddedVideoForEntry } from '../loading/slp-package-reader.js?v=14796ca30dfa';
import {
    state,
    videoController, interactionManager, viewport3d, timeline, paneManager,
    setVideoController,
} from '../ui/app-state.js?v=14796ca30dfa';
import {
    autoAssignVideosToCameras, forceVideoSelection, forceVideoSelectionWithFolder,
    folderPickerStartFor, showParentDirMatchSummary, createViewForVideoFile, updateTotalFrames,
    updateGridLayout, createVideoPromptCell, fitCanvasesToCells, rebuildVideoController,
    isCalibrationVideoFile, adoptCampyRecording, adoptFrameTiming,
} from '../loading/session-loader.js?v=14796ca30dfa';
import { outOfStepNote } from '../loading/frame-alignment.js?v=14796ca30dfa';
import { setPageProject } from '../ui/page-title.js?v=14796ca30dfa';
import {
    preferNonCalibrationVideos, assignFolderVideos, isFolderPick, isVideoFileName,
    cameraNameScore, bestCameraName,
} from '../loading/video-file-pick.js?v=14796ca30dfa';
import {
    campyVideoFile, orderByCampyCameras, campyRecordingWarnings,
} from '../loading/campy-session.js?v=14796ca30dfa';
import { readBlobArrayBuffer } from '../loading/cold-read-guard.js?v=14796ca30dfa';
import { dropGroupDerivedReprojections } from '../pose/lazy-residency.js?v=14796ca30dfa';
import {
    fileSkeletons, groupsAcrossSkeletonsRefusal, headerVideoOfRecord, keepOtherSkeletonFrames,
    keepOutsideFrames, keptOutsideCounts, noteVideoReaders, outsideFramesNote,
} from './outside-frames.js?v=14796ca30dfa';
import { keepSuggestions } from './kept-suggestions.js?v=14796ca30dfa';
import { storeFromParsedFrames } from '../loading/lazy-store-rows.js?v=14796ca30dfa';
import { stampFrameIdentitiesFromGroups } from './frame-identity-metadata.js?v=14796ca30dfa';
import {
    showLoading, hideLoading, setStatus, clearDirty, markDirty, ensureNo3dImportBlockingLoad, noteProjectOrigin,
} from './save-load.js?v=14796ca30dfa';

// Circular import — these are still defined in app.js for now. They are only
// invoked inside function bodies, never at module-init time, so live-binding
// lookup keeps them functional.
import { drawAllOverlays, setReprojErrorVisible } from '../ui/rendering.js?v=14796ca30dfa';
import { updateInfoPanel, promptImportSkeletonForAllSessions } from '../ui/info-panel.js?v=14796ca30dfa';
import { noteSessionCalibrationDivergence } from '../ui/calibration-notice.js?v=14796ca30dfa';
// Pass 3i-3: setup3DViewport moved to pose/initialization.js.
import { setup3DViewport } from '../pose/initialization.js?v=14796ca30dfa';
// Pass 3e-1: fitTimelineToData moved to ui-wiring.js.
import { fitTimelineToData, updateSeekbar } from '../ui/ui-wiring.js?v=14796ca30dfa';
import { refreshReadoutTotals } from '../ui/frame-readout.js?v=14796ca30dfa';
// Block 1 (Prompt 4): keep timeline._uploadedCameras in sync after SLP
// load so the gutter filters to the cameras that actually have video
// assignments rather than every calibration camera.
import { recomputeUploadedCameras } from '../loading/session-loader.js?v=14796ca30dfa';
// Pass 3h: populateViewStrip / populateSessionStrip moved to sessions-panes.js.
import { populateViewStrip, populateSessionStrip } from '../ui/sessions-panes.js?v=14796ca30dfa';
import { getLoadingProgressModal } from '../ui/loading-progress-modal.js?v=14796ca30dfa';
import { confirmDialog } from '../ui/confirm-dialog.js?v=14796ca30dfa';
import { readPlaneMetadata, resetPlaneState } from './plane-metadata.js?v=14796ca30dfa';
import { slpReadErrorStatus } from '../loading/slp-format-check.js?v=14796ca30dfa';
// Building sessions from a parsed `.slp` (DOM-free, shared with the
// command-line LUCID): import-export/slp-session-build.js.
import {
    parseSlpForImport, reconstructInstanceGroupsFromDicts, reconstructInstanceGroupsFromSession,
    reconstructInstanceGroupsFromSessionLazy, restoreGroupingAndUnlink, buildSessionFromSlpData,
    keepWhatNoSessionShows,
} from './slp-session-build.js?v=14796ca30dfa';
export {
    parseSlpForImport, reconstructInstanceGroupsFromDicts, reconstructInstanceGroupsFromSession,
    reconstructInstanceGroupsFromSessionLazy, restoreGroupingAndUnlink,
};
export { stampFrameIdentitiesFromGroups };

/**
 * Start a frame worker on a `.slp` file. For a file with embedded images, the
 * worker then stays open as long as the project does (add it to
 * `state.frameWorkers`): it reads each frame when it is asked for.
 *
 * @param {File} slpFile
 * @returns {Promise<{worker: Worker, videos: Array}>} `videos`: the file's embedded
 *   videos (`SLPPackageReader.getVideos`), empty when it has none
 */
function openEmbeddedFrames(slpFile) {
    var frameWorker = new Worker(new URL('../loading/frame-worker.js?v=14796ca30dfa', import.meta.url), { type: 'module' });
    return new Promise(function (resolve, reject) {
        var fail = function (message) {
            frameWorker.terminate();
            reject(new Error(message));
        };
        frameWorker.onmessage = function (e) {
            var msg = e.data;
            if (msg.type === 'ready') {
                frameWorker.postMessage({ type: 'loadFile', file: slpFile });
            } else if (msg.type === 'loaded') {
                resolve({ worker: frameWorker, videos: msg.videos || [] });
            } else if (msg.type === 'error') {
                fail(msg.error || 'Frame worker error');
            }
        };
        frameWorker.onerror = function (err) {
            fail('Frame worker failed: ' + (err.message || 'unknown'));
        };
    });
}

/**
 * After a save: read the project's images from the file they were just written to. If that
 * file replaced the one they were read from, the old workers' File no longer reads at all.
 * Either way the project no longer depends on the file it came from. Leaves everything as
 * it was if the saved file does not hold every image.
 *
 * @param {File} slpFile - the saved file
 * @param {Array} plan - what went in it (`import-export/slp-image-save.js`)
 */
export async function readImagesFromSavedFile(slpFile, plan) {
    var opened = await openEmbeddedFrames(slpFile);
    var infos = plan.map(function (entry) {
        return opened.videos.find(function (v) { return v.idx === entry.index; });
    });
    var missing = infos.findIndex(function (info, i) {
        return !info || info.frameCount !== plan[i].decoder.videoInfo.frameCount;
    });
    if (missing >= 0) {
        opened.worker.terminate();
        throw new Error('video' + plan[missing].index + ' does not hold its images');
    }
    plan.forEach(function (entry, i) { entry.decoder.readFrom(opened.worker, infos[i], slpFile); });

    // Anything else: a deleted session's images are gone for good, and any other view
    // still needs the file it reads.
    var saved = new Set(plan.map(function (entry) { return entry.decoder; }));
    var stillUsed = new Set();
    (state.videoFiles || []).forEach(function (vf) {
        if (!(vf.decoder instanceof EmbeddedVideoDecoder) || saved.has(vf.decoder)) return;
        if (vf.sessionIdx === -1) vf.decoder.close();
        else stillUsed.add(vf.decoder._worker);
    });
    state.frameWorkers.forEach(function (worker) { if (!stillUsed.has(worker)) worker.terminate(); });
    state.frameWorkers = [opened.worker].concat(Array.from(stillUsed));
}

/**
 * Whether a `.slp` file holds embedded images. Costs one worker start and a
 * metadata read. A file that cannot be read says no: the real read reports it.
 *
 * @param {File} slpFile
 * @returns {Promise<boolean>}
 */
export async function slpHasEmbeddedImages(slpFile) {
    try {
        var opened = await openEmbeddedFrames(slpFile);
        opened.worker.terminate();
        return opened.videos.length > 0;
    } catch (err) {
        return false;
    }
}

/**
 * The frame to open a session of embedded images on: its first labeled frame with
 * an image, else its first image. A `.slp` holds images of only some frames, so
 * its first labeled frame, or frame 0, can leave every view empty.
 *
 * @param {number[]} frameIndices - the session's labeled frames, sorted
 * @param {EmbeddedVideoDecoder[]} decoders - its videos
 * @returns {number}
 */
function embeddedFrameToOpenOn(frameIndices, decoders) {
    for (var fi = 0; fi < frameIndices.length; fi++) {
        var labeled = frameIndices[fi];
        if (decoders.some(function (d) { return d.hasFrame(labeled); })) return labeled;
    }
    var firsts = decoders.map(function (d) { return d.firstFrame; })
        .filter(function (f) { return f !== null; });
    return firsts.length > 0 ? Math.min.apply(null, firsts) : 0;
}

// `stampFrameIdentitiesFromGroups` moved to ./frame-identity-metadata.js, beside
// the `.slp` form of `frameIdentityMap` that relies on it; re-exported for callers.

/**
 * Open an `.slp` (or analysis `.h5`) as the project, replacing the open one.
 * @param {File} slpFile
 * @param {?FileSystemFileHandle} [fileHandle]  its handle, File ▸ Save's target
 *   from then on; without one Save asks where to write.
 * @returns {Promise<false|undefined>} `false` when the file did not open and the
 *   project is as it was (cancelled, refused as too new or for a group across
 *   skeletons, unreadable), so a caller holding a save handle for this file knows
 *   not to keep it.
 */
export async function handleLoadSlpFile(slpFile, fileHandle) {
    try {
        // Warn + reset if 3D points were imported into a skeleton-only project.
        if (!(await ensureNo3dImportBlockingLoad())) {
            setStatus('Load cancelled', 'warning');
            return false;
        }

        // TODO(slp-load): wire SLP-parse phases through ui/loading-progress-modal.js
        // once the modal API stabilizes (uses the same addTask/updateTask/completeTask
        // contract as switchSession). See ui/loading-progress-modal.js header.
        showLoading('Reading SLP file (' + (slpFile.size / 1024 / 1024).toFixed(1) + ' MB)...');
        console.log('[load-slp] SLP:', slpFile.name);

        // Parse via sleap-io.js streaming reader (raw worker for analysis .h5 /
        // as fallback) — both yield the identical slpData shape.
        var slpData;
        try {
            slpData = await parseSlpForImport(slpFile, function (msg) {
                showLoading(msg);
            });
        } catch (parseErr) {
            console.error('[load-slp] Parse failed:', parseErr);
            hideLoading();
            setStatus(slpReadErrorStatus('SLP parse error', parseErr), 'error');
            return false;
        }

        var acrossSkeletons = groupsAcrossSkeletonsRefusal(slpData, (slpData.sessions || []).length);
        if (acrossSkeletons) {
            hideLoading();
            setStatus(acrossSkeletons, 'error');
            return false;
        }

        // Count instance types from parsed SLP data
        var slpUserCount = 0, slpPredCount = 0;
        for (var _ti = 0; _ti < slpData.frames.length; _ti++) {
            for (var _tj = 0; _tj < slpData.frames[_ti].instances.length; _tj++) {
                if (slpData.frames[_ti].instances[_tj].type === 'predicted') slpPredCount++;
                else slpUserCount++;
            }
        }
        console.log('[load-slp] Parsed OK:', {
            skeleton: slpData.skeleton ? slpData.skeleton.nodes.length + ' nodes' : 'none',
            tracks: slpData.tracks.length,
            frames: slpData.frames.length,
            videos: slpData.videos.length,
            userInstances: slpUserCount,
            predictedInstances: slpPredCount,
        });

        showLoading('Building sessions...');
        await new Promise(function (r) { setTimeout(r, 0); });

        var skelData = slpData.skeleton || { name: 'skeleton', nodes: [], edges: [] };
        var skeleton = new Skeleton(skelData.name, skelData.nodes, skelData.edges);

        var numSlpSessions = (slpData.sessions && slpData.sessions.length > 0) ? slpData.sessions.length : 1;
        console.log('[load-slp] SLP contains', numSlpSessions, 'session(s)');

        // Pre-compute session names for parent directory matching
        var slpAllSessionNames = [];
        for (var sni = 0; sni < numSlpSessions; sni++) {
            var snName = 'Session ' + (sni + 1);
            if (slpData.sessions && slpData.sessions[sni]) {
                var snMeta = slpData.sessions[sni].metadata;
                if (snMeta && snMeta.lucid && snMeta.lucid.sessionName) snName = snMeta.lucid.sessionName;
                else if (slpData.sessions[sni].name) snName = slpData.sessions[sni].name;
            }
            slpAllSessionNames.push(snName);
        }
        var slpParentFilesMap = null; // Set after user picks parent directory

        // Clear previous state
        if (videoController) {
            if (state.isPlaying) videoController.pause();
            setVideoController(null);
        }
        closeEmbeddedFrames(state);
        state.views = [];
        state.videoFiles = [];
        state.sessions = [];
        // Save writes back to THIS file, never the replaced project's.
        state.slpFileHandle = fileHandle || null;
        noteProjectOrigin(slpFile);
        setPageProject(slpFile.name);
        // Plane state is project-scoped and lives on a module singleton, so
        // it does NOT go away with `state.sessions`. `readPlaneMetadata`
        // only restores into an EMPTY model, so without this the previous
        // project's planes would survive and the new one's be dropped.
        resetPlaneState();
        // Reset decoder pool + cold reserve on new project load. Old decoders
        // point at the previous project's files and must be released to avoid
        // dangling mp4box references / leaked file handles.
        if (Array.isArray(state.decoderPool)) {
            for (var _dpi = 0; _dpi < state.decoderPool.length; _dpi++) {
                var _dp = state.decoderPool[_dpi];
                if (_dp && typeof _dp.close === 'function') {
                    try { _dp.close(); } catch (_e) {}
                }
            }
        }
        state.decoderPool = [];
        if (Array.isArray(state._decoderPoolCold)) {
            for (var _dci = 0; _dci < state._decoderPoolCold.length; _dci++) {
                var _dc = state._decoderPoolCold[_dci];
                if (_dc && _dc._coldTimer) {
                    clearTimeout(_dc._coldTimer);
                    _dc._coldTimer = null;
                }
                if (_dc && typeof _dc.close === 'function') {
                    try { _dc.close(); } catch (_e) {}
                }
            }
        }
        state._decoderPoolCold = [];
        paneManager.clearAll();

        // Reset the singleton progress modal once at the top of the load,
        // then pre-allocate ALL N session-group rows up-front. This drives
        // two user-visible behaviors:
        //   (1) The header reads "Session n of N" with the correct total —
        //       not "Session n of n", which is what we got when groups were
        //       added one-at-a-time inside the loop (groups.size == n at
        //       step n, so the derived total was always n).
        //   (2) Every session in the project is visible on the modal from
        //       the start; pending sessions render with the clock icon, the
        //       current one shows the spinner + indented child rows, and
        //       completed sessions get the check icon. The modal.show()
        //       call inside the loop is idempotent and renders all groups
        //       that have been added.
        var topModal = getLoadingProgressModal({ title: 'Importing project' });
        topModal.reset();
        var slpSessionGroupIds = new Array(numSlpSessions);
        for (var slpGI = 0; slpGI < numSlpSessions; slpGI++) {
            slpSessionGroupIds[slpGI] = topModal.addSessionGroup({
                label: slpAllSessionNames[slpGI] || ('Session ' + (slpGI + 1)),
            });
        }

        var embeddedFrames = null;   // this file's frame worker, once a session needs it
        var embeddedVideosTaken = new Set();   // its videos some session's camera holds
        // Whether the session loaded last — the one left active — has 3D.
        var lastSessionHas3d = false;
        // Video indices some session reads; frames on any other are kept aside below.
        var claimedVideos = new Set();
        var planeConflictSessions = [];   // sessions whose planes are not the project's
        // Who reads each of them, for the poses on another skeleton (kept aside too).
        var videoReaders = new Map();
        // Each session with its cameras' videos, for its suggestions below.
        var openedSessions = [];
        // Picked videos that matched no camera, per session, for the status.
        var unboundVideoWarn = [];
        // Cameras left without images because their video is a list of image files, per session.
        var imageListWarn = [];
        for (var slpSessIdx = 0; slpSessIdx < numSlpSessions; slpSessIdx++) {
        showLoading('Building session ' + (slpSessIdx + 1) + '/' + numSlpSessions + '...');
        await new Promise(function (r) { setTimeout(r, 0); });

        // 1. Build session from the parsed file (cameras, tracks, the
        // metadata.lucid readers, 2D, grouping and 3D) —
        // import-export/slp-session-build.js, shared with the command-line LUCID.
        var built = await buildSessionFromSlpData(slpData, slpSessIdx, skeleton,
            { onProgress: function (msg) { showLoading(msg); }, claimedVideos: claimedVideos, videoReaders: videoReaders });
        var cameras = built.cameras;
        var videoIdxToCameraName = built.videoIdxToCameraName;
        var sessVideoIndices = built.sessVideoIndices;
        var session = built.session;
        lastSessionHas3d = built.sessionHas3d && session.cameras.length >= 2;
        if (built.planeConflict) planeConflictSessions.push(session.name);   // its planes are not the project's
        // What each camera's video is, for Load SLP's same-video check (handleAddSlp).
        session.slpVideoByCamera = slpVideoByCamera(slpData.videos, videoIdxToCameraName);
        session.slpVideoFramesByCamera = slpVideoFramesByCamera(slpData.videos, videoIdxToCameraName);

        console.log('[load-slp] Session', slpSessIdx, 'name:', session.name,
            'skeleton:', session.skeleton.nodes.length, 'nodes,', session.skeleton.edges.length, 'edges');

        state.sessions.push(session);
        state.session = session;
        state.activeSessionIdx = state.sessions.length - 1;
        openedSessions.push({ session: session, cameraByVideo: cameraOfClaimedVideos(videoIdxToCameraName, cameras) });

        console.log('[load-slp] Session', slpSessIdx + 1, ':', session.numFrames, 'frames,',
            cameras.length, 'cameras, tracks:', session.tracks);

        // 2. Video loading — embedded or external
        var hasEmbedded = slpData.videos.some(function (v) { return v.embedded; });

        if (hasEmbedded) {
            // --- Embedded videos: use frame-worker for on-demand extraction ---
            showLoading('Loading embedded video frames...');

            // One worker for the load: every session's images are in this file.
            if (!embeddedFrames) {
                embeddedFrames = await openEmbeddedFrames(slpFile);
                state.frameWorkers.push(embeddedFrames.worker);
            }
            var frameWorker = embeddedFrames.worker;
            var sessEmbeddedDecoders = [];

            console.log('[load-slp] Frame worker loaded, embedded videos:', embeddedFrames.videos.length);

            for (var evi = 0; evi < slpData.videos.length; evi++) {
                // This session's videos, each on the camera its frames went to above.
                if (sessVideoIndices.size > 0 && !sessVideoIndices.has(evi)) continue;
                var evInfo = embeddedVideoForEntry(embeddedFrames.videos, slpData.videos[evi], evi);
                if (!evInfo) continue;
                var evCamName = videoIdxToCameraName[evi]
                    || (cameras.length > 0 ? cameras[evi % cameras.length].name : 'cam_' + evi);
                // A second video on one camera has no place in a saved file.
                if (!state.videoFiles.some(function (vf) { return vf.sessionIdx === slpSessIdx && vf.assignedCamera === evCamName; })) {
                    embeddedVideosTaken.add(evInfo.key);
                }
                var evWidth = evInfo.width || 0;
                var evHeight = evInfo.height || 0;

                // Probe first frame for dimensions if needed
                if (!evWidth || !evHeight) {
                    try {
                        showLoading('Probing dimensions for ' + evInfo.key + '...');
                        var probeResult = await new Promise(function (res) {
                            var handler = function (e2) {
                                if (e2.data.type === 'frame' && e2.data.videoKey === evInfo.key) {
                                    frameWorker.removeEventListener('message', handler);
                                    res(e2.data);
                                }
                            };
                            frameWorker.addEventListener('message', handler);
                            frameWorker.postMessage({ type: 'getFrame', videoKey: evInfo.key, embeddedIdx: 0 });
                        });
                        var probeMime = (probeResult.format === 'jpg' || probeResult.format === 'jpeg')
                            ? 'image/jpeg' : 'image/png';
                        var probeBmp = await createImageBitmap(new Blob([probeResult.pngBytes], { type: probeMime }));
                        evWidth = probeBmp.width;
                        evHeight = probeBmp.height;
                        probeBmp.close();
                    } catch (probeErr) {
                        console.warn('[load-slp] Could not probe frame dimensions:', probeErr);
                        evWidth = evWidth || 640;
                        evHeight = evHeight || 480;
                    }
                }

                var evLabeled = session.frameIndices;
                var decoder = new EmbeddedVideoDecoder({
                    worker: frameWorker,
                    videoInfo: evInfo,
                    sourceFile: slpFile,
                    cacheSize: 60,
                    minFrames: evLabeled.length > 0 ? evLabeled[evLabeled.length - 1] + 1 : 0,
                });
                if (evWidth && evHeight) {
                    decoder.videoTrack.video.width = evWidth;
                    decoder.videoTrack.video.height = evHeight;
                }
                sessEmbeddedDecoders.push(decoder);

                var evSlpVideo = slpData.videos[evi];
                var evVideoPath = evSlpVideo
                    ? (evSlpVideo.sourceFilename || evSlpVideo.filename || null)
                    : null;
                if (evVideoPath === '.') evVideoPath = null;

                state.videoFiles.push({
                    file: null, name: evCamName, decoder: decoder,
                    videoWidth: evWidth, videoHeight: evHeight,
                    frameCount: decoder.samples.length,
                    assignedCamera: evCamName,
                    // slpFilename intentionally null — the loaded
                    // LUCID project SLP is not a per-camera SLP, so
                    // the 2D export modal should fall back to
                    // video/camera name (there's no directory to
                    // scan for real per-camera SLPs in the embedded
                    // case).
                    slpFilename: null,
                    videoPath: evVideoPath || (evCamName + '.mp4'),
                    sessionIdx: slpSessIdx,
                });
            }

            // Views are created after the session loop, for the active session only.
            session.lastFrame = embeddedFrameToOpenOn(session.frameIndices, sessEmbeddedDecoders);
        } else {
            // --- No embedded videos: prompt for session folder ---
            hideLoading();

            // Extract camera names for the folder prompt
            var slpCameraNames = cameras.map(function (c) { return c.name; });
            var refInfo = slpCameraNames.length > 0
                ? 'Cameras: ' + slpCameraNames.join(', ')
                : '(select folder with video files)';
            console.log('[load-slp] Prompting for session folder, cameras:', slpCameraNames);

            // Prompt for session folder — with parent directory option for multi-session
            var videoFiles;
            var currentSessName = session.name || 'Session';
            // Every camera's video is a list of separate images (SLEAP's ImageVideo):
            // the prompt keeps only video files, so no answer could give them their
            // images. The final status says why there are none (image-list-video.js).
            var allImageLists = cameras.length > 0 && cameras.every(function (c) {
                return !!imageListOf(session.fileVideos && session.fileVideos.get(c.name));
            });
            if (allImageLists) {
                videoFiles = null;
            } else if (slpParentFilesMap && slpParentFilesMap.has(currentSessName)) {
                // Already resolved from parent directory pick
                videoFiles = slpParentFilesMap.get(currentSessName);
            } else if (slpParentFilesMap) {
                // Parent dir was picked but this session wasn't matched — prompt individually
                videoFiles = await forceVideoSelectionWithFolder(refInfo, currentSessName, { startIn: folderPickerStartFor(slpFile) });
                if (videoFiles && videoFiles.parentResult) videoFiles = [];
            } else {
                // Offer parent directory option on first prompt
                var slpPromptResult = await forceVideoSelectionWithFolder(
                    refInfo, currentSessName,
                    { allSessionNames: numSlpSessions > 1 ? slpAllSessionNames : null, startIn: folderPickerStartFor(slpFile) }
                );

                if (slpPromptResult && slpPromptResult.parentResult) {
                    slpParentFilesMap = slpPromptResult.parentResult.matched;
                    var slpUnmatched = slpPromptResult.parentResult.unmatched;
                    await showParentDirMatchSummary(slpParentFilesMap, slpUnmatched);
                    videoFiles = slpParentFilesMap.has(currentSessName) ? slpParentFilesMap.get(currentSessName) : [];
                } else {
                    videoFiles = slpPromptResult;
                }
            }

            // Re-engage the blocking loading overlay now that the folder
            // picker is done. Without this, the per-video progress modal
            // shows but the rest of the UI is interactable while videos
            // are still loading. The overlay stays up until the final
            // hideLoading() at the end of handleLoadSlpFile.
            showLoading('Loading session ' + (slpSessIdx + 1) + '/' + numSlpSessions + ' videos...');

            if (videoFiles && videoFiles.length > 0) {
                // Filter to video files only
                var vidExts = ['.mp4', '.avi', '.mov', '.mkv', '.webm'];
                var vidFiles = Array.from(videoFiles).filter(function (f) {
                    var ext = f.name.substring(f.name.lastIndexOf('.')).toLowerCase();
                    if (vidExts.indexOf(ext) < 0) return false;
                    // Exclude per-camera calibration clips that live in
                    // <cam>/calibration_images/ — their names embed the camera
                    // name and would otherwise be matched as a session video.
                    return !isCalibrationVideoFile(f);
                });
                var cameraNames = cameras.map(function (c) { return c.name; });

                // A campy recording folder (session.json,
                // `loading/campy-session.js`): read it BEFORE any video is
                // picked for a camera, and put campy's own video for each
                // camera first. Both picks below take the first of equally
                // good candidates, and a camera folder can hold another
                // video beside campy's 0.mp4: read afterwards, the order the
                // browser listed the folder in decided which one loaded.
                var slpCampy = await adoptCampyRecording(session, videoFiles,
                    { calibrationNames: cameraNames });
                await adoptFrameTiming(session, videoFiles);
                if (slpCampy) {
                    var campyOwnFiles = new Set();
                    slpCampy.cameras.forEach(function (c) {
                        var own = campyVideoFile(slpCampy, c, vidFiles);
                        if (own) campyOwnFiles.add(own);
                    });
                    vidFiles = vidFiles.filter(function (f) { return campyOwnFiles.has(f); })
                        .concat(vidFiles.filter(function (f) { return !campyOwnFiles.has(f); }));
                }

                // The camera a picked video belongs to: parent directory, then
                // exact stem, then the filename the SLP references for that
                // camera. Hoisted out of the post-load assignment loop so the
                // de-prioritization below can group by the SAME answer the
                // assignment will give — matching twice with two different
                // rules is how a video gets dropped for one camera and bound to
                // another.
                var slpMatchCam = function (vFile) {
                    var mStem = vFile.name.replace(/\.[^.]+$/, '');
                    var mRel = vFile.webkitRelativePath || vFile.name;
                    var mParts = mRel.split('/');
                    var mParentDir = mParts.length >= 2 ? mParts[mParts.length - 2] : null;

                    if (mParentDir && cameraNames.indexOf(mParentDir) >= 0) return mParentDir;
                    if (cameraNames.indexOf(mStem) >= 0) return mStem;
                    var mBest = null;
                    var mBestScore = 0;
                    for (var cmi in videoIdxToCameraName) {
                        var camN = videoIdxToCameraName[cmi];
                        var vMeta = slpData.videos[cmi];
                        if (!vMeta) continue;
                        var refPath = vMeta.sourceFilename || vMeta.filename || '';
                        if (refPath === '.') continue;
                        var refBase = refPath.replace(/^.*[\/\\]/, '').replace(/\.[^.]+$/, '').toLowerCase();
                        var mScore = cameraNameScore(mStem, refBase);
                        if (mScore > mBestScore) { mBestScore = mScore; mBest = camN; }
                    }
                    return mBest;
                };

                // A picked folder holds more than this session's videos (the
                // side cameras of the same recording), and campy names every
                // camera's video 0.mp4, which the referenced-name rule above
                // would bind to the first camera. So a folder's videos are
                // placed by `assignFolderVideos` instead: one per camera, by
                // folder or a name that tells the cameras apart; any other
                // video is left out before it is decoded. A folder with ONE
                // video keeps the rules above (and the one-camera fallback
                // below): nothing shares its name.
                if (isFolderPick(vidFiles) && vidFiles.length > 1) {
                    var slpRefPathByCam = new Map();
                    for (var srpi in videoIdxToCameraName) {
                        var srpCam = videoIdxToCameraName[srpi];
                        var srpMeta = slpData.videos[srpi];
                        if (!srpCam || !srpMeta || slpRefPathByCam.has(srpCam)) continue;
                        slpRefPathByCam.set(srpCam, srpMeta.sourceFilename || srpMeta.filename || '');
                    }
                    var slpFolder = assignFolderVideos(vidFiles, cameraNames, slpRefPathByCam);
                    if (slpFolder.unused.length) {
                        console.log('[load-slp] folder videos on no camera of this session, not loaded: ' +
                            slpFolder.unused.map(function (f) { return f.webkitRelativePath || f.name; }).join(', '));
                    }
                    // Recorded videos and campy-match's copies are not mixed: say what that left out.
                    if (slpFolder.note) unboundVideoWarn.push({ session: session, text: slpFolder.note });
                    vidFiles = slpFolder.assigned;
                    slpMatchCam = function (vFile) { return slpFolder.cameraOf.get(vFile) || null; };
                }

                // A `-calibration` stem loses to a plainly-named video of the
                // SAME camera, but still loads when it is that camera's only
                // candidate (#199). Applied before the decoders open so a
                // superseded clip is never decoded.
                var _slpPref = preferNonCalibrationVideos(vidFiles, slpMatchCam);
                if (_slpPref.dropped.length) {
                    console.log('[load-slp] preferring plainly-named videos over calibration-named ' +
                        _slpPref.dropped.map(function (f) { return '"' + f.name + '"'; }).join(', '));
                    vidFiles = _slpPref.kept;
                }

                // The campy recording read above: its frame rate and details
                // are on the session; a camera whose campy video was picked
                // loads only that video; the views follow campy's camera order.
                if (slpCampy) {
                    var campyOwnByCam = new Map();
                    slpCampy.cameras.forEach(function (c) {
                        var own = campyVideoFile(slpCampy, c, vidFiles);
                        var ownCam = own && slpMatchCam(own);
                        if (ownCam) campyOwnByCam.set(ownCam, own);
                    });
                    vidFiles = vidFiles.filter(function (f) {
                        var fc = slpMatchCam(f);
                        return !fc || !campyOwnByCam.has(fc) || campyOwnByCam.get(fc) === f;
                    });
                    vidFiles = orderByCampyCameras(slpCampy, vidFiles, function (f) {
                        return { name: slpMatchCam(f) || '' };
                    });
                }

                var slpModal = getLoadingProgressModal({ title: 'Importing project' });
                slpModal.show();

                // Build a transient per-video wrapper list. The helper
                // attaches decoder/videoWidth/videoHeight/frameCount in
                // place; we then move them onto state.videoFiles AFTER
                // the parallel load (cross-cutting work runs outside the
                // parallel block).
                var slpVfList = vidFiles.map(function (vFile) {
                    return { file: vFile };
                });
                // Reuse the session group that was pre-allocated at the top of
                // the load (so the header's "of N" total is the real session
                // count, and pending sessions are already visible).
                var slpSessionGroupId = slpSessionGroupIds[slpSessIdx];
                slpModal.setCurrentSession(slpSessionGroupId);

                try {
                    await _loadSessionVideosParallel({
                        sessionIdx: slpSessIdx,
                        session: { videoFiles: slpVfList },
                        state: state,
                        modal: slpModal,
                        groupId: slpSessionGroupId,
                        decoderFactory: null,
                    });
                    slpModal.completeSession(slpSessionGroupId);
                } catch (sessVideoErr) {
                    console.error('[load-slp] session ' + slpSessIdx + ' video load failed:', sessVideoErr);
                    slpModal.failSession(slpSessionGroupId, sessVideoErr);
                    // Skip-and-continue: remove the half-built session
                    // pushed earlier in this iteration so state.sessions
                    // only contains successfully-loaded sessions.
                    var failedIdx = state.sessions.indexOf(session);
                    if (failedIdx >= 0) {
                        state.sessions.splice(failedIdx, 1);
                        if (state.sessions.length > 0) {
                            state.activeSessionIdx = state.sessions.length - 1;
                            state.session = state.sessions[state.activeSessionIdx];
                        } else {
                            state.activeSessionIdx = 0;
                            state.session = null;
                        }
                    }
                    continue;
                }

                // Cross-cutting work — camera matching + state.videoFiles
                // push. Skips entries whose decoder load failed (vf.decoder
                // is still null/undefined for those).
                for (var mvi = 0; mvi < slpVfList.length; mvi++) {
                    var slpEntry = slpVfList[mvi];
                    if (!slpEntry || !slpEntry.decoder) continue;
                    var vFile = slpEntry.file;
                    var stem = vFile.name.replace(/\.[^.]+$/, '');

                    // Match to camera by parent directory name or filename —
                    // the same answer the de-prioritization above grouped by.
                    var assignedCam = slpMatchCam(vFile);

                    state.videoFiles.push({
                        file: vFile, name: stem, decoder: slpEntry.decoder,
                        videoWidth: slpEntry.videoWidth,
                        videoHeight: slpEntry.videoHeight,
                        frameCount: slpEntry.frameCount,
                        assignedCamera: assignedCam,
                        // slpFilename resolved below after scanning
                        // the picked directory for per-camera SLPs.
                        slpFilename: null,
                        videoPath: vFile.webkitRelativePath || vFile.name,
                        sessionIdx: slpSessIdx,
                    });
                }

                // Scan the picked directory for per-camera .slp files
                // (sibling to each camera's video), picking the
                // highest-version one per camera. This drives the 2D
                // export modal's default filename (modal reads
                // vf.slpFilename and increments the _vNN suffix) so
                // LUCID-project-loaded sessions match the behavior of
                // session-folder-loaded sessions.
                var camSlpMap = {};
                for (var dfi = 0; dfi < videoFiles.length; dfi++) {
                    var df = videoFiles[dfi];
                    if (!df || !df.name) continue;
                    if (!/\.slp$/i.test(df.name)) continue;
                    var drel = df.webkitRelativePath || df.name;
                    var dparts = drel.split('/');
                    var dparent = dparts.length >= 2 ? dparts[dparts.length - 2] : null;
                    if (!dparent || cameraNames.indexOf(dparent) < 0) continue;
                    if (!camSlpMap[dparent]) camSlpMap[dparent] = [];
                    camSlpMap[dparent].push(df.name);
                }
                function _highestVersionSlp(names) {
                    var best = null, bestVer = -1;
                    for (var ni = 0; ni < names.length; ni++) {
                        var nm = names[ni];
                        var nstem = nm.replace(/\.[^.]+$/, '');
                        var vm = nstem.match(/_(?:3D_)?v(\d+)$/);
                        var ver = vm ? parseInt(vm[1]) : 0;
                        if (ver > bestVer) { bestVer = ver; best = nm; }
                        else if (best === null) { best = nm; }
                    }
                    return best;
                }
                for (var ufi = 0; ufi < state.videoFiles.length; ufi++) {
                    var uvf = state.videoFiles[ufi];
                    if (uvf.sessionIdx !== slpSessIdx) continue;
                    var ucam = uvf.assignedCamera;
                    if (!ucam) continue;
                    var names = camSlpMap[ucam];
                    if (names && names.length > 0) {
                        uvf.slpFilename = _highestVersionSlp(names);
                    }
                }

                autoAssignVideosToCameras();

                // One camera and one picked video that no rule above matched:
                // the video is that camera's whatever it is called (a renamed
                // copy or export of the file the SLP references). Runs after
                // every name rule, so it only decides what they left open.
                var sessVfs = state.videoFiles.filter(function (o) { return o.sessionIdx === slpSessIdx; });
                if (cameras.length === 1 && vidFiles.length === 1 && sessVfs.length === 1
                        && !sessVfs[0].assignedCamera) {
                    sessVfs[0].assignedCamera = cameras[0].name;
                    console.log('[load-slp] video "' + sessVfs[0].file.name + '" matches no camera by name; ' +
                        'bound to the session\'s only camera "' + cameras[0].name + '"');
                }
                // Any other picked video that matched no camera gets no view.
                // Say so on the final status, with the cameras left without one.
                var unboundNames = sessVfs.filter(function (o) { return !o.assignedCamera; })
                    .map(function (o) { return o.file.name; });
                if (unboundNames.length) {
                    var camsNoVideo = cameraNames.filter(function (cn) {
                        return !sessVfs.some(function (o) { return o.assignedCamera === cn; });
                    });
                    var unboundText = (unboundNames.length > 1 ? 'videos ' : 'video ') +
                        unboundNames.join(', ') + ' matched no camera, not loaded' +
                        (camsNoVideo.length ? '; no video for ' + camsNoVideo.join(', ') : '');
                    console.warn('[load-slp] ' + unboundText);
                    unboundVideoWarn.push({ session: session, text: unboundText });
                }

                // Don't create views yet — wait until after session loop
                // so we only create views for the active session
            }
        }

        // Track which video file indices belong to this session
        session.videoFileIndices = [];
        for (var svfi = 0; svfi < state.videoFiles.length; svfi++) {
            if (state.videoFiles[svfi].sessionIdx === slpSessIdx) {
                session.videoFileIndices.push(svfi);
            }
        }
        // Cameras still without a video whose video is a list of image files: say why.
        var listNote = imageListNote(session.fileVideos, cameras.map(function (c) { return c.name; })
            .filter(function (cn) {
                return !session.videoFileIndices.some(function (k) {
                    var vfk = state.videoFiles[k];
                    return (vfk.assignedCamera || vfk.name) === cn;
                });
            }));
        if (listNote) imageListWarn.push({ session: session, text: listNote });

        } // end session loop

        // Set active session to the first one
        if (state.sessions.length > 0) {
            state.activeSessionIdx = 0;
            state.session = state.sessions[0];
            // Poses on a video no session names, or on a skeleton their session
            // does not show, and the suggestions: kept for the save
            // (slp-session-build.js). A session whose videos failed to load is gone.
            keepWhatNoSessionShows(state.sessions, slpData, claimedVideos, videoReaders,
                openedSessions.filter(function (o) { return state.sessions.indexOf(o.session) >= 0; }));
        }

        // Create views for the active session only
        showLoading('Creating views...');
        for (var vi2 = 0; vi2 < state.videoFiles.length; vi2++) {
            var vf3 = state.videoFiles[vi2];
            if (vf3.sessionIdx !== state.activeSessionIdx) continue;
            if (vf3.assignedCamera) {
                var hasView = state.views.some(function (v) { return v.name === vf3.assignedCamera; });
                if (!hasView) createViewForVideoFile(vf3);
            }
        }

        updateTotalFrames();
        if (state.views.length > 0) {
            populateViewStrip();
            populateSessionStrip();
            paneManager.addAllViewsAsGrid();
            rebuildVideoController();
            fitCanvasesToCells();
        }

        // Seek to first labeled frame
        if (videoController && state.views.length > 0 && state.session) {
            var firstFrame = 0;
            var sortedFrames = state.session.frameIndices;
            if (hasEmbedded) firstFrame = state.session.lastFrame;
            else if (sortedFrames.length > 0) firstFrame = sortedFrames[0];
            state.currentFrame = firstFrame;
            await videoController.seekToFrame(firstFrame);
        }

        // 3. Set up 3D viewport — only for a real calibration. Placeholder
        // cameras (a SLEAP file, or a project saved with no calibration) all
        // sit at the origin; Load Calibration sets the viewport up later.
        if (state.session && hasRealCalibration(state.session)) {
            if (viewport3d) {
                viewport3d.cameras = state.session.cameras;
                viewport3d.skeleton = state.session.skeleton;
                viewport3d.addCameraPyramids();
                viewport3d.setFrame(getInstanceGroupsForFrame(state.currentFrame));
                viewport3d.fitToScene();
            } else {
                setup3DViewport();
            }
        }

        // 4. Restore triangulation results for the active session
        // (nothing is derived yet — the first draw fills the frame on screen —
        // so whether the active session has 3D, not the map's size, says so)
        state.triangulationResults = (state.session && state.session.triangulationResults) || new Map();
        if (state.triangulationResults.size > 0 || lastSessionHas3d) {
            setReprojErrorVisible(true);
        }

        // 5. Draw overlays and update UI

        // Visibility checkboxes are persisted via localStorage
        // (restoreVisSettings, ~line 5240). If the user previously
        // turned off `visPredicted`, predicted instances loaded
        // from this SLP would silently fail to render even though
        // they appear in the info panel. Force the toggle on
        // whenever loaded data contains predicted instances.
        if (slpPredCount > 0) {
            var visPredEl = document.getElementById('visPredicted');
            if (visPredEl && !visPredEl.checked) {
                visPredEl.checked = true;
            }
        }

        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        // Block 1: refresh the uploaded-camera marker for every
        // session that was loaded so its timeline correctly filters
        // out calibration-only cameras. The video assignments are
        // already settled by this point (handleLoadSlpFile binds
        // each session's video files before this).
        for (var ssIdx = 0; ssIdx < state.sessions.length; ssIdx++) {
            recomputeUploadedCameras(state.sessions[ssIdx], state);
        }
        if (timeline) {
            timeline.setData(state.session);
            // Grow the container to fit every track row — otherwise
            // the collapse-priority layout in _computeLayout hides
            // all tracks (showTracks=false) when the natural track
            // block exceeds the default container height. Without
            // this the timeline looks "empty" after an SLP load.
            fitTimelineToData();
        }

        if (interactionManager && state.views.length > 0) {
            interactionManager.detach();
            interactionManager.attach(state.views);
        }

        clearDirty();
        // Images no session holds would not be in a save, so this file can't be the save target.
        state.embeddedImagesLeftOut = embeddedFrames ? embeddedFrames.videos.filter(function (v) {
            return v.frameCount > 0 && !embeddedVideosTaken.has(v.key);
        }).length : 0;

        hideLoading();
        var statusParts = [state.sessions.length + ' session(s)', (state.session ? state.session.skeleton : skeleton).nodes.length + ' nodes'];
        if (state.session) statusParts.push(state.session.numFrames.toLocaleString('en-US') + ' labeled frames');
        if (state.views.length > 0) statusParts.push(state.views.length + ' views');
        // A campy recording's warnings (status, cameras), per session.
        var loadWarn = [];
        state.sessions.forEach(function (cs) {
            campyRecordingWarnings(cs.campyRecording).forEach(function (w) {
                loadWarn.push(state.sessions.length > 1 ? cs.name + ': ' + w : w);
            });
        });
        var outsideNote = outsideFramesNote(keptOutsideCounts(state.sessions));
        if (outsideNote) loadWarn.push(outsideNote);
        // Cameras whose video is a list of separate images, which LUC3D does not show.
        imageListWarn.forEach(function (u) {
            if (state.sessions.indexOf(u.session) < 0) return;
            loadWarn.push(state.sessions.length > 1 ? u.session.name + ': ' + u.text : u.text);
        });
        // Views whose frame numbers do not match (the open session's: the others' videos are not decoded).
        var stepNote = outOfStepNote(state.session && state.session.outOfStep);
        if (stepNote) loadWarn.push(state.sessions.length > 1 ? state.session.name + ': ' + stepNote : stepNote);
        // A campy cage the file carries that no longer fits its cameras (pose/cage-mirrors.js).
        state.sessions.forEach(function (cs) {
            var cageNote = provenanceCageNote(cs, state.sessions.length > 1);
            if (cageNote) loadWarn.push(cageNote);
        });
        if (planeConflictSessions.length) {
            loadWarn.push('the planes of ' + planeConflictSessions.join(', ') + ' are not this project\'s, so they are not open and a save replaces them');
        }
        // Videos that matched no camera (a session whose load failed is gone).
        unboundVideoWarn.forEach(function (u) {
            if (state.sessions.indexOf(u.session) < 0) return;
            loadWarn.push(state.sessions.length > 1 ? u.session.name + ': ' + u.text : u.text);
        });
        // A compact copy (import-export/compact-save.js) says it holds rounded values.
        var loadedStatus = withCompactNote('SLP loaded (' + statusParts.join(', ') + ')'
            + (loadWarn.length ? ' — ' + loadWarn.join('; ') : ''), loadWarn.length ? 'warning' : 'success',
            state.sessions.find(function (cs) { return compactRoundingOf(cs.fileProvenance); }) || null);
        setStatus(loadedStatus.message, loadedStatus.kind);

        // One skeleton per project: a multi-session .slp otherwise carries a
        // per-session skeleton each. Prompt for a single unifying skeleton file,
        // and only once that is answered check whether the sessions' embedded
        // calibrations agree — a `.slp` carries one per session, so merging two
        // separately-calibrated recordings lands here too. See
        // `ui/calibration-notice.js`.
        if (state.sessions.length > 1) {
            promptImportSkeletonForAllSessions(function () {
                noteSessionCalibrationDivergence(state.sessions);
            });
        }
        return true;   // opened: a failure above has set its own status
    } catch (err) {
        console.error('[load-slp] FATAL:', err);
        hideLoading();
        setStatus('SLP load error: ' + err.message, 'error');
        // A load that fails part way has already replaced the open project with part of
        // this one: Save must not write that over the file.
        if (fileHandle && state.slpFileHandle === fileHandle) state.slpFileHandle = null;
        return false;   // not opened: the menus must not make it the save target
    }
}

// ============================================
// Add SLP (Additive Merge)
// ============================================

/**
 * Load SLP on a file whose camera matches one in the session by its video's file
 * name only (`camerasPerhapsInSession`): the same video, or another camera's
 * with the same name? Resolves true to add it as another camera, false to treat
 * it as the video already there (nothing added again).
 * @param {Array<{camera: string, have: string, incoming: string}>} list
 * @returns {Promise<boolean>}
 */
function confirmSameNamedVideo(list) {
    return confirmDialog({
        title: 'The same video?',
        intro: 'This file\'s video has the same name as one already in this session, so it may be that video again or ' +
            'another camera\'s (campy names every video 0.mp4):',
        items: list.map(function (x) {
            return 'camera ' + x.camera + ': ' + x.incoming + (x.have && x.have !== x.incoming ? ' (here: ' + x.have + ')' : '');
        }),
        tip: 'Cancel if it is the same video: nothing is added twice.',
        okLabel: 'Add as another camera',
        className: 'same-video-modal',
        idPrefix: 'sameVideo',
    });
}

export async function handleAddSlp() {
    try {
        // A lazy project's poses live in its columnar store: everything else that
        // holds a frame may drop it, and a save writes only the store and the user's
        // edits. So the file's poses go in the store too (loading/lazy-store-rows.js),
        // or nowhere: a merge that does not reach the file must not be claimed.
        var lazyLoader = state.session ? state.session.lazyLoader : null;
        var lazyRefusal = !lazyLoader ? null
            : typeof lazyLoader.prepareAddedRows !== 'function'
                ? 'its poses are read from analysis .h5 files, which have no room for added ones, so a save would lose them'
                : lazyLoader.addedRowsRefusal();
        if (lazyRefusal) {
            setStatus('Nothing added: ' + lazyRefusal + '.', 'error');
            return;
        }

        // TODO(slp-load): wire SLP-parse + per-cam decoder phases through
        // ui/loading-progress-modal.js (out of current scope — see plan).
        setStatus('Pick SLP file to add...', 'warning');
        var slpFiles = await pickFiles({ accept: '.slp,.h5' });
        if (slpFiles.length === 0) {
            setStatus('No file selected', 'warning');
            return;
        }
        var slpFile = slpFiles[0];

        showLoading('Reading SLP file (' + (slpFile.size / 1024 / 1024).toFixed(1) + ' MB)...');
        console.log('[add-slp] SLP:', slpFile.name);

        var slpData;
        try {
            var onParseProgress = function (msg) { showLoading(msg); };
            // Columns for a lazy project: no frame objects, and every field a row holds.
            slpData = lazyLoader && /\.slp$/i.test(slpFile.name)
                ? await parseSlpViaSleapIO(slpFile, onParseProgress, { lazy: true })
                : await parseSlpForImport(slpFile, onParseProgress);
        } catch (parseErr) {
            console.error('[add-slp] Parse failed:', parseErr);
            hideLoading();
            setStatus(slpReadErrorStatus('SLP parse error', parseErr), 'error');
            return;
        }

        var addSlpUserCount = 0, addSlpPredCount = 0;
        for (var _ai = 0; _ai < slpData.frames.length; _ai++) {
            for (var _aj = 0; _aj < slpData.frames[_ai].instances.length; _aj++) {
                if (slpData.frames[_ai].instances[_aj].type === 'predicted') addSlpPredCount++;
                else addSlpUserCount++;
            }
        }
        console.log('[add-slp] Parsed OK:', {
            skeleton: slpData.skeleton ? slpData.skeleton.nodes.length + ' nodes' : 'none',
            tracks: slpData.tracks.length,
            frames: slpData.frames.length,
            videos: slpData.videos.length,
            userInstances: addSlpUserCount,
            predictedInstances: addSlpPredCount,
        });

        showLoading('Merging into session...');
        await new Promise(function (r) { setTimeout(r, 0); });

        // Build incoming skeleton, cameras, tracks
        var skelData = slpData.skeleton || { name: 'skeleton', nodes: [], edges: [] };
        var skeleton = new Skeleton(skelData.name, skelData.nodes, skelData.edges);

        var cameras = [];
        var addVideoNote = '';   // what assignFolderVideos left out, for the final status
        var videoIdxToCameraName = {};
        if (slpData.sessions && slpData.sessions.length > 0) {
            var sessData = slpData.sessions[0];
            var calib = sessData.calibration || {};
            var camMap = sessData.camcorder_to_video_idx_map || {};
            // Don't sort — preserve insertion order from the saved JSON
            var camKeys = Object.keys(calib).filter(function (k) { return k !== 'metadata'; });
            for (var ck = 0; ck < camKeys.length; ck++) {
                var cd = calib[camKeys[ck]];
                if (!cd || typeof cd !== 'object') continue;
                cameras.push(new Camera(
                    cd.name || camKeys[ck],
                    cd.matrix || [[1,0,0],[0,1,0],[0,0,1]],
                    cd.distortions || cd.dist || [0,0,0,0,0],
                    cd.rotation || cd.rvec || [0,0,0],
                    cd.translation || cd.tvec || [0,0,0],
                    cd.size || [640,480]
                ));
            }
            for (var cmk in camMap) {
                var vidIdx = camMap[cmk];
                // Keys may be camera names or numeric indices
                var matchedCam = null;
                for (var mci = 0; mci < cameras.length; mci++) {
                    if (cameras[mci].name === cmk) {
                        matchedCam = cameras[mci];
                        break;
                    }
                }
                if (!matchedCam) {
                    var cmkIdx = parseInt(cmk);
                    if (!isNaN(cmkIdx) && cmkIdx >= 0 && cmkIdx < cameras.length) {
                        matchedCam = cameras[cmkIdx];
                    }
                }
                if (matchedCam) {
                    videoIdxToCameraName[vidIdx] = matchedCam.name;
                }
            }
        }

        // Fallback: use video filenames as camera names
        if (cameras.length === 0) {
            var dNames = cameraNamesFromVideos(slpData.videos.length > 0 ? slpData.videos : [null]);
            for (var dvi = 0; dvi < dNames.length; dvi++) {
                cameras.push(new Camera(dNames[dvi], [[1,0,0],[0,1,0],[0,0,1]],
                    [0,0,0,0,0], [0,0,0], [0,0,0], [640,480]));
                videoIdxToCameraName[dvi] = dNames[dvi];
            }
        }

        // The same video again (Load SLP once more on a one-video file whose video
        // a camera of this session already has, under any name, e.g. to attach the
        // video after continuing without one): never add its camera a second time —
        // the copy made a one-camera session a two-camera one. If that camera has no
        // video yet, only ask for it (below); its detections are already here.
        // A file with several cameras is added as before, same-named cameras as
        // `<name>_2` copies.
        var incomingVideos = cameras.length === 1 ? slpVideoByCamera(slpData.videos, videoIdxToCameraName) : {};
        var incomingFrames = slpVideoFramesByCamera(slpData.videos, videoIdxToCameraName);
        var alreadyIn = camerasAlreadyInSession(state.session, incomingVideos, incomingFrames);   // the session's names
        // A camera whose video matches only by its file name (a saved project keeps a video as picked, often just
        // its name; campy names every video 0.mp4) may be the same video or another camera's: ask, never guess.
        var perhaps = alreadyIn.length ? [] : camerasPerhapsInSession(state.session, incomingVideos, incomingFrames);
        if (perhaps.length) {
            hideLoading();
            var addAnyway = await confirmSameNamedVideo(perhaps.map(function (c) {
                return { camera: c, have: (state.session.slpVideoByCamera || {})[c] || '', incoming: incomingVideos[cameras[0].name] };
            }));
            if (!addAnyway) alreadyIn = alreadyIn.concat(perhaps);
            showLoading('Merging into session...');
        }
        var hasViewFor = function (camName) {
            return state.views.some(function (v) { return (v.cameraName || v.name) === camName; });
        };
        var attachOnly = alreadyIn.length > 0;
        if (attachOnly && (alreadyIn.length < cameras.length || alreadyIn.some(hasViewFor))) {
            console.log('[add-slp] already in this session, not added again:', alreadyIn);
            hideLoading();
            setStatus('Already in this session: ' + alreadyIn.join(', ') + '. Nothing was added; to open ' +
                slpFile.name + ' on its own, use File ▸ New Project first', 'warning');
            return;
        }
        if (attachOnly) {
            console.log('[add-slp] already in this session, asking only for the video of:', alreadyIn);
            // The video goes to the session's camera, which the file may call something else.
            cameras[0].name = alreadyIn[0];
            for (var aik in videoIdxToCameraName) videoIdxToCameraName[aik] = alreadyIn[0];
        }

        var mergedFrames = 0;
        if (!attachOnly) {
            // A store row with no track has none: a lazy add does not invent a first one.
            var tracks = slpData.tracks.length > 0 || lazyLoader ? slpData.tracks : ['track_0'];
            var maxTrack = lazyLoader ? -1 : 0;
            for (var fri = 0; fri < slpData.frames.length; fri++) {
                var fd = slpData.frames[fri];
                for (var ii = 0; ii < fd.instances.length; ii++) {
                    if (fd.instances[ii].trackIdx != null && fd.instances[ii].trackIdx > maxTrack) maxTrack = fd.instances[ii].trackIdx;
                }
            }
            while (tracks.length <= maxTrack) tracks.push('track_' + tracks.length);

            // Validate skeleton compatibility (set-based, allows reordering)
            var skelResult = validateSkeletonCompatibility(state.session.skeleton, skeleton);
            console.log('[add-slp] Skeleton validation:', skelResult);
            if (skelResult.error) {
                hideLoading();
                setStatus('Skeleton mismatch: ' + skelResult.error, 'error');
                return;
            }
            var nodeReorderMap = skelResult.reorderMap;

            // Auto-rename duplicate camera names. A lazy store can back a name the
            // session no longer lists (a renamed camera), and its rows must stay apart.
            var cameraNameTaken = function (name) {
                return state.session.cameras.some(function (c) { return c.name === name; })
                    || !!(lazyLoader && lazyLoader.labelsByCam.has(name));
            };
            for (var aci = 0; aci < cameras.length; aci++) {
                var addCamName = cameras[aci].name;
                if (cameraNameTaken(addCamName)) {
                    var suffix = 2;
                    while (cameraNameTaken(addCamName + '_' + suffix)) {
                        suffix++;
                    }
                    var newName = addCamName + '_' + suffix;
                    console.log('[add-slp] Camera "' + addCamName + '" already exists, renaming to "' + newName + '"');
                    cameras[aci].name = newName;
                    for (var vk in videoIdxToCameraName) {
                        if (videoIdxToCameraName[vk] === addCamName) {
                            videoIdxToCameraName[vk] = newName;
                        }
                    }
                }
            }

            // Lazy: find the room before anything changes. If this fails (out of memory)
            // the project is as it was.
            var addSource = null, addPrepared = null, addCameraVideos = null;
            if (lazyLoader) {
                addSource = slpData.store || storeFromParsedFrames(slpData);
                var addClaimed = videosClaimedBy(videoIdxToCameraName, cameras.length);
                var cameraOfAddedVideo = function (v) {
                    if (!addClaimed.has(v)) return null;
                    return videoIdxToCameraName[v] || (cameras[v] ? cameras[v].name : null);
                };
                var addedVideoRecord = function (v, rawId) {
                    return headerVideoOfRecord(window.SleapIO, slpData.videos[v], rawId);
                };
                addPrepared = lazyLoader.prepareAddedRows(addSource, {
                    cameraNames: cameras.map(function (c) { return c.name; }),
                    cameraOfVideo: cameraOfAddedVideo,
                    videoRecord: addedVideoRecord,
                });
                addCameraVideos = new Map(cameras.map(function (c) { return [c.name, null]; }));
                for (var acv = 0; acv < slpData.videos.length; acv++) {
                    var acvCam = cameraOfAddedVideo(acv);
                    if (acvCam && !addCameraVideos.get(acvCam)) addCameraVideos.set(acvCam, addedVideoRecord(acv, acv));
                }
            }

            // Merge tracks
            var trackRemap = mergeTracksIntoSession(state.session, tracks);

            // Add cameras to session
            for (var aci2 = 0; aci2 < cameras.length; aci2++) {
                state.session.cameras.push(cameras[aci2]);
            }
            state.session.slpVideoByCamera = Object.assign(state.session.slpVideoByCamera || {},
                slpVideoByCamera(slpData.videos, videoIdxToCameraName));
            state.session.slpVideoFramesByCamera = Object.assign(state.session.slpVideoFramesByCamera || {},
                slpVideoFramesByCamera(slpData.videos, videoIdxToCameraName));

            // mergedFrames: declared above (0 when nothing is added)
            if (addPrepared) {
                // Into the store, ungrouped like any row no group names. Rebuilding this
                // frame's groups by track, as below, would drop the ones it has and their 3D.
                var addTrackMap = new Int32Array(tracks.length);
                for (var atm = 0; atm < tracks.length; atm++) addTrackMap[atm] = trackRemap.get(atm);
                mergedFrames = lazyLoader.commitAddedRows(addPrepared, {
                    sessionTracks: state.session.tracks,
                    trackMap: addTrackMap,
                    sessionSkeleton: state.session.skeleton,
                    skeletonRules: (addSource.skeletons || []).map(function (sk, k) {
                        var fit = k === 0 ? skelResult : validateSkeletonCompatibility(state.session.skeleton, { nodes: sk.nodeNames });
                        return fit.error ? null : { order: fit.reorderMap };
                    }),
                    cameraVideos: addCameraVideos,
                }).frames;
                // Its columns are copied: they need not sit in memory through the video prompt.
                addPrepared = addSource = slpData.store = null;
                // Frames already in memory take the new cameras' rows.
                var residentFrames = Array.from(state.session.frameGroups.keys());
                for (var rfi = 0; rfi < residentFrames.length; rfi++) await ensureLazyFrameData(residentFrames[rfi]);
                await ensureLazyFrameData(state.currentFrame);
            } else {
                // Merge frames (with node reorder map if needed)
                var affectedFrames = mergeSlpFramesIntoSession(state.session, slpData, videoIdxToCameraName, cameras, trackRemap, nodeReorderMap);
                // Its poses on a video no camera has, or on another skeleton: not shown,
                // kept for the save.
                var addClaimed = videosClaimedBy(videoIdxToCameraName, cameras.length);
                keepOutsideFrames(state.session, slpData, addClaimed, nodeReorderMap);
                var addEntry = fileSkeletons(slpData)[0];
                var addReaders = new Map();
                noteVideoReaders(addReaders, state.session, addEntry, addClaimed, videoIdxToCameraName, cameras);
                keepOtherSkeletonFrames(slpData, addReaders, state.session, addEntry);

                // Rebuild instance groups for affected frames
                rebuildInstanceGroupsForFrames(state.session, affectedFrames);
                mergedFrames = affectedFrames.length;
            }
            keepSuggestions(slpData, [{ session: state.session, cameraByVideo: cameraOfClaimedVideos(videoIdxToCameraName, cameras) }]);
            markDirty();

            console.log('[add-slp] Merged ' + cameras.length + ' camera(s), ' + mergedFrames + ' frames affected');
        }

        // Create video views or prompt cells for new cameras
        var hasEmbedded = slpData.videos.some(function (v) { return v.embedded; });

        if (hasEmbedded) {
            showLoading('Loading embedded video frames...');

            var addedFrames = await openEmbeddedFrames(slpFile);
            state.frameWorkers.push(addedFrames.worker);
            var frameWorker = addedFrames.worker;
            var addCamerasMapped = Object.keys(videoIdxToCameraName).length > 0;

            for (var mevi = 0; mevi < slpData.videos.length; mevi++) {
                // Each on the camera its frames were merged onto (`mergeSlpFramesIntoSession`).
                // With a session's camera map, that session's videos only: an
                // added file brings its first session's cameras.
                if (addCamerasMapped && !videoIdxToCameraName[mevi]) continue;
                var mevInfo = embeddedVideoForEntry(addedFrames.videos, slpData.videos[mevi], mevi);
                if (!mevInfo) continue;
                var mevCamName = videoIdxToCameraName[mevi]
                    || (cameras.length > 0 ? cameras[mevi % cameras.length].name : 'cam_' + mevi);
                var mevWidth = mevInfo.width || 0;
                var mevHeight = mevInfo.height || 0;

                if (!mevWidth || !mevHeight) {
                    try {
                        showLoading('Probing frame dimensions...');
                        var mProbeResult = await new Promise(function (res) {
                            var handler = function (e2) {
                                if (e2.data.type === 'frame' && e2.data.videoKey === mevInfo.key) {
                                    frameWorker.removeEventListener('message', handler);
                                    res(e2.data);
                                }
                            };
                            frameWorker.addEventListener('message', handler);
                            frameWorker.postMessage({ type: 'getFrame', videoKey: mevInfo.key, embeddedIdx: 0 });
                        });
                        var mProbeMime = (mProbeResult.format === 'jpg' || mProbeResult.format === 'jpeg')
                            ? 'image/jpeg' : 'image/png';
                        var mProbeBmp = await createImageBitmap(new Blob([mProbeResult.pngBytes], { type: mProbeMime }));
                        mevWidth = mProbeBmp.width;
                        mevHeight = mProbeBmp.height;
                        mProbeBmp.close();
                    } catch (mProbeErr) {
                        console.warn('[add-slp] Could not probe frame dimensions:', mProbeErr);
                        mevWidth = mevWidth || 640;
                        mevHeight = mevHeight || 480;
                    }
                }

                var mLabeled = state.session.frameIndices;
                var mDecoder = new EmbeddedVideoDecoder({
                    worker: frameWorker,
                    videoInfo: mevInfo,
                    sourceFile: slpFile,
                    cacheSize: 60,
                    minFrames: mLabeled.length > 0 ? mLabeled[mLabeled.length - 1] + 1 : 0,
                });
                if (mevWidth && mevHeight) {
                    mDecoder.videoTrack.video.width = mevWidth;
                    mDecoder.videoTrack.video.height = mevHeight;
                }

                var mevSlpVideo = slpData.videos[mevi];
                var mevVideoPath = mevSlpVideo
                    ? (mevSlpVideo.sourceFilename || mevSlpVideo.filename || null)
                    : null;
                if (mevVideoPath === '.') mevVideoPath = null;

                var mVideoEntry = {
                    file: null, name: mevCamName, decoder: mDecoder,
                    videoWidth: mevWidth, videoHeight: mevHeight,
                    frameCount: mDecoder.samples.length,
                    assignedCamera: mevCamName,
                    videoPath: mevVideoPath || (mevCamName + '.mp4'),
                };
                state.videoFiles.push(mVideoEntry);
                createViewForVideoFile(mVideoEntry);
            }

            populateViewStrip();
            populateSessionStrip();
            updateTotalFrames();
            rebuildVideoController();
            requestAnimationFrame(function () { fitCanvasesToCells(); });

            if (videoController) {
                await videoController.seekToFrame(state.currentFrame);
            }
        } else {
            // --- No embedded videos: prompt for video files ---
            hideLoading();

            // Extract video basenames from SLP metadata
            var addSlpVideoRefs = slpData.videos.map(function (v) {
                var fn = v.sourceFilename || v.filename || '';
                if (fn === '.') return '';
                return fn.replace(/^.*[\/\\]/, '');
            });
            var addRefInfo = addSlpVideoRefs.filter(function (r) { return r; }).join(', ');
            console.log('[add-slp] SLP references videos:', addSlpVideoRefs);

            // Ask for the video files; [] = the user continued without video.
            // Each camera's video can sit in its own camera folder, so a whole
            // recording folder is offered too.
            var addVideoFiles = await forceVideoSelection(addRefInfo,
                { title: 'SLP loaded — now select the video file(s)', folder: true });

            // A picked folder holds more than this file's videos (the side
            // cameras of the same recording, campy's manifests), and campy
            // names every camera's video 0.mp4: only a video placed on one of
            // the file's cameras by its folder or name loads, and nothing is
            // bound by elimination (`assignFolderVideos`).
            // A folder with ONE video keeps the name rules below.
            var addFolderCam = null;
            var addRefPathByCam = new Map();
            if (isFolderPick(addVideoFiles)) {
                addVideoFiles = addVideoFiles.filter(function (f) { return isVideoFileName(f.name); });
            }
            if (isFolderPick(addVideoFiles) && addVideoFiles.length > 1) {
                for (var arp = 0; arp < slpData.videos.length; arp++) {
                    var arpCam = videoIdxToCameraName[arp];
                    var arpMeta = slpData.videos[arp];
                    if (!arpCam || !arpMeta || addRefPathByCam.has(arpCam)) continue;
                    addRefPathByCam.set(arpCam, arpMeta.sourceFilename || arpMeta.filename || '');
                }
                var addFolder = assignFolderVideos(addVideoFiles,
                    cameras.map(function (c) { return c.name; }), addRefPathByCam);
                if (addFolder.unused.length) {
                    console.log('[add-slp] folder videos on no camera of this file, not loaded: ' +
                        addFolder.unused.map(function (f) { return f.webkitRelativePath || f.name; }).join(', '));
                }
                addFolderCam = addFolder.cameraOf;
                addVideoNote = addFolder.note;
                addVideoFiles = addFolder.assigned;
            }

            if (addVideoFiles.length > 0) {
                for (var amvi = 0; amvi < addVideoFiles.length; amvi++) {
                    var amvFile = addVideoFiles[amvi];
                    var amvStem = amvFile.name.replace(/\.[^.]+$/, '');
                    showLoading('Loading ' + amvFile.name + ' (' + (amvi + 1) + '/' + addVideoFiles.length + ')...');
                    try {
                        var amvDec = new OnDemandVideoDecoder({ cacheSize: 60, lookahead: 10 });
                        await amvDec.init(amvFile);

                        // Match to SLP video reference by filename (a folder
                        // pick's videos are already placed, above)
                        var amvCam = addFolderCam ? addFolderCam.get(amvFile) : null;
                        var amvMatchedVideoPath = null;
                        if (amvCam) {
                            var amvRefPath = addRefPathByCam.get(amvCam);
                            if (amvRefPath && amvRefPath !== '.') amvMatchedVideoPath = amvRefPath;
                        }
                        var amvStemLower = amvStem.toLowerCase();
                        // The referenced video this one is named most like
                        // (`backL-1.mp4` is backL-1's, not back-1's).
                        var aBest = -1;
                        var aBestScore = 0;
                        for (var arvi = 0; !amvCam && arvi < addSlpVideoRefs.length; arvi++) {
                            if (!addSlpVideoRefs[arvi]) continue;
                            var aRefStem = addSlpVideoRefs[arvi].replace(/\.[^.]+$/, '').toLowerCase();
                            var aScore = Math.max(cameraNameScore(amvStemLower, aRefStem), cameraNameScore(aRefStem, amvStemLower));
                            if (aScore > aBestScore) { aBestScore = aScore; aBest = arvi; }
                        }
                        if (aBest >= 0) {
                            if (videoIdxToCameraName[aBest]) amvCam = videoIdxToCameraName[aBest];
                            var amvMeta = slpData.videos[aBest];
                            if (amvMeta) {
                                var amvOrigPath = amvMeta.sourceFilename || amvMeta.filename || null;
                                if (amvOrigPath && amvOrigPath !== '.') amvMatchedVideoPath = amvOrigPath;
                            }
                        }
                        // Fallback: match by camera name (exact)
                        if (!amvCam) {
                            for (var aci3 = 0; aci3 < cameras.length; aci3++) {
                                if (cameras[aci3].name.toLowerCase() === amvStemLower) {
                                    amvCam = cameras[aci3].name;
                                    break;
                                }
                            }
                        }
                        // Fallback: the free camera the video's name names best,
                        // else one whose name holds the video's
                        if (!amvCam) {
                            var aFree = cameras.map(function (c) { return c.name; }).filter(function (n) {
                                return !state.videoFiles.some(function (o) { return o.assignedCamera === n; });
                            });
                            amvCam = bestCameraName(amvStemLower, aFree)
                                || aFree.find(function (n) { return n.toLowerCase().indexOf(amvStemLower) >= 0; }) || null;
                            if (amvCam) console.log('[add-slp] Substring-matched video "' + amvStem + '" to camera "' + amvCam + '"');
                        }
                        // Fallback: assign to first newly-added camera that has no video yet
                        if (!amvCam) {
                            for (var aci5 = 0; aci5 < cameras.length; aci5++) {
                                var aci5Used = state.videoFiles.some(function (o) { return o.assignedCamera === cameras[aci5].name; });
                                if (!aci5Used) {
                                    amvCam = cameras[aci5].name;
                                    console.log('[add-slp] Index-fallback assigned video "' + amvStem + '" to camera "' + amvCam + '"');
                                    break;
                                }
                            }
                        }

                        var amvEntry = {
                            file: amvFile, name: amvStem, decoder: amvDec,
                            videoWidth: amvDec.videoTrack.video.width,
                            videoHeight: amvDec.videoTrack.video.height,
                            frameCount: amvDec.samples.length,
                            assignedCamera: amvCam,
                            videoPath: amvMatchedVideoPath || amvFile.webkitRelativePath || amvFile.name,
                        };
                        state.videoFiles.push(amvEntry);
                        if (amvCam) createViewForVideoFile(amvEntry);
                    } catch (amvErr) {
                        console.error('[add-slp] Failed to load ' + amvFile.name + ':', amvErr);
                    }
                }
                populateViewStrip();
                populateSessionStrip();
                updateTotalFrames();
                rebuildVideoController();
                requestAnimationFrame(function () { fitCanvasesToCells(); });
                if (videoController) {
                    await videoController.seekToFrame(state.currentFrame);
                }
            } else {
                // No videos selected — show per-cell prompts
                console.log('[add-slp] Creating ' + cameras.length + ' prompt cells');
                for (var mpci = 0; mpci < cameras.length; mpci++) {
                    var mpCamName = cameras[mpci].name;
                    var mpVideoMeta = slpData.videos[mpci];
                    var mpRefFilename = mpVideoMeta ? (mpVideoMeta.sourceFilename || mpVideoMeta.filename || null) : null;
                    if (mpRefFilename === '.') mpRefFilename = null;
                    createVideoPromptCell(mpCamName, mpRefFilename);
                }
                updateGridLayout();
                requestAnimationFrame(function () { fitCanvasesToCells(); });
            }
        }

        // Dock empty message is hidden by addVideoPanel when user drags videos in

        // A file can reach past the project's last labeled frame, and a lazy frame needs
        // to be in range to hydrate. updateTotalFrames above goes by the decoders alone.
        if (lazyLoader && lazyLoader.nFrames > state.totalFrames) {
            state.totalFrames = lazyLoader.nFrames;
            refreshReadoutTotals();
            if (timeline) timeline.setTotalFrames(state.totalFrames);
        }

        // Validate currentFrame is still valid (any frame is, on a lazy project: its
        // resident frames are just a window)
        if (!lazyLoader && !state.session.frameGroups.has(state.currentFrame)) {
            var firstAvail = 0;
            for (var [fk] of state.session.frameGroups) {
                firstAvail = fk;
                break;
            }
            state.currentFrame = firstAvail;
        }

        // Update 3D viewport
        if (viewport3d) {
            viewport3d.cameras = state.session.cameras;
            viewport3d.skeleton = state.session.skeleton;
            viewport3d.addCameraPyramids();
            viewport3d.setFrame(getInstanceGroupsForFrame(state.currentFrame));
            viewport3d.fitToScene();
        }

        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        if (timeline) timeline.setData(state.session);

        hideLoading();
        var dockPanelCount = paneManager.api ? paneManager.api.panels.length : 0;
        console.log('[add-slp] Done. Dock panels: ' + dockPanelCount + ', Views: ' + state.views.length);
        if (attachOnly) {
            var attached = alreadyIn.filter(hasViewFor);
            var attachWarn = !attached.length || !!addVideoNote;
            setStatus('Already in this session: ' + alreadyIn.join(', ') + ' (its detections were not added again)' +
                (attached.length ? '; attached its video' : '; no video attached') +
                (addVideoNote ? ' — ' + addVideoNote : ''), attachWarn ? 'warning' : 'success');
        } else {
            var addOutsideNote = outsideFramesNote(lazyLoader ? lazyLoader.outsideFrameCounts() : keptOutsideCounts(state.session));
            if (addVideoNote) addOutsideNote = addOutsideNote ? addOutsideNote + '; ' + addVideoNote : addVideoNote;
            setStatus('Added SLP: ' + cameras.length + ' camera(s), ' + mergedFrames.toLocaleString('en-US') + ' frames merged'
                + (lazyLoader && mergedFrames > 0 ? ', not grouped yet (Track All groups them)' : '') + '. Panels: ' + dockPanelCount
                + (addOutsideNote ? ' — ' + addOutsideNote : ''), addOutsideNote ? 'warning' : 'success');
        }
    } catch (err) {
        console.error('[add-slp] FATAL:', err);
        hideLoading();
        setStatus('Add SLP error: ' + err.message, 'error');
    }
}

// ============================================
// Points3d H5 Import
// ============================================

export async function handleLoadPoints3dH5() {
    try {
        // A full session is NOT required — only a loaded skeleton. This lets a
        // user load a skeleton (Skeleton tab) and then overlay imported 3D
        // points in the 3D viewer without any video/calibration.
        var skel = state.session && state.session.skeleton;
        if (!skel || !skel.nodes || skel.nodes.length === 0) {
            setStatus('Load a skeleton first before loading 3D points', 'error');
            return;
        }

        setStatus('Picking 3D points file...', 'warning');
        var files = await pickFiles({ accept: '.h5,.hdf5' });
        if (files.length === 0) {
            setStatus('No file selected', 'warning');
            return;
        }

        showLoading('Reading 3D points file...');
        // Not files[0].arrayBuffer(): a cloud file still downloading reads back with zeroed pages (cold-read-guard.js)
        var arrayBuffer = await readBlobArrayBuffer(files[0]);

        showLoading('Parsing 3D points...');
        var ptsData = await parsePoints3dH5(arrayBuffer);

        // Verify skeleton compatibility
        var sessionNodes = state.session.skeleton.nodes;
        if (ptsData.nodeNames.length > 0 && ptsData.nodeNames.length !== sessionNodes.length) {
            console.warn('Node count mismatch: H5 has ' + ptsData.nodeNames.length + ' nodes, session has ' + sessionNodes.length);
        }

        // Ensure enough tracks
        while (state.session.tracks.length < ptsData.trackNames.length) {
            state.session.tracks.push(ptsData.trackNames[state.session.tracks.length] || ('track_' + state.session.tracks.length));
        }

        // Populate InstanceGroups with 3D data
        var framesUpdated = 0;
        var maxFrameIdx = -1;
        // The file's full duration spans every entry in frame_indices (even
        // frames whose keypoints are all-NaN and therefore carry no group).
        if (ptsData.frameIndices) {
            for (var fIdxRaw of ptsData.frameIndices) {
                var fIdxNum = Number(fIdxRaw);
                if (fIdxNum > maxFrameIdx) maxFrameIdx = fIdxNum;
            }
        }
        for (var [frameIdx, trackMap] of ptsData.points3d) {
            // Ensure instanceGroups entry exists for this frame
            if (!state.session.instanceGroups.has(frameIdx)) {
                state.session.instanceGroups.set(frameIdx, []);
            }
            var frameGroupsList = state.session.instanceGroups.get(frameIdx);

            for (var [trackIdx, pts3d] of trackMap) {
                // Find or create InstanceGroup for this track (identity)
                var existingGroup = null;
                for (var egi = 0; egi < frameGroupsList.length; egi++) {
                    if (frameGroupsList[egi].identityId === trackIdx) {
                        existingGroup = frameGroupsList[egi];
                        break;
                    }
                }
                if (existingGroup) {
                    // Assign 3D points to existing group
                    existingGroup.points3d = pooledPoints3d(pts3d);
                    markPoints3dFromFile(existingGroup.points3d);
                    // its reprojections were of the 3D just replaced
                    dropGroupDerivedReprojections(existingGroup, frameIdx, state.triangulationResults);
                    existingGroup.markClean();
                } else {
                    // Create a new InstanceGroup with just 3D data
                    var newGroup = new InstanceGroup(Date.now() + frameIdx * 100 + trackIdx, trackIdx); // identityId = trackIdx
                    newGroup.points3d = pooledPoints3d(pts3d);
                    markPoints3dFromFile(newGroup.points3d);
                    newGroup.markClean();
                    frameGroupsList.push(newGroup);
                }
            }
            if (frameIdx > maxFrameIdx) maxFrameIdx = frameIdx;
            framesUpdated++;
        }

        // Refresh 3D viewport. Force-create it if needed — a skeleton-only
        // project has no calibration, so update3DViewport's auto-init (which
        // gates on calibration) would skip it; setup3DViewport only needs a
        // session + skeleton.
        if (!viewport3d) {
            try { setup3DViewport(); } catch (e) { console.warn('[3D] setup for points import failed:', e); }
        }
        if (viewport3d) {
            viewport3d.skeleton = state.session.skeleton;
            viewport3d.setFrame(getInstanceGroupsForFrame(state.currentFrame));
        }

        // If this is a skeleton-only project (no cameras/video), record that we
        // now hold imported 3D info. Loading a real session later must warn the
        // user and fully reset, since it would otherwise silently discard this.
        // There is no video to define a frame count, so adopt the points3d
        // file's full duration (max frame index + 1) as totalFrames; otherwise
        // only frame 0 would be navigable.
        if (!state.session.cameras || state.session.cameras.length === 0) {
            state.has3dImportWithoutSession = true;
            if (maxFrameIdx + 1 > (state.totalFrames || 0)) {
                state.totalFrames = maxFrameIdx + 1;
            }
            // No decoders exist, so updateTotalFrames() (which reads decoder
            // sample counts) would reset this to 0 — write the frame-counter
            // DOM directly instead.
            refreshReadoutTotals();
        }

        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        if (timeline) {
            timeline.setData(state.session);
            timeline.setTotalFrames(state.totalFrames);
        }
        updateSeekbar(state.currentFrame);

        hideLoading();
        setStatus('3D points loaded: ' + framesUpdated.toLocaleString('en-US') + ' frames (duration ' +
            state.totalFrames.toLocaleString('en-US') + '), ' + ptsData.trackNames.length + ' tracks', 'success');
    } catch (err) {
        console.error('Failed to load 3D points:', err);
        hideLoading();
        setStatus('3D points error: ' + err.message, 'error');
    }
}

/**
 * Drive a multi-session SLP project import through the LoadingProgressModal's
 * two-level (session-group + child-task) presentation. Sessions load
 * SEQUENTIALLY; within each session, videos load IN PARALLEL.
 *
 * Error policy: skip-and-continue at the session level. If any video in a
 * session fails, that session's group is marked failed and the outer loop
 * advances to the next session. The modal stays open if ANY session errored;
 * otherwise it auto-dismisses after all sessions complete cleanly.
 *
 * opts:
 *   sessions       — array of session descriptors (each with videoFiles or videoFileIndices)
 *   state          — state object (defaults to module's `state`)
 *   decoderFactory — optional (sessionIdx, vfIdx) => decoder. When omitted,
 *                    constructs OnDemandVideoDecoder (production path).
 */
export async function importSlpProjectWithProgress(opts) {
    opts = opts || {};
    var tState = opts.state || state;
    var sessions = opts.sessions || (tState && tState.sessions) || [];
    var decoderFactory = opts.decoderFactory || null;

    var modal = getLoadingProgressModal({ title: 'Importing project' });
    modal.reset();
    var groupIds = sessions.map(function (s, si) {
        return modal.addSessionGroup({ label: (s && s.name) || ('Session ' + (si + 1)) });
    });
    modal.show();

    var anyError = false;
    for (var si = 0; si < sessions.length; si++) {
        modal.setCurrentSession(groupIds[si]);
        try {
            await _loadSessionVideosParallel({
                sessionIdx: si,
                session: sessions[si],
                state: tState,
                modal: modal,
                groupId: groupIds[si],
                decoderFactory: decoderFactory,
            });
            modal.completeSession(groupIds[si]);
        } catch (err) {
            anyError = true;
            modal.failSession(groupIds[si], err);
            // skip-and-continue: do NOT rethrow; advance to next session
            console.error('[importSlpProjectWithProgress] session ' + si + ' failed:', err);
        }
    }
    // If anyError, modal stays open (failSession set group status to error;
    // _maybeAutoDismiss won't dismiss while any group is in error). If all
    // clean, _maybeAutoDismiss is already scheduled by completeSession.
    return { anyError: anyError };
}

/**
 * Load every video in `session` in parallel via Promise.allSettled. Adds a
 * child task row per video; updates/completes/fails the task as the decoder
 * progresses. If ANY video fails, throws so the caller can fail the session
 * group; otherwise resolves cleanly.
 *
 * decoderFactory takes precedence over OnDemandVideoDecoder construction so
 * tests can inject recording decoders.
 */
async function _loadSessionVideosParallel(args) {
    var sessionIdx = args.sessionIdx;
    var session = args.session;
    var aState = args.state;
    var modal = args.modal;
    var groupId = args.groupId;
    var decoderFactory = args.decoderFactory;

    var vfList;
    if (session && Array.isArray(session.videoFiles)) {
        vfList = session.videoFiles;
    } else if (session && session.videoFileIndices && aState && Array.isArray(aState.videoFiles)) {
        vfList = session.videoFileIndices.map(function (idx) { return aState.videoFiles[idx]; });
    } else {
        vfList = [];
    }

    // Add child tasks synchronously up-front so the modal shows all rows.
    var taskIds = vfList.map(function (vf) {
        return modal.addTaskToSession(groupId, {
            label: (vf && vf.file && vf.file.name) || 'camera',
        });
    });

    // Parallel fan-out. CRITICAL: no `await` between map start and decoder
    // method call — Promise.allSettled collects per-video errors so we can
    // surface them after all complete.
    var results = await Promise.allSettled(vfList.map(async function (vf, vi) {
        if (!vf || !vf.file) return;
        var taskId = taskIds[vi];
        var onProgress = function (ev) {
            if (!ev) return;
            if (ev.error) { modal.failTask(taskId, ev.error); return; }
            modal.updateTask(taskId, ev);
        };

        var dec;
        if (decoderFactory) {
            dec = decoderFactory(sessionIdx, vi);
            if (!dec) throw new Error('decoderFactory returned null for session ' + sessionIdx + ' video ' + vi);
            dec._onProgress = onProgress;
            dec.onProgress = onProgress;
            if (typeof dec.switchSource === 'function') {
                await dec.switchSource(vf.file);
            } else if (typeof dec.init === 'function') {
                await dec.init(vf.file);
            }
        } else {
            // Production path uses real decoder.
            dec = new OnDemandVideoDecoder({ cacheSize: 60, lookahead: 10, onProgress: onProgress });
            await dec.init(vf.file);
        }

        vf.decoder = dec;
        if (dec && dec.videoTrack && dec.videoTrack.video) {
            vf.videoWidth = dec.videoTrack.video.width;
            vf.videoHeight = dec.videoTrack.video.height;
        }
        if (dec && Array.isArray(dec.samples)) vf.frameCount = dec.samples.length;
        modal.completeTask(taskId);
    }));

    // Aggregate: if any video failed, throw so the outer caller can mark
    // the session failed and move on (skip-and-continue at the session level).
    var failures = results.filter(function (r) { return r.status === 'rejected'; });
    if (failures.length > 0) {
        throw failures[0].reason || new Error('one or more videos failed to load');
    }
}

// Expose for tests and future direct callers (some tests look up importer
// names via globalThis/window).
if (typeof window !== 'undefined') window.importSlpProjectWithProgress = importSlpProjectWithProgress;
if (typeof globalThis !== 'undefined') globalThis.importSlpProjectWithProgress = importSlpProjectWithProgress;
