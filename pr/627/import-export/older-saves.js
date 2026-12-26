/**
 * older-saves.js - Keeps the project file that a Save is about to replace, so a saved mistake
 * can be undone the next day (File ▸ Older Saves…, `ui/older-saves-modal.js`).
 *
 * The copy goes into the browser's private storage (OPFS), whole, while the new file is being
 * built. It is the file as it was on disk, so the first save of a day keeps yesterday's last
 * one, whichever computer wrote it. An IndexedDB index lists the copies, with each project's
 * file handle: a project is its file, never its name.
 *
 * A save must not fail or wait because of any of this. `startKeeping` returns at once and
 * never throws; the save asks `settle()` just before it replaces the file, which waits
 * `GRACE_MS` at most; `commit()` returns the words for the status when nothing was kept; and
 * a save that runs out of room has the copy `makeWay()` and tries again (`isRoomError`). It
 * never deletes an older version for that: the room may be short on another disk, where that
 * would help nothing.
 *
 * No page code: the rules at the top run in Node (`tests/test-older-saves.mjs`).
 *
 * @module older-saves
 */

/** Kept for each project: the last saves, and the last save of each of the last days. */
export const KEEP_LAST = 3;
export const KEEP_DAYS = 5;
/** What all projects' copies may take together, and the largest file that is copied. */
export const TOTAL_LIMIT = 10e9;
export const FILE_LIMIT = 5e9;
/** The longest a save waits for a copy that is not finished. */
export const GRACE_MS = 500;

/**
 * Chromium 153 goes down, all of it, when an incognito window stores a file handle in
 * IndexedDB, which is how a project is recognised here. 156 and 159 do not (each tried on
 * macOS, as is the crash). A page can't tell that it is incognito, so older ones keep nothing.
 */
export const OLDEST_CHROMIUM = 156;

const DIRECTORY = 'older-saves';
const DATABASE = 'lucid-older-saves';
/** A copy with no entry in the index is left from a crash once it is this old. */
const STALE_AFTER_MS = 12 * 60 * 60 * 1000;

// ============================================
// What to keep (pure)
// ============================================

/** The local calendar day of a time, as a sortable number. */
export function dayOf(ms) {
    const d = new Date(ms);
    return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

/**
 * Which of ONE project's versions the rule no longer keeps. A plain "last few" would lose
 * yesterday's after a few saves today.
 * @param {Array<{id: string, savedAt: number, keptAt: number}>} versions - `savedAt`: when the
 *   file was last written; `keptAt`: when a save replaced it
 */
export function versionsToDrop(versions) {
    const keep = new Set([...versions].sort((a, b) => b.keptAt - a.keptAt).slice(0, KEEP_LAST));
    const days = new Set();
    for (const v of [...versions].sort((a, b) => b.savedAt - a.savedAt || b.keptAt - a.keptAt)) {
        if (days.has(dayOf(v.savedAt)) || days.size >= KEEP_DAYS) continue;
        days.add(dayOf(v.savedAt));
        keep.add(v);
    }
    return versions.filter((v) => !keep.has(v));
}

/**
 * Which versions go, oldest first, so that `need` more bytes fit under `limit`. A project's
 * newest never goes, so all that may go can still be too little.
 * @returns {{drop: Array<Object>, enough: boolean}}
 */
export function versionsToMakeRoom(versions, need, limit) {
    const newest = new Map();
    for (const v of versions) {
        const n = newest.get(v.projectId);
        if (!n || v.keptAt > n.keptAt) newest.set(v.projectId, v);
    }
    let over = totalBytes(versions) + need - limit;
    const drop = [];
    for (const v of [...versions].sort((a, b) => a.savedAt - b.savedAt || a.keptAt - b.keptAt)) {
        if (over <= 0) break;
        if (newest.get(v.projectId) === v) continue;
        drop.push(v);
        over -= v.bytes;
    }
    return { drop, enough: over <= 0 };
}

function totalBytes(versions) {
    return versions.reduce((sum, v) => sum + v.bytes, 0);
}

export function sizeText(bytes) {
    const mb = bytes / 1048576;
    if (mb >= 1000) return (bytes / 1e9).toFixed(1) + ' GB';
    if (mb >= 10) return Math.round(mb).toLocaleString('en-US') + ' MB';
    return mb >= 1 ? mb.toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

/** "Today, 9:02 AM", "Yesterday, 5:31 PM", "Mon, Dec 21, 5:31 PM"; with the year when it is another. */
export function versionLabel(ms, now) {
    const d = new Date(ms), today = new Date(now);
    const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    if (dayOf(ms) === dayOf(now)) return 'Today, ' + time;
    if (dayOf(ms) === dayOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1))) return 'Yesterday, ' + time;
    const opts = { weekday: 'short', month: 'short', day: 'numeric' };
    if (d.getFullYear() !== today.getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString('en-US', opts) + ', ' + time;
}

/** Whether this browser could crash on what keeping a version needs (`OLDEST_CHROMIUM`). */
export function browserTooOld(userAgent) {
    const m = /Chrom(?:e|ium)\/(\d+)/.exec(userAgent || '');
    return !!m && Number(m[1]) < OLDEST_CHROMIUM;
}

/** Whether a save failed for want of room, which the copy of the earlier version also takes. */
export function isRoomError(err) {
    return !!err && (err.name === 'QuotaExceededError' || /quota|no space|lack of room/i.test(err.message || ''));
}

/** Why a version was not kept, for the status after "Saved (… MB)". */
export function notKeptNote(reason) {
    return '. The earlier version was not kept: ' + reason;
}

const NO_ROOM_LIMIT = 'other projects\' older saves fill the ' + TOTAL_LIMIT / 1e9 + ' GB they may use (delete some in File ▸ Older Saves…)';

// ============================================
// Storage
// ============================================

function request(r) {
    return new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
    });
}

async function openIndex() {
    const r = indexedDB.open(DATABASE, 1);
    r.onupgradeneeded = () => {
        r.result.createObjectStore('versions', { keyPath: 'id' });
        r.result.createObjectStore('projects', { keyPath: 'id' });
    };
    return request(r);
}

/** Run `work(versions store, projects store)` in one transaction; resolves once it is on disk. */
async function inIndex(mode, work) {
    const db = await openIndex();
    try {
        const tx = db.transaction(['versions', 'projects'], mode);
        const ended = new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onabort = tx.onerror = () => reject(tx.error);
        });
        ended.catch(() => {});   // `work` may throw first
        const result = await work(tx.objectStore('versions'), tx.objectStore('projects'));
        await ended;
        return result;
    } finally {
        db.close();
    }
}

function readIndex() {
    return inIndex('readonly', async (versions, projects) => {
        const [v, p] = await Promise.all([request(versions.getAll()), request(projects.getAll())]);
        return { versions: v, projects: p };
    });
}

/** One tab at a time changes the index and the files it lists. */
function exclusively(work) {
    return navigator.locks ? navigator.locks.request(DATABASE, work) : work();
}

async function folder(create = true) {
    return (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create });
}

const fileName = (id) => id + '.slp';

/** @returns {Promise<boolean>} false while something still has it open (else `tidy` gets it later) */
async function removeFile(id) {
    try { await (await folder(false)).removeEntry(fileName(id)); } catch (err) { return !!err && err.name === 'NotFoundError'; }
    return true;
}

const openLock = (id) => DATABASE + ' ' + id;
let open = null;

/**
 * Hold a version while the project read from it is open, in every tab: its images may still be
 * read from it. Until `releaseOpenVersion` (that project was saved) or the next version held.
 */
export async function holdOpenVersion(version) {
    await releaseOpenVersion();
    if (!navigator.locks) return;
    let release;
    const until = new Promise((resolve) => { release = resolve; });
    await new Promise((held) => {
        const ended = navigator.locks.request(openLock(version.id), { mode: 'shared' }, () => { held(); return until; });
        open = { release, ended: ended.catch(held) };
    });
}

export async function releaseOpenVersion() {
    const was = open;
    open = null;
    if (!was) return;
    was.release();
    await was.ended;
}

/** Those of `ids` that no tab has open. */
async function notOpen(ids) {
    if (!navigator.locks || ids.length === 0) return ids;
    const held = new Set((await navigator.locks.query()).held.map((l) => l.name));
    return ids.filter((id) => !held.has(openLock(id)));
}

/**
 * Take versions out of the index, then their files; a project with none left goes too. One
 * that is open stays, and goes with a later save.
 * @returns {Promise<number>} how many went
 */
async function dropVersions(all) {
    const ids = await notOpen(all);
    if (ids.length === 0) return 0;
    await inIndex('readwrite', async (versions, projects) => {
        for (const id of ids) versions.delete(id);
        const left = new Set((await request(versions.getAll())).map((v) => v.projectId));
        for (const p of await request(projects.getAll())) if (!left.has(p.id)) projects.delete(p.id);
    });
    for (const id of ids) await removeFile(id);
    return ids.length;
}

async function projectOf(projects, handle) {
    for (const p of projects) {
        try { if (await p.handle.isSameEntry(handle)) return p; } catch (err) { /* not a handle to compare */ }
    }
    return null;
}

/** Bring index and files into step: entries whose file is gone, and files a crash left. */
async function tidy(now) {
    const { versions } = await readIndex();
    const listed = new Set(versions.map((v) => fileName(v.id)));
    const present = new Set();
    const dir = await folder();
    for await (const name of dir.keys()) {
        if (listed.has(name)) present.add(name);
        else if (!(now - Number(name.split('-')[0]) < STALE_AFTER_MS)) {
            try { await dir.removeEntry(name); } catch (err) { /* another tab is writing it */ }
        }
    }
    await dropVersions(versions.filter((v) => !present.has(fileName(v.id))).map((v) => v.id));
}

// ============================================
// Keeping the file a save replaces
// ============================================

/** A started worker waiting for its next copy. */
let idle = null;

function startWorker() {
    const worker = new Worker(new URL('./older-saves-worker.js?v=b18a2568ae22', import.meta.url), { type: 'module' });
    worker.onerror = () => { if (idle === worker) idle = null; };   // never came up: the next copy starts its own
    return worker;
}

/**
 * Have the worker ready before a save needs it. Its script comes over the network, and a small
 * project is saved before a slow connection has delivered it: that save would keep nothing.
 */
export function readyCopyWorker() {
    if (!idle && typeof Worker !== 'undefined' && !browserTooOld(navigator.userAgent)) idle = startWorker();
}

/** Copy `file` in the worker. `{ promise, stop }`; the promise resolves to the worker's answer. */
function copyInWorker(file, id) {
    const worker = idle || startWorker();
    idle = null;
    const promise = new Promise((resolve) => {
        worker.onmessage = (e) => resolve(e.data);
        worker.onerror = (e) => {
            worker.terminate();
            resolve({ error: e.message || 'its worker did not start', broken: true });
        };
    });
    promise.then((answer) => {
        if (answer.broken || idle) worker.terminate();
        else idle = worker;
    });
    worker.postMessage({ file, directory: DIRECTORY, name: fileName(id) });
    return { promise, stop: () => worker.terminate() };
}

function whyNotCopied(answer) {
    if (answer.full) return 'the browser has no room for it';
    if (answer.unreadable) return 'it could not be read (' + answer.error + ')';
    return answer.error;
}

/**
 * Start copying the file a save is about to replace. Never throws, and returns at once.
 *
 * @param {function(): Promise<?File>} getFile - the file as it is on disk now
 * @param {?FileSystemFileHandle} handle - its handle, or null while the save picker is still
 *   open. Chrome empties the picked file before the page hears of it, so a project with no
 *   save target yet has to be copied from the File it was opened from, on the chance that
 *   the same file is picked (`wasReplacedBy`).
 * @param {{origin?: FileSystemFileHandle, copy?: function, sleep?: function, now?: function}} [opts]
 *   `origin`: with no `handle`, the file being copied, to know it again when it is picked.
 *   The rest stand in for the worker and the clock (tests).
 */
export function startKeeping(getFile, handle, opts) {
    const { origin = null, copy = copyInWorker, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = opts || {};
    const id = now() + '-' + Math.random().toString(16).slice(2, 10);
    let file = null, running = null, stopped = false, holdsRoom = false;
    // What came of it: `kept` (a copy to list), or `reason` (say so), or neither (nothing to keep).
    let outcome = null;

    const copying = (async () => {
        try { file = await getFile(); } catch (err) { return { reason: 'it could not be read (' + err.message + ')' }; }
        if (!file || !(file.size > 0)) return {};
        if (browserTooOld(navigator.userAgent)) return { reason: 'that needs Chrome or Edge ' + OLDEST_CHROMIUM + ' or later' };
        if (file.size > FILE_LIMIT) return { reason: 'it is larger than ' + FILE_LIMIT / 1e9 + ' GB' };
        await exclusively(() => tidy(now()));
        const { versions, projects } = await readIndex();
        const project = handle ? await projectOf(projects, handle) : null;
        const same = (v) => v.projectId === (project && project.id) && v.savedAt === file.lastModified && v.bytes === file.size;
        if (versions.some(same)) return {};
        if (handle && !roomFor(versions, project ? project.id : null, file.size)) return { reason: NO_ROOM_LIMIT };
        for (let attempt = 0; ; attempt++) {
            if (stopped) return {};
            holdsRoom = true;
            running = copy(file, id);
            const answer = await running.promise;
            holdsRoom = answer.bytes === file.size;   // a failed copy has cleared itself away
            if (answer.bytes === file.size) return { kept: true };
            // The browser's own limit, which it does not tell: make the room this copy needs, once.
            const room = versionsToMakeRoom(versions, file.size, totalBytes(versions));
            if (!answer.full || attempt > 0 || !room.enough) return { reason: whyNotCopied(answer) };
            if (await exclusively(() => dropVersions(room.drop.map((v) => v.id))) === 0) return { reason: whyNotCopied(answer) };
        }
    })().catch((err) => ({ reason: (err && err.message) || String(err) }));

    /** Clear the copy away. A stopped worker lets go of its file a moment later. */
    async function removed() {
        for (let i = 0; holdsRoom && i < 20; i++) {
            if (await removeFile(id)) holdsRoom = false;
            else await sleep(100);
        }
    }

    const keeper = {
        /** After the save picker: is `picked` the file being copied, emptied by the picker? */
        async wasReplacedBy(picked) {
            // Also when it could not be read: then `commit` says that it was not kept.
            if (origin) {
                try { return await origin.isSameEntry(picked); } catch (err) { return false; }
            }
            try { if (!file) file = await getFile(); } catch (err) { return false; }
            if (!file || file.name !== picked.name) return false;
            // Read directly, not through the guard, whose retries would hold the save for seconds.
            // An emptied file no longer matches the File, and the browser refuses to read it.
            try { await file.slice(0, 1).arrayBuffer(); return false; } catch (err) { return true; }
        },
        /** Just before the file is replaced: from here on it can no longer be read. */
        async settle() {
            // `__lucidOlderSavesGraceMs` (tests only): on a busy machine even a small copy can take longer.
            outcome = await Promise.race([copying, sleep(globalThis.__lucidOlderSavesGraceMs || GRACE_MS).then(() => null)]);
            if (outcome) return;
            outcome = { reason: 'copying it took longer than the save' };
            keeper.abandon();
        },
        /** The save did not happen, or did not replace this file. */
        abandon() {
            stopped = true;
            if (running) running.stop();
            return removed();
        },
        /**
         * The save ran out of room: give up the copy.
         * @returns {Promise<boolean>} whether it held any, so that the save should try again
         */
        async makeWay() {
            const held = holdsRoom;
            await keeper.abandon();
            return held && !holdsRoom;
        },
        /**
         * The file is replaced: list the copy, and let go of what the rule no longer keeps.
         * @returns {Promise<string>} for the status; empty when there is nothing to say
         */
        async commit(target) {
            if (!outcome) await keeper.settle();
            if (outcome.reason) return notKeptNote(outcome.reason);
            if (!outcome.kept) return '';
            try {
                const reason = await exclusively(() => listCopy(target, { id, savedAt: file.lastModified, keptAt: now(), bytes: file.size }));
                if (!reason) return '';
                await removeFile(id);
                return notKeptNote(reason);
            } catch (err) {
                await removeFile(id);
                return notKeptNote((err && err.message) || String(err));
            }
        },
    };
    return keeper;
}

/** Whether a new version of `projectId` can fit, once every older one that may go has gone. */
function roomFor(versions, projectId, bytes) {
    const others = versions.filter((v) => v.projectId !== projectId);
    return versionsToMakeRoom(others, bytes, TOTAL_LIMIT).enough;
}

async function listCopy(handle, copy) {
    const { versions, projects } = await readIndex();
    const project = await projectOf(projects, handle) || { id: 'p' + copy.id };
    if (!roomFor(versions, project.id, copy.bytes)) return NO_ROOM_LIMIT;
    const version = { ...copy, projectId: project.id };
    await inIndex('readwrite', async (vs, ps) => {
        ps.put({ id: project.id, name: handle.name, handle });
        vs.put(version);
    });
    const mine = [...versions.filter((v) => v.projectId === project.id), version];
    const drop = versionsToDrop(mine);
    const left = [...versions, version].filter((v) => !drop.includes(v));
    await dropVersions([...drop, ...versionsToMakeRoom(left, 0, TOTAL_LIMIT).drop].map((v) => v.id));
    // Ask the browser not to clear this when the disk is nearly full. Chrome decides without asking.
    if (navigator.storage.persist) navigator.storage.persist().catch(() => {});
    return '';
}

// ============================================
// The list
// ============================================

/**
 * @param {?FileSystemFileHandle} openHandle - the open project's file
 * @returns {Promise<{projects: Array<{id, name, handle, open: boolean, versions: Array}>, bytes: number}>}
 *   the open project first, then by newest version; versions newest first
 */
export async function listOlderSaves(openHandle) {
    await exclusively(() => tidy(Date.now()));
    const { versions, projects } = await readIndex();
    const open = openHandle ? await projectOf(projects, openHandle) : null;
    const list = projects.filter((p) => versions.some((v) => v.projectId === p.id)).map((p) => ({
        id: p.id, name: p.name, handle: p.handle, open: p === open,
        versions: versions.filter((v) => v.projectId === p.id).sort((a, b) => b.savedAt - a.savedAt || b.keptAt - a.keptAt),
    }));
    list.sort((a, b) => b.open - a.open || b.versions[0].savedAt - a.versions[0].savedAt);
    return { projects: list, bytes: totalBytes(versions) };
}

/** A kept version as a File called `name`, as the project's own file is. */
export async function readOlderSave(version, name) {
    const file = await (await (await folder()).getFileHandle(fileName(version.id))).getFile();
    return new File([file], name, { type: file.type, lastModified: version.savedAt });
}

/** @returns {Promise<boolean>} false when it is open, here or in another tab */
export async function deleteOlderSave(version) {
    return await exclusively(() => dropVersions([version.id])) === 1;
}

/** For a save that found no room: what the older saves take, if any. Empty when none, or unknown. */
export async function olderSavesRoomNote() {
    try {
        // Only an index that is there: opening it makes one, and there is no room.
        if (!(await indexedDB.databases()).some((d) => d.name === DATABASE)) return '';
        const bytes = totalBytes((await readIndex()).versions);
        return bytes > 0 ? '. If this computer\'s disk is full: older saves take ' + sizeText(bytes) + ' of it, and File ▸ Older Saves… can delete some' : '';
    } catch (err) {
        return '';
    }
}
