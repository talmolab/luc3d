/**
 * partly-calibrated-3d.mjs — in a session where only some cameras have a calibration, a group over
 * the others gets no 3D: not when it is made, not from any Triangulate run, not in the saved file.
 *
 * REGRESSION: every path that solves a group asked whether the SESSION has a calibration. With one
 * calibrated camera in it the answer is yes, and a group over two cameras that have none was solved.
 * Those two stand at the origin, so the solve put the animal near (0,0,0), and the next save wrote it.
 * They now ask about the group's own cameras (`hasOnlyUncalibratedViews`, pose/triangulate-all-core.js).
 *
 * The session: cam1 and cam2 have no calibration, cam3 and cam4 do. Each frame has one animal seen by
 * cam1 and cam2, and one seen by cam3 and cam4, which every run must solve as the app's own solve does.
 * The controls are the app's: Shift+G and clicks on the poses, the toolbar, the menus, File ▸ Save.
 *
 *  1. A group made by hand (Shift+G): no 3D over cam1 and cam2. Over cam1 and cam3 it has 3D: one
 *     all-zero camera is normal, a calibration's reference camera is that too.
 *  2. Triangulate ▸ This frame leaves the group out and says so.
 *  3. Every run over many frames: All frames (DLT, Refined, by identity), a range, Group by Track.
 *  4. 3D such a group has from a file stays through all of them.
 *  5. All frames on a project opened lazily.
 * Track All, and the same runs without a page (the command line): tests/test-track-triangulate-cores.mjs.
 *
 * Run: node tests/e2e/partly-calibrated-3d.mjs
 */
import { startServer, launchBrowser, repoRoot } from './lib/harness.mjs';
import { sessionPage, saveProject, saved3d, reopen } from './fixtures/session-project.js';

let fails = 0;
const same = (got, want, m) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    console.log((ok ? '  ✓ ' : '  ✗ ') + m + (ok ? '' : ' — got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want)));
    if (!ok) fails++;
};
const FILE3D = [1, 2, 43, 4, 5, 46, 7, 8, 49];

const server = await startServer(repoRoot);
let browser;
try {
    browser = await launchBrowser();
    const page = await sessionPage(browser, server.port);
    page.on('pageerror', e => { console.log('  [pageerror] ' + String(e).slice(0, 300)); fails++; });
    await page.evaluate(async () => {
        const [pd, tri, app, settings, rendering] = await Promise.all(['/pose/pose-data.js', '/pose/triangulation.js', '/ui/app-state.js', '/ui/settings.js',
            '/ui/rendering.js'].map(m => import(m)));
        const { state } = window.__lucid;
        const BODY = [[0, 0, 40], [0.9, 0.4, 41], [-0.8, 0.6, 40.5]];      // nose, back, tail
        const list = (p) => p ? Array.from(p, v => Number.isNaN(v) ? null : v) : null;
        const all = () => [...state.session.instanceGroups.values()].flat();
        window.__c = {
            /** One animal's poses on a frame, in these cameras, not grouped. Off by up to a pixel, as labels are; cam2 stands elsewhere than its camera says. */
            poses(frame, cams, track) {
                const s = state.session;
                if (!s.frameGroups.has(frame)) s.addFrameGroup(new pd.FrameGroup(frame));
                for (const name of cams) {
                    const there = tri.reprojectPointsCamera(Float64Array.from(BODY.flat()), s.cameras.find(c => c.name === name)), n = Number(name.slice(3));
                    const inst = new pd.Instance(there.map((p, k) => [p[0] + Math.sin(7 * n + 3 * k + frame) + (n === 2 ? 9 - 3 * k : 0),
                        p[1] + Math.cos(5 * n + 2 * k + frame) + (n === 2 ? 5 + 2 * k : 0)]), track, 'user', 1);
                    s.getFrameGroup(frame).addUnlinkedInstance(name, new pd.UnlinkedInstance(inst, name));
                }
                if (frame === state.currentFrame) rendering.drawAllOverlays(frame);
            },
            /** The same, grouped, with no 3D yet; `from3d`: with this 3D, as read from a file. `identity`: and an identity. */
            group(frame, cams, track, { from3d, identity } = {}) {
                this.poses(frame, cams, track);
                const s = state.session, fg = s.getFrameGroup(frame);
                while (identity && s.identities.length <= track) s.addIdentity('mouse_' + s.identities.length);
                const g = new pd.InstanceGroup(10 * frame + track + 1, identity ? s.identities[track].id : -1);
                for (const name of cams) {
                    const ul = fg.getUnlinkedInstances(name).find(u => u.instance.trackIdx === track);
                    fg.removeUnlinkedById(ul.id); fg.addInstance(name, ul.instance); g.addInstance(name, ul.instance);
                    if (identity) s.setFrameIdentity(frame, name, track, g.identityId);
                }
                if (from3d) { g.points3d = pd.pooledPoints3d(Float64Array.from(from3d)); pd.markPoints3dFromFile(g.points3d); }
                s.instanceGroups.set(frame, (s.instanceGroups.get(frame) || []).concat(g));
            },
            /** Where the nose of the one ungrouped pose of `cam` is on the page. */
            nose(cam) {
                const v = state.views.find(v => v.name === cam), r = v.canvas.getBoundingClientRect();
                const inst = state.session.getFrameGroup(state.currentFrame).getUnlinkedInstances(cam)[0].instance;
                return [r.left + inst.getX(0) * r.width / v.videoWidth, r.top + inst.getY(0) * r.height / v.videoHeight];
            },
            picked: () => app.interactionManager.assignmentSelection.length,
            /** Per group: its cameras, and its 3D: null, 'solved' (exactly the app's own solve by `method`), 'file' or the points. By identity the app solves with every camera in its frame, which shows in the last digits. */
            read(method, file3d, identity) {
                return all().map(g => {
                    const cams = state.session.cameras.filter(c => g.instances.has(c.name)), p = list(g.points3d);
                    const own = list(tri.triangulateAndReproject(g, identity ? state.session.cameras : cams, { method }).points3d);
                    return [cams.map(c => c.name.slice(3)).join('+'), p && (JSON.stringify(p) === JSON.stringify(file3d) ? 'file'
                        : cams.some(c => c.name > 'cam2') && JSON.stringify(p) === JSON.stringify(own) ? 'solved' : p.map(v => v && +v.toFixed(2)))];
                });
            },
            /** How far a group's 3D is from the animal, at most. */
            off: (i) => Math.max(...list(all()[i].points3d).map((v, k) => v === null ? Infinity : Math.abs(v - BODY.flat()[k]))),
            method: (m) => settings.setDefaultTriangulationMethod(m),
            status: () => document.getElementById('statusText').textContent,
            clear: () => { document.getElementById('statusText').textContent = ''; },
            range: (a, b) => tri.triangulateMultiFrameInstances(a, b, null, 'dlt').then(r => r.totalGroups),
        };
    });
    const c = (fn, ...args) => page.evaluate(([fn, args]) => window.__c[fn](...args), [fn, args]);
    const open = () => page.evaluate((spec) => window.__sp.open([spec]),
        { name: 'Morning', cams: ['cam1', 'cam2', 'cam3', 'cam4'], nodes: ['nose', 'back', 'tail'], arc: true, tracks: ['a', 'b'], calibrated: ['cam3', 'cam4'] });
    /** Shift+G, a click on the pose of each camera, Shift+G. */
    const groupByHand = async (...cams) => {
        await page.keyboard.press('Shift+G');
        for (const cam of cams) await page.mouse.click(...await c('nose', cam));
        same(await c('picked'), cams.length, `(the poses of ${cams.join(' and ')} are picked)`);
        await page.keyboard.press('Shift+G');
    };
    /** Press a button or menu item. -> the status its run ends with. */
    const run = async (id) => {
        await c('clear');
        await page.evaluate((id) => document.getElementById(id).click(), id);
        if (id === 'menuGroupByTrack') await page.click('#gbtGo');
        await page.waitForFunction(() => /^(No groups|Triangulated|Grouped) /.test(document.getElementById('statusText').textContent), null, { timeout: 30000 });
        return (await c('status')).replace(/error: [\d.]+px/, 'error');
    };

    console.log('\n1. A group made by hand');
    await open();
    await c('poses', 0, ['cam1', 'cam2'], 0);
    await groupByHand('cam1', 'cam2');
    same(await c('read', 'dlt'), [['1+2', null]], 'over the two cameras with no calibration it has no 3D');
    same(await saved3d(page), [null], 'and the saved file has none');
    await open();
    await c('poses', 0, ['cam3', 'cam4'], 0);
    await groupByHand('cam3', 'cam4');
    same(await c('read', 'dlt'), [['3+4', 'solved']], 'over two calibrated cameras it has the app\'s own solve');
    await open();
    await c('poses', 0, ['cam1', 'cam3'], 0);
    await groupByHand('cam1', 'cam3');
    same([await c('read', 'dlt'), await c('off', 0) < 1], [[['1+3', 'solved']], true], 'over an all-zero camera and a calibrated one too, where the animal is');

    console.log('\n2. Triangulate > This frame');
    await open();
    await c('group', 0, ['cam1', 'cam2'], 0);
    same(await run('tbTriangulate'), 'No groups could be triangulated on frame 1 - 1 group(s) left out: their cameras have no calibration', 'the status bar says why nothing was solved');
    same(await c('read', 'dlt'), [['1+2', null]], 'the group has no 3D');
    await c('group', 0, ['cam3', 'cam4'], 1);
    same(await run('tbTriangulate'), 'Triangulated frame 1 via DLT (1 group(s), error); 1 group(s) left out: their cameras have no calibration', 'with a second group it says what was solved and what was not');
    same(await c('read', 'dlt'), [['1+2', null], ['3+4', 'solved']], 'only the one over calibrated cameras has 3D');

    console.log('\n3. and 4. Runs over many frames, with no 3D before and with 3D from a file');
    for (const [name, method, identity, press, status] of [
        ['All frames, DLT', 'dlt', false, 'tbTriangulateAll', 'Triangulated 2 frames via DLT (2 groups,'],
        ['All frames, Refined', 'ba', false, 'tbTriangulateAll', 'Triangulated 2 frames via Refined (2 groups,'],
        ['All frames, by identity', 'dlt', true, 'tbTriangulateAll', 'Grouped 4 identity groups, triangulated 2 across 2 frames'],
        ['Group by Track', 'dlt', false, 'menuGroupByTrack', 'Grouped 4 track-groups, triangulated 2 frames'],
        ['a range', 'dlt', false, null, 2]]) {
        for (const from3d of [undefined, FILE3D]) {
            await open();
            await c('method', method);
            for (const frame of [0, 1]) {
                await c('group', frame, ['cam1', 'cam2'], 0, { from3d, identity });
                await c('group', frame, ['cam3', 'cam4'], 1, { identity });
            }
            const said = press ? await run(press) : await c('range', 0, 1);
            const one = [['1+2', from3d ? 'file' : null], ['3+4', 'solved']];
            same(await c('read', method, FILE3D, identity), [...one, ...one], name + (from3d ? ': the 3D from the file stays' : ': no 3D over the cameras with no calibration'));
            same(press ? said.slice(0, status.length) : said, status, '...and it counts the two groups it solved');
            if (name === 'All frames, by identity' && !from3d) same((await saved3d(page)).map(p => !!p), [false, true, false, true], 'and the saved file has none there');
        }
    }
    await c('method', 'dlt');

    console.log('\n5. A project opened lazily');
    await open();
    for (const frame of [0, 200]) {
        await c('group', frame, ['cam1', 'cam2'], 0, { from3d: frame ? FILE3D : undefined });
        await c('group', frame, ['cam3', 'cam4'], 1);
    }
    await saveProject(page);
    same(await reopen(page, true), true, '(it opened)');
    same(await page.evaluate(() => { const s = window.__lucid.state.session; return [!!s.lazyLoader, s.frameGroups.has(200), s.identities.length]; }), [true, false, 0], '(frame 200 is not in memory)');
    same((await run('tbTriangulateAll')).slice(0, 40), 'Triangulated 2 frames via DLT (2 groups,', 'All frames solves two groups');
    same((await page.evaluate(() => [...window.__lucid.state.session.instanceGroups.values()].flat().map(g => g.points3d && Array.from(g.points3d)))).map(
        p => p && (JSON.stringify(p) === JSON.stringify(FILE3D) ? 'file' : p.every((v, k) => Math.abs(v - [0, 0, 40, 0.9, 0.4, 41, -0.8, 0.6, 40.5][k]) < 3) ? 'solved' : p.map(v => +v.toFixed(2)))),
    [null, 'solved', 'file', 'solved'], 'no 3D is made up, and the 3D from the file stays');
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
}
console.log(fails === 0 ? '\npartly-calibrated-3d: PASS' : `\npartly-calibrated-3d: FAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
