/**
 * older-saves-worker.js - Copies one project file into the browser's private storage, for
 * `older-saves.js`. A worker, because the page is busy building the new file meanwhile, and
 * because only a worker can write through a sync access handle.
 *
 * One message in: `{ file, directory, name }`. One out: `{ bytes }`, or
 * `{ error, full, unreadable }` with nothing left behind.
 *
 * @module older-saves-worker
 */

import { readBlobRange } from '../loading/cold-read-guard.js?v=b18a2568ae22';

const CHUNK_BYTES = 8 * 1024 * 1024;

self.onmessage = async (event) => {
    const { file, directory, name } = event.data;
    let folder = null, access = null, reading = false;
    try {
        folder = await (await navigator.storage.getDirectory()).getDirectoryHandle(directory, { create: true });
        access = await (await folder.getFileHandle(name, { create: true })).createSyncAccessHandle();
        // Claim the room first: without it, fail now, not after taking the last of what the
        // save itself needs.
        access.truncate(file.size);
        let at = 0;
        while (at < file.size) {
            reading = true;
            // Guarded: a file in a cloud-synced folder can read as zeros while it downloads.
            const bytes = await readBlobRange(file, at, Math.min(at + CHUNK_BYTES, file.size));
            reading = false;
            const written = access.write(bytes, { at });
            // Out of room, Chromium can return -8 as an unsigned count instead of throwing.
            if (written !== bytes.length) throw new DOMException('wrote ' + written + ' of ' + bytes.length + ' bytes', 'QuotaExceededError');
            at += written;
        }
        access.flush();
        access.close();
        self.postMessage({ bytes: at });
    } catch (err) {
        try { if (access) access.close(); } catch (e) { /* closed already */ }
        try { if (folder) await folder.removeEntry(name); } catch (e) { /* never made */ }
        self.postMessage({ error: (err && err.message) || String(err), full: !!err && err.name === 'QuotaExceededError', unreadable: reading });
    }
};
