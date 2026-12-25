/**
 * shift-click-pose-done.mjs — Shift+click on a node of a user pose (or on its
 * name) marks the pose done: every node touched, so every name turns green and
 * a save writes each placed node `complete = 1`, as in SLEAP 1.6.5
 * (`QtNode.mousePressEvent`: Shift alone runs `updatePoints(complete=True)`; a
 * prediction's node ignores the press; it never toggles). Cmd/Ctrl+Z right
 * after undoes only that Shift+click (the owner's choice), and only while the
 * pose is unedited, on the same frame.
 *
 * On a hand-built project (one camera, frame 0), with the real mouse and keys:
 *   1. Shift+click a grouped user pose's node: every node touched, the pose
 *      selected, nothing moved, the project dirty, the status names the undo
 *      key; its names are drawn green.
 *   2. Ctrl+Z puts the untouched nodes back; a second Ctrl+Z finds nothing.
 *   3. Shift+click again marks it done; once more on the done pose changes
 *      nothing (no toggle) and leaves nothing to undo.
 *   4. Shift+press on an ungrouped pose's NAME and a drag: done, not moved.
 *      Then a plain drag of one of its nodes: Ctrl+Z refuses (edited since).
 *   5. Shift+click a prediction: still a prediction, not converted.
 *   6. Edit Group mode: a Shift+click is the group edit, nothing marked.
 *   7. Another frame: Ctrl+Z refuses; back on the frame it undoes.
 *   8. Defining Plane Mode: a plane node under the pointer wins (the pose is
 *      left alone, the plane selected); a pose node away from it is marked.
 *   9. The shortcut catalog lists Shift+Click and Mod+Z.
 *  10. Save, then reopen eagerly and lazily: each pose's untouched nodes and
 *      the file's `complete` flags are what the clicks left.
 * Fails on main: Shift+click is a plain click there, so 1 finds nodes untouched.
 *
 * Run: node tests/e2e/shift-click-pose-done.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };
const J = (x) => JSON.stringify(x);

const server = await startServer(REPO);
const BASE = `http://localhost:${server.port}/index.html`;

/** Page helpers for reading files and reopening them (as e2e node-name-states). */
async function installFileHelpers(page) {
    await page.evaluate(() => {
        const h5url = () => new URL('lib/h5wasm/h5wasm.iife.js', document.baseURI).href;
        window.__flags = async (bytes) => {
            const labels = await window.SleapIO.readSlpStreaming(new File([bytes], 'r.slp'),
                { lazy: false, openVideos: false, h5wasmUrl: h5url() });
            const out = {};
            for (const lf of labels.labeledFrames) for (const inst of lf.instances) {
                out[Math.round(inst.points[0].xy[0])] = inst.points.map(p => !!p.complete);
            }
            return out;
        };
        window.__states = () => {
            const s = window.__lucid.state.session;
            const out = {};
            const add = (inst) => {
                if (inst && inst.type === 'user' && inst.hasPoint(0)) out[Math.round(inst.getX(0))] = inst.untouchedNodes() || [];
            };
            for (const g of s.instanceGroups.get(0) || []) for (const [, m] of g.instances) add(m);
            const fg = s.frameGroups.get(0);
            if (fg) {
                for (const [, l] of fg.unlinkedInstances) for (const u of l) add(u.instance);
                for (const [, l] of fg.instances) for (const i of l) add(i);
            }
            return out;
        };
        window.__load = async (bytes, how) => {
            const f = new File([bytes], 'project.slp');
            const esc = setInterval(() => {
                if (document.getElementById('videoSelectOverlay')) {
                    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                }
                const btn = Array.from(document.querySelectorAll('button')).find(x => x.textContent.trim().startsWith('Skip'));
                if (btn) btn.click();
            }, 100);
            try {
                if (how === 'lazy') await (await import('/loading/session-loader.js')).handleLoadProjectSlpLazy(f);
                else await (await import('/import-export/slp-import.js')).handleLoadSlpFile(f);
            } finally { clearInterval(esc); }
            const s = window.__lucid.state.session;
            if (s && s.lazyLoader) await (await import('/pose/triangulation.js')).ensureLazyFrameData(0);
            return { lazy: !!(s && s.lazyLoader) };
        };
    });
}

const browser = await launchBrowser();
try {
    const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    pg.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await pg.goto(BASE);
    await pg.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });
    await installFileHelpers(pg);
    await pg.evaluate(async () => {
        const base = document.baseURI;
        const pd = await import(new URL('pose/pose-data.js', base).href);
        const AS = await import(new URL('ui/app-state.js', base).href);
        const sp = await import(new URL('ui/sessions-panes.js', base).href);
        const R = await import(new URL('ui/rendering.js', base).href);
        const SL = await import(new URL('import-export/save-load.js', base).href);
        const { Camera, Session, Skeleton, FrameGroup, Instance, InstanceGroup } = pd;
        const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
        const cams = [new Camera('camA', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
        const session = new Session(cams, new Skeleton('sk', ['nose_tip', 'tail_base'], [[0, 1]]), ['track_0'], 'S1');
        const fg = new FrameGroup(0);
        session.addFrameGroup(fg);
        const user = (pts) => { const i = new Instance(pts, null, 'user', 1); i.markAllUntouched(); return i; };
        // G grouped (nose x 120), U ungrouped with node 1 untouched (400),
        // H ungrouped, all untouched (410), P an ungrouped prediction (130).
        const G = user([[120, 120], [200, 170]]);
        G.trackIdx = 0;
        fg.addInstance('camA', G);
        const group = new InstanceGroup(1, -1);
        group.addInstance('camA', G);
        session.instanceGroups.set(0, [group]);
        const U = new Instance([[400, 120], [480, 170]], null, 'user', 1);
        U.setUntouchedNodes([1]);
        const uU = session.addUnlinkedInstance(0, 'camA', U);
        const H = user([[410, 330], [490, 380]]);
        session.addUnlinkedInstance(0, 'camA', H);
        const P = new Instance([[130, 330], [210, 380]], null, 'predicted', 0.9);
        session.addUnlinkedInstance(0, 'camA', P);
        AS.state.sessions = [session];
        AS.state.activeSessionIdx = 0;
        AS.state.session = session;
        AS.state.totalFrames = 2;
        AS.state.currentFrame = 0;
        AS.state.views = cams.map(c => ({ name: c.name, videoWidth: 640, videoHeight: 480, canvas: null }));
        AS.state.videoFiles = cams.map(c => ({ name: c.name, assignedCamera: c.name }));
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();
        SL.clearDirty();
        window.__videoToClient = (vx, vy) => {
            const v = AS.state.views[0];
            const r = v.overlayCanvas.getBoundingClientRect();
            return [r.left + vx * r.width / v.videoWidth, r.top + vy * r.height / v.videoHeight];
        };
        window.__xy = (inst) => [0, 1].map(k => [inst.getX(k), inst.getY(k)]);
        // Where node `k`'s name of `inst` was last drawn (video px), and how
        // many of the canvas pixels there are SLEAP's red / green.
        window.__name = (inst, k) => {
            const v = AS.state.views[0];
            const rec = v.nodeLabelHits;
            const e = rec && rec.entries.find(x => x.instance === inst && x.nodeIdx === k);
            if (!e) return null;
            const c = e.corners;
            const xs = [c[0], c[2], c[4], c[6]].map(d => inst.getX(k) + d);
            const ys = [c[1], c[3], c[5], c[7]].map(d => inst.getY(k) + d);
            const cv = v.overlayCanvas;
            const sx = cv.width / v.videoWidth, sy = cv.height / v.videoHeight;
            const x0 = Math.floor(Math.min(...xs) * sx), x1 = Math.ceil(Math.max(...xs) * sx);
            const y0 = Math.floor(Math.min(...ys) * sy), y1 = Math.ceil(Math.max(...ys) * sy);
            const px = cv.getContext('2d').getImageData(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)).data;
            let red = 0, green = 0;
            for (let i = 0; i < px.length; i += 4) {
                const r = px[i], g = px[i + 1], b = px[i + 2], a = px[i + 3];
                if (a < 40) continue;
                if (r > 180 && g < 90 && b < 80) red++;
                else if (g > 150 && r < 130 && b > 110 && b < 200) green++;
            }
            return { centre: [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2], red, green };
        };
        window.__t = { session, group, G, U, uU, H, P, AS, R, SL };
    });
    await pg.waitForFunction(() => window.__lucid.state.views.every(v => !!v.overlayCanvas), null, { timeout: 30000 });
    const redraw = () => pg.evaluate(() => window.__t.R.drawAllOverlays(window.__t.AS.state.currentFrame));
    await redraw();
    await pg.waitForTimeout(150);

    const status = () => pg.evaluate(() => document.getElementById('statusText').textContent);
    const untouched = (who) => pg.evaluate((w) => window.__t[w].untouchedNodes(), who);
    const xyOf = (who) => pg.evaluate((w) => window.__xy(window.__t[w]), who);
    /** Press at video (x, y), Shift held if `shift`, dragged by (dx, dy) client px. */
    const press = async (x, y, shift, dx = 0, dy = 0) => {
        const [cx, cy] = await pg.evaluate(([a, b]) => window.__videoToClient(a, b), [x, y]);
        await pg.mouse.move(cx - 2, cy - 2);
        await pg.mouse.move(cx, cy);
        if (shift) await pg.keyboard.down('Shift');
        await pg.mouse.down();
        for (let s = 1; s <= 6 && (dx || dy); s++) await pg.mouse.move(cx + dx * s / 6, cy + dy * s / 6);
        await pg.mouse.up();
        if (shift) await pg.keyboard.up('Shift');
        await pg.waitForTimeout(40);
        await redraw();
        await pg.waitForTimeout(40);
    };
    const undo = async () => { await pg.keyboard.press('Control+z'); await pg.waitForTimeout(40); await redraw(); };
    const mostly = (c, k) => c && c[k] > 10 && c[k === 'green' ? 'red' : 'green'] * 20 < c[k];

    // ---- 1 ----
    console.log('1. Shift+click a grouped user pose');
    const g0 = await xyOf('G');
    const nRedBefore = await pg.evaluate(() => window.__name(window.__t.G, 1));
    check(mostly(nRedBefore, 'red'), `before: an untouched name is red (${J(nRedBefore)})`);
    await press(120, 120, true);
    check(J(await untouched('G')) === 'null', `every node touched (untouched: ${J(await untouched('G'))})`);
    check(J(await xyOf('G')) === J(g0), 'nothing moved');
    const sel = await pg.evaluate(() => window.__t.AS.interactionManager.selectedInstanceGroup === window.__t.group);
    check(sel, 'the pose is selected');
    check(await pg.evaluate(() => window.__t.AS.state.isDirty === true), 'the project is dirty');
    const st1 = await status();
    check(/Marked 2 untouched nodes done in camA/.test(st1) && /(Cmd|Ctrl)\+Z undoes it/.test(st1), `status: "${st1}"`);
    const n0 = await pg.evaluate(() => window.__name(window.__t.G, 0));
    const n1 = await pg.evaluate(() => window.__name(window.__t.G, 1));
    check(mostly(n0, 'green') && mostly(n1, 'green'), `both names are green (${J([n0, n1])})`);

    // ---- 2 ----
    console.log('2. Ctrl+Z undoes it, once');
    await undo();
    check(J(await untouched('G')) === '[0,1]', `the untouched nodes are back (${J(await untouched('G'))})`);
    check(/Undid mark done in camA: 2 nodes untouched again/.test(await status()), `status: "${await status()}"`);
    check(mostly(await pg.evaluate(() => window.__name(window.__t.G, 0)), 'red'), 'the name is red again');
    await undo();
    check(J(await untouched('G')) === '[0,1]' && /^Nothing to undo/.test(await status()),
        `a second Ctrl+Z changes nothing ("${await status()}")`);

    // ---- 3 ----
    console.log('3. no toggle');
    await press(120, 120, true);
    check(J(await untouched('G')) === 'null', 'Shift+click marks it done again');
    await press(200, 170, true);
    check(J(await untouched('G')) === 'null' && /already done/.test(await status()),
        `again on the done pose: still done ("${await status()}")`);
    await undo();
    check(J(await untouched('G')) === 'null' && /^Nothing to undo/.test(await status()),
        'and the click on a done pose left nothing to undo');

    // ---- 4 ----
    console.log("4. Shift+press on an ungrouped pose's name, with a drag");
    const u0 = await xyOf('U');
    const uName = await pg.evaluate(() => window.__name(window.__t.U, 1));
    check(!!uName, 'node 1 of U has a name drawn');
    if (uName) await press(uName.centre[0], uName.centre[1], true, 30, 20);
    check(J(await untouched('U')) === 'null', `U is done (untouched: ${J(await untouched('U'))})`);
    check(J(await xyOf('U')) === J(u0), 'and did not move');
    check(await pg.evaluate(() => window.__t.AS.interactionManager.assignmentSelection.some(s => s === window.__t.uU)),
        'U is selected');
    await press(400, 120, false, 24, 0);
    const u1 = await xyOf('U');
    check(u1[0][0] !== u0[0][0], `a plain drag moves node 0 (${J(u1[0])})`);
    await undo();
    check(J(await untouched('U')) === 'null' && /^Nothing to undo/.test(await status()),
        'Ctrl+Z after an edit of the pose refuses');

    // ---- 5 ----
    console.log('5. Shift+click a prediction');
    await press(130, 330, true);
    const p5 = await pg.evaluate(() => ({ type: window.__t.P.type, u: window.__t.P.untouchedNodes() }));
    check(p5.type === 'predicted' && p5.u === null, `still a prediction, nothing marked (${J(p5)})`);
    check(/not a user pose/.test(await status()), `status: "${await status()}"`);

    // ---- 6 ----
    console.log('6. Edit Group mode');
    await pg.evaluate(() => window.__t.AS.interactionManager.setEditGroupMode(true, window.__t.group));
    await press(410, 330, true);
    check(J(await untouched('H')) === '[0,1]', 'nothing marked in Edit Group mode');
    // (The group already has camA's pose, so the edit itself is refused.)
    await pg.evaluate(() => window.__t.AS.interactionManager.setEditGroupMode(false));

    // ---- 7 ----
    console.log('7. another frame');
    await press(410, 330, true);
    check(J(await untouched('H')) === 'null', 'H is done');
    await pg.evaluate(() => { window.__t.AS.state.currentFrame = 1; });
    await undo();
    check(J(await untouched('H')) === 'null', 'Ctrl+Z on another frame refuses');
    await pg.evaluate(() => { window.__t.AS.state.currentFrame = 0; });
    await undo();
    check(J(await untouched('H')) === '[0,1]', 'back on its frame it undoes');

    // ---- 8 ----
    console.log('8. Defining Plane Mode');
    await pg.evaluate(async () => {
        const P = await import('/ui/plane-definition.js');
        if (!P.planeState.active) P.togglePlaneMode();
        for (let k = 0; k < 3; k++) await new Promise(r => requestAnimationFrame(r));
    });
    await pg.waitForTimeout(400);
    const planeAt = await pg.evaluate(async () => {
        const P = await import('/ui/plane-definition.js');
        const { Instance } = await import('/pose/pose-data.js');
        const plane = P.createPlane('floor');
        const model = P.planeModel();
        for (const name of ['A', 'B', 'C', 'D']) model.addNodeToPlane(plane, model.addNode(name).id);
        const inst = P.placePlaneOnView(plane, 'camA', 300, 240);
        if (!inst) return null;
        let at = null;
        for (let i = 0; i < inst.numNodes && !at; i++) if (inst.hasPoint(i)) at = [inst.getX(i), inst.getY(i)];
        // Q: node 0 on the plane node, node 1 in a far corner.
        const Q = new Instance([at, [620, 460]], null, 'user', 1);
        Q.markAllUntouched();
        window.__t.session.addUnlinkedInstance(0, 'camA', Q);
        window.__t.Q = Q;
        window.__t.plane = plane;
        return at;
    });
    check(!!planeAt, 'a plane is placed');
    if (planeAt) {
        await redraw();
        await press(planeAt[0], planeAt[1], true);
        const r8 = await pg.evaluate(async () => {
            const P = await import('/ui/plane-definition.js');
            return { u: window.__t.Q.untouchedNodes(), sel: P.planeState.selectedPlaneId === window.__t.plane.id };
        });
        check(J(r8.u) === '[0,1]' && r8.sel, `a plane node wins: the pose is left alone, the plane selected (${J(r8)})`);
        await press(620, 460, true);
        check(J(await untouched('Q')) === 'null', 'a pose node away from the plane is marked done');
    }
    await pg.evaluate(async () => {
        const P = await import('/ui/plane-definition.js');
        if (P.planeState.active) P.togglePlaneMode();
    });
    await pg.waitForTimeout(300);

    // ---- 9 ----
    console.log('9. the shortcut catalog');
    const cat = await pg.evaluate(async () => {
        const S = await import('/ui/settings.js');
        const pick = (id) => { const a = S.getActions().find(x => x.id === id); return a && [a.binding, a.dispatched, a.editable]; };
        return { mark: pick('markPoseDone'), undo: pick('undoMarkPoseDone') };
    });
    check(J(cat.mark) === J(['Shift+Click', false, false]), `markPoseDone: ${J(cat.mark)}`);
    check(J(cat.undo) === J(['Mod+Z', true, true]), `undoMarkPoseDone: ${J(cat.undo)}`);

    // ---- 10 ----
    console.log('10. save, then reopen');
    const want = await pg.evaluate(() => {
        const { G, U, H, P, Q } = window.__t;
        const x = (i) => Math.round(i.getX(0));
        const w = { states: {}, flags: {} };
        for (const i of [G, U, H, Q].filter(Boolean)) {
            w.states[x(i)] = i.untouchedNodes() || [];
            w.flags[x(i)] = [0, 1].map(k => !i.isUntouched(k));
        }
        w.flags[x(P)] = [true, true];
        return w;
    });
    check(J(want.states[120]) === '[]' && J(want.states[410]) === '[0,1]',
        `what the clicks left: G done, H untouched (${J(want.states)})`);
    const bytes = await pg.evaluate(async () => {
        const fio = await import('/import-export/file-io.js');
        const { session, AS } = window.__t;
        const views = AS.state.views.map(v => ({ name: v.name, videoWidth: 640, videoHeight: 480, frameCount: 2 }));
        const vf = [{ name: 'camA', assignedCamera: 'camA', videoPath: 'camA.mp4' }];
        return Array.from(await window.SleapIO.saveSlpToBytes(fio.buildSlpLabelsAllViews(session, views, vf)));
    });
    const f = await pg.evaluate(b => window.__flags(new Uint8Array(b)), bytes);
    check(Object.keys(want.flags).every(x => J(f[x]) === J(want.flags[x])), `the file's complete flags (${J(f)})`);
    await pg.close();

    for (const how of ['eager', 'lazy']) {
        const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        p.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
        await p.goto(BASE);
        await p.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });
        await installFileHelpers(p);
        const r = await p.evaluate(([b, h]) => window.__load(new Uint8Array(b), h), [bytes, how]);
        check(r.lazy === (how === 'lazy'), `opened ${how}`);
        const st = await p.evaluate(() => window.__states());
        check(Object.keys(want.states).every(x => J(st[x]) === J(want.states[x])),
            `${how}: each pose's untouched nodes (${J(st)})`);
        await p.close();
    }
} catch (e) {
    console.log('  ✗ threw:', e && e.stack || e);
    fails++;
} finally {
    await browser.close();
    server.kill();
}

console.log(fails ? `\nFAIL — ${fails} check(s) failed` : '\nPASS');
process.exit(fails ? 1 : 0);
