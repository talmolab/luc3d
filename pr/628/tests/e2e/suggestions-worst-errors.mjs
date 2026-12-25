/**
 * suggestions-worst-errors.mjs — the Suggestions panel's Reprojection error method
 * (`pose/worst-errors.js`, `ui/suggestions-panel.js`) in the real app.
 *
 * Fixture: four cameras, two tracked animals, 400 frames at 100 fps, 2D within ±1.5 px of
 * a known 3D, triangulated by the app. Three 2D nodes are then in the wrong place, in
 * three cameras: TailTip by 160 px, Nose by 120, Ear by 80. Two suggestions are the
 * user's own, one of them on the very view and frame of the Nose.
 *
 *  1. The method's controls; Generate without 3D says so and leaves the list alone.
 *  2. Generate puts its card up before it works, and Esc cancels it.
 * Then on the saved project, opened eagerly and again lazily:
 *  3. Generate lists the three places, worst first, over the cameras, each with its
 *     animal, node and px; the user's suggestions stay, also when one is on the same frame.
 *  4. "." walks them in that order, focusing each one's camera, then goes on to the rest.
 *  5. Leave out the tail: Generate again replaces the method's rows and no others.
 *  6. Save and reopen: the same rows, still the method's, reading the same px; the file
 *     has an integer group for them, which Python sleap-io keeps through its own save.
 *  7. The Nose dragged to where it belongs: its Off by drops at once and says the 3D is
 *     from before the edit; "t" solves the frame and it reads as low as any. Generate again
 *     no longer lists it. The Ear, on a frame nobody opened, still is.
 *
 * Run: node tests/e2e/suggestions-worst-errors.mjs   (SHOT=<file.png> keeps a picture)
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const server = await startServer(repoRoot);
let fails = 0;
const check = (c, m, extra) => {
    console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : ' — ' + JSON.stringify(extra).slice(0, 600)));
    if (!c) fails++;
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('console', m => {
        const t = m.text();
        if (m.type() !== 'error' || /Failed to load resource|net::ERR|404/.test(t)) return;
        console.log('  [console.error]', t.slice(0, 300));
        fails++;
    });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });

    await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js');
        const TC = await import('/pose/triangulation-core.js');
        const AS = await import('/ui/app-state.js');
        const SP = await import('/ui/sessions-panes.js');
        const P = await import('/ui/suggestions-panel.js');
        const PR = await import('/ui/panel-rail.js');
        const SG = await import('/pose/suggestions.js');
        const { mulberry32 } = SG;
        const CAMS = ['c0', 'c1', 'c2', 'c3'], NODES = ['Nose', 'Ear', 'Trunk', 'TTI', 'Tail_0', 'TailTip'], FRAMES = 400;
        const camera = (name, i) => {
            const a = i * 1.4 + 0.2, d = [-Math.cos(a), -Math.sin(a), -0.6], n = Math.hypot(...d), z = d.map(v => v / n);
            const h = Math.hypot(z[0], z[1]), x = [-z[1] / h, z[0] / h, 0];
            const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
            const t = [x, y, z].map(r => 600 * (r[0] * z[0] + r[1] * z[1] + r[2] * z[2]));
            // As a rotation vector, which Python sleap-io wants: axis from the matrix's skew part.
            const c = Math.acos((x[0] + y[1] + z[2] - 1) / 2), q = c / (2 * Math.sin(c));
            const rvec = [(z[1] - y[2]) * q, (x[2] - z[0]) * q, (y[0] - x[1]) * q];
            return new pd.Camera(name, [[900, 0, 640], [0, 910, 512], [0, 0, 1]], [-0.19, 0.02, 0.001, -0.002, 0.01], rvec, t, [1280, 1024]);
        };
        const cams = CAMS.map(camera);
        const T = window.__we = {
            NODES,
            /** Where animal `a`'s node `k` belongs in camera `cam` on frame `f`. */
            truth(f, a, k, cam) {
                const X = [(a ? 70 : -70) + 14 * k, 30 * Math.sin(f / 40 + a), 5 + k];
                return TC.reprojectPointCamera(X, cams[CAMS.indexOf(cam)]);
            },
            build() {
                const rng = mulberry32(5);
                const s = new pd.Session(cams, new pd.Skeleton('sk', NODES.slice(), NODES.slice(1).map((_, i) => [i, i + 1])), ['t0', 't1'], 'S');
                const ids = [s.addIdentity('mouse_a'), s.addIdentity('mouse_b')];
                const wrong = { '240|0|5|c0': 160, '120|0|0|c1': 120, '300|1|1|c3': 80 };
                for (let f = 0; f < FRAMES; f++) {
                    const fg = new pd.FrameGroup(f);
                    s.addFrameGroup(fg);
                    s.instanceGroups.set(f, [0, 1].map(a => {
                        const g = new pd.InstanceGroup(f * 2 + a, ids[a].id);
                        CAMS.forEach(cam => {
                            const inst = new pd.Instance(NODES.map((_, k) => {
                                const p = T.truth(f, a, k, cam);
                                return [p[0] + 3 * (rng() - 0.5), p[1] + 3 * (rng() - 0.5) + (wrong[[f, a, k, cam].join('|')] || 0)];
                            }), a, 'predicted', 0.9);
                            g.addInstance(cam, inst);
                            fg.addInstance(cam, inst);
                        });
                        return g;
                    }));
                }
                s.suggestions = [{ camera: 'c0', frameIdx: 10, group: 0 }, { camera: 'c1', frameIdx: 120, group: 0 }];
                AS.state.sessions = [s]; AS.state.session = s; AS.state.activeSessionIdx = 0;
                T.show();
            },
            /** Panes for the session's cameras, without videos. */
            show() {
                AS.state.views = CAMS.map(n => ({ name: n, videoWidth: 1280, videoHeight: 1024, canvas: null }));
                AS.state.videoFiles = CAMS.map(n => ({ name: n + '.mp4', assignedCamera: n, videoPath: n + '.mp4' }));
                AS.state.totalFrames = FRAMES; AS.state.currentFrame = 0; AS.state.fps = 100;
                SP.populateViewStrip();
                AS.paneManager.addAllViewsAsGrid();
                PR.showPanelTab('tabSuggestions');
                AS.interactionManager.lastInteractedView = 'c2';
                P.refreshSuggestionsPanel({ force: true });
            },
            panel() {
                P.refreshSuggestionsPanel({ force: true });
                const shown = id => { const e = document.getElementById(id); return !!e && !!e.offsetParent; };
                return {
                    errors: [...document.querySelectorAll('#suggErrTable tr.sugg-item')].map(tr => ({
                        camera: tr.dataset.camera, frame: Number(tr.dataset.frame),
                        name: tr.querySelector('.sugg-off-name').textContent,
                        px: parseFloat((tr.querySelector('.sugg-off-px') || {}).textContent),
                        stale: !!tr.querySelector('.sugg-off-stale'),
                        selected: tr.classList.contains('selected'), dot: !!tr.querySelector('.sugg-dot'),
                    })),
                    mine: AS.state.session.suggestions.filter(s => !SG.isErrorRow(s)).map(s => [s.camera, s.frameIdx]),
                    groups: AS.state.session.suggestions.filter(SG.isErrorRow).map(s => SG.parseErrorRow(s.group)),
                    frame: AS.state.currentFrame, view: AS.interactionManager.lastInteractedView,
                    status: (document.getElementById('statusText') || {}).textContent,
                    card: !document.getElementById('loadingOverlay').classList.contains('hidden'),
                    controls: ['suggErrPlaces', 'suggErrCutoff', 'suggErrNoTail', 'suggMethodInfo', 'suggPerVideo', 'suggModeAdd', 'suggTargetAll'].filter(shown),
                    cutoffHint: document.getElementById('suggErrCutoff').placeholder,
                    lazy: !!AS.state.session.lazyLoader, resident: AS.state.session.frameGroups.size,
                };
            },
            async save() {
                const SL = await import('/import-export/save-load.js');
                delete window.showSaveFilePicker;
                const blobs = [], real = URL.createObjectURL;
                URL.createObjectURL = b => { blobs.push(b); return real.call(URL, b); };
                try { await SL.saveProjectSlp(); } finally { URL.createObjectURL = real; }
                T.bytes = new Uint8Array(await blobs[blobs.length - 1].arrayBuffer());
            },
            /** A video-px point in a pane, in client px. */
            at(cam, p) {
                const v = AS.state.views.find(x => x.name === cam), r = v.overlayCanvas.getBoundingClientRect();
                return [r.left + p[0] * r.width / v.videoWidth, r.top + p[1] * r.height / v.videoHeight];
            },
        };
        T.build();
    });

    const panel = () => page.evaluate(() => window.__we.panel());
    const generate = async () => {
        await page.click('#suggGenerate');
        await page.waitForFunction(() => document.getElementById('loadingOverlay').classList.contains('hidden'), null, { timeout: 30000 });
        return panel();
    };
    const blur = () => page.evaluate(() => document.activeElement && document.activeElement.blur());
    const places = (p) => p.errors.map(e => [e.frame, e.camera, e.name]);
    const TAIL = [240, 'c0', 'mouse_a TailTip'], NOSE = [120, 'c1', 'mouse_a Nose'], EAR = [300, 'c3', 'mouse_b Ear'];
    const MINE = [['c0', 10], ['c1', 120]];

    console.log('\n-- 1. the controls, and no 3D --');
    await page.selectOption('#suggMethod', 'reprojection_error');
    let p = await panel();
    check(eq(p.controls, ['suggErrPlaces', 'suggErrCutoff', 'suggErrNoTail', 'suggMethodInfo']),
        'Places, Cut-off, Leave out the tail and an info tip; no Per video, Add / Replace or Target', p.controls);
    check(await page.inputValue('#suggErrPlaces') === '50' && await page.inputValue('#suggErrCutoff') === '' && p.cutoffHint === 'auto',
        '50 places, and a cut-off from the recording unless one is typed');
    p = await generate();
    check(/No 3D points/.test(p.status) && !p.errors.length && eq(p.mine, MINE), 'without 3D: says to triangulate, changes nothing', p);

    console.log('\n-- 2. the card, and Esc --');
    await page.evaluate(async () => { await (await import('/pose/triangulation.js')).triangulateAllFrames('dlt'); });
    const esc = await page.evaluate(async () => {
        document.getElementById('suggGenerate').click();
        const o = document.getElementById('loadingOverlay');
        const up = !o.classList.contains('hidden') && /Comparing 2D with 3D/.test(o.textContent);
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        for (let i = 0; i < 100 && !o.classList.contains('hidden'); i++) await new Promise(r => setTimeout(r, 20));
        return Object.assign({ up }, window.__we.panel());
    });
    check(esc.up, 'the progress card is up before the work starts');
    check(!esc.card && /cancelled/.test(esc.status) && !esc.errors.length && eq(esc.mine, MINE), 'Esc cancels, and the list is as it was', esc);

    await page.evaluate(() => window.__we.save());
    const load = async (kind) => {
        await page.evaluate((kind) => {
            window.__done = false;
            (async () => {
                const file = new File([window.__we.bytes], 'p.slp');
                if (kind === 'eager') await (await import('/import-export/slp-import.js')).handleLoadSlpFile(file);
                else await (await import('/loading/session-loader.js')).handleLoadProjectSlpLazy(file);
                window.__done = true;
            })().catch(e => { window.__done = String(e && e.stack || e); });
        }, kind);
        for (let i = 0; i < 300; i++) {
            const s = await page.evaluate(() => {
                const b = [...document.querySelectorAll('button')].find(x => /Skip|Later/i.test(x.textContent || '') && x.offsetParent);
                if (b) b.click();
                return { done: window.__done, prompt: !!document.getElementById('videoSelectOverlay') };
            });
            if (s.prompt) await page.keyboard.press('Escape');
            if (s.done) { if (s.done !== true) throw new Error(s.done); break; }
            await page.waitForTimeout(100);
        }
        await page.evaluate(() => window.__we.show());
    };
    await page.evaluate(() => { window.__we.first = window.__we.bytes; });

    for (const kind of ['eager', 'lazy']) {
        console.log(`\n-- 3. Generate (${kind}) --`);
        await page.evaluate(() => { window.__we.bytes = window.__we.first; });
        await load(kind);
        p = await panel();
        check(p.lazy === (kind === 'lazy') && eq(p.mine, MINE) && !p.errors.length, `opened ${kind === 'lazy' ? 'lazily' : 'eagerly'}, with the user's two suggestions`, p);
        const residentBefore = p.resident;
        p = await generate();
        check(eq(places(p), [TAIL, NOSE, EAR]), 'the three places, worst first, whatever the camera', p.errors);
        check(p.errors[0] && p.errors[0].px > p.errors[1].px && p.errors[1].px > p.errors[2].px && p.errors[2].px > 30 && p.errors[0].px < 160,
            'each with the px it is off', p.errors);
        check(eq(p.mine, MINE), 'the user\'s suggestions are still there, the one on the Nose\'s frame too', p.mine);
        check(/^3 places more than [\d.]+ px off \(4 x the median\)$/.test(p.status) && /^auto \d+$/.test(p.cutoffHint), 'the status line and the empty field say the cut-off', [p.status, p.cutoffHint]);
        check(p.resident === residentBefore, 'no frame was hydrated for it', [residentBefore, p.resident]);

        console.log(`\n-- 4. Next (${kind}) --`);
        await blur();
        const walk = [];
        for (let i = 0; i < 4; i++) {
            await page.keyboard.press('.');
            p = await panel();
            walk.push([p.frame, p.view]);
            if (i === 1) {
                check(/Place 2 of 3, frame 121 in c1: mouse_a Nose is \d+ px off its 3D/.test(p.status), 'the status line names what is off there', p.status);
                check(eq(p.errors.map(e => e.selected), [false, true, false]), 'and its row is selected', p.errors);
                if (process.env.SHOT && kind === 'lazy') await page.screenshot({ path: process.env.SHOT });
            }
        }
        check(eq(walk.slice(0, 3), [[240, 'c0'], [120, 'c1'], [300, 'c3']]), '"." goes worst first, from camera to camera', walk);
        check(MINE.some(m => m[0] === walk[3][1] && m[1] === walk[3][0]), 'then on to the user\'s own', walk);

        console.log(`\n-- 5. Leave out the tail (${kind}) --`);
        await page.check('#suggErrNoTail');
        p = await generate();
        check(eq(places(p), [NOSE, EAR]) && eq(p.mine, MINE), 'the method\'s rows are replaced, the user\'s are not', p);

        console.log(`\n-- 6. save and reopen (${kind}) --`);
        const before = p;
        await page.evaluate(() => window.__we.save());
        await page.uncheck('#suggErrNoTail');
        await load(kind);
        p = await panel();
        check(eq(p.errors, before.errors) && eq(p.mine, MINE) && p.groups.every(g => g.leaveOutTail), 'the same rows with the same px, and still without the tail', [p.errors, before.errors]);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luc3d-we-'));
        try {
            const b64 = await page.evaluate(() => { let s = ''; const b = window.__we.bytes; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768)); return btoa(s); });
            fs.writeFileSync(path.join(dir, 'a.slp'), Buffer.from(b64, 'base64'));
            let py = null;
            try {
                py = JSON.parse(execFileSync('uv', ['run', '-q', '--with', 'sleap-io', '--with', 'numpy', '--with', 'h5py', 'python', '-c', `
import json, sys, h5py, sleap_io as sio
d = sys.argv[1]
sio.load_slp(d + "/a.slp", open_videos=False).save(d + "/b.slp", embed=False)
print(json.dumps([[json.loads(x) for x in h5py.File(d + "/" + n, "r")["suggestions_json"][()]] for n in ("a.slp", "b.slp")]))`, dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
            } catch (e) { if (e.code !== 'ENOENT') throw e; console.log('  SKIP uv is not installed: Python did not read the save'); }
            if (py) {
                check(py[0].length === 4 && py[0].filter(r => Number.isInteger(r.group) && r.group > 7e6).length === 2, 'the file holds an integer group for the two', py[0]);
                check(eq(py[0].map(r => [r.video, r.frame_idx, r.group]), py[1].map(r => [r.video, r.frame_idx, r.group])), 'and Python sleap-io keeps it through its own save', py[1]);
            }
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }

        console.log(`\n-- 7. fix one (${kind}) --`);
        await blur();
        await page.keyboard.press('.');
        p = await panel();
        const nose = p.errors[0];
        check(p.frame === 120 && nose.px > 30 && !nose.dot, 'on the Nose\'s frame', p);
        const drag = await page.evaluate(() => {
            const T = window.__we, g = window.__lucid.state.session.instanceGroups.get(120).find(x => x.identityId === 0);
            const m = g.getInstance('c1');
            return { from: T.at('c1', m.getPoint(0)), to: T.at('c1', T.truth(120, 0, 0, 'c1')) };
        });
        await page.mouse.move(...drag.from);
        await page.mouse.down();
        for (let i = 1; i <= 8; i++) await page.mouse.move(drag.from[0] + (drag.to[0] - drag.from[0]) * i / 8, drag.from[1] + (drag.to[1] - drag.from[1]) * i / 8);
        await page.mouse.up();
        await page.waitForTimeout(300);
        p = await panel();
        check(p.errors.length === 2 && p.errors[0].px < nose.px && p.errors[0].stale && p.errors[0].dot,
            'dragged into place: its Off by drops, says the 3D is older, and it counts as labeled', [nose, p.errors]);
        await page.keyboard.press('t');
        await page.waitForTimeout(300);
        p = await panel();
        // A pane's screen pixel is about 3 video px, so a drag lands a few px off.
        check(p.errors[0].px < 6 && !p.errors[0].stale, '"t" solves the frame: a few px', p.errors);
        p = await generate();
        check(!p.errors.some(e => e.frame === 120) && p.errors.some(e => e.frame === 300) && eq(p.mine, MINE),
            'Generate again: its row is gone, the Ear\'s and the user\'s are not', p);
    }
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close();
    await server.close();
}
console.log(fails ? `\nFAIL (${fails})` : '\nPASS');
process.exit(fails ? 1 : 0);
