/**
 * slp-import-worker.js - Web Worker for parsing SLP HDF5 files
 *
 * Runs h5wasm in a worker thread so the main thread stays responsive.
 * Uses WORKERFS to mount File objects directly (no memory duplication).
 *
 * Messages IN:
 *   { type: 'parse', file: File }              — Full eager parse (existing)
 *   { type: 'parse', file: File, formatOnly: true } — Only refuse a file too new to read
 *   { type: 'open', file: File }               — Lazy mode: open H5, read metadata only
 *   { type: 'getFrame', frameIdx, requestId }  — Lazy mode: read single frame
 *   { type: 'getFrames', startIdx, endIdx, requestId } — Lazy mode: read frame range
 *   { type: 'close' }                          — Lazy mode: close file, free resources
 *   { type: 'readProvenance', files: File[] }  — Each file's `provenance` dict only
 *   { type: 'analysisToSlp', file: File }      — A SLEAP analysis .h5 rewritten as .slp bytes
 *
 * Messages OUT:
 *   { type: 'progress', message: string }
 *   { type: 'result', data: { skeleton, tracks, frames, videos, embeddedVideos, sessions, suggestions, provenance } }
 *   { type: 'metadata', data: { skeleton, trackNames, nodeNames, nFrames, nTracks, nNodes, videos } }
 *   { type: 'frameData', frameIdx, requestId, instances }
 *   { type: 'framesData', startIdx, endIdx, requestId, frames }
 *   { type: 'provenance', provenances: Array<Object|null> }  — parallel to `files`
 *   { type: 'slpBytes', bytes: ArrayBuffer, name: string }   — answer to `analysisToSlp`
 *   { type: 'error', message: string, name?: string }
 */

import * as h5wasm from '../lib/h5wasm/hdf5_hl.js?v=9ebcf3f92dbb';   // local vendored 0.10.3 ESM
import { checkSlpFormatAttrs, isNewerSlpFormatError } from './slp-format-check.js?v=9ebcf3f92dbb';
import { guardH5Status } from './h5-status-guard.js?v=9ebcf3f92dbb';

var h5wasmReady = false;
var FS = null;
// `{ type: 'parse', slowCompound: true }` forces h5wasm's Dataset.value for the
// compound tables instead of `readCompoundColumnsFast` — the equivalence test's
// reference path (tests/e2e/slp-import-fast-compound.mjs), and a kill switch.
var slowCompound = false;
// `{ type: 'parse', columnar: true }` returns the pose data as flat transferable
// typed arrays (`result.data.columnar`) instead of the nested `frames` objects —
// see `buildColumnarFrames`. Opt-in per call; every other caller keeps `frames`.
var wantColumnar = false;
// `{ type: 'parse', formatOnly: true }` stops after the format check and posts an
// empty result, for a loader that must know before it changes anything
// (`checkSlpFileFormat` in import-export/file-io.js).
var formatOnly = false;
// `{ type: 'parse', poseDetail: true }` also gives each pose on the file's first
// skeleton what a save writes back besides the pose, for a caller keeping them aside
// (import-export/outside-frames.js). The poses on its other skeletons always have it.
var wantPoseDetail = false;
var pendingMessages = [];

// --- Lazy H5 data service state ---
var lazyFile = null;       // h5wasm.File handle (kept open)
var lazyTracksDs = null;   // tracks dataset reference
var lazyTracksShape = null; // [n_tracks, 2, n_nodes, n_frames] or similar
var lazyNTracks = 0;
var lazyNNodes = 0;
var lazyNFrames = 0;
var lazyTransposed = false;
var lazyTrackOccupancy = null; // optional, full array (small: nFrames * nTracks bytes)
var lazyTracksVal = null;      // full decompressed tracks TypedArray (loaded once, fast indexing)
var failedRead = null;         // the first read of the file that failed (see the init below)

// Initialize h5wasm, then drain any queued messages
(async function () {
    try {
        await h5wasm.ready;
        FS = h5wasm.FS;
        // Every read of the file passes through here. The reads below are each
        // try/caught, to treat something the file doesn't have as absent, and a
        // failed read lands in the same catches: without this, a file that goes
        // away part-way through parses to a result with whatever came after it
        // missing, for the next save to make permanent. After one, HDF5 is stopped
        // mid-call and nothing it returns can be trusted, so `throwIfFailedRead`
        // turns the whole parse into that error (the same rule as the `LUCID local
        // patch (failed read)` in lib/sleap-io's worker).
        var fsRead = FS.read;
        FS.read = function () {
            try {
                return fsRead.apply(this, arguments);
            } catch (e) {
                failedRead = failedRead || e;
                throw e;
            }
        };
        // The same for a read HDF5 says it gave up on (a damaged compressed chunk):
        // nothing else reports that, and the try/catches below would take the error
        // for a table the file doesn't have. HDF5 isn't stopped by this one, but the
        // parse would still be missing what it couldn't read.
        guardH5Status(h5wasm, function (e) { failedRead = failedRead || e; });
        h5wasmReady = true;
        progress('h5wasm initialized');

        // Process any messages that arrived during init
        while (pendingMessages.length > 0) {
            var msg = pendingMessages.shift();
            await handleMessage(msg);
        }
    } catch (err) {
        postMessage({ type: 'error', message: 'Failed to init h5wasm: ' + err.message });
    }
})();

async function handleMessage(data) {
    if (data.type === 'parse' && data.file) {
        slowCompound = !!data.slowCompound;
        wantColumnar = !!data.columnar;
        formatOnly = !!data.formatOnly;
        wantPoseDetail = !!data.poseDetail;
        await parseSlp(data.file);
    } else if (data.type === 'open' && data.file) {
        openH5Lazy(data.file);
    } else if (data.type === 'getFrame') {
        readFrameLazy(data.frameIdx, data.requestId);
    } else if (data.type === 'getFrames') {
        readFramesLazy(data.startIdx, data.endIdx, data.requestId);
    } else if (data.type === 'close') {
        closeLazy();
    } else if (data.type === 'readProvenance' && data.files) {
        readProvenances(data.files);
    } else if (data.type === 'analysisToSlp' && data.file) {
        analysisToSlp(data.file);
    }
}

/** A fixed-length string attribute, as sleap-io.js writes them (`setStringAttr`). */
function setStringAttr(target, name, value) {
    var n = new TextEncoder().encode(value).length;
    target.create_attribute(name, value, null, 'S' + Math.max(1, n));
}

/**
 * Rewrite a SLEAP analysis `.h5` as an `.slp`, in memory, and post its bytes
 * (#414). A per-camera folder that goes lazy reads every camera through ONE
 * reader; when its cameras mix `.slp` and analysis `.h5`, that reader is
 * `SioLazyLoader`, which reads `.slp` only — so each `.h5` is handed to it in
 * this form. Same poses as `parseAnalysisH5` builds: one predicted instance per
 * (frame, track) with at least one finite node, skipped where
 * `track_occupancy` says the track is absent; the instance score from
 * `instance_scores`, `tracking_score` from `tracking_scores`. Per-node scores
 * are NOT carried, the same as every other analysis-`.h5` path (luc3d #322,
 * see the NOTE in `parseAnalysisH5`): each node's score column is NaN, so the
 * node tooltip shows no score and a writer falls back to the instance score.
 *
 * The tables use LUC3D's own layout (2-D matrices + `field_names`, the
 * `instances` table as float64 — sleap-io.js#231), built in typed arrays, so
 * no per-instance object is ever made, and the file lives in this worker's
 * memory filesystem only until its bytes are posted.
 */
function analysisToSlp(file) {
    var src = null, out = null;
    var outPath = '/convert/' + String(file.name).replace(/[^A-Za-z0-9._-]/g, '_') + '.slp';
    try {
        try { FS.mkdir('/work'); } catch (e) { /* exists */ }
        try { FS.unmount('/work'); } catch (e) { /* not mounted */ }
        FS.mount(FS.filesystems.WORKERFS, { files: [file] }, '/work');
        src = new h5wasm.File('/work/' + file.name, 'r');
        var keys = [];
        try { keys = src.keys() || []; } catch (e) { keys = []; }
        if (keys.indexOf('tracks') < 0) throw new Error('Not a SLEAP analysis .h5 (no tracks dataset): ' + file.name);

        var strings = function (name) {
            var ds = keys.indexOf(name) >= 0 ? src.get(name) : null;
            if (!ds) return [];
            var v = ds.value;
            if (typeof v === 'string') return [v];
            var outS = [];
            for (var i = 0; i < v.length; i++) outS.push(String(v[i]));
            return outS;
        };
        var nodeNames = strings('node_names');
        var nNodes = nodeNames.length;
        var trackNames = strings('track_names');

        var edges = [];
        if (keys.indexOf('edge_inds') >= 0) {
            var eiDs = src.get('edge_inds');
            var ei = eiDs.value, es = eiDs.shape;
            if (es && es.length === 2) {
                if (es[0] === 2 && es[1] !== 2) {
                    for (var e1 = 0; e1 < es[1]; e1++) edges.push([Number(ei[e1]), Number(ei[es[1] + e1])]);
                } else {
                    for (var e2 = 0; e2 < es[0]; e2++) edges.push([Number(ei[e2 * 2]), Number(ei[e2 * 2 + 1])]);
                }
            }
        }

        var tracksDs = src.get('tracks');
        var tv = tracksDs.value, ts = tracksDs.shape;
        if (!ts || ts.length !== 4) throw new Error('Unexpected tracks shape in ' + file.name);
        var transposed, nTracks, nFrames;
        if (ts[2] === 2 && ts[1] === nNodes && !(ts[1] === 2 && ts[2] === nNodes)) {
            transposed = false; nTracks = ts[3]; nFrames = ts[0];        // [frames, nodes, 2, tracks]
        } else {
            transposed = true; nTracks = ts[0]; nFrames = ts[3];         // [tracks, 2, nodes, frames]
        }
        if (nNodes === 0) nNodes = transposed ? ts[2] : ts[1];
        while (nodeNames.length < nNodes) nodeNames.push('node_' + nodeNames.length);
        while (trackNames.length < nTracks) trackNames.push(nTracks === 1 ? 'track' : 'track_' + trackNames.length);
        var X = function (t, n, f, c) {
            return transposed
                ? tv[t * (2 * nNodes * nFrames) + c * (nNodes * nFrames) + n * nFrames + f]
                : tv[f * (nNodes * 2 * nTracks) + n * (2 * nTracks) + c * nTracks + t];
        };
        var occ = keys.indexOf('track_occupancy') >= 0 ? src.get('track_occupancy').value : null;   // [frames, tracks]
        var instScores = keys.indexOf('instance_scores') >= 0 ? src.get('instance_scores').value : null;   // [tracks, frames]
        var trkScores = keys.indexOf('tracking_scores') >= 0 ? src.get('tracking_scores').value : null;
        var videoPath = strings('video_path')[0] || String(file.name).replace(/\.analysis\.h5$/i, '').replace(/\.h5$/i, '');

        // Pass 1: count, so every table is one pre-sized typed array.
        var present = new Uint8Array(nFrames * nTracks);
        var nInst = 0, nFr = 0;
        for (var f = 0; f < nFrames; f++) {
            var any = false;
            for (var t = 0; t < nTracks; t++) {
                if (occ && occ.length >= nFrames * nTracks && !Number(occ[f * nTracks + t])) continue;
                for (var n = 0; n < nNodes; n++) {
                    var x0 = X(t, n, f, 0), y0 = X(t, n, f, 1);
                    if (x0 === x0 && y0 === y0) { present[f * nTracks + t] = 1; break; }
                }
                if (present[f * nTracks + t]) { nInst++; any = true; }
            }
            if (any) nFr++;
        }

        // Pass 2: fill.
        var frames = new Int32Array(nFr * 5);
        var insts = new Float64Array(nInst * 10);
        var pts = new Float32Array(nInst * nNodes * 5);
        var fr = 0, ii = 0, pp = 0;
        for (var f2 = 0; f2 < nFrames; f2++) {
            var start = ii;
            for (var t2 = 0; t2 < nTracks; t2++) {
                if (!present[f2 * nTracks + t2]) continue;
                var sc = instScores ? Number(instScores[t2 * nFrames + f2]) : 0;
                var tsc = trkScores ? Number(trkScores[t2 * nFrames + f2]) : 0;
                var o = ii * 10;
                insts[o] = ii; insts[o + 1] = 1; insts[o + 2] = fr; insts[o + 3] = 0; insts[o + 4] = t2;
                insts[o + 5] = -1; insts[o + 6] = sc === sc ? sc : 0;
                insts[o + 7] = pp; insts[o + 8] = pp + nNodes; insts[o + 9] = tsc === tsc ? tsc : 0;
                for (var n2 = 0; n2 < nNodes; n2++) {
                    var x = X(t2, n2, f2, 0), y = X(t2, n2, f2, 1);
                    var ok = x === x && y === y;
                    var q = (pp + n2) * 5;
                    pts[q] = ok ? x : NaN; pts[q + 1] = ok ? y : NaN;
                    pts[q + 2] = ok ? 1 : 0; pts[q + 3] = ok ? 1 : 0; pts[q + 4] = NaN;
                }
                pp += nNodes;
                ii++;
            }
            if (ii > start) {
                var fo = fr * 5;
                frames[fo] = fr; frames[fo + 1] = 0; frames[fo + 2] = f2; frames[fo + 3] = start; frames[fo + 4] = ii;
                fr++;
            }
        }
        tv = null; occ = null;
        // A read that failed part-way (file moved, cloud page lost) would leave a
        // shorter file here for a later save to keep: end in that error instead.
        throwIfFailedRead();
        try { src.close(); } catch (e) { /* closed */ }
        src = null;
        try { FS.unmount('/work'); } catch (e) { /* not mounted */ }

        var links = edges.map(function (ed, k) {
            return { edge_insert_idx: k, key: 0, source: ed[0], target: ed[1],
                     type: k === 0 ? { 'py/reduce': [{ 'py/type': 'sleap.skeleton.EdgeType' }, { 'py/tuple': [1] }] }
                                   : { 'py/id': 1 } };
        });
        var metadata = {
            version: '2.0.0',
            skeletons: [{ directed: true, graph: { name: 'skeleton', num_edges_inserted: edges.length },
                          links: links, multigraph: true,
                          nodes: nodeNames.map(function (_, k) { return { id: k }; }) }],
            nodes: nodeNames.map(function (nm) { return { name: nm }; }),
            videos: [], tracks: [], suggestions: [], negative_anchors: {},
            provenance: { converted_from: String(file.name) },
        };

        try { FS.mkdir('/convert'); } catch (e) { /* exists */ }
        out = new h5wasm.File(outPath, 'w');
        out.create_group('metadata');
        var mg = out.get('metadata');
        mg.create_attribute('format_id', 1.4);
        setStringAttr(mg, 'json', JSON.stringify(metadata));
        var table = function (name, data, cols, dtype, fields) {
            out.create_dataset({ name: name, data: data, shape: [data.length / cols, cols], dtype: dtype });
            setStringAttr(out.get(name), 'field_names', JSON.stringify(fields));
        };
        table('frames', frames, 5, '<i', ['frame_id', 'video', 'frame_idx', 'instance_id_start', 'instance_id_end']);
        table('instances', insts, 10, '<d', ['instance_id', 'instance_type', 'frame_id', 'skeleton', 'track',
            'from_predicted', 'score', 'point_id_start', 'point_id_end', 'tracking_score']);
        table('points', new Float32Array(0), 4, '<f', ['x', 'y', 'visible', 'complete']);
        table('pred_points', pts, 5, '<f', ['x', 'y', 'visible', 'complete', 'score']);
        out.create_dataset({ name: 'videos_json', data: [JSON.stringify({
            filename: videoPath,
            backend: { type: 'MediaVideo', shape: [nFrames, 0, 0, 1], filename: videoPath, grayscale: false, bgr: false },
        })] });
        out.create_dataset({ name: 'tracks_json', data: trackNames.map(function (tn) { return JSON.stringify([0, tn]); }) });
        out.flush();
        out.close();
        out = null;
        var bytes = FS.readFile(outPath);
        try { FS.unlink(outPath); } catch (e) { /* gone */ }
        // FS.readFile returns its own exact buffer: transfer it, no copy.
        var buf = (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
            ? bytes.buffer
            : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        postMessage({ type: 'slpBytes', bytes: buf, name: String(file.name) + '.slp' }, [buf]);
    } catch (err) {
        if (src) { try { src.close(); } catch (e) { /* closed */ } }
        if (out) { try { out.close(); } catch (e) { /* closed */ } }
        try { FS.unmount('/work'); } catch (e) { /* not mounted */ }
        try { FS.unlink(outPath); } catch (e) { /* none */ }
        postMessage({ type: 'error', message: (err && err.message) || String(err) });
    }
}

/**
 * Each file's `provenance` dict (from the `metadata` group's `json` attribute),
 * and nothing else: no table is read, so this costs a file open and one small
 * attribute however large the file is. The per-camera folder loader uses it to
 * tell which of a camera directory's `.slp` files LUC3D wrote last
 * (`chooseCameraSlp`). A file that cannot be opened, is not an SLP, or carries
 * no provenance gives `null` — never an error: the loader then falls back to
 * the version suffix for it, which is what it did before it asked.
 */
function readProvenances(files) {
    var out = [];
    for (var i = 0; i < files.length; i++) {
        var file = files[i];
        var f = null;
        var prov = null;
        try {
            try { FS.mkdir('/work'); } catch (e) { /* exists */ }
            try { FS.unmount('/work'); } catch (e) { /* not mounted */ }
            FS.mount(FS.filesystems.WORKERFS, { files: [file] }, '/work');
            f = new h5wasm.File('/work/' + file.name, 'r');
            var keys = null;
            try { keys = f.keys(); } catch (e) { keys = null; }
            if (keys && keys.indexOf('metadata') >= 0) {
                var attr = f.get('metadata').attrs['json'];
                if (attr) {
                    var str = typeof attr.value === 'string' ? attr.value : new TextDecoder().decode(attr.value);
                    var meta = JSON.parse(str);
                    if (meta && meta.provenance && typeof meta.provenance === 'object') prov = meta.provenance;
                }
            }
        } catch (e) {
            prov = null;
        } finally {
            if (f) { try { f.close(); } catch (e) { /* invalid id */ } }
            try { FS.unmount('/work'); } catch (e) { /* not mounted */ }
        }
        out.push(prov);
    }
    postMessage({ type: 'provenance', provenances: out });
}

onmessage = async function (e) {
    if (!h5wasmReady) {
        pendingMessages.push(e.data);
        return;
    }
    await handleMessage(e.data);
};

function progress(msg) {
    postMessage({ type: 'progress', message: msg });
}

function throwIfFailedRead() {
    if (failedRead) throw failedRead;
}

/** What to tell the user about a failed parse, as it stands or with where it came from. */
function parseErrorText(err) {
    var errMsg = (err.message || String(err));
    if (err.stack && !err.failedRead) errMsg += '\n' + err.stack.split('\n').slice(0, 5).join('\n');
    return errMsg;
}

async function parseSlp(file) {
    try {
        progress('Mounting file (' + (file.size / 1048576).toFixed(1) + ' MB)...');

        // Mount file via WORKERFS (zero-copy, worker-only)
        try { FS.mkdir('/work'); } catch (e) { /* exists */ }
        try { FS.unmount('/work'); } catch (e) { /* not mounted */ }
        FS.mount(FS.filesystems.WORKERFS, { files: [file] }, '/work');

        var h5path = '/work/' + file.name;
        var f = new h5wasm.File(h5path, 'r');

        // FAIL LOUDLY on a file HDF5 could not open. `new h5wasm.File` does NOT
        // throw for non-HDF5 bytes — it hands back a File wrapping an invalid
        // id (the tell is HDF5-DIAG "H5Fclose(): not a file ID" on the way out).
        // Every `f.get()` below is individually try/caught and returns null, so
        // parsing continued to the end and posted a perfectly ordinary RESULT
        // with 0 frames. A truncated or non-SLP file therefore reached the
        // session-folder loader as a successful parse of nothing, and that
        // camera's view came up empty with nothing said anywhere. An SLP always
        // has root keys (`metadata`, `videos_json`, `frames`, …), so an empty —
        // or unreadable — root is not a valid file to carry on with.
        var rootKeys = null;
        try { rootKeys = f.keys(); } catch (e) { rootKeys = null; }
        if (!rootKeys || rootKeys.length === 0) {
            try { f.close(); } catch (e) { /* invalid id — nothing to close */ }
            throw new Error('Not a readable HDF5/SLP file (no root datasets): ' + file.name);
        }

        progress('Reading metadata...');

        // FAIL LOUDLY on a file too new to read, before reading anything else: its
        // tables are not where this code looks, each `f.get()` below turns that
        // into null, and the result would be an ordinary one with 0 frames.
        var metadataAttrs = null;
        try { metadataAttrs = f.get('metadata').attrs; } catch (e) { /* none: see below */ }
        checkSlpFormatAttrs(metadataAttrs, file.name);
        if (formatOnly) {
            postMessage({ type: 'result', data: {} });
            return;
        }

        // --- Detect analysis H5 format ---
        // Analysis H5 files have a top-level 'tracks' dataset but no 'metadata' group.
        var hasTracksDs = false;
        var hasMetadata = false;
        try { hasTracksDs = !!f.get('tracks'); } catch (e) { }
        try { hasMetadata = !!f.get('metadata'); } catch (e) { }
        if (hasTracksDs && !hasMetadata) {
            progress('Detected SLEAP analysis H5 format');
            parseAnalysisH5(f, file.name);
            return;
        }

        // --- Metadata ---
        var metadataGroup = null;
        try { metadataGroup = f.get('metadata'); } catch (e) {
            progress('Warning: no metadata group: ' + e.message);
        }
        var jsonAttr = null;
        if (metadataGroup) {
            try { jsonAttr = metadataGroup.attrs['json']; } catch (e) {
                progress('Warning: no json attr: ' + e.message);
            }
        }
        var metadataJson = {};
        if (jsonAttr) {
            var jsonStr = typeof jsonAttr.value === 'string'
                ? jsonAttr.value
                : new TextDecoder().decode(jsonAttr.value);
            metadataJson = JSON.parse(jsonStr);
        }

        // --- Skeleton ---
        var nodes = [];
        var edges = [];
        var skelName = 'skeleton';

        // Get global node names first
        var globalNodes = [];
        if (metadataJson.nodes) {
            globalNodes = metadataJson.nodes.map(function (n) { return n.name || n; });
        }

        // A pose goes with the skeleton it is on. A duplicate (same nodes in the same
        // order, same edges and symmetries) shares its twin's entry: its points line up.
        var skelEntries = [];
        var entryOfSkeletonId = [];
        if (metadataJson.skeletons && metadataJson.skeletons.length > 0) {
            for (var ski = 0; ski < metadataJson.skeletons.length; ski++) {
                var skelRecord = readSkeletonRecord(metadataJson.skeletons[ski], globalNodes);
                var skelEntry = skelEntries.find(function (e) { return sameSkeleton(e, skelRecord); });
                if (!skelEntry) { skelEntry = skelRecord; skelEntries.push(skelEntry); }
                entryOfSkeletonId[ski] = skelEntry;
            }
            nodes = skelEntries[0].nodes;
            edges = skelEntries[0].edges;
            skelName = skelEntries[0].name;
        } else {
            nodes = globalNodes;
        }
        var manySkeletons = skelEntries.length > 1;

        progress('Skeleton: ' + nodes.length + ' nodes, ' + edges.length + ' edges');

        // --- Tracks ---
        // Format: each entry is JSON "[spawned_frame, \"track_name\"]"
        var tracks = [];
        try {
            var tracksDs = f.get('tracks_json');
            if (tracksDs && tracksDs.shape[0] > 0) {
                var tracksVal = tracksDs.value;
                for (var ti = 0; ti < tracksDs.shape[0]; ti++) {
                    var tv = tracksVal[ti];
                    if (typeof tv === 'string') {
                        try {
                            var parsed = JSON.parse(tv);
                            if (Array.isArray(parsed) && parsed.length >= 2) {
                                tracks.push(String(parsed[1]));
                            } else if (parsed && parsed.name) {
                                tracks.push(parsed.name);
                            } else {
                                tracks.push(String(parsed));
                            }
                        } catch (e2) { tracks.push(tv); }
                    } else {
                        tracks.push(String(tv));
                    }
                }
            }
        } catch (e) { /* no tracks */ }

        progress('Tracks: ' + tracks.length);

        // --- Videos metadata ---
        var videos = [];
        try {
            var videosDs = f.get('videos_json');
            if (videosDs && videosDs.shape[0] > 0) {
                var videosVal = videosDs.value;
                for (var vi = 0; vi < videosDs.shape[0]; vi++) {
                    try {
                        var vj = JSON.parse(videosVal[vi]);
                        var backend = vj.backend || {};
                        var isEmbedded = !!backend.dataset || backend.filename === '.';
                        var sourceFilename = null;
                        if (isEmbedded && vj.source_video) {
                            sourceFilename = vj.source_video.filename ||
                                (vj.source_video.backend && vj.source_video.backend.filename) || null;
                            // An image sequence's name is a list of its images.
                            if (Array.isArray(sourceFilename)) sourceFilename = sourceFilename[0];
                        }
                        var videoFilename = backend.filename || vj.filename || null;
                        videos.push({
                            index: vi,
                            filename: Array.isArray(videoFilename) ? videoFilename[0] : videoFilename,
                            sourceFilename: sourceFilename,
                            backendType: isEmbedded ? 'HDF5Video' : 'MediaVideo',
                            shape: backend.shape || null,
                            embedded: isEmbedded,
                            dataset: backend.dataset || null,
                        });
                    } catch (e2) { /* skip bad entry */ }
                }
            }
        } catch (e) { /* no videos */ }

        progress('Videos: ' + videos.length);

        // --- Suggestions (SLEAP's frames to label next) ---
        // Not shown; a save keeps them (import-export/kept-suggestions.js). As the
        // typed reader: `parseSuggestions`, and a row on no listed video is dropped.
        var suggestions = [];
        try {
            var suggestionsDs = f.get('suggestions_json');
            if (suggestionsDs && suggestionsDs.shape[0] > 0) {
                var suggestionsVal = suggestionsDs.value;
                for (var sgi = 0; sgi < suggestionsDs.shape[0]; sgi++) {
                    try {
                        var sg = JSON.parse(suggestionsVal[sgi]);
                        var sgVideo = Number(sg.video != null ? sg.video : 0);
                        if (!videos[sgVideo]) continue;
                        suggestions.push({
                            videoIdx: sgVideo,
                            frameIdx: sg.frame_idx != null ? sg.frame_idx : (sg.frameIdx != null ? sg.frameIdx : 0),
                            group: sg.group,
                        });
                    } catch (e2) { /* skip bad entry */ }
                }
            }
        } catch (e) { /* no suggestions */ }

        // --- Frames dataset ---
        progress('Reading frames & instances...');
        var framesData = readColumnar(f, 'frames',
            ['frame_id', 'video', 'frame_idx', 'instance_id_start', 'instance_id_end']);

        var instancesData = readColumnar(f, 'instances',
            ['instance_id', 'instance_type', 'frame_id', 'skeleton', 'track',
                'from_predicted', 'score', 'point_id_start', 'point_id_end', 'tracking_score']);

        progress('framesData: ' + (framesData ? 'OK (' + framesData.frame_id.length + ' rows)' : 'NULL'));
        progress('instancesData: ' + (instancesData ? 'OK (' + (instancesData.instance_type ? instancesData.instance_type.length : '?') + ' rows)' : 'NULL'));

        // This reader leaves out what only the typed reader keeps; the caller reads such
        // a file again with that one (import-export/detection-labels.js).
        var hasDetectionLabels = !!(f.get('identity/links') || f.get('categories/links') || f.get('embeddings'));

        var pointsData = readPoints(f, 'points', ['x', 'y', 'visible', 'complete']);
        var predPointsData = readPoints(f, 'pred_points', ['x', 'y', 'visible', 'complete', 'score']);
        progress('pointsData: ' + (pointsData ? 'OK (' + pointsData.x.length + ' rows)' : 'NULL'));
        progress('predPointsData: ' + (predPointsData ? 'OK (' + predPointsData.x.length + ' rows)' : 'NULL'));

        progress('Frames: ' + (framesData ? framesData.frame_id.length : 0).toLocaleString('en-US') +
            ', Points: ' + (pointsData ? pointsData.x.length : 0) +
            ', PredPoints: ' + (predPointsData ? predPointsData.x.length : 0));

        // Diagnostic: check actual value types from compound dataset reads
        if (pointsData && pointsData.x.length > 0) {
            var sampleX = pointsData.x[0];
            progress('points.x[0] type: ' + typeof sampleX + ', value: ' + sampleX +
                ', isTypedArray: ' + (sampleX && typeof sampleX === 'object' && sampleX.length !== undefined));
        }
        if (framesData && framesData.frame_id.length > 0) {
            var sampleFid = framesData.frame_id[0];
            progress('frames.frame_id[0] type: ' + typeof sampleFid + ', value: ' + sampleFid);
        }

        // Diagnostic: show instances dataset structure and instance_type values
        if (instancesData) {
            progress('instances fields: ' + Object.keys(instancesData).join(', '));
            var numInst = instancesData.instance_type ? instancesData.instance_type.length : 0;
            progress('Total instances: ' + numInst);
            // Show first few instance_type values to verify type detection
            var typePreview = [];
            for (var _ti2 = 0; _ti2 < Math.min(10, numInst); _ti2++) {
                typePreview.push(instancesData.instance_type[_ti2]);
            }
            progress('instance_type values (first 10): [' + typePreview.join(', ') + ']');
            // Count types
            var typeCountMap = {};
            for (var _ti3 = 0; _ti3 < numInst; _ti3++) {
                var tv = instancesData.instance_type[_ti3];
                typeCountMap[tv] = (typeCountMap[tv] || 0) + 1;
            }
            progress('instance_type distribution: ' + JSON.stringify(typeCountMap));
        }

        // Diagnostic: show actual field names and first 3 frames
        if (framesData) {
            progress('frames fields: ' + Object.keys(framesData).join(', '));
            for (var _di = 0; _di < Math.min(3, framesData.frame_id.length); _di++) {
                progress('  frame[' + _di + ']: frame_id=' + framesData.frame_id[_di] +
                    ' video=' + framesData.video[_di] +
                    ' frame_idx=' + framesData.frame_idx[_di] +
                    ' inst_range=' + framesData.instance_id_start[_di] + '-' + framesData.instance_id_end[_di]);
            }
            // Also show a frame from the middle
            var midI = Math.floor(framesData.frame_id.length / 2);
            progress('  frame[' + midI + ']: frame_id=' + framesData.frame_id[midI] +
                ' video=' + framesData.video[midI] +
                ' frame_idx=' + framesData.frame_idx[midI] +
                ' inst_range=' + framesData.instance_id_start[midI] + '-' + framesData.instance_id_end[midI]);
        }

        // --- Build frame array ---
        // The entry a row's pose is on, the first skeleton's for a file with one.
        var entryOfRow = manySkeletons && instancesData ? function (row) {
            return entryOfSkeletonId[Number(instancesData.skeleton[row])] || skelEntries[0];
        } : null;
        if (entryOfRow) {
            // An unused skeleton left at the head of the list must not hide every pose.
            var firstUsedRank = skelEntries.length;
            for (var ufr = 0; ufr < instancesData.instance_type.length && firstUsedRank > 0; ufr++) {
                firstUsedRank = Math.min(firstUsedRank, skelEntries.indexOf(entryOfRow(ufr)));
            }
            if (firstUsedRank > 0 && firstUsedRank < skelEntries.length) {
                skelEntries.unshift(skelEntries.splice(firstUsedRank, 1)[0]);
                nodes = skelEntries[0].nodes;
                edges = skelEntries[0].edges;
                skelName = skelEntries[0].name;
            }
        }
        var numNodes = nodes.length;
        var frames = [];
        var columnar = null;
        if (wantColumnar) {
            columnar = buildColumnarFrames(framesData, instancesData, pointsData, predPointsData, numNodes,
                entryOfRow ? function (row) { return entryOfRow(row) !== skelEntries[0]; } : null);
        }
        // With columnar on, this only collects the poses on other skeletons.
        if ((!wantColumnar || entryOfRow) && framesData && instancesData) {
            for (var fi = 0; fi < framesData.frame_id.length; fi++) {
                var frameIdx = Number(framesData.frame_idx[fi]);
                var videoIdx = Number(framesData.video[fi]);
                var instStart = Number(framesData.instance_id_start[fi]);
                var instEnd = Number(framesData.instance_id_end[fi]);

                var instances = [];
                var otherInstances = null;   // Map: skeleton entry -> its poses on this frame
                for (var ji = instStart; ji < instEnd; ji++) {
                    if (ji >= instancesData.instance_type.length) break;
                    var rowEntry = entryOfRow ? entryOfRow(ji) : skelEntries[0];
                    var onFirst = !entryOfRow || rowEntry === skelEntries[0];
                    if (wantColumnar && onFirst) continue;
                    var rowNodes = onFirst ? numNodes : rowEntry.nodes.length;
                    var instType = Number(instancesData.instance_type[ji]);
                    var trackIdx = Number(instancesData.track[ji]);
                    var score = Number(instancesData.score[ji]);
                    var ptStart = Number(instancesData.point_id_start[ji]);
                    var ptEnd = Number(instancesData.point_id_end[ji]);

                    var pts = instType === 1 ? (predPointsData || pointsData) : pointsData;
                    if (!pts) continue;

                    var points = [];
                    var occludedFlags = [];
                    // The model's per-node scores (a prediction's only).
                    var ptScores = (instType === 1 && pts.score) ? new Float64Array(rowNodes).fill(NaN) : null;
                    // A user node placed but not `complete`: not yet touched
                    // (`Instance.isUntouched`), as the typed reader says (slp-read.js).
                    var userComplete = instType === 1 ? null : pts.complete;
                    var untouchedNodes = null;
                    for (var ki = ptStart; ki < ptEnd && ki < ptStart + rowNodes; ki++) {
                        if (ki >= pts.x.length) { points.push(null); occludedFlags.push(false); continue; }
                        var px = Number(pts.x[ki]);
                        var py = Number(pts.y[ki]);
                        var pv = pts.visible[ki];
                        if (!isNaN(px) && !isNaN(py)) {
                            points.push([px, py]);
                            occludedFlags.push(!pv);  // visible=false with valid coords = occluded
                            if (userComplete && ki < userComplete.length && !Number(userComplete[ki])) {
                                (untouchedNodes || (untouchedNodes = [])).push(ki - ptStart);
                            }
                        } else {
                            points.push(null);
                            occludedFlags.push(false);
                        }
                        if (ptScores) ptScores[ki - ptStart] = Number(pts.score[ki]);
                    }
                    while (points.length < rowNodes) { points.push(null); occludedFlags.push(false); }

                    var instRecord = {
                        trackIdx: trackIdx,
                        score: score,
                        type: instType === 1 ? 'predicted' : 'user',
                        points: points,
                        occluded: occludedFlags,
                        untouched: untouchedNodes,
                        pointScores: ptScores,
                    };
                    if (!onFirst || wantPoseDetail) {
                        // What a save writes back besides the pose (outside-frames.js).
                        var rowFrom = instancesData.from_predicted ? Number(instancesData.from_predicted[ji]) : -1;
                        var rowTracking = instancesData.tracking_score ? Number(instancesData.tracking_score[ji]) : 0;
                        instRecord.row = ji;
                        instRecord.fromPredicted = rowFrom === rowFrom ? rowFrom : -1;
                        instRecord.trackingScore = rowTracking === rowTracking ? rowTracking : 0;
                        if (pts.complete) instRecord.complete = Array.prototype.slice.call(pts.complete, ptStart, ptStart + rowNodes).map(Boolean);
                    }
                    if (onFirst) {
                        instances.push(instRecord);
                    } else {
                        if (!otherInstances) otherInstances = new Map();
                        if (!otherInstances.has(rowEntry)) otherInstances.set(rowEntry, []);
                        otherInstances.get(rowEntry).push(instRecord);
                    }
                }

                if (instances.length > 0) {
                    frames.push({ frameIdx: frameIdx, videoIdx: videoIdx, instances: instances });
                }
                if (otherInstances) {
                    otherInstances.forEach(function (list, entry) {
                        (entry.frames || (entry.frames = [])).push({ frameIdx: frameIdx, videoIdx: videoIdx, instances: list });
                    });
                }
            }
        }

        progress('Built ' + (columnar ? columnar.nFrames : frames.length).toLocaleString('en-US') + ' frames with pose data' +
            (columnar ? ' (columnar)' : ''));

        // --- Sessions JSON ---
        var sessionsArr = [];
        try {
            var sessDs = f.get('sessions_json');
            if (sessDs && sessDs.shape[0] > 0) {
                for (var si = 0; si < sessDs.shape[0]; si++) {
                    var sessParsed = JSON.parse(sessDs.value[si]);
                    // Each entry may be a single session dict or an array
                    if (Array.isArray(sessParsed)) {
                        for (var sp = 0; sp < sessParsed.length; sp++) sessionsArr.push(sessParsed[sp]);
                    } else {
                        sessionsArr.push(sessParsed);
                    }
                }
            }
        } catch (e) { /* no sessions */ }

        // --- Identities JSON ---
        var identitiesArr = [];
        try {
            var idDs = f.get('identities_json');
            if (idDs && idDs.shape[0] > 0) {
                for (var idi = 0; idi < idDs.shape[0]; idi++) {
                    identitiesArr.push(JSON.parse(idDs.value[idi]));
                }
            }
        } catch (e) { /* no identities */ }

        // Warn about data the streaming worker doesn't process
        try {
            if (f.get('instance_groups')) {
                progress('[warn] SLP file contains instance_groups data — Instance3D/identity linking is not supported by the streaming reader and will be skipped');
            }
        } catch (e) { /* dataset not present */ }

        // NOTE: Embedded video frame bytes are NOT extracted here.
        // A separate frame-worker.js handles on-demand frame extraction
        // using SLPPackageReader, which avoids loading all frames into memory.

        throwIfFailedRead();
        f.close();
        try { FS.unmount('/work'); } catch (e) { /* ignore */ }

        // Count instances by type
        var userCount = 0, predCount = 0;
        if (columnar) {
            for (var _ct = 0; _ct < columnar.type.length; _ct++) {
                if (columnar.type[_ct] === 1) predCount++; else userCount++;
            }
        }
        for (var _ci = 0; _ci < frames.length; _ci++) {
            for (var _cj = 0; _cj < frames[_ci].instances.length; _cj++) {
                if (frames[_ci].instances[_cj].type === 'predicted') predCount++;
                else userCount++;
            }
        }
        progress('Instance types: ' + userCount + ' user, ' + predCount + ' predicted');

        progress('Done! Sending results...');

        var resultData = {
            skeleton: { name: skelName, nodes: nodes, edges: edges },
            tracks: tracks,
            frames: frames,
            videos: videos,
            sessions: sessionsArr,
            identities: identitiesArr,
            suggestions: suggestions,
            // The file's provenance dict, kept through a save (import-export/slp-provenance.js).
            provenance: metadataJson.provenance || null,
            hasDetectionLabels: hasDetectionLabels,
        };
        if (manySkeletons) {
            // Every skeleton's poses; `skeletons[0]` is `skeleton` + `frames`
            // (import-export/outside-frames.js says who reads the rest).
            skelEntries.forEach(function (e) { if (!e.frames) e.frames = []; });
            skelEntries[0].frames = frames;
            resultData.skeletons = skelEntries;
        }
        if (columnar) {
            resultData.columnar = columnar;
            // Transfer, don't clone: the buffers move to the main thread for free.
            postMessage({ type: 'result', data: resultData }, [
                columnar.frameIdx.buffer, columnar.videoIdx.buffer, columnar.instOffsets.buffer,
                columnar.trackIdx.buffer, columnar.score.buffer, columnar.type.buffer,
                columnar.xy.buffer, columnar.occluded.buffer, columnar.untouched.buffer, columnar.pointScore.buffer,
                columnar.trackingScore.buffer,
            ]);
        } else {
            postMessage({ type: 'result', data: resultData });
        }

    } catch (err) {
        try { FS.unmount('/work'); } catch (e) { }
        // A refusal is for the user to read as it stands, so no stack on it, and
        // the name goes along so the caller can tell it from a failed read.
        if (isNewerSlpFormatError(err)) {
            postMessage({ type: 'error', message: err.message, name: err.name });
            return;
        }
        postMessage({ type: 'error', message: parseErrorText(err) });
    }
}

// --- Skeletons ---

/**
 * One entry of `metadata.skeletons`, in skeleton order.
 *
 * IMPORTANT: metadata's `nodes` is the GLOBAL node list (arbitrary order);
 * `skel.nodes[i].id` is the global ID of the node at skeleton position i, and points
 * in the HDF5 dataset are stored in skeleton order. So node names are reordered and
 * edge indices remapped to skeleton order.
 *
 * @returns {{name: string, nodes: string[], edges: number[][], symmetries: number[][]}}
 */
function readSkeletonRecord(skel, globalNodes) {
    var nodes;
    var edges = [];
    var symmetries = [];
    var seenSymmetries = new Set();

    // Build global-ID → skeleton-position map from skeleton's node ordering
    var idToPos = {};
    var hasIdMapping = skel.nodes && skel.nodes.length > 0
        && skel.nodes[0] && typeof skel.nodes[0].id === 'number';

    if (hasIdMapping) {
        for (var ni = 0; ni < skel.nodes.length; ni++) {
            idToPos[skel.nodes[ni].id] = ni;
        }
        // Reorder node names to match skeleton ordering
        nodes = [];
        for (var ni2 = 0; ni2 < skel.nodes.length; ni2++) {
            var gid = skel.nodes[ni2].id;
            nodes.push(gid < globalNodes.length ? globalNodes[gid] : 'node_' + ni2);
        }
    } else {
        // No id mapping, use global order directly
        nodes = globalNodes;
    }

    // Extract edges, remapping from global IDs to skeleton positions
    if (skel.links) {
        for (var li = 0; li < skel.links.length; li++) {
            var link = skel.links[li];
            if (typeof link.source === 'number' && typeof link.target === 'number') {
                // Symmetry edges are type 2, regular edges type 1
                var isSymmetry = false;
                if (link.type) {
                    var typeVal = link.type['py/tuple'];
                    if (!typeVal && link.type['py/reduce']) {
                        var ra = link.type['py/reduce'];
                        if (Array.isArray(ra) && ra.length >= 2) typeVal = ra[1]['py/tuple'];
                    }
                    if (typeVal && typeVal[0] === 2) isSymmetry = true;
                }
                // Remap from global node IDs to skeleton positions
                var srcPos = hasIdMapping ? idToPos[link.source] : link.source;
                var dstPos = hasIdMapping ? idToPos[link.target] : link.target;
                if (srcPos !== undefined && dstPos !== undefined) {
                    if (!isSymmetry) {
                        edges.push([srcPos, dstPos]);
                    } else {
                        // Listed once per direction.
                        var symKey = Math.min(srcPos, dstPos) + '-' + Math.max(srcPos, dstPos);
                        if (!seenSymmetries.has(symKey)) {
                            seenSymmetries.add(symKey);
                            symmetries.push([srcPos, dstPos]);
                        }
                    }
                }
            }
        }
    }
    return { name: (skel.graph && skel.graph.name) || skel.name || 'skeleton', nodes: nodes, edges: edges, symmetries: symmetries };
}

/** Same nodes in the same order, same edges and symmetries; the name does not count. */
function sameSkeleton(a, b) {
    if (a.nodes.length !== b.nodes.length) return false;
    for (var i = 0; i < a.nodes.length; i++) if (a.nodes[i] !== b.nodes[i]) return false;
    function pairKeys(pairs, unordered) {
        return pairs.map(function (p) {
            return unordered ? Math.min(p[0], p[1]) + '-' + Math.max(p[0], p[1]) : p[0] + '-' + p[1];
        }).sort().join(',');
    }
    return pairKeys(a.edges, false) === pairKeys(b.edges, false)
        && pairKeys(a.symmetries, true) === pairKeys(b.symmetries, true);
}

// --- Analysis H5 parsing ---

function parseAnalysisH5(f, filename) {
    try {
        // --- Read node names ---
        var nodeNamesDs = f.get('node_names');
        var nodeNames = [];
        if (nodeNamesDs) {
            var nnVal = nodeNamesDs.value;
            for (var i = 0; i < nnVal.length; i++) {
                nodeNames.push(String(nnVal[i]));
            }
        }
        var nNodes = nodeNames.length;
        progress('Nodes: ' + nNodes + ' — ' + nodeNames.slice(0, 5).join(', ') + (nNodes > 5 ? '...' : ''));

        // --- Read track names ---
        var trackNamesDs = f.get('track_names');
        var trackNames = [];
        if (trackNamesDs) {
            var tnVal = trackNamesDs.value;
            for (var ti = 0; ti < tnVal.length; ti++) {
                trackNames.push(String(tnVal[ti]));
            }
        }
        // nTracks will be determined from the tracks dataset shape below,
        // since track_names can be empty for single-instance models
        progress('Track names: ' + (trackNames.length > 0 ? trackNames.join(', ') : '(none — single instance)'));

        // --- Read edges ---
        var edges = [];
        try {
            var edgeIndsDs = f.get('edge_inds');
            if (edgeIndsDs) {
                var eiVal = edgeIndsDs.value;
                var eiShape = edgeIndsDs.shape;
                // Stored as [2, n_edges] (transposed) or [n_edges, 2]
                if (eiShape.length === 2) {
                    if (eiShape[0] === 2 && eiShape[1] !== 2) {
                        // Transposed: [2, n_edges]
                        var nEdges = eiShape[1];
                        for (var ei = 0; ei < nEdges; ei++) {
                            edges.push([Number(eiVal[ei]), Number(eiVal[nEdges + ei])]);
                        }
                    } else {
                        // Normal: [n_edges, 2]
                        var nEdges2 = eiShape[0];
                        for (var ei2 = 0; ei2 < nEdges2; ei2++) {
                            edges.push([Number(eiVal[ei2 * 2]), Number(eiVal[ei2 * 2 + 1])]);
                        }
                    }
                }
            }
        } catch (e) {
            progress('Warning: could not read edge_inds: ' + e.message);
        }
        progress('Edges: ' + edges.length);

        // --- Read tracks data ---
        var tracksDs = f.get('tracks');
        if (!tracksDs) {
            throw new Error('No tracks dataset found in analysis H5');
        }
        var tracksVal = tracksDs.value;
        var tracksShape = tracksDs.shape; // Expected: [n_tracks, 2, n_nodes, n_frames] (transposed)
        progress('tracks shape: [' + tracksShape.join(', ') + ']');

        // Determine orientation and extract dimensions
        // nTracks is derived from the shape, not track_names (which can be empty)
        var nTracks, nFrames, transposed;
        if (tracksShape.length === 4) {
            if (tracksShape[1] === 2 && tracksShape[2] === nNodes) {
                // Transposed (MATLAB/default): [n_tracks, 2, n_nodes, n_frames]
                transposed = true;
                nTracks = tracksShape[0];
                nFrames = tracksShape[3];
            } else if (tracksShape[2] === 2 && tracksShape[1] === nNodes) {
                // Non-transposed: [n_frames, n_nodes, 2, n_tracks]
                transposed = false;
                nTracks = tracksShape[3];
                nFrames = tracksShape[0];
            } else {
                // Fallback: assume transposed
                transposed = true;
                nTracks = tracksShape[0];
                nFrames = tracksShape[3];
                progress('Warning: unexpected tracks shape, assuming transposed layout');
            }
        } else {
            throw new Error('Unexpected tracks dimensionality: ' + tracksShape.length);
        }
        progress('nTracks: ' + nTracks + ', nFrames: ' + nFrames + ', transposed: ' + transposed);

        // Backfill track names if empty
        if (trackNames.length === 0) {
            for (var tni = 0; tni < nTracks; tni++) {
                trackNames.push(nTracks === 1 ? 'track' : 'track_' + tni);
            }
        }

        // --- Read point scores (optional) ---
        // NOTE (future work): these are read and then NOT USED, so a node from
        // an analysis .h5 shows its name in the node tooltip but no score —
        // left that way deliberately (luc3d #322). To show them, give each
        // instance built below a `pointScores` Float64Array(nNodes), indexed
        // like `tracks` (expected [n_tracks, n_nodes, n_frames] when
        // `transposed`, [n_frames, n_nodes, n_tracks] otherwise — check
        // `pointScoresShape` against a real SLEAP export); the eager importers
        // already keep a dict's `pointScores` (`Instance.setPointScores`). The
        // LAZY .h5 path (`extractFrameInstances`) is the harder half: it must
        // not copy them onto hydrated instances (frames re-hydrate on every
        // visit), so it would need a lookup like
        // `SioLazyLoader.predictedPointScore` for `Session.predictedNodeScore`
        // to call — and these arrays live in this worker, not the main thread.
        var pointScores = null;
        var pointScoresShape = null;
        try {
            var psDs = f.get('point_scores');
            if (psDs) {
                pointScores = psDs.value;
                pointScoresShape = psDs.shape;
            }
        } catch (e) { }

        // --- Read instance scores (optional) ---
        var instanceScores = null;
        try {
            var isDs = f.get('instance_scores');
            if (isDs) { instanceScores = isDs.value; }
        } catch (e) { }

        // --- Read track occupancy (optional) ---
        var trackOccupancy = null;
        var trackOccShape = null;
        try {
            var toDs = f.get('track_occupancy');
            if (toDs) {
                trackOccupancy = toDs.value;
                trackOccShape = toDs.shape;
            }
        } catch (e) { }

        // --- Build frames array ---
        progress('Building frame data...');
        var frames = [];
        for (var fr = 0; fr < nFrames; fr++) {
            var instances = [];
            for (var tr = 0; tr < nTracks; tr++) {
                // Check occupancy if available
                if (trackOccupancy) {
                    // track_occupancy shape: [n_frames, n_tracks]
                    var occIdx = fr * nTracks + tr;
                    if (occIdx < trackOccupancy.length && !trackOccupancy[occIdx]) {
                        continue;
                    }
                }

                var points = [];
                var hasAnyPoint = false;
                for (var nd = 0; nd < nNodes; nd++) {
                    var x, y;
                    if (transposed) {
                        // Shape [n_tracks, 2, n_nodes, n_frames]
                        // index(t, c, n, f) = t*(2*N*F) + c*(N*F) + n*F + f
                        var baseT = tr * (2 * nNodes * nFrames);
                        x = Number(tracksVal[baseT + 0 * (nNodes * nFrames) + nd * nFrames + fr]);
                        y = Number(tracksVal[baseT + 1 * (nNodes * nFrames) + nd * nFrames + fr]);
                    } else {
                        // Shape [n_frames, n_nodes, 2, n_tracks]
                        // index(f, n, c, t) = f*(N*2*T) + n*(2*T) + c*T + t
                        var baseF = fr * (nNodes * 2 * nTracks);
                        x = Number(tracksVal[baseF + nd * (2 * nTracks) + 0 * nTracks + tr]);
                        y = Number(tracksVal[baseF + nd * (2 * nTracks) + 1 * nTracks + tr]);
                    }

                    if (!isNaN(x) && !isNaN(y)) {
                        points.push([x, y]);
                        hasAnyPoint = true;
                    } else {
                        points.push(null);
                    }
                }

                if (!hasAnyPoint) continue;

                // Get instance score if available
                var instScore = 0;
                if (instanceScores) {
                    // instance_scores shape: [n_tracks, n_frames] (transposed)
                    var scoreIdx = tr * nFrames + fr;
                    if (scoreIdx < instanceScores.length) {
                        instScore = Number(instanceScores[scoreIdx]);
                        if (isNaN(instScore)) instScore = 0;
                    }
                }

                instances.push({
                    trackIdx: tr,
                    score: instScore,
                    type: 'predicted',
                    points: points,
                });
            }

            if (instances.length > 0) {
                frames.push({ frameIdx: fr, videoIdx: 0, instances: instances });
            }
        }

        progress('Built ' + frames.length.toLocaleString('en-US') + ' frames with pose data');

        // --- Build video entry from filename ---
        // Strip .analysis.h5 or .h5 to get a base name
        var vidName = filename;
        vidName = vidName.replace(/\.analysis\.h5$/i, '').replace(/\.h5$/i, '');
        // Try to extract the original video filename from SLEAP's naming convention:
        // model_name.predictions.ORIGINAL_VIDEO_NAME.analysis.h5
        var predIdx = vidName.indexOf('.predictions.');
        var sourceVideo = null;
        if (predIdx >= 0) {
            sourceVideo = vidName.substring(predIdx + '.predictions.'.length);
        }
        var videos = [{
            index: 0,
            filename: sourceVideo || vidName,
            sourceFilename: sourceVideo ? vidName : null,
            backendType: 'AnalysisH5',
            shape: null,
            embedded: false,
            dataset: null,
        }];

        // --- Build skeleton ---
        var skelName = 'skeleton';
        var skeleton = { name: skelName, nodes: nodeNames, edges: edges };

        throwIfFailedRead();
        f.close();
        try { FS.unmount('/work'); } catch (e) { /* ignore */ }

        progress('Done! Sending results...');

        postMessage({
            type: 'result',
            data: {
                skeleton: skeleton,
                tracks: trackNames,
                frames: frames,
                videos: videos,
                sessions: [],
            }
        });

    } catch (err) {
        try { f.close(); } catch (e) { }
        try { FS.unmount('/work'); } catch (e) { }
        postMessage({ type: 'error', message: parseErrorText(err) });
    }
}

// --- Lazy H5 data service functions ---

function openH5Lazy(file) {
    try {
        progress('Mounting file (' + (file.size / 1048576).toFixed(1) + ' MB)...');

        try { FS.mkdir('/work'); } catch (e) { /* exists */ }
        try { FS.unmount('/work'); } catch (e) { /* not mounted */ }
        FS.mount(FS.filesystems.WORKERFS, { files: [file] }, '/work');

        var h5path = '/work/' + file.name;
        lazyFile = new h5wasm.File(h5path, 'r');

        progress('Reading metadata...');

        // Read node names
        var nodeNamesDs = lazyFile.get('node_names');
        var nodeNames = [];
        if (nodeNamesDs) {
            var nnVal = nodeNamesDs.value;
            for (var i = 0; i < nnVal.length; i++) {
                nodeNames.push(String(nnVal[i]));
            }
        }
        lazyNNodes = nodeNames.length;

        // Read track names
        var trackNamesDs = lazyFile.get('track_names');
        var trackNames = [];
        if (trackNamesDs) {
            var tnVal = trackNamesDs.value;
            for (var ti = 0; ti < tnVal.length; ti++) {
                trackNames.push(String(tnVal[ti]));
            }
        }

        // Read edges
        var edges = [];
        try {
            var edgeIndsDs = lazyFile.get('edge_inds');
            if (edgeIndsDs) {
                var eiVal = edgeIndsDs.value;
                var eiShape = edgeIndsDs.shape;
                if (eiShape.length === 2) {
                    if (eiShape[0] === 2 && eiShape[1] !== 2) {
                        var nEdges = eiShape[1];
                        for (var ei = 0; ei < nEdges; ei++) {
                            edges.push([Number(eiVal[ei]), Number(eiVal[nEdges + ei])]);
                        }
                    } else {
                        var nEdges2 = eiShape[0];
                        for (var ei2 = 0; ei2 < nEdges2; ei2++) {
                            edges.push([Number(eiVal[ei2 * 2]), Number(eiVal[ei2 * 2 + 1])]);
                        }
                    }
                }
            }
        } catch (e) {
            progress('Warning: could not read edge_inds: ' + e.message);
        }

        // Read tracks dataset metadata (NOT the data itself)
        lazyTracksDs = lazyFile.get('tracks');
        if (!lazyTracksDs) {
            throw new Error('No tracks dataset found in analysis H5');
        }
        lazyTracksShape = lazyTracksDs.shape;

        // Determine orientation
        if (lazyTracksShape.length === 4) {
            if (lazyTracksShape[1] === 2 && lazyTracksShape[2] === lazyNNodes) {
                lazyTransposed = true;
                lazyNTracks = lazyTracksShape[0];
                lazyNFrames = lazyTracksShape[3];
            } else if (lazyTracksShape[2] === 2 && lazyTracksShape[1] === lazyNNodes) {
                lazyTransposed = false;
                lazyNTracks = lazyTracksShape[3];
                lazyNFrames = lazyTracksShape[0];
            } else {
                lazyTransposed = true;
                lazyNTracks = lazyTracksShape[0];
                lazyNFrames = lazyTracksShape[3];
            }
        } else {
            throw new Error('Unexpected tracks dimensionality: ' + lazyTracksShape.length);
        }

        // Backfill track names if empty
        if (trackNames.length === 0) {
            for (var tni = 0; tni < lazyNTracks; tni++) {
                trackNames.push(lazyNTracks === 1 ? 'track' : 'track_' + tni);
            }
        }

        // Read track occupancy (small: nFrames * nTracks uint8 = ~360KB for 180K frames, 2 tracks)
        try {
            var toDs = lazyFile.get('track_occupancy');
            if (toDs) {
                lazyTrackOccupancy = toDs.value;
            }
        } catch (e) { }

        // Load full tracks array into memory for instant frame reads
        progress('Loading tracks data (' + (lazyTracksDs.metadata.size * lazyTracksShape.reduce(function(a,b){return a*b;},1) / 1048576).toFixed(0) + ' MB)...');
        lazyTracksVal = lazyTracksDs.value;
        progress('Tracks loaded into memory');

        // Build video entry from filename
        var vidName = file.name;
        vidName = vidName.replace(/\.analysis\.h5$/i, '').replace(/\.h5$/i, '');
        var predIdx = vidName.indexOf('.predictions.');
        var sourceVideo = null;
        if (predIdx >= 0) {
            sourceVideo = vidName.substring(predIdx + '.predictions.'.length);
        }
        var videos = [{
            index: 0,
            filename: sourceVideo || vidName,
            sourceFilename: sourceVideo ? vidName : null,
            backendType: 'AnalysisH5',
            shape: null,
            embedded: false,
            dataset: null,
        }];

        throwIfFailedRead();
        progress('Lazy H5 ready: ' + lazyNFrames.toLocaleString('en-US') + ' frames, ' + lazyNTracks + ' tracks, ' + lazyNNodes + ' nodes');

        postMessage({
            type: 'metadata',
            data: {
                skeleton: { name: 'skeleton', nodes: nodeNames, edges: edges },
                trackNames: trackNames,
                nodeNames: nodeNames,
                nFrames: lazyNFrames,
                nTracks: lazyNTracks,
                nNodes: lazyNNodes,
                videos: videos,
                trackOccupancy: lazyTrackOccupancy || null,
            }
        });

    } catch (err) {
        closeLazy();
        postMessage({ type: 'error', message: parseErrorText(err) });
    }
}

function extractFrameInstances(frameIdx) {
    // Extract instances for one frame from the in-memory tracksVal array
    var instances = [];
    for (var tr = 0; tr < lazyNTracks; tr++) {
        if (lazyTrackOccupancy) {
            var occIdx = frameIdx * lazyNTracks + tr;
            if (occIdx < lazyTrackOccupancy.length && !lazyTrackOccupancy[occIdx]) continue;
        }

        var points = [];
        var hasAnyPoint = false;
        for (var nd = 0; nd < lazyNNodes; nd++) {
            var x, y;
            if (lazyTransposed) {
                // Shape [n_tracks, 2, n_nodes, n_frames]
                var baseT = tr * (2 * lazyNNodes * lazyNFrames);
                x = Number(lazyTracksVal[baseT + 0 * (lazyNNodes * lazyNFrames) + nd * lazyNFrames + frameIdx]);
                y = Number(lazyTracksVal[baseT + 1 * (lazyNNodes * lazyNFrames) + nd * lazyNFrames + frameIdx]);
            } else {
                var baseF = frameIdx * (lazyNNodes * 2 * lazyNTracks);
                x = Number(lazyTracksVal[baseF + nd * (2 * lazyNTracks) + 0 * lazyNTracks + tr]);
                y = Number(lazyTracksVal[baseF + nd * (2 * lazyNTracks) + 1 * lazyNTracks + tr]);
            }
            if (!isNaN(x) && !isNaN(y)) {
                points.push([x, y]);
                hasAnyPoint = true;
            } else {
                points.push(null);
            }
        }
        if (!hasAnyPoint) continue;
        // No per-node scores here: see the NOTE in parseAnalysisH5.
        instances.push({ trackIdx: tr, score: 0, type: 'predicted', points: points });
    }
    return instances;
}

function readFrameLazy(frameIdx, requestId) {
    try {
        if (!lazyTracksVal) {
            postMessage({ type: 'error', message: 'No H5 file open', requestId: requestId });
            return;
        }
        postMessage({ type: 'frameData', frameIdx: frameIdx, requestId: requestId, instances: extractFrameInstances(frameIdx) });
    } catch (err) {
        postMessage({ type: 'error', message: (err.message || String(err)), requestId: requestId });
    }
}

function readFramesLazy(startIdx, endIdx, requestId) {
    try {
        if (!lazyTracksVal) {
            postMessage({ type: 'error', message: 'No H5 file open', requestId: requestId });
            return;
        }

        var actualEnd = Math.min(endIdx, lazyNFrames);
        var frames = [];
        for (var fi = startIdx; fi < actualEnd; fi++) {
            frames.push({ frameIdx: fi, instances: extractFrameInstances(fi) });
        }

        postMessage({ type: 'framesData', startIdx: startIdx, endIdx: endIdx, requestId: requestId, frames: frames });

    } catch (err) {
        var errMsg = (err.message || String(err));
        postMessage({ type: 'error', message: errMsg, requestId: requestId });
    }
}

function closeLazy() {
    try {
        if (lazyFile) { lazyFile.close(); }
    } catch (e) { }
    try { FS.unmount('/work'); } catch (e) { }
    lazyFile = null;
    lazyTracksDs = null;
    lazyTracksVal = null;
    lazyTracksShape = null;
    lazyTrackOccupancy = null;
    lazyNTracks = 0;
    lazyNNodes = 0;
    lazyNFrames = 0;
    lazyTransposed = false;
}

// --- Dataset reading helpers ---

/**
 * The pose data as flat typed arrays — the transferable twin of the nested
 * `frames` array `parseSlp` builds by default, with IDENTICAL selection and
 * values (same skipped instances and frames, same NaN-means-missing and
 * occlusion rules), so a consumer can build `Instance`s straight from it:
 *
 *   frameIdx[f], videoIdx[f]           per frame that has >= 1 instance
 *   instOffsets[f]..instOffsets[f+1]   that frame's instance range (length nFrames+1)
 *   trackIdx[i], score[i]              per instance (Float64; -1 = no track)
 *   type[i]                            1 = predicted, 0 = user
 *   xy[(i*numNodes + k)*2 + 0|1]       node k's x,y — NaN,NaN when missing
 *   occluded[i*numNodes + k]           1 when the node has coords but visible=false
 *   pointScore[i*numNodes + k]         a prediction's per-node model score
 *                                      (`pred_points.score`); NaN for a user
 *                                      instance or a node with no score
 *   untouched[i*numNodes + k]          1 when a USER node has coords but is not
 *                                      `complete`: the user has not touched it
 *                                      (`Instance.isUntouched`); 0 on a prediction
 *
 * WHY: the nested form is ~1.6M boxed `[x, y]` arrays + ~200k objects per
 * 36k-frame camera, and structured-cloning eight of those to the main thread was
 * most of what remained of a "Load Single Session Folder" once the compound
 * reads were fixed (~2 s of ~5 s on an 8-camera fight recording). These buffers are
 * TRANSFERRED (zero-copy) instead.
 *
 * `skipRow(row)`, when given, leaves out a row (a pose on another skeleton).
 */
function buildColumnarFrames(framesData, instancesData, pointsData, predPointsData, numNodes, skipRow) {
    var nRows = (framesData && instancesData) ? framesData.frame_id.length : 0;
    var nInstRows = instancesData ? instancesData.instance_type.length : 0;
    // Upper bounds; trimmed (copied) to the real counts at the end.
    var frameIdx = new Float64Array(nRows);
    var videoIdx = new Float64Array(nRows);
    var instOffsets = new Uint32Array(nRows + 1);
    // Float64, not Int32: a file without a `track` column yields NaN here, as
    // the nested path does — Int32Array would silently turn that into track 0.
    var trackIdx = new Float64Array(nInstRows);
    var score = new Float64Array(nInstRows);
    var type = new Uint8Array(nInstRows);
    var xy = new Float64Array(nInstRows * numNodes * 2);
    var occluded = new Uint8Array(nInstRows * numNodes);
    var untouched = new Uint8Array(nInstRows * numNodes);
    var pointScore = new Float64Array(nInstRows * numNodes);
    var trackingScore = new Float64Array(nInstRows);
    xy.fill(NaN);
    pointScore.fill(NaN);
    var nF = 0, nI = 0;
    for (var fi = 0; fi < nRows; fi++) {
        var instStart = Number(framesData.instance_id_start[fi]);
        var instEnd = Number(framesData.instance_id_end[fi]);
        var first = nI;
        for (var ji = instStart; ji < instEnd; ji++) {
            if (ji >= nInstRows) break;
            if (skipRow && skipRow(ji)) continue;
            var instType = Number(instancesData.instance_type[ji]);
            var pts = instType === 1 ? (predPointsData || pointsData) : pointsData;
            if (!pts) continue;
            var ptStart = Number(instancesData.point_id_start[ji]);
            var ptEnd = Number(instancesData.point_id_end[ji]);
            var base = nI * numNodes;
            var scoreCol = instType === 1 ? pts.score : null;
            var completeCol = instType === 1 ? null : pts.complete;
            for (var ki = ptStart, k = 0; ki < ptEnd && k < numNodes; ki++, k++) {
                if (ki >= pts.x.length) continue;          // stays NaN, not occluded
                var px = Number(pts.x[ki]);
                var py = Number(pts.y[ki]);
                if (!isNaN(px) && !isNaN(py)) {
                    xy[(base + k) * 2] = px;
                    xy[(base + k) * 2 + 1] = py;
                    if (!pts.visible[ki]) occluded[base + k] = 1;
                    if (completeCol && ki < completeCol.length && !Number(completeCol[ki])) untouched[base + k] = 1;
                }
                if (scoreCol) pointScore[base + k] = Number(scoreCol[ki]);
            }
            trackIdx[nI] = Number(instancesData.track[ji]);
            score[nI] = Number(instancesData.score[ji]);
            type[nI] = instType === 1 ? 1 : 0;
            if (instancesData.tracking_score) trackingScore[nI] = Number(instancesData.tracking_score[ji]) || 0;
            nI++;
        }
        if (nI > first) {
            frameIdx[nF] = Number(framesData.frame_idx[fi]);
            videoIdx[nF] = Number(framesData.video[fi]);
            instOffsets[nF] = first;
            nF++;
        }
    }
    instOffsets[nF] = nI;
    return {
        numNodes: numNodes, nFrames: nF, nInstances: nI,
        frameIdx: frameIdx.slice(0, nF), videoIdx: videoIdx.slice(0, nF),
        instOffsets: instOffsets.slice(0, nF + 1),
        trackIdx: trackIdx.slice(0, nI), score: score.slice(0, nI), type: type.slice(0, nI),
        xy: xy.slice(0, nI * numNodes * 2), occluded: occluded.slice(0, nI * numNodes),
        untouched: untouched.slice(0, nI * numNodes),
        pointScore: pointScore.slice(0, nI * numNodes),
        trackingScore: trackingScore.slice(0, nI),
    };
}

/**
 * Read a fixed-size 1-D compound dataset column-wise straight from its record
 * buffer: one `get_dataset_data` into the WASM heap, then a DataView decode per
 * member into a Float64Array. Returns `{ field: Float64Array }` for every name in
 * `fields`, or null (caller falls back to `Dataset.value`) for anything that is
 * not a plain-numeric compound or lacks one of `fields`.
 *
 * WHY: `Dataset.value` on a compound dataset builds one JS array of small
 * TypedArrays PER ROW — measured ~7 µs per cell. On an 8-camera fight recording
 * (8 cameras × 36,000 frames, ~1.6M `pred_points` rows per camera) that was
 * ~52–58 s of a 72 s "Load Single Session Folder", every worker in parallel,
 * plus ~7 s for `instances`. This is a port of sleap-io.js's
 * `readCompoundColumnsWorker` (lib/sleap-io/chunk-X76PRJK6.js), which fixed the
 * same cost on the project-open path; keep the decode rules in step with it.
 *
 * Values: identical to what the old path fed the frame builder (which wraps
 * everything in Number()) — float32 widens exactly to f64, and int64/uint64
 * come back as Number (frame/instance/point ids are far below 2^53). The bool
 * `visible`/`complete` members are HDF5 enums (class 8) and decode as 0/1, used
 * only for truthiness. Columns are looked up BY NAME, where the old `.value`
 * path mapped `fields[j]` to the j-th member by POSITION.
 */
function readCompoundColumnsFast(ds, fields) {
    if (slowCompound) return null;
    var M = h5wasm.Module;
    var md = ds.metadata;
    var members = md && md.compound_type && md.compound_type.members;
    if (!members || !members.length || md.vlen) return null;
    var shape = ds.shape;
    if (!shape || shape.length !== 1) return null;
    var recSize = md.size;
    if (!recSize || recSize <= 0) return null;
    if (!(M && M._malloc && M.get_dataset_data && M.HEAPU8 && M._free)) return null;
    var byName = {};
    for (var k = 0; k < members.length; k++) {
        var mt = members[k];
        if (mt.type !== 0 && mt.type !== 1 && mt.type !== 8) return null;   // int, float, enum
        if (mt.type === 1 && mt.size !== 8 && mt.size !== 4) return null;
        if (mt.size !== 1 && mt.size !== 2 && mt.size !== 4 && mt.size !== 8) return null;
        byName[mt.name] = mt;
    }
    for (var f0 = 0; f0 < fields.length; f0++) if (!byName[fields[f0]]) return null;

    var n = shape[0];
    var columns = {};
    if (n === 0) {
        for (var z = 0; z < fields.length; z++) columns[fields[z]] = new Float64Array(0);
        return columns;
    }
    var nbytes = recSize * n;
    var dptr = M._malloc(nbytes);
    if (!dptr) return null;
    var buf;
    try {
        M.get_dataset_data(ds.file_id, ds.path, [BigInt(n)], [0n], [1n], BigInt(dptr));
        buf = M.HEAPU8.slice(dptr, dptr + nbytes);
    } finally {
        M._free(dptr);
    }
    var dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (var j = 0; j < fields.length; j++) {
        var m = byName[fields[j]];
        var col = new Float64Array(n);
        var off = m.offset, sz = m.size, isFloat = (m.type === 1);
        var signed = (m.signed !== false), le = (m.littleEndian !== false);
        for (var i = 0; i < n; i++) {
            var p = i * recSize + off;
            var v;
            if (isFloat) v = sz === 8 ? dv.getFloat64(p, le) : dv.getFloat32(p, le);
            else if (sz === 1) v = signed ? dv.getInt8(p) : dv.getUint8(p);
            else if (sz === 2) v = signed ? dv.getInt16(p, le) : dv.getUint16(p, le);
            else if (sz === 4) v = signed ? dv.getInt32(p, le) : dv.getUint32(p, le);
            else v = Number(signed ? dv.getBigInt64(p, le) : dv.getBigUint64(p, le));
            col[i] = v;
        }
        columns[fields[j]] = col;
    }
    return columns;
}

function readColumnar(h5file, name, fields) {
    var ds;
    try { ds = h5file.get(name); } catch (e) { return null; }
    if (!ds) return null;

    // Group (split-field format from mv-gui export)
    if (ds.type === 'Group') {
        var result = {};
        for (var i = 0; i < fields.length; i++) {
            try {
                var sub = h5file.get(name + '/' + fields[i]);
                result[fields[i]] = sub ? sub.value : [];
            } catch (e) {
                result[fields[i]] = [];
            }
        }
        return result;
    }

    // Compound dataset
    progress('[readColumnar] ' + name + ': type=' + ds.type + ', dtype=' + (ds.dtype || '?') + ', shape=' + JSON.stringify(ds.shape));
    var fast = readCompoundColumnsFast(ds, fields);
    if (fast) {
        progress('[readColumnar] ' + name + ': fast compound read, ' + ds.shape[0] + ' rows');
        return fast;
    }
    var raw;
    try { raw = ds.value; } catch (e) {
        progress('Warning: failed to read ' + name + '.value: ' + e.message);
        // Fallback: try json_value which unwraps TypedArrays
        try { raw = ds.json_value; } catch (e2) {
            progress('Warning: failed to read ' + name + '.json_value: ' + e2.message);
            return null;
        }
    }
    if (!raw) { progress('[readColumnar] ' + name + ': raw is null/empty'); return null; }
    progress('[readColumnar] ' + name + ': raw type=' + typeof raw + ', isArray=' + Array.isArray(raw) +
        ', length=' + (raw ? raw.length : 0) +
        (Array.isArray(raw) && raw.length > 0 ? ', first=' + typeof raw[0] + ' isArray=' + Array.isArray(raw[0]) : ''));

    // Already columnar object with typed array fields
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw[fields[0]] !== undefined) {
        return raw;
    }

    // 2D matrix format (written by sleap-io.js with field_names attribute)
    // h5wasm returns a flat TypedArray for shape [N, M] datasets
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.length > 0
        && ds.shape && ds.shape.length === 2) {
        var numCols = ds.shape[1];
        var numRows = ds.shape[0];
        var data0 = {};
        for (var j0 = 0; j0 < fields.length && j0 < numCols; j0++) {
            var col = new Array(numRows);
            for (var r = 0; r < numRows; r++) {
                col[r] = raw[r * numCols + j0];
            }
            data0[fields[j0]] = col;
        }
        return data0;
    }

    // Helper: unwrap single-element TypedArrays from compound dataset reads
    function unwrap(v) {
        if (v && typeof v === 'object' && v.length === 1) return v[0];
        return v;
    }

    // Array of tuples (compound datasets return TypedArray members)
    if (Array.isArray(raw) && raw.length > 0 && Array.isArray(raw[0])) {
        var data = {};
        for (var j = 0; j < fields.length; j++) {
            data[fields[j]] = raw.map(function (row) { return unwrap(row[j]); });
        }
        return data;
    }

    // Array of objects
    if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === 'object' && raw[0][fields[0]] !== undefined) {
        var data2 = {};
        for (var k = 0; k < fields.length; k++) {
            var fld = fields[k];
            data2[fld] = raw.map(function (row) { return unwrap(row[fld]); });
        }
        return data2;
    }

    return null;
}

function readPoints(h5file, name, fields) {
    try {
        var ds = h5file.get(name);
        if (!ds) return null;

        if (ds.type === 'Group') {
            var result = {};
            for (var i = 0; i < fields.length; i++) {
                try {
                    var sub = h5file.get(name + '/' + fields[i]);
                    result[fields[i]] = sub ? sub.value : [];
                } catch (e) { result[fields[i]] = []; }
            }
            if (result.x && result.x.length > 0) return result;
            return null;
        }

        var fast = readCompoundColumnsFast(ds, fields);
        if (fast) return fast.x.length > 0 ? fast : null;

        var raw;
        try { raw = ds.value; } catch (e) {
            try { raw = ds.json_value; } catch (e2) { return null; }
        }
        if (!raw) return null;

        if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.x !== undefined) {
            return raw;
        }

        // 2D matrix format (flat TypedArray with shape [N, M])
        if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.length > 0
            && ds.shape && ds.shape.length === 2) {
            var numCols = ds.shape[1];
            var numRows = ds.shape[0];
            var data0 = {};
            for (var j0 = 0; j0 < fields.length && j0 < numCols; j0++) {
                var col = new Array(numRows);
                for (var r = 0; r < numRows; r++) {
                    col[r] = raw[r * numCols + j0];
                }
                data0[fields[j0]] = col;
            }
            if (data0.x && data0.x.length > 0) return data0;
            return null;
        }

        // Helper: unwrap single-element TypedArrays from compound dataset reads
        function unwrap(v) {
            if (v && typeof v === 'object' && v.length === 1) return v[0];
            return v;
        }

        if (Array.isArray(raw) && raw.length > 0 && Array.isArray(raw[0])) {
            var data = {};
            for (var j = 0; j < fields.length; j++) {
                data[fields[j]] = raw.map(function (row) { return unwrap(row[j]); });
            }
            return data;
        }

        if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === 'object' && raw[0].x !== undefined) {
            var data2 = {};
            for (var k = 0; k < fields.length; k++) {
                var fld = fields[k];
                data2[fld] = raw.map(function (row) { return unwrap(row[fld]); });
            }
            return data2;
        }
    } catch (e) { /* no dataset */ }
    return null;
}
