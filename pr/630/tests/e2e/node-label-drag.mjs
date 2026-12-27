/**
 * node-label-drag.mjs — a node can be grabbed by its NAME, as in SLEAP 1.6.5.
 *
 * SLEAP's node label (`QtNodeLabel`) hands its mouse events to its node, so a
 * press on the name, a drag from it, or a right-click on it acts on the node.
 * LUCID drew the names (Visibility ▸ label size) but only the node's own disc
 * and the skeleton's edges were hit-tested, so a press on a name did nothing.
 * The overlay now records where each name lands (`view.nodeLabelHits`,
 * `ui/node-label-hits.js`) and the hit tests in `ui/interaction.js` use it.
 *
 * Asserted with real mouse events on the overlay canvas, each press well off
 * the node's disc (checked, so a press that would hit the node cannot pass):
 *   1. dragging a grouped user node's name moves that node by the drag, with
 *      no jump to the cursor (during the drag, its preview, or at release),
 *      and leaves the other node where it was;
 *   2. hovering a name highlights its node (`hoveredNode`) with no tooltip;
 *   3. the same for an ungrouped user instance;
 *   4. right-clicking a name hides its node;
 *   5. on a view rotated 90° (labels stay upright), dragging a name still
 *      moves its node by the drag.
 * Fails on main at 1, 2, 3, 4 and 5: the press lands on nothing.
 *
 * Run: node tests/e2e/node-label-drag.mjs   (serves the app itself via tests/e2e/lib/harness.mjs)
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

const server = await startServer(repoRoot);
const PORT = server.port;

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('console', m => {
        if (m.type() !== 'error') return;
        const t = m.text();
        if (/Failed to load resource|net::ERR|404/.test(t)) return;
        console.log('  [console.error]', t.slice(0, 300));
    });

    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });

    // Two cameras, one frame: a grouped user instance in camA, an ungrouped
    // user instance in camB. Node names are long so their labels sit well
    // clear of the node's disc.
    await page.evaluate(async () => {
        const base = document.baseURI;
        const pd = await import(new URL('pose/pose-data.js', base).href);
        const AS = await import(new URL('ui/app-state.js', base).href);
        const sp = await import(new URL('ui/sessions-panes.js', base).href);
        const R = await import(new URL('ui/rendering.js', base).href);
        const { Camera, Session, Skeleton, FrameGroup, Instance, InstanceGroup, UnlinkedInstance } = pd;

        const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
        const cams = ['camA', 'camB'].map((n, i) =>
            new Camera(n, K, [0, 0, 0, 0, 0], [0, 0.2 * i, 0], [20 * i, 0, 0], [640, 480]));
        const session = new Session(cams,
            new Skeleton('sk', ['nose_tip_long', 'tail_base_long'], [[0, 1]]), ['track_0'], 'S1');

        const fg = new FrameGroup(0);
        session.addFrameGroup(fg);
        const grouped = new Instance([[200, 200], [330, 300]], 0, 'user', 1);
        fg.addInstance('camA', grouped);
        const group = new InstanceGroup(1, 0);
        group.addInstance('camA', grouped);
        session.instanceGroups.set(0, [group]);
        const ul = new Instance([[180, 330], [380, 300]], null, 'user', 1);
        fg.addUnlinkedInstance('camB', new UnlinkedInstance(ul, 'camB'));

        AS.state.sessions = [session];
        AS.state.activeSessionIdx = 0;
        AS.state.session = session;
        AS.state.totalFrames = 1;
        AS.state.currentFrame = 0;
        AS.state.views = cams.map(c => ({ name: c.name, videoWidth: 640, videoHeight: 480, canvas: null }));
        AS.state.videoFiles = cams.map(c => ({ name: c.name, assignedCamera: c.name }));
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();

        // Video px -> client px, rotation included (about the box's centre,
        // as `applyZoom` rotates the wrapper).
        window.__videoToClient = (viewName, vx, vy) => {
            const v = AS.state.views.find(x => x.name === viewName);
            const el = v.overlayCanvas;
            const r = el.getBoundingClientRect();
            const k = el.offsetWidth / v.videoWidth;
            const rot = (v.rotation || 0) * Math.PI / 180;
            const ox = (vx - v.videoWidth / 2) * k, oy = (vy - v.videoHeight / 2) * k;
            return [r.left + r.width / 2 + ox * Math.cos(rot) - oy * Math.sin(rot),
                r.top + r.height / 2 + ox * Math.sin(rot) + oy * Math.cos(rot)];
        };
        // The centre of a node's label as last drawn, in video px.
        window.__labelCentre = (viewName, instance, nodeIdx) => {
            const v = AS.state.views.find(x => x.name === viewName);
            const rec = v.nodeLabelHits;
            if (!rec) return null;
            const e = rec.entries.find(x => x.instance === instance && x.nodeIdx === nodeIdx);
            if (!e) return null;
            const c = e.corners;
            return [instance.getX(nodeIdx) + (c[0] + c[2] + c[4] + c[6]) / 4,
                instance.getY(nodeIdx) + (c[1] + c[3] + c[5] + c[7]) / 4];
        };
        window.__t = { grouped, ul, AS, R };
    });
    await page.waitForFunction(
        () => window.__lucid.state.views.every(v => !!v.overlayCanvas), null, { timeout: 30000 });
    await page.evaluate(() => window.__t.R.drawAllOverlays(0));
    await page.waitForTimeout(200);

    const pt = (which, n) => page.evaluate(([w, i]) => {
        const inst = window.__t[w];
        return inst.hasPoint(i) ? [inst.getX(i), inst.getY(i)] : null;
    }, [which, n]);
    const toClient = (view, v) => page.evaluate(([vn, a, b]) => window.__videoToClient(vn, a, b),
        [view, v[0], v[1]]);
    const labelAt = (view, which, n) => page.evaluate(([vn, w, i]) =>
        window.__labelCentre(vn, window.__t[w], i), [view, which, n]);
    const offNode = (lab, node) => Math.hypot(lab[0] - node[0], lab[1] - node[1]);
    const nodeThreshold = () => page.evaluate(() => {
        const im = window.__t.AS.interactionManager;
        const size = parseInt(document.getElementById('visUserNodeSize').value) || 4;
        return size + im._displayToVideo(window.__t.AS.state, 'camA');
    });

    let midDrag = null;   // what the drag preview and the node say, mid-drag
    const dragFrom = async (view, from, dxClient, dyClient, which, nodeIdx) => {
        const [x, y] = await toClient(view, from);
        await page.mouse.move(x, y);
        await page.mouse.down();
        for (let s = 1; s <= 6; s++) {
            await page.mouse.move(x + dxClient * s / 6, y + dyClient * s / 6);
            if (s === 3 && which) {
                midDrag = await page.evaluate(([w, i]) => {
                    const im = window.__t.AS.interactionManager;
                    const p = im.dragPreviewInfo();
                    const inst = window.__t[w];
                    return { preview: p && p.currentPos, node: [inst.getX(i), inst.getY(i)] };
                }, [which, nodeIdx]);
            }
        }
        await page.mouse.up();
        return [x, y];
    };
    const clientToVideo = (view, x, y) => page.evaluate(([vn, a, b]) =>
        window.__t.AS.interactionManager.canvasToVideo(a, b, vn), [view, x, y]);

    const thr = await nodeThreshold();

    // 1 — drag a grouped user node by its name.
    {
        const node0 = await pt('grouped', 0);
        const node1 = await pt('grouped', 1);
        const lab = await labelAt('camA', 'grouped', 1);
        check(!!lab, 'the label of camA node 1 is recorded');
        if (lab) {
            check(offNode(lab, node1) > thr * 1.5,
                `press point is off the node's disc (${offNode(lab, node1).toFixed(1)} > ${thr.toFixed(1)} video px)`);
            const [x, y] = await dragFrom('camA', lab, 40, 30, 'grouped', 1);
            check(midDrag && midDrag.preview &&
                Math.hypot(midDrag.preview[0] - midDrag.node[0], midDrag.preview[1] - midDrag.node[1]) < 1e-6,
                `mid-drag, the preview draws the node where it is (${JSON.stringify(midDrag)})`);
            const a = await clientToVideo('camA', x, y);
            const b = await clientToVideo('camA', x + 40, y + 30);
            const want = [node1[0] + b[0] - a[0], node1[1] + b[1] - a[1]];
            const got = await pt('grouped', 1);
            check(got && Math.hypot(got[0] - want[0], got[1] - want[1]) < 1.5,
                `node 1 moved by the drag: (${node1}) -> (${got && got.map(v => v.toFixed(1))}), want (${want.map(v => v.toFixed(1))})`);
            check(got && Math.hypot(got[0] - b[0], got[1] - b[1]) > thr,
                'node 1 did not jump under the cursor');
            const still = await pt('grouped', 0);
            check(still && still[0] === node0[0] && still[1] === node0[1], 'node 0 did not move');
        }
    }

    // 2 — hover over a name highlights its node, with no tooltip.
    {
        await page.evaluate(() => window.__t.R.drawAllOverlays(0));
        const lab = await labelAt('camA', 'grouped', 0);
        const [x, y] = await toClient('camA', lab);
        await page.mouse.move(x - 3, y);
        await page.mouse.move(x, y);
        const hov = await page.evaluate(() => window.__t.AS.interactionManager.hoveredNode);
        check(hov && hov.viewName === 'camA' && hov.nodeIdx === 0,
            `hovering node 0's name highlights node 0 (${JSON.stringify(hov)})`);
        await page.waitForTimeout(900);
        const tipShown = await page.evaluate(() => {
            const el = document.getElementById('nodeTip');
            return !!el && !el.hidden;
        });
        check(!tipShown, 'no node tooltip over a name');
        await page.mouse.move(5, 5);
    }

    // 3 — the same for an ungrouped user instance.
    {
        const node1 = await pt('ul', 1);
        const lab = await labelAt('camB', 'ul', 1);
        check(!!lab, 'the label of the ungrouped node is recorded');
        if (lab) {
            check(offNode(lab, node1) > thr * 1.5, 'press point is off the ungrouped node\'s disc');
            const [x, y] = await dragFrom('camB', lab, -30, 25);
            const a = await clientToVideo('camB', x, y);
            const b = await clientToVideo('camB', x - 30, y + 25);
            const want = [node1[0] + b[0] - a[0], node1[1] + b[1] - a[1]];
            const got = await pt('ul', 1);
            check(got && Math.hypot(got[0] - want[0], got[1] - want[1]) < 1.5,
                `ungrouped node moved by the drag: (${node1}) -> (${got && got.map(v => v.toFixed(1))}), want (${want.map(v => v.toFixed(1))})`);
        }
    }

    // 4 — right-click a name hides its node.
    {
        await page.evaluate(() => window.__t.R.drawAllOverlays(0));
        const lab = await labelAt('camA', 'grouped', 0);
        const [x, y] = await toClient('camA', lab);
        await page.mouse.click(x, y, { button: 'right' });
        await page.waitForFunction(() => !!(window.__t.grouped.nulledNodes && window.__t.grouped.nulledNodes.has(0)),
            null, { timeout: 3000 }).catch(() => {});
        const nulled = await page.evaluate(() =>
            !!(window.__t.grouped.nulledNodes && window.__t.grouped.nulledNodes.has(0)));
        check(nulled, 'right-click on node 0\'s name hides node 0');
    }

    // 5 — a view rotated 90°: labels stay upright, and still grab their node.
    {
        const rotated = await page.evaluate(() => {
            const AS = window.__t.AS;
            const v = AS.state.views.find(x => x.name === 'camA');
            v.rotation = 90;
            if (AS.videoController && typeof AS.videoController.applyZoom === 'function') {
                AS.videoController.applyZoom(v);
            } else {
                return 'no videoController.applyZoom';
            }
            window.__t.R.drawAllOverlays(0);
            return 'ok';
        });
        if (rotated !== 'ok') {
            check(false, `rotate fixture: ${rotated}`);
        } else {
            await page.waitForTimeout(100);
            const node1 = await pt('grouped', 1);
            const lab = await labelAt('camA', 'grouped', 1);
            check(!!lab && offNode(lab, node1) > thr * 1.5, 'rotated: press point is off the node\'s disc');
            // The press must land where the label is DRAWN: check the box the
            // app hit-tests is where the client point maps back to.
            const [x, y] = await toClient('camA', lab);
            const back = await clientToVideo('camA', x, y);
            check(Math.hypot(back[0] - lab[0], back[1] - lab[1]) < 1,
                `rotated: client mapping round-trips (${back.map(v => v.toFixed(1))} vs ${lab.map(v => v.toFixed(1))})`);
            await dragFrom('camA', lab, 0, -40);
            const a = await clientToVideo('camA', x, y);
            const b = await clientToVideo('camA', x, y - 40);
            const want = [node1[0] + b[0] - a[0], node1[1] + b[1] - a[1]];
            const got = await pt('grouped', 1);
            check(got && Math.hypot(got[0] - want[0], got[1] - want[1]) < 1.5,
                `rotated: node 1 moved by the drag: (${node1.map(v => v.toFixed(1))}) -> (${got && got.map(v => v.toFixed(1))}), want (${want.map(v => v.toFixed(1))})`);
        }
    }

    await browser.close();
} catch (e) {
    console.log('  ✗ threw:', e && e.stack || e);
    fails++;
    if (browser) await browser.close().catch(() => {});
} finally {
    server.kill();
}

console.log(fails ? `\nFAIL — ${fails} check(s) failed` : '\nPASS');
process.exit(fails ? 1 : 0);
