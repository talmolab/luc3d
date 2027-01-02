/**
 * test-track-triangulate-cores.mjs — the DOM-free pieces split out of the app
 * so the command-line LUCID runs the same code (pose/track-all-core.js,
 * pose/triangulate-all-core.js, ui/settings.js `useSettingsSnapshot`,
 * import-export/slp-session-build.js's per-camera helpers), loaded in plain
 * Node with no page:
 *  1. every split module imports without a page;
 *  2. `useSettingsSnapshot` replaces the settings in effect with the stored
 *     JSON's shape, clamped as stored settings are, and a run snapshots it;
 *  3. `triangulateAllRoute` picks the toolbar's pass;
 *  4. `cameraDirMatches` is the folder loader's camera rule;
 *  5. Track All's pass on a small scene: identities, groups with members'
 *     3D, and `computeMaxInstancesPerView`; then `clearTrackingStateInRange`
 *     clears only its frames;
 *  6. Group by Identity & Triangulate: `groupFrameByIdentity` regroups a
 *     frame by identity, leaves a frame it cannot group alone, and the
 *     resident sweep visits frames in order within `start`/`end`;
 *  7. `moveInstancesToUnlinked` moves every linked pose, in order;
 *  8. a session where only some cameras have a calibration: no path gives a
 *     group over the others 3D, and none takes away what it has from a file.
 */
let passed = 0, failed = 0;
const check = (cond, msg, extra) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg + (extra !== undefined ? '  ' + JSON.stringify(extra).slice(0, 300) : '')); }
};

// The pass logs per-frame warnings; keep the output readable.
const realWarn = console.warn;
console.warn = () => {};

console.log('-- 1. imports without a page --');
const mods = {};
for (const m of ['../pose/track-all-core.js', '../pose/triangulate-all-core.js', '../ui/plane-state.js',
    '../import-export/slp-session-build.js', '../import-export/slp-labels-build.js', '../import-export/slp-read.js',
    '../import-export/calibration-parse.js', '../import-export/plane-metadata.js', '../ui/settings.js']) {
    try { mods[m] = await import(m); check(true, m); } catch (e) { check(false, m + ': ' + e.message); }
}
const T = mods['../pose/track-all-core.js'], G = mods['../pose/triangulate-all-core.js'];
const S = mods['../ui/settings.js'], B = mods['../import-export/slp-session-build.js'];
const pd = await import('../pose/pose-data.js');
const { createGroupSolver } = await import('../pose/triangulation-pool.js');

console.log('-- 2. settings snapshot --');
S.useSettingsSnapshot({ triangulationMethod: 'ba', trackingThresholds: { corr3dWeight: 3, stale: 9999, bogus: 1 },
    nodeWeights: { nose: 0.5, head: 7 }, cameraWeights: { side: 0 } });
check(S.getDefaultTriangulationMethod() === 'ba', 'triangulationMethod read');
check(S.getTrackingThreshold('corr3dWeight') === 3, 'a threshold read');
check(S.getTrackingThreshold('stale') === 500, 'an out-of-range threshold is clamped (stale 9999 -> 500)');
check(S.getNodeWeight('head') === 1 && S.getNodeWeight('nose') === 0.5, 'node weights clamped to [0, 1]');
check(!S.isCameraTracked('side') && S.isCameraTracked('top'), 'camera inclusion read');
check(T.snapshotTrackingThresholds().corr3dWeight === 3 && T.thr('corr3dWeight') === 3, "a run's snapshot reads it");
S.useSettingsSnapshot(null);
check(S.getDefaultTriangulationMethod() === 'dlt' && S.getTrackingThreshold('corr3dWeight') === 6 && S.isCameraTracked('side'),
    'null restores the defaults');

console.log('-- 3. the Triangulate All route --');
const fakeSession = (n) => ({ identities: new Array(n).fill({}) });
check(G.triangulateAllRoute('ba', fakeSession(2)) === 'ba', 'Refined: triangulate every group');
check(G.triangulateAllRoute('dlt', fakeSession(2)) === 'identity', 'DLT with identities: group by identity');
check(G.triangulateAllRoute('dlt', fakeSession(0)) === 'dlt' && G.triangulateAllRoute('dlt', null) === 'dlt', 'DLT without: triangulate the groups');

console.log('-- 4. camera folder rule --');
check(B.cameraDirMatches('back', 'back') && B.cameraDirMatches('camback', 'back') && B.cameraDirMatches('cam1', '1'),
    'same name, cam + name, name without "cam"');
check(!B.cameraDirMatches('backl', 'back') && !B.cameraDirMatches('top', 'back'), 'no near misses');

console.log('-- 5. Track All pass --');
const demo = await import('../demo-data.js');
const cams = demo.createDemoCalibration();
const skel = demo.createDemoSkeleton();
function scene() {
    let s = 3;
    const u = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    const sess = new pd.Session(cams, skel, ['track_0', 'track_1'], 'cores');
    for (let f = 0; f < 40; f++) {
        const centres = [[-30 + f * 0.5, 0, 0], [30 - f * 0.5, 10, 0]];
        const fg = new pd.FrameGroup(f);
        for (const cam of cams) {
            centres.forEach((c, a) => {
                const pts = skel.nodes.map((_, k) => {
                    const q = cam.project([c[0] + k * 5, c[1] + (u() - 0.5), c[2] + (u() - 0.5)]);
                    return [q[0] + (u() - 0.5), q[1] + (u() - 0.5)];
                });
                fg.addUnlinkedInstance(cam.name, new pd.UnlinkedInstance(new pd.Instance(pts, a, 'predicted', 0.9), cam.name));
            });
        }
        sess.addFrameGroup(fg);
    }
    return sess;
}
let sess = scene();
check(T.computeMaxInstancesPerView(sess) === 2, 'auto-detected 2 animals per view');
T.clearTrackingState(sess);
let run = T.createTrackerRun(sess, sess.cameras, 2, null);
let res = T.trackFramesInline(sess, run, sess.frameIndices);
check(res.numIdentities === 2 && sess.identities.map(i => i.name).join(',') === 'id_0,id_1', '2 identities: ' + sess.identities.map(i => i.name).join(','));
let nG = 0, all4 = 0, has3d = 0;
for (const [, gs] of sess.instanceGroups) for (const g of gs) {
    nG++; if (g.instances.size === 4) all4++; if (pd.someValidPoint3d(g.points3d)) has3d++;
}
check(nG === 80 && all4 === 80 && has3d === 80, 'a 4-camera group with 3D per animal per frame (' + nG + ')');
check(sess.frameGroups.get(0).unlinkedInstances.get('back').length === 0, 'grouped poses were promoted out of the unlinked pool');
T.clearTrackingStateInRange(sess, 10, 19);
check(!sess.instanceGroups.has(10) && !sess.instanceGroups.has(19) && sess.instanceGroups.has(9) && sess.instanceGroups.has(20),
    'clearTrackingStateInRange clears only frames 10..19');
const fim = [...sess.frameIdentityEntries()];
check(!fim.some(r => r.frameIdx >= 10 && r.frameIdx <= 19) && fim.some(r => r.frameIdx === 9), '...and their per-frame identities');

console.log('-- 6. Group by Identity & Triangulate --');
sess = scene();
T.clearTrackingState(sess);
run = T.createTrackerRun(sess, sess.cameras, 2, null);
T.trackFramesInline(sess, run, sess.frameIndices);
const solver = createGroupSolver(sess.cameras, { method: 'dlt', triangulateOnly: true, expectedGroups: 40 });
check(!solver.parallel, 'without a page the solver runs inline');
const visited = [];
const gr = await G.groupByIdentityAndTriangulateResident(sess, sess.cameras, 'dlt', solver, {});
check(gr.processedFrames === 40 && gr.totalGrouped === 80 && gr.solvedDlt === 80 && gr.reused3d === 0,
    'every frame regrouped by identity, 80 groups solved with DLT', { p: gr.processedFrames, g: gr.totalGrouped, d: gr.solvedDlt, r: gr.reused3d });
let dltGroups = 0;
for (const [, gs] of sess.instanceGroups) for (const g of gs) if (g.triangulationMethod === 'dlt' && pd.someValidPoint3d(g.points3d)) dltGroups++;
check(dltGroups === 80, 'each group holds DLT 3D');
// A second identical run adopts the 3D it already has (adoptPrior3d).
const again = await G.groupByIdentityAndTriangulateResident(sess, sess.cameras, 'dlt',
    createGroupSolver(sess.cameras, { method: 'dlt', triangulateOnly: true, expectedGroups: 40 }), {});
check(again.reused3d === 80 && again.solvedDlt === 0, 'a re-run keeps the identical groups\' 3D');
// A frame nothing can regroup is left alone.
const lone = new pd.Session(cams, skel, ['t'], 'lone');
const lfg = new pd.FrameGroup(0);
lfg.addUnlinkedInstance('back', new pd.UnlinkedInstance(new pd.Instance([[1, 1]], 0, 'predicted', 1), 'back'));
lone.addFrameGroup(lfg);
lone.addIdentity('id_0');
const lrun = G.createIdentityGroupingRun(lone, cams, 'dlt', createGroupSolver(cams, { method: 'dlt', triangulateOnly: true }));
check(G.groupFrameByIdentity(lone, 0, lfg, lrun) === undefined && lfg.unlinkedInstances.get('back').length === 1,
    'a frame with no identity on 2 cameras is left alone');
await G.sweepResidentFrames(sess, (fi) => { visited.push(fi); }, { start: 5, end: 9 });
check(visited.join(',') === '5,6,7,8,9', 'the resident sweep visits start..end in order: ' + visited.join(','));
check(JSON.stringify(G.framesToTriangulate(sess).slice(0, 3)) === '[0,1,2]' && G.framesToTriangulate(sess).length === 40,
    'framesToTriangulate: every frame, ascending');

console.log('-- 7. per-camera folder helpers --');
const s7 = new pd.Session(cams, skel, ['t'], 's7');
const fg7 = new pd.FrameGroup(0);
fg7.addInstance('back', new pd.Instance([[1, 2]], 0, 'predicted', 1));
fg7.addInstance('back', new pd.Instance([[3, 4]], 0, 'user', 1));
s7.addFrameGroup(fg7);
const n7 = B.moveInstancesToUnlinked(s7);
check(n7.user === 1 && n7.predicted === 1 && fg7.instances.get('back').length === 0 &&
    fg7.unlinkedInstances.get('back').map(x => x.instance.getX(0)).join(',') === '1,3', 'moveInstancesToUnlinked: all, in order');

console.log('-- 8. a partly calibrated session --');
const { makePlaceholderCamera } = await import('../pose/placeholder-cameras.js');
const P1 = makePlaceholderCamera('p1'), P2 = makePlaceholderCamera('p2');
const [C1, C2] = cams;
const seen = { p1: [[100, 90], [140, 80]], p2: [[320, 260], [300, 310]],
    [C1.name]: [[0, 0, 0], [5, 1, 0]].map(q => C1.project(q)), [C2.name]: [[0, 0, 0], [5, 1, 0]].map(q => C2.project(q)) };
const FILE3D = [1, 2, 3, 4, 5, 6];
/** One frame with one group per list of cameras, each its own track and identity; `from3d`: the first has 3D from a file. */
function partly(lists, from3d) {
    const s = new pd.Session([P1, P2, C1, C2], new pd.Skeleton('two', ['a', 'b'], [[0, 1]]), lists.map((_, t) => 't' + t), 'partly');
    const fg = new pd.FrameGroup(0);
    s.addFrameGroup(fg);
    s.instanceGroups.set(0, lists.map((names, t) => {
        const g = new pd.InstanceGroup(t, s.addIdentity('id_' + t).id);
        for (const n of names) {
            const inst = new pd.Instance(seen[n].map(p => p.slice()), t, 'predicted', 1);
            fg.addInstance(n, inst); g.addInstance(n, inst); s.setFrameIdentity(0, n, t, g.identityId);
        }
        if (from3d && t === 0) { g.points3d = pd.pooledPoints3d(Float64Array.from(from3d)); pd.markPoints3dFromFile(g.points3d); }
        return g;
    }));
    return s;
}
const solverFor = (s) => createGroupSolver(s.cameras, { method: 'dlt', triangulateOnly: true });
const threeD = (s) => s.instanceGroups.get(0).map(g => g.points3d && Array.from(g.points3d).map(v => +v.toFixed(3) + 0).join());
const truth = '0,0,0,5,1,0';
for (const from3d of [null, FILE3D]) {
    const keeps = from3d ? FILE3D.join() : null, what = from3d ? 'keeps its 3D from the file' : 'gets no 3D';
    let s = partly([['p1', 'p2'], [C1.name, C2.name]], from3d);
    const st = await G.triangulateFramesEager(s, s.cameras, [0], solverFor(s));
    check(JSON.stringify(threeD(s)) === JSON.stringify([keeps, truth]) && st.totalGroups === 1, 'Triangulate All: the group over them ' + what + ', the other is solved', threeD(s));
    s = partly([['p1', 'p2'], [C1.name, C2.name]], from3d);
    const r = await G.groupByIdentityAndTriangulateResident(s, s.cameras, 'dlt', solverFor(s), {});
    check(JSON.stringify(threeD(s)) === JSON.stringify([keeps, truth]) && r.totalGrouped === 2 && r.totalTriangulated === 1 && r.solvedDlt === 1,
        'Group by Identity: the same', { d: threeD(s), g: r.totalGrouped, t: r.totalTriangulated });
    if (from3d) check(pd.isPoints3dFromFile(s.instanceGroups.get(0)[0].points3d), '...and it still counts as read from the file');
}
{
    // Track All's own 3D, from a target over each pair of cameras (what the tracker hands over).
    const s = partly([['p1', 'p2'], [C1.name, C2.name]]), made = s.instanceGroups.get(0);
    s.instanceGroups.clear();
    const targets = made.map((g, t) => ({ trackId: 'T' + t, points3d: Float64Array.from([7, 7, 7, 8, 8, 8]),
        detsByCam: new Map([...g.instances].map(([n, instance]) => [n, { frameIdx: 0, instance, unlinkedId: null }])) }));
    T.commitTrackedFrame(s, { targets }, 0, new Map());
    check(JSON.stringify(threeD(s)) === JSON.stringify([null, '7,7,7,8,8,8']), 'Track All: a group over them has no 3D, the other has the tracker\'s', threeD(s));
}
// The question they all ask.
const only = (names, change) => {
    const s = partly([names]), g = s.instanceGroups.get(0)[0];
    if (change) change(g);
    return G.hasOnlyUncalibratedViews(g, s.cameras);
};
const hide = (n) => (g) => { const i = g.getInstance(n); i.nulledNodes = new Set([0, 1]); };
check(only(['p1', 'p2']) === true, 'two cameras with no calibration: a solve would make the 3D up');
check(only([C1.name, C2.name]) === false && only(['p1', C1.name]) === false, 'two calibrated ones, or a calibration\'s all-zero reference camera and another: it can be solved');
check(only(['p1', 'p2', C1.name]) === false && only(['p1', 'p2', C1.name], hide(C1.name)) === true, 'a calibrated camera counts only with a label the solve reads');
check(only(['p1']) === false && only(['p1', 'p2'], hide('p2')) === false, 'under two labelled views nothing is made up: the other checks answer that');
S.useSettingsSnapshot({ cameraWeights: { [C1.name]: 0 } });
check(only(['p1', 'p2', C1.name]) === true && only(['p1', C1.name]) === false, 'nor does a calibrated camera left out of tracking, which the solve does not read');
S.useSettingsSnapshot(null);

console.warn = realWarn;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
