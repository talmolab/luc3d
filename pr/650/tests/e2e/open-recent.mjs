/**
 * open-recent.mjs — File ▸ Open Recent opens what was opened or saved before
 * (loading/recent-projects.js, ui/open-recent.js).
 *
 * The files and folders are real handles in the browser's private storage, which behave as on
 * disk: they are stored in IndexedDB, survive a reload, and are gone once deleted. Only the
 * pickers are stubbed (Playwright can't answer the native dialogs), and the menu is used as a
 * person does, with the mouse.
 *
 *  1. Nothing yet: the menu says so.
 *  2. Load Project puts the file on the list. After a reload, one click opens it again, and
 *     Save writes to that file.
 *  3. Opened again and saved, a file is on the list once, at the top. Save As adds the new one.
 *     Two files of one name show their sessions.
 *  4. A file that did not open is not on the list.
 *  5. A session folder: opened again after a reload, with the loader it was opened with though
 *     the wizard's setting has changed. It takes the open project's place; a No at the question,
 *     or a Cancel at the folder's own, leaves that project as it was, and so does a folder (or a
 *     multi-session one) whose camera folders are gone.
 *  6. A folder with one .slp, and a multi-session folder (its sessions are not listed one by one).
 *  7. The browser asks to let the page read the file, in the click. Refused: nothing changes.
 *  8. A file that is gone: said, and it leaves the list only on a yes. The open project stays.
 *  9. Clear List.
 * 10. A browser with no file pickers says why there is no list.
 *
 * Needs Chromium 156, as older-saves.mjs does.
 *
 * Run: node tests/e2e/open-recent.mjs   (SHOT=<dir> also writes a picture of the menu)
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SLP = fs.readFileSync(path.join(repoRoot, 'tests', 'fixtures', 'slp-compound', 'sleap-compound-small.slp')).toString('base64');
const CALIB = fs.readFileSync(path.join(repoRoot, 'tests', 'fixtures', 'campy-recording', 'calibration.toml'), 'utf8');

const server = await startServer(repoRoot);
let fails = 0;
const check = (c, m, extra) => { console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : ' -> ' + JSON.stringify(extra).slice(0, 600))); if (!c) fails++; };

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
    let asked = [];
    page.on('dialog', (d) => { asked.push(d.message()); return answer ? d.accept() : d.dismiss(); });

    const setUp = async () => {
        await page.goto(server.url + '/index.html');
        await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO && window.h5wasm);
        await page.evaluate(() => {
            localStorage.setItem('folderConfirmTipDismissed', '1');
            const root = () => navigator.storage.getDirectory();
            const T = window.T = {
                async dir(p) {
                    let d = await root();
                    for (const part of p.split('/').filter(Boolean)) d = await d.getDirectoryHandle(part, { create: true });
                    return d;
                },
                async file(p, data) {
                    const cut = p.lastIndexOf('/');
                    const h = await (await T.dir(p.slice(0, Math.max(0, cut)))).getFileHandle(p.slice(cut + 1), { create: true });
                    if (data !== undefined) { const w = await h.createWritable(); await w.write(data); await w.close(); }
                    return h;
                },
                status: () => document.getElementById('statusText').textContent,
                project: () => {
                    const s = __lucid.state;
                    return { sessions: s.sessions.map((x) => x.name), views: s.views.length, target: s.slpFileHandle && s.slpFileHandle.name, title: document.title };
                },
                rows: () => [...document.querySelectorAll('#menuRecentSubmenu .recent-item')].map((r) => ({
                    name: r.querySelector('.recent-name').textContent, detail: (r.querySelector('.recent-detail') || {}).textContent || '',
                })),
            };
        });
    };
    const project = () => page.evaluate(() => T.project());
    const status = () => page.evaluate(() => T.status());
    /** The File menu, opened with the mouse, with the pointer on Open Recent. */
    const openMenu = async () => {
        if (!(await page.locator('#menuFile').isVisible())) await page.locator('.menu-item[data-menu="file"]').click({ position: { x: 10, y: 10 } });
        await page.locator('#menuOpenRecent').hover();
        await page.locator('#menuRecentSubmenu').waitFor({ state: 'visible' });
        await page.waitForFunction(() => document.getElementById('menuRecentSubmenu').childElementCount > 0);
    };
    const closeMenu = () => page.locator('.status-bar').click();
    const list = async () => {
        // Being written after a load or a save: wait until it stands still.
        let was = null;
        for (let i = 0; i < 100; i++) {
            const now = await page.evaluate(async () => (await (await import('/loading/recent-projects.js')).listRecent()).map((e) => [e.name, e.how, e.usedAt]));
            if (was && JSON.stringify(was) === JSON.stringify(now)) return now.map((e) => e.slice(0, 2).join(':'));
            was = now;
            await page.waitForTimeout(50);
        }
        return null;
    };
    const pick = async (name, nth = 0) => {
        await openMenu();
        await page.locator('#menuRecentSubmenu .recent-item', { hasText: name }).nth(nth).click();
    };
    /** Close the videos prompt of a .slp (Esc: none), and wait for the load to end. */
    const noVideos = async () => {
        await page.waitForSelector('#videoSelectOverlay');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => /^(SLP loaded|Load|SLP)/.test(T.status()) && !document.getElementById('videoSelectOverlay'));
    };
    const loadProject = async (p) => {
        await page.evaluate(async (p) => { const h = await T.file(p); window.showOpenFilePicker = async () => [h]; }, p);
        await page.locator('.menu-item[data-menu="file"]').click({ position: { x: 10, y: 10 } });
        await page.locator('#menuLoadProject').click();
    };
    const target = (p) => page.evaluate(async (p) => { const h = __lucid.state.slpFileHandle; return !!h && await h.isSameEntry(await T.file(p)); }, p);

    await setUp();
    await page.evaluate(async ({ slp, calib }) => {
        const bytes = Uint8Array.from(atob(slp), (c) => c.charCodeAt(0));
        for (const p of ['day1/labels.slp', 'day2/labels.slp', 'day3/third.slp', 'whole/project.slp']) await T.file(p, bytes);
        await T.file('day3/broken.slp', new Uint8Array(5000));
        const enc = await import('/ui/video-encode.js');
        const canvas = document.createElement('canvas');
        canvas.width = 160; canvas.height = 120;
        const c = canvas.getContext('2d');
        const w = await enc.createMp4Writer({ canvas, width: 160, height: 120, fps: 20, bitrate: 300000, frameCount: 10, keyFrameEveryFrames: 5 });
        for (let i = 0; i < 10; i++) { c.fillStyle = 'rgb(' + 20 * i + ',60,90)'; c.fillRect(0, 0, 160, 120); await w.addFrame(i); }
        const mp4 = await (await w.finish()).blob.arrayBuffer();
        for (const r of ['recA', 'december/recB', 'december/recC']) {
            await T.file(r + '/calibration.toml', calib);
            for (const cam of ['Camera0', 'Camera1']) await T.file(r + '/' + cam + '/0.mp4', mp4);
        }
    }, { slp: SLP, calib: CALIB });

    console.log('\n1. Nothing yet');
    await openMenu();
    check(/^Nothing yet\./.test(await page.locator('#menuRecentSubmenu').innerText()) && await page.locator('#menuRecentClear').count() === 0, 'the menu says so', await page.locator('#menuRecentSubmenu').innerText());
    await closeMenu();

    console.log('\n2. Load Project, a reload, and one click');
    await loadProject('day1/labels.slp');
    await noVideos();
    check(JSON.stringify(await list()) === '["labels.slp:file"]', 'the file is on the list', await list());
    await setUp();
    check((await project()).sessions.length === 0, 'a fresh page, nothing open');
    asked = [];
    await pick('labels.slp');
    await noVideos();
    let p = await project();
    check(p.sessions.length === 1 && asked.length === 0, 'it is open, and nothing was asked', { p, asked });
    check(await target('day1/labels.slp'), 'Save writes to that file');

    console.log('\n3. Once each, newest first');
    await page.evaluate(() => { __lucid.state.session.name = 'mouse-A'; });
    await page.evaluate(async () => { await (await import('/import-export/save-load.js')).quickSave(); });
    check(/^Saved/.test(await status()) && JSON.stringify(await list()) === '["labels.slp:file"]', 'opened, opened again and saved: one entry', { s: await status(), l: await list() });
    await loadProject('day3/third.slp');
    await noVideos();
    check(JSON.stringify(await list()) === '["third.slp:file","labels.slp:file"]', 'another file goes on top', await list());
    await page.evaluate(async () => {
        __lucid.state.session.name = 'mouse-B';
        const h = await T.file('day2/labels.slp');
        window.showSaveFilePicker = async () => h;
        await (await import('/import-export/save-load.js')).saveAs();
    });
    await page.waitForFunction(() => /^Saved/.test(T.status()));
    check(JSON.stringify(await list()) === '["labels.slp:file","third.slp:file","labels.slp:file"]', 'Save As adds the new file, though one of that name is there', await list());
    await openMenu();
    const rows = await page.evaluate(() => T.rows());
    check(JSON.stringify(rows) === JSON.stringify([{ name: 'labels.slp', detail: 'mouse-B' }, { name: 'third.slp', detail: '' }, { name: 'labels.slp', detail: 'mouse-A' }]), 'the two of one name show their sessions', rows);
    await closeMenu();
    await pick('labels.slp', 1);
    await noVideos();
    check(await target('day1/labels.slp'), 'and the second one opens the first file');

    console.log('\n4. A file that did not open');
    let was = await list();
    await loadProject('day3/broken.slp');
    await page.waitForFunction(() => /error|not/i.test(T.status()));
    check(JSON.stringify(await list()) === JSON.stringify(was), 'is not on the list', { s: await status(), l: await list() });

    console.log('\n5. A session folder');
    await setUp();
    await page.evaluate(async () => {
        localStorage.setItem('sessionFolderType', 'per-camera');
        const d = await T.dir('recA');
        window.showDirectoryPicker = async () => d;
    });
    await page.locator('.menu-item[data-menu="file"]').click({ position: { x: 10, y: 10 } });
    await page.locator('#menuLoadSessionFolder').click();
    await page.waitForFunction(() => T.project().views === 2 && T.project().sessions.length === 1);
    await page.waitForFunction(async () => (await (await import('/loading/recent-projects.js')).listRecent())[0].name === 'recA');
    check((await list())[0] === 'recA:per-camera', 'is on the list with its loader', await list());
    await setUp();
    await page.evaluate(() => localStorage.setItem('sessionFolderType', 'single-slp'));
    await pick('third.slp');
    await noVideos();
    const third = await project();
    answer = false; asked = [];
    await pick('recA');
    await page.waitForTimeout(300);
    check(asked.length === 1 && /^Close the open project and open recA\?/.test(asked[0]) && JSON.stringify(await project()) === JSON.stringify(third), 'a No leaves the open project as it was', { asked, p: await project() });
    answer = true;
    await pick('recA');
    await page.waitForFunction(() => T.project().views === 2);
    await page.waitForFunction(() => !/Scanning|Loading|Closing/.test(T.status()));
    p = await project();
    check(JSON.stringify(p.sessions) === '["recA"]' && p.target === null && /^recA/.test(p.title), 'a Yes: it takes that project\'s place, and Save has no file to write over', p);
    check(await page.evaluate(async () => { const h = __lucid.state.session._recordingFolder; return !!h && h.isSameEntry(await T.dir('recA')); }), 'Save will open in the folder');
    check((await list())[0] === 'recA:per-camera', 'and it is on top', await list());
    // A folder that now needs an answer (two data files for one camera), and none is given.
    await page.evaluate(async () => {
        const slp = await (await T.file('day3/third.slp')).getFile();
        await T.file('choose/calibration.toml', await (await T.file('recA/calibration.toml')).getFile());
        for (const cam of ['Camera0', 'Camera1']) await T.file('choose/' + cam + '/0.mp4', await (await T.file('recA/Camera0/0.mp4')).getFile());
        for (const f of ['a.slp', 'b.slp']) await T.file('choose/Camera0/' + f, slp);
        await (await import('/loading/recent-projects.js')).noteRecent({ how: 'per-camera', handle: await T.dir('choose') });
    });
    p = await project();
    await pick('choose');
    await page.locator('#dfcCancel').click();
    await page.waitForFunction(() => /cancelled/.test(T.status()));
    const kept = await project();
    check(JSON.stringify(kept) === JSON.stringify(p) && kept.views === 2, 'cancelled at the folder\'s own question, the open project is still there', { p, kept });
    await page.evaluate(async () => { const r = await import('/loading/recent-projects.js'); await r.forgetRecent((await r.listRecent()).find((e) => e.name === 'choose').id); });
    // A folder whose camera folders have been moved since: it can be listed, with nothing to load.
    await page.evaluate(async () => {
        const calib = await (await T.file('recA/calibration.toml')).getFile();
        await T.file('bare/calibration.toml', calib);
        await T.file('november/s1/calibration.toml', calib);
        await T.file('november/s2/calibration.toml', calib);
        const r = await import('/loading/recent-projects.js');
        await r.noteRecent({ how: 'per-camera', handle: await T.dir('bare') });
        await r.noteRecent({ how: 'multi-session', handle: await T.dir('november') });
    });
    const panes = () => page.locator('.video-cell').count();
    const shown = await panes();
    await pick('bare');
    await page.getByText('Missing Camera Directories').waitFor();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.waitForFunction(() => /No camera directories/.test(T.status()));
    let still = { ...(await project()), panes: await panes() };
    check(shown === 2 && JSON.stringify(still) === JSON.stringify({ ...p, panes: shown }), 'a folder whose camera folders are gone: said, and the open project is still there', { p, shown, still });
    await pick('november');
    await page.waitForFunction(() => /No camera directories found in the session folders of november/.test(T.status()));
    still = { ...(await project()), panes: await panes() };
    check(JSON.stringify(still) === JSON.stringify({ ...p, panes: shown }), 'and so with a multi-session folder', { p, shown, still });
    await page.evaluate(async () => {
        const r = await import('/loading/recent-projects.js');
        for (const e of await r.listRecent()) if (e.name === 'bare' || e.name === 'november') await r.forgetRecent(e.id);
    });
    if (process.env.SHOT) { await openMenu(); await page.screenshot({ path: path.join(process.env.SHOT, 'open-recent.png') }); await closeMenu(); }

    console.log('\n6. A folder with one .slp, and a multi-session folder');
    await page.evaluate(async () => {
        const d = await T.dir('whole');
        window.showDirectoryPicker = async () => d;
        (await import('/import-export/save-load.js')).newProject(true);
        await (await import('/loading/session-loader.js')).handleLoadSessionFolderSingleSlp();
    });
    check((await list())[0] === 'whole:single-slp', 'the folder with one .slp is on the list', { l: await list(), s: await status() });
    was = await list();
    await page.evaluate(async () => {
        const d = await T.dir('december');
        window.showDirectoryPicker = async () => d;
        (await import('/import-export/save-load.js')).newProject(true);
        window.loaded = (await import('/loading/session-loader.js')).handleLoadMultiSession();
    });
    await page.waitForFunction(() => T.project().sessions.length === 2 && document.getElementById('loadingOverlay').classList.contains('hidden'));
    await page.waitForFunction(async () => (await (await import('/loading/recent-projects.js')).listRecent())[0].name === 'december');
    check(JSON.stringify(await list()) === JSON.stringify(['december:multi-session', ...was]), 'the parent folder is, not each session in it', await list());
    await setUp();
    await pick('whole');
    await page.waitForFunction(() => /^Loaded session from project\.slp/.test(T.status()));
    check((await project()).sessions.join() === 'whole', 'the first opens again', await project());
    await pick('december');
    await page.waitForFunction(() => T.project().sessions.length === 2);
    check((await project()).sessions.join() === 'recB,recC', 'and the second in its place, with both sessions', await project());

    console.log('\n7. The browser\'s own question');
    await setUp();
    await page.evaluate(() => {
        window.permission = { asked: [], answer: 'denied' };
        FileSystemHandle.prototype.queryPermission = async () => 'prompt';
        FileSystemHandle.prototype.requestPermission = async function (o) {
            permission.asked.push({ name: this.name, mode: o.mode, inClick: navigator.userActivation.isActive });
            return permission.answer;
        };
    });
    await pick('third.slp');
    await page.waitForFunction(() => /permission/.test(T.status()));
    const q = await page.evaluate(() => permission.asked);
    check(q.length === 1 && q[0].name === 'third.slp' && q[0].mode === 'read' && q[0].inClick, 'is asked in the click, for reading only', q);
    check((await project()).sessions.length === 0 && /^third\.slp was not opened/.test(await status()), 'refused: nothing opens, and the status says so', await status());
    await page.evaluate(() => { permission.answer = 'granted'; });
    await pick('third.slp');
    await noVideos();
    check(await target('day3/third.slp'), 'allowed: it opens');

    console.log('\n8. A file that is gone');
    await setUp();
    await pick('third.slp');
    await noVideos();
    const open = await project();
    const at = (await list()).length;
    await page.evaluate(async () => { await (await T.dir('whole')).removeEntry('project.slp'); await (await T.dir('')).removeEntry('day1', { recursive: true }); await (await T.dir('')).removeEntry('recA', { recursive: true }); });
    answer = false; asked = [];
    await pick('recA');
    await page.waitForFunction(() => /was not found/.test(T.status()));
    check(asked.length === 1 && /^recA was not found\..*Remove it from Open Recent\?$/s.test(asked[0]) && (await list()).length === at, 'a folder that is gone: said, and kept on a No', { asked, l: await list() });
    answer = true;
    await pick('labels.slp', 0);   // day1's: opened after day2's was saved
    await page.waitForFunction(() => /removed from Open Recent/.test(T.status()));
    check((await list()).filter((e) => e === 'labels.slp:file').length === 1, 'a file that is gone: off the list on a Yes, and only that one', await list());
    check(JSON.stringify(await project()) === JSON.stringify(open), 'the open project is as it was', await project());

    console.log('\n9. Clear List');
    await openMenu();
    await page.locator('#menuRecentClear').click();
    await page.waitForFunction(() => /cleared/.test(T.status()));
    await openMenu();
    check((await list()).length === 0 && /^Nothing yet\./.test(await page.locator('#menuRecentSubmenu').innerText()), 'empties it', await list());
    await closeMenu();

    console.log('\n10. No file pickers');
    await page.evaluate(() => { window.showSaveFilePicker = undefined; window.showDirectoryPicker = undefined; });
    await openMenu();
    check(/can't open a file again by itself/.test(await page.locator('#menuRecentSubmenu').innerText()), 'the menu says why', await page.locator('#menuRecentSubmenu').innerText());

    check(errors.length === 0, 'no page errors', errors);
} catch (err) {
    console.log('  ✗ ' + (err && err.stack || err));
    fails++;
} finally {
    clearTimeout(stall);
    if (browser) await browser.close();
    server.close();
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
