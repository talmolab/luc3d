/**
 * test-plane-corner-check.mjs — which camera is off (pose/plane-corner-check.js),
 * campy-live-view's rule for a cage corner its cameras disagree on.
 *
 *  1. Two or more cameras agreeing: `agree`, the corner where it is.
 *  2. Under two cameras: nothing solved, the line asks for another camera.
 *  3. One of three or four cameras off: it is named, its cross goes where
 *     the others put the corner, and the line says how far.
 *  4. The camera that is off is the one without which the others agree, also
 *     when another camera's own error is the largest in the full solve.
 *  5. Two cameras disagreeing: red, but no camera can be named.
 *  6. Two of three off: no camera named.
 *  7. With distortion: errors are in each camera's own pixels.
 *  8. The panel's summary line.
 *  9. Saving a cage: several cameras off (`cornerMajority`), and what the
 *     refusal says (`cornerSaveProblem`).
 *
 * Run: node tests/test-plane-corner-check.mjs
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pd = await import(pathToFileURL(path.join(ROOT, 'pose', 'pose-data.js')).href);
const core = await import(pathToFileURL(path.join(ROOT, 'pose', 'triangulation-core.js')).href);
const cc = await import(pathToFileURL(path.join(ROOT, 'pose', 'plane-corner-check.js')).href);

let passed = 0, failed = 0;
function ok(cond, msg) { if (cond) passed++; else { failed++; console.error('  ✗ ' + msg); } }
function group(name) { console.log('\n• ' + name); }
const near = (a, b, tol) => a && b && a.every((v, i) => Math.abs(v - b[i]) <= tol);

const K = [[800, 0, 320], [0, 800, 240], [0, 0, 1]];
/** A camera at `eye` looking at the world origin, z up (world → camera R, t). */
function lookAt(name, eye, dist) {
    const f = [-eye[0], -eye[1], -eye[2]];
    const n = Math.hypot(...f); const z = f.map(v => v / n);
    let up = [0, 0, 1];
    if (Math.abs(z[2]) > 0.99) up = [0, 1, 0];
    const x = [z[1] * up[2] - z[2] * up[1], z[2] * up[0] - z[0] * up[2], z[0] * up[1] - z[1] * up[0]];
    const xn = Math.hypot(...x); x.forEach((v, i) => { x[i] = v / xn; });
    const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    const R = [x, y, z];
    const t = R.map(row => -(row[0] * eye[0] + row[1] * eye[1] + row[2] * eye[2]));
    return new pd.Camera(name, K, dist || [0, 0, 0, 0, 0], R, t, [640, 480]);
}
const cams = [
    lookAt('top', [0, 0, 1000]),
    lookAt('left', [-900, 200, 500]),
    lookAt('right', [900, -100, 500]),
    lookAt('mid', [100, -950, 450]),
];
const P = [40, -30, 10];
const clickOf = (cam, X, dx, dy) => {
    const p = core.reprojectPointCamera(X, cam);
    return [p[0] + (dx || 0), p[1] + (dy || 0)];
};
const obsOf = (list) => list.map(([cam, dx, dy]) => ({ name: cam.name, camera: cam, xy: clickOf(cam, P, dx, dy) }));

group('1. Cameras that agree');
{
    const c2 = cc.checkCorner(obsOf([[cams[0]], [cams[1]]]));
    ok(c2.views === 2 && c2.agree && c2.off === null, '2 cameras agree');
    ok(near(c2.X, P, 1e-6), 'the corner is where it is: ' + c2.X);
    ok(c2.worst < 1e-6, 'within 0 px: ' + c2.worst);
    const c4 = cc.checkCorner(obsOf([[cams[0], 1, 0], [cams[1], 0, -1.5], [cams[2], 2, 1], [cams[3], -1, 0]]));
    ok(c4.agree && c4.worst > 0.1 && c4.worst <= 12 && c4.off === null, '4 cameras a few px apart agree: ' + c4.worst.toFixed(2));
    const line = cc.cornerLine(0, 'A', c4, ['top', 'left', 'right', 'mid']);
    ok(line.kind === 'fine' && /^Corner 1 \(A\): 4 cameras agree within \d\.\d px$/.test(line.text), line.text);
}

group('2. Under two cameras');
{
    const c1 = cc.checkCorner(obsOf([[cams[0]]]));
    ok(c1.views === 1 && c1.X === null && Number.isNaN(c1.worst) && !c1.agree, 'nothing solved');
    ok(cc.cornerLine(2, 'C', c1, ['top']).text === 'Corner 3 (C): in 1 camera: click it in another', 'asks for another camera');
    const c0 = cc.checkCorner([]);
    ok(cc.cornerLine(0, 'A', c0, []).text === 'Corner 1 (A): in 0 cameras: click it in 2 cameras', 'asks for two');
    ok(cc.cornerLine(0, 'A', c0, []).kind === 'need', 'yellow, not red');
}

group('3. One camera off');
for (const n of [3, 4]) {
    const list = [[cams[0]], [cams[1]], [cams[2]], [cams[3]]].slice(0, n);
    list[n - 1] = [cams[n - 1], 60, 50];   // the last one clicked 78 px off
    const c = cc.checkCorner(obsOf(list));
    const name = cams[n - 1].name;
    ok(!c.agree && c.worst > 12, n + ' cameras: they disagree (' + c.worst.toFixed(1) + ' px)');
    ok(c.off && c.off.name === name, n + ' cameras: ' + name + ' is named (' + (c.off && c.off.name) + ')');
    ok(c.off && near(c.off.X, P, 1e-6), n + ' cameras: the others put it where it is');
    ok(c.off && near(c.off.at, clickOf(cams[n - 1], P), 1e-6), n + ' cameras: its cross is where the corner lands in it');
    ok(c.off && Math.abs(c.off.px - Math.hypot(60, 50)) < 1e-6, n + ' cameras: ' + (c.off && c.off.px.toFixed(2)) + ' px from there');
    const line = cc.cornerLine(1, 'B', c, list.map(l => l[0].name));
    ok(line.kind === 'warn' && line.text === 'Corner 2 (B): ' + name + ' is 78 px from where the others put it: drag its red circle onto its cross there', line.text);
}

group('4. The camera without which the others agree, not the largest error');
{
    // mid's click is off; in the full solve that error is spread, so check
    // the rule does not just blame the camera with the largest residual.
    const obs = obsOf([[cams[0]], [cams[1]], [cams[3], -90, 40]]);
    const X = core.triangulatePointDLT(obs.map(o => o.xy), obs.map(o => o.camera.projectionMatrix));
    const errs = obs.map(o => { const p = core.reprojectPointCamera(X, o.camera); return Math.hypot(p[0] - o.xy[0], p[1] - o.xy[1]); });
    const c = cc.checkCorner(obs);
    ok(c.off && c.off.name === 'mid', 'mid is named (' + (c.off && c.off.name) + '; full-solve errors ' + errs.map(e => e.toFixed(0)) + ')');
}

group('5. Two cameras disagreeing');
{
    const c = cc.checkCorner(obsOf([[cams[0]], [cams[1], 40, 0]]));
    ok(!c.agree && c.off === null, 'red, and no camera named');
    const line = cc.cornerLine(0, 'A', c, ['top', 'left']);
    ok(line.kind === 'warn' && /^Corner 1 \(A\): its cameras \(top, left\) disagree by \d+ px \(at most 12\): is it the same corner in each\?/.test(line.text), line.text);
}

group('6. Two of three off');
{
    const obs = obsOf([[cams[0]], [cams[1], 50, 50], [cams[2], 60, -55]]);
    // Two cameras absorb an offset along their epipolar line, so first check
    // each pair really disagrees.
    const pairs = [[0, 1], [0, 2], [1, 2]].map(([a, b]) => cc.checkCorner([obs[a], obs[b]]));
    ok(pairs.every(p => !p.agree), 'every pair disagrees (' + pairs.map(p => p.worst.toFixed(0)) + ' px)');
    const c = cc.checkCorner(obs);
    ok(!c.agree && c.off === null, 'no camera is named: without any one, the other two still disagree');
}

group('7. Distortion');
{
    const wide = [lookAt('t', [0, 0, 1000], [-0.2, 0.05, 0, 0, 0]), lookAt('l', [-900, 200, 500], [-0.2, 0.05, 0, 0, 0]),
        lookAt('r', [900, -100, 500], [-0.2, 0.05, 0, 0, 0])];
    const Q = [300, 200, 0];   // far from the middle of each picture
    const obs = wide.map(cam => ({ name: cam.name, camera: cam, xy: core.reprojectPointCamera(Q, cam) }));
    const c = cc.checkCorner(obs);
    ok(c.agree && c.worst < 1e-3 && near(c.X, Q, 1e-3), 'distorted clicks agree, the corner where it is (' + c.worst + ')');
}

group('8. The summary line');
{
    const fine = { kind: 'fine', text: 'Corner 1 (A): 2 cameras agree within 1.0 px' };
    const bad = { kind: 'warn', text: 'Corner 2 (B): mid is 80 px from where the others put it: drag its red circle onto its cross there' };
    ok(cc.cornersSummary([fine, fine]).text === 'Not ready: 2 corners so far: a plane needs 3 or more', 'under 3 corners');
    ok(cc.cornersSummary([fine, bad, fine]).text === 'Not ready: ' + bad.text, 'the first corner wrong');
    const r = cc.cornersSummary([fine, fine, fine, fine]);
    ok(r.kind === 'fine' && r.text === 'Ready: the cameras agree on all 4 corners', r.text);
}

group('9. Before a cage is saved: the cameras off may be several');
{
    // Eight cameras round the corner; five clicks moved to where it is now, three left where it was.
    const ring = [0, 1, 2, 3, 4, 5, 6, 7].map(k => lookAt('c' + k,
        [900 * Math.cos(k * Math.PI / 4), 900 * Math.sin(k * Math.PI / 4), 500 + 60 * (k % 3)]));
    const now = [P[0] + 40, P[1], P[2]];
    const obs = ring.map((cam, k) => ({ name: cam.name, camera: cam, xy: clickOf(cam, k < 5 ? now : P) }));
    const single = cc.checkCorner(obs);
    ok(!single.agree && single.off === null, 'one camera alone is not the answer here');
    const m = cc.cornerMajority(obs);
    ok(!m.agree && m.off && m.off.map(o => o.name).join() === 'c5,c6,c7' && near(m.X, now, 1e-3), 'the three stale views are off, the corner where the five put it');
    ok(m.off.every(o => o.px > 12 && near(o.at, clickOf(ring[+o.name.slice(1)], now), 1e-3)), 'each with where the corner lands in it');
    const text = cc.cornerSaveProblem('floor 2', obs);
    ok(/^floor 2: c5, c6, c7 are \d+ px from where the others put it: drag it there, or turn it off in those views \(right click\)$/.test(text), text);
    const one = cc.cornerSaveProblem('A', obsOf([[cams[0]], [cams[1]], [cams[2]], [cams[3], 40, 0]]));
    ok(/^A: mid is \d+ px from where the others put it: drag it there, or turn it off in that view \(right click\)$/.test(one), one);
    ok(cc.cornerSaveProblem('A', obsOf([[cams[0]], [cams[1]], [cams[2]]])) === null, 'cameras that agree: no problem');
    ok(cc.cornerSaveProblem('A', obsOf([[cams[0]]])) === null, 'one camera: nothing to check');
    const two = cc.cornerSaveProblem('A', obsOf([[cams[0]], [cams[1], 40, 0]]));
    ok(/^A: its cameras \(top, left\) disagree by \d+(\.\d)? px \(at most 12\)$/.test(two), 'no majority: they disagree (' + two + ')');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
