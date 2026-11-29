/**
 * tracker.js — Cross-view instance matching and identity assignment.
 *
 * Optimized: caches fundamental matrices, pre-undistorts points,
 * uses epipolar-only for initial scoring (fast), reprojection for
 * top candidates only.
 *
 * Depends on: pose-data.js, triangulation.js
 */

import {
    computeFundamentalMatrix,
    triangulatePointDLT,
    triangulatePoints,
    reprojectPoint,
    reprojectPoints,
    computeInstanceDistanceTo,
    hungarianAlgorithm
} from './triangulation.js';
import { CrossViewTracker, Detection, membersPoints3d } from './cross-view-tracker.js';
import { singleCameraName, singleCameraTrackerConfig, trackSingleCamera, reviewResult, retrackLosses, SINGLE_CAMERA_LAZY_REASON } from './single-camera-tracking.js';
import { confirmRetrack } from '../ui/retrack-warning.js';
import { multiCameraReview } from './multi-camera-review.js';
import { InstanceGroup, points3dNodeCount, hasPoint3d, readPoint3d, pooledPoints3d } from './pose-data.js';

// Pass 3i-1: tracker UI/integration (was in app.js)
import { state, interactionManager, timeline, viewport3d, getActiveSession } from '../ui/app-state.js';
import {
    getNodeWeightArray, getNodeWeight, updateNodeWeights,
    getTrackingThresholds, getTrackingThreshold, isCameraTracked,
    getTrackingThresholdDefs, updateTrackingThresholds,
} from '../ui/settings.js';
import { showTrackSetupModal, IMAGE_CHECK_IDS } from '../ui/track-setup-modal.js';
import { markDirty, setStatus, hideLoading } from '../import-export/save-load.js';
import { showLoadingProgress, createProgressPacer, yieldToPaint, setLoadingCpu, idleWhile, busyDuring } from '../ui/loading-overlay.js';
import { startTrackerWorker } from './tracker-pool.js';
import { passesDetectionFilter } from './detection-filter-stats.js';
import { loadAllLazyFrames, sweepLazyFrameWindows, showCalibrationRequiredPopup } from './triangulation.js';
import { hasRealCalibration } from './placeholder-cameras.js';
import { drawAllOverlays, holdOverlayDraws, showPredictedOnly, PREDICTED_ONLY_NOTE } from '../ui/rendering.js';
import { updateInfoPanel } from '../ui/info-panel.js';
import { setColorByIdentity } from '../ui/color-by.js';
import { setTrailSeconds, trailSecondsName, TRACK_ALL_TRAIL_SECONDS } from '../ui/trail-presets.js';
import { runIdSwitchChecks, clearIdSwitchResults, setReviewList } from '../ui/id-switch-modal.js';
import { summarizeTrackedIdentities, describeSwitchCheck, describeTailMarks } from '../ui/track-summary.js';
import { showTrackSummaryModal, rememberTrackSummary, summarySession } from '../ui/track-summary-modal.js';
import { collapseTimeline, getTimelineDisplayMode, setTimelineDisplayMode } from '../ui/timeline-controller.js';
import { collapseViewport3D } from '../ui/panel-visibility.js';
import { noteTrackRun } from './run-state.js';
import { resolveTailMarks, createTailBandCue, TAIL_BAND_READ } from './tail-mark.js';
import { resolveIdentityCues } from './identity-cues.js';
import { createTailMarkReader } from '../ui/tail-mark-reader.js';

/**
 * A frame index as the USER sees it: 1-based.
 *
 * Every frame number the app shows is 1-based — the `#currentFrame` readout
 * (`frameIdx + 1`), the copy/paste status lines, the Export Video Overlays
 * range modal — while every index it stores is 0-based. These status strings
 * were printing the raw index, so "frame 682" in the status bar meant the
 * frame the transport was calling 683.
 */
function displayFrame(frameIdx) {
    return (frameIdx + 1).toLocaleString();
}

// Explicit "no identity" per-frame value. Written for visible instances that
// landed in no group this frame so that getIdentity*ForTrack returns null for
// them (Issue #6 — prevents residual duplicate identity colors).
var EXPLICIT_NONE = -1;

// ============================================
// Caches (cleared per-frame)
// ============================================

var _fMatrixCache = {};   // "cam1:cam2" → F matrix
var _undistortCache = new WeakMap();  // Instance → undistorted points

// Per-node weights for the current track run (parallel to skeleton nodes), set
// at the start of matchFrameInstances from the user's Tracking Wizard settings.
// null ⇒ every node weighted 1. A node weighted 0 is excluded from all costs.
var _nodeWeights = null;

// Weight for node index k under the active run (default 1 when unset/invalid).
function nodeWeight(k) {
    if (!_nodeWeights) return 1;
    var w = _nodeWeights[k];
    return (typeof w === 'number' && isFinite(w)) ? w : 1;
}

// User-editable tracking thresholds for the current run (Tracking Wizard),
// snapshotted at the start of matchFrameInstances. null ⇒ read live defaults.
var _thresholds = null;

// Effective value of a tracking threshold by id (run snapshot, else live default).
function thr(id) {
    if (_thresholds && typeof _thresholds[id] === 'number' && isFinite(_thresholds[id])) {
        return _thresholds[id];
    }
    return getTrackingThreshold(id);
}

function getCachedF(camA, camB) {
    var key = camA.name + ':' + camB.name;
    if (_fMatrixCache[key]) return _fMatrixCache[key];
    var F = computeFundamentalMatrix(camA, camB);
    _fMatrixCache[key] = F;
    return F;
}

function getUndistortedPoints(inst, cam) {
    var cached = _undistortCache.get(inst);
    if (cached) return cached;
    var pts = [];
    for (var k = 0, nK = inst.numNodes; k < nK; k++) {
        var p = inst.getPoint(k);
        if (p == null) pts.push(null);
        else pts.push(cam.undistortPoint ? cam.undistortPoint(p) : p);
    }
    _undistortCache.set(inst, pts);
    return pts;
}

function clearFrameCache() {
    // Keep F matrix cache — same cameras every frame
    // _fMatrixCache = {};
}

// ============================================
// Scoring functions
// ============================================

/**
 * Fast epipolar-only score (no triangulation needed).
 * @returns {number} Score in [0, 1]
 */
function epipolarScore(instA, camA, instB, camB) {
    var F = getCachedF(camA, camB);
    var numKp = Math.min(instA.numNodes, instB.numNodes);
    var ptA = [0, 0], ptB = [0, 0];
    var totalErr = 0, validCount = 0;

    for (var k = 0; k < numKp; k++) {
        if (!instA.readPoint(k, ptA) || !instB.readPoint(k, ptB)) continue;
        var w = nodeWeight(k);
        if (w <= 0) continue;
        var x1 = ptA[0], y1 = ptA[1];
        // `ptB` — the reusable buffer `instB.readPoint(k, ptB)` just filled.
        // Was `ptsB[k]`, a leftover from the pre-#185 boxed per-node arrays that
        // this loop replaced; `ptsB` has not existed since, so every call threw
        // `ReferenceError: ptsB is not defined`. Unreachable from the app (the
        // live tracker is `CrossViewTracker`; `matchFrameInstances` is
        // bench/test-only surface with no app caller), which is how it survived —
        // but `tests/test-tracker-luc3d.mjs` covers this path and was failing
        // outright, and it is not part of the `test-runner.html` suite that
        // `run-unit-tests.mjs` drives, so nothing reported it.
        var x2 = ptB[0], y2 = ptB[1];
        var l0 = F[0][0]*x1 + F[0][1]*y1 + F[0][2];
        var l1 = F[1][0]*x1 + F[1][1]*y1 + F[1][2];
        var l2 = F[2][0]*x1 + F[2][1]*y1 + F[2][2];
        var num = Math.abs(x2*l0 + y2*l1 + l2);
        var denom = Math.sqrt(l0*l0 + l1*l1);
        if (denom > 1e-12) { totalErr += w * (num / denom); validCount += w; }
    }
    if (validCount === 0) return 0;
    return Math.exp(-totalErr / validCount / thr('epipolarDecay'));
}

/**
 * OKS reprojection consistency score (expensive — only use for refinement).
 * @returns {number} Score in [0, 1]
 */
function reprojectionScore(instA, camA, instB, camB) {
    var uA = getUndistortedPoints(instA, camA);
    var uB = getUndistortedPoints(instB, camB);
    var PA = camA.projectionMatrix, PB = camB.projectionMatrix;
    var numKp = Math.min(uA.length, uB.length);
    var totalOks = 0, validCount = 0;
    var sigma = thr('reprojSigma');
    var sigma2x2 = 2 * sigma * sigma;

    for (var k = 0; k < numKp; k++) {
        if (uA[k] == null || uB[k] == null) continue;
        var w = nodeWeight(k);
        if (w <= 0) continue;
        var pt3d = triangulatePointDLT([uA[k], uB[k]], [PA, PB]);
        if (pt3d == null) continue;
        var repA = reprojectPoint(pt3d, PA);
        var repB = reprojectPoint(pt3d, PB);
        var dxA = instA.getX(k) - repA[0], dyA = instA.getY(k) - repA[1];
        var dxB = instB.getX(k) - repB[0], dyB = instB.getY(k) - repB[1];
        totalOks += w * (Math.exp(-(dxA*dxA + dyA*dyA) / sigma2x2) +
                     Math.exp(-(dxB*dxB + dyB*dyB) / sigma2x2)) / 2;
        validCount += w;
    }
    return validCount > 0 ? totalOks / validCount : 0;
}

/**
 * Combined score: fast epipolar + reprojection OKS.
 */
function crossViewScore(instA, camA, instB, camB) {
    return thr('epipolarWeight') * epipolarScore(instA, camA, instB, camB) +
           thr('reprojWeight') * reprojectionScore(instA, camA, instB, camB);
}


// ============================================
// Collect instances helper
// ============================================

// Number of present (non-null) keypoints in an instance — the geometry half of
// the detection filter. Missing keypoints are stored as null (see getUndistortedPoints).
// Detection-pool gate: drop garbage/low-confidence instances before they enter
// cross-view matching. Both gates default to 0 (no-op), so behavior is unchanged
// unless the Tracking Wizard / bench sets them.
//   filterMinVisibleNodes — geometry gate, needs no per-detection score (sleap-3d Stage-1 = 8)
//   filterMinInstanceScore — confidence gate, only applies when inst.score is available (sleap-3d = 0.85)
//   filterMinMeanNodeScore — sleap-nn's mean node score (missing node = 0), only for predictions with node scores
// `passesDetectionFilter` lives in pose/detection-filter-stats.js, which the
// Tracking Wizard's readout also counts with, so the two cannot disagree.
// Single-camera Track All (`runSingleCameraTrackAll`) applies the same gate,
// with the same three settings, before SLEAP's tracker.

function collectInstances(frameGroup, cameras, session) {
    var camInstances = {};
    var camMap = {};
    var activeCams = [];

    var minVis = thr('filterMinVisibleNodes');
    var minScore = thr('filterMinInstanceScore');
    var minNode = thr('filterMinMeanNodeScore');
    var fi = frameGroup.frameIdx;

    for (var ci = 0; ci < cameras.length; ci++) {
        var cam = cameras[ci];
        camMap[cam.name] = cam;
        var all = [];
        var linked = frameGroup.getInstances(cam.name);
        if (linked) for (var i = 0; i < linked.length; i++) {
            if (passesDetectionFilter(linked[i], minVis, minScore, minNode, session, cam.name, fi)) all.push(linked[i]);
        }
        var unlinked = frameGroup.getUnlinkedInstances(cam.name);
        if (unlinked) for (var j = 0; j < unlinked.length; j++) {
            if (passesDetectionFilter(unlinked[j].instance, minVis, minScore, minNode, session, cam.name, fi)) all.push(unlinked[j].instance);
        }
        if (all.length > 0) {
            camInstances[cam.name] = all;
            activeCams.push(cam.name);
        }
    }
    return { camInstances: camInstances, camMap: camMap, activeCams: activeCams };
}


// ============================================
// Single-frame matching — LEGACY "luc3d" matcher (BENCH-ONLY)
// ============================================
//
// NOTE: This per-frame matcher + 4-signal reorder is the original LUC3D tracker.
// The app no longer uses it — trackCurrentFrame/trackAll drive the
// CrossViewTracker exclusively. It is retained ONLY so the head-to-head
// benchmark harness (scripts/bench/speed_test.mjs, bench_driver.mjs) and its
// tests (tests/test-tracker-*.mjs) can compare engines. Do not wire it back into
// the GUI. The thresholds it reads (epipolarDecay, reprojSigma, reprojWeight,
// minMatchScore, prevIdentityBonus, reprojGate*, track3dWeight) are hidden from
// the Tracking Wizard (see `wizard:false` in ui/settings.js) but still resolve
// to their defaults here.

/**
 * Match instances across views for one frame. (Bench-only; see banner above.)
 */
export function matchFrameInstances(frameGroup, cameras, session, opts) {
    opts = opts || {};
    var numAnimals = opts.numAnimals || null;
    var prevAssignments = opts.prevAssignments || null;
    var prevTargets3d = opts.prevTargets3d || null;

    // Resolve user-defined per-node weights for this run (Tracking Wizard).
    // Indexed to match skeleton nodes; null ⇒ all nodes weighted 1.
    _nodeWeights = (session && session.skeleton && Array.isArray(session.skeleton.nodes))
        ? getNodeWeightArray(session.skeleton.nodes)
        : null;

    // Snapshot the user-editable tracking thresholds once for this run so every
    // scoring/gate call sees a consistent set (Tracking Wizard).
    _thresholds = getTrackingThresholds();

    clearFrameCache();

    var collected = collectInstances(frameGroup, cameras, session);
    var camInstances = collected.camInstances;
    var camMap = collected.camMap;
    var activeCams = collected.activeCams;

    if (activeCams.length < 2) {
        return { groups: [], numIdentities: 0, assignments: new Map(), targets3d: [] };
    }

    // Always do pairwise cross-view matching (geometry within current frame)
    var groups = matchPairwise(camInstances, camMap, activeCams, numAnimals, prevAssignments);

    // If we have previous 3D targets, re-order groups to match prev identities
    if (prevTargets3d && prevTargets3d.length > 0 && groups.length > 0) {
        groups = reorderGroupsByPrevTargets(groups, prevTargets3d, camMap, prevAssignments);
    }

    // Triangulate each group
    var targets3d = [];
    for (var gi = 0; gi < groups.length; gi++) {
        var pts3d = triangulateGroup(groups[gi], camMap);
        targets3d.push({
            points3d: pts3d,
            groupIdx: gi,
            prevInstances: groups[gi]
        });
    }

    // Assign identities
    var fi = frameGroup.frameIdx;
    if (numAnimals) {
        while (session.identities.length < numAnimals) {
            session.addIdentity('id_' + session.identities.length);
        }
    }

    var assignments = new Map();
    var usedIds = new Set();

    for (var g = 0; g < groups.length; g++) {
        var identity = null;

        // A single-view group is just one instance with no cross-view partner,
        // so it can't be triangulated or geometrically verified. Assigning it an
        // identity writes a per-frame entry that makes the ID panel show that
        // identity as "present" at this frame on the strength of an unverified
        // lone detection (Issue #5). Skip it — the Issue #6 guard below then
        // writes EXPLICIT_NONE for it, so getIdentity*ForTrack returns null.
        if (groups[g].size < 2) continue;

        // Vote from prev assignments
        if (prevAssignments) {
            var votes = {};
            groups[g].forEach(function(inst, cn) {
                var pid = prevAssignments.get(cn + ':' + inst.trackIdx);
                if (pid != null) votes[pid] = (votes[pid] || 0) + 1;
            });
            var bestVote = -1, bestId = null;
            for (var vid in votes) {
                if (votes[vid] > bestVote && !usedIds.has(parseInt(vid))) {
                    bestVote = votes[vid];
                    bestId = parseInt(vid);
                }
            }
            if (bestId != null) identity = session.getIdentity(bestId);
        }

        // Fallback: pick any unused identity from the first N
        if (!identity) {
            var maxId = numAnimals || session.identities.length;
            for (var ei = 0; ei < Math.min(maxId, session.identities.length); ei++) {
                if (!usedIds.has(session.identities[ei].id)) {
                    identity = session.identities[ei];
                    break;
                }
            }
        }
        if (!identity && !numAnimals) {
            identity = session.addIdentity('id_' + session.identities.length);
        }
        if (!identity) continue;

        usedIds.add(identity.id);
        targets3d[g].identityId = identity.id;

        groups[g].forEach(function(inst, cn) {
            // Identity is recorded per-frame only (no global default map).
            if (session.setFrameIdentity) {
                session.setFrameIdentity(fi, cn, inst.trackIdx, identity.id);
            }
            assignments.set(cn + ':' + inst.trackIdx, identity.id);
        });
    }

    // Issue #6: every VISIBLE instance that did not land in a group this frame
    // gets an explicit "no identity" per-frame marker, so getIdentity*ForTrack
    // returns null for it instead of leaving it unmapped. Never clobber an
    // existing per-frame entry (e.g. a manual user assignment).
    if (session.setFrameIdentity) {
        for (var aci = 0; aci < activeCams.length; aci++) {
            var acn = activeCams[aci];
            var aInsts = camInstances[acn];
            if (!aInsts) continue;
            for (var aii = 0; aii < aInsts.length; aii++) {
                var aTrack = aInsts[aii].trackIdx;
                if (assignments.has(acn + ':' + aTrack)) continue;
                if (session.frameIdentityMap &&
                    session.hasFrameIdentity(fi, acn, aTrack)) continue;
                session.setFrameIdentity(fi, acn, aTrack, EXPLICIT_NONE);
            }
        }
    }

    return { groups: groups, numIdentities: groups.length, assignments: assignments, targets3d: targets3d };
}


// ============================================
// Temporal reordering
// ============================================

/**
 * Re-order groups to match previous identity ordering using multi-signal scoring.
 */
function reorderGroupsByPrevTargets(groups, prevTargets3d, camMap, prevAssignments) {
    var nTargets = prevTargets3d.length;
    var nGroups = groups.length;
    if (nTargets === 0 || nGroups === 0) return groups;

    // Weight on the 3D-position continuity term (Signal 2) relative to the other
    // temporal signals — the LUCID analog of the reference correspondence_weight_3d.
    // 1 = equal weight (legacy); 6 ≈ the G_keeptrack_3d6 benchmark champion.
    var trackWeight3d = thr('track3dWeight');

    // Pre-triangulate current groups
    var groupPts3d = [];
    for (var gi0 = 0; gi0 < nGroups; gi0++) {
        groupPts3d.push(triangulateGroup(groups[gi0], camMap));
    }

    // Build the real nTargets x nGroups cost matrix only. hungarianAlgorithm
    // pads to square internally and strips padded-row claims via its
    // p[j4] <= n guard, so passing a true rectangle prevents padded rows
    // from stealing real groups (the duplicate-identity bug).
    var cost = [];
    for (var ti = 0; ti < nTargets; ti++) {
        cost[ti] = [];
        for (var gi = 0; gi < nGroups; gi++) {
            var prevPts3d = prevTargets3d[ti].points3d;
            var currPts3d = groupPts3d[gi];
            var score = 0, scoreCount = 0;

            // Signal 1: Reprojection distance (prev 3D → current instances)
            if (prevPts3d) {
                var reprojTotal = 0, reprojCount = 0;
                groups[gi].forEach(function(inst, camName) {
                    var cam = camMap[camName];
                    if (!cam) return;
                    var reproj = reprojectPoints(prevPts3d, cam.projectionMatrix);
                    var d = computeInstanceDistanceTo(reproj, inst, _nodeWeights);
                    if (d < Infinity) { reprojTotal += d; reprojCount++; }
                });
                if (reprojCount > 0) {
                    score += Math.exp(-(reprojTotal / reprojCount) / 50.0);
                    scoreCount++;
                }
            }

            // Signal 2: 3D distance
            if (prevPts3d && currPts3d) {
                var totalDist3d = 0, count3d = 0;
                var numKp = Math.min(points3dNodeCount(prevPts3d), points3dNodeCount(currPts3d));
                var _pp = [0, 0, 0], _cp = [0, 0, 0];
                for (var k = 0; k < numKp; k++) {
                    if (readPoint3d(prevPts3d, k, _pp) && readPoint3d(currPts3d, k, _cp)) {
                        var w3d = nodeWeight(k);
                        if (w3d <= 0) continue;
                        var dx = _pp[0] - _cp[0];
                        var dy = _pp[1] - _cp[1];
                        var dz = _pp[2] - _cp[2];
                        totalDist3d += w3d * Math.sqrt(dx*dx + dy*dy + dz*dz);
                        count3d += w3d;
                    }
                }
                if (count3d > 0) {
                    // Weighted-average normalization: scale this term's contribution
                    // and its share of the denominator by trackWeight3d together.
                    score += trackWeight3d * Math.exp(-(totalDist3d / count3d) / 30.0);
                    scoreCount += trackWeight3d;
                }
            }

            // Signal 3: Cross-view consistency
            if (currPts3d && prevTargets3d[ti].prevInstances) {
                var prevInsts = prevTargets3d[ti].prevInstances;
                var oksTotal = 0, oksCount = 0;
                prevInsts.forEach(function(prevInst, camName) {
                    var cam = camMap[camName];
                    if (!cam || !prevInst) return;
                    var reproj = reprojectPoints(currPts3d, cam.projectionMatrix);
                    var d = computeInstanceDistanceTo(reproj, prevInst, _nodeWeights);
                    if (d < Infinity) { oksTotal += Math.exp(-d / 50.0); oksCount++; }
                });
                if (oksCount > 0) { score += oksTotal / oksCount; scoreCount++; }
            }

            // Signal 4: Track identity continuity (2x weight)
            if (prevAssignments && prevTargets3d[ti].identityId != null) {
                var matchingTracks = 0, totalTracks = 0;
                groups[gi].forEach(function(inst, camName) {
                    totalTracks++;
                    var prevId = prevAssignments.get(camName + ':' + inst.trackIdx);
                    if (prevId != null && prevId === prevTargets3d[ti].identityId) matchingTracks++;
                });
                if (totalTracks > 0) {
                    score += 2.0 * (matchingTracks / totalTracks);
                    scoreCount++;
                }
            }

            cost[ti][gi] = -(scoreCount > 0 ? score / scoreCount : 0);
        }
    }

    var assignment = hungarianAlgorithm(cost);

    var reordered = [];
    for (var ti2 = 0; ti2 < nTargets; ti2++) {
        var gi2 = assignment[ti2];
        reordered.push(gi2 >= 0 && gi2 < nGroups ? groups[gi2] : new Map());
    }
    var usedGroups = new Set(assignment.filter(function(g) { return g >= 0 && g < nGroups; }));
    for (var gi3 = 0; gi3 < nGroups; gi3++) {
        if (!usedGroups.has(gi3)) reordered.push(groups[gi3]);
    }
    return reordered;
}


// ============================================
// Pairwise bootstrap
// ============================================

/**
 * Adaptive reprojection acceptance gate (px) for attaching an instance to a
 * group, scaled by how many views back the group's triangulated 3D estimate.
 *
 * A 2-view bootstrap seed is fragile, so it keeps the original tight 100px
 * cutoff (a large reprojection there may mean a wrong association). Once 3+
 * views constrain the 3D the estimate is trustworthy, so the gate loosens to
 * tolerate detection noise and recover a correct instance that a fixed 100px
 * cutoff would have dropped (Issue #1 / Issue #2).
 *
 * @param {number} nViews - number of views currently in the group
 * @returns {number} acceptance threshold in pixels
 */
function reprojectionGate(nViews) {
    if (nViews <= 2) return thr('reprojGate2');
    if (nViews === 3) return thr('reprojGate3');
    return thr('reprojGate4');
}

/**
 * Bootstrap: pairwise cross-view matching using epipolar-first scoring.
 */
function matchPairwise(camInstances, camMap, activeCams, numAnimals, prevAssignments) {
    // Pick two cameras with most instances
    var camsByCount = activeCams.slice().sort(function(a, b) {
        return camInstances[b].length - camInstances[a].length;
    });
    var bestCam1 = camsByCount[0], bestCam2 = camsByCount[1];
    var cam1 = camMap[bestCam1], cam2 = camMap[bestCam2];
    var insts1 = camInstances[bestCam1], insts2 = camInstances[bestCam2];
    var remainingCams = activeCams.filter(function(c) { return c !== bestCam1 && c !== bestCam2; });
    activeCams = [bestCam1, bestCam2].concat(remainingCams);

    // Fast epipolar-only score matrix first
    var scoreMatrix = [];
    for (var a = 0; a < insts1.length; a++) {
        scoreMatrix[a] = [];
        for (var b = 0; b < insts2.length; b++) {
            var score = epipolarScore(insts1[a], cam1, insts2[b], cam2);
            if (prevAssignments) {
                var pidA = prevAssignments.get(bestCam1 + ':' + insts1[a].trackIdx);
                var pidB = prevAssignments.get(bestCam2 + ':' + insts2[b].trackIdx);
                if (pidA != null && pidB != null && pidA === pidB) score += thr('prevIdentityBonus');
            }
            scoreMatrix[a][b] = score;
        }
    }

    var costMatrix = scoreMatrix.map(function(row) { return row.map(function(v) { return -v; }); });
    var assignment = hungarianAlgorithm(costMatrix);

    // Collect matches with scores
    var matches = [];
    for (var a2 = 0; a2 < assignment.length; a2++) {
        var b2 = assignment[a2];
        if (b2 < 0 || b2 >= insts2.length) continue;
        matches.push({ a: a2, b: b2, score: scoreMatrix[a2][b2] });
    }
    matches.sort(function(x, y) { return y.score - x.score; });

    // Refine top candidates with full reprojection score
    var topN = numAnimals ? Math.min(numAnimals * 2, matches.length) : matches.length;
    for (var mi = 0; mi < topN; mi++) {
        var m = matches[mi];
        var fullScore = crossViewScore(insts1[m.a], cam1, insts2[m.b], cam2);
        if (prevAssignments) {
            var pA = prevAssignments.get(bestCam1 + ':' + insts1[m.a].trackIdx);
            var pB = prevAssignments.get(bestCam2 + ':' + insts2[m.b].trackIdx);
            if (pA != null && pB != null && pA === pB) fullScore += thr('prevIdentityBonus');
        }
        matches[mi].score = fullScore;
    }
    matches.sort(function(x, y) { return y.score - x.score; });

    if (numAnimals) {
        matches = matches.slice(0, numAnimals);
    } else {
        var minMatchScore = thr('minMatchScore');
        matches = matches.filter(function(m) { return m.score > minMatchScore; });
    }

    var groups = [];
    var matched1 = new Set(), matched2 = new Set();
    for (var mi2 = 0; mi2 < matches.length; mi2++) {
        var group = new Map();
        group.set(activeCams[0], insts1[matches[mi2].a]);
        group.set(activeCams[1], insts2[matches[mi2].b]);
        groups.push(group);
        matched1.add(matches[mi2].a);
        matched2.add(matches[mi2].b);
    }

    // Pad to numAnimals if needed
    if (numAnimals && groups.length < numAnimals) {
        for (var a3 = 0; a3 < insts1.length && groups.length < numAnimals; a3++) {
            if (!matched1.has(a3)) {
                var sg = new Map();
                sg.set(activeCams[0], insts1[a3]);
                groups.push(sg);
            }
        }
        for (var b3 = 0; b3 < insts2.length && groups.length < numAnimals; b3++) {
            if (!matched2.has(b3)) {
                var sg2 = new Map();
                sg2.set(activeCams[1], insts2[b3]);
                groups.push(sg2);
            }
        }
    }

    // Solo groups for unmatched (unconstrained only)
    if (!numAnimals) {
        for (var a4 = 0; a4 < insts1.length; a4++) {
            if (!matched1.has(a4)) {
                var sg3 = new Map(); sg3.set(activeCams[0], insts1[a4]); groups.push(sg3);
            }
        }
        for (var b4 = 0; b4 < insts2.length; b4++) {
            if (!matched2.has(b4)) {
                var sg4 = new Map(); sg4.set(activeCams[1], insts2[b4]); groups.push(sg4);
            }
        }
    }

    // Add remaining cameras via reprojection, with iterative refinement.
    //
    // Issue #1 (incremental triangulation): rather than reprojecting every
    // group from its fragile 2-view bootstrap seed exactly once, iterate. Each
    // pass re-triangulates every group from ALL views attached so far — an
    // increasingly well-conditioned estimate — and attaches still-unmatched
    // instances. A group that gains a 3rd/4th view in one pass reprojects more
    // accurately into the remaining cameras on the next, so a visible instance
    // that a fragile seed had pushed past the gate is recovered.
    //
    // Issue #2 (adaptive gate): reprojectionGate() scales the acceptance
    // threshold with the group's view count, so loosening only happens once the
    // estimate is trustworthy (see that function).
    var remainingCams = activeCams.slice(2);
    var attachedInsts = {};   // camName → Set of instance indices already grouped
    for (var rc = 0; rc < remainingCams.length; rc++) attachedInsts[remainingCams[rc]] = new Set();

    var MAX_REFINE_PASSES = 3;
    for (var pass = 0; pass < MAX_REFINE_PASSES; pass++) {
        var attachedAny = false;
        for (var rci = 0; rci < remainingCams.length; rci++) {
            var camName = remainingCams[rci];
            var cam3 = camMap[camName];
            var insts3 = camInstances[camName];
            if (!insts3 || insts3.length === 0) continue;
            var used = attachedInsts[camName];

            // Rectangular cost matrix over only the groups still missing this
            // camera; re-triangulate each from all views attached so far.
            var rows = [];     // parallel to cost3 rows: { gi, gate }
            var cost3 = [];
            for (var gi = 0; gi < groups.length; gi++) {
                if (groups[gi].has(camName)) continue;
                var pts3d = triangulateGroup(groups[gi], camMap);
                if (!pts3d) continue;
                var reproj3 = reprojectPoints(pts3d, cam3.projectionMatrix);
                var costRow = [];
                for (var ii = 0; ii < insts3.length; ii++) {
                    costRow[ii] = used.has(ii) ? Infinity
                        : computeInstanceDistanceTo(reproj3, insts3[ii], _nodeWeights);
                }
                rows.push({ gi: gi, gate: reprojectionGate(groups[gi].size) });
                cost3.push(costRow);
            }
            if (rows.length === 0) continue;

            var assign3 = hungarianAlgorithm(cost3);
            for (var r = 0; r < assign3.length; r++) {
                var ii2 = assign3[r];
                if (ii2 < 0 || ii2 >= insts3.length || used.has(ii2)) continue;
                if (cost3[r][ii2] < rows[r].gate) {
                    groups[rows[r].gi].set(camName, insts3[ii2]);
                    used.add(ii2);
                    attachedAny = true;
                }
            }
        }
        if (!attachedAny) break;   // converged — no group grew this pass
    }

    // Solo groups for unmatched instances (unconstrained only).
    if (!numAnimals) {
        for (var sci = 0; sci < remainingCams.length; sci++) {
            var scn = remainingCams[sci];
            var sInsts = camInstances[scn];
            if (!sInsts) continue;
            var sUsed = attachedInsts[scn];
            for (var si = 0; si < sInsts.length; si++) {
                if (!sUsed.has(si)) {
                    var sg5 = new Map(); sg5.set(scn, sInsts[si]); groups.push(sg5);
                }
            }
        }
    }

    return groups;
}


// ============================================
// Triangulation helper
// ============================================

function triangulateGroup(group, camMap) {
    var cams = [], entries = [];
    group.forEach(function(inst, cn) { cams.push(camMap[cn]); entries.push(inst); });
    if (cams.length < 2) return null;

    var numKp = entries[0].numNodes;
    var allObs = [];
    for (var k = 0; k < numKp; k++) {
        var obs = [];
        for (var c = 0; c < entries.length; c++) {
            var pt = entries[c].getPoint(k);
            obs.push(pt && cams[c].undistortPoint ? cams[c].undistortPoint(pt) : pt);
        }
        allObs.push(obs);
    }
    return triangulatePoints(allObs, cams.map(function(c) { return c.projectionMatrix; }));
}

// ============================================
// Cross-View Tracker Integration
// ============================================

var globalTracker = null;
var trackerWorker = null;

function getTrackerHyperparams() {
    var el2d = document.getElementById('trackerWeight2d');
    return {
        correspondenceWeight2d: el2d ? parseFloat(el2d.value) : 1.0,
        correspondenceWeight3d: document.getElementById('trackerWeight3d') ? parseFloat(document.getElementById('trackerWeight3d').value) : 1.0,
        velocityThreshold: document.getElementById('trackerVelocity') ? parseFloat(document.getElementById('trackerVelocity').value) : 1.0,
        distanceThreshold: document.getElementById('trackerDistance') ? parseFloat(document.getElementById('trackerDistance').value) : 1.0,
        timePenalty: document.getElementById('trackerTimePenalty') ? parseFloat(document.getElementById('trackerTimePenalty').value) : 1.0
    };
}

// ============================================
// Null-node accounting (status bar)
// ============================================

// Count null (non-triangulated) 3D nodes across the groups a tracking run
// produced. `targets3d` is the per-frame array returned by matchFrameInstances;
// each entry's `points3d` is a flat Float64Array (an all-NaN triple ⇒ that node
// could not be triangulated). Single-view groups (points3d === null) are skipped
// — they were never triangulated, so they are not "null nodes" in the 3D sense.
function countNullNodesInTargets(targets3d) {
    var nulls = 0;
    if (!targets3d) return 0;
    for (var i = 0; i < targets3d.length; i++) {
        var p = targets3d[i] && targets3d[i].points3d;
        if (!p) continue;
        var n = points3dNodeCount(p);
        for (var k = 0; k < n; k++) {
            if (!hasPoint3d(p, k)) nulls++;
        }
    }
    return nulls;
}

// Show the total null-node count in the bottom-left status bar.
function setNullNodesStatus(n) {
    var el = document.getElementById('statusNullNodes');
    if (el) {
        el.textContent = 'Null nodes: ' + n;
        el.style.display = '';
    }
}

// The number of animals lives on the SESSION (`Session.numAnimals`: a count,
// 'auto', or null = never answered) so it is saved with the project — see
// pose/pose-data.js. These two read it.
function sessionNumAnimals(session) {
    return (session && typeof session.numAnimals === 'number') ? session.numAnimals : null;
}
// A blank answer (auto-detect) is an answer too, so it must not bring the
// first-use dialog back on every run — the toolbar's Animals field shows
// "auto" and is where it gets changed afterwards.
function numAnimalsAnswered(session) {
    return !!session && session.numAnimals != null;
}
// The last count given in ANY session this page has seen. Pre-fills the dialog
// for a session nobody has answered yet, which in a multi-session project of
// the same animals makes each one a single Enter.
var _lastNumAnimals = null;
// Same for the tail-mark choice: the sessions of one study usually share it.
var _lastTailMarkedIdentity = null;
var _tailMarkListeners = [];
// Told when the count changes, so the toolbar field follows the first-use
// dialog and the Track Frame Range dialog. A listener that throws must not
// stop the others.
var _numAnimalsListeners = [];

// Auto-detect cap: the largest instance count seen in any (camera, frame)
// pair across the session. Without a cap, leftover groups that survive
// reorder spawn fresh addIdentity('id_N') calls per frame and the identity
// count drifts upward; capping at the data-derived max keeps the identity
// pool stable at the true animal count.
function computeMaxInstancesPerView(session) {
    var max = 0;
    var cams = session.cameras || [];
    for (var fi of session.frameGroups.keys()) {
        var fg = session.frameGroups.get(fi);
        for (var ci = 0; ci < cams.length; ci++) {
            var cn = cams[ci].name;
            var linked = fg.getInstances(cn);
            var unlinked = fg.getUnlinkedInstances(cn);
            var count = (linked ? linked.length : 0) + (unlinked ? unlinked.length : 0);
            if (count > max) max = count;
        }
    }
    // This reads `frameGroups`, i.e. the RESIDENT window — on a lazily reopened
    // project that is a sample (31 of 180,210 frames measured), not the project.
    // Deliberately NOT "fixed" to sweep the store: unlike the other resident-only
    // defects this one is a SAMPLE, and it is usually right — every animal is
    // visible in most frames, so the max is reached almost immediately, and Track
    // All is confirmed working on the real project with this behaviour. Changing
    // how the animal count is derived would change tracking output on a path that
    // currently works, which is not a trade worth making blind. It can only be
    // wrong in one direction (too LOW — if no sampled frame happens to show every
    // animal at once), and that shows up as a too-small identity pool, so make the
    // sampling visible instead of silent.
    var loader = session.lazyLoader;
    var total = loader ? (loader.nFrames || 0) : 0;
    var resident = session.frameGroups ? session.frameGroups.size : 0;
    if (total > 0 && resident < total) {
        console.warn('[tracker] auto-detected ' + max + ' animals per view from ' +
            resident.toLocaleString() + ' resident frame(s) of ' + total.toLocaleString() +
            '. If that is lower than the real animal count, set it explicitly ' +
            '(the Animals field beside Track All) before running Track All.');
    }
    return max;
}

// The first-use question (ui/track-setup-modal.js): the animal count, with the
// node weights laid out under it for review. Resolves false on Cancel, and
// then nothing is written. On Continue both are written before the run reads
// them (`createTrackerRun` snapshots the weights). `updateNodeWeights` keeps
// the stored overrides of nodes not shown — another skeleton's.
// `withImageCheck` (Track All) also offers the image ID-switch check that runs
// after the pass, with its options — the Tracking Wizard's own settings, read
// when the pass ends, so an answer here applies to this run.
// `noWeights` (single-camera Track All) leaves the weights out: SLEAP's tracker does not read them.
// It leaves out the tail marks too: the one-camera run has no tail-mark pass.
async function askTrackSetup(session, title, withImageCheck, noWeights) {
    var answerTailMarks = withImageCheck && !noWeights;   // the whole-recording run: Track All's copy
    var names = !noWeights && session.skeleton && Array.isArray(session.skeleton.nodes) ? session.skeleton.nodes : [];
    var answer = await showTrackSetupModal({
        title: title,
        animals: sessionNumAnimals(session) || _lastNumAnimals,
        nodes: names.map(function (n) { return { name: n, weight: getNodeWeight(n) }; }),
        imageCheck: withImageCheck
            ? getTrackingThresholdDefs().filter(function (d) { return IMAGE_CHECK_IDS.indexOf(d.id) >= 0; })
            : null,
        tailMarks: answerTailMarks ? { value: session.tailMarkedIdentity || _lastTailMarkedIdentity,
            bands: session.identityMarks && session.identityMarks.tailBands } : null,
    });
    if (!answer) return false;  // cancelled
    updateNodeWeights(answer.nodeWeights);
    if (answer.thresholds) updateTrackingThresholds(answer.thresholds);
    setTrackerNumAnimals(answer.animals);
    if (answerTailMarks) {
        if (answer.identityMarks) setIdentityMarks(answer.identityMarks);
        else { setIdentityMarks(null); setTailMarkedIdentity(answer.tailMarkedIdentity); }
    }
    return true;
}

/**
 * Which identity Track All gives the tail marks in the active session ("id_0"),
 * or null when the tail-mark pass is off (pose/tail-mark.js). Project state, saved
 * in the `.slp` like the animal count, because it describes these animals.
 * @returns {?string}
 */
export function getTailMarkedIdentity() {
    var session = getActiveSession();
    return (session && session.tailMarkedIdentity) || null;
}

/**
 * Set it. A change marks the project dirty and notifies the listeners. A no-op
 * with no session: there is nothing to save it with.
 * @param {?string} name
 */
export function setTailMarkedIdentity(name) {
    var session = getActiveSession();
    if (!session) return;
    var next = name || null;
    _lastTailMarkedIdentity = next;
    if ((session.tailMarkedIdentity || null) === next && !(next && session.identityMarks)) return;
    session.tailMarkedIdentity = next;
    if (next) session.identityMarks = null;   // one or the other
    markDirty();
    for (var i = 0; i < _tailMarkListeners.length; i++) {
        try { _tailMarkListeners[i](next); } catch (e) { /* ignore */ }
    }
}

/** @param {(name: ?string) => void} fn  called whenever the choice changes (either kind) */
export function onTailMarkedIdentityChange(fn) {
    if (typeof fn === 'function') _tailMarkListeners.push(fn);
}

/**
 * What each identity of the active session should show, per identity cue
 * (`{tailBands: {id_0: 0, ...}}`), or null. Project state, like the tail-mark choice.
 * @returns {?Object}
 */
export function getIdentityMarks() {
    var session = getActiveSession();
    return (session && session.identityMarks) || null;
}

/**
 * Set it (null clears it). Setting it clears the two-animal tail-mark choice: one
 * session uses one or the other. Marks the project dirty and notifies the listeners.
 * @param {?Object} marks
 */
export function setIdentityMarks(marks) {
    var session = getActiveSession();
    if (!session) return;
    var next = marks && Object.keys(marks).length ? marks : null;
    if (JSON.stringify(session.identityMarks || null) === JSON.stringify(next) && !(next && session.tailMarkedIdentity)) return;
    session.identityMarks = next;
    if (next) session.tailMarkedIdentity = null;
    markDirty();
    for (var i = 0; i < _tailMarkListeners.length; i++) {
        try { _tailMarkListeners[i](session.tailMarkedIdentity || null); } catch (e) { /* ignore */ }
    }
}

// Read each animal's tail in every camera and swap labels so the chosen identity has
// the marks throughout. Never fails the tracking pass: the labels then stay as tracked.
async function runTailMarkPass(session) {
    var t0 = performance.now();
    var fps = state.fps > 0 ? state.fps : session.fps;
    var res;
    try {
        // counting bands needs a sharper read than telling marked from plain
        var reader = createTailMarkReader(session, fps, session.identityMarks
            ? Object.assign({}, TAIL_BAND_READ, globalThis.__lucidTailBandRead || {}) : undefined);
        if (reader.failed) res = { ok: false, reason: reader.failed };
        else {
            showLoadingProgress('Reading tail marks', 0, 1, { title: 'Track All' });
            await yieldToPaint();
            var pacer = createProgressPacer();
            var onProgress = async function (done, total) {
                if (!pacer.due()) return;
                showLoadingProgress('Reading tail marks', done, total, { title: 'Track All' });
                await pacer.yield();
            };
            if (session.identityMarks) {
                // Any number of animals, each with its own marks (pose/identity-cues.js).
                var expected = {};
                Object.keys(session.identityMarks).forEach(function (cueId) {
                    var m = session.identityMarks[cueId];
                    Object.keys(m).forEach(function (name) { (expected[name] = expected[name] || {})[cueId] = m[name]; });
                });
                res = await resolveIdentityCues(session, {
                    fps: fps, expected: expected, onProgress: onProgress,
                    cues: session.identityMarks.tailBands ? [{ cue: createTailBandCue(), reader: reader }] : [],
                });
            } else {
                res = await resolveTailMarks(session, {
                    markedName: session.tailMarkedIdentity, fps: fps, reader: reader, onProgress: onProgress,
                });
            }
        }
    } catch (e) {
        console.error('[TrackAll] tail marks failed:', e);
        res = { ok: false, reason: 'failed — ' + e.message };
    } finally { hideLoading(); }
    res.elapsedMs = performance.now() - t0;
    session._tailMarkResult = res;   // in memory only: for the study harness (tests/e2e/_real-tail-marks.mjs)
    console.log('[TrackAll] tail marks:', res.ok ? res.swapped + ' stretches swapped, ' + res.samples + ' samples' : res.reason);
    return res;
}

/**
 * The ACTIVE session's animal count, or null for "auto-detect from the resident
 * sample" (also what a never-answered session reads as). Read by the toolbar's
 * Animals field and the Track Frame Range modal, which show the current value
 * and set it inline — the modal so the first-use dialog never stacks on top of it.
 * @returns {number|null}
 */
export function getTrackerNumAnimals() { return sessionNumAnimals(getActiveSession()); }

/**
 * Set the active session's animal count, used as `maxTargets` by every tracking
 * entry point. Counts as the user's answer, so Track Frame / Track All stop
 * asking — including for null, which is an explicit auto-detect. It is
 * project state (saved in the `.slp`), so a change marks the project dirty.
 * A no-op with no session: there is nothing to save it with.
 * @param {number|null} n  A positive integer, or null/NaN for auto-detect.
 */
export function setTrackerNumAnimals(n) {
    var session = getActiveSession();
    if (!session) return;
    var next = (typeof n === 'number' && isFinite(n) && n >= 1) ? Math.floor(n) : 'auto';
    if (typeof next === 'number') _lastNumAnimals = next;
    if (session.numAnimals === next) return;
    session.numAnimals = next;
    markDirty();
    var count = sessionNumAnimals(session);
    for (var i = 0; i < _numAnimalsListeners.length; i++) {
        try { _numAnimalsListeners[i](count); } catch (e) { /* ignore */ }
    }
}

/**
 * Call `fn(count)` whenever the animal count changes (`count` null = auto).
 * @param {(count: number|null) => void} fn
 */
export function onTrackerNumAnimalsChange(fn) {
    if (typeof fn === 'function') _numAnimalsListeners.push(fn);
}

// ============================================
// CrossViewTracker engine — the app's only temporal tracker
// (pose/cross-view-tracker.js). trackCurrentFrame/trackAll drive it.
// ============================================

var _groupIdCounter = 1;
function nextGroupId() { return _groupIdCounter++; }

function crossViewHyperparams() {
    return {
        corr2dWeight: thr('corr2dWeight'),
        corr3dWeight: thr('corr3dWeight'),
        velocityThreshold: thr('velocityThreshold'),
        distanceThreshold: thr('distanceThreshold'),
        timePenalty: thr('timePenalty'),
        // Stale-anchor fix (pose/cross-view-tracker.js, 2026-08-14).
        stale: thr('stale'),
        // Match gate (pose/cross-view-tracker.js, 2026-10-03).
        matchGate: thr('matchGate'),
        // Misplaced-node robustness (pose/cross-view-tracker.js, 2026-10-20), off by default.
        maxPenalty: thr('maxPenalty'),
        matchReproj: thr('matchReproj'),
    };
}

// Build Map(camName -> Detection[]) for one frame from linked + unlinked
// instances (honoring the detection filter). Each Detection records whether it
// came from the unlinked pool so commit can promote it into a group.
function buildTrackerDetections(frameGroup, cameras, frameIdx, session) {
    var minVis = thr('filterMinVisibleNodes');
    var minScore = thr('filterMinInstanceScore');
    var minNode = thr('filterMinMeanNodeScore');
    var detsByCam = new Map();
    for (var ci = 0; ci < cameras.length; ci++) {
        var cam = cameras[ci];
        var dets = [];
        var slot = 0;
        var linked = frameGroup.getInstances(cam.name);
        if (linked) for (var i = 0; i < linked.length; i++) {
            if (!passesDetectionFilter(linked[i], minVis, minScore, minNode, session, cam.name, frameIdx)) continue;
            var dl = new Detection(linked[i], cam, frameIdx, slot++);
            dl.unlinkedId = null;
            dets.push(dl);
        }
        var unlinked = frameGroup.getUnlinkedInstances(cam.name);
        if (unlinked) for (var j = 0; j < unlinked.length; j++) {
            if (!passesDetectionFilter(unlinked[j].instance, minVis, minScore, minNode, session, cam.name, frameIdx)) continue;
            var du = new Detection(unlinked[j].instance, cam, frameIdx, slot++);
            du.unlinkedId = unlinked[j].id;
            dets.push(du);
        }
        detsByCam.set(cam.name, dets);
    }
    return detsByCam;
}

// Persist a tracked frame: for each live target with a cross-view bundle THIS
// frame, create an InstanceGroup of those members — with 3D solved from them
// alone, not from the stale views the target also holds (`membersPoints3d`) —
// map the target's stable trackId to a session Identity, write the per-frame
// identity entries, and promote unlinked members.
//
// Raw-trackIdx collision guard (2D-viewer color bug, most visible on the
// first frame or two of a video): `session.setFrameIdentity` keys
// `frameIdentityMap` by (frameIdx, camName, RAW per-camera trackIdx) — but
// per-camera prediction files number tracks independently PER CAMERA, and a
// single camera's own raw tracker is commonly less differentiated right at
// the start of a video (not enough history yet to tell two animals apart
// confidently). If that raw tracker briefly assigns the SAME trackIdx to two
// DIFFERENT physical animals in the same camera on the same frame, this
// function used to call `setFrameIdentity` for both — the second silently
// overwrote the first's map entry. `group.identityId` (read by the info
// panel and the 3D viewport's any-camera-fallback color lookup) stayed
// correct regardless, since it's set once per group, not through this
// shared map key — but `ui/overlays.js`'s 2D color path queries this exact
// per-camera-per-frame key, so it would confidently show the WRONG identity's
// color for whichever animal got overwritten, on that one (camera, frame)
// only, self-correcting the moment the raw tracker re-differentiates them
// (matching the report: "same Track and ID name on click, different color in
// the 2D viewer, 3D viewport correct, self-corrects next frame"). `writtenThisFrame`
// detects the collision (two DIFFERENT identities writing the identical
// camName+trackIdx key within this single frame) and marks that one key
// explicit "no identity" (-1) instead of letting either identity win — the
// 2D lookup then correctly misses and falls through to `group.identityId`,
// exactly like the info panel and 3D viewport already do.
export function commitTrackedFrame(session, trk, frameIdx, trackToIdentity, identityPool) {
    var fg = session.getFrameGroup(frameIdx);
    if (!fg) return;
    var writtenThisFrame = new Map();   // "camName:trackIdx" -> identityId
    for (var ti = 0; ti < trk.targets.length; ti++) {
        var target = trk.targets[ti];
        var members = [];
        target.detsByCam.forEach(function (det, camName) {
            if (det.frameIdx === frameIdx) members.push({ camName: camName, det: det });
        });
        if (members.length < 2) continue;   // need a genuine cross-view bundle

        var identityId = trackToIdentity.get(target.trackId);
        if (identityId == null) {
            // `identityPool` (Track Frame Range only) hands out the identities
            // the session ALREADY has, in order, before minting new ones. A
            // range run starts the tracker from scratch, so its targets are new
            // objects every time — without the pool, re-running the same range
            // to compare settings (the whole point of #212) would add a fresh
            // id_N per animal per run and the identity list would grow without
            // bound. Track All passes no pool: it clears identities first, so
            // `addIdentity` below is already the reuse path there.
            var pooled = (identityPool && identityPool.length) ? identityPool.shift() : null;
            if (pooled != null) {
                identityId = pooled;
            } else {
                var ident = session.addIdentity('id_' + session.identities.length);
                identityId = ident.id;
            }
            trackToIdentity.set(target.trackId, identityId);
        }

        var group = new InstanceGroup(nextGroupId(), identityId);
        // The 3D of THESE members only. `target.points3d` also fuses any stale
        // view the target still holds for association (a camera that missed it
        // this frame), which is not a member — see `membersPoints3d`.
        // `triangulationMethod` is deliberately left unset: this is the
        // tracker's normalized-coordinate DLT, not the app's pixel-space 'dlt',
        // and tagging it 'dlt' would let Triangulate All ▸ DLT ADOPT it
        // (`adoptPrior3d`) instead of re-solving.
        // A COPY in the slab pool (pose-data.js `pooledPoints3d`): one
        // ArrayBuffer per group was 539,545 of them for a full Track All, and it
        // also stops the group sharing the tracker target's live array.
        group.points3d = pooledPoints3d(membersPoints3d(target, frameIdx));
        for (var m = 0; m < members.length; m++) {
            var camName = members[m].camName;
            var det = members[m].det;
            var inst = det.instance;
            group.addInstance(camName, inst);
            if (det.unlinkedId != null) {
                fg.addInstance(camName, inst);          // promote into the linked pool
                fg.removeUnlinkedById(det.unlinkedId);
            }
            var collisionKey = camName + ':' + inst.trackIdx;
            var priorIdentity = writtenThisFrame.get(collisionKey);
            if (priorIdentity != null && priorIdentity !== identityId) {
                session.setFrameIdentity(frameIdx, camName, inst.trackIdx, -1);
                console.warn('[commitTrackedFrame] frame ' + frameIdx + ' camera ' + camName +
                    ' trackIdx ' + inst.trackIdx + ': the raw per-camera tracker assigned this same ' +
                    'trackIdx to two different animals this frame — marking per-frame identity ' +
                    'ambiguous for this (frame,camera,trackIdx) key so the 2D viewer falls back to ' +
                    'each group\'s own (correct) identityId instead of showing whichever animal wrote last.');
            } else {
                writtenThisFrame.set(collisionKey, identityId);
                session.setFrameIdentity(frameIdx, camName, inst.trackIdx, identityId);
            }
        }
        if (!session.instanceGroups.has(frameIdx)) session.instanceGroups.set(frameIdx, []);
        session.instanceGroups.get(frameIdx).push(group);
    }
}

// Build a reusable tracking-run context shared across frames (the tracker
// instance + the target→Identity map). Snapshots thresholds/hyperparams once.
function createTrackerRun(session, cameras, maxTargets, identityPool) {
    _thresholds = getTrackingThresholds();     // snapshot for thr()
    var hp = crossViewHyperparams();
    // LUCID extension: cap live targets at the user's animal count when provided
    // (null/undefined leaves the tracker faithful/uncapped). See CrossViewTracker.
    if (maxTargets != null) hp.maxTargets = maxTargets;
    // LUCID extension: per-node association weights from the Tracking Wizard
    // (indexed to the session skeleton). null ⇒ every node weighted 1.
    hp.nodeWeights = getNodeWeightArray(session.skeleton && session.skeleton.nodes);
    return {
        trk: new CrossViewTracker(hp), hp: hp, trackToIdentity: new Map(), cameras: cameras,
        // Identities to hand out before minting new ones — see commitTrackedFrame.
        identityPool: identityPool ? identityPool.slice() : null,
        // The tracker worker (attachTrackerWorker), or null to track inline.
        pool: null, pending: null, committedFi: -Infinity, liveTargets: 0,
    };
}

// ---------------------------------------------------------------------------
// Track All on a worker (pose/tracker-pool.js + pose/tracker-worker.js)
// ---------------------------------------------------------------------------
// The tracker runs on ONE worker, in frame order, while this thread hydrates
// frames, sends their 2D and commits the results as they come back. The worker
// runs the same CrossViewTracker on the same inputs in the same order, so the
// identities, groups and 3D are bit-identical to `stepTrackerFrame`'s
// (tests/e2e/track-all-worker.mjs; tests/e2e/_diag-trackall-ab.mjs on real data).

// The worker's input for one frame: buildTrackerDetections' filter and slot
// order exactly, minus the Detection — per camera (run order), each passing
// detection's flat 2D (the pool copies it on submit; `Detection` reads nothing
// else of its Instance), and, kept here, what commit needs back for each slot.
function buildTrackerInputs(frameGroup, cameras, frameIdx, session) {
    var minVis = thr('filterMinVisibleNodes');
    var minScore = thr('filterMinInstanceScore');
    var minNode = thr('filterMinMeanNodeScore');
    var xys = new Array(cameras.length), metas = new Array(cameras.length);
    for (var ci = 0; ci < cameras.length; ci++) {
        var cam = cameras[ci], xy = [], meta = [];
        var linked = frameGroup.getInstances(cam.name);
        if (linked) for (var i = 0; i < linked.length; i++) {
            if (!passesDetectionFilter(linked[i], minVis, minScore, minNode, session, cam.name, frameIdx)) continue;
            xy.push(linked[i]._xy);
            meta.push({ frameIdx: frameIdx, instance: linked[i], unlinkedId: null });
        }
        var unlinked = frameGroup.getUnlinkedInstances(cam.name);
        if (unlinked) for (var j = 0; j < unlinked.length; j++) {
            if (!passesDetectionFilter(unlinked[j].instance, minVis, minScore, minNode, session, cam.name, frameIdx)) continue;
            xy.push(unlinked[j].instance._xy);
            meta.push({ frameIdx: frameIdx, instance: unlinked[j].instance, unlinkedId: unlinked[j].id });
        }
        xys[ci] = xy;
        metas[ci] = meta;
    }
    return { xys: xys, metas: metas };
}

// Start the run's worker; false (track inline) when it cannot start. Its
// results are committed from its message handler, in frame order, counted as
// main-thread work for the CPU line.
async function attachTrackerWorker(session, run) {
    run.pending = new Map();
    run.pool = await startTrackerWorker(run.cameras, run.hp, function (fi, targets, live) {
        commitWorkerFrame(session, run, fi, targets);
        run.liveTargets = live;
    }, { busyDuring: busyDuring });
    return !!run.pool;
}

// Send frame `fi` to the worker (a frame with no FrameGroup is skipped, as in
// stepTrackerFrame). Returns a promise to await before the next frame when the
// worker is too far behind, else undefined.
function submitTrackerFrame(session, run, fi) {
    var fg = session.getFrameGroup(fi);
    if (!fg) return undefined;
    var inp = buildTrackerInputs(fg, run.cameras, fi, session);
    run.pending.set(fi, inp.metas);
    run.pool.submit(fi, inp.xys);
    return run.pool.saturated() ? idleWhile(run.pool.throttle()) : undefined;
}

// Commit one frame the worker tracked: `targets` as tracker-worker.js returns
// them, rebuilt into the shape commitTrackedFrame reads off a CrossViewTracker
// (targets in order; each one's this-frame members in its detsByCam order), so
// the commit itself is the inline one, unchanged. The shim holds no stale view,
// so its `points3d` must already be the members' — the worker sends
// `membersPoints3d`, not the target's own 3D.
function commitWorkerFrame(session, run, fi, targets) {
    var metas = run.pending.get(fi);
    run.pending.delete(fi);
    var shim = new Array(targets.length);
    for (var t = 0; t < targets.length; t++) {
        var tg = targets[t], detsByCam = new Map();
        for (var m = 0; m < tg.members.length; m += 2) {      // (camera index, slot) pairs
            detsByCam.set(run.cameras[tg.members[m]].name, metas[tg.members[m]][tg.members[m + 1]]);
        }
        shim[t] = { trackId: tg.trackId, points3d: tg.points3d, detsByCam: detsByCam };
    }
    commitTrackedFrame(session, { targets: shim }, fi, run.trackToIdentity, run.identityPool);
    run.committedFi = fi;
}

function closeTrackerWorker(run) {
    if (run.pool) run.pool.close();
}

// What a tracking loop returns: identities assigned, and the tracker's live targets (the worker's, on one).
function trackRunResult(session, run) {
    return { numIdentities: session.identities.length, numTargets: run.pool ? run.liveTargets : run.trk.targets.length };
}

// Advance a run by one frame: build detections, associate, and commit.
function stepTrackerFrame(session, run, fi) {
    var fg = session.getFrameGroup(fi);
    if (!fg) return;
    var detsByCam = buildTrackerDetections(fg, run.cameras, fi, session);
    run.trk.trackFrame(detsByCam, run.cameras);
    commitTrackedFrame(session, run.trk, fi, run.trackToIdentity, run.identityPool);
}

// Drive the CrossViewTracker over `frameIndices`, populating identities, the
// per-frame identity map, and InstanceGroups. When `propagate` is set (a full
// Track All), rewrite per-instance trackIdx + session.tracks so track colors AND
// native SLP export carry the identities.
//
// Synchronous: runs the whole loop in one blocking pass. Used by single-frame
// tracking and by the bench/test harnesses that read the return value directly.
// For a repaint-friendly Track All with a live counter, use
// `runCrossViewTrackerProgress`.
export function runCrossViewTracker(session, cameras, frameIndices, propagate, maxTargets, identityPool) {
    var run = createTrackerRun(session, cameras, maxTargets, identityPool);
    for (var f = 0; f < frameIndices.length; f++) {
        stepTrackerFrame(session, run, frameIndices[f]);
    }
    if (propagate) session.propagateIdentitiesToTracks();
    return { numIdentities: session.identities.length, numTargets: run.trk.targets.length };
}

// Async sibling of runCrossViewTracker used by Track All: identical association,
// but yields to the browser periodically so the loading overlay can repaint a
// live "done/total" counter and progress bar — a synchronous loop can never
// paint mid-run. Yields are paced by the CLOCK (`createProgressPacer`, ~4/s),
// not by frame count: this used to report every 5% of frames, which on a 36k-
// frame project froze the overlay for ~1.7 s at a time. Each yield waits for one
// paint, so ~4/s costs about a frame-time per 250 ms of work.
// `onProgress(done, total)` (awaited) just updates the overlay; it is called
// before each yield and once at the end.
export async function runCrossViewTrackerProgress(session, cameras, frameIndices, propagate, maxTargets, onProgress, identityPool) {
    var run = createTrackerRun(session, cameras, maxTargets, identityPool);
    var res = await trackFrameListProgress(session, run, frameIndices, onProgress);
    if (propagate) session.propagateIdentitiesToTracks();
    return res;
}

// The loop of runCrossViewTrackerProgress, on a run made by the caller — on its
// worker when `run.pool` is set (attachTrackerWorker), where progress reports
// the frames COMMITTED, not the frames sent.
async function trackFrameListProgress(session, run, frameIndices, onProgress) {
    var total = frameIndices.length;
    var pacer = createProgressPacer();
    var pool = run.pool, done = 0;
    for (var f = 0; f < total; f++) {
        if (pool) {
            var wait = submitTrackerFrame(session, run, frameIndices[f]);
            if (wait) await wait;
        } else {
            stepTrackerFrame(session, run, frameIndices[f]);
        }
        if (onProgress && pacer.due()) {
            // On the worker: the frames up to the last one committed (frameIndices is ascending).
            if (pool) { while (done < f + 1 && frameIndices[done] <= run.committedFi) done++; }
            await onProgress(pool ? done : f + 1, total);
            await pacer.yield();
        }
    }
    if (pool) await idleWhile(pool.finish());
    if (onProgress) await onProgress(total, total);
    return trackRunResult(session, run);
}

// `opts`: { window, start, end }. `start`/`end` (inclusive) scope the sweep to
// a frame range for Track Frame Range; omit both for Track All. `run` is
// createTrackerRun's, with its worker attached (attachTrackerWorker) or not.
async function sweepTrackAllFrames(session, run, onProgress, opts) {
    opts = opts || {};
    var nFrames = session.lazyLoader.nFrames;
    var from = opts.start != null ? Math.max(0, opts.start) : 0;
    var to = opts.end != null ? Math.min(nFrames - 1, opts.end) : nFrames - 1;
    // The hydrate-window/process/release/GC mechanics live in
    // `sweepLazyFrameWindows` (luc3d #195) — this was one of three identical
    // copies. Behaviour is preserved exactly: `stepTrackerFrame` already
    // early-returns on a frame with no `FrameGroup`, which is the same set the
    // sweep skips, and the release policy (pin the on-screen frame + any
    // user-edited frame) and GC cadence are the ones lifted from here. The
    // sweep also owns progress pacing, reporting (position, total) to
    // `onProgress` on its clock-based cadence.
    var pool = run.pool;
    if (!pool) {
        await sweepLazyFrameWindows(session, function (fi) {
            stepTrackerFrame(session, run, fi);
        }, { window: opts.window || 2000, start: from, end: to, onProgress: onProgress });
        return trackRunResult(session, run);
    }
    // On the worker: a window stays resident until its results are committed
    // (they are written into its FrameGroups), so the sweep releases each one
    // window late — hydrating the next while the worker finishes this one — and
    // progress reports the frames committed, not the frames sent.
    await sweepLazyFrameWindows(session, function (fi) {
        return submitTrackerFrame(session, run, fi);
    }, {
        window: opts.window || 2000, start: from, end: to, releaseLag: 1,
        beforeRelease: function (wStart, wEnd) { return idleWhile(pool.committedThrough(wEnd - 1)); },
        onProgress: onProgress && function (done, total) {
            return onProgress(done >= total ? total : Math.max(0, Math.min(done, run.committedFi - from + 1)), total);
        },
    });
    await idleWhile(pool.finish());
    return trackRunResult(session, run);
}

export async function trackCurrentFrame() {
    var session = getActiveSession();
    if (!session || !session.cameras || session.cameras.length === 0) {
        setStatus('No session with cameras loaded', 'error');
        return;
    }
    if (singleCameraName(session)) {
        // SLEAP's tracker is temporal: one frame on its own has nothing to match against.
        // Before the calibration test: one camera needs none, so that refusal would mislead.
        setStatus('Track Frame matches views of one frame; on a single camera use Track All', 'warning');
        return;
    }
    // Cross-view tracking needs a real calibration, as Triangulate does.
    // Placeholder cameras (a folder loaded with no calibration.toml,
    // `pose/placeholder-cameras.js`) all sit at the world origin, so tracking
    // on them would build groups from 3D with no baseline.
    if (!hasRealCalibration(session)) {
        showCalibrationRequiredPopup();
        return;
    }
    var fg = session.getFrameGroup(state.currentFrame);
    if (!fg) {
        setStatus('No frame data at frame ' + displayFrame(state.currentFrame), 'error');
        return;
    }

    // Ask for the number of animals (and show the node weights) on first use
    if (!numAnimalsAnswered(session)) {
        if (!(await askTrackSetup(session, 'Track Frame'))) return;
    }

    var effectiveNumAnimals = sessionNumAnimals(session) || computeMaxInstancesPerView(session);

    // Honor per-view tracking inclusion from the Tracking Wizard: excluded views
    // are dropped from the association math entirely (still visible in the GUI).
    var trackedCameras = session.cameras.filter(function (c) { return isCameraTracked(c.name); });
    if (trackedCameras.length < 2) {
        setStatus('Need at least 2 views included in tracking (check the Tracking Wizard ▸ Camera Views)', 'warning');
        return;
    }

    // Every bail-out is above; from here on the frame's tracking state is
    // rewritten, so the project no longer matches its file — see the matching
    // call in runTrackingPass for why this is unconditional.
    markDirty();
    try {
        // Single-frame pass (births only — no cross-frame history). Populates
        // identities + per-frame map + InstanceGroups for this frame;
        // trackIdx/session.tracks are only rewritten by Track All. Drop this
        // frame's prior tracker groups so repeated runs don't stack.
        session.instanceGroups.set(state.currentFrame, []);
        var lr = runCrossViewTracker(session, trackedCameras, [state.currentFrame], false, effectiveNumAnimals);
        noteTrackRun(session);   // Track turns blue (ui/run-buttons.js)
        // Show what tracking produced: the predictions only (User, Reproj, Errors off).
        var predOnly = lr.numTargets > 0 && showPredictedOnly();
        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        if (timeline) timeline.refreshTracks(state.session, { cap: true });
        if (lr.numTargets > 0) {
            setStatus('Frame ' + displayFrame(state.currentFrame) + ': ' + lr.numIdentities +
                ' identities / ' + lr.numTargets + ' cross-view targets' + (predOnly ? PREDICTED_ONLY_NOTE : ''), 'success');
        } else {
            setStatus('No cross-view matches found (need instances in 2+ views)', 'warning');
        }
    } catch (e) {
        console.error('[Tracker] error:', e, e.stack);
        setStatus('Tracker error: ' + e.message + ' | ' + (e.stack ? e.stack.split('\n')[1] : ''), 'error');
    }
}

export function findMatchForSelected() {
    var session = getActiveSession();
    if (!session || !session.cameras || session.cameras.length === 0) return;
    if (!interactionManager) return;

    // Determine the selected instance and its camera
    var selectedInst = null;
    var selectedCam = null;

    if (interactionManager.selectedUnlinked) {
        // Unlinked instance: single-view, has .instance and .cameraName
        selectedInst = interactionManager.selectedUnlinked.instance;
        selectedCam = interactionManager.selectedUnlinked.cameraName;
    } else if (interactionManager.selectedInstanceGroup) {
        // Grouped instance: pick the first camera's instance
        var group = interactionManager.selectedInstanceGroup;
        var iter = group.instances.entries();
        var first = iter.next();
        if (!first.done) {
            selectedCam = first.value[0];
            selectedInst = first.value[1];
        }
    }

    if (!selectedInst || !selectedCam) {
        setStatus('Select an instance first', 'warning');
        return;
    }
    if (!globalTracker) {
        // TODO: CrossViewTracker is not defined anywhere in the codebase.
        // Pre-existing latent bug (existed in app.js before Pass 3i-1 extraction).
        // Calling findMatchForSelected() without a pre-set globalTracker will throw ReferenceError.
        globalTracker = new CrossViewTracker(getTrackerHyperparams());
    }
    var fg = session.getFrameGroup(state.currentFrame);
    if (!fg) return;

    var matches = globalTracker.findMatchesForInstance(selectedInst, selectedCam, fg, session.cameras);
    if (matches.size === 0) {
        setStatus('No matches found in other views', 'warning');
        return;
    }

    // Report matches
    var parts = [];
    matches.forEach(function (match, camName) {
        parts.push(camName + ' (err=' + match.score.toFixed(1) + ')');
    });
    setStatus('Matches: ' + parts.join(', '), 'success');

    // TODO: Visual highlight of matched instances (phase 2)
}

/**
 * Lowest and highest trackable frame index for a session.
 *
 * On a windowed lazy project `frameIndices` is only the RESIDENT window (a
 * handful of frames on a fresh open — the same trap `trackAll`'s fresh-open
 * guard fell into), so the loader's true frame count wins whenever it has one.
 *
 * @param {Object} session
 * @returns {{min:number, max:number}|null} null when the session has no frames
 */
export function trackableFrameBounds(session) {
    if (!session) return null;
    var loader = session.lazyLoader;
    if (loader && loader.nFrames > 0) return { min: 0, max: loader.nFrames - 1 };
    var idxs = session.frameIndices;
    if (!idxs.length) return null;
    return { min: idxs[0], max: idxs[idxs.length - 1] };
}

// Drop every `instanceGroups` / `frameIdentityMap` entry inside [lo, hi] so a
// range re-run starts from a clean slate for those frames only. Track All wipes
// both maps wholesale instead; a range must not touch frames outside itself.
function clearTrackingStateInRange(session, lo, hi) {
    for (var fi of Array.from(session.instanceGroups.keys())) {
        if (fi >= lo && fi <= hi) session.instanceGroups.delete(fi);
    }
    // Keys are packed Numbers (or legacy strings) — decode through the Session's
    // own codec rather than re-deriving the bit layout here. Collect first: the
    // generator walks the Map we are about to mutate.
    var doomed = [];
    for (var rec of session.frameIdentityEntries()) {
        if (rec.frameIdx >= lo && rec.frameIdx <= hi) doomed.push(rec.key);
    }
    for (var d = 0; d < doomed.length; d++) session.frameIdentityMap.delete(doomed[d]);
}

/**
 * Shared engine behind **Track All** and **Track Frame Range** (#212).
 *
 * The two differ in exactly three ways, all driven by `range`:
 *   1. which frames are swept (whole project vs `[start, end]` inclusive);
 *   2. what prior state is cleared (everything vs only the range — a range run
 *      must leave the identities and grouping of frames outside it alone);
 *   3. whether the identity pool is recycled (a range reuses the session's
 *      existing identities in order, so repeatedly re-running the same range
 *      under different Tracking Wizard settings — the #212 workflow — does not
 *      mint a new id_N per animal per run).
 *
 * Neither propagates to tracks (`propagate = false`): the tracker assigns IDs
 * and the user chooses when/which direction to propagate via
 * Tracks ▸ Propagate IDs → Tracks.
 *
 * @param {{start:number, end:number}|null} range  null ⇒ the whole project
 * @returns {Promise<{ok:boolean, start:?number, end:?number, identities:number,
 *                     frames:number}>}
 *   `ok` is false for every bail-out (no session, too few views, bad range, a
 *   thrown run). On success `start`/`end` are the CLAMPED, normalized frames
 *   actually swept — the caller cannot recompute them, since the request is
 *   clamped to the project extent and reversed input is normalized. The Track
 *   Frame Range modal uses `end` to park the viewer on the last tracked frame.
 */
async function runTrackingPass(range) {
    var bail = { ok: false, start: null, end: null, identities: 0, frames: 0 };
    var isRange = !!range;
    var label = isRange ? 'TrackRange' : 'TrackAll';           // console prefix
    var human = isRange ? 'Track Frame Range' : 'Track All';   // user-facing name
    var session = getActiveSession();
    if (!session || !session.cameras || session.cameras.length === 0) {
        setStatus('No session with cameras loaded', 'error');
        return bail;
    }

    // One camera: SLEAP's own tracker (pose/single-camera-tracking.js) instead of the cross-view one.
    if (singleCameraName(session)) {
        if (isRange) {
            setStatus('Track Frame Range is for multi-camera sessions; on a single camera use Track All', 'warning');
            return bail;
        }
        return runSingleCameraTrackAll(session, bail);
    }

    if (session.cameras.length < 2) {
        setStatus('Need at least 2 cameras', 'warning');
        return bail;
    }
    // Cross-view tracking needs a real calibration, as Triangulate does.
    // Placeholder cameras (a folder loaded with no calibration.toml,
    // `pose/placeholder-cameras.js`) all sit at the world origin, so tracking
    // on them would build groups from 3D with no baseline.
    if (!hasRealCalibration(session)) {
        showCalibrationRequiredPopup();
        return bail;
    }

    // Honor per-view tracking inclusion from the Tracking Wizard: excluded views
    // are dropped from the association math entirely (still visible in the GUI).
    var cameras = session.cameras.filter(function (c) { return isCameraTracked(c.name); });
    if (cameras.length < 2) {
        setStatus('Need at least 2 views included in tracking (check the Tracking Wizard ▸ Camera Views)', 'warning');
        return bail;
    }

    // Lazy sessions (large .slp session folders, #132) keep only a resident window
    // in `frameGroups`, so `session.frameIndices` covers just the VISITED frames —
    // but the cross-view tracker is sequential and needs EVERY frame in order.
    // A windowing-capable loader (SioLazyLoader) drives `sweepTrackAllFrames`
    // below instead — materialize-a-window/step/release, never the whole
    // project at once (the full `loadAllLazyFrames()` up front is kept only
    // for a worker-backed lazy loader (small analysis .h5, no windowing) or a
    // non-lazy session, where it's already a no-op).
    var loader = session.lazyLoader;
    var windowed = loader && loader.isSync && typeof loader.releaseWindow === 'function';

    var frameIndices = session.frameIndices;
    // A freshly-opened large project has ZERO resident frameGroups (nothing
    // visited/scrubbed to yet) — session.frameIndices.length is 0 even though
    // the project has 180k+ frames waiting in the lazy loader. Checking
    // frameIndices alone here made Track All immediately bail with "No frames
    // to track" on every large lazy project the very first time it was run,
    // before ever reaching the windowed sweep below that doesn't need any
    // frame pre-visited. Use the loader's real total when windowed.
    var hasFrames = windowed ? loader.nFrames > 0 : frameIndices.length > 0;
    if (!hasFrames) {
        setStatus('No frames to track', 'error');
        return bail;
    }

    // Ask for the number of animals, with the node weights for review. Track
    // Frame Range collects the count in its own modal (blank there is an
    // explicit "auto-detect"), so it never stacks this dialog on top of the one
    // the user just filled in.
    if (!isRange && !numAnimalsAnswered(session)) {
        if (!(await askTrackSetup(session, human, true))) return bail;
    }

    // How long tracking took, for the summary box: from here (after the animal-count
    // dialog, so the user's typing is not counted) to the end of the identity pass.
    var trackStart = performance.now();

    // A non-windowed lazy session materializes every frame first, so the run
    // has two labelled stages; everything else is the identity pass alone.
    var STEPS = (loader && !windowed) ? 2 : 1;
    if (loader && !windowed) {
        showLoadingProgress('Loading frames', 0, session.numFrames, { step: 1, steps: STEPS, title: human });
        await yieldToPaint();
        try {
            await loadAllLazyFrames(function (msg, done, total) {
                showLoadingProgress('Loading frames', done, total, { step: 1, steps: STEPS });
            });
        } catch (e) {
            hideLoading();
            console.error('[' + label + '] failed to load all lazy frames:', e);
            setStatus(human + ': could not load all frames — ' + e.message, 'error');
            return bail;
        }
        frameIndices = session.frameIndices;   // now the full project, not the window
    }

    // Resolve and clamp the range against the project's real extent. Done AFTER
    // the materialization above so the non-windowed bounds see every frame.
    var lo = null, hi = null;
    if (isRange) {
        var bounds = trackableFrameBounds(session);
        if (!bounds) { setStatus('No frames to track', 'error'); return bail; }
        // Guard NaN/non-integers explicitly: every comparison against NaN is
        // false, so an unvalidated endpoint would sail past the `hi < lo` check
        // below and the run would sweep nothing while reporting a NaN range.
        if (!Number.isInteger(range.start) || !Number.isInteger(range.end)) {
            setStatus('Invalid frame range', 'error');
            return bail;
        }
        lo = Math.max(bounds.min, Math.min(range.start, range.end));
        hi = Math.min(bounds.max, Math.max(range.start, range.end));
        if (hi < lo) {
            setStatus('Frame range ' + displayFrame(range.start) + '–' + displayFrame(range.end) +
                ' lies outside this session (' + displayFrame(bounds.min) +
                '–' + displayFrame(bounds.max) + ')', 'error');
            return bail;
        }
        if (!windowed) {
            frameIndices = frameIndices.filter(function (f) { return f >= lo && f <= hi; });
            if (frameIndices.length === 0) {
                setStatus('No frame data in ' + displayFrame(lo) + '–' + displayFrame(hi), 'warning');
                return bail;
            }
        }
    }

    var userNumAnimals = sessionNumAnimals(session);
    var effectiveNumAnimals = userNumAnimals || computeMaxInstancesPerView(session);
    var totalFrameCount = windowed
        ? (isRange ? hi - lo + 1 : loader.nFrames)
        : frameIndices.length;
    console.log('[' + label + '] numAnimals:', effectiveNumAnimals,
        userNumAnimals ? '(user-set)' : '(auto-detected from max instances per view)',
        'frames:', totalFrameCount, windowed ? '(windowed)' : '',
        isRange ? '(range ' + lo + '–' + hi + ', 0-based)' : '');
    console.time('[' + label + '] total');

    // Every bail-out is above; this is where the pass starts rewriting project
    // state, so flag it unsaved here (save dot, `• Lucid` title, and the
    // unload / switch-session prompts) — as triangulateAllFrames does. It is
    // deliberately NOT conditional on what the run finds: the clear below runs
    // first, so a re-run that matches nothing (or throws partway) has still
    // wiped the previous result, and gating on numTargets/numIdentities would
    // leave exactly that unflagged. Covers both sweeps (windowed and not).
    markDirty();

    // ID-switch results (Tracks ▸ Check ID Switches; the ID Switches tab + timeline markers)
    // describe the identities this pass is about to replace — drop them, for a range too.
    clearIdSwitchResults(session);

    // Clear old identities/groups for a fresh run. A range clears only its own
    // frames and RECYCLES the existing identities (see runTrackingPass's doc);
    // Track All wipes everything and lets commitTrackedFrame mint id_0…id_N.
    var identityPool = null;
    if (isRange) {
        identityPool = session.identities.map(function (id) { return id.id; });
        clearTrackingStateInRange(session, lo, hi);
    } else {
        session.identities = [];
        session.frameIdentityMap = new Map();
        session.instanceGroups = new Map();
    }

    var stageOpts = { step: STEPS, steps: STEPS };
    showLoadingProgress('Assigning identities', 0, totalFrameCount, Object.assign({ title: human }, stageOpts));   // the card's title, kept to hideLoading

    // Drive the CrossViewTracker across the frames and populate IDENTITIES +
    // per-frame identity map + InstanceGroups only. Deliberately does NOT propagate
    // to tracks (propagate=false): the tracker assigns IDs, and the user chooses
    // when/which direction to propagate via Tracks ▸ Propagate IDs → Tracks (or
    // Tracks → IDs). Auto-rewriting Instance.trackIdx here would clobber the
    // imported track structure without consent.
    var run = null;
    try {
        // The tracker steps the frames in order — on one worker (pose/tracker-pool.js) while this thread
        // hydrates frames and commits the results, or inline when the worker cannot start.
        run = createTrackerRun(session, cameras, effectiveNumAnimals, identityPool);
        var onWorker = await attachTrackerWorker(session, run);
        // ...with its CPU line and graph (ui/loading-overlay.js; hideLoading stops it): the worker's busy
        // time plus this thread's, or, inline, this thread alone — one core's share at most.
        setLoadingCpu(onWorker
            ? { mainThread: true, cpuBusyMs: run.pool.cpuBusyMs, counts: human + ': its tracker worker, and the main thread loading frames and writing back the results' }
            : { mainThread: true, counts: human + ', which runs on the main thread: one core at most' });
        // Paint the 0% overlay before the run begins, then drive the async
        // progress variant: it paces its own yields (~4/s, clock-based — see
        // `createProgressPacer`) and calls back with (done, total) just before
        // each, so this callback only has to update the overlay.
        await yieldToPaint();
        var onProgress = function (done, total) {
            showLoadingProgress('Assigning identities', done, total, stageOpts);
        };
        var lres = windowed
            ? await sweepTrackAllFrames(session, run, onProgress, { start: lo, end: hi })
            : await trackFrameListProgress(session, run, frameIndices, onProgress);
        closeTrackerWorker(run);
        var trackMs = performance.now() - trackStart;
        noteTrackRun(session);   // Track turns blue (ui/run-buttons.js)
        hideLoading();
        // Track All only: a range is a targeted re-run, whose labels stay what the range's tracker gave.
        var tailMarks = !isRange && (session.tailMarkedIdentity || session.identityMarks) ? await runTailMarkPass(session) : null;
        // The run's product is identities, so show them (#242): switch Color
        // from Tracks to ID. Only when it assigned any — otherwise there is
        // nothing new to look at. Recolors 3D, the timeline and the
        // Visibility swatches through ui-wiring's handler; the 2D redraw is
        // the one below.
        // The three switches' own redraws are held: the one below draws
        // their combined result (`holdOverlayDraws`, ui/rendering.js).
        var switchedToIds = false, predOnly = false, trailsOn = false;
        holdOverlayDraws(function () {
            switchedToIds = lres.numIdentities > 0 && setColorByIdentity(state, true);
            // ...and, after Track All, the timeline's rows from Tracks to IDs (its
            // Tracks / IDs / Both toggle) for the same reason. IDs or Both already
            // show them, so those stay; so does a range, inspected on the timeline
            // as the user left it. The rows are rebuilt once, by refreshTracks below.
            if (!isRange && lres.numIdentities > 0 && getTimelineDisplayMode() === 'tracks') {
                setTimelineDisplayMode('identities', { refresh: false });
            }
            // ...and only the predictions (User, Reproj, Errors off), the layer tracking produced.
            predOnly = lres.numIdentities > 0 && showPredictedOnly();
            // ...and, after Track All, node trails at ¼ s if they are off: each
            // animal's recent path is where an identity switch shows. A length the
            // user already picked is left alone, and so is a range (a targeted
            // re-run, inspected on the timeline). Through ui-wiring's handler, so
            // the Trails menus and button follow.
            trailsOn = !isRange && lres.numIdentities > 0 && !(state.trailSeconds > 0) &&
                setTrailSeconds(state, TRACK_ALL_TRAIL_SECONDS);
        });
        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        // Track All closes the Timeline and the 3D viewer if they are open, handing
        // the space back to the views where the new IDs are shown. There is no 3D
        // pose to look at yet: tracking assigns IDs, and Triangulate All comes next.
        // A range does not: it is a targeted re-run whose result the user is usually
        // inspecting on the timeline. Closed FIRST, so the timeline's rebuild below waits
        // for it to be reopened (Timeline.refreshTracks) instead of building hidden rows.
        if (!isRange) {
            collapseTimeline();
            collapseViewport3D(viewport3d);
        }
        if (timeline) timeline.refreshTracks(state.session, { cap: true });
        console.timeEnd('[' + label + '] total');
        // The review list (pose/multi-camera-review.js), as after a single-camera Track All: where two animals'
        // 3D paths nearly cross, plus a check of who is who where every animal is first in view and at the end.
        // Track All only (a range is a targeted re-run), after the tail-mark pass, which may swap labels.
        var reviewFps = state.fps > 0 ? state.fps : (session.fps > 0 ? session.fps : 30);
        var nReview = 0, nCrossings = 0;
        if (!isRange && lres.numIdentities > 1) {
            var review = multiCameraReview(session, reviewFps);
            nReview = review.length;
            nCrossings = review.filter(function (r) { return r.cues.indexOf('crossing') >= 0; }).length;
            if (nReview) setReviewList(session, reviewResult(review, session, reviewFps));
        }
        var doneMsg = 'Assigned ' + lres.numIdentities + ' identities across ' +
            totalFrameCount.toLocaleString('en-US') + ' frames' +
            (isRange ? ' (' + displayFrame(lo) + '–' + displayFrame(hi) + ')' : '') +
            (switchedToIds ? ', now coloring by Identity' : '') +
            (trailsOn ? ', node trails on (' + trailSecondsName(TRACK_ALL_TRAIL_SECONDS) + ')' : '') +
            (tailMarks ? ', ' + describeTailMarks(tailMarks) : '') +
            (nReview ? ', ' + nReview.toLocaleString('en-US') + ' place' + (nReview === 1 ? '' : 's') + ' to review in the ID Switches tab' : '') +
            ' — use Tracks ▸ Propagate IDs → Tracks to apply' + (predOnly ? PREDICTED_ONLY_NOTE : '');
        setStatus(doneMsg, 'success');
        // Then check the result for identity switches (ui/id-switch-modal.js): by body
        // size (Tracking Wizard `autoSwitchCheck`, default on) and/or by images
        // (`autoImageSwitchCheck`, default off — minutes, needs the videos; with no GPU it runs on the CPU, slower).
        // After a range this covers the WHOLE session's identities, so a re-tracked
        // window is checked against the frames around it; with too little tracked
        // data a check reports itself skipped. It never fails the tracking pass.
        var autoSize = getTrackingThreshold('autoSwitchCheck') > 0, autoImage = getTrackingThreshold('autoImageSwitchCheck') > 0;
        var checkRes = null;
        if (lres.numIdentities > 1 && (autoSize || autoImage)) {
            checkRes = await runIdSwitchChecks({ auto: true, statusPrefix: doneMsg, size: autoSize, image: autoImage });
        }
        // Track All ends on a summary box (ui/track-summary-modal.js): how tracking
        // went and how long it and each check took, what the checks concluded — "not run" and "skipped" included, which
        // the status line alone made look like "found nothing" — and the next step.
        // A range does not: it is a targeted re-run, inspected on the timeline. The
        // tracking already succeeded, so a summary that fails only logs.
        if (!isRange) {
            try {
                // `runIdSwitchChecks` returns null only when there were no tracked 3D skeletons to check.
                var noSkeletons = 'no tracked 3D skeletons';
                var summaryOpts = {
                    frames: totalFrameCount, animals: effectiveNumAnimals, animalsAuto: userNumAnimals == null,
                    elapsedMs: trackMs,
                    // The recording's rate, as the ID-switch checks read it (measured
                    // from the video when one is loaded), for the real-time multiplier.
                    fps: state.fps > 0 ? state.fps : (session.fps > 0 ? session.fps : 0),
                    tailMarks: tailMarks ? describeTailMarks(tailMarks) : null,
                    reviewPlaces: nReview,
                    reviewCrossings: nCrossings,
                };
                var summaryChecks = {
                    size: describeSwitchCheck(autoSize, checkRes && checkRes.size, lres.numIdentities, noSkeletons),
                    image: describeSwitchCheck(autoImage, checkRes && checkRes.image, lres.numIdentities, noSkeletons),
                };
                // Kept on the session, so the ID Switches tab can reopen the box once it is closed
                rememberTrackSummary(session, summaryOpts, summaryChecks, lres.numIdentities);
                showTrackSummaryModal(summarizeTrackedIdentities(session, summaryOpts), summaryChecks, { session: session });
            } catch (e) {
                console.error('[' + label + '] summary failed:', e);
            }
        }
        // Report the span actually swept. For Track All that is whatever the
        // project turned out to hold; for a range it is the clamped, normalized
        // window, which is what the caller needs to park the viewer on.
        return {
            ok: true,
            start: isRange ? lo : (windowed ? 0 : frameIndices[0]),
            end: isRange ? hi : (windowed ? loader.nFrames - 1 : frameIndices[frameIndices.length - 1]),
            identities: lres.numIdentities,
            frames: totalFrameCount,
        };
    } catch (e) {
        if (run) closeTrackerWorker(run);
        hideLoading();
        console.error('[' + label + '] error:', e, e.stack);
        setStatus(human + ' error: ' + e.message, 'error');
        return bail;
    }
}

/** What the status line says instead of running the automatic body-size check on one camera. */
export const SINGLE_CAMERA_SIZE_SKIP_NOTE = 'ID-switch check (body size): not run automatically on one camera (optional: Tracks ▸ Check ID Switches runs it)';

/**
 * Track All on a single-camera session: SLEAP's tracker (a port of `sleap-nn
 * track`, pose/sleap-tracker.js) with the animal count as its track cap. Writes
 * the TRACKS, as sleap-nn does, plus one identity per track — see
 * pose/single-camera-tracking.js. Same contract as the multi-camera pass
 * otherwise: marks the project dirty after the last bail-out, clears the
 * previous identities and ID-switch results, switches Color to ID, and runs
 * the automatic image ID-switch check when it is on — but not the body-size
 * one, which says so in the status line instead (see below).
 */
async function runSingleCameraTrackAll(session, bail) {
    if (session.lazyLoader) {
        setStatus('Track All: ' + SINGLE_CAMERA_LAZY_REASON, 'warning');
        return bail;
    }
    if (!session.frameGroups || session.frameGroups.size === 0) {
        setStatus('No frames to track', 'error');
        return bail;
    }
    // The animal count lives on the session (#312), as for the multi-camera pass: ask once, then reuse —
    // with the image check that can follow the run, but no node weights.
    if (!numAnimalsAnswered(session)) {
        if (!(await askTrackSetup(session, 'Track All', true, true))) return bail;
    }
    // This run replaces every track and clears the ID Switches tab: ask first when a person made any of it
    // (named tracks, hand-labelled instances, fixes or ticked rows). Raw predictions never ask.
    var losses = retrackLosses(session);
    if (losses && losses.any && !(await confirmRetrack(losses))) {
        setStatus('Track All cancelled: the tracks are as they were');
        return bail;
    }
    var userCount = sessionNumAnimals(session);
    var numAnimals = userCount || computeMaxInstancesPerView(session);
    var cfg = singleCameraTrackerConfig(numAnimals, {
        windowSize: getTrackingThreshold('scWindowSize'),
        oksStddev: getTrackingThreshold('scOksStddev'),
        connectBreaks: getTrackingThreshold('scConnectBreaks') > 0,
    });
    // The Tracking Wizard's detection filters, read as the multi-camera pass reads them (`collectInstances`,
    // `buildTrackerDetections`); all 0 (off) by default.
    var filter = { minVisibleNodes: thr('filterMinVisibleNodes'), minInstanceScore: thr('filterMinInstanceScore'),
                   minMeanNodeScore: thr('filterMinMeanNodeScore') };
    var filtering = filter.minVisibleNodes > 0 || filter.minInstanceScore > 0 || filter.minMeanNodeScore > 0;
    // Opt-in: leave each frame's duplicate detections out (pose/single-camera-tracking.js DUPLICATE_DEFAULTS).
    var duplicates = getTrackingThreshold('scRemoveDuplicates') > 0
        ? { iou: getTrackingThreshold('scDuplicateIou'), oks: getTrackingThreshold('scDuplicateOks') } : null;
    console.log('[TrackAll] single camera (' + session.cameras[0].name + '): SLEAP tracker', cfg,
        userCount ? '(animal count user-set)' : '(animal count auto-detected)', filtering ? { filter: filter } : '',
        duplicates ? { duplicates: duplicates } : '');
    console.time('[TrackAll] total');

    // Every bail-out is above (see runTrackingPass for why this is unconditional).
    markDirty();
    clearIdSwitchResults(session);
    session.identities = [];
    session.frameIdentityMap = new Map();
    session._idSwitchCandidates = null;    // replaced below; never left over from an earlier run

    var total = session.frameGroups.size;
    showLoadingProgress('Tracking (SLEAP tracker)', 0, total);
    try {
        await yieldToPaint();
        var trackT0 = performance.now();
        var res = await trackSingleCamera(session, cfg, {
            fps: state.fps,
            filter: filter,
            duplicates: duplicates,
            lone: getTrackingThreshold('scLoneAnimal') > 0,
            onProgress: async function (done, n) { showLoadingProgress('Tracking (SLEAP tracker)', done, n); await yieldToPaint(); },
        });
        var trackMs = performance.now() - trackT0;
        hideLoading();
        // Where else a switch could be (not saved: the input tracklets they come from are rewritten).
        session._idSwitchCandidates = res.moments;
        // The review list: those moments plus where a lone animal's track changes, as rows of the ID Switches tab
        // (saved with its checklist). About one a minute; most single-camera switches are near one.
        var reviewFps = state.fps > 0 ? state.fps : (session.fps > 0 ? session.fps : 30);
        var nReview = res.numIdentities > 1 ? res.review.length : 0;
        if (nReview) setReviewList(session, reviewResult(res.review, session, reviewFps));
        // Color: ID, predictions only, and node trails at ¼ s if they are off, as after a multi-camera Track All
        // (runTrackingPass); their own redraws are held, and the one below draws the combined result.
        var switchedToIds = false, predOnly = false, trailsOn = false;
        holdOverlayDraws(function () {
            switchedToIds = res.numIdentities > 0 && setColorByIdentity(state, true);
            predOnly = res.numIdentities > 0 && showPredictedOnly();
            trailsOn = res.numIdentities > 0 && !(state.trailSeconds > 0) && setTrailSeconds(state, TRACK_ALL_TRAIL_SECONDS);
        });
        drawAllOverlays(state.currentFrame);
        updateInfoPanel();
        if (timeline) timeline.refreshTracks(state.session, { cap: true });
        collapseTimeline();
        collapseViewport3D(viewport3d);
        console.timeEnd('[TrackAll] total');
        var doneMsg = 'Tracked ' + res.numIdentities + ' animal' + (res.numIdentities === 1 ? '' : 's') + ' across ' +
            res.frames.toLocaleString('en-US') + ' frames with SLEAP\'s tracker (one track per animal)' +
            (res.untracked ? ', ' + res.untracked.toLocaleString('en-US') + ' detection' + (res.untracked === 1 ? '' : 's') +
                ' over the animal count left without a track' : '') +
            (res.filtered ? ', ' + res.filtered.toLocaleString('en-US') + ' detection' + (res.filtered === 1 ? '' : 's') +
                ' removed by the detection filters (left without a track)' : '') +
            (res.duplicates ? ', ' + res.duplicates.toLocaleString('en-US') + ' duplicate detection' + (res.duplicates === 1 ? '' : 's') +
                ' removed first (left without a track)' : '') +
            (res.lone ? ', one animal alone ' + (res.lone.until != null ? 'until frame ' + (res.lone.until + 1).toLocaleString('en-US') : 'throughout') +
                ' kept on one track' : '') +
            (nReview ? ', ' + nReview.toLocaleString('en-US') + ' place' + (nReview === 1 ? '' : 's') + ' to review in the ID Switches tab' : '') +
            (switchedToIds ? ', now coloring by ID' : '') +
            (trailsOn ? ', node trails on (' + trailSecondsName(TRACK_ALL_TRAIL_SECONDS) + ')' : '') + (predOnly ? PREDICTED_ONLY_NOTE : '');
        // The body-size check is OPTIONAL on one camera (the user's choice, 2026-10-12): not run here, and the
        // menu runs it. It reads 2D bone lengths, which also change with posture and viewing angle; the
        // label-free check (#310) measured 2026-10-12 on 87 proofread SLAP top/mid views: per-contact AUC 0.912,
        // 32 rows at -1 (22 real, 8 false), 27 of 276 swaps found. Images run as usual.
        // ...and runs the coat-brightness check instead (`autoBrightnessSwitchCheck`, default on): no model, no GPU.
        var autoSize = getTrackingThreshold('autoSwitchCheck') > 0, autoImage = getTrackingThreshold('autoImageSwitchCheck') > 0;
        var autoBrightness = getTrackingThreshold('autoBrightnessSwitchCheck') > 0;
        if (autoSize && res.numIdentities > 1) doneMsg += ' · ' + SINGLE_CAMERA_SIZE_SKIP_NOTE;
        setStatus(doneMsg, 'success');
        var checkRes = null;
        if (res.numIdentities > 1 && (autoImage || autoBrightness)) {
            checkRes = await runIdSwitchChecks({ auto: true, statusPrefix: doneMsg, size: false, image: autoImage, brightness: autoBrightness });
        }
        // The summary box, as after a multi-camera Track All, planned for one camera (ui/track-summary.js
        // `singleCamera`): tracks, the coat-brightness / image / size checks, and review or save as the next
        // step — never Triangulate All. Counted on the single-camera stand-in session. Only logs if it fails.
        try {
            var summaryOpts = {
                frames: res.frames, animals: numAnimals, animalsAuto: !userCount, elapsedMs: trackMs,
                fps: state.fps > 0 ? state.fps : (session.fps > 0 ? session.fps : 0),
                singleCamera: session.cameras[0].name, untracked: res.untracked, filtered: res.filtered,
                duplicates: res.duplicates,
                reviewPlaces: nReview,
            };
            var summaryChecks = {
                brightness: describeSwitchCheck(autoBrightness, checkRes && checkRes.brightness, res.numIdentities),
                image: describeSwitchCheck(autoImage, checkRes && checkRes.image, res.numIdentities),
                size: res.numIdentities > 1 ? { state: 'off', reason: 'not run automatically on one camera — optional: Tracks ▸ Check ID Switches (Body Size) runs it' }
                    : describeSwitchCheck(false, null, res.numIdentities),
            };
            rememberTrackSummary(session, summaryOpts, summaryChecks, res.numIdentities);
            var counted = summarySession(session);
            if (counted) showTrackSummaryModal(summarizeTrackedIdentities(counted, summaryOpts), summaryChecks, { session: counted });
        } catch (sumErr) {
            console.error('[TrackAll] single camera summary failed:', sumErr);
        }
        var lo = Infinity, hi = -Infinity;
        for (var f of session.frameGroups.keys()) { if (f < lo) lo = f; if (f > hi) hi = f; }
        return { ok: true, start: lo, end: hi, identities: res.numIdentities, frames: res.frames };
    } catch (e) {
        hideLoading();
        console.error('[TrackAll] single camera error:', e, e.stack);
        setStatus('Track All error: ' + e.message, 'error');
        return bail;
    }
}

export async function trackAll() {
    return runTrackingPass(null);
}

/**
 * Track a contiguous frame range (#212) — the middle ground between Track Frame
 * and Track All, for testing tracker settings against a known ID switch without
 * re-running a whole long video.
 *
 * The run starts the tracker from scratch at `startFrame` (it carries NO history
 * in from earlier frames), so identity assignment inside the range is
 * independent of the frames around it.
 *
 * @param {number} startFrame  inclusive, clamped to the session's extent
 * @param {number} endFrame    inclusive, clamped; order is normalized
 */
export async function trackFrameRange(startFrame, endFrame) {
    return runTrackingPass({ start: startFrame, end: endFrame });
}

// Wire up tracker buttons
(function () {
    var btnTrackFrame = document.getElementById('tbTrackFrame');
    var btnTrackAll = document.getElementById('tbTrackAll');
    var btnCancel = document.getElementById('trackerCancel');

    if (btnTrackFrame) btnTrackFrame.addEventListener('click', trackCurrentFrame);
    if (btnTrackAll) btnTrackAll.addEventListener('click', trackAll);
    if (btnCancel) btnCancel.addEventListener('click', function () {
        if (trackerWorker) trackerWorker.postMessage({ type: 'cancel' });
    });

    // Slider value display
    ['trackerWeight2d', 'trackerWeight3d', 'trackerVelocity', 'trackerDistance', 'trackerTimePenalty'].forEach(function (id) {
        var slider = document.getElementById(id);
        var valSpan = document.getElementById(id + 'Val');
        if (slider && valSpan) {
            slider.addEventListener('input', function () {
                valSpan.textContent = slider.value;
                // Reset tracker so new hyperparams take effect
                globalTracker = null;
            });
        }
    });
})();
