/**
 * slp-merge.js — Helpers for additive multi-SLP loading.
 *
 * Pure functions that can be tested independently.
 * Used by index.html for the additive merge path in handleAddSlp().
 */

import { Skeleton, Camera, Instance, InstanceGroup, FrameGroup, Session } from '../pose/pose-data.js?v=b29a57b5ce1d';
import { nulledNodesFromOcclusion } from './import-track-resolve.js?v=b29a57b5ce1d';

/**
 * Validate that incoming skeleton is compatible with existing session skeleton.
 * Compares node NAME SETS, not exact order. Returns a reorder map if names match
 * but order differs.
 * @param {Skeleton} existing
 * @param {Skeleton} incoming
 * @returns {{ error: string|null, reorderMap: number[]|null }}
 *   reorderMap[incomingIdx] = existingIdx (for reordering incoming point data)
 */
export function validateSkeletonCompatibility(existing, incoming) {
    if (existing.nodes.length !== incoming.nodes.length) {
        return { error: 'Node count mismatch: existing has ' + existing.nodes.length + ', incoming has ' + incoming.nodes.length, reorderMap: null };
    }

    // Check if names match exactly in order (fast path)
    var exactMatch = true;
    for (var i = 0; i < existing.nodes.length; i++) {
        if (existing.nodes[i] !== incoming.nodes[i]) {
            exactMatch = false;
            break;
        }
    }
    if (exactMatch) {
        return { error: null, reorderMap: null };
    }

    // Names differ in order — check if they're the same SET
    var existingSet = {};
    for (var ei = 0; ei < existing.nodes.length; ei++) {
        existingSet[existing.nodes[ei]] = ei;
    }
    var reorderMap = [];
    for (var ii = 0; ii < incoming.nodes.length; ii++) {
        var inName = incoming.nodes[ii];
        if (existingSet[inName] === undefined) {
            return { error: 'Node "' + inName + '" in incoming skeleton not found in existing skeleton', reorderMap: null };
        }
        reorderMap[ii] = existingSet[inName];
    }

    // Verify all existing nodes are covered (no duplicates in incoming)
    var covered = new Set(reorderMap);
    if (covered.size !== existing.nodes.length) {
        return { error: 'Incoming skeleton has duplicate node names', reorderMap: null };
    }

    console.log('[slp-merge] Skeleton nodes match by SET but differ in order, built reorder map');
    return { error: null, reorderMap: reorderMap };
}

/**
 * The video each of an SLP's cameras was predicted on, as the file names it
 * (`sourceFilename`, else `filename`; a '.' or missing path is left out).
 * File ▸ Load SLP keeps it on the session (`session.slpVideoByCamera`) so a
 * later Load SLP of the same video is recognised (`camerasAlreadyInSession`).
 * @param {{sourceFilename?: string, filename?: string}[]} videos - slpData.videos
 * @param {Object<number, string>} videoIdxToCameraName
 * @returns {Object<string, string>} camera name -> video path
 */
export function slpVideoByCamera(videos, videoIdxToCameraName) {
    var out = {};
    for (var k in videoIdxToCameraName) {
        var v = videos && videos[k];
        var p = v ? (v.sourceFilename || v.filename || '') : '';
        if (p && p !== '.') out[videoIdxToCameraName[k]] = p;
    }
    return out;
}

/**
 * cameraName -> the frame count of the video the SLP gave for that camera
 * (`shape[0]`), for the cameras whose count it knows. Kept beside
 * `slpVideoByCamera` (`Session.slpVideoFramesByCamera`).
 * @param {Array<{shape?: number[]}>} videos
 * @param {Object<number, string>} videoIdxToCameraName
 * @returns {Object<string, number>}
 */
export function slpVideoFramesByCamera(videos, videoIdxToCameraName) {
    var out = {};
    for (var k in videoIdxToCameraName) {
        var v = videos && videos[k], n = v && v.shape && Number(v.shape[0]);
        if (n > 0) out[videoIdxToCameraName[k]] = n;
    }
    return out;
}

/** The video path and frame count the session holds for camera `cam`, from an SLP or a lazy project's loader. */
function sessionVideoOf(session, cam) {
    var path = session.slpVideoByCamera && session.slpVideoByCamera[cam];
    var frames = session.slpVideoFramesByCamera && session.slpVideoFramesByCamera[cam];
    var lazyVideos = session.lazyLoader && session.lazyLoader.videos;
    if (lazyVideos && typeof lazyVideos.get === 'function') {
        var rec = lazyVideos.get(cam);
        if (!path) path = rec && rec.filename;
        if (!frames && rec && rec.shape) frames = Number(rec.shape[0]);
    }
    return { path: path, frames: frames > 0 ? frames : null };
}

/** Is the session's camera `own` called `cam`, or a `<cam>_2` Load SLP made of it because the name was taken? */
function isNamesake(own, cam) {
    return own === cam || (own.indexOf(cam + '_') === 0 && /^\d+$/.test(own.slice(cam.length + 1)));
}

/**
 * Is the incoming camera's video the one the session holds for its camera `own`?
 * 'yes' on a path match (`videoPathMatch`), whatever the two cameras are called: a
 * project names its camera after the folder, a raw SLEAP file after the video.
 * 'perhaps' when a bare file name is all that matches, on a camera of the same name
 * (`isNamesake`; under another it says nothing: every campy camera has a `0.mp4`),
 * and when a path with folders but no root (`mid/0.mp4`: equal to the other, or only
 * ending it) matches but the frame counts differ. Two equal full paths are certain.
 * A bare name with another frame count is another video.
 * @returns {'yes'|'perhaps'|'no'}
 */
function sameVideo(session, own, cam, incoming, incomingFrames) {
    var have = sessionVideoOf(session, own);
    var n = incomingFrames && incomingFrames[cam];
    var framesDiffer = !!(have.frames && n > 0 && have.frames !== n);
    var match = videoPathMatch(have.path, incoming[cam]);
    var fullPath = have.path === incoming[cam] && /^([\\/]|[A-Za-z]:)/.test(String(have.path));
    if (match === 'path') return framesDiffer && !fullPath ? 'perhaps' : 'yes';
    return match === 'name' && !framesDiffer && isNamesake(own, cam) ? 'perhaps' : 'no';
}

/** The session's camera for each incoming one whose `sameVideo` is `answer`: the one of the same name first. */
function sessionCamerasWith(answer, session, incoming, incomingFrames) {
    var names = ((session && session.cameras) || []).map(function (c) { return c.name; });
    var out = [];
    Object.keys(incoming).forEach(function (cam) {
        var fits = names.filter(function (own) { return sameVideo(session, own, cam, incoming, incomingFrames) === answer; });
        if (fits.length) out.push(fits.indexOf(cam) >= 0 ? cam : fits[0]);
    });
    return out;
}

/**
 * The session's cameras that certainly hold an incoming camera's video, by the
 * session's own names (`sameVideo` 'yes'). Load SLP on the same video again
 * (e.g. to attach the video after continuing without one) must not add its
 * camera a second time: the second camera (`<name>_2`, or the video's name beside
 * the project's) turned a one-camera session into a two-camera one, so Track All
 * and the ID Switches tab took the multi-camera path. A camera the session did
 * not get from an SLP has no path and is never matched. What is not certain is
 * `camerasPerhapsInSession`'s, for the user to decide.
 * @param {Session} session
 * @param {Object<string, string>} incoming - `slpVideoByCamera` of the new file
 * @param {Object<string, number>} [incomingFrames] - `slpVideoFramesByCamera` of the new file
 * @returns {string[]} the session's camera names
 */
export function camerasAlreadyInSession(session, incoming, incomingFrames) {
    return sessionCamerasWith('yes', session, incoming, incomingFrames);
}

/**
 * The session's cameras that MAY hold an incoming camera's video (`sameVideo`
 * 'perhaps'). A saved project keeps a video as it was picked, often just its
 * name, so after a reopen this is how the same video looks; but campy names every
 * video `0.mp4`, and Load SLP names a camera after its video when the file names
 * none, so another camera's or another recording's video can look the same too.
 * Load SLP asks about these.
 * @param {Session} session
 * @param {Object<string, string>} incoming - `slpVideoByCamera` of the new file
 * @param {Object<string, number>} [incomingFrames] - `slpVideoFramesByCamera` of the new file
 * @returns {string[]} the session's camera names
 */
export function camerasPerhapsInSession(session, incoming, incomingFrames) {
    return sessionCamerasWith('perhaps', session, incoming, incomingFrames);
}

/**
 * How two video paths match: 'path' when the shorter one, with at least one
 * folder, is the other or its tail folder by folder (`rec_a/top.mp4` and
 * `/data/rec_a/top.mp4`; `/` and `\` alike); 'name' when one is a bare file name
 * that equals or ends the other (`0.mp4` and `0.mp4`, or `/data/rec_a/0.mp4`:
 * perhaps the same file, perhaps another folder's); null otherwise, or when
 * either is empty.
 * @param {string} a
 * @param {string} b
 * @returns {'path'|'name'|null}
 */
export function videoPathMatch(a, b) {
    if (!a || !b) return null;
    var parts = function (p) { return String(p).split(/[\\/]+/).filter(function (x) { return x && x !== '.'; }); };
    var pa = parts(a), pb = parts(b);
    var n = Math.min(pa.length, pb.length);
    if (!n) return null;
    for (var i = 1; i <= n; i++) if (pa[pa.length - i] !== pb[pb.length - i]) return null;
    return n >= 2 ? 'path' : 'name';
}

/**
 * Merge incoming track names into session, returning a remap table.
 * @param {Session} session
 * @param {string[]} incomingTracks
 * @returns {Map<number, number>} oldTrackIdx -> newTrackIdx
 */
export function mergeTracksIntoSession(session, incomingTracks) {
    var remap = new Map();
    for (var i = 0; i < incomingTracks.length; i++) {
        var name = incomingTracks[i];
        var existingIdx = session.tracks.indexOf(name);
        if (existingIdx >= 0) {
            remap.set(i, existingIdx);
        } else {
            var newIdx = session.tracks.length;
            session.tracks.push(name);
            remap.set(i, newIdx);
        }
    }
    return remap;
}

/**
 * Merge frames from parsed SLP data into an existing session.
 * @param {Session} session
 * @param {object} slpData - Parsed SLP data from worker
 * @param {object} videoIdxToCameraName - Map of video index to camera name
 * @param {Camera[]} cameras - Cameras derived from this SLP
 * @param {Map<number, number>} trackRemap - Track index remapping
 * @param {number[]|null} nodeReorderMap - If non-null, reorderMap[incomingIdx] = existingIdx
 * @returns {number[]} List of affected frame indices
 */
/**
 * The video indices a session's frame loop reads from a file: its camera map's, or,
 * when it maps no video at all, each camera's own index. A video past the last
 * camera has no camera (wrapping round would merge its poses into another camera's).
 * Frames on any other video are kept aside: import-export/outside-frames.js.
 *
 * @param {Object<string, string>} videoIdxToCameraName
 * @param {number} nCameras
 * @returns {Set<number>}
 */
export function videosClaimedBy(videoIdxToCameraName, nCameras) {
    var claimed = new Set(Object.keys(videoIdxToCameraName).map(Number));
    if (claimed.size === 0) for (var i = 0; i < nCameras; i++) claimed.add(i);
    return claimed;
}

/**
 * `videoIdxToCameraName`, with the cameras `videosClaimedBy` reads by their own index
 * when it maps no video.
 *
 * @param {Object<string, string>} videoIdxToCameraName
 * @param {Array<{name: string}>} cameras
 * @returns {Object<string, string>}
 */
export function cameraOfClaimedVideos(videoIdxToCameraName, cameras) {
    var cameraOf = {};
    videosClaimedBy(videoIdxToCameraName, cameras.length).forEach(function (id) {
        cameraOf[id] = videoIdxToCameraName[id] || cameras[id].name;
    });
    return cameraOf;
}

export function mergeSlpFramesIntoSession(session, slpData, videoIdxToCameraName, cameras, trackRemap, nodeReorderMap) {
    var affectedFrames = new Set();
    var claimedVideos = videosClaimedBy(videoIdxToCameraName, cameras.length);
    for (var fi = 0; fi < slpData.frames.length; fi++) {
        var fd = slpData.frames[fi];
        // A video no camera has must not merge into another camera's poses. The
        // caller keeps it aside (outside-frames.js).
        if (cameras.length > 0 && !claimedVideos.has(fd.videoIdx)) continue;
        var camName = videoIdxToCameraName[fd.videoIdx];
        if (!camName && cameras.length > 0) {
            camName = cameras[fd.videoIdx].name;
        }
        if (!camName) camName = 'cam_' + fd.videoIdx;

        var fg = session.frameGroups.get(fd.frameIdx);
        if (!fg) {
            fg = new FrameGroup(fd.frameIdx);
            session.addFrameGroup(fg);
        }

        for (var ii = 0; ii < fd.instances.length; ii++) {
            var instData = fd.instances[ii];
            // Trackless instances (track=-1/null in SLP — e.g. reprojections
            // exported as UserInstance, or predictions whose track was deleted)
            // keep null trackIdx for BOTH user and predicted types. Coercing
            // trackless predictions to track 0 made a deleted-track instance
            // reappear on the first track (global_0) after a merge/reimport.
            var newTrackIdx;
            if (instData.trackIdx != null && instData.trackIdx >= 0) {
                newTrackIdx = trackRemap.has(instData.trackIdx) ? trackRemap.get(instData.trackIdx) : instData.trackIdx;
            } else {
                newTrackIdx = null;
            }

            // Reorder points if node ordering differs between incoming and existing skeleton
            var points = instData.points;
            var pointScores = instData.pointScores || null;
            // Not yet touched (SLEAP `complete = 0`): a list of node indices.
            var untouched = instData.untouched || null;
            // Placed but not visible (the file's `visible = 0`): one flag per node.
            var occluded = instData.occluded || null;
            if (nodeReorderMap) {
                if (untouched) untouched = untouched.map(function (k) { return nodeReorderMap[k]; });
                var reorderedPoints = new Array(nodeReorderMap.length);
                var reorderedScores = pointScores ? new Array(nodeReorderMap.length).fill(NaN) : null;
                var reorderedOccluded = occluded ? new Array(nodeReorderMap.length).fill(false) : null;
                for (var ri = 0; ri < nodeReorderMap.length; ri++) {
                    reorderedPoints[nodeReorderMap[ri]] = points[ri] || null;
                    if (reorderedScores && ri < pointScores.length) reorderedScores[nodeReorderMap[ri]] = pointScores[ri];
                    if (reorderedOccluded) reorderedOccluded[nodeReorderMap[ri]] = !!occluded[ri];
                }
                points = reorderedPoints;
                pointScores = reorderedScores;
                occluded = reorderedOccluded;
            }

            var inst = new Instance(
                points,
                newTrackIdx,
                instData.type || 'predicted',
                instData.score || 1.0
            );
            if (pointScores) inst.setPointScores(pointScores);
            if (untouched && inst.type === 'user') inst.setUntouchedNodes(untouched);
            // The file's visibility, as every loader reads it: occluded, and on a user
            // pose also hidden (nulled), the node keeping its position. Without it an
            // added pose's hidden nodes showed, and the next save wrote them visible.
            if (occluded) {
                inst.setOccludedFrom(occluded);
                var nulled = nulledNodesFromOcclusion(points, occluded, inst.type);
                if (nulled) inst.nulledNodes = nulled;
            }
            fg.addInstance(camName, inst);
        }
        affectedFrames.add(fd.frameIdx);
    }
    return Array.from(affectedFrames);
}

/**
 * Rebuild InstanceGroups for specified frames (re-group by trackIdx across all cameras).
 * @param {Session} session
 * @param {number[]} frameIndices
 */
export function rebuildInstanceGroupsForFrames(session, frameIndices) {
    for (var f = 0; f < frameIndices.length; f++) {
        var frameIdx = frameIndices[f];
        var fg = session.frameGroups.get(frameIdx);
        if (!fg) continue;

        var trackInstances = new Map();
        for (var [cn, insts] of fg.instances) {
            for (var i = 0; i < insts.length; i++) {
                // Trackless instances (user OR predicted) skip trackIdx grouping
                // entirely — they have no track to group by, and bucketing them
                // into track 0 would both collide with a real track-0 instance
                // and resurrect the deleted-track-becomes-global_0 bug.
                if (insts[i].trackIdx == null) continue;
                var tIdx = insts[i].trackIdx;
                if (!trackInstances.has(tIdx)) trackInstances.set(tIdx, []);
                trackInstances.get(tIdx).push({ camName: cn, instance: insts[i] });
            }
        }

        var groupsList = [];
        for (var [trkIdx, entries] of trackInstances) {
            var grp = new InstanceGroup(Date.now() + trkIdx + frameIdx, trkIdx);
            for (var ei = 0; ei < entries.length; ei++) {
                grp.addInstance(entries[ei].camName, entries[ei].instance);
            }
            groupsList.push(grp);
        }
        session.instanceGroups.set(frameIdx, groupsList);
    }
}
