/**
 * test-worst-errors.mjs — the Suggestions panel's Reprojection error method
 * (`pose/worst-errors.js`): which places it lists, and what a listed row reads later.
 *
 * Fixture: four lens-distorted cameras around two animals of six nodes, 100 fps, 2D
 * within ±0.4 px of the projected 3D (noisy on purpose: with exact 2D the median error,
 * and so the cut-off, would be 0). Each test then moves a few 2D points and lists.
 *
 * Eager, except §9, which reads the same poses from a real `SioLazyLoader`'s columns.
 *
 * Run (through the rig lock on this Mac): node tests/test-worst-errors.mjs
 */
import {
    worstErrorSteps, findWorstErrors, placeErrorNow, createErrorReader, hasTailNodes, AUTO_CUTOFF_FACTOR,
} from '../pose/worst-errors.js';
import {
    Camera, Skeleton, Session, FrameGroup, Instance, InstanceGroup, UnlinkedInstance,
    markPoints3dSmoothed, lazyPlaceholderXY,
} from '../pose/pose-data.js';
import { reprojectPointCamera } from '../pose/triangulation-core.js';
import { SioLazyLoader } from '../loading/sio-lazy-loader.js';
import { markRowNotShown } from '../loading/poses-not-shown.js';
import { mulberry32 } from '../pose/suggestions.js';

let passed = 0, failed = 0;
const check = (cond, msg, extra) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const FPS = 100;
const CAMS = ['c0', 'c1', 'c2', 'c3'];
const NODES = ['Nose', 'Ear', 'Trunk', 'TTI', 'Tail_0', 'TailTip'];
const K = NODES.length;

function makeCameras() {
    return CAMS.map((name, i) => {
        // Around the scene at 600 units, looking at the origin.
        const a = i * 1.4 + 0.2, d = [-Math.cos(a), -Math.sin(a), -0.6];
        const n = Math.hypot(...d), z = d.map(v => v / n);
        const h = Math.hypot(z[0], z[1]), x = [-z[1] / h, z[0] / h, 0];
        const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
        const pos = z.map(v => -600 * v), R = [x, y, z];
        const t = R.map(r => -(r[0] * pos[0] + r[1] * pos[1] + r[2] * pos[2]));
        return new Camera(name, [[900, 0, 640], [0, 910, 512], [0, 0, 1]], [-0.19, 0.02, 0.001, -0.002, 0.01], R, t, [1280, 1024]);
    });
}

/** Two animals over `frames` frames; `s.at(f, a)` is the group, `.pose(f, a, cam)` its 2D. */
function makeSession(frames) {
    const rng = mulberry32(5);
    const s = new Session(makeCameras(), new Skeleton('sk', NODES.slice(), [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]]), ['t0', 't1'], 'S');
    const ids = [s.addIdentity('mouse_a'), s.addIdentity('mouse_b')];
    for (let f = 0; f < frames; f++) {
        const fg = new FrameGroup(f), groups = [];
        s.addFrameGroup(fg);
        for (let a = 0; a < 2; a++) {
            const g = new InstanceGroup(f * 2 + a, ids[a].id), X = new Float64Array(3 * K);
            for (let k = 0; k < K; k++) X.set([(a ? 70 : -70) + 14 * k, 30 * Math.sin(f / 40 + a), 5 + k], 3 * k);
            g.points3d = X;
            for (const cam of s.cameras) {
                const pts = NODES.map((_, k) => reprojectPointCamera(X.subarray(3 * k, 3 * k + 3), cam)
                    .map(v => v + 0.8 * (rng() - 0.5)));
                const inst = new Instance(pts, a, 'predicted', 0.9);
                g.addInstance(cam.name, inst);
                fg.addInstance(cam.name, inst);
            }
            groups.push(g);
        }
        s.instanceGroups.set(f, groups);
    }
    s.at = (f, a) => s.instanceGroups.get(f)[a];
    s.pose = (f, a, cam) => s.at(f, a).getInstance(cam);
    s.shift = (f, a, cam, node, dx) => {
        const inst = s.pose(f, a, cam), k = NODES.indexOf(node);
        inst.setPoint(k, inst.getX(k) + dx, inst.getY(k));
    };
    return s;
}
const list = (s, opts) => findWorstErrors(s, Object.assign({ fps: FPS }, opts));
const brief = (r) => r.places.map(p => [p.frameIdx, p.animal, p.camera, p.node]);

console.log('\n1. Planted errors come out first, worst first, at their camera and node');
{
    const s = makeSession(1000);
    s.shift(200, 0, 'c1', 'Nose', 60);
    s.shift(600, 1, 'c3', 'Ear', 90);
    s.shift(850, 0, 'c0', 'TailTip', 30);
    const r = list(s);
    check(eq(brief(r), [[600, 1, 'c3', 'Ear'], [200, 0, 'c1', 'Nose'], [850, 0, 'c0', 'TailTip']]),
        'three places, by how far off they are, whatever the camera', brief(r));
    check(near(r.places[0].px, 90, 1) && near(r.places[1].px, 60, 1) && near(r.places[2].px, 30, 1),
        'each with the px its node is off', r.places.map(p => p.px));
    // The same number the app's own reprojection gives, distortion included.
    let worst = 0;
    const reader = createErrorReader(s);
    for (const [f, a] of [[200, 0], [600, 1], [850, 0], [3, 1]]) {
        let want = 0;
        for (const cam of s.cameras) for (let k = 0; k < K; k++) {
            const q = reprojectPointCamera(s.at(f, a).points3d.subarray(3 * k, 3 * k + 3), cam), m = s.pose(f, a, cam.name);
            want = Math.max(want, Math.hypot(q[0] - m.getX(k), q[1] - m.getY(k)));
        }
        const d = Math.abs(reader.read(f, s.at(f, a)).px - want);
        worst = d <= worst ? worst : d;
    }
    check(worst <= 1e-9, 'the error is the one reprojectPointCamera gives', worst);
    check(near(r.cutoff, AUTO_CUTOFF_FACTOR * r.median, 1e-12) && r.median > 0.2 && r.median < 0.6,
        'the cut-off is 4 x the median of every animal-frame', [r.cutoff, r.median]);
    check(r.groups === 2000 && r.found === 3, 'every animal-frame was compared', r);
    check(eq(brief(list(s, { cutoff: 50 })), [[600, 1, 'c3', 'Ear'], [200, 0, 'c1', 'Nose']]), 'a cut-off given in px is used');
    const cut = list(s, { places: 1 });
    check(cut.places.length === 1 && cut.found === 3, 'Places cuts the list, and the count says how many there are');
    check(eq(brief(list(s, { range: { from: 201, to: 600 } })), [[200, 0, 'c1', 'Nose']]),
        'the frame range is 1-based and inclusive');
}

console.log('\n2. A long identity swap is one row per animal');
{
    const s = makeSession(2000);
    const swap = (from, to) => {
        for (let f = from; f < to; f++) {
            const a = s.at(f, 0), b = s.at(f, 1), keep = a.getInstance('c2');
            a.instances.set('c2', b.getInstance('c2'));
            b.instances.set('c2', keep);
        }
    };
    swap(300, 1200);
    let r = list(s);
    check(r.places.length === 2 && eq(r.places.map(p => p.animal).sort(), [0, 1]) && r.places.every(p => p.camera === 'c2'),
        '9 s of swapped poses in one camera: two rows, one per animal', brief(r));
    check(r.places.length === 2 && r.places.every(p => p.first === 300 && p.last === 1199), 'each covers the whole swap', r.places);
    // The limit of a cut-off from the median: with most of the recording wrong, wrong is normal.
    swap(1200, 1500);
    r = list(s);
    check(r.places.length === 0 && r.cutoff > 100 && list(s, { cutoff: 20 }).places.length === 2,
        'a swap over 60 % of the recording needs a cut-off in px', r);
}

console.log('\n3. Runs: one row per animal, gaps under 1 s joined');
{
    const s = makeSession(1000);
    s.shift(400, 0, 'c1', 'Nose', 50);
    s.shift(400, 1, 'c1', 'Nose', 40);
    check(eq(brief(list(s)), [[400, 0, 'c1', 'Nose'], [400, 1, 'c1', 'Nose']]),
        'both animals wrong in one view on one frame: two rows');
    s.shift(499, 0, 'c1', 'Nose', 70);
    check(eq(brief(list(s)), [[499, 0, 'c1', 'Nose'], [400, 1, 'c1', 'Nose']]), '99 frames later is the same place, at its worst frame');
    s.shift(599, 0, 'c1', 'Nose', 30);
    check(list(s).places.length === 3, '100 frames (1 s) later is another');
    check(list(s, { fps: 200 }).places.length === 2, 'and at 200 fps it is not');
}

console.log('\n4. Smoothed 3D does not rank');
{
    const s = makeSession(500);
    for (let f = 100; f < 400; f++) {
        const g = s.at(f, 0), smoothed = Float64Array.from(g.points3d, v => v + 25);
        markPoints3dSmoothed(smoothed, g.points3d);
        g.points3d = smoothed;
    }
    check(list(s).places.length === 0, 'poses 25 units off their smoothed 3D are not listed: the 3D before it is compared');
}

console.log('\n5. What has no 3D is counted, not listed');
{
    const s = makeSession(300);
    const g = s.at(50, 0);
    g.points3d.fill(NaN, 0, 3);                 // the nose: 4 cameras see it
    s.at(60, 1).points3d = null;                // a group never triangulated: 4 poses
    s.frameGroups.get(70).addUnlinkedInstance('c0',
        new UnlinkedInstance(new Instance(NODES.map(() => [5, 5]), 0, 'predicted', 0.5), 'c0'));
    const r = list(s);
    check(r.nodesNo3d === 4 && r.posesNo3d === 5 && r.places.length === 0,
        '4 nodes, and 5 poses (a group without 3D, and one in no group)', r);
    const ranged = list(s, { range: { from: 1, to: 61 } });
    check(ranged.nodesNo3d === 4 && ranged.posesNo3d === 4, 'only those in the frame range', ranged);
    for (const gs of s.instanceGroups.values()) gs.forEach(x => { x.points3d = null; });
    const none = list(s);
    check(none.groups === 0 && none.places.length === 0 && none.posesNo3d === 300 * 8 + 1, 'no 3D anywhere: nothing compared', none);
}

console.log('\n6. A camera the solver left out counts; a nulled node does not');
{
    const s = makeSession(300);
    s.shift(120, 1, 'c3', 'Trunk', 80);
    s.at(120, 1).usedCameras = new Set(['c0', 'c1', 'c2']);
    check(eq(brief(list(s)), [[120, 1, 'c3', 'Trunk']]), 'the 3D of the other cameras shows the left-out one is wrong');
    s.pose(120, 1, 'c3').nulledNodes = new Set([NODES.indexOf('Trunk')]);
    check(list(s).places.length === 0, 'hidden by the user: no row');
}

console.log('\n7. Leave out the tail');
{
    const s = makeSession(300);
    s.shift(40, 0, 'c0', 'TailTip', 90);
    s.shift(40, 0, 'c1', 'TTI', 25);
    s.shift(200, 1, 'c2', 'Tail_0', 60);
    check(eq(brief(list(s)), [[40, 0, 'c0', 'TailTip'], [200, 1, 'c2', 'Tail_0']]), 'with the tail');
    check(eq(brief(list(s, { leaveOutTail: true })), [[40, 0, 'c1', 'TTI']]), 'without: TTI, where it joins the body, stays');
    check(hasTailNodes(s.skeleton) && !hasTailNodes(new Skeleton('x', ['Nose', 'TTI'], [])), 'offered only where there is a tail');
}

console.log('\n8. What a listed row reads now');
{
    const s = makeSession(300);
    s.shift(100, 0, 'c1', 'Nose', 60);
    s.shift(100, 1, 'c1', 'Ear', 90);
    const row = { camera: 'c1', frameIdx: 100, animal: 0, leaveOutTail: false };
    let e = placeErrorNow(s, row);
    check(e.node === 'Nose' && e.animal === 0 && near(e.px, 60, 1), 'its own animal, not the worse one beside it', e);
    s.shift(100, 0, 'c1', 'Nose', -60);
    e = placeErrorNow(s, row);
    check(e.px < 1 && !e.stale, 'fixed: under a pixel', e);
    s.at(100, 0).markDirty();
    check(placeErrorNow(s, row).stale, 'edited and not triangulated since: says so');
    check(placeErrorNow(s, Object.assign({}, row, { animal: 77 })).node === 'Ear', 'an identity the session does not have: the worst there');
    s.at(100, 0).instances.delete('c1');
    check(placeErrorNow(s, row) === null, 'its pose deleted: nothing to read');
}

console.log('\n9. A lazy project: released members are read from the store');
{
    const s = makeSession(300);
    s.shift(80, 0, 'c2', 'Nose', 70);
    s.shift(150, 1, 'c0', 'Trunk', 55);
    s.shift(290, 1, 'c3', 'Ear', 65);     // a pose the file's user hid that node of
    s.shift(260, 0, 'c1', 'Ear', 45);     // edited since: the member holds it, the store does not
    const want = brief(list(s)).filter(p => p[0] !== 290);
    // One store per camera, its node order NOT the session's (an edited skeleton).
    const order = [2, 0, 1, 5, 4, 3], loader = new SioLazyLoader();
    for (const cam of CAMS) {
        const x = [], y = [], vis = [], type = [], p0 = [], rowMap = new Map(), i0 = [], i1 = [];
        for (let f = 0; f < 300; f++) {
            rowMap.set(f, f);
            i0.push(2 * f); i1.push(2 * f + 2);
            for (let a = 0; a < 2; a++) {
                const m = s.pose(f, a, cam), user = cam === 'c3' && f === 290 && a === 1;
                const was = f === 260 && a === 0 && cam === 'c1' ? 45 : 0;
                p0.push(x.length);
                type.push(user ? 0 : 1);
                for (const k of order) {
                    x.push(m.getX(k) - (NODES[k] === 'Ear' ? was : 0)); y.push(m.getY(k));
                    vis.push(user && NODES[k] === 'Ear' ? 0 : 1);
                }
            }
        }
        const points = { x: Float32Array.from(x), y: Float32Array.from(y), visible: Uint8Array.from(vis) };
        const skeleton = { nodeNames: order.map(k => NODES[k]) };
        loader.labelsByCam.set(cam, { _lazyDataStore: {
            framesData: { instance_id_start: Float64Array.from(i0), instance_id_end: Float64Array.from(i1) },
            instancesData: { instance_type: Uint8Array.from(type), skeleton: new Uint8Array(600),
                point_id_start: Uint32Array.from(p0), point_id_end: Uint32Array.from(p0, v => v + K) },
            pointsData: points, predPointsData: points, skeletons: [skeleton],
        } });
        loader.frameRowByCam.set(cam, rowMap);
    }
    s.lazyLoader = loader;
    for (const [f, gs] of s.instanceGroups) gs.forEach((g, a) => {
        for (const m of g.instances.values()) {
            m._rawInstIndex = a;
            if (f === 260) continue;
            m._xy = lazyPlaceholderXY(K); m._lazy2d = true;
        }
    });
    for (const f of [...s.frameGroups.keys()]) if (f !== 260) s.frameGroups.delete(f);
    let r = list(s);
    check(eq(brief(r), want) && want.length === 3, 'the same places as with the 2D in memory, the edit included, the hidden node not', [brief(r), want]);
    check(r.posesNo3d === 0 && r.groups === 600, 'every store pose was compared', r);
    check(near(placeErrorNow(s, { camera: 'c2', frameIdx: 80, animal: 0 }).px, 70, 1), 'a row on a frame not in memory reads the store');
    check([...s.instanceGroups.get(80)[0].instances.values()].every(m => m._lazy2d) && !s.frameGroups.has(80), 'and nothing was hydrated');
    markRowNotShown(loader.labelsByCam.get('c2')._lazyDataStore, 160);
    r = list(s);
    check(!r.places.some(p => p.frameIdx === 80) && r.posesNo3d === 0, 'a pose the session does not show is neither listed nor counted', r);
}

console.log('\n10. In slices');
{
    const s = makeSession(1000), steps = worstErrorSteps(s, { fps: FPS });
    let n = 0, last = -1, step, forward = true;
    while (!(step = steps.next()).done) { n++; forward = forward && step.value.done > last && step.value.total === 1000; last = step.value.done; }
    check(n >= 5 && forward && last === 1000, 'steps forward through the frames to the end', [n, last]);
    check(Array.isArray(step.value.places), 'and returns the result');
}

console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'PASS' : 'FAIL');
process.exit(failed === 0 ? 0 : 1);
