/**
 * older-saves.mjs — a saved mistake can be undone the next day: File ▸ Save keeps the file it
 * replaces, and File ▸ Older Saves… opens it again (import-export/older-saves.js,
 * ui/older-saves-modal.js).
 *
 * Every version here is written by the app's own Save, over a real file handle (in the
 * browser's private storage, where handles behave as on disk).
 *
 *  1. Yesterday's file, then a mistake saved four times today: the version kept is
 *     yesterday's, byte for byte.
 *  2. The dialog, from the menu, after a page reload: the project is recognised by its file,
 *     not a project of the same name. Esc closes it. Save a Copy writes the same bytes.
 *  3. Open: the labels are back, unsaved, and the file on disk is untouched until Save, which
 *     puts them back and keeps the mistake. The open version cannot be deleted.
 *  4. Delete, and a project left with none.
 *  5. Nothing may cost the save: a full storage, a copy that never finishes, and a browser
 *     without the storage each leave the file saved and say why no version was kept.
 *  6. The browser's room runs out with older versions there: the oldest makes way. Room for
 *     the copy but not for the save as well: the copy goes, and the save is done again. A save
 *     that finds no room either way (another disk is full) fails, and costs no older version.
 *  7. A project with no save target (opened as a folder): Chrome empties the picked file
 *     before the page hears of it, and its version is kept all the same. Another file picked,
 *     or a cancel, keeps nothing. A save that then fails says where the emptied file's
 *     contents are.
 *  8. The wait for a copy is GRACE_MS at most, on a clock the test holds.
 *  9. A Chromium that could crash on this (before 156) is left alone: saved, and it says why.
 * 10. A version opened without leave to write to the project's file, then saved over that
 *     file: what it held is kept, or the status says that it could not be. No other tab can
 *     delete a version while it is open.
 * 11. The copy worker is there before the save needs it: its script comes over the network,
 *     and a small project is saved before a slow connection has delivered it. One request per
 *     page, none at a save, and versions are kept with the connection gone.
 *  Nothing is left in the storage but the versions listed.
 *
 * The app waits GRACE_MS for a copy; a busy CI machine can need longer for any copy at all, so
 * the sections that are not about that wait give it 20 s.
 *
 * Needs Chromium 156: Playwright's own build where it is that new, else installed Chrome.
 *
 * Run: node tests/e2e/older-saves.mjs   (SHOT=<dir> also writes pictures of the dialog)
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const server = await startServer();
let fails = 0;
const check = (c, m, extra) => { console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : ' -> ' + JSON.stringify(extra).slice(0, 600))); if (!c) fails++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'older-saves-'));

let browser;
const stall = setTimeout(() => { console.log('  ✗ hung'); process.exit(1); }, 240000);
try {
    browser = await launchBrowser();
    if (parseInt(browser.version(), 10) < 156) {
        await browser.close();
        browser = await launchBrowser({ channel: 'chrome' }).catch(() => null);
        if (!browser || parseInt(browser.version(), 10) < 156) {
            console.log('  SKIP all: needs Chromium 156 or later, and installed Chrome is ' + (browser ? browser.version() : 'missing'));
            if (browser) await browser.close();
            process.exit(0);
        }
    }
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e).slice(0, 300)));
    let answer = true;
    const asked = [];
    page.on('dialog', (d) => { asked.push(d.message()); return answer ? d.accept() : d.dismiss(); });

    const helpers = () => {
        window.__lucidOlderSavesGraceMs = 20000;
        // Copies the worker has finished, for the steps that must come after one.
        let copies = 0;
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (m) {
            if (m && m.directory === 'older-saves') this.addEventListener('message', () => { copies++; }, { once: true });
            return post.apply(this, arguments);
        };
        const until = async (ready) => { for (let i = 0; i < 1000 && !(await ready()); i++) await new Promise((r) => setTimeout(r, 10)); };
        window.T = {
            until,
            /** Call it before the copy starts; what it returns waits for that copy to finish. */
            nextCopy() { const before = copies; return () => until(() => copies > before); },
            root: () => navigator.storage.getDirectory(),
            async handle(folder, name) {
                const dir = await (await T.root()).getDirectoryHandle(folder, { create: true });
                return dir.getFileHandle(name, { create: true });
            },
            /** The handle, with its file dated `ms`: a file last saved then. */
            dated(h, ms) {
                h.getFile = async () => {
                    const f = await FileSystemFileHandle.prototype.getFile.call(h);
                    return new File([f], f.name, { lastModified: ms });
                };
                return h;
            },
            undated(h) { delete h.getFile; return h; },
            async sha(file) {
                const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
                return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
            },
            status: () => document.getElementById('statusText').textContent,
            async save(h) {
                const { quickSave } = await import('/import-export/save-load.js');
                if (h) __lucid.state.slpFileHandle = h;
                await quickSave();
                return T.status();
            },
            async poses() {
                const s = __lucid.state.session;
                let sum = 0, n = 0;
                for (const fg of s.frameGroups.values()) {
                    const all = [...fg.instances.values()].flat().concat([...fg.unlinkedInstances.values()].flat().map((u) => u.instance));
                    for (const i of all) for (let k = 0; k < 4; k++) { sum += i.getX(k); n++; }
                }
                return { n, sum: Math.round(sum) };
            },
            async list(h) {
                const { listOlderSaves } = await import('/import-export/older-saves.js');
                const r = await listOlderSaves(h || null);
                return r.projects.map((p) => ({ name: p.name, open: p.open, versions: p.versions.map((v) => ({ id: v.id, savedAt: v.savedAt, bytes: v.bytes })) }));
            },
            async stored() {
                const names = [];
                try { for await (const k of (await (await T.root()).getDirectoryHandle('older-saves')).keys()) names.push(k); } catch (e) { /* none yet */ }
                return names.sort();
            },
            async wipe() {
                const { listOlderSaves, deleteOlderSave } = await import('/import-export/older-saves.js');
                for (const p of (await listOlderSaves(null)).projects) for (const v of p.versions) await deleteOlderSave(v);
            },
            async build() {
                const pd = await import('/pose/pose-data.js');
                const NODES = ['a', 'b', 'c', 'd'];
                const cam = (n, r, t) => new pd.Camera(n, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], r, t, [640, 480]);
                const cams = [cam('c0', [0, 0, 0], [0, 0, 0]), cam('c1', [0, 0.35, 0], [-12, 0, 3])];
                const s = new pd.Session(cams, new pd.Skeleton('sk', NODES, []), ['t0'], 'fixture');
                for (let f = 0; f < 60; f++) {
                    const fg = new pd.FrameGroup(f);
                    for (const c of cams) fg.addInstance(c.name, new pd.Instance(NODES.map((_, i) => [100 + f + i, 50 + f * 2 + i]), 0, 'user', null));
                    s.addFrameGroup(fg);
                }
                Object.assign(__lucid.state, { sessions: [s], activeSessionIdx: 0, session: s, totalFrames: 60, currentFrame: 0, views: [], fps: 30, triangulationResults: new Map() });
            },
            /** The mistake: every pose dragged into a corner. */
            ruin(by) {
                for (const fg of __lucid.state.session.frameGroups.values()) for (const l of fg.instances.values()) for (const i of l) for (let k = 0; k < 4; k++) i.setPoint(k, by, by);
            },
        };
    };
    const boot = async () => {
        await page.goto(server.url + '/index.html');
        await page.waitForFunction(() => window.SleapIO && window.h5wasm && window.__lucid);
        await page.evaluate(helpers);
    };
    const skipVideos = async () => {
        await page.waitForSelector('#videoSelectOverlay');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.getElementById('videoSelectOverlay'));
    };
    const menu = async () => {
        await page.evaluate(() => document.getElementById('menuOlderSaves').click());
        await page.waitForSelector('.older-saves-modal .older-saves-row, .older-saves-modal .older-saves-empty');
    };
    const shot = async (name) => { if (process.env.SHOT) await page.screenshot({ path: path.join(process.env.SHOT, name + '.png') }); };
    await boot();

    console.log('1. A mistake saved four times');
    const day = await page.evaluate(async () => {
        await T.build();
        const h = await T.handle('a', 'project.slp');
        const first = await T.save(h);
        const good = { sha: await T.sha(await h.getFile()), poses: await T.poses() };
        const nothingYet = await T.stored();
        const y = new Date(); y.setDate(y.getDate() - 1); y.setHours(17, 31, 0, 0);
        T.dated(h, y.getTime());
        T.ruin(1);
        const second = await T.save();
        T.undated(h);
        for (let i = 2; i < 5; i++) { T.ruin(i); await T.save(); }
        return { first, second, good, nothingYet, yesterday: y.getTime(), list: await T.list(h), stored: await T.stored() };
    });
    check(/^Saved \([\d.]+ MB\)$/.test(day.first) && day.nothingYet.length === 0, 'the first save of a new file has nothing to keep, and says nothing', day.first);
    check(/^Saved \([\d.]+ MB\)$/.test(day.second), 'a save that keeps a version says only "Saved"', day.second);
    const versions = day.list[0] ? day.list[0].versions : [];
    check(day.list.length === 1 && day.list[0].open && versions.length === 4, 'four replaced files, four versions', day.list);
    check(versions.length > 0 && versions.at(-1).savedAt === day.yesterday, 'yesterday\'s is the oldest of them');
    check(versions.length > 0 && day.stored.length === 4, 'and nothing else is stored', day.stored);
    const keptSha = versions.length > 0 && await page.evaluate(async (v) => {
        const { readOlderSave } = await import('/import-export/older-saves.js');
        return T.sha(await readOlderSave(v, 'x.slp'));
    }, versions.at(-1));
    check(keptSha === day.good.sha, 'it is yesterday\'s file, byte for byte');

    console.log('2. The dialog');
    await page.evaluate(async () => {   // another project of the same name, in another folder
        await T.build();
        const h = await T.handle('b', 'project.slp');
        await T.save(h);
        T.ruin(9);
        await T.save();
    });
    await boot();
    await page.evaluate(async () => { __lucid.state.slpFileHandle = await T.handle('a', 'project.slp'); });
    await menu();
    await shot('older-saves');
    let dlg = await page.evaluate(() => ({
        projects: [...document.querySelectorAll('.older-saves-project')].map((e) => e.textContent),
        rows: [...document.querySelectorAll('.older-saves-when')].map((e) => e.textContent.replace(/\s/g, ' ')),
        focus: document.activeElement.id, used: document.querySelector('.older-saves-used').textContent,
    }));
    check(JSON.stringify(dlg.projects) === '["project.slp (open now)","project.slp"]', 'after a reload the open project comes first, apart from the other project.slp', dlg.projects);
    check(dlg.rows.length === 5 && dlg.rows[3] === 'Yesterday, 5:31 PM' && dlg.rows.every((r, i) => i === 3 || /^Today, /.test(r)), 'its versions by day and time, newest first', dlg.rows);
    check(dlg.focus === 'olderSavesClose' && /^Using .* of at most 10 GB$/.test(dlg.used), 'Close has the focus; the room used is shown', dlg);
    await page.keyboard.press('Escape');
    check(await page.evaluate(() => !document.querySelector('.older-saves-modal')), 'Esc closes it');
    const copied = await (async () => {
        await page.evaluate(() => { window.showSaveFilePicker = async (o) => { window.__suggested = o.suggestedName; return T.handle('c', 'copy.slp'); }; });
        await menu();
        await page.locator('.older-saves-row', { hasText: 'Yesterday' }).getByRole('button', { name: /Save a Copy/ }).click();
        await page.waitForFunction(() => /Saved a copy/.test(T.status()));
        return page.evaluate(async () => ({ sha: await T.sha(await (await T.handle('c', 'copy.slp')).getFile()), name: window.__suggested }));
    })();
    check(copied.sha === day.good.sha && /^project \(.*5\.31 PM\)\.slp$/.test(copied.name), 'Save a Copy writes the same bytes, under a dated name', copied);

    console.log('3. Open yesterday\'s');
    const diskBefore = await page.evaluate(async () => T.sha(await (await T.handle('a', 'project.slp')).getFile()));
    await page.evaluate(() => { __lucid.state.isDirty = true; });
    answer = false;
    await page.locator('.older-saves-row', { hasText: 'Yesterday' }).getByRole('button', { name: /^Open/ }).click();
    check(/Unsaved changes will be lost/.test(asked.at(-1) || '') && await page.evaluate(() => !!document.querySelector('.older-saves-modal') && !__lucid.state.session), 'unsaved changes are asked about, and No opens nothing');
    answer = true;
    await page.locator('.older-saves-row', { hasText: 'Yesterday' }).getByRole('button', { name: /^Open/ }).click();
    await skipVideos();
    await page.waitForFunction(() => /^Opened project\.slp as saved/.test(T.status()));
    const open = await page.evaluate(async () => ({ poses: await T.poses(), dirty: __lucid.state.isDirty, target: __lucid.state.slpFileHandle && __lucid.state.slpFileHandle.name,
        disk: await T.sha(await (await T.handle('a', 'project.slp')).getFile()), title: document.title }));
    check(JSON.stringify(open.poses) === JSON.stringify(day.good.poses), 'the labels are yesterday\'s', open.poses);
    check(open.dirty && open.disk === diskBefore && /project/.test(open.title), 'unsaved, with the file on disk untouched', open);
    await menu();
    check(await page.locator('.older-saves-row', { hasText: 'Yesterday' }).getByRole('button', { name: /^Delete/ }).isDisabled(), 'the version that is open cannot be deleted');
    await page.keyboard.press('Escape');
    const back = await page.evaluate(async () => {
        const status = await T.save();
        const h = await T.handle('a', 'project.slp');
        const { readOlderSave } = await import('/import-export/older-saves.js');
        const list = await T.list(h);
        const mistake = await T.sha(await readOlderSave(list[0].versions[0], 'x.slp'));
        const { handleLoadSlpFile } = await import('/import-export/slp-import.js');
        window.__loading = handleLoadSlpFile(await h.getFile(), h);
        return { status, mistake, open: list[0].open, times: list[0].versions.map((v) => v.savedAt) };
    });
    await skipVideos();
    const reopened = await page.evaluate(async () => { await window.__loading; return T.poses(); });
    check(JSON.stringify(reopened) === JSON.stringify(day.good.poses), 'Save puts yesterday\'s labels back in the file', reopened);
    check(back.open && back.mistake === diskBefore && /^Saved/.test(back.status), 'and keeps the mistake, so going back can be undone', back);
    check(back.times.includes(day.yesterday), 'yesterday\'s is still kept as well');

    console.log('4. Delete');
    await menu();
    const before = await page.locator('.older-saves-row').count();
    await page.locator('.older-saves-row').last().getByRole('button', { name: /^Delete/ }).click();   // the other project's only version
    await page.waitForFunction((n) => document.querySelectorAll('.older-saves-row').length === n - 1, before);
    dlg = await page.evaluate(async () => ({ projects: [...document.querySelectorAll('.older-saves-project')].map((e) => e.textContent), stored: (await T.stored()).length, rows: document.querySelectorAll('.older-saves-row').length }));
    check(/cannot be undone/.test(asked.at(-1)) && dlg.projects.length === 1 && dlg.stored === dlg.rows, 'asks, then the version, its file and a project left with none are gone', dlg);
    await page.keyboard.press('Escape');

    console.log('5. Nothing may cost the save');
    const cdp = await context.newCDPSession(page);
    const setQuota = async (bytes) => cdp.send('Storage.overrideQuotaForOrigin', bytes === null ? { origin: server.url } : { origin: server.url, quotaSize: bytes });
    // One save under `spoil`, over a file with known contents: what the file holds, what it said.
    const saveOver = (spoil) => page.evaluate(async (spoil) => {
        await T.wipe();
        await T.build();
        const h = await T.handle('d' + Math.random(), 'project.slp');
        await T.save(h);
        T.ruin(7);
        const real = { post: Worker.prototype.postMessage, stop: Worker.prototype.terminate, dir: StorageManager.prototype.getDirectory };
        if (spoil === 'stuck') {
            delete window.__lucidOlderSavesGraceMs;   // the app's own wait
            const deaf = new Set();
            Worker.prototype.postMessage = function (m) { if (m && m.directory === 'older-saves') deaf.add(this); else real.post.apply(this, arguments); };
            Worker.prototype.terminate = function () { if (deaf.has(this)) window.__stopped = true; return real.stop.call(this); };
        }
        if (spoil === 'none') StorageManager.prototype.getDirectory = async () => { throw new DOMException('no private storage here', 'SecurityError'); };
        let status;
        try { status = await T.save(); } finally {
            Object.assign(Worker.prototype, { postMessage: real.post, terminate: real.stop });
            StorageManager.prototype.getDirectory = real.dir;
            window.__lucidOlderSavesGraceMs = 20000;
        }
        const { parseSlpViaSleapIO } = await import('/import-export/file-io.js');
        const slp = await parseSlpViaSleapIO(await h.getFile(), () => {});
        const x = slp.frames[0].instances[0].points[0][0];
        return { status, saved: slp.frames.length > 0 && x === 7, versions: (await T.list(h)).length, stored: await T.stored(), dirty: __lucid.state.isDirty };
    }, spoil);
    const stuck = await saveOver('stuck');
    check(stuck.saved && !stuck.dirty && stuck.versions === 0, 'a copy that never finishes: saved', stuck);
    check(/^Saved .* The earlier version was not kept: copying it took longer than the save$/.test(stuck.status) && await page.evaluate(() => window.__stopped), 'it says so, and the copy is stopped', stuck.status);
    const none = await saveOver('none');
    check(none.saved && /not kept: no private storage here$/.test(none.status), 'no private storage: saved, and it says so', none);

    console.log('6. No room in the browser');
    const full = await page.evaluate(async () => {
        await T.wipe();
        await T.build();
        const h = await T.handle('e', 'project.slp');
        await T.save(h);
        // As large as a real project next to the quota below: 3 MB behind the .slp.
        const pad = async () => { const f = await FileSystemFileHandle.prototype.getFile.call(h); const w = await h.createWritable(); await w.write(f); await w.write(new Uint8Array(3e6).fill(1)); await w.close(); };
        await pad(); T.ruin(1); const one = await T.save();
        await pad(); T.ruin(2); const two = await T.save();
        window.__e = { h, pad };
        return { one, two, versions: (await T.list(h))[0].versions, usage: (await navigator.storage.estimate()).usage };
    });
    check(full.versions.length === 2 && full.versions.every((v) => v.bytes > 3e6), 'two large versions kept while there is room', full);
    // Room for the next save's own file (28 KB, and its swap file), not for another 3 MB copy.
    const saveWithin = async (quota) => {
        await setQuota(quota);
        const r = await page.evaluate(async () => { T.ruin(3); const status = await T.save(); return { status, list: await T.list(window.__e.h), stored: await T.stored() }; });
        await setQuota(null);
        return r;
    };
    const base = await page.evaluate(async () => { await window.__e.pad(); return (await navigator.storage.estimate()).usage; });
    const swapped = await saveWithin(base + 1.5e6);
    const ids = swapped.list[0].versions.map((v) => v.id);
    check(/^Saved \([\d.]+ MB\)$/.test(swapped.status), 'the third save goes through', swapped.status);
    check(ids.length === 2 && ids.includes(full.versions[0].id) && !ids.includes(full.versions[1].id), 'the oldest version made way for the new one', { ids, before: full.versions });
    check(swapped.stored.length === 2, 'and its file is gone', swapped.stored);
    const single = await page.evaluate(async () => {   // only the newest left: it never goes
        const { deleteOlderSave } = await import('/import-export/older-saves.js');
        const l = (await T.list(window.__e.h))[0].versions;
        await deleteOlderSave(l[1]);
        await window.__e.pad();
        return { id: l[0].id, usage: (await navigator.storage.estimate()).usage };
    });
    const refused = await saveWithin(single.usage + 1.5e6);
    check(/^Saved .*not kept: the browser has no room for it$/.test(refused.status), 'with only the newest there, the save goes through and says the browser has no room', refused.status);
    check(refused.list[0].versions.length === 1 && refused.list[0].versions[0].id === single.id && refused.stored.length === 1, 'the newest is kept, and no part of a copy is left', refused);

    const both = await (async () => {
        await setQuota(null);
        const usage = await page.evaluate(async () => {   // two versions again, and the padded file
            T.ruin(4); await T.save();
            await window.__e.pad();
            return { usage: (await navigator.storage.estimate()).usage, versions: (await T.list(window.__e.h))[0].versions, size: (await FileSystemFileHandle.prototype.getFile.call(window.__e.h)).size };
        });
        await setQuota(usage.usage + usage.size + 10000);   // the new file is 28 KB
        const r = await page.evaluate(async (stored) => {
            const h = window.__e.h, open = FileSystemFileHandle.prototype.createWritable;
            const seen = { tries: 0 };
            // Hold the save until the copy has claimed its room, as a real project's would be.
            h.createWritable = async function () {
                if (++seen.tries === 1) while ((await T.stored()).length <= stored) await new Promise((r) => setTimeout(r, 10));
                await new Promise((r) => setTimeout(r, 100));
                return open.call(h);
            };
            T.ruin(5);
            const status = await T.save();
            delete h.createWritable;
            const { parseSlpViaSleapIO } = await import('/import-export/file-io.js');
            const slp = await parseSlpViaSleapIO(await h.getFile(), () => {});
            return { status, tries: seen.tries, x: slp.frames[0].instances[0].points[0][0], stored: await T.stored(), list: await T.list(h), dirty: __lucid.state.isDirty };
        }, usage.versions.length);
        await setQuota(null);
        return { ...r, before: usage };
    })();
    check(both.x === 5 && !both.dirty && both.tries === 2, 'room for the copy but not for both: the save is done again without it', both);
    check(/^Saved .*not kept: there was no room for both files$/.test(both.status), 'and says so', both.status);
    const idsOf = (list) => list[0].versions.map((v) => v.id);
    check(both.stored.length === 2 && JSON.stringify(idsOf(both.list)) === JSON.stringify(both.before.versions.map((v) => v.id)), 'the copy is cleared away, and no older version went for it', both);
    const usb = await page.evaluate(async () => {   // the project is on a full disk of its own
        const h = window.__e.h, before = await T.list(h), sha = await T.sha(await FileSystemFileHandle.prototype.getFile.call(h));
        let tries = 0;
        const copied = T.nextCopy();
        h.createWritable = async () => { tries++; await copied(); throw new DOMException('No space available for this operation', 'QuotaExceededError'); };
        T.ruin(6);
        __lucid.state.isDirty = true;
        const status = await T.save();
        delete h.createWritable;
        return { status, tries, before, after: await T.list(h), stored: await T.stored(), same: sha === await T.sha(await h.getFile()), dirty: __lucid.state.isDirty };
    });
    check(usb.tries === 2 && usb.same && usb.dirty && JSON.stringify(idsOf(usb.after)) === JSON.stringify(idsOf(usb.before)) && usb.stored.length === 2, 'no room either way: the save fails, the file and every older version are as they were', usb);
    check(/^Save failed: No space available for this operation\. If this computer's disk is full: older saves take [\d.]+ MB of it, and File ▸ Older Saves… can delete some$/.test(usb.status), 'and it says what the older saves take', usb.status);

    console.log('7. No save target yet');
    const onDisk = path.join(tmp, 'folder.slp');
    const sample = await page.evaluate(async () => { await T.wipe(); await T.build(); const h = await T.handle('f', 'folder.slp'); await T.save(h); return Array.from(new Uint8Array(await (await h.getFile()).arrayBuffer())); });
    await page.exposeFunction('emptyOnDisk', () => fs.truncateSync(onDisk, 0));
    // The project as a folder load leaves it: opened from a File on disk, no handle. Then Save,
    // with a picker that does what Chrome does, and gives a handle of that name.
    const saveUnlinked = async (what) => {
        fs.writeFileSync(onDisk, Buffer.from(sample));
        await page.evaluate(() => { document.getElementById('__pick')?.remove(); const i = document.createElement('input'); i.type = 'file'; i.id = '__pick'; document.body.appendChild(i); });
        await page.setInputFiles('#__pick', onDisk);
        await page.evaluate(async () => { const { handleLoadSlpFile } = await import('/import-export/slp-import.js'); window.__loading = handleLoadSlpFile(document.getElementById('__pick').files[0]); });
        await skipVideos();
        return page.evaluate(async (what) => {
            await window.__loading;
            const noTarget = __lucid.state.slpFileHandle === null;
            const picked = await T.handle('g-' + what, what === 'other' ? 'new.slp' : 'folder.slp');
            const copied = T.nextCopy();
            window.showSaveFilePicker = async () => {
                await copied();   // a person takes longer
                if (what === 'cancel') throw new DOMException('cancelled', 'AbortError');
                if (what !== 'other') await window.emptyOnDisk();
                if (what === 'fails') picked.createWritable = async () => { throw new Error('the disk is gone'); };
                return picked;
            };
            const status = await T.save();
            if (what === 'other' || what === 'cancel') await T.until(async () => (await T.stored()).length === 0);   // cleared away after the save
            const list = await T.list(picked);
            let sha = null;
            if (list[0]) { const { readOlderSave } = await import('/import-export/older-saves.js'); sha = await T.sha(await readOlderSave(list[0].versions[0], 'x.slp')); }
            const out = { noTarget, status, sha, list, stored: await T.stored() };
            await T.wipe();
            return out;
        }, what);
    };
    const wantSha = await page.evaluate(async (b) => T.sha(new Blob([new Uint8Array(b)])), sample);
    const same = await saveUnlinked('same');
    check(same.noTarget && /^Saved \([\d.]+ MB\)$/.test(same.status), 'Save asks where, and saves', same.status);
    check(same.sha === wantSha && same.list.length === 1 && same.list[0].open, 'the file the picker emptied is kept as it was, byte for byte', same);
    const other = await saveUnlinked('other');
    check(/^Saved \([\d.]+ MB\)$/.test(other.status) && other.list.length === 0 && other.stored.length === 0, 'another file picked: nothing was replaced, nothing is kept', other);
    const cancel = await saveUnlinked('cancel');
    check(cancel.status === 'Save cancelled' && cancel.stored.length === 0, 'cancelled: nothing is kept', cancel);
    const failed = await saveUnlinked('fails');
    check(/^Save failed: the disk is gone\. The save dialog had already emptied folder\.slp; what it held is in File ▸ Older Saves…$/.test(failed.status) && failed.sha === wantSha,
        'a save that fails after the file was emptied says where its contents are', failed);

    console.log('8. The wait, on a held clock');
    const waits = await page.evaluate(async () => {
        delete window.__lucidOlderSavesGraceMs;
        const { startKeeping, GRACE_MS } = await import('/import-export/older-saves.js');
        const h = await T.handle('h', 'project.slp');
        const w = await h.createWritable(); await w.write('0123456789'); await w.close();
        const run = async (finishAt) => {   // the copy finishes at `finishAt` on this clock
            let time = 0, stopped = false; const timers = [];
            const sleep = (ms) => new Promise((r) => timers.push({ at: time + ms, r }));
            const copy = (file, id) => ({ promise: sleep(finishAt).then(() => ({ bytes: file.size })), stop: () => { stopped = true; } });
            const keeper = startKeeping(() => h.getFile(), h, { copy, sleep, now: () => 5000 + time });
            while (timers.length === 0) await new Promise((r) => setTimeout(r, 0));   // it has started copying
            let settled = null; const done = keeper.settle().then(() => { settled = time; });
            for (; settled === null && time < 10000; time += 50) {
                for (const t of timers.filter((x) => x.at <= time)) { timers.splice(timers.indexOf(t), 1); t.r(); }
                await new Promise((r) => setTimeout(r, 0));
            }
            await done;
            return { settled, stopped };
        };
        return { GRACE_MS, early: await run(200), late: await run(60000) };
    });
    check(waits.early.settled >= 200 && waits.early.settled < waits.GRACE_MS && !waits.early.stopped, 'a copy nearly done is waited for', waits);
    check(waits.late.settled >= waits.GRACE_MS && waits.late.settled <= waits.GRACE_MS + 50 && waits.late.stopped, 'one that is not is given up after GRACE_MS', waits);

    console.log('9. A browser too old for it');
    const old = await browser.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36' });
    const oldPage = await old.newPage();
    await oldPage.goto(server.url + '/index.html');
    await oldPage.waitForFunction(() => window.SleapIO && window.h5wasm && window.__lucid);
    await oldPage.evaluate(helpers);
    const tooOld = await oldPage.evaluate(async () => {
        await T.build();
        const h = await T.handle('a', 'project.slp');
        await T.save(h); T.ruin(1);
        const status = await T.save();
        const dirty = __lucid.state.isDirty;
        h.createWritable = async () => { throw new DOMException('no room', 'QuotaExceededError'); };
        const full = await T.save();
        return { status, full, stored: await T.stored(), databases: (await indexedDB.databases()).map((d) => d.name), dirty };
    });
    check(/^Saved .*not kept: that needs Chrome or Edge 156 or later$/.test(tooOld.status) && !tooOld.dirty, 'saved, and it says what is needed', tooOld);
    check(tooOld.stored.length === 0 && !tooOld.databases.includes('lucid-older-saves'), 'and no handle was stored', tooOld);
    check(tooOld.full === 'Save failed: no room', 'a save without room there says only that, and makes no database for it', tooOld);
    await old.close();

    console.log('10. Opened without leave to write');
    const other2 = await context.newPage();
    await other2.goto(server.url + '/index.html');
    const deniedSave = async (canRead) => {
        const folder = 'k-' + canRead;
        const disk = await page.evaluate(async (folder) => {
            await T.wipe();
            await T.build();
            const h = await T.handle(folder, 'project.slp');
            await T.save(h);
            T.ruin(8);
            await T.save();
            Object.assign(__lucid.state, { slpFileHandle: null, projectOrigin: null, isDirty: false });
            FileSystemHandle.prototype.__q = FileSystemHandle.prototype.queryPermission;
            FileSystemHandle.prototype.__r = FileSystemHandle.prototype.requestPermission;
            FileSystemHandle.prototype.queryPermission = async () => 'prompt';
            FileSystemHandle.prototype.requestPermission = async () => 'denied';
            return T.sha(await h.getFile());
        }, folder);
        await menu();
        await page.locator('.older-saves-row').first().getByRole('button', { name: /^Open/ }).click();
        await skipVideos();
        await page.waitForFunction(() => /^Opened project\.slp as saved/.test(T.status()));
        const opened = await page.evaluate(async () => ({ status: T.status(), target: __lucid.state.slpFileHandle, id: (await T.list(null))[0].versions[0].id }));
        const elsewhere = await other2.evaluate(async (id) => (await import('/import-export/older-saves.js')).deleteOlderSave({ id }), opened.id);
        const saved = await page.evaluate(async ([canRead, folder]) => {
            const proto = FileSystemFileHandle.prototype, getFile = proto.getFile;
            if (!canRead) proto.getFile = async function () { if (this.name === 'project.slp') throw new DOMException('not allowed', 'NotAllowedError'); return getFile.call(this); };
            const h = await T.handle(folder, 'project.slp');
            const copied = T.nextCopy();
            window.showSaveFilePicker = async () => {
                if (canRead) await copied();
                proto.getFile = getFile;                                   // picking a file gives leave to read it
                const w = await h.createWritable(); await w.close();   // and Chrome has emptied it
                return h;
            };
            const status = await T.save();
            proto.getFile = getFile;
            FileSystemHandle.prototype.queryPermission = FileSystemHandle.prototype.__q;
            FileSystemHandle.prototype.requestPermission = FileSystemHandle.prototype.__r;
            const list = await T.list(h);
            const { readOlderSave } = await import('/import-export/older-saves.js');
            return { status, shas: await Promise.all(list[0].versions.map(async (v) => T.sha(await readOlderSave(v, 'x.slp')))), stored: await T.stored() };
        }, [canRead, folder]);
        return { disk, opened, elsewhere, saved };
    };
    const denied = await deniedSave(true);
    check(denied.opened.target === null && /Save asks where to write this version\.$/.test(denied.opened.status), 'it opens, and Save will ask where', denied.opened);
    check(denied.elsewhere === false, 'another tab cannot delete the version while it is open', denied);
    check(/^Saved \([\d.]+ MB\)$/.test(denied.saved.status) && denied.saved.shas.length === 2 && denied.saved.shas.includes(denied.disk), 'saved over the project\'s own file: what it held is kept', denied);
    const blind = await deniedSave(false);
    check(/^Saved .*not kept: it could not be read \(not allowed\)$/.test(blind.saved.status) && !blind.saved.shas.includes(blind.disk) && blind.saved.stored.length === 1, 'and when it could not even be read, the status says that it was not kept', blind);
    await other2.close();

    console.log('11. A slow connection');
    const far = await browser.newContext();
    const farPage = await far.newPage();
    let asks = 0;
    await far.route('**/older-saves-worker.js', async (route) => { asks++; await new Promise((r) => setTimeout(r, 1000)); await route.continue(); });
    await farPage.goto(server.url + '/index.html');
    await farPage.waitForFunction(() => window.SleapIO && window.h5wasm && window.__lucid);
    await farPage.evaluate(helpers);
    const arrived = farPage.waitForResponse(/older-saves-worker\.js/);
    await farPage.evaluate(async () => { await T.build(); window.__far = await T.handle('a', 'project.slp'); await T.save(__far); });
    await arrived;
    const atOpen = asks;
    const slow = await farPage.evaluate(async () => { T.ruin(1); return { status: await T.save(), n: (await T.list(__far))[0].versions.length }; });
    check(atOpen === 1 && asks === 1 && slow.n === 1 && /^Saved \([\d.]+ MB\)$/.test(slow.status), 'the worker was asked for before the save that needs it, and not again', { atOpen, asks, slow });
    await far.setOffline(true);
    const offline = await farPage.evaluate(async () => { T.ruin(2); return { status: await T.save(), n: (await T.list(__far))[0].versions.length }; });
    check(asks === 1 && offline.n === 2 && /^Saved \([\d.]+ MB\)$/.test(offline.status), 'with the connection gone, the next version is kept as well', { asks, offline });
    await far.close();

    check(errors.length === 0, 'no page errors', errors);
} catch (err) {
    console.log('  ✗ ' + (err && err.stack || err));
    fails++;
} finally {
    clearTimeout(stall);
    if (browser) await browser.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
