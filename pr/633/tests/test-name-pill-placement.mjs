/**
 * test-name-pill-placement.mjs — a pose's track-name pill does not cover its
 * node names (`ui/overlays.js`, `poseNamePillAnchor`).
 *
 * The pill used to sit just above the pose's first node, where that node's
 * name also goes (`computeLabelOffset` puts a name above its node when the
 * skeleton leaves room there), so the two overlapped, e.g. "mouse_1" over
 * "nose". It now goes below the pose, at its left, as SLEAP 1.6.5 puts its
 * track label (`QtInstance.updateBox`).
 *
 * Sections:
 *   1. grouped poses drawn by `drawFrameOverlays` with node names on: the
 *      pill overlaps no node name and sits below every node;
 *   2. the same for an ungrouped pose (`drawUnlinkedInstances`);
 *   3. on a rotated view the anchor is below and left of the pose on SCREEN
 *      (in the upright frame the pill is drawn in);
 *   4. no node's name covers its own node (§1 and §2's poses): the owner
 *      asked that the text not occlude the node. SLEAP's placement alone put
 *      the corner of a name whose gap points down-right on its node
 *      ("tail_base" in the drag picture).
 *
 * A recording context notes each fillText (text, position, font size) and
 * each roundRect (the pill); nothing else is drawn. Unrotated views use no
 * transform, so the positions are canvas positions.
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
    let arcs = [];
    const log = { texts: [], pills: [], dots: [] };
    const base = {
        canvas: { width: 640, height: 480 }, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1,
        globalAlpha: 1, font: '11px sans-serif',
        measureText: (t) => ({ width: String(t).length * fontPx(base.font) * 0.6 }),
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        getLineDash: () => [], setLineDash() {},
        createLinearGradient: () => ({ addColorStop() {} }),
        fillText(t, x, y) { log.texts.push({ text: String(t), x, y, size: fontPx(base.font), width: base.measureText(t).width }); },
        roundRect(x, y, w, h) { log.pills.push({ x0: x, y0: y, x1: x + w, y1: y + h }); },
        beginPath() { arcs = []; },
        arc(x, y, r) { arcs.push({ x, y, r }); },
        fill() { for (const a of arcs) log.dots.push(a); },
    };
    const ctx = new Proxy(base, {
        get: (t, k) => (k in t ? t[k] : () => undefined),
        set: (t, k, v) => { t[k] = v; return true; },
    });
    return { ctx, log };
}
function fontPx(font) { const m = /(\d+(?:\.\d+)?)px/.exec(font); return m ? +m[1] : 11; }
const overlaps = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
// A name drawn textBaseline 'bottom', textAlign 'left' at (x, y).
const nameBox = (t) => ({ x0: t.x, y0: t.y - t.size, x1: t.x + t.width, y1: t.y });

const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
const cams = [new pd.Camera('cam1', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
const NODES = ['nose', 'head', 'neck', 'back', 'tail_base'];
const sk = new pd.Skeleton('mouse', NODES, [[0, 1], [1, 2], [2, 3], [3, 4]]);
const POSES = {
    'nose at the top (the overlap that was seen)': [[230, 170], [265, 205], [300, 245], [330, 295], [350, 350]],
    'nose at the bottom': [[350, 350], [330, 295], [300, 245], [265, 205], [230, 170]],
    'lying across': [[150, 240], [210, 236], [270, 244], [330, 238], [390, 242]],
    'bent back on itself': [[300, 200], [340, 230], [330, 280], [290, 300], [260, 260]],
};
const DRAW = {
    showDetected: true, showReprojected: false, showErrors: false,
    userOpts: { nodeSize: 4, lineWidth: 2, labelSize: 11, alpha: 1, showLabels: true },
    nodeSize: 4, videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
    selectedInstanceGroup: null, hoveredNode: null, dragInfo: null,
    assignmentSelectedIds: [], assignmentMode: false, frameIdx: 0, showUnlinkedBadge: false,
};

const covered = [];   // §4, filled by judge
const judge = (what, log, pts) => {
    // §4: each name's box against its own node's dot (the largest filled
    // circle drawn at that node, plus the name's outline).
    const nameTexts = log.texts.filter(t => NODES.includes(t.text));
    for (const t of nameTexts) {
        const [nx, ny] = pts[NODES.indexOf(t.text)];
        const r = Math.max(0, ...log.dots.filter(d => Math.hypot(d.x - nx, d.y - ny) < 0.01).map(d => d.r));
        const b = nameBox(t);
        const cx = Math.min(Math.max(nx, b.x0), b.x1), cy = Math.min(Math.max(ny, b.y0), b.y1);
        const dist = Math.hypot(cx - nx, cy - ny);
        covered.push({ what, name: t.text, ok: r > 0 && dist >= r, dist, r });
    }
    const pill = log.pills[0];
    const names = log.texts.filter(t => NODES.includes(t.text)).map(nameBox);
    check(log.pills.length === 1 && names.length === NODES.length,
        `${what}: one pill and ${NODES.length} node names drawn (got ${log.pills.length} and ${names.length})`);
    if (!pill) return;
    const hit = names.filter(n => overlaps(n, pill));
    check(hit.length === 0, `${what}: the pill covers no node name` +
        (hit.length ? ` (pill ${JSON.stringify(pill)}, names ${JSON.stringify(hit)})` : ''));
    const lowest = Math.max(...pts.map(p => p[1]));
    check(pill.y0 > lowest + 4, `${what}: the pill sits below every node (top ${pill.y0.toFixed(1)}, lowest node ${lowest})`);
};

console.log('1. a grouped pose with its node names');
for (const [what, pts] of Object.entries(POSES)) {
    const sess = new pd.Session(cams, sk, ['mouse_1']);
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const inst = new pd.Instance(pts.map(p => p.slice()), 0, 'user', 1);
    fg.addInstance('cam1', inst);
    const group = new pd.InstanceGroup(1, 0);
    group.addInstance('cam1', inst);
    sess.instanceGroups.set(0, [group]);
    const { ctx, log } = recorder();
    ov.drawFrameOverlays(ctx, 'cam1', fg, [group], sess, Object.assign({}, DRAW, { unlinkedInstances: [] }));
    judge(what, log, pts);
}

console.log('2. an ungrouped pose with its node names');
for (const [what, pts] of Object.entries(POSES)) {
    const sess = new pd.Session(cams, sk, ['mouse_1']);
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const inst = new pd.Instance(pts.map(p => p.slice()), 0, 'user', 1);
    const { ctx, log } = recorder();
    ov.drawFrameOverlays(ctx, 'cam1', fg, [], sess,
        Object.assign({}, DRAW, { unlinkedInstances: [new pd.UnlinkedInstance(inst, 'cam1')] }));
    judge(what, log, pts);
}

console.log('4. no name covers its own node (the poses above)');
{
    const bad = covered.filter(c => !c.ok);
    check(covered.length === 2 * Object.keys(POSES).length * NODES.length,
        `every name of every pose was measured (${covered.length})`);
    check(bad.length === 0, `no name's box reaches its node's dot` +
        (bad.length ? `: ${bad.map(c => `${c.what} / ${c.name} (${c.dist.toFixed(1)} px from the centre, dot ${c.r})`).join('; ')}` : ''));
}

console.log('3. a rotated view: below and left on screen');
{
    const pts = POSES['nose at the top (the overlap that was seen)'].map(([x, y]) => ({ x, y }));
    const ok = typeof ov.poseNamePillAnchor === 'function';
    check(ok, 'poseNamePillAnchor is exported');
    for (const deg of [0, 90, 180, -90, 30]) {
        if (!ok) break;
        const rad = -deg * Math.PI / 180;      // uprightLabelRadians for a view at `deg`
        const pad = 12;
        const a = ov.poseNamePillAnchor(pts, rad, pad);
        // The upright frame's coordinates (what the user sees as right, down).
        const c = Math.cos(rad), s = Math.sin(rad);
        const up = (p) => ({ u: p.x * c + p.y * s, v: -p.x * s + p.y * c });
        const A = up(a), P = pts.map(up);
        const maxV = Math.max(...P.map(p => p.v)), minU = Math.min(...P.map(p => p.u));
        check(Math.abs(A.v - (maxV + pad)) < 1e-9 && Math.abs(A.u - (minU - pad)) < 1e-9,
            `view at ${deg}°: the anchor is ${pad} px below the lowest node and left of the leftmost, on screen`);
    }
    if (ok) check(ov.poseNamePillAnchor([null, null], 0, 5) === null, 'no placed node: no anchor');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
