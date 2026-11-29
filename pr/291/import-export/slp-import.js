// import-export/slp-import.js — full SLP/H5 project import + 3D points overlay import
// Pass 3c-2 extraction. Holds the three SLP-import workflows:
// - handleLoadSlpFile: load a fresh SLP project (replaces current state)
// - handleAddSlp: additive merge of an SLP into the current session
// - handleLoadPoints3dH5: overlay reprojected 3D points from an H5 file

import { withCompactNote, compactRoundingOf } from './compact-save.js?v=b840de8712f1';
import {
    Skeleton, Camera, Instance, UnlinkedInstance, FrameGroup, Identity,
    InstanceGroup, Session,
    asPoints3d, points3dNodeCount, someValidPoint3d, lazyPlaceholderXY, pooledPoints3d,
    markPoints3dFromFile,
} from '../pose/pose-data.js?v=b840de8712f1';
import {
    getInstanceGroupsForFrame, ensureLazyFrameData,
} from '../pose/triangulation.js?v=b840de8712f1';
import { hasRealCalibration, cameraNamesFromVideos } from '../pose/placeholder-cameras.js?v=b840de8712f1';
import {
    parseSlpH5, parseSlpViaSleapIO, parseSlpWithRawFallback, instanceMatchesPoints, parsePoints3dH5, pickFiles,
} from './file-io.js?v=b840de8712f1';
import {
    validateSkeletonCompatibility, mergeTracksIntoSession,
    mergeSlpFramesIntoSession, rebuildInstanceGroupsForFrames, videosClaimedBy, cameraOfClaimedVideos,
    slpVideoByCamera, slpVideoFramesByCamera, camerasAlreadyInSession, camerasPerhapsInSession,
} from './slp-merge.js?v=b840de8712f1';
import { OnDemandVideoDecoder, EmbeddedVideoDecoder, closeEmbeddedFrames } from '../loading/video.js?v=b840de8712f1';
import { embeddedVideoForEntry } from '../loading/slp-package-reader.js?v=b840de8712f1';
import {
    state,
    videoController, interactionManager, viewport3d, timeline, paneManager,
    setVideoController,
} from '../ui/app-state.js?v=b840de8712f1';
import {
    autoAssignVideosToCameras, forceVideoSelection, forceVideoSelectionWithFolder, folderPickerStartFor,
    showParentDirMatchSummary, createViewForVideoFile, updateTotalFrames,
    updateGridLayout, createVideoPromptCell, fitCanvasesToCells,
    rebuildVideoController, resolveImportTrackIdx, isCalibrationVideoFile,
    adoptCampyRecording,
} from '../loading/session-loader.js?v=b840de8712f1';
import { setPageProject } from '../ui/page-title.js?v=b840de8712f1';
import {
    preferNonCalibrationVideos, assignFolderVideos, isFolderPick, isVideoFileName,
} from '../loading/video-file-pick.js?v=b840de8712f1';
import {
    campyVideoFile, orderByCampyCameras, campyRecordingWarnings,
} from '../loading/campy-session.js?v=b840de8712f1';
import { readBlobArrayBuffer } from '../loading/cold-read-guard.js?v=b840de8712f1';
import { adoptSmoothingSource, readSmoothingMetadata } from './smoothing-metadata.js?v=b840de8712f1';
import { dropGroupDerivedReprojections } from '../pose/lazy-residency.js?v=b840de8712f1';
import { adoptIdentityMetadata, adoptTypedLabels } from './detection-labels.js?v=b840de8712f1';
import { remapGlobalTrackToSession, nulledNodesFromOcclusion } from './import-track-resolve.js?v=b840de8712f1';
import {
    fileSkeletons, groupLinksPoseNotShown, groupsAcrossSkeletonsRefusal, headerVideoOfRecord, keepGroupAside, keepOtherSkeletonFrames, keepOutsideFrames,
    keptOutsideCounts, noteVideoReaders, outsideFramesNote, sessionSkeletonEntry,
} from './outside-frames.js?v=b840de8712f1';
import { keepSuggestions } from './kept-suggestions.js?v=b840de8712f1';
import { storeFromParsedFrames } from '../loading/lazy-store-rows.js?v=b840de8712f1';
import { fileSessionNames, fileSessionProvenance } from './slp-provenance.js?v=b840de8712f1';
import { stampFrameIdentitiesFromGroups, readFrameIdentityMetadata } from './frame-identity-metadata.js?v=b840de8712f1';
import {
    applyMovedGroupIdentities, reconcileSessionIdentities, reconcileSessionTracks,
    remapFrameIdentityTrackSlots, typedSessionGroups,
} from './file-edits.js?v=b840de8712f1';
import {
    showLoading, hideLoading, setStatus, clearDirty, markDirty, ensureNo3dImportBlockingLoad,
} from './save-load.js?v=b840de8712f1';

// Circular import — these are still defined in app.js for now. They are only
// invoked inside function bodies, never at module-init time, so live-binding
// lookup keeps them functional.
import { drawAllOverlays, setReprojErrorVisible } from '../ui/rendering.js?v=b840de8712f1';
import { updateInfoPanel, promptImportSkeletonForAllSessions } from '../ui/info-panel.js?v=b840de8712f1';
import { noteSessionCalibrationDivergence } from '../ui/calibration-notice.js?v=b840de8712f1';
// Pass 3i-3: setup3DViewport moved to pose/initialization.js.
import { setup3DViewport } from '../pose/initialization.js?v=b840de8712f1';
// Pass 3e-1: fitTimelineToData moved to ui-wiring.js.
import { fitTimelineToData, updateSeekbar } from '../ui/ui-wiring.js?v=b840de8712f1';
import { refreshReadoutTotals } from '../ui/frame-readout.js?v=b840de8712f1';
// Block 1 (Prompt 4): keep timeline._uploadedCameras in sync after SLP
// load so the gutter filters to the cameras that actually have video
// assignments rather than every calibration camera.
import { recomputeUploadedCameras } from '../loading/session-loader.js?v=b840de8712f1';
// Pass 3h: populateViewStrip / populateSessionStrip moved to sessions-panes.js.
import { populateViewStrip, populateSessionStrip } from '../ui/sessions-panes.js?v=b840de8712f1';
import { getLoadingProgressModal } from '../ui/loading-progress-modal.js?v=b840de8712f1';
import { confirmDialog } from '../ui/confirm-dialog.js?v=b840de8712f1';
import { readVisibilityMetadata } from './visibility-metadata.js?v=b840de8712f1';
import { readOutlineFlagsMetadata } from './outline-flags-metadata.js?v=b840de8712f1';
import { readPlaneMetadata, resetPlaneState, planeMetadataConflict } from './plane-metadata.js?v=b840de8712f1';
import { slpReadErrorStatus } from '../loading/slp-format-check.js?v=b840de8712f1';

/**
 * SLP import parse dispatcher (PR 5.1). Routes real `.slp` files through
 * sleap-io.js's streaming reader (`parseSlpWithRawFallback` — lands PR #196's read
 * speedup + a typed pose transform) and keeps the raw-h5wasm worker
 * (`parseSlpH5`) for SLEAP analysis `.h5` files and as that function's fallback if
 * the typed reader throws (e.g. a non-standard split-field export it cannot read). Both
 * resolve to the identical `slpData` shape, so every consumer below is unchanged.
 *
 * @param {File} file
 * @param {(msg:string)=>void} onProgress
 * @param {{poseDetail?: boolean}} [opts] - see `parseSlpViaSleapIO`
 * @returns {Promise<Object>} slpData
 */
export async function parseSlpForImport(file, onProgress, opts) {
    if (/\.slp$/i.test(file.name || '')) return await parseSlpWithRawFallback(file, onProgress, opts);
    return await parseSlpH5(file, onProgress, opts);
}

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
    var frameWorker = new Worker(new URL('../loading/frame-worker.js?v=b840de8712f1', import.meta.url), { type: 'module' });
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

/**
 * Reconstruct InstanceGroups (and their member Instances) for one session from
 * its saved `frame_group_dicts` — the lucid grouping metadata carried in
 * `sessions_json`. Mutates `session` (adds FrameGroups + InstanceGroups, removes
 * the matching pass-1 raw-SLP duplicates) and returns restore counts.
 *
 * Extracted from `handleLoadSlpFile` so the SLP grouped-reconstruction path —
 * trackless (`trackIdx` null) and identity-less (`identity_idx` -1) handling,
 * plus 3D `points3d` restore — can be round-trip tested headlessly without the
 * surrounding video/modal/IO machinery (see verify/roundtrip-null3d-harness.html;
 * slp-import.js can't be bridged into the unit test runner because its import
 * graph pulls app.js, so the headless harness is this path's regression test).
 *
 * @param {Session} session - session whose frameGroups already hold pass-1 raw instances
 * @param {Array} fgDicts - `sessData.frame_group_dicts`
 * @param {Object<string,string>} camKeyToName - calibration camera key → display name
 * @param {string[]} nodeNames - skeleton node names (keys of each instance's point dict)
 * @param {{onProgress?:(msg:string)=>void, batch?:number}} [opts]
 * @returns {Promise<{restoredGroups:number, restoredWith3d:number}>}
 */
export async function reconstructInstanceGroupsFromDicts(session, fgDicts, camKeyToName, nodeNames, opts) {
    opts = opts || {};
    var numNodes = nodeNames.length;
    var BATCH = opts.batch || 20000;
    var onProgress = opts.onProgress || function () {};
    var restoredGroups = 0, restoredWith3d = 0;
    for (var fdi = 0; fdi < fgDicts.length; fdi++) {
        var fgDict = fgDicts[fdi];
        var fgFrameIdx = fgDict.frame_idx != null ? fgDict.frame_idx : (fgDict.frameIdx || 0);
        var igDicts = fgDict.instance_groups || [];
        if (igDicts.length === 0) continue;

        // Ensure FrameGroup exists
        var fg3 = session.frameGroups.get(fgFrameIdx);
        if (!fg3) {
            fg3 = new FrameGroup(fgFrameIdx);
            session.addFrameGroup(fg3);
        }

        // Build groups by creating instances directly from session data
        var groups = [];
        for (var igi = 0; igi < igDicts.length; igi++) {
            var igDict = igDicts[igi];
            var identityId = igDict.identity_idx != null ? igDict.identity_idx : -1;
            if (identityId >= 0 && identityId >= session.identities.length) {
                console.warn('[load-slp] identity_idx ' + identityId + ' is out of bounds (only ' + session.identities.length + ' identities loaded) — dropping identity assignment');
                identityId = -1;
            }
            var group = new InstanceGroup(Date.now() + Math.random() * 1000 + igi, identityId);

            // Members come from EITHER the inline point dicts (legacy) OR — post
            // #134, when inline instances are omitted to keep sessions_json under
            // V8's string cap — the ref map `camcorder_to_lf_and_inst_idx_map`
            // (camKey → [labeledFrameIdx, instIdx]). In the ref case the group
            // member is the `instIdx`-th pass-1 raw instance for that camera at
            // THIS frame (pass-1 already populated `fg3.instances`). Without this,
            // a large canonical project that falls back to the raw worker (no
            // typed session) reconstructed ZERO groups → 3D/tracking silently lost.
            var igInstances = igDict.instances || {};
            var refMap = igDict.camcorder_to_lf_and_inst_idx_map || {};
            var igLucid = (igDict.metadata && igDict.metadata.lucid) || {};
            var instanceMetaMap = igLucid.instanceMeta || {};

            if (Object.keys(igInstances).length === 0 && Object.keys(refMap).length > 0) {
                for (var refCamKey in refMap) {
                    var refCamName = camKeyToName[refCamKey] || refCamKey;
                    var refPair = refMap[refCamKey];
                    var refInstIdx = Array.isArray(refPair) ? (parseInt(refPair[1]) || 0) : 0;
                    var refList = fg3.instances.get(refCamName);
                    if (!refList || refInstIdx < 0 || refInstIdx >= refList.length) continue;
                    var refInst = refList[refInstIdx];
                    // Slim metadata (#134) drops trackIdx/type — the pass-1 instance
                    // already carries them from the .slp; honor any that ARE present.
                    var refMeta = instanceMetaMap[refCamName] || instanceMetaMap[refCamKey] || {};
                    if (refMeta.trackIdx != null) refInst.trackIdx = refMeta.trackIdx;
                    if (refMeta.type) refInst.type = refMeta.type;
                    if (refMeta.modified) refInst.modified = true;
                    if (refMeta.nulledNodes) refInst.nulledNodes = new Set(refMeta.nulledNodes);
                    // The pass-1 instance IS the group member (already in fg3.instances).
                    group.addInstance(refCamName, refInst);
                }
            } else {
            for (var igCamKey in igInstances) {
                var igCamName = camKeyToName[igCamKey];
                if (!igCamName) {
                    console.warn('[load-slp] Camera key "' + igCamKey + '" not found in calibration — 2D instance will use raw key as camera name');
                    igCamName = igCamKey;
                }
                var igPointDict = igInstances[igCamKey];
                var instMeta = instanceMetaMap[igCamName] || instanceMetaMap[igCamKey] || {};

                // Reconstruct points array from node-name-keyed dict
                var points = [];
                var occluded = [];
                for (var ni = 0; ni < numNodes; ni++) {
                    var ptArr = igPointDict[nodeNames[ni]];
                    if (ptArr && ptArr.length >= 2 && ptArr[0] != null && ptArr[1] != null && isFinite(ptArr[0])) {
                        points.push([ptArr[0], ptArr[1]]);
                        occluded.push(ptArr.length >= 3 && ptArr[2] === 0);
                    } else {
                        points.push(null);
                        occluded.push(false);
                    }
                }

                // Use precise metadata if available, otherwise infer from point data.
                // A null trackIdx means the instance is trackless — keep it null
                // (the app-wide trackless sentinel). Defaulting to 0 would snap a
                // trackless instance onto the first track on reload.
                var instTrackIdx = instMeta.trackIdx != null ? instMeta.trackIdx : null;
                var instType = instMeta.type || 'predicted';
                var instScore = instMeta.score || 0;

                var inst = new Instance(points, instTrackIdx, instType, instScore);
                inst.setOccludedFrom(occluded);
                inst.modified = instMeta.modified || false;
                if (instMeta.nulledNodes) {
                    inst.nulledNodes = new Set(instMeta.nulledNodes);
                }
                if (instMeta.occluded) {
                    inst.setOccludedFrom(instMeta.occluded);
                }

                // Pass 1 (above) already added a raw-SLP instance
                // for this frame/cam to `fg3.instances`. Leaving
                // it there would leave two Instance objects at
                // the same position — the group references the
                // new one (metadata-driven) while the pass-1 one
                // lingers in fg.instances with whatever trackIdx
                // the raw SLP had. After a dropdown track swap,
                // swapAssignTrack only touches the group's ref,
                // so the pass-1 duplicate keeps its old trackIdx
                // and (a) contributes a phantom timeline bar and
                // (b) draws an extra skeleton in the old track
                // color. Remove the matching pass-1 duplicate
                // before adding the metadata-driven replacement.
                var _dupCamInsts = fg3.instances.get(igCamName);
                if (_dupCamInsts && _dupCamInsts.length > 0) {
                    for (var _dpi = 0; _dpi < _dupCamInsts.length; _dpi++) {
                        if (instanceMatchesPoints(_dupCamInsts[_dpi], points)) {
                            // The group dict has no per-node scores; the raw
                            // row it replaces does.
                            inst.adoptPointScoresFrom(_dupCamInsts[_dpi]);
                            inst.adoptFileLabelsFrom(_dupCamInsts[_dpi]);
                            _dupCamInsts.splice(_dpi, 1);
                            break;
                        }
                    }
                }

                // Add to both the group and the FrameGroup
                group.addInstance(igCamName, inst);
                fg3.addInstance(igCamName, inst);
            }
            }

            // Restore 3D points
            var _igPts = asPoints3d(igDict.points);
            if (points3dNodeCount(_igPts) > 0) {
                group.points3d = pooledPoints3d(_igPts);
                restoredWith3d++;
                // Which solver produced this 3D (persisted in metadata.lucid;
                // absent = DLT). Without it a reopened project has BA 3D with an
                // unknown method, so `ui/rendering.js`'s lazy fill re-derives
                // reprojections with DLT and displays DLT's error for BA points,
                // and `adoptPrior3d` can never match so every regroup re-solves.
                group.triangulationMethod = (igLucid.triangulationMethod === 'ba') ? 'ba' : 'dlt';
                markPoints3dFromFile(group.points3d);
            }

            groups.push(group);
            restoredGroups++;
        }

        session.instanceGroups.set(fgFrameIdx, groups);

        if (fdi > 0 && fdi % BATCH === 0) {
            onProgress('Rebuilding instance groups (' + fdi + '/' + fgDicts.length + ')...');
            await new Promise(function (r) { setTimeout(r, 0); });
        }
    }
    return { restoredGroups: restoredGroups, restoredWith3d: restoredWith3d };
}

/**
 * typed Identity → its index in the file's `/identity` catalog (which is then
 * `session.identities`' order), or null when there is no catalog to use.
 */
function fileIdentityIndex(fileIdentities) {
    if (!fileIdentities || !fileIdentities.length) return null;
    var m = new Map();
    for (var i = 0; i < fileIdentities.length; i++) m.set(fileIdentities[i], i);
    return m;
}

/**
 * Typed analog of `reconstructInstanceGroupsFromDicts` (PR 5.2). Rebuilds a
 * session's InstanceGroups from sleap-io.js's TYPED `RecordingSession` instead of
 * the raw `frame_group_dicts`. Required because the canonical `sessions_json`
 * LUCID writes post-5.2 (calibration keyed `cam_N`, 4-element points) is NOT
 * readable by the dict reconstructor — but the typed model normalizes both the
 * old LUCID shape AND the new canonical shape into `InstanceGroup.instanceByCamera`
 * (verified: 13-pr51-probe-findings.md).
 *
 * Sources, per group:
 * - per-camera 2D from `InstanceGroup.instanceByCamera` (Camera→typed Instance):
 *   points from `inst._xy` (null when non-finite), occlusion from `inst._visible`
 *   (NOT `numpy()`), keyed by `camera.name` (== the LUCID session camera name).
 * - authoritative per-instance metadata (trackIdx/type/score/modified/nulledNodes)
 *   from `ig.metadata.lucid.instanceMeta[camName]`.
 * - 3D from `ig.instance3d.points`.
 * - per-session `identityId` from `ig.metadata.lucid.identityId` (5.2+, authoritative
 *   per-session), falling back to the matching raw dict's `identity_idx` for legacy
 *   files (both are per-session; the canonical file-level `ig.identity`/`identity_idx`
 *   are NOT used — they resolve against the cross-session concat and mis-scope).
 *   Exception: `opts.fileIdentities` (the file's typed `/identity` catalog), passed
 *   only when `session.identities` was built from that same catalog — a file
 *   written by another tool (campy-live-export), never a LUC3D project — lets a
 *   group with neither take its canonical `identity_idx` (`typedIG.identity`), as
 *   `reconstructInstanceGroupsFromSessionLazy` does.
 *   Exception: `opts.identityOf`, when another tool edited the groups' identities
 *   (`reconcileSessionIdentities`), decides every group; the groups it moves to a
 *   different animal come back in `movedGroups`.
 *
 * @param {Session} session - LUCID session whose frameGroups hold pass-1 raw instances
 * @param {Object} typedSession - sleap-io.js RecordingSession (with frameGroups Map)
 * @param {Object|null} rawSession - the verbatim sessions_json dict (legacy identity fallback)
 * @param {string[]} nodeNames - skeleton node names (point-array length)
 * @param {{onProgress?:(msg:string)=>void, batch?:number, fileIdentities?:Array, identityOf?:function(Object):number}} [opts]
 * @returns {Promise<{restoredGroups:number, restoredWith3d:number, movedGroups:Array}>}
 */
export async function reconstructInstanceGroupsFromSession(session, typedSession, rawSession, nodeNames, opts) {
    opts = opts || {};
    var numNodes = nodeNames.length;
    var BATCH = opts.batch || 20000;
    var onProgress = opts.onProgress || function () {};
    var restoredGroups = 0, restoredWith3d = 0;
    var movedGroups = [];
    var fileIdentityIdx = fileIdentityIndex(opts.fileIdentities);
    // For deriving type/trackIdx/score from resolved typed instances when slim
    // metadata (#134) omits them.
    var _SIO = (typeof window !== 'undefined' && window.SleapIO) ? window.SleapIO : null;

    // Index the legacy raw frame_group_dicts by frame index for the identity
    // fallback (only consulted when metadata.lucid.identityId is absent).
    var rawFgByFrame = new Map();
    var rawFgds = (rawSession && rawSession.frame_group_dicts) || [];
    for (var rfi = 0; rfi < rawFgds.length; rfi++) {
        var rfd = rawFgds[rfi];
        var rfIdx = rfd.frame_idx != null ? rfd.frame_idx : (rfd.frameIdx != null ? rfd.frameIdx : null);
        if (rfIdx != null) rawFgByFrame.set(rfIdx, rfd);
    }

    // #158 diagnostic: two different InstanceGroups resolving the SAME typed
    // instance (by object identity) for the same camera+frame is direct proof
    // of a ref collision on save — the fix in slp-streaming-write.js's
    // `refFor` (`_rawInstIndex`) should make this impossible going forward,
    // but keep detecting it here as a cheap read-side tripwire for older
    // files or any other ref-resolution path this didn't cover.
    var _seenTypedInstByCamFrame = new Map(); // "camName:frameIdx" -> Set<typedInst>
    var _refCollisions = 0;

    var fgEntries = Array.from(typedSession.frameGroups.entries());
    for (var fei = 0; fei < fgEntries.length; fei++) {
        var typedFg = fgEntries[fei][1];
        var fgFrameIdx = typedFg.frameIdx != null ? typedFg.frameIdx : fgEntries[fei][0];
        var typedIGs = typedFg.instanceGroups || [];
        if (typedIGs.length === 0) continue;

        var fg3 = session.frameGroups.get(fgFrameIdx);
        if (!fg3) {
            fg3 = new FrameGroup(fgFrameIdx);
            session.addFrameGroup(fg3);
        }
        var rawFg = rawFgByFrame.get(fgFrameIdx) || null;

        var groups = [];
        for (var igi = 0; igi < typedIGs.length; igi++) {
            var typedIG = typedIGs[igi];
            var igLucid = (typedIG.metadata && typedIG.metadata.lucid) || {};
            var instanceMetaMap = igLucid.instanceMeta || {};

            // Per-session identity: prefer metadata.lucid.identityId (5.2+),
            // else the legacy raw dict's identity_idx (both per-session).
            var identityId = -1;
            if (opts.identityOf) {
                identityId = opts.identityOf(typedIG);
            } else if (igLucid.identityId != null) {
                identityId = igLucid.identityId;
            } else {
                var rawIG = rawFg && rawFg.instance_groups && rawFg.instance_groups[igi];
                if (rawIG && rawIG.identity_idx != null) identityId = rawIG.identity_idx;
                else if (fileIdentityIdx && typedIG.identity && fileIdentityIdx.has(typedIG.identity)) {
                    identityId = fileIdentityIdx.get(typedIG.identity);
                }
            }
            if (identityId >= 0 && identityId >= session.identities.length) {
                console.warn('[load-slp] identity_idx ' + identityId + ' is out of bounds (only ' + session.identities.length + ' identities loaded) — dropping identity assignment');
                identityId = -1;
            }

            var group = new InstanceGroup(Date.now() + Math.random() * 1000 + igi, identityId);

            for (var camEntry of typedIG.instanceByCamera) {
                var typedCam = camEntry[0];
                var typedInst = camEntry[1];
                var igCamName = (typedCam && typedCam.name) || '';

                var _cfKey = igCamName + ':' + fgFrameIdx;
                var _seenSet = _seenTypedInstByCamFrame.get(_cfKey);
                if (!_seenSet) { _seenSet = new Set(); _seenTypedInstByCamFrame.set(_cfKey, _seenSet); }
                if (_seenSet.has(typedInst)) {
                    _refCollisions++;
                    console.warn('[load-slp] ref collision: camera "' + igCamName + '" frame ' + fgFrameIdx
                        + ' — two InstanceGroups resolved the SAME raw instance (#158 symptom)');
                } else {
                    _seenSet.add(typedInst);
                }

                // Points from typed columnar _xy; occlusion from _visible. NOT
                // numpy() (which zeroes invisible points to NaN and would drop
                // occluded-but-placed keypoints).
                var xy = typedInst._xy;
                var vis = typedInst._visible;
                var points = new Array(numNodes);
                var occluded = new Array(numNodes);
                for (var ni = 0; ni < numNodes; ni++) {
                    var x = (xy && 2 * ni + 1 < xy.length) ? xy[2 * ni] : NaN;
                    var y = (xy && 2 * ni + 1 < xy.length) ? xy[2 * ni + 1] : NaN;
                    if (isFinite(x) && isFinite(y)) {
                        points[ni] = [x, y];
                        occluded[ni] = !(vis && vis[ni]);
                    } else {
                        points[ni] = null;
                        occluded[ni] = false;
                    }
                }

                // trackIdx / type / score are reconstructed from the resolved
                // typed instance when absent from metadata (slim files, #134);
                // older files that still carry them in metadata are honored.
                var instMeta = instanceMetaMap[igCamName] || {};
                var _isPred = (_SIO && _SIO.PredictedInstance)
                    ? (typedInst instanceof _SIO.PredictedInstance)
                    : (typedInst && typedInst.pointScores !== undefined);
                var _derivedTrackIdx = (typedInst && typedInst.track && typedInst.track.name != null)
                    ? session.tracks.indexOf(typedInst.track.name) : -1;
                if (_derivedTrackIdx < 0) _derivedTrackIdx = null;
                var instTrackIdx = instMeta.trackIdx != null ? instMeta.trackIdx : _derivedTrackIdx;
                var instType = instMeta.type || (_isPred ? 'predicted' : 'user');
                var instScore = instMeta.score != null ? instMeta.score : (_isPred ? (typedInst.score || 0) : 0);

                var inst = new Instance(points, instTrackIdx, instType, instScore);
                inst.setOccludedFrom(occluded);
                if (instType === 'predicted' && _isPred && typedInst._score) inst.setPointScores(typedInst._score);
                inst.modified = instMeta.modified || false;
                if (instMeta.nulledNodes) {
                    inst.nulledNodes = new Set(instMeta.nulledNodes);
                }
                adoptTypedLabels(inst, typedInst);

                // Remove the matching pass-1 raw-SLP duplicate for this
                // frame/cam (same rationale as reconstructInstanceGroupsFromDicts).
                var _dupCamInsts = fg3.instances.get(igCamName);
                if (_dupCamInsts && _dupCamInsts.length > 0) {
                    for (var _dpi = 0; _dpi < _dupCamInsts.length; _dpi++) {
                        if (instanceMatchesPoints(_dupCamInsts[_dpi], points)) {
                            _dupCamInsts.splice(_dpi, 1);
                            break;
                        }
                    }
                }

                group.addInstance(igCamName, inst);
                fg3.addInstance(igCamName, inst);
            }

            // Restore 3D points from the typed Instance3D. `asPoints3d` accepts
            // BOTH forms the reader can produce: the columnar path emits a flat
            // Float64Array (passed through with NO copy), the legacy fallback
            // emits boxed rows.
            var i3d = typedIG.instance3d;
            var _i3dPts = asPoints3d(i3d && i3d.points);
            if (points3dNodeCount(_i3dPts) > 0) {
                group.points3d = pooledPoints3d(_i3dPts);
                restoredWith3d++;
                // Which solver produced this 3D (persisted in metadata.lucid;
                // absent = DLT). Without it a reopened project has BA 3D with an
                // unknown method, so `ui/rendering.js`'s lazy fill re-derives
                // reprojections with DLT and displays DLT's error for BA points,
                // and `adoptPrior3d` can never match so every regroup re-solves.
                group.triangulationMethod = (igLucid.triangulationMethod === 'ba') ? 'ba' : 'dlt';
                markPoints3dFromFile(group.points3d);
                // Temporal Smoothing's saved source, if any (smoothing-metadata.js).
                adoptSmoothingSource(session, fgFrameIdx, group, i3d);
            }

            if (opts.identityOf && identityId !== (igLucid.identityId != null ? igLucid.identityId : -1)) {
                movedGroups.push([fgFrameIdx, group]);
            }
            groups.push(group);
            restoredGroups++;
        }

        session.instanceGroups.set(fgFrameIdx, groups);

        if (fei > 0 && fei % BATCH === 0) {
            onProgress('Rebuilding instance groups (' + fei + '/' + fgEntries.length + ')...');
            await new Promise(function (r) { setTimeout(r, 0); });
        }
    }
    if (_refCollisions > 0) {
        console.warn('[load-slp] ' + _refCollisions + ' ref collision(s) detected while reconstructing instance groups — '
            + 'some 2D poses/tracks may be misattributed between animals (#158). If this fires on a freshly-saved '
            + 'file, the write-side fix in slp-streaming-write.js did not fully resolve the issue.');
    }
    return { restoredGroups: restoredGroups, restoredWith3d: restoredWith3d, refCollisions: _refCollisions, movedGroups: movedGroups };
}

/**
 * Lazy-reopen variant of `reconstructInstanceGroupsFromSession` — builds
 * `session.instanceGroups` (grouping + 3D + per-camera member Instances) from the
 * typed `RecordingSession` WITHOUT the eager path's memory blow-up, for reopening
 * a large project `.slp` via `SioLazyLoader.openProjectSlp`.
 *
 * Differences from the eager reconstructor, each a deliberate memory choice
 * (a real cage5 project is 108k frames / 427k groups / 1.25M members / 7.26M 3D
 * points — the eager reopen OOMs a 4.4 GB tab; this reproduces the ~2.2 GB
 * save-time footprint instead):
 *  - **Reuses** each `Instance3D.points` array in place (`asPoints3d` passes the
 *    reader's flat Float64Array through uncopied)
 *    rather than copying — avoids a second 7.26M-coord allocation.
 *  - **Releases** each typed `FrameGroup` from `typedSession.frameGroups` right
 *    after building its LUCID groups, so the typed graph shrinks as the LUCID one
 *    grows (peak ≈ one copy, not two).
 *  - Does **not** touch `session.frameGroups` / the unlinked pool: 2D frames are
 *    materialized on demand by `ensureLazyFrameData` on scrub (the lazy 2D store).
 *  - Tags each member with `_rawInstIndex` (its instance index within its
 *    camera-frame) so the streaming re-save (`slp-streaming-write.js` `refFor`)
 *    resolves the correct store row — the same tag `ensureLazyFrameData` sets on
 *    the Track-All path.
 *
 * A group's identity is `metadata.lucid.identityId`, as on the eager path.
 * Pass `opts.fileIdentities` (the file's typed `/identity` catalog,
 * `labels.identities`) ONLY when `session.identities` was built from that same
 * catalog — a file written by another tool (campy-live-export) rather than by
 * LUC3D: a group without `identityId` then takes its canonical `identity_idx`
 * (`typedIG.identity`) instead. Never pass it for a LUC3D project, whose
 * per-session identity list does not match the file-level catalog's order.
 * `opts.identityOf`, when another tool edited the groups' identities, decides every
 * group instead; the groups it moves to a different animal come back in `movedGroups`.
 *
 * @param {Session} session - target session (identities/tracks already set)
 * @param {Object} typedSession - sleap-io.js RecordingSession (mutated: frameGroups drained)
 * @param {SioLazyLoader} loader - the open project loader (for `_rawInstIndex` refs)
 * @param {string[]} nodeNames - skeleton node names
 * @param {{onProgress?:(msg:string)=>void, batch?:number, yieldMs?:number, fileIdentities?:Array, identityOf?:function(Object):number}} [opts]
 * @returns {Promise<{restoredGroups:number, restoredWith3d:number, movedGroups:Array}>}
 */
/**
 * The lazy store behind `labels`, when a group member can be read from its row
 * exactly as `labels.frameAt(lfIdx)` would build it: a lazy `Labels` whose
 * frames are all in the store and none materialized yet (a fresh reopen).
 * Otherwise null, and members resolve through `instanceByCamera`.
 */
function lazyMemberStore(labels) {
    var list = labels && labels._lazyFrameList;
    var store = labels && labels._lazyDataStore;
    if (!list || !store || list.store !== store || list.cache.size > 0 ||
        (list._supplementary && list._supplementary.length > 0)) return null;
    if (typeof labels.frameAt !== 'function' || typeof store.videoIndexFor !== 'function') return null;
    if (!store.framesData || !store.instancesData || !store.framesData.instance_id_start) return null;
    return store;
}

/**
 * A group's members as `[camera, info]` pairs, in `refs` order, read from the
 * store's rows the way `LazyDataStore.materializeFrame` reads them: `info` is
 * `{ isPredicted, track, score }` (`instance_type` != 0; `tracks[track]` when
 * the id is >= 0, else null; the `score` column, used for predictions only). A
 * ref whose frame has no video or whose instance is past the frame's end is
 * left out, as `instanceByCamera` leaves it out.
 */
function storeMembers(store, refs) {
    var fd = store.framesData, id = store.instancesData;
    var nFrames = store.frameCount;
    var out = [];
    for (var entry of refs) {
        var lfIdx = entry[1][0], instIdx = entry[1][1];
        if (!(lfIdx >= 0 && lfIdx < nFrames)) continue;
        if (!store.videos[store.videoIndexFor(Number(fd.video ? fd.video[lfIdx] : 0))]) continue;
        var row = Number(fd.instance_id_start[lfIdx]) + instIdx;
        if (!(instIdx >= 0 && row < Number(fd.instance_id_end[lfIdx]))) continue;
        var trackId = Number(id.track ? id.track[row] : -1);
        out.push([entry[0], {
            isPredicted: Number(id.instance_type ? id.instance_type[row] : 0) !== 0,
            track: trackId >= 0 ? store.tracks[trackId] : null,
            score: Number(id.score ? id.score[row] : 0),
        }]);
    }
    return out;
}

export async function reconstructInstanceGroupsFromSessionLazy(session, typedSession, loader, nodeNames, opts) {
    opts = opts || {};
    // A file with no recording session has nothing to restore.
    if (!typedSession) return { restoredGroups: 0, restoredWith3d: 0, movedGroups: [] };
    var numNodes = nodeNames.length;
    var BATCH = opts.batch || 20000;
    var onProgress = opts.onProgress || function () {};
    var _SIO = (typeof window !== 'undefined' && window.SleapIO) ? window.SleapIO : null;
    var PredI = _SIO && _SIO.PredictedInstance;
    var restoredGroups = 0, restoredWith3d = 0;
    var movedGroups = [];
    var fileIdentityIdx = fileIdentityIndex(opts.fileIdentities);
    // Time-based yielding: materializing 108k frames + building ~1.25M member
    // Instances is ~tens of seconds of work; yield every ~40ms so the tab stays
    // responsive (a frame-count batch of 20k blocks the main thread for seconds).
    var _now = function () { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); };
    var _yieldMs = opts.yieldMs != null ? opts.yieldMs : 40;
    var _ty = _now();
    // O(1) track-name → index lookup. session.tracks can be thousands of entries
    // (2357 on the real cage5 project); a per-member Array.indexOf would be
    // O(tracks) × 1.25M members ≈ billions of comparisons.
    var trackIdxByName = new Map();
    for (var _tn = 0; _tn < session.tracks.length; _tn++) trackIdxByName.set(session.tracks[_tn], _tn);
    // Members read from the lazy store's rows (`storeMemberInfo`) instead of
    // through `typedIG.instanceByCamera`, which materializes every grouped
    // frame's typed instances, points and all, only for each member's type,
    // track and score (1.2 s and most of the load's GC on an 8-camera project).
    var memberStore = lazyMemberStore(opts.labels);

    var fgKeys = Array.from(typedSession.frameGroups.keys());
    for (var fki = 0; fki < fgKeys.length; fki++) {
        var typedFg = typedSession.frameGroups.get(fgKeys[fki]);
        if (!typedFg) continue;
        var fgFrameIdx = typedFg.frameIdx != null ? typedFg.frameIdx : fgKeys[fki];
        var typedIGs = typedFg.instanceGroups || [];
        var groups = [];
        for (var igi = 0; igi < typedIGs.length; igi++) {
            var typedIG = typedIGs[igi];
            // A member on a skeleton this session does not show: the group stays
            // whole, out of the session, and goes back as it was.
            if (groupLinksPoseNotShown(typedIG, loader)) {
                keepGroupAside(session, fgFrameIdx, typedIG, loader);
                continue;
            }
            var igLucid = (typedIG.metadata && typedIG.metadata.lucid) || {};
            var instanceMetaMap = igLucid.instanceMeta || {};

            var identityId = -1;
            if (opts.identityOf) identityId = opts.identityOf(typedIG);
            else if (igLucid.identityId != null) identityId = igLucid.identityId;
            else if (fileIdentityIdx && typedIG.identity && fileIdentityIdx.has(typedIG.identity)) {
                identityId = fileIdentityIdx.get(typedIG.identity);
            }
            if (identityId >= 0 && identityId >= session.identities.length) identityId = -1;

            var group = new InstanceGroup(Date.now() + Math.random() * 1000 + igi, identityId);
            var refs = typedIG._instanceRefsByCamera || null;
            var members = (memberStore && refs && !typedIG._instanceByCamera)
                ? storeMembers(memberStore, refs) : null;

            for (var camEntry of (members || typedIG.instanceByCamera)) {
                var typedCam = camEntry[0];
                var typedInst = camEntry[1];
                var igCamName = (typedCam && typedCam.name) || '';

                // LIGHTWEIGHT member: deliberately do NOT read `_xy`. Materializing
                // each member's 2D here materializes the lazy store frame-by-frame
                // (~324k times on a real cage5 project) and degrades to hours. The
                // 2D is instead hydrated on scrub from the lazy store by
                // `_rawInstIndex` (see `finalizeLazyFrameGroup` in triangulation.js).
                // The placeholder keeps the Instance valid and node-aligned until
                // then: ONE NaN-filled Float64Array per node count, SHARED by every
                // placeholder member (`lazyPlaceholderXY`) — the constructor adopts
                // it by reference. A private buffer each was ~335 B and one
                // ArrayBuffer per member (2.66M members on the real cage5 project);
                // `Instance._ownXY` copies it before any in-place write.
                var points = lazyPlaceholderXY(numNodes);

                var instMeta = instanceMetaMap[igCamName] || {};
                var _isPred = members ? typedInst.isPredicted : PredI ? (typedInst instanceof PredI)
                    : (typedInst && typedInst.pointScores !== undefined);
                var _tName = (typedInst && typedInst.track && typedInst.track.name != null) ? typedInst.track.name : null;
                var _derivedTrackIdx = (_tName != null && trackIdxByName.has(_tName)) ? trackIdxByName.get(_tName) : null;
                var instTrackIdx = instMeta.trackIdx != null ? instMeta.trackIdx : _derivedTrackIdx;
                var instType = instMeta.type || (_isPred ? 'predicted' : 'user');
                var instScore = instMeta.score != null ? instMeta.score : (_isPred ? (typedInst.score || 0) : 0);

                var inst = new Instance(points, instTrackIdx, instType, instScore);
                inst.modified = instMeta.modified || false;
                if (instMeta.nulledNodes) inst.nulledNodes = new Set(instMeta.nulledNodes);

                // _rawInstIndex = the member's instance index within its camera-frame.
                // Drives BOTH the on-scrub 2D hydration (which store instance to copy
                // points from) AND the streaming re-save's ref resolution (`refFor`).
                var ri = null;
                if (refs && typeof refs.get === 'function') {
                    var pr = refs.get(typedCam);
                    if (Array.isArray(pr) && pr.length >= 2) ri = pr[1];
                }
                if (ri != null) inst._rawInstIndex = ri;
                inst._lazy2d = true; // awaiting on-scrub hydration from the lazy 2D store

                group.addInstance(igCamName, inst);
            }

            var i3d = typedIG.instance3d;
            var _i3dPts = asPoints3d(i3d && i3d.points);
            if (points3dNodeCount(_i3dPts) > 0) {
                // Copied into the slab pool (pose-data.js `pooledPoints3d`): the
                // reader hands one compacted Float64Array per group (#189), i.e.
                // one ArrayBuffer per group — 539,545 on an 8-camera, 108,000-frame
                // project, each swept by every full GC. The copy is ~360 B per
                // group of backing store (outside V8's pointer cage), and the
                // reader's array is released with its typed group.
                group.points3d = pooledPoints3d(_i3dPts);
                restoredWith3d++;
                // Which solver produced this 3D (persisted in metadata.lucid;
                // absent = DLT). Without it a reopened project has BA 3D with an
                // unknown method, so `ui/rendering.js`'s lazy fill re-derives
                // reprojections with DLT and displays DLT's error for BA points,
                // and `adoptPrior3d` can never match so every regroup re-solves.
                group.triangulationMethod = (igLucid.triangulationMethod === 'ba') ? 'ba' : 'dlt';
                markPoints3dFromFile(group.points3d);
                // Temporal Smoothing's saved source, if any (smoothing-metadata.js).
                adoptSmoothingSource(session, fgFrameIdx, group, i3d);
            }

            if (opts.identityOf && identityId !== (igLucid.identityId != null ? igLucid.identityId : -1)) {
                movedGroups.push([fgFrameIdx, group]);
            }
            groups.push(group);
            restoredGroups++;
        }
        if (groups.length > 0 || typedIGs.length === 0) session.instanceGroups.set(fgFrameIdx, groups);
        typedSession.frameGroups.delete(fgKeys[fki]); // release typed group as we consume it

        if (_now() - _ty > _yieldMs) {
            onProgress('Restoring 3D grouping (' + fki + '/' + fgKeys.length + ')...');
            // The Open project card's counted hook (frames done, frames in all); awaited.
            if (opts.onCount) await opts.onCount(fki, fgKeys.length);
            await new Promise(function (r) { setTimeout(r, 0); });
            _ty = _now();
        }
    }
    if (opts.onCount) await opts.onCount(fgKeys.length, fgKeys.length);
    return { restoredGroups: restoredGroups, restoredWith3d: restoredWith3d, movedGroups: movedGroups };
}

// `stampFrameIdentitiesFromGroups` moved to ./frame-identity-metadata.js, beside
// the `.slp` form of `frameIdentityMap` that relies on it; re-exported for callers.
export { stampFrameIdentitiesFromGroups };

/**
 * Restore a session's LUCID project state (identities + InstanceGroup grouping +
 * per-instance `nulledNodes`/occlusion + 3D points) from a parsed SLP's
 * `sessions_json`, then move every ungrouped instance into the unlinked pool.
 *
 * The `session` must already hold "pass-1" raw instances in its FrameGroups
 * (i.e. every 2D instance added via `fg.addInstance(camName, inst)`); this
 * routine rebuilds the grouping on top of them and removes the pass-1
 * duplicates that the grouped reconstruction replaces.
 *
 * Extracted verbatim from `handleLoadSlpFile` so BOTH the plain SLP-load path
 * AND the session-folder single-SLP loader (`handleLoadSessionFolderSingleSlp`)
 * share ONE implementation — previously the session-folder path rebuilt the
 * session flat (raw poses only) and silently dropped grouping, occlusion
 * (`nulledNodes`), and identities from the project SLP. Keep them unified.
 *
 * It does NOT read the Visibility or Define Planes keys of `metadata.lucid`:
 * each caller does that itself, with `readVisibilityMetadata` /
 * `readPlaneMetadata`, because only the caller knows whether the load replaces
 * the project or adds a session to it.
 *
 * @param {Session} session - session whose FrameGroups already hold pass-1 raw instances
 * @param {Object} slpData - parsed SLP data (from parseSlpViaSleapIO or parseSlpH5)
 * @param {number} slpSessIdx - index into `slpData.sessions` for this session
 * @param {{onProgress?:(msg:string)=>void, batch?:number}} [opts]
 * @returns {Promise<{hasSessionData:boolean}>}
 */
export async function restoreGroupingAndUnlink(session, slpData, slpSessIdx, opts) {
    opts = opts || {};
    var onProgress = opts.onProgress || function () {};
    var BATCH = opts.batch || 20000;

    // Restore identities from SLP. Prefer the per-session identity list saved in
    // this session's lucid metadata so IDs stay scoped per session — the
    // file-level identities_json is a cross-session concatenation.
    var slpSessForIds = (slpData.sessions && slpData.sessions.length > slpSessIdx)
        ? slpData.sessions[slpSessIdx] : null;
    var perSessionIdentities = (slpSessForIds && slpSessForIds.metadata
        && slpSessForIds.metadata.lucid && slpSessForIds.metadata.lucid.identities) || null;
    var identitySource = (perSessionIdentities && perSessionIdentities.length > 0)
        ? perSessionIdentities
        : ((slpData.identities && slpData.identities.length > 0) ? slpData.identities : null);
    if (identitySource) {
        session.identities = identitySource.map(function (idData, idx) {
            return new Identity(idx, idData.name || ('id_' + idx), idData.color || null);
        });
        console.log('[load-slp] Loaded', session.identities.length, 'identities for session',
            slpSessIdx, perSessionIdentities && perSessionIdentities.length > 0
                ? '(per-session metadata)' : '(global fallback)');
    }

    var _sessData2 = slpSessForIds;
    var hasTypedSession = !!(_sessData2 && _sessData2._typedSession);
    var hasSessionData = hasTypedSession
        || !!(_sessData2 && _sessData2.frame_group_dicts && _sessData2.frame_group_dicts.length > 0);

    // Another tool's edits to the identities (file-edits.js). Only on the columnar
    // layout: an older file's `identity_idx` was per session, so it can look edited.
    var identityEdits = null;
    if (hasTypedSession && perSessionIdentities && perSessionIdentities.length > 0
        && !(_sessData2.frame_group_dicts && _sessData2.frame_group_dicts.length > 0)) {
        identityEdits = reconcileSessionIdentities(perSessionIdentities,
            typedSessionGroups(_sessData2._typedSession));
    }
    if (identityEdits) {
        console.log('[load-slp] identities edited outside LUC3D; following the file, session', slpSessIdx);
        session.identities = identityEdits.identities.map(function (idData, idx) {
            return new Identity(idx, idData.name || ('id_' + idx), idData.color || null);
        });
    }

    if (hasSessionData) {
        // === Reconstruct InstanceGroups from sessions_json ===
        var sessData2 = slpData.sessions[slpSessIdx];
        var fgDicts = sessData2.frame_group_dicts || [];

        var lucidMeta = (sessData2.metadata && sessData2.metadata.lucid) || {};
        if (lucidMeta.trustTracks != null) session.trustTracks = lucidMeta.trustTracks;
        var legacyGlobalIdentities = lucidMeta.trackIdentityMap || null;
        if (lucidMeta.frameIdentityMap) {
            session.ingestFrameIdentityEntries(lucidMeta.frameIdentityMap);
        }

        var camKeyToName = {};
        var calibKeys = Object.keys(sessData2.calibration || {}).filter(function (k) { return k !== 'metadata'; });
        for (var cki = 0; cki < calibKeys.length; cki++) {
            var ck2 = calibKeys[cki];
            var cd2 = sessData2.calibration[ck2];
            camKeyToName[ck2] = (cd2 && cd2.name) || ck2;
        }

        onProgress('Rebuilding instance groups from session data...');
        await new Promise(function (r) { setTimeout(r, 0); });

        var nodeNames = session.skeleton.nodes.map(function (n) {
            return typeof n === 'string' ? n : (n.name || '');
        });

        var _recon;
        if (hasTypedSession) {
            // Identities from the file's catalog (no LUC3D per-session list):
            // the groups' `identity_idx` indexes that same catalog.
            var identitiesFromFile = !(perSessionIdentities && perSessionIdentities.length > 0)
                && session.identities.length > 0;
            _recon = await reconstructInstanceGroupsFromSession(
                session, sessData2._typedSession, sessData2, nodeNames, {
                    onProgress: onProgress,
                    fileIdentities: identitiesFromFile ? (sessData2._typedIdentities || null) : null,
                    identityOf: identityEdits ? identityEdits.identityOf : null,
                });
        } else {
            _recon = await reconstructInstanceGroupsFromDicts(
                session, fgDicts, camKeyToName, nodeNames,
                { onProgress: onProgress });
        }
        console.log('[load-slp] Rebuilt', _recon.restoredGroups, 'instance groups from session data,', _recon.restoredWith3d, 'with 3D points');

        // A LUC3D file that stored only the identities its groups do not imply:
        // rebuild the rest from the groups just restored.
        if (await readFrameIdentityMetadata(session, lucidMeta, { onProgress: onProgress })) {
            console.log('[load-slp] rebuilt', session.frameIdentityMap.size, 'per-frame identities from instance groups');
        }
        if (_recon.movedGroups && _recon.movedGroups.length) {
            applyMovedGroupIdentities(session, _recon.movedGroups);
        }

        // A file with the identities only on its groups (no LUC3D identity
        // list, no frameIdentityMap — campy-live-export): derive the
        // per-detection map the Identity timeline reads.
        if (!(perSessionIdentities && perSessionIdentities.length > 0) && !lucidMeta.frameIdentityMap
            && !legacyGlobalIdentities && session.identities.length > 0) {
            var _stamped = await stampFrameIdentitiesFromGroups(session, { onProgress: onProgress });
            if (_stamped) console.log('[load-slp] derived', _stamped, 'per-frame identities from instance groups');
        }

        if (legacyGlobalIdentities && legacyGlobalIdentities.length) {
            var migratedSlp = session.migrateGlobalIdentitiesToPerFrame(legacyGlobalIdentities);
            if (migratedSlp) console.log('[load-slp] migrated', migratedSlp, 'legacy global identities to per-frame');
        }

    } else {
        // === Fallback: no session_json → treat as a flat 2D SLP and move
        // every loaded instance into the unlinked pool.
        onProgress('Preparing unlinked instances...');
        await new Promise(function (r) { setTimeout(r, 0); });
        var ulFgCount = 0;
        for (var [frameIdx2, fg2] of session.frameGroups) {
            for (var [cn, instances] of fg2.instances) {
                for (var ulItem of instances) {
                    fg2.addUnlinkedInstance(cn, new UnlinkedInstance(ulItem, cn));
                }
                fg2.instances.set(cn, []);
            }
            ulFgCount++;
            if (ulFgCount % BATCH === 0) {
                onProgress('Preparing unlinked instances (' + ulFgCount.toLocaleString('en-US') + '/' + session.frameGroups.size.toLocaleString('en-US') + ')...');
                await new Promise(function (r) { setTimeout(r, 0); });
            }
        }
    }

    adoptIdentityMetadata(session.identities, slpData.identities);

    // Move non-grouped instances into unlinkedInstances so they are
    // interactive (clickable/draggable). Instances in fg.instances that are NOT
    // referenced by any InstanceGroup are "orphan" predictions.
    var movedToUnlinked = 0;
    for (var [ulFrameIdx, ulFg] of session.frameGroups) {
        var frameGroups = session.instanceGroups.get(ulFrameIdx) || [];
        var groupedInstances = new Set();
        for (var ulGi = 0; ulGi < frameGroups.length; ulGi++) {
            for (var [, gInst] of frameGroups[ulGi].instances) {
                groupedInstances.add(gInst);
            }
        }
        for (var [ulCam, ulInsts] of ulFg.instances) {
            var remaining = [];
            for (var ulI = 0; ulI < ulInsts.length; ulI++) {
                if (!groupedInstances.has(ulInsts[ulI])) {
                    ulFg.addUnlinkedInstance(ulCam, new UnlinkedInstance(ulInsts[ulI], ulCam));
                    movedToUnlinked++;
                } else {
                    remaining.push(ulInsts[ulI]);
                }
            }
            ulFg.instances.set(ulCam, remaining);
        }
    }
    if (movedToUnlinked > 0) {
        console.log('[load-slp] Moved', movedToUnlinked, 'ungrouped instances to unlinked pool');
    }

    // Belt-and-suspenders: drop any unlinked instance whose points align with a
    // grouped instance on the same frame and camera.
    var extraDedup = 0;
    for (var [ddFrameIdx, ddFg] of session.frameGroups) {
        var ddGroups = session.instanceGroups.get(ddFrameIdx) || [];
        if (ddGroups.length === 0) continue;
        var groupedByCam = {};
        for (var ddGi = 0; ddGi < ddGroups.length; ddGi++) {
            for (var [ddCam, ddInst] of ddGroups[ddGi].instances) {
                if (!groupedByCam[ddCam]) groupedByCam[ddCam] = [];
                groupedByCam[ddCam].push(ddInst.toPointsArray());
            }
        }
        for (var [ddUlCam, ddUls] of ddFg.unlinkedInstances) {
            var camGrouped = groupedByCam[ddUlCam];
            if (!camGrouped || camGrouped.length === 0) continue;
            var keptUls = [];
            for (var ddUi = 0; ddUi < ddUls.length; ddUi++) {
                var dup = false;
                for (var ddGp = 0; ddGp < camGrouped.length; ddGp++) {
                    if (instanceMatchesPoints(ddUls[ddUi].instance, camGrouped[ddGp])) {
                        dup = true;
                        break;
                    }
                }
                if (dup) { extraDedup++; continue; }
                keptUls.push(ddUls[ddUi]);
            }
            ddFg.unlinkedInstances.set(ddUlCam, keptUls);
        }
    }
    if (extraDedup > 0) {
        console.log('[load-slp] Dropped', extraDedup, 'unlinked duplicates that matched grouped instances by position');
    }

    return { hasSessionData: hasSessionData };
}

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
        for (var slpSessIdx = 0; slpSessIdx < numSlpSessions; slpSessIdx++) {
        showLoading('Building session ' + (slpSessIdx + 1) + '/' + numSlpSessions + '...');
        await new Promise(function (r) { setTimeout(r, 0); });

        // 1. Build session from raw worker data
        var cameras = [];
        var videoIdxToCameraName = {};
        if (slpData.sessions && slpData.sessions.length > slpSessIdx) {
            var sessData = slpData.sessions[slpSessIdx];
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

        // Use per-session skeleton/tracks from lucid metadata if available,
        // otherwise fall back to global skeleton/tracks from SLP metadata.
        // ALWAYS take a fresh copy: tracks are per-session, so this session must
        // own its array. Without the copy, every session in a non-lucid SLP
        // shares `slpData.tracks` (and the maxTrack padding below mutates it),
        // so deleting a track in one session would hit all of them.
        // The poses this session shows: those on its own skeleton.
        var sessEntry = sessionSkeletonEntry(slpData, slpSessIdx);
        var sessFrames = sessEntry.frames;
        var totalFrames = sessFrames.length;
        var sessSkeleton = sessEntry === fileSkeletons(slpData)[0]
            ? skeleton : new Skeleton(sessEntry.name, sessEntry.nodes, sessEntry.edges);
        var sessTracks = slpData.tracks.length > 0 ? slpData.tracks.slice() : ['track_0'];
        var sessName = 'Session ' + (slpSessIdx + 1);
        // True when this session carries its OWN per-session track list (a lucid
        // multi-session project). In that case the worker's per-instance trackIdx
        // is a GLOBAL index into slpData.tracks and must be remapped to this
        // session's track index by NAME (see remapGlobalTrackToSession). For
        // non-lucid SLPs sessTracks IS the global list, so no remap is needed.
        var hasPerSessionTracks = false;
        // Session-scoped Visibility-panel state. Declared per iteration (`var`
        // is function-scoped and this is a session loop — without the explicit
        // reset a session lacking the keys would inherit the previous session's
        // values). Ingested right after the Session is constructed below.
        var earlyVisibility = null;

        if (slpData.sessions && slpData.sessions[slpSessIdx]) {
            var earlyMeta = slpData.sessions[slpSessIdx].metadata;
            if (earlyMeta && earlyMeta.lucid) {
                if (earlyMeta.lucid.sessionName) sessName = earlyMeta.lucid.sessionName;
                if (earlyMeta.lucid.skeleton) {
                    var sk = earlyMeta.lucid.skeleton;
                    sessSkeleton = new Skeleton(sk.name || 'skeleton', sk.nodes || [], sk.edges || []);
                }
                if (earlyMeta.lucid.tracks) {
                    sessTracks = earlyMeta.lucid.tracks.slice();
                    hasPerSessionTracks = true;
                }
                earlyVisibility = earlyMeta.lucid;
            }
        }

        // Build set of video indices that belong to this session
        var sessVideoIndices = new Set();
        for (var svk in videoIdxToCameraName) {
            sessVideoIndices.add(parseInt(svk));
        }
        var sessClaimed = videosClaimedBy(videoIdxToCameraName, cameras.length);
        sessClaimed.forEach(function (v) { claimedVideos.add(v); });

        // Another tool's edits to the tracks (file-edits.js): its names are the file's,
        // and the session's list must know them or its detections read as trackless.
        if (hasPerSessionTracks) {
            var usedFileTracks = new Set();
            for (var ufi = 0; ufi < totalFrames; ufi++) {
                var ufd = slpData.frames[ufi];
                if (sessVideoIndices.size > 0 && !sessVideoIndices.has(ufd.videoIdx)) continue;
                for (var uii = 0; uii < ufd.instances.length; uii++) {
                    usedFileTracks.add(ufd.instances[uii].trackIdx);
                }
            }
            var trackEdits = reconcileSessionTracks(sessTracks, slpData.tracks, usedFileTracks);
            if (trackEdits.edited) {
                console.log('[load-slp] tracks edited outside LUC3D; following the file, session', slpSessIdx);
                sessTracks = trackEdits.names.length ? trackEdits.names : ['track_0'];
                if (trackEdits.slotMap) remapFrameIdentityTrackSlots(earlyMeta.lucid, trackEdits.slotMap);
            }
        }

        // Ensure enough track slots for instances in this session. Only for
        // non-lucid SLPs, where the per-instance trackIdx is used as-is against
        // the global list. For lucid multi-session projects the per-instance
        // index is remapped to this session's tracks by NAME below, so the raw
        // (global) index must NOT pad this session's list — doing so fabricated
        // phantom "track_N" names (the deleted-track-in-another-session bug).
        if (!hasPerSessionTracks) {
            var maxTrack = 0;
            for (var fri = 0; fri < totalFrames; fri++) {
                var fd = sessFrames[fri];
                if (sessVideoIndices.size > 0 && !sessVideoIndices.has(fd.videoIdx)) continue;
                for (var ii = 0; ii < fd.instances.length; ii++) {
                    if (fd.instances[ii].trackIdx > maxTrack) maxTrack = fd.instances[ii].trackIdx;
                }
            }
            while (sessTracks.length <= maxTrack) sessTracks.push('track_' + sessTracks.length);
        }

        var session = new Session(cameras, sessSkeleton, sessTracks);
        session.name = sessName;
        noteVideoReaders(videoReaders, session, sessEntry, sessClaimed, videoIdxToCameraName, cameras);
        session.slpVideoByCamera = slpVideoByCamera(slpData.videos, videoIdxToCameraName);
        session.slpVideoFramesByCamera = slpVideoFramesByCamera(slpData.videos, videoIdxToCameraName);
        // The file's provenance (e.g. campy-live-export's records), written back on save.
        session.fileProvenance = fileSessionProvenance(slpData.provenance,
            fileSessionNames(slpData.sessions), slpSessIdx);
        // What the file says about each camera's video, for a save with none loaded.
        session.fileVideos = new Map();
        for (var fvk in videoIdxToCameraName) {
            var fileVideo = slpData.videos[parseInt(fvk)];
            if (fileVideo && !fileVideo.embedded) session.fileVideos.set(videoIdxToCameraName[fvk], fileVideo);
        }
        readVisibilityMetadata(session, earlyVisibility);
        readOutlineFlagsMetadata(session, earlyVisibility);   // flags on bad outlines
        // Temporal Smoothing's last run (the groups' sources come with the 3D).
        readSmoothingMetadata(session, earlyVisibility);
        // Define Planes state — pool/planes/origin from the first session that
        // carries them, this session's per-view 2D onto this session. A session
        // with other planes (one a save kept whole from a file added to this
        // project) names other nodes by the same ids: its 2D would land on them.
        var sessPlaneConflict = planeMetadataConflict(earlyVisibility);
        if (sessPlaneConflict) {
            console.warn('[load-slp] not reading the plane state of session "' + sessName + '" — ' + sessPlaneConflict);
            session.planePlacements = new Map();
            planeConflictSessions.push(sessName);
        } else {
            readPlaneMetadata(session, earlyVisibility);
        }

        // Populate FrameGroups from worker's frames array (yield every 20K for UI)
        var BATCH = 20000;
        for (var fi = 0; fi < totalFrames; fi++) {
            var fd2 = sessFrames[fi];

            // Skip frames that don't belong to this session's cameras
            if (sessVideoIndices.size > 0 && !sessVideoIndices.has(fd2.videoIdx)) continue;

            var camName = videoIdxToCameraName[fd2.videoIdx];
            if (!camName && cameras.length > 0) {
                // No camera at this index: wrapping round would merge this
                // video's poses into another camera's. Kept aside after the loop.
                if (fd2.videoIdx >= cameras.length) continue;
                camName = cameras[fd2.videoIdx].name;
            }
            if (!camName) camName = 'cam_' + fd2.videoIdx;

            var fg = session.frameGroups.get(fd2.frameIdx);
            if (!fg) {
                fg = new FrameGroup(fd2.frameIdx);
                session.addFrameGroup(fg);
            }
            for (var ii2 = 0; ii2 < fd2.instances.length; ii2++) {
                var instData = fd2.instances[ii2];
                // For lucid multi-session projects, translate the GLOBAL track
                // index to this session's track index by NAME (tracks are
                // per-session). Non-lucid SLPs use the index as-is.
                var rawTi = hasPerSessionTracks
                    ? remapGlobalTrackToSession(instData.trackIdx, slpData.tracks, session.tracks)
                    : instData.trackIdx;
                var resolvedTi = resolveImportTrackIdx(session, rawTi, instData.type);
                var inst = new Instance(
                    instData.points,
                    resolvedTi,
                    instData.type || 'user',
                    instData.score || 0
                );
                if (instData.occluded) inst.setOccludedFrom(instData.occluded);
                if (instData.pointScores) inst.setPointScores(instData.pointScores);
                if (instData.trackingScore) inst.trackingScore = instData.trackingScore;
                if (instData.fileLabels) inst.fileLabels = instData.fileLabels;
                // Rebuild the occlusion flag for a user label whose occluded
                // node was saved as finite-xy + not-visible. Grouped instances
                // get their explicit nulledNodes back from metadata below (and
                // this pass-1 copy is then replaced); an UNLINKED user label has
                // no such metadata, so this is the only place its occlusion is
                // restored.
                var _nn = nulledNodesFromOcclusion(instData.points, instData.occluded, inst.type);
                if (_nn) inst.nulledNodes = _nn;
                fg.addInstance(camName, inst);
            }
            if (fi > 0 && fi % BATCH === 0) {
                showLoading('Building session (' + fi.toLocaleString('en-US') + '/' + totalFrames.toLocaleString('en-US') + ')...');
                await new Promise(function (r) { setTimeout(r, 0); });
            }
        }

        // Restore identities + InstanceGroup grouping + per-instance
        // nulledNodes/occlusion + 3D points from the SLP's sessions_json, then
        // move ungrouped instances to the unlinked pool. Shared with the
        // session-folder single-SLP loader (see restoreGroupingAndUnlink).
        await restoreGroupingAndUnlink(session, slpData, slpSessIdx,
            { onProgress: function (msg) { showLoading(msg); }, batch: BATCH });

        // A session's stored 3D is all this load keeps: no reprojections, no
        // reprojected instances, no per-frame `triangulationResults`. It used
        // to reproject every group into every camera and score it here — ~75 KB
        // per frame per animal on a 17-camera, 34-node project, so an eager
        // 36,000-frame project spent gigabytes of the renderer's ~4 GB heap on
        // frames nobody had looked at. `ui/rendering.js`'s reprojection fill
        // now derives a frame's when it is shown, from this same stored 3D
        // (`reprojectStoredPoints3d`), and keeps at most DERIVED_FRAMES_KEEP
        // frames' worth. The restore marked every group's 3D as read from the
        // file (`markPoints3dFromFile`), so the fill reprojects it even with a
        // reprojection-error threshold set — it never re-solves the file's 3D.
        var sessionHas3d = false;
        for (var [, groups3d] of session.instanceGroups) {
            for (var g3d of groups3d) {
                if (someValidPoint3d(g3d.points3d)) {
                    sessionHas3d = true;
                    g3d.markClean();
                }
            }
        }
        session.triangulationResults = new Map();
        lastSessionHas3d = sessionHas3d && session.cameras.length >= 2;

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
            if (slpParentFilesMap && slpParentFilesMap.has(currentSessName)) {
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
                    for (var cmi in videoIdxToCameraName) {
                        var camN = videoIdxToCameraName[cmi];
                        var vMeta = slpData.videos[cmi];
                        if (!vMeta) continue;
                        var refPath = vMeta.sourceFilename || vMeta.filename || '';
                        if (refPath === '.') continue;
                        var refBase = refPath.replace(/^.*[\/\\]/, '').replace(/\.[^.]+$/, '').toLowerCase();
                        if (mStem.toLowerCase() === refBase || mStem.toLowerCase().indexOf(refBase) >= 0) return camN;
                    }
                    return null;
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

        } // end session loop

        // Set active session to the first one
        if (state.sessions.length > 0) {
            state.activeSessionIdx = 0;
            state.session = state.sessions[0];
            // Poses on a video no session names, or on a skeleton their session
            // does not show: not shown, kept for the save.
            var firstEntry = sessionSkeletonEntry(slpData, 0);
            keepOutsideFrames(state.sessions[0], Object.assign({}, slpData, { frames: firstEntry.frames }), claimedVideos);
            keepOtherSkeletonFrames(slpData, videoReaders, state.sessions[0], firstEntry);
            // Suggestions likewise. A session whose videos failed to load is gone.
            keepSuggestions(slpData, openedSessions.filter(function (o) { return state.sessions.indexOf(o.session) >= 0; }));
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

        // The same video again (Load SLP once more on a one-video file whose camera
        // this session already has, e.g. to attach the video after continuing
        // without one): never add its camera a second time — the renamed copy
        // made a one-camera session a two-camera one. If that camera has no
        // video yet, only ask for it (below); its detections are already here.
        // A file with several cameras is added as before, same-named cameras as
        // `<name>_2` copies.
        var incomingVideos = cameras.length === 1 ? slpVideoByCamera(slpData.videos, videoIdxToCameraName) : {};
        var alreadyIn = camerasAlreadyInSession(state.session, incomingVideos);
        // A camera whose video matches only by its file name (a saved project keeps a video as picked, often just
        // its name; campy names every video 0.mp4) may be the same video or another camera's: ask, never guess.
        var perhaps = camerasPerhapsInSession(state.session, incomingVideos,
            slpVideoFramesByCamera(slpData.videos, videoIdxToCameraName)).filter(function (c) { return alreadyIn.indexOf(c) < 0; });
        if (perhaps.length) {
            hideLoading();
            var addAnyway = await confirmSameNamedVideo(perhaps.map(function (c) {
                return { camera: c, have: (state.session.slpVideoByCamera || {})[c] || '', incoming: incomingVideos[c] };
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
        if (attachOnly) console.log('[add-slp] already in this session, asking only for the video of:', alreadyIn);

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
                        for (var arvi = 0; !amvCam && arvi < addSlpVideoRefs.length; arvi++) {
                            var aRefName = addSlpVideoRefs[arvi];
                            if (!aRefName) continue;
                            var aRefStem = aRefName.replace(/\.[^.]+$/, '').toLowerCase();
                            if (amvFile.name.toLowerCase() === aRefName.toLowerCase() ||
                                amvStemLower === aRefStem ||
                                amvStemLower.indexOf(aRefStem) >= 0 ||
                                aRefStem.indexOf(amvStemLower) >= 0) {
                                if (videoIdxToCameraName[arvi]) {
                                    amvCam = videoIdxToCameraName[arvi];
                                }
                                var amvMeta = slpData.videos[arvi];
                                if (amvMeta) {
                                    var amvOrigPath = amvMeta.sourceFilename || amvMeta.filename || null;
                                    if (amvOrigPath && amvOrigPath !== '.') amvMatchedVideoPath = amvOrigPath;
                                }
                                break;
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
                        // Fallback: substring match between video name and camera name
                        if (!amvCam) {
                            for (var aci4 = 0; aci4 < cameras.length; aci4++) {
                                var aci4Lower = cameras[aci4].name.toLowerCase();
                                var aci4Used = state.videoFiles.some(function (o) { return o.assignedCamera === cameras[aci4].name; });
                                if (aci4Used) continue;
                                if (amvStemLower.indexOf(aci4Lower) >= 0 || aci4Lower.indexOf(amvStemLower) >= 0) {
                                    amvCam = cameras[aci4].name;
                                    console.log('[add-slp] Substring-matched video "' + amvStem + '" to camera "' + amvCam + '"');
                                    break;
                                }
                            }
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
            setStatus('Already in this session: ' + alreadyIn.join(', ') + ' (its detections were not added again)' +
                (attached.length ? '; attached its video' : '; no video attached'), attached.length ? 'success' : 'warning');
        } else {
            var addOutsideNote = outsideFramesNote(lazyLoader ? lazyLoader.outsideFrameCounts() : keptOutsideCounts(state.session));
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
