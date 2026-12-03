// ui/export-modals.js — Pass 3g extraction
//
// Hosts:
//   - Group-by-Track / Group-by-Identity bulk-triangulation flows.
//   - SLP per-session and SLP all-sessions export modals.
//   - Multi-frame triangulation modal + worker.
//   - JSON labels export + H5 export wrappers.
//
// Extracted from app.js per the consolidated Pass 3 plan, Module 13.

import { noteProgress } from './progress-delta.js?v=1731a8629780';
import { state, viewport3d, timeline, getActiveSession } from './app-state.js?v=1731a8629780';
import { InstanceGroup, UnlinkedInstance, pooledPoints3d } from '../pose/pose-data.js?v=1731a8629780';
import {
    triangulateAndReproject,
    frameHasGroupedUserInstances,
    loadAllLazyFrames,
    triangulateMultiFrameInstances,
    sessionHasCalibration,
    showCalibrationRequiredPopup,
    getInstanceGroupsForFrame,
    sweepLazyFrameWindows,
    resolveTriangulationMethod,
    findEquivalentPriorGroup,
    adoptPrior3d,
    triangulationSettingsKey,
    triangulationMethodLabel,
    dropAllDerivedTriangulationState,
} from '../pose/triangulation.js?v=1731a8629780';
import { Viewport3D } from './viewport3d.js?v=1731a8629780';
import { getTrackColor, getGroupColor } from './overlays.js?v=1731a8629780';
import { drawAllOverlays, setReprojErrorVisible, showReprojectionsOnly, REPROJ_ONLY_NOTE } from './rendering.js?v=1731a8629780';
import { updateInfoPanel } from './info-panel.js?v=1731a8629780';
import { showLoading, hideLoading, setStatus } from '../import-export/save-load.js?v=1731a8629780';
import { showLoadingProgress, yieldToPaint, createProgressPacer } from './loading-overlay.js?v=1731a8629780';
import { createGroupSolver } from '../pose/triangulation-pool.js?v=1731a8629780';
import {
    exportSlpClientSide,
    exportSlpMultiSession,
    exportCamerasSlpStreaming,
    exportCamerasInWorkers,
    cameraExportUsesEagerBuild,
    cameraExportUsesSweep,
    cameraExportUsesLazyRewrite,
    findSkeletonMismatch,
    buildPoints3dH5,
    buildReprojH5,
} from '../import-export/file-io.js?v=1731a8629780';

// Pass 3i-3: update3DViewport moved to pose/initialization.js.
import { update3DViewport } from '../pose/initialization.js?v=1731a8629780';
import { createMp4Writer, videoEncodingAvailable } from './video-encode.js?v=1731a8629780';
import { fileSystemAccessHint } from './browser-hints.js?v=1731a8629780';
import { pickExportFolder } from '../loading/folder-picker-start.js?v=1731a8629780';
import { chooseProofreadSource, proofreadSlpName } from '../loading/percam-slp-choice.js?v=1731a8629780';
import { noteTriangulateRunMarked, markTriangulatedGroups } from '../pose/run-state.js?v=1731a8629780';
// The two video-export modals share ONE set of quality tiers, one bitrate
// formula, one H.264 level table and one streaming threshold. They used to keep
// private copies of all four and had silently drifted apart (a 2x bitrate floor
// gap at the smallest tier, and two disagreeing level tables).
import {
    RES_PRESETS, bitrateFor, estimatedBytes, h264CodecFor, shouldStreamToDisk,
} from './overlay-export-layout.js?v=1731a8629780';

// ============================================
// Group by Track & Triangulate All
// ============================================

/**
 * Group all instances by trackIdx across cameras, then triangulate.
 * For each frame:
 *   1. Collect all instances (grouped + unlinked) across all cameras
 *   2. Group by trackIdx — same trackIdx from different cameras = same identity
 *   3. Replace existing InstanceGroups with the track-based groups
 *   4. Triangulate each group
 *
 * NOTE (cross-camera trackIdx): this ASSUMES `trackIdx` corresponds across cameras
 * (step 2). That holds only when the per-camera tracks were produced by a cross-view
 * tracker that wrote consistent ids across views. Per-camera prediction `.slp` files
 * (the lazy `SioLazyLoader` case) are tracked INDEPENDENTLY, so their ids do NOT
 * correspond and this would mis-group — use Group-by-Identity there instead. See
 * `scratch/cross-camera-trackidx.md`.
 */
export function showGroupByTrackModal() {
    if (!state.session) {
        setStatus('No session loaded', 'warning');
        return;
    }
    if (state.session.cameras.length < 2) {
        setStatus('Need at least 2 cameras for triangulation', 'warning');
        return;
    }

    var session = state.session;

    if (!session.trustTracks) {
        console.log('[group-by-track] Running with trustTracks OFF — tracks used for grouping but not marked as trusted');
    }

    // Scan all frames to gather per-track stats
    var trackStats = {};  // trackIdx -> { frames: Set, cameras: Set, nodeCount }
    var numNodes = session.skeleton.nodes.length;
    var statLoader = session.lazyLoader;
    if (statLoader && typeof statLoader.forEachInstanceRow === 'function') {
        // luc3d #195: read the persistent columnar track column, not
        // `session.frameGroups`. Resident frames are a handful on a lazily
        // reopened project (measured 31 of 180,210), so the old loop reported
        // "track_0: 31 frames" for a track present on all 180,210 — a wildly
        // misleading preview for a destructive grouping operation.
        // `forEachInstanceRow` visits every instance row without materializing a
        // single frame, so this is both complete and allocation-free apart from
        // the per-track sets below (frame indices must be de-duplicated across
        // cameras, and the modal only reads their `.size`).
        statLoader.forEachInstanceRow(function (camName, frameIdx, trk) {
            if (trk == null || trk < 0) return;
            if (!trackStats[trk]) trackStats[trk] = { frames: new Set(), cameras: new Set(), nodeCount: numNodes };
            trackStats[trk].frames.add(frameIdx);
            trackStats[trk].cameras.add(camName);
        });
    } else {
        for (var [frameIdx, fg] of session.frameGroups) {
            // Grouped instances
            for (var [camName, instances] of fg.instances) {
                for (var ii = 0; ii < instances.length; ii++) {
                    var tid = instances[ii].trackIdx;
                    if (tid == null || tid < 0) continue;
                    if (!trackStats[tid]) trackStats[tid] = { frames: new Set(), cameras: new Set(), nodeCount: numNodes };
                    trackStats[tid].frames.add(frameIdx);
                    trackStats[tid].cameras.add(camName);
                }
            }
            // Unlinked instances
            for (var [camName2, ulList] of fg.unlinkedInstances) {
                for (var ui = 0; ui < ulList.length; ui++) {
                    var tid2 = ulList[ui].instance.trackIdx;
                    if (tid2 == null || tid2 < 0) continue;
                    if (!trackStats[tid2]) trackStats[tid2] = { frames: new Set(), cameras: new Set(), nodeCount: numNodes };
                    trackStats[tid2].frames.add(frameIdx);
                    trackStats[tid2].cameras.add(camName2);
                }
            }
        }
    }

    var trackIndices = Object.keys(trackStats).map(Number).sort(function (a, b) { return a - b; });
    if (trackIndices.length === 0) {
        setStatus('No tracks found in session', 'warning');
        return;
    }

    // Build modal
    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';

    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal';
    modal.style.minWidth = '500px';

    // Track rows
    var trackRows = '';
    for (var ti = 0; ti < trackIndices.length; ti++) {
        var tIdx = trackIndices[ti];
        var tName = session.tracks[tIdx] || ('track_' + tIdx);
        var stats = trackStats[tIdx];
        trackRows +=
            '<tr class="gbt-track-row" data-idx="' + tIdx + '">' +
            '<td><input type="checkbox" class="gbt-track-cb" data-idx="' + tIdx + '" checked></td>' +
            '<td>' + tName + '</td>' +
            '<td>' + stats.nodeCount + ' nodes</td>' +
            '<td>' + stats.frames.size.toLocaleString('en-US') + '</td>' +
            '<td>' + stats.cameras.size + '</td>' +
            '</tr>';
    }

    // Camera rows
    var camRows = '';
    for (var ci = 0; ci < session.cameras.length; ci++) {
        var cam = session.cameras[ci];
        camRows +=
            '<tr class="gbt-cam-row" data-name="' + cam.name + '">' +
            '<td><input type="checkbox" class="gbt-cam-cb" data-name="' + cam.name + '" checked></td>' +
            '<td>' + cam.name + '</td>' +
            '</tr>';
    }

    modal.innerHTML =
        '<h3>Group by Track &amp; Triangulate</h3>' +
        '<div style="margin-bottom:12px;">' +
        '<label style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:var(--text-muted);">Tracks</label>' +
        '<div class="slp-export-table-container" style="max-height:200px;margin-top:4px;">' +
        '<table class="data-table">' +
        '<thead><tr><th style="width:30px;"></th><th>Name</th><th>Skeleton</th><th>Frames</th><th>Cameras</th></tr></thead>' +
        '<tbody>' + trackRows + '</tbody>' +
        '</table>' +
        '</div>' +
        '</div>' +
        '<div style="margin-bottom:12px;">' +
        '<label style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:var(--text-muted);">Cameras</label>' +
        '<div class="slp-export-table-container" style="max-height:160px;margin-top:4px;">' +
        '<table class="data-table">' +
        '<thead><tr><th style="width:30px;"></th><th>Name</th></tr></thead>' +
        '<tbody>' + camRows + '</tbody>' +
        '</table>' +
        '</div>' +
        '</div>' +
        '<div class="gbt-progress" style="display:none;margin-bottom:12px;">' +
        '<div class="progress-label" id="gbtProgressLabel">0 / 0 frames</div>' +
        '<div class="progress-bar-track"><div class="progress-bar-fill" id="gbtProgressFill" style="width:0%"></div></div>' +
        '</div>' +
        '<div class="modal-actions">' +
        '<button id="gbtCancel">Cancel</button>' +
        '<button class="primary" id="gbtGo">Triangulate</button>' +
        '</div>';

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    // Row click toggles checkbox
    modal.querySelectorAll('.gbt-track-row').forEach(function (row) {
        row.addEventListener('click', function (ev) {
            if (ev.target.tagName === 'INPUT') return;
            var cb = row.querySelector('.gbt-track-cb');
            cb.checked = !cb.checked;
        });
    });
    modal.querySelectorAll('.gbt-cam-row').forEach(function (row) {
        row.addEventListener('click', function (ev) {
            if (ev.target.tagName === 'INPUT') return;
            var cb = row.querySelector('.gbt-cam-cb');
            cb.checked = !cb.checked;
        });
    });

    // Cancel
    document.getElementById('gbtCancel').addEventListener('click', function () {
        overlay.remove();
    });

    // Go
    document.getElementById('gbtGo').addEventListener('click', async function () {
        var selTracks = [];
        modal.querySelectorAll('.gbt-track-cb:checked').forEach(function (cb) {
            selTracks.push(parseInt(cb.getAttribute('data-idx')));
        });
        var selCams = [];
        modal.querySelectorAll('.gbt-cam-cb:checked').forEach(function (cb) {
            selCams.push(cb.getAttribute('data-name'));
        });

        if (selTracks.length === 0) {
            setStatus('Select at least one track', 'warning');
            return;
        }
        if (selCams.length < 2) {
            setStatus('Select at least 2 cameras for triangulation', 'warning');
            return;
        }

        // Disable controls, show progress
        document.getElementById('gbtGo').disabled = true;
        document.getElementById('gbtGo').textContent = 'Working...';
        modal.querySelector('.gbt-progress').style.display = '';

        try {
            await groupByTrackAndTriangulateAll(selTracks, selCams);
        } catch (err) {
            console.error('[group-by-track] Error:', err);
            setStatus('Triangulation error: ' + err.message, 'error');
        }

        overlay.remove();
    });
}

// ============================================
// Group by Identity & Triangulate All
// ============================================

/**
 * Thin wrapper over the shared `sweepLazyFrameWindows` (luc3d #195).
 *
 * This used to be a full third copy of the hydrate-window/process/release
 * mechanics — identical to `sweepTrackAllFrames` in `pose/tracker.js` and to the
 * windowing inlined in `triangulateAllFrames`. Consolidated so the memory
 * behaviour of every bulk sweep is defined in exactly one place; kept as a named
 * local so this module's call sites read unchanged.
 */
async function sweepTriangulationFrames(session, onFrame, opts) {
    return await sweepLazyFrameWindows(session, onFrame, opts);
}

/**
 * `onFrame`, then `afterFrame(frameIdx)` on every path out of it (each early
 * return included), for per-frame bookkeeping that must see every visited
 * frame: here, marking the frame's 3D for the Triangulate button as the run
 * goes (`markTriangulatedGroups`, pose/run-state.js) instead of in one walk
 * over every group at the end.
 */
function withAfterFrame(onFrame, afterFrame) {
    return function (frameIdx, fg) {
        var r = onFrame(frameIdx, fg);
        afterFrame(frameIdx);
        return r;
    };
}

/**
 * Bulk-group by identity, then triangulate every group.
 *
 * @param {'ba'|'dlt'} [explicitMethod] - the method the user explicitly asked
 *   for, when they did. "Triangulate All ▸ DLT" routes here and passes `'dlt'`,
 *   so an explicit pick stays honest. Omitted (Tracks ▸ Group by Identity) means
 *   "use my configured default" — Settings ▸ Triangulation Wizard. Either way the
 *   resulting method GOVERNS the whole sweep: with Bundle Adjustment selected,
 *   every group ends up with BA 3D, including groups that already held valid DLT
 *   3D with unchanged membership (see `adoptPrior3d`).
 */
export async function groupByIdentityAndTriangulateAll(explicitMethod) {
    if (!sessionHasCalibration()) {
        showCalibrationRequiredPopup();
        return;
    }
    var session = getActiveSession();
    if (!session) {
        setStatus('No session loaded', 'warning');
        return;
    }
    if (session.cameras.length < 2) {
        setStatus('Need at least 2 cameras', 'warning');
        return;
    }
    if (session.identities.length === 0) {
        setStatus('No identities assigned yet — run Track Frame or Track All first', 'warning');
        return;
    }

    var cameras = session.cameras;
    var totalFrames = session.lazyLoader ? session.lazyLoader.nFrames : session.frameGroups.size;
    if (totalFrames === 0) {
        setStatus('No frames', 'warning');
        return;
    }

    // THE governing method for this whole sweep: an explicit user pick if there
    // was one, else Settings ▸ Triangulation Wizard. Named in the progress text
    // and the final status line so the method (and therefore its cost — BA runs
    // ~3x-6x DLT per group) is visible rather than a surprise.
    var prefMethod = explicitMethod
        ? (explicitMethod === 'ba' ? 'ba' : 'dlt')
        : resolveTriangulationMethod(null);

    // A lazy session the sweep cannot window materializes every frame first
    // (`sweepLazyFrameWindows`' non-windowed branch) — a labelled stage of its own.
    var gLoader = session.lazyLoader;
    var gSteps = (gLoader && !(gLoader.isSync && typeof gLoader.releaseWindow === 'function')) ? 2 : 1;
    var gMethodLabel = triangulationMethodLabel(prefMethod);
    if (gSteps === 2) {
        showLoadingProgress('Loading frames', 0, totalFrames, { step: 1, steps: gSteps });
    } else {
        showLoadingProgress('Grouping & triangulating', 0, totalFrames,
            { step: 1, steps: 1, detail: gMethodLabel });
    }
    await yieldToPaint();

    var totalGrouped = 0;
    var totalTriangulated = 0;
    // 3D provenance, reported at the end: groups whose existing 3D was reused
    // as-is vs. groups that genuinely had to be solved, and with what.
    var reused3d = 0, solvedBa = 0, solvedDlt = 0;
    // Solves run on the worker pool (pose/triangulation-pool.js); the regrouping
    // itself stays on the main thread. Results land in submission order.
    var gSolver = createGroupSolver(cameras,
        { method: prefMethod, triangulateOnly: true, expectedGroups: totalFrames });
    var gSettingsKey = triangulationSettingsKey(cameras);
    function applyIdentitySolve(group, triResult) {
        group.points3d = pooledPoints3d(triResult.points3d);   // slab-pooled (pose-data.js)
        group.triangulationMethod = triResult.method;
        group.solveSettings = gSettingsKey;
        if (triResult.method === 'ba') solvedBa++; else solvedDlt++;
    }

    // Memory-bounded sweep over every frame (windows + release on lazy sessions),
    // replacing the old loadAllLazyFrames-then-iterate path that re-OOMed.
    var processedFrames;
    try {
    processedFrames = await sweepTriangulationFrames(session, withAfterFrame(function (frameIdx, fg) {
        // `fg` is undefined for a frame that has 3D grouping but no resident 2D
        // (the sweep's contract — see `sweepLazyFrameWindows`). Without this guard
        // the very next line throws a TypeError, which aborts the whole operation
        // PART-WAY THROUGH — after step 2 below has already deleted the
        // instanceGroups of every frame processed so far. Losing 3D on an
        // arbitrary prefix of the project is the worst possible failure here.
        if (!fg) return;

        // 1. Collect all instances, bucket by identityId
        //    identityId -> { camName -> Instance }
        var idBuckets = {};
        // Instances whose own identity resolved on this frame (step 1b must not
        // move them into another identity's group).
        var labelled = new Set();

        // Collect ALL instances (with or without identity)
        var allInstancesByCam = {};  // camName -> Instance[]

        // From grouped instances
        for (var [camName, instances] of fg.instances) {
            for (var ii = 0; ii < instances.length; ii++) {
                var inst = instances[ii];
                if (!allInstancesByCam[camName]) allInstancesByCam[camName] = [];
                allInstancesByCam[camName].push(inst);

                var identityId = session.getIdentityIdForTrack(camName, inst.trackIdx, frameIdx);
                if (identityId == null) continue;
                labelled.add(inst);
                if (!idBuckets[identityId]) idBuckets[identityId] = {};
                if (!idBuckets[identityId][camName]) idBuckets[identityId][camName] = inst;
            }
        }

        // From unlinked instances
        for (var [camName2, ulList] of fg.unlinkedInstances) {
            for (var ui = 0; ui < ulList.length; ui++) {
                var ulInst = ulList[ui].instance;
                if (!allInstancesByCam[camName2]) allInstancesByCam[camName2] = [];
                allInstancesByCam[camName2].push(ulInst);

                // Unlinked rows take the UNLINKED resolver — a trackless one
                // keeps its identity on the instance, not in the trackIdx-keyed
                // map (luc3d #201) — so grouping by identity can re-form
                // exactly what an ungroup took apart.
                var identityId2 = session.getIdentityIdForUnlinkedInstance
                    ? session.getIdentityIdForUnlinkedInstance(camName2, ulInst, frameIdx)
                    : session.getIdentityIdForTrack(camName2, ulInst.trackIdx, frameIdx);
                if (identityId2 == null) continue;
                labelled.add(ulInst);
                if (!idBuckets[identityId2]) idBuckets[identityId2] = {};
                if (!idBuckets[identityId2][camName2]) idBuckets[identityId2][camName2] = ulInst;
            }
        }

        // 1b. IDENTITY FALLBACK + DESTRUCTION GUARD (the "Triangulate All deleted
        //     my 3D" bug). Step 2 below deletes this frame's instanceGroups —
        //     and with them their `points3d` — BEFORE knowing whether step 3 can
        //     rebuild anything. Step 3 only builds a group when
        //     `getIdentityIdForTrack(cam, inst.trackIdx, frameIdx)` resolves on
        //     >= 2 cameras. On a reopened project that lookup can come back null
        //     for every instance (identity is carried on `group.identityId`, and
        //     the per-frame track->identity entries do not necessarily key by the
        //     trackIdx the rehydrated instances carry), so the frame lost all of
        //     its 3D, IDs and reprojections and got nothing back. Measured on the
        //     real 180,210-frame project: groups 3 -> 0 on every probe frame.
        //
        //     So: (a) fall back to the identity already recorded on the existing
        //     group for that instance, which is the same identity this operation
        //     is trying to group by; and (b) if after that NOTHING would be
        //     rebuilt, leave the frame completely alone rather than emptying it.
        //     Grouping that cannot improve a frame must not destroy it.
        //
        //     (a) takes ONLY an instance whose own identity did not resolve, and
        //     each such instance once. An instance whose per-frame identity
        //     resolved is already in its own bucket: an identity edit in one
        //     camera leaves the old group holding it, and filling the old
        //     identity's gap with it put ONE pose into TWO groups, whose 3D then
        //     missed its own animal by hundreds of pixels (camera seeing one of two
        //     mice: every frame of the stretch, and undoing the edit kept it).
        var _existing = session.instanceGroups.get(frameIdx);
        if (_existing && _existing.length) {
            var _filled = new Set();
            for (var _eg = 0; _eg < _existing.length; _eg++) {
                var _grp = _existing[_eg];
                if (_grp.identityId == null || _grp.identityId < 0) continue;
                for (var [_ecam, _einst] of _grp.instances) {
                    if (!_einst || labelled.has(_einst) || _filled.has(_einst)) continue;
                    // Only fills gaps — a resolvable per-frame identity still wins.
                    if (!idBuckets[_grp.identityId]) idBuckets[_grp.identityId] = {};
                    if (!idBuckets[_grp.identityId][_ecam]) {
                        idBuckets[_grp.identityId][_ecam] = _einst;
                        _filled.add(_einst);
                    }
                }
            }
        }
        var _wouldBuild = 0;
        for (var _bk in idBuckets) {
            if (Object.keys(idBuckets[_bk]).length >= 2) _wouldBuild++;
        }
        if (_wouldBuild === 0) {
            if (_existing && _existing.length) {
                console.warn('[groupByIdentity] frame ' + frameIdx + ': no identity resolved on >=2 ' +
                    'cameras; keeping the ' + _existing.length + ' existing group(s) rather than deleting them.');
            }
            return;
        }

        // 2. Clear existing groups and instances for this frame
        session.instanceGroups.delete(frameIdx);
        for (var [cn] of fg.instances) fg.instances.set(cn, []);
        for (var [cn2] of fg.unlinkedInstances) fg.unlinkedInstances.set(cn2, []);

        // Re-add instances. Grouping is by identity, so instances the tracker
        // explicitly marked "no identity" (-1) cannot join a group — they stay
        // in the unlinked/ungrouped pool (visible under "Ungrouped Instances")
        // rather than being silently re-linked. Everything else is re-added as
        // linked so the identity buckets below can form their groups.
        for (var cn3 in allInstancesByCam) {
            for (var ai = 0; ai < allInstancesByCam[cn3].length; ai++) {
                var reInst = allInstancesByCam[cn3][ai];
                if (session.isExplicitNoIdentity &&
                    session.isExplicitNoIdentity(cn3, reInst.trackIdx, frameIdx)) {
                    fg.addUnlinkedInstance(cn3, new UnlinkedInstance(reInst, cn3));
                } else {
                    fg.addInstance(cn3, reInst);
                }
            }
        }

        // 3. Create InstanceGroups from identity buckets
        for (var idStr in idBuckets) {
            var identityId3 = parseInt(idStr);
            var bucket = idBuckets[idStr];
            var camNames = Object.keys(bucket);

            if (camNames.length < 2) continue;

            // Create InstanceGroup
            var groupId = session.instanceGroups.size + totalGrouped;
            var trackIdx = bucket[camNames[0]].trackIdx;
            var group = new InstanceGroup(groupId, identityId3);

            for (var ci2 = 0; ci2 < camNames.length; ci2++) {
                group.addInstance(camNames[ci2], bucket[camNames[ci2]]);
            }

            // Add to session
            if (!session.instanceGroups.has(frameIdx)) {
                session.instanceGroups.set(frameIdx, []);
            }
            session.instanceGroups.get(frameIdx).push(group);

            // 3D: ADOPT rather than re-solve when this rebuild reproduced a group
            // that already existed with identical membership AND whose 3D was
            // already produced by `prefMethod` — i.e. when re-solving would be a
            // provable no-op. Everything else is solved with `prefMethod`.
            //
            // This used to unconditionally re-solve with the DEFAULT option, i.e.
            // DLT, and stamp `triangulationMethod = 'dlt'`, regardless of the
            // user's setting. Running "Group by Identity" (or Triangulate All ▸
            // DLT, which routes here) after a BA Triangulate All therefore
            // silently downgraded the whole project's 3D to DLT — and save/export
            // read `group.points3d`, so the exported file stopped matching what
            // the user had computed and was looking at.
            var prior = findEquivalentPriorGroup(_existing, group);
            if (adoptPrior3d(group, prior, prefMethod, gSettingsKey)) {
                reused3d++;
            } else {
                // Still `triangulateOnly` (reprojections are recomputed on demand
                // when drawing); that skips the reprojection/error passes, not the
                // solve, so BA still runs when BA is what was asked for. Solved on
                // the worker pool (bit-identical; applied in submission order).
                gSolver.submit(group, cameras, applyIdentitySolve.bind(null, group));
            }
            group.markClean();

            totalGrouped++;
            totalTriangulated++;
        }
        return gSolver.throttle();

    }, function (frameIdx) {
        // After the frame's solves land (results apply in submission order).
        gSolver.mark(function () { markTriangulatedGroups(session.instanceGroups.get(frameIdx)); });
    }), {
        onLoadProgress: function (done, total) {
            showLoadingProgress('Loading frames', done, total, { step: 1, steps: gSteps });
        },
        onProgress: function (done, total) {
            showLoadingProgress('Grouping & triangulating', done, total, {
                step: gSteps, steps: gSteps,
                detail: gMethodLabel + ' · ' + reused3d.toLocaleString() + ' existing solutions kept' +
                    (gSolver.parallel ? ' · ' + gSolver.workers + ' workers' : ''),
            });
        },
    });
    await gSolver.finish();
    noteTriangulateRunMarked(session);   // Triangulate turns blue (ui/run-buttons.js); frames marked as they landed
    } catch (e) {
        gSolver.cancel();
        throw e;
    }

    hideLoading();
    setReprojErrorVisible(true, { checkBoxes: false });
    var reprojOnly = showReprojectionsOnly();   // #243: proofreading comes next
    drawAllOverlays(state.currentFrame);
    // Populate the 3D viewer for the current frame. Without this, "Triangulate
    // All" (which routes here when identities exist) triangulated every frame
    // but never refreshed the 3D viewport, leaving it empty — unlike single
    // "Triangulate", which calls update3DViewport(frameIdx) at its tail.
    update3DViewport(state.currentFrame);
    updateInfoPanel();
    // Name the 3D's provenance so a run that kept BA solutions can't be mistaken
    // for one that silently re-solved them with DLT.
    setStatus('Grouped ' + totalGrouped + ' identity groups, triangulated ' +
        totalTriangulated.toLocaleString('en-US') + ' across ' + processedFrames.toLocaleString('en-US') + ' frames via ' +
        triangulationMethodLabel(prefMethod) + ' (' +
        reused3d.toLocaleString() + ' kept existing 3D, ' +
        solvedBa.toLocaleString() + ' solved via Refined, ' +
        solvedDlt.toLocaleString() + ' via DLT)' + (reprojOnly ? REPROJ_ONLY_NOTE : ''), 'success');
    console.log('[groupByIdentity] 3D provenance: reused', reused3d,
        '| solved BA', solvedBa, '| solved DLT', solvedDlt);
}


async function groupByTrackAndTriangulateAll(selectedTrackIndices, selectedCameraNames) {
    if (!state.session) {
        setStatus('No session loaded', 'warning');
        return;
    }
    if (!sessionHasCalibration()) {
        showCalibrationRequiredPopup();
        return;
    }

    var allCameras = state.session.cameras;
    // Filter cameras if specified
    var cameras = selectedCameraNames
        ? allCameras.filter(function (c) { return selectedCameraNames.indexOf(c.name) >= 0; })
        : allCameras;
    if (cameras.length < 2) {
        setStatus('Need at least 2 cameras for triangulation', 'warning');
        return;
    }

    var session = state.session;
    var totalFrames = session.lazyLoader ? session.lazyLoader.nFrames : session.frameGroups.size;

    if (totalFrames === 0) {
        setStatus('No frames with instances', 'warning');
        return;
    }

    // THE governing method for this whole sweep: Settings ▸ Default
    // Triangulation. This entry point has no explicit-pick path (it is only
    // reachable through `showGroupByTrackModal`), so the configured default is the
    // user's instruction. Named in the progress/status text so the method — and
    // therefore its cost, BA running ~3x-6x DLT per group — is visible rather
    // than a surprise.
    var prefMethodT = resolveTriangulationMethod(null);
    var tSettingsKey = triangulationSettingsKey(allCameras);

    showLoadingProgress('Grouping & triangulating', 0, totalFrames,
        { detail: triangulationMethodLabel(prefMethodT) });

    // Only the 3D (and the error stats) is kept, as in Triangulate All (see
    // `sweepTriangulateAllFrames`' docstring in pose/triangulation.js). This
    // sweep used to keep every solved group's reprojections into every camera
    // and every frame's per-camera errors in `state.triangulationResults` —
    // most of the ~52 KB per group that ran Triangulate All out of memory on a
    // 17-camera, 34-node project, for every frame of the project. Every frame's
    // groups are rebuilt below, so whatever derived state the old groups had is
    // stale anyway; the draw path derives a frame's from the new 3D when the
    // frame is shown (`ui/rendering.js`'s reprojection fill).
    dropAllDerivedTriangulationState(session);

    var totalGrouped = 0;
    var errSum = 0, errN = 0;
    // 3D provenance, reported at the end (see the adopt-vs-solve note below).
    var reused3dT = 0, solvedBaT = 0, solvedDltT = 0;
    // Frames with a group solved here (the status line's count), and frames
    // whose grouping this run rebuilt (the timeline's modified marks).
    var solvedFrames = 0;
    var regroupedFrames = [];

    // Memory-bounded sweep over every frame (windows + release on lazy sessions);
    // also fixes the prior silent-drop (only resident frames were grouped before).
    await sweepTriangulationFrames(session, withAfterFrame(function (frameIdx, fg) {
        // `fg` is undefined for a frame that has 3D grouping but no 2D (the
        // sweep's contract — see `sweepLazyFrameWindows`). Without this guard the
        // first `fg.instances` below throws, which aborts the whole operation
        // PART-WAY THROUGH: every earlier frame's groups have already been
        // deleted and rebuilt, every later frame's have not. Such a frame has no
        // 2D to group by track, so its groups are left as they are — as in
        // `groupByIdentityAndTriangulateAll`.
        if (!fg) return;

        // 1. Collect ALL instances across all cameras, keyed by trackIdx
        //    trackIdx -> { camName -> Instance }
        var trackBuckets = {};

        // From grouped instances (fg.instances)
        for (var [camName, instances] of fg.instances) {
            if (selectedCameraNames && selectedCameraNames.indexOf(camName) < 0) continue;
            for (var ii = 0; ii < instances.length; ii++) {
                var inst = instances[ii];
                var tid = inst.trackIdx;
                if (tid == null || tid < 0) continue;
                if (selectedTrackIndices && selectedTrackIndices.indexOf(tid) < 0) continue;
                if (!trackBuckets[tid]) trackBuckets[tid] = {};
                // One instance per camera per track — keep first or best
                if (!trackBuckets[tid][camName]) {
                    trackBuckets[tid][camName] = inst;
                }
            }
        }

        // From unlinked instances
        for (var [camName2, ulList] of fg.unlinkedInstances) {
            if (selectedCameraNames && selectedCameraNames.indexOf(camName2) < 0) continue;
            for (var ui = 0; ui < ulList.length; ui++) {
                var ulInst = ulList[ui].instance;
                var tid2 = ulInst.trackIdx;
                if (tid2 == null || tid2 < 0) continue;
                if (selectedTrackIndices && selectedTrackIndices.indexOf(tid2) < 0) continue;
                if (!trackBuckets[tid2]) trackBuckets[tid2] = {};
                if (!trackBuckets[tid2][camName2]) {
                    trackBuckets[tid2][camName2] = ulInst;
                }
            }
        }

        // 2. Clear existing groups and instances for this frame
        //    Remove old InstanceGroups — but keep a handle on them first, so a
        //    rebuild that lands on the identical membership can ADOPT its
        //    existing 3D instead of re-solving it (see step 4).
        var priorGroups = session.instanceGroups.get(frameIdx) || [];
        session.instanceGroups.delete(frameIdx);
        //    Clear grouped instances (will be re-added from track buckets)
        for (var [cn] of fg.instances) {
            fg.instances.set(cn, []);
        }
        //    Clear unlinked instances (they're being regrouped)
        for (var [cn2] of fg.unlinkedInstances) {
            fg.unlinkedInstances.set(cn2, []);
        }

        // 3. Create new InstanceGroups from track buckets
        var solvedHere = false;

        for (var trackIdxStr in trackBuckets) {
            var trackIdx = parseInt(trackIdxStr);
            var bucket = trackBuckets[trackIdx];
            var camNames = Object.keys(bucket);

            // Add all instances to fg.instances for overlay rendering
            for (var ci = 0; ci < camNames.length; ci++) {
                fg.addInstance(camNames[ci], bucket[camNames[ci]]);
            }

            // Skip tracks that appear in only 1 camera (can't triangulate)
            if (camNames.length < 2) continue;

            // Create InstanceGroup
            // Auto-assign identity from track. getOrCreateIdentityForTrack only
            // creates/returns the identity, so stamp the per-frame identity for
            // each grouped instance here (no global default map exists).
            var identity = session.getOrCreateIdentityForTrack(trackIdx);
            var group = new InstanceGroup(Date.now() + trackIdx, identity.id);
            for (var ci2 = 0; ci2 < camNames.length; ci2++) {
                group.addInstance(camNames[ci2], bucket[camNames[ci2]]);
                if (session.setFrameIdentity) {
                    session.setFrameIdentity(frameIdx, camNames[ci2], bucket[camNames[ci2]].trackIdx, identity.id);
                }
            }

            // Store in session.instanceGroups
            if (!session.instanceGroups.has(frameIdx)) {
                session.instanceGroups.set(frameIdx, []);
            }
            session.instanceGroups.get(frameIdx).push(group);

            totalGrouped++;

            // 4. Triangulate
            var groupCamNames = group.cameraNames;
            var groupCameras = cameras.filter(function (c) { return groupCamNames.indexOf(c.name) >= 0; });

            // Count views with actual labels
            var viewsWithLabels = 0;
            for (var cj = 0; cj < groupCameras.length; cj++) {
                var gInst = group.getInstance(groupCameras[cj].name);
                if (gInst && gInst.hasAnyUsablePoint()) {
                    viewsWithLabels++;
                }
            }
            if (viewsWithLabels < 2) continue;

            // ADOPT existing 3D only when this rebuild reproduced a group with
            // identical membership AND whose 3D already came from `prefMethodT` —
            // i.e. when re-solving would be a provable no-op (the common case when
            // Group by Track is re-run with the same method). Everything else is
            // solved with `prefMethodT`.
            //
            // This used to unconditionally re-solve with the DEFAULT option (DLT)
            // and stamp `triangulationMethod = 'dlt'` regardless of the user's
            // setting, so running Group by Track after a BA Triangulate All
            // silently downgraded the whole project's 3D to DLT — and save/export
            // read `group.points3d`, so the exported file no longer matched what
            // the user had computed and was looking at.
            var priorT = findEquivalentPriorGroup(priorGroups, group);
            if (adoptPrior3d(group, priorT, prefMethodT, tSettingsKey)) {
                reused3dT++;
                group.markClean();
                // No error stats: the errors belong to the adopted solve, which
                // is not recomputed here. `ui/rendering.js`'s lazy fill derives
                // them (with the adopted method) for the frame being viewed —
                // the same contract as for a solved group.
                continue;
            }

            var result = triangulateAndReproject(group, groupCameras,
                { method: prefMethodT });
            group.triangulationMethod = result.method;
            group.solveSettings = tSettingsKey;
            if (result.method === 'ba') solvedBaT++; else solvedDltT++;

            // Only the 3D is stored (see `dropAllDerivedTriangulationState`
            // above): the reprojections into every camera — `allCameras`, not
            // the run's camera filter — and the per-camera errors are derived
            // from it when the frame is shown.
            group.points3d = pooledPoints3d(result.points3d);   // slab-pooled (pose-data.js)
            group.usedCameras = new Set();
            for (var ck = 0; ck < groupCameras.length; ck++) {
                var camInst = group.getInstance(groupCameras[ck].name);
                if (camInst) {
                    if (camInst.hasAnyPoint()) {
                        group.usedCameras.add(groupCameras[ck].name);
                    }
                }
            }
            group.markClean();
            solvedHere = true;

            if (result.meanError != null) {
                errSum += result.meanError;
                errN++;
            }
        }

        if (solvedHere) solvedFrames++;
        if (priorGroups.length > 0 || session.instanceGroups.has(frameIdx)) regroupedFrames.push(frameIdx);

    }, function (frameIdx) {
        // Solved inline above: the frame's 3D is final.
        markTriangulatedGroups(session.instanceGroups.get(frameIdx));
    }), {
        onProgress: function (done, total) {
            showLoadingProgress('Grouping & triangulating', done, total, {
                detail: triangulationMethodLabel(prefMethodT) + ' · ' +
                    reused3dT.toLocaleString() + ' existing solutions kept',
            });
        },
    });

    // Post-triangulation updates — hide loading first so user sees results
    noteTriangulateRunMarked(session);   // Triangulate turns blue (ui/run-buttons.js); frames marked as they went
    hideLoading();
    setReprojErrorVisible(true, { checkBoxes: false });
    var reprojOnly = showReprojectionsOnly();   // #243: proofreading comes next
    drawAllOverlays(state.currentFrame);
    update3DViewport(state.currentFrame);
    if (viewport3d) viewport3d.fitToScene();
    var avgError = errN > 0 ? (errSum / errN).toFixed(2) : 'N/A';
    var totalTriangulated = solvedFrames;
    // Name the 3D's provenance so a run that kept BA solutions can't be mistaken
    // for one that silently re-solved them with DLT. `avgError` covers only the
    // groups actually solved here — an adopted group's error is derived on demand.
    setStatus('Grouped ' + totalGrouped + ' track-groups, triangulated ' + totalTriangulated.toLocaleString('en-US') +
        ' frames via ' + triangulationMethodLabel(prefMethodT) +
        ' (avg error: ' + avgError + 'px; ' + reused3dT.toLocaleString() +
        ' kept existing 3D, ' + solvedBaT.toLocaleString() + ' solved via Refined, ' +
        solvedDltT.toLocaleString() + ' via DLT)' + (reprojOnly ? REPROJ_ONLY_NOTE : ''), 'success');
    console.log('[group-by-track] Done:', totalGrouped, 'groups across', totalTriangulated,
        'frames, avg error:', avgError, '| 3D provenance: reused', reused3dT,
        '| solved BA', solvedBaT, '| solved DLT', solvedDltT);

    // Update timeline: the modified mark of every frame whose grouping was
    // rebuilt. (This walked `state.triangulationResults`, which no longer has
    // an entry per solved frame — and never had one for a frame whose groups
    // were all adopted, or all dropped.)
    if (timeline) {
        for (var rfi = 0; rfi < regroupedFrames.length; rfi++) {
            timeline.setFrameModified(regroupedFrames[rfi], frameHasGroupedUserInstances(regroupedFrames[rfi]));
        }
        timeline.refreshTracks(session, { cap: true });
    }

    // Update info panel
    updateInfoPanel();
}
// ============================================
// SLP Per-Camera Export Modal
// ============================================

/**
 * Compute per-camera stats (labeled frames, instances, triangulated frames)
 * for a given session + camera name.
 */
function _computeCameraStats(sess, camName) {
    var labeledFrames = 0, instanceCount = 0, triangulatedFrames = 0;
    var hasEdits = false;
    for (var [sfIdx, sfg] of sess.frameGroups) {
        var sfHasLabeled = false;
        var sfCamInsts = sfg.instances.get(camName) || [];
        for (var sci = 0; sci < sfCamInsts.length; sci++) {
            var sft = sfCamInsts[sci].type || 'user';
            if (sft === 'user') { sfHasLabeled = true; instanceCount++; }
            else if (sft === 'predicted') { sfHasLabeled = true; }
            if (sfCamInsts[sci].modified === true) hasEdits = true;
        }
        var sfUl = sfg.getUnlinkedInstances(camName);
        for (var sui = 0; sui < sfUl.length; sui++) {
            if ((sfUl[sui].instance.type || 'user') === 'user') {
                sfHasLabeled = true; instanceCount++;
            }
            if (sfUl[sui].instance.modified === true) hasEdits = true;
        }
        if (sfHasLabeled) labeledFrames++;
        var sfGroups = sess.instanceGroups.get(sfIdx) || [];
        for (var sfgi = 0; sfgi < sfGroups.length; sfgi++) {
            if (sfGroups[sfgi].points3d) { triangulatedFrames++; break; }
        }
    }
    return {
        labeledFrames: labeledFrames,
        instanceCount: instanceCount,
        triangulatedFrames: triangulatedFrames,
        hasEdits: hasEdits,
    };
}

/**
 * Build the list of camera-view entries for a given session index.
 * One row per camera; falls back to session.cameras when the session's
 * videos haven't been loaded into state.videoFiles yet (lazy sessions).
 */
function _buildCameraEntriesForSession(sessIdx) {
    var sess = state.sessions[sessIdx];
    if (!sess) return [];
    var entries = [];
    var seenCams = {};

    for (var i = 0; i < state.videoFiles.length; i++) {
        var vf = state.videoFiles[i];
        var vfSessIdx = (typeof vf.sessionIdx === 'number') ? vf.sessionIdx : 0;
        if (vfSessIdx !== sessIdx) continue;
        var camName = vf.assignedCamera || vf.name;
        if (!camName) continue;
        seenCams[camName] = true;

        var sourceLabel;
        if (vf.slpFilename) {
            sourceLabel = vf.slpFilename;
        } else {
            sourceLabel = (vf.file && vf.file.name) ? vf.file.name : (vf.name || camName);
        }

        var stats = _computeCameraStats(sess, camName);
        entries.push({
            camName: camName,
            sourceLabel: sourceLabel,
            videoFile: vf,
            labeledFrames: stats.labeledFrames,
            instanceCount: stats.instanceCount,
            triangulatedFrames: stats.triangulatedFrames,
            hasEdits: stats.hasEdits,
        });
    }

    // Lazy fallback — sessions whose videos aren't loaded still have
    // session.cameras. Build a stub videoFileInfo so the export path
    // has the camera name; width/height/frameCount default to 0.
    var sessCams = sess.cameras || [];
    for (var ci = 0; ci < sessCams.length; ci++) {
        var cn = sessCams[ci].name;
        if (seenCams[cn]) continue;
        var stats2 = _computeCameraStats(sess, cn);
        entries.push({
            camName: cn,
            sourceLabel: cn,
            videoFile: { name: cn, videoWidth: 0, videoHeight: 0, frameCount: 0 },
            labeledFrames: stats2.labeledFrames,
            instanceCount: stats2.instanceCount,
            triangulatedFrames: stats2.triangulatedFrames,
            hasEdits: stats2.hasEdits,
        });
    }

    return entries;
}

export function showSlpExportModal() {
    if (!state.sessions || state.sessions.length === 0) {
        setStatus('No sessions to export', 'warning');
        return;
    }

    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';

    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal slp-export-modal slp-export-multi';

    // selectedBySession: Map<sessionIdx, { camName, videoFile, entry }>
    var selectedBySession = new Map();
    var activeSessIdx = (typeof state.activeSessionIdx === 'number' && state.activeSessionIdx >= 0)
        ? state.activeSessionIdx : 0;
    var currentSessIdx = activeSessIdx;

    // Build left-panel session rows
    var sessionRowsHtml = '';
    for (var si = 0; si < state.sessions.length; si++) {
        var sname = state.sessions[si].name || ('Session ' + (si + 1));
        var rowCls = 'slp-session-row' + (si === activeSessIdx ? ' slp-session-active' : '');
        sessionRowsHtml +=
            '<tr class="' + rowCls + '" data-sess-idx="' + si + '">' +
            '<td class="slp-session-name">' + sname + '</td>' +
            '<td class="slp-session-selcam" data-sess-idx="' + si + '">—</td>' +
            '</tr>';
    }

    modal.innerHTML =
        '<h3>Export SLEAP File</h3>' +
        '<div class="slp-export-multi-body">' +
        '<div class="slp-export-multi-left">' +
        '<div class="slp-export-panel-label">Sessions</div>' +
        '<div class="slp-export-table-container">' +
        '<table class="data-table slp-export-table slp-session-table">' +
        '<thead><tr><th>Name</th><th>Selected Camera</th></tr></thead>' +
        '<tbody id="slpSessionTbody">' + sessionRowsHtml + '</tbody>' +
        '</table>' +
        '</div>' +
        '</div>' +
        '<div class="slp-export-multi-right">' +
        '<div class="slp-export-panel-label" id="slpCamPanelLabel">Camera Views</div>' +
        '<div class="slp-export-table-container slp-cam-table-container" id="slpCamTableContainer">' +
        '<table class="data-table slp-export-table slp-cam-table">' +
        '<thead><tr><th>Source</th><th>Labeled</th><th>Instances</th><th>Triangulated</th></tr></thead>' +
        '<tbody id="slpCamTbody"></tbody>' +
        '</table>' +
        '</div>' +
        '</div>' +
        '</div>' +
        '<div class="slp-export-options">' +
        '<label><input type="checkbox" id="slpExportReproj"> Save Reprojections</label>' +
        '<span class="slp-reproj-toggle" id="slpReprojToggle">' +
        '<span class="slp-toggle-option slp-toggle-active" data-value="user">UserInstance</span>' +
        '<span class="slp-toggle-option" data-value="predicted">PredictedInstance</span>' +
        '</span>' +
        '</div>' +
        '<div class="slp-export-filename-row">' +
        '<label>Output Filename</label>' +
        '<input type="text" id="slpExportFilename" value="view.slp">' +
        '</div>' +
        '<div class="slp-export-error" id="slpExportError"></div>' +
        '<div class="modal-actions">' +
        '<button id="slpExportCancel">Cancel</button>' +
        '<button class="primary" id="slpExportBtn" disabled>Export</button>' +
        '</div>';

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    var camTbody = document.getElementById('slpCamTbody');
    var camPanelLabel = document.getElementById('slpCamPanelLabel');
    var camTableContainer = document.getElementById('slpCamTableContainer');
    var filenameInput = document.getElementById('slpExportFilename');
    var exportBtn = document.getElementById('slpExportBtn');
    var errorDiv = document.getElementById('slpExportError');

    function clearError() { errorDiv.textContent = ''; }
    function showError(msg) { errorDiv.textContent = msg; }

    // Pin right-panel height to the maximum camera count across all
    // sessions so switching sessions in the left panel doesn't make
    // the right panel resize. Cap at MAX_VISIBLE_ROWS and enable
    // vertical scroll above that.
    var MAX_VISIBLE_ROWS = 10;
    var ROW_HEIGHT = 24;
    var HEADER_HEIGHT = 24;
    function _countCamerasForSession(sessIdx) {
        var sess = state.sessions[sessIdx];
        if (!sess) return 0;
        var seen = {};
        for (var vi = 0; vi < state.videoFiles.length; vi++) {
            var vf = state.videoFiles[vi];
            var vsi = (typeof vf.sessionIdx === 'number') ? vf.sessionIdx : 0;
            if (vsi !== sessIdx) continue;
            var cn = vf.assignedCamera || vf.name;
            if (cn) seen[cn] = true;
        }
        var sessCams = sess.cameras || [];
        for (var ci = 0; ci < sessCams.length; ci++) seen[sessCams[ci].name] = true;
        return Object.keys(seen).length;
    }
    var maxCams = 0;
    for (var mi = 0; mi < state.sessions.length; mi++) {
        var n = _countCamerasForSession(mi);
        if (n > maxCams) maxCams = n;
    }
    var visibleRows = Math.min(Math.max(maxCams, 1), MAX_VISIBLE_ROWS);
    var panelHeight = HEADER_HEIGHT + visibleRows * ROW_HEIGHT;
    camTableContainer.style.minHeight = panelHeight + 'px';
    camTableContainer.style.maxHeight = panelHeight + 'px';

    // Cache per-session entries so we don't recompute on each click
    var sessionEntriesCache = new Map();
    function getSessionEntries(idx) {
        if (!sessionEntriesCache.has(idx)) {
            sessionEntriesCache.set(idx, _buildCameraEntriesForSession(idx));
        }
        return sessionEntriesCache.get(idx);
    }

    function refreshExportBtnState() {
        exportBtn.disabled = selectedBySession.size === 0;
    }

    function refreshSelCamCell(sessIdx) {
        var cell = modal.querySelector('.slp-session-selcam[data-sess-idx="' + sessIdx + '"]');
        if (!cell) return;
        var sel = selectedBySession.get(sessIdx);
        cell.textContent = sel ? sel.camName : '—';
    }

    function renderCamTableFor(sessIdx) {
        var sess = state.sessions[sessIdx];
        camPanelLabel.textContent = 'Camera Views: ' + (sess.name || ('Session ' + (sessIdx + 1)));

        var entries = getSessionEntries(sessIdx);
        if (entries.length === 0) {
            camTbody.innerHTML = '<tr><td colspan="4" style="color:var(--text-muted);padding:12px;text-align:center;">No cameras in this session</td></tr>';
            return;
        }

        var html = '';
        var sel = selectedBySession.get(sessIdx);
        for (var ei = 0; ei < entries.length; ei++) {
            var e = entries[ei];
            var isSel = sel && sel.camName === e.camName;
            var rowCls = 'slp-export-row slp-cam-row';
            if (e.hasEdits) rowCls += ' slp-has-edits';
            if (isSel) rowCls += ' slp-export-selected';
            html +=
                '<tr class="' + rowCls + '" data-idx="' + ei + '">' +
                '<td>' + e.sourceLabel + '</td>' +
                '<td>' + e.labeledFrames + '</td>' +
                '<td>' + e.instanceCount + '</td>' +
                '<td>' + e.triangulatedFrames + '</td>' +
                '</tr>';
        }
        camTbody.innerHTML = html;

        var camRows = camTbody.querySelectorAll('.slp-cam-row');
        camRows.forEach(function (row) {
            row.addEventListener('click', function () {
                var ci = parseInt(row.getAttribute('data-idx'));
                var entry = entries[ci];
                var existing = selectedBySession.get(sessIdx);
                if (existing && existing.camName === entry.camName) {
                    selectedBySession.delete(sessIdx);
                } else {
                    selectedBySession.set(sessIdx, {
                        camName: entry.camName,
                        videoFile: entry.videoFile,
                        entry: entry,
                    });
                }
                // Toggle row visuals
                camRows.forEach(function (r) { r.classList.remove('slp-export-selected'); });
                if (selectedBySession.has(sessIdx)) row.classList.add('slp-export-selected');
                refreshSelCamCell(sessIdx);
                refreshExportBtnState();
                clearError();
            });
        });
    }

    // Session row click
    var sessionRows = modal.querySelectorAll('.slp-session-row');
    sessionRows.forEach(function (row) {
        row.addEventListener('click', function () {
            sessionRows.forEach(function (r) { r.classList.remove('slp-session-active'); });
            row.classList.add('slp-session-active');
            currentSessIdx = parseInt(row.getAttribute('data-sess-idx'));
            renderCamTableFor(currentSessIdx);
        });
    });

    // Initial render: active session's cameras
    renderCamTableFor(currentSessIdx);

    // Reprojection toggle
    var reprojCheckbox = document.getElementById('slpExportReproj');
    var reprojToggle = document.getElementById('slpReprojToggle');
    var toggleOptions = reprojToggle.querySelectorAll('.slp-toggle-option');

    function updateReprojToggleState() {
        if (reprojCheckbox.checked) {
            reprojToggle.classList.remove('slp-toggle-disabled');
        } else {
            reprojToggle.classList.add('slp-toggle-disabled');
        }
    }
    reprojCheckbox.addEventListener('change', updateReprojToggleState);
    updateReprojToggleState();

    toggleOptions.forEach(function (opt) {
        opt.addEventListener('click', function () {
            if (reprojCheckbox.checked) {
                toggleOptions.forEach(function (o) { o.classList.remove('slp-toggle-active'); });
                opt.classList.add('slp-toggle-active');
            }
        });
    });

    // Cancel
    document.getElementById('slpExportCancel').addEventListener('click', function () {
        overlay.remove();
    });

    // Export
    exportBtn.addEventListener('click', async function () {
        if (selectedBySession.size === 0) return;

        var saveReproj = reprojCheckbox.checked;
        var activeToggle = document.querySelector('#slpReprojToggle .slp-toggle-active');
        var reprojAsUser = saveReproj ? (activeToggle && activeToggle.getAttribute('data-value') === 'user') : null;

        var outputFilename = filenameInput.value.trim() || 'view.slp';
        if (!outputFilename.endsWith('.slp')) outputFilename += '.slp';

        // Build selections array in session order
        var selections = [];
        var sortedKeys = Array.from(selectedBySession.keys()).sort(function (a, b) { return a - b; });
        for (var k = 0; k < sortedKeys.length; k++) {
            var sIdx = sortedKeys[k];
            var sel = selectedBySession.get(sIdx);
            selections.push({
                session: state.sessions[sIdx],
                cameraName: sel.camName,
                videoFileInfo: sel.videoFile,
            });
        }

        exportBtn.disabled = true;
        exportBtn.textContent = 'Exporting...';
        clearError();

        try {
            var slpBlob = await exportSlpMultiSession(selections, reprojAsUser);
            downloadBlob(slpBlob, outputFilename);
            setStatus('Exported ' + outputFilename, 'success');
            overlay.remove();
        } catch (err) {
            console.error('[slp-export]', err);
            showError(err.message || String(err));
            exportBtn.disabled = false;
            exportBtn.textContent = 'Export';
        }
    });
}

/**
 * Quick result popup shown after an SLP export — a small centered card with a
 * ✓/✗ and a short message. Auto-dismisses (faster on success), and also closes
 * on click / Esc / Enter. Used by the By-Cam and per-session export flows.
 */
function showExportResultPopup(message, ok) {
    var overlay = document.createElement('div');
    overlay.className = 'export-result-overlay';
    var card = document.createElement('div');
    card.className = 'export-result-card ' + (ok ? 'success' : 'failure');
    var icon = document.createElement('div');
    icon.className = 'export-result-icon';
    icon.textContent = ok ? '✓' : '✗';
    var msg = document.createElement('div');
    msg.className = 'export-result-msg';
    msg.textContent = message;
    card.appendChild(icon);
    card.appendChild(msg);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    var timer = null;
    function dismiss() {
        if (timer) { clearTimeout(timer); timer = null; }
        document.removeEventListener('keydown', onKey);
        if (overlay.parentNode) overlay.remove();
    }
    function onKey(e) {
        if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); dismiss(); }
    }
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('click', dismiss);
    timer = setTimeout(dismiss, ok ? 1800 : 4500);
}

/**
 * Markup for the "Include" option group shared by the Per-Session and By-Cam SLP
 * export modals.
 *
 * Both modals always write the session's USER labels and only let the user opt
 * in/out of predicted instances and reprojections — but with those two the only
 * visible controls, users could not tell whether their own labels made it into
 * the file (luc3d #194). So the group opens with a plain NOTE — "UserLabels are
 * automatically saved" — above the two switches.
 *
 * A note, not a third (locked) switch: a control that cannot be operated is a
 * lie about what the user can do, and it invites both a misread ("why is this
 * greyed out — am I losing something?") and a future caller reading it as if it
 * were a real option. Nothing here is stateful, so nothing here is a control.
 *
 * @param {Object} o
 * @param {string} o.predId          id for the "Predicted Instances" checkbox
 * @param {string} o.reprojId        id for the "Reprojections" checkbox
 * @param {string} o.reprojRowId     id for the Reprojections row (disabled as a unit)
 * @param {string} o.reprojToggleId  id for the UserInstance/PredictedInstance toggle
 * @returns {string} HTML
 */
function slpIncludeGroupHtml(o) {
    function sw(id, checked) {
        return '<label class="toggle-switch toggle-switch-sm">'
            + '<input type="checkbox" id="' + id + '"' + (checked ? ' checked' : '') + '>'
            + '<span class="slider"></span></label>';
    }
    return '<div class="slp-inc-group">' +
        '<span class="slp-inc-legend">Include</span>' +
        '<div class="slp-inc-note">' +
        '<span class="slp-inc-note-mark" aria-hidden="true">✓</span>' +
        '<span>UserLabels are automatically saved</span>' +
        '</div>' +
        '<div class="slp-inc-rows">' +
        '<div class="slp-inc-row">' +
        sw(o.predId, true) +
        '<label class="slp-inc-name" for="' + o.predId + '">Predicted Instances</label>' +
        '</div>' +
        '<div class="slp-inc-row" id="' + o.reprojRowId + '">' +
        sw(o.reprojId, false) +
        '<label class="slp-inc-name" for="' + o.reprojId + '">Reprojections</label>' +
        '<span class="slp-reproj-toggle" id="' + o.reprojToggleId + '">' +
        '<span class="slp-toggle-option slp-toggle-active" data-value="user">UserInstance</span>' +
        '<span class="slp-toggle-option" data-value="predicted">PredictedInstance</span>' +
        '</span>' +
        '</div>' +
        '</div>' +
        '</div>';
}

// ============================================
// Export SLEAP by Camera Modal
// ============================================

/**
 * Build the camera matrix for the "Export SLEAP by Camera" modal.
 *
 * Columns are camera-view names found across ALL sessions, ordered left→right by:
 *   1. Session frequency (primary) — views appearing in more sessions rank higher.
 *   2. Earliest session (tie-breaker 1) — when frequencies tie, the view whose first
 *      session is earlier (higher in the table) ranks higher, so each session's full
 *      camera set stays grouped before the next session's (no interleaving when
 *      sessions don't overlap).
 *   3. Within-session order in that first session (tie-breaker 2).
 * A stable alphabetical fallback breaks any remaining ties deterministically.
 *
 * @returns {{ camNames: string[], info: Object, cellLookup: Object[] }}
 */
/** True when a session holds any instance (grouped or unlinked) for a camera. */
function _sessionCameraHasData(sess, camName) {
    if (!sess || !sess.frameGroups) return false;
    for (var pair of sess.frameGroups) {
        var fg = pair[1];
        if ((fg.instances.get(camName) || []).length > 0) return true;
        if (fg.getUnlinkedInstances(camName).length > 0) return true;
    }
    return false;
}

function _buildByCamMatrix() {
    var sessions = state.sessions || [];
    var videoFiles = state.videoFiles || [];
    // cellLookup[sessionIdx] = { camName: videoFileInfo } — a camera is present
    // in a session ONLY when it has a real view here (a loaded video, or labeled
    // data for SLP-only projects). session.cameras is the full *calibration*
    // list and must NOT imply existence: a calibrated-but-unrecorded camera has
    // no view in that session and is shown as a red ✗, not a toggle.
    var cellLookup = sessions.map(function () { return {}; });
    var orderInSession = sessions.map(function () { return {}; });
    var counters = sessions.map(function () { return 0; });

    // 1. Real camera views = loaded video files (one per recorded camera, incl.
    //    deferred multi-session loads). Authoritative existence signal.
    for (var vi = 0; vi < videoFiles.length; vi++) {
        var vf = videoFiles[vi];
        var si = (typeof vf.sessionIdx === 'number') ? vf.sessionIdx : 0;
        if (si < 0 || si >= sessions.length) continue;
        var cam = vf.assignedCamera || vf.name;
        if (!cam || cellLookup[si][cam]) continue;
        cellLookup[si][cam] = vf;
        orderInSession[si][cam] = counters[si]++;
    }

    // 2. Cameras with labeled data but no loaded video still exist (SLP-only
    //    projects). Stub videoFileInfo so the export path has the camera name.
    for (var s2 = 0; s2 < sessions.length; s2++) {
        var sessCams = sessions[s2].cameras || [];
        for (var ci = 0; ci < sessCams.length; ci++) {
            var cn = sessCams[ci].name;
            if (!cn || cellLookup[s2][cn]) continue;
            if (_sessionCameraHasData(sessions[s2], cn)) {
                cellLookup[s2][cn] = { name: cn, videoWidth: 0, videoHeight: 0, frameCount: 0 };
                orderInSession[s2][cn] = counters[s2]++;
            }
        }
    }

    // 3. Aggregate per camera for column ordering. firstSession/orderInFirst are
    //    captured on first encounter — sessions are iterated in ascending order,
    //    so the first session that holds a camera is its earliest.
    var info = {};   // camName -> { name, count, firstSession, orderInFirst }
    for (var s3 = 0; s3 < sessions.length; s3++) {
        for (var cn3 in cellLookup[s3]) {
            if (!info[cn3]) {
                info[cn3] = { name: cn3, count: 0, firstSession: s3, orderInFirst: orderInSession[s3][cn3] };
            }
            info[cn3].count++;
        }
    }

    // Ordering (left → right):
    //   1. Session frequency (primary) — a camera in more sessions ranks higher.
    //   2. Earliest session (tie-breaker) — when frequencies tie, the camera
    //      whose first session is earlier (higher in the table) ranks higher, so
    //      a session's whole camera set stays grouped left-to-right before the
    //      next session's. (Non-overlapping sessions never interleave.)
    //   3. Within-session order in that first session.
    var camNames = Object.keys(info);
    camNames.sort(function (a, b) {
        var ra = info[a], rb = info[b];
        if (rb.count !== ra.count) return rb.count - ra.count;
        if (ra.firstSession !== rb.firstSession) return ra.firstSession - rb.firstSession;
        if (ra.orderInFirst !== rb.orderInFirst) return ra.orderInFirst - rb.orderInFirst;
        return a < b ? -1 : (a > b ? 1 : 0);
    });

    return { camNames: camNames, info: info, cellLookup: cellLookup };
}

/** Thrown from the by-camera export's progress callback when Esc cancels mid-camera. */
class ExportCancelled extends Error {
    constructor() { super('Export cancelled'); this.name = 'ExportCancelled'; }
}

export function showSlpExportByCamModal() {
    if (!state.sessions || state.sessions.length === 0) {
        setStatus('No sessions to export', 'warning');
        return;
    }

    var sessions = state.sessions;
    var matrix = _buildByCamMatrix();
    var camNames = matrix.camNames;
    var cellLookup = matrix.cellLookup;

    // Toggle state: keyed "sessionIdx|camName". Default ON for every present cell.
    var cellOn = {};
    for (var si0 = 0; si0 < sessions.length; si0++) {
        for (var ci0 = 0; ci0 < camNames.length; ci0++) {
            if (cellLookup[si0][camNames[ci0]]) cellOn[si0 + '|' + camNames[ci0]] = true;
        }
    }

    // Per-column include state for "Download All", keyed by camName. Default ON
    // for columns that have at least one present cell. `colEmpty` marks columns
    // with no present cells at all — permanently non-exportable.
    var colInclude = {};
    var colEmpty = {};
    for (var ci1 = 0; ci1 < camNames.length; ci1++) {
        var cHas = false;
        for (var si1 = 0; si1 < sessions.length; si1++) {
            if (cellLookup[si1][camNames[ci1]]) { cHas = true; break; }
        }
        colInclude[camNames[ci1]] = cHas;
        colEmpty[camNames[ci1]] = !cHas;
    }

    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';
    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal slp-export-modal slp-bycam-modal';

    function cellKey(si, cn) { return si + '|' + cn; }

    // ---- Build markup ----
    // Two separate, independently-scrollable panels (session names | camera
    // grid) with a small gap. Row heights are pinned in CSS so the two stay
    // vertically aligned; vertical scroll is mirrored between them in JS. The
    // session side is a div-list (not a table) so width:max-content lets long
    // names widen it and scroll horizontally — a <table> won't grow its cell to
    // overflowing content for scroll purposes.
    var sessHtml = '<div class="slp-bycam-sess-inner">'
        + '<div class="slp-bycam-sess-cell-d slp-bycam-sess-h-row">Session</div>';
    for (var br = 0; br < sessions.length; br++) {
        var sname = sessions[br].name || ('Session ' + (br + 1));
        sessHtml += '<div class="slp-bycam-sess-cell-d slp-bycam-sess-row" title="' + sname + '">' + sname + '</div>';
    }
    sessHtml += '<div class="slp-bycam-sess-cell-d slp-bycam-sess-foot-row"></div></div>';

    // Right: camera grid table (header = camera names, footer = Download).
    var camHead = '<thead><tr>';
    for (var hc = 0; hc < camNames.length; hc++) {
        camHead += '<th class="slp-bycam-cam-head" title="' + camNames[hc] + '">'
            + '<div class="slp-bycam-cam-name">' + camNames[hc] + '</div></th>';
    }
    camHead += '</tr></thead>';

    var camBody = '<tbody>';
    for (var cbr = 0; cbr < sessions.length; cbr++) {
        camBody += '<tr>';
        for (var bc = 0; bc < camNames.length; bc++) {
            var cn2 = camNames[bc];
            var vfInfo = cellLookup[cbr][cn2];
            if (vfInfo) {
                var cellLabel = vfInfo.slpFilename
                    || (vfInfo.file && vfInfo.file.name) || vfInfo.name || cn2;
                camBody += '<td class="slp-bycam-cell on" data-sess="' + cbr + '" data-cam="' + bc + '" '
                    + 'title="' + cellLabel + '">✓</td>';
            } else {
                camBody += '<td class="slp-bycam-missing" title="' + cn2 + ' not in this session">✗</td>';
            }
        }
        camBody += '</tr>';
    }
    camBody += '</tbody>';

    // Footer = per-column include toggle for "Download All". A column with at
    // least one present cell defaults ON (✓); a column with no present cells is
    // permanently off/disabled (nothing to export).
    var camFoot = '<tfoot><tr>';
    for (var fc = 0; fc < camNames.length; fc++) {
        var colHasData = false;
        for (var fcs = 0; fcs < sessions.length; fcs++) {
            if (cellLookup[fcs][camNames[fc]]) { colHasData = true; break; }
        }
        if (colHasData) {
            camFoot += '<td class="slp-bycam-incl-cell">'
                + '<span class="slp-bycam-incl on" data-cam="' + fc + '" '
                + 'title="Include this camera in Download All">✓</span></td>';
        } else {
            camFoot += '<td class="slp-bycam-incl-cell">'
                + '<span class="slp-bycam-incl disabled" data-cam="' + fc + '" '
                + 'title="No sessions have this camera">✗</span></td>';
        }
    }
    camFoot += '</tr></tfoot>';

    var emptyNote = camNames.length === 0
        ? '<div class="slp-export-note">No camera views found across sessions.</div>'
        : '';

    modal.innerHTML =
        '<h3>Export SLEAP by Camera</h3>' +
        '<div class="slp-export-note">Each column is a camera view found across sessions. '
        + 'A green ✓ marks a session that has that view (toggle on/off); a red ✗ marks a session '
        + 'where the view does not exist. The footer toggle decides whether a camera is included '
        + 'in <b>Download All</b>, which exports each included camera (across its selected sessions) '
        + 'as one SLEAP file into a folder you choose (it opens in the project\'s folder). A camera with '
        + 'its own folder there gets its file in that folder, named after the camera\'s source '
        + '<code>.slp</code> plus <code>_proofread</code> (an earlier one is replaced); any other camera is '
        + 'written as <code>&lt;camera&gt;.slp</code> in the folder itself. Tracks are written as the '
        + 'identities, if any are assigned, so a track is the same animal in every camera.</div>' +
        emptyNote +
        '<div class="slp-bycam-body">' +
        '<div class="slp-bycam-scroll slp-bycam-sess-scroll">' + sessHtml + '</div>' +
        '<div class="slp-bycam-scroll slp-bycam-cam-scroll">' +
        '<table class="slp-bycam-table slp-bycam-cam-table">' + camHead + camBody + camFoot + '</table>' +
        '</div>' +
        '</div>' +
        '<div class="slp-bycam-skel-warning" id="slpByCamSkelWarning" style="display:none"></div>' +
        slpIncludeGroupHtml({
            predId: 'slpByCamIncPred',
            reprojId: 'slpByCamReproj',
            reprojRowId: 'slpByCamReprojRow',
            reprojToggleId: 'slpByCamReprojToggle',
        }) +
        '<div class="slp-bycam-all-row">' +
        '<button id="slpByCamDownloadAll" class="slp-bycam-all-btn">Download All</button>' +
        '</div>' +
        '<div class="slp-export-error" id="slpByCamError"></div>' +
        '<div class="modal-actions">' +
        '<button id="slpByCamClose">Close</button>' +
        '</div>';

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    // Start both tables scrolled to the very left.
    var sessScroll = modal.querySelector('.slp-bycam-sess-scroll');
    var camScroll = modal.querySelector('.slp-bycam-cam-scroll');
    if (sessScroll) sessScroll.scrollLeft = 0;
    if (camScroll) camScroll.scrollLeft = 0;

    // Keep the two tables row-aligned: mirror vertical scroll between them
    // (horizontal scroll stays independent per the table's own width).
    if (sessScroll && camScroll) {
        var _syncing = false;
        function mirrorV(src, dst) {
            src.addEventListener('scroll', function () {
                if (_syncing) return;
                if (dst.scrollTop !== src.scrollTop) {
                    _syncing = true;
                    dst.scrollTop = src.scrollTop;
                    _syncing = false;
                }
            });
        }
        mirrorV(sessScroll, camScroll);
        mirrorV(camScroll, sessScroll);
    }

    var errorDiv = document.getElementById('slpByCamError');
    function clearError() { errorDiv.textContent = ''; }
    function showError(msg) { errorDiv.textContent = msg; }

    // ---- Cell toggling ----
    modal.querySelectorAll('.slp-bycam-cell').forEach(function (cell) {
        cell.addEventListener('click', function () {
            var si = parseInt(cell.getAttribute('data-sess'));
            var cn = camNames[parseInt(cell.getAttribute('data-cam'))];
            var key = cellKey(si, cn);
            cellOn[key] = !cellOn[key];
            if (cellOn[key]) {
                cell.classList.add('on'); cell.classList.remove('off');
                cell.textContent = '✓';
            } else {
                cell.classList.remove('on'); cell.classList.add('off');
                cell.textContent = '';
            }
            clearError();
            updateDownloadStates();
        });
    });

    // Per-column skeleton-mismatch reasons, keyed by camName. A blocked column
    // is forced out of the Download All set and its include toggle is disabled.
    var colBlocked = {};

    // Recompute blocked columns from the currently toggled-on sessions, refresh
    // the include toggles, and enable/disable Download All. Hoisted so the
    // cell-toggle handlers above can call it.
    function updateDownloadStates() {
        var blocked = [];
        colBlocked = {};
        for (var c = 0; c < camNames.length; c++) {
            var camName = camNames[c];
            var selections = buildColumnSelections(camName);
            var mismatch = selections.length >= 2 ? findSkeletonMismatch(selections) : null;
            if (mismatch) {
                colBlocked[camName] = mismatch;
                blocked.push({ cam: camName, detail: mismatch });
            }
        }

        // Reflect block state onto the include toggles. A blocked toggle is
        // disabled and visually off; permanently-empty columns are left as-is.
        modal.querySelectorAll('.slp-bycam-incl').forEach(function (tog) {
            var camName = camNames[parseInt(tog.getAttribute('data-cam'))];
            if (colEmpty[camName]) return; // nothing to export here, ever
            if (colBlocked[camName]) {
                tog.classList.add('disabled');
                tog.classList.remove('on'); tog.classList.add('off');
                tog.textContent = '✗';
                tog.title = colBlocked[camName];
            } else {
                tog.classList.remove('disabled');
                // Show ✓ only when the column is included AND has at least one
                // selected session — otherwise Download All silently skips it,
                // so reflect that as a visual ✗ (without clearing the user's
                // include intent, so it returns once sessions are picked).
                var hasSel = buildColumnSelections(camName).length > 0;
                if (colInclude[camName] && hasSel) {
                    tog.title = 'Include this camera in Download All';
                    tog.classList.add('on'); tog.classList.remove('off');
                    tog.textContent = '✓';
                } else {
                    tog.title = hasSel
                        ? 'Excluded from Download All'
                        : 'No sessions selected for this camera';
                    tog.classList.remove('on'); tog.classList.add('off');
                    tog.textContent = '✗';
                }
            }
        });

        // Surface a red message under the tables explaining any blocked columns.
        var warn = document.getElementById('slpByCamSkelWarning');
        if (warn) {
            if (blocked.length) {
                warn.textContent = 'Skeleton Mismatch Across Sessions. Blocked columns are excluded from Download All.';
                warn.style.display = '';
            } else {
                warn.textContent = '';
                warn.style.display = 'none';
            }
        }

        // Disable Download All when no exportable column remains.
        var dlAll = document.getElementById('slpByCamDownloadAll');
        if (dlAll && dlAll.textContent.indexOf('Downloading') === -1) {
            dlAll.disabled = exportableColumns().length === 0;
        }
    }

    // Camera names currently included, not blocked, and with ≥1 selected session.
    function exportableColumns() {
        var out = [];
        for (var c = 0; c < camNames.length; c++) {
            var camName = camNames[c];
            if (!colInclude[camName]) continue;
            if (colBlocked[camName]) continue;
            if (buildColumnSelections(camName).length === 0) continue;
            out.push(camName);
        }
        return out;
    }

    // ---- Include-toggle clicking ----
    modal.querySelectorAll('.slp-bycam-incl').forEach(function (tog) {
        tog.addEventListener('click', function () {
            var camName = camNames[parseInt(tog.getAttribute('data-cam'))];
            // Blocked or permanently-empty columns aren't togglable.
            if (tog.classList.contains('disabled')) return;
            colInclude[camName] = !colInclude[camName];
            clearError();
            updateDownloadStates();
        });
    });

    // ---- Reprojection toggle (mirrors showSlpExportModal) ----
    var reprojCheckbox = document.getElementById('slpByCamReproj');
    var reprojToggle = document.getElementById('slpByCamReprojToggle');
    var toggleOptions = reprojToggle.querySelectorAll('.slp-toggle-option');
    function updateReprojToggleState() {
        if (reprojCheckbox.checked) reprojToggle.classList.remove('slp-toggle-disabled');
        else reprojToggle.classList.add('slp-toggle-disabled');
    }
    reprojCheckbox.addEventListener('change', updateReprojToggleState);

    // "Save Reprojections" is only meaningful when at least one session has
    // reprojected instances (i.e. triangulation/tracking has been computed, so
    // an InstanceGroup carries a reprojection for some camera). Disable the
    // whole row otherwise.
    function anySessionHasReprojections() {
        for (var s = 0; s < sessions.length; s++) {
            var igMap = sessions[s] && sessions[s].instanceGroups;
            if (!igMap) continue;
            for (var groups of igMap.values()) {
                for (var g = 0; g < groups.length; g++) {
                    if (groups[g].reprojectedInstances && groups[g].reprojectedInstances.size > 0) {
                        return true;
                    }
                }
            }
        }
        return false;
    }
    if (!anySessionHasReprojections()) {
        reprojCheckbox.checked = false;
        reprojCheckbox.disabled = true;
        var reprojRow = document.getElementById('slpByCamReprojRow');
        if (reprojRow) {
            reprojRow.classList.add('slp-inc-row-disabled');
            reprojRow.title = 'No reprojections available — triangulate or track a session first.';
        }
    }
    updateReprojToggleState();
    toggleOptions.forEach(function (opt) {
        opt.addEventListener('click', function () {
            if (reprojCheckbox.checked) {
                toggleOptions.forEach(function (o) { o.classList.remove('slp-toggle-active'); });
                opt.classList.add('slp-toggle-active');
            }
        });
    });

    function buildColumnSelections(camName) {
        var selections = [];
        for (var s = 0; s < sessions.length; s++) {
            if (!cellOn[cellKey(s, camName)]) continue;
            var vfInfo = cellLookup[s][camName];
            if (!vfInfo) continue;
            selections.push({
                session: sessions[s],
                cameraName: camName,
                videoFileInfo: vfInfo,
            });
        }
        return selections;
    }

    function sanitizeFilename(name) {
        var base = String(name).replace(/\.[^.\/]+$/, '');      // drop a trailing extension
        base = base.replace(/[\\\/:*?"<>|]+/g, '_').trim();       // strip path-unsafe chars
        return (base || 'view') + '.slp';
    }

    /** The last folder of a path ("sess/21241563/21241563-….mp4" → "21241563"), any separator. */
    function parentDirName(p) {
        var parts = String(p || '').split(/[\\\/]/).filter(Boolean);
        return parts.length >= 2 ? parts[parts.length - 2] : null;
    }
    function baseName(p) {
        var parts = String(p || '').split(/[\\\/]/).filter(Boolean);
        return parts.length ? parts[parts.length - 1] : null;
    }

    /**
     * Where Download All writes a camera's file, in the picked folder `root`.
     * A camera exported from ONE session whose folder is in `root` (the folder
     * load's `state.cameraDirMap`, else the folder its video sits in, else the
     * camera's name) gets `<source stem>_proofread.slp` in that folder, the
     * source being the `.slp` its 2D came from (`chooseProofreadSource`; the
     * video's name when the folder has no `.slp`). Otherwise — several sessions
     * in one file, or no such folder — `<camera>.slp` in `root`, as before.
     * @returns {Promise<{dir, name: string, path: string, inCameraFolder: boolean}>}
     */
    async function cameraTarget(root, camName) {
        var flat = sanitizeFilename(camName);
        var fallback = { dir: root, name: flat, path: flat, inCameraFolder: false };
        var sels = buildColumnSelections(camName);
        if (sels.length !== 1) return fallback;
        var vf = sels[0].videoFileInfo || {};
        var videoPath = vf.videoPath || (vf.file && (vf.file.webkitRelativePath || vf.file.name)) || '';
        var tried = {};
        var dirNames = [state.cameraDirMap && state.cameraDirMap[camName], parentDirName(videoPath), camName];
        for (var d = 0; d < dirNames.length; d++) {
            var dn = dirNames[d];
            if (!dn || tried[dn]) continue;
            tried[dn] = true;
            var sub;
            try { sub = await root.getDirectoryHandle(dn); } catch (e) { continue; }
            var slps = [];
            for await (var h of sub.values()) {
                if (h.kind !== 'file' || !/\.slp$/i.test(h.name)) continue;
                var meta = await h.getFile();
                slps.push({ name: h.name, lastModified: meta.lastModified });
            }
            var src = chooseProofreadSource(slps, vf.slpFilename);
            var name = proofreadSlpName(src ? src.name : (baseName(videoPath) || flat));
            return { dir: sub, name: name, path: dn + '/' + name, inCameraFolder: true };
        }
        return fallback;
    }

    // ---- Download All (folder export) ----
    // `cancelled` lets Esc abort an in-progress export between files.
    var exporting = false;
    var cancelled = false;
    var dlAllBtn = document.getElementById('slpByCamDownloadAll');
    dlAllBtn.addEventListener('click', async function () {
        clearError();
        var cols = exportableColumns();
        if (cols.length === 0) {
            showError('No cameras selected to export.');
            return;
        }

        var saveReproj = reprojCheckbox.checked;
        var activeToggle = reprojToggle.querySelector('.slp-toggle-active');
        var reprojAsUser = saveReproj
            ? (activeToggle && activeToggle.getAttribute('data-value') === 'user')
            : null;
        // User labels always included; predicted/reprojected per the checkboxes.
        var includePred = document.getElementById('slpByCamIncPred').checked;
        var instanceFilter = { user: true, predicted: includePred, reprojected: saveReproj };

        // Always prompt for a destination folder so the user picks where this
        // download lands (don't silently reuse a handle cached by an earlier
        // export). It opens in the project's folder (`pickExportFolder`). Fall
        // back to per-file browser downloads when the File System Access API is
        // unavailable.
        var dirHandle = null;
        var useDirectory = !!window.showDirectoryPicker;
        if (useDirectory) {
            try {
                dirHandle = await pickExportFolder();
                state.exportDirHandle = dirHandle;
            } catch (pickErr) {
                if (pickErr && pickErr.name === 'AbortError') return; // user cancelled
                console.error('[slp-export-bycam] folder pick failed:', pickErr);
                showError(pickErr.message || String(pickErr));
                return;
            }
        }

        // Cameras the streaming writer would sweep one by one (a lazy project
        // that would truncate) are built in ONE sweep per session: hydrating the
        // frames is nearly all of a sweep's cost, so 8 cameras cost about one.
        var sweepGroups = [];   // [{ session, cams: [camName], sels: [selection] }]
        var prebuilt = {};      // camName -> bytes from the shared sweep
        cols.forEach(function (cn) {
            var sels = buildColumnSelections(cn);
            if (sels.length !== 1 || !cameraExportUsesSweep(sels[0], reprojAsUser, instanceFilter)) return;
            var g = sweepGroups.find(function (x) { return x.session === sels[0].session; });
            if (!g) sweepGroups.push(g = { session: sels[0].session, cams: [], sels: [] });
            g.cams.push(cn);
            g.sels.push(sels[0]);
        });
        // Cameras of a folder-loaded project (each rewritten from its own store)
        // and fully loaded cameras (each built from memory): built one after
        // another here while workers compress them side by side
        // (`exportCamerasInWorkers`), as one step before the per-camera steps.
        // A single such camera stays in the per-camera loop.
        var rewrite = { cams: [], sels: [] };
        cols.forEach(function (cn) {
            var sels = buildColumnSelections(cn);
            if (sels.length !== 1 || cameraExportUsesSweep(sels[0], reprojAsUser, instanceFilter) ||
                !(cameraExportUsesLazyRewrite(sels[0], reprojAsUser, instanceFilter) ||
                  cameraExportUsesEagerBuild(sels[0], reprojAsUser, instanceFilter))) return;
            rewrite.cams.push(cn);
            rewrite.sels.push(sels[0]);
        });
        if (rewrite.cams.length < 2) rewrite = { cams: [], sels: [] };

        // Progress: the app's card (ui/loading-overlay.js). The shared sweep is
        // a step of its own, its frames on the bar; then one step per camera: a
        // camera built here in one go (the store re-emitted, or a fully loaded
        // project) shows the spinner while it builds. Files save in the
        // background, up to SAVES_IN_FLIGHT at once: over an SMB share Chrome's
        // close() reads each file back slowly, so one file's wait need not hold
        // up the next. The modal sits above the card's layer, so it steps aside
        // for the run and comes back on cancel or failure.
        var SAVES_IN_FLIGHT = 4;
        var title = 'Export SLEAP by Camera';
        var sweepSteps = sweepGroups.length + (rewrite.cams.length ? 1 : 0);
        var steps = sweepSteps + cols.length;
        function cardOpts(step, extra) {
            return Object.assign({ title: title, step: step, steps: steps, detail: 'Esc cancels' }, extra || {});
        }
        function onSweepProgress(step, label) {
            return function (done, total) {
                if (cancelled) throw new ExportCancelled();
                showLoadingProgress(label, done, total, cardOpts(step));
            };
        }
        exporting = true;
        cancelled = false;
        dlAllBtn.disabled = true;
        overlay.style.display = 'none';
        var exported = 0, inCameraFolders = 0;
        var saving = [];   // saves in flight, oldest first
        var succeeded = false;
        var failure = null;
        // While files save, the card's bar counts the files saved (written AND
        // closed) out of all the export's files, and moves as each one lands.
        // Files, not bytes: over a share Chrome's close() reads the whole file
        // back (most of a save's time) and reports nothing, so a byte count
        // would race to the end of write() and then stall.
        var savingStep = 0;   // the step the saving bar shows (0 = something else is on the card)
        function showSaving(step) {
            savingStep = step;
            showLoadingProgress('Saving files in ' + dirHandle.name, exported, cols.length,
                cardOpts(step, { unit: cols.length === 1 ? 'file' : 'files' }));
        }
        async function saveFile(target, blob) {
            var fh = await target.dir.getFileHandle(target.name, { create: true });
            var writable = await fh.createWritable();
            await writable.write(blob);
            await writable.close();
            exported++;
            if (target.inCameraFolder) inCameraFolders++;
            if (savingStep && !cancelled) showSaving(savingStep);
        }
        try {
            for (var g = 0; g < sweepGroups.length && !cancelled; g++) {
                var grp = sweepGroups[g];
                var label = 'Reading ' + grp.cams.length + ' camera' + (grp.cams.length === 1 ? '' : 's');
                showLoading(label + '…', cardOpts(g + 1));
                await yieldToPaint();
                var sweptBytes = await exportCamerasSlpStreaming(grp.session,
                    grp.sels.map(function (sel) { return { cameraName: sel.cameraName, videoFileInfo: sel.videoFileInfo }; }),
                    reprojAsUser, instanceFilter, { onProgress: onSweepProgress(g + 1, label) });
                grp.cams.forEach(function (cn, k) { prebuilt[cn] = sweptBytes[k]; });
            }
            if (rewrite.cams.length && !cancelled) {
                var rwStep = sweepGroups.length + 1;
                var rwLabel = 'Writing ' + rewrite.cams.length + ' cameras';
                showLoading(rwLabel + '…', cardOpts(rwStep));
                await yieldToPaint();
                var rewritten = await exportCamerasInWorkers(rewrite.sels, reprojAsUser, instanceFilter, {
                    onProgress: function (done, total) {
                        if (cancelled) throw new ExportCancelled();
                        showLoadingProgress(rwLabel, done, total, cardOpts(rwStep, { unit: 'cameras' }));
                    },
                });
                rewrite.cams.forEach(function (cn, k) { if (rewritten[k]) prebuilt[cn] = rewritten[k]; });
            }
            for (var i = 0; i < cols.length; i++) {
                if (cancelled) break;
                var camName = cols[i];
                var step = sweepSteps + i + 1;
                var target;
                if (useDirectory) {
                    // Saves in flight keep their bar; a quick lookup needs no card of its own.
                    if (!savingStep) showLoading('Finding ' + camName + '\'s folder…', cardOpts(step));
                    target = await cameraTarget(dirHandle, camName);
                } else {
                    // Downloads land flat; still named after the source when the load recorded it.
                    var dlSels = buildColumnSelections(camName);
                    var dlSrc = dlSels.length === 1 && dlSels[0].videoFileInfo && dlSels[0].videoFileInfo.slpFilename;
                    var dlName = dlSrc ? proofreadSlpName(dlSrc) : sanitizeFilename(camName);
                    target = { dir: null, name: dlName, path: dlName, inCameraFolder: false };
                }
                var blob;
                if (prebuilt[camName]) {
                    blob = new Blob([prebuilt[camName]], { type: 'application/x-hdf5' });
                    prebuilt[camName] = null;
                } else {
                    savingStep = 0;
                    showLoading('Writing ' + target.path + '…', cardOpts(step));
                    await yieldToPaint();   // paint before a one-step camera holds the thread
                    if (cancelled) break;
                    blob = await exportSlpMultiSession(buildColumnSelections(camName), reprojAsUser, instanceFilter,
                        { onProgress: onSweepProgress(step, camName) });
                }
                if (cancelled) break;
                if (!useDirectory) {
                    downloadBlob(blob, target.name);
                    exported++;
                    continue;
                }
                showSaving(step);
                if (saving.length >= SAVES_IN_FLIGHT) await saving.shift();
                var pending = saveFile(target, blob);
                pending.catch(function () { /* awaited below; this only keeps it from being "unhandled" */ });
                saving.push(pending);
            }
            if (saving.length) {
                showSaving(steps);
                while (saving.length) await saving.shift();
            }
            savingStep = 0;
            if (cancelled) {
                setStatus('Download All cancelled (' + exported + ' of ' + cols.length + ' written)', 'warning');
            } else {
                var where = '';
                if (dirHandle) {
                    var flatCount = exported - inCameraFolders;
                    var parts = [];
                    if (inCameraFolders) parts.push(inCameraFolders + ' in camera folders as <source>_proofread.slp');
                    if (flatCount) parts.push(flatCount + ' as <camera>.slp' + (inCameraFolders ? ' (no camera folder found)' : ''));
                    where = ' to ' + dirHandle.name + ': ' + parts.join('; ');
                }
                setStatus('Exported ' + exported + ' SLP file'
                    + (exported === 1 ? '' : 's') + where, 'success');
                succeeded = true;
            }
        } catch (err) {
            savingStep = 0;   // the files still landing must not repaint the bar over the outcome
            // Let the files already handed over finish (or fail) before reporting.
            await Promise.allSettled(saving);
            saving = [];
            if (err instanceof ExportCancelled) {
                setStatus('Download All cancelled (' + exported + ' of ' + cols.length + ' written)', 'warning');
            } else {
                console.error('[slp-export-bycam]', err);
                showError(err.message || String(err));
                failure = err;
            }
        } finally {
            exporting = false;
            hideLoading();
            overlay.style.display = '';
            updateDownloadStates();
        }
        // On full success, close the modal and show a quick confirmation; on
        // failure leave the modal open (so the user can retry) and pop an error.
        if (succeeded) {
            closeModal();
            showExportResultPopup('Download Successful', true);
        } else if (failure) {
            showExportResultPopup('Download Failed: ' + (failure.message || String(failure)), false);
        }
    });

    // Set initial toggle/button states.
    updateDownloadStates();

    // ---- Close (button + Esc convention) ----
    function closeModal() {
        document.removeEventListener('keydown', onKeydown);
        overlay.remove();
    }
    function onKeydown(e) {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        // Mid-export, Esc cancels the run rather than tearing down the modal.
        if (exporting) { cancelled = true; return; }
        closeModal();
    }
    document.addEventListener('keydown', onKeydown);
    document.getElementById('slpByCamClose').addEventListener('click', closeModal);
}

// ============================================
// Export SLEAP File Per Session Modal
// ============================================

/**
 * Per-session bulk SLP export. For the OPEN/ACTIVE session, writes one 2D SLEAP
 * file per camera into that camera's associated directory (`state.cameraDirMap`)
 * inside a folder the user picks. Output names are versioned (`_vN`) so source
 * `.slp` files are never overwritten. A small options modal lets the user choose
 * whether to include Predicted instances and Reprojections (and, for the latter,
 * whether they are emitted as UserInstance or PredictedInstance); user labels are
 * always included. Mirrors showSlpExportAllModal's directory-writing flow but
 * scoped to a single session with no per-session grouping subfolder. Falls back
 * to flat browser downloads when the File System Access API is unavailable.
 */
export function showSlpExportPerSessionModal() {
    if (!state.sessions || state.sessions.length === 0) {
        setStatus('No sessions to export', 'warning');
        return;
    }
    var activeIdx = (typeof state.activeSessionIdx === 'number' && state.activeSessionIdx >= 0)
        ? state.activeSessionIdx : 0;
    var session = state.sessions[activeIdx];
    if (!session) { setStatus('No active session to export', 'warning'); return; }
    var sessName = session.name || ('Session ' + (activeIdx + 1));

    // Build one entry per assigned-camera video file in the ACTIVE session.
    var entries = [];
    for (var i = 0; i < state.videoFiles.length; i++) {
        var vf = state.videoFiles[i];
        if (!vf.assignedCamera) continue;
        // `sessionIdx` is unset for videos loaded via "Load Videos + Load
        // Calibration" (autoAssignVideosToCameras never sets it) — treat as 0.
        var vfSessIdx = (typeof vf.sessionIdx === 'number') ? vf.sessionIdx : 0;
        if (vfSessIdx !== activeIdx) continue;
        var camName = vf.assignedCamera || vf.name;
        // Versioned output name (same convention as showSlpExportAllModal).
        var outputName;
        if (vf.slpFilename) {
            var stem = vf.slpFilename.replace(/\.[^.]+$/, '');
            var vm = stem.match(/_(?:3D_)?v(\d+)$/);
            var nv = vm ? parseInt(vm[1]) + 1 : 1;
            var bs = vm ? stem.replace(/_(?:3D_)?v\d+$/, '') : stem;
            outputName = bs + '_v' + nv + '.slp';
        } else {
            var vn = (vf.file && vf.file.name) ? vf.file.name : (vf.name || 'video');
            outputName = vn.replace(/\.[^.]+$/, '') + '_v1.slp';
        }
        entries.push({
            camName: camName,
            videoFile: vf,
            outputName: outputName,
            dirName: state.cameraDirMap[camName] || camName,
            download: true,   // per-row Download toggle; defaults ON
        });
    }

    if (entries.length === 0) {
        setStatus('Active session has no camera views to export', 'warning');
        return;
    }

    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';
    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal slp-export-modal slp-export-persession-modal';

    // Camera names, directories and filenames all come from user files, so they
    // go through the markup escaped — a name containing a quote would otherwise
    // break out of the `value`/`title` attribute.
    function esc(v) {
        return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    var rowsHtml = '';
    for (var ri = 0; ri < entries.length; ri++) {
        var en = entries[ri];
        rowsHtml +=
            '<tr>' +
            '<td class="slp-ps-dl-cell"><input type="checkbox" class="slp-ps-dl" data-idx="' + ri + '" checked></td>' +
            '<td>' + esc(en.camName) + '</td>' +
            '<td class="slp-ps-dir" title="' + esc(en.dirName) + '">' + esc(en.dirName) + '/</td>' +
            // spellcheck off: the red squiggle under every `_h265_CRF30_denoised`
            // segment is noise, not a typo. `title` carries the full name, since
            // the field elides names too long for the column.
            '<td><input type="text" class="slp-ps-filename" data-idx="' + ri + '"'
            + ' spellcheck="false" autocomplete="off" autocapitalize="off"'
            + ' title="' + esc(en.outputName) + '" value="' + esc(en.outputName) + '"></td>' +
            '</tr>';
    }

    modal.innerHTML =
        '<h3>Export SLEAP File Per Session</h3>' +
        '<div class="slp-export-note">Writes one 2D SLEAP file per camera in <b>' + sessName + '</b> '
        + 'into each camera\'s associated directory inside a folder you choose. Tracks are written '
        + 'as the identities, if any are assigned, so a track is the same animal in every camera.</div>' +
        '<div class="slp-export-table-container">' +
        '<table class="data-table slp-export-table">' +
        '<thead><tr><th class="slp-ps-dl-cell">Download</th><th>Camera</th><th>Directory</th><th>Output Filename</th></tr></thead>' +
        '<tbody>' + rowsHtml + '</tbody>' +
        '</table>' +
        '</div>' +
        slpIncludeGroupHtml({
            predId: 'slpPsIncPred',
            reprojId: 'slpPsIncReproj',
            reprojRowId: 'slpPsIncReprojRow',
            reprojToggleId: 'slpPsReprojToggle',
        }) +
        '<div class="slp-export-error" id="slpPsError"></div>' +
        '<div class="modal-actions">' +
        '<button id="slpPsCancel">Cancel</button>' +
        '<button class="primary" id="slpPsExport">Export</button>' +
        '</div>';

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    var errorDiv = document.getElementById('slpPsError');
    function clearError() { errorDiv.textContent = ''; }
    function showError(msg) { errorDiv.textContent = msg; }

    // Editable per-camera output filenames.
    modal.querySelectorAll('.slp-ps-filename').forEach(function (input) {
        input.addEventListener('change', function () {
            var idx = parseInt(input.getAttribute('data-idx'));
            entries[idx].outputName = input.value.trim() || entries[idx].outputName;
            input.value = entries[idx].outputName;
            input.title = entries[idx].outputName;   // hover shows the elided tail
        });
    });

    // Per-row Download toggle — only checked rows are exported. The row dims
    // when off so the column reads at a glance.
    modal.querySelectorAll('.slp-ps-dl').forEach(function (cb) {
        cb.addEventListener('change', function () {
            var idx = parseInt(cb.getAttribute('data-idx'));
            entries[idx].download = cb.checked;
            var row = cb.closest('tr');
            if (row) row.classList.toggle('slp-ps-off', !cb.checked);
            clearError();
        });
    });

    // Reprojection emit-mode toggle is only active when Reprojections is checked.
    var reprojCheckbox = document.getElementById('slpPsIncReproj');
    var reprojToggle = document.getElementById('slpPsReprojToggle');
    var reprojOpts = reprojToggle.querySelectorAll('.slp-toggle-option');
    function updateReprojToggleState() {
        if (reprojCheckbox.checked) reprojToggle.classList.remove('slp-toggle-disabled');
        else reprojToggle.classList.add('slp-toggle-disabled');
    }
    reprojCheckbox.addEventListener('change', updateReprojToggleState);
    updateReprojToggleState();
    reprojOpts.forEach(function (opt) {
        opt.addEventListener('click', function () {
            if (!reprojCheckbox.checked) return;
            reprojOpts.forEach(function (o) { o.classList.remove('slp-toggle-active'); });
            opt.classList.add('slp-toggle-active');
        });
    });

    function closeModal() {
        document.removeEventListener('keydown', onKeydown);
        overlay.remove();
    }
    function onKeydown(e) {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        closeModal();
    }
    document.addEventListener('keydown', onKeydown);
    document.getElementById('slpPsCancel').addEventListener('click', closeModal);

    // ---- Export ----
    var exportBtn = document.getElementById('slpPsExport');
    exportBtn.addEventListener('click', async function () {
        clearError();
        if (!window.SleapIO) { showError('sleap-io.js not loaded yet'); return; }

        var selected = entries.filter(function (e) { return e.download; });
        if (selected.length === 0) {
            showError('No views selected to download — check at least one row.');
            return;
        }

        var includePred = document.getElementById('slpPsIncPred').checked;
        var includeReproj = reprojCheckbox.checked;
        var activeToggle = reprojToggle.querySelector('.slp-toggle-active');
        var reprojAsUser = includeReproj
            ? (activeToggle && activeToggle.getAttribute('data-value') === 'user')
            : null;
        // User labels always included; predicted/reprojected per the checkboxes.
        var instanceFilter = { user: true, predicted: includePred, reprojected: includeReproj };

        // Always prompt for a destination folder (don't silently reuse a handle
        // cached by an earlier export). Fall back to flat browser downloads when
        // the File System Access API is unavailable (can't nest into cam dirs).
        var useDirectory = !!window.showDirectoryPicker;
        var dirHandle = null;
        if (useDirectory) {
            try {
                dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
                state.exportDirHandle = dirHandle;
            } catch (pickErr) {
                if (pickErr && pickErr.name === 'AbortError') return; // cancelled
                console.error('[slp-export-persession] folder pick failed:', pickErr);
                showError(pickErr.message || String(pickErr));
                return;
            }
        }

        exportBtn.disabled = true;
        var origText = exportBtn.textContent;
        var exported = 0;
        try {
            for (var k = 0; k < selected.length; k++) {
                var en2 = selected[k];
                exportBtn.textContent = 'Exporting... (' + (k + 1) + '/' + selected.length + ')';
                var slpFilename = en2.outputName;
                if (!slpFilename.endsWith('.slp')) slpFilename += '.slp';

                var blob = await exportSlpClientSide(
                    session, en2.camName, reprojAsUser, en2.videoFile, slpFilename, instanceFilter
                );

                if (useDirectory) {
                    var subDirName = state.cameraDirMap[en2.camName] || en2.camName;
                    var subDir;
                    try {
                        subDir = await dirHandle.getDirectoryHandle(subDirName, { create: true });
                    } catch (e) {
                        console.warn('[export-persession] cannot access/create dir ' + subDirName + ':', e);
                        setStatus('Cannot write to ' + subDirName + '/ — skipping ' + en2.camName, 'warning');
                        continue;
                    }
                    var fileHandle = await subDir.getFileHandle(slpFilename, { create: true });
                    var writable = await fileHandle.createWritable();
                    await writable.write(blob);
                    await writable.close();
                } else {
                    downloadBlob(blob, slpFilename);
                }
                exported++;
            }
            setStatus('Exported ' + exported + ' SLP file' + (exported === 1 ? '' : 's')
                + ' for ' + sessName, 'success');
            closeModal();
            showExportResultPopup('Download Successful', true);
        } catch (err) {
            console.error('[slp-export-persession]', err);
            showError(err.message || String(err));
            showExportResultPopup('Download Failed: ' + (err.message || String(err)), false);
            exportBtn.disabled = false;
            exportBtn.textContent = origText;
        }
    });
}

// ============================================
// Export SLP (All Views) Modal
// ============================================

export function showSlpExportAllModal() {
    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';

    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal slp-export-modal slp-export-all-modal';

    // Build entries from ALL sessions, grouped by session
    var entries = [];
    var multiSession = state.sessions.length > 1;

    for (var sessIdx = 0; sessIdx < state.sessions.length; sessIdx++) {
        var sess = state.sessions[sessIdx];
        for (var i = 0; i < state.videoFiles.length; i++) {
            var vf = state.videoFiles[i];
            if (!vf.assignedCamera) continue;
            if (vf.sessionIdx !== sessIdx) continue;
            var camName = vf.assignedCamera || vf.name;
            var outputName;
            if (vf.slpFilename) {
                var stem = vf.slpFilename.replace(/\.[^.]+$/, '');
                var vm = stem.match(/_(?:3D_)?v(\d+)$/);
                var nv = vm ? parseInt(vm[1]) + 1 : 1;
                var bs = vm ? stem.replace(/_(?:3D_)?v\d+$/, '') : stem;
                outputName = bs + '_v' + nv + '.slp';
            } else {
                var vn = (vf.file && vf.file.name) ? vf.file.name : (vf.name || 'video');
                outputName = vn.replace(/\.[^.]+$/, '') + '_v1.slp';
            }

            // Per-camera stats using this entry's session
            var labeledFrames = 0, instanceCount = 0, triangulatedFrames = 0;
            for (var [sfIdx, sfg] of sess.frameGroups) {
                var sfHasLabeled = false;
                var sfCamInsts = sfg.instances.get(camName) || [];
                for (var sci = 0; sci < sfCamInsts.length; sci++) {
                    var sft = sfCamInsts[sci].type || 'user';
                    if (sft === 'user') { sfHasLabeled = true; instanceCount++; }
                    else if (sft === 'predicted') { sfHasLabeled = true; }
                }
                var sfUl = sfg.getUnlinkedInstances(camName);
                for (var sui = 0; sui < sfUl.length; sui++) {
                    if ((sfUl[sui].instance.type || 'user') === 'user') { sfHasLabeled = true; instanceCount++; }
                }
                if (sfHasLabeled) labeledFrames++;
                var sfGroups = sess.instanceGroups.get(sfIdx) || [];
                for (var sfgi = 0; sfgi < sfGroups.length; sfgi++) {
                    if (sfGroups[sfgi].points3d) { triangulatedFrames++; break; }
                }
            }

            entries.push({
                camName: camName,
                sessionIdx: sessIdx,
                sessionName: sess.name || ('Session ' + (sessIdx + 1)),
                session: sess,
                outputName: outputName,
                videoFile: vf,
                labeledFrames: labeledFrames,
                instanceCount: instanceCount,
                triangulatedFrames: triangulatedFrames,
                selected: true,
                reprojMode: 'none', // 'none', 'user', 'predicted'
            });
        }
    }

    if (entries.length === 0) {
        setStatus('No video files loaded', 'warning');
        return;
    }

    // Build table rows, grouped by session
    var tableRows = '';
    var lastSessionIdx = -1;
    for (var ei = 0; ei < entries.length; ei++) {
        var e = entries[ei];
        // Session header row when session changes (multi-session only)
        if (multiSession && e.sessionIdx !== lastSessionIdx) {
            lastSessionIdx = e.sessionIdx;
            tableRows +=
                '<tr class="slp-export-session-header">' +
                '<td colspan="6" style="font-weight:bold; background:#2a2a3a; padding:6px 8px;">' +
                e.sessionName +
                '</td></tr>';
        }
        tableRows +=
            '<tr class="slp-export-row slp-all-row slp-all-selected" data-idx="' + ei + '">' +
            '<td>' + e.camName + '</td>' +
            '<td><input type="text" class="slp-all-filename" value="' + e.outputName + '" data-idx="' + ei + '"></td>' +
            '<td>' + e.labeledFrames + '</td>' +
            '<td>' + e.instanceCount + '</td>' +
            '<td>' + e.triangulatedFrames + '</td>' +
            '<td class="slp-all-reproj-cell">' +
            '<span class="slp-reproj-toggle slp-all-reproj" data-idx="' + ei + '">' +
            '<span class="slp-toggle-option slp-toggle-active" data-value="none">None</span>' +
            '<span class="slp-toggle-option" data-value="user">User</span>' +
            '<span class="slp-toggle-option" data-value="predicted">Predicted</span>' +
            '</span>' +
            '</td>' +
            '</tr>';
    }

    modal.innerHTML =
        '<h3>Export SLP (All Sessions)</h3>' +
        '<div class="slp-export-table-container">' +
        '<table class="data-table slp-export-table">' +
        '<thead><tr><th>Camera</th><th>Output Filename</th><th>Labeled</th><th>Instances</th><th>Triangulated</th><th>Reprojections</th></tr></thead>' +
        '<tbody>' + tableRows + '</tbody>' +
        '</table>' +
        '</div>' +
        '<div class="slp-export-options" style="margin-top:10px;">' +
        '<label style="font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:var(--text-muted);display:block;margin-bottom:6px;">Include</label>' +
        '<label style="margin-right:14px;cursor:pointer;"><input type="checkbox" id="slpAllIncUser" checked> User Labels</label>' +
        '<label style="margin-right:14px;cursor:pointer;"><input type="checkbox" id="slpAllIncPred" checked> Predictions</label>' +
        '<label style="margin-right:14px;cursor:pointer;"><input type="checkbox" id="slpAllIncReproj" checked> Reprojections</label>' +
        '</div>' +
        '<div class="modal-actions">' +
        '<button id="slpAllCancel">Cancel</button>' +
        '<button class="primary" id="slpAllExport">Export</button>' +
        '</div>';

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    // Row click toggles selection (click on row itself, not inputs)
    var rows = modal.querySelectorAll('.slp-all-row');
    rows.forEach(function (row) {
        row.addEventListener('click', function (ev) {
            if (ev.target.tagName === 'INPUT' || ev.target.closest('.slp-reproj-toggle')) return;
            var idx = parseInt(row.getAttribute('data-idx'));
            entries[idx].selected = !entries[idx].selected;
            row.classList.toggle('slp-all-selected', entries[idx].selected);
        });
    });

    // Filename inputs update entries
    modal.querySelectorAll('.slp-all-filename').forEach(function (input) {
        input.addEventListener('change', function () {
            var idx = parseInt(input.getAttribute('data-idx'));
            entries[idx].outputName = input.value.trim() || entries[idx].outputName;
        });
        input.addEventListener('click', function (ev) { ev.stopPropagation(); });
    });

    // Per-row reproj toggle
    modal.querySelectorAll('.slp-all-reproj').forEach(function (toggle) {
        var opts = toggle.querySelectorAll('.slp-toggle-option');
        opts.forEach(function (opt) {
            opt.addEventListener('click', function (ev) {
                ev.stopPropagation();
                var idx = parseInt(toggle.getAttribute('data-idx'));
                opts.forEach(function (o) { o.classList.remove('slp-toggle-active'); });
                opt.classList.add('slp-toggle-active');
                entries[idx].reprojMode = opt.getAttribute('data-value');
            });
        });
    });

    // Cancel
    document.getElementById('slpAllCancel').addEventListener('click', function () {
        overlay.remove();
    });

    // Export
    document.getElementById('slpAllExport').addEventListener('click', async function () {
        var selected = entries.filter(function (e) { return e.selected; });
        if (selected.length === 0) {
            setStatus('No views selected for export', 'warning');
            return;
        }

        var SIO = window.SleapIO;
        if (!SIO) { setStatus('sleap-io.js not loaded yet', 'error'); return; }

        var exportBtn = document.getElementById('slpAllExport');
        exportBtn.disabled = true;
        exportBtn.textContent = 'Exporting...';

        try {
            // Get directory handle (reuse cached or prompt)
            var dirHandle = state.exportDirHandle;
            if (!dirHandle) {
                dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
                state.exportDirHandle = dirHandle;
            }

            // Build instance type filter from checkboxes
            var instanceFilter = {
                user: document.getElementById('slpAllIncUser').checked,
                predicted: document.getElementById('slpAllIncPred').checked,
                reprojected: document.getElementById('slpAllIncReproj').checked,
            };

            var exported = 0;
            for (var si = 0; si < selected.length; si++) {
                var entry = selected[si];
                // reprojAsUser: null skips reprojections, true = UserInstance,
                // false = PredictedInstance. Both the global Include
                // toggle AND per-row "None" must skip — a prior version
                // dropped only on the global toggle, so rows marked None
                // still got their reprojections emitted as PredictedInstance
                // (since 'none' !== 'user' evaluates to false, not null).
                var reprojAsUser;
                if (!instanceFilter.reprojected || entry.reprojMode === 'none') {
                    reprojAsUser = null;
                } else {
                    reprojAsUser = entry.reprojMode === 'user';
                }
                var slpFilename = entry.outputName;
                if (!slpFilename.endsWith('.slp')) slpFilename += '.slp';

                // Use this entry's session for export
                var slpBlob = await exportSlpClientSide(
                    entry.session, entry.camName, reprojAsUser, entry.videoFile, slpFilename, instanceFilter
                );

                // Build directory path: session/camera (multi-session) or camera (single)
                var targetDir = dirHandle;
                if (multiSession) {
                    var sessionDirName = entry.sessionName;
                    try {
                        targetDir = await dirHandle.getDirectoryHandle(sessionDirName, { create: true });
                    } catch (e) {
                        console.warn('[export-all] Could not create session dir ' + sessionDirName + ':', e);
                        setStatus('Cannot create ' + sessionDirName + '/ — skipping', 'warning');
                        continue;
                    }
                }

                var subDirName = state.cameraDirMap[entry.camName] || entry.camName;
                var subDir;
                try {
                    subDir = await targetDir.getDirectoryHandle(subDirName, { create: false });
                } catch (e) {
                    try {
                        subDir = await targetDir.getDirectoryHandle(subDirName, { create: true });
                    } catch (e2) {
                        console.warn('[export-all] Could not access/create dir ' + subDirName + ':', e2);
                        setStatus('Cannot write to ' + subDirName + '/ — skipping ' + entry.camName, 'warning');
                        continue;
                    }
                }

                var fileHandle = await subDir.getFileHandle(slpFilename, { create: true });
                var writable = await fileHandle.createWritable();
                await writable.write(slpBlob);
                await writable.close();
                exported++;

                exportBtn.textContent = 'Exporting... (' + (si + 1) + '/' + selected.length + ')';
            }

            setStatus('Exported ' + exported + ' SLP file(s)', 'success');
            overlay.remove();
        } catch (err) {
            if (err.name === 'AbortError') {
                // User cancelled directory picker
                exportBtn.disabled = false;
                exportBtn.textContent = 'Export';
                return;
            }
            console.error('[slp-export-all]', err);
            setStatus('Export failed: ' + err.message, 'error');
            exportBtn.disabled = false;
            exportBtn.textContent = 'Export';
        }
    });
}

// ============================================
// Multi-Frame Triangulation Modal
// ============================================

/**
 * Condense an array of frame indices into human-readable ranges.
 * e.g. [10,11,12,13,15,23,40,41,42] -> "10–13, 15, 23, 40–42"
 */
function condenseMissingFrames(frames) {
    if (frames.length === 0) return '';
    frames.sort(function (a, b) { return a - b; });
    var ranges = [];
    var start = frames[0];
    var end = frames[0];
    for (var i = 1; i < frames.length; i++) {
        if (frames[i] === end + 1) {
            end = frames[i];
        } else {
            ranges.push(start === end ? start.toLocaleString('en-US') : start.toLocaleString('en-US') + '–' + end.toLocaleString('en-US'));
            start = frames[i];
            end = frames[i];
        }
    }
    ranges.push(start === end ? start.toLocaleString('en-US') : start.toLocaleString('en-US') + '–' + end.toLocaleString('en-US'));
    return ranges.join('; ');       // not ', ': the numbers carry thousands commas ("1,234–1,240; 2,000")
}

export function showTriangulateMultiFrameModal() {
    if (!state.session) {
        setStatus('No session loaded', 'warning');
        return;
    }
    if (!sessionHasCalibration()) {
        showCalibrationRequiredPopup();
        return;
    }
    if (state.session.cameras.length < 2) {
        setStatus('Need at least 2 cameras for triangulation', 'warning');
        return;
    }

    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';

    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal';

    var maxFrame = state.totalFrames - 1;

    // Build camera views list from session cameras
    var viewsList = '<ul class="modal-view-list">';
    for (var ci = 0; ci < state.session.cameras.length; ci++) {
        viewsList += '<li>' + state.session.cameras[ci].name + '</li>';
    }
    viewsList += '</ul>';

    modal.innerHTML =
        '<h3>Choose Frames for Triangulation</h3>' +
        '<div class="range-slider-container">' +
        '  <div class="range-slider-track"></div>' +
        '  <div class="range-slider-fill" id="tfSliderFill"></div>' +
        '  <input type="range" id="tfRangeStart" min="0" max="' + maxFrame + '" value="0">' +
        '  <input type="range" id="tfRangeEnd" min="0" max="' + maxFrame + '" value="' + maxFrame + '">' +
        '</div>' +
        '<div class="modal-range-row">' +
        '<div class="frame-inputs-row">' +
        '  <label>Start</label>' +
        '  <input type="number" id="tfInputStart" min="1" max="' + (maxFrame + 1) + '" value="1">' +
        '  <span class="separator">—</span>' +
        '  <label>End</label>' +
        '  <input type="number" id="tfInputEnd" min="1" max="' + (maxFrame + 1) + '" value="' + (maxFrame + 1) + '">' +
        '</div>' +
        '<div class="modal-views-section">' +
        '  <label>Cameras</label>' + viewsList +
        '</div>' +
        '</div>' +
        '<div class="multi-frame-error" id="tfError" style="display:none;"></div>' +
        '<div class="multi-frame-progress" id="tfProgress" style="display:none;">' +
        '  <div class="progress-label" id="tfProgressLabel">0 / 0 frames</div>' +
        '  <div class="progress-bar-track"><div class="progress-bar-fill" id="tfProgressFill" style="width:0%"></div></div>' +
        '</div>' +
        '<div class="modal-actions" id="tfActions">' +
        '  <button id="tfCancel">Cancel</button>' +
        '  <button class="primary" id="tfContinue">Continue</button>' +
        '</div>';

    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    var rangeStart = document.getElementById('tfRangeStart');
    var rangeEnd = document.getElementById('tfRangeEnd');
    var inputStart = document.getElementById('tfInputStart');
    var inputEnd = document.getElementById('tfInputEnd');
    var sliderFill = document.getElementById('tfSliderFill');

    function updateSliderFill() {
        var s = parseInt(rangeStart.value);
        var e = parseInt(rangeEnd.value);
        var max = parseInt(rangeStart.max) || 1;
        var leftPct = (s / max) * 100;
        var rightPct = (e / max) * 100;
        sliderFill.style.left = leftPct + '%';
        sliderFill.style.width = (rightPct - leftPct) + '%';
    }

    function syncSliders() {
        var s = parseInt(rangeStart.value);
        var e = parseInt(rangeEnd.value);
        if (s > e) {
            rangeStart.value = e;
            s = e;
        }
        inputStart.value = s + 1;
        inputEnd.value = e + 1;
        updateSliderFill();
        // Clear error when range changes
        document.getElementById('tfError').style.display = 'none';
    }

    rangeStart.addEventListener('input', syncSliders);
    rangeEnd.addEventListener('input', syncSliders);

    inputStart.addEventListener('change', function () {
        var v = parseInt(inputStart.value) - 1;
        if (isNaN(v) || v < 0) v = 0;
        if (v > parseInt(rangeEnd.value)) v = parseInt(rangeEnd.value);
        if (v > maxFrame) v = maxFrame;
        rangeStart.value = v;
        syncSliders();
    });

    inputEnd.addEventListener('change', function () {
        var v = parseInt(inputEnd.value) - 1;
        if (isNaN(v) || v < 0) v = 0;
        if (v < parseInt(rangeStart.value)) v = parseInt(rangeStart.value);
        if (v > maxFrame) v = maxFrame;
        rangeEnd.value = v;
        syncSliders();
    });

    updateSliderFill();

    document.getElementById('tfCancel').addEventListener('click', function () {
        overlay.remove();
    });

    document.getElementById('tfContinue').addEventListener('click', function () {
        // The boxes show 1-based frame numbers (`syncSliders` writes `s + 1`);
        // everything below is 0-based. Reading them as indices made the default
        // full range (1 … N) check index N, which does not exist, so the modal
        // refused its own defaults — and ran every typed range one frame late.
        var startFrame = parseInt(inputStart.value) - 1;
        var endFrame = parseInt(inputEnd.value) - 1;
        if (isNaN(startFrame) || isNaN(endFrame)) return;
        startFrame = Math.max(0, startFrame);
        endFrame = Math.min(maxFrame, endFrame);
        if (startFrame > endFrame) return;

        // Validate: check all frames in range have identity assignment
        var missingFrames = [];
        for (var f = startFrame; f <= endFrame; f++) {
            var frameGroupsList = state.session.instanceGroups.get(f);
            if (!frameGroupsList || frameGroupsList.length === 0) {
                missingFrames.push(f);
            }
        }

        if (missingFrames.length > 0) {
            var errorEl = document.getElementById('tfError');
            if (missingFrames.length === 1) {
                errorEl.textContent = 'Frame ' + (missingFrames[0] + 1).toLocaleString('en-US') + ' does not have identity assignment.';
            } else {
                errorEl.textContent = 'Frames [' + condenseMissingFrames(missingFrames.map(function(f) { return f + 1; })) + '] do not have identity assignment.';
            }
            errorEl.style.display = 'block';
            return;
        }

        // Hide error, action buttons; show progress
        document.getElementById('tfError').style.display = 'none';
        document.getElementById('tfActions').style.display = 'none';
        document.getElementById('tfProgress').style.display = 'block';
        rangeStart.disabled = true;
        rangeEnd.disabled = true;
        inputStart.disabled = true;
        inputEnd.disabled = true;

        runMultiFrameTriangulation(startFrame, endFrame, overlay);
    });
}

async function runMultiFrameTriangulation(startFrame, endFrame, overlayEl) {
    var totalFrames = endFrame - startFrame + 1;
    var progressLabel = document.getElementById('tfProgressLabel');
    var progressFill = document.getElementById('tfProgressFill');

    // THE method for the whole range: Settings ▸ Triangulation Wizard, as for
    // Group by Track. This modal has no method picker, so the configured default
    // is the user's instruction; it used to pass none, which solved with DLT
    // whatever the setting said. Named in the progress, summary and status text
    // so the method — and its cost, Refined running ~3x-6x DLT — is visible.
    var method = resolveTriangulationMethod(null);
    var methodLabel = triangulationMethodLabel(method);

    var result = await triangulateMultiFrameInstances(startFrame, endFrame, function (completed, total) {
        var pct = Math.round((completed / total) * 100);
        if (progressLabel) progressLabel.textContent = completed.toLocaleString('en-US') + ' / ' + total.toLocaleString('en-US') + ' frames via ' + methodLabel;
        if (progressFill) { progressFill.style.width = pct + '%'; noteProgress(progressFill, pct / 100); }
    }, method);

    // Update display for current frame
    drawAllOverlays(state.currentFrame);
    update3DViewport(state.currentFrame);
    if (viewport3d) viewport3d.fitToScene();

    var avgError = result.errN > 0 ? (result.errSum / result.errN).toFixed(2) : 'N/A';

    // Show summary and close button
    if (progressLabel) {
        progressLabel.textContent = 'Done — triangulated ' + result.triangulated.toLocaleString('en-US') + ' frames (' + result.totalGroups.toLocaleString('en-US') + ' groups, avg error: ' + avgError + 'px) via ' + methodLabel;
    }

    var actionsEl = document.getElementById('tfActions');
    if (actionsEl) {
        actionsEl.innerHTML = '<button class="primary" id="tfClose">Close</button>';
        actionsEl.style.display = 'flex';
        document.getElementById('tfClose').addEventListener('click', function () {
            overlayEl.remove();
        });
    }

    setStatus('Multi-frame triangulation complete: ' + result.triangulated.toLocaleString('en-US') + '/' + totalFrames.toLocaleString('en-US') + ' frames via ' + methodLabel + ', avg error: ' + avgError + 'px', 'success');

    // Update timeline: mark frames with grouped UserInstances, refresh track
    // bars. The frames re-solved are `result.frames`: `state.triangulationResults`
    // no longer holds them (see `triangulateMultiFrameInstances`).
    if (timeline) {
        for (var tfi = 0; tfi < result.frames.length; tfi++) {
            timeline.setFrameModified(result.frames[tfi], frameHasGroupedUserInstances(result.frames[tfi]));
        }
        timeline.refreshTracks(state.session);
    }
}

// ============================================
// Export Labels (simple JSON dump)
// ============================================

/**
 * Export every labeled frame as JSON.
 *
 * MEMORY + CORRECTNESS (luc3d #195). This used to iterate `state.session
 * .frameGroups` directly and build one giant object, which broke twice over on a
 * lazily reopened project:
 *
 *  - CORRECTNESS: only RESIDENT frames are in that map. Measured on the real
 *    project, 31 of 180,210 — so the export silently emitted ~0.02% of the
 *    labels into a structurally valid JSON file, with no warning. That is the
 *    worst kind of failure: a file that looks fine and is almost empty.
 *  - MEMORY: the naive fix (hydrate everything, then serialize) is worse — 2D for
 *    180,210 frames x 5 cameras resident at once, plus a multi-GB JSON string and
 *    the Blob copy of it, all inside the ~4 GB renderer cap.
 *
 * So it now STREAMS: `sweepLazyFrameWindows` hydrates a window, each frame is
 * serialized and written straight out, and the window is released. Peak memory is
 * one window plus one frame's JSON, independent of project size.
 *
 * Output goes through `showSaveFilePicker` when available (same as Save As). When
 * it is not (older browsers), it falls back to accumulating a Blob download —
 * correct, but it necessarily holds the whole document, so the user is warned
 * first on a project large enough for that to matter.
 */
export async function exportLabels() {
    if (!state.session) {
        setStatus('No session to export', 'error');
        return;
    }
    var session = state.session;
    var loader = session.lazyLoader;
    var totalFrames = loader ? loader.nFrames : session.frameGroups.size;

    // Header/footer are small; only `frames` is unbounded, so only it streams.
    var header = {
        skeleton: {
            name: session.skeleton.name,
            nodes: session.skeleton.nodes,
            edges: session.skeleton.edges,
        },
        cameras: session.cameras.map(function (c) {
            return { name: c.name, matrix: c.matrix, dist: c.dist, rvec: c.rvec, tvec: c.tvec, size: c.size };
        }),
        tracks: session.tracks,
    };

    var writer = null;          // FileSystemWritableFileStream, when picked
    var parts = null;           // Blob-fallback accumulator
    var enc = new TextEncoder();
    var written = 0;
    async function emit(str) {
        written += str.length;
        if (writer) await writer.write(enc.encode(str));
        else parts.push(str);
    }

    if (typeof window.showSaveFilePicker === 'function') {
        try {
            var handle = await window.showSaveFilePicker({
                suggestedName: 'labels_export.json',
                types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
            });
            writer = await handle.createWritable();
        } catch (e) {
            if (e && e.name === 'AbortError') { setStatus('Export cancelled', 'warning'); return; }
            writer = null;   // fall through to the Blob path
        }
    }
    if (!writer) {
        // No streaming target: the whole document has to be held in memory.
        var BIG = 20000;
        var fsaHintJson = fileSystemAccessHint();
        if (totalFrames > BIG && !window.confirm(
            'This project has ' + totalFrames.toLocaleString() + ' frames. Without a ' +
            'save-file picker the whole JSON export must be built in memory, which ' +
            'may crash the tab.' + (fsaHintJson ? '\n\n' + fsaHintJson : '') + '\n\nExport anyway?')) {
            setStatus('Export cancelled', 'warning');
            return;
        }
        parts = [];
    }

    showLoading('Exporting labels...');
    try {
        var head = JSON.stringify(header, null, 2);
        // Splice `"frames": { ... }` in as the last key so the streamed frames
        // need no re-serialization of the header.
        await emit(head.slice(0, head.length - 2) + ',\n  "frames": {');

        var first = true;
        var nFrames = 0;
        await sweepLazyFrameWindows(session, async function (frameIdx, fg) {
            // `fg` is undefined for a frame with 3D grouping but no resident 2D
            // (see the sweep's contract). This exporter emits 2D, so such a frame
            // has nothing to write.
            if (!fg) return;
            var frameData = {};
            var any = false;
            for (var [camName, instances] of fg.instances) {
                frameData[camName] = instances.map(function (inst) {
                    return {
                        // JSON boundary: must emit the legacy boxed [[x,y]|null] shape.
                        points: inst.toPointsArray(),
                        trackIdx: inst.trackIdx,
                        type: inst.type,
                        score: inst.score,
                        modified: inst.modified,
                    };
                });
                any = true;
            }
            if (!any) return;
            await emit((first ? '\n    ' : ',\n    ') +
                JSON.stringify(String(frameIdx)) + ': ' + JSON.stringify(frameData));
            first = false;
            nFrames++;
        }, {
            onProgress: function (done, tot) {
                showLoadingProgress('Exporting labels', done, tot, { unit: 'frames' });
            },
        });

        await emit('\n  }\n}\n');

        if (writer) {
            // close() gives no progress (Chrome moves its swap file into place,
            // reading it back on a network share): a spinner, painted first.
            showLoading('Closing the file…');
            await yieldToPaint();
            await writer.close();
        } else {
            var blob = new Blob(parts, { type: 'application/json' });
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = 'labels_export.json';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        }
        hideLoading();
        setStatus('Labels exported — ' + nFrames.toLocaleString() + ' frames, ' +
            (written / 1e6).toFixed(1) + ' MB', 'success');
    } catch (err) {
        hideLoading();
        try { if (writer) await writer.close(); } catch (e) { /* ignore */ }
        console.error('[exportLabels] failed:', err);
        setStatus('Label export failed: ' + (err && err.message ? err.message : String(err)), 'error');
    }
}


// ============================================
// H5 Export wrappers
// ============================================

export async function exportPoints3dH5() {
    var title = 'Export 3D Points';
    var pacer = createProgressPacer();
    try {
        showLoading('Preparing 3D points…', { title: title });
        await yieldToPaint();
        const blob = await buildPoints3dH5(state.session, {
            onProgress: function (done, total) {
                if (done < total && !pacer.due()) return null;
                showLoadingProgress('Writing 3D points', done, total, { title: title });
                return pacer.yield();
            },
        });
        hideLoading();
        downloadBlob(blob, 'points3d.h5');
        setStatus('Points3d H5 exported (' + (blob.size / 1048576).toFixed(1) + ' MB)', 'success');
    } catch (err) {
        hideLoading();
        console.error('Points3d H5 export failed:', err);
        setStatus('Export 3D Points (H5) failed, nothing was saved: ' +
            (err && err.message ? err.message : String(err)), 'error');
    }
}

export async function exportReprojH5() {
    var title = 'Export Reprojections';
    var pacer = createProgressPacer();
    try {
        showLoading('Preparing reprojections…', { title: title });
        await yieldToPaint();
        const blob = await buildReprojH5(state.session, {
            onProgress: function (done, total) {
                if (done < total && !pacer.due()) return null;
                showLoadingProgress('Writing reprojections', done, total, { title: title });
                return pacer.yield();
            },
        });
        hideLoading();
        downloadBlob(blob, 'reprojections.h5');
        setStatus('Reprojections H5 exported (' + (blob.size / 1048576).toFixed(1) + ' MB)', 'success');
    } catch (err) {
        hideLoading();
        console.error('Reprojections H5 export failed:', err);
        setStatus('Export Reprojections (H5) failed, nothing was saved: ' +
            (err && err.message ? err.message : String(err)), 'error');
    }
}

function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
}

// ============================================
// Export 3D Video
// ============================================

/**
 * Format a number of seconds as M:SS.
 */
function _fmtDuration(totalSeconds) {
    var s = Math.max(0, Math.round(totalSeconds));
    var m = Math.floor(s / 60);
    var rem = s % 60;
    return m + ':' + (rem < 10 ? '0' : '') + rem;
}

/**
 * Target H.264 bitrate (bits/sec) for the 3D-video encoder — must match the
 * `createMp4Writer` config so the size estimate and the real output agree.
 *
 * This is now just the shared `bitrateFor` at the **medium** tier: the 3D modal
 * exposes no quality picker, and medium is the bpp its own private formula always
 * used. Deferring keeps the two modals' bitrates identical for identical output,
 * which the private copy did NOT: it clamped to [2, 24] Mbps against the shared
 * [1, 48] Mbps, so it doubled the bitrate (and its own size estimate) at the
 * smallest tier and would have silently capped the new 2160p tier at 24 Mbps
 * instead of the 29.9 Mbps the formula asks for.
 */
function _v3dBitrate(W, H, fps) {
    return bitrateFor(W, H, fps, 'medium');
}

function _fmtBytes(bytes) {
    if (!isFinite(bytes) || bytes <= 0) return '—';
    var units = ['B', 'KB', 'MB', 'GB'];
    var i = 0;
    while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
    return (bytes >= 100 ? Math.round(bytes) : bytes.toFixed(1)) + ' ' + units[i];
}

/**
 * "Export 3D Video" modal. Reuses the existing Viewport3D panel (a second
 * instance mounted in the modal) so the user can orbit/zoom to choose the
 * camera angle. Controls: prev/play/next transport, a progress bar with two
 * draggable start/end nodes (defaulted to the first/last frame) backed by two
 * editable, validated Start/End number fields, an editable FPS, a `Quality`
 * picker (480p / 720p / 1080p / 2160p — the tiers shared with "Export Video
 * Overlays" via `RES_PRESETS`, each stating its pixel size; sets output dims and,
 * through `h264CodecFor`, the matching H.264 level) echoed back by a live
 * `Output` readout, and a live duration readout. On Export, the chosen range is
 * rendered into the modal viewport at the chosen resolution and encoded to an
 * .mp4 via ui/video-encode.js (mediabunny), streaming to disk when the browser
 * offers a save-file picker.
 */
export function showExport3DVideoModal() {
    var session = getActiveSession();
    if (!session) { setStatus('No session to export', 'error'); return; }

    // Resolve the frame count to render (every frame, 0..N-1).
    var frameCount = (state.totalFrames && state.totalFrames > 0) ? state.totalFrames : 0;
    if (!frameCount) {
        var maxF = -1;
        if (session.frameGroups) for (var k of session.frameGroups.keys()) if (k > maxF) maxF = k;
        if (session.instanceGroups) for (var k2 of session.instanceGroups.keys()) if (k2 > maxF) maxF = k2;
        frameCount = maxF + 1;
    }
    if (frameCount <= 0) { setStatus('No frames to export', 'error'); return; }

    var V3D_TBTN = 'padding:4px 9px;font-size:13px;line-height:1;cursor:pointer;background:var(--bg-tertiary,#2a2a2a);color:#ddd;border:1px solid var(--border-color,#444);border-radius:4px;';
    var V3D_FIELD = 'background:var(--bg-tertiary,#2a2a2a);color:var(--text-primary,#e0e0e0);border:1px solid var(--border-color,#444);border-radius:4px;font-size:13px;padding:4px 6px;';
    var V3D_NUMF = 'width:66px;text-align:center;margin-left:4px;' + V3D_FIELD;
    var V3D_HANDLE = 'position:absolute;top:5px;width:15px;height:15px;margin-left:-8px;border-radius:50%;background:var(--accent,#4a9eff);border:2px solid #fff;box-sizing:border-box;cursor:ew-resize;touch-action:none;z-index:2;';

    // Standard output resolutions (16:9), DERIVED from the quality tiers shared
    // with "Export Video Overlays" so the two modals always offer the same
    // choices: 480p / 720p / 1080p / 2160p. This viewport is always rendered
    // 16:9, so each tier's `refW` is the exact output width here (in the overlay
    // modal the width follows the composition aspect instead).
    //
    // The H.264 level comes from the shared `h264CodecFor` rather than a
    // hand-written string per tier — the two tables had already disagreed (this
    // one claimed level 3.0 for 640x360 where the shared one says 3.1), and a
    // wrong level is only discovered mid-export, at one resolution, when
    // mediabunny rejects the codec string.
    var V3D_RES = {};
    var V3D_RES_KEYS = Object.keys(RES_PRESETS);
    V3D_RES_KEYS.forEach(function (k) {
        var p = RES_PRESETS[k];
        V3D_RES[k] = {
            w: p.refW, h: p.h, codec: h264CodecFor(p.refW, p.h), label: p.label,
        };
    });
    var V3D_RES_DEFAULT = '1080';

    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';
    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal';
    modal.style.cssText = 'width:860px;max-width:95vw;box-sizing:border-box;';
    modal.innerHTML =
        '<h3>Export 3D Video</h3>' +
        '<div style="display:flex;gap:14px;align-items:stretch;">' +
        '  <div id="v3dExportViewport" style="width:500px;height:340px;background:#1a1a1a;border-radius:6px;position:relative;overflow:hidden;flex:0 0 auto;"></div>' +
        '  <div style="flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:12px;">' +
        '    <div style="font-size:12px;color:var(--text-secondary);line-height:1.5;">Orbit and zoom the view to set the camera angle for the exported video.</div>' +
        '    <div style="display:flex;align-items:center;gap:8px;">' +
        '      <label style="font-size:13px;width:52px;">FPS</label>' +
        '      <input type="number" id="v3dExportFps" min="1" max="240" step="1" style="width:74px;text-align:center;' + V3D_FIELD + '">' +
        '    </div>' +
        '    <div style="display:flex;align-items:center;gap:8px;">' +
        '      <label style="font-size:13px;width:52px;">Quality</label>' +
        '      <select id="v3dExportRes" style="width:190px;max-width:100%;box-sizing:border-box;' + V3D_FIELD + '">' +
        V3D_RES_KEYS.map(function (k) {
            return '<option value="' + k + '"' +
                (k === V3D_RES_DEFAULT ? ' selected' : '') + '>' +
                V3D_RES[k].label + '</option>';
        }).join('') +
        '      </select>' +
        '    </div>' +
        // The chosen quality echoed back as the literal pixel size that will be
        // encoded, so the tier number in the picker is never the only place the
        // output resolution is stated.
        '    <div style="font-size:12px;color:var(--text-secondary);">Output: <span id="v3dExportOutSize">—</span></div>' +
        '    <div style="font-size:12px;color:var(--text-secondary);">Duration: <span id="v3dExportDuration">0:00</span></div>' +
        '    <div style="font-size:12px;color:var(--text-secondary);">Exported Frames: <span id="v3dExportSelCount">' + frameCount.toLocaleString('en-US') + '</span></div>' +
        '    <div style="font-size:12px;color:var(--text-secondary);">Estimated File Size: <span id="v3dExportSize">—</span></div>' +
        '  </div>' +
        '</div>' +
        '<div style="margin-top:12px;">' +
        '  <div style="display:flex;align-items:center;gap:6px;">' +
        '    <button id="v3dExportPrev" title="Previous frame" style="' + V3D_TBTN + '">⏮</button>' +
        '    <button id="v3dExportPlay" title="Play / Pause" style="' + V3D_TBTN + '">▶</button>' +
        '    <button id="v3dExportNext" title="Next frame" style="' + V3D_TBTN + '">⏭</button>' +
        '    <div id="v3dExportTrack" style="position:relative;flex:1;height:26px;margin:0 10px;cursor:pointer;">' +
        '      <div style="position:absolute;top:11px;left:0;right:0;height:4px;background:#444;border-radius:2px;"></div>' +
        '      <div id="v3dExportRangeFill" style="position:absolute;top:11px;height:4px;background:var(--accent,#4a9eff);border-radius:2px;"></div>' +
        '      <div id="v3dExportPlayhead" style="position:absolute;top:3px;width:2px;height:20px;background:#fff;opacity:0.8;margin-left:-1px;pointer-events:none;z-index:1;"></div>' +
        '      <div id="v3dExportHandleStart" title="Start frame" style="' + V3D_HANDLE + '"></div>' +
        '      <div id="v3dExportHandleEnd" title="End frame" style="' + V3D_HANDLE + '"></div>' +
        '    </div>' +
        '    <span id="v3dExportScrubVal" style="font-size:12px;min-width:48px;text-align:right;">0</span>' +
        '  </div>' +
        '  <div style="display:flex;align-items:center;gap:14px;margin-top:8px;font-size:12px;color:var(--text-secondary);">' +
        '    <label>Start <input type="number" id="v3dExportStart" min="0" max="' + (frameCount - 1) + '" step="1" style="' + V3D_NUMF + '"></label>' +
        '    <label>End <input type="number" id="v3dExportEnd" min="0" max="' + (frameCount - 1) + '" step="1" style="' + V3D_NUMF + '"></label>' +
        '  </div>' +
        '  <div id="v3dExportProgressWrap" style="display:none;margin-top:10px;">' +
        '    <div style="background:#333;border-radius:4px;height:8px;overflow:hidden;">' +
        '      <div id="v3dExportProgressFill" style="width:0%;height:100%;background:var(--accent,#4a9eff);transition:width 0.1s;"></div>' +
        '    </div>' +
        '    <div id="v3dExportProgressLabel" style="font-size:11px;color:var(--text-secondary);margin-top:4px;">Encoding 0 / ' + frameCount.toLocaleString('en-US') + '</div>' +
        '  </div>' +
        '</div>' +
        '<div class="modal-actions" style="margin-top:14px;display:flex;justify-content:flex-end;gap:10px;">' +
        '  <button id="v3dExportCancel">Cancel</button>' +
        '  <button class="primary" id="v3dExportBtn">Export</button>' +
        '</div>';
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    // --- Instantiate a second Viewport3D into the modal (reuse existing panel
    //     code; preserveDrawingBuffer so the canvas can be captured). ---
    var containerEl = modal.querySelector('#v3dExportViewport');
    function read3dNum(id, dflt) { var e = document.getElementById(id); return e ? (parseFloat(e.value) || dflt) : dflt; }
    function read3dBool(id, dflt) { var e = document.getElementById(id); return e ? e.checked : dflt; }
    var vp;
    try {
        vp = new Viewport3D(containerEl, {
            cameras: session.cameras,
            skeleton: session.skeleton,
            getTrackColor: getTrackColor,
            getGroupColor: function (group) {
                return getGroupColor(group, session, state.colorByIdentity || false, state.currentFrame);
            },
            cameraLabelSize: read3dNum('vis3dLabelSize', 28),
            cameraSphereSize: read3dNum('vis3dSphereSize', 3),
            pyramidLength: read3dNum('vis3dPyramidLength', 40),
            skeletonNodeSize: read3dNum('vis3dNodeSize', 2),
            skeletonEdgeWeight: read3dNum('vis3dEdgeWeight', 0.8),
            skeletonBrightness: (function() { var e = document.getElementById('vis3dBrightness'); var v = e ? parseFloat(e.value) : NaN; return isNaN(v) ? 0.5 : Math.min(100, Math.max(0, v)) / 100; })(),
            showCameraLabels: read3dBool('vis3dLabelShow', true),
            showCameraSpheres: read3dBool('vis3dSphereShow', true),
            showCameraPyramids: read3dBool('vis3dPyramidShow', true),
            showSkeletonNodes: read3dBool('vis3dNodeShow', true),
            showSkeletonEdges: read3dBool('vis3dEdgeShow', true),
            skeletonNodeShape: (function () { var e = document.getElementById('vis3dNodeStyle'); return e ? (e.getAttribute('data-value') || 'circle') : 'circle'; })(),
            preserveDrawingBuffer: true,
        });
    } catch (err) {
        console.error('[3D video] failed to create viewport:', err);
        overlay.remove();
        setStatus('3D viewport unavailable (WebGL required) — cannot export 3D video', 'error');
        return;
    }
    var startFrame = Math.min(state.currentFrame || 0, frameCount - 1);
    vp.setFrame(getInstanceGroupsForFrame(startFrame));
    setTimeout(function () { try { vp.fitToScene(); } catch (e) {} }, 150);

    // --- Controls ---
    var fpsInput = modal.querySelector('#v3dExportFps');
    var resSelect = modal.querySelector('#v3dExportRes');
    var durationEl = modal.querySelector('#v3dExportDuration');
    var track = modal.querySelector('#v3dExportTrack');
    var rangeFill = modal.querySelector('#v3dExportRangeFill');
    var playhead = modal.querySelector('#v3dExportPlayhead');
    var handleStart = modal.querySelector('#v3dExportHandleStart');
    var handleEnd = modal.querySelector('#v3dExportHandleEnd');
    var startField = modal.querySelector('#v3dExportStart');
    var endField = modal.querySelector('#v3dExportEnd');
    var selCountEl = modal.querySelector('#v3dExportSelCount');
    var sizeEl = modal.querySelector('#v3dExportSize');
    var outSizeEl = modal.querySelector('#v3dExportOutSize');
    var previewValEl = modal.querySelector('#v3dExportScrubVal');
    var prevBtn = modal.querySelector('#v3dExportPrev');
    var playBtn = modal.querySelector('#v3dExportPlay');
    var nextBtn = modal.querySelector('#v3dExportNext');
    var cancelBtn = modal.querySelector('#v3dExportCancel');
    var exportBtn = modal.querySelector('#v3dExportBtn');
    var progressWrap = modal.querySelector('#v3dExportProgressWrap');
    var progressFill = modal.querySelector('#v3dExportProgressFill');
    var progressLabel = modal.querySelector('#v3dExportProgressLabel');

    fpsInput.value = Math.round(state.fps || 30);

    var lastIdx = frameCount - 1;
    // Export range (inclusive) + the current preview frame.
    var rangeStart = 0, rangeEnd = lastIdx, previewFrame = startFrame;
    var playTimer = null;

    function currentFps() {
        var f = parseFloat(fpsInput.value);
        if (isNaN(f) || f <= 0) f = 30;
        if (f > 240) f = 240;
        return f;
    }
    function selectedCount() { return rangeEnd - rangeStart + 1; }
    function refreshDuration() {
        durationEl.textContent = _fmtDuration(selectedCount() / currentFps());
        refreshSize();
    }
    function refreshSize() {
        var res = V3D_RES[resSelect.value] || V3D_RES[V3D_RES_DEFAULT];
        var fps = currentFps();
        // The shared estimator, NOT a local copy of `bitrate x duration / 8` —
        // this number also decides whether the export streams to disk
        // (`shouldStreamToDisk`), so the readout and that decision must be the
        // same arithmetic. It was duplicated inline in both places before.
        sizeEl.textContent = _fmtBytes(
            estimatedBytes(res.w, res.h, fps, 'medium', selectedCount()));
        // Echo the tier back as literal encoded pixels + the bitrate it implies.
        if (outSizeEl) {
            outSizeEl.textContent = res.w + '×' + res.h + ' · ' +
                (_v3dBitrate(res.w, res.h, fps) / 1e6).toFixed(1) + ' Mbps';
        }
    }
    function pctOf(f) { return lastIdx > 0 ? (f / lastIdx) * 100 : 0; }

    // Sync the track handles / fill / fields to the current range + preview.
    function layoutTrack() {
        handleStart.style.left = pctOf(rangeStart) + '%';
        handleEnd.style.left = pctOf(rangeEnd) + '%';
        rangeFill.style.left = pctOf(rangeStart) + '%';
        rangeFill.style.width = (pctOf(rangeEnd) - pctOf(rangeStart)) + '%';
        playhead.style.left = pctOf(previewFrame) + '%';
        startField.value = rangeStart;
        endField.value = rangeEnd;
        selCountEl.textContent = selectedCount();
        previewValEl.textContent = previewFrame;
        refreshDuration();
    }

    // Render frame f into the modal viewport and move the playhead.
    function showFrame(f) {
        if (f < 0) f = 0;
        if (f > lastIdx) f = lastIdx;
        previewFrame = f;
        playhead.style.left = pctOf(f) + '%';
        previewValEl.textContent = f;
        vp.setFrame(getInstanceGroupsForFrame(f));
    }

    function setRange(s, e) {
        // Clamp into bounds and keep start <= end.
        s = Math.max(0, Math.min(lastIdx, Math.round(s)));
        e = Math.max(0, Math.min(lastIdx, Math.round(e)));
        if (s > e) { var t = s; s = e; e = t; }
        rangeStart = s; rangeEnd = e;
        layoutTrack();
    }

    fpsInput.addEventListener('input', refreshDuration);
    fpsInput.addEventListener('change', function () { fpsInput.value = Math.round(currentFps()); refreshDuration(); });
    resSelect.addEventListener('change', refreshSize);

    // --- Preview transport (play / prev / next) — plays across the range ---
    function setPlaying(on) {
        if (playTimer) { clearTimeout(playTimer); playTimer = null; }
        playBtn.textContent = on ? '⏸' : '▶';
        if (!on) return;
        var tick = function () {  // self-rescheduling so FPS edits take effect
            if (previewFrame >= rangeEnd) { setPlaying(false); return; }
            showFrame(previewFrame + 1);
            playTimer = setTimeout(tick, 1000 / currentFps());
        };
        playTimer = setTimeout(tick, 1000 / currentFps());
    }
    function togglePlay() {
        if (playTimer) { setPlaying(false); return; }
        if (previewFrame >= rangeEnd || previewFrame < rangeStart) showFrame(rangeStart);
        setPlaying(true);
    }
    playBtn.addEventListener('click', togglePlay);
    prevBtn.addEventListener('click', function () { setPlaying(false); showFrame(previewFrame - 1); });
    nextBtn.addEventListener('click', function () { setPlaying(false); showFrame(previewFrame + 1); });

    // --- Draggable start/end nodes on the progress bar ---
    var dragging = null;  // 'start' | 'end' | null
    function frameFromClientX(clientX) {
        var rect = track.getBoundingClientRect();
        if (rect.width <= 0) return 0;
        var pct = (clientX - rect.left) / rect.width;
        pct = Math.max(0, Math.min(1, pct));
        return Math.round(pct * lastIdx);
    }
    function onDragMove(ev) {
        if (!dragging) return;
        var f = frameFromClientX(ev.clientX);
        // While dragging, move only the active node's bound; render on release.
        if (dragging === 'start') setRange(Math.min(f, rangeEnd), rangeEnd);
        else setRange(rangeStart, Math.max(f, rangeStart));
        if (ev.cancelable) ev.preventDefault();
    }
    function onDragEnd() {
        if (!dragging) return;
        // Render the boundary frame the user just set (mouse-release only).
        showFrame(dragging === 'start' ? rangeStart : rangeEnd);
        dragging = null;
        document.removeEventListener('pointermove', onDragMove);
        document.removeEventListener('pointerup', onDragEnd);
    }
    function beginDrag(which, ev) {
        if (exporting) return;
        setPlaying(false);
        dragging = which;
        document.addEventListener('pointermove', onDragMove);
        document.addEventListener('pointerup', onDragEnd);
        if (ev.cancelable) ev.preventDefault();
    }
    handleStart.addEventListener('pointerdown', function (ev) { beginDrag('start', ev); });
    handleEnd.addEventListener('pointerdown', function (ev) { beginDrag('end', ev); });
    // Clicking the track grabs whichever node is nearer, then drags it.
    track.addEventListener('pointerdown', function (ev) {
        if (exporting) return;
        if (ev.target === handleStart || ev.target === handleEnd) return;
        var f = frameFromClientX(ev.clientX);
        var which = Math.abs(f - rangeStart) <= Math.abs(f - rangeEnd) ? 'start' : 'end';
        if (which === 'start') setRange(f, rangeEnd); else setRange(rangeStart, f);
        beginDrag(which, ev);
    });

    // --- Editable Start/End fields — reject illegal input (revert on invalid) ---
    function commitField(field, which) {
        var raw = field.value.trim();
        var v = Number(raw);
        var ok = raw !== '' && Number.isInteger(v) && v >= 0 && v <= lastIdx &&
            (which === 'start' ? v <= rangeEnd : v >= rangeStart);
        if (!ok) {
            // Illegal — revert to the last valid value, accept nothing.
            field.value = (which === 'start') ? rangeStart : rangeEnd;
            return;
        }
        if (which === 'start') setRange(v, rangeEnd); else setRange(rangeStart, v);
        showFrame(v);
    }
    startField.addEventListener('change', function () { commitField(startField, 'start'); });
    endField.addEventListener('change', function () { commitField(endField, 'end'); });

    layoutTrack();
    showFrame(startFrame);

    var exporting = false;
    var cancelled = false;

    function cleanup() {
        setPlaying(false);
        document.removeEventListener('keydown', onKey);
        try { vp.dispose(); } catch (e) {}
        overlay.remove();
    }

    cancelBtn.addEventListener('click', function () {
        if (exporting) { cancelled = true; return; }
        cleanup();
    });

    // Esc closes the modal (or stops an in-progress export), per the app-wide
    // modal convention (CLAUDE.md › Modals).
    function onKey(e) {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        if (exporting) { cancelled = true; return; }
        cleanup();
    }
    document.addEventListener('keydown', onKey);

    exportBtn.addEventListener('click', async function () {
        if (exporting) return;

        if (!videoEncodingAvailable()) {
            setStatus('3D video export needs a browser with WebCodecs (Chrome, Edge or a recent Safari)', 'error');
            return;
        }

        setPlaying(false);
        exporting = true;
        cancelled = false;
        exportBtn.disabled = true;
        fpsInput.disabled = true;
        resSelect.disabled = true;
        startField.disabled = true;
        endField.disabled = true;
        track.style.pointerEvents = 'none';
        prevBtn.disabled = true;
        playBtn.disabled = true;
        nextBtn.disabled = true;
        cancelBtn.textContent = 'Stop';
        progressWrap.style.display = '';

        var fps = currentFps();
        var expStart = rangeStart, expEnd = rangeEnd;
        var nFrames = expEnd - expStart + 1;

        // Output at the chosen standard resolution. Render the viewport at that
        // size (pixelRatio 1 so the buffer is exactly W×H) and match the camera
        // aspect so the 3D content isn't distorted.
        var res = V3D_RES[resSelect.value] || V3D_RES[V3D_RES_DEFAULT];
        var W = res.w, H = res.h;
        try {
            vp.renderer.setPixelRatio(1);
            vp.renderer.setSize(W, H, false);
            vp.threeCamera.aspect = W / H;
            vp.threeCamera.updateProjectionMatrix();
        } catch (e) { console.warn('[3D video] resize failed:', e); }
        var src = vp.renderer.domElement;
        var cap = document.createElement('canvas');
        cap.width = W; cap.height = H;
        var capCtx = cap.getContext('2d');

        var fname = (session.name || 'session').replace(/[^\w.-]+/g, '_') +
            '_3d_' + resSelect.value + '_f' + expStart + '-' + expEnd + '.mp4';

        // A big clip streams to a real file instead of being buffered whole (see
        // ui/video-encode.js); a small one just downloads, as it always has.
        // This has to happen BEFORE the lazy-frame load below, because the File
        // System Access API needs the transient user activation from the Export
        // click and that does not survive a long await.
        var estBytes = estimatedBytes(W, H, fps, 'medium', nFrames);
        var fileHandle = null;
        if (shouldStreamToDisk(estBytes)) {
            if (typeof window.showSaveFilePicker === 'function') {
                try {
                    fileHandle = await window.showSaveFilePicker({
                        suggestedName: fname,
                        types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }],
                    });
                } catch (pickErr) {
                    if (pickErr && pickErr.name === 'AbortError') {
                        setStatus('3D video export cancelled — a clip this large (~' +
                            _fmtBytes(estBytes) + ') needs a file to stream into', 'warning');
                        exporting = false;
                        cleanup();
                        return;
                    }
                    console.warn('[3D video] destination pick failed:', pickErr);
                    fileHandle = null;
                }
            }
            var fsaHint3d = fileSystemAccessHint();
            if (!fileHandle && !window.confirm('This clip is about ' + _fmtBytes(estBytes) +
                '. Without a save-file picker it must be built entirely in memory, which may ' +
                'crash the tab.' + (fsaHint3d ? '\n\n' + fsaHint3d : '') + '\n\nExport anyway?')) {
                setStatus('3D video export cancelled', 'warning');
                exporting = false;
                cleanup();
                return;
            }
        }

        // Lazy sessions: ensure all frames are available before sweeping.
        if (session.lazyLoader) {
            try { await loadAllLazyFrames(showLoading); hideLoading(); } catch (e) {}
        }

        var writer;
        try {
            writer = await createMp4Writer({
                canvas: cap,
                width: W, height: H, fps: fps,
                bitrate: _v3dBitrate(W, H, fps),
                fullCodecString: res.codec,   // H.264 level matched to the chosen resolution
                frameCount: nFrames,
                fileHandle: fileHandle,
            });
        } catch (err) {
            console.error('[3D video] setup failed:', err);
            setStatus('3D video export setup failed: ' + err.message, 'error');
            exporting = false;
            cleanup();
            return;
        }

        var encodedOk = true;
        try {
            // Encode only the selected [expStart, expEnd] range; timestamps are
            // relative to expStart so the clip starts at t=0.
            for (var i = expStart; i <= expEnd; i++) {
                if (cancelled) break;
                var out = i - expStart;

                vp.setFrame(getInstanceGroupsForFrame(i));
                // Force a render of the chosen camera view, then snapshot it.
                vp.renderer.render(vp.scene, vp.threeCamera);
                capCtx.drawImage(src, 0, 0, W, H);

                // Awaiting the writer IS the backpressure: mediabunny settles
                // once the encoder has room, and REJECTS if it died — the old
                // `encodeQueueSize` spin could hang forever on a dead encoder.
                await writer.addFrame(out);

                if (out % 5 === 0 || i === expEnd) {
                    var pct = Math.round(((out + 1) / nFrames) * 100);
                    progressFill.style.width = pct + '%';
                    noteProgress(progressFill, pct / 100);
                    progressLabel.textContent = 'Encoding ' + (out + 1).toLocaleString('en-US') + ' / ' + nFrames.toLocaleString('en-US');
                    await new Promise(function (r) { setTimeout(r, 0); });
                }
            }

            if (!cancelled) {
                progressLabel.textContent = 'Finalizing...';
                var result = await writer.finish();
                if (!result.streamed) downloadBlob(result.blob, fname);
                setStatus('3D video exported: ' + fname + ' (' + nFrames.toLocaleString('en-US') + ' frames @ ' + fps +
                    ' fps, ' + W + '×' + H + ')', 'success');
            } else {
                // A cancelled STREAMED export still commits what was written,
                // so the file on disk is a real but unplayable partial.
                await writer.cancel();
                setStatus(writer.streaming
                    ? '3D video export cancelled — a partial file was written to the chosen destination'
                    : '3D video export cancelled', 'warning');
            }
        } catch (err) {
            encodedOk = false;
            console.error('[3D video] export failed:', err);
            setStatus('3D video export failed: ' + err.message, 'error');
        }

        try { await writer.cancel(); } catch (e) {}
        exporting = false;
        cleanup();
    });
}
