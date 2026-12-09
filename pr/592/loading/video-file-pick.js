/**
 * video-file-pick.js — which of a camera's candidate videos is the session
 * recording.
 *
 * DOM-free, and its one import (`pose/camera-name-match.js`) is import-free, on
 * purpose, like `loading/calibration-pick.js`: `session-loader.js` reaches
 * Three.js through a CDN specifier and so cannot be loaded by a Node test, while
 * the decision made here is pure and worth pinning.
 *
 * Which camera a video is: by its folder, its exact name, the name the project
 * references, and only then a camera name inside its name, scored so that
 * `backL-0001.mp4` is camera backL's and not back's (`pose/camera-name-match.js`).
 * Several videos are placed together (`assignVideosToCameras`,
 * `assignFolderVideos`): one video per camera, strongest match first, so the
 * answer does not depend on the order the videos or the cameras are listed in.
 *
 * About calibration-named videos, TWO rules, and the split between them is the
 * whole point:
 *
 * - `isCalibrationImagesVideo` is a HARD exclusion. A clip under a
 *   `calibration_images/` path segment is a per-camera calibration recording
 *   (`back/calibration_images/<date>-back-calibration.mp4`). Its filename embeds
 *   the camera name, so the substring matchers in `session-loader.js` and
 *   `slp-import.js` would otherwise bind it to a real camera and surface it as
 *   an extra view. No such file is ever the session recording, so it is dropped
 *   whatever else the folder holds.
 *
 * - `hasCalibrationStem` is a SOFT, de-prioritizing signal. A stem ending in
 *   `-calibration` / `_calibration` used to be a hard exclusion too, and that
 *   silently dropped `cam1-calibration.mp4` — an ordinary session video an alpha
 *   tester had simply named that way, which then loaded NOTHING with no message
 *   saying why (issue #199). The name is a hint about which of several
 *   candidates is the recording, never proof that a file is not one. So it only
 *   loses to a non-calibration sibling *of the same camera*: given both
 *   `cam1.mp4` and `cam1-calibration.mp4`, `cam1.mp4` wins; given only the
 *   latter, it is the recording and it loads.
 *
 * The grouping is per CAMERA, not per folder, because that is the scope in
 * which "is there a better candidate?" is a meaningful question. A folder-wide
 * rule would let one camera's plain video suppress another camera's only video.
 */

import { cameraNameScore, takeStrongestPairs } from '../pose/camera-name-match.js?v=112e8adfc51e';

/**
 * True for a per-camera calibration clip, identified by a `calibration_images`
 * path segment. Matched on any segment, so the answer does not depend on which
 * directory the user picked as the root.
 */
export function isCalibrationImagesVideo(file) {
    if (!file) return false;
    var relPath = (file.webkitRelativePath || file.name || '').replace(/\\/g, '/').toLowerCase();
    return relPath.split('/').indexOf('calibration_images') >= 0;
}

/** True if the filename stem ends in `-calibration` or `_calibration`. */
export function hasCalibrationStem(file) {
    if (!file) return false;
    var stem = String(file.name || '').toLowerCase().replace(/\.[^.]+$/, '');
    return stem.endsWith('-calibration') || stem.endsWith('_calibration');
}

/**
 * Drop each calibration-STEMMED video that has a non-calibration sibling under
 * the same group key; keep everything else, in the order given.
 *
 * `groupKeyFn(file, index)` names the camera a file belongs to. A file whose key
 * is null/undefined matched no camera and is never dropped — nothing says it is
 * redundant, and the caller's own matcher decides what to do with it.
 *
 * @param {ArrayLike<File>} files
 * @param {(file: File, index: number) => (string|null|undefined)} [groupKeyFn]
 * @returns {{kept: File[], dropped: File[]}}
 */
export function preferNonCalibrationVideos(files, groupKeyFn) {
    var list = files ? Array.prototype.slice.call(files) : [];
    var keys = new Array(list.length);
    // Groups that already hold a non-calibration candidate.
    var hasPlain = Object.create(null);
    for (var i = 0; i < list.length; i++) {
        var k = groupKeyFn ? groupKeyFn(list[i], i) : null;
        keys[i] = (k === null || k === undefined) ? null : String(k);
        if (keys[i] !== null && !hasCalibrationStem(list[i])) hasPlain[keys[i]] = true;
    }

    var kept = [];
    var dropped = [];
    for (var j = 0; j < list.length; j++) {
        if (keys[j] !== null && hasCalibrationStem(list[j]) && hasPlain[keys[j]]) dropped.push(list[j]);
        else kept.push(list[j]);
    }
    return { kept: kept, dropped: dropped };
}

/**
 * The camera a video belongs to: the camera `assignVideosToCameras` would give
 * it if it were the only video (see there for the signals). Null when nothing
 * matches. For one video alone, e.g. the group key of
 * `preferNonCalibrationVideos`; several videos competing for the cameras are
 * placed together by `assignVideosToCameras`, which gives each camera one.
 *
 * @param {File} file
 * @param {string[]} cameraNames
 * @param {Map<string,string>} [refBaseByCam] camera name -> referenced video
 *   basename, already lowercased and stripped of its extension.
 */
export function matchVideoToCamera(file, cameraNames, refBaseByCam) {
    if (!file || !cameraNames || cameraNames.length === 0) return null;
    return assignVideosToCameras([file], cameraNames, refBaseByCam).cameraOf.get(file) || null;
}

/**
 * One video per camera from videos picked one by one or from one flat folder,
 * by the signals every such load path shares, strongest first (all
 * case-insensitive):
 *  1. the video's folder is named like the camera;
 *  2. the stem is the camera name (so `clip10.mp4` is camera clip10's, not clip1's);
 *  3. the stem is the one the project references for the camera, and no other
 *     given video's stem is;
 *  4. the camera name is in the stem — a whole token beats one touching a
 *     letter or digit, then the longer name (`pose/camera-name-match.js`), so
 *     `backL-0001.mp4` is camera backL's, not back's;
 *  5. the referenced stem is in the stem, or the stem in it, scored the same.
 * Pairs are taken strongest first (a `-calibration` stem loses a tie, as in
 * `preferNonCalibrationVideos`, then the order given), and each video goes to
 * one camera at most and each camera gets one video at most. A video goes only
 * to a camera it names most strongly: `backL-take2.mp4` is left out, not given
 * to camera back, when backL took `backL-take1.mp4`.
 *
 * @param {ArrayLike<File>} files
 * @param {string[]} cameraNames
 * @param {Map<string,string>} [refBaseByCam] camera name -> referenced video
 *   basename, already lowercased and stripped of its extension.
 * @returns {{cameraOf: Map<File,string>, assigned: File[], unused: File[], lost: File[]}}
 *   `assigned` in camera order, `unused` in the order given; `lost` is the
 *   part of `unused` that names a camera, whose camera took a better video.
 */
export function assignVideosToCameras(files, cameraNames, refBaseByCam) {
    var list = files ? Array.prototype.slice.call(files) : [];
    var cams = cameraNames || [];
    var info = list.map(function (file) {
        var segs = pathSegments(file && (file.webkitRelativePath || file.name));
        var name = String((file && file.name) || segs[segs.length - 1] || '');
        return {
            stem: name.replace(/\.[^.]+$/, '').toLowerCase(),
            dir: segs.length >= 2 ? segs[segs.length - 2].toLowerCase() : null,
        };
    });
    var refs = cams.map(function (cam) {
        var r = refBaseByCam ? refBaseByCam.get(cam) : null;
        return r ? String(r).toLowerCase() : null;
    });
    function stemsEqualTo(ref) {
        var n = 0;
        for (var i = 0; i < info.length; i++) if (info[i].stem === ref) n++;
        return n;
    }

    var pairs = [];
    for (var fi = 0; fi < list.length; fi++) {
        var v = info[fi];
        for (var ci = 0; ci < cams.length; ci++) {
            var cam = String(cams[ci] == null ? '' : cams[ci]).toLowerCase();
            var ref = refs[ci];
            var rank = 0;
            var score = 0;
            if (cam && v.dir && v.dir === cam) rank = 1;
            else if (cam && v.stem === cam) rank = 2;
            else if (ref && v.stem === ref && stemsEqualTo(ref) === 1) rank = 3;
            else if ((score = cameraNameScore(v.stem, cam, { reverse: false }))) rank = 4;
            else if (ref && v.stem !== ref && (score = cameraNameScore(v.stem, ref))) rank = 5;
            if (rank) pairs.push({ item: fi, cam: ci, rank: rank, score: score, calib: hasCalibrationStem(list[fi]) ? 1 : 0 });
        }
    }
    return assignmentOf(list, cams, pairs, takeStrongestPairs(pairs, strongestFirst, sameStrength));
}

/** Pair order for both assigners: rank, then score, then a plain name, then the order given. */
function strongestFirst(a, b) {
    return (a.rank - b.rank) || (b.score - a.score) || (a.calib - b.calib)
        || (a.item - b.item) || (a.cam - b.cam);
}

/** A video goes only to a camera it names as strongly as its strongest. */
function sameStrength(a, b) {
    return a.rank === b.rank && a.score === b.score;
}

/** `{cameraOf, assigned, unused, lost}` from file index -> camera index. */
function assignmentOf(list, cams, pairs, camOfItem) {
    var named = new Set();
    for (var pi = 0; pi < pairs.length; pi++) named.add(pairs[pi].item);
    var fileOfCam = new Map();
    camOfItem.forEach(function (ci, fi) { fileOfCam.set(ci, fi); });
    var cameraOf = new Map();
    var assigned = [];
    for (var cj = 0; cj < cams.length; cj++) {
        if (!fileOfCam.has(cj)) continue;
        var file = list[fileOfCam.get(cj)];
        cameraOf.set(file, cams[cj]);
        assigned.push(file);
    }
    var unused = list.filter(function (_, i) { return !camOfItem.has(i); });
    var lost = list.filter(function (_, i) { return !camOfItem.has(i) && named.has(i); });
    return { cameraOf: cameraOf, assigned: assigned, unused: unused, lost: lost };
}

/** The video extensions every folder prompt keeps. */
export var FOLDER_VIDEO_EXTENSIONS = ['.mp4', '.avi', '.webm', '.mov', '.mkv'];

/** True for a file name with one of `FOLDER_VIDEO_EXTENSIONS` (any case). */
export function isVideoFileName(name) {
    var lower = String(name || '').toLowerCase();
    var dot = lower.lastIndexOf('.');
    return dot >= 0 && FOLDER_VIDEO_EXTENSIONS.indexOf(lower.substring(dot)) >= 0;
}

/**
 * True when the files came from a folder pick (`webkitdirectory`): at least one
 * has a relative path with a directory in it. Files picked one by one have none.
 */
export function isFolderPick(files) {
    if (!files) return false;
    for (var i = 0; i < files.length; i++) {
        var rel = files[i] && files[i].webkitRelativePath;
        if (rel && rel.replace(/\\/g, '/').indexOf('/') >= 0) return true;
    }
    return false;
}

function pathSegments(p) {
    return String(p || '').replace(/\\/g, '/').split('/').filter(Boolean);
}

/**
 * One video per camera from a picked FOLDER, which can hold videos the project
 * does not name (a recording folder also has the side cameras) and videos that
 * all share one name (campy writes `<camera>/0.mp4` for every camera). So a
 * video goes to a camera only on a signal that tells the cameras apart, and a
 * video with none is left out rather than bound by elimination.
 *
 * The signals, strongest first (all case-insensitive):
 *  1. the video's folder is named like the camera;
 *  2. the video's folder and file name are those of the path the project
 *     references for the camera (`.../Camera1_topB/0.mp4`);
 *  3. the file stem is the camera name;
 *  4. the file name is the referenced one, and no other picked video has it;
 *  5. the camera name appears in the stem, scored as in `assignVideosToCameras`
 *     (`backL-0001.mp4` is camera backL's, not back's);
 *  6. the referenced stem appears in the stem, and in no other picked video's.
 * Each camera takes the strongest candidate (a `-calibration` stem loses a tie,
 * as in `preferNonCalibrationVideos`, then the order given), each video goes to
 * one camera at most, and only to a camera it names most strongly.
 *
 * @param {ArrayLike<File>} files - the folder's videos
 * @param {string[]} cameraNames
 * @param {Map<string,string>} [refPathByCam] camera name -> the video path the
 *   project references for it (as written; '' or '.' = none)
 * @returns {{cameraOf: Map<File,string>, assigned: File[], unused: File[], lost: File[]}}
 *   `assigned` in camera order, `unused` in the order given, `lost` as in
 *   `assignVideosToCameras`.
 */
export function assignFolderVideos(files, cameraNames, refPathByCam) {
    var list = files ? Array.prototype.slice.call(files) : [];
    var cams = cameraNames || [];
    var info = list.map(function (file) {
        var segs = pathSegments(file.webkitRelativePath || file.name);
        var base = String(file.name || segs[segs.length - 1] || '').toLowerCase();
        return {
            base: base,
            stem: base.replace(/\.[^.]+$/, ''),
            dir: segs.length >= 2 ? segs[segs.length - 2].toLowerCase() : null,
        };
    });
    var refs = cams.map(function (cam) {
        var p = refPathByCam ? refPathByCam.get(cam) : null;
        if (!p || p === '.') return null;
        var segs = pathSegments(p);
        if (!segs.length) return null;
        var base = segs[segs.length - 1].toLowerCase();
        return {
            base: base,
            stem: base.replace(/\.[^.]+$/, ''),
            dir: segs.length >= 2 ? segs[segs.length - 2].toLowerCase() : null,
        };
    });
    function countWhere(pred) {
        var n = 0;
        for (var i = 0; i < info.length; i++) if (pred(info[i])) n++;
        return n;
    }

    var pairs = [];
    for (var fi = 0; fi < list.length; fi++) {
        var v = info[fi];
        for (var ci = 0; ci < cams.length; ci++) {
            var cam = cams[ci].toLowerCase();
            var ref = refs[ci];
            var rank = 0;
            var score = 0;
            if (v.dir && v.dir === cam) rank = 1;
            else if (ref && ref.dir && v.dir && v.base === ref.base && v.dir === ref.dir) rank = 2;
            else if (v.stem === cam) rank = 3;
            else if (ref && v.base === ref.base
                && countWhere(function (o) { return o.base === ref.base; }) === 1) rank = 4;
            else if ((score = cameraNameScore(v.stem, cam, { reverse: false }))) rank = 5;
            else if (ref && ref.stem && (score = cameraNameScore(v.stem, ref.stem, { reverse: false }))
                && countWhere(function (o) { return o.stem.indexOf(ref.stem) >= 0; }) === 1) rank = 6;
            if (rank) pairs.push({ item: fi, cam: ci, rank: rank, score: score, calib: hasCalibrationStem(list[fi]) ? 1 : 0 });
        }
    }
    return assignmentOf(list, cams, pairs, takeStrongestPairs(pairs, strongestFirst, sameStrength));
}
