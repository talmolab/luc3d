/**
 * plane-click-corners.mjs — Define Planes ▸ Click corners (K): a plane's
 * corners clicked straight into the views, campy-live-view's way of drawing
 * a cage (ui/plane-click-corners.js, pose/plane-corner-check.js).
 *
 * Three calibrated views of a known quad; every click is a real mouse click
 * where the quad's corner lands in that view (`__videoToClient`).
 *
 *  1. K with nothing selected: a new plane, the button on, "0 corners so far".
 *  2. Four clicks in camA make nodes A–D, linked in a ring; no 3D yet.
 *  3. Two in camB: A and B are triangulated, and a cross (a derived point)
 *     shows where each lands in camC; C and D still ask for another camera.
 *  4. The rest in camB: every corner solved, near the truth; Ready.
 *  5. camC: three right, the fourth 78 px off. D is red in every view, camC
 *     is named, the panel says how far, and its red cross is drawn where the
 *     others put it.
 *  6. Clicking that red cross moves camC's D onto it: Ready again.
 *  7. Backspace twice: the cross click, then camC's click on D, taken back;
 *     D's cross is back in camC.
 *  8. A right click: camC does not see D (turned off there, no cross).
 *  9. A press that moves pans: no corner.
 * 10. Esc stops.
 * 11. A new plane (a wall) clicked onto the first plane's corners shares
 *     those nodes, then makes new ones, linked in one ring; Backspace takes a
 *     shared corner out of the wall only.
 * 12. K outside Define Planes says where it works.
 *
 * Run: node tests/e2e/plane-click-corners.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const server = await startServer(repoRoot);

let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('console', m => {
        if (m.type() !== 'error') return;
        const t = m.text();
        if (/Failed to load resource|net::ERR|404/.test(t)) return;
        console.log('  [console.error]', t.slice(0, 300));
        fails++;
    });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });

    const TRUTH = [[-60, -45, 210], [60, -45, 214], [66, 40, 220], [-66, 40, 226]];
    await page.evaluate(async (TRUTH) => {
        const pd = await import('/pose/pose-data.js');
        const AS = await import('/ui/app-state.js');
        const sp = await import('/ui/sessions-panes.js');
        const core = await import('/pose/triangulation.js');
        const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
        const cams = [
            ['camA', [0, 0, 0], [0, 0, 0]],
            ['camB', [0, 0.35, 0], [-60, 0, 0]],
            ['camC', [0, -0.35, 0], [60, 0, 0]],
        ].map(([n, r, t]) => new pd.Camera(n, K, [0, 0, 0, 0, 0], r, t, [640, 480]));
        const session = new pd.Session(cams, new pd.Skeleton('sk', ['a', 'b'], [[0, 1]]), ['track_0'], 'S1');
        AS.state.sessions = [session];
        AS.state.activeSessionIdx = 0;
        AS.state.session = session;
        AS.state.totalFrames = 10;
        AS.state.views = cams.map(c => ({ name: c.name, videoWidth: 640, videoHeight: 480, canvas: null }));
        AS.state.videoFiles = cams.map(c => ({ name: c.name, assignedCamera: c.name }));
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();
        // The app's own mapping (`canvasToVideo`, affine), inverted: the
        // canvas is letterboxed, so its rect alone is a few px off.
        window.__videoToClient = (viewName, vx, vy) => {
            const v = AS.state.views.find(x => x.name === viewName);
            const r = v.overlayCanvas.getBoundingClientRect();
            const im = AS.interactionManager;
            const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
            const o = im.canvasToVideo(x0, y0, viewName);
            const a = im.canvasToVideo(x0 + 100, y0, viewName), b = im.canvasToVideo(x0, y0 + 100, viewName);
            const m = [[(a[0] - o[0]) / 100, (b[0] - o[0]) / 100], [(a[1] - o[1]) / 100, (b[1] - o[1]) / 100]];
            const det = m[0][0] * m[1][1] - m[0][1] * m[1][0];
            const dx = vx - o[0], dy = vy - o[1];
            return [x0 + (m[1][1] * dx - m[0][1] * dy) / det, y0 + (-m[1][0] * dx + m[0][0] * dy) / det];
        };
        /** Where corner k of the truth lands in a view. */
        window.__truthAt = (view, k) => core.reprojectPointCamera(TRUTH[k], session.cameras.find(c => c.name === view));
    }, TRUTH);
    await page.waitForFunction(() => window.__lucid.state.views.every(v => !!v.overlayCanvas), null, { timeout: 30000 });

    /** The plane being clicked, read off the model and the panel. */
    const read = () => page.evaluate(async () => {
        const P = await import('/ui/plane-definition.js');
        const CC = await import('/ui/plane-click-corners.js');
        const m = P.planeModel();
        const plane = m.planes[m.planes.length - 1] || null;
        const inView = (view) => {
            const inst = m.getInstance(view);
            return plane ? plane.nodeIds.map(id => {
                const i = m.pool.indexOf(id);
                if (!inst) return null;
                return { xy: inst.hasPoint(i) ? inst.getPoint(i) : null, derived: inst.isNodeDerived(i), off: inst.isNodeNulled(i) };
            }) : [];
        };
        return {
            on: CC.isClickCornersActive(),
            plane: plane && plane.name,
            nodes: plane ? plane.nodeIds.map(id => m.pool.getNode(id).name) : [],
            edges: plane ? plane.edges.map(e => e.map(id => m.pool.getNode(id).name).join('-')) : [],
            xyz: plane ? plane.nodeIds.map(id => { const n = m.pool.getNode(id); return n.hasPoint3d() ? Array.from(n.getPoint3d()) : null; }) : [],
            views: { camA: inView('camA'), camB: inView('camB'), camC: inView('camC') },
            checks: CC.clickCornerChecks(),
            lines: [...document.querySelectorAll('#planeClickCornersStatus .plane-corner-line')].map(d => ({ kind: d.className.split(' ').pop(), text: d.textContent })),
            button: { active: document.getElementById('btnPlaneClickCorners').classList.contains('active'),
                text: document.getElementById('btnPlaneClickCorners').textContent },
            status: document.getElementById('statusText').textContent,
        };
    });
    const at = (view, vx, vy) => page.evaluate(([v, x, y]) => window.__videoToClient(v, x, y), [view, vx, vy]);
    const truth = (view, k) => page.evaluate(([v, i]) => window.__truthAt(v, i), [view, k]);
    const click = async (view, k, dx = 0, dy = 0, button = 'left') => {
        const t = await truth(view, k);
        const [x, y] = await at(view, t[0] + dx, t[1] + dy);
        await page.mouse.click(x, y, { button });
    };
    const near = (a, b, tol) => a && b && a.every((v, i) => Math.abs(v - b[i]) <= tol);

    console.log('\n1. K in Define Planes');
    await page.evaluate(async () => { (await import('/ui/plane-definition.js')).togglePlaneMode(); });
    await page.locator('body').focus();
    await page.keyboard.press('k');
    let r = await read();
    check(r.on && r.plane && r.nodes.length === 0, `on, with a new plane (${r.plane})`);
    check(r.button.active && r.button.text === 'Stop clicking corners', `the button is on (${r.button.text})`);
    check(r.lines[0] && r.lines[0].kind === 'warn' && r.lines[0].text === 'Not ready: 0 corners so far: a plane needs 3 or more', `panel: ${r.lines[0] && r.lines[0].text}`);

    console.log('\n2. Four corners in camA');
    for (let k = 0; k < 4; k++) await click('camA', k);
    r = await read();
    check(r.nodes.join() === 'A,B,C,D', `nodes A–D made (${r.nodes})`);
    check(r.edges.join() === 'A-B,B-C,C-D,D-A', `linked in a ring (${r.edges})`);
    const tA = await Promise.all([0, 1, 2, 3].map(k => truth('camA', k)));
    check(r.views.camA.every((p, k) => p && !p.derived && near(p.xy, tA[k], 3.5)), 'each where it was clicked in camA (mouse positions are whole screen px)');
    check(r.xyz.every(x => x === null), 'no 3D from one camera');
    check(r.lines[1].kind === 'need' && r.lines[1].text === 'Corner 1 (A): in 1 camera: click it in another', `panel: ${r.lines[1].text}`);

    console.log('\n3. Two in camB');
    await click('camB', 0);
    await click('camB', 1);
    r = await read();
    check(near(r.xyz[0], TRUTH[0], 2) && near(r.xyz[1], TRUTH[1], 2) && r.xyz[2] === null, `A and B triangulated (${r.xyz[0] && r.xyz[0].map(v => v.toFixed(1))})`);
    const tC = await Promise.all([0, 1, 2, 3].map(k => truth('camC', k)));
    check(r.views.camC[0] && r.views.camC[0].derived && near(r.views.camC[0].xy, tC[0], 6) && r.views.camC[1].derived,
        'a cross in camC where A and B land ' + JSON.stringify(r.views.camC) + ' ' + JSON.stringify(tC));
    check(r.views.camB[2] && r.views.camB[2].xy === null && r.views.camC[2].xy === null, 'none for C and D yet');
    check(r.lines[1].kind === 'fine' && /^Corner 1 \(A\): 2 cameras agree within/.test(r.lines[1].text), `panel: ${r.lines[1].text}`);
    check(r.lines[3].kind === 'need', `C still needs a camera: ${r.lines[3].text}`);

    console.log('\n4. The rest in camB');
    await click('camB', 2);
    await click('camB', 3);
    r = await read();
    check(r.xyz.every((x, k) => near(x, TRUTH[k], 5)), 'every corner solved, near the truth');
    check(r.views.camC.every((p, k) => p.derived && near(p.xy, tC[k], 6)), 'every corner a cross in camC');
    check(r.lines[0].kind === 'fine' && r.lines[0].text === 'Ready: the cameras agree on all 4 corners', `panel: ${r.lines[0].text}`);

    console.log('\n5. camC: the fourth corner 78 px off');
    for (let k = 0; k < 3; k++) await click('camC', k);
    await click('camC', 3, 60, 50);
    r = await read();
    const d = r.checks[3];
    check(!d.agree && d.off && d.off.name === 'camC', `D is red and camC is named (${JSON.stringify(d.off)})`);
    check(d.off && Math.abs(d.off.px - 78.1) < 2, `78 px from where the others put it (${d.off && d.off.px.toFixed(1)})`);
    check(r.lines[4].kind === 'warn' && /^Corner 4 \(D\): camC is 7\d px from where the others put it: drag its red circle onto its cross there$/.test(r.lines[4].text), `panel: ${r.lines[4].text}`);
    check(r.lines[0].kind === 'warn' && r.lines[0].text.startsWith('Not ready: Corner 4 (D)'), `not ready: ${r.lines[0].text}`);
    // Red is drawn where the others put D in camC (its red cross), and around D in camA.
    const red = await page.evaluate(([cx, cy, ax, ay]) => {
        const AS = window.__lucid.state;
        const redNear = (view, vx, vy) => {
            const v = AS.views.find(x => x.name === view);
            const c = v.overlayCanvas, ctx = c.getContext('2d');
            const sx = c.width / v.videoWidth, sy = c.height / v.videoHeight;
            const px = Math.round(vx * sx), py = Math.round(vy * sy), R = Math.round(12 * Math.max(sx, 1));
            const img = ctx.getImageData(px - R, py - R, 2 * R, 2 * R).data;
            let n = 0;
            for (let i = 0; i < img.length; i += 4) if (img[i] > 200 && img[i + 1] < 110 && img[i + 2] < 110 && img[i + 3] > 200) n++;
            return n;
        };
        return { cross: redNear('camC', cx, cy), ring: redNear('camA', ax, ay) };
    }, [tC[3][0], tC[3][1], tA[3][0], tA[3][1]]);
    check(red.cross > 5 && red.ring > 5, `red drawn: camC's cross (${red.cross} px), D's ring in camA (${red.ring} px)`);

    console.log('\n6. Click the red cross');
    await click('camC', 3);
    r = await read();
    check(near(r.views.camC[3].xy, tC[3], 4) && !r.views.camC[3].derived, 'camC\'s D is on it');
    check(r.checks[3].agree && r.lines[0].kind === 'fine', `Ready again: ${r.lines[0].text}`);

    console.log('\n7. Backspace twice');
    await page.keyboard.press('Backspace');
    r = await read();
    check(r.checks[3].off && r.checks[3].off.name === 'camC', 'the cross click taken back: D red again');
    await page.keyboard.press('Backspace');
    r = await read();
    check(r.views.camC[3].derived && near(r.views.camC[3].xy, tC[3], 4), 'camC\'s click taken back: D is a cross there again');
    check(r.checks[3].cameras.join() === 'camA,camB' && r.checks[3].agree, `D from camA and camB (${r.checks[3].cameras})`);
    check(r.nodes.join() === 'A,B,C,D', 'no node lost');

    console.log('\n8. Right click: camC does not see D');
    const [ex, ey] = await at('camC', 600, 60);
    await page.mouse.click(ex, ey, { button: 'right' });
    r = await read();
    check(r.views.camC[3].off && r.views.camC[3].xy === null, 'D is off in camC, with no cross');
    check(r.lines[4].kind === 'fine' && /^Corner 4 \(D\): 2 cameras agree/.test(r.lines[4].text), `panel: ${r.lines[4].text}`);
    check(r.lines[0].kind === 'fine', `still ready: ${r.lines[0].text}`);

    console.log('\n9. A press that moves');
    const before = JSON.stringify(r.views);
    const [px, py] = await at('camB', 300, 300);
    await page.mouse.move(px, py);
    await page.mouse.down();
    await page.mouse.move(px + 30, py + 20, { steps: 4 });
    await page.mouse.up();
    r = await read();
    check(JSON.stringify(r.views) === before && r.nodes.length === 4, 'no corner, no node');

    console.log('\n10. Esc');
    await page.keyboard.press('Escape');
    r = await read();
    check(!r.on && !r.button.active && r.button.text === 'Click corners', 'Esc stops');
    check(r.xyz.every((x, k) => near(x, TRUTH[k], 5)), 'the corners stay');

    console.log('\n11. A wall clicked onto the floor\'s corners shares them');
    const floorNow = () => page.evaluate(async () => {
        const m = (await import('/ui/plane-definition.js')).planeModel();
        const f = m.planes[0], inst = m.getInstance('camA');
        return { nodes: f.nodeIds.map(id => m.pool.getNode(id).name), pool: m.pool.size,
            camA: f.nodeIds.map(id => { const i = m.pool.indexOf(id); return inst.hasPoint(i) ? inst.getPoint(i) : null; }) };
    });
    const floor0 = await floorNow();
    await page.evaluate(async () => { (await import('/ui/plane-definition.js')).createPlane('wall'); });
    await page.keyboard.press('k');
    await click('camA', 0);
    await click('camA', 1);
    r = await read();
    let floor1 = await floorNow();
    check(r.on && r.plane === 'wall' && r.nodes.join() === 'A,B', `its first two corners are the floor's A and B (${r.nodes})`);
    check(floor1.pool === floor0.pool && floor1.nodes.join() === 'A,B,C,D' && JSON.stringify(floor1.camA) === JSON.stringify(floor0.camA),
        'no new node; the floor keeps its corners, where they were');
    const [ux, uy] = await at('camA', tA[1][0], tA[1][1] - 120);
    await page.mouse.click(ux, uy);
    const [vx, vy] = await at('camA', tA[0][0], tA[0][1] - 120);
    await page.mouse.click(vx, vy);
    r = await read();
    check(r.nodes.length === 4 && r.nodes.slice(0, 2).join() === 'A,B' && floor0.nodes.indexOf(r.nodes[2]) < 0,
        `then two new corners (${r.nodes})`);
    check(r.edges.length === 4 && ['A', 'B', r.nodes[2], r.nodes[3]].every(n => r.edges.join(' ').split(/[ -]/).filter(x => x === n).length === 2),
        `linked in a ring through the floor's corners (${r.edges.join(' ')})`);
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    r = await read();
    floor1 = await floorNow();
    check(r.nodes.join() === 'A' && floor1.nodes.join() === 'A,B,C,D' && JSON.stringify(floor1.camA) === JSON.stringify(floor0.camA),
        `Backspace takes a shared corner out of the wall only (wall ${r.nodes}, floor ${floor1.nodes})`);
    await page.keyboard.press('Escape');
    console.log('\n12. K outside Define Planes');
    await page.evaluate(async () => { (await import('/ui/plane-definition.js')).togglePlaneMode(); });
    await page.keyboard.press('k');
    r = await read();
    check(!r.on && /works in Define Planes/.test(r.status), `outside the mode: ${r.status}`);
} catch (e) {
    console.log('  ✗ ran to its end: ' + String((e && e.stack) || e).slice(0, 600));
    fails++;
} finally {
    if (browser) await browser.close();
    await server.close();
}
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
