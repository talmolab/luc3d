/**
 * move-video-3d.mjs — after a video moves to another session, no group of the session it
 * left holds 3D that the cameras left there did not solve, in the app or in the next save.
 *
 * REGRESSION: `moveVideosToSession` (ui/sessions-panes.js) re-solved every group the video was
 * in, whatever was left to solve it with:
 *  - with no calibration every camera sits at the origin, so a group made by hand got points near
 *    (0,0,0) where it had no 3D, and the save wrote them;
 *  - when the solve found no point (no body part that two of the cameras left see) the group kept
 *    the 3D solved with the video that had gone, and was counted in "Re-triangulated N group(s)";
 *  - a group with no pose in the video was solved again too when the video had shown its
 *    reprojection, which is only on frames that had been on screen: 3D from a file, or smoothed,
 *    was replaced there, and kept on the other frames.
 *
 * All of it is the app's own: a drop on the session strip, the dialog, File ▸ Save, and the file
 * it downloads read back.
 *
 *  1. No calibration: no 3D is made up. Nor from the two uncalibrated cameras a partly calibrated
 *     session is left with.
 *  2. An ordinary move: each group gets exactly what the app's own solve gives from the cameras
 *     left, by the method it was solved with.
 *  3. A group the cameras left cannot solve has no 3D: not in the app, the 3D view or the file.
 *  4. The same with no calibration, for 3D that came from a file.
 *  5. Two videos at once: each group is re-solved and counted once.
 *  6. 3D that the moved video had no part in stays as it is, whether or not its frame had been on
 *     screen: from a file, smoothed, or of a group edited since, which still waits for Triangulate.
 *  7. A project opened lazily: the same on frames that are not in memory.
 *
 * Run: node tests/e2e/move-video-3d.mjs
 */
import fs from 'node:fs';
import { startServer, launchBrowser, repoRoot } from './lib/harness.mjs';
import { sessionPage, drag, openSession, saveProject, saved3d, reopen } from './fixtures/session-project.js';

let fails = 0;
const same = (got, want, m) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    console.log((ok ? '  ✓ ' : '  ✗ ') + m + (ok ? '' : ' — got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want)));
    if (!ok) fails++;
};

const server = await startServer(repoRoot);
let browser;
try {
    browser = await launchBrowser();
    const page = await sessionPage(browser, server.port);
    page.on('pageerror', e => { console.log('  [pageerror] ' + String(e).slice(0, 300)); fails++; });
    await page.evaluate(async () => {
        const [pd, tri, app, init, rendering, residency] = await Promise.all(['/pose/pose-data.js', '/pose/triangulation.js', '/ui/app-state.js', '/pose/initialization.js',
            '/ui/rendering.js', '/pose/lazy-residency.js'].map(m => import(m)));
        const { state } = window.__lucid;
        const BODY = [[0, 0, 40], [0.9, 0.4, 41], [-0.8, 0.6, 40.5]];      // nose, back, tail
        const list = (p) => p ? Array.from(p, v => Number.isNaN(v) ? null : v) : null;
        window.__m = {
            /**
             * An animal labelled by hand and grouped over the cameras of `sees` (camera -> the nodes it
             * sees), then solved as the app solves a group just made by hand. `from3d`: 3D from a file instead.
             * `smoothed`: the solve moved by 0.25, left as Temporal Smoothing leaves its own. `edited`: a node moved since.
             */
            group(frame, sees, { method, from3d, smoothed, edited } = {}) {
                const session = state.session, group = new pd.InstanceGroup(session.instanceGroups.size + 1, -1);
                if (!session.frameGroups.has(frame)) session.addFrameGroup(new pd.FrameGroup(frame));
                for (const [name, nodes] of Object.entries(sees)) {
                    const cam = session.cameras.find(c => c.name === name), n = Number(name.slice(3));
                    const there = tri.reprojectPointsCamera(Float64Array.from(BODY.flat()), cam);
                    // Off by up to a pixel, as labels are, or every method would give the same 3D.
                    const inst = new pd.Instance(BODY.map((_, k) => nodes.includes(k)
                        ? [there[k][0] + Math.sin(7 * n + 3 * k + frame), there[k][1] + Math.cos(5 * n + 2 * k + frame)] : null), 0, 'user', 1);
                    session.getFrameGroup(frame).addInstance(name, inst);
                    group.addInstance(name, inst);
                }
                session.instanceGroups.set(frame, (session.instanceGroups.get(frame) || []).concat(group));
                group.triangulationMethod = method;
                if (from3d) { group.points3d = pd.pooledPoints3d(Float64Array.from(from3d)); pd.markPoints3dFromFile(group.points3d); }
                else tri.reTriangulateGroup(group);
                if (smoothed) { const source = Float64Array.from(group.points3d); group.points3d = pd.pooledPoints3d(source.map(v => v + 0.25)); pd.markPoints3dSmoothed(group.points3d, source);
                    residency.dropGroupDerivedReprojections(group, frame, state.triangulationResults); }
                if (edited) { const inst = [...group.instances.values()][0]; inst.setPoint(0, inst.getX(0) + 6, inst.getY(0)); group.markDirty(); }
            },
            /** Each group's 3D of a session, in order: its points, null for a point it lacks, or null for no 3D. */
            points: (s = 0) => [...state.sessions[s].instanceGroups.values()].flat().map(g => list(g.points3d)),
            methods: (s = 0) => [...state.sessions[s].instanceGroups.values()].flat().map(g => g.triangulationMethod ?? null),
            /** The app's own solve of each group from the cameras it has without `gone`, by its own method. */
            solved: (gone) => [...state.session.instanceGroups.values()].flat().map(g => {
                const left = new pd.InstanceGroup(-1, -1);
                for (const [cam, inst] of g.instances) if (!gone.includes(cam)) left.addInstance(cam, inst);
                return list(tri.triangulateAndReproject(left, state.session.cameras.filter(c => left.instances.has(c.name)),
                    { method: tri.resolveTriangulationMethod(g) }).points3d);
            }),
            /** Draw the frame on screen. -> per group, whether `cam` shows it as a reprojection only. */
            draw(cam) {
                rendering.drawAllOverlays(state.currentFrame);
                return state.session.instanceGroups.get(state.currentFrame).map(g => !g.instances.has(cam) && g.reprojectedInstances.has(cam));
            },
            /** Per group of the frame on screen: where its 3D comes from, whether it waits for Triangulate, and whether `cam` shows that 3D. */
            kept: (cam) => state.session.instanceGroups.get(state.currentFrame).map(g => {
                const want = tri.reprojectPointsCamera(g.points3d, state.session.cameras.find(c => c.name === cam));
                return [pd.isPoints3dFromFile(g.points3d) ? 'file' : pd.isPoints3dSmoothed(g.points3d) ? 'smoothed' : 'solved', g.dirty,
                    !!g.reprojections && JSON.stringify(g.reprojections[cam]) === JSON.stringify(want)];
            }),
            /** How many animals the 3D view shows. */
            shown: () => app.viewport3d ? app.viewport3d._skeletonGroup.children.length : 0,
            show: () => init.update3DViewport(state.currentFrame),
            status: () => [document.getElementById('statusText').textContent, document.getElementById('statusDot').className.replace('status-dot ', '')],
        };
    });
    const m = (fn, ...args) => page.evaluate(([fn, args]) => window.__m[fn](...args), [fn, args]);
    const open = (...specs) => page.evaluate((specs) => window.__sp.open(specs), specs);
    const from = (more) => ({ name: 'Morning', cams: ['cam1', 'cam2', 'cam3', 'cam4'], nodes: ['nose', 'back', 'tail'], arc: true, ...more });
    const to = { name: 'Evening', cams: ['cam9'], nodes: ['nose', 'back', 'tail'] };
    const saved = () => saved3d(page);
    const ALL = [0, 1, 2];

    console.log('\n1. No calibration: no 3D is made up');
    await open(from({ calibrated: false }), to);
    await m('group', 0, { cam1: ALL, cam2: ALL, cam3: ALL });
    same(await m('points'), [null], 'a group made by hand has no 3D');
    await drag(page, ['cam3'], 1);
    same(await m('points'), [null], 'nor after one of its videos has moved');
    same(await m('status'), ['Moved cam3 to Evening.', 'success'], 'the status bar says no group was re-triangulated');
    same(await saved(), [null], 'and the saved file has no 3D');

    await open(from({ calibrated: ['cam3'] }), to);
    await m('group', 0, { cam1: ALL, cam2: ALL, cam3: ALL }, { from3d: [1, 2, 3, 4, 5, 6, 7, 8, 9] });
    await drag(page, ['cam3'], 1);
    same((await m('points')).map(p => !!p && p.some(v => Math.abs(v) < 0.5)), [false], 'nor from two cameras with no calibration, in a session that has one with');

    console.log('\n2. An ordinary move');
    await open(from(), to);
    await m('group', 0, { cam1: ALL, cam2: ALL, cam3: ALL, cam4: ALL }, { method: 'ba' });
    await m('group', 1, { cam1: ALL, cam2: [0, 2], cam3: ALL }, { method: 'dlt' });
    await m('group', 1, { cam1: ALL, cam2: ALL });
    const before = await m('points'), want = await m('solved', ['cam3']);
    same(before.map((p, i) => JSON.stringify(p) === JSON.stringify(want[i])), [false, false, true], 'without cam3 the two groups it is in solve to other 3D');
    await drag(page, ['cam3'], 1);
    same(await m('points'), want, 'each group has exactly the 3D the app solves from the cameras left');
    same(await m('methods'), ['ba', 'dlt', 'dlt'], 'by the method it was solved with');
    // The third has no pose in cam3: its 3D stays as it is, and it is not counted.
    same(await m('status'), ['Moved cam3 to Evening. Re-triangulated 2 group(s).', 'success'], 'the status bar counts the groups that were solved again');
    same(await saved(), want, 'and the saved file has that 3D');

    console.log('\n3. A group the cameras left cannot solve');
    await open(from(), to);
    await m('group', 0, { cam1: [0], cam2: [1, 2], cam3: ALL });     // without cam3, no node in two views
    await m('group', 0, { cam1: ALL, cam2: ALL, cam3: ALL });
    await m('group', 1, { cam1: ALL, cam3: ALL });                    // without cam3, one view
    await m('show');
    same([(await m('points')).map(p => p.includes(null)), await m('shown')], [[false, false, false], 2], 'with cam3 every group has all its 3D, and the 3D view shows the two of this frame');
    const [, solvable] = await m('solved', ['cam3']);
    await drag(page, ['cam3'], 1);
    same(await m('points'), [null, solvable, null], 'without it, only the one that can still be solved has 3D');
    same(await m('shown'), 1, 'the 3D view shows that one');
    same(await m('status'), ['Moved cam3 to Evening. Re-triangulated 1 group(s). 2 group(s) now have no 3D: the cameras left cannot solve it.', 'warning'], 'the status bar says so');
    same(await saved(), [null, solvable, null], 'and the saved file has no other 3D');

    console.log('\n4. 3D from a file, with no calibration to solve it again');
    await open(from({ calibrated: false }), to);
    await m('group', 0, { cam1: ALL, cam2: ALL, cam3: ALL }, { from3d: [1, 2, 3, 4, 5, 6, 7, 8, 9] });
    await drag(page, ['cam3'], 1);
    same(await m('points'), [null], 'the 3D goes with the video it was solved with');
    same(await m('status'), ['Moved cam3 to Evening. 1 group(s) now have no 3D: the cameras left cannot solve it.', 'warning'], 'and the status bar says so');

    console.log('\n5. Two videos at once');
    await open(from(), to);
    await m('group', 0, { cam1: ALL, cam2: ALL, cam3: ALL, cam4: ALL });
    await m('group', 1, { cam1: [0], cam2: [1, 2], cam3: ALL, cam4: ALL });
    const [both] = await m('solved', ['cam3', 'cam4']);
    await drag(page, ['cam3', 'cam4'], 1);
    same(await m('points'), [both, null], 'each group is solved without both, or has no 3D');
    same(await m('status'), ['Moved 2 videos to Evening. Re-triangulated 1 group(s). 1 group(s) now have no 3D: the cameras left cannot solve it.', 'warning'], 'and is counted once');

    console.log('\n6. 3D that the moved video had no part in');
    const file3d = [1, 2, 43, 4, 5, 46, 7, 8, 49];
    for (const shown of [true, false]) {
        await open(from(), to);
        await m('group', 0, { cam1: [0], cam2: [1, 2] }, { from3d: file3d });
        await m('group', 0, { cam1: ALL }, { from3d: file3d });
        await m('group', 0, { cam1: ALL, cam2: ALL }, { from3d: file3d });             // its cameras can solve it, to other 3D
        await m('group', 0, { cam1: ALL, cam2: ALL }, { smoothed: true });
        if (shown) await m('group', 0, { cam1: ALL, cam2: ALL }, { edited: true });
        const was = await m('points'), again = await m('solved', []);
        same(was.slice(2).map((p, i) => JSON.stringify(p) === JSON.stringify(again[i + 2])), was.slice(2).map(() => false), 'a new solve would give other 3D to all but the first two');
        if (shown) same(await m('draw', 'cam3'), was.map(() => true), 'cam3 shows every group as a reprojection only');
        await drag(page, ['cam3'], 1);
        same(await m('points'), was, `their 3D stays, when the frame had ${shown ? '' : 'not '}been on screen`);
        same(await m('status'), ['Moved cam3 to Evening.', 'success'], 'and nothing is said about it');
        await m('draw', 'cam1');
        same(await m('kept', 'cam1'), [['file', false, true], ['file', false, true], ['file', false, true], ['smoothed', false, true], ['solved', true, true]].slice(0, was.length),
            'the views left show that 3D' + (shown ? ', and the edited group still waits for Triangulate' : ''));
        same(await saved(), was, 'and the saved file has it');
    }

    console.log('\n7. A project opened lazily');
    await open(from());
    for (const frame of [0, 200]) {
        await m('group', frame, { cam1: [0], cam2: [1, 2], cam3: ALL });
        await m('group', frame, { cam1: ALL, cam2: ALL, cam3: ALL });
    }
    const wantLazy = await m('solved', ['cam3']);
    await saveProject(page);
    await reopen(page, true);
    await page.click('#btnAddSession');
    await openSession(page, 0);
    same(await page.evaluate(() => { const s = window.__lucid.state.session; return [!!s.lazyLoader, s.frameGroups.has(200), s.instanceGroups.get(200).length]; }),
        [true, false, 2], 'frame 200 is not in memory');
    await drag(page, ['cam3'], 1);
    const lazy = await m('points');
    same([lazy[0], lazy[2]], [null, null], 'on both frames the group that cannot be solved has no 3D');
    // The file holds 2D in single precision, so the 3D is not the same to the last digit.
    same([1, 3].map(i => !!lazy[i] && lazy[i].every((v, k) => Math.abs(v - wantLazy[i][k]) < 1e-3)), [true, true], 'and the other one is solved from the cameras left');
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
}
console.log(fails === 0 ? '\nmove-video-3d: PASS' : `\nmove-video-3d: FAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
