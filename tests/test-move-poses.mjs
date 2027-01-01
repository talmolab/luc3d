/**
 * test-move-poses.mjs — a video moved to another session keeps its poses' tracks and
 * identities, by name (pose/move-poses.js).
 *
 * REGRESSION: `moveVideosToSession` (ui/sessions-panes.js) handed each pose over with its
 * `trackIdx` unchanged, a number that means something only in the session it came from. In
 * a session with other tracks the pose was on another animal's, in one made with "+" on
 * none, and the next save wrote that.
 *
 *  1. Tracks: the same names in another order, a list that lacks them, two tracks of one
 *     name, a number past the end of the list, a pose with no track.
 *  2. The labels the app's own writer builds for a save name each pose's track rightly.
 *  3. Identities: a tracked pose's and a trackless one's, "has none", a video moved away
 *     and back, a pose that was there already, two cameras in one move.
 *  4. A session on other nodes is refused, before anything moves.
 *  5. A camera taken out of a session: the others keep their own identities.
 *
 * The whole way through the app (drop, dialog, Save, reading the file back) is
 * tests/e2e/move-video-keeps-tracks.mjs.
 *
 * Run: node tests/test-move-poses.mjs
 */
import { registerImportMap } from '../cli/node-resolve.mjs';
registerImportMap();
const { Session, Skeleton, Camera, FrameGroup, Instance, InstanceGroup, UnlinkedInstance } = await import('../pose/pose-data.js');
const { movePoses, moveRefusal } = await import('../pose/move-poses.js');

let passed = 0, failed = 0;
const check = (cond, msg, got) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg + (got === undefined ? '' : '  got ' + JSON.stringify(got))); }
};
const same = (got, want, msg) => check(JSON.stringify(got) === JSON.stringify(want), msg, got);

const camera = (name) => new Camera(name, [[900, 0, 320], [0, 900, 240], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
const session = (name, cams, tracks, nodes = ['nose', 'tail']) =>
    new Session(cams.map(camera), new Skeleton('mouse', nodes, [[0, 1]]), tracks, name);
// A pose is known by its first node's x.
const pose = (x, track, type = 'user') => new Instance([[x, 20], [x + 20, 40]], track, type, 1);
const add = (s, frame, cam, inst, linked) => {
    if (!s.frameGroups.has(frame)) s.addFrameGroup(new FrameGroup(frame));
    const fg = s.getFrameGroup(frame);
    if (linked) fg.addInstance(cam, inst); else fg.addUnlinkedInstance(cam, new UnlinkedInstance(inst, cam));
    return inst;
};
const posesOf = (s, frame, cam) => {
    const fg = s.getFrameGroup(frame);
    return fg ? [...fg.getInstances(cam), ...fg.getUnlinkedInstances(cam).map(u => u.instance)] : [];
};
/** x -> the name of its track (null: none), as `session.tracks` and the writers read it. */
const trackNames = (s, frame, cam) => Object.fromEntries(posesOf(s, frame, cam)
    .map(i => [i.getPoint(0)[0], i.trackIdx == null ? null : s.tracks[i.trackIdx] ?? '#' + i.trackIdx]));
/** x -> the name of its identity, as the info panel reads it. */
const identityNames = (s, frame, cam) => Object.fromEntries(posesOf(s, frame, cam).map(i => {
    const id = s.getIdentityIdForUnlinkedInstance(cam, i, frame);
    return [i.getPoint(0)[0], id == null ? null : s.getIdentity(id).name];
}));

console.log('\n1. Tracks');
/** Two animals in cam3 on two frames, user-made and predicted, linked and not. */
function labelled(tracks = ['left', 'right']) {
    const s = session('Morning', ['cam1', 'cam2', 'cam3'], tracks);
    add(s, 0, 'cam3', pose(10, 0), true);
    add(s, 0, 'cam3', pose(110, 1), true);
    add(s, 5, 'cam3', pose(210, 1, 'predicted'));
    add(s, 5, 'cam3', pose(310, 0, 'predicted'));
    add(s, 5, 'cam1', pose(410, 1));
    return s;
}
for (const [what, tracks, after] of [
    ['the same names in another order', ['right', 'left'], ['right', 'left']],
    ['a list that lacks them (a session made with "+")', ['track_0'], ['track_0', 'left', 'right']],
    ['a list that has one of them', ['x', 'y', 'right'], ['x', 'y', 'right', 'left']],
]) {
    const from = labelled(), to = session('Evening', ['cam3'], tracks);
    movePoses(from, to, ['cam3']);
    same([trackNames(to, 0, 'cam3'), trackNames(to, 5, 'cam3')],
        [{ 10: 'left', 110: 'right' }, { 210: 'right', 310: 'left' }], what + ': each pose is on its own track');
    same(to.tracks, after, '  and the list gained only the names it lacked');
    same([from.tracks, trackNames(from, 5, 'cam1'), posesOf(from, 0, 'cam3').length + posesOf(from, 5, 'cam3').length],
        [['left', 'right'], { 410: 'right' }, 0], '  the session it left keeps its list and its other poses');
}
{
    const from = labelled(['mouse', 'mouse']), to = session('Evening', ['cam3'], ['track_0']);
    movePoses(from, to, ['cam3']);
    const [a, b] = posesOf(to, 0, 'cam3').map(i => i.trackIdx), [c, d] = posesOf(to, 5, 'cam3').map(i => i.trackIdx);
    check(a !== b && a === d && b === c && to.tracks[a] === 'mouse' && to.tracks[b] === 'mouse',
        'two tracks of one name stay two tracks', { a, b, c, d, tracks: to.tracks });
}
{
    const from = session('Morning', ['cam1', 'cam3'], ['mouse', 'mouse']), to = session('Evening', ['cam3'], ['track_0']);
    add(from, 0, 'cam3', pose(10, 1));
    add(from, 1, 'cam3', pose(20, 0));
    movePoses(from, to, ['cam3']);
    check(posesOf(to, 0, 'cam3')[0].trackIdx !== posesOf(to, 1, 'cam3')[0].trackIdx, '  whichever of them comes first');
}
{
    const from = labelled(), to = session('Evening', ['cam3'], ['a', 'b', 'c', 'd']);
    add(from, 7, 'cam3', pose(10, null));
    add(from, 7, 'cam3', pose(20, 3));
    movePoses(from, to, ['cam3']);
    same(trackNames(to, 7, 'cam3'), { 10: null, 20: null }, 'a pose with no track, or a number the list does not reach, gets none');
}

console.log('\n2. What a save writes');
{
    globalThis.SleapIO = await import('../lib/sleap-io/index.browser.js');
    const log = console.log; console.log = () => {};
    const { buildSlpLabelsAllViews } = await import('../import-export/slp-labels-build.js');
    const written = (destTracks) => {
        const from = labelled(), to = session('Evening', ['cam3', 'cam9'], destTracks);
        add(to, 0, 'cam9', pose(510, 0));
        movePoses(from, to, ['cam3']);
        const files = ['cam3', 'cam9'].map(n => ({ name: n, assignedCamera: n, videoPath: n + '.mp4' }));
        const views = files.map(f => ({ name: f.name, videoWidth: 640, videoHeight: 480, frameCount: 10 }));
        const labels = buildSlpLabelsAllViews(to, views, files);
        const out = {};
        for (const lf of labels.labeledFrames) for (const i of lf.instances) out[i.numpy()[0][0]] = i.track ? i.track.name : null;
        return out;
    };
    const reordered = written(['right', 'left']), lacking = written(['track_0']);
    console.log = log;
    same(reordered, { 10: 'left', 110: 'right', 210: 'right', 310: 'left', 510: 'right' }, 'the same names in another order');
    same(lacking, { 10: 'left', 110: 'right', 210: 'right', 310: 'left', 510: 'track_0' }, 'a list that lacks them');
}

console.log('\n3. Identities');
/** `labelled`, with Left and Right as identities 0 and 1 on frame 0, and "has none" on frame 5's track 1. */
function identified() {
    const s = labelled();
    s.addIdentity('Left'); s.addIdentity('Right');
    s.setFrameIdentity(0, 'cam3', 0, 0); s.setFrameIdentity(0, 'cam3', 1, 1); s.setFrameIdentity(5, 'cam3', 1, -1);
    return s;
}
{
    const from = identified(), to = session('Evening', ['cam9', 'cam3'], ['right', 'left']);
    to.addIdentity('Right');
    const loose = add(from, 0, 'cam3', pose(30, null));
    loose.identityId = 1;
    movePoses(from, to, ['cam3']);
    same(identityNames(to, 0, 'cam3'), { 10: 'Left', 110: 'Right', 30: 'Right' }, 'by name, for a pose on a track and for one on none');
    same(to.identities.map(i => i.name), ['Right', 'Left'], '  and the one it lacked was added');
    check(to.isExplicitNoIdentity('cam3', 0, 5), 'a pose marked as having none still is');
    same(identityNames(to, 5, 'cam3'), { 210: null, 310: null }, '  and one with nothing set has nothing');
    check(to.handIdentity.changes === 1, 'Track All asks before it replaces them', to.handIdentity);
}
{
    const from = identified(), to = session('Evening', ['cam3'], ['track_0']);
    movePoses(from, to, ['cam3']);
    const i = posesOf(to, 0, 'cam3').find(p => p.getPoint(0)[0] === 10);
    to.deleteFrameIdentity(0, 'cam3', i.trackIdx);
    to.identities.find(x => x.name === 'Right').name = 'Third';
    movePoses(to, from, ['cam3']);
    same(identityNames(from, 0, 'cam3'), { 10: null, 110: 'Third' }, 'moved away, changed and moved back: what it was changed to');
    same(trackNames(from, 0, 'cam3'), { 10: 'left', 110: 'right' }, '  on its own tracks');
}
{
    const from = identified(), to = session('Evening', ['cam3'], ['left']);
    to.addIdentity('Theirs');
    add(to, 0, 'cam3', pose(610, 0));
    to.setFrameIdentity(0, 'cam3', 0, 0);
    movePoses(from, to, ['cam3']);
    check(identityNames(to, 0, 'cam3')[610] === 'Theirs', 'a pose that was there already keeps its identity', identityNames(to, 0, 'cam3'));
}
{
    const from = identified(), to = session('Evening', ['cam3', 'cam1'], ['track_0']);
    from.setFrameIdentity(5, 'cam1', 1, 0);
    movePoses(from, to, ['cam1', 'cam3']);
    same([identityNames(to, 5, 'cam1'), identityNames(to, 0, 'cam3')], [{ 410: 'Left' }, { 10: 'Left', 110: 'Right' }], 'two cameras at once');
}

console.log('\n4. A session on other nodes');
for (const [what, nodes] of [['other nodes', ['nose', 'tail', 'ear']], ['the same nodes in another order', ['tail', 'nose']]]) {
    const from = labelled(), to = session('Evening', ['cam3'], ['track_0'], nodes);
    check(/Evening has another skeleton.*cam3/.test(moveRefusal(from, to, ['cam2', 'cam3'])), what + ': refused, naming the camera', moveRefusal(from, to, ['cam2', 'cam3']));
    check(moveRefusal(from, to, ['cam2']) === null, '  but a camera with no pose can move');
}
check(moveRefusal(labelled(), session('Evening', [], ['track_0']), ['cam3']) === null, 'the same nodes: not refused');

console.log('\n5. A camera taken out of a session');
{
    // Each camera's one pose, all on track 0, and who it is.
    const s = session('Morning', ['cam1', 'cam2', 'cam3'], ['track_0']);
    ['One', 'Two', 'Three'].forEach((name, i) => { s.addIdentity(name); s.setFrameIdentity(4, 'cam' + (i + 1), 0, i); });
    s.setFrameIdentity(9, 'cam3', 0, -1);
    const who = () => s.cameras.map(c => c.name + ':' + s.getIdentityForTrack(0, c.name, 4)?.name);
    s.removeCamera('cam7');
    same(who(), ['cam1:One', 'cam2:Two', 'cam3:Three'], 'one it does not have: nothing changes');
    s.removeCamera('cam1');
    same(who(), ['cam2:Two', 'cam3:Three'], 'the ones after it in the list keep their own identities');
    check(s.isExplicitNoIdentity('cam3', 0, 9) && s.frameIdentityMap.size === 3, '  "has none" too, and the camera\'s own are gone', s.frameIdentityMap.size);
    s.cameras.push(camera('cam8'));
    same(who(), ['cam2:Two', 'cam3:Three', 'cam8:undefined'], '  and a camera added later has none');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
