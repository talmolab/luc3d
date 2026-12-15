/**
 * test-selection-no-rings.mjs — a selected pose draws no rings around its
 * nodes (`ui/overlays.js`).
 *
 * Two kinds of ring used to circle nodes and cover what was around them:
 *   - a grouped pose's last-clicked node got a white ring at 2x and another
 *     at 2.5x the node's size (`drawSelectionHighlight`);
 *   - every node of an ungrouped pose selected for grouping got an amber
 *     ring at 2x (`drawUnlinkedInstances`).
 * The owner had both removed. The selected pose is still marked: the grouped
 * one by its white highlight and dashed box, the ungrouped one by being drawn
 * in amber, opaque, with lines twice as thick (the owner's choice in place of
 * the rings, so amber-like track colours still show it).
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

console.log('1. a grouped pose\'s selected node');
{
    for (const sel of [0, 1, 2]) {
        const ctx = recordingContext();
        ov.drawSelectionHighlight(ctx, points, skeleton, {
            color: '#ffffff', selectedNodeIdx: sel, nodeSize: 5, lineWidth: 2,
            videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
        });
        check(ctx.strokedCircles.length === 0,
            `node ${sel} selected: no ring is stroked (got ${JSON.stringify(ctx.strokedCircles.map(c => c.r))})`);
        check(ctx.filledCircles > 0, `node ${sel} selected: the highlight still draws its nodes`);
    }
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
