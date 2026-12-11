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

import { state, viewport3d } from './app-state.js?v=e76d23005fbd';
import { planeModel, refreshPlanePanel, syncPlanes3D, redraw } from './plane-definition.js?v=e76d23005fbd';
import { setStatus, markDirty } from '../import-export/save-load.js?v=e76d23005fbd';
import { downloadBytes } from '../import-export/file-io.js?v=e76d23005fbd';
import { planeMetadataConflict } from '../import-export/plane-metadata.js?v=e76d23005fbd';
import { setInfoTip, ICON_INFO } from './info-tip.js?v=e76d23005fbd';
import { activeViewFrame } from './view-frame-3d.js?v=e76d23005fbd';
import { addCageToModel, cageFileFromModel, cageFileText, cagePlaneMetadata } from '../pose/cage-planes.js?v=e76d23005fbd';
import { readCage } from '../pose/cage-file.js?v=e76d23005fbd';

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
 * Save Define Planes as the session's campy cage (see the module note).
 * -> {name, where: 'folder'|'download', file} or null when it could not be
 * made (the status says why).
 */
export async function saveCampyCage() {
    var session = state.session;
    if (!session) { setStatus('Open a session first', 'warning'); return null; }
    var model = planeModel();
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
        + Math.round(file.height) + ' high, ' + file.points.length + ' points, ' + file.planes.length + ' planes';
    if (file.corners.length !== 4) msg += ' — the floor has ' + file.corners.length + ' corners; the 3D view and mirrors use a floor of 4';
    setStatus(msg, file.corners.length !== 4 ? 'warning' : 'success');
    return { name: name, where: where, file: file };
}
