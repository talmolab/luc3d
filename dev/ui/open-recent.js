/**
 * ui/open-recent.js — File ▸ Open Recent: the files and folders opened or saved lately
 * (`loading/recent-projects.js`), and the one way a project file is opened from its handle.
 *
 * A recent entry takes the place of the open project, a folder too, though File ▸ Load
 * Single Session Folder adds one: a click on a list says "open that". It asks first, and only
 * once the file or folder has been found, so a drive that is not connected costs nothing.
 */

import { state } from './app-state.js?v=d5386ee0ee25';
import { ensureNo3dImportBlockingLoad, handleLoadProject, setStatus } from '../import-export/save-load.js?v=d5386ee0ee25';
import {
    handleLoadMultiSession, handleLoadSessionFolderPerCamera, handleLoadSessionFolderSingleSlp,
} from '../loading/session-loader.js?v=d5386ee0ee25';
import {
    clearRecent, forgetRecent, listRecent, noteRecent, recentRows, whyNoRecents,
} from '../loading/recent-projects.js?v=d5386ee0ee25';

/**
 * The handle File ▸ Save may write back to for a file opened with
 * `showOpenFilePicker`: an `.slp` only (Save writes `.slp` bytes, so never over
 * a `.json` or an analysis `.h5`), else null.
 */
function saveTargetHandle(handle, file) {
    return file && /\.slp$/i.test(file.name) ? handle : null;
}

/**
 * Open a project file from its handle, and put it on the list once it is open.
 * @param {FileSystemFileHandle} handle
 * @param {(file: File, saveTarget: ?FileSystemFileHandle) => Promise} load - `handleLoadProject`,
 *   or `handleLoadSlpFile`
 * @returns {Promise<boolean>} whether it is open; the loader has said why not
 */
export async function openProjectFile(handle, load) {
    var before = state.session;
    var file = await handle.getFile();
    // The loader adopts the handle (File ▸ Save's target) only once it
    // replaces the open project: a cancelled load keeps the old one.
    // Awaited, so the embedded-images check below sees the new project.
    var result = await load(file, saveTargetHandle(handle, file));
    // Never a file with images no session holds: a save leaves them out, so it would
    // destroy them. The next Save asks where to save instead.
    if (state.embeddedImagesLeftOut > 0) state.slpFileHandle = null;
    if (result === false || !state.session || state.session === before) return false;
    await noteRecent({ how: 'file', handle: handle, sessions: state.sessions.map(function (s) { return s.name; }) });
    return true;
}

/** Whether the page may read it; asks when it must. Call it from the click. */
async function mayRead(handle) {
    // Files in the browser's private storage may have no permission to ask for (tests).
    if (typeof handle.queryPermission !== 'function') return true;
    return await handle.queryPermission({ mode: 'read' }) === 'granted'
        || await handle.requestPermission({ mode: 'read' }) === 'granted';
}

/** Throws when the file or folder can't be reached now. */
async function reach(handle) {
    if (handle.kind === 'file') { await handle.getFile(); return; }
    for await (var name of handle.keys()) { void name; break; }
}

/**
 * Open an entry of the list. Call it from the click: the browser may ask to let LUC3D read it.
 * @returns {Promise<boolean>} whether it is open
 */
export async function openRecent(entry) {
    if (state.isSaving) { setStatus('Wait for the save to finish', 'warning'); return false; }
    try {
        if (!(await mayRead(entry.handle))) {
            setStatus(entry.name + ' was not opened: the browser needs your permission to read it', 'warning');
            return false;
        }
        await reach(entry.handle);
    } catch (err) {
        console.warn('[recent] could not read ' + entry.name + ':', err);
        if (!err || err.name !== 'NotFoundError') {
            setStatus('Could not open ' + entry.name + ': ' + ((err && err.message) || err), 'error');
            return false;
        }
        // Left on the list unless the person says so: a drive may only be unplugged.
        var remove = confirm(entry.name + ' was not found. It may have been moved, renamed or deleted, ' +
            'or its drive may not be connected.\n\nRemove it from Open Recent?');
        if (remove) await forgetRecent(entry.id);
        setStatus(entry.name + ' was not found' + (remove ? '; removed from Open Recent' : ''), 'warning');
        return false;
    }
    if ((state.session || state.views.length > 0)
        && !confirm('Close the open project and open ' + entry.name + '? Changes you have not saved will be lost.')) return false;

    if (entry.how === 'file') return openProjectFile(entry.handle, handleLoadProject);

    if (!(await ensureNo3dImportBlockingLoad())) { setStatus('Load cancelled', 'warning'); return false; }
    var before = state.session;
    var opts = { replaceProject: true };
    // Each puts the folder back at the top of the list once it is open.
    if (entry.how === 'multi-session') await handleLoadMultiSession(entry.handle, opts);
    else if (entry.how === 'single-slp') await handleLoadSessionFolderSingleSlp(entry.handle, opts);
    else await handleLoadSessionFolderPerCamera(null, false, entry.handle, opts);
    return !!state.session && state.session !== before;
}

/** Fill the submenu from the list as it is now, which another tab may have changed. */
async function fill(menu, closeMenus) {
    var why = whyNoRecents();
    var rows = [];
    if (!why) {
        try { rows = recentRows(await listRecent(), Date.now()); } catch (err) {
            console.warn('[recent] could not read the list:', err);
            why = 'The list could not be read: ' + ((err && err.message) || err);
        }
    }
    menu.textContent = '';

    function add(parent, tag, cls, text) {
        var el = document.createElement(tag);
        el.className = cls;
        el.textContent = text;
        parent.appendChild(el);
        return el;
    }
    function item(cls, text, run) {
        var el = add(menu, 'div', 'menu-dropdown-item' + (cls ? ' ' + cls : ''), text);
        el.setAttribute('role', 'menuitem');
        el.addEventListener('click', function () {
            closeMenus();
            run().catch(function (err) {
                console.error('[recent]', err);
                setStatus('Open Recent: ' + ((err && err.message) || err), 'error');
            });
        });
        return el;
    }

    if (rows.length === 0) {
        add(menu, 'div', 'recent-none', why || 'Nothing yet. Projects and session folders you open or save are listed here.');
        return;
    }
    rows.forEach(function (row) {
        var el = item('recent-item', '', function () { return openRecent(row.entry); });
        el.title = row.title;
        add(el, 'span', 'recent-name', row.name);
        if (row.detail) add(el, 'span', 'recent-detail', row.detail);
        add(el, 'span', 'recent-when', row.when);
    });
    add(menu, 'div', 'menu-separator', '');
    item('', 'Clear List', async function () {
        await clearRecent();
        setStatus('Open Recent cleared', 'success');
    }).id = 'menuRecentClear';
}

/** Wire File ▸ Open Recent. @param {() => void} closeMenus */
export function setupOpenRecent(closeMenus) {
    var parent = document.getElementById('menuOpenRecent');
    var menu = document.getElementById('menuRecentSubmenu');
    // Read each time the File menu opens, before the pointer gets here.
    parent.closest('.menu-item').addEventListener('click', function () { fill(menu, closeMenus); });
}
