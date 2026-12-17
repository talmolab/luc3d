/**
 * Copying a pose (ui/pose-copy.js), as SLEAP 1.6.5's Ctrl+click does
 * (`QtInstance.duplicate_instance` → `AddInstance` with `copy_instance`).
 *
 * Checks:
 *   1. which click copies: Cmd+click on a Mac, Ctrl+click elsewhere, left
 *      button only, not with Alt or Shift;
 *   2. which click hides / shows a node: right-click everywhere, and
 *      Ctrl+click on a Mac only (elsewhere it now copies);
 *   3. a user pose's copy: same places, a new user pose, no track, hidden and
 *      occluded nodes kept, its own coordinates (editing it leaves the source);
 *   4. a prediction's copy keeps its track (SLEAP: only a prediction's track is
 *      copied); an occluded predicted node is hidden in the copy; a node the
 *      prediction lacks is placed near the others and hidden;
 *   5. a reprojection's copy has no track; nothing to copy gives null.
 * The clicks on the real app: tests/e2e/copy-pose-click.mjs.
 */
import { pathToFileURL } from 'url';
import path from 'path';

const pc = await import(pathToFileURL(path.resolve('ui/pose-copy.js')).href);
const pd = await import(pathToFileURL(path.resolve('pose/pose-data.js')).href);
const { Instance } = pd;

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ✓ ' + msg); } else { failed++; console.log('  ✗ ' + msg); }
};
const ev = (o) => Object.assign({ button: 0, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }, o);

console.log('1. the copy click');
check(pc.isCopyPoseClick(ev({ metaKey: true }), true), 'Cmd+click copies on a Mac');
check(!pc.isCopyPoseClick(ev({ ctrlKey: true }), true), 'Ctrl+click does not copy on a Mac');
check(pc.isCopyPoseClick(ev({ ctrlKey: true }), false), 'Ctrl+click copies elsewhere');
check(!pc.isCopyPoseClick(ev({ metaKey: true }), false), 'the Windows key + click does not copy elsewhere');
check(!pc.isCopyPoseClick(ev({}), false) && !pc.isCopyPoseClick(ev({}), true), 'a plain click does not copy');
check(!pc.isCopyPoseClick(ev({ button: 2, ctrlKey: true }), false), 'not with the right button');
check(!pc.isCopyPoseClick(ev({ ctrlKey: true, altKey: true }), false) &&
    !pc.isCopyPoseClick(ev({ ctrlKey: true, shiftKey: true }), false), 'not with Alt or Shift');
check(pc.isApplePlatform({ platform: 'MacIntel' }) && !pc.isApplePlatform({ platform: 'Win32' }) &&
    !pc.isApplePlatform({ platform: 'Linux x86_64' }) && !pc.isApplePlatform(null), 'Mac told from the platform');

console.log('2. the hide / show node click');
check(pc.isNodeToggleClick(ev({ button: 2 }), true) && pc.isNodeToggleClick(ev({ button: 2 }), false), 'right-click everywhere');
check(pc.isNodeToggleClick(ev({ ctrlKey: true }), true), 'Ctrl+click on a Mac (its right-click)');
check(!pc.isNodeToggleClick(ev({ ctrlKey: true }), false), 'not Ctrl+click elsewhere, which copies');
check(!pc.isNodeToggleClick(ev({ metaKey: true }), true), 'not Cmd+click on a Mac, which copies');

console.log('3. a user pose');
const user = new Instance([[10, 20], [30, 40], [50, 60]], 2, 'user', 1);
user.nulledNodes = new Set([1]);
user.setOccluded(1, true);
user.setOccluded(2, true);
const u = pc.copyPose(user);
check(u && u !== user && u.type === 'user', 'a new user pose');
check(u.getX(0) === 10 && u.getY(0) === 20 && u.getX(2) === 50 && u.getY(2) === 60, 'on the same spot');
check(u.trackIdx === null, `no track (got ${u.trackIdx})`);
check(u.identityId === null && u.modified === true && u.score === 1, 'no identity, modified, score 1');
check(u.nulledNodes && u.nulledNodes.has(1) && u.nulledNodes.size === 1, 'the hidden node stays hidden');
check(u.isOccluded(1) && u.isOccluded(2) && !u.isOccluded(0), 'occlusion bits copied');
check(JSON.stringify(u.untouchedNodes()) === '[0,1,2]', `every node of the copy starts untouched, as SLEAP 1.6.5's copies (got ${JSON.stringify(u.untouchedNodes())})`);
u.setPoint(0, 99, 99);
u.nulledNodes.add(0);
check(user.getX(0) === 10 && !user.nulledNodes.has(0), 'editing the copy leaves the source');

console.log('4. a prediction');
const pred = new Instance([[100, 100], null, [120, 140]], 3, 'predicted', 0.7);
pred.setOccluded(2, true);
const p = pc.copyPose(pred);
check(p.type === 'user' && p.trackIdx === 3, `a user pose on the prediction's track (got ${p.type}, ${p.trackIdx})`);
check(p.getX(0) === 100 && p.getY(2) === 140, 'placed nodes on the same spot');
check(p.hasPoint(1) && Math.hypot(p.getX(1) - 110, p.getY(1) - 120) <= 21, 'the missing node placed near the others');
check(p.nulledNodes.has(1) && p.nulledNodes.has(2) && !p.nulledNodes.has(0),
    'the missing and the occluded node are hidden, the seen one is not');
check(pred.type === 'predicted' && !pred.hasPoint(1), 'the prediction is left as it was');
check(JSON.stringify(p.untouchedNodes()) === '[0,1,2]' && pred.untouchedNodes() === null,
    `a prediction's copy starts with every node untouched, the prediction untouched by it (got ${JSON.stringify(p.untouchedNodes())})`);
const trackless = new Instance([[1, 1], [2, 2], [3, 3]], null, 'predicted', 0.5);
check(pc.copyPose(trackless).trackIdx === null, 'a trackless prediction gives a trackless copy');

console.log('5. a reprojection, and nothing');
const rep = new Instance([[5, 5], [6, 6], [7, 7]], 4, 'reprojected', 1);
check(pc.copyPose(rep).trackIdx === null && pc.copyPose(rep).type === 'user', 'a reprojection: a user pose, no track');
check(pc.copyPose(new Instance([null, null, null], 0, 'user', 1)) === null, 'a pose with no node placed: nothing');
check(pc.copyPose(null) === null, 'no pose: nothing');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
