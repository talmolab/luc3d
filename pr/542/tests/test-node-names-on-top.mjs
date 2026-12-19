/**
 * test-node-names-on-top.mjs — node names are painted after every node, so no
 * node covers a name (`ui/overlays.js`, `drawFrameOverlays`' name layer).
 *
 * The owner saw white names "printing behind the dark blue nodes" while
 * dragging: each pose painted its names right after its own nodes, and then
 * the drag preview (step 7) repainted every node of the dragged pose on top.
 * A pose drawn later (another grouped pose, an ungrouped one in step 4b)
 * covered earlier poses' names the same way.
 *
 * A recording context logs, in order, each filled circle (a node) and each
 * fillText; the checks compare the last node with the first name.
 */
import { pathToFileURL } from 'url';
import path from 'path';

const ov = await import(pathToFileURL(path.resolve('ui/overlays.js')).href);
const pd = await import(pathToFileURL(path.resolve('pose/pose-data.js')).href);

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ✓ ' + msg); } else { failed++; console.log('  ✗ ' + msg); }
};

function recorder() {
    let arcs = 0;
    const ops = [];
    const base = {
        canvas: { width: 640, height: 480 }, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1,
        globalAlpha: 1, font: '11px sans-serif',
        measureText: (t) => ({ width: String(t).length * 6 }),
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        getLineDash: () => [], setLineDash() {},
        createLinearGradient: () => ({ addColorStop() {} }),
        beginPath() { arcs = 0; }, arc() { arcs++; },
        fill() { if (arcs > 0) ops.push({ kind: 'node' }); },
        fillText(t) { ops.push({ kind: 'text', text: String(t) }); },
    };
    const ctx = new Proxy(base, {
        get: (t, k) => (k in t ? t[k] : () => undefined),
        set: (t, k, v) => { t[k] = v; return true; },
    });
    return { ctx, ops };
}

const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
const cams = [new pd.Camera('cam1', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
const NODES = ['nose', 'head', 'neck', 'back', 'tail_base'];
const sk = new pd.Skeleton('mouse', NODES, [[0, 1], [1, 2], [2, 3], [3, 4]]);
const A = [[230, 170], [265, 205], [300, 245], [330, 295], [350, 350]];
const B = A.map(([x, y]) => [x + 20, y + 10]);
const DRAW = {
    showDetected: true, showReprojected: false, showErrors: false,
    userOpts: { nodeSize: 4, lineWidth: 2, labelSize: 11, alpha: 1, showLabels: true },
    nodeSize: 4, videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
    hoveredNode: null, assignmentSelectedIds: [], assignmentMode: false, frameIdx: 0,
    showUnlinkedBadge: false,
};
const order = (ops, what) => {
    const nodes = ops.map((o, i) => o.kind === 'node' ? i : -1).filter(i => i >= 0);
    const names = ops.map((o, i) => o.kind === 'text' && NODES.includes(o.text) ? i : -1).filter(i => i >= 0);
    check(nodes.length > 0 && names.length > 0, `${what}: nodes and names drawn (${nodes.length} nodes, ${names.length} names)`);
    const lastNode = Math.max(...nodes), firstName = Math.min(...names);
    check(firstName > lastNode,
        `${what}: every name is painted after every node (first name at step ${firstName}, last node at ${lastNode})`);
};
const groupOf = (sess, fg, pts, id) => {
    const inst = new pd.Instance(pts.map(p => p.slice()), 0, 'user', 1);
    fg.addInstance('cam1', inst);
    const g = new pd.InstanceGroup(id, 0);
    g.addInstance('cam1', inst);
    return g;
};

console.log('1. dragging a node of a selected pose');
{
    const sess = new pd.Session(cams, sk, ['mouse_1']);
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const g = groupOf(sess, fg, A, 1);
    sess.instanceGroups.set(0, [g]);
    const { ctx, ops } = recorder();
    ov.drawFrameOverlays(ctx, 'cam1', fg, [g], sess, Object.assign({}, DRAW, {
        selectedInstanceGroup: g, unlinkedInstances: [],
        dragInfo: { viewName: 'cam1', nodeIdx: 2, currentPos: [320, 240] },
    }));
    order(ops, 'drag preview');
}

console.log('2. two grouped poses overlapping');
{
    const sess = new pd.Session(cams, sk, ['mouse_1', 'mouse_2']);
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const g1 = groupOf(sess, fg, A, 1), g2 = groupOf(sess, fg, B, 2);
    sess.instanceGroups.set(0, [g1, g2]);
    const { ctx, ops } = recorder();
    ov.drawFrameOverlays(ctx, 'cam1', fg, [g1, g2], sess, Object.assign({}, DRAW, {
        selectedInstanceGroup: null, dragInfo: null, unlinkedInstances: [],
    }));
    order(ops, 'two grouped poses');
}

console.log('3. an ungrouped pose over a grouped one');
{
    const sess = new pd.Session(cams, sk, ['mouse_1']);
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const g = groupOf(sess, fg, A, 1);
    sess.instanceGroups.set(0, [g]);
    const loose = new pd.Instance(B.map(p => p.slice()), 0, 'user', 1);
    const { ctx, ops } = recorder();
    ov.drawFrameOverlays(ctx, 'cam1', fg, [g], sess, Object.assign({}, DRAW, {
        selectedInstanceGroup: null, dragInfo: null,
        unlinkedInstances: [new pd.UnlinkedInstance(loose, 'cam1')],
    }));
    order(ops, 'grouped + ungrouped');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
