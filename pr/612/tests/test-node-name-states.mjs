/**
 * test-node-name-states.mjs — which nodes of a user pose the user has touched
 * (`Instance.isUntouched`, SLEAP's per-point `complete` inverted) and the
 * colour each node's name takes (`nodeNameStyle`, ui/overlays.js), as in
 * SLEAP 1.6.5's `QtNodeLabel.adjustStyle`: hidden grey, complete green, else red.
 *
 *   1. the flag: a prediction that becomes the user's starts untouched; a
 *      touch, a hide or show, and skeleton edits move it correctly; a pose
 *      that never had one costs nothing and is complete wherever placed;
 *   2. the colour rule;
 *   3. a recorded `drawFrameOverlays`: a user pose's names in those colours,
 *      whether selected or not; a reprojection's still white or tinted;
 *   4. the readers: a lazy store row (`lazyRowInstance`) and the eager pooled
 *      writer (`makePooledSioInstances`) round the flag through `complete`.
 * Fails on main: the API and `nodeNameStyle` do not exist, names are white,
 * and every placed point is written complete.
 */
import { pathToFileURL } from 'url';
import path from 'path';

const imp = (p) => import(pathToFileURL(path.resolve(p)).href);
const pd = await imp('pose/pose-data.js');
const ov = await imp('ui/overlays.js');
const lr = await imp('pose/lazy-residency.js');
const lb = await imp('import-export/slp-labels-build.js');

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ✓ ' + msg); } else { failed++; console.log('  ✗ ' + msg); }
};
const J = (x) => JSON.stringify(x);
const { Instance } = pd;

console.log('1. the untouched flag');
{
    const p = new Instance([[1, 1], [2, 2], [3, 3]], 0, 'predicted', 0.9);
    check(!p.anyUntouched() && p.untouchedNodes() === null, 'a pose starts with no node untouched');
    check(!Object.prototype.hasOwnProperty.call(p, '_untouched'), 'and holds no set of its own (costs nothing)');
    check([0, 1, 2].every(k => p.isComplete(k)), 'every placed node is complete');
    p.becomeUser();
    check(p.type === 'user' && J(p.untouchedNodes()) === '[0,1,2]', `a prediction that becomes the user's: every node untouched (${J(p.untouchedNodes())})`);
    check(!p.isComplete(1), 'an untouched node is not complete');
    p.setUntouched(1, false);
    check(J(p.untouchedNodes()) === '[0,2]' && p.isComplete(1), 'touching node 1 makes it complete');
    p.toggleNulled(2);
    check(J(p.untouchedNodes()) === '[0]' && p.nulledNodes.has(2), 'hiding node 2 touches it');
    p.toggleNulled(2);
    check(J(p.untouchedNodes()) === '[0]' && !p.nulledNodes.has(2), 'showing it again leaves it touched');
    p.becomeUser();
    check(J(p.untouchedNodes()) === '[0]', 'becomeUser on a user pose changes nothing');
    const r = new Instance([[1, 1]], 0, 'reprojected', 1);
    r.becomeUser();
    check(r.type === 'reprojected' && !r.anyUntouched(), 'becomeUser leaves a non-prediction alone');

    const a = new Instance([[1, 1], [2, 2], null], 0, 'user', 1);
    a.markAllUntouched();
    check(!a.isComplete(2), 'an absent node is never complete');
    a.insertNodeAt(1);
    check(J(a.untouchedNodes()) === '[0,2,3]', `a node added to the skeleton slots in touched (${J(a.untouchedNodes())})`);
    a.removeNodeAt(0);
    check(J(a.untouchedNodes()) === '[1,2]', `removing a node shifts the rest (${J(a.untouchedNodes())})`);

    const big = new Instance(new Array(40).fill(0).map((_, k) => [k, k]), 0, 'predicted', 1);
    big.becomeUser();
    big.setUntouched(35, false);
    check(big.untouchedNodes().length === 39 && !big.isUntouched(35) && big.isUntouched(39), 'a 40-node pose keeps every bit');
    const fresh = new Instance(new Array(40).fill(0).map((_, k) => [k, k]), 0, 'user', 1);
    fresh.setUntouched(38, true);
    check(J(fresh.untouchedNodes()) === '[38]', 'one node of 40 untouched from none');

    const src = new Instance([[5, 5], [6, 6], [7, 7]], 0, 'user', 1);
    src.setUntouchedNodes([2]);
    const m = new Instance([[0, 0], [0, 0], [0, 0]], 0, 'user', 1);
    m.adoptPointsFrom(src);
    check(J(m.untouchedNodes()) === '[2]', 'a member adopting its row takes its untouched nodes');
    m.setUntouched(2, false);
    check(J(src.untouchedNodes()) === '[2]', 'touching it does not write through to the row it adopted');
    m.setPointsFrom([[1, 1], [2, 2]]);
    check(!m.anyUntouched(), 'a new node count clears the flag');
}

console.log('2. the colour rule (SLEAP 1.6.5)');
{
    const u = new Instance([[1, 1], [2, 2], [3, 3], [4, 4]], 0, 'user', 1);
    u.setUntouchedNodes([1]);
    u.setOccluded(3, true);
    const s0 = ov.nodeNameStyle(u, 0, false, '#ffffff');
    const s1 = ov.nodeNameStyle(u, 1, false, '#ffffff');
    const s2 = ov.nodeNameStyle(u, 2, true, '#ffffff');
    const s3 = ov.nodeNameStyle(u, 3, false, '#ffffff');
    check(s0.color === '#50c29f' && s0.font === 'bold' && !s0.hidden, `touched: green (80,194,159), bold (${J(s0)})`);
    check(s1.color === '#e82d20' && s1.font === 'normal', `not yet touched: red (232,45,32), not bold (${J(s1)})`);
    check(s2.color === '#808080' && s2.hidden && /italic/.test(s2.font), `hidden: grey (128,128,128), italic (${J(s2)})`);
    check(s3.color === '#808080' && s3.hidden, 'placed but not visible: grey too');
    const rp = new Instance([[1, 1]], 0, 'reprojected', 1);
    check(ov.nodeNameStyle(rp, 0, false, '#abcdef').color === '#abcdef', 'a reprojection keeps the colour it is given');
    check(ov.nodeNameStyle(rp, 0, true, '#abcdef').color === '#888888', 'and its hidden nodes stay grey');
}

console.log('3. drawn: a user pose\'s names, selected or not');
{
    const fills = [];
    const base = {
        canvas: { width: 640, height: 480 }, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1,
        globalAlpha: 1, font: '11px sans-serif',
        measureText: (t) => ({ width: String(t).length * 6 }),
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        getLineDash: () => [], setLineDash() {},
        createLinearGradient: () => ({ addColorStop() {} }),
    };
    const ctx = new Proxy(base, {
        get: (t, k) => (k === 'fillText' ? (txt) => fills.push({ text: String(txt), color: t.fillStyle, font: t.font })
            : k in t ? t[k] : () => undefined),
        set: (t, k, v) => { t[k] = v; return true; },
    });
    const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
    const cams = [new pd.Camera('cam1', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
    const NODES = ['nose', 'head', 'tail'];
    const sk = new pd.Skeleton('mouse', NODES, [[0, 1], [1, 2]]);
    const sess = new pd.Session(cams, sk, ['mouse_1']);
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const inst = new Instance([[200, 200], [260, 240], [320, 300]], 0, 'user', 1);
    inst.setUntouchedNodes([0]);
    inst.nulledNodes = new Set([2]);
    fg.addInstance('cam1', inst);
    const g = new pd.InstanceGroup(1, 0);
    g.addInstance('cam1', inst);
    sess.instanceGroups.set(0, [g]);
    const DRAW = {
        showDetected: true, showReprojected: false, showErrors: false,
        userOpts: { nodeSize: 4, lineWidth: 2, labelSize: 11, alpha: 1, showLabels: true },
        nodeSize: 4, videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
        hoveredNode: null, assignmentSelectedIds: [], assignmentMode: false, frameIdx: 0,
        showUnlinkedBadge: false, unlinkedInstances: [], dragInfo: null,
    };
    for (const selected of [false, true]) {
        fills.length = 0;
        ov.drawFrameOverlays(ctx, 'cam1', fg, [g], sess, Object.assign({}, DRAW, { selectedInstanceGroup: selected ? g : null }));
        const by = {};
        for (const f of fills) if (NODES.includes(f.text)) by[f.text] = f;
        const what = selected ? 'selected' : 'not selected';
        check(by.nose && by.nose.color === '#e82d20' && !/bold/.test(by.nose.font), `${what}: untouched nose red (${J(by.nose)})`);
        check(by.head && by.head.color === '#50c29f' && /bold/.test(by.head.font), `${what}: touched head green (${J(by.head)})`);
        check(by.tail && by.tail.color === '#808080' && /italic/.test(by.tail.font), `${what}: hidden tail grey italic (${J(by.tail)})`);
    }

    // An ungrouped user pose goes through `drawUnlinkedInstances`' painter.
    fills.length = 0;
    const loose = new Instance([[100, 100], [140, 130], [180, 160]], null, 'user', 1);
    loose.setUntouchedNodes([2]);
    const fg2 = new pd.FrameGroup(0);
    ov.drawFrameOverlays(ctx, 'cam1', fg2, [], sess, Object.assign({}, DRAW, {
        selectedInstanceGroup: null, unlinkedInstances: [new pd.UnlinkedInstance(loose, 'cam1')] }));
    const ul = {};
    for (const f of fills) if (NODES.includes(f.text)) ul[f.text] = f.color;
    check(ul.nose === '#50c29f' && ul.tail === '#e82d20', `an ungrouped user pose: the same colours (${J(ul)})`);
}

console.log('4. through the file\'s `complete`');
{
    const d = { points: [[1, 1], [2, 2], [3, 3]], occluded: [false, false, false], type: 'user', untouched: [0, 2] };
    const u = lr.lazyRowInstance(d, 0);
    check(J(u.untouchedNodes()) === '[0,2]', `a lazy user row's untouched nodes (${J(u.untouchedNodes())})`);
    const pr = lr.lazyRowInstance(Object.assign({}, d, { type: 'predicted' }), 0);
    check(!pr.anyUntouched(), 'a prediction\'s flag is not read');
    const m = new Instance(3, 0, 'user', 1);
    lr.adoptMemberRow(m, u);
    check(J(m.untouchedNodes()) === '[0,2]', 'a lazy group member takes its row\'s');

    class Base { constructor(o) { this.points = o.points; } }
    class Pred extends Base {}
    const make = lb.makePooledSioInstances({ Instance: Base, PredictedInstance: Pred }, {}, 3);
    const w = new Instance([[1, 1], [2, 2], null], 0, 'user', 1);
    w.setUntouchedNodes([1]);
    const out = make(w, null);
    check(J(Array.from(out._complete)) === '[1,0,0]', `the eager writer: touched 1, untouched 0, absent 0 (${J(Array.from(out._complete))})`);
    const plain = make(new Instance([[1, 1], [2, 2], [3, 3]], 0, 'user', 1), null);
    check(J(Array.from(plain._complete)) === '[1,1,1]', 'a pose with none: every placed node 1, as before');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
