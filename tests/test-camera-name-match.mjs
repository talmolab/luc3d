/**
 * test-camera-name-match.mjs — a name finds its own camera when camera names
 * sit inside each other (`pose/camera-name-match.js`).
 *
 * A real 8-camera cage (back, backL, mid, midL, side, sideL, top, topL; videos
 * `<camera>-10072022145417-0000_h265_CRF12_denoised.mp4`) loaded 4 views: every
 * matcher took the first camera whose name was anywhere in the video's, and
 * `back` is inside `backL-…`. This file pins the rule that replaced them:
 *  1. how a name sits inside another (`containmentTier`);
 *  2. the score order: exact, whole token, touching one side, inside a word,
 *     then the longer name, then the camera's name inside the text;
 *  3. one camera per name (`assignCameraNames`), whatever order either list
 *     is in, and a name never falls to a camera it names less well because its
 *     own camera took a better name;
 *  4. Triangulate's key fix-up (`resolveGroupCameraKeys`,
 *     `pose/triangulate-all-core.js`), which the command line runs too.
 */
import {
    containmentTier, cameraNameScore, isExactNameScore, bestCameraName,
    assignCameraNames, takeStrongestPairs,
} from '../pose/camera-name-match.js';

let passed = 0, failed = 0;
const check = (cond, msg, extra) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
};

const CAGE = ['back', 'backL', 'mid', 'midL', 'side', 'sideL', 'top', 'topL'];
const video = (cam) => cam + '-10072022145417-0000_h265_CRF12_denoised';

/** Every order of a small list (permutations). */
function orders(list) {
    if (list.length <= 1) return [list.slice()];
    const out = [];
    list.forEach((x, i) => {
        const rest = list.slice(0, i).concat(list.slice(i + 1));
        orders(rest).forEach((o) => out.push([x].concat(o)));
    });
    return out;
}

console.log('\n1. How one name sits inside another');
{
    check(containmentTier('back-1007', 'back') === 3, 'a whole token: nothing touches it');
    check(containmentTier('backl-1007', 'back') === 2, 'a letter touches one side');
    check(containmentTier('cam10', 'cam1') === 2, 'so does a digit (cam1 in cam10)');
    check(containmentTier('xbacky', 'back') === 1, 'inside a word');
    check(containmentTier('backl-back-1007', 'back') === 3, 'the best occurrence counts');
    check(containmentTier('session_cam_', 'cam_') === 3, 'a separator at its own edge cannot be cut');
    check(containmentTier('rückseite-1', 'rück') === 2 && containmentTier('rück-1', 'rück') === 3,
        'letters of any script are word characters');
    check(containmentTier('back', 'backl') === 0 && containmentTier('', 'a') === 0 && containmentTier('a', '') === 0,
        'longer or empty names are not inside');
}

console.log('\n2. The score order');
{
    const s = (t, c, o) => cameraNameScore(t, c, o);
    check(s('backL-1007', 'backL') > s('backL-1007', 'back'), 'backL-1007 names backL above back');
    check(s('back-1007', 'back') > s('back-1007', 'backL'), 'back-1007 names back (backL is not in it at all)');
    check(s('back-1007', 'backL') === 0, 'a camera not in the name scores 0');
    check(s('BACK', 'back') > s('back-1007', 'back') && isExactNameScore(s('Back', 'back')),
        'the same name (case ignored) beats any containment');
    check(!isExactNameScore(s('back-1007', 'back')), 'containment is not exact');
    check(s('cam1_top', 'cam1') > s('cam10_top', 'cam1'), 'a whole token beats a cut one (cam1 vs cam10)');
    check(s('Camera1_topB-0001', 'topB') > s('Camera1_topB-0001', 'top'), 'then the longer name');
    check(s('top', 'Camera1_top') > 0 && s('top', 'Camera1_top', { reverse: false }) === 0,
        'the text inside the camera name counts unless reverse is off');
    check(s('Camera1_top', 'top') > s('top', 'Camera1_top'), 'the camera name inside the text wins a tie');
    check(s('', 'back') === 0 && s('back', '') === 0 && s(null, 'back') === 0, 'empty names score 0');
    check(bestCameraName(video('backL'), CAGE, { reverse: false }) === 'backL'
        && bestCameraName(video('back'), CAGE.slice().reverse(), { reverse: false }) === 'back',
        'bestCameraName: each cage video, whichever order the cameras are in');
    check(bestCameraName('nothing', CAGE) === null, 'and null for none');
}

console.log('\n3. One camera per name, whatever the order');
{
    // The real cage, every camera's video listed in rotated orders against
    // the cameras in several orders.
    let allRight = true;
    const camOrders = [CAGE, CAGE.slice().reverse(), ['backL', 'topL', 'back', 'midL', 'top', 'sideL', 'mid', 'side']];
    for (const camOrder of camOrders) {
        for (let r = 0; r < CAGE.length; r++) {
            const names = CAGE.slice(r).concat(CAGE.slice(0, r)).map(video);
            const got = assignCameraNames(names, camOrder, { reverse: false });
            names.forEach((n, i) => { if (!n.startsWith(got[i] + '-')) allRight = false; });
        }
    }
    check(allRight, 'all 8 cage videos find their own camera in every order tried');

    let small = true;
    for (const names of orders(['back-x', 'backL-x', 'backR-x'])) {
        for (const cams of orders(['back', 'backL', 'backR'])) {
            const got = assignCameraNames(names, cams, { reverse: false });
            names.forEach((n, i) => { if (n !== got[i] + '-x') small = false; });
        }
    }
    check(small, 'back/backL/backR: all 36 orders of names and cameras');

    const two = assignCameraNames(['back-take1', 'back-take2'], ['back']);
    check(two[0] === 'back' && two[1] === null, 'a camera never gets two names (the first of equals wins)');

    // A name whose own camera took a better one is left out, not given to a
    // camera whose name only touches it.
    const lost = assignCameraNames(['backL-take2', 'backL'], ['back', 'backL'], { reverse: false });
    check(lost[1] === 'backL' && lost[0] === null, 'backL-take2 is not given to back when backL took a better name', lost);
    // Or when its camera is held already (a video loaded before, a group's
    // own instance): `taken` cameras still decide, but are never given.
    const held = assignCameraNames(['backL-1007', 'back-1007'], ['back', 'backL'], { reverse: false, taken: ['backL'] });
    check(held[0] === null && held[1] === 'back', 'a name whose camera is held gets none, not the camera it only touches', held);
    check(assignCameraNames(['backL-1007'], ['back', 'backL'], { taken: new Set(['backL', 'nope']) })[0] === null,
        'taken may be a Set, and names no camera has are ignored');
    // ...but a camera's own name still goes to it when nothing better claims it.
    check(assignCameraNames(['back20221007'], ['back'])[0] === 'back', 'a name touching the camera name still binds alone');
    check(assignCameraNames(['CamA', 'CamB'], ['A', 'B']).join() === 'A,B', 'instances keyed CamA/CamB find cameras A/B');
    check(assignCameraNames(['top', 'side'], ['Camera1_side', 'Camera2_top']).join() === 'Camera2_top,Camera1_side',
        'and the reverse way round');
    check(assignCameraNames([], CAGE).length === 0 && assignCameraNames(['x'], []).join() === '',
        'empty lists');

    // takeStrongestPairs without sameStrength: plain greedy, one per side.
    const pairs = [{ item: 0, cam: 0, s: 1 }, { item: 1, cam: 0, s: 3 }, { item: 1, cam: 1, s: 2 }];
    const m = takeStrongestPairs(pairs.slice(), (a, b) => b.s - a.s);
    check(m.get(1) === 0 && !m.has(0), 'takeStrongestPairs: strongest pair first, one camera each');
}

console.log('\n4. Triangulate\'s instance-key fix-up');
{
    const pd = await import('../pose/pose-data.js');
    const { resolveGroupCameraKeys } = await import('../pose/triangulate-all-core.js');
    const cams = ['back', 'backL', 'backR'].map((n) => ({ name: n }));
    for (const keys of orders(['back-1007', 'backL-1007', 'backR-1007'])) {
        const g = new pd.InstanceGroup(1, null);
        const inst = {};
        keys.forEach((k) => { inst[k] = { key: k }; g.addInstance(k, inst[k]); });
        const moves = resolveGroupCameraKeys(g, cams);
        const ok = cams.every((c) => g.getInstance(c.name) === inst[c.name + '-1007']) && g.cameraNames.length === 3;
        check(ok && moves.length === 3, 'keys ' + keys.join(', ') + ' -> each its own camera');
    }
    const g2 = new pd.InstanceGroup(2, null);
    const held = { key: 'back' }, extra = { key: 'back-1007' };
    g2.addInstance('back', held);
    g2.addInstance('back-1007', extra);
    const m2 = resolveGroupCameraKeys(g2, cams);
    check(g2.getInstance('back') === held && g2.getInstance('back-1007') === extra && m2.length === 0,
        'a key never moves onto a camera the group already has');
    const g4 = new pd.InstanceGroup(4, null);
    const ownL = { key: 'backL' }, strayL = { key: 'backL-1007' };
    g4.addInstance('backL', ownL);
    g4.addInstance('backL-1007', strayL);
    resolveGroupCameraKeys(g4, cams);
    check(g4.getInstance('backL') === ownL && g4.getInstance('backL-1007') === strayL && !g4.getInstance('back'),
        'a second backL key is not moved onto back while the group has a backL instance');
    const g3 = new pd.InstanceGroup(3, null);
    g3.addInstance('back', { key: 'back' });
    check(resolveGroupCameraKeys(g3, cams) === null, 'null when every key names a camera');
}

console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'PASS' : 'FAIL');
process.exit(failed === 0 ? 0 : 1);
