// import-export/visibility-metadata.js — the `metadata.lucid` <-> Session
// mapping for the Visibility panel's SESSION-SCOPED settings, and for the other
// per-session state that belongs in the project file: the ID Switches tab's
// review checklist (`idSwitchReview`, ui/id-switch-review.js), the number of
// animals tracking uses (`numAnimals`, `Session.numAnimals`, the toolbar's
// Animals field), how often tracks were changed by hand (`handTracks`) and the data file each camera was loaded from when the user
// chose it (`dataFileChoices`, `Session.dataFileChoices`, #413).
//
// ## What this covers, and what it deliberately does not
//
// The Visibility panel holds two kinds of state:
//
//   * Session-scoped — per-camera video brightness / contrast / rotation, and
//     the timeline's hidden camera / track / identity sets. These describe THIS
//     project's videos and entities, so they belong in the project file. That
//     is everything this module handles.
//
//   * Global appearance preferences — the User / Predictions / Reprojections /
//     Display Legend / 3D Viewer sliders, styles and toggles. Those are
//     browser-local display taste, are shared across every session, and stay in
//     `localStorage.visibilitySettings` (see `ui/ui-wiring.js`). They are NOT
//     written here on purpose: baking them into the `.slp` would make opening a
//     colleague's project silently reassign your node sizes and 3D widgets.
//
// ## Contract
//
// One module owns the key list so a writer and a reader cannot drift — adding a
// setting means touching `writeVisibilityMetadata` / `readVisibilityMetadata`
// here and nothing else. Every call site — four writers, four readers — passes
// the `metadata.lucid` dict straight through.
//
// Three invariants the callers depend on:
//
//   1. **Defaults are never written.** Every helper returns `null` (or omits the
//      key) when the setting is at its default, and this module only assigns
//      truthy payloads. A project nobody adjusted therefore produces byte-
//      identical output to one saved before these settings existed, which is
//      what `tests/e2e/save-golden-digest.mjs` pins.
//   2. **Only `lucid` is touched.** `writeVisibilityMetadata` mutates the object
//      it is handed and reads nothing else off the session's metadata, so it
//      cannot disturb `sessionName` / `tracks` / `frameIdentityMap` /
//      `identities` / `skeleton` / `identityId` or any future sibling.
//   3. **Reads tolerate absence and garbage.** Every key is optional; a `.slp`
//      written before this existed, or by SLEAP / another tool, simply has none
//      of them and loads unchanged. Nothing here throws on a malformed payload.
//
// Purely additive to the file format: these are optional keys inside LUCID's own
// `metadata.lucid` dict, which sleap-io and sleap-io.js round-trip as opaque
// JSON, so files stay readable by the SLEAP GUI.

import {
    serializeVideoContrast, ingestVideoContrast,
    serializeVideoBrightness, ingestVideoBrightness,
    serializeVideoRotation, ingestVideoRotation,
} from '../ui/video-filters.js?v=b753c2805d1c';
import { serializeHiddenSets, ingestHiddenSets } from '../ui/timeline-visibility.js?v=b753c2805d1c';
import { serializeIdSwitchReview, ingestIdSwitchReview } from '../ui/id-switch-review.js?v=b753c2805d1c';
import { ingestModelChoice } from '../pose/image-model-manifest.js?v=b753c2805d1c';

/**
 * Every `metadata.lucid` key this module may write. Exported so tests (and the
 * `save-slim-metadata` / golden-digest guards) can assert that a default project
 * carries none of them, without duplicating the list.
 *
 * @type {string[]}
 */
export const VISIBILITY_METADATA_KEYS = [
    'videoBrightness',
    'videoContrast',
    'videoRotation',
    'hiddenCameras',
    'hiddenTracks',
    'hiddenIdentities',
    'idSwitchReview',
    'numAnimals',
    'tailMarkedIdentity',
    'identityMarks',
    'imageModel',
    'dataFileChoices',
    'handTracks',
];

// `Session.numAnimals` <-> `metadata.lucid.numAnimals`: a positive integer, or
// "auto" for an explicit auto-detect. A session nobody has asked (`null`, the
// default) writes nothing — so it is asked again on the next Track Frame /
// Track All, exactly as before the count was saved — and anything else read
// back is treated the same way. Kept here rather than in pose/tracker.js,
// which this module cannot import: tracker.js pulls in the whole UI, and this
// module is bridged into tests/test-runner.html, which must not load the app.
function serializeNumAnimals(session) {
    var n = session.numAnimals;
    if (n === 'auto') return n;
    return (Number.isInteger(n) && n >= 1) ? n : null;
}

function ingestNumAnimals(session, raw) {
    session.numAnimals = (raw === 'auto' || (Number.isInteger(raw) && raw >= 1)) ? raw : null;
}

// `Session.identityMarks` <-> `metadata.lucid.identityMarks`: cue id -> identity
// name -> class (a number or a short string). Anything else, and an empty map,
// reads and writes as null.
function serializeIdentityMarks(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    var out = null;
    Object.keys(raw).forEach(function (cue) {
        var m = raw[cue];
        if (!m || typeof m !== 'object' || Array.isArray(m)) return;
        var clean = {};
        Object.keys(m).forEach(function (name) {
            var v = m[name];
            if ((typeof v === 'number' && isFinite(v)) || (typeof v === 'string' && v)) clean[name] = v;
        });
        if (Object.keys(clean).length) { out = out || {}; out[cue] = clean; }
    });
    return out;
}

// `Session.dataFileChoices` <-> `metadata.lucid.dataFileChoices`: for each
// camera whose data file the USER decided in the per-camera folder loader's
// chooser (now or in an earlier load, `loading/data-file-resolve.js`), the
// file it loaded as `"<camera dir>/<file name>"`, or null for "None". Cameras
// the loader settled on its own are not listed, and a session with no such
// camera writes nothing. Record only — no loader acts on it yet.
function serializeDataFileChoices(session) {
    var c = session.dataFileChoices;
    if (!c || typeof c !== 'object') return null;
    var out = {};
    var n = 0;
    Object.keys(c).sort().forEach(function (cam) {
        var v = c[cam];
        if (v === null || typeof v === 'string') { out[cam] = v; n++; }
    });
    return n ? out : null;
}

function ingestDataFileChoices(session, raw) {
    var out = null;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (var cam in raw) {
            if (!Object.prototype.hasOwnProperty.call(raw, cam)) continue;
            var v = raw[cam];
            if (v === null || typeof v === 'string') { (out = out || {})[cam] = v; }
        }
    }
    session.dataFileChoices = out;
}

/**
 * Write a session's Visibility-panel state into a `metadata.lucid` dict.
 *
 * Mutates `lucid` in place and returns it. Keys at their default are omitted
 * entirely rather than written as an empty object/array — see invariant 1.
 *
 * @param {Object} lucid - the `metadata.lucid` dict to extend
 * @param {Object} session - a `pose/pose-data.js` Session
 * @returns {Object} the same `lucid` object
 */
export function writeVisibilityMetadata(lucid, session) {
    if (!lucid || !session) return lucid;

    var brightness = serializeVideoBrightness(session);
    if (brightness) lucid.videoBrightness = brightness;

    var contrast = serializeVideoContrast(session);
    if (contrast) lucid.videoContrast = contrast;

    var rotation = serializeVideoRotation(session);
    if (rotation) lucid.videoRotation = rotation;

    // `hidden` is a fragment carrying only the non-empty sets, so an all-visible
    // project contributes no keys at all.
    var hidden = serializeHiddenSets(session);
    if (hidden) {
        for (var k in hidden) {
            if (Object.prototype.hasOwnProperty.call(hidden, k)) lucid[k] = hidden[k];
        }
    }

    // The ID Switches checklist: absent unless a check left results on this session.
    var review = serializeIdSwitchReview(session);
    if (review) lucid.idSwitchReview = review;

    var numAnimals = serializeNumAnimals(session);
    if (numAnimals != null) lucid.numAnimals = numAnimals;

    // Which identity has the tail marks: absent while the tail-mark pass is off.
    if (typeof session.tailMarkedIdentity === 'string' && session.tailMarkedIdentity) {
        lucid.tailMarkedIdentity = session.tailMarkedIdentity;
    }

    // What each identity should show, per identity cue: absent unless set.
    var marks = serializeIdentityMarks(session.identityMarks);
    if (marks) lucid.identityMarks = marks;
    // The image check's model (ID Switches tab ▸ Image model): absent while it is the built-in one.
    var model = ingestModelChoice(session.imageModel);
    if (model) lucid.imageModel = model;
    var dataFiles = serializeDataFileChoices(session);
    if (dataFiles) lucid.dataFileChoices = dataFiles;
    // Tracks a person changed on one camera (`Session.noteHandTrackChange`): absent when there are none.
    if (session.handTrackChanges > 0) lucid.handTracks = session.handTrackChanges;

    return lucid;
}

/**
 * Read a `metadata.lucid` dict's Visibility-panel state back onto a session.
 *
 * Safe to call with `null`/`undefined`/garbage — every key is optional.
 *
 * @param {Object} session - a `pose/pose-data.js` Session
 * @param {*} lucid - the `metadata.lucid` dict from disk (may be absent)
 * @returns {Object} session
 */
export function readVisibilityMetadata(session, lucid) {
    if (!session) return session;
    var src = (lucid && typeof lucid === 'object') ? lucid : {};
    ingestVideoBrightness(session, src.videoBrightness);
    ingestVideoContrast(session, src.videoContrast);
    ingestVideoRotation(session, src.videoRotation);
    ingestHiddenSets(session, src);
    ingestIdSwitchReview(session, src.idSwitchReview);
    ingestNumAnimals(session, src.numAnimals);
    session.tailMarkedIdentity = (typeof src.tailMarkedIdentity === 'string' && src.tailMarkedIdentity) ? src.tailMarkedIdentity : null;
    session.identityMarks = serializeIdentityMarks(src.identityMarks);
    session.imageModel = ingestModelChoice(src.imageModel);
    ingestDataFileChoices(session, src.dataFileChoices);
    session.handTrackChanges = (Number.isInteger(src.handTracks) && src.handTracks >= 1) ? src.handTracks : 0;
    return session;
}
