/**
 * test-hand-identities.mjs — when Track All has a person's identities to ask
 * about (pose/hand-identities.js, Session.noteHandIdentityChange), on what the
 * tracker's own pass writes (pose/track-all-core.js), in plain Node:
 *  1. nothing to ask before a first run, after a run, or after the steps the app
 *     takes by itself (Triangulate All's regrouping, Propagate IDs → Tracks);
 *  2. every Session method a hand edit goes through asks, once per action;
 *  3. a swap undone by the same swap leaves nothing to ask, in order, however
 *     many; anything done in between keeps the count;
 *  4. identities a tracking run did not make ask with no count, until a whole
 *     run replaces them; one frame or a range neither hides nor invents work;
 *  5. an edit that changes nothing does not count.
 */
import * as pd from '../pose/pose-data.js';
import * as T from '../pose/track-all-core.js';
import * as G from '../pose/triangulate-all-core.js';
import { createGroupSolver } from '../pose/triangulation-pool.js';
import { deleteIdentityAt } from '../ui/track-identity-ops.js';
import { noteTrackerIdentities, identitiesToAskAbout } from '../pose/hand-identities.js';

let passed = 0, failed = 0;
const check = (cond, msg, extra) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
};
console.warn = () => {};

const cam = (n, r, t) => new pd.Camera(n, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], r, t, [640, 480]);
const CAMS = [cam('c0', [0, 0, 0], [0, 0, 0]), cam('c1', [0, 0.35, 0], [-12, 0, 3]), cam('c2', [0.35, 0, 0], [0, -12, 3])];
const OFFSETS = [[0, 0, 0], [2, 1, 0], [-2, 1, 0], [0, -2, 1], [1.5, 0, -1.5], [-1.5, 0, 1.5]];
/** Two animals over 30 frames, as per-camera predictions; `trackless` as sleap-nn predicts without tracking. */
function predictions(trackless) {
    const s = new pd.Session(CAMS, new pd.Skeleton('sk', OFFSETS.map((_, i) => 'n' + i), []), trackless ? [] : ['track_0', 'track_1'], 'S');
    for (let f = 0; f < 30; f++) {
        const fg = new pd.FrameGroup(f);
        [[-7, 0, 48], [7, 0, 48]].forEach((c, a) => CAMS.forEach(C => fg.addUnlinkedInstance(C.name, new pd.UnlinkedInstance(
            new pd.Instance(OFFSETS.map(o => C.project([c[0] + 0.05 * f * (a ? -1 : 1) + o[0], c[1] + o[1], c[2] + o[2]])), trackless ? null : a, 'predicted', 1), C.name))));
        s.addFrameGroup(fg);
    }
    return s;
}
/** Track All, as pose/tracker.js runs it, less the page. */
function trackAll(s) {
    T.clearTrackingState(s);
    noteTrackerIdentities(s, true);
    T.trackFramesInline(s, T.createTrackerRun(s, s.cameras, 2, null), s.frameIndices);
    return s;
}
const tracked = (trackless) => trackAll(predictions(trackless));
const ask = identitiesToAskAbout;
/** The next user action: the app's event handlers each run in a task of their own. */
const nextAction = () => new Promise(r => setImmediate(r));

console.log('-- 1. nothing by hand, nothing to ask --');
const s1 = predictions();
check(ask(s1) === null, 'predictions that were never tracked');
trackAll(s1);
check(s1.identities.length === 2 && s1.instanceGroups.get(29).length === 2, 'precondition: Track All made 2 identities and grouped every frame');
check(ask(s1) === null, 'right after Track All');
await G.groupByIdentityAndTriangulateResident(s1, s1.cameras, 'dlt',
    createGroupSolver(s1.cameras, { method: 'dlt', triangulateOnly: true, expectedGroups: 60 }), {});
await nextAction();
check(ask(s1) === null, 'after Triangulate All regrouped by identity', ask(s1));
s1.propagateIdentitiesToTracks();
await nextAction();
check(ask(s1) === null, 'after Propagate IDs → Tracks', ask(s1));

console.log('-- 2. each way to change identities or groups by hand --');
const EDITS = {
    'swap from a frame to the end (Alt+1–9, the group\'s menu)': s => s.swapIdentitiesForward(10, 0, 1),
    'swap in a range (a fixed ID switch)': s => s.swapIdentitiesInRange(5, 9, 0, 1),
    'swap in one view': s => s.swapIdentitiesForwardInCamera(10, 'c1', 0, 1),
    'identity (none) for a group': s => s.assignIdentityToGroup(s.instanceGroups.get(3)[0], -1),
    'identity along a track': s => s.propagateIdentity(10, 'c0', 0, s.addIdentity('extra').id),
    'identity (none) for a tracked pose': s => s.clearTrackIdentity(0, 'c0'),
    'Propagate Tracks → IDs': s => s.propagateTracksToIdentities(),
    'delete an identity': s => deleteIdentityAt(s, 1),
};
for (const [name, edit] of Object.entries(EDITS)) {
    const s = tracked();
    await nextAction();
    edit(s);
    const a = ask(s);
    check(a && a.changes === 1 && a.sinceTracking === true, name + ': asks, one change', a);
}
{
    const s = tracked();
    await nextAction();
    const g = s.instanceGroups.get(4)[0];
    const free = s.unlinkGroup(4, g);             // the app counts an Ungroup at its own function (ui/ui-wiring.js)
    check(ask(s) === null, 'unlinkGroup alone is no hand change (deleting a pose calls it too)');
    const regrouped = s.createGroupFromUnlinked(4, free.slice(0, 2));
    check(ask(s).changes === 1, 'group two poses by hand: asks');
    await nextAction();
    s.assignToGroup(4, free[2], regrouped);
    check(ask(s).changes === 2, '...and adding a third pose to the group is a second change');
}
{
    const s = tracked(true);
    await nextAction();
    const inst = s.unlinkGroup(4, s.instanceGroups.get(4)[0])[0].instance;
    s.assignIdentityToUnlinkedTrackless(4, 'c0', inst, 1);
    check(ask(s) && ask(s).changes === 1, 'identity for an ungrouped pose without a track: asks', ask(s));
}

console.log('-- 3. a swap undone --');
{
    const s = tracked();
    const act = async (fn) => { fn(); await nextAction(); };
    await nextAction();
    await act(() => s.swapIdentitiesInRange(5, 9, 0, 1));
    await act(() => s.swapIdentitiesInRange(20, 25, 0, 1));
    check(ask(s).changes === 2, 'two swaps: two changes');
    await act(() => s.swapIdentitiesInRange(20, 25, 1, 0));
    check(ask(s).changes === 1, 'the last one undone, named the other way round: one', ask(s));
    await act(() => s.swapIdentitiesInRange(5, 9, 0, 1));
    check(ask(s) === null, 'both undone: nothing to ask', ask(s));
    await act(() => s.swapIdentitiesInRange(5, 9, 0, 1));
    await act(() => s.assignIdentityToGroup(s.instanceGroups.get(3)[0], -1));
    await act(() => s.swapIdentitiesInRange(5, 9, 0, 1));
    check(ask(s).changes === 3, 'with another change in between, nothing is taken back', ask(s));
}

console.log('-- 4. identities no run here made; one frame and a range --');
{
    // A project as a loader leaves it: identities and groups, and nothing known about them.
    const file = tracked();
    file.handIdentity = predictions().handIdentity;
    file.identities[0].name = 'resident';
    let a = ask(file);
    check(a && a.changes === 0 && a.names.join() === 'resident,id_1' && a.reviewed === 0, 'asks, with no count, and names them', a);
    file._idSwitch = { results: {}, reviewed: new Set(['size:50:id_0:id_1', 'size:90:id_0:id_1']), fixes: [] };
    check(ask(file).reviewed === 2, 'and says how many rows are ticked in the ID Switches tab', ask(file));
    noteTrackerIdentities(file, false);
    check(ask(file) !== null, 'tracking one frame or a range leaves the others: still asks');
    trackAll(file);
    check(ask(file) === null, 'a whole run replaced them: nothing to ask');

    const fresh = predictions();
    noteTrackerIdentities(fresh, false);                      // a first run on a range
    T.trackFramesInline(fresh, T.createTrackerRun(fresh, fresh.cameras, 2, null), [0, 1, 2]);
    check(fresh.identities.length === 2 && ask(fresh) === null, 'a range as the very first run: its identities are the tracker\'s');
    await nextAction();
    fresh.swapIdentitiesForward(1, 0, 1);
    noteTrackerIdentities(fresh, false);
    check(ask(fresh).changes === 1, 'a swap, then another range: the swap still counts', ask(fresh));
    await nextAction();
    fresh.swapIdentitiesForward(1, 0, 1);
    check(ask(fresh) && ask(fresh).changes === 2, 'the same swap after that range corrects its result: it counts, and takes nothing back', ask(fresh));
}
{
    const s = predictions();                                   // grouped by hand before any tracking
    const fg = s.frameGroups.get(0);
    s.createGroupFromUnlinked(0, CAMS.map(c => fg.getUnlinkedInstances(c.name)[0]));
    const a = ask(s);
    check(a && a.changes === 1 && a.sinceTracking === false, 'groups made by hand before a first run: asks', a);
}

console.log('-- 5. edits that change nothing --');
{
    const s = tracked();
    await nextAction();
    s.swapIdentitiesInRange(5, 9, 0, 0);
    s.swapIdentitiesInRange(500, 900, 0, 1);
    s.assignIdentityToGroup(s.instanceGroups.get(3)[0], s.instanceGroups.get(3)[0].identityId);
    s.clearTrackIdentity(77, 'c0');
    check(ask(s) === null, 'none of them asks', ask(s));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
