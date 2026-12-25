/**
 * test-selection-no-rings.mjs — a selected pose draws no rings around its
 * nodes (`ui/overlays.js`).
 *
 * Two kinds of ring used to circle nodes and cover what was around them:
 *   - a grouped pose's last-clicked node got a white ring at 2x and another
 *     at 2.5x the node's size (the white repaint `drawSelectionHighlight`,
 *     since removed);
 *   - every node of an ungrouped pose selected for grouping got an amber
 *     ring at 2x (`drawUnlinkedInstances`).
 * The owner had both removed. A grouped selected pose keeps its own colours,
 * with a dashed box round it in that colour, as SLEAP 1.6.5 draws a selection
 * (section 3); so do the group Edit Group edits (4) and a selected
 * reprojection (5). An ungrouped pose selected for grouping is drawn in amber,
 * opaque, with lines twice as thick (the owner's choice in place of the
 * rings, so amber-like track colours still show it).
 *
 * A recording canvas context notes every circle that is STROKED (a ring);
 * circles that are filled (nodes, glows, the "?" badge's disc) are fine.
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

/** A 2D context that records the circles each stroke() draws. */
function recordingContext(w = 640, h = 480) {
    let path = [];
    const ctx = {
        canvas: { width: w, height: h },
        strokedCircles: [], filledCircles: 0, strokeStyles: [], lineStrokes: [], lineWidth: 1,
        save() {}, restore() {}, setTransform() {}, translate() {}, rotate() {}, scale() {},
        setLineDash() {}, clip() {}, rect() {}, strokeRect() {}, fillRect() {}, clearRect() {},
        fillText() {}, strokeText() {}, closePath() {}, quadraticCurveTo() {}, bezierCurveTo() {},
        measureText(t) { return { width: String(t).length * 6 }; },
        beginPath() { path = []; },
        moveTo() {}, lineTo() {},
        arc(x, y, r) { path.push({ x, y, r }); },
        ellipse(x, y, rx) { path.push({ x, y, r: rx }); },
        fill() { ctx.filledCircles += path.length; },
        stroke() {
            for (const c of path) ctx.strokedCircles.push({ ...c, style: ctx.strokeStyle });
            if (!path.length) ctx.lineStrokes.push(ctx.lineWidth);
        },
        getTransform() { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; },
        createLinearGradient() { return { addColorStop() {} }; },
    };
    return ctx;
}

const skeleton = { nodes: ['nose', 'head', 'tail'], edges: [[0, 1], [1, 2]] };
const points = [[200, 200], [240, 220], [300, 260]];

console.log('1. a selected grouped pose');
{
    const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
    const cams = [new pd.Camera('cam1', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
    const sess = new pd.Session(cams, new pd.Skeleton('sk', skeleton.nodes, skeleton.edges), ['track_0']);
    const fg = new pd.FrameGroup(0);
    const inst = new pd.Instance(points.map(p => p.slice()), 0, 'user', 1);
    fg.addInstance('cam1', inst);
    sess.addFrameGroup(fg);
    const group = new pd.InstanceGroup(1, 0);
    group.addInstance('cam1', inst);
    sess.instanceGroups.set(0, [group]);
    // The recording context, with a no-op for anything else asked of it.
    const rec = recordingContext();
    const ctx = new Proxy(rec, {
        get: (t, k) => (k in t ? t[k] : () => undefined),
        set: (t, k, v) => { t[k] = v; return true; },
    });
    ov.drawFrameOverlays(ctx, 'cam1', fg, [group], sess, {
        showDetected: true, showReprojected: false, showErrors: false, showLabels: false,
        nodeSize: 5, videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
        selectedInstanceGroup: group, hoveredNode: null, dragInfo: null,
        unlinkedInstances: [], assignmentSelectedIds: [], assignmentMode: false, frameIdx: 0,
    });
    check(rec.strokedCircles.length === 0,
        `no ring is stroked round its nodes (got ${JSON.stringify(rec.strokedCircles.map(c => c.r))})`);
    check(rec.filledCircles >= points.length, `its nodes are still drawn (${rec.filledCircles} filled circles)`);
}

console.log('2. an ungrouped pose selected for grouping');
{
    const inst = new pd.Instance(points.map(p => p.slice()), 0, 'user', 1);
    const ul = new pd.UnlinkedInstance(inst, 'camA');
    const draw = (selectedIds) => {
        const ctx = recordingContext();
        ov.drawUnlinkedInstances(ctx, [ul], skeleton, {
            nodeSize: 5, lineWidth: 2, assignmentSelectedIds: selectedIds,
            videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
        });
        return ctx;
    };
    const plain = draw([]);
    const selected = draw([ul.id]);
    check(selected.strokedCircles.length === 0,
        `selected: no ring is stroked round its nodes (got ${selected.strokedCircles.length})`);
    check(selected.strokedCircles.length === plain.strokedCircles.length,
        'selected draws as many stroked circles as unselected');
    check(selected.filledCircles === plain.filledCircles && selected.filledCircles >= points.length,
        `its nodes are still drawn (${selected.filledCircles} filled circles)`);
    // In the rings' place (the owner's choice): its lines twice as thick.
    const wPlain = Math.max(...plain.lineStrokes), wSel = Math.max(...selected.lineStrokes);
    check(plain.lineStrokes.length > 0 && wSel === wPlain * ov.ASSIGN_SELECTED_EDGE_SCALE && wSel > wPlain,
        `selected: its lines are ${ov.ASSIGN_SELECTED_EDGE_SCALE}x as thick (${wPlain} -> ${wSel})`);
}

console.log('3. a selected pose keeps its colours, with a dashed box (as in SLEAP 1.6.5); 4. so does the group in Edit Group mode');
{
    const WHITE = /^(#fff(fff)?|white|rgba?\(\s*255\s*,\s*255\s*,\s*255\b)/i;
    // A context that records the colour of every fill and stroke, and every
    // strokeRect with its dash; anything else it is asked to do is a no-op.
    const paintLog = () => {
        let dash = [];
        const log = { fills: [], strokes: [], rects: [] };
        const base = {
            canvas: { width: 640, height: 480 }, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1,
            globalAlpha: 1, font: '10px sans-serif',
            measureText: (t) => ({ width: String(t).length * 6 }),
            getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
            getLineDash: () => dash.slice(),
            setLineDash: (d) => { dash = d.slice(); },
            createLinearGradient: () => ({ addColorStop() {} }),
            fill() { log.fills.push(String(base.fillStyle)); },
            stroke() { log.strokes.push(String(base.strokeStyle)); },
            strokeRect() { log.rects.push({ style: String(base.strokeStyle), dashed: dash.length > 0 }); },
        };
        const ctx = new Proxy(base, {
            get: (t, k) => (k in t ? t[k] : () => undefined),
            set: (t, k, v) => { t[k] = v; return true; },
        });
        return { ctx, log };
    };
    const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
    const cams = [new pd.Camera('cam1', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
    for (const type of ['user', 'predicted']) {
        const sess = new pd.Session(cams, new pd.Skeleton('sk', skeleton.nodes, skeleton.edges), ['track_0']);
        const fg = new pd.FrameGroup(0);
        const inst = new pd.Instance(points.map(p => p.slice()), 0, type, 1);
        fg.addInstance('cam1', inst);
        sess.addFrameGroup(fg);
        const group = new pd.InstanceGroup(1, 0);
        group.addInstance('cam1', inst);
        sess.instanceGroups.set(0, [group]);
        const draw = (selected, editing = false) => {
            const { ctx, log } = paintLog();
            ov.drawFrameOverlays(ctx, 'cam1', fg, [group], sess, {
                showDetected: true, showReprojected: false, showErrors: false, showLabels: false,
                showUser: true, showPredicted: true,
                nodeSize: 5, videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
                selectedInstanceGroup: selected ? group : null, hoveredNode: null, dragInfo: null,
                unlinkedInstances: [], assignmentSelectedIds: [], assignmentMode: false, frameIdx: 0,
                editGroupTarget: editing ? group : null,
            });
            return log;
        };
        const plain = draw(false), sel = draw(true);
        const colour = ov.getGroupColor(group, sess, false, 0, 'cam1');
        const whites = sel.fills.concat(sel.strokes).filter(c => WHITE.test(c));
        check(whites.length === 0,
            `${type}: nothing of the selected pose is painted white (got ${whites.length}: ${[...new Set(whites)].join(', ')})`);
        // Predictions draw their nodes as stroked x's, so compare fills and
        // strokes together.
        const paints = (l) => JSON.stringify({ fills: l.fills, strokes: l.strokes });
        check(plain.fills.length + plain.strokes.length > 0 && paints(sel) === paints(plain),
            `${type}: it is painted exactly as when not selected` +
            (paints(sel) === paints(plain) ? '' : ` (not selected ${paints(plain)}, selected ${paints(sel)})`));
        const boxes = sel.rects.filter(r => r.dashed);
        check(boxes.length === 1 && boxes[0].style.toLowerCase() === String(colour).toLowerCase(),
            `${type}: one dashed box in the pose's own colour ${colour} (got ${JSON.stringify(sel.rects)})`);
        check(plain.rects.filter(r => r.dashed).length === 0, `${type}: no box when not selected`);

        // 4. The group being edited in Edit Group mode is marked the same way,
        // not repainted white; selected as well, it still gets one box.
        for (const selected of [false, true]) {
            const ed = draw(selected, true);
            const what = `${type}, Edit Group${selected ? ' + selected' : ''}`;
            const edWhites = ed.fills.concat(ed.strokes).filter(c => WHITE.test(c));
            check(edWhites.length === 0,
                `${what}: nothing is painted white (got ${edWhites.length}: ${[...new Set(edWhites)].join(', ')})`);
            check(paints(ed) === paints(plain), `${what}: it is painted exactly as when not edited` +
                (paints(ed) === paints(plain) ? '' : ` (plain ${paints(plain)}, edited ${paints(ed)})`));
            const edBoxes = ed.rects.filter(r => r.dashed);
            check(edBoxes.length === 1 && edBoxes[0].style.toLowerCase() === String(colour).toLowerCase(),
                `${what}: one dashed box in its own colour ${colour} (got ${JSON.stringify(ed.rects)})`);
        }
    }
}

console.log('5. a selected reprojection keeps its colours too, with a dashed box');
{
    const WHITE = /^(#fff(fff)?|white|rgba?\(\s*255\s*,\s*255\s*,\s*255\b)/i;
    const paintLog = () => {
        let dash = [];
        const log = { fills: [], strokes: [], rects: [] };
        const base = {
            canvas: { width: 640, height: 480 }, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1,
            globalAlpha: 1, font: '10px sans-serif',
            measureText: (t) => ({ width: String(t).length * 6 }),
            getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
            getLineDash: () => dash.slice(),
            setLineDash: (d) => { dash = d.slice(); },
            createLinearGradient: () => ({ addColorStop() {} }),
            fill() { log.fills.push(String(base.fillStyle)); },
            stroke() { log.strokes.push(String(base.strokeStyle)); },
            strokeRect() { log.rects.push({ style: String(base.strokeStyle), dashed: dash.length > 0 }); },
        };
        const ctx = new Proxy(base, {
            get: (t, k) => (k in t ? t[k] : () => undefined),
            set: (t, k, v) => { t[k] = v; return true; },
        });
        return { ctx, log };
    };
    const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
    const cams = [new pd.Camera('cam1', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
    const reproj = points.map(p => [p[0] + 30, p[1] + 10]);
    // 'instance': a materialized reprojected Instance; 'raw': only the
    // reprojected points, as Triangulate All stores them.
    for (const kind of ['instance', 'raw']) {
        const sess = new pd.Session(cams, new pd.Skeleton('sk', skeleton.nodes, skeleton.edges), ['track_0']);
        const fg = new pd.FrameGroup(0);
        const inst = new pd.Instance(points.map(p => p.slice()), 0, 'user', 1);
        fg.addInstance('cam1', inst);
        sess.addFrameGroup(fg);
        const group = new pd.InstanceGroup(1, 0);
        group.addInstance('cam1', inst);
        if (kind === 'instance') group.addReprojectedInstance('cam1', new pd.Instance(reproj.map(p => p.slice()), 0, 'user', 1));
        else group.reprojections = { cam1: reproj.map(p => p.slice()) };
        sess.instanceGroups.set(0, [group]);
        const draw = (selected) => {
            const { ctx, log } = paintLog();
            ov.drawFrameOverlays(ctx, 'cam1', fg, [group], sess, {
                // Only the reprojection is drawn, so every paint is its own.
                showDetected: false, showReprojected: true, showErrors: false, showLabels: false,
                showUser: false, showPredicted: false,
                reprojNodeColor: 'dark',
                nodeSize: 5, videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
                selectedInstanceGroup: selected ? group : null, selectedReprojected: selected,
                hoveredNode: null, dragInfo: null,
                unlinkedInstances: [], assignmentSelectedIds: [], assignmentMode: false, frameIdx: 0,
            });
            return log;
        };
        const plain = draw(false), sel = draw(true);
        const colour = ov.getGroupColor(group, sess, false, 0, 'cam1');
        const whites = sel.fills.concat(sel.strokes).filter(c => WHITE.test(c));
        check(whites.length === 0,
            `${kind}: nothing of the selected reprojection is painted white (got ${whites.length}: ${[...new Set(whites)].join(', ')})`);
        const paints = (l) => JSON.stringify({ fills: l.fills, strokes: l.strokes });
        check(plain.fills.length + plain.strokes.length > 0 && paints(sel) === paints(plain),
            `${kind}: it is painted exactly as when not selected` +
            (paints(sel) === paints(plain) ? '' : ` (not selected ${paints(plain)}, selected ${paints(sel)})`));
        const boxes = sel.rects.filter(r => r.dashed);
        check(boxes.length === 1 && boxes[0].style.toLowerCase() === String(colour).toLowerCase(),
            `${kind}: one dashed box in its group's colour ${colour} (got ${JSON.stringify(sel.rects)})`);
        check(plain.rects.filter(r => r.dashed).length === 0, `${kind}: no box when not selected`);
    }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
