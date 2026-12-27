/**
 * node-name-states.mjs — a user pose's node names say which nodes the user has
 * touched, as in SLEAP 1.6.5: red until touched, green once touched, grey when
 * hidden. The flag is SLEAP's per-point `complete`, kept in the `.slp`.
 *
 * SLEAP 1.6.5 (`sleap/gui/widgets/video.py`, `QtNodeLabel.adjustStyle`) paints
 * a hidden node's name grey, a `complete` one green, any other red; a
 * prediction copied into a user pose starts with no node complete, and a
 * click, drag or visibility toggle on a node makes it complete. LUC3D painted
 * every name white and wrote every placed point `complete = 1`, so a file's
 * flags were lost on save.
 *
 *   1. LUC3D's writer: a node not yet touched is written `complete = 0`; the
 *      rest, and every prediction's node, `complete = 1` as before.
 *   2. Reopened eagerly (File ▸ Load SLP): each pose has the same untouched
 *      nodes, and File ▸ Save writes the same flags.
 *   3. Reopened lazily: the same, through the store rows and the save's overlay.
 *   4. With the mouse on a grouped prediction: pressing it makes it the user's
 *      with every node untouched; the dragged node is touched. On the canvas
 *      the dragged node's name is green and the other's red; hiding a node
 *      (right-click on its name) makes its name grey and touches it, and
 *      showing it again leaves it green. Then, on the pose
 *      now the user's with every node untouched again, a node drag touches
 *      that node too.
 * Fails on main: 1–3 read every placed node complete, 4 finds white names.
 *
 * Run: node tests/e2e/node-name-states.mjs   (serves the app itself via tests/e2e/lib/harness.mjs)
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

async function boot(browser) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page.goto(BASE);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });
    await page.evaluate(() => {
        const h5url = () => new URL('lib/h5wasm/h5wasm.iife.js', document.baseURI).href;
        // One frame, two cameras. Nose x names each pose: a group over side
        // (100) and back (101), an ungrouped user pose on back (150) and an
        // ungrouped prediction on side (160).
        window.__build = async () => {
            const pd = await import('/pose/pose-data.js');
            const fio = await import('/import-export/file-io.js');
            const { Skeleton, Camera, Instance, FrameGroup, InstanceGroup, Session, UnlinkedInstance } = pd;
            const cams = ['side', 'back'];
            const mtx = [[1000, 0, 255.5], [0, 1000, 255.5], [0, 0, 1]];
            const cameras = cams.map((n, i) => new Camera(n, mtx, [0, 0, 0, 0, 0], [0, 0.1 * i, 0], [10 * i, 0, 0], [512, 512]));
            const session = new Session(cameras, new Skeleton('sk', ['nose', 'neck', 'tail'], [[0, 1], [1, 2]]), ['track_0'], 'S');
            const fg = new FrameGroup(0);
            session.addFrameGroup(fg);
            const group = new InstanceGroup(1, -1);
            cams.forEach((cn, i) => {
                const inst = new Instance([[100 + i, 200], [200 + i, 250], [300 + i, 300]], 0, 'user', 1);
                if (cn === 'side') { inst.markAllUntouched(); inst.setUntouched(1, false); }
                fg.addInstance(cn, inst);
                group.addInstance(cn, inst);
            });
            group.points3d = [[1, 2, 3], [4, 5, 6], [7, 8, 9]];
            session.instanceGroups.set(0, [group]);
            const ul = new Instance([[150, 100], [180, 120], [210, 140]], null, 'user', 1);
            ul.setUntouchedNodes([1]);
            fg.addUnlinkedInstance('back', new UnlinkedInstance(ul, 'back'));
            const pr = new Instance([[160, 100], [190, 120], [220, 140]], null, 'predicted', 0.9);
            fg.addUnlinkedInstance('side', new UnlinkedInstance(pr, 'side'));
            const views = cams.map(n => ({ name: n, videoWidth: 512, videoHeight: 512, frameCount: 10 }));
            const vf = cams.map(n => ({ name: n, assignedCamera: n, videoPath: n + '.mp4' }));
            return await window.SleapIO.saveSlpToBytes(fio.buildSlpLabelsAllViews(session, views, vf));
        };
        // The file's `complete` flags, per pose (by nose x).
        window.__flags = async (bytes) => {
            const labels = await window.SleapIO.readSlpStreaming(new File([bytes], 'r.slp'),
                { lazy: false, openVideos: false, h5wasmUrl: h5url() });
            const out = {};
            for (const lf of labels.labeledFrames) for (const inst of lf.instances) {
                out[Math.round(inst.points[0].xy[0])] = inst.points.map(p => !!p.complete);
            }
            return out;
        };
        // Each loaded pose's untouched nodes, by nose x.
        window.__states = () => {
            const s = window.__lucid.state.session;
            const out = {};
            const add = (inst) => { if (inst && inst.hasPoint(0)) out[Math.round(inst.getX(0))] = inst.untouchedNodes() || []; };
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
        /** File ▸ Save's bytes, through `quickSave` and a stand-in for the picked file. */
        window.__saveBytes = async () => {
            const { state } = window.__lucid;
            const chunks = [];
            state.slpFileHandle = {
                createWritable: async () => ({
                    write: async (c) => { chunks.push(new Uint8Array(c.buffer ? c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) : c)); },
                    close: async () => {},
                    abort: async () => {},
                }),
            };
            await (await import('/import-export/save-load.js')).quickSave();
            state.slpFileHandle = null;
            const status = document.getElementById('statusText').textContent;
            if (!/^Saved/.test(status)) throw new Error('save: ' + status);
            const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
            let o = 0;
            for (const c of chunks) { out.set(c, o); o += c.length; }
            return out;
        };
    });
    return page;
}

// What every check of the file expects: side's grouped pose (100) untouched
// at nodes 0 and 2, back's (101) none, the ungrouped user pose (150) at node 1,
// the prediction (160) every placed node complete, as before.
const WANT_FLAGS = { 100: [false, true, false], 101: [true, true, true], 150: [true, false, true], 160: [true, true, true] };
const WANT_STATES = { 100: [0, 2], 101: [], 150: [1] };
const flagsOk = (got) => [100, 101, 150, 160].every(x => J(got[x]) === J(WANT_FLAGS[x]));
const statesOk = (got) => [100, 101, 150].every(x => J(got[x]) === J(WANT_STATES[x]));

const browser = await launchBrowser();
try {
    // ---- 1. LUC3D's writer ----
    console.log('1. LUC3D writes a node not yet touched as complete = 0');
    const page = await boot(browser);
    const bytes = await page.evaluate(() => window.__build().then(b => Array.from(b)));
    const f1 = await page.evaluate(b => window.__flags(new Uint8Array(b)), bytes);
    check(flagsOk(f1), `the file's complete flags (${J(f1)})`);
    await page.close();

    // ---- 2 & 3. reopen, then save again ----
    for (const [n, how] of [[2, 'eager'], [3, 'lazy']]) {
        console.log(`${n}. ${how} reopen, then File ▸ Save`);
        const p = await boot(browser);
        const r = await p.evaluate(([b, h]) => window.__load(new Uint8Array(b), h), [bytes, how]);
        check(r.lazy === (how === 'lazy'), `opened ${how}`);
        const st = await p.evaluate(() => window.__states());
        check(statesOk(st), `each pose's untouched nodes (${J(st)})`);
        const saved = await p.evaluate(() => window.__saveBytes().then(b => Array.from(b)));
        const f = await p.evaluate(b => window.__flags(new Uint8Array(b)), saved);
        check(flagsOk(f), `the saved file keeps the flags (${J(f)})`);
        await p.close();
    }

    // ---- 4. the mouse, and the colours on the canvas ----
    console.log('4. editing a grouped prediction with the mouse');
    const pg = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    pg.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await pg.goto(BASE);
    await pg.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });
    await pg.evaluate(async () => {
        const base = document.baseURI;
        const pd = await import(new URL('pose/pose-data.js', base).href);
        const AS = await import(new URL('ui/app-state.js', base).href);
        const sp = await import(new URL('ui/sessions-panes.js', base).href);
        const R = await import(new URL('ui/rendering.js', base).href);
        const { Camera, Session, Skeleton, FrameGroup, Instance, InstanceGroup } = pd;
        const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
        const cams = [new Camera('camA', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
        const session = new Session(cams,
            new Skeleton('sk', ['nose_tip_long', 'tail_base_long'], [[0, 1]]), ['track_0'], 'S1');
        const fg = new FrameGroup(0);
        session.addFrameGroup(fg);
        const pred = new Instance([[200, 200], [360, 300]], 0, 'predicted', 0.9);
        fg.addInstance('camA', pred);
        const group = new InstanceGroup(1, 0);
        group.addInstance('camA', pred);
        session.instanceGroups.set(0, [group]);
        AS.state.sessions = [session];
        AS.state.activeSessionIdx = 0;
        AS.state.session = session;
        AS.state.totalFrames = 1;
        AS.state.currentFrame = 0;
        AS.state.views = cams.map(c => ({ name: c.name, videoWidth: 640, videoHeight: 480, canvas: null }));
        AS.state.videoFiles = cams.map(c => ({ name: c.name, assignedCamera: c.name }));
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();
        window.__videoToClient = (vx, vy) => {
            const v = AS.state.views[0];
            const r = v.overlayCanvas.getBoundingClientRect();
            const k = r.width / v.videoWidth;
            return [r.left + vx * k, r.top + vy * k];
        };
        // Where node `k`'s name was last drawn, in video px, and the colours
        // of the canvas pixels there: how many are SLEAP's red, green or grey.
        window.__name = (k) => {
            const v = AS.state.views[0];
            const rec = v.nodeLabelHits;
            const e = rec && rec.entries.find(x => x.instance === pred && x.nodeIdx === k);
            if (!e) return null;
            const c = e.corners;
            const xs = [c[0], c[2], c[4], c[6]].map(d => pred.getX(k) + d);
            const ys = [c[1], c[3], c[5], c[7]].map(d => pred.getY(k) + d);
            const cv = v.overlayCanvas;
            const sx = cv.width / v.videoWidth, sy = cv.height / v.videoHeight;
            const x0 = Math.floor(Math.min(...xs) * sx), x1 = Math.ceil(Math.max(...xs) * sx);
            const y0 = Math.floor(Math.min(...ys) * sy), y1 = Math.ceil(Math.max(...ys) * sy);
            const px = cv.getContext('2d').getImageData(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)).data;
            let red = 0, green = 0, grey = 0, white = 0;
            for (let i = 0; i < px.length; i += 4) {
                const r = px[i], g = px[i + 1], b = px[i + 2], a = px[i + 3];
                if (a < 40) continue;
                const R = r, G = g, B = b;
                if (R > 180 && G < 90 && B < 80) red++;
                else if (G > 150 && R < 130 && B > 110 && B < 200) green++;
                else if (R > 230 && G > 230 && B > 230) white++;
                else if (Math.abs(R - G) < 12 && Math.abs(G - B) < 12 && R > 70 && R < 190) grey++;
            }
            return { centre: [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2], red, green, grey, white };
        };
        window.__t = { pred, AS, R };
    });
    await pg.waitForFunction(() => window.__lucid.state.views.every(v => !!v.overlayCanvas), null, { timeout: 30000 });
    await pg.evaluate(() => window.__t.R.drawAllOverlays(0));
    await pg.waitForTimeout(200);

    const before = await pg.evaluate(() => window.__name(0));
    check(before === null, 'a prediction shows no node names (as in SLEAP 1.6.5)');

    // Drag node 0 from its disc by 30 px.
    const [nx, ny] = await pg.evaluate(() => window.__videoToClient(200, 200));
    await pg.mouse.move(nx, ny);
    await pg.mouse.down();
    for (let s = 1; s <= 5; s++) await pg.mouse.move(nx + 6 * s, ny + 4 * s);
    await pg.mouse.up();
    await pg.evaluate(() => window.__t.R.drawAllOverlays(0));
    await pg.waitForTimeout(100);
    const st4 = await pg.evaluate(() => ({ type: window.__t.pred.type, untouched: window.__t.pred.untouchedNodes() }));
    check(st4.type === 'user', `the pressed prediction became the user's (${st4.type})`);
    check(J(st4.untouched) === '[1]', `the dragged node is touched, the other not (untouched: ${J(st4.untouched)})`);
    const n0 = await pg.evaluate(() => window.__name(0));
    const n1 = await pg.evaluate(() => window.__name(1));
    // A name's box can take in a pixel or two of its pose's own line, so the
    // name's colour must outnumber each other state colour 20 to 1.
    const mostly = (c, k) => c && c[k] > 10 && ['red', 'green', 'grey', 'white'].every(o => o === k || c[o] * 20 < c[k]);
    check(mostly(n0, 'green'), `the dragged node's name is green (${J(n0)})`);
    check(mostly(n1, 'red'), `the untouched node's name is red (${J(n1)})`);

    // Right-click node 1's name: hidden (grey) and touched; again: shown, green.
    const rightClickName = async () => {
        const c = (await pg.evaluate(() => window.__name(1))).centre;
        const [x, y] = await pg.evaluate(([a, b]) => window.__videoToClient(a, b), c);
        await pg.mouse.click(x, y, { button: 'right' });
        await pg.evaluate(() => window.__t.R.drawAllOverlays(0));
        await pg.waitForTimeout(100);
    };
    await rightClickName();
    const hid = await pg.evaluate(() => ({ nulled: !!(window.__t.pred.nulledNodes && window.__t.pred.nulledNodes.has(1)),
        untouched: window.__t.pred.untouchedNodes() }));
    const nh = await pg.evaluate(() => window.__name(1));
    check(hid.nulled && hid.untouched === null, `hiding node 1 touches it (${J(hid)})`);
    check(mostly(nh, 'grey'), `the hidden node's name is grey (${J(nh)})`);
    await rightClickName();
    const ns = await pg.evaluate(() => window.__name(1));
    check(mostly(ns, 'green'), `shown again, its name is green (${J(ns)})`);

    // A pose that is the user's already (as one opened from a file with no
    // node complete): dragging a node touches it too.
    await pg.evaluate(() => { window.__t.pred.markAllUntouched(); window.__t.R.drawAllOverlays(0); });
    const [ux, uy] = await pg.evaluate(() => window.__videoToClient(window.__t.pred.getX(0), window.__t.pred.getY(0)));
    await pg.mouse.move(ux, uy);
    await pg.mouse.down();
    for (let s = 1; s <= 5; s++) await pg.mouse.move(ux - 6 * s, uy - 4 * s);
    await pg.mouse.up();
    await pg.evaluate(() => window.__t.R.drawAllOverlays(0));
    await pg.waitForTimeout(100);
    const st5 = await pg.evaluate(() => ({ type: window.__t.pred.type, untouched: window.__t.pred.untouchedNodes() }));
    check(st5.type === 'user' && J(st5.untouched) === '[1]',
        `dragging a node of a user pose touches it (untouched: ${J(st5.untouched)})`);
    check(mostly(await pg.evaluate(() => window.__name(0)), 'green'), "that node's name is green");
    await pg.close();
} catch (e) {
    console.log('  ✗ threw:', e && e.stack || e);
    fails++;
} finally {
    await browser.close();
    server.kill();
}

console.log(fails ? `\nFAIL — ${fails} check(s) failed` : '\nPASS');
process.exit(fails ? 1 : 0);
