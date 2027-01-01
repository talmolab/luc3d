/**
 * Node names among several poses, and how a selected pose stands out.
 *
 * The owner, looking at two crossing mice: "keep names off the other pose's
 * lines and nodes too", "add a way to visually distinguish the nodes from the
 * selected instance from nodes of other instances" (they chose: dim the other
 * poses) and "make the text of nodes for the selected instance visually
 * different, too". Checks, through `drawFrameOverlays`:
 *   1. two crossing poses (the picture's): no node name touches another
 *      pose's line or node, any pose's other node, another name or a
 *      track-name pill; three piled up: every name still by its node (below),
 *      and none on another name by more than a third of its own area — the
 *      owner, later: "prevent text labels from getting pushed so far from
 *      their nodes. It's ok if they overlap a little.";
 *   2. with one pose selected, every other pose's nodes are drawn at
 *      DIMMED_POSE_ALPHA and its names at DIMMED_NAME_ALPHA; the selected
 *      pose's at full opacity; with nothing selected nothing is dimmed;
 *   3. a user pose's names are coloured by what the user did to each node
 *      (`nodeNameStyle`, SLEAP 1.6.5's rule), selected or not: the selection
 *      no longer tints them (it did in #608), since SLEAP's selection changes
 *      no name colour; the selected pose stands out by its dashed box and by
 *      the other poses' dimmed names (2);
 *   4. a lone pose's names are where they were (`computeLabelOffset`, SLEAP's
 *      placement kept off its own node): `placeNodeName` moves a name only
 *      when something else is in its way;
 *   5. what dims, as the owner chose ("only other animals, only in cameras
 *      where the selected one is drawn, and not while grouping"), path by
 *      path: another animal's prediction, reprojection (as an Instance and
 *      as raw points) and ungrouped pose dim; the selected animal's own
 *      reprojection, and its pose when its reprojection is selected, do not;
 *      nothing dims in a camera without the selected animal, or while
 *      grouping;
 *   6. a name moved off another pose is still where a click grabs it to drag
 *      its node (`labelHits`, `findLabelHit`);
 *   7. one mouse curled up, 15 nodes (laid out like the owner's picture,
 *      where the neck's name sat ~4 font heights above the neck): every name
 *      within `NEAR_PX` of its node, the most `placeNodeName` moves one
 *      (3 rings).
 */
import { pathToFileURL } from 'url';
import path from 'path';

const ov = await import(pathToFileURL(path.resolve('ui/overlays.js')).href);
const pd = await import(pathToFileURL(path.resolve('pose/pose-data.js')).href);

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ✓ ' + msg); } else { failed++; console.log('  ✗ ' + msg); }
};

function fontPx(font) { const m = /(\d+(?:\.\d+)?)px/.exec(font); return m ? +m[1] : 11; }

/** A 2D context that records names and node dots with the style they had. */
function recorder() {
    let arcs = [];
    const stack = [];
    const KEYS = ['globalAlpha', 'fillStyle', 'strokeStyle', 'lineWidth', 'font', 'textAlign', 'textBaseline'];
    const log = { texts: [], pills: [], dots: [] };
    const base = {
        canvas: { width: 640, height: 480 }, fillStyle: '#000', strokeStyle: '#000', lineWidth: 1,
        globalAlpha: 1, font: '11px sans-serif', textAlign: 'start', textBaseline: 'alphabetic',
        measureText: (t) => ({ width: String(t).length * fontPx(base.font) * 0.6 }),
        getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
        getLineDash: () => [], setLineDash() {},
        createLinearGradient: () => ({ addColorStop() {} }),
        save() { stack.push(Object.fromEntries(KEYS.map(k => [k, base[k]]))); },
        restore() { const s = stack.pop(); if (s) Object.assign(base, s); },
        fillText(t, x, y) {
            log.texts.push({ text: String(t), x, y, size: fontPx(base.font), width: base.measureText(t).width,
                fill: String(base.fillStyle).toLowerCase(), alpha: base.globalAlpha });
        },
        roundRect(x, y, w, h) { log.pills.push({ x0: x, y0: y, x1: x + w, y1: y + h }); },
        beginPath() { arcs = []; },
        arc(x, y, r) { arcs.push({ x, y, r }); },
        fill() { for (const a of arcs) log.dots.push(Object.assign({ alpha: base.globalAlpha }, a)); },
    };
    const ctx = new Proxy(base, {
        get: (t, k) => (k in t ? t[k] : () => undefined),
        set: (t, k, v) => { t[k] = v; return true; },
    });
    return { ctx, log };
}

const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
const cams = [new pd.Camera('cam1', K, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480])];
const NODES = ['nose', 'head', 'neck', 'back', 'tail_base'];
const EDGES = [[0, 1], [1, 2], [2, 3], [3, 4]];
const sk = new pd.Skeleton('mouse', NODES, EDGES);
const LINE_HALF = 1;    // lineWidth 2
const DRAW = {
    showDetected: true, showReprojected: false, showErrors: false,
    userOpts: { nodeSize: 4, lineWidth: 2, labelSize: 11, alpha: 1, showLabels: true },
    nodeSize: 4, videoWidth: 640, videoHeight: 480, canvasWidth: 640, canvasHeight: 480,
    selectedInstanceGroup: null, hoveredNode: null, dragInfo: null,
    assignmentSelectedIds: [], assignmentMode: false, frameIdx: 0, showUnlinkedBadge: false,
};

// Two mice crossing, as in the picture the owner was shown; a third lying
// across both for the pile-up.
const MOUSE_1 = [[230, 170], [265, 205], [300, 245], [330, 295], [350, 350]];
const MOUSE_2 = [[380, 210], [345, 235], [305, 262], [265, 290], [220, 305]];
const MOUSE_3 = [[250, 320], [280, 300], [310, 285], [345, 270], [395, 265]];

function scene(poseList, selectIdx) {
    const sess = new pd.Session(cams, sk, poseList.map((_, i) => 'mouse_' + (i + 1)));
    sess.tracks = poseList.map((_, i) => 'mouse_' + (i + 1));
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const groups = poseList.map((pts, i) => {
        const inst = new pd.Instance(pts.map(p => p.slice()), i, 'user', 1);
        fg.addInstance('cam1', inst);
        const g = new pd.InstanceGroup(i + 1, i);
        g.addInstance('cam1', inst);
        return g;
    });
    sess.instanceGroups.set(0, groups);
    const { ctx, log } = recorder();
    ov.drawFrameOverlays(ctx, 'cam1', fg, groups, sess, Object.assign({}, DRAW, {
        unlinkedInstances: [],
        selectedInstanceGroup: selectIdx == null ? null : groups[selectIdx],
    }));
    const colors = groups.map(g => ov.getGroupColor(g, sess, false, 0, 'cam1'));
    return { log, colors };
}

const nameBox = (t) => ({ x0: t.x, y0: t.y - t.size, x1: t.x + t.width, y1: t.y });
const ptBox = (x, y, b) => Math.hypot(Math.max(b.x0 - x, 0, x - b.x1), Math.max(b.y0 - y, 0, y - b.y1));
const segBox = (a, c, b) => {
    let d = Infinity;
    for (let k = 0; k <= 200; k++) {
        const t = k / 200;
        d = Math.min(d, ptBox(a[0] + (c[0] - a[0]) * t, a[1] + (c[1] - a[1]) * t, b));
    }
    return d;
};
const overlaps = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/** Each node name, with the pose it belongs to (names come pose by pose). */
function namesOf(log, poseCount) {
    const names = log.texts.filter(t => NODES.includes(t.text));
    return names.map((t, i) => Object.assign({ pose: Math.floor(i / NODES.length), box: nameBox(t) }, t))
        .slice(0, poseCount * NODES.length);
}

/** A list of what each name touches that it must not. */
function clashes(log, poseList) {
    const out = [];
    const names = namesOf(log, poseList.length);
    // Which pose a name belongs to: each pose has one name of each node, so
    // the names of one node are matched to the poses one to one, by the
    // smallest total distance from each name to its node. (The nearest node
    // alone is not enough: where two poses cross, one pose's "neck" name can
    // be nearer the other's neck.)
    const perms = (a) => a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map(r => [x, ...r]));
    for (const node of NODES) {
        const ni = NODES.indexOf(node);
        const same = names.filter(n => n.text === node);
        let best = Infinity, pick = null;
        for (const order of perms(poseList.map((_, p) => p))) {
            const cost = same.reduce((c, n, j) => c + ptBox(poseList[order[j]][ni][0], poseList[order[j]][ni][1], n.box), 0);
            if (cost < best) { best = cost; pick = order; }
        }
        same.forEach((n, j) => { n.owner = pick[j]; });
    }
    const dotR = Math.max(...log.dots.map(d => d.r));
    for (const n of names) {
        const ni = NODES.indexOf(n.text);
        poseList.forEach((pts, p) => {
            pts.forEach((q, k) => {
                if (p === n.owner && k === ni) return;
                const d = ptBox(q[0], q[1], n.box);
                if (d < dotR) out.push(`mouse_${n.owner + 1}'s ${n.text} on mouse_${p + 1}'s ${NODES[k]} node (${d.toFixed(1)} px)`);
            });
            if (p === n.owner) return;
            for (const [a, c] of EDGES) {
                const d = segBox(pts[a], pts[c], n.box);
                if (d < LINE_HALF) out.push(`mouse_${n.owner + 1}'s ${n.text} on mouse_${p + 1}'s ${NODES[a]}-${NODES[c]} line`);
            }
        });
        for (const m of names) {
            if (m !== n && names.indexOf(m) > names.indexOf(n) && overlaps(n.box, m.box)) {
                out.push(`mouse_${n.owner + 1}'s ${n.text} on mouse_${m.owner + 1}'s ${m.text}`);
            }
        }
        for (const pill of log.pills) {
            if (overlaps(n.box, pill)) out.push(`mouse_${n.owner + 1}'s ${n.text} on a track-name pill`);
        }
    }
    return { out, names };
}

// The farthest a name's box may be from its node: the clearance it keeps off
// its own node (`nodeNameClearance(4, 11)`: 4 x 1.4 + 1 + 1), then at most two
// rings of 3/4 of the font size farther (`NAME_SEARCH_RINGS` = 3), and the
// half-pixel steps that find the spot just off the node (up to 0.5 px past
// the clearance; 1 px allowed). Before, up to five rings.
const CLEAR = 4 * 1.4 + 2 / 2 + 1;
const NEAR_PX = CLEAR + 2 * 0.75 * 11 + 1;
/** Names farther from their own node than `NEAR_PX`, as "name 12.3 px". */
function farNames(names, poseList, nodeNames) {
    const far = [];
    for (const n of names) {
        const q = poseList[n.owner][nodeNames.indexOf(n.text)];
        const d = ptBox(q[0], q[1], n.box);
        if (!(d <= NEAR_PX)) far.push(`${n.text} ${d.toFixed(1)} px`);
    }
    return far;
}
/** The largest share of a name's area another name covers. */
function worstNameOverlap(names) {
    let worst = 0;
    for (const n of names) for (const m of names) {
        if (m === n) continue;
        const ou = Math.min(n.box.x1, m.box.x1) - Math.max(n.box.x0, m.box.x0);
        const ovv = Math.min(n.box.y1, m.box.y1) - Math.max(n.box.y0, m.box.y0);
        if (ou > 0 && ovv > 0) {
            const share = (ou * ovv) / ((n.box.x1 - n.box.x0) * (n.box.y1 - n.box.y0));
            if (!(share <= worst)) worst = share;
        }
    }
    return worst;
}

console.log('1. names keep off other poses, other names and the pills, and stay by their nodes');
for (const [what, poseList, sel, clean] of [
    ['two crossing poses, mouse_1 selected (the picture)', [MOUSE_1, MOUSE_2], 0, true],
    ['two crossing poses, nothing selected', [MOUSE_1, MOUSE_2], null, true],
    ['three piled up, mouse_2 selected', [MOUSE_1, MOUSE_2, MOUSE_3], 1, false],
]) {
    const { log } = scene(poseList, sel);
    const { out, names } = clashes(log, poseList);
    check(names.length === poseList.length * NODES.length, `${what}: every name drawn (${names.length})`);
    if (clean) {
        check(out.length === 0, `${what}: no name touches another pose, a name or a pill` +
            (out.length ? `: ${out.join('; ')}` : ''));
    } else {
        console.log(`    (${out.length} overlap(s) allowed here: ${out.join('; ') || 'none'})`);
        const worst = worstNameOverlap(names);
        check(worst <= 1 / 3, `${what}: no name covers more than a third of another (worst ${(100 * worst).toFixed(0)} %)`);
    }
    const far = farNames(names, poseList, NODES);
    check(far.length === 0, `${what}: every name within ${NEAR_PX.toFixed(2)} px of its node` +
        (far.length ? ` (far: ${far.join(', ')})` : ''));
}

console.log('2. a selected pose: the others are dimmed');
{
    const near = (d, pts) => pts.some(p => Math.hypot(d.x - p[0], d.y - p[1]) < 0.01);
    const { log } = scene([MOUSE_1, MOUSE_2], 0);
    const selDots = log.dots.filter(d => near(d, MOUSE_1));
    const otherDots = log.dots.filter(d => near(d, MOUSE_2) && !near(d, MOUSE_1));
    check(selDots.length >= 5 && selDots.every(d => d.alpha === 1),
        `the selected pose's nodes are at full opacity (${[...new Set(selDots.map(d => d.alpha))].join(', ')})`);
    check(otherDots.length >= 5 && otherDots.every(d => d.alpha === ov.DIMMED_POSE_ALPHA),
        `the other pose's nodes are at ${ov.DIMMED_POSE_ALPHA} (${[...new Set(otherDots.map(d => d.alpha))].join(', ')})`);
    const { out, names } = clashes(log, [MOUSE_1, MOUSE_2]);
    void out;
    const selNames = names.filter(n => n.owner === 0), otherNames = names.filter(n => n.owner === 1);
    check(selNames.length === 5 && selNames.every(n => n.alpha === 1), `the selected pose's names are at full opacity`);
    check(otherNames.length === 5 && otherNames.every(n => n.alpha === ov.DIMMED_NAME_ALPHA),
        `the other pose's names are at ${ov.DIMMED_NAME_ALPHA} (${[...new Set(otherNames.map(n => n.alpha))].join(', ')})`);

    const none = scene([MOUSE_1, MOUSE_2], null).log;
    check(none.dots.length > 0 && none.dots.every(d => d.alpha === 1), 'nothing selected: no node is dimmed');
    check(none.texts.filter(t => NODES.includes(t.text)).every(t => t.alpha === 1), 'nothing selected: no name is dimmed');
}

console.log('3. a selected pose: its names keep the node-state colours');
{
    const { log } = scene([MOUSE_1, MOUSE_2], 0);
    const { names } = clashes(log, [MOUSE_1, MOUSE_2]);
    // Every node of these user poses is touched: SLEAP's green.
    const want = ov.NODE_NAME_TOUCHED || '(no NODE_NAME_TOUCHED)';
    const selFills = [...new Set(names.filter(n => n.owner === 0).map(n => n.fill))];
    const otherFills = [...new Set(names.filter(n => n.owner === 1).map(n => n.fill))];
    check(selFills.length === 1 && selFills[0] === want,
        `the selected pose's names are ${want}, as every touched node's (got ${selFills.join(', ')})`);
    check(otherFills.length === 1 && otherFills[0] === want,
        `the other pose's names too (got ${otherFills.join(', ')})`);
    const none = scene([MOUSE_1, MOUSE_2], null).log;
    check(none.texts.filter(t => NODES.includes(t.text)).every(t => t.fill === want), 'nothing selected: the same');
}

console.log("4. a lone pose's names stay at SLEAP's spots");
{
    const { log } = scene([MOUSE_1], null);
    const names = namesOf(log, 1);
    const cps = MOUSE_1.map(([x, y]) => ({ x, y }));
    const { ctx } = recorder();
    ctx.font = 'bold 11px sans-serif';
    const moved = [];
    names.forEach(n => {
        const i = NODES.indexOf(n.text);
        // nodeNameClearance(4, 11): the diamond's reach, half the name's
        // 2 px outline (round(11 x 0.15)), a pixel.
        const off = ov.computeLabelOffset(i, cps, sk, n.text, 11, ctx, 0, 4 * 1.4 + 2 / 2 + 1);
        const d = Math.hypot(n.x - (MOUSE_1[i][0] + off.dx), n.y - (MOUSE_1[i][1] + off.dy));
        if (!(d < 1e-9)) moved.push(`${n.text} ${d.toFixed(2)} px`);
    });
    check(names.length === 5 && moved.length === 0, 'every name where computeLabelOffset puts it' +
        (moved.length ? ` (moved: ${moved.join(', ')})` : ''));
    if (typeof ov.placeNodeName === 'function' && typeof ov.makeNameAvoid === 'function') {
        const off = ov.computeLabelOffset(2, cps, sk, 'neck', 11, ctx, 0, 7);
        const placed = ov.placeNodeName(ov.makeNameAvoid(0), 'x', 2, cps, sk, 'neck', 11, ctx, 0, 7);
        check(placed.dx === off.dx && placed.dy === off.dy, 'placeNodeName with nothing in the way = computeLabelOffset');
    } else {
        check(false, 'placeNodeName and makeNameAvoid are exported');
    }
}

console.log('5. what dims, path by path');
{
    // Two animals in cam1, apart, so each node is told apart by place. Dots
    // are matched to a pose by position; `alphaAt` gives every alpha seen
    // for a pose's node dots.
    const A = [[150, 150], [180, 170], [210, 190], [240, 210], [270, 230]];
    const B = [[400, 300], [430, 320], [460, 340], [490, 360], [520, 380]];
    const shift = (pts, d) => pts.map(([x, y]) => [x + d, y + d]);
    const alphaAt = (log, pts) => [...new Set(log.dots.filter(d =>
        pts.some(p => Math.hypot(d.x - p[0], d.y - p[1]) < 0.01)).map(d => d.alpha))];
    const run = ({ typeB = 'user', reprojA = null, reprojB = null, rawReproj = false, select = 'A',
                   selectReproj = false, aCam = 'cam1', ungroupedB = false, extra = {} }) => {
        const sess = new pd.Session(cams, sk, ['a', 'b']);
        sess.tracks = ['a', 'b'];
        const fg = new pd.FrameGroup(0);
        sess.addFrameGroup(fg);
        const ia = new pd.Instance(A.map(p => p.slice()), 0, 'user', 1);
        const ib = new pd.Instance(B.map(p => p.slice()), 1, typeB, 1);
        const ga = new pd.InstanceGroup(1, 0), gb = new pd.InstanceGroup(2, 1);
        if (aCam === 'cam1') fg.addInstance('cam1', ia);
        ga.addInstance(aCam, ia);
        const groups = [ga];
        const unlinked = [];
        if (ungroupedB) unlinked.push(new pd.UnlinkedInstance(ib, 'cam1'));
        else { fg.addInstance('cam1', ib); gb.addInstance('cam1', ib); groups.push(gb); }
        const putReproj = (g, pts) => {
            if (!pts) return;
            if (rawReproj) g.reprojections = { cam1: pts.map(p => p.slice()) };
            else g.addReprojectedInstance('cam1', new pd.Instance(pts.map(p => p.slice()), g === ga ? 0 : 1, 'user', 1));
        };
        putReproj(ga, reprojA);
        if (!ungroupedB) putReproj(gb, reprojB);
        sess.instanceGroups.set(0, groups);
        const { ctx, log } = recorder();
        ov.drawFrameOverlays(ctx, 'cam1', fg, groups, sess, Object.assign({}, DRAW, {
            showReprojected: !!(reprojA || reprojB),
            reprojOpts: { nodeSize: 4, lineWidth: 2, labelSize: 11, alpha: 1, showLabels: false },
            // Round nodes, so the recorder sees them as dots (the default is an x).
            predictedOpts: { nodeSize: 4, lineWidth: 2, labelSize: 11, alpha: 1, showLabels: false, nodeStyle: 'circle' },
            unlinkedInstances: unlinked,
            selectedInstanceGroup: select === 'A' ? ga : null,
            selectedReprojected: selectReproj,
        }, extra));
        return log;
    };
    const D = ov.DIMMED_POSE_ALPHA;
    const is = (got, want) => got.length > 0 && got.every(a => a === want);
    const isDim = (got) => got.length > 0 && got.every(a => a <= D + 1e-9);
    const notDim = (got) => got.length > 0 && got.every(a => a > D + 1e-9);
    const show = (g) => g.join(', ') || 'none drawn';

    let log = run({ typeB: 'predicted' });
    check(isDim(alphaAt(log, B)), `another animal's prediction is dimmed (${show(alphaAt(log, B))})`);
    check(is(alphaAt(log, A), 1), `the selected pose is not (${show(alphaAt(log, A))})`);

    for (const raw of [false, true]) {
        const kind = raw ? 'raw reprojected points' : 'a reprojected Instance';
        log = run({ reprojA: shift(A, 7), reprojB: shift(B, 7), rawReproj: raw });
        check(notDim(alphaAt(log, shift(A, 7))), `${kind}: the selected animal's own reprojection is not dimmed (${show(alphaAt(log, shift(A, 7)))})`);
        check(isDim(alphaAt(log, shift(B, 7))), `${kind}: another animal's reprojection is (${show(alphaAt(log, shift(B, 7)))})`);
        log = run({ reprojA: shift(A, 7), reprojB: shift(B, 7), rawReproj: raw, selectReproj: true });
        check(is(alphaAt(log, A), 1), `${kind}: with its reprojection selected, the animal's own pose is not dimmed (${show(alphaAt(log, A))})`);
        check(isDim(alphaAt(log, B)), `${kind}: with its reprojection selected, another animal's pose is (${show(alphaAt(log, B))})`);
    }

    log = run({ ungroupedB: true });
    check(isDim(alphaAt(log, B)), `an ungrouped pose is dimmed while a grouped one is selected (${show(alphaAt(log, B))})`);

    log = run({ aCam: 'cam2' });
    check(is(alphaAt(log, B), 1), `a camera where the selected animal is not drawn dims nothing (${show(alphaAt(log, B))})`);
    log = run({ aCam: 'cam2', reprojA: shift(A, 7) });
    check(isDim(alphaAt(log, B)), `...but its reprojection there counts as drawn: the others dim (${show(alphaAt(log, B))})`);

    log = run({ extra: { assignmentMode: true } });
    check(is(alphaAt(log, B), 1), `nothing dims while grouping (assignment mode) (${show(alphaAt(log, B))})`);
    log = run({ ungroupedB: true, extra: { assignmentSelectedIds: ['x'] } });
    check(notDim(alphaAt(log, B)), `nothing dims once poses are picked for grouping (${show(alphaAt(log, B))})`);
}

console.log('6. a moved name is still where a click grabs it');
{
    const hits = await import(pathToFileURL(path.resolve('ui/node-label-hits.js')).href);
    const sess = new pd.Session(cams, sk, ['mouse_1', 'mouse_2']);
    sess.tracks = ['mouse_1', 'mouse_2'];
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const insts = [MOUSE_1, MOUSE_2].map((pts, i) => new pd.Instance(pts.map(p => p.slice()), i, 'user', 1));
    const groups = insts.map((inst, i) => {
        fg.addInstance('cam1', inst);
        const g = new pd.InstanceGroup(i + 1, i);
        g.addInstance('cam1', inst);
        return g;
    });
    sess.instanceGroups.set(0, groups);
    const labelHits = [];
    const { ctx, log } = recorder();
    ov.drawFrameOverlays(ctx, 'cam1', fg, groups, sess, Object.assign({}, DRAW, {
        unlinkedInstances: [], selectedInstanceGroup: groups[0], labelHits }));
    const { names } = clashes(log, [MOUSE_1, MOUSE_2]);
    const cps = MOUSE_2.map(([x, y]) => ({ x, y }));
    const off = ov.computeLabelOffset(2, cps, sk, 'neck', 11, ctx, 0, 4 * 1.4 + 2 / 2 + 1);
    const moved = names.find(n => n.owner === 1 && n.text === 'neck');
    check(!!moved && Math.hypot(moved.x - (MOUSE_2[2][0] + off.dx), moved.y - (MOUSE_2[2][1] + off.dy)) > 1,
        "mouse_2's neck name was moved off mouse_1 (the case this checks)");
    const wrong = [];
    for (const n of names) {
        const cx = (n.box.x0 + n.box.x1) / 2, cy = (n.box.y0 + n.box.y1) / 2;
        const h = hits.findLabelHit(labelHits, cx, cy);
        if (!h || h.instance !== insts[n.owner] || h.nodeIdx !== NODES.indexOf(n.text)) {
            wrong.push(`mouse_${n.owner + 1}'s ${n.text}`);
        }
    }
    check(names.length === 10 && wrong.length === 0, 'a click on the middle of every drawn name grabs that name\'s node' +
        (wrong.length ? ` (wrong: ${wrong.join(', ')})` : ''));
}

console.log('7. one mouse curled up: every name by its node');
{
    // The owner's picture (a top camera, one mouse, 15 nodes), its pixel
    // positions scaled so its names are 11 px as here (they were ~20 there).
    const N15 = ['Nose', 'Head', 'Ear_L', 'Ear_R', 'Neck', 'Shoulder_left', 'Shoulder_right',
        'Haunch_left', 'Haunch_right', 'Trunk', 'TTI', 'Tail_0', 'Tail_1', 'Tail_2', 'TailTip'];
    const AT = {
        Nose: [240, 388], Head: [320, 285], Ear_L: [352, 318], Ear_R: [285, 222], Neck: [338, 262],
        Shoulder_left: [307, 347], Shoulder_right: [247, 267], Haunch_left: [390, 333],
        Haunch_right: [342, 207], Trunk: [535, 263], TTI: [435, 255], Tail_0: [537, 230],
        Tail_1: [607, 210], Tail_2: [705, 195], TailTip: [800, 188],
    };
    const E = [['Head', 'Nose'], ['Head', 'Ear_L'], ['Head', 'Ear_R'], ['Head', 'Shoulder_left'],
        ['Head', 'Shoulder_right'], ['Head', 'Neck'], ['Neck', 'TTI'], ['TTI', 'Haunch_left'],
        ['TTI', 'Haunch_right'], ['TTI', 'Trunk'], ['TTI', 'Tail_0'], ['Tail_0', 'Tail_1'],
        ['Tail_1', 'Tail_2'], ['Tail_2', 'TailTip']].map(([a, b]) => [N15.indexOf(a), N15.indexOf(b)]);
    const sk15 = new pd.Skeleton('mouse15', N15, E);
    const pts = N15.map(n => [AT[n][0] * 0.55 + 10, AT[n][1] * 0.55 + 60]);
    const sess = new pd.Session(cams, sk15, ['track_0']);
    sess.tracks = ['track_0'];
    const fg = new pd.FrameGroup(0);
    sess.addFrameGroup(fg);
    const inst = new pd.Instance(pts.map(p => p.slice()), 0, 'user', 1);
    fg.addInstance('cam1', inst);
    const g = new pd.InstanceGroup(1, 0);
    g.addInstance('cam1', inst);
    sess.instanceGroups.set(0, [g]);
    const { ctx, log } = recorder();
    ov.drawFrameOverlays(ctx, 'cam1', fg, [g], sess, Object.assign({}, DRAW, { unlinkedInstances: [] }));
    const names = log.texts.filter(t => N15.includes(t.text)).map(t => Object.assign({ owner: 0, box: nameBox(t) }, t));
    check(names.length === 15, `every name drawn (${names.length})`);
    const far = farNames(names, [pts], N15);
    check(far.length === 0, `every name within ${NEAR_PX.toFixed(2)} px of its node` +
        (far.length ? ` (far: ${far.join(', ')})` : ''));
    const worst = worstNameOverlap(names);
    check(worst <= 1 / 3, `no name covers more than a third of another (worst ${(100 * worst).toFixed(0)} %)`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
