/**
 * test-pose-done.mjs — Shift+click marks a pose done (pose/pose-done.js), as
 * in SLEAP 1.6.5, and Cmd/Ctrl+Z undoes only that, only while the pose is
 * unedited.
 *
 *   1. which press is the mark-done click (Shift alone, left button);
 *   2. `markPoseDone`: a user pose's every node touched, hidden ones too; a
 *      prediction, a reprojection and a pose already done are left alone;
 *   3. `undoMarkPoseDone`: puts the untouched nodes back once; refused after a
 *      move, a hide, an occlusion, a change of type, a node marked untouched
 *      again, or when the caller says the pose is gone;
 *   4. what a save writes (`Instance.isComplete`) follows.
 * Fails on main: pose/pose-done.js does not exist.
 */
import { pathToFileURL } from 'url';
import path from 'path';

const imp = (p) => import(pathToFileURL(path.resolve(p)).href);
const pd = await imp('pose/pose-data.js');
const done = await imp('pose/pose-done.js');

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ✓ ' + msg); } else { failed++; console.log('  ✗ ' + msg); }
};
const J = (x) => JSON.stringify(x);
const { Instance } = pd;
const { isMarkDoneClick, markPoseDone, undoMarkPoseDone } = done;

console.log('1. the click');
{
    const ev = (o) => Object.assign({ button: 0, shiftKey: true, altKey: false, ctrlKey: false, metaKey: false }, o);
    check(isMarkDoneClick(ev({})), 'Shift + left button');
    check(!isMarkDoneClick(ev({ shiftKey: false })), 'not without Shift');
    check(!isMarkDoneClick(ev({ button: 2 })), 'not the right button');
    check(!isMarkDoneClick(ev({ altKey: true })), 'not Shift+Alt');
    check(!isMarkDoneClick(ev({ ctrlKey: true })), 'not Shift+Ctrl');
    check(!isMarkDoneClick(ev({ metaKey: true })), 'not Shift+Cmd');
    check(!isMarkDoneClick(null), 'not nothing');
}

const fresh = () => {
    const i = new Instance([[1, 1], [2, 2], [3, 3]], 0, 'user', 1);
    i.markAllUntouched();
    i.setUntouched(1, false);
    return i;
};

console.log('2. markPoseDone');
{
    const i = fresh();
    i.nulledNodes = new Set([2]);
    const rec = markPoseDone(i);
    check(rec && J(rec.before) === '[0,2]', `the record keeps the untouched nodes (${rec && J(rec.before)})`);
    check(i.untouchedNodes() === null, 'every node touched, the hidden one too (as SLEAP: every drawn node)');
    check(J([[i.getX(0), i.getY(0)], [i.getX(1), i.getY(1)]]) === '[[1,1],[2,2]]', 'nothing moved');
    check(markPoseDone(i) === null, 'a pose already done: nothing to do, no record');
    const p = new Instance([[1, 1], [2, 2], [3, 3]], 0, 'predicted', 0.9);
    p.markAllUntouched();
    check(markPoseDone(p) === null && J(p.untouchedNodes()) === '[0,1,2]', 'a prediction is left alone');
    const r = new Instance([[1, 1], [2, 2], [3, 3]], 0, 'reprojected', 1);
    check(markPoseDone(r) === null, 'a reprojection is left alone');
    check(markPoseDone(null) === null, 'no pose: nothing');
}

console.log('3. undoMarkPoseDone');
{
    const i = fresh();
    const rec = markPoseDone(i);
    check(undoMarkPoseDone(rec) === true && J(i.untouchedNodes()) === '[0,2]', 'puts the untouched nodes back');
    check(undoMarkPoseDone(null) === false, 'no record: nothing');

    const edits = {
        'a node moved': (x) => x.setPoint(0, 5, 5),
        'a node hidden': (x) => { x.nulledNodes = new Set([0]); },
        'a node occluded': (x) => x.setOccluded(1, true),
        'the type changed': (x) => { x.type = 'predicted'; },
        'a node untouched again': (x) => x.setUntouched(0, true),
    };
    for (const [what, edit] of Object.entries(edits)) {
        const j = fresh();
        const rj = markPoseDone(j);
        const beforeUndo = j.untouchedNodes();
        edit(j);
        const after = j.untouchedNodes();
        check(undoMarkPoseDone(rj) === false && J(j.untouchedNodes()) === J(after),
            `refused after ${what} (untouched stays ${J(after)}; was ${J(beforeUndo)} after the click)`);
    }
    const k = fresh();
    const rk = markPoseDone(k);
    check(undoMarkPoseDone(rk, () => false) === false && k.untouchedNodes() === null, 'refused when the pose is gone');
    check(undoMarkPoseDone(rk, () => true) === true, 'allowed when it is still there');
}

console.log('4. what a save writes');
{
    // `Instance.isComplete` is the `complete` every writer saves
    // (import-export/slp-labels-build.js, file-io.js); e2e
    // shift-click-pose-done reads it back from a saved file.
    const i = fresh();
    const comp = () => [0, 1, 2].map(k => i.isComplete(k));
    check(J(comp()) === '[false,true,false]', `before: ${J(comp())}`);
    const rec = markPoseDone(i);
    check(J(comp()) === '[true,true,true]', `after Shift+click: ${J(comp())}`);
    undoMarkPoseDone(rec);
    check(J(comp()) === '[false,true,false]', `after the undo: ${J(comp())}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
