/**
 * load-calibration-unsaved-and-settings.mjs — after File ▸ Load Calibration the project is
 * marked unsaved, and a camera it renames keeps its settings and its picture.
 *
 * REGRESSIONS:
 *  - Nothing marked the project unsaved, so closing the tab dropped the new calibration
 *    without a question.
 *  - A renamed camera's rotation, brightness and other settings stayed under its old name:
 *    gone from the screen, and the next save wrote them for a camera the project lacks.
 *  - When only some cameras were renamed, those went blank and stayed so: which views are on
 *    screen is known by name, and a view that is not on screen is not drawn.
 *
 *  1. A saved project: cancelling the picker or picking a file with no cameras leaves it
 *     saved; a calibration marks it unsaved. One that starts a project of its own does not.
 *  2. Two of three cameras renamed: each view's picture, turned and lit as before, also
 *     after a step; the view strip, the focused view, and the Visibility and Define Planes panels; the saved file; that file opened again.
 *
 * What is renamed, field by field: tests/test-rename-camera-settings.mjs.
 *
 * Run: node tests/e2e/load-calibration-unsaved-and-settings.mjs
 */
import { startServer, launchBrowser, repoRoot } from './lib/harness.mjs';
import { sessionPage, loadCalibration, saveProject, reopen } from './fixtures/session-project.js';

let fails = 0;
const same = (got, want, m) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    console.log((ok ? '  ✓ ' : '  ✗ ') + m + (ok ? '' : ' — got ' + JSON.stringify(got)));
    if (!ok) fails++;
};

const server = await startServer(repoRoot);
let browser;
try {
    browser = await launchBrowser();
    const page = await sessionPage(browser, server.port);
    page.on('pageerror', e => { console.log('  [pageerror] ' + String(e).slice(0, 300)); fails++; });
    const unsaved = () => page.evaluate(() => {
        const { state } = window.__lucid;
        return [!!state.isDirty, !!(state.session && state.session.isDirty), document.getElementById('saveDirtyDot').style.display !== 'none'];
    });

    console.log('\n1. Is the project unsaved?');
    await page.evaluate(() => window.__sp.open([{ name: 'Morning', cams: ['cam1', 'cam2'] }]));
    same(await unsaved(), [false, false, false], 'as saved');
    await loadCalibration(page, [], []);
    same(await unsaved(), [false, false, false], 'the picker cancelled: still saved');
    await loadCalibration(page, []);
    same(await unsaved(), [false, false, false], 'a file with no cameras: still saved');
    await loadCalibration(page, ['cam1', 'cam2']);
    same(await unsaved(), [true, true, true], 'a calibration loaded: unsaved, and the dot says so');
    await page.evaluate(async () => { const s = await import('/import-export/save-load.js'); s.newProject(true); s.clearDirty(); });
    await loadCalibration(page, ['cam1', 'cam2']);
    same([await page.evaluate(() => window.__lucid.state.session.cameras.length), ...await unsaved()], [2, false, false, false], 'a calibration that starts a project: nothing to lose yet');

    console.log('\n2. Two of three cameras renamed');
    await page.evaluate(async () => {
        await window.__sp.open([{ name: 'Morning', cams: ['rigcam1', 'cam2', 'rigcam3'] }]);
        const [vf, panes, app, hidden] = await Promise.all(['/ui/video-filters.js', '/ui/sessions-panes.js', '/ui/app-state.js', '/ui/timeline-visibility.js'].map(m => import(m)));
        const { state } = window.__lucid, s = state.session;
        window.__sp.pose(0, 0, 'rigcam1', 10, 0);
        for (const [cam, rotation, brightness, contrast] of [['rigcam1', 90, 150, 20], ['cam2', -45, 80, 0]]) {
            vf.setSessionRotation(s, cam, rotation); vf.setSessionBrightness(s, cam, brightness); vf.setSessionContrast(s, cam, contrast);
        }
        hidden.toggleCameraVisibility(s, 'rigcam3');
        for (const v of state.views) { panes.restoreViewRotation(v); panes.applyVideoFilters(v); app.videoController.applyZoom(v); }
        panes.activatePanelForView('rigcam1');
        const [{ planeState }, planes] = await Promise.all([import('/ui/plane-state.js'), import('/ui/plane-definition.js')]);
        const model = planeState.model, floor = model.createPlane('floor');
        ['n0', 'n1', 'n2'].forEach(n => model.createNodeInPlane(n, floor));
        model.attachPlacements(s.planePlacements = new Map());
        model.placePlane(floor, 'rigcam1', 48, 32, 96, 64);
        planeState.expanded.add(floor.id);
        planes.refreshPlanePanel();
        /** The camera names the Define Planes panel shows. */
        window.__planeViews = () => [...new Set(document.getElementById('planePanel').textContent.match(/(rig)?cam\d/g))].sort();
        /** Each view: [the video it shows, its rotation, what its canvas is drawn with, whether its timeline rows are hidden]. */
        window.__look = () => {
            const shown = window.__sp.views();
            return Object.fromEntries(state.views.map(v => [v.name, [shown[v.name], v.rotation, v.canvas.style.filter,
                (v.wrapper.style.transform.match(/rotate\([^)]*\)/) || [''])[0], !hidden.isCameraVisible(state.session, v.name)]]));
        };
        /** Go to a frame, from blank canvases: a view nobody draws stays blank. */
        window.__step = async (frame) => {
            for (const v of state.views) v.ctx.clearRect(0, 0, v.canvas.width, v.canvas.height);
            await app.videoController.seekToFrame(frame);
        };
        window.__settings = () => ({ rotation: state.session.videoRotation, brightness: state.session.videoBrightness, contrast: state.session.videoContrast, hidden: [...state.session._hiddenCameras] });
    });
    const LOOK = { cam1: [1, 90, 'brightness(1.5) contrast(1.2)', 'rotate(90deg)', false], cam2: [2, -45, 'brightness(0.8)', 'rotate(-45deg)', false], cam3: [3, 0, '', '', true] };
    const renamed = (o) => Object.fromEntries(Object.entries(o).map(([cam, v]) => [cam === 'cam2' ? cam : 'rig' + cam, v]));
    /** The look once every view has its picture, or as it is after 5 s. */
    const look = async (want) => {
        await page.waitForFunction((want) => JSON.stringify(window.__look()) === want, JSON.stringify(want), { timeout: 5000 }).catch(() => {});
        return page.evaluate(() => window.__look());
    };
    same(await look(renamed(LOOK)), renamed(LOOK), 'as set');
    same((await page.evaluate(() => window.__planeViews())).includes('rigcam1'), true, 'and a plane placed in rigcam1, listed in its panel');
    await loadCalibration(page, ['cam3', 'cam1', 'cam2']);
    same(await look(LOOK), LOOK, 'every view shows its video as before');
    await page.evaluate(() => window.__step(3));
    same(await look(LOOK), LOOK, 'and on another frame');
    same(await page.evaluate(async () => {
        const app = await import('/ui/app-state.js');
        return [...document.querySelectorAll('.view-strip-item')].map(e => [e.getAttribute('data-view-name'), e.querySelector('.strip-label').textContent, e.querySelector('.strip-status').style.display !== 'none'])
            .concat([app.interactionManager.lastInteractedView]);
    }), [['cam1', 'cam1', true], ['cam2', 'cam2', true], ['cam3', 'cam3', true], 'cam1'], 'the view strip, and the focused view a new instance goes to');
    same(await page.evaluate(() => ['Brightness', 'Contrast', 'Rotation'].map(t => [...document.getElementById('visVideo' + t + 'Table').children]
        .map(row => [row.querySelector('input[type=range]').value, ...[...row.querySelectorAll('span')].slice(-2).map(e => e.textContent)].join(' ')))),
        [['150 cam1 Morning-rigcam1.mp4', '80 cam2 Morning-cam2.mp4', '100 cam3 Morning-rigcam3.mp4'], ['20 cam1 Morning-rigcam1.mp4', '0 cam2 Morning-cam2.mp4', '0 cam3 Morning-rigcam3.mp4'],
            ['90 cam1 Morning-rigcam1.mp4', '-45 cam2 Morning-cam2.mp4', '0 cam3 Morning-rigcam3.mp4']], 'the Visibility panel\'s tables: each view\'s value, name and file');
    same((await page.evaluate(() => window.__planeViews())).filter(n => n !== 'cam2' && n !== 'cam3'), ['cam1'], 'the Define Planes panel names the view the plane is in');
    const SETTINGS = { rotation: { cam1: 90, cam2: -45 }, brightness: { cam1: 150, cam2: 80 }, contrast: { cam1: 20 }, hidden: ['cam3'] };
    const sorted = (s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, Array.isArray(v) ? v : Object.fromEntries(Object.entries(v || {}).sort())]));
    const lucid = await saveProject(page);
    same(sorted({ rotation: lucid.videoRotation, brightness: lucid.videoBrightness, contrast: lucid.videoContrast, hidden: lucid.hiddenCameras || [] }), SETTINGS, 'the saved file has each setting for the camera it is of');
    same((lucid.planePlacements || []).map(p => p.view), ['cam1'], 'and the placed plane');
    same(await reopen(page), true, 'the saved file opens');
    same(sorted(await page.evaluate(() => window.__settings())), SETTINGS, 'and has them still');
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
}
console.log(fails === 0 ? '\nload-calibration-unsaved-and-settings: PASS' : `\nload-calibration-unsaved-and-settings: FAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
