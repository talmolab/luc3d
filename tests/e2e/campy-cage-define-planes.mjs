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
 *  8. A floor corner whose clicked views disagree (two moved, one not) is
 *     refused at Save, naming the view that is off; turned off there, it saves.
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
        canvas.width = 1280; canvas.height = 1024;
        const cctx = canvas.getContext('2d');
        const wr = await enc.createMp4Writer({ canvas, width: 1280, height: 1024, fps: 20,
            bitrate: 300000, frameCount: 6, keyFrameEveryFrames: 3 });
        for (let i = 0; i < 6; i++) { cctx.fillStyle = 'rgb(' + (30 * i) + ',60,90)'; cctx.fillRect(0, 0, 1280, 1024); await wr.addFrame(i); }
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
    check(p1.views.join() === 'left,right,top', `placed in every view that sees it, clicked or not (${p1.views})`);
    check(p1.nodes[0].color === '#ff5252' && p1.nodes[6].pin === 'plane-locked', 'colours and pins kept');
    check(/Opened the campy cage: 9 nodes, 5 planes/.test(p1.status), `status: ${p1.status}`);
    const dirty = await page.evaluate(() => window.__lucid.state.isDirty);
    check(dirty === true, 'the project is marked changed');
    console.log('\n2b. The opened cage draws as lines, as campy-live-view draws it');
    const outline = await page.evaluate(async () => {
        const pd = await import('/ui/plane-definition.js');
        const R = await import('/ui/rendering.js');
        const AS = await import('/ui/app-state.js');
        const m = pd.planeModel();
        R.drawAllOverlays(AS.state.currentFrame || 0);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        // Ink at the middle of each side: the floor's (A-B-C-D, origin inside)
        // and the uprights (A-E, B-F, C-G, D-H), in a clicked view (top) and
        // one with no click (right), where the cage is reprojected.
        const SIDES = [[1, 2], [2, 3], [3, 4], [4, 1], [1, 6], [2, 7], [3, 8], [4, 9]];
        const inkIn = (name) => {
            const v = AS.state.views.find(x => x.name === name);
            const inst = m.getInstance(name);
            const c = v.overlayCanvas, ctx = c.getContext('2d');
            const sx = c.width / v.videoWidth, sy = c.height / v.videoHeight;
            return SIDES.map(([a, b]) => {
                const ia = m.pool.indexOf(a), ib = m.pool.indexOf(b);
                if (!inst || !inst.hasPoint(ia) || !inst.hasPoint(ib)) return -1;
                const px = Math.round((inst.getX(ia) + inst.getX(ib)) / 2 * sx), py = Math.round((inst.getY(ia) + inst.getY(ib)) / 2 * sy);
                if (px < 2 || py < 2 || px > c.width - 3 || py > c.height - 3) return 'off';
                const d = ctx.getImageData(px - 2, py - 2, 5, 5).data;
                let n = 0;
                // A line's ink (the floor's or, on a side it shares, a wall's: drawn once over the other).
                for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 100) n++;
                return n;
            });
        };
        const ink = { top: inkIn('top'), right: inkIn('right') };
        const grp = AS.viewport3d && AS.viewport3d.scene.children.find(ch => ch.name === 'planes');
        let edges3d = 0;
        if (grp) for (const g of grp.children) for (const ch of g.children) if (/^planeEdge_/.test(ch.name)) edges3d++;
        return {
            planes: m.planes.map(p => ({ name: p.name, filled: !!p.filled, edges: p.edges.map(e => e.slice()) })),
            ink, has3d: !!AS.viewport3d, edges3d,
        };
    });
    const loop = (edges, ids) => {
        const deg = new Map();
        edges.forEach(([a, b]) => { deg.set(a, (deg.get(a) || 0) + 1); deg.set(b, (deg.get(b) || 0) + 1); });
        return edges.length === ids.length && ids.every(i => deg.get(i) === 2) && deg.size === ids.length;
    };
    const ground = outline.planes[0];
    check(loop(ground.edges, [1, 2, 3, 4]), `the floor's outline is a closed loop round A-B-C-D, origin left off (${JSON.stringify(ground.edges)})`);
    const wallIds = { 'wall A': [1, 2, 7, 6], 'wall B': [2, 3, 8, 7], 'wall C': [3, 4, 9, 8], 'wall D': [4, 1, 6, 9] };
    check(outline.planes.slice(1).every(p => loop(p.edges, wallIds[p.name])), 'each wall is outlined by its four sides');
    check(outline.planes.every(p => !p.filled), 'no fill: lines only, as campy draws');
    for (const view of ['top', 'right']) {
        const on = outline.ink[view].filter(n => n !== 'off');
        check(on.length >= 6 && on.every(n => n >= 3), `the floor's sides and the uprights are drawn in ${view} (ink at each side's middle: ${outline.ink[view]})`);
    }
    check(outline.has3d && outline.edges3d === 20, `and in 3D: ${outline.edges3d} edges (4 floor + 4 x 4 walls)`);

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

    // A floor corner dragged in 2D loses its 3D (onPlaneChanged); Save must
    // solve it again from its clicks, or refuse naming it: never a shorter floor.
    const dragCorner = (view, id, dx, dy, clearIn) => page.evaluate(async ([view, id, dx, dy, clearIn]) => {
        const pd = await import('/ui/plane-definition.js');
        const m = pd.planeModel(), cb = pd.planeInteractionCallbacks(), i = m.pool.indexOf(id);
        let cleared = null;
        if (clearIn) {
            const other = m.getInstance(clearIn);
            cleared = other.getPoint(i);
            other.clearPoint(i);
            cb.onPlaneChanged(other, [i], { moved: true });
        }
        const inst = m.getInstance(view), [x, y] = inst.getPoint(i);
        inst.setPoint(i, x + dx, y + dy);
        cb.onPlaneChanged(inst, [i], { moved: true });
        return { has3d: m.pool.getNode(id).hasPoint3d(), cleared };
    }, [view, id, dx, dy, clearIn || null]);
    const xyzOf = (id) => page.evaluate(async (id) => {
        const pd = await import('/ui/plane-definition.js');
        const n = pd.planeModel().pool.getNode(id);
        return n.hasPoint3d() ? Array.from(n.xyz) : null;
    }, id);
    const xyzA = await xyzOf(1);
    // D clicked in one view only: refused, and the folder's file is untouched.
    const dD = await dragCorner('top', 4, 0.3, 0, 'left');
    check(!dD.has3d, 'a 2D drag clears that corner\'s 3D');
    await page.click('#btnSaveCampyCage');
    const refused = await page.evaluate(async () => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('cage-a');
        return { status: document.getElementById('statusText').textContent,
            text: await (await (await dir.getFileHandle('calibration.cage.json')).getFile()).text() };
    });
    check(/^Cage not saved: D has no 3D: click it in a second view$/.test(refused.status) && refused.text.includes('"version": 1'),
        `a corner clicked in one view: refused, named, nothing written (${refused.status})`);
    // Its click in left back; then A dragged in top: both solved again at Save.
    await page.evaluate(async (xy) => {
        const pd = await import('/ui/plane-definition.js');
        const m = pd.planeModel(), inst = m.getInstance('left'), i = m.pool.indexOf(4);
        inst.setPoint(i, xy[0], xy[1]); inst.setNodeDerived(i, false);
        pd.planeInteractionCallbacks().onPlaneChanged(inst, [i], { moved: true });
    }, dD.cleared);
    const dA = await dragCorner('top', 1, 0.3, 0);
    check(!dA.has3d, 'A dragged in top: no 3D until solved');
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
    // 215 from the walls' tops; A and D, solved again, move the floor a little.
    check(file.corners.length === 4 && Math.abs(file.height - 215) < 0.5, `its box from the floor and walls: 4 corners, ${file.height} high`);
    check(file.points.length === 9 && file.planes.length === 5 && file.planes[0].role === 'floor' && file.planes[1].role === 'wall',
        'its points and planes as drawn, roles from the names');
    check(file.cameras.map(c => c.name).join() === 'top,left,right', 'the session\'s cameras');
    check(Object.keys(file.clicks).sort().join() === 'left,top' && file.points[5].clicks === undefined,
        'clicks only where clicked (a reprojected top is not a click)');
    check(file.reproj_px !== null && file.reproj_px < 0.5, `its corners land on their clicks (${file.reproj_px} px)`);
    check(saved.old.includes('"version": 1'), 'the earlier file is kept as .old');
    check(/Saved calibration\.cage\.json beside calibration\.toml/.test(saved.status), `status: ${saved.status}`);
    check(saved.sessionH === file.height, 'the session\'s cage is now the saved one');
    const afterSave = (await planes()).nodes;
    const xyzA2 = await xyzOf(1);
    check(xyzA2 && Math.hypot(xyzA2[0] - xyzA[0], xyzA2[1] - xyzA[1], xyzA2[2] - xyzA[2]) < 3,
        `the dragged corners were solved again from their clicks, not left out (A moved ${xyzA2 ? Math.hypot(xyzA2[0] - xyzA[0], xyzA2[1] - xyzA[1], xyzA2[2] - xyzA[2]).toFixed(2) : '-'} mm)`);
    check(/9 points, 5 planes/.test(saved.status), `counts in the status: ${saved.status}`);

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
    const edited = afterSave;
    const round = (ns) => ns.map(n => ({ ...n, xyz: n.xyz && n.xyz.map(v => Math.round(v * 1000) / 1000) }));
    check(JSON.stringify(round(p2.nodes)) === JSON.stringify(round(edited)), 'the same nodes (ids, names, colours, pins, 3D)');
    check(JSON.stringify(p2.planes) === JSON.stringify(p1.planes) && JSON.stringify(p2.objects) === JSON.stringify(p1.objects),
        'the same planes and mesh object');
    check(p2.views.join() === 'left,right,top', 'placed on the same views');
    // Only the floor left: the status counts one plane as "1 plane".
    await page.evaluate(async () => {
        const pd = await import('/ui/plane-definition.js');
        pd.planeModel().planes.slice(1).map(p => p.id).forEach(id => pd.planeModel().deletePlane(id));
    });
    await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#btnSaveCampyCage')]);
    const one = await page.evaluate(() => document.getElementById('statusText').textContent);
    check(/, 9 points, 1 plane$/.test(one), `one plane is "1 plane": ${one}`);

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

    console.log('\n8. A floor corner whose views disagree is not saved');
    await page.click('#btnOpenCampyCage');
    // B clicked in all three views, then moved 150 along y in top and right; left keeps the old click.
    await page.evaluate(async () => {
        const pd = await import('/ui/plane-definition.js');
        const { reprojectPointCamera } = await import('/pose/triangulation.js');
        const m = pd.planeModel(), cb = pd.planeInteractionCallbacks(), i = m.pool.indexOf(2);
        const cams = window.__lucid.state.session.cameras, cam = (n) => cams.find(c => c.name === n);
        const X = Array.from(m.pool.getNode(2).xyz), moved = [X[0], X[1] + 150, X[2]];
        for (const [view, at] of [['right', X], ['top', moved], ['right', moved]]) {
            const inst = m.ensureInstance(view), xy = reprojectPointCamera(at, cam(view));
            inst.setPoint(i, xy[0], xy[1]);
            cb.onPlaneChanged(inst, [i], { moved: true });
        }
        window.__downloads = 0;
    });
    page.on('download', () => page.evaluate(() => { window.__downloads++; }).catch(() => {}));
    await page.click('#btnSaveCampyCage');
    await page.waitForTimeout(500);
    const r8 = await page.evaluate(() => ({ status: document.getElementById('statusText').textContent, downloads: window.__downloads }));
    check(/^Cage not saved: B: left is \d+ px from where the others put it: drag it there, or turn it off in that view \(right click\)$/.test(r8.status) && r8.downloads === 0,
        `refused, naming the corner and the view that is off; nothing written (${r8.status})`);
    // Turned off in left (a right click on it): the cameras left agree, and it saves.
    await page.evaluate(async () => {
        const pd = await import('/ui/plane-definition.js');
        const m = pd.planeModel(), inst = m.getInstance('left'), i = m.pool.indexOf(2);
        inst.nulledNodes.add(i);
        pd.planeInteractionCallbacks().onPlaneChanged(inst, [i], { moved: false });
    });
    const [dl8] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.click('#btnSaveCampyCage')]);
    const f8 = JSON.parse(fs.readFileSync(await dl8.path(), 'utf8'));
    check(f8.corners.length === 4 && f8.reproj_px !== null && f8.reproj_px < 1, `then saved, its corners on their clicks (reproj_px ${f8.reproj_px})`);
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
