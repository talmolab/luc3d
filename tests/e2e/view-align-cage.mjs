/**
 * view-align-cage.mjs — a session with a campy cage (`calibration.cage.json`
 * beside its calibration) shows its 3D view standing on the cage's floor:
 * grid on the floor, up the cage's up, the orbit on the floor's middle. Only
 * the drawing moves (ui/view-frame-3d.js, `Viewport3D.setViewFrame`).
 *
 * The folder is the campy fixture's two cameras (camera 0 at the origin
 * looking along +Z, as in a real campy calibration) with a floor 500 mm in
 * front of them, so the calibration's +Z points INTO the floor: the view used
 * to show such a box upside down.
 *
 *  1. Loading the folder reads the cage and the view stands on it; the cameras
 *     keep the calibration's numbers.
 *  2. A user's origin (Set Origin) wins; clearing it brings the cage back,
 *     and Reset says so.
 *  3. View ▸ Align 3D View to Cage turns it off and on, and the choice
 *     outlives a reload (browser-local, never the file).
 *  4. A folder without a cage: the calibration's frame, as before.
 *  5. File ▸ Load Calibration keeps the cage for the same cameras, moves it
 *     with a re-based calibration, and drops it for cameras that moved apart.
 *  6. Export 3D Video and Export Video Overlays' 3D pane show what the main
 *     view shows: the cage floor, and a user's origin over it.
 *  7. 3D mesh objects (Define Planes) are measured and exported in that frame.
 *  8. Set as New Calibration writes the cage, moved with the cameras, as
 *     calibration-rebased.cage.json beside calibration-rebased.toml: into the
 *     folder the session was opened from (one permission prompt, no picker),
 *     else into a folder the user picks; the folder reopened with both files
 *     stands on the same floor. A session without a cage gets the file picker
 *     and one file. Export New Calibration downloads the same two files.
 *
 * Run: node tests/e2e/view-align-cage.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const FIX = path.join(repoRoot, 'tests', 'fixtures', 'campy-recording');
const server = await startServer(repoRoot);

let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };
const near3 = (a, b, tol = 1e-6) => !!a && !!b && [0, 1, 2].every(k => Math.abs(a[k] - b[k]) <= tol);
const mid4 = (c) => [0, 1, 2].map(k => (c[0][k] + c[1][k] + c[2][k] + c[3][k]) / 4);

const CALIB = fs.readFileSync(path.join(FIX, 'calibration.toml'), 'utf8');
// Floor 500 mm in front of camera 0, up toward the cameras.
const CAGE = {
    kind: 'campy cage', version: 1, units: "the calibration's (mm)",
    corners: [[-100, -80, 500], [100, -80, 500], [100, 80, 500], [-100, 80, 500]],
    up: [0, 0, -1], height: 150, margin: 30,
};
const FLOOR_MID = [0, 0, 500];

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-cage-view-'));
function writeFolder(name, video, withCage) {
    const dir = path.join(tmpRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'calibration.toml'), CALIB);
    if (withCage) fs.writeFileSync(path.join(dir, 'calibration.cage.json'), JSON.stringify(CAGE, null, 1));
    for (const cam of ['Camera0', 'Camera1']) {
        fs.mkdirSync(path.join(dir, cam), { recursive: true });
        fs.writeFileSync(path.join(dir, cam, '0.mp4'), video);
    }
    return dir;
}

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('console', m => { if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 300)); });

    const open = async () => {
        await page.goto(`http://localhost:${server.port}/index.html`);
        await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });
    };
    await open();

    const video = Buffer.from(await page.evaluate(async () => {
        const enc = await import('/ui/video-encode.js');
        const canvas = document.createElement('canvas');
        canvas.width = 160; canvas.height = 120;
        const cctx = canvas.getContext('2d');
        const wr = await enc.createMp4Writer({ canvas, width: 160, height: 120, fps: 20,
            bitrate: 300000, frameCount: 10, keyFrameEveryFrames: 5 });
        for (let i = 0; i < 10; i++) { cctx.fillStyle = 'rgb(' + (20 * i) + ',60,90)'; cctx.fillRect(0, 0, 160, 120); await wr.addFrame(i); }
        const buf = new Uint8Array(await (await wr.finish()).blob.arrayBuffer());
        let s = ''; for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
        return btoa(s);
    }), 'base64');

    const withCage = writeFolder('with-cage', video, true);
    const noCage = writeFolder('no-cage', video, false);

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
        await page.waitForFunction(() => { const AS = window.__lucid; return AS.state.session && AS.state.session.cameras.length === 2; },
            null, { timeout: 20000 });
    };

    /** What the 3D view shows, read from the live viewport. */
    const view = () => page.evaluate(async () => {
        const AS = await import('/ui/app-state.js');
        const vp = AS.viewport3d, s = AS.state.session;
        if (!vp) return { noViewport: true };
        const f = vp.shownFrame();
        const pivot = vp._framePivot;
        pivot.updateMatrixWorld(true);
        // GridHelper lies in its local XZ plane, so its normal is local +Y.
        const n = vp._gridFloor.localToWorld(new window.THREE.Vector3(0, 1, 0))
            .sub(vp._gridFloor.localToWorld(new window.THREE.Vector3(0, 0, 0))).normalize();
        return {
            cage: s && s.campyCage ? { up: s.campyCage.up, n: s.campyCage.corners.length } : null,
            source: f ? (f.source || 'origin') : null,
            origin: f ? f.origin : null, zAxis: f ? f.zAxis : null,
            pivotPos: pivot.position.toArray(),
            pivotIdentity: pivot.quaternion.equals(new window.THREE.Quaternion()) && pivot.position.length() === 0,
            target: vp.controls.target.toArray(),
            camUp: vp.threeCamera.up.toArray(),
            gridNormal: n.toArray(),
            tvec1: s.cameras.find(c => c.name === 'Camera1').tvec.slice(),
            rvec0: Array.from(s.cameras.find(c => c.name === 'Camera0').rvec),
            stored: localStorage.getItem('view3dAlignToCage'),
        };
    });
    const clickMenu = (id) => page.evaluate((id) => document.getElementById(id).click(), id);
    const statusText = () => page.evaluate(() => document.getElementById('statusText').textContent);
    /** Set or clear a user origin the way Set Origin does (state + main view). */
    const setUserOrigin = (args) => page.evaluate(async (args) => {
        const AS = await import('/ui/app-state.js');
        const PS = await import('/ui/plane-state.js');
        const OF = await import('/pose/origin-frame.js');
        const f = args ? OF.buildOriginFrame(args.origin, args.z) : null;
        if (f) { f.sourceNode = 'n'; f.sourcePlane = 'p'; }
        PS.originState.frame = f;
        AS.viewport3d.setOriginFrame(f);
    }, args);

    // =================================================================
    console.log('\n1. A folder with a cage: the view stands on its floor');
    {
        await loadFolder(withCage);
        await page.waitForTimeout(400);                    // the deferred fit
        const v = await view();
        console.log('  measured:', JSON.stringify(v));
        check(v.cage && v.cage.n === 4, 'the session has the cage');
        check(v.source === 'cage', 'the view shows the cage\'s frame');
        check(near3(v.origin, FLOOR_MID) && near3(v.pivotPos, FLOOR_MID), 'the grid sits on the middle of the floor');
        check(near3(v.zAxis, [0, 0, -1]) && near3(v.camUp, [0, 0, -1], 1e-6), 'up is the cage\'s up (the calibration\'s -Z here)');
        check(Math.abs(Math.abs(v.gridNormal[2]) - 1) < 1e-6, 'the grid lies flat on the floor');
        check(near3(v.target, FLOOR_MID, 1e-3), 'the orbit turns about the floor\'s middle');
        check(near3(v.tvec1, [-150, 0, 0]) && near3(v.rvec0, [0, 0, 0]), 'the cameras keep the calibration\'s numbers');
    }

    // =================================================================
    console.log('\n2. Set Origin wins; clearing it brings the cage back');
    {
        await page.evaluate(async () => {
            const AS = await import('/ui/app-state.js');
            const of = await import('/pose/origin-frame.js');
            AS.viewport3d.setOriginFrame(of.buildOriginFrame([10, 0, 0], [0, 0, 1]));
        });
        let v = await view();
        check(v.source === 'origin' && near3(v.pivotPos, [10, 0, 0]) && near3(v.camUp, [0, 0, 1]), 'the user\'s origin is shown');
        await page.evaluate(async () => { (await import('/ui/app-state.js')).viewport3d.setOriginFrame(null); });
        v = await view();
        check(v.source === 'cage' && near3(v.pivotPos, FLOOR_MID), 'cleared: back on the cage floor');
        // Set Origin's own Reset (ui/origin-definition.js clearOrigin) says where the view went.
        await setUserOrigin({ origin: [10, 0, 0], z: [0, 0, 1] });
        await page.evaluate(async () => { (await import('/ui/origin-definition.js')).clearOrigin(); });
        v = await view();
        const st = await statusText();
        check(v.source === 'cage' && /cage floor/.test(st), `Reset to Calibration Origin goes back to the cage floor and says so ("${st}")`);
    }

    // =================================================================
    console.log('\n3. View ▸ Align 3D View to Cage');
    {
        await clickMenu('menuAlignToCage');
        let v = await view();
        check(v.source === null && v.pivotIdentity && near3(v.camUp, [0, 0, 1]), 'off: the calibration\'s own frame');
        check(v.stored === 'off', 'the choice is in localStorage');
        await open();
        await loadFolder(withCage);
        v = await view();
        check(v.source === null && v.cage, 'after a reload it stays off (the session still has its cage)');
        await clickMenu('menuAlignToCage');
        v = await view();
        check(v.source === 'cage' && v.stored === null, 'on again: the cage floor, nothing stored');
    }

    // =================================================================
    console.log('\n4. A folder without a cage: as before');
    {
        await loadFolder(noCage);
        const v = await view();
        check(!v.cage && v.source === null && v.pivotIdentity, 'the calibration\'s frame, grid at its origin');
    }

    // =================================================================
    console.log('\n5. File ▸ Load Calibration keeps the cage for the same cameras');
    {
        const loadCalib = async (file) => {
            page.once('filechooser', async (fc) => { await fc.setFiles(file); });
            await page.evaluate(async () => { await (await import('/loading/session-loader.js')).handleLoadCalibration(); });
            await page.waitForTimeout(200);
        };
        await loadFolder(withCage);
        check((await view()).source === 'cage', 'loaded with its cage');
        await loadCalib(path.join(withCage, 'calibration.toml'));
        let v = await view();
        check(v.cage && v.source === 'cage' && near3(v.origin, FLOOR_MID), 'the same calibration again: the cage stays where it was');

        // Every camera moved by one rigid motion (what Set as New Calibration writes).
        const made = await page.evaluate(async () => {
            const AS = await import('/ui/app-state.js');
            const OF = await import('/pose/origin-frame.js');
            const pd = await import('/pose/pose-data.js');
            const fio = await import('/import-export/file-io.js');
            const frame = OF.buildOriginFrame([10, 20, 500], [0, 0, -1], [1, 0, 0]);
            const cams = AS.state.session.cameras;
            const moved = cams.map(c => { const r = OF.rebaseExtrinsics(c.rotationMatrix, c.tvec, frame); return new pd.Camera(c.name, c.matrix, c.dist, r.rvec, r.tvec, c.size); });
            const apart = cams.map((c, i) => new pd.Camera(c.name, c.matrix, c.dist, Array.from(c.rvec),
                Array.from(c.tvec).map((x, k) => x + (i === 1 && k === 0 ? 50 : 0)), c.size));
            return { rebased: fio.exportCalibrationTOML(moved), apart: fio.exportCalibrationTOML(apart),
                mid: OF.applyOriginFrame(frame, [0, 0, 500]), up: OF.mulMat3Vec3(frame.R, [0, 0, -1]) };
        });
        const rebasedFile = path.join(tmpRoot, 'rebased.toml'), apartFile = path.join(tmpRoot, 'apart.toml');
        fs.writeFileSync(rebasedFile, made.rebased);
        fs.writeFileSync(apartFile, made.apart);
        await loadCalib(rebasedFile);
        v = await view();
        check(v.source === 'cage' && near3(v.origin, made.mid, 1e-6) && near3(v.zAxis, made.up, 1e-9),
            'a re-based calibration: the cage moves with the cameras, onto the same floor');
        await loadCalib(apartFile);
        v = await view();
        const st = await statusText();
        check(!v.cage && v.source === null, 'one camera moved 50 mm apart: the cage is dropped, the calibration\'s frame');
        check(/cage no longer fits/.test(st) && /moved apart/.test(st), `and the status says why ("${st}")`);
    }

    // =================================================================
    console.log('\n6. The export viewports show what the main view shows');
    {
        await loadFolder(withCage);
        // Note every Viewport3D that draws a frame, to find the exports' own.
        await page.evaluate(async () => {
            const { Viewport3D } = await import('/ui/viewport3d.js');
            window.__vps = new Set();
            const orig = Viewport3D.prototype.setFrame;
            Viewport3D.prototype.setFrame = function (g) { window.__vps.add(this); return orig.call(this, g); };
        });
        const exportFrames = (menuId, closeSel) => page.evaluate(async ({ menuId, closeSel }) => {
            const AS = await import('/ui/app-state.js');
            window.__vps.clear();
            document.getElementById(menuId).click();
            for (let i = 0; i < 40 && ![...window.__vps].some(v => v !== AS.viewport3d); i++) await new Promise(r => setTimeout(r, 100));
            const vp = [...window.__vps].find(v => v !== AS.viewport3d);
            const f = vp ? vp.shownFrame() : undefined;
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await new Promise(r => setTimeout(r, 200));
            const left = document.querySelector(closeSel);
            if (left) left.remove();
            return f === undefined ? { none: true } : { source: f ? (f.source || 'origin') : null, origin: f ? f.origin : null };
        }, { menuId, closeSel });
        let a = await exportFrames('menuExportVideo3d', '.multi-frame-modal');
        let b = await exportFrames('menuExportOverlayVideo', '#ovExportOverlay');
        check(a.source === 'cage' && near3(a.origin, FLOOR_MID), `Export 3D Video stands on the cage floor (${JSON.stringify(a)})`);
        check(b.source === 'cage' && near3(b.origin, FLOOR_MID), `Export Video Overlays' 3D pane stands on it too (${JSON.stringify(b)})`);
        await setUserOrigin({ origin: [10, 0, 0], z: [0, 0, 1] });
        a = await exportFrames('menuExportVideo3d', '.multi-frame-modal');
        b = await exportFrames('menuExportOverlayVideo', '#ovExportOverlay');
        check(a.source === 'origin' && near3(a.origin, [10, 0, 0]), 'with a user origin, Export 3D Video shows it, as the main view does');
        check(b.source === 'origin' && near3(b.origin, [10, 0, 0]), 'and so does the overlay export\'s 3D pane');
        await setUserOrigin(null);
    }

    // =================================================================
    console.log('\n7. 3D mesh objects are measured and exported in the shown frame');
    {
        const geo = await page.evaluate(async () => {
            const P = await import('/ui/plane-definition.js');
            const MO = await import('/ui/mesh-objects.js');
            const PM = await import('/import-export/plane-metadata.js');
            const VF = await import('/ui/view-frame-3d.js');
            PM.resetPlaneState();
            const model = P.planeModel();
            const mk = (name, xyz) => { const n = model.addNode(name); n.setPoint3d(xyz); return n; };
            // The floor (z = 500, the cage's) and a wall rising toward the cameras (-Z).
            const c = [mk('a', [-100, -80, 500]), mk('b', [100, -80, 500]), mk('c', [100, 80, 500]), mk('d', [-100, 80, 500])];
            const top = mk('top', [-100, -80, 350]);
            const ring = (plane, nodes) => { nodes.forEach(n => model.addNodeToPlane(plane, n.id)); for (let i = 0; i < nodes.length; i++) plane.addEdge(nodes[i].id, nodes[(i + 1) % nodes.length].id); };
            const floor = P.createPlane('floor'), wall = P.createPlane('wall');
            ring(floor, c); ring(wall, [c[0], c[1], top]);
            const obj = model.meshObjects.createObject ? model.meshObjects.createObject('box') : null;
            const o = obj || (document.getElementById('btnNewMeshObject').click(), model.meshObjects.objects[0]);
            model.planes.forEach(p => o.addPlane(p.id));
            const measure = () => {
                const g = MO.meshObjectGeometry(o);
                let zs = [];
                for (let i = 2; i < g.vertices.length; i += 3) zs.push(+g.vertices[i].toFixed(6));
                // The floor's triangles' normal, from the first triangle on it.
                const V = (k) => [g.vertices[3 * k], g.vertices[3 * k + 1], g.vertices[3 * k + 2]];
                let nz = null;
                for (let t = 0; t < g.triangles.length; t += 3) {
                    const [p, q, r] = [V(g.triangles[t]), V(g.triangles[t + 1]), V(g.triangles[t + 2])];
                    const u = [q[0] - p[0], q[1] - p[1], q[2] - p[2]], w = [r[0] - p[0], r[1] - p[1], r[2] - p[2]];
                    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
                    const len = Math.hypot(...n);
                    if (Math.abs(n[2]) / len > 0.99) { nz = n[2] / len; break; }
                }
                return { zs, nz, words: VF.shownFrameWords(window.__lucid.state.session) };
            };
            const cage = measure();
            localStorage.setItem('view3dAlignToCage', 'off');
            const calib = measure();
            localStorage.removeItem('view3dAlignToCage');
            return { cage, calib };
        });
        check(geo.cage.zs.filter(z => z === 0).length === 4 && geo.cage.zs.some(z => Math.abs(z - 150) < 1e-6),
            `with the cage, the floor's corners are at height 0 and the wall's top 150 up (${geo.cage.zs.join(', ')})`);
        check(geo.cage.nz > 0.99, `and the floor's faces point up, into the box (normal z ${geo.cage.nz})`);
        check(/cage floor/.test(geo.cage.words), `the export's status says which frame ("${geo.cage.words}")`);
        check(geo.calib.zs.filter(z => z === 500).length === 4 && /calibration/.test(geo.calib.words),
            'with the cage alignment off: the calibration\'s frame, as before');
        await setUserOrigin({ origin: [100, -80, 500], z: [0, 0, -1] });
        const withOrigin = await page.evaluate(async () => {
            const P = await import('/ui/plane-definition.js');
            const MO = await import('/ui/mesh-objects.js');
            const g = MO.meshObjectGeometry(P.planeModel().meshObjects.objects[0]);
            let best = Infinity;
            for (let i = 0; i < g.vertices.length; i += 3) best = Math.min(best, Math.hypot(g.vertices[i], g.vertices[i + 1], g.vertices[i + 2]));
            return best;
        });
        check(withOrigin < 1e-9, 'a user origin still wins: its node sits at (0, 0, 0)');
        await setUserOrigin(null);
    }

    // =================================================================
    console.log('\n8. Set as New Calibration writes the moved cage beside the new calibration');
    {
        /** Set an origin and run Set as New Calibration on the active session,
         *  through stand-in pickers that keep what is written. */
        const rebase = (opts = {}) => page.evaluate(async ({ failName, recording }) => {
            const AS = await import('/ui/app-state.js');
            const O = await import('/ui/origin-definition.js');
            const OF = await import('/pose/origin-frame.js');
            const RB = await import('/ui/origin-rebase.js');
            const s = AS.state.session;
            RB.resetCalibrationHandle();
            const files = {}, calls = { dir: 0, save: 0, perm: 0 };
            const fileHandle = (name) => ({
                kind: 'file', name,
                createWritable: async () => {
                    let buf = '';
                    return {
                        write: async (t) => { if (name === failName) throw new DOMException('disk full', 'QuotaExceededError'); buf += t; },
                        close: async () => { files[name] = buf; }, abort: async () => {},
                    };
                },
            });
            // Stand-ins for this run only: the folder loaders use the real
            // showDirectoryPicker (Playwright's file chooser), so put it back after.
            const realDir = window.showDirectoryPicker, realSave = window.showSaveFilePicker;
            const folder = (name) => ({
                kind: 'directory', name,
                getFileHandle: async (n, o) => {
                    if (!(n in files)) {
                        if (!(o && o.create)) throw new DOMException(n, 'NotFoundError');
                        files[n] = '';
                    }
                    return fileHandle(n);
                },
                removeEntry: async (n) => { delete files[n]; },
                // The folder the session was opened from (`_recordingFolder`),
                // handed over read-only: writing needs the user's yes.
                requestPermission: async (o) => { calls.perm++; calls.permMode = o && o.mode; return recording; },
            });
            // The folder loaders keep the folder they read on the session when
            // they pick with showDirectoryPicker; under Playwright they use the
            // file input, so the stand-in is put there by hand.
            s._recordingFolder = recording ? folder('recording-folder') : undefined;
            // Guarded, so a build without it fails on the checks, not on a TypeError.
            const note = RB.cageWriteNote ? RB.cageWriteNote(s) : '';
            window.showDirectoryPicker = async (o) => { calls.dir++; calls.startIn = o && o.startIn ? o.startIn.name : null; return folder('picked-folder'); };
            window.showSaveFilePicker = async (opts) => { calls.save++; return fileHandle(opts.suggestedName); };
            // A tilted origin away from the calibration's: the cage has to move.
            O.originState.frame = OF.buildOriginFrame([30, -20, 480], [0.2, 0.1, -1]);
            try { await RB.runSetCalibration([s]); } finally {
                window.showDirectoryPicker = realDir;
                window.showSaveFilePicker = realSave;
            }
            s._recordingFolder = undefined;
            return {
                files, calls, note,
                cage: s.campyCage ? JSON.parse(JSON.stringify(s.campyCage)) : null,
                tvec1: s.cameras.find(c => c.name === 'Camera1').tvec.slice(),
                status: (document.getElementById('statusText') || {}).textContent || '',
                originKept: !!O.originState.frame,
            };
        }, { failName: opts.failName || null, recording: opts.recording || null });
        const parseCage = (text) => page.evaluate(async (text) => (await import('/pose/cage-mirrors.js')).parseCampyCage(text), text);

        await loadFolder(withCage);
        check((await view()).source === 'cage', 'loaded with its cage');
        // A cage write that fails: neither file is left, nothing moves.
        const failed = await rebase({ failName: 'calibration-rebased.cage.json' });
        check(Object.keys(failed.files).length === 0, `a failed cage write leaves neither file (got ${Object.keys(failed.files).join(', ') || 'none'})`);
        check(!!failed.cage && near3(failed.cage.corners[0], CAGE.corners[0], 1e-12) && near3(failed.tvec1, [-150, 0, 0]) && failed.originKept,
            'and the cage, the cameras and the origin stay where they were');
        check(/Could not write/.test(failed.status), `the status says so (got '${failed.status.slice(0, 120)}')`);

        // Export New Calibration: the same two files, downloaded, and nothing moves.
        const exported = await page.evaluate(async () => {
            const AS = await import('/ui/app-state.js');
            const O = await import('/ui/origin-definition.js');
            const OF = await import('/pose/origin-frame.js');
            O.originState.frame = OF.buildOriginFrame([30, -20, 480], [0.2, 0.1, -1]);
            const blobs = new Map(), got = [];
            const realURL = URL.createObjectURL, realClick = HTMLAnchorElement.prototype.click;
            URL.createObjectURL = (b) => { const u = realURL.call(URL, b); blobs.set(u, b); return u; };
            HTMLAnchorElement.prototype.click = function () { got.push({ name: this.download, blob: blobs.get(this.href) }); };
            try { O.exportUpdatedCalibration(); } finally {
                URL.createObjectURL = realURL;
                HTMLAnchorElement.prototype.click = realClick;
            }
            const out = {};
            for (const d of got) out[d.name] = d.blob ? await d.blob.text() : null;
            const s = AS.state.session;
            return { files: out, order: got.map(d => d.name), corner0: s.campyCage.corners[0].slice(),
                status: (document.getElementById('statusText') || {}).textContent || '' };
        });
        check(exported.order.join() === 'calibration-rebased.toml,calibration-rebased.cage.json',
            `Export New Calibration downloads the calibration and the cage (got ${exported.order.join(', ')})`);
        check(near3(exported.corner0, CAGE.corners[0], 1e-12), 'and moves nothing in the project');
        check(/calibration-rebased\.cage\.json/.test(exported.status), 'its status names the cage too');

        // The session's own folder: one permission prompt, no picker.
        const declined = await rebase({ recording: 'denied' });
        check(declined.calls.perm === 1 && declined.calls.dir === 0 && declined.calls.save === 0 && Object.keys(declined.files).length === 0,
            'with the folder it was opened from, the browser is asked to edit it; declining writes nothing and opens no picker');
        check(near3(declined.cage.corners[0], CAGE.corners[0], 1e-12) && declined.originKept && /Cancelled/.test(declined.status),
            `and moves nothing (got '${declined.status.slice(0, 80)}')`);
        check(/recording-folder/.test(declined.note) && /replacing any/.test(declined.note) && /Cancel/.test(declined.note),
            'the confirmation said where both files go, that earlier ones there are replaced, and that the prompt defaults to Cancel');
        const r = await rebase({ recording: 'granted' });
        console.log('  status:', r.status);
        const moved = r.cage;
        check(!!moved && !near3(moved.corners[0], CAGE.corners[0], 1), 'the session\'s cage moved with the cameras');
        check(r.calls.perm === 1 && r.calls.permMode === 'readwrite' && r.calls.dir === 0 && r.calls.save === 0,
            `allowed: written in the session's folder, no picker (got ${r.calls.perm} prompt, ${r.calls.dir} folder, ${r.calls.save} file pickers)`);
        check(/in recording-folder/.test(r.status), `the status names that folder (got '${r.status.slice(0, 110)}')`);
        check(typeof r.files['calibration-rebased.toml'] === 'string' && r.files['calibration-rebased.toml'].length > 0, 'calibration-rebased.toml is written');
        const text = r.files['calibration-rebased.cage.json'];
        check(typeof text === 'string' && text.length > 0, 'calibration-rebased.cage.json is written beside it');
        const back = text ? await parseCage(text) : null;
        const j = text ? JSON.parse(text) : {};
        check(!!back && back.corners.every((p, i) => near3(p, moved.corners[i], 1e-9)) && near3(back.up, moved.up, 1e-12)
            && back.height === CAGE.height, 'it reads back as the moved cage (corners, up, height)');
        check(j.kind === 'campy cage' && j.version === 1 && j.units === CAGE.units && j.margin === CAGE.margin,
            'in campy\'s format, keeping units and margin');
        check(/calibration-rebased\.cage\.json/.test(r.status), 'the status names the cage file too');
        const inMemory = await view();
        check(inMemory.source === 'cage' && near3(inMemory.origin, mid4(moved.corners), 1e-6) && near3(inMemory.zAxis, moved.up, 1e-9),
            'the view stands on the moved floor');

        // The folder reopened from disk, with the original files and the two new ones.
        const reopened = path.join(tmpRoot, 'with-cage-rebased');
        fs.cpSync(withCage, reopened, { recursive: true });
        for (const [name, t] of Object.entries(r.files)) fs.writeFileSync(path.join(reopened, name), t);
        await loadFolder(reopened);
        const v = await view();
        console.log('  reopened:', JSON.stringify({ source: v.source, origin: v.origin, zAxis: v.zAxis }));
        check(!!v.cage && v.source === 'cage', 'the reopened folder has its cage and the view stands on it');
        check(near3(v.origin, inMemory.origin, 1e-6) && near3(v.zAxis, inMemory.zAxis, 1e-9) && near3(v.pivotPos, inMemory.pivotPos, 1e-6),
            'on the same floor as before the reopen');
        check(near3(v.tvec1, r.tvec1, 1e-9), 'with the re-based cameras (calibration-rebased.toml was picked)');
        check(exported.files['calibration-rebased.toml'] === r.files['calibration-rebased.toml']
            && exported.files['calibration-rebased.cage.json'] === r.files['calibration-rebased.cage.json'],
            'Export New Calibration\'s two files are byte-identical to the ones Set as New Calibration wrote');

        // No folder the session was opened from: the folder picker, the same two files.
        await loadFolder(withCage);
        const picked = await rebase();
        check(picked.calls.dir === 1 && picked.calls.save === 0 && picked.calls.perm === 0, 'without it, one folder picker and no file picker');
        check(picked.files['calibration-rebased.cage.json'] === r.files['calibration-rebased.cage.json'], 'writing the same cage file');
        check(/You choose the session folder/.test(picked.note) && /replaced/.test(picked.note), 'and the confirmation said the user picks the folder');
        const noFsa = await page.evaluate(async () => {
            const AS = await import('/ui/app-state.js');
            const RB = await import('/ui/origin-rebase.js');
            const real = window.showDirectoryPicker;
            window.showDirectoryPicker = undefined;
            try { return RB.cageWriteNote ? RB.cageWriteNote(AS.state.session) : ''; } finally { window.showDirectoryPicker = real; }
        });
        check(/downloads both/.test(noFsa) && !/You choose/.test(noFsa), 'a browser without a folder picker is told both are downloaded');

        // No cage: the file picker as before, and no cage file.
        await loadFolder(noCage);
        const r2 = await rebase();
        check(r2.calls.save === 1 && r2.calls.dir === 0, 'a session without a cage: the file picker, as before');
        check(Object.keys(r2.files).join() === 'calibration-rebased.toml', `only the calibration is written (got ${Object.keys(r2.files).join(', ')})`);
        check(r2.note === '', 'and the confirmation says nothing about a cage');
        const exp2 = await page.evaluate(async () => {
            const O = await import('/ui/origin-definition.js');
            const OF = await import('/pose/origin-frame.js');
            O.originState.frame = OF.buildOriginFrame([30, -20, 480], [0.2, 0.1, -1]);
            const got = [], realClick = HTMLAnchorElement.prototype.click;
            HTMLAnchorElement.prototype.click = function () { got.push(this.download); };
            try { O.exportUpdatedCalibration(); } finally { HTMLAnchorElement.prototype.click = realClick; }
            return got;
        });
        check(exp2.join() === 'calibration-rebased.toml', `Export New Calibration without a cage: the calibration only (got ${exp2.join(', ')})`);
    }
} finally {
    if (browser) await browser.close();
    server.kill();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

console.log(fails === 0 ? '\nPASS' : `\nFAIL: ${fails}`);
process.exit(fails === 0 ? 0 : 1);
