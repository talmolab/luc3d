/**
 * test-pose-node-shade.mjs — a pose's nodes are drawn a darker shade of its
 * colour than its lines, so nodes stand out from edges (`ui/overlays.js`,
 * `POSE_NODE_SHADE`). The shade is the default 'dark' one: the same as the
 * default node trail and the reprojections' "Dark" node colour, i.e.
 * `trailColor(colour, 'dark')`.
 *
 * Draws a frame (`drawFrameOverlays`) with a grouped labelled pose, a grouped
 * prediction and an ungrouped labelled pose, on a context that records the
 * colour of every fill and stroke, and checks (§5: also the drag preview of a
 * selected pose, and that it draws no ring round the dragged node):
 *   - nodes (filled circles, or a prediction's stroked x's) are in the dark
 *     shade of the pose's colour;
 *   - its lines are in the pose's colour itself;
 *   - the dark shade is darker than the line colour, same hue.
 * overlays.js imports only import-free modules, so it loads under Node.
 */
import { pathToFileURL } from 'url';
import path from 'path';

const ov = await import(pathToFileURL(path.resolve('ui/overlays.js')).href);
const pd = await import(pathToFileURL(path.resolve('pose/pose-data.js')).href);

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ✓ ' + msg); } else { failed++; console.log('  ✗ ' + msg); }
};

/** Records each fill (with whether its path held a circle) and each stroke. */
function paintLog() {
    let arcs = 0, lines = 0;
    const log = { fills: [], strokes: [] };
    const base = {
        canvas: { width: 640, height: 480 }, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1,
        globalAlpha: 1, font: '10px sans-serif',
        measureText: (t) => ({ width: String(t).length * 6 }),
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        getLineDash: () => [], setLineDash() {},
        createLinearGradient: () => ({ addColorStop() {} }),
        beginPath() { arcs = 0; lines = 0; },
        arc() { arcs++; }, lineTo() { lines++; },
        fill() { log.fills.push({ colour: String(base.fillStyle).toLowerCase(), circle: arcs > 0 }); },
        stroke() { log.strokes.push({ colour: String(base.strokeStyle).toLowerCase(), circle: arcs > 0, lines }); },
    };
    const ctx = new Proxy(base, {
        get: (t, k) => (k in t ? t[k] : () => undefined),
        set: (t, k, v) => { t[k] = v; return true; },
    });
    return { ctx, log };
}

const lum = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return 0.299 * (n >> 16 & 255) + 0.587 * (n >> 8 & 255) + 0.114 * (n & 255);
};

const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
const cams = [new pd.Camera('cam1', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
const sk = new pd.Skeleton('sk', ['nose', 'head', 'tail'], [[0, 1], [1, 2]]);
const pts = [[200, 200], [240, 220], [300, 260]];

const frame = (kind) => {
    const sess = new pd.Session(cams, sk, ['track_0']);
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const inst = new pd.Instance(pts.map(p => p.slice()), 0, kind === 'predicted' ? 'predicted' : 'user', 1);
    let group = null, unlinked = [];
    if (kind === 'ungrouped') {
        unlinked = [new pd.UnlinkedInstance(inst, 'cam1')];
    } else {
        fg.addInstance('cam1', inst);
        group = new pd.InstanceGroup(1, 0);
        group.addInstance('cam1', inst);
        sess.instanceGroups.set(0, [group]);
    }
    const { ctx, log } = paintLog();
    ov.drawFrameOverlays(ctx, 'cam1', fg, group ? [group] : [], sess, {
        showDetected: true, showReprojected: false, showErrors: false, showLabels: false,
        nodeSize: 5, videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
        selectedInstanceGroup: null, hoveredNode: null, dragInfo: null,
        unlinkedInstances: unlinked, assignmentSelectedIds: [], assignmentMode: false, frameIdx: 0,
        showUnlinkedBadge: false,
    });
    return { log, sess, group, inst };
};

console.log('1. a grouped labelled pose');
{
    const { log, sess, group } = frame('user');
    const colour = ov.getGroupColor(group, sess, false, 0, 'cam1').toLowerCase();
    const dark = ov.trailColor(colour, 'dark').toLowerCase();
    const nodeFills = log.fills.filter(f => f.circle).map(f => f.colour);
    const edgeStrokes = log.strokes.filter(s => !s.circle && s.lines > 0).map(s => s.colour);
    check(nodeFills.length === pts.length && nodeFills.every(c => c === dark),
        `its ${pts.length} nodes are the dark shade ${dark} of its colour ${colour} (got ${JSON.stringify(nodeFills)})`);
    check(edgeStrokes.length > 0 && edgeStrokes.every(c => c === colour),
        `its lines stay ${colour} (got ${JSON.stringify(edgeStrokes)})`);
    check(lum(dark) < lum(colour) * 0.75, `the node shade is clearly darker (${lum(dark).toFixed(0)} vs ${lum(colour).toFixed(0)})`);
}

console.log('2. a grouped prediction (x-shaped nodes, stroked)');
{
    const { log, sess, group } = frame('predicted');
    const base = ov.getGroupColor(group, sess, false, 0, 'cam1');
    const nodeColour = ov.trailColor(ov.desaturateColor(base, 0.2), 'dark').toLowerCase();
    const edgeColour = ov.desaturateColor(base, 0.4).toLowerCase();
    const strokes = log.strokes.map(s => s.colour);
    check(strokes.filter(c => c === nodeColour).length >= pts.length,
        `its nodes are the dark shade ${nodeColour} (got ${JSON.stringify([...new Set(strokes)])})`);
    check(strokes.includes(edgeColour), `its lines stay ${edgeColour}`);
}

console.log('3. an ungrouped labelled pose');
{
    const { log, sess, inst } = frame('ungrouped');
    const colour = ov.unlinkedBaseColor(inst, 0, sess, 'cam1', false, 0).toLowerCase();
    const dark = ov.trailColor(colour, 'dark').toLowerCase();
    const nodeFills = log.fills.filter(f => f.circle).map(f => f.colour);
    const strokes = log.strokes.filter(s => !s.circle).map(s => s.colour);
    check(nodeFills.length === pts.length && nodeFills.every(c => c === dark),
        `its nodes are the dark shade ${dark} of ${colour} (got ${JSON.stringify(nodeFills)})`);
    check(strokes.length > 0 && strokes.every(c => c === colour), `its lines stay ${colour} (got ${JSON.stringify([...new Set(strokes)])})`);
}

console.log('5. the drag preview of a selected pose');
{
    const sess = new pd.Session(cams, sk, ['track_0']);
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const inst = new pd.Instance(pts.map(p => p.slice()), 0, 'user', 1);
    fg.addInstance('cam1', inst);
    const group = new pd.InstanceGroup(1, 0);
    group.addInstance('cam1', inst);
    sess.instanceGroups.set(0, [group]);
    const draw = (dragInfo) => {
        const { ctx, log } = paintLog();
        ov.drawFrameOverlays(ctx, 'cam1', fg, [group], sess, {
            showDetected: true, showReprojected: false, showErrors: false, showLabels: false,
            nodeSize: 5, videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
            selectedInstanceGroup: group, hoveredNode: null, dragInfo,
            unlinkedInstances: [], assignmentSelectedIds: [], assignmentMode: false, frameIdx: 0,
        });
        return log;
    };
    const colour = ov.getGroupColor(group, sess, false, 0, 'cam1').toLowerCase();
    const dark = ov.trailColor(colour, 'dark').toLowerCase();
    const still = draw(null);
    const dragging = draw({ viewName: 'cam1', nodeIdx: 1, currentPos: [260, 240] });
    // The preview's fills are the ones a drag adds.
    const previewFills = dragging.fills.slice(still.fills.length).filter(f => f.circle).map(f => f.colour);
    check(previewFills.length === pts.length && previewFills.every(c => c === dark),
        `its ${pts.length} nodes are the dark shade ${dark} (got ${JSON.stringify(previewFills)})`);
    const previewLines = dragging.strokes.slice(still.strokes.length).filter(s => !s.circle && s.lines > 0).map(s => s.colour);
    check(previewLines.length > 0 && previewLines.every(c => c === colour),
        `its lines stay ${colour} (got ${JSON.stringify([...new Set(previewLines)])})`);
    // No ring round the dragged node: it covered the spot being placed (the
    // magnifier shows where the node is).
    const previewRings = dragging.strokes.slice(still.strokes.length).filter(s => s.circle);
    check(previewRings.length === 0,
        `no ring round the dragged node (got ${previewRings.length}: ${JSON.stringify(previewRings.map(r => r.colour))})`);
}

console.log('4. the shade is the reprojections\' "Dark" node colour');
{
    check(ov.POSE_NODE_SHADE === 'dark' && ov.POSE_NODE_SHADE === ov.DEFAULT_TRAIL_SHADE,
        `POSE_NODE_SHADE is the default trail shade 'dark' (got ${ov.POSE_NODE_SHADE})`);
    check(typeof ov.poseNodeColor === 'function' && ov.poseNodeColor('#ff6b6b') === ov.trailColor('#ff6b6b', 'dark'),
        'poseNodeColor(c) is trailColor(c, \'dark\')');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
