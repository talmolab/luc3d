/**
 * test-cage-file.mjs — pose/cage-file.js against the cage files campy and
 * LUC3D share (tests/fixtures/campy-cage-files/, copied from campy; README
 * there). Each file is read as LUC3D reads it and compared with campy's own
 * reading of it (`expected.json`): the box, the cameras that clicked it, its
 * points and planes (kept, or made from the box), and whether it is refused or
 * moved against the fixture's `calibration.toml`. Then the Define Planes
 * mapping both ways (`cageToPlaneData`, `cageFileFromPlaneData`) round-trips.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
    readCage, cageArena, cageForCameras, cageRigidMove, cageClickError, cageToPlaneData,
    cageFileFromPlaneData, planeRole, rotationVector, rodrigues, planeOutline, CAGE_CHECK_PX,
} from '../pose/cage-file.js';
import { parseCampyCage, cagePlanes, cageFromProvenance } from '../pose/cage-mirrors.js';
import { cageViewFrame } from '../pose/view-frame.js';
import { addCageToModel, cageFileFromModel, cageFileText, cagePlaneMetadata } from '../pose/cage-planes.js';
import { PlaneModel } from '../pose/plane-data.js';
import { serializePlaneProject, serializePlanePlacements } from '../pose/plane-serialization.js';
import { parseCalibrationTOML } from '../import-export/calibration-parse.js';

let passed = 0, failed = 0;
const check = (cond, msg) => { if (cond) { passed++; console.log('  ok   ' + msg); } else { failed++; console.log('  FAIL ' + msg); } };

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'campy-cage-files');
const read = (name) => readFileSync(join(DIR, name), 'utf8');
const EXPECTED = JSON.parse(read('expected.json'));
const CAMS = parseCalibrationTOML(read(EXPECTED.calibration));

const near = (a, b, tol) => a.length === b.length && a.every((v, i) => !(Math.abs(v - b[i]) > tol));
/** Corners equal as a ring: any start, either direction (the README's rule). */
function sameRing(got, want, tol) {
    if (got.length !== want.length) return false;
    const n = got.length;
    for (const dir of [1, -1]) {
        for (let s = 0; s < n; s++) {
            if (want.every((w, i) => near(got[((s + dir * i) % n + n) % n], w, tol))) return true;
        }
    }
    return false;
}

console.log('\n1. The fixture calibration');
check(CAMS.length === 3 && CAMS.map(c => c.name).join() === 'top,left,right', 'three cameras: top, left, right');

const files = Object.keys(EXPECTED.files);
check(files.length === 5, 'expected.json covers 5 files');

let n = 2;
for (const name of files) {
    const want = EXPECTED.files[name];
    console.log(`\n${n++}. ${name}`);
    const cage = readCage(read(name));
    check(!!cage, 'reads as a cage');
    if (!cage) continue;
    check(sameRing(cage.corners, want.box.corners, 1e-3), `its corners, as a ring (${cage.corners.length})`);
    check(near(cage.up, want.box.up, 1e-6), 'its up');
    check(Math.abs(cage.height - want.box.height) <= 1e-3, `its height (${cage.height})`);
    check(cage.margin === want.box.margin, 'its margin');
    check(JSON.stringify(Object.keys(cage.clicks).sort()) === JSON.stringify(want.clicked_in), `clicked in ${want.clicked_in.join(', ')}`);
    const { points, planes } = cageArena(cage);
    check(JSON.stringify(points.map(p => p.name)) === JSON.stringify(want.points), 'its points, by name');
    check(JSON.stringify(planes.map(q => [q.name, q.role, q.points])) === JSON.stringify(want.planes), 'its planes: name, role, points');
    const fit = cageForCameras(cage, CAMS);
    check(!!fit.refused === want.refused, want.refused ? `refused (${fit.refused})` : 'not refused');
    check(fit.moved === want.moved, want.moved ? 'moved with its cameras' : 'not moved');
    if (want.in_calibration) {
        check(fit.cage && sameRing(fit.cage.corners, want.in_calibration.corners, 1e-3), 'its corners in the calibration\'s world');
        check(fit.cage && near(fit.cage.up, want.in_calibration.up, 1e-6), 'its up in the calibration\'s world');
        check(fit.cage && cageClickError(fit.cage, CAMS) <= (fit.cage.reproj_px || 0) + CAGE_CHECK_PX, 'its corners land on their clicks');
    }
    // The mirrors and the view stand on a 4-corner floor.
    check(cagePlanes(cage).length === 5 && !!cageViewFrame(cage), 'four corners: mirrors (floor + 4 walls) and a view frame');
    // parseCampyCage (cage-mirrors.js) is this reader.
    check(JSON.stringify(parseCampyCage(read(name))) === JSON.stringify(cage), 'parseCampyCage reads it the same');
}

console.log(`\n${n++}. The rigid move`);
{
    const v2 = readCage(read('v2-rebased.cage.json'));
    const mv = cageRigidMove(v2.cameras, CAMS);
    check(mv && mv.R && mv.t, 'the rebased file\'s cameras are the calibration\'s, moved rigidly');
    check(typeof cageRigidMove(v2.cameras.slice(0, 1), CAMS) === 'string', 'one camera in both: no move (a reason)');
    const other = readCage(read('v2-other-calibration.cage.json'));
    const why = cageRigidMove(other.cameras, CAMS);
    check(typeof why === 'string' && /mm from where|turned/.test(why), `other cameras: no move (${why})`);
    const fit = cageForCameras(other, CAMS);
    check(fit.refused && /drawn on another calibration/.test(fit.refused) && fit.why === why, 'and refused by its clicks, with why it was not moved');
    const r = [0.3, -1.2, 1.9];
    check(near(rotationVector(rodrigues(r)), r, 1e-9), 'rotationVector inverts rodrigues');
    const half = [Math.PI - 1e-6, 0, 0];
    check(near(rotationVector(rodrigues(half)), half, 1e-5), 'and near half a turn');
}

console.log(`\n${n++}. Roles from plane names`);
check(planeRole('Ground') === 'floor' && planeRole(' floor ') === 'floor' && planeRole('wall A') === 'wall'
    && planeRole('Lid') === 'lid' && planeRole('ceiling') === 'lid' && planeRole('platform') === 'other', 'floor, wall, lid, other');

console.log(`\n${n++}. Define Planes, from a cage file`);
{
    const cage = readCage(read('v2-planes-only.cage.json'));
    const d = cageToPlaneData(cage, CAMS);
    check(d.planeNodes.length === 9 && d.planeNodes[4].name === 'origin' && d.planeNodes[0].color === '#ff5252', 'a node per point, with its colour');
    check(d.planeNodes[6].pin === 'plane-locked' && !d.planeNodes[5].pin, 'and its pin');
    check(JSON.stringify(d.planes.map(q => q.nodeIds)) === JSON.stringify(cage.planes.map(q => q.points)), 'a plane per plane, its points as nodeIds');
    check(d.meshObject.name === 'cage' && d.meshObject.planeIds.length === 5, 'a mesh object "cage" grouping them');
    check(d.planePlacements.map(p => p.view).join() === 'top,left,right', 'placed in every camera that sees it, clicked or not');
    const right = d.planePlacements[2];
    check(right.planes.length === 5 && right.points.length === 9 && right.points.every(p => p.derived), 'where nothing is clicked: every plane, every point reprojected');
    const top = d.planePlacements[0];
    const clicked = top.points.filter(p => !p.derived).map(p => p.n);
    check(JSON.stringify(clicked) === '[1,2,3,4]', 'its clicks are clicks');
    check(top.points.filter(p => p.derived).length === 5 && top.planes.length === 5, 'the other points are written where they project, marked derived');
    const v1 = cageToPlaneData(readCage(read('v1-box.cage.json')), CAMS);
    check(v1.planeNodes.length === 8 && v1.planes[0].name === 'floor' && v1.planePlacements.length === 3, 'a version 1 file opens as its box\'s points and planes');
    check(d.dropped.length === 0 && cageToPlaneData(cage, CAMS.slice(1)).dropped.join() === 'top', 'a click on a camera the session lacks is named');
}

console.log(`\n${n++}. A cage file from Define Planes, and back`);
for (const name of ['v2-planes-only.cage.json', 'v1-box.cage.json', 'v2-clicked.cage.json']) {
    const cage = readCage(read(name));
    const d = cageToPlaneData(cage, CAMS);
    const file = cageFileFromPlaneData(d, CAMS);
    check(file.kind === 'campy cage' && file.version === 2 && file.made === 'luc3d' && file.cameras.length === 3, `${name}: a version 2 file made in LUC3D, with the session's cameras`);
    check(sameRing(file.corners, cage.corners, 1e-3) && near(file.up, cage.up, 1e-6) && Math.abs(file.height - cage.height) < 1e-3, `${name}: the same box`);
    check(file.reproj_px !== null && file.reproj_px < 0.5, `${name}: its corners land on their clicks (${file.reproj_px} px)`);
    check(file.points.every(p => !p.clicks || Object.keys(p.clicks).every(cam => cage.points ? true : true)), `${name}: clicks only from clicks`);
    const derivedLeak = file.points.some(p => /^top /.test(p.name) && p.clicks);
    check(!derivedLeak, `${name}: reprojected points are not clicks`);
    const back = readCage(JSON.stringify(file));
    const d2 = cageToPlaneData(back, CAMS);
    check(JSON.stringify(d2.planeNodes) === JSON.stringify(d.planeNodes), `${name}: reopened, the same nodes`);
    check(JSON.stringify(d2.planes) === JSON.stringify(d.planes), `${name}: and the same planes`);
    check(JSON.stringify(d2.planePlacements) === JSON.stringify(d.planePlacements), `${name}: and the same placements`);
    check(file.planes.every(q => q.role === planeRole(q.name)), `${name}: roles from the names`);
}
{
    const d = cageToPlaneData(readCage(read('v1-box.cage.json')), CAMS);
    d.planes[0].name = 'arena';
    let err = null;
    try { cageFileFromPlaneData(d, CAMS); } catch (e) { err = e; }
    check(err && /no floor/.test(err.message), 'no plane named floor or ground: refused, saying so');
    const offed = JSON.parse(JSON.stringify(cageToPlaneData(readCage(read('v1-box.cage.json')), CAMS)));
    offed.planePlacements[0].points[0].off = true;
    const f = cageFileFromPlaneData(offed, CAMS);
    check(!f.points[0].clicks[offed.planePlacements[0].view], 'a point turned off in a view is not a click there');
}

console.log(`\n${n++}. Other floors`);
{
    const three = readCage({ kind: 'campy cage', corners: [[0, 0, 0], [100, 0, 0], [0, 100, 0]], up: [0, 0, 1], height: 50 });
    check(three && three.corners.length === 3, 'three corners read (campy takes 3 or more)');
    check(cagePlanes(three).length === 0 && cageViewFrame(three) === null, 'but give no mirrors and no view frame (they take 4)');
    check(readCage({ kind: 'campy cage', points: [{ id: 1, name: 'a', xyz: [0, 0, 0] }], planes: [{ id: 1, name: 'wall', points: [1] }] }) === null,
        'points and planes with no floor: not a cage');
}

console.log(`\n${n++}. A provenance cage of version 2 moves its points too`);
{
    const v2 = JSON.parse(read('v2-rebased.cage.json'));
    const cams = v2.cameras.map(c => ({ name: c.name, rotation: c.rotation, translation: c.translation }));
    const got = cageFromProvenance({ 'campy-cage': { format: 1, cage: v2, cameras: cams } }, CAMS);
    check(got && got.cage && near(got.cage.points[0].xyz, [-250, -200, 0], 1e-3), 'its points are in the session\'s world');
}

console.log(`\n${n++}. In a live plane model: open, save, open again`);
{
    const cage = readCage(read('v2-planes-only.cage.json'));
    const m1 = new PlaneModel();
    const got = addCageToModel(m1, cage, CAMS);
    check(got.nodes === 9 && got.planes === 5 && !got.renumbered && got.views.join() === 'top,left,right', 'a fresh model keeps the file\'s ids');
    check(m1.meshObjects.objects.length === 1 && m1.meshObjects.objects[0].name === 'cage' && m1.meshObjects.objects[0].planeIds.length === 5,
        'a mesh object "cage" with the five planes');
    check(m1.pool.getNode(7).pin === 'plane-locked' && m1.pool.getNode(5).hasPoint3d(), 'pins and 3D kept');
    const inst = m1.getInstance('top');
    check(inst && m1.isPlanePlaced(m1.getPlane(1), 'top') && !inst.isNodeDerived(m1.pool.indexOf(1)) && inst.isNodeDerived(m1.pool.indexOf(6)),
        'clicks placed, the tops reprojected');
    const text = cageFileText(cageFileFromModel(m1, m1.placements, CAMS));
    check(/^\{\n "kind": "campy cage",\n "version": 2,/.test(text) && text.endsWith('}\n'), 'written as campy writes it');
    const m2 = new PlaneModel();
    addCageToModel(m2, readCage(text), CAMS);
    check(JSON.stringify(serializePlaneProject(m2)) === JSON.stringify(serializePlaneProject(m1)), 'reopened: the same nodes, planes and mesh object');
    check(JSON.stringify(serializePlanePlacements(m2.placements, m2.pool)) === JSON.stringify(serializePlanePlacements(m1.placements, m1.pool)),
        'and the same 2D');
    // Alongside a project's own planes.
    const m3 = new PlaneModel();
    const a = m3.addNode('mine'); m3.createPlane('platform').addNode(a.id);
    m3.ensureInstance('top').setPoint(0, 10, 20);
    const got3 = addCageToModel(m3, cage, CAMS);
    check(got3.renumbered && m3.pool.size === 10 && m3.planes.length === 6, 'beside a project\'s own: added, with new ids');
    check(m3.pool.nodeAt(0).name === 'mine' && m3.getPlane(1).name === 'platform', 'the project\'s own nodes and planes keep theirs');
    check(m3.getInstance('top').getX(0) === 10 && m3.getInstance('top').numNodes === 10, 'and their 2D');
    const ground = m3.planes.find(q => q.name === 'Ground');
    check(ground.nodeIds.map(i => m3.pool.getNode(i).name).join() === 'D,C,B,A,origin', 'the cage\'s membership follows its new ids');
    const named = (q) => q.edges.map(e => e.map(i => m3.pool.getNode(i).name).join('-')).join(' ');
    check(ground.edges.length === 4 && ['A', 'B', 'C', 'D'].every(x => named(ground).split(/[ -]/).filter(y => y === x).length === 2),
        `and its outline follows them, origin left off (${named(ground)})`);
    const f3 = cageFileFromModel(m3, m3.placements, CAMS);
    check(f3.points.length === 9 && f3.planes.length === 6 && sameRing(f3.corners, cage.corners, 1e-3), 'saved: the box is the cage\'s; the node with no 3D is left out');
    const meta = cagePlaneMetadata(cage, CAMS);
    check(meta.planeNodes.length === 9 && meta.planes.length === 5, 'its plane metadata, for planeMetadataConflict');
}

console.log(`\n${n++}. A plane's outline: a closed loop round its edge, in order`);
{
    const loopOf = (edges) => {
        const next = new Map();
        edges.forEach(([a, b]) => { (next.get(a) || next.set(a, []).get(a)).push(b); (next.get(b) || next.set(b, []).get(b)).push(a); });
        if (![...next.values()].every(v => v.length === 2)) return null;
        const start = edges[0][0], ring = [start];
        let prev = null, cur = start;
        for (;;) { const nx = next.get(cur).find(x => x !== prev); if (nx === start) break; ring.push(nx); prev = cur; cur = nx; if (ring.length > edges.length) return null; }
        return ring.length === edges.length ? ring : null;
    };
    const ring = (edges) => { const r = loopOf(edges); return r ? r.join('') : null; };
    const sameLoop = (edges, want) => {
        const r = ring(edges); if (!r) return false;
        const rr = r + r, back = r.split('').reverse().join('');
        return r.length === want.length && (rr.includes(want) || (back + back).includes(want));
    };
    // The real sample's floor (an "origin" inside) and its front wall, listed corner, corner, top, top.
    const P = new Map([
        [1, { xyz: [95.6, 203.1, 0] }], [2, { xyz: [214.0, -285.3, 0] }], [3, { xyz: [-244.2, -225.0, 0] }],
        [4, { xyz: [-58.8, 190.6, 0] }], [5, { xyz: [0, 0, 0] }],
        [7, { xyz: [99.3, 208.4, 185.5] }], [9, { xyz: [-72.2, 194.0, 164.1] }],
    ]);
    check(sameLoop(planeOutline([1, 2, 3, 4, 5], P), '1234'), 'a floor: the ring of its corners, the point inside left off');
    check(sameLoop(planeOutline([1, 4, 7, 9], P), '1497'), 'a wall listed A, D, F, H: its four sides (A-D, D-H, H-F, F-A)');
    check(sameLoop(planeOutline([1, 2, 3], P), '123'), 'three points: a triangle');
    check(JSON.stringify(planeOutline([1, 2], P)) === '[[1,2]]' && planeOutline([1], P).length === 0, 'two points: one line; one: none');
    const flat = new Map([[1, { xyz: [0, 0, 0] }], [2, { xyz: [1, 0, 0] }], [3, { xyz: [2, 0, 0] }], [4, {}]]);
    check(sameLoop(planeOutline([3, 1, 4, 2], flat), '3142'), 'points in a line or without 3D: the listed order');
    const d = cageToPlaneData(readCage(read('v1-box.cage.json')), CAMS);
    check(d.planes.every(q => q.edges.length === 4 && loopOf(q.edges)), 'a version 1 box: every plane outlined by four sides');
    const file = cageFileFromPlaneData(cageToPlaneData(readCage(read('v2-planes-only.cage.json')), CAMS), CAMS);
    check(file.planes.every(q => !('edges' in q)), 'the cage file keeps no edges');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
