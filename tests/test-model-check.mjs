/**
 * test-model-check.mjs — reading a prediction error report's scan.json and
 * matching it to a project (import-export/model-check.js): Python's bare NaN,
 * malformed rows, reports written with the old field names, the `predicted_on` text, matching scan cameras by video then camera name (never on a
 * generic campy `0.mp4` alone), sorting and filtering, and matching a row's
 * `animal` to an instance in file order, checked against node positions.
 * The tab itself is covered by tests/e2e/model-check-review.mjs.
 *
 * Run:  node tests/test-model-check.mjs
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const mc = await import(pathToFileURL(path.join(HERE, '..', 'import-export', 'model-check.js')).href);

let passed = 0, failed = 0; const failures = [];
function eq(a, e, m) {
    if (a === e) passed++;
    else { failed++; failures.push(`${m} (expected ${JSON.stringify(e)}, got ${JSON.stringify(a)})`); console.error('  ✗ ' + m); }
}
function ok(c, m) { eq(!!c, true, m); }
function throws(fn, re, m) {
    try { fn(); failed++; failures.push(m + ' (did not throw)'); console.error('  ✗ ' + m); }
    catch (e) { ok(re.test(e.message), m + ' — message: ' + e.message); }
}

// ---- jsonWithoutNaN / parseModelCheck ---------------------------------------
eq(mc.jsonWithoutNaN('[NaN, -Infinity, Infinity, "NaN in a string", "a\\"NaN"]'),
    '[null, null, null, "NaN in a string", "a\\"NaN"]', 'bare NaN/Infinity become null; strings untouched (escaped quote too)');

const row = (o) => Object.assign({
    video_index: 0, video: 'cam1.mp4', camera: 'Cam1', frame: 10, animal: 0, split: 'held-out',
    median_px: 3, max_px: 4, error_threshold_px: 10, has_errors: false, node_errors: {},
}, o);
const text = JSON.stringify([
    row({ animal: 0 }),
    row({ animal: 1, has_errors: true, max_px: 30, node_errors: {
        Ear_L: { px: 30, cause: 'neighbour_same_node', predicted_on: "animal 0's Ear_L (2.0 px)" },
        Nose: { px: 12, cause: 'background', predicted_on: null },
    } }),
    { video: 'x.mp4' },                        // no frame: skipped
    'garbage',
]).replace('"max_px":4', '"max_px":NaN');
const parsed = mc.parseModelCheck(text);
eq(parsed.rows.length, 2, 'two usable rows');
eq(parsed.skipped, 2, 'malformed rows are counted, not fatal');
ok(Number.isNaN(parsed.rows[0].maxPx), 'NaN max_px reads as NaN (missed detection)');
eq(parsed.rows[1].nodes[0].node, 'Ear_L', 'node errors sorted worst first');
eq(parsed.rows[1].nodes[1].ref, null, 'background predicted_on has no reference');
eq(parsed.rows[1].nodes[0].ref.animal, 0, "predicted_on names animal 0");
eq(mc.parseModelCheck(JSON.stringify({ rows: [row({})] })).rows.length, 1, '{rows: [...]} is accepted too');
throws(() => mc.parseModelCheck('{"a": 1}'), /not a prediction error report/, 'an object without rows is refused');
throws(() => mc.parseModelCheck('not json'), /not a JSON file/, 'not JSON');
throws(() => mc.parseModelCheck('[{"video": "a"}]'), /No rows/, 'nothing usable');
// ---- reports written before the rename ---------------------------------------
// The old field names and cause codes read exactly as today's.
const oldText = JSON.stringify([
    { video_index: 0, video: 'cam1.mp4', camera: 'Cam1', frame: 10, animal: 1, split: 'held-out',
      median_px: 3, max_px: 30, bar_px: 10, misread: true, misread_nodes: {
        Ear_L: { px: 30, cause: 'neighbour_same', read_on: "animal 0's Ear_L (2.0 px)" },
        Nose: { px: 12, cause: 'own_other', read_on: 'its own Ear (1.0 px)' },
        Tail: { px: 11, cause: 'imprecise', read_on: 'its own Tail (11.0 px)' },
        Paw: { px: 10.5, cause: 'neighbour_other', read_on: "animal 0's Head (1.0 px)" },
        Hip: { px: null, cause: 'not_read', read_on: null },
    } },
]);
const newText = JSON.stringify([
    { video_index: 0, video: 'cam1.mp4', camera: 'Cam1', frame: 10, animal: 1, split: 'held-out',
      median_px: 3, max_px: 30, error_threshold_px: 10, has_errors: true, node_errors: {
        Ear_L: { px: 30, cause: 'neighbour_same_node', predicted_on: "animal 0's Ear_L (2.0 px)" },
        Nose: { px: 12, cause: 'own_node', predicted_on: 'its own Ear (1.0 px)' },
        Tail: { px: 11, cause: 'localization', predicted_on: 'its own Tail (11.0 px)' },
        Paw: { px: 10.5, cause: 'neighbour_other_node', predicted_on: "animal 0's Head (1.0 px)" },
        Hip: { px: null, cause: 'not_predicted', predicted_on: null },
    } },
]);
const oldRow = mc.parseModelCheck(oldText).rows[0], newRow = mc.parseModelCheck(newText).rows[0];
eq(JSON.stringify(oldRow), JSON.stringify(newRow), "an old-name report reads exactly as the same report with today's names");
eq(newRow.nodes.map((n) => n.cause).join(','), 'not_predicted,neighbour_same_node,own_node,localization,neighbour_other_node',
    "today's cause codes, every node kept, worst first (no distance first)");
eq(newRow.errorThresholdPx, 10, 'error threshold read');
ok(newRow.hasErrors, 'has_errors read');
ok(Object.keys(mc.LEGACY_CAUSES).every((c) => mc.CAUSE_LABELS[mc.LEGACY_CAUSES[c]]), 'every old cause maps to a labelled one');
ok(Object.keys(mc.LEGACY_CAUSES).every((c) => !(c in mc.CAUSE_LABELS)), 'no old cause code is still a label key');

const missingSplit = mc.parseModelCheck(JSON.stringify([row({ split: 'weird' })])).rows[0];
eq(missingSplit.split, 'unknown', 'unknown split names read as unknown');

// ---- parsePredictedOn -------------------------------------------------------------
const r1 = mc.parsePredictedOn("animal 2's Ear_L (5.4 px)");
eq(JSON.stringify(r1), JSON.stringify({ own: false, animal: 2, node: 'Ear_L', px: 5.4 }), 'neighbour reference');
const r2 = mc.parsePredictedOn('its own Shoulder right (10.0 px)');
eq(r2.own && r2.node === 'Shoulder right' && r2.px === 10, true, 'own reference, node name with a space');
eq(mc.parsePredictedOn(null), null, 'null');
eq(mc.parsePredictedOn('somewhere'), null, 'unknown text');

// ---- describeNode --------------------------------------------------------------
const nodes = parsed.rows[1].nodes;
eq(mc.describeNode(nodes[0]), "Ear_L predicted on animal 0's Ear_L", 'neighbour sentence');
eq(mc.describeNode(nodes[0], (b) => 'id_' + (b + 3)), "Ear_L predicted on animal 0 (id_3)'s Ear_L", 'with the project name');
eq(mc.describeNode(nodes[1]), 'Nose predicted on the background', 'background sentence');
eq(mc.describeNode({ node: 'Neck', cause: 'localization', ref: { own: true, node: 'Neck', px: 10.2 } }),
    'Neck predicted near its own label, just over the error threshold', 'localization error sentence');
eq(mc.describeNode({ node: 'Neck', cause: 'swap', ref: { own: true, node: 'Ear', px: 1 } }), 'Neck predicted on its own Ear', 'own sentence');

// ---- matchScanCameras ------------------------------------------------------------
const scan = (video, camera, videoIndex) => ({ key: videoIndex + '|' + video + '|' + camera, video, camera, videoIndex });
const P = [
    { id: 's0:Camera1_topB', camera: 'Camera1_topB', videos: ['[2026]-s#0066-Camera1_topB.mp4'] },
    { id: 's0:Camera2_topC', camera: 'Camera2_topC', videos: [] },
    { id: 's1:Camera2_topC', camera: 'Camera2_topC', videos: [] },
    { id: 's0:Cam5', camera: 'Cam5', videos: ['other-recording.mp4'] },
    { id: 's0:cam0', camera: 'cam0', videos: ['0.mp4'] },
    { id: 's1:cam0', camera: 'cam0', videos: ['0.mp4'] },
    { id: 's0:cam9', camera: 'cam9', videos: ['0.mp4'] },
    { id: 's0:Side', camera: 'Side', videos: [] },
];
const S = [
    scan('[2026]-s#0066-Camera1_topB.mp4', 'renamedFolder', 1),   // video name wins over the folder
    scan('x.mp4', 'Camera2_topC', 2),                             // camera in two sessions: ask
    scan('y.mp4', 'Cam5', 3),                                     // camera's video differs: ask
    scan('0.mp4', 'cam9', 4),                                     // campy: generic name never matches alone; camera does
    scan('0.mp4', 'cam0', 5),                                     // campy, two sessions: ask
    scan('z.mp4', 'Camera0_mid', 6),                              // nothing
    scan('q.mp4', 'SIDE', 7),                             // case-insensitive camera fallback
];
const M = mc.matchScanCameras(S, P);
const st = (k) => M.get(S[k].key);
eq(st(0).status + ':' + st(0).cam.id + ':' + st(0).how, 'matched:s0:Camera1_topB:video', 'distinctive video name');
eq(st(1).status + ':' + st(1).candidates.length, 'ambiguous:2', 'same camera name in two sessions is asked');
eq(st(2).status, 'ambiguous', "the camera's known video is another file: asked");
ok(/other-recording/.test(st(2).reason), 'the reason names the project video');
eq(st(3).status + ':' + st(3).cam.id + ':' + st(3).how, 'matched:s0:cam9:camera', '0.mp4 matches by camera, not video');
eq(st(4).status + ':' + st(4).candidates.length, 'ambiguous:2', 'campy 0.mp4 in two sessions: asked, not matched on the name');
eq(st(5).status, 'unmatched', 'no camera, no video');
ok(/Camera0_mid/.test(st(5).reason), 'unmatched reason names the camera');
eq(st(6).status + ':' + (st(6).cam && st(6).cam.id), 'matched:s0:Side', 'case-insensitive camera name');
// A video name the scan uses for two cameras is not distinctive.
const dup = mc.matchScanCameras([scan('a.mp4', 'Cam5', 0), scan('a.mp4', 'Camera1_topB', 1)],
    [{ id: 'A', camera: 'Cam5', videos: ['a.mp4'] }, { id: 'B', camera: 'Camera1_topB', videos: [] }]);
eq([...dup.values()].map((m) => m.status + ':' + (m.cam && m.cam.id)).join(','), 'matched:A,matched:B',
    'a repeated video name falls back to the camera name');

// ---- reviewEntries: filter + worst first ----------------------------------------------
const rows = mc.parseModelCheck(JSON.stringify([
    row({ animal: 0, has_errors: true, max_px: 12, split: 'training', node_errors: { Nose: { px: 12, cause: 'swap', predicted_on: 'its own Ear (1.0 px)' } } }),
    row({ animal: 1, has_errors: true, max_px: 40, node_errors: { Nose: { px: 40, cause: 'background', predicted_on: null } } }),
    row({ animal: 2, has_errors: true, max_px: NaN }),
    row({ animal: 3, has_errors: false, max_px: 3 }),
]).replace(/"max_px":null/, '"max_px":NaN')).rows;
eq(mc.reviewEntries(rows).map((r) => r.animal).join(','), '2,1,0', 'rows with errors only, missed detection first, then worst error');
eq(mc.reviewEntries(rows, { split: 'training' }).map((r) => r.animal).join(','), '0', 'split filter');
eq(mc.reviewEntries(rows, { cause: 'background' }).map((r) => r.animal).join(','), '1', 'cause filter');
eq(mc.reviewEntries(rows, { cause: 'missed_detection' }).map((r) => r.animal).join(','), '2', 'missed detection filter');
eq(mc.formatPx(32.5333), '32.5 px', 'formatPx');

// ---- matchAnimals ------------------------------------------------------------------------
// Three animals, labels as the sweep saw them (file order). Animal 1's Ear_L was
// read 20 px from its own Ear_L and 2.0 px from animal 0's Ear_L, so the two
// Ear_L labels are 18..22 px apart; its Nose 15 px off, 3.0 px from its own Ear_R.
const A0 = { Ear_L: [100, 100], Ear_R: [110, 100], Nose: [105, 90] };
const A1 = { Ear_L: [100, 120], Ear_R: [110, 120], Nose: [105, 135] };   // Ear_L 20 px from A0's
const A2 = { Ear_L: [300, 300], Ear_R: [310, 300], Nose: [305, 290] };
const frameRows = mc.parseModelCheck(JSON.stringify([
    row({ animal: 0 }),
    row({ animal: 1, has_errors: true, max_px: 20, node_errors: {
        Ear_L: { px: 20, cause: 'neighbour_same_node', predicted_on: "animal 0's Ear_L (2.0 px)" },
        Nose: { px: 15, cause: 'own_node', predicted_on: 'its own Ear_R (3.0 px)' },   // |Nose-Ear_R| = 15.8: in [12, 18]
    } }),
    row({ animal: 2, has_errors: true, max_px: 14, node_errors: { Nose: { px: 14, cause: 'background', predicted_on: null } } }),
])).rows;
const inst = (pts) => ({ points: pts });
let res = mc.matchAnimals(frameRows, [inst(A0), inst(A1), inst(A2)]);
eq(res.get(1).status + ':' + res.get(1).index + ':' + res.get(1).checks, 'verified:1:2', 'file order, both distances agree');
eq(res.get(2).status + ':' + res.get(2).index, 'order:2', 'background only: file order, nothing to check');
ok(!res.has(0), 'only rows with errors are matched');

// The project holds the same animals in another order: positions find animal 1.
res = mc.matchAnimals(frameRows, [inst(A2), inst(A0), inst(A1)]);
eq(res.get(1).status + ':' + res.get(1).index, 'positions:2', 'reordered: the only instance whose nodes fit');
eq(res.get(2).status + ':' + res.get(2).index, 'order:2', 'no distance: file order is all there is (and is not verified)');

// An extra animal labelled since: counts differ.
const A3 = { Ear_L: [500, 500], Ear_R: [510, 500], Nose: [505, 490] };
res = mc.matchAnimals(frameRows, [inst(A0), inst(A1), inst(A2), inst(A3)]);
eq(res.get(1).status + ':' + res.get(1).index, 'positions:1', 'count differs: positions still find it');
eq(res.get(2).status, 'unmatched', 'count differs and no distance: unmatched');
ok(/counted 3 .* project has 4/.test(res.get(2).reason), 'reason says the counts');

// Labels moved since the check: nothing fits.
const moved = { Ear_L: [100, 160], Ear_R: [110, 160], Nose: [105, 175] };
res = mc.matchAnimals(frameRows, [inst(A0), inst(moved), inst(A2)]);
eq(res.get(1).status, 'unmatched', 'edited labels: unmatched');
ok(/edited since/.test(res.get(1).reason), 'reason suggests the labels were edited');

// A node with an error missing from the instance in file order.
res = mc.matchAnimals(frameRows, [inst(A0), inst(A1), inst({ Ear_L: [300, 300] })]);
eq(res.get(2).status, 'unmatched', 'node with an error not labelled: unmatched');
ok(/no label on Nose/.test(res.get(2).reason), 'reason names the node');

// Two instances fit equally: ambiguous, never a guess.
const twin = { Ear_L: [100, 120], Ear_R: [110, 120], Nose: [105, 135] };
res = mc.matchAnimals(frameRows, [inst(A0), inst(moved), inst(twin), inst(twin)]);
eq(res.get(1).status, 'unmatched', 'two fitting instances: unmatched');
ok(/fit 2 of the animals/.test(res.get(1).reason), 'reason says how many fit');

// No instance at all.
res = mc.matchAnimals(frameRows, []);
ok(/no hand-labelled animal/.test(res.get(1).reason), 'empty frame');

// Tolerance: a distance printed to 0.1 px still passes at the edge.
const edge = mc.parseModelCheck(JSON.stringify([
    row({ animal: 0 }),
    row({ animal: 1, has_errors: true, node_errors: { Ear_L: { px: 17.96, cause: 'neighbour_same_node', predicted_on: "animal 0's Ear_L (2.0 px)" } } }),
])).rows;
eq(mc.matchAnimals(edge, [inst(A0), inst(A1)]).get(1).status, 'verified', 'a 0.04 px rounding slack passes');

// The search is capped: a row naming many neighbours among many animals gives up
// at once instead of trying M!/(M-k)! assignments on the page's thread.
eq(mc.searchSize(12, 7), 3991680, 'searchSize = M!/(M-k)!');
eq(mc.searchSize(3, 4), 0, 'more animals named than instances: no assignment');
// Scattered, so no other order of the animals gives the same distances.
const manyPts = (i) => { const o = {}; for (let j = 0; j < 7; j++) o['N' + j] = [(i * 397) % 1009 + j * 5, (i * i * 613) % 997]; return o; };
const manyRows = (named) => {
    const nodes = {};
    for (let k = 1; k <= named; k++) {
        const p = manyPts(0)['N' + k], q = manyPts(k)['N' + k], d = Math.hypot(p[0] - q[0], p[1] - q[1]);
        nodes['N' + k] = { px: d, cause: 'neighbour_same_node', predicted_on: `animal ${k}'s N${k} (0.5 px)` };
    }
    const rs = [row({ animal: 0, has_errors: true, max_px: 999, node_errors: nodes })];
    for (let a = 1; a < 12; a++) rs.push(row({ animal: a }));
    return mc.parseModelCheck(JSON.stringify(rs)).rows;
};
// File order reversed, so the order does not fit and the search must run.
const twelve = Array.from({ length: 12 }, (_, i) => inst(manyPts(11 - i)));
let t0 = performance.now();
res = mc.matchAnimals(manyRows(6), twelve);
const tooMany = performance.now() - t0;
eq(res.get(0).status, 'unmatched', '7 animals named among 12: past the cap, unmatched');
ok(/too many animals to search \(7 named among 12\)/.test(res.get(0).reason), 'reason says why: ' + res.get(0).reason);
ok(tooMany < 50, 'gives up at once (' + tooMany.toFixed(1) + ' ms)');
t0 = performance.now();
res = mc.matchAnimals(manyRows(3), twelve);
const searched = performance.now() - t0;
eq(res.get(0).status + ':' + res.get(0).index, 'positions:11', '4 named among 12 (11,880 assignments): searched, found');
console.log('  matchAnimals: 7 of 12 named gave up in ' + tooMany.toFixed(1) + ' ms; 4 of 12 searched in ' + searched.toFixed(1) + ' ms');

// ---- The region an entry zooms to ----
eq(mc.frameRegion([]), null, 'no box, no region');
eq(mc.frameRegion([null]), null, 'a box-less animal, no region');
// One 200 x 40 animal: a margin of 120 px each side (60% of its larger side).
let g = mc.frameRegion([{ x0: 100, y0: 200, x1: 300, y1: 240 }]);
eq([g.x0, g.x1, g.y0, g.y1].join(), [-20, 420, 80, 360].join(), 'margin of 60% of the larger side, centred');
// The animal and the neighbour its nodes were predicted on: both inside.
g = mc.frameRegion([{ x0: 100, y0: 100, x1: 160, y1: 400 }, { x0: 500, y0: 300, x1: 560, y1: 350 }]);
ok(g.x0 < 100 && g.x1 > 560 && g.y0 < 100 && g.y1 > 400, 'covers both animals');
eq([g.x0, g.y1].join(), [100 - 180, 400 + 180].join(), 'margin from the larger animal (300 px side)');
// A tiny animal still gets the minimum square.
g = mc.frameRegion([{ x0: 10, y0: 10, x1: 12, y1: 12 }]);
eq([g.x1 - g.x0, g.y1 - g.y0].join(), [mc.MODEL_CHECK_MIN_FRAME_PX, mc.MODEL_CHECK_MIN_FRAME_PX].join(), 'tiny animal: minimum square');

// ---- The ring names' column
eq(mc.spreadLabels([10, 12, 11, 100], 10, 0, 1000).join(), '10,30,20,100', 'close names pushed apart, in their own order');
eq(mc.spreadLabels([95, 96, 97], 10, 0, 100).join(), '80,90,100', 'a column past the bottom is pulled back inside');
eq(mc.spreadLabels([50, 300], 10, 0, 1000).join(), '50,300', 'names with room stay at their rings');
eq(mc.spreadLabels([], 10, 0, 100).length, 0, 'no rings, no names');

console.log(`\ntest-model-check: ${passed} passed, ${failed} failed`);
if (failed) { failures.forEach((f) => console.error(' - ' + f)); process.exit(1); }
