/**
 * campy-cage-define-planes.mjs — the cage file campy and LUC3D share
 * (`calibration.cage.json`, version 2; pose/cage-file.js), in the app: read
 * beside the calibration, opened in Define Planes, edited, saved back as a
 * cage file, and reopened (ui/campy-cage-panel.js).
 *
 * The folder is the shared fixture's calibration (campy's test rig: cameras
 * top, left, right; tests/fixtures/campy-cage-files/) with one of the shared
 * cage files beside it, and a short video per camera.
 *
 *  1. Loading reads the cage (its box made from its points and planes); Define
 *     Planes stays empty: nothing is created on load. Open cage shows.
 *  2. Open cage: a node per point, a plane per plane, a mesh object "cage",
 *     the clicks on the clicked views. A second Open changes nothing.
 *  3. Edit (a top corner raised), Save as campy cage into the opened folder:
 *     a version 2 file, made in LUC3D, its box from the floor and walls, the
 *     earlier file kept as .old; the session's cage is the saved one.
 *  4. Without the folder's handle, Save downloads the same file.
 *  5. Reopened: the saved file opens as the same nodes and planes.
 *  6. A cage drawn on other cameras is refused, and the load's status says so.
 *  7. With Define Planes left on, Open cage follows each load: shown for a
 *     folder with a cage, hidden for one without, and shown again.
 *
 * Run: node tests/e2e/campy-cage-define-planes.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const FIX = path.join(repoRoot, 'tests', 'fixtures', 'campy-cage-files');
const server = await startServer(repoRoot);

let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

const CALIB = fs.readFileSync(path.join(FIX, 'calibration.toml'), 'utf8');
const CAMS = ['top', 'left', 'right'];
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-cage-planes-'));
function writeFolder(name, video, cageText) {
    const dir = path.join(tmpRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'calibration.toml'), CALIB);
    if (cageText != null) fs.writeFileSync(path.join(dir, 'calibration.cage.json'), cageText);
    for (const cam of CAMS) {
        fs.mkdirSync(path.join(dir, cam), { recursive: true });
        fs.writeFileSync(path.join(dir, cam, '0.mp4'), video);
    }
    return dir;
}

let browser;
try {
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, acceptDownloads: true });
    const page = await context.newPage();
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('console', m => { if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 300)); });

    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });

    const video = Buffer.from(await page.evaluate(async () => {
        const enc = await import('/ui/video-encode.js');
        const canvas = document.createElement('canvas');
        canvas.width = 160; canvas.height = 128;
        const cctx = canvas.getContext('2d');
        const wr = await enc.createMp4Writer({ canvas, width: 160, height: 128, fps: 20,
            bitrate: 300000, frameCount: 6, keyFrameEveryFrames: 3 });
        for (let i = 0; i < 6; i++) { cctx.fillStyle = 'rgb(' + (30 * i) + ',60,90)'; cctx.fillRect(0, 0, 160, 128); await wr.addFrame(i); }
        const buf = new Uint8Array(await (await wr.finish()).blob.arrayBuffer());
        let s = ''; for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
        return btoa(s);
    }), 'base64');

    const loadFolder = async (dir) => {
        await page.evaluate(async () => {
            const sl = await import('/import-export/save-load.js');
            sl.newProject(true);
        });
        page.once('filechooser', async (fc) => { await fc.setFiles(dir); });
        await page.evaluate(async () => {
            const loader = await import('/loading/session-loader.js');
            await loader.handleLoadSessionFolderPerCamera();
        });
        await page.waitForFunction(() => { const AS = window.__lucid; return AS.state.session && AS.state.session.cameras.length === 3; },
            null, { timeout: 20000 });
    };
    // Entered once and left on: every load after it must redraw the panel.
    const enterPlanes = () => page.evaluate(async () => {
        const pd = await import('/ui/plane-definition.js');
        if (!pd.isPlaneModeActive()) pd.togglePlaneMode();
    });
    /** Define Planes, read off the live model. */
    const planes = () => page.evaluate(async () => {
        const pd = await import('/ui/plane-definition.js');
        const m = pd.planeModel();
        return {
            nodes: m.pool.nodes.map(n => ({ id: n.id, name: n.name, color: n.color, pin: n.pin, xyz: n.hasPoint3d() ? Array.from(n.xyz) : null })),
            planes: m.planes.map(p => ({ id: p.id, name: p.name, nodeIds: p.nodeIds.slice() })),
            objects: m.meshObjects.objects.map(o => ({ name: o.name, planeIds: o.planeIds.slice() })),
            views: m.views().filter(v => m.placedPlanes(v).length).sort(),
            status: document.getElementById('statusText').textContent,
            openShown: document.getElementById('btnOpenCampyCage').style.display !== 'none',
        };
    });

    console.log('\n1. A version 2 cage beside the calibration');
    const planesOnly = fs.readFileSync(path.join(FIX, 'v2-planes-only.cage.json'), 'utf8');
    const dirA = writeFolder('cage-a', video, planesOnly);
    await loadFolder(dirA);
    const s1 = await page.evaluate(() => {
        const s = window.__lucid.state.session;
        return { cage: s.campyCage && { n: s.campyCage.corners.length, h: s.campyCage.height, points: (s.campyCage.points || []).length },
            calib: s.calibrationFilePath };
    });
    check(s1.cage && s1.cage.n === 4 && Math.abs(s1.cage.h - 205) < 1e-6 && s1.cage.points === 9,
        `read: 4 corners, 205 high, 9 points (${JSON.stringify(s1.cage)})`);
    check(s1.calib === 'cage-a/calibration.toml', `the calibration's place in the folder is kept (${s1.calib})`);
    await enterPlanes();
    const p0 = await planes();
    check(p0.nodes.length === 0 && p0.planes.length === 0, 'Define Planes is empty: nothing made on load');
    check(p0.openShown, 'Open cage shows');

    console.log('\n2. Open cage');
    await page.click('#btnOpenCampyCage');
    const p1 = await planes();
    check(p1.nodes.length === 9 && p1.nodes.map(n => n.name).join() === 'A,B,C,D,origin,E,F,G,H', `a node per point (${p1.nodes.map(n => n.name)})`);
    check(p1.planes.length === 5 && p1.planes[0].name === 'Ground' && p1.planes[0].nodeIds.join() === '4,3,2,1,5', 'a plane per plane, its points in order');
    check(p1.objects.length === 1 && p1.objects[0].name === 'cage' && p1.objects[0].planeIds.length === 5, 'a mesh object "cage" grouping them');
    check(p1.views.join() === 'left,top', `placed on the clicked views (${p1.views})`);
    check(p1.nodes[0].color === '#ff5252' && p1.nodes[6].pin === 'plane-locked', 'colours and pins kept');
    check(/Opened the campy cage: 9 nodes, 5 planes/.test(p1.status), `status: ${p1.status}`);
    const dirty = await page.evaluate(() => window.__lucid.state.isDirty);
    check(dirty === true, 'the project is marked changed');
    await page.click('#btnOpenCampyCage');
    const p1b = await planes();
    check(p1b.nodes.length === 9 && p1b.planes.length === 5 && /already open/.test(p1b.status), 'a second Open changes nothing, and says so');

    console.log('\n3. Edit, then Save as campy cage into the folder');
    // Raise top corner E (no pin) to 260: the walls' tops are then 260, 200, 220, 210, median 215.
    await page.evaluate(async () => {
        const pd = await import('/ui/plane-definition.js');
        const n = pd.planeModel().pool.getNode(6);
        n.setPoint3d([n.xyz[0], n.xyz[1], 260]);
        // The opened folder, as showDirectoryPicker gives it: an origin-private folder named as the picked one.
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('cage-a', { create: true });
        const old = await (await dir.getFileHandle('calibration.cage.json', { create: true })).createWritable();
        await old.write('{"kind": "campy cage", "version": 1}\n'); await old.close();
        window.__lucid.state.session._recordingFolder = dir;
    });
    await page.click('#btnSaveCampyCage');
    await page.waitForFunction(() => /Saved calibration\.cage\.json|Not saved/.test(document.getElementById('statusText').textContent), null, { timeout: 10000 });
    const saved = await page.evaluate(async () => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('cage-a');
        const text = async (n) => (await (await dir.getFileHandle(n)).getFile()).text();
        const s = window.__lucid.state.session;
        return { text: await text('calibration.cage.json'), old: await text('calibration.cage.json.old'),
            status: document.getElementById('statusText').textContent, sessionH: s.campyCage && s.campyCage.height };
    });
    const file = JSON.parse(saved.text);
    check(file.kind === 'campy cage' && file.version === 2 && file.made === 'luc3d', 'a version 2 cage file, made in LUC3D');
    check(file.corners.length === 4 && file.height === 215, `its box from the floor and walls: 4 corners, ${file.height} high`);
    check(file.points.length === 9 && file.planes.length === 5 && file.planes[0].role === 'floor' && file.planes[1].role === 'wall',
        'its points and planes as drawn, roles from the names');
    check(file.cameras.map(c => c.name).join() === 'top,left,right', 'the session\'s cameras');
    check(Object.keys(file.clicks).sort().join() === 'left,top' && file.points[5].clicks === undefined,
        'clicks only where clicked (a reprojected top is not a click)');
    check(file.reproj_px !== null && file.reproj_px < 0.5, `its corners land on their clicks (${file.reproj_px} px)`);
    check(saved.old.includes('"version": 1'), 'the earlier file is kept as .old');
    check(/Saved calibration\.cage\.json beside calibration\.toml/.test(saved.status), `status: ${saved.status}`);
    check(saved.sessionH === 215, 'the session\'s cage is now the saved one');

    console.log('\n4. Without the folder, Save downloads it');
    await page.evaluate(() => { window.__lucid.state.session._recordingFolder = null; });
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#btnSaveCampyCage')]);
    const dlPath = await dl.path();
    check(dl.suggestedFilename() === 'calibration.cage.json', `downloaded as ${dl.suggestedFilename()}`);
    check(fs.readFileSync(dlPath, 'utf8') === saved.text, 'the same file');

    console.log('\n5. Reopened: the same nodes and planes');
    const dirB = writeFolder('cage-b', video, saved.text);
    await loadFolder(dirB);
    await enterPlanes();
    check((await planes()).nodes.length === 0, 'a new project starts with no planes');
    await page.click('#btnOpenCampyCage');
    const p2 = await planes();
    const edited = JSON.parse(JSON.stringify(p1.nodes));
    edited[5].xyz[2] = 260;
    const round = (ns) => ns.map(n => ({ ...n, xyz: n.xyz && n.xyz.map(v => Math.round(v * 1000) / 1000) }));
    check(JSON.stringify(round(p2.nodes)) === JSON.stringify(round(edited)), 'the same nodes (ids, names, colours, pins, 3D)');
    check(JSON.stringify(p2.planes) === JSON.stringify(p1.planes) && JSON.stringify(p2.objects) === JSON.stringify(p1.objects),
        'the same planes and mesh object');
    check(p2.views.join() === 'left,top', 'placed on the same views');

    console.log('\n6. A cage drawn on other cameras is refused');
    const other = fs.readFileSync(path.join(FIX, 'v2-other-calibration.cage.json'), 'utf8');
    await loadFolder(writeFolder('cage-c', video, other));
    await page.waitForFunction(() => !/Loading/i.test(document.getElementById('statusText').textContent), null, { timeout: 10000 }).catch(() => {});
    const s6 = await page.evaluate(() => ({ cage: window.__lucid.state.session.campyCage, status: document.getElementById('statusText').textContent }));
    check(s6.cage === null, 'no cage');
    check(/calibration\.cage\.json is not used: .*drawn on another calibration/.test(s6.status), `the load's status says why: ${s6.status}`);
    await enterPlanes();
    check(!(await planes()).openShown, 'and Open cage does not show');

    console.log('\n7. Define Planes left on while folders load');
    const modeOn = () => page.evaluate(async () => (await import('/ui/plane-definition.js')).isPlaneModeActive());
    check(await modeOn(), 'the mode is still on');
    await loadFolder(writeFolder('cage-d', video, planesOnly));
    check((await planes()).openShown, 'a folder with a cage: Open cage shows');
    await loadFolder(writeFolder('no-cage', video, null));
    const p7 = await planes();
    check(!p7.openShown && p7.nodes.length === 0, 'a folder without one: Open cage hides, no nodes');
    await loadFolder(dirA);
    check((await planes()).openShown && await modeOn(), 'a cage again: Open cage shows, the mode never left');
} catch (e) {
    console.log('  ✗ threw:', e && e.stack || e);
    fails++;
} finally {
    if (browser) await browser.close();
    await server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(fails ? `\nFAIL (${fails})` : '\nPASS');
process.exit(fails ? 1 : 0);
