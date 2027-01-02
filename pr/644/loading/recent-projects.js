/**
 * recent-projects.js - The files and folders opened lately, for File ▸ Open Recent
 * (`ui/open-recent.js`).
 *
 * A web page never learns a file's path. What it can keep is the handle a picker gave it, and
 * IndexedDB stores handles across visits, so the list is those handles. Opening one again
 * needs the browser's permission, asked in the click. A browser without the file pickers
 * gives no handles, and has no list (`whyNoRecents`).
 *
 * An entry is its file or folder (`isSameEntry`), never its name. The list stays in this
 * browser: nothing about it goes into a project file.
 *
 * `noteRecent` never throws and nothing waits for it: a load or a save must not fail over it.
 *
 * No page code: the rules at the top run in Node (`tests/test-recent-projects.mjs`).
 *
 * @module recent-projects
 */
import { browserTooOld, versionLabel, OLDEST_CHROMIUM } from '../import-export/older-saves.js?v=2ab0342b8fb9';
import { fileSystemAccessHint, hasFileSystemAccess } from '../ui/browser-hints.js?v=2ab0342b8fb9';

export const MAX_RECENT = 10;

/**
 * How an entry is opened again: a project file, or the folder loader it was opened with (the
 * Session Folder Wizard's setting may have changed since).
 */
const WHAT = {
    'file': 'Project file',
    'per-camera': 'Session folder',
    'single-slp': 'Session folder',
    'multi-session': 'Multi-session folder',
};

const DATABASE = 'lucid-recent-projects';
const STORE = 'recent';

// ============================================
// The list (pure)
// ============================================

/** Newest first, and which of them no longer fit. */
export function keepNewest(entries, max = MAX_RECENT) {
    const sorted = [...entries].sort((a, b) => b.usedAt - a.usedAt);
    return { keep: sorted.slice(0, max), drop: sorted.slice(max) };
}

function sessionsText(names) {
    if (!names || names.length === 0) return '';
    return names.length === 1 ? names[0] : names[0] + ' and ' + (names.length - 1).toLocaleString('en-US') + ' more';
}

/**
 * What the menu shows for each entry. Two files of one name (every recording's `labels.slp`)
 * would read the same, as a page can't tell their folders: those also show their session.
 * @returns {Array<{entry: Object, name: string, detail: string, when: string, title: string}>}
 */
export function recentRows(entries, now) {
    return entries.map((entry) => {
        const twin = entries.some((o) => o !== entry && o.name === entry.name);
        const sessions = sessionsText(entry.sessions);
        const when = versionLabel(entry.usedAt, now);
        return {
            entry,
            name: entry.name,
            detail: entry.how !== 'file' ? 'folder' : twin ? sessions : '',
            when,
            title: WHAT[entry.how] + ' ' + entry.name + (sessions ? ' (' + sessions + ')' : '') + '. Last used: ' + when,
        };
    });
}

/** Why this browser can keep no list, for the menu; '' when it can. */
export function whyNoRecents() {
    if (!hasFileSystemAccess()) {
        return fileSystemAccessHint() || 'This browser can\'t open a file again by itself. Chrome and Edge can.';
    }
    // Storing a handle takes some older versions down (`OLDEST_CHROMIUM`).
    if (browserTooOld(navigator.userAgent)) return 'Needs Chrome or Edge ' + OLDEST_CHROMIUM + ' or later.';
    return '';
}

// ============================================
// Storage
// ============================================

function request(r) {
    return new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
    });
}

/** Run `work(store)` in one transaction; resolves once it is on disk. */
async function inStore(mode, work) {
    const opening = indexedDB.open(DATABASE, 1);
    opening.onupgradeneeded = () => { opening.result.createObjectStore(STORE, { keyPath: 'id' }); };
    const db = await request(opening);
    try {
        const tx = db.transaction(STORE, mode);
        const ended = new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onabort = tx.onerror = () => reject(tx.error);
        });
        ended.catch(() => {});   // `work` may throw first
        const result = await work(tx.objectStore(STORE));
        await ended;
        return result;
    } finally {
        db.close();
    }
}

/** One tab at a time: an entry is looked up before it is written, and no transaction spans that. */
function exclusively(work) {
    return navigator.locks ? navigator.locks.request(DATABASE, work) : work();
}

async function sameEntry(entries, handle) {
    for (const e of entries) {
        try { if (await e.handle.isSameEntry(handle)) return e; } catch (err) { /* not a handle to compare */ }
    }
    return null;
}

/**
 * Put a file or folder at the top of the list. Call it once the project is open, or saved.
 * @param {{how: string, handle: FileSystemHandle, sessions?: string[]}} item - `how`: a key of `WHAT`
 * @returns {Promise<boolean>} whether it is on the list
 */
export async function noteRecent(item) {
    try {
        if (!item.handle || whyNoRecents()) return false;
        await exclusively(async () => {
            const entries = await inStore('readonly', (store) => request(store.getAll()));
            const known = await sameEntry(entries, item.handle);
            const entry = {
                id: known ? known.id : crypto.randomUUID(),
                how: item.how, name: item.handle.name, handle: item.handle,
                sessions: (item.sessions || []).filter(Boolean), usedAt: Date.now(),
            };
            const { drop } = keepNewest([entry, ...entries.filter((e) => e !== known)]);
            await inStore('readwrite', (store) => {
                store.put(entry);
                for (const e of drop) store.delete(e.id);
            });
        });
        return true;
    } catch (err) {
        console.warn('[recent] not remembered:', err);
        return false;
    }
}

/** @returns {Promise<Array<{id, how, name, handle, sessions: string[], usedAt: number}>>} newest first */
export async function listRecent() {
    if (whyNoRecents()) return [];
    return keepNewest(await inStore('readonly', (store) => request(store.getAll()))).keep;
}

export function forgetRecent(id) {
    return exclusively(() => inStore('readwrite', (store) => { store.delete(id); }));
}

export function clearRecent() {
    return exclusively(() => inStore('readwrite', (store) => { store.clear(); }));
}
