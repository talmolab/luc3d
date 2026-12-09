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
 *  2. A user's origin (Set Origin) wins; clearing it brings the cage back.
 *  3. View ▸ Align 3D View to Cage turns it off and on, and the choice
 *     outlives a reload (browser-local, never the file).
 *  4. A folder without a cage: the calibration's frame, as before.
 *  5. File ▸ Load Calibration drops the cage (it was measured in the old one).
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
    console.log('\n5. File ▸ Load Calibration drops the cage');
    {
        await loadFolder(withCage);
        check((await view()).source === 'cage', 'loaded with its cage');
        page.once('filechooser', async (fc) => { await fc.setFiles(path.join(withCage, 'calibration.toml')); });
        await page.evaluate(async () => { await (await import('/loading/session-loader.js')).handleLoadCalibration(); });
        const v = await view();
        check(!v.cage && v.source === null, 'another calibration: no cage, the calibration\'s frame');
    }
} finally {
    if (browser) await browser.close();
    server.kill();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

console.log(fails === 0 ? '\nPASS' : `\nFAIL: ${fails}`);
process.exit(fails === 0 ? 0 : 1);
