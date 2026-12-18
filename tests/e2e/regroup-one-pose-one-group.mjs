/**
 * regroup-one-pose-one-group.mjs — the Triangulate button after Track All
 * (Group by Identity, `groupByIdentityAndTriangulateAll` in ui/export-modals.js)
 * never puts one pose into two groups.
 *
 * Its gap fill (step 1b) completes an identity's group from that identity's old
 * group when a camera has no pose labelled with it. It used to take the old
 * member even when that pose's own label now named the other identity, so after
 * an identity edit in one camera, on frames where that camera sees only one of
 * two animals, the lone pose went into BOTH groups. The second group's 3D then
 * missed its own animal by a wide margin, and undoing the edit did not clear it.
 *
 * Fixture: 4 calibrated cameras, 2 animals, 12 frames; camera c3 does not see
 * animal 0 on frames 3-7.
 *   1. Track All, then Triangulate: every group holds one animal (precondition).
 *   2. An identity swap in c3 over frames 3-7, then Triangulate: no pose is in
 *      two groups.
 *   3. The swap undone, then Triangulate: no pose in two groups, every group one
 *      animal, and every group's 3D lands on its own poses.
 *   4. The gap fill still does its job: with c1's labels unresolvable, the
 *      groups keep their c1 poses, each on the right animal.
 *   5. A project already holding a pose in two groups (saved before this fix)
 *      comes out of the next Triangulate with none.
 *
 * Run: node tests/e2e/regroup-one-pose-one-group.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { answerTrackSetup } from './fixtures/track-setup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const server = await startServer(repoRoot);
const PORT = server.port;
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + String(e).slice(0, 300)));
    await answerTrackSetup(page, 2);
    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });

    await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js');
        const AS = await import('/ui/app-state.js');
        const { Skeleton, Camera, Instance, FrameGroup, Session } = pd;
        const NODES = ['n0', 'n1', 'n2', 'n3', 'n4', 'n5'];
        const OFFSETS = [[0, 0, 0], [2, 1, 0], [-2, 1, 0], [0, -2, 1], [1.5, 0, -1.5], [-1.5, 0, 1.5]];
        const cam = (name, rvec, tvec) =>
            new Camera(name, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], rvec, tvec, [640, 480]);
        const CAMS = [cam('c0', [0, 0, 0], [0, 0, 0]), cam('c1', [0, 0.35, 0], [-12, 0, 3]),
            cam('c2', [0.35, 0, 0], [0, -12, 3]), cam('c3', [0, -0.35, 0], [12, 0, 3])];
        const session = new Session(CAMS, new Skeleton('sk', NODES, []), ['track_0', 'track_1'], 'Regroup');
        for (let f = 0; f < 12; f++) {
            const fg = new FrameGroup(f);
            [[-7 + 0.2 * f, 0, 48], [7 - 0.2 * f, 1, 48]].forEach((ctr, ai) => CAMS.forEach((c) => {
                if (c.name === 'c3' && ai === 0 && f >= 3 && f <= 7) return;   // c3 does not see animal 0 here
                const inst = new Instance(
                    OFFSETS.map(o => c.project([ctr[0] + o[0] + 0.05 * Math.sin(f + ai), ctr[1] + o[1], ctr[2] + o[2]])),
                    ai, 'predicted', 1.0);
                inst._truth = ai;
                fg.addInstance(c.name, inst);
            }));
            session.addFrameGroup(fg);
        }
        AS.state.sessions = [session];
        AS.state.activeSessionIdx = 0;
        AS.state.session = session;
        AS.state.totalFrames = 12;
        AS.state.currentFrame = 0;
        AS.state.triangulationResults = new Map();
        AS.state.views = [];
    });

    const clearStatus = () => page.evaluate(() => { document.getElementById('statusText').textContent = ''; });
    const waitStatus = (re) => page.waitForFunction(
        (src) => new RegExp(src).test(document.getElementById('statusText').textContent), re.source, { timeout: 30000 });
    const triangulate = async () => {
        await clearStatus();
        await page.click('#tbTriangulateAll');
        await waitStatus(/^(Triangulated|Grouped) /);
    };
    // Per frame: poses in two groups, groups holding both animals, and each
    // group's worst reprojection error onto its own poses (px).
    const audit = () => page.evaluate(async () => {
        const { readPoint3d } = await import('/pose/pose-data.js');
        const s = window.__lucid.state.session;
        const camOf = new Map(s.cameras.map(c => [c.name, c]));
        const out = { shared: [], mixed: [], worst: 0, groups: 0, members: {} };
        const p = [0, 0, 0];
        for (const [f, list] of s.instanceGroups) {
            const seen = new Set();
            for (const g of list) {
                out.groups++;
                const truths = new Set();
                for (const [cam, inst] of g.instances) {
                    if (seen.has(inst)) out.shared.push(f + ':' + cam);
                    seen.add(inst);
                    truths.add(inst._truth);
                    out.members[cam] = (out.members[cam] || 0) + 1;
                    const pts = inst.toPointsArray();
                    for (let k = 0; k < pts.length; k++) {
                        if (!pts[k] || !g.points3d || !readPoint3d(g.points3d, k, p)) continue;
                        const r = camOf.get(cam).project(p.slice());
                        const e = Math.hypot(r[0] - pts[k][0], r[1] - pts[k][1]);
                        if (!(e <= out.worst)) out.worst = e;
                    }
                }
                if (truths.size > 1) out.mixed.push(f);
            }
        }
        return out;
    });
    const swapC3 = () => page.evaluate(() => {
        const s = window.__lucid.state.session;
        const a = s.identities[0].id, b = s.identities[1].id;
        s.swapIdentitiesForwardInCamera(3, 'c3', a, b);
        s.swapIdentitiesForwardInCamera(8, 'c3', a, b);   // only frames 3-7
    });

    // ---- 1. Track All, Triangulate ---------------------------------------------------
    await clearStatus();
    await page.click('#tbTrackAll');
    await waitStatus(/Assigned \d+ identities|error/i);
    await page.click('#trackSummaryClose', { timeout: 30000 });
    await triangulate();
    let a = await audit();
    check(a.groups >= 22 && a.mixed.length === 0 && a.shared.length === 0 && a.worst < 1,
        `1. precondition: ${a.groups} groups, each one animal, none sharing a pose, 3D on its poses (worst ${a.worst.toFixed(2)} px)`);

    // ---- 2. an identity edit in c3, Triangulate ----------------------------------------
    await swapC3();
    await triangulate();
    a = await audit();
    check(a.shared.length === 0, `2. after a one-camera identity edit: no pose in two groups (${a.shared.length}: ${a.shared.slice(0, 6).join(' ')})`);

    // ---- 3. the edit undone, Triangulate -------------------------------------------------
    await swapC3();
    await triangulate();
    a = await audit();
    check(a.shared.length === 0, `3. edit undone: no pose in two groups (${a.shared.length}: ${a.shared.slice(0, 6).join(' ')})`);
    check(a.mixed.length === 0, `3. every group holds one animal (mixed on frames ${a.mixed.join(',') || 'none'})`);
    check(a.worst < 1, `3. every group's 3D lands on its own poses (worst ${a.worst.toFixed(2)} px)`);

    // ---- 4. the gap fill still completes groups whose labels do not resolve -----------
    const before = a.members.c1 || 0;
    await page.evaluate(() => {
        const s = window.__lucid.state.session;
        s.__origResolve = s.getIdentityIdForTrack;
        s.getIdentityIdForTrack = function (cam, trk, f) { return cam === 'c1' ? null : s.__origResolve.call(s, cam, trk, f); };
    });
    await triangulate();
    a = await audit();
    await page.evaluate(() => { const s = window.__lucid.state.session; s.getIdentityIdForTrack = s.__origResolve; });
    check(before > 0 && a.members.c1 === before && a.mixed.length === 0 && a.shared.length === 0,
        `4. with c1's labels unresolvable the groups keep their ${before} c1 poses (now ${a.members.c1}), each on the right animal`);

    // ---- 5. a project saved with a pose in two groups heals on the next Triangulate ----
    await page.evaluate(() => {
        const s = window.__lucid.state.session;
        for (let f = 3; f <= 7; f++) {
            const list = s.instanceGroups.get(f);
            const lone = list.find(g => g.instances.has('c3')).instances.get('c3');
            const other = list.find(g => !g.instances.has('c3'));
            other.instances.set('c3', lone);   // what the old regroup left behind
        }
    });
    a = await audit();
    const planted = a.shared.length;
    await triangulate();
    a = await audit();
    check(planted === 5 && a.shared.length === 0 && a.mixed.length === 0 && a.worst < 1,
        `5. ${planted} poses already in two groups: Triangulate leaves none (${a.shared.length}), groups one animal, worst ${a.worst.toFixed(2)} px`);

    check(errs.length === 0, 'no page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
} finally {
    if (browser) await browser.close();
    server.kill();
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
