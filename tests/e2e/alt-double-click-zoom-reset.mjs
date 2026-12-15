/**
 * alt-double-click-zoom-reset.mjs — Alt+double-click on a view resets that
 * view's zoom, anywhere in the view, as SLEAP 1.6.5 does
 * (`GraphicsView.mouseDoubleClickEvent`: a left double-click with exactly Alt
 * clears the zoom, then the double-click still goes to the pose under the
 * pointer).
 *
 * Before this, only a double-click on EMPTY picture reset the zoom
 * (`onDoubleClickEmpty`, `ui/interaction.js`). Over a pose the overlay took
 * the press and stopped it, so nothing reset; in the letterbox margin around
 * the picture no handler listened at all.
 *
 *   1. Over a prediction, zoomed in: the zoom resets AND the prediction's
 *      double-click still makes a user pose (the owner chose SLEAP's both).
 *   2. A plain double-click over a pose leaves the zoom alone (unchanged).
 *   3. A single Alt+click leaves it alone.
 *   4. On empty picture: resets, once (the overlay's own empty-space reset
 *      stands down).
 *   5. A press on the zoom badge (the cell's chrome): no reset from the view.
 *      (A real double-click there would hit the badge's own unzoom, so the
 *      press is dispatched on its own.)
 *   6. At native resolution (1:1), in the letterbox margin: Alt+Shift does
 *      nothing (SLEAP wants exactly Alt); Alt goes back to the fitted view,
 *      and 1:1 is off (`resetZoom`, never a hand-made scale).
 *   7. In Define Planes mode, over a pose: resets too (zoom is never locked).
 *   8. Over a USER pose, with a 2 px move before the release (a hand never
 *      holds still): the zoom resets and the pose stays where it was. An
 *      Alt+press on a user pose starts a whole-pose drag stored in video
 *      pixels; a reset during that press (the first version of this change)
 *      moved the whole pose by the zoom change.
 *   9. The same over a plane node in Define Planes (Alt+drag moves the plane).
 *  10. Over a user pose, the second press drifting 3.5 px: past the 3 px drag
 *      deadzone, so it is an Alt+drag of the pose, and the zoom stays. (With a
 *      4 px slop it moved the pose AND reset the zoom.)
 *  11. A second press that wanders 4 px away and comes back to 1 px before the
 *      release was a drag too: the zoom stays.
 *
 * Run: node tests/e2e/alt-double-click-zoom-reset.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const server = await startServer(repoRoot);
const PORT = server.port;
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

// Small enough that 1:1 leaves a margin round the picture in the pane.
const W = 320, H = 240;

async function loadProject(page) {
    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });
    await page.evaluate(async ([W, H]) => {
        const pd = await import('/pose/pose-data.js');
        const AS = await import('/ui/app-state.js');
        const sp = await import('/ui/sessions-panes.js');
        const { Skeleton, Camera, Session } = pd;
        const cam = new Camera('camA', [[300, 0, W / 2], [0, 300, H / 2], [0, 0, 1]],
            [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [W, H]);
        const session = new Session([cam], new Skeleton('sk', ['a', 'b'], [[0, 1]]), ['track_0'], 'AltDbl');
        AS.state.sessions = [session];
        AS.state.activeSessionIdx = 0;
        AS.state.session = session;
        AS.state.totalFrames = 10;
        AS.state.currentFrame = 0;
        AS.state.fps = 30;
        AS.state.isPlaying = false;
        AS.state.triangulationResults = new Map();
        const decoder = { getFrame: () => Promise.resolve(null), releaseFrames() {} };
        AS.state.views = [{ name: 'camA', videoWidth: W, videoHeight: H, canvas: null, decoder }];
        AS.state.videoFiles = [{ name: 'camA', assignedCamera: 'camA' }];
        AS.state.viewMode = 'grid';
        AS.state.singleViewIndex = 0;
        AS.paneManager.clearAll();
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();
        await new Promise(r => requestAnimationFrame(r));
        sp.refreshPaneInteractions();
        await new Promise(r => requestAnimationFrame(r));
        // Count every zoom reset, whoever asks for it.
        const vc = AS.videoController;
        const orig = vc.resetZoom;
        window.__resets = 0;
        vc.resetZoom = function (v) { window.__resets++; return orig.call(this, v); };
    }, [W, H]);
    await page.waitForTimeout(300);
}

const zoomState = (page) => page.evaluate(async () => {
    const AS = await import('/ui/app-state.js');
    const v = AS.state.views[0];
    return { scale: v.zoom.scale, native: !!v.zoom.native, resets: window.__resets };
});

/** Zoom the view 2x about the cell's centre; returns the centre (page px). */
const zoomIn = (page) => page.evaluate(async () => {
    const AS = await import('/ui/app-state.js');
    const v = AS.state.views[0];
    AS.videoController.resetZoom(v);
    AS.videoController.zoomVideo(v, 2);
    window.__resets = 0;
    const r = v.canvas.closest('.video-cell').getBoundingClientRect();
    return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
});

/** A two-node prediction with node `a` under page point (x, y). */
const putPrediction = (page, x, y) => page.evaluate(async ([x, y]) => {
    const AS = await import('/ui/app-state.js');
    const { Instance } = await import('/pose/pose-data.js');
    const p = AS.interactionManager.canvasToVideo(x, y, 'camA');
    const fg = AS.state.session.getFrameGroup(0);
    if (fg) for (const u of [...fg.getUnlinkedInstances('camA')]) fg.removeUnlinkedById(u.id);
    AS.state.session.addUnlinkedInstance(0, 'camA',
        new Instance([[p[0], p[1]], [p[0] + 15, p[1]]], null, 'predicted', 0.9));
}, [x, y]);

const userPoses = (page) => page.evaluate(() => {
    const fg = window.__lucid.state.session.getFrameGroup(0);
    return fg ? fg.getUnlinkedInstances('camA').filter(u => u.instance.type === 'user').length : 0;
});

async function dbl(page, x, y, mods = []) {
    for (const m of mods) await page.keyboard.down(m);
    await page.mouse.dblclick(x, y);
    for (const m of mods.slice().reverse()) await page.keyboard.up(m);
    await page.waitForTimeout(100);
}

/** Alt+double-click at (x, y), the second press drifting 2 px before release. */
async function altDoubleWithDrift(page, x, y) {
    await page.keyboard.down('Alt');
    await page.mouse.move(x, y);
    await page.mouse.down({ clickCount: 1 });
    await page.mouse.up({ clickCount: 1 });
    await page.mouse.down({ clickCount: 2 });
    await page.waitForTimeout(50);
    await page.mouse.move(x + 1, y + 1);
    await page.mouse.move(x + 2, y);
    await page.mouse.up({ clickCount: 2 });
    await page.keyboard.up('Alt');
    await page.waitForTimeout(100);
}

/** Alt+double-click at (x, y), the second press moving through `path` (px offsets). */
async function altDoubleAlong(page, x, y, path) {
    await page.keyboard.down('Alt');
    await page.mouse.move(x, y);
    await page.mouse.down({ clickCount: 1 });
    await page.mouse.up({ clickCount: 1 });
    await page.mouse.down({ clickCount: 2 });
    await page.waitForTimeout(50);
    for (const [dx, dy] of path) await page.mouse.move(x + dx, y + dy);
    await page.mouse.up({ clickCount: 2 });
    await page.keyboard.up('Alt');
    await page.waitForTimeout(100);
}

/** Page point of video point (vx, vy) in camA, through the app's own mapping. */
const pageAt = (page, vx, vy) => page.evaluate(async ([vx, vy]) => {
    const AS = await import('/ui/app-state.js');
    const im = AS.interactionManager;
    const r = AS.state.views[0].canvas.closest('.video-cell').getBoundingClientRect();
    const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
    const a = im.canvasToVideo(x0, y0, 'camA'), b = im.canvasToVideo(x0 + 100, y0 + 100, 'camA');
    return [Math.round(x0 + (vx - a[0]) * 100 / (b[0] - a[0])),
        Math.round(y0 + (vy - a[1]) * 100 / (b[1] - a[1]))];
}, [vx, vy]);

const browser = await launchBrowser();
try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    page.on('pageerror', e => { console.log('  ✗ page error: ' + e.message); fails++; });
    await loadProject(page);

    console.log('1. Alt+double-click over a prediction');
    let [cx, cy] = await zoomIn(page);
    await putPrediction(page, cx, cy);
    let z = await zoomState(page);
    check(z.scale > 1.5, `zoomed in first (scale ${z.scale.toFixed(2)})`);
    const before = await userPoses(page);
    await dbl(page, cx, cy, ['Alt']);
    z = await zoomState(page);
    check(Math.abs(z.scale - 1) < 1e-9, `the zoom is reset (scale ${z.scale.toFixed(2)})`);
    check((await userPoses(page)) > before, 'and the prediction still became a user pose, as in SLEAP');

    console.log('2. A plain double-click over a pose leaves the zoom');
    [cx, cy] = await zoomIn(page);
    await putPrediction(page, cx, cy);
    await dbl(page, cx, cy);
    z = await zoomState(page);
    check(z.scale > 1.5 && z.resets === 0, `still zoomed (scale ${z.scale.toFixed(2)}, ${z.resets} resets)`);

    console.log('3. One Alt+click leaves the zoom');
    [cx, cy] = await zoomIn(page);
    await putPrediction(page, cx - 200, cy - 200);   // off the point used
    await page.keyboard.down('Alt');
    await page.mouse.click(cx + 40, cy + 40);
    await page.keyboard.up('Alt');
    await page.waitForTimeout(600);                  // past the double-click time
    z = await zoomState(page);
    check(z.scale > 1.5 && z.resets === 0, `one Alt+click: still zoomed (scale ${z.scale.toFixed(2)})`);

    console.log('4. Alt+double-click on empty picture');
    await page.waitForTimeout(600);
    [cx, cy] = await zoomIn(page);
    await dbl(page, cx + 40, cy + 40, ['Alt']);
    z = await zoomState(page);
    check(Math.abs(z.scale - 1) < 1e-9, `the zoom is reset (scale ${z.scale.toFixed(2)})`);
    check(z.resets === 1, `once, not twice (${z.resets})`);

    console.log('5. An Alt+double press on the zoom badge');
    [cx, cy] = await zoomIn(page);
    await page.waitForTimeout(200);
    const onBadge = await page.evaluate(() => {
        const b = document.querySelector('.video-cell .zoom-badge');
        if (!b) return null;
        b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true,
            button: 0, detail: 2, altKey: true }));
        return true;
    });
    await page.waitForTimeout(100);
    z = await zoomState(page);
    check(onBadge && z.resets === 0 && z.scale > 1.5,
        `the badge is the cell's chrome: no reset (${onBadge ? z.resets + ' resets' : 'no badge'})`);

    console.log('6. At 1:1, in the letterbox margin');
    await page.waitForTimeout(600);
    const margin = await page.evaluate(async () => {
        const AS = await import('/ui/app-state.js');
        const v = AS.state.views[0];
        AS.videoController.resetZoom(v);
        AS.videoController.setNativeResolution(true);
        window.__resets = 0;
        const cell = v.canvas.closest('.video-cell').getBoundingClientRect();
        const pic = v.canvas.getBoundingClientRect();
        // Halfway between the picture's left edge and the cell's.
        return { x: Math.round((cell.left + pic.left) / 2), y: Math.round(cell.top + cell.height / 2),
            gap: pic.left - cell.left, native: !!v.zoom.native };
    });
    check(margin.native && margin.gap > 20, `1:1 is on and leaves a margin (${margin.gap.toFixed(0)} px)`);
    await dbl(page, margin.x, margin.y, ['Alt', 'Shift']);
    z = await zoomState(page);
    check(z.native && z.resets === 0, `Alt+Shift+double-click there: still 1:1 (${z.resets} resets)`);
    await page.waitForTimeout(600);
    await dbl(page, margin.x, margin.y, ['Alt']);
    z = await zoomState(page);
    const nat = await page.evaluate(() => !!window.__lucid.state.nativeResolution);
    check(Math.abs(z.scale - 1) < 1e-9 && !z.native, `back to the fitted view (scale ${z.scale.toFixed(3)}, native ${z.native})`);
    check(!nat, 'and Native Resolution is off');

    console.log('7. In Define Planes mode, over a pose');
    await page.waitForTimeout(600);
    await page.evaluate(async () => { (await import('/ui/plane-definition.js')).togglePlaneMode(); });
    await page.waitForTimeout(400);   // its panel resizes the view: let that settle
    [cx, cy] = await zoomIn(page);
    await putPrediction(page, cx, cy);
    await dbl(page, cx, cy, ['Alt']);
    z = await zoomState(page);
    check(Math.abs(z.scale - 1) < 1e-9, `the zoom is reset (scale ${z.scale.toFixed(2)})`);
    await page.evaluate(async () => { (await import('/ui/plane-definition.js')).togglePlaneMode(); });

    console.log('8. Over a user pose, drifting 2 px before the release');
    await page.waitForTimeout(600);
    [cx, cy] = await zoomIn(page);
    await page.evaluate(async ([x, y]) => {
        const AS = await import('/ui/app-state.js');
        const { Instance } = await import('/pose/pose-data.js');
        const p = AS.interactionManager.canvasToVideo(x, y, 'camA');
        const fg = AS.state.session.getFrameGroup(0);
        if (fg) for (const u of [...fg.getUnlinkedInstances('camA')]) fg.removeUnlinkedById(u.id);
        const inst = new Instance([[p[0], p[1]], [p[0] + 15, p[1]]], null, 'user');
        AS.state.session.addUnlinkedInstance(0, 'camA', inst);
        window.__userPose = inst;
    }, [cx, cy]);
    const xy = () => page.evaluate(() => {
        const i = window.__userPose;
        return [i.getX(0), i.getY(0), i.getX(1), i.getY(1)];
    });
    const xy0 = await xy();
    await altDoubleWithDrift(page, cx, cy);
    z = await zoomState(page);
    const xy1 = await xy();
    check(Math.abs(z.scale - 1) < 1e-9, `the zoom is reset (scale ${z.scale.toFixed(2)})`);
    check(xy1.every((v, k) => !(Math.abs(v - xy0[k]) > 1e-9)),
        `the user pose did not move (${xy0.map(v => v.toFixed(1))} -> ${xy1.map(v => v.toFixed(1))})`);

    console.log('9. Over a plane node in Define Planes, drifting 2 px');
    await page.waitForTimeout(600);
    // Enter Define Planes BEFORE zooming, and let the layout settle: its panel
    // resizes the view, and a resize landing during the press moves the view
    // under a live drag (that moved the plane a few px on main too).
    await page.evaluate(async () => {
        const fg = window.__lucid.state.session.getFrameGroup(0);
        if (fg) for (const u of [...fg.getUnlinkedInstances('camA')]) fg.removeUnlinkedById(u.id);
        const P = await import('/ui/plane-definition.js');
        if (!P.planeState.active) P.togglePlaneMode();
        for (let k = 0; k < 3; k++) await new Promise(r => requestAnimationFrame(r));
    });
    await page.waitForTimeout(400);
    [cx, cy] = await zoomIn(page);
    await page.waitForTimeout(200);
    const placed = await page.evaluate(async ([x, y]) => {
        const AS = await import('/ui/app-state.js');
        const P = await import('/ui/plane-definition.js');
        if (!P.planeState.active) P.togglePlaneMode();
        const c = AS.interactionManager.canvasToVideo(x, y, 'camA');
        const plane = P.createPlane('floor');
        const model = P.planeModel();
        for (const name of ['A', 'B', 'C', 'D']) model.addNodeToPlane(plane, model.addNode(name).id);
        const inst = P.placePlaneOnView(plane, 'camA', c[0], c[1]);
        if (!inst) return null;
        window.__planeInst = inst;
        for (let i = 0; i < inst.numNodes; i++) if (inst.hasPoint(i)) return [inst.getX(i), inst.getY(i)];
        return null;
    }, [cx, cy]);
    check(!!placed, 'a plane is placed on the view');
    if (placed) {
        const [px, py] = await pageAt(page, placed[0], placed[1]);
        const pts = () => page.evaluate(() => {
            const i = window.__planeInst, out = [];
            for (let k = 0; k < i.numNodes; k++) if (i.hasPoint(k)) out.push(i.getX(k), i.getY(k));
            return out;
        });
        const p0 = await pts();
        await altDoubleWithDrift(page, px, py);
        z = await zoomState(page);
        const p1 = await pts();
        check(Math.abs(z.scale - 1) < 1e-9, `the zoom is reset (scale ${z.scale.toFixed(2)})`);
        check(p1.length === p0.length && p1.every((v, k) => !(Math.abs(v - p0[k]) > 1e-9)),
            `the plane did not move (first node ${p0.slice(0, 2).map(v => v.toFixed(1))} -> ${p1.slice(0, 2).map(v => v.toFixed(1))})`);
    }
    await page.evaluate(async () => {
        const P = await import('/ui/plane-definition.js');
        if (P.planeState.active) P.togglePlaneMode();
    });
    await page.waitForTimeout(400);   // the panel resizes the view: let that settle

    /** A user pose with node `a` under page point (x, y), kept as window.__userPose. */
    const putUserPose = (x, y) => page.evaluate(async ([x, y]) => {
        const AS = await import('/ui/app-state.js');
        const { Instance } = await import('/pose/pose-data.js');
        const p = AS.interactionManager.canvasToVideo(x, y, 'camA');
        const fg = AS.state.session.getFrameGroup(0);
        if (fg) for (const u of [...fg.getUnlinkedInstances('camA')]) fg.removeUnlinkedById(u.id);
        const inst = new Instance([[p[0], p[1]], [p[0] + 15, p[1]]], null, 'user');
        AS.state.session.addUnlinkedInstance(0, 'camA', inst);
        window.__userPose = inst;
    }, [x, y]);

    console.log('10. Over a user pose, the second press drifting 3.5 px');
    await page.waitForTimeout(600);
    [cx, cy] = await zoomIn(page);
    await putUserPose(cx, cy);
    const ux0 = await xy();
    await altDoubleAlong(page, cx, cy, [[2, 0], [3.5, 0]]);
    z = await zoomState(page);
    const ux1 = await xy();
    check(z.scale > 1.5 && z.resets === 0, `a drag past the 3 px deadzone keeps the zoom (scale ${z.scale.toFixed(2)}, ${z.resets} resets)`);
    check(ux1[0] !== ux0[0], `and it was an Alt+drag of the pose (node a x ${ux0[0].toFixed(2)} -> ${ux1[0].toFixed(2)})`);

    console.log('11. A second press that wanders 4 px and comes back');
    await page.waitForTimeout(600);
    [cx, cy] = await zoomIn(page);
    await putUserPose(cx - 200, cy - 200);           // off the point used: empty picture
    await altDoubleAlong(page, cx + 40, cy + 40, [[2, 0], [4, 0], [2, 0], [1, 0]]);
    z = await zoomState(page);
    check(z.scale > 1.5 && z.resets === 0, `released 1 px from the press after 4 px away: zoom kept (scale ${z.scale.toFixed(2)}, ${z.resets} resets)`);
} finally {
    await browser.close();
    server.kill();
}

console.log(fails ? `\n${fails} check(s) FAILED` : '\nAll checks passed');
process.exit(fails ? 1 : 0);
