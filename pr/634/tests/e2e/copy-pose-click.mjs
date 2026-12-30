/**
 * copy-pose-click.mjs — Ctrl+click (Cmd+click on a Mac) copies a pose, as in
 * SLEAP 1.6.5 (`QtInstance.duplicate_instance`, ui/pose-copy.js).
 *
 * Real mouse presses on the real app. The platform is set per pass
 * (`navigator.platform`), so both modifiers are checked on any machine.
 *
 * A. Hand-built project, frame 0. camA: group A (user, node 2 hidden),
 *    group B (prediction on track 1, node 2 missing; also in camB), an
 *    ungrouped user pose. For each platform (Mac: Cmd; else Ctrl):
 *   1. the copy click on A's node 0 adds one ungrouped user pose in camA on
 *      the same spot, no track, node 2 hidden; A is untouched and still has
 *      its group; the copy is selected (as a click on an ungrouped pose
 *      selects it); the project is dirty;
 *   2. pressing, dragging and letting go moves the copy, not the source;
 *   3. on B (a prediction): the copy keeps track 1, its missing node is
 *      hidden, and B stays a grouped prediction (a plain click would convert
 *      it to a user pose);
 *   4. the other platform's modifier copies nothing; on a Mac Ctrl+click still
 *      hides a node (its right-click), elsewhere right-click does;
 *   5. on an empty spot nothing is copied;
 *   6. Edit Group mode and Defining Plane Mode copy nothing.
 * B. The catalog lists the gesture (Mod+Click: Cmd+Click / Ctrl+Click).
 * C. Lazy project (`handleLoadProjectSlpLazy`), frame 7: the copy of a
 *    grouped prediction keeps its frame through an eviction pass that drops
 *    every other frame (a user pose pins its frame), File ▸
 *    Save writes it as a user pose on its track beside the prediction, and a
 *    lazy reopen shows it as an ungrouped user pose on the same spot.
 *
 * Run: node tests/e2e/copy-pose-click.mjs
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

// Video px -> client px for a view (no zoom or rotation in these panes).
async function installToClient(page) {
    await page.evaluate(() => {
        window.__videoToClient = (viewName, vx, vy) => {
            const v = window.__lucid.state.views.find(x => x.name === viewName);
            const r = v.overlayCanvas.getBoundingClientRect();
            return [r.left + vx * r.width / v.videoWidth, r.top + vy * r.height / v.videoHeight];
        };
        window.__setPlatform = (p) => {
            Object.defineProperty(Navigator.prototype, 'platform', { get: () => p, configurable: true });
        };
    });
}

const toClient = (page, view, x, y) => page.evaluate(([v, a, b]) => window.__videoToClient(v, a, b), [view, x, y]);

// A press with `mod` held, optionally dragged by (dx, dy) client px.
async function modPress(page, mod, view, x, y, dx, dy) {
    const [cx, cy] = await toClient(page, view, x, y);
    await page.mouse.move(cx - 3, cy - 3);
    await page.mouse.move(cx, cy);
    if (mod) await page.keyboard.down(mod);
    await page.mouse.down();
    if (dx || dy) {
        for (let s = 1; s <= 6; s++) await page.mouse.move(cx + dx * s / 6, cy + dy * s / 6);
    }
    await page.mouse.up();
    if (mod) await page.keyboard.up(mod);
    await page.waitForTimeout(40);
    return [cx, cy];
}

try {
    browser = await launchBrowser();

    // ------------------------------------------------------------- A + B
    console.log('A. copy clicks on a hand-built project');
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + String(e).slice(0, 300)));
    page.on('console', m => { if (m.type() === 'error') errs.push('console.error: ' + m.text().slice(0, 300)); });
    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });
    await installToClient(page);

    const build = () => page.evaluate(async () => {
        const base = document.baseURI;
        const pd = await import(new URL('pose/pose-data.js', base).href);
        const AS = await import(new URL('ui/app-state.js', base).href);
        const sp = await import(new URL('ui/sessions-panes.js', base).href);
        const R = await import(new URL('ui/rendering.js', base).href);
        const SL = await import(new URL('import-export/save-load.js', base).href);
        const { Camera, Session, Skeleton, FrameGroup, Instance, InstanceGroup } = pd;

        const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
        const cams = ['camA', 'camB'].map((n, i) =>
            new Camera(n, K, [0, 0, 0, 0, 0], [0, 0.2 * i, 0], [20 * i, 0, 0], [640, 480]));
        const session = new Session(cams, new Skeleton('sk', ['head', 'mid', 'tail'], [[0, 1], [1, 2]]),
            ['track_0', 'track_1'], 'S1');
        const idA = session.addIdentity('animal_A');
        const idB = session.addIdentity('animal_B');
        const fg = new FrameGroup(0);
        session.addFrameGroup(fg);
        const add = (g, cam, inst) => { g.addInstance(cam, inst); fg.addInstance(cam, inst); };
        const gA = new InstanceGroup(1, idA.id);
        const a = new Instance([[120, 120], [160, 150], [200, 190]], 0, 'user', 1);
        a.nulledNodes = new Set([2]);
        add(gA, 'camA', a);
        const gB = new InstanceGroup(2, idB.id);
        const b = new Instance([[360, 120], [400, 150], null], 1, 'predicted', 0.9);
        add(gB, 'camA', b);
        add(gB, 'camB', new Instance([[300, 300], [340, 330], [380, 360]], 1, 'predicted', 0.9));
        session.instanceGroups.set(0, [gA, gB]);
        const ul = session.addUnlinkedInstance(0, 'camA', new Instance([[480, 330], [520, 360], [560, 400]], null, 'user', 1));

        AS.state.sessions = [session];
        AS.state.activeSessionIdx = 0;
        AS.state.session = session;
        AS.state.totalFrames = 1;
        AS.state.currentFrame = 0;
        AS.state.views = cams.map(c => ({ name: c.name, videoWidth: 640, videoHeight: 480, canvas: null }));
        AS.state.videoFiles = cams.map(c => ({ name: c.name, assignedCamera: c.name }));
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();
        SL.clearDirty();
        window.__t = { session, gA, gB, a, b, ul, AS, R, SL };
        // Every ungrouped pose in camA on frame 0 other than `ul`: the copies.
        window.__copies = () => (session.getFrameGroup(0).unlinkedInstances.get('camA') || [])
            .filter(u => u !== ul).map(u => u.instance);
        window.__desc = (inst) => inst && ({
            type: inst.type, track: inst.trackIdx,
            xy: [0, 1, 2].map(k => inst.hasPoint(k) ? [inst.getX(k), inst.getY(k)] : null),
            hidden: [...(inst.nulledNodes || [])].sort(),
        });
    });
    await build();
    await page.waitForFunction(
        () => window.__lucid.state.views.every(v => !!v.overlayCanvas), null, { timeout: 30000 });
    await page.evaluate(() => window.__t.R.drawAllOverlays(0));
    await page.waitForTimeout(150);

    const reset = () => page.evaluate(() => {
        const t = window.__t;
        const list = t.session.getFrameGroup(0).unlinkedInstances.get('camA');
        for (let i = list.length - 1; i >= 0; i--) if (list[i] !== t.ul) list.splice(i, 1);
        t.AS.interactionManager.clearSelection();
        t.AS.interactionManager.setAssignmentMode(false);
        t.SL.clearDirty();
        t.R.drawAllOverlays(0);
    });
    const copies = () => page.evaluate(() => window.__copies().map(i => window.__desc(i)));
    const clientToVideo = (view, x, y) => page.evaluate(([vn, a, b]) =>
        window.__t.AS.interactionManager.canvasToVideo(a, b, vn), [view, x, y]);

    for (const plat of [{ name: 'Mac', platform: 'MacIntel', mod: 'Meta', other: 'Control' },
                        { name: 'Windows / Linux', platform: 'Linux x86_64', mod: 'Control', other: 'Meta' }]) {
        console.log(`  -- ${plat.name}: ${plat.mod}+click`);
        await page.evaluate(p => window.__setPlatform(p), plat.platform);
        await reset();

        // 1 — copy a grouped user pose.
        await modPress(page, plat.mod, 'camA', 120, 120);
        let c = await copies();
        let st = await page.evaluate(() => {
            const t = window.__t, im = t.AS.interactionManager;
            const copy = window.__copies()[0];
            return {
                a: window.__desc(t.a), aInGroup: t.gA.getInstance('camA') === t.a,
                selected: !!copy && !!im.selectedUnlinked && im.selectedUnlinked.instance === copy,
                group: !!im.selectedInstanceGroup, dirty: t.AS.state.isDirty,
            };
        });
        check(c.length === 1, `${plat.mod}+click on a user pose adds one pose in camA (got ${c.length})`);
        if (c.length === 1) {
            check(c[0].type === 'user' && c[0].track === null,
                `a user pose with no track (got ${c[0].type}, ${c[0].track})`);
            check(JSON.stringify(c[0].xy) === JSON.stringify(st.a.xy), `on the same spot (${JSON.stringify(c[0].xy)})`);
            check(JSON.stringify(c[0].hidden) === '[2]', `its hidden node stays hidden (got ${JSON.stringify(c[0].hidden)})`);
        }
        check(st.aInGroup && st.a.type === 'user' && JSON.stringify(st.a.xy) === '[[120,120],[160,150],[200,190]]',
            'the source is untouched and keeps its group');
        check(st.selected && !st.group, `the copy is selected (got ${JSON.stringify(st)})`);
        check(st.dirty, 'the project is dirty');

        // 2 — drag the copy as it is made.
        await reset();
        const [cx, cy] = await modPress(page, plat.mod, 'camA', 160, 150, 40, 30);
        const v0 = await clientToVideo('camA', cx, cy);
        const v1 = await clientToVideo('camA', cx + 40, cy + 30);
        const ddx = v1[0] - v0[0], ddy = v1[1] - v0[1];
        c = await copies();
        const aNow = await page.evaluate(() => window.__desc(window.__t.a));
        check(c.length === 1 && Math.abs(c[0].xy[0][0] - (120 + ddx)) < 1.5 && Math.abs(c[0].xy[2][1] - (190 + ddy)) < 1.5,
            `dragging moves the whole copy by (${ddx.toFixed(1)}, ${ddy.toFixed(1)}) (got ${c[0] && JSON.stringify(c[0].xy)})`);
        check(JSON.stringify(aNow.xy) === '[[120,120],[160,150],[200,190]]', 'and leaves the source where it was');

        // 3 — copy a grouped prediction.
        await reset();
        await modPress(page, plat.mod, 'camA', 360, 120);
        c = await copies();
        st = await page.evaluate(() => ({ b: window.__desc(window.__t.b), inGroup: window.__t.gB.getInstance('camA') === window.__t.b }));
        check(c.length === 1 && c[0].type === 'user' && c[0].track === 1,
            `a prediction's copy is a user pose on its track 1 (got ${c[0] && c[0].type}, ${c[0] && c[0].track})`);
        check(c.length === 1 && c[0].xy[2] !== null && JSON.stringify(c[0].hidden) === '[2]',
            `its missing node is placed and hidden (got ${c[0] && JSON.stringify(c[0])})`);
        check(st.inGroup && st.b.type === 'predicted' && st.b.xy[2] === null,
            `the prediction stays a grouped prediction (got ${JSON.stringify(st)})`);

        // 4 — the other modifier.
        await reset();
        await modPress(page, plat.other, 'camA', 160, 150);
        c = await copies();
        const midHidden = await page.evaluate(() => !!(window.__t.a.nulledNodes && window.__t.a.nulledNodes.has(1)));
        check(c.length === 0, `${plat.other}+click copies nothing (got ${c.length})`);
        if (plat.name === 'Mac') {
            check(midHidden, 'Ctrl+click on a Mac still hides the node (its right-click)');
        } else {
            check(!midHidden, 'the Windows key + click hides nothing');
            const [rx, ry] = await toClient(page, 'camA', 160, 150);
            await page.mouse.click(rx, ry, { button: 'right' });
            await page.waitForTimeout(40);
        }
        const hiddenNow = await page.evaluate(() => !!(window.__t.a.nulledNodes && window.__t.a.nulledNodes.has(1)));
        check(hiddenNow, 'right-click hides a node');
        await page.evaluate(() => { window.__t.a.nulledNodes.delete(1); });
        if (plat.name !== 'Mac') {
            // Ctrl+click elsewhere no longer hides a node: it copied in 1–3.
            await reset();
            await modPress(page, 'Control', 'camA', 160, 150);
            const h = await page.evaluate(() => !!(window.__t.a.nulledNodes && window.__t.a.nulledNodes.has(1)));
            check(!h, 'Ctrl+click on Windows / Linux hides no node');
        }

        // 5 — empty spot.
        await reset();
        await modPress(page, plat.mod, 'camA', 300, 420);
        c = await copies();
        check(c.length === 0, `${plat.mod}+click on an empty spot copies nothing (got ${c.length})`);

        // 6 — Edit Group mode, Defining Plane Mode.
        await reset();
        await page.evaluate(() => window.__t.AS.interactionManager.setEditGroupMode(true, window.__t.gA));
        await modPress(page, plat.mod, 'camA', 480, 330);
        c = await copies();
        check(c.length === 0, `in Edit Group mode nothing is copied (got ${c.length})`);
        await page.evaluate(() => window.__t.AS.interactionManager.setEditGroupMode(false));
        await page.evaluate(async () => {
            const P = await import(new URL('ui/plane-definition.js', document.baseURI).href);
            if (!P.isPlaneModeActive()) P.togglePlaneMode();
        });
        await reset();
        await modPress(page, plat.mod, 'camA', 480, 330);
        c = await copies();
        check(c.length === 0, `in Defining Plane Mode nothing is copied (got ${c.length})`);
        await page.evaluate(async () => {
            const P = await import(new URL('ui/plane-definition.js', document.baseURI).href);
            if (P.isPlaneModeActive()) P.togglePlaneMode();
        });
    }

    console.log('B. the shortcut catalog');
    const cat = await page.evaluate(async () => {
        const S = await import(new URL('ui/settings.js', document.baseURI).href);
        const a = S.getActions().find(x => x.id === 'copyPose');
        window.__setPlatform('MacIntel');
        const mac = a ? S.formatBinding(a.binding) : null;
        window.__setPlatform('Win32');
        const win = a ? S.formatBinding(a.binding) : null;
        return { a, mac, win };
    });
    check(cat.a && cat.a.binding === 'Mod+Click' && !cat.a.editable && !cat.a.dispatched,
        `copyPose is listed as Mod+Click, a mouse gesture (got ${JSON.stringify(cat.a)})`);
    check(cat.mac === 'Cmd+Click' && cat.win === 'Ctrl+Click', `shown as Cmd+Click / Ctrl+Click (got ${cat.mac}, ${cat.win})`);
    check(errs.length === 0, `no page errors (got ${errs.length}${errs.length ? ': ' + errs[0] : ''})`);
    await page.close();

    // ------------------------------------------------------------------ C
    console.log('C. a lazy project: copy, save, reopen');
    const page2 = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errs2 = [];
    page2.on('pageerror', e => errs2.push('pageerror: ' + String(e).slice(0, 300)));
    await page2.goto(`http://localhost:${PORT}/index.html`);
    await page2.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });
    await installToClient(page2);
    const F = 7, NF = 20;
    const lz = await page2.evaluate(async ([F, NF]) => {
        const base = document.baseURI;
        const pd = await import(new URL('pose/pose-data.js', base).href);
        const fio = await import(new URL('import-export/file-io.js', base).href);
        const sl = await import(new URL('loading/session-loader.js', base).href);
        const AS = await import(new URL('ui/app-state.js', base).href);
        const sp = await import(new URL('ui/sessions-panes.js', base).href);
        const R = await import(new URL('ui/rendering.js', base).href);
        const tri = await import(new URL('pose/triangulation.js', base).href);
        const CAMS = ['camA', 'camB'];
        const camera = (n, i) => new pd.Camera(n, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0.2 * i, 0], [i * 20, 0, 0], [640, 480]);
        const s = new pd.Session(CAMS.map(camera), new pd.Skeleton('sk', ['head', 'mid', 'tail'], [[0, 1], [1, 2]]), ['track_0'], 'S');
        const id = s.addIdentity('animal_0');
        for (let f = 0; f < NF; f++) {
            const fg = new pd.FrameGroup(f);
            const g = new pd.InstanceGroup(f + 1, id.id);
            CAMS.forEach((cam, c) => {
                const inst = new pd.Instance([[200 + f, 200], [240 + f, 230], [280 + f, 260]], 0, 'predicted', 0.9);
                fg.addInstance(cam, inst);
                g.addInstance(cam, inst);
            });
            s.addFrameGroup(fg);
            s.instanceGroups.set(f, [g]);
        }
        const views = CAMS.map(n => ({ name: n, videoWidth: 640, videoHeight: 480, frameCount: NF }));
        const videoFiles = CAMS.map(n => ({ name: n, assignedCamera: n, videoPath: n + '.mp4' }));
        const bytes = await window.SleapIO.saveSlpToBytes(fio.buildSlpLabelsAllViews(s, views, videoFiles));
        window.__bytes = bytes;
        const skip = setInterval(() => {
            const b = [...document.querySelectorAll('button')].find(x => /Skip|Later/i.test(x.textContent || '') && x.offsetParent !== null);
            if (b) b.click();
        }, 200);
        await sl.handleLoadProjectSlpLazy(new File([bytes], 'project.slp'));
        clearInterval(skip);
        const session = AS.state.session;
        if (!session || !session.lazyLoader) return { lazy: false };
        AS.state.views = CAMS.map(n => ({ name: n, videoWidth: 640, videoHeight: 480, canvas: null }));
        AS.state.videoFiles = CAMS.map(n => ({ name: n, assignedCamera: n }));
        AS.state.totalFrames = NF;
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();
        await tri.ensureLazyFrameData(F);
        AS.state.currentFrame = F;
        window.__t = { AS, R, tri, sl };
        return { lazy: true, resident: session.frameGroups.size };
    }, [F, NF]);
    check(lz.lazy, `the project opened lazily (${JSON.stringify(lz)})`);
    if (lz.lazy) {
        await page2.waitForFunction(() => window.__lucid.state.views.every(v => !!v.overlayCanvas), null, { timeout: 30000 });
        await page2.evaluate(F => window.__t.R.drawAllOverlays(F), F);
        await page2.waitForTimeout(150);
        await page2.evaluate(() => window.__setPlatform('Linux x86_64'));
        await page2.evaluate(async () => (await import(new URL('import-export/save-load.js', document.baseURI).href)).clearDirty());
        await modPress(page2, 'Control', 'camA', 200 + F, 200);
        const st = await page2.evaluate(async (F) => {
            const lr = await import(new URL('pose/lazy-residency.js', document.baseURI).href);
            const s = window.__lucid.state.session;
            const fg = s.getFrameGroup(F);
            const ul = (fg && fg.unlinkedInstances.get('camA')) || [];
            const g = (s.instanceGroups.get(F) || [])[0];
            const src = g && g.getInstance('camA');
            const blocker = fg ? lr.frameEvictionBlocker(s, F, fg) : 'no frame';
            // Evict every frame that can be rebuilt from the store (no window
            // protected): the copy's frame must stay, the others go.
            const pass = lr.evictLazyFrameGroups(s, { anchors: [], ahead: 0, behind: 0 });
            const after = s.getFrameGroup(F);
            return {
                copies: ul.map(u => ({ type: u.instance.type, track: u.instance.trackIdx, x: u.instance.getX(0), y: u.instance.getY(2) })),
                srcType: src && src.type,
                blocker,
                evicted: pass ? pass.evicted : -1,
                kept: !!after && ((after.unlinkedInstances.get('camA') || []).length === 1),
                resident: s.frameGroups.size,
                dirty: window.__lucid.state.isDirty,
            };
        }, F);
        check(st.copies.length === 1 && st.copies[0].type === 'user' && st.copies[0].track === 0 &&
            st.copies[0].x === 200 + F && st.copies[0].y === 260,
            `Ctrl+click copies the lazy prediction (got ${JSON.stringify(st.copies)})`);
        check(st.srcType === 'predicted', `the prediction stays one (got ${st.srcType})`);
        check(st.blocker !== null, `the copy's frame cannot be evicted (blocker: ${st.blocker})`);
        check(st.evicted > 0 && st.kept && st.resident === 1,
            `an eviction pass drops the other frames and keeps the copy's (evicted ${st.evicted}, resident ${st.resident}, kept ${st.kept})`);
        check(st.dirty, 'the project is dirty');

        // File ▸ Save (a download, no file handle), then read it back.
        const saved = await page2.evaluate(async (F) => {
            const SL = await import(new URL('import-export/save-load.js', document.baseURI).href);
            const fio = await import(new URL('import-export/file-io.js', document.baseURI).href);
            const orig = URL.createObjectURL;
            let blob = null;
            URL.createObjectURL = b => { blob = b; return orig.call(URL, b); };
            try { await SL.saveProjectSlp(); } finally { URL.createObjectURL = orig; }
            if (!blob) return { wrote: false };
            window.__saved = new Uint8Array(await blob.arrayBuffer());
            const slp = await fio.parseSlpViaSleapIO(new File([window.__saved], 'saved.slp'), () => {});
            const at = [];
            for (const f of slp.frames) {
                if (f.frameIdx !== F) continue;
                for (const d of f.instances) {
                    at.push([slp.videos[f.videoIdx].filename, d.type === 'predicted' ? 'P' : 'U',
                        d.trackIdx >= 0 ? slp.tracks[d.trackIdx] : '', d.points.map(p => p ? p.join(',') : '-').join(';')].join('|'));
                }
            }
            return { wrote: true, at: at.sort(), frames: new Set(slp.frames.map(f => f.frameIdx)).size };
        }, F);
        check(saved.wrote, 'File ▸ Save wrote the project');
        const userTail = `|U|track_0|${200 + F},200;${240 + F},230;${280 + F},260`;
        check(saved.at && saved.at.filter(l => /camA/.test(l.split('|')[0]) && l.endsWith(userTail)).length === 1,
            `the save holds the copy as a user pose on track_0 (frame ${F}: ${JSON.stringify(saved.at)})`);
        const preds = cam => saved.at.filter(l => { const p = l.split('|'); return p[0].includes(cam) && p[1] === 'P' && p[2] === 'track_0'; }).length;
        check(saved.at && preds('camA') === 1 && preds('camB') === 1,
            'and keeps the predictions beside it');
        check(saved.frames === NF, `every frame is kept (got ${saved.frames})`);

        const re = await page2.evaluate(async (F) => {
            const skip = setInterval(() => {
                const b = [...document.querySelectorAll('button')].find(x => /Skip|Later|Discard|Don.t save/i.test(x.textContent || '') && x.offsetParent !== null);
                if (b) b.click();
            }, 200);
            const SL = await import(new URL('import-export/save-load.js', document.baseURI).href);
            SL.clearDirty();
            await window.__t.sl.handleLoadProjectSlpLazy(new File([window.__saved], 'saved.slp'));
            clearInterval(skip);
            const s = window.__lucid.state.session;
            await window.__t.tri.ensureLazyFrameData(F);
            const fg = s.getFrameGroup(F);
            const ul = (fg && fg.unlinkedInstances.get('camA')) || [];
            const g = (s.instanceGroups.get(F) || [])[0];
            return {
                lazy: !!s.lazyLoader,
                copies: ul.map(u => ({ type: u.instance.type, x: u.instance.getX(0), y: u.instance.getY(2) })),
                group: g ? [...g.instances.keys()].sort().join(',') + ':' + g.getInstance('camA').type : null,
            };
        }, F);
        check(re.lazy, 'the saved file reopens lazily');
        check(re.copies.length === 1 && re.copies[0].type === 'user' && re.copies[0].x === 200 + F && re.copies[0].y === 260,
            `reopened: the copy is an ungrouped user pose on the same spot (got ${JSON.stringify(re.copies)})`);
        check(re.group === 'camA,camB:predicted', `reopened: the prediction's group is whole (got ${re.group})`);
    }
    check(errs2.length === 0, `no page errors (got ${errs2.length}${errs2.length ? ': ' + errs2[0] : ''})`);
} catch (e) {
    console.error(e);
    fails++;
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
}

console.log(fails ? `\nFAIL (${fails})` : '\nPASS');
process.exit(fails ? 1 : 0);
