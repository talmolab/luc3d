/**
 * points-h5.js — File ▸ Export 3D Points (H5) and Export Reprojections (H5):
 * `buildPoints3dH5` and `buildReprojH5`, with the track axis they share
 * (`reprojTrackAxis`) and the h5wasm they write with (`initH5wasm`, the one way
 * to the page's `h5wasm`, which it guards).
 *
 * DOM-free, so the command-line LUCID (cli/track.mjs `--save`) writes the same
 * files as the app: moved unchanged out of ./file-io.js, which re-exports them.
 * h5wasm is the global `h5wasm` (the page's `<script>` of
 * lib/h5wasm/h5wasm.iife.js; cli/node-platform.mjs runs the same script).
 *
 * Depends on: pose/pose-data.js, pose/triangulation-core.js,
 * loading/h5-status-guard.js
 */

import { hasPoint3d, points3dNodeCount } from '../pose/pose-data.js';
import { reprojectPointsCamera } from '../pose/triangulation-core.js';
import { guardH5Status } from '../loading/h5-status-guard.js';

// ============================================
// h5wasm initialization
// ============================================

/** @type {Promise|null} */
let _h5wasmReady = null;

/**
 * Initialize h5wasm (loads WASM binary once). The one way to `window.h5wasm`, because
 * it is what guards it (`loading/h5-status-guard.js`).
 * @returns {Promise<Object>} The h5wasm module
 */
export async function initH5wasm() {
    if (typeof h5wasm === 'undefined') {
        throw new Error('h5wasm script not loaded — check CDN script tag');
    }
    if (!_h5wasmReady) {
        // Add timeout so we don't hang forever
        _h5wasmReady = Promise.race([
            h5wasm.ready,
            new Promise(function(_, reject) {
                setTimeout(function() { reject(new Error('h5wasm init timed out (15s)')); }, 15000);
            })
        ]).then(function() { guardH5Status(h5wasm); });
    }
    await _h5wasmReady;
    return h5wasm;
}

/**
 * Read file bytes from the h5wasm virtual filesystem and return as Blob.
 * @param {string} filename
 * @returns {Blob}
 */
export function h5FileToBlob(filename) {
    var bytes = h5wasm.FS.readFile(filename);
    return new Blob([bytes], { type: 'application/x-hdf5' });
}

/** A group's row on the track axis (`reprojTrackAxis`), or -1 if it has none. */
export function trackAxisRow(group, idIndex, nTracks) {
    var t = idIndex ? idIndex.get(group.identityId) : group.identityId;
    return (t == null || t < 0 || t >= nTracks) ? -1 : t;
}

/**
 * The frames the 3D export writes, sorted: those with a group that has 3D and
 * a row on the track axis.
 */
export function points3dExportFrames(session, axis) {
    const nTracks = axis.names.length;
    const out = [];
    for (const [frameIdx, groups] of session.instanceGroups) {
        if (!groups) continue;
        for (const group of groups) {
            if (group.points3d && trackAxisRow(group, axis.index, nTracks) >= 0) { out.push(frameIdx); break; }
        }
    }
    return out.sort(function (a, b) { return a - b; });
}

/** One frame's 3D into `buf` at `base` (layout: track, node, xyz); missing nodes stay as they are (NaN). */
export function fillPoints3dFrame(buf, base, groups, idIndex, nTracks, nNodes) {
    if (!groups) return;
    for (const group of groups) {
        const t = trackAxisRow(group, idIndex, nTracks);
        if (t < 0 || !group.points3d) continue;
        const pts = group.points3d;
        const n = Math.min(nNodes, points3dNodeCount(pts));
        const tbase = base + t * nNodes * 3;
        for (let k = 0; k < n; k++) {
            // A partly-NaN triple is a missing node (`hasPoint3d`).
            if (!hasPoint3d(pts, k)) continue;
            buf[tbase + k * 3] = pts[k * 3];
            buf[tbase + k * 3 + 1] = pts[k * 3 + 1];
            buf[tbase + k * 3 + 2] = pts[k * 3 + 2];
        }
    }
}

// ============================================
// Points3d HDF5 export (in-browser)
// ============================================

/**
 * Build a points3d.h5 HDF5 file as a Blob.
 * Ports json_to_h5.py logic to JavaScript using h5wasm.
 * `points_3d` (n_frames, n_tracks, n_nodes, 3) and `reprojection_error`
 * (n_frames, n_tracks, n_nodes), float64, NaN = none; n_frames = the frames
 * with 3D, n_tracks = the identities (`reprojTrackAxis`).
 *
 * Written in windows of frames into chunked, gzip-1 datasets, like
 * `buildReprojH5`: building both arrays at once (and boxed per node first)
 * took a lazily opened 135,219-frame project from 2.3 to 3.8 GB of heap.
 *
 * @param {Session} session
 * @param {Object} [opts]
 * @param {function(number, number): (Promise|void)} [opts.onProgress]
 *        (framesDone, nFrames), awaited after each window (paint the card here)
 * @returns {Promise<Blob>} The .h5 file as a Blob
 */
export async function buildPoints3dH5(session, opts) {
    opts = opts || {};
    const mod = await initH5wasm();
    const fname = 'export_points3d.h5';

    const axis = reprojTrackAxis(session);
    const trackNames = axis.names;
    const nodeNames = session.skeleton.nodes.slice();
    const frameIndices = points3dExportFrames(session, axis);
    const nFrames = frameIndices.length;
    const nTracks = trackNames.length;
    const nNodes = nodeNames.length;
    const perFrame = nTracks * nNodes;   // reprojection_error; points_3d is 3×
    const ptsTail = [nTracks, nNodes, 3];
    const errTail = [nTracks, nNodes];

    const f = new mod.File(fname, 'w');
    try {
        if (perFrame === 0 || nFrames === 0) {
            // Nothing to chunk (HDF5 chunks cannot have a zero dimension).
            f.create_dataset({name: 'points_3d', data: new Float64Array(0), shape: [nFrames].concat(ptsTail)});
            f.create_dataset({name: 'frame_indices', data: new Float64Array(frameIndices)});
            f.create_dataset({name: 'reprojection_error', data: new Float64Array(0), shape: [nFrames].concat(errTail)});
        } else {
            const chunkFrames = Math.min(nFrames, reprojChunkFrames(perFrame * 3));
            // A window is whole chunks, so no chunk is compressed twice.
            const winFrames = chunkFrames * Math.max(1, Math.floor(4194304 / (chunkFrames * perFrame * 3)));
            const ptsDs = createFramesDataset(f, 'points_3d', nFrames, ptsTail, chunkFrames);
            f.create_dataset({name: 'frame_indices', data: new Float64Array(frameIndices)});
            const errDs = createFramesDataset(f, 'reprojection_error', nFrames, errTail, chunkFrames);
            const ptsWin = new Float64Array(winFrames * perFrame * 3);
            // No per-node error is kept, so the error dataset is all NaN.
            const errWin = new Float64Array(winFrames * perFrame).fill(NaN);
            const ptsSel = [[0, 0], [0, nTracks], [0, nNodes], [0, 3]];
            const errSel = [[0, 0], [0, nTracks], [0, nNodes]];
            for (var w0 = 0; w0 < nFrames; w0 += winFrames) {
                var w1 = Math.min(nFrames, w0 + winFrames);
                var buf = ptsWin.subarray(0, (w1 - w0) * perFrame * 3);
                buf.fill(NaN);
                for (var fi = w0; fi < w1; fi++) {
                    fillPoints3dFrame(buf, (fi - w0) * perFrame * 3, session.instanceGroups.get(frameIndices[fi]),
                        axis.index, nTracks, nNodes);
                }
                ptsSel[0] = [w0, w1];
                ptsDs.write_slice(ptsSel, buf);
                errSel[0] = [w0, w1];
                errDs.write_slice(errSel, errWin.subarray(0, (w1 - w0) * perFrame));
                if (opts.onProgress) await opts.onProgress(w1, nFrames);
            }
        }
        f.create_dataset({name: 'track_names', data: trackNames});
        f.create_dataset({name: 'node_names', data: nodeNames});

        f.close();
        return h5FileToBlob(fname);
    } catch (err) {
        try { f.close(); } catch (e) { /* already closed */ }
        throw err;
    } finally {
        // The finished file is in the Blob; don't keep a copy in h5wasm's MEMFS.
        try { mod.FS.unlink(fname); } catch (e) { /* not there */ }
    }
}

/**
 * A float64 dataset of `nFrames` × `tail`, chunked by `chunkFrames` frames and
 * gzip-1, for writing in windows of frames with `write_slice`.
 */
function createFramesDataset(f, name, nFrames, tail, chunkFrames) {
    f.create_dataset({
        name: name,
        data: new Float64Array(0),
        shape: [0].concat(tail),
        maxshape: [null].concat(tail),
        chunks: [chunkFrames].concat(tail),
        dtype: '<d',   // not '<f8': h5wasm reads that as float32
        compression: 'gzip',
        compression_opts: 1,
    });
    const ds = f.get(name);
    ds.resize([nFrames].concat(tail));
    return ds;
}

// ============================================
// Reprojections HDF5 export (in-browser)
// ============================================

/**
 * Frames per HDF5 chunk of `reprojections`: as many as fit in ~1 MB of float64
 * (436 for 2 animals × 5 cameras × 15 nodes), at least one.
 */
export function reprojChunkFrames(perFrame) {
    return Math.max(1, Math.floor(131072 / Math.max(1, perFrame)));
}

/**
 * The `reprojections` track axis: one entry per identity (a group is placed by
 * its identity), in `session.identities` order; without identities, the
 * session's tracks as before. `index` maps an identity id to its position.
 */
export function reprojTrackAxis(session) {
    var ids = session.identities || [];
    if (ids.length > 0) {
        var index = new Map();
        ids.forEach(function (id, i) { index.set(id.id, i); });
        return { names: ids.map(function (id) { return id.name; }), index: index };
    }
    var names = session.tracks.slice();
    return { names: names, index: null };
}

/**
 * Build a reprojections.h5 HDF5 file as a Blob.
 * Contains 2D reprojected points per camera.
 * Shape: (n_frames, n_tracks, n_cameras, n_nodes, 2), float64, NaN = none;
 * n_tracks = the identities (`reprojTrackAxis`).
 *
 * Written in windows of frames into a chunked, gzip-1 dataset, so neither the
 * JS heap nor h5wasm's 2 GB heap ever holds the whole array: a 135,181-frame,
 * 5-camera recording built it as one 4.7 GB Float64Array (sized by every
 * tracklet instead of the identities) and failed. Values, shape and dtype are
 * what any HDF5 reader expects; only the storage is chunked.
 *
 * @param {Session} session
 * @param {Object} [opts]
 * @param {function(number, number): (Promise|void)} [opts.onProgress]
 *        (framesDone, nFrames), awaited after each window (paint the card here)
 * @returns {Promise<Blob>} The .h5 file as a Blob
 */
export async function buildReprojH5(session, opts) {
    opts = opts || {};
    const mod = await initH5wasm();
    const fname = 'export_reprojections.h5';

    const cameras = session.cameras;
    const nodeNames = session.skeleton.nodes;
    const axis = reprojTrackAxis(session);
    const trackNames = axis.names;
    const nCameras = cameras.length;
    const nNodes = nodeNames.length;
    const nTracks = trackNames.length;
    const cameraNames = cameras.map(function (c) { return c.name; });

    // Collect frames sorted
    const sortedFrameIndices = Array.from(session.instanceGroups.keys()).sort(function (a, b) { return a - b; });
    const nFrames = sortedFrameIndices.length;
    const perFrame = nTracks * nCameras * nNodes * 2;
    const tail = [nTracks, nCameras, nNodes, 2];

    const f = new mod.File(fname, 'w');
    try {
        if (perFrame === 0 || nFrames === 0) {
            // Nothing to chunk (HDF5 chunks cannot have a zero dimension).
            f.create_dataset({name: 'reprojections', data: new Float64Array(0), shape: [nFrames].concat(tail)});
        } else {
            const chunkFrames = Math.min(nFrames, reprojChunkFrames(perFrame));
            // A window is whole chunks, so no chunk is compressed twice.
            const winFrames = chunkFrames * Math.max(1, Math.floor(4194304 / (chunkFrames * perFrame)));
            const ds = createFramesDataset(f, 'reprojections', nFrames, tail, chunkFrames);
            const win = new Float64Array(winFrames * perFrame);
            const sel = [[0, 0], [0, nTracks], [0, nCameras], [0, nNodes], [0, 2]];
            for (var w0 = 0; w0 < nFrames; w0 += winFrames) {
                var w1 = Math.min(nFrames, w0 + winFrames);
                var buf = win.subarray(0, (w1 - w0) * perFrame);
                buf.fill(NaN);
                for (var fi = w0; fi < w1; fi++) {
                    fillReprojFrame(buf, (fi - w0) * perFrame, session.instanceGroups.get(sortedFrameIndices[fi]),
                        axis.index, nTracks, cameras, cameraNames, nNodes);
                }
                sel[0] = [w0, w1];
                ds.write_slice(sel, buf);
                if (opts.onProgress) await opts.onProgress(w1, nFrames);
            }
        }
        f.create_dataset({name: 'frame_indices', data: new Float64Array(sortedFrameIndices)});
        f.create_dataset({name: 'track_names', data: trackNames});
        f.create_dataset({name: 'node_names', data: nodeNames.slice()});
        f.create_dataset({name: 'camera_names', data: cameraNames});

        f.close();
        return h5FileToBlob(fname);
    } catch (err) {
        try { f.close(); } catch (e) { /* already closed */ }
        throw err;
    } finally {
        // The finished file is in the Blob; don't keep a copy in h5wasm's MEMFS.
        try { mod.FS.unlink(fname); } catch (e) { /* not there */ }
    }
}

/** One frame's groups into `buf` at `base` (layout: track, camera, node, xy). */
function fillReprojFrame(buf, base, groups, idIndex, nTracks, cameras, cameraNames, nNodes) {
    if (!groups) return;
    const nCameras = cameras.length;
    for (var group of groups) {
        var idIdx = trackAxisRow(group, idIndex, nTracks);
        if (idIdx < 0) continue;
        // A group's reprojections are derived and kept only for frames
        // that have been shown (Triangulate All stores none — see
        // `sweepTriangulateAllFrames` in pose/triangulation.js), so
        // project its stored 3D for the rest rather than skipping them.
        var stored = group.reprojections;
        if (!stored && points3dNodeCount(group.points3d) === 0) continue;
        for (var ci = 0; ci < nCameras; ci++) {
            var reprojPts = stored ? stored[cameraNames[ci]]
                : (cameras[ci].projectionMatrix ? reprojectPointsCamera(group.points3d, cameras[ci]) : null);
            if (!reprojPts) continue;
            var cbase = base + ((idIdx * nCameras + ci) * nNodes) * 2;
            for (var ni = 0; ni < Math.min(nNodes, reprojPts.length); ni++) {
                var rpt = reprojPts[ni];
                if (rpt) {
                    buf[cbase + ni * 2] = rpt[0];
                    buf[cbase + ni * 2 + 1] = rpt[1];
                }
            }
        }
    }
}
