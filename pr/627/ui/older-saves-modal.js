/**
 * ui/older-saves-modal.js — File ▸ Older Saves…: the project files that saves replaced
 * (`import-export/older-saves.js`), to open again, copy out, or delete.
 *
 * Open loads a version as an UNSAVED project still tied to the project's own file. Nothing
 * on disk changes until the next Save, and that Save keeps the version it replaces, so
 * going back can itself be undone.
 *
 * The open project comes first, then the others: a project moved or renamed since is no
 * longer the same file, and its versions are under the name it had.
 */

import { state } from './app-state.js?v=9ea7bce7d769';
import { handleLoadProject, markDirty, setStatus } from '../import-export/save-load.js?v=9ea7bce7d769';
import {
    listOlderSaves, readOlderSave, deleteOlderSave, holdOpenVersion, releaseOpenVersion, versionLabel, sizeText, browserTooOld,
    KEEP_LAST, KEEP_DAYS, TOTAL_LIMIT, OLDEST_CHROMIUM,
} from '../import-export/older-saves.js?v=9ea7bce7d769';

/** The version the open project was read from: its images may still come from it. */
var opened = { id: null, file: null };

/** "project (Dec 24, 5.31 PM).slp": a colon is not allowed in a file name on Windows. */
function copyName(project, version) {
    var d = new Date(version.savedAt);
    var when = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ', ' +
        d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(':', '.').replace(/\s/g, ' ');
    return project.name.replace(/(\.pkg)?\.slp$/i, '') + ' (' + when + ')' + (/\.pkg\.slp$/i.test(project.name) ? '.pkg.slp' : '.slp');
}

/** The project's own file as the next Save's target, if the browser may still write to it. */
async function writableHandle(project) {
    if (project.open) return state.slpFileHandle;
    var h = project.handle;
    try {
        if (await h.queryPermission({ mode: 'readwrite' }) === 'granted') return h;
        return await h.requestPermission({ mode: 'readwrite' }) === 'granted' ? h : null;
    } catch (e) {
        // Files in the browser's private storage have no permission to ask for (tests).
        return typeof h.queryPermission === 'function' ? null : h;
    }
}

/**
 * Open a version. Call it from the click: the browser may ask to let LUC3D edit the file.
 * @returns {Promise<boolean>} whether it is open
 */
export async function openOlderSave(project, version) {
    var when = versionLabel(version.savedAt, Date.now());
    var own = state.slpFileHandle;
    var handle = await writableHandle(project);
    var file = await readOlderSave(version, project.name);
    var result = await handleLoadProject(file, handle);
    if (result === false || !state.session || (handle && state.slpFileHandle !== handle)) return false;   // the load has said why
    // As the File menu does: images no session holds would go with the next save.
    if (state.embeddedImagesLeftOut > 0) state.slpFileHandle = null;
    opened = { id: version.id, file: file };
    await holdOpenVersion(version);
    // With no save target, the next Save asks where, and this project's own file may be picked.
    state.projectOrigin = { file: file, handle: project.open ? own : project.handle };
    markDirty();
    setStatus('Opened ' + project.name + ' as saved ' + when + '. The file itself has not changed: ' +
        (state.slpFileHandle ? 'Save puts this version back, and keeps the one it replaces.' : 'Save asks where to write this version.'), 'success');
    return true;
}

/** Write a version to a file the person picks. Call it from the click. */
async function copyOut(project, version) {
    var name = copyName(project, version);
    var file = readOlderSave(version, name);
    file.catch(function () {});   // reported below
    if (!window.showSaveFilePicker) {
        var url = URL.createObjectURL(await file);
        var a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        return 'Downloaded ' + name;
    }
    var target = await window.showSaveFilePicker({
        suggestedName: name, types: [{ description: 'SLEAP Labels', accept: { 'application/x-hdf5': ['.slp'] } }],
    });
    var writable = await target.createWritable();
    try {
        await writable.write(await file);
        await writable.close();
    } catch (err) {
        try { await writable.abort(); } catch (e) { /* closed already */ }
        throw err;
    }
    return 'Saved a copy as ' + target.name;
}

/** Show the list. @returns {Promise<void>} once it is on screen */
export async function showOlderSavesModal() {
    if (document.querySelector('.older-saves-modal')) return;
    var overlay = document.createElement('div');
    overlay.className = 'multi-frame-modal-overlay';
    var modal = document.createElement('div');
    modal.className = 'multi-frame-modal older-saves-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'olderSavesTitle');

    function add(parent, tag, cls, text) {
        var el = document.createElement(tag);
        if (cls) el.className = cls;
        if (text) el.textContent = text;
        parent.appendChild(el);
        return el;
    }
    add(modal, 'h3', '', 'Older saves').id = 'olderSavesTitle';
    add(modal, 'p', '', 'When you save, LUC3D keeps the file it replaces: the last ' + KEEP_LAST +
        ', and the last one of each of the last ' + KEEP_DAYS + ' days you saved on. They are in this browser, on this computer; ' +
        'clearing the site\'s data deletes them.');
    var list = add(modal, 'div', 'older-saves-list');
    var message = add(modal, 'div', 'modal-error');
    message.id = 'olderSavesError';
    var actions = add(modal, 'div', 'modal-actions');
    var used = add(actions, 'span', 'older-saves-used');
    var closeBtn = add(actions, 'button', '', 'Close');
    closeBtn.id = 'olderSavesClose';
    overlay.appendChild(modal);

    var busy = false;
    function close() {
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
    }
    function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!busy) close(); }
    }
    document.addEventListener('keydown', onKey, true);
    closeBtn.addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay && !busy) close(); });

    // One action at a time; a failure is said in the dialog, which stays open.
    async function act(run) {
        if (busy) return;
        busy = true;
        message.textContent = '';
        try { await run(); } catch (err) {
            if (!err || err.name !== 'AbortError') {
                console.error('[older-saves]', err);
                message.textContent = (err && err.message) || String(err);
            }
        } finally { busy = false; }
    }

    async function refresh() {
        var found = await listOlderSaves(state.slpFileHandle);
        list.textContent = '';
        used.textContent = found.bytes > 0 ? 'Using ' + sizeText(found.bytes) + ' of at most ' + TOTAL_LIMIT / 1e9 + ' GB' : '';
        if (found.projects.length === 0) {
            add(list, 'p', 'older-saves-empty', browserTooOld(navigator.userAgent)
                ? 'None. Keeping them needs Chrome or Edge ' + OLDEST_CHROMIUM + ' or later.'
                : window.showSaveFilePicker ? 'None yet. The first one is kept the next time you save over a project file.'
                : 'None. This browser downloads a new file at each save, so your older saves are in your downloads folder.');
        }
        found.projects.forEach(function (project) {
            add(list, 'div', 'older-saves-project', project.name + (project.open ? ' (open now)' : ''));
            project.versions.forEach(function (version) {
                var when = versionLabel(version.savedAt, Date.now());
                var row = add(list, 'div', 'older-saves-row');
                row.dataset.id = version.id;
                add(row, 'span', 'older-saves-when', when);
                add(row, 'span', 'older-saves-size', sizeText(version.bytes));
                function button(text, title, run) {
                    var b = add(row, 'button', '', text);
                    b.title = title;
                    b.setAttribute('aria-label', text.replace('…', '') + ': ' + project.name + ', ' + when);
                    b.addEventListener('click', function () { act(run); });
                    return b;
                }
                button('Open', 'Open this version. Your file changes only when you save.', async function () {
                    if (state.isSaving) throw new Error('Wait for the save to finish.');
                    if (state.isDirty && !confirm('Unsaved changes will be lost. Open the version saved ' + when + '?')) return;
                    close();   // the load has its own dialogs, keys and status
                    try { await openOlderSave(project, version); } catch (err) {
                        console.error('[older-saves]', err);
                        setStatus('Could not open the older save: ' + ((err && err.message) || err), 'error');
                    }
                });
                button('Save a Copy…', 'Write this version to a file you choose', async function () {
                    setStatus(await copyOut(project, version), 'success');
                });
                var inUse = opened.id === version.id && !!state.projectOrigin && state.projectOrigin.file === opened.file;
                var del = button('Delete', inUse ? 'This version is open' : 'Delete this version for good', async function () {
                    if (!confirm('Delete the version of ' + project.name + ' saved ' + when + '? This cannot be undone.')) return;
                    if (opened.id === version.id) await releaseOpenVersion();   // another project was opened since
                    var gone = await deleteOlderSave(version);
                    await refresh();
                    if (!gone) throw new Error('That version is open in another tab.');
                });
                del.disabled = inUse;
            });
        });
    }

    document.body.appendChild(overlay);
    closeBtn.focus();
    try { await refresh(); } catch (err) {
        console.error('[older-saves]', err);
        message.textContent = 'The older saves could not be read: ' + ((err && err.message) || err);
    }
}
