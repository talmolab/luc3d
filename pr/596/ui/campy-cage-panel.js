// ui/campy-cage-panel.js — the Define Planes panel's "campy cage" section: the
// cage file campy and LUC3D share (`<calibration>.cage.json`, version 2,
// pose/cage-file.js), opened as nodes and planes and saved back.
//
// - **Open cage** (shown only while the session has a cage,
//   `session.campyCage`, read at load by `adoptCampyCage`, re-based onto its
//   cameras) ADDS the cage's nodes, planes, per-view 2D and a "cage" mesh
//   object to Define Planes (`addCageToModel`): never on load, only on this
//   click. A cage already open under the same ids and names
//   (`planeMetadataConflict` finds nothing to add) changes nothing.
// - **Save as campy cage** writes every node with a 3D position and every
//   plane, the session's cameras and the box made again from the floor plane
//   (`cageFileFromModel`). Into the opened folder beside the calibration when
//   the folder's handle allows it (the earlier file kept as `.old`, as campy
//   does), else as a download. The session's cage then is the saved one, so
//   the 3D view stands on its floor.
//
// Imports ui/plane-definition.js, which calls `setupCampyCagePanel` and
// `refreshCampyCagePanel`; nothing runs at import time, so the cycle is safe.

import { state, viewport3d } from './app-state.js?v=184fe74b2e70';
import { planeModel, refreshPlanePanel, syncPlanes3D, redraw } from './plane-definition.js?v=184fe74b2e70';
import { setStatus, markDirty } from '../import-export/save-load.js?v=184fe74b2e70';
import { downloadBytes } from '../import-export/file-io.js?v=184fe74b2e70';
import { planeMetadataConflict } from '../import-export/plane-metadata.js?v=184fe74b2e70';
import { setInfoTip, ICON_INFO } from './info-tip.js?v=184fe74b2e70';
import { activeViewFrame } from './view-frame-3d.js?v=184fe74b2e70';
import { addCageToModel, cageFileFromModel, cageFileText, cagePlaneMetadata } from '../pose/cage-planes.js?v=184fe74b2e70';
import { readCage, floorPlane } from '../pose/cage-file.js?v=184fe74b2e70';
import { cornerSaveProblem } from '../pose/plane-corner-check.js?v=184fe74b2e70';
import { triangulatePoints } from '../pose/triangulation.js?v=184fe74b2e70';

/** The section's explanation (its ⓘ). */
export const CAMPY_CAGE_INFO = 'The cage file campy and LUC3D share (calibration.cage.json): open it as nodes and planes, '
    + 'or save your floor and walls as one, beside the calibration.';

/** The cage file's name for a calibration file name: `calibration.toml` -> `calibration.cage.json`. */
export function cageFileNameFor(calibrationName) {
    var base = String(calibrationName || 'calibration').replace(/^.*\//, '');
    return base.replace(/\.[^.]*$/, '') + '.cage.json';
}

/** Show the Open button only while the active session has a cage. */
export function refreshCampyCagePanel() {
    var open = document.getElementById('btnOpenCampyCage');
    if (open) open.style.display = state.session && state.session.campyCage ? '' : 'none';
    var save = document.getElementById('btnSaveCampyCage');
    if (save) save.disabled = !state.session || !planeModel().planes.length;
}

/** Wire the section's buttons and ⓘ (once, from `setupPlaneDefinition`). */
export function setupCampyCagePanel() {
    var info = document.getElementById('campyCageInfo');
    if (info) { info.innerHTML = ICON_INFO; setInfoTip(info, CAMPY_CAGE_INFO); }
    var open = document.getElementById('btnOpenCampyCage');
    if (open) open.addEventListener('click', openCampyCage);
    var save = document.getElementById('btnSaveCampyCage');
    if (save) save.addEventListener('click', function () { saveCampyCage(); });
    refreshCampyCagePanel();
}

/**
 * Open the active session's campy cage in Define Planes (see the module note).
 * -> the `addCageToModel` result, or null when nothing was added.
 */
export function openCampyCage() {
    var session = state.session;
    var cage = session && session.campyCage;
    if (!cage) { setStatus('This session has no campy cage to open', 'warning'); return null; }
    var model = planeModel();
    var empty = !model.pool.size && !model.planes.length;
    if (!empty && !planeMetadataConflict(cagePlaneMetadata(cage, session.cameras))) {
        setStatus('The campy cage is already open in Define Planes', 'warning');
        return null;
    }
    var got = addCageToModel(model, cage, session.cameras);
    markDirty();
    refreshPlanePanel();
    syncPlanes3D();
    redraw();
    var msg = 'Opened the campy cage: ' + got.nodes + ' nodes, ' + got.planes + ' planes, clicked in '
        + (got.views.length ? got.views.length + ' view(s)' : 'no view') + ', grouped as the mesh object "cage"';
    if (got.renumbered) msg += ' (beside this project\'s own, so some ids are new)';
    if (got.dropped.length) msg += ' — its clicks in ' + got.dropped.join(', ') + ' are not shown: this session has no such camera';
    setStatus(msg, got.dropped.length ? 'warning' : 'success');
    return got;
}

// The folder the calibration is in, inside the opened folder: walk
// `relPath`'s folders (its first part is the opened folder's own name).
async function calibrationFolder(root, relPath) {
    var parts = String(relPath || '').split('/').filter(Boolean);
    parts.pop();
    if (parts.length && parts[0] === root.name) parts.shift();
    var dir = root;
    for (var i = 0; i < parts.length; i++) dir = await dir.getDirectoryHandle(parts[i]);
    return dir;
}

async function writeText(dir, name, text) {
    var fh = await dir.getFileHandle(name, { create: true });
    var w = await fh.createWritable();
    try {
        await w.write(text);
        await w.close();
    } catch (e) {
        try { await w.abort(); } catch (e2) { /* already closed */ }
        throw e;
    }
}

/**
 * Write `text` as `name` beside the calibration in the session's opened
 * folder, keeping an earlier file as `<name>.old`. -> true when written;
 * false when the folder is not there to write to (no handle, no permission).
 */
async function writeBesideCalibration(session, name, text) {
    var root = session && session._recordingFolder;
    if (!root || !session.calibrationFilePath || typeof root.getDirectoryHandle !== 'function') return false;
    if (typeof root.queryPermission === 'function') {
        var perm = await root.queryPermission({ mode: 'readwrite' });
        if (perm !== 'granted' && typeof root.requestPermission === 'function') perm = await root.requestPermission({ mode: 'readwrite' });
        if (perm !== 'granted') return false;
    }
    var dir = await calibrationFolder(root, session.calibrationFilePath);
    var before = null;
    try { before = await (await (await dir.getFileHandle(name)).getFile()).text(); } catch (e) { before = null; }
    if (before !== null && before !== text) await writeText(dir, name + '.old', before);
    await writeText(dir, name, text);
    return true;
}

/**
 * Every plane node without 3D (a 2D drag clears it) solved again from its
 * clicks, where it has them in 2+ views: undistorted, DLT, then the node's
 * plane lock (`constrainPoint3dForNode`). Only those nodes: a plane's other
 * nodes keep their 3D (a cage's tops have none to solve from).
 * -> {solved: names, missing: [{name, views}]} (`views`: how many clicks).
 */
export function solveCageNodesWithout3d(model, cameras) {
    var out = { solved: [], missing: [] };
    var inPlane = new Set();
    model.planes.forEach(function (p) { p.nodeIds.forEach(function (id) { inPlane.add(id); }); });
    model.pool.nodes.forEach(function (node) {
        if (!inPlane.has(node.id) || node.hasPoint3d()) return;
        var pi = model.pool.indexOf(node.id);
        var obs = [], P = [];
        (cameras || []).forEach(function (cam) {
            var inst = model.getInstance(cam.name);
            if (!inst || !inst.hasPoint(pi) || inst.isNodeDerived(pi) || inst.isNodeNulled(pi) || !cam.projectionMatrix) return;
            var raw = inst.getPoint(pi);
            obs.push(cam.undistortPoint ? cam.undistortPoint(raw) : raw);
            P.push(cam.projectionMatrix);
        });
        if (obs.length >= 2) {
            var flat = triangulatePoints([obs], P);
            var X = [flat[0], flat[1], flat[2]];
            if (X.every(isFinite)) {
                var c = model.constrainPoint3dForNode(node.id, X);
                if (node.setPoint3d(c || X)) { out.solved.push(node.name); return; }
            }
        }
        out.missing.push({ name: node.name, views: obs.length });
    });
    return out;
}

/**
 * The floor's corners whose clicked views disagree (campy refuses to save
 * those): one line per corner (`cornerSaveProblem`, 12 px, naming the views
 * that are off). Clicks are the non-derived, non-off 2D of each camera.
 * -> [string]
 */
export function cageFloorProblems(model, cameras) {
    var floor = floorPlane(model.planes);
    if (!floor) return [];
    var out = [];
    floor.nodeIds.forEach(function (id) {
        var node = model.pool.getNode(id), pi = model.pool.indexOf(id);
        if (!node || pi < 0) return;
        var obs = [];
        (cameras || []).forEach(function (cam) {
            var inst = model.getInstance(cam.name);
            if (!inst || !inst.hasPoint(pi) || inst.isNodeDerived(pi) || inst.isNodeNulled(pi) || !cam.projectionMatrix) return;
            obs.push({ name: cam.name, camera: cam, xy: inst.getPoint(pi) });
        });
        var problem = cornerSaveProblem(node.name, obs);
        if (problem) out.push(problem);
    });
    return out;
}

/** 'n thing' or 'n things'. */
function count(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

/**
 * Save Define Planes as the session's campy cage (see the module note).
 * -> {name, where: 'folder'|'download', file} or null when it could not be
 * made (the status says why).
 */
export async function saveCampyCage() {
    var session = state.session;
    if (!session) { setStatus('Open a session first', 'warning'); return null; }
    var model = planeModel();
    // A corner dragged in 2D has lost its 3D; the file would leave it out
    // (a 3-corner floor). Solve it from its clicks, or say which to click.
    var solved = solveCageNodesWithout3d(model, session.cameras || []);
    if (solved.solved.length) { syncPlanes3D(); redraw(); }
    if (solved.missing.length) {
        var m = solved.missing.map(function (x) {
            return x.name + ' has no 3D: click it in ' + (x.views ? 'a second view' : 'two views');
        });
        setStatus('Cage not saved: ' + m.join('; '), 'error');
        return null;
    }
    // A corner whose views disagree would raise the file's reproj_px and so
    // loosen campy's own check of the cage: campy refuses it, and so does this.
    var problems = cageFloorProblems(model, session.cameras || []);
    if (problems.length) {
        setStatus('Cage not saved: ' + problems.join('; '), 'error');
        return null;
    }
    var file;
    try {
        file = cageFileFromModel(model, model.placements, session.cameras || [], {
            margin: session.campyCage && session.campyCage.margin,
        });
    } catch (e) {
        setStatus('Cage not saved: ' + e.message + '. Name a plane floor (or Ground) and triangulate its corners.', 'error');
        return null;
    }
    var text = cageFileText(file);
    var name = cageFileNameFor(session.calibrationFilePath);
    var where = 'download';
    try {
        if (await writeBesideCalibration(session, name, text)) where = 'folder';
    } catch (e) {
        console.warn('[campy] could not write ' + name + ' in the folder, downloading it instead:', e);
    }
    if (where === 'download') downloadBytes(new TextEncoder().encode(text), name, 'application/json');
    session.campyCage = readCage(text);
    if (viewport3d && viewport3d.setViewFrame) viewport3d.setViewFrame(activeViewFrame());
    refreshCampyCagePanel();
    var msg = (where === 'folder' ? 'Saved ' + name + ' beside ' + String(session.calibrationFilePath).replace(/^.*\//, '')
        : 'Downloaded ' + name + ' (put it beside the calibration)') + ': ' + file.corners.length + ' corners, '
        + Math.round(file.height) + ' high, ' + count(file.points.length, 'point') + ', ' + count(file.planes.length, 'plane');
    if (file.corners.length !== 4) msg += ' — the floor has ' + file.corners.length + ' corners; the 3D view and mirrors use a floor of 4';
    setStatus(msg, file.corners.length !== 4 ? 'warning' : 'success');
    return { name: name, where: where, file: file };
}
