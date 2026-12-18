/**
 * _diag-pose-look.mjs — pictures of how poses are drawn, on real footage, and
 * the time the name drawing takes. An investigation tool, not a test.
 *
 * Pictures: opens the demo project (`?demo`, the SLAP-2M clip: 8 cameras,
 * two mice), finds the frame where the two animals' poses are closest in any
 * camera, marks that frame's poses as labelled (in memory, so their node
 * names show), selects the first animal, turns reprojections on, and writes
 * one picture per camera, `<out>/cam-<n>-<name>.png`.
 *
 * Timing (`--bench`): draws a 5-mouse, 15-node pile-up with `drawFrameOverlays`
 * on a real canvas, names on and off, one animal selected and none, and
 * prints the ms per view (median of 200 draws each).
 *
 * `--press <key>`: instead of selecting the first animal directly, put the
 * pointer over the camera where the two are closest and press that key there
 * (e.g. `2`: pick the second pose by number, as in SLEAP 1.6.5; `Backquote`).
 *
 * `--states`: the poses become the user's as a press on a prediction makes
 * them (`Instance.becomeUser`: every node untouched, red names), then the
 * selected animal's first half of nodes is touched (green) and one more is
 * hidden (grey), as SLEAP 1.6.5 colours node names.
 *
 * `--shift-click` (with `--states`): the pictures are `before-…`, then a real
 * Shift+click on the selected animal's node farthest from the other animal in
 * the closest camera (marks the pose done, `pose/pose-done.js`) gives
 * `after-…`, and Ctrl+Z (its undo) gives `undo-…`.
 *
 * Run (under the rig lock):
 *   node tests/e2e/_diag-pose-look.mjs --out <folder> [--frame <n>] [--wide] [--press <key>] [--states [--shift-click]] [--bench | --bench-only]
 *
 * It also prints, per camera, how far each name is from its node on screen
 * (the farthest three, and how many are past 16 CSS px), and how much names
 * cover each other (the largest share, and how many are covered over a third;
 * the boxes include the text's outline).
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer, launchBrowser } from './lib/harness.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (name, dflt) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : dflt;
};
const outDir = path.resolve(arg('--out', 'pose-look'));
const wantFrame = arg('--frame', null);
const pressKey = arg('--press', null);
const nodeStates = process.argv.includes('--states');
const shiftClick = process.argv.includes('--shift-click');
const benchOnly = process.argv.includes('--bench-only');
const bench = benchOnly || process.argv.includes('--bench');
fs.mkdirSync(outDir, { recursive: true });

const server = await startServer(repoRoot);
const browser = await launchBrowser();
try {
    // --wide: a 4800 x 3000 window, so each camera is drawn ~4x larger while
    // names keep their size on screen, as when zoomed in to label.
    const wide = process.argv.includes('--wide');
    const page = await browser.newPage(wide ? { viewport: { width: 4800, height: 3000 }, deviceScaleFactor: 1 }
        : { viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
    page.on('pageerror', e => console.log('page error:', e.message));

    if (bench) {
        await page.goto(`http://localhost:${server.port}/index.html`);
        await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });
        const rows = await page.evaluate(async () => {
            const base = document.baseURI;
            const pd = await import(new URL('pose/pose-data.js', base).href);
            const OV = await import(new URL('ui/overlays.js', base).href);
            const N = 15, ANIMALS = 5;
            const names = Array.from({ length: N }, (_, i) => 'node_' + i);
            const edges = Array.from({ length: N - 1 }, (_, i) => [i, i + 1]);
            const sk = new pd.Skeleton('mouse', names, edges);
            const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
            const cams = [new pd.Camera('cam1', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
            const sess = new pd.Session(cams, sk, names.slice(0, ANIMALS));
            sess.tracks = Array.from({ length: ANIMALS }, (_, i) => 'mouse_' + (i + 1));
            const fg = new pd.FrameGroup(0);
            sess.addFrameGroup(fg);
            // Five mice lying across one another round one spot.
            const groups = [];
            for (let a = 0; a < ANIMALS; a++) {
                const th = a * Math.PI / ANIMALS;
                const pts = names.map((_, i) => [320 + Math.cos(th) * (i - 7) * 9 + a * 3,
                                                 240 + Math.sin(th) * (i - 7) * 9 + Math.sin(i) * 4]);
                const inst = new pd.Instance(pts, a, 'user', 1);
                fg.addInstance('cam1', inst);
                const g = new pd.InstanceGroup(a + 1, a);
                g.addInstance('cam1', inst);
                groups.push(g);
            }
            sess.instanceGroups.set(0, groups);
            const canvas = document.createElement('canvas');
            canvas.width = 640; canvas.height = 480;
            const ctx = canvas.getContext('2d');
            const time = (labels, selected) => {
                const opts = {
                    showDetected: true, showReprojected: false, showErrors: false,
                    userOpts: { nodeSize: 4, lineWidth: 2, labelSize: 12, alpha: 1, showLabels: labels },
                    nodeSize: 4, videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
                    selectedInstanceGroup: selected ? groups[0] : null, hoveredNode: null, dragInfo: null,
                    assignmentSelectedIds: [], assignmentMode: false, frameIdx: 0, unlinkedInstances: [],
                };
                for (let i = 0; i < 20; i++) OV.drawFrameOverlays(ctx, 'cam1', fg, groups, sess, opts);
                const ms = [];
                for (let i = 0; i < 200; i++) {
                    const t0 = performance.now();
                    OV.drawFrameOverlays(ctx, 'cam1', fg, groups, sess, opts);
                    ms.push(performance.now() - t0);
                }
                ms.sort((a, b) => a - b);
                return { median: ms[100], p95: ms[190] };
            };
            return [
                ['names off, nothing selected', time(false, false)],
                ['names on, nothing selected', time(true, false)],
                ['names on, one selected', time(true, true)],
            ];
        });
        console.log('Timing: 5 mice x 15 nodes piled up, one view, ms per draw (median / 95th percentile)');
        for (const [what, t] of rows) console.log(`  ${what}: ${t.median.toFixed(3)} / ${t.p95.toFixed(3)}`);
    }

    if (benchOnly) process.exit(0);
    await page.goto(`http://localhost:${server.port}/index.html?demo`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state.session &&
        window.__lucid.state.views.length === 8, null, { timeout: 180000 });
    const picked = await page.evaluate(async ([want, pressKey, nodeStates]) => {
        const L = window.__lucid, ses = L.state.session;
        // A view's poses in a frame: grouped members and ungrouped ones.
        const posesIn = (fg, view) => {
            const own = (fg.instances instanceof Map ? fg.instances.get(view) : fg.instances && fg.instances[view]) || [];
            const ul = ((fg.unlinkedInstances && fg.unlinkedInstances.get(view)) || []).map(u => u.instance || u);
            return own.concat(ul);
        };
        // What the project holds, for the log.
        let nGroups = 0, framesWithGroups = 0;
        for (const list of ses.instanceGroups.values()) { if (list && list.length) { framesWithGroups++; nGroups += list.length; } }
        const info = `${ses.frameGroups.size} frames, ${framesWithGroups} with groups (${nGroups} groups)`;
        let best = null;
        for (const [f, fg] of ses.frameGroups) {
            if (want != null && f !== +want) continue;
            for (const v of L.state.views) {
                const ins = posesIn(fg, v.name);
                if (ins.length < 2) continue;
                const c = ins.map(inst => {
                    let x = 0, y = 0, n = 0;
                    for (let i = 0; i < inst.numNodes; i++) if (inst.hasPoint(i)) { x += inst.getX(i); y += inst.getY(i); n++; }
                    return n ? [x / n, y / n] : null;
                });
                if (!c[0] || !c[1]) continue;
                const d = Math.hypot(c[0][0] - c[1][0], c[0][1] - c[1][1]);
                if (!best || d < best.d) best = { f, d, view: v.name };
            }
        }
        if (!best) return { info };
        best.info = info;
        // The demo comes ungrouped: track (and triangulate) that one frame,
        // as Track ▸ This frame and Triangulate ▸ This frame do.
        await L.videoController.seekToFrame(best.f);
        if (!(ses.instanceGroups.get(best.f) || []).length) {
            if (ses.numAnimals == null) ses.numAnimals = 2;
            const tr = await import(new URL('pose/tracker.js', document.baseURI).href);
            await tr.trackCurrentFrame();
        }
        try {
            const tg = await import(new URL('pose/triangulation.js', document.baseURI).href);
            const st = await import(new URL('ui/settings.js', document.baseURI).href);
            const method = st.getDefaultTriangulationMethod ? st.getDefaultTriangulationMethod() : undefined;
            await tg.triangulateCurrentFrame(method);
        } catch (e) { best.info += '; triangulate failed: ' + e.message; }
        const list = ses.instanceGroups.get(best.f) || [];
        if (!list.length) { best.info += '; tracking made no group'; return best; }
        const fgb = ses.frameGroups.get(best.f);
        for (const v of L.state.views) {
            for (const inst of posesIn(fgb, v.name)) {
                if (nodeStates && inst.type === 'predicted') inst.becomeUser();
                else inst.type = 'user';
            }
        }
        const selected = list.find(g => g.getInstance && g.getInstance(best.view)) || list[0];
        if (nodeStates) {
            for (const [, inst] of selected.instances) {
                if (!inst || inst.type !== 'user') continue;
                const n = inst.numNodes;
                for (let k = 0; k < Math.ceil(n / 2); k++) inst.setUntouched(k, false);
                const hide = Math.min(n - 1, Math.ceil(n / 2) + 1);
                if (inst.hasPoint(hide)) inst.toggleNulled(hide);
            }
        }
        // Labelled poses (their names) and reprojections on.
        for (const id of ['visUser', 'visReprojections']) {
            const vis = document.getElementById(id);
            if (vis && !vis.checked) { vis.checked = true; vis.dispatchEvent(new Event('change', { bubbles: true })); }
        }
        await L.videoController.seekToFrame(best.f);
        if (!pressKey) {
            L.interactionManager.selectedInstanceGroup = selected;
            L.interactionManager.selectedReprojected = false;
        }
        return best;
    }, [wantFrame, pressKey, nodeStates]);
    if (!picked || picked.f == null) throw new Error('no frame with a group and two poses in one camera: ' + (picked && picked.info));
    console.log(picked.info);
    console.log(`Frame ${picked.f}: the two animals are ${picked.d.toFixed(0)} px apart in ${picked.view}`);
    await page.evaluate(async (f) => { await window.__lucid.videoController.seekToFrame(f); }, picked.f);
    await page.waitForTimeout(1500);
    if (pressKey) {
        // The pointer over an empty corner of that camera, then the key.
        const [x, y] = await page.evaluate((vn) => {
            const v = window.__lucid.state.views.find(x => x.name === vn);
            const r = v.overlayCanvas.getBoundingClientRect();
            return [r.left + r.width * 0.03, r.top + r.height * 0.03];
        }, picked.view);
        await page.mouse.move(x - 2, y - 2);
        await page.mouse.move(x, y);
        await page.keyboard.press(pressKey);
        await page.waitForTimeout(500);
        const got = await page.evaluate((vn) => {
            const im = window.__lucid.interactionManager;
            const list = im.posesInView ? im.posesInView(vn) : [];
            const g = im.selectedInstanceGroup;
            const n = list.findIndex(e => (e.group && e.group === g) || (e.unlinked && e.unlinked === im.selectedUnlinked));
            return { poses: list.length, picked: n + 1 };
        }, picked.view);
        console.log(`Pressed ${pressKey} over ${picked.view}: pose ${got.picked} of ${got.poses} selected`);
    }
    // How far each name is from its node, on screen (CSS px): the gap between
    // the node and its name's box (`view.nodeLabelHits`, video px relative to
    // the node), per camera the farthest and the names past 16 px.
    const gaps = await page.evaluate(() => {
        const L = window.__lucid;
        const segDist = (ax, ay, bx, by) => {
            const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
            const t = l2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
            return Math.hypot(ax + t * dx, ay + t * dy);
        };
        return L.state.views.map(v => {
            const hits = v.nodeLabelHits && v.nodeLabelHits.entries;
            const cv = v.overlayCanvas;
            if (!hits || !cv) return null;
            // CSS px per video px on screen (an unzoomed view's rect is the video).
            const k = cv.getBoundingClientRect().width / v.videoWidth;
            const ds = [];
            for (const e of hits) {
                const q = e.corners;
                let inside = true, sign = 0, d = Infinity;
                for (let i = 0; i < 4; i++) {
                    const j = (i + 1) % 4;
                    const cross = (q[2 * j] - q[2 * i]) * (0 - q[2 * i + 1]) - (q[2 * j + 1] - q[2 * i + 1]) * (0 - q[2 * i]);
                    const sg = cross > 0 ? 1 : (cross < 0 ? -1 : 0);
                    if (sg && sign && sg !== sign) inside = false;
                    if (sg) sign = sg;
                    d = Math.min(d, segDist(q[2 * i], q[2 * i + 1], q[2 * j], q[2 * j + 1]));
                }
                const nd = L.state.session.skeleton.nodes[e.nodeIdx];
                const name = nd == null ? e.nodeIdx : (nd.name || nd);
                ds.push({ name: String(name), px: inside ? 0 : d * k });
            }
            ds.sort((a, b) => b.px - a.px);
            // Name on name: each name's box (video px, its node + corners), and
            // the largest share of one name another covers.
            const boxes = hits.map(e => {
                const q = e.corners, x = e.instance.getX(e.nodeIdx), y = e.instance.getY(e.nodeIdx);
                const xs = [q[0], q[2], q[4], q[6]].map(u => u + x), ys = [q[1], q[3], q[5], q[7]].map(u => u + y);
                return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
            });
            let worst = 0, over3 = 0;
            for (let i = 0; i < boxes.length; i++) {
                let mine = 0;
                for (let j = 0; j < boxes.length; j++) {
                    if (i === j) continue;
                    const a = boxes[i], b = boxes[j];
                    const ou = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), ovv = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
                    if (ou > 0 && ovv > 0) mine = Math.max(mine, ou * ovv / ((a.x1 - a.x0) * (a.y1 - a.y0)));
                }
                if (mine > 1 / 3) over3++;
                worst = Math.max(worst, mine);
            }
            return { view: v.name, names: ds.length, far: ds.filter(x => x.px > 16).length, top: ds.slice(0, 3), worst, over3 };
        }).filter(Boolean);
    });
    console.log('Name gaps (CSS px from node to its name):');
    for (const g of gaps) {
        console.log(`  ${g.view}: ${g.names} names, ${g.far} past 16 px; farthest ${g.top.map(t => `${t.name} ${t.px.toFixed(1)}`).join(', ')}; ` +
            `name on name: worst ${(100 * g.worst).toFixed(0)} %, ${g.over3} covered over a third`);
    }
    // Each camera cropped to its poses (with 60 px round them), or the whole
    // cell when it has none. The overlay canvas spans the video, unzoomed.
    const shoot = async (prefix) => {
        const cells = await page.evaluate((f) => {
            const L = window.__lucid, ses = L.state.session, fg = ses.frameGroups.get(f);
            return L.state.views.map((v, i) => {
                const cv = v.overlayCanvas;
                const cell = cv && cv.closest('.video-cell');
                if (!cell) return null;
                const cr = cell.getBoundingClientRect(), r = cv.getBoundingClientRect();
                const own = (fg.instances instanceof Map ? fg.instances.get(v.name) : fg.instances && fg.instances[v.name]) || [];
                const ul = ((fg.unlinkedInstances && fg.unlinkedInstances.get(v.name)) || []).map(u => u.instance || u);
                let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
                for (const inst of own.concat(ul)) for (let k = 0; k < inst.numNodes; k++) {
                    if (!inst.hasPoint(k)) continue;
                    const x = r.x + inst.getX(k) * r.width / v.videoWidth, y = r.y + inst.getY(k) * r.height / v.videoHeight;
                    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
                }
                if (!(x1 > x0)) return { i, name: v.name, x: cr.x, y: cr.y, width: cr.width, height: cr.height };
                const X0 = Math.max(cr.x, x0 - 60), Y0 = Math.max(cr.y, y0 - 60);
                const X1 = Math.min(cr.x + cr.width, x1 + 60), Y1 = Math.min(cr.y + cr.height, y1 + 60);
                return { i, name: v.name, x: X0, y: Y0, width: X1 - X0, height: Y1 - Y0 };
            }).filter(c => c && c.width > 0 && c.height > 0);
        }, picked.f);
        for (const c of cells) {
            const file = path.join(outDir, `${prefix}cam-${c.i}-${c.name}.png`);
            await page.screenshot({ path: file, clip: { x: c.x, y: c.y, width: c.width, height: c.height } });
            console.log('wrote', file);
        }
        await page.screenshot({ path: path.join(outDir, prefix + 'all.png') });
        console.log('wrote', path.join(outDir, prefix + 'all.png'));
    };
    await shoot(shiftClick ? 'before-' : '');
    if (shiftClick) {
        // The selected animal's placed, shown node farthest from the other
        // animal's nodes in the closest camera: where the Shift+click goes.
        const target = await page.evaluate((vn) => {
            const L = window.__lucid, im = L.interactionManager, g = im.selectedInstanceGroup;
            const inst = g && g.getInstance(vn);
            if (!inst) return null;
            const others = (L.state.session.instanceGroups.get(L.state.currentFrame) || [])
                .filter(o => o !== g).map(o => o.getInstance(vn)).filter(Boolean);
            let best = null;
            for (let k = 0; k < inst.numNodes; k++) {
                if (!inst.hasPoint(k) || (inst.nulledNodes && inst.nulledNodes.has(k))) continue;
                let d = Infinity;
                for (const o of others) for (let j = 0; j < o.numNodes; j++) {
                    if (o.hasPoint(j)) d = Math.min(d, Math.hypot(o.getX(j) - inst.getX(k), o.getY(j) - inst.getY(k)));
                }
                if (!best || d > best.d) best = { k, d };
            }
            if (!best) return null;
            const v = L.state.views.find(x => x.name === vn);
            const r = v.overlayCanvas.getBoundingClientRect();
            window.__shiftInst = inst;
            return { k: best.k, untouched: inst.untouchedNodes(),
                x: r.left + inst.getX(best.k) * r.width / v.videoWidth, y: r.top + inst.getY(best.k) * r.height / v.videoHeight };
        }, picked.view);
        if (!target) throw new Error('no node to Shift+click in ' + picked.view);
        const status = () => page.evaluate(() => document.getElementById('statusText').textContent);
        const untouched = () => page.evaluate(() => window.__shiftInst.untouchedNodes());
        await page.mouse.move(target.x - 2, target.y - 2);
        await page.mouse.move(target.x, target.y);
        await page.keyboard.down('Shift');
        await page.mouse.down();
        await page.mouse.up();
        await page.keyboard.up('Shift');
        await page.waitForTimeout(600);
        console.log(`Shift+click on node ${target.k} in ${picked.view}: untouched ${JSON.stringify(target.untouched)} -> ${JSON.stringify(await untouched())}; status "${await status()}"`);
        await shoot('after-');
        // The pointer off the poses, then the undo.
        await page.mouse.move(5, 5);
        await page.keyboard.press('Control+z');
        await page.waitForTimeout(600);
        console.log(`Ctrl+Z: untouched ${JSON.stringify(await untouched())}; status "${await status()}"`);
        await shoot('undo-');
    }
} finally {
    await browser.close();
    server.kill();
}
