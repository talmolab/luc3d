/**
 * kept-suggestions.js — a `.slp`'s suggestions (`suggestions_json`, SLEAP's frames to
 * label next) through a save.
 *
 * LUC3D has no screen for them, so all a save has to do is leave them alone: each on
 * its own video and frame, in the file's order, its group as the file holds it.
 *
 * The trap is the video. The vendored `writeSuggestions` finds a suggestion's video in
 * the header by object and writes -1 for one the header lacks, which Python reads as
 * the LAST video in the list: the wrong video, with no error. The header holds fresh
 * objects (a session's cameras, always, and the videos of kept poses), so a suggestion
 * is never handed along as read. It goes through `suggestionsForSave`, which sends it
 * to the header's video:
 *  - on a camera's video: that camera's entry, whatever it is called now (an attached
 *    video renames it), and on a camera with no poses too;
 *  - on a video with kept poses (a video no session names, a session the loader did
 *    not open): their entry (outside-frames.js);
 *  - on anything else: its own place in the header, after those. A camera that is
 *    gone leaves its suggestions on the video the file named.
 *
 * Where they come from:
 *  - An eager load keeps a list on the session (`keepSuggestions`,
 *    `session.keptSuggestions`). A suggestion on a video the opened sessions do not
 *    read is held by the first of them, as kept poses are.
 *  - A lazy session reads them from its reader's `Labels` at save
 *    (`lazySuggestionRows`), so a lazy session on the eager writer's path keeps them too.
 *
 * Nothing here is written to `metadata.lucid`, and a file with no suggestions saves
 * byte-identically (`tests/e2e/save-golden-digest.mjs`).
 */

import { keptVideoOf, headerVideoOfKept } from './outside-frames.js?v=063dba6864fd';

// Rows of one file sit on the sessions that read their videos. This puts them back in
// the file's order at save, and rows of a file added later after them.
var nextRowOrder = 0;
// A lazy session's rows are made at save, in its reader's order: they go first, in
// session order (`Array.sort` keeps equal keys in order).
var LAZY_ROW_ORDER = -1;

/**
 * Eager load: put `slpData.suggestions` on the sessions opened from it.
 *
 * @param {Object} slpData - `parseSlpViaSleapIO` / `parseSlpH5` result
 * @param {Array<{session: Session, cameraByVideo: Object<string, string>}>} opened - the
 *   sessions this load opened from the file, each with its cameras' video indices (as
 *   `videoIdxToCameraName`). The first holds a suggestion on a video none of them reads.
 */
export function keepSuggestions(slpData, opened) {
    var suggestions = slpData.suggestions || [];
    if (suggestions.length === 0 || opened.length === 0) return;
    var keptVideos = new Map();   // video index -> its kept record, one per video of this file
    for (var i = 0; i < suggestions.length; i++) {
        var sug = suggestions[i];
        var holder = opened[0].session, camera = null;
        for (var o = 0; o < opened.length; o++) {
            var name = opened[o].cameraByVideo[sug.videoIdx];
            if (name !== undefined) { holder = opened[o].session; camera = name; break; }
        }
        var video = keptVideos.get(sug.videoIdx);
        if (!video) {
            video = keptVideoOf(slpData, sug.videoIdx);
            keptVideos.set(sug.videoIdx, video);
        }
        if (!holder.keptSuggestions) holder.keptSuggestions = [];
        holder.keptSuggestions.push({ camera: camera, video: video, frameIdx: sug.frameIdx, group: sug.group, order: nextRowOrder++ });
    }
}

/** A video moved to another session takes its suggestions along. */
export function moveKeptSuggestions(fromSession, toSession, cameraName) {
    var rows = fromSession.keptSuggestions;
    if (!rows) return;
    var moved = rows.filter(function (r) { return r.camera === cameraName; });
    if (moved.length === 0) return;
    fromSession.keptSuggestions = rows.filter(function (r) { return r.camera !== cameraName; });
    toSession.keptSuggestions = (toSession.keptSuggestions || []).concat(moved);
}

/**
 * A lazy session's suggestions, from its reader's `Labels`, each with the camera whose
 * video it is on. The rule for a camera's video is the one `SioLazyLoader` reads the
 * camera by: the session's camera map on a project file; on a camera's own file, the
 * first video it lists with frames.
 */
function lazySuggestionRows(session) {
    var loader = session.lazyLoader;
    // The worker-backed loader (a SLEAP analysis .h5) has none to keep.
    if (!loader.labelsByCam) return [];
    var rows = [];
    function addRows(labels, cameraOfVideo) {
        var suggestions = (labels && labels.suggestions) || [];
        for (var i = 0; i < suggestions.length; i++) {
            var sug = suggestions[i];
            var camera = cameraOfVideo.get(sug.video);
            var id = labels.videos.indexOf(sug.video);
            rows.push({
                camera: camera === undefined ? null : camera,
                video: { id: id, record: sug.video, typed: sug.video },
                frameIdx: sug.frameIdx,
                group: sug.metadata ? sug.metadata.group : null,
                order: LAZY_ROW_ORDER,
            });
        }
    }
    if (loader._sharedStore) {
        var shared = loader._projectLabels || Array.from(loader.labelsByCam.values())[0];
        var sharedCameras = new Map();
        session.cameras.forEach(function (c) {
            var own = shared && loader.videoIdByCam ? (shared.videos || [])[loader.videoIdByCam.get(c.name)] : null;
            if (own) sharedCameras.set(own, c.name);
        });
        addRows(shared, sharedCameras);
        return rows;
    }
    session.cameras.forEach(function (c) {
        var labels = loader.labelsByCam.get(c.name);
        if (!labels || !labels._lazyDataStore) return;
        var ownVideoId = loader._ownVideoByCam ? loader._ownVideoByCam.get(c.name) : undefined;
        var own = (labels.videos || [])[ownVideoId !== undefined ? labels._lazyDataStore.videoIndexFor(ownVideoId) : 0];
        addRows(labels, new Map(own ? [[own, c.name]] : []));
    });
    return rows;
}

/**
 * A lazy session's rows, read from its reader once and kept on the session from then on
 * (`_lazySuggestionsKept`), so the Suggestions panel can edit them and a save does not
 * read them a second time.
 */
function takeLazySuggestions(session) {
    if (!session.lazyLoader || session._lazySuggestionsKept) return;
    session.keptSuggestions = lazySuggestionRows(session).concat(session.keptSuggestions || []);
    session._lazySuggestionsKept = true;
}

/**
 * The Suggestions panel's list (`ui/suggestions-panel.js`): the session's rows on its
 * own cameras, the very row objects (`{camera, frameIdx, group, ...}`), in their order.
 * The same array until the rows or the session's cameras change, so the panel's cache
 * can key on it. Rows on other videos are kept by the rules above, not shown.
 *
 * @param {Session} session
 * @returns {Array<{camera: string, frameIdx: number, group: *}>}
 */
export function panelSuggestions(session) {
    if (!session) return [];
    takeLazySuggestions(session);
    var rows = session.keptSuggestions || [];
    var names = session.cameras.map(function (c) { return c.name; });
    var key = names.join('\u0000');
    var memo = session._panelSuggestions;
    if (memo && memo.rows === rows && memo.length === rows.length && memo.key === key) return memo.list;
    var nameSet = new Set(names);
    var list = rows.filter(function (r) { return r.camera !== null && nameSet.has(r.camera); });
    session._panelSuggestions = { rows: rows, length: rows.length, key: key, list: list };
    return list;
}

/**
 * The Suggestions panel's edit: `list` becomes the session's rows on its own cameras, in
 * that order, after the rows on other videos. A row the panel kept keeps what the file
 * said about its video; a new entry `{camera, frameIdx, group}` goes on its camera's.
 *
 * @param {Session} session
 * @param {Array<{camera: string, frameIdx: number, group: *}>} list
 */
export function setPanelSuggestions(session, list) {
    if (!session) return;
    takeLazySuggestions(session);
    var names = new Set(session.cameras.map(function (c) { return c.name; }));
    var others = (session.keptSuggestions || []).filter(function (r) { return !(r.camera !== null && names.has(r.camera)); });
    var mine = (list || []).filter(function (e) { return e && names.has(e.camera); }).map(function (e) {
        var row = 'order' in e ? e : { camera: e.camera, video: null, frameIdx: e.frameIdx, group: e.group != null ? e.group : 0 };
        row.order = nextRowOrder++;   // the panel's order, from this edit on
        return row;
    });
    session.keptSuggestions = others.concat(mine);
}

/**
 * A session's suggestions for a save, in two steps, because the writers need the first
 * before the camera videos of the second exist. Called now, it gives each video only a
 * suggestion names its place.
 *
 * @param {Session} session
 * @param {{videos: Object[], placedVideos: Map<Object, Object>}} listed
 *   what the header holds so far, added to here: its `SIO.Video`s, and the read's
 *   record of a video -> its entry (`outsideFramesForSave`)
 * @returns {function(Object[]): Array} given the header's video per `session.cameras`
 *   entry, the session's suggestions, for `suggestionsInFileOrder`
 */
export function suggestionsForSave(session, listed) {
    var SIO = window.SleapIO;
    var rows = (session.lazyLoader && !session._lazySuggestionsKept ? lazySuggestionRows(session) : [])
        .concat(session.keptSuggestions || []);
    var cameraNames = new Set(session.cameras.map(function (c) { return c.name; }));
    // One the Suggestions panel added has no video of the file, only its camera: if that
    // camera has left the session, there is nothing to put it on.
    rows = rows.filter(function (row) { return row.video || (row.camera !== null && cameraNames.has(row.camera)); });
    rows.forEach(function (row) {
        if (row.camera !== null && cameraNames.has(row.camera)) return;
        if (listed.placedVideos.has(row.video.record)) return;
        var video = headerVideoOfKept(SIO, row.video);
        listed.placedVideos.set(row.video.record, video);
        // Two embedded records can share one source video, and a closed session's
        // video can already be in the header.
        if (listed.videos.indexOf(video) < 0) listed.videos.push(video);
    });
    return function (cameraVideos) {
        var videoOfCamera = new Map();
        session.cameras.forEach(function (c, i) {
            if (!videoOfCamera.has(c.name)) videoOfCamera.set(c.name, cameraVideos[i]);
        });
        return rows.map(function (row) {
            return {
                order: row.order,
                frame: new SIO.SuggestionFrame({
                    video: (row.camera !== null && videoOfCamera.get(row.camera)) || listed.placedVideos.get(row.video.record),
                    frameIdx: row.frameIdx,
                    // As the file holds it (the reader's `.group` is a string). A file with
                    // none reads as 0 in Python; left out, the writer would write "default".
                    group: row.group != null ? row.group : 0,
                }),
            };
        });
    };
}

/**
 * `suggestionsForSave`'s results as `SIO.SuggestionFrame`s, in the order their files held
 * them, for the `Labels` or the writer's header.
 */
export function suggestionsInFileOrder(entries) {
    return entries.slice().sort(function (a, b) { return a.order - b.order; }).map(function (e) { return e.frame; });
}
