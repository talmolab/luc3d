/**
 * camera-name-match.js — how strongly a name names a camera, and one camera
 * per name when several names compete for the same cameras.
 *
 * DOM-free and IMPORT-FREE: the loaders (`loading/video-file-pick.js`,
 * `loading/session-loader.js`, `import-export/save-load.js`,
 * `import-export/slp-import.js`) and the triangulation step the command line
 * runs (`pose/triangulate-all-core.js`) share it, and Node tests load it.
 *
 * Camera names sit inside each other (`back`, `backL`; `cam1`, `cam12`), and a
 * video is named after its camera plus more (`backL-10072022145413-0000.mp4`).
 * So "the camera's name is somewhere in the video's" is no answer on its own:
 * `back` is inside `backL-…` too. A matcher that took the first camera whose
 * name it found gave camera `back` the `backL` video, and an 8-camera cage
 * (back, backL, mid, midL, side, sideL, top, topL) loaded 4 views.
 *
 * The order, everywhere a name is matched to a camera (`cameraNameScore`):
 *  1. the same name (case is ignored throughout);
 *  2. one name inside the other as a whole token, with no letter or digit
 *     touching it on either side (`back` in `back-0001`, not in `backL-0001`);
 *  3. touching a letter or digit on one side only (`back` in `backL-0001`);
 *  4. inside a word;
 * then the LONGER name found inside the other, then the camera's name inside
 * the text before the text inside the camera's name. When several names
 * compete (`assignCameraNames`), each camera goes to one name and each name to
 * one camera, strongest pair first, so the answer does not depend on which
 * name or camera happens to be listed first; and a name goes only to a camera
 * it names most strongly, never to a weaker one because its own was taken.
 */

var TIER_EXACT = 4;
var TIER_TOKEN = 3;
var TIER_EDGE = 2;
var TIER_INSIDE = 1;

/** A letter or a digit, in any script: what a name cannot be cut through. */
var WORD_CHAR = /[\p{L}\p{N}]/u;

function lower(s) {
    return s == null ? '' : String(s).toLowerCase();
}

function isWordChar(ch) {
    return !!ch && WORD_CHAR.test(ch);
}

/**
 * How `inner` sits inside `outer` (both already lower-cased), at its best
 * occurrence: 3 = a whole token (nothing it could be part of touches it),
 * 2 = a letter or digit touches one side, 1 = both sides, 0 = not inside.
 * A side of `inner` that is itself a separator (`cam_`) cannot be cut.
 *
 * @param {string} outer
 * @param {string} inner
 * @returns {number}
 */
export function containmentTier(outer, inner) {
    if (!inner || !outer || inner.length > outer.length) return 0;
    var startsWord = isWordChar(inner.charAt(0));
    var endsWord = isWordChar(inner.charAt(inner.length - 1));
    var best = 0;
    for (var at = outer.indexOf(inner); at >= 0 && best < TIER_TOKEN; at = outer.indexOf(inner, at + 1)) {
        var end = at + inner.length;
        var cutLeft = startsWord && at > 0 && isWordChar(outer.charAt(at - 1));
        var cutRight = endsWord && end < outer.length && isWordChar(outer.charAt(end));
        var tier = TIER_TOKEN - (cutLeft ? 1 : 0) - (cutRight ? 1 : 0);
        if (tier > best) best = tier;
    }
    return best;
}

function packScore(tier, length, forward) {
    return tier * 0x200000 + Math.min(length, 0xFFFFF) * 2 + (forward ? 1 : 0);
}

/**
 * How strongly `text` names camera `cameraName`; 0 when it does not. Only the
 * order of two scores means anything: tier, then the length of the name found
 * inside the other, then the camera's name inside the text before the reverse.
 *
 * @param {string} text - a video's stem, an instance key, a manifest name...
 * @param {string} cameraName
 * @param {object} [opts]
 * @param {boolean} [opts.reverse=true] - also the text inside the camera's name
 *   (`top` for camera `Camera1_top`). Off for a video's stem, which names its
 *   camera and more.
 * @returns {number}
 */
export function cameraNameScore(text, cameraName, opts) {
    var t = lower(text);
    var c = lower(cameraName);
    if (!t || !c) return 0;
    if (t === c) return packScore(TIER_EXACT, c.length, true);
    var forward = containmentTier(t, c);
    if (forward) return packScore(forward, c.length, true);
    if (opts && opts.reverse === false) return 0;
    var reverse = containmentTier(c, t);
    return reverse ? packScore(reverse, t.length, false) : 0;
}

/** True when `score` (from `cameraNameScore`) is an exact name. */
export function isExactNameScore(score) {
    return score >= TIER_EXACT * 0x200000;
}

/**
 * The camera `text` names most strongly, or null. Ties go to the camera listed
 * first. One text alone; when several compete for the cameras, use
 * `assignCameraNames`.
 *
 * @param {string} text
 * @param {string[]} cameraNames
 * @param {object} [opts] - as `cameraNameScore`
 * @returns {string|null}
 */
export function bestCameraName(text, cameraNames, opts) {
    var best = null;
    var bestScore = 0;
    var cams = cameraNames || [];
    for (var ci = 0; ci < cams.length; ci++) {
        var s = cameraNameScore(text, cams[ci], opts);
        if (s > bestScore) { bestScore = s; best = cams[ci]; }
    }
    return best;
}

/**
 * Take `pairs` strongest first, skipping a pair whose item or camera is
 * already taken: one camera per item and one item per camera.
 *
 * With `sameStrength`, an item goes only to a camera it names most strongly
 * (a pair as strong as the item's strongest): when its own camera took a
 * better item, it is left out rather than given to a camera it names less
 * well. `backL-take2.mp4` never becomes camera back's because backL took
 * `backL-take1.mp4`.
 *
 * @param {Array<{item:number, cam:number}>} pairs - sorted in place by `compare`
 * @param {(a, b) => number} compare - strongest first
 * @param {(a, b) => boolean} [sameStrength] - true when two pairs of one item
 *   are equally strong
 * @param {Iterable<number>} [takenCams] - cameras already held: still a
 *   name's strongest camera, never given
 * @returns {Map<number, number>} item index -> camera index
 */
export function takeStrongestPairs(pairs, compare, sameStrength, takenCams) {
    pairs.sort(compare);
    var strongest = new Map();
    var camOfItem = new Map();
    var camTaken = new Set(takenCams || []);
    for (var pi = 0; pi < pairs.length; pi++) {
        var p = pairs[pi];
        var top = strongest.get(p.item);
        if (!top) strongest.set(p.item, p);
        else if (sameStrength && !sameStrength(p, top)) continue;
        if (camOfItem.has(p.item) || camTaken.has(p.cam)) continue;
        camOfItem.set(p.item, p.cam);
        camTaken.add(p.cam);
    }
    return camOfItem;
}

/**
 * One camera for each text and one text for each camera: every (text, camera)
 * pair that matches (`cameraNameScore`) is taken strongest first, then in the
 * order the texts and the cameras were given. So `backL-1` and `back-1` find
 * `backL` and `back` in either order, and a camera never gets two texts. A
 * text goes only to a camera it names most strongly (`takeStrongestPairs`):
 * `backL-2` is left out, not given to `back`, when `backL-1` took `backL`, or
 * when `backL` is in `opts.taken` (held already, e.g. by a video loaded before).
 *
 * @param {string[]} texts
 * @param {string[]} cameraNames - every camera, held or not
 * @param {object} [opts] - as `cameraNameScore`, and:
 * @param {string[]|Set<string>} [opts.taken] - cameras already held, never given
 * @returns {Array<string|null>} the camera name for each text (null: none)
 */
export function assignCameraNames(texts, cameraNames, opts) {
    var list = texts || [];
    var cams = cameraNames || [];
    var taken = opts && opts.taken ? new Set(opts.taken) : null;
    var takenIdx = [];
    var pairs = [];
    for (var ci = 0; ci < cams.length; ci++) {
        if (taken && taken.has(cams[ci])) takenIdx.push(ci);
    }
    for (var ti = 0; ti < list.length; ti++) {
        for (var cj = 0; cj < cams.length; cj++) {
            var s = cameraNameScore(list[ti], cams[cj], opts);
            if (s > 0) pairs.push({ item: ti, cam: cj, score: s });
        }
    }
    var camOf = takeStrongestPairs(pairs, function (a, b) {
        return (b.score - a.score) || (a.item - b.item) || (a.cam - b.cam);
    }, function (a, b) { return a.score === b.score; }, takenIdx);
    var out = new Array(list.length);
    for (var oi = 0; oi < list.length; oi++) {
        out[oi] = camOf.has(oi) ? cams[camOf.get(oi)] : null;
    }
    return out;
}
