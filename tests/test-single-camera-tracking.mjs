/**
 * test-single-camera-tracking.mjs — Track All and the ID-switch checks on a
 * single-camera session (pose/single-camera-tracking.js), on a synthetic Session.
 *
 * Three mouse-shaped animals of different size walk in one 640x480 view for
 * 75 s at 30 fps, starting on fragmented "SLEAP" tracklets (a new track every
 * few seconds), with a spurious fourth detection now and then and one frame
 * that has a user instance. Asserted:
 *  1. Track All writes the TRACKS (track_0..2, one per animal, each animal on
 *     one track throughout) and one identity per track through the map; the
 *     detection over the animal count and the predictions on the user frame are
 *     left trackless; the user instance is tracked.
 *  2. The check view: one stand-in group per identified detection, its 2D as
 *     (x, y, 0), the detection under `instances`; and the real size check runs
 *     on it and finds a planted swap (tracks exchanged after an encounter, for
 *     the last 30% of the session) as an onset — and nothing on the clean tracks.
 *  3. A fix swaps the TRACKS on the range (identity follows), and the same call
 *     undoes it; with identities edited apart from their tracks it falls back
 *     to the identity layer and says so. With one of the two animals out of
 *     sight for the whole range it swaps tracks all the same (3c); a third
 *     animal's detections keep their track and identity (3d); a grouped
 *     detection's group follows it (3e); each case is undone exactly (3c-3g).
 *  4. Not single-camera / lazy: null / a reason, never a partial result.
 *  6. `singleCameraCheckOptions`: on one camera every check ignores encounters
 *     scoring exactly 0 (no samples) when finding runs — on a real video's own
 *     scores, a swap running from the session start is fixed from frame 0, not
 *     from the pair's first encounter that had evidence.
 *  7. `clearestEndLeads`: after an early swap, other pairs of a swapped animal
 *     "read right again" a second or two BEFORE the swapped pair; the clearest
 *     'end' row of such a group leads it (a real video's four 'end' rows).
 *  8. Duplicate removal (opt-in): a detection is a duplicate only when box IoU
 *     AND OKS both pass (touching animals, a reversed pose and a few exact nodes
 *     are each kept by one of the two); user instances are never removed; and a
 *     lone animal that hops onto the tracks of SLEAP's copies of it without
 *     removal keeps one track with it, its partner entering on the other.
 *  9. The review list: a handover is a LONE animal whose track changes in
 *     place (not two animals exchanging in contact, not a track appearing far
 *     away); Track All's `review` rows add handovers to the candidate moments
 *     while the checks' `moments` keep none; the lone animal's hops are on the
 *     list; a review row Fixes from the frame you are on to the end of the
 *     video; and the rows survive the .slp checklist round trip.
 * 11. The Tracking Wizard's detection filters: a detection failing a minimum
 *     (visible nodes, instance score, mean node score) gets no track and no
 *     identity, stays in the session and is counted as `filtered` — the
 *     Wizard's own count — not in `untracked`; every minimum at 0 changes
 *     nothing; a frame left with no detection still counts in `frames`; and
 *     duplicates are looked for among the detections the filters kept.
 * 12. The lone-animal rule (`loneAnimalPhase`, Track All's `lone` option): while
 *     one animal is in view it keeps the track it holds before the second
 *     arrives (the lone phase ends where the arrival's cluster starts, so a
 *     newcomer put down beside it keeps its own track), stray detections lose
 *     theirs, and an 'arrival' review row marks the arrival; nothing changes with two animals from the start (huddled ones
 *     included), for a duplicate, or for a lone phase under a second.
 *
 * Run:  node tests/test-single-camera-tracking.mjs
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const imp = p => import(pathToFileURL(path.join(ROOT, p)).href);
const PD = await imp('pose/pose-data.js');
const SCT = await imp('pose/single-camera-tracking.js');
const CHK = await imp('pose/id-switch-check.js');

let passed = 0, failed = 0; const failures = [];
function ok(c, m) { if (c) passed++; else { failed++; failures.push(m); console.error('  ✗ ' + m); } }
function eq(a, e, m) { ok(a === e, `${m} (expected ${e}, got ${a})`); }
function group(n) { console.log('\n• ' + n); }

const NODES = ['Nose', 'Ear_R', 'Ear_L', 'TTI', 'TailTip', 'Head', 'Trunk', 'Tail_0', 'Tail_1', 'Tail_2',
    'Shoulder_left', 'Shoulder_right', 'Haunch_left', 'Haunch_right', 'Neck'];
const T = { Nose: [45, 0], Ear_R: [25, -11], Ear_L: [25, 11], Head: [30, 0], Neck: [20, 0], Trunk: [-5, 0], TTI: [-40, 0],
    Shoulder_left: [10, 12], Shoulder_right: [10, -12], Haunch_left: [-25, 15], Haunch_right: [-25, -15],
    Tail_0: [-65, 0], Tail_1: [-88, 0], Tail_2: [-110, 0], TailTip: [-132, 0] };
const FPS = 30, FRAMES = 75 * FPS, SIZES = [0.5, 0.8, 1.0];   // px per template mm
const CAM = 'cam0';
let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

// Where animal a is at frame f: 0 and 1 meet every 10 s near the middle (frames 150, 450, … 1950), 2 keeps to itself.
function pose(a, f) {
    const t = f / FPS, phase = (t % 10) / 10;
    let cx, cy;
    if (a === 2) { cx = 520 + 40 * Math.sin(t / 3); cy = 380 + 30 * Math.cos(t / 4); }
    else {
        const d = 140 * Math.abs(Math.cos(Math.PI * phase));     // 140 px apart, 0 at the half-way point
        cx = 280 + (a === 0 ? -d : d); cy = 200 + 20 * Math.sin(t + a);
    }
    const h = a === 2 ? t / 2 : (a === 0 ? 0 : Math.PI) + 0.3 * Math.sin(t), c = Math.cos(h), s = Math.sin(h);
    return NODES.map(n => { const [x, y] = T[n]; const X = x * SIZES[a], Y = y * SIZES[a]; return [cx + c * X - s * Y + (rnd() - 0.5), cy + s * X + c * Y + (rnd() - 0.5)]; });
}

function build() {
    const cam = new PD.Camera(CAM, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
    const tracks = []; for (let i = 0; i < 60; i++) tracks.push('track_' + i);
    const s = new PD.Session([cam], new PD.Skeleton('mouse', NODES, []), tracks, 'single');
    for (let f = 0; f < FRAMES; f++) {
        const frag = Math.floor(f / 120);                     // a new "SLEAP" tracklet every 4 s
        for (let a = 0; a < 3; a++) {
            const type = (f === 900 && a === 1) ? 'user' : 'predicted';
            // the input's own tracker crosses animals 0 and 1 at frame 1000 (far apart), until its tracklets break at 1080
            const inTrack = f >= 1000 && f < 1080 && a < 2 ? (3 * frag + (1 - a)) % 60 : (3 * frag + a) % 60;
            s.addUnlinkedInstance(f, CAM, new PD.Instance(pose(a, f), inTrack, type, 0.9));
        }
        if (f % 211 === 7) s.addUnlinkedInstance(f, CAM, new PD.Instance(pose(2, f).map(([x, y]) => [x - 300, y - 250]), null, 'predicted', 0.2));
    }
    return s;
}
const instancesAt = (s, f) => s.frameGroups.get(f).getUnlinkedInstances(CAM).map(u => u.instance);
const animalOf = (s, f, q) => q;   // instances are added animal 0, 1, 2 (then the spurious one) on every frame
const cfg = SCT.singleCameraTrackerConfig(3, { windowSize: 5, oksStddev: 0.1, connectBreaks: true });

group('1. Track All writes one track per animal, and one identity per track');
const s = build();
eq(SCT.singleCameraName(s), CAM, 'a one-camera session is single-camera');
s.identities = []; s.frameIdentityMap = new Map();
const res = await SCT.trackSingleCamera(s, cfg);
eq(res.numIdentities, 3, 'three identities');
eq(JSON.stringify(s.tracks), JSON.stringify(['track_0', 'track_1', 'track_2']), 'session.tracks replaced by track_0..2 (sleap-nn names)');
eq(s.identities.map(i => i.id + ':' + i.name).join(','), '0:id_0,1:id_1,2:id_2', 'identity k <-> track k');
{
    const trackOfAnimal = [new Set(), new Set(), new Set()];
    let bad = 0, mapBad = 0;
    for (let f = 0; f < FRAMES; f++) {
        const L = instancesAt(s, f), seen = new Set();
        for (let q = 0; q < 3; q++) {
            const inst = L[q];
            if (f === 900 && q !== 1) { if (inst.trackIdx !== null) bad++; continue; }   // predictions on the user frame
            trackOfAnimal[animalOf(s, f, q)].add(inst.trackIdx);
            if (seen.has(inst.trackIdx)) bad++; seen.add(inst.trackIdx);
            if (s.getIdentityIdForUnlinkedInstance(CAM, inst, f) !== inst.trackIdx) mapBad++;
        }
        if (L.length === 4 && L[3].trackIdx !== null) bad++;
    }
    eq(bad, 0, 'one track per animal per frame; the spurious 4th detection and the user frame\'s predictions are trackless');
    eq(mapBad, 0, 'every tracked detection\'s identity is its track\'s');
    ok(trackOfAnimal.every(t => t.size === 1) && new Set(trackOfAnimal.map(t => [...t][0])).size === 3,
        'each animal keeps one track for all 75 s, across the 18 tracklet breaks of the input: ' + trackOfAnimal.map(t => [...t].join('/')).join(', '));
    eq(instancesAt(s, 900)[1].trackIdx, trackOfAnimal[1].values().next().value, 'the user instance is tracked, on its animal\'s track');
    ok(res.untracked >= Math.floor(FRAMES / 211) + 2, `untracked counted (${res.untracked})`);
}

group('1b. Where to look: candidate moments from the tracking');
{
    const t0 = instancesAt(s, 0)[0].trackIdx, t1 = instancesAt(s, 0)[1].trackIdx, t2 = instancesAt(s, 0)[2].trackIdx;
    const pair = (m, x, y) => (m.identityA === Math.min(x, y) && m.identityB === Math.max(x, y));
    const tl = res.moments.filter(m => m.cues.includes('tracklet'));
    ok(tl.some(m => pair(m, t0, t1) && m.frame === 1000),
        'the input tracklet crossing animals 0 and 1 at frame 1000 is a moment for their two identities: ' + JSON.stringify(tl.map(m => [m.frame, m.cues.join('+')])));
    ok(tl.every(m => m.frame === 1000 || m.frame === 1080), 'no other tracklet moment (its tracklets end at 1080, where the crossing undoes)');
    eq(res.moments.filter(m => m.cues.includes('ambiguity')).length, 0,
        'no ambiguity moment where poses never look alike (different sizes, meeting head to head)');
    ok(!res.moments.some(m => pair(m, t0, t2) || pair(m, t1, t2)), 'nothing for the animal that keeps to itself');

    // Two animals of the SAME size walking side by side, merging for a moment every 8 s: there the
    // tracker cannot tell them apart, and those are the ambiguity moments.
    const cam = new PD.Camera(CAM, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
    const twins = new PD.Session([cam], new PD.Skeleton('mouse', NODES, []), ['t'], 'twins');
    const MERGES = [120, 360, 600, 840];
    for (let f = 0; f < 960; f++) {
        const gap = Math.min(...MERGES.map(m => Math.abs(f - m))), dy = Math.min(90, 3 * gap);   // 0 at a merge
        for (let a = 0; a < 2; a++) {
            const cx = 100 + 0.45 * f, cy = 240 + (a ? dy / 2 : -dy / 2);
            twins.addUnlinkedInstance(f, CAM, new PD.Instance(NODES.map(n => [cx + 0.7 * T[n][0] + (rnd() - 0.5), cy + 0.7 * T[n][1] + (rnd() - 0.5)]), null, 'predicted', 0.9));
        }
    }
    twins.identities = []; twins.frameIdentityMap = new Map();
    const tw = await SCT.trackSingleCamera(twins, SCT.singleCameraTrackerConfig(2, {}), { fps: FPS });
    const amb = tw.moments.filter(m => m.cues.includes('ambiguity'));
    ok(amb.length >= 3 && amb.every(m => MERGES.some(c => m.startFrame <= c + 15 && m.frame >= c - 15)),
        `ambiguity moments at the merges (${amb.map(m => m.startFrame + '-' + m.frame).join(', ')})`);
    eq(tw.moments.filter(m => m.cues.includes('tracklet')).length, 0, 'no tracklet moments when the input has no tracks');
    ok(tw.moments.every((m, i) => i === 0 || m.frame >= tw.moments[i - 1].frame), 'moments come sorted by frame');
}

group('2. The check view, and the size check on it');
{
    const v = SCT.singleCameraCheckSession(s);
    let n = 0, z0 = true, inst = true;
    for (const L of v.instanceGroups.values()) for (const g of L) {
        n++;
        if (g.points3d.length !== 3 * NODES.length || g.points3d[2] !== 0) z0 = false;
        if (!(g.instances.get(CAM) instanceof PD.Instance)) inst = false;
    }
    eq(n, res.tracked, 'one stand-in group per identified detection');
    ok(z0 && inst, 'points3d = (x, y, 0) per node; the detection is under instances');
    const clean = await CHK.checkSizeSwitches(v, { fps: FPS });
    ok(clean.ok && clean.encounters.length >= 4, `size check runs on 2D (${clean.ok ? clean.encounters.length + ' encounters' : clean.reason})`);
    eq(clean.flags.length + clean.changes.length, 0, 'clean tracks: nothing flagged');
    // plant a tracker swap: animals 0 and 1 exchange tracks after their encounter at 55 s (frame 1650) — the
    // swapped stretch must be the MINORITY, since the check learns from whichever labelling covers more
    const t0 = instancesAt(s, 0)[0].trackIdx, t1 = instancesAt(s, 0)[1].trackIdx;
    const s2 = build(); s2.identities = []; s2.frameIdentityMap = new Map();
    await SCT.trackSingleCamera(s2, cfg);
    for (let f = 1655; f < FRAMES; f++) for (const i of instancesAt(s2, f)) {
        if (i.trackIdx === t0) i.trackIdx = t1; else if (i.trackIdx === t1) i.trackIdx = t0;
    }
    const sw = await CHK.checkSizeSwitches(SCT.singleCameraCheckSession(s2), { fps: FPS });
    const onsets = sw.flags.filter(x => x.kind === 'onset');
    ok(onsets.length === 1 && Math.abs(onsets[0].frame - 1650) < 60,
        `the planted swap is found as an onset at its encounter (${onsets.map(o => o.frame).join(',') || 'none'})`);
}

group('2b. The stand-in with a pixel camera (the Track All summary\'s identity gallery)');
{
    const v = SCT.singleCameraCheckSession(s, { pixelCamera: true });
    const cam = v.cameras[0], g = v.instanceGroups.get(10)[0];
    eq(v.cameras.length + ':' + cam.name, '1:' + CAM, 'one camera, the session\'s');
    const P = Array.from(g.points3d.subarray(0, 3)), uv = cam.project(P);
    ok(uv[0] === P[0] && uv[1] === P[1] && P[2] === 0, `it projects a stand-in point (x, y, 0) back to its pixel (${uv.map(x => x.toFixed(1))})`);
    eq(cam.size, null, 'and claims no image size (Load SLP\'s stand-in reports 640x480 whatever the video)');
    ok(SCT.singleCameraCheckSession(s).cameras === s.cameras, 'without the option: the session\'s own camera, as before');
}

group('2c. The stand-in carries the session\'s image model');
{
    eq(SCT.singleCameraCheckSession(s).imageModel, null, 'no choice: null (the built-in model)');
    const choice = { key: 'k'.repeat(64), name: 'a rig model', input: 168, threshold: -1, url: 'http://x/pkg/' };
    s.imageModel = choice;
    ok(SCT.singleCameraCheckSession(s).imageModel === choice, 'a package choice reaches the image check (it reads the stand-in, not the session)');
    s.imageModel = null;
}

group('3. A fix swaps the TRACKS; the same call undoes it; else the identity layer');
{
    const before = []; for (let f = 0; f < FRAMES; f++) before.push(instancesAt(s, f).map(i => i.trackIdx));
    const r = SCT.swapSingleCameraIdentities(s, 300, 599, 0, 1);
    eq(r.tracks, true, 'tracks swapped');
    eq(r.frames, 300, 'on every frame of the range');
    let inside = true, outside = true, idFollows = true;
    for (let f = 0; f < FRAMES; f++) instancesAt(s, f).forEach((i, q) => {
        const b = before[f][q], inRange = f >= 300 && f <= 599;
        const want = inRange && (b === 0 || b === 1) ? 1 - b : b;
        if (i.trackIdx !== want) { if (inRange) inside = false; else outside = false; }
        if (i.trackIdx != null && s.getIdentityIdForUnlinkedInstance(CAM, i, f) !== i.trackIdx) idFollows = false;
    });
    ok(inside && outside, 'tracks 0 and 1 exchanged inside the range only');
    ok(idFollows, 'identity follows the track');
    SCT.swapSingleCameraIdentities(s, 300, 599, 0, 1);
    let restored = true;
    for (let f = 0; f < FRAMES; f++) instancesAt(s, f).forEach((i, q) => { if (i.trackIdx !== before[f][q]) restored = false; });
    ok(restored, 'the same call undoes it');
    // edit identity 0 apart from its track on one frame: the swap must not guess
    const i0 = instancesAt(s, 450).find(i => i.trackIdx === 0);
    s.setFrameIdentity(450, CAM, 0, 2);
    const r2 = SCT.swapSingleCameraIdentities(s, 300, 599, 0, 1);
    eq(r2.tracks, false, 'identities edited apart from tracks: falls back to the identity layer');
    eq(i0.trackIdx, 0, '…and leaves the tracks alone');
}

group('3a. The Fix dialog knows beforehand whether a Fix swaps tracks or only identities');
{
    const t = build();
    t.identities = []; t.frameIdentityMap = new Map();
    await SCT.trackSingleCamera(t, cfg);
    eq(SCT.singleCameraFixSwapsTracks(t, 300, 599, 0, 1), true, 'right after Track All: the tracks');
    const before = instancesAt(t, 450).map(i => i.trackIdx);
    eq(JSON.stringify(instancesAt(t, 450).map(i => i.trackIdx)), JSON.stringify(before), '…and asking changes nothing');
    t.setFrameIdentity(450, CAM, 0, 2);
    eq(SCT.singleCameraFixSwapsTracks(t, 300, 599, 0, 1), false, 'an identity edited apart from its track: identities only');
    eq(SCT.singleCameraFixSwapsTracks(t, 300, 599, 0, 1), SCT.swapSingleCameraIdentities(t, 300, 599, 0, 1).tracks, '…as the Fix itself then does');
}

// A short session of `n` still animals far apart, `present(a, f)` saying who is detected, after Track All. Animal a is the
// a-th detection of a frame it is on with every lower one. `grouped`: each detection in a group of its own.
async function still(n, frames, present, grouped) {
    const cam = new PD.Camera(CAM, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
    const t = new PD.Session([cam], new PD.Skeleton('m', ['a', 'b', 'c', 'd'], []), [], 'still');
    for (let f = 0; f < frames; f++) for (let a = 0; a < n; a++) {
        if (!present(a, f)) continue;
        const x = 100 + 180 * a + f * 0.2, y = 200 + 5 * a;
        t.addUnlinkedInstance(f, CAM, new PD.Instance([[x, y], [x + 30, y], [x + 15, y + 12], [x + 15, y - 12]], a, 'predicted', 0.9));
        if (grouped) t.createGroupFromUnlinked(f, t.frameGroups.get(f).getUnlinkedInstances(CAM).slice(-1), 0);
    }
    t.identities = []; t.frameIdentityMap = new Map();
    await SCT.trackSingleCamera(t, SCT.singleCameraTrackerConfig(n, {}), { fps: FPS });
    return t;
}
const detsAt = (t, f) => t.frameGroups.get(f).getInstances(CAM).concat(instancesAt(t, f));
const idAt = (t, f, q) => t.getIdentityIdForUnlinkedInstance(CAM, detsAt(t, f)[q], f);
/** Every detection's track and identity and every group's identity: what a Fix done twice, or undone, must give back. */
const labels = t => JSON.stringify([...t.frameGroups.keys()].sort((a, b) => a - b).map(f => [
    detsAt(t, f).map((i, q) => [i.trackIdx, idAt(t, f, q), i.identityId == null ? null : i.identityId]),
    (t.instanceGroups.get(f) || []).map(g => g.identityId)]));
/** Frames of [from, to] whose detection `q` is not on track `track` with identity `id`. */
const notOn = (t, from, to, q, track, id) => { let n = 0; for (let f = from; f <= to; f++) if (detsAt(t, f)[q].trackIdx !== track || idAt(t, f, q) !== id) n++; return n; };

group('3c. One of the two out of sight for the whole range: the Fix still swaps the tracks');
{
    const t = await still(2, 100, (a, f) => a === 0 || f < 60), A = idAt(t, 0, 0), B = idAt(t, 0, 1), was = labels(t);
    eq(SCT.singleCameraFixSwapsTracks(t, 60, 99, A, B), true, 'nobody edited an identity: the dialog says "their tracks"');
    const r = SCT.swapSingleCameraIdentities(t, 60, 99, A, B);
    ok(r.tracks === true && r.frames === 40, `…and the Fix swaps them, on the 40 frames (${JSON.stringify(r)})`);
    eq(notOn(t, 60, 99, 0, B, B), 0, 'the animal in view has the other track and the other identity on all of them');
    eq(notOn(t, 0, 59, 0, A, A) + notOn(t, 0, 59, 1, B, B), 0, '…and nothing before them moved');
    SCT.swapSingleCameraIdentities(t, 60, 99, A, B);
    ok(labels(t) === was, 'the same Fix again restores every track and identity');

    // the two are never in view together: one animal, whose track changed at frame 60. The Fix leaves the second track on no frame.
    const h = await still(2, 100, () => true), h0 = idAt(h, 0, 0), h1 = idAt(h, 0, 1);
    for (let f = 0; f < 100; f++) {
        const u = h.frameGroups.get(f).getUnlinkedInstances(CAM)[f < 60 ? 1 : 0];
        h.deleteFrameIdentity(f, CAM, u.instance.trackIdx);
        h.frameGroups.get(f).removeUnlinkedById(u.id);
    }
    const before = labels(h);
    eq(notOn(h, 0, 59, 0, h0, h0) + notOn(h, 60, 99, 0, h1, h1), 0, 'setup: two tracks, one after the other');
    eq(SCT.swapSingleCameraIdentities(h, 60, 99, h0, h1).tracks, true, 'a lone animal whose track changed: the tracks');
    eq(notOn(h, 0, 99, 0, h0, h0), 0, '…so it keeps one track throughout');
    eq(SCT.swapSingleCameraIdentities(h, 60, 99, h0, h1).tracks, true, 'the same Fix again finds the track it left empty');
    ok(labels(h) === before, '…and restores every track and identity');
}

group('3d. A third animal in the range keeps its track and its identity');
{
    const t = await still(3, 100, (a, f) => a === 0 || f < 60), [A, B, C] = [0, 1, 2].map(q => idAt(t, 0, q));
    t.swapIdentitiesForwardInCamera(60, CAM, A, C);            // the Instances tab's ID menu, on the one animal left in view
    const was = labels(t);
    eq(notOn(t, 60, 99, 0, A, C), 0, 'setup: from frame 60 the animal on the first one\'s track is the third, by hand');
    const r = SCT.swapSingleCameraIdentities(t, 20, 99, A, B);
    ok(r.tracks === true && r.frames === 40, `a Fix of the first two swaps their tracks where they are in view (${JSON.stringify(r)})`);
    eq(notOn(t, 20, 59, 0, B, B) + notOn(t, 20, 59, 1, A, A), 0, '…both of them, on frames 20-59');
    eq(notOn(t, 60, 99, 0, A, C) + notOn(t, 0, 59, 2, C, C), 0, '…and leaves every detection of the third as it was');
    SCT.swapSingleCameraIdentities(t, 20, 99, A, B);
    ok(labels(t) === was, 'the same Fix again restores every track and identity');
    // a detection on one of the two tracks with no identity at all (one drawn and put on that track by hand) moves with it, still without one
    t.deleteFrameIdentity(30, CAM, B);
    const bare = labels(t);
    eq(SCT.swapSingleCameraIdentities(t, 20, 59, A, B).tracks, true, 'a detection with a track and no identity does not stop the tracks swap');
    ok(detsAt(t, 30)[1].trackIdx === A && idAt(t, 30, 1) === null && idAt(t, 30, 0) === B, '…no two detections share a track, and it is given no identity');
    SCT.swapSingleCameraIdentities(t, 20, 59, A, B);
    ok(labels(t) === bare, '…and the same Fix again restores it');
}

group('3e. A grouped detection\'s group follows the Fix');
{
    const t = await still(3, 60, (a, f) => a !== 2 || f < 40, true), [A, B, C] = [0, 1, 2].map(q => idAt(t, 0, q));
    const apart = () => { let n = 0; for (const [f, gs] of t.instanceGroups) for (const g of gs) if (t.getIdentityIdForTrack(CAM, g.instances.get(CAM).trackIdx, f) !== g.identityId) n++; return n; };
    eq(t.instanceGroups.get(0).length + ':' + apart(), '3:0', 'setup: every detection grouped, and Track All gives each group its detection\'s identity');
    const was = labels(t);
    eq(SCT.swapSingleCameraIdentities(t, 20, 59, A, B).tracks, true, 'tracks swapped');
    eq(notOn(t, 20, 59, 0, B, B) + notOn(t, 20, 59, 1, A, A) + notOn(t, 0, 39, 2, C, C), 0, '…the two animals\', not the third\'s');
    eq(apart(), 0, 'every group still has its detection\'s identity (what the file gives other tools)');
    SCT.swapSingleCameraIdentities(t, 20, 59, A, B);
    ok(labels(t) === was, 'the same Fix again restores every track, identity and group');
    eq(SCT.swapSingleCameraIdentities(t, 40, 59, A, C).tracks, true, 'with the third out of sight in the range too');
    eq(apart() + notOn(t, 40, 59, 0, C, C), 0, '…its group follows');
    SCT.swapSingleCameraIdentities(t, 40, 59, A, C);
    ok(labels(t) === was, '…and comes back');
}

group('3f. A detection with no track, and one identity on two tracks');
{
    const t = await still(3, 60, (a, f) => a !== 2 || f === 30), [A, B] = [0, 1].map(q => idAt(t, 0, q)), odd = detsAt(t, 30)[2];
    odd.trackIdx = null;                                       // as Track All leaves one over the animal count
    let was = labels(t);
    eq(SCT.swapSingleCameraIdentities(t, 20, 59, A, B).tracks, true, 'a detection with no track and no identity: the tracks are swapped');
    ok(odd.trackIdx === null && odd.identityId == null, '…and it stays without either');
    SCT.swapSingleCameraIdentities(t, 20, 59, A, B);
    ok(labels(t) === was, '…undone by the same Fix');
    t.assignIdentityToUnlinkedTrackless(30, CAM, odd, A);      // the Instances tab gives it the first animal's ID
    t.deleteFrameIdentity(30, CAM, A);
    was = labels(t);
    const r = SCT.swapSingleCameraIdentities(t, 20, 59, A, B);
    eq(r.tracks, false, 'a detection with no track that a person gave one of the two IDs: identities only');
    ok(odd.identityId === B && odd.trackIdx === null && idAt(t, 30, 1) === A, `…and it is swapped with the rest (${odd.identityId}, ${idAt(t, 30, 1)})`);
    SCT.swapSingleCameraIdentities(t, 20, 59, A, B, r.tracks);
    ok(labels(t) === was, '…undone exactly');

    const u = await still(3, 60, () => true), [D, E, F] = [0, 1, 2].map(q => idAt(u, 0, q));
    u.swapIdentitiesForwardInCamera(40, CAM, D, F);            // from frame 40 the first identity is on the third one's track
    was = labels(u);
    const r2 = SCT.swapSingleCameraIdentities(u, 20, 59, D, E);
    eq(r2.tracks, false, 'one identity on two tracks in the range: identities only');
    eq(notOn(u, 20, 39, 0, D, E) + notOn(u, 20, 59, 1, E, D) + notOn(u, 40, 59, 2, F, E), 0, '…on both its tracks, and no track moves');
    eq(notOn(u, 40, 59, 0, D, F) + notOn(u, 20, 39, 2, F, F), 0, '…and the third identity stays where it was');
    SCT.swapSingleCameraIdentities(u, 20, 59, D, E, r2.tracks);
    ok(labels(u) === was, '…undone exactly');
}

group('3g. Identities only: the reason is the right one, and Undo swaps back what the Fix swapped');
{
    const t = await still(2, 100, (a, f) => a === 0 || f < 60), A = idAt(t, 0, 0), B = idAt(t, 0, 1), spare = t.addIdentity('spare').id;
    let was = labels(t);
    eq(SCT.singleCameraFixNoTrack(t, 60, 99, A, B), null, 'both on a track somewhere: no such reason');
    eq(SCT.singleCameraFixSwapsTracks(t, 60, 99, A, spare), false, 'an identity on no track in the whole video: none is made up for it');
    eq(SCT.singleCameraFixNoTrack(t, 60, 99, A, spare), spare, '…and it is the reason');
    let r = SCT.swapSingleCameraIdentities(t, 60, 99, A, spare);
    ok(!r.tracks && r.noTrack === spare && notOn(t, 60, 99, 0, A, spare) === 0, `…the Fix says so too, and swaps the identities (${JSON.stringify(r)})`);
    SCT.swapSingleCameraIdentities(t, 60, 99, A, spare, r.tracks);
    ok(labels(t) === was, '…undone exactly');

    // the ID menu gave the animal left in view the other's ID: a Fix takes that back. Its labels then look as if nobody had edited them.
    t.swapIdentitiesForwardInCamera(60, CAM, A, B);
    was = labels(t);
    r = SCT.swapSingleCameraIdentities(t, 60, 99, A, B);
    ok(!r.tracks && r.noTrack === null && notOn(t, 60, 99, 0, A, A) === 0, `an edited identity is the reason: its track was right, and stays (${JSON.stringify(r)})`);
    SCT.swapSingleCameraIdentities(t, 60, 99, A, B, r.tracks);
    ok(labels(t) === was, 'Undo brings the edited identity back and moves no track');

    // the first animal's ID is on a second track elsewhere (edited there): the Fix is the tracks', and so is its Undo
    const u = await still(3, 100, (a, f) => a === 0 || f < 60), [D, E, F] = [0, 1, 2].map(q => idAt(u, 0, q));
    u.swapIdentitiesForwardInCamera(0, CAM, D, F); u.swapIdentitiesForwardInCamera(30, CAM, D, F);   // D on F's track on frames 0-29
    was = labels(u);
    r = SCT.swapSingleCameraIdentities(u, 60, 99, D, E);
    eq(r.tracks, true, 'each is on one track in the range: the tracks');
    SCT.swapSingleCameraIdentities(u, 60, 99, D, E, r.tracks);
    ok(labels(u) === was, '…undone exactly');
}

group('3b. What a new Track All would replace that a person made');
{
    const raw = build();
    raw.addUnlinkedInstance(5, CAM, new PD.Instance(pose(0, 5), null, 'user', 1));   // a hand label with no track: nothing to lose
    const u = SCT.retrackLosses(raw);
    eq(u.names.length, 0, 'SLEAP\'s own track_<n> names are not a person\'s');
    eq(u.user, 1, 'the one hand-labelled instance on a track is counted (not the trackless one)');
    ok(u.any, '…so Track All asks');
    const plain = build();
    plain.frameGroups.get(900).getUnlinkedInstances(CAM).forEach(x => { if (x.instance.type === 'user') x.instance.type = 'predicted'; });
    const p = SCT.retrackLosses(plain);
    ok(!p.any && p.user === 0 && p.fixes === 0 && p.reviewed === 0, 'raw predictions with track_<n> names: nothing to lose, no question');
    plain.tracks[1] = 'subject'; plain.tracks[2] = 'partner';
    const n = SCT.retrackLosses(plain);
    eq(n.names.slice().sort().join(','), 'partner,subject', 'named tracks are a person\'s (a proofread file)');
    let onNamed = 0;
    for (let f = 0; f < FRAMES; f++) instancesAt(plain, f).forEach(i => { if (i.trackIdx === 1 || i.trackIdx === 2) onNamed++; });
    eq(n.namedDetections, onNamed, '…with every detection on them counted');
    ok(n.any, '…so Track All asks');
    const r = build();
    r.frameGroups.get(900).getUnlinkedInstances(CAM).forEach(x => { x.instance.type = 'predicted'; });
    r._idSwitch = { results: {}, reviewed: new Set(['a', 'b']), fixes: [{ key: 'a' }] };
    const w = SCT.retrackLosses(r);
    ok(w.fixes === 1 && w.reviewed === 2 && w.any, 'the ID Switches tab\'s fixes and ticked rows are counted');
    const two = new PD.Session([new PD.Camera('a', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [10, 10]),
        new PD.Camera('b', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [10, 10])], new PD.Skeleton('m', NODES, []), [], 'two');
    eq(SCT.retrackLosses(two), null, 'not single-camera: null');
}

group('4. Not single-camera, or lazy');
{
    const two = new PD.Session([new PD.Camera('a', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [10, 10]),
        new PD.Camera('b', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [10, 10])], new PD.Skeleton('m', NODES, []), [], 'two');
    eq(SCT.singleCameraName(two), null, 'two cameras: not single-camera');
    eq(SCT.singleCameraCheckSession(two), null, '…and the checks read the session itself');
    eq(SCT.swapSingleCameraIdentities(two, 0, 10, 0, 1), null, '…and a fix swaps identities as before');
    const lazy = build(); lazy.lazyLoader = { isSync: true };
    let msg = '';
    try { await SCT.trackSingleCamera(lazy, cfg); } catch (e) { msg = e.message; }
    eq(msg, SCT.SINGLE_CAMERA_LAZY_REASON, 'a lazy project is refused, not tracked from its resident window');
    eq(SCT.singleCameraCheckSession(lazy).fail, SCT.SINGLE_CAMERA_LAZY_REASON, '…and the checks say why');
}

group('6. On one camera, an encounter with no samples is no evidence');
{
    eq(JSON.stringify(SCT.singleCameraCheckOptions('brightness')), '{"skipEmpty":true,"clearestEndLeads":true}', 'brightness: empty encounters skipped, the clearest end leads');
    eq(JSON.stringify(SCT.singleCameraCheckOptions('size')), '{"skipEmpty":true,"clearestEndLeads":true}', 'size: empty encounters skipped, the clearest end leads');
    // 10072022143153-mid, id_0 / id_2: swapped from 0:00 to 2:16.7, but the pair's first encounter (0:03.9) had no samples
    const scores = [0, -46, -64, 0, -1, -11, 12, 41];
    const enc = () => scores.map((score, i) => ({ frame: 100 * (i + 1), startFrame: 100 * (i + 1) - 10, identityA: 0, identityB: 2,
                                                  nameA: 'id_0', nameB: 'id_2', score }));
    const O = { threshold: -25, continueBelow: 25, followSeconds: 60, fps: 30 };
    let sc = enc(), ch = CHK.markChangePoints(sc, O);
    let rows = sc.filter(x => x.flagged && !x.continues).concat(ch);
    ok(rows.length === 2 && ch[0].switchedAt === 200, `without: the empty first encounter reads as "right", so the stretch starts at 200 (${JSON.stringify(rows.map(x => [x.frame, x.kind, x.switchedAt]))})`);
    sc = enc(); ch = CHK.markChangePoints(sc, Object.assign({}, O, SCT.singleCameraCheckOptions('brightness')));
    rows = sc.filter(x => x.flagged && !x.continues).concat(ch);
    ok(rows.length === 1 && rows[0].kind === 'end' && rows[0].frame === 800 && rows[0].switchedAt === null,
        `with: one 'end' row at 800, the stretch from the session start (${JSON.stringify(rows.map(x => [x.frame, x.kind, x.switchedAt]))})`);
    ok(sc[0].flagged && sc[0].continues && sc[3].flagged && sc[3].continues, '…and the empty encounters inside the stretch are its repeats');
    sc = enc(); CHK.markChangePoints(sc, Object.assign({}, O, { skipEmpty: false }));
    ok(sc[1].kind === 'onset', 'the default (several cameras) is unchanged: the empty encounter still counts');
}

group('7. On one camera, the clearest of a group of nearby \'end\' rows leads it');
{
    // 10072022145420-back: tracks 2 and 3 swapped at 0:14.8, early, so the swapped labelling is the majority and
    // every pair of a swapped animal reads right again after it — the real pair (2,3) with +444 at 0:16.9, its
    // echoes (1,3) +69 at 0:13.5, (0,3) +37 at 0:14.6 and (1,2) +36 at 0:18.5 (windows running past the swap)
    const ENDS = [[1, 3, 405, 69], [0, 3, 438, 37], [2, 3, 507, 444], [1, 2, 555, 36]];
    const enc = () => ENDS.flatMap(([a, b, f, sc]) => [
        { frame: 100, startFrame: 90, identityA: a, identityB: b, nameA: 'id_' + a, nameB: 'id_' + b, score: -80 },
        { frame: f, startFrame: f - 10, identityA: a, identityB: b, nameA: 'id_' + a, nameB: 'id_' + b, score: sc }]).sort((x, y) => x.frame - y.frame);
    const O = { threshold: -25, continueBelow: 25, followSeconds: 60, fps: 30 };
    const lead = ch => ch.filter(x => x.followOf == null).map(x => x.nameA + '/' + x.nameB + '@' + x.frame).join(', ');
    let ch = CHK.markChangePoints(enc(), O);
    ok(ch.length === 4 && lead(ch) === 'id_1/id_3@405', `in time order the first echo leads (${lead(ch)})`);
    ch = CHK.markChangePoints(enc(), Object.assign({}, O, SCT.singleCameraCheckOptions('brightness')));
    ok(lead(ch) === 'id_2/id_3@507' && ch.filter(x => x.followOf === 507).length === 3,
        `with clearestEndLeads the swapped pair's row (+444) leads and the three echoes follow it (${lead(ch)})`);
}

group('8. Duplicate removal (opt-in): box IoU AND OKS, before the tracker');
{
    const P = pts => Float64Array.from(pts.flatMap(p => p ? p : [NaN, NaN]));
    const at = (cx, cy, k = 1, h = 0) => NODES.map(n => { const [x, y] = T[n], c = Math.cos(h), si = Math.sin(h); return [cx + k * (c * x - si * y), cy + k * (si * x + c * y)]; });
    const det = (pts, score, isUser = false) => ({ points: P(pts), score, isUser });
    const A = at(300, 200);
    const partial = A.map((p, j) => j % 3 === 0 ? null : [p[0] + 2, p[1] - 1]);           // a copy with 10 of 15 nodes, 2 px off
    eq(JSON.stringify(SCT.duplicateDetections([det(A, 0.9), det(partial, 0.7)])), '[1]', 'a partial copy of a stronger detection is a duplicate');
    eq(JSON.stringify(SCT.duplicateDetections([det(partial, 0.95), det(A, 0.9)])), '[1]', 'the WEAKER of the two goes, whichever comes first in the file');
    eq(JSON.stringify(SCT.duplicateDetections([det(A, 0.9), det(at(330, 210), 0.9)])), '[]',
        'two animals touching (boxes overlapping, keypoints 30 px apart) are not duplicates: OKS fails');
    eq(JSON.stringify(SCT.duplicateDetections([det(A, 0.9), det(at(300, 200, 1, Math.PI), 0.8)])), '[]',
        'the same box with the animal facing the other way is not a duplicate: OKS fails though the boxes match');
    const head = A.map((p, j) => ['Nose', 'Ear_R', 'Ear_L', 'Head'].includes(NODES[j]) ? p : null);
    eq(JSON.stringify(SCT.duplicateDetections([det(A, 0.9), det(head, 0.6)])), '[]',
        'a few nodes exactly on the animal (OKS 1) are not a duplicate when their box is a small part of its box: IoU fails');
    ok(SCT.duplicateOks(P(A), P(head), [Math.min(...A.map(p => p[0])), Math.min(...A.map(p => p[1])), Math.max(...A.map(p => p[0])), Math.max(...A.map(p => p[1]))], 0.1, 3) > 0.99,
        '…(their OKS alone would have called it one)');
    eq(JSON.stringify(SCT.duplicateDetections([det(A, 0.5, true), det(partial, 0.99)])), '[1]', 'a user instance is kept first, and its predicted copy goes');
    eq(JSON.stringify(SCT.duplicateDetections([det(partial, 0.99), det(A, 0.5, true)])), '[0]', '…in either order');
    eq(JSON.stringify(SCT.duplicateDetections([det(A, 0.9, true), det(partial, 0.7, true)])), '[]', 'a user instance is never removed');
    eq(JSON.stringify(SCT.duplicateDetections([det(A, NaN), det(partial, 0.3)])), '[0]', 'a detection with no score counts as the weakest');
    eq(JSON.stringify(SCT.duplicateDetections([det(A, 0.9), det(partial, 0.7)], { oks: 0.999 })), '[]', 'the thresholds are the caller\'s (OKS 0.999: kept)');

    // A lone animal and SLEAP's copies of it: on 12 frames before its partner enters, a weaker copy sits where the
    // (fast-moving) animal will be one frame later, so the animal moves onto the copy's track — and the partner,
    // when it enters, takes the animal's old one (the failure seen on a real two-mouse dataset).
    const N = 900, ENTER = 600, walk = f => [600 + 300 * Math.sin(f / 30), 240 + 40 * Math.sin(f / 50)];
    const lone = () => {
        const c = new PD.Camera(CAM, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [1280, 480]);
        const S = new PD.Session([c], new PD.Skeleton('mouse', NODES, []), ['t0', 't1'], 'lone'), dups = [];
        for (let f = 0; f < N; f++) {
            const [x, y] = walk(f);
            S.addUnlinkedInstance(f, CAM, new PD.Instance(at(x, y), 0, 'predicted', 0.9));
            if (f >= ENTER) S.addUnlinkedInstance(f, CAM, new PD.Instance(at(1150, 400 - 0.2 * (f - ENTER), 1, Math.PI), 1, 'predicted', 0.9));
            else if (f % 50 === 25) {
                const [nx, ny] = walk(f + 1), copy = new PD.Instance(at(nx, ny), null, 'predicted', 0.7);
                S.addUnlinkedInstance(f, CAM, copy); dups.push(copy);
            }
        }
        S.identities = []; S.frameIdentityMap = new Map();
        return { S, dups };
    };
    const cfg2 = SCT.singleCameraTrackerConfig(2, {});
    const tracksOfAnimal = S => { const t = new Set(); for (let f = 0; f < N; f++) t.add(S.frameGroups.get(f).getUnlinkedInstances(CAM)[0].instance.trackIdx); return t; };
    let L = lone();
    const plain = await SCT.trackSingleCamera(L.S, cfg2);
    ok(tracksOfAnimal(L.S).size > 1 && plain.duplicates === 0,
        `without removal the lone animal hops onto its copies' tracks (tracks ${[...tracksOfAnimal(L.S)]}) — the fixture reproduces the failure`);
    L = lone();
    const fixed = await SCT.trackSingleCamera(L.S, cfg2, { duplicates: {} });
    ok(tracksOfAnimal(L.S).size === 1, `with removal it keeps ONE track (${[...tracksOfAnimal(L.S)]})`);
    const partnerTracks = new Set(); for (let f = ENTER; f < N; f++) partnerTracks.add(L.S.frameGroups.get(f).getUnlinkedInstances(CAM)[1].instance.trackIdx);
    ok(partnerTracks.size === 1 && !partnerTracks.has([...tracksOfAnimal(L.S)][0]), '…and the partner enters on the other one');
    eq(fixed.duplicates, L.dups.length, `every copy removed (${fixed.duplicates})`);
    ok(L.dups.every(d => d.trackIdx === null && d.identityId == null), 'removed copies keep no track and no identity');
    let inSession = 0; for (let f = 0; f < ENTER; f++) for (const u of L.S.frameGroups.get(f).getUnlinkedInstances(CAM)) if (L.dups.includes(u.instance)) inSession++;
    ok(inSession === L.dups.length && fixed.untracked === 0,
        `…and stay in the session (${inSession}); untracked (${fixed.untracked}) counts only detections over the animal count`);
    L = lone();
    const off = await SCT.trackSingleCamera(L.S, cfg2, { duplicates: null });
    eq(off.duplicates, 0, 'duplicates: null is off');
}

group('9. The review list: handovers, rows, Fix plan, saved checklist');
{
    const RV = await imp('ui/id-switch-review.js');
    const P = pts => Float64Array.from(pts.flatMap(p => p));
    const at = (cx, cy) => NODES.map(n => [cx + T[n][0], cy + T[n][1]]);
    const fr = (f, dets) => ({ frameIdx: f, dets: dets.map(([x, y]) => ({ points: P(at(x, y)), score: 0.9, isUser: false })) });
    // (a) one animal, alone, standing still; its track changes 0 -> 1 at frame 30
    let frames = [], out = [];
    for (let f = 0; f < 60; f++) { frames.push(fr(f, [[300, 200]])); out.push([f < 30 ? 0 : 1]); }
    let h = SCT.handoverCandidates(frames, out, 30);
    ok(h.length >= 1 && h.every(c => c.cue === 'handover') && h[0].f === 30 && ((h[0].a === 1 && h[0].b === 0) || (h[0].a === 0 && h[0].b === 1)),
        `a lone animal whose track changes in place is a handover at that frame (${JSON.stringify(h[0])}, ${h.length} in the next 0.5 s)`);
    // (b) two animals in contact exchanging tracks: not alone, so no handover
    frames = []; out = [];
    for (let f = 0; f < 60; f++) { frames.push(fr(f, [[300, 200], [330, 205]])); out.push(f < 30 ? [0, 1] : [1, 0]); }
    eq(SCT.handoverCandidates(frames, out, 30).length, 0, 'two animals exchanging tracks in contact are not a handover (the checks score contacts)');
    // (c) one track appearing far from where the other was: no handover
    frames = []; out = [];
    for (let f = 0; f < 60; f++) { frames.push(fr(f, [f < 30 ? [100, 100] : [500, 400]])); out.push([f < 30 ? 0 : 1]); }
    eq(SCT.handoverCandidates(frames, out, 30).length, 0, 'a track appearing far from the last detection is not a handover');
    // (d) a lone animal undetected for 0.6 s that comes back nearby on the other track: a handover —
    // the look-back is 1 s, not 0.5 — but not after a 1.5 s gap
    const gap = (missing) => { const fr2 = [], o2 = []; for (let f = 0; f < 90; f++) { if (f >= 30 && f < 30 + missing) continue;
        fr2.push(fr(f, [[300 + (f < 30 ? 0 : 20), 200]])); o2.push([f < 30 ? 0 : 1]); } return SCT.handoverCandidates(fr2, o2, 30); };
    eq(SCT.HANDOVER_DEFAULTS.lookSeconds, 1, 'the handover look-back is 1 s');
    ok(gap(18).length >= 1 && gap(18)[0].f === 48, `a lone animal back on the other track after 0.6 s undetected is a handover (${JSON.stringify(gap(18)[0])})`);
    eq(gap(45).length, 0, '…after 1.5 s undetected it is not');

    // The lone animal of §8 hopping onto its copies' tracks, without removal: the hops are on the review list.
    const N = 900, ENTER = 600, walk = f => [600 + 300 * Math.sin(f / 30), 240 + 40 * Math.sin(f / 50)];
    const at2 = (cx, cy, k = 1, hh = 0) => NODES.map(n => { const [x, y] = T[n], c = Math.cos(hh), si = Math.sin(hh); return [cx + k * (c * x - si * y), cy + k * (si * x + c * y)]; });
    const c = new PD.Camera(CAM, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [1280, 480]);
    const S = new PD.Session([c], new PD.Skeleton('mouse', NODES, []), ['t0', 't1'], 'lone');
    for (let f = 0; f < N; f++) {
        const [x, y] = walk(f);
        S.addUnlinkedInstance(f, CAM, new PD.Instance(at2(x, y), 0, 'predicted', 0.9));
        if (f >= ENTER) S.addUnlinkedInstance(f, CAM, new PD.Instance(at2(1150, 400 - 0.2 * (f - ENTER), 1, Math.PI), 1, 'predicted', 0.9));
        else if (f % 50 === 25) { const [nx, ny] = walk(f + 1); S.addUnlinkedInstance(f, CAM, new PD.Instance(at2(nx, ny), null, 'predicted', 0.7)); }
    }
    S.identities = []; S.frameIdentityMap = new Map();
    const res = await SCT.trackSingleCamera(S, SCT.singleCameraTrackerConfig(2, {}), { fps: 30 });
    const hops = []; let prev = null;
    for (let f = 0; f < ENTER; f++) { const t = S.frameGroups.get(f).getUnlinkedInstances(CAM)[0].instance.trackIdx; if (prev != null && t !== prev) hops.push(f); prev = t; }
    ok(hops.length > 0, `the fixture's lone animal changes track ${hops.length} times before its partner enters`);
    const onList = hops.filter(f => res.review.some(m => f >= m.startFrame - 30 && f <= m.frame + 30));
    eq(onList.length, hops.length, `every hop is within 1 s of a review row (${onList.length} of ${hops.length})`);
    ok(res.review.some(m => m.cues.includes('handover')), 'the review rows include handovers');
    ok(!res.moments.some(m => m.cues.includes('handover')), '…and the checks\' moments do not: they keep the candidates they were calibrated on');
    ok(res.moments.filter(m => !m.cues.includes('return')).every(m => res.review.some(r => r.identityA === m.identityA && r.identityB === m.identityB && r.frame >= m.frame)),
        'every candidate moment is on the review list too');

    const rr = SCT.reviewResult(res.review, S, 30);
    ok(rr.ok && rr.cue === 'review' && rr.flags.length === res.review.length && rr.flags.every(m => m.kind === 'onset' && m.score === 0 &&
        m.switchBackAt === null && m.look.length > 0 && m.cue === 'review' && /^id_\d$/.test(m.nameA)),
        `reviewResult: one unscored onset row per review moment, named, with its cues (${rr.flags.length} rows)`);
    const m0 = rr.flags[0], s0 = m0.startFrame, e0 = m0.frame;
    let plan = RV.idSwitchFixPlan(m0, rr, { currentFrame: s0, totalFrames: N, window: [s0 - 60, e0 + 60] });
    ok(plan.from === s0 && plan.to === N - 1 && plan.start === 'current', `a review row Fixes from the frame you are on to the end (${plan.from}–${plan.to})`);
    // A review row's window reaches on to just before the next place: a swap that undoes itself in between is fixed
    // from that row twice (its own window here: 60 frames either side, as the tab's 2 s lead at 30 fps).
    const two = SCT.reviewResult([{ f: 110, s: 100, a: 0, b: 1, cues: ['handover'] }, { f: 305, s: 300, a: 0, b: 1, cues: ['tracklet'] }]
        .map(c => ({ frame: c.f, startFrame: c.s, identityA: c.a, identityB: c.b, cues: c.cues })), S, 30);
    const [p1, p2] = two.flags, win = m => [m.startFrame - 60, m.frame + 60];
    ok(two.flags.length === 2 && p1.frame === 110 && p2.startFrame === 300, 'a hand-made list of two places (frames 100–110 and 300–305)');
    plan = RV.idSwitchFixPlan(p1, two, { currentFrame: 299, totalFrames: N, window: win(p1) });
    ok(plan.from === 299 && plan.to === N - 1 && plan.start === 'current',
        `the first place Fixes from any frame up to just before the next one (${plan.from}), past its own window (to ${win(p1)[1]})`);
    plan = RV.idSwitchFixPlan(p1, two, { currentFrame: 300, totalFrames: N, window: win(p1) });
    ok(plan.from === 111 && plan.start === 'separate', `…and from the next place on, from just after itself (${plan.from})`);
    plan = RV.idSwitchFixPlan(p1, two, { currentFrame: 39, totalFrames: N, window: win(p1) });
    ok(plan.from === 111 && plan.start === 'separate', '…as from before its window');
    plan = RV.idSwitchFixPlan(p2, two, { currentFrame: N - 2, totalFrames: N, window: win(p2) });
    ok(plan.from === N - 2 && plan.start === 'current', 'the last place\'s window runs to the end of the video');
    const scored = { ...p1, cue: 'brightness' };
    plan = RV.idSwitchFixPlan(scored, { flags: [scored, { ...p2, cue: 'brightness' }], changes: [] }, { currentFrame: 299, totalFrames: N, window: win(p1) });
    ok(plan.start === 'separate', 'a check\'s row keeps its own window');

    // Every row that stands for a place has the place's own fix (`place`): a coat-brightness row at a moment (an
    // animal coming back, 'end' here: the labels BEFORE it look swapped, linked back to frame 40) swaps from the
    // frame you are on to the end of the video, not its check's stretch; the next place on ANY list ends its reach.
    eq(RV.idSwitchIsPlace(p1), true, 'a review-list row stands for a place');
    const ret = { frame: 200, startFrame: 190, identityA: 0, identityB: 1, nameA: p1.nameA, nameB: p1.nameB, kind: 'end', score: -300,
                   switchedAt: 40, look: ['return'], cue: 'brightness' };
    const enc = { frame: 250, startFrame: 240, identityA: 0, identityB: 1, nameA: p1.nameA, nameB: p1.nameB, kind: 'onset', score: -300,
                  switchBackAt: null, cue: 'brightness' };
    const bres = { ok: true, fps: 30, flags: [enc], changes: [ret] };
    ok(RV.idSwitchIsPlace(ret) && !RV.idSwitchIsPlace(enc), '…so does a check\'s row at a moment (`look`), and not one at an encounter');
    const results = { brightness: bres, review: two };
    plan = RV.idSwitchFixPlan(ret, bres, { currentFrame: 230, totalFrames: N, window: win(ret) });
    ok(plan.from === 41 && plan.to === 229, `the check's own fix of the return row: its swapped stretch before it (${plan.from}–${plan.to})`);
    plan = RV.idSwitchFixPlan(ret, bres, { currentFrame: 280, totalFrames: N, window: win(ret), place: true, results });
    ok(plan.from === 280 && plan.to === N - 1 && plan.start === 'current' && plan.partnerKey === '',
        `its place's fix: from the frame you are on to the end (${plan.from}–${plan.to}), up to just before the next place (300)`);
    plan = RV.idSwitchFixPlan(ret, bres, { currentFrame: 300, totalFrames: N, window: win(ret), place: true, results });
    ok(plan.from === 201 && plan.start === 'separate', '…and from the next place on, from just after itself');
    plan = RV.idSwitchFixPlan(p1, two, { currentFrame: 299, totalFrames: N, window: win(p1), place: true, results });
    ok(plan.from === 111 && plan.start === 'separate', 'a return row is a place for the review row before it too: its reach ends at 190');
    const twin = { ...ret, frame: 112, startFrame: 100, switchedAt: null };
    plan = RV.idSwitchFixPlan(p1, two, { currentFrame: 299, totalFrames: N, window: win(p1), results: { brightness: { ok: true, fps: 30, flags: [], changes: [twin] }, review: two } });
    ok(plan.from === 299, 'the same place on another list (same pair, same contact) does not end it');
    eq(RV.idSwitchPlaceOf(enc), null, 'idSwitchPlaceOf: an encounter row stands for no place');
    eq(RV.idSwitchPlaceOf(ret), ret, '…a row at a moment for itself');
    const shared = { ...enc, agree: p1 }, sharedRet = { ...enc, agree: ret };
    ok(RV.idSwitchPlaceOf(shared) === p1 && RV.idSwitchPlaceOf(sharedRet) === ret,
        '…and a check\'s row for the place linked to it (a review-list place, else a row at a moment)');
    ok(RV.idSwitchPlaceOf({ ...ret, agree: p1 }) === p1, '…the review-list place first, when both are');

    // The saved checklist keeps the review rows, their cues and the ticks.
    S._idSwitch = { results: { review: rr }, reviewed: new Set([RV.idSwitchRowKey(m0)]), fixes: [] };
    RV.linkIdSwitchResults(S._idSwitch.results);
    const payload = JSON.parse(JSON.stringify(RV.serializeIdSwitchReview(S)));
    ok(payload && payload.checks.review && payload.checks.review.points.length === rr.flags.length && !('imageHz' in payload.checks.review),
        'the review rows are saved under checks.review, with no image fields');
    const S2 = { };
    RV.ingestIdSwitchReview(S2, payload);
    const back = S2._idSwitch && S2._idSwitch.results.review;
    ok(back && back.flags.length === rr.flags.length && back.flags.every((m, i) => m.cue === 'review' && m.score === 0 &&
        JSON.stringify(m.look) === JSON.stringify(rr.flags[i].look) && m.frame === rr.flags[i].frame), 'and come back from the file as they were');
    ok(S2._idSwitch.reviewed.has(RV.idSwitchRowKey(m0)), '…with their reviewed ticks');
}

group('10. Returns: an animal back after more than a second out of sight, tested by the coat-brightness check; on the review list while the other was out of sight too');
{
    const fr = (f, n) => ({ frameIdx: f, dets: Array.from({ length: n }, () => ({ points: new Float64Array(30) })) });
    const run = (goneFrom, goneTo, nTracks = 2, from = 0) => {     // track 0 unseen on [goneFrom, goneTo); the others always
        const frames = [], out = [];
        for (let f = from; f < 150; f++) { const ids = []; for (let t = 0; t < nTracks; t++) if (t || f < goneFrom || f >= goneTo) ids.push(t);
            frames.push(fr(f, ids.length)); out.push(ids); }
        return SCT.returnMoments(frames, out, 30);
    };
    let m = run(30, 75);
    ok(m.length === 1 && m[0].frame === 75 && m[0].startFrame === 29 && m[0].identityA === 0 && m[0].identityB === 1 && m[0].cues.join() === 'return',
        `a track back after 1.5 s unseen is a return, read from where it was last seen (${JSON.stringify(m)})`);
    eq(SCT.RETURN_DEFAULTS.gapSeconds, 1, 'more than a second unseen');
    eq(run(30, 45).length, 0, 'back after half a second: not a return');
    m = run(30, 75, 3);
    ok(m.length === 2 && m.every(x => x.frame === 75 && x.startFrame === 29) && m.map(x => x.identityA + '-' + x.identityB).sort().join() === '0-1,0-2',
        'with three tracks, one moment per other track (the check tests each pair)');
    eq(run(-1, 60, 2, 0).length, 0, 'a track seen for the first time is not a return');

    // Track All: an animal hidden for 2 s leaves a return among the checks' moments, and none on the review list
    const cam = new PD.Camera(CAM, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
    const S = new PD.Session([cam], new PD.Skeleton('mouse', NODES, []), ['t0', 't1', 't2'], 'hide');
    for (let f = 0; f < 900; f++) for (let a = 0; a < 3; a++) {
        if (a === 2 && f >= 450 && f < 510) continue;              // animal 2 out of sight for 2 s
        S.addUnlinkedInstance(f, CAM, new PD.Instance(pose(a, f), a, 'predicted', 0.9));
    }
    S.identities = []; S.frameIdentityMap = new Map();
    const res = await SCT.trackSingleCamera(S, SCT.singleCameraTrackerConfig(3, {}), { fps: FPS });
    const rets = res.moments.filter(x => x.cues.includes('return'));
    ok(rets.length >= 2 && rets.every(x => x.frame === 510 && x.startFrame === 449),
        `the checks' moments carry the return of the hidden animal, one per other track (${JSON.stringify(rets.map(x => [x.frame, x.startFrame, x.identityA, x.identityB]))})`);
    ok(res.moments.every((x, i) => i === 0 || x.frame >= res.moments[i - 1].frame), '…in frame order with the other moments');
    ok(!res.review.some(x => x.cues.includes('return')), '…and the review list does not take them while the others stay in view (one place per return would double it)');

    // The review list's returns: only while the other track was out of sight too
    const two = (gone) => {   // gone[t] = [from, to): track t unseen there; frames with no detection are left out, as Track All's are
        const frames = [], out = [];
        for (let f = 0; f < 300; f++) { const ids = [0, 1].filter(t => !gone[t] || f < gone[t][0] || f >= gone[t][1]);
            if (ids.length) { frames.push(fr(f, ids.length)); out.push(ids); } }
        return SCT.reviewReturnCandidates(frames, out, 30);
    };
    eq(SCT.REVIEW_RETURN_DEFAULTS.gapSeconds, 1, 'the review list\'s returns: more than a second unseen…');
    eq(SCT.REVIEW_RETURN_DEFAULTS.otherAwaySeconds, 0.5, '…with the other track unseen for at least half a second of it');
    eq(two({ 0: [100, 160] }).length, 0, 'the other animal tracked throughout: no review return (the one coming back takes the track left)');
    let rc = two({ 0: [100, 160], 1: [110, 135] });               // 1 away 0.8 s (not a return itself) while 0 was
    ok(rc.length === 1 && rc[0].f === 160 && rc[0].a === 0 && rc[0].b === 1 && rc[0].cue === 'return',
        `both out of sight together: a return at the first one back (${JSON.stringify(rc)})`);
    rc = two({ 0: [100, 160], 1: [100, 170] });
    ok(rc.length === 2 && rc.map(c => c.f).join() === '160,170', `both hidden, back one after the other: a return for each (${JSON.stringify(rc)})`);
    eq(two({ 0: [100, 160], 1: [110, 120] }).length, 0, 'the other away for only a third of a second: none');
    eq(two({ 0: [100, 160], 1: [110, 125] }).length, 1, '…half a second: one');
    eq(two({ 0: [100, 125], 1: [100, 125] }).length, 0, 'both away under a second: none');
    eq(SCT.reviewReturnCandidates([fr(0, 1), fr(100, 2)], [[0], [0, 1]], 30).length, 0, 'a track seen for the first time is not a return');

    // Track All: both animals out of sight for 2 s puts a 'return' row on the review list
    const S3 = new PD.Session([cam], new PD.Skeleton('mouse', NODES, []), ['t0', 't1'], 'both hide');
    for (let f = 0; f < 900; f++) for (let a = 0; a < 2; a++) {
        if (f >= 450 && f < 510) continue;                          // both out of sight for 2 s
        S3.addUnlinkedInstance(f, CAM, new PD.Instance(pose(a, f), a, 'predicted', 0.9));
    }
    S3.identities = []; S3.frameIdentityMap = new Map();
    const res3 = await SCT.trackSingleCamera(S3, SCT.singleCameraTrackerConfig(2, {}), { fps: FPS });
    const rr3 = res3.review.filter(x => x.cues.includes('return'));
    ok(rr3.length === 1 && rr3[0].frame === 510 && rr3[0].identityA === 0 && rr3[0].identityB === 1,
        `both animals hidden for 2 s: one 'return' row on the review list, where they come back (${JSON.stringify(rr3.map(x => [x.frame, x.startFrame, x.cues]))})`);
    ok(res3.review.every((x, i) => i === 0 || x.frame >= res3.review[i - 1].frame), '…in frame order with the other rows');
}

group('11. The Tracking Wizard\'s detection filters, before the tracker');
{
    // Two animals for 30 s with node scores (0.8 each). Animal 1 is partly visible (5 of 15 nodes) on 9 frames;
    // a weak junk detection (score 0.3, node scores 0.2) appears now and then; frame 900 has only junk.
    // `strongCopy`: on frame 300, a copy of animal 0 scoring HIGHER (0.95) but with node scores of 0.1.
    const N = 900;
    const mk = (strongCopy) => {
        const cam = new PD.Camera(CAM, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
        const S = new PD.Session([cam], new PD.Skeleton('mouse', NODES, []), ['t0', 't1'], 'filters');
        const add = (f, pts, score, nodeScore, track = null) => {
            const inst = new PD.Instance(pts, track, 'predicted', score);
            inst.setPointScores(NODES.map(() => nodeScore));
            S.addUnlinkedInstance(f, CAM, inst);
            return inst;
        };
        const partial = [], junk = [];
        let copy = null;
        for (let f = 0; f < N; f++) {
            add(f, pose(0, f), 0.9, 0.8, 0);
            const p1 = pose(1, f);
            if (f % 100 === 50) partial.push(add(f, p1.map((p, k) => k < 5 ? p : null), 0.9, 0.8, 1));
            else add(f, p1, 0.9, 0.8, 1);
            if (f % 150 === 75) junk.push(add(f, pose(2, f).map(([x, y]) => [x - 300, y - 250]), 0.3, 0.2));
            if (strongCopy && f === 300) copy = add(f, pose(0, f).map(([x, y]) => [x + 1, y - 1]), 0.95, 0.1);
        }
        junk.push(add(N, pose(2, N), 0.3, 0.2));
        S.identities = []; S.frameIdentityMap = new Map();
        return { S, partial, junk, copy };
    };
    const DFS = await imp('pose/detection-filter-stats.js');
    const cfg2 = SCT.singleCameraTrackerConfig(2, {});
    const tracksOf = S => { const out = []; for (let f = 0; f <= N; f++) out.push(S.frameGroups.get(f).getUnlinkedInstances(CAM).map(u => u.instance.trackIdx)); return out; };
    // per animal (instances 0 and 1 of frames < N), the tracks it is on, leaving out the detections in `skip`
    const animalTracks = (S, skip) => [0, 1].map(a => {
        const t = new Set();
        for (let f = 0; f < N; f++) { const i = S.frameGroups.get(f).getUnlinkedInstances(CAM)[a].instance; if (!skip.includes(i)) t.add(i.trackIdx); }
        return t;
    });

    let F = mk();
    const plain = await SCT.trackSingleCamera(F.S, cfg2, { fps: FPS });
    const plainTracks = JSON.stringify(tracksOf(F.S));
    eq(plain.filtered, 0, 'no filter: nothing filtered');
    F = mk();
    const zero = await SCT.trackSingleCamera(F.S, cfg2, { fps: FPS, filter: { minVisibleNodes: 0, minInstanceScore: 0, minMeanNodeScore: 0 } });
    ok(zero.filtered === 0 && JSON.stringify(tracksOf(F.S)) === plainTracks && zero.frames === plain.frames && zero.untracked === plain.untracked,
        'every minimum at 0 (the defaults): the same tracks as no filter at all');

    const cases = [
        ['Min visible nodes 8', { minVisibleNodes: 8 }, 'partial'],
        ['Min instance score 0.5', { minInstanceScore: 0.5 }, 'junk'],
        ['Min mean node score 0.5', { minMeanNodeScore: 0.5 }, 'both'],   // 5 of 15 nodes at 0.8 = 0.27: partial ones fail too
    ];
    for (const [name, values, who] of cases) {
        F = mk();
        const wizard = DFS.countDetectionFilters(DFS.collectDetectionStats(F.S), values).total.removed;
        const r = await SCT.trackSingleCamera(F.S, cfg2, { fps: FPS, filter: values });
        const gone = who === 'partial' ? F.partial : who === 'junk' ? F.junk : F.partial.concat(F.junk);
        eq(r.filtered, gone.length, `${name}: the ${gone.length} failing detections are filtered`);
        eq(r.filtered, wizard, `${name}: …exactly what the Tracking Wizard counts (${wizard})`);
        ok(gone.every(i => i.trackIdx === null && i.identityId == null), `${name}: they keep no track and no identity`);
        let inSession = 0;
        for (const fg of F.S.frameGroups.values()) for (const u of fg.getUnlinkedInstances(CAM)) if (gone.includes(u.instance)) inSession++;
        eq(inSession, gone.length, `${name}: …and stay in the session`);
        const at = animalTracks(F.S, gone);
        ok(at.every(t => t.size === 1 && !t.has(null)) && [...at[0]][0] !== [...at[1]][0],
            `${name}: each animal keeps one track (${at.map(t => [...t].join('/')).join(', ')})`);
        eq(r.frames, plain.frames, `${name}: \`frames\` still counts every frame with a detection (${r.frames}), the junk-only one included`);
        eq(r.untracked + r.filtered + r.tracked, plain.untracked + plain.tracked, `${name}: \`untracked\` leaves the filtered ones out`);
    }

    // The filters decide what the tracker sees, and duplicates are looked for among THOSE: a stronger copy of
    // animal 0 that fails the node-score minimum no longer takes the animal out as its duplicate.
    F = mk(true);
    let r = await SCT.trackSingleCamera(F.S, cfg2, { fps: FPS, duplicates: {} });
    const a0 = F.S.frameGroups.get(300).getUnlinkedInstances(CAM)[0].instance;
    ok(r.duplicates === 1 && a0.trackIdx === null && F.copy.trackIdx !== null,
        `duplicates alone: the weaker real detection goes as the stronger copy's duplicate (duplicates ${r.duplicates})`);
    F = mk(true);
    r = await SCT.trackSingleCamera(F.S, cfg2, { fps: FPS, duplicates: {}, filter: { minMeanNodeScore: 0.5 } });
    const b0 = F.S.frameGroups.get(300).getUnlinkedInstances(CAM)[0].instance;
    ok(r.duplicates === 0 && F.copy.trackIdx === null && b0.trackIdx !== null && r.filtered === F.partial.length + F.junk.length + 1,
        `filter first: the copy is filtered, the animal is kept and tracked (duplicates ${r.duplicates}, filtered ${r.filtered})`);
}

group('12. The lone-animal rule: one track while one animal is in view, a review row where the second arrives');
{
    const at = (cx, cy, k = 1, h = 0) => NODES.map(n => { const [x, y] = T[n], c = Math.cos(h), si = Math.sin(h); return [cx + k * (c * x - si * y), cy + k * (si * x + c * y)]; });
    const P = pts => Float64Array.from(pts.flat());
    const det = (x, y, score = 0.9) => ({ points: P(at(x, y)), score, isUser: false });
    // frames: [{frameIdx, dets}], out: track per det; `spec(f)` -> [[x, y, track, score?], ...]
    const make = (n, spec) => { const frames = [], out = [];
        for (let f = 0; f < n; f++) { const s = spec(f); if (!s.length) continue;
            frames.push({ frameIdx: f, dets: s.map(d => det(d[0], d[1], d[3] ?? 0.9)) }); out.push(s.map(d => d[2])); }
        return { frames, out }; };
    const walk = f => 300 + 100 * Math.sin(f / 40);
    // alone on track 1 for 0-99, track 0 from 100 (a hop); a weak stray detection far away on frames 50-60 takes
    // track 0; from frame 300 a second animal 500 px away on track 1
    let F = make(450, f => [[walk(f), 200, f < 100 ? 1 : 0], ...(f >= 50 && f <= 60 ? [[900, 400, 0, 0.1]] : []),
        ...(f >= 300 ? [[900, 380, 1]] : [])]);
    let r = SCT.loneAnimalPhase(F.frames, F.out, FPS);
    ok(r.fired && r.until === 300, `fires, the shared phase from the second animal's arrival (until ${r.until})`);
    let lone = new Set(), strays = 0; F.frames.forEach((fr, p) => { if (fr.frameIdx < 300) { lone.add(F.out[p][0]); if (F.out[p].length > 1 && F.out[p][1] === null) strays++; } });
    ok(lone.size === 1 && lone.has(0), `the lone animal keeps ONE track before then: the one it holds as the second arrives (${[...lone]})`);
    eq(strays, 11, 'the stray detection before then loses its track');
    eq(r.relabelled, 100 + 11, 'relabelled = the hop\'s 100 detections + the 11 strays');
    eq(r.untracked, 11, '…of which 11 lost their track');
    ok(r.arrival && r.arrival.frame === 300 && r.arrival.a === 0 && r.arrival.b === 1, `an arrival row at frame 300 between the two tracks (${JSON.stringify(r.arrival)})`);
    const after = F.out.slice(F.frames.findIndex(fr => fr.frameIdx === 300)).map(o => o.join(',')), want = F.frames.filter(fr => fr.frameIdx >= 300).map(() => '0,1');
    eq(after.join(';'), want.join(';'), 'nothing changes from the arrival on');

    // the newcomer is put down beside the lone animal, which then goes undetected for a moment (frames 282-299): the
    // lone phase ends where the arrival's cluster starts (frame 280), the lone animal keeps the track it wore there,
    // and the newcomer's detections in the cluster keep theirs (following by position alone jumped to the newcomer)
    F = make(450, f => f < 280 ? [[walk(f), 200, f < 100 ? 1 : 0]]
        : f < 282 ? [[walk(f), 200, 0], [walk(f) + 150, 200, 1]]
        : f < 300 ? [[walk(f) + 10, 200, 1]]
        : [[walk(f), 200, 0], [900, 400, 1]]);
    r = SCT.loneAnimalPhase(F.frames, F.out, FPS);
    ok(r.fired && r.until === 280, `the lone phase ends at the arrival cluster's start (until ${r.until})`);
    lone = new Set(); F.frames.forEach((fr, p) => { if (fr.frameIdx < 280) lone.add(F.out[p][0]); });
    ok(lone.size === 1 && lone.has(0), `the lone animal keeps the track it wore before the cluster (${[...lone]})`);
    ok(F.frames.filter(fr => fr.frameIdx >= 282 && fr.frameIdx < 300).every(fr => F.out[F.frames.indexOf(fr)][0] === 1), 'the newcomer keeps its own track inside the cluster');
    ok(r.arrival && r.arrival.startFrame === 280 && r.arrival.frame === 300 && r.arrival.a === 0 && r.arrival.b === 1,
        `the arrival row runs from the cluster's start to the arrival (${JSON.stringify(r.arrival)})`);

    // two animals from the start: nothing
    F = make(300, f => [[walk(f), 200, 0], [900, 400, 1]]);
    const before = JSON.stringify(F.out);
    r = SCT.loneAnimalPhase(F.frames, F.out, FPS);
    ok(!r.fired && JSON.stringify(F.out) === before, 'two animals in view from the start: does not fire, changes nothing');
    // huddled (0.3 body lengths apart) still counts as two animals; a duplicate (a few px off) does not
    F = make(300, f => [[walk(f), 200, 0], [walk(f) + 60, 200, 1]]);
    ok(!SCT.loneAnimalPhase(F.frames, F.out, FPS).fired, 'two huddled animals (60 px apart, body ~180 px) are two animals');
    F = make(300, f => [[walk(f), 200, f < 150 ? 0 : 1], ...(f < 200 ? [[walk(f) + 3, 202, f < 150 ? 1 : 0, 0.5]] : []), ...(f >= 200 ? [[900, 400, 0]] : [])]);
    r = SCT.loneAnimalPhase(F.frames, F.out, FPS);
    ok(r.fired && r.until === 200, `a duplicate of the lone animal is not a second animal (until ${r.until})`);
    // a lone phase shorter than a second: nothing
    F = make(300, f => [[walk(f), 200, f < 10 ? 1 : 0], ...(f >= 20 ? [[900, 400, 1]] : [])]);
    ok(!SCT.loneAnimalPhase(F.frames, F.out, FPS).fired, 'a lone phase under a second changes nothing');
    // one animal throughout: one track throughout, no arrival row
    F = make(300, f => [[walk(f), 200, f < 100 ? 1 : 0]]);
    r = SCT.loneAnimalPhase(F.frames, F.out, FPS);
    ok(r.fired && r.until === null && r.arrival === null && new Set(F.out.map(o => o[0])).size === 1, 'one animal throughout: one track, no arrival row');

    // Track All end to end (opt-in here; the app passes the Wizard's scLoneAnimal, on by default): the lone animal
    // that hops onto its copies' tracks (the fixture of group 8) keeps one track, the partner enters on the other,
    // the copies lose their track, and the review list has an 'arrival' row at the entry
    const N = 900, ENTER = 600, walk2 = f => [600 + 300 * Math.sin(f / 30), 240 + 40 * Math.sin(f / 50)];
    const mk = () => {
        const c = new PD.Camera(CAM, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [1280, 480]);
        const S = new PD.Session([c], new PD.Skeleton('mouse', NODES, []), ['t0', 't1'], 'lone'), dups = [];
        for (let f = 0; f < N; f++) {
            const [x, y] = walk2(f);
            S.addUnlinkedInstance(f, CAM, new PD.Instance(at(x, y), 0, 'predicted', 0.9));
            if (f >= ENTER) S.addUnlinkedInstance(f, CAM, new PD.Instance(at(1150, 400 - 0.2 * (f - ENTER), 1, Math.PI), 1, 'predicted', 0.9));
            else if (f % 50 === 25) { const [nx, ny] = walk2(f + 1), copy = new PD.Instance(at(nx, ny), null, 'predicted', 0.7); S.addUnlinkedInstance(f, CAM, copy); dups.push(copy); }
        }
        S.identities = []; S.frameIdentityMap = new Map();
        return { S, dups };
    };
    const cfg2 = SCT.singleCameraTrackerConfig(2, {});
    const animalTracks = (S, i, f0, f1) => { const t = new Set(); for (let f = f0; f < f1; f++) t.add(S.frameGroups.get(f).getUnlinkedInstances(CAM)[i].instance.trackIdx); return t; };
    let L = mk();
    const off = await SCT.trackSingleCamera(L.S, cfg2, { fps: FPS });
    ok(animalTracks(L.S, 0, 0, N).size > 1 && off.lone === null && !off.review.some(m => m.cues.includes('arrival')),
        `without the rule the lone animal hops (tracks ${[...animalTracks(L.S, 0, 0, N)]}); no lone result, no arrival row`);
    L = mk();
    const on = await SCT.trackSingleCamera(L.S, cfg2, { fps: FPS, lone: true });
    const subj = animalTracks(L.S, 0, 0, N), part = animalTracks(L.S, 1, ENTER, N);
    ok(subj.size === 1 && part.size === 1 && !part.has([...subj][0]), `with it: the animal keeps one track (${[...subj]}), the partner enters on the other (${[...part]})`);
    ok(on.lone && on.lone.until === ENTER, `res.lone says until the entry (${JSON.stringify(on.lone)})`);
    ok(L.dups.every(d => d.trackIdx === null && d.identityId == null), 'the copies lose their track and identity');
    const arr = on.review.filter(m => m.cues.includes('arrival'));
    ok(arr.length === 1 && arr[0].frame === ENTER && arr[0].startFrame === ENTER, `one 'arrival' review row at the entry (${arr.map(m => m.frame)})`);
    ok(on.review.every((m, i, a) => i === 0 || a[i - 1].frame <= m.frame), 'the review rows stay sorted by frame');
    ok(!on.review.some(m => m.frame < ENTER && m.cues.includes('handover')), 'no handover rows left in the lone phase (it has one track)');
}

group('13. Check rows at the start and the end of the tracking, and the pair encounters "Earlier encounter" steps through');
{
    const fr = (f, n) => ({ frameIdx: f, dets: Array.from({ length: n }, () => ({ points: new Float64Array(2) })) });
    const vid = (n, tracks) => { const frames = [], out = []; for (let f = 0; f < n; f++) { frames.push(fr(f, tracks(f).length)); out.push(tracks(f)); } return { frames, out }; };
    eq(SCT.VIDEO_END_DEFAULTS.clearSeconds, 5, 'no end row when a row already ends within 5 s of the last tracked frame');
    let v = vid(300, () => [0, 1]), row = SCT.videoEndRow(v.frames, v.out, [], 30);
    ok(row && row.frame === 299 && row.startFrame === 299 && row.identityA === 0 && row.identityB === 1 && row.cues.join() === 'videoEnd',
        `two tracks, no rows: a 'videoEnd' row at the last tracked frame (${JSON.stringify(row)})`);
    ok(SCT.videoEndRow(v.frames, v.out, [{ frame: 148 }], 30) !== null, 'a row more than 5 s before the end leaves it…');
    eq(SCT.videoEndRow(v.frames, v.out, [{ frame: 160 }], 30), null, '…one within 5 s replaces it');
    v = vid(300, () => [0]);
    eq(SCT.videoEndRow(v.frames, v.out, [], 30), null, 'one track: no end row');
    v = vid(300, f => f < 200 ? [0, 1, 2] : [1, 2]);
    row = SCT.videoEndRow(v.frames, v.out, [], 30);
    ok(row && row.identityA === 1 && row.identityB === 2, `three tracks: the two in view at the end (${row && [row.identityA, row.identityB]})`);
    v = vid(250, f => f < 200 ? [0, 1] : [0]);
    row = SCT.videoEndRow(v.frames, v.out, [], 30);
    ok(row && row.identityA === 0 && row.identityB === 1, `one in view at the end: it and the one seen last (${row && [row.identityA, row.identityB]})`);

    // the check row where every animal is first in view (videoStartRow)
    eq([SCT.VIDEO_START_DEFAULTS.clipBeforeSeconds, SCT.VIDEO_START_DEFAULTS.clipAfterSeconds].join(), '2,5', 'a row\'s clip: 2 s before its start to 5 s after its place');
    v = vid(300, () => [0, 1]); row = SCT.videoStartRow(v.frames, v.out, [], 30);
    ok(row && row.frame === 0 && row.startFrame === 0 && row.identityA === 0 && row.identityB === 1 && row.cues.join() === 'videoStart',
        `two tracks in view from the start, no rows: a 'videoStart' row at frame 0 (${JSON.stringify(row)})`);
    v = vid(400, f => f < 200 ? [0] : [0, 1]);
    row = SCT.videoStartRow(v.frames, v.out, [], 30);
    ok(row && row.frame === 200, `one animal alone first: the row is where both are first in view (${row && row.frame})`);
    eq(SCT.videoStartRow(v.frames, v.out, [{ frame: 205, startFrame: 200 }], 30), null, 'a row there already (the arrival row) shows it: no start row');
    eq(SCT.videoStartRow(v.frames, v.out, [{ frame: 265, startFrame: 260 }], 30), null, '…nor one whose clip starts up to 2 s after it');
    ok(SCT.videoStartRow(v.frames, v.out, [{ frame: 266, startFrame: 261 }], 30) !== null, 'a row whose clip starts later leaves it');
    eq(SCT.videoStartRow(v.frames, v.out, [{ frame: 50 }], 30), null, 'a row up to 5 s before it shows it too');
    ok(SCT.videoStartRow(v.frames, v.out, [{ frame: 49 }], 30) !== null, '…an earlier one does not');
    v = vid(300, f => f < 50 ? [0, 1] : f < 150 ? [1, 2] : [0, 1, 2]);
    row = SCT.videoStartRow(v.frames, v.out, [], 30);
    ok(row && row.frame === 150 && row.identityA === 0 && row.identityB === 1, `three tracks: the first frame with all three, the two lowest (${row && [row.frame, row.identityA, row.identityB]})`);
    v = vid(300, f => f % 2 ? [0] : [1]);
    eq(SCT.videoStartRow(v.frames, v.out, [], 30), null, 'never in view together: no start row');
    v = vid(300, () => [0]);
    eq(SCT.videoStartRow(v.frames, v.out, [], 30), null, 'one track: no start row');

    // Track All on the three-animal fixture: the review list ends with the check row unless a place is near the end,
    // and starts with the start row unless a place shows the first frame with all three in view
    const S = build(); S.identities = []; S.frameIdentityMap = new Map();
    const r = await SCT.trackSingleCamera(S, cfg, { fps: FPS });
    const last = Math.max(...S.frameGroups.keys()), endRows = r.review.filter(m => m.cues.includes('videoEnd'));
    const near = r.review.some(m => !m.cues.includes('videoEnd') && m.frame >= last - 5 * FPS);
    ok(near ? endRows.length === 0 : endRows.length === 1 && endRows[0].frame === last && r.review[r.review.length - 1] === endRows[0],
        `Track All: ${near ? 'a place near the end, no end row' : 'one end row, last on the list, at frame ' + last} (${endRows.map(m => m.frame)})`);
    const startRows = r.review.filter(m => m.cues.includes('videoStart')), first = Math.min(...S.frameGroups.keys());
    const shows = r.review.some(m => !m.cues.includes('videoStart') && first >= Math.min(m.startFrame ?? m.frame, m.frame) - 2 * FPS && first <= m.frame + 5 * FPS);
    ok(shows ? startRows.length === 0 : startRows.length === 1 && startRows[0].frame === first && r.review[0] === startRows[0],
        `Track All: ${shows ? 'a place shows the start, no start row' : 'one start row, first on the list, at frame ' + first} (${startRows.map(m => m.frame)})`);
    ok(r.review.every((m, i, a) => i === 0 || a[i - 1].frame <= m.frame), 'the review rows stay sorted by frame');

    // pairEncounters: animals 0 and 1 meet every 10 s (frames 150, 450, 750 in the first 30 s)
    const idOf = (f, q) => S.getIdentityIdForUnlinkedInstance(CAM, instancesAt(S, f)[q], f);
    const a = idOf(0, 0), b = idOf(0, 1);
    let enc = SCT.pairEncounters(S, a, b, 0, 899, { fps: FPS });
    ok(enc.length === 3 && [150, 450, 750].every((m, i) => enc[i].start <= m && enc[i].end >= m && enc[i].end - enc[i].start < 300),
        `the pair's close encounters in the first 30 s: three, around 0:05, 0:15, 0:25 (${JSON.stringify(enc)})`);
    ok(enc.every((e, i) => i === 0 || e.start > enc[i - 1].end), '…ascending, not overlapping');
    eq(SCT.pairEncounters(S, a, b, 300, 899, { fps: FPS }).length, 2, 'only the frames asked for');
    eq(SCT.pairEncounters(S, a, idOf(0, 2), 0, 899, { fps: FPS }).length, 0, 'animal 2 keeps to itself: no encounter with it');
    const tight = SCT.pairEncounters(S, a, b, 0, 899, { fps: FPS, closeBody: 0.5 });
    ok(tight.length === 3 && tight.every((e, i) => e.end - e.start < enc[i].end - enc[i].start), 'a tighter closeness: the same encounters, shorter');
    // read from the current labels: swap the pair from frame 600 on, the encounters stay (the pair is still the pair)
    SCT.swapSingleCameraIdentities(S, 600, last, a, b);
    eq(SCT.pairEncounters(S, a, b, 0, 899, { fps: FPS }).length, 3, 'after a Fix the same encounters (labels read as they are now)');
    eq(SCT.pairEncounters({ cameras: [] }, a, b, 0, 899).length, 0, 'not a single-camera session: none');
}

console.log(`\n${failed === 0 ? '✓ PASS' : '✗ FAIL'} — ${passed} passed, ${failed} failed`);
if (failed > 0) { console.error('\nFailures:\n - ' + failures.join('\n - ')); process.exit(1); }
