/**
 * Picking a pose by keyboard (ui/pose-pick.js), as in SLEAP 1.6.5: keys 1–9
 * select the Nth pose drawn in a view, the backtick the next one.
 *
 * SLEAP 1.6.5 (`QtVideoPlayer.keyPressEvent`, `GuiState.increment_in_list`):
 * a number past the last pose selects nothing, and "select next" goes from
 * the last pose back to the first, or to the first with nothing selected.
 * Checks:
 *   1. the order: grouped poses in the frame's order, then ungrouped ones;
 *      only poses in this view, with a placed point;
 *   2. a kind not shown (User / Predictions off) is not counted;
 *   3. 1–9 by number; 0, past the end and non-numbers give nothing;
 *   4. next: after the current one, wrapping; the first with nothing (or a
 *      pose of another view) selected; nothing in an empty view.
 */
import { pathToFileURL } from 'url';
import path from 'path';

const pp = await import(pathToFileURL(path.resolve('ui/pose-pick.js')).href);
const pd = await import(pathToFileURL(path.resolve('pose/pose-data.js')).href);
const { Instance, InstanceGroup, UnlinkedInstance } = pd;

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ✓ ' + msg); } else { failed++; console.log('  ✗ ' + msg); }
};

const pose = (x, type) => new Instance([[x, 10], [x + 5, 20]], 0, type || 'user', 1);
function group(id, byCam) {
    const g = new InstanceGroup(id, -1);
    for (const [cam, inst] of Object.entries(byCam)) g.addInstance(cam, inst);
    return g;
}

const gA = group(1, { camA: pose(10), camB: pose(11) });
const gB = group(2, { camA: pose(30, 'predicted') });
const gC = group(3, { camB: pose(50) });                 // not in camA
const empty = new Instance([[NaN, NaN], [NaN, NaN]], 0, 'user', 1);
const gD = group(4, { camA: empty });                    // nothing placed in camA
const ulUser = new UnlinkedInstance(pose(70), 'camA', 901);
const ulPred = new UnlinkedInstance(pose(90, 'predicted'), 'camA', 902);
const groups = [gA, gB, gC, gD];
const unlinked = [ulUser, ulPred];
const label = (e) => !e ? 'none' : e.group ? 'g' + e.group.id : 'u' + e.unlinked.id;

console.log('1. order: grouped in frame order, then ungrouped; this view only');
{
    const list = pp.posesInView(groups, unlinked, 'camA');
    check(list.map(label).join(',') === 'g1,g2,u901,u902',
        `camA counts g1, g2, u901, u902 (got ${list.map(label).join(',')})`);
    const listB = pp.posesInView(groups, [], 'camB');
    check(listB.map(label).join(',') === 'g1,g3', `camB counts g1, g3 (got ${listB.map(label).join(',')})`);
    check(pp.posesInView(null, null, 'camA').length === 0, 'no groups and no ungrouped poses: an empty list');
}

console.log('2. a kind not shown is not counted');
{
    const noPred = pp.posesInView(groups, unlinked, 'camA', { predicted: false });
    check(noPred.map(label).join(',') === 'g1,u901', `Predictions off: g1, u901 (got ${noPred.map(label).join(',')})`);
    const noUser = pp.posesInView(groups, unlinked, 'camA', { user: false });
    check(noUser.map(label).join(',') === 'g2,u902', `User off: g2, u902 (got ${noUser.map(label).join(',')})`);
}

console.log('3. keys 1–9');
{
    const list = pp.posesInView(groups, unlinked, 'camA');
    check(label(pp.poseNumber(list, 1)) === 'g1', '1 picks the first pose');
    check(label(pp.poseNumber(list, 2)) === 'g2', '2 picks the second (a grouped prediction)');
    check(label(pp.poseNumber(list, 3)) === 'u901', '3 picks the first ungrouped pose');
    check(pp.poseNumber(list, 5) === null, 'past the last pose: nothing, as in SLEAP');
    check(pp.poseNumber(list, 0) === null, '0: nothing');
    check(pp.poseNumber(list, NaN) === null && pp.poseNumber(null, 1) === null, 'NaN or no list: nothing');
}

console.log('4. backtick: the next pose, wrapping');
{
    const list = pp.posesInView(groups, unlinked, 'camA');
    check(label(pp.nextPose(list, null)) === 'g1', 'nothing selected: the first');
    check(label(pp.nextPose(list, { group: gA })) === 'g2', 'after g1: g2');
    check(label(pp.nextPose(list, { group: gB })) === 'u901', 'after g2: the first ungrouped');
    check(label(pp.nextPose(list, { unlinked: ulUser })) === 'u902', 'after u901: u902 (matched by id)');
    check(label(pp.nextPose(list, { unlinked: new UnlinkedInstance(pose(1), 'camA', 902) })) === 'g1',
        'after the last: back to the first');
    check(label(pp.nextPose(list, { group: gC })) === 'g1', 'a pose not in this view selected: the first');
    check(pp.nextPose([], null) === null, 'an empty view: nothing');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
