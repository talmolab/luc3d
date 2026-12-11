/**
 * plane-panel-follows-project.mjs — the Define Planes panel shows the project
 * that is open, also when it changes while the mode is on.
 *
 * A load, a session switch and New Project replace the plane model and the
 * session under the panel without the panel being asked to draw, so it showed
 * the previous project's Nodes, Planes and 3D Mesh Objects until the mode was
 * left and entered again (`refreshPlanePanelIfStale`, ui/plane-definition.js).
 *
 *  1. Open project 1 (two sessions; a plane "floor" placed on one camera of
 *     session A only, a mesh object "box"), enter Define Planes: the panel
 *     shows them.
 *  2. Switch to session B: the floor's Views column follows (1/2 → 0/2).
 *  3. Open project 2 (a plane "wall", no mesh object): the panel shows it.
 *  4. New Project: the panel is empty.
 *  5. Open project 1 again: back to the floor and the box.
 *
 * Run: node tests/e2e/plane-panel-follows-project.mjs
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
    page.on('dialog', d => d.accept());
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });

    // Two project files, written by the app's own writer.
    const files = await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js');
        const AS = await import('/ui/app-state.js');
        const P = await import('/ui/plane-definition.js');
        const PM = await import('/import-export/plane-metadata.js');
        const build = await import('/import-export/slp-labels-build.js');
        const { Skeleton, Camera, Instance, FrameGroup, Session } = pd;
        const viewsOf = (s) => s.cameras.map(c => ({ name: c.name, videoWidth: 256, videoHeight: 256, frameCount: 3 }));
        const filesOf = (s) => s.cameras.map(c => ({ name: c.name, assignedCamera: c.name, videoPath: s.name + '/' + c.name + '.mp4' }));
        function session(name, cams) {
            const mtx = [[1000, 0, 128], [0, 1000, 128], [0, 0, 1]];
            const s = new Session(cams.map((cn, ci) => new Camera(cn, mtx, [0, 0, 0, 0, 0], [0, 0.1 * ci, 0], [10 * ci, 0, 0], [256, 256])),
                new Skeleton('skeleton', ['n0', 'n1'], [[0, 1]]), ['t0'], name);
            for (let f = 0; f < 3; f++) {
                const fg = new FrameGroup(f); s.addFrameGroup(fg);
                for (const cn of cams) fg.addInstance(cn, new Instance([[50 + f, 60], [70, 80 + f]], 0, 'user', 1));
            }
            return s;
        }
        function activate(s) {
            AS.state.session = s;
            AS.state.views = viewsOf(s);
            P.planeModel();
        }
        async function write(sessions) {
            const labels = build.buildProjectSlpLabels(sessions, viewsOf, filesOf);
            const bytes = await window.SleapIO.saveSlpToBytes(labels);
            let str = ''; for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
            return btoa(str);
        }

        // Project 1: the floor, placed by hand on a_cam0 of session A only.
        PM.resetPlaneState();
        const a = session('sessA', ['a_cam0', 'a_cam1']);
        const b = session('sessB', ['b_cam0', 'b_cam1']);
        AS.state.sessions = [a, b];
        activate(a);
        const model = P.planeModel();
        const floor = P.createPlane('floor');
        const corners = ['c0', 'c1', 'c2'].map(n => model.createNodeInPlane(n, floor));
        P.placePlaneOnView(floor, 'a_cam0', 120, 120);
        const inst = model.getInstance('a_cam0');
        corners.forEach((n, k) => inst.setPoint(model.pool.indexOf(n.id), 100 + 10 * k, 200 + 5 * k));
        model.meshObjects.createObject('box').addPlane(floor.id);
        activate(b);
        const one = await write([a, b]);

        // Project 2: a wall, no mesh object.
        PM.resetPlaneState();
        const c = session('sessC', ['c_cam0', 'c_cam1']);
        AS.state.sessions = [c];
        activate(c);
        const wall = P.createPlane('wall');
        ['w0', 'w1', 'w2', 'w3'].forEach(n => P.planeModel().createNodeInPlane(n, wall));
        const two = await write([c]);

        const sl = await import('/import-export/save-load.js');
        sl.newProject(true);
        return { one, two };
    });

    /** File ▸ Open of a `.slp`, skipping the questions about videos. */
    const open = async (b64) => {
        await page.evaluate((data) => {
            const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
            window.__opened = false;
            (async () => {
                const slpimp = await import('/import-export/slp-import.js');
                await slpimp.handleLoadSlpFile(new File([bytes], 'project.slp'));
            })().then(() => { window.__opened = true; }, e => { window.__opened = 'ERR ' + ((e && e.stack) || e); });
        }, b64);
        let opened = false;
        for (let i = 0; i < 600 && opened === false; i++) {
            const st = await page.evaluate(() => {
                const btn = [...document.querySelectorAll('button')].find(x => x.offsetParent && /^(Skip|Later|Cancel|Not now|Continue)$/i.test((x.textContent || '').trim()));
                if (btn) { btn.click(); return { opened: false }; }
                return { opened: window.__opened, prompt: !!document.getElementById('videoSelectOverlay') };
            });
            if (st.prompt) await page.keyboard.press('Escape');
            opened = st.opened;
            if (opened === false) await page.waitForTimeout(100);
        }
        if (opened !== true) throw new Error('the open did not finish: ' + opened);
    };
    /** What the panel shows (its DOM, not the model). */
    const panel = () => page.evaluate(() => {
        const rows = (sel) => [...document.querySelectorAll(sel + ' tbody tr')].map(tr => tr.textContent.trim()).filter(Boolean);
        return {
            nodes: [...document.querySelectorAll('#planeNodesTable .plane-node-name')].map(i => i.value),
            planes: rows('#planeSkeletonsTable'),
            views: [...document.querySelectorAll('#planeSkeletonsTable tbody tr')].map(tr => { const m = tr.querySelectorAll('td.mono'); return m.length ? m[m.length - 1].textContent.trim() : null; }).filter(Boolean),
            meshes: rows('#meshObjectsTable'),
            session: window.__lucid.state.session ? window.__lucid.state.session.name : null,
            shown: document.getElementById('planePanel').style.display !== 'none',
        };
    });
    const has = (list, word) => list.some(t => t.includes(word));

    console.log('\n1. Project 1, then Define Planes');
    await open(files.one);
    await page.evaluate(async () => { (await import('/ui/plane-definition.js')).togglePlaneMode(); });
    let p = await panel();
    check(p.shown && p.session === 'sessA', `the panel is on, session A (${p.session})`);
    check(p.nodes.join() === 'c0,c1,c2' && has(p.planes, 'floor') && has(p.meshes, 'box'), `nodes, floor, box (${JSON.stringify(p)})`);
    check(p.views[0] === '1/2', `floor placed on 1 of A's 2 cameras (${p.views})`);

    console.log('\n2. Switch to session B');
    await page.evaluate(async () => { await (await import('/ui/sessions-panes.js')).switchSession(1); });
    p = await panel();
    check(p.session === 'sessB' && p.views[0] === '0/2', `the Views column follows the session (${p.session}: ${p.views})`);

    console.log('\n3. Open project 2 with the mode still on');
    await open(files.two);
    p = await panel();
    check(p.session === 'sessC', `project 2 is open (${p.session})`);
    check(p.nodes.join() === 'w0,w1,w2,w3', `Nodes show the wall's (${p.nodes})`);
    check(has(p.planes, 'wall') && !has(p.planes, 'floor'), `Planes show the wall only (${p.planes})`);
    check(!has(p.meshes, 'box'), `no mesh object left from project 1 (${p.meshes})`);

    console.log('\n4. New Project');
    await page.evaluate(async () => { (await import('/import-export/save-load.js')).newProject(true); });
    p = await panel();
    check(p.nodes.length === 0 && !has(p.planes, 'wall'), `the panel is empty (${JSON.stringify(p)})`);

    console.log('\n5. Project 1 again');
    await open(files.one);
    p = await panel();
    check(p.nodes.join() === 'c0,c1,c2' && has(p.planes, 'floor') && has(p.meshes, 'box') && p.views[0] === '1/2',
        `back to the floor and the box (${JSON.stringify(p)})`);
} catch (e) {
    console.log('  ✗ ran to its end: ' + String((e && e.stack) || e).slice(0, 600));
    fails++;
} finally {
    if (browser) await browser.close();
    await server.close();
}
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
