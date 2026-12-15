/**
 * Node names among several poses, and how a selected pose stands out.
 *
 * The owner, looking at two crossing mice: "keep names off the other pose's
 * lines and nodes too", "add a way to visually distinguish the nodes from the
 * selected instance from nodes of other instances" (they chose: dim the other
 * poses) and "make the text of nodes for the selected instance visually
 * different, too". Checks, through `drawFrameOverlays`:
 *   1. two crossing poses (the picture's), and three piled up: no node name
 *      touches another pose's line or node, any pose's other node, another
 *      name or a track-name pill;
 *   2. with one pose selected, every other pose's nodes are drawn at
 *      DIMMED_POSE_ALPHA and its names at DIMMED_NAME_ALPHA; the selected
 *      pose's at full opacity; with nothing selected nothing is dimmed;
 *   3. the selected pose's names are filled in `selectedNameColor` of its
 *      colour, every other name white;
 *   4. a lone pose's names are where they were (`computeLabelOffset`, SLEAP's
 *      placement kept off its own node): `placeNodeName` moves a name only
 *      when something else is in its way.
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

console.log('1. names keep off other poses, other names and the pills');
for (const [what, poseList, sel] of [
    ['two crossing poses, mouse_1 selected (the picture)', [MOUSE_1, MOUSE_2], 0],
    ['two crossing poses, nothing selected', [MOUSE_1, MOUSE_2], null],
    ['three piled up, mouse_2 selected', [MOUSE_1, MOUSE_2, MOUSE_3], 1],
]) {
    const { log } = scene(poseList, sel);
    const { out, names } = clashes(log, poseList);
    check(names.length === poseList.length * NODES.length, `${what}: every name drawn (${names.length})`);
    check(out.length === 0, `${what}: no name touches another pose, a name or a pill` +
        (out.length ? `: ${out.join('; ')}` : ''));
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

console.log('3. a selected pose: its names in a tint of its colour');
{
    const { log, colors } = scene([MOUSE_1, MOUSE_2], 0);
    const { names } = clashes(log, [MOUSE_1, MOUSE_2]);
    const want = ov.selectedNameColor ? ov.selectedNameColor(colors[0]).toLowerCase() : '(no selectedNameColor)';
    const selFills = [...new Set(names.filter(n => n.owner === 0).map(n => n.fill))];
    const otherFills = [...new Set(names.filter(n => n.owner === 1).map(n => n.fill))];
    check(selFills.length === 1 && selFills[0] === want,
        `the selected pose's names are ${want}, a tint of its colour ${colors[0]} (got ${selFills.join(', ')})`);
    check(want !== '#ffffff' && otherFills.length === 1 && otherFills[0] === '#ffffff',
        `the other pose's names stay white (got ${otherFills.join(', ')})`);
    const none = scene([MOUSE_1, MOUSE_2], null).log;
    check(none.texts.filter(t => NODES.includes(t.text)).every(t => t.fill === '#ffffff'), 'nothing selected: every name is white');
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
