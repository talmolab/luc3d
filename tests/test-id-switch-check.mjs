/**
 * test-id-switch-check.mjs — Tracks ▸ Check ID Switches, body size AND images
 * (pose/id-switch-check.js) on synthetic tracked sessions.
 *
 * Three animals of clearly different size (x1.00, x1.15, x0.85 of a mouse-sized
 * template, 1.5 mm keypoint noise) live apart and meet at scheduled close
 * encounters; the scenario is defined in time, so it can be recorded at any
 * frame rate — the check's scores must not depend on it. Clean labels must produce
 * no flags; labels that swap at one encounter must flag exactly that encounter,
 * whichever side of it covers more of the session. Plus the failure reasons.
 *
 * The image check is tested with SYNTHETIC embeddings (a fixed random
 * "appearance" vector per animal + noise, from 4 cameras) — no model, no GPU —
 * on animals of IDENTICAL size: the size check's blind spot, which the image check
 * exists for. Both checks compare each animal before and after a contact, using
 * no identity labels across it, so both are tested where learning from the
 * tracker's labels fails: a pair that swaps three times, starting at its very
 * first encounter, so that the swapped labelling covers most of the session; a
 * pair that huddles; and a swap made only through a third animal (both from
 * talmolab/luc3d#286). The label-free identity metric is tested on look-alike
 * animals against raw cosine similarity. Crop geometry helpers
 * (ui/image-embedder.js) are checked too, and both checks find their nodes
 * (Nose, TTI, the size bones) regardless of case.
 *
 * Run:  node tests/test-id-switch-check.mjs
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PD = await import(pathToFileURL(path.join(ROOT, 'pose', 'pose-data.js')).href);
const SC = await import(pathToFileURL(path.join(ROOT, 'pose', 'id-switch-check.js')).href);

let passed = 0, failed = 0; const failures = [];
function ok(c, m) { if (c) passed++; else { failed++; failures.push(m); console.error('  ✗ ' + m); } }
function eq(a, e, m) { ok(a === e, `${m} (expected ${e}, got ${a})`); }
function group(n) { console.log('\n• ' + n); }

const NODES = ['Nose', 'Ear_R', 'Ear_L', 'TTI', 'TailTip', 'Head', 'Trunk', 'Tail_0', 'Tail_1', 'Tail_2',
    'Shoulder_left', 'Shoulder_right', 'Haunch_left', 'Haunch_right', 'Neck'];
// A mouse-sized template in mm, nose along +x, body centred near the origin.
const TEMPLATE = {
    Nose: [45, 0, 0], Ear_R: [25, -11, 4], Ear_L: [25, 11, 4], Head: [30, 0, 3], Neck: [20, 0, 2],
    Trunk: [-5, 0, 4], TTI: [-40, 0, 0], Shoulder_left: [10, 12, 0], Shoulder_right: [10, -12, 0],
    Haunch_left: [-25, 15, 0], Haunch_right: [-25, -15, 0],
    Tail_0: [-65, 0, 0], Tail_1: [-88, 0, 0], Tail_2: [-110, 0, 0], TailTip: [-132, 0, 0],
};
const SCALES = [1.0, 1.15, 0.85];

// Deterministic PRNG + Gaussian.
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function gauss(r) { return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r()); }

function pose(scale, cx, cy, heading, r) {
    const out = new Float64Array(NODES.length * 3);
    const c = Math.cos(heading), s = Math.sin(heading);
    NODES.forEach((n, i) => {
        const [x, y, z] = TEMPLATE[n];
        out[i * 3] = cx + scale * (c * x - s * y) + 1.5 * gauss(r);
        out[i * 3 + 1] = cy + scale * (s * x + c * y) + 1.5 * gauss(r);
        out[i * 3 + 2] = scale * z + 1.5 * gauss(r);
    });
    return out;
}

/**
 * Build a tracked session recorded at `fps`. The motion is defined in TIME (a
 * clock `u` in 1/15-s units, so the same scenario can be recorded at any frame
 * rate): animals idle at home spots 400 mm apart; at each scheduled encounter two
 * of them walk to a meeting point, stay within ~20 mm for a while, and walk back.
 * `swapAfter` = index of the encounter after which the two animals' identity
 * labels are exchanged for the rest of the session (null = clean), or an array
 * of such indices, applied in turn (the same pair twice swaps it back).
 * `opts.swapAtU` + `opts.swapPair` instead exchange two animals' labels at an
 * arbitrary time — e.g. while they are far apart, away from every encounter.
 */
function buildSession(swapAfter, fps = 60, scales = SCALES, opts = {}) {
    const r = rng(7);
    const home = [[0, 0], [400, 0], [200, 350]];
    const PAIRS = [[0, 1], [1, 2], [0, 2]];
    const events = [];
    for (let e = 0; e < 24; e++) events.push({ pair: PAIRS[e % 3], t0: 300 + e * 260 });   // in u (1/15 s)
    const U = 300 + 24 * 260 + 300, nFrames = Math.floor(U / 15 * fps);
    const session = new PD.Session([], new PD.Skeleton('m', NODES, []), [], 'synthetic');
    for (let i = 0; i < 3; i++) session.addIdentity('id_' + i);
    const encounterEnds = events.map(ev => ({ frame: Math.round((ev.t0 + 60) / 15 * fps), pair: ev.pair }));
    const swaps = opts.swapAtU != null ? [{ u: opts.swapAtU, pair: opts.swapPair }]
        : (Array.isArray(swapAfter) ? swapAfter : swapAfter != null ? [swapAfter] : []).map(e => ({ u: events[e].t0 + 60, pair: events[e].pair }));
    let gid = 1;
    for (let f = 0; f < nFrames; f++) {
        const u = f * 15 / fps;
        const pos = home.map(h => [h[0] + 15 * Math.sin(u / 37 + h[0]), h[1] + 15 * Math.cos(u / 41 + h[1])]);
        for (const ev of events) {
            const d = u - ev.t0;                 // 0..40 walk in, 40..60 together, 60..100 walk out
            if (d < 0 || d > 100) continue;
            const [a, b] = ev.pair;
            const mid = [(home[a][0] + home[b][0]) / 2, (home[a][1] + home[b][1]) / 2];
            const w = d < 40 ? d / 40 : d <= 60 ? 1 : 1 - (d - 60) / 40;
            for (const [k, side] of [[a, -1], [b, 1]]) {
                const target = [mid[0] + side * 10, mid[1]];
                pos[k] = [home[k][0] + w * (target[0] - home[k][0]), home[k][1] + w * (target[1] - home[k][1])];
            }
        }
        const label = [0, 1, 2];
        for (const sw of swaps) if (u >= sw.u) { const [a, b] = sw.pair; [label[a], label[b]] = [label[b], label[a]]; }
        session.instanceGroups.set(f, [0, 1, 2].map(k => {
            const g = new PD.InstanceGroup(gid++, session.identities[label[k]].id);
            g.points3d = pose(scales[k], pos[k][0], pos[k][1], (u / 50 + k) % (2 * Math.PI), r);
            g._animal = k;                       // ground truth, for the synthetic image embedder
            return g;
        }));
    }
    return { session, events, encounterEnds };
}

// ===========================================================================
group('Clean labels — no possible switches flagged');
{
    const { session } = buildSession(null);
    const res = await SC.checkSizeSwitches(session, { fps: 60 });
    ok(res.ok, 'check ran (' + (res.reason || 'ok') + ')');
    ok(res.encounters.length >= 20, `found the scheduled encounters (${res.encounters.length} of 24)`);
    eq(res.flags.length, 0, 'no contact flagged');
    ok(res.encounters.every(e => e.score > 0), `every contact scores positive: each animal keeps its size across it (min ${Math.min(...res.encounters.map(e => e.score)).toFixed(2)})`);
}

group('Size check scored from a copied grid (what the worker gets) = scored in place');
{
    const { session } = buildSession([3, 10]);
    const here = await SC.checkSizeSwitches(session, { fps: 60 });
    let handed = null;
    const viaHook = await SC.checkSizeSwitches(session, { fps: 60, scoreGrid: async (grid, o) => {
        handed = { grid, o };
        // what postMessage does to the data: a structured clone, then the worker's side
        const msg = structuredClone(SC.sizeGridMessage(grid)), opts = structuredClone(SC.sizeScoreOptions(o));
        return SC.scoreSizeGrid(SC.gridFromMessage(msg), opts);
    } });
    ok(handed && handed.grid.G && handed.o.fps === 60, 'scoreGrid is handed the sampled grid and the options');
    ok(here.ok && here.encounters.length > 0 && here.flags.length > 0, `precondition: the check scores contacts and flags the swaps (${here.encounters.length} contacts, ${here.flags.length} flags)`);
    ok(JSON.stringify(viaHook) === JSON.stringify(here), 'the copied grid gives the same result, value for value');
    const opts = SC.sizeScoreOptions({ fps: 60, threshold: -1, name: 'x', on: true, none: null, signal: new AbortController().signal, onProgress: () => {}, scoreGrid: () => {} });
    eq(JSON.stringify(opts), '{"fps":60,"threshold":-1,"name":"x","on":true,"none":null}', 'sizeScoreOptions keeps numbers, strings, booleans and nulls only');
    const g = SC.gridFromMessage(structuredClone(SC.sizeGridMessage(handed.grid)));
    ok(g.G === null && [0, 1, 5, 100].every(i => [0, 1, 2].every(k => g.hasCen(i, k) === handed.grid.hasCen(i, k)))
        && [0.5, 3, 10].every(sec => g.secToSamples(sec) === handed.grid.secToSamples(sec)), 'gridFromMessage rebuilds hasCen and secToSamples as buildGrid has them, and no G');
}

group('Sampling in slices (buildGridAsync) = sampling at once');
{
    const { session } = buildSession([3, 10]);
    const o = Object.assign({}, SC.SIZE_CHECK_DEFAULTS, { fps: 60 });
    const whole = SC.buildGrid(session, o, true);
    let pauses = 0;
    const sliced = await SC.buildGridAsync(session, o, true, async () => { pauses++; await null; }, 1e-6);   // a pause every 256 samples
    const same = (a, b) => a.length === b.length && Array.prototype.every.call(a, (v, i) => Object.is(v, b[i]));
    ok(pauses >= Math.floor((whole.T - 1) / 256), `it paused every 256 samples (${pauses} pauses for ${whole.T} samples)`);
    ok(same(sliced.X, whole.X) && same(sliced.C, whole.C) && same(sliced.G, whole.G) && same(sliced.frames, whole.frames)
        && Object.is(sliced.sep, whole.sep) && JSON.stringify(sliced.tl) === JSON.stringify(whole.tl), 'the same grid, value for value');
    let none = 0;
    await SC.buildGridAsync(session, o, true, async () => { none++; }, 60000);
    eq(none, 0, 'no pause when a slice is long enough for all of it');
    const here = await SC.checkSizeSwitches(session, { fps: 60 });
    let checkPauses = 0;
    const slicedCheck = await SC.checkSizeSwitches(session, { fps: 60, pauseSampling: async () => { checkPauses++; }, samplingSliceMs: 1e-6 });
    ok(checkPauses > 0 && JSON.stringify(slicedCheck) === JSON.stringify(here), `checkSizeSwitches with pauseSampling: the same result (${checkPauses} pauses)`);
    const fail = await SC.buildGridAsync(session, Object.assign({}, o, { fps: 0 }), true, async () => {});
    ok(fail.fail && /frame rate/.test(fail.fail), 'a refusal comes back the same way (' + fail.fail + ')');
}

async function switchCase(SWAP) {
    const { session, events, encounterEnds } = buildSession(SWAP);
    const res = await SC.checkSizeSwitches(session, { fps: 60 });
    ok(res.ok, 'check ran');
    const swapEnd = encounterEnds[SWAP];
    const [a, b] = events[SWAP].pair;
    const pairKey = ['id_' + a, 'id_' + b].sort().join();
    const isPair = (e) => [e.nameA, e.nameB].sort().join() === pairKey;
    eq(res.flags.length, 1, 'exactly one change point');
    const p = res.flags[0] || {};
    ok(isPair(p), `names the swapped pair (id_${a} ↔ id_${b})`);
    ok(p.startFrame <= swapEnd.frame + 60 && p.frame >= swapEnd.frame - 60, `at the swap encounter (frames ${p.startFrame}–${p.frame}, swap at ${swapEnd.frame}, score ${p.score && p.score.toFixed(2)})`);
    ok(p.kind === 'onset' && p.switchBackAt == null, 'an onset whose fix runs to the end of the session');
    ok(res.encounters.filter(e => isPair(e) && e.frame > swapEnd.frame + 60).every(e => !e.flagged && e.score > 0),
        'the pair\'s later contacts are not flagged: the labels stay swapped, but nothing changes hands there');
}

group('A switch late in the session (the swapped stretch is the minority) — one change point, at the switch');
await switchCase(16);

group('A switch early in the session (the swapped stretch is the MAJORITY) — the same: one change point, at the switch');
await switchCase(7);

group('Moments — an end reads back through weakly swapped encounters; repeated ends of one swap are one row');
{
    // momentChangePoints on hand-made encounters and 'end' moments (the labels BEFORE each look swapped), e.g. an
    // animal back from out of sight several times after one swap (single-camera returns)
    const o = Object.assign({}, SC.CLASSIFIER_CHECK_DEFAULTS, { fps: 30 });
    const enc = (frame, score, flagged = false) => ({ frame, startFrame: frame - 10, identityA: 0, identityB: 1, nameA: 'id_0', nameB: 'id_1', score, flagged });
    const end = (frame, start, score = -300) => ({ frame, startFrame: start, identityA: 0, identityB: 1, nameA: 'id_0', nameB: 'id_1', score, side: 'before', look: ['return'] });
    let out = SC.momentChangePoints([end(1500, 1430)], [enc(900, -88)], [], o);
    ok(out.length === 1 && out[0].kind === 'end' && out[0].switchedAt === null,
        `the pair's encounter before it scored -88 (swapped, if too weakly to flag): the stretch runs back past it, to the start (switchedAt ${out[0] && out[0].switchedAt})`);
    out = SC.momentChangePoints([end(1500, 1430)], [enc(600, 40), enc(900, -88)], [], o);
    eq(out[0] && out[0].switchedAt, 600, '…to the last encounter that reads right');
    out = SC.momentChangePoints([end(1500, 1430), end(1610, 1556), end(1668, 1636)], [enc(900, -88)], [], o);
    ok(out.length === 1 && out[0].frame === 1500 && out[0].switchedAt === null,
        `three returns after one swap, nothing reading right between them: ONE row, the first (${JSON.stringify(out.map(x => [x.frame, x.switchedAt]))})`);
    out = SC.momentChangePoints([end(1500, 1430), end(2400, 2300)], [enc(900, -88), enc(2000, 60)], [], o);
    ok(out.length === 2 && out[1].switchedAt === 2000, `…but an encounter reading right between them makes two stretches (${JSON.stringify(out.map(x => [x.frame, x.switchedAt]))})`);
    const tie = Object.assign(end(1500, 1490, -210), { look: ['ambiguity'] });
    out = SC.momentChangePoints([tie, end(1500, 1430, -338)], [enc(900, -88)], [], o);
    ok(out.length === 1 && out[0].look.join() === 'ambiguity,return' && out[0].score === -338,
        `a near-tie and a return of the same pair at one place: one row, both cues, the clearer score (${JSON.stringify(out.map(x => [x.frame, x.look, x.score]))})`);
}

group('Moments (coat brightness) — a switch AWAY from every encounter is found at the moment it happened');
{
    // Candidate moments are tested by the classifier, which only the coat-brightness check still runs (#310 made the
    // size check label-free). Coats 30 / 90 / 200 grey, with noise a pure function of (frame, animal, view), so two
    // runs see the same vectors.
    const B = await import(pathToFileURL(path.join(ROOT, 'ui', 'brightness-sampler.js')).href);
    const COAT = [30, 90, 200], hash = (...v) => { let h = 2166136261; for (const x of v) h = Math.imul(h ^ x, 16777619) >>> 0; return h / 4294967296; };
    const coats = async (frame, items) => items.map(it => [0, 1].map(ci => ({ camera: 'c' + ci,
        vector: B.brightnessFeatures(Array.from({ length: 11 }, (_, j) => COAT[it.group._animal] * (0.8 + 0.4 * hash(frame, it.group._animal, ci, j)))) })));
    const check = (session, fps, extra) => SC.checkBrightnessSwitches(session, Object.assign({ fps, threshold: -50, getEmbeddings: coats }, extra || {}));
    // animals 0 and 1 exchange labels at home, 400 mm apart, between their encounters 18 and 21
    const FPS = 60, sig = r => JSON.stringify(r.encounters.map(e => [e.frame, e.nameA, e.nameB, e.score, !!e.flagged]));
    const isPair01 = e => [e.nameA, e.nameB].sort().join() === 'id_0,id_1';
    const late = 300 + 18 * 260 + 160, lateFrame = Math.round(late / 15 * FPS);
    const { session, events } = buildSession(null, FPS, SCALES, { swapAtU: late, swapPair: [0, 1] });
    const ids = session.identities;
    const plain = await check(session, FPS);
    const prevEnc = Math.round((events[18].t0 + 60) / 15 * FPS);
    const p0 = plain.flags.filter(f => !f.continues && isPair01(f)).concat(plain.changes.filter(isPair01));
    ok(p0.length === 1 && Math.abs(p0[0].frame - prevEnc) < FPS,
        `without moments it is put on the pair's PREVIOUS encounter, whose time apart runs across it (${p0.map(x => x.frame)} vs switch ${lateFrame})`);
    const moment = { frame: lateFrame, startFrame: lateFrame - 10, identityA: ids[0].id, identityB: ids[1].id, cues: ['tracklet'] };
    const decoys = [0.3, 0.55].map(q => ({ frame: Math.round(q * lateFrame), startFrame: Math.round(q * lateFrame), identityA: ids[0].id, identityB: ids[2].id, cues: ['ambiguity'] }));
    const withM = await check(session, FPS, { moments: [moment].concat(decoys) });
    eq(sig(withM), sig(plain), 'every encounter scores and flags exactly as without moments');
    const mrow = withM.flags.concat(withM.changes).filter(x => x.look);
    ok(mrow.length === 1 && Math.abs(mrow[0].frame - lateFrame) <= 4 && mrow[0].kind === 'onset' && mrow[0].side === 'after',
        `the switch is a change point AT the moment, an onset (the swapped stretch is after it): ${JSON.stringify(mrow.map(x => [x.frame, x.kind, Math.round(x.score)]))}`);
    const rows01 = withM.flags.filter(f => !f.continues).concat(withM.changes).filter(isPair01);
    ok(rows01.length === 1 && rows01[0] === mrow[0] && withM.encounters.find(e => e.frame === p0[0].frame).continues,
        `ONE row for the swap: the encounter before it, whose window ran across it, is now a repeat of the moment's row (rows ${JSON.stringify(rows01.map(x => [x.frame, x.look ? 'moment' : 'encounter']))})`);
    eq(JSON.stringify(mrow[0] && mrow[0].look), '["tracklet"]', 'it carries the moment\'s cues');
    ok(mrow[0] && mrow[0].switchBackAt === null, '…and its swapped stretch runs to the end of the session (nothing switches it back)');
    eq(withM.moments.length, 3, 'all three moments were tested');
    ok(withM.moments.filter(m => !isPair01(m)).every(m => m.score > 0), 'the moments on a clean pair agree on both sides (positive)');

    // a switch EARLY, so the swapped labelling is the session's majority: the stretch BEFORE the moment is the odd one
    const early = 300 + 2 * 260 + 160, earlyFrame = Math.round(early / 15 * FPS);
    const E = buildSession(null, FPS, SCALES, { swapAtU: early, swapPair: [0, 1] }).session;
    const eM = await check(E, FPS, { moments: [{ frame: earlyFrame, startFrame: earlyFrame, identityA: E.identities[0].id, identityB: E.identities[1].id, cues: ['ambiguity'] }] });
    const er = eM.flags.concat(eM.changes).filter(x => x.look);
    ok(er.length === 1 && er[0].kind === 'end' && er[0].side === 'before' && er[0].switchedAt === null && eM.changes.includes(er[0]),
        `a majority swap: the moment is an 'end' (fix the stretch before it, from the session start): ${JSON.stringify(er.map(x => [x.frame, x.kind, x.switchedAt]))}`);
    const eRows = eM.flags.filter(f => !f.continues).concat(eM.changes).filter(isPair01);
    ok(eRows.length === 1 && eRows[0] === er[0],
        `…and the only row of it: the encounter 'end' after the moment is dropped (rows ${JSON.stringify(eRows.map(x => [x.frame, x.kind, x.look ? 'moment' : 'encounter']))})`);

    // a moment at one of the pair's encounter change points yields to it (one row, the encounter's)
    const { session: S3, encounterEnds } = buildSession(19);
    const onsetF = encounterEnds[19].frame;
    const r3 = await check(S3, 60, { moments: [{ frame: onsetF + 30, startFrame: onsetF, identityA: S3.identities[1].id, identityB: S3.identities[2].id, cues: ['ambiguity'] }] });
    ok(r3.moments.length === 1 && r3.moments[0].score < -200, 'the moment at an encounter switch is tested and disagrees');
    eq(r3.flags.concat(r3.changes).filter(x => x.look).length, 0, '…but adds no row: the encounter\'s change point within 3 s stands');
}

group('Frame-rate independence — the same scenario recorded at 25, 30, 60 and 120 fps');
{
    const SWAP = 16, out = {};
    for (const fps of [25, 30, 60, 120]) {
        // clean runs at the extremes only (60 fps is covered above; keeps this file fast)
        const clean = (fps === 25 || fps === 120) ? await SC.checkSizeSwitches(buildSession(null, fps).session, { fps }) : null;
        const { session, events, encounterEnds } = buildSession(SWAP, fps);
        const res = await SC.checkSizeSwitches(session, { fps });
        const pairKey = events[SWAP].pair.map(k => 'id_' + k).sort().join();
        const onset = res.flags.find(f => [f.nameA, f.nameB].sort().join() === pairKey);
        out[fps] = { clean: clean ? clean.flags.length : null, onset, hz: res.sampleHz, step: res.step, swapFrame: encounterEnds[SWAP].frame };
    }
    for (const fps of [25, 30, 60, 120]) {
        const o = out[fps];
        ok(Math.abs(o.hz - 15) <= 2.5, `${fps} fps: sampled at ~15 Hz (${o.hz.toFixed(2)} Hz, every ${o.step} frame(s))`);
        if (o.clean != null) eq(o.clean, 0, `${fps} fps: clean session has no flags`);
        console.log(`    ${String(fps).padStart(3)} fps: every ${o.step} frame(s) = ${o.hz.toFixed(2)} Hz | onset frame ${o.onset && o.onset.frame} (switch ${o.swapFrame}) | score ${o.onset && o.onset.score.toFixed(2)}` + (o.clean != null ? ` | clean flags ${o.clean}` : ''));
        ok(o.onset && o.onset.startFrame <= o.swapFrame + fps && o.onset.frame >= o.swapFrame - fps, `${fps} fps: onset at the switch (frames ${o.onset && o.onset.startFrame}–${o.onset && o.onset.frame}, switch ${o.swapFrame})`);
        const ratio = o.onset && out[60].onset ? o.onset.score / out[60].onset.score : NaN;
        ok(ratio > 0.7 && ratio < 1.3, `${fps} fps: onset score ${o.onset && o.onset.score.toFixed(2)} within 30% of the 60 fps score ${out[60].onset && out[60].onset.score.toFixed(2)} (ratio ${ratio.toFixed(2)})`);
    }
}

// ---------------------------------------------------------------------------
// The image check
// ---------------------------------------------------------------------------
const PROTO = [0, 1, 2].map(a => { const r = rng(100 + a); return Float32Array.from({ length: 64 }, () => gauss(r)); });
function syntheticEmbedder(noise = 1.2, cams = ['c0', 'c1', 'c2', 'c3']) {
    const r = rng(9);
    return async (frame, items) => items.map(it => cams.map(cam => ({
        camera: cam, vector: Float32Array.from(PROTO[it.group._animal], v => v + noise * gauss(r)),
    })));
}

group('Image check — catches a swap between animals of IDENTICAL size (the size check cannot)');
{
    const SWAP = 16;
    const { session, events, encounterEnds } = buildSession(SWAP, 60, [1, 1, 1]);
    const size = await SC.checkSizeSwitches(session, { fps: 60 });
    const stages = new Set();
    const img = await SC.checkImageSwitches(session, { fps: 60, getEmbeddings: syntheticEmbedder(),
        onProgress: async (stage) => { stages.add(stage); } });
    ok(size.ok && img.ok, 'both checks ran (' + (img.reason || 'ok') + ')');
    const pairKey = events[SWAP].pair.map(k => 'id_' + k).sort().join();
    const isPair = e => [e.nameA, e.nameB].sort().join() === pairKey;
    ok(size.flags.length === 0, `size check flags nothing (equal sizes — its blind spot; ${size.flags.length} flags)`);
    const onset = img.flags.find(f => !f.continues && isPair(f));
    ok(onset && Math.abs(onset.frame - encounterEnds[SWAP].frame) <= 60,
        `image check: onset at the switch (frame ${onset && onset.frame}, switch ${encounterEnds[SWAP].frame}, score ${onset && onset.score.toFixed(0)})`);
    ok(img.flags.filter(f => !f.continues && f.followOf == null).length === 1, 'image check: one independent change point');
    ok(Math.abs(img.imageHz - 15 / 8) < 1e-9 && img.cameras.length === 4 && img.crops > 1000,
        `reports its sampling (${img.imageHz.toFixed(2)} Hz, ${img.crops} crops from ${img.cameras.length} cameras)`);
    ok(stages.has('embed') && stages.has('fit'), 'progress reports both stages');
    const clean = await SC.checkImageSwitches(buildSession(null, 60, [1, 1, 1]).session, { fps: 60, getEmbeddings: syntheticEmbedder() });
    eq(clean.flags.length, 0, 'image check: clean labels → no flags');
}

group('Image check — pre-judges review rows (pose/image-prejudge.js) from every image sample');
{
    const SWAP = 16, fps = 60;
    const { session, events } = buildSession(SWAP, fps, [1, 1, 1]);
    const id = k => session.identities[k].id;
    const rowAt = e => ({ frame: Math.round((events[e].t0 + 60) / 15 * fps), startFrame: Math.round((events[e].t0 + 40) / 15 * fps),
                          identityA: id(events[e].pair[0]), identityB: id(events[e].pair[1]) });
    const rows = [rowAt(SWAP), rowAt(SWAP - 3)];          // the swap, and the same pair's earlier encounter
    const img = await SC.checkImageSwitches(session, { fps, getEmbeddings: syntheticEmbedder(), reviewRows: rows });
    const plain = await SC.checkImageSwitches(session, { fps, getEmbeddings: syntheticEmbedder() });
    ok(img.ok && img.prejudge, 'returns a pre-judge (' + (img.reason || 'ok') + ')');
    eq(img.samples.embedded, img.samples.of, 'with review rows, every image sample is embedded');
    ok(plain.samples.embedded < plain.samples.of && plain.prejudge === null, `without, only what the scoring reads + background (${plain.samples.embedded} of ${plain.samples.of}), no pre-judge`);
    const [sw, kept] = img.prejudge.rows;
    eq(sw.verdict, 'swapped', `the swap's row looks swapped (score ${sw.score && sw.score.toFixed(2)}, cos ${sw.cos && sw.cos.toFixed(2)})`);
    eq(kept.verdict, 'kept', `the earlier encounter looks kept (score ${kept.score && kept.score.toFixed(2)})`);
    ok(img.prejudge.pairs.length === 1 && img.prejudge.pairs[0].cos < 0.7, 'one pair separated, below the gate');
    const alike = await SC.checkImageSwitches(session, { fps, getEmbeddings: syntheticEmbedder(), reviewRows: rows, prejudge: { gateCos: -1 } });
    eq(alike.prejudge.rows[0].verdict, 'alike', 'a gate no pair passes: can\'t tell apart');
    eq(img.flags.length, plain.flags.length, 'the check\'s own rows are unchanged by embedding every sample');
}

group('Coat brightness check — the image machinery on brightness vectors (ui/brightness-sampler.js)');
{
    const B = await import(pathToFileURL(path.join(ROOT, 'ui', 'brightness-sampler.js')).href);
    // pure pieces: radius, disc mean, features, keypoint selection
    eq(B.discRadius(140), 4, 'disc radius: 4 px for a 140 px animal (what it was calibrated on)');
    ok(B.discRadius(5) === 1 && B.discRadius(2000) === 8, 'disc radius clamped to 1–8 px');
    const w = 20, h = 10, px = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4; const v = x < 10 ? 40 : 200; px[o] = px[o + 1] = px[o + 2] = v; px[o + 3] = 255; }
    eq(Math.round(B.discMean(px, w, h, 100, 50, 104, 55, 2)), 40, 'disc mean reads the dark half (region origin offset)');
    eq(Math.round(B.discMean(px, w, h, 100, 50, 115, 55, 2)), 200, '…and the bright half');
    ok(Number.isNaN(B.discMean(px, w, h, 100, 50, 300, 300, 2)), 'a disc wholly outside the region: NaN');
    ok(B.brightnessFeatures([10, 20, 30]) === null, 'fewer than 4 keypoints: no vector');
    const f = B.brightnessFeatures([200, 10, 30, 20, NaN, 40]);
    ok(f && f.length === 4 && Math.abs(f[1] - Math.log(1 + 30)) < 1e-12 && Math.abs(f[3] - Math.log(1 + 60)) < 1e-12,
        'features: log(1+x) of the 10th / 50th / 90th percentile and the mean, NaN skipped');
    const inst = new PD.Instance([[0, 0], [10, 0], [0, 10], null, [140, 0]], 0, 'predicted', 1);
    inst.setOccluded(2, true);
    const bp = B.bodyPoints(inst, [0, 1, 2, 3, 4]);
    ok(bp === null, 'occluded and missing keypoints are skipped (3 left: no vector)');
    const bp2 = B.bodyPoints(new PD.Instance([[0, 0], [10, 0], [0, 10], [70, 0], [140, 0]], 0, 'predicted', 1), [0, 1, 2, 3, 4]);
    ok(bp2 && bp2.pts.length === 5 && bp2.r === 4, `body points and their radius (${bp2 && bp2.r} px)`);

    // the check: animals of IDENTICAL size whose coats differ — size misses the swap, brightness finds it
    const SWAP = 16, coat = [30, 90, 200];
    const { session, events, encounterEnds } = buildSession(SWAP, 60, [1, 1, 1]);
    let seed = 3; const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const provider = async (frame, items) => items.map(it => ['cA', 'cB'].map(cam => {
        const g = coat[it.group._animal], vals = Array.from({ length: 11 }, () => g * (0.8 + 0.4 * r()));
        return { camera: cam, vector: B.brightnessFeatures(vals) };
    }));
    const size = await SC.checkSizeSwitches(session, { fps: 60 });
    const br = await SC.checkBrightnessSwitches(session, { fps: 60, threshold: -200, getEmbeddings: provider });
    const pairKey = events[SWAP].pair.map(k => 'id_' + k).sort().join(), isPair = e => [e.nameA, e.nameB].sort().join() === pairKey;
    ok(!size.flags.concat(size.changes).some(f => isPair(f) && Math.abs(f.frame - encounterEnds[SWAP].frame) <= 60), 'size misses it (equal sizes)');
    const onset = br.flags.find(f => !f.continues && isPair(f));
    ok(br.ok && br.cue === 'brightness' && onset && Math.abs(onset.frame - encounterEnds[SWAP].frame) <= 60,
        `brightness check: onset at the switch (frame ${onset && onset.frame}, switch ${encounterEnds[SWAP].frame})`);
    ok(Math.abs(br.imageHz - 15 / 4) < 1e-9 && br.cameras.length === 2, `samples at ~4/s by default (${br.imageHz.toFixed(2)} Hz) from both views`);
    eq(SC.BRIGHTNESS_CHECK_DEFAULTS.threshold, -800, 'its encounter threshold defaults to the strict -800');
    const none = await SC.checkBrightnessSwitches(session, { fps: 60, getEmbeddings: async (f, items) => items.map(() => []) });
    ok(!none.ok && /coat brightness/.test(none.reason), 'nothing sampled: says so (' + none.reason + ')');

    // the real sampler over two cameras' stand-in decoders (flat grey pictures): a frame that doesn't decode is
    // skipped, a file that can't be read ends the check
    const AS = (await import(pathToFileURL(path.join(ROOT, 'ui', 'app-state.js')).href)).state;
    const G = await import(pathToFileURL(path.join(ROOT, 'loading', 'cold-read-guard.js')).href);
    globalThis.OffscreenCanvas = class {
        constructor(w2, h2) { this.width = w2; this.height = h2; }
        getContext() { return { clearRect() {}, drawImage() {}, getImageData: (x, y, w2, h2) => ({ data: new Uint8ClampedArray(w2 * h2 * 4).fill(120) }) }; }
    };
    session.instanceGroups.forEach(gs => gs.forEach(g => ['cA', 'cB'].forEach(cam =>
        g.instances.set(cam, new PD.Instance(NODES.map((n, i) => [g.points3d[i * 3] + 500, g.points3d[i * 3 + 1] + 500]), 0, 'predicted', 1)))));
    const camera = (name, getFrame) => {
        const decoder = { asked: 0, fileUnreadable: false };
        decoder.getFrame = async frame => { decoder.asked++; return getFrame ? getFrame(frame, decoder) : { width: 2000, height: 2000 }; };
        return { name, decoder };
    };
    const picture = { width: 2000, height: 2000 }, GONE = 4000;
    const sampled = async (...views) => {
        AS.views = views;
        const s2 = B.createBrightnessSampler(session, {});
        try { return await SC.checkBrightnessSwitches(session, { fps: 60, getEmbeddings: s2.getEmbeddings, prepareFrames: s2.prepareFrames, releaseFrames: s2.releaseFrames, inFlight: s2.inFlight }); }
        catch (e) { return { ok: false, threw: e.message }; }
        finally { AS.views = []; }
    };
    const whole = await sampled(camera('cA'), camera('cB'));
    const gaps = await sampled(camera('cA', f2 => { if (f2 % 5 === 0) throw new Error('Decoding error'); return f2 % 7 === 0 ? null : picture; }), camera('cB'));
    ok(whole.ok && gaps.ok && gaps.crops > whole.crops / 2 && gaps.crops < whole.crops,
        `frames that don't decode on a healthy file are skipped and the check goes on (${gaps.crops} of ${whole.crops} samples, ${gaps.threw || gaps.reason || 'ok'})`);
    const goneAt = (f2, d) => { if (f2 >= GONE) { d.fileUnreadable = true; return null; } return picture; };
    const one = await sampled(camera('cA', goneAt));
    const frameIn = r2 => +((/from about frame ([\d,]+) on/.exec(r2.threw) || [])[1] || '').replace(/,/g, '');
    ok(!one.ok && /^the video can't be read/.test(one.threw) && frameIn(one) > GONE && frameIn(one) <= GONE + 31,
        `the video's file goes away partway: the check ends there and says from where (${one.threw || JSON.stringify({ ok: one.ok, crops: one.crops })})`);
    const other = camera('cB');
    const two = await sampled(camera('cA', goneAt), other);
    ok(!two.ok && /^cA's video can't be read/.test(two.threw) && other.decoder.asked < whole.crops / 6,
        `one camera of two goes away: the same, naming it, and the other isn't read to its end (${two.threw || JSON.stringify({ ok: two.ok, crops: two.crops })})`);
    // the file answers again before anyone looks: the read that failed still says so (a streaming reader is over by then)
    const watch = G.createReadWatch({ name: 'v.mp4', size: 1 }, { recheckMs: 1e6 }); watch.arm();
    const readError = new Error('NotReadableError'); watch.noteFailed(0, 1, readError); watch.stop();
    const blip = await sampled(camera('cA', f2 => { if (f2 === GONE) throw readError; return f2 > GONE ? null : picture; }));
    ok(!blip.ok && /can't be read/.test(blip.threw), `a read that failed for good counts though the file is back (${blip.threw || JSON.stringify({ ok: blip.ok, crops: blip.crops })})`);

    // three checks: "Both" goes to the earlier one, and a later check links to the first free match
    const R = await import(pathToFileURL(path.join(ROOT, 'ui', 'id-switch-review.js')).href);
    const res3 = {
        size: { ok: true, fps: 30, flags: [{ frame: 100, nameA: 'id_0', nameB: 'id_1', score: -90 }], changes: [] },
        image: { ok: true, fps: 30, flags: [{ frame: 110, nameA: 'id_1', nameB: 'id_0', score: -300 }, { frame: 500, nameA: 'id_0', nameB: 'id_2', score: -300 }], changes: [] },
        brightness: { ok: true, fps: 30, flags: [{ frame: 105, nameA: 'id_0', nameB: 'id_1', score: -900 }, { frame: 505, nameA: 'id_0', nameB: 'id_2', score: -900 }, { frame: 900, nameA: 'id_1', nameB: 'id_2', score: -900 }], changes: [] },
    };
    R.linkIdSwitchResults(res3);
    const [s0] = res3.size.flags, [i0, i1] = res3.image.flags, [b0, b1, b2] = res3.brightness.flags;
    ok(s0.agree === i0 && i0.agree === s0, 'size and images agree at 100: linked');
    ok(!b0.agree, 'brightness at 105: its match is already taken, so it stands alone');
    ok(b1.agree === i1 && R.idSwitchIsSecondary(b1) && !R.idSwitchIsSecondary(i1), 'brightness at 505 joins the image row, which shows it ("Both")');
    ok(!b2.agree && !R.idSwitchIsSecondary(b2), 'a change point only brightness found is its own row');
    eq(b2.cue, 'brightness', 'every marker is tagged with its check');
    const saved = JSON.parse(JSON.stringify(R.serializeIdSwitchReview({ _idSwitch: { results: { brightness: Object.assign({ encounters: [1], sampleHz: 15, step: 2, imageHz: 3.75, crops: 99, cameras: ['v'] }, res3.brightness) }, reviewed: new Set() } })));
    const back = R.ingestIdSwitchReview({}, saved)._idSwitch.results.brightness;
    ok(back && back.flags.length === 3 && back.imageHz === 3.75 && back.crops === 99, 'a brightness result is saved and reopened with its sampling');
}

/**
 * Two contact scenarios from the 2026-10-07 ground-truth runs (talmolab/luc3d#286), where
 * the time two animals spend apart right after touching holds no crop at all. Ten 60-s cycles at 30 fps, three equal-size animals (A=0, B=1, C=2), all
 * facing the same way so centroid distances are exactly as laid out (close < ~56 mm):
 *   'huddle' — A and B sit 24 mm apart for 26 s, separating for ONE grid sample at a
 *     time (a sample between image samples, so it never carries a crop); C joins them
 *     for 4 s, B walks off, then A and C part. A and B only spend time apart after a
 *     contact with C, whose tracklets do not start together with the other's.
 *   'triad'  — A and B both touch C (40 mm each) but never each other (80 mm): their
 *     only contact is THROUGH C, so there is no A–B encounter at all.
 * The A/B labels swap during cycle `swapCycle` (null = clean) and stay swapped.
 */
function buildContactSession(mode, swapCycle, fps = 30) {
    const r = rng(11), CYCLE = 60, N = 10, step = Math.max(1, Math.round(fps / 15));
    const lerp = (pts, t) => {             // piecewise-linear waypoints [t, x, y]
        if (t <= pts[0][0]) return [pts[0][1], pts[0][2]];
        for (let i = 1; i < pts.length; i++) if (t <= pts[i][0]) {
            const [t0, x0, y0] = pts[i - 1], [t1, x1, y1] = pts[i], w = (t - t0) / (t1 - t0);
            return [x0 + w * (x1 - x0), y0 + w * (y1 - y0)];
        }
        const L = pts[pts.length - 1]; return [L[1], L[2]];
    };
    const WP = mode === 'huddle' ? [
        [[0, -12, 0], [32, -12, 0], [34, -300, 0], [57, -300, 0], [59.5, -12, 0], [60, -12, 0]],   // A
        [[0, 12, 0], [26, 12, 0], [27.5, 300, 0], [57, 300, 0], [59.5, 12, 0], [60, 12, 0]],       // B
        [[0, 0, 350], [20, 0, 350], [22, 0, 25], [32, 0, 25], [34, 0, 350], [60, 0, 350]],          // C
    ] : [
        [[0, -300, 0], [20, -300, 0], [22, -40, 0], [28, -40, 0], [30, -300, 0], [60, -300, 0]],
        [[0, 300, 0], [20, 300, 0], [22, 40, 0], [28, 40, 0], [30, 300, 0], [60, 300, 0]],
        [[0, 0, 350], [20, 0, 350], [22, 0, 0], [28, 0, 0], [30, 0, 350], [60, 0, 350]],
    ];
    const swapAt = swapCycle == null ? Infinity : swapCycle * CYCLE + (mode === 'huddle' ? 8 : 25);
    // huddle: one-sample separations, on grid samples between image samples (i % 8 === 4)
    const apart = new Set();
    if (mode === 'huddle') for (let c = 0; c < N; c++) for (const t of [2, 6, 10, 14, 18]) {
        let i = Math.floor(Math.round((c * CYCLE + t) * fps) / step); i += (12 - i % 8) % 8;
        for (let f = i * step; f < (i + 1) * step; f++) apart.add(f);
    }
    const session = new PD.Session([], new PD.Skeleton('m', NODES, []), [], 'contacts');
    for (let i = 0; i < 3; i++) session.addIdentity('id_' + i);
    let gid = 1;
    for (let f = 0; f < N * CYCLE * fps; f++) {
        const sec = f / fps, t = sec % CYCLE;
        const pos = WP.map(w => lerp(w, t));
        if (apart.has(f)) { pos[0] = [-45, 0]; pos[1] = [45, 0]; }
        const label = sec >= swapAt ? [1, 0, 2] : [0, 1, 2];
        session.instanceGroups.set(f, [0, 1, 2].map(k => {
            const g = new PD.InstanceGroup(gid++, session.identities[label[k]].id);
            g.points3d = pose(1, pos[k][0], pos[k][1], 0, r);
            g._animal = k;
            return g;
        }));
    }
    return { session, swapSec: swapAt };
}

group('Both checks — a pair that swaps three times, from its FIRST encounter (the swapped labelling is the majority)');
{
    // id_0/id_1 swap at their 1st encounter (#0), back at #9, again at #15 to the end: swapped for ~72%
    // of the session, and the only unswapped stretch before the first swap is the session's first 24 s.
    // That is the CD1 recording of 2026-10-09 in miniature. The check must find all three, wherever the majority is.
    const SW = [0, 9, 15], { session, events, encounterEnds } = buildSession(SW, 60, [1, 1, 1]);
    const res = await SC.checkImageSwitches(session, { fps: 60, getEmbeddings: syntheticEmbedder() });
    ok(res.ok, 'image check ran (' + (res.reason || 'ok') + ')');
    const isAB = e => [e.nameA, e.nameB].sort().join() === 'id_0,id_1';
    const rows = res.flags.filter(isAB);
    eq(rows.length, 3, 'three id_0 ↔ id_1 change points');
    SW.forEach((e, j) => {
        const r = rows[j], at = encounterEnds[e].frame;
        ok(r && r.startFrame <= at + 60 && r.frame >= at - 60 * 5, `change point ${j + 1} at encounter #${e} (frames ${r && r.startFrame}–${r && r.frame}, swap at ${at}, score ${r && r.score.toFixed(2)})`);
    });
    ok(rows[0] && rows[0].kind === 'onset' && rows[0].switchBackAt === (rows[1] && rows[1].frame), 'the first starts a swapped stretch that the second ends');
    ok(rows[1] && rows[1].kind === 'end' && rows[1].switchedAt === rows[0].frame, 'the second ends it (switchedAt = the first)');
    ok(rows[2] && rows[2].kind === 'onset' && rows[2].switchBackAt == null, 'the third runs to the end of the session');
    eq(res.flags.filter(f => !isAB(f)).length, 0, 'no other pair is flagged');
    ok(res.encounters.filter(e => !e.flagged).every(e => e.score > 0.5), `every other contact scores clearly positive (min ${Math.min(...res.encounters.filter(e => !e.flagged).map(e => e.score)).toFixed(2)})`);
    // the size check, on animals of different size, the same way. The swapped pair are the largest and the
    // smallest animal: a bone-length vector has essentially one direction (size), so the MIDDLE animal sits
    // near the average and its before/after comparison is weak (here -0.7, against -1.4 for the extremes).
    const size = await SC.checkSizeSwitches(buildSession(SW, 60, [1.15, 0.85, 1.0]).session, { fps: 60 });
    const sizeAB = size.flags.filter(isAB);
    ok(sizeAB.length === 3 && SW.every((e, j) => sizeAB[j].startFrame <= encounterEnds[e].frame + 60 && sizeAB[j].frame >= encounterEnds[e].frame - 60 * 5)
        && size.flags.length === 3 && sizeAB.map(f => f.kind).join() === 'onset,end,onset',
        `size check: the same three change points, onset / end / onset (${sizeAB.map(f => f.kind + '@' + f.frame).join(', ') || 'none'})`);
}

group('The identity metric tells look-alike animals apart where raw cosine cannot');
{
    // 3 animals whose embeddings differ only slightly, in 4 dimensions, under pose/view variation 5x larger
    // spread over 30 others, changing from sample to sample as the animal moves: a generic embedding.
    const r = rng(21), D = 64, ID = [0, 1, 2].map(() => Float64Array.from({ length: 4 }, () => 0.6 * gauss(r)));
    const make = (a, posture) => { const v = new Float64Array(D);
        for (let d = 0; d < 4; d++) v[d] = ID[a][d] + 0.15 * gauss(r);
        for (let d = 4; d < 34; d++) v[d] = posture[d - 4] + 0.15 * gauss(r);
        for (let d = 34; d < D; d++) v[d] = 0.15 * gauss(r);
        let n = 0; for (let d = 0; d < D; d++) n += v[d] * v[d]; n = Math.sqrt(n); for (let d = 0; d < D; d++) v[d] /= n;
        return v; };
    const rows = [], stretch = [], sample = [];
    const posture = () => Float64Array.from({ length: 30 }, () => 3 * gauss(r));
    for (let blk = 0; blk < 60; blk++) {                 // 60 stretches of 8 samples, all three animals each sample
        for (let j = 0; j < 8; j++) for (let a = 0; a < 3; a++) { rows.push(make(a, posture())); stretch.push(blk * 3 + a); sample.push(blk * 8 + j); }
    }
    const n = rows.length, X = new Float64Array(n * D); rows.forEach((v, i) => X.set(v, i * D));
    const m = SC.learnIdentityMetric(X, n, D, Int32Array.from(stretch), Int32Array.from(sample), SC.IMAGE_CHECK_DEFAULTS);
    // held-out, as the check compares them: the mean of 5 new crops of one animal against 5 more of the
    // same animal and 5 of another, raw and in the metric
    let rawOk = 0, metricOk = 0; const N = 300;
    const cos = (x, y) => { let s = 0, a = 0, b = 0; for (let i = 0; i < x.length; i++) { s += x[i] * y[i]; a += x[i] * x[i]; b += y[i] * y[i]; } return s / Math.sqrt(a * b); };
    const mean = (vs) => { const o = new Float64Array(vs[0].length); vs.forEach(v => v.forEach((x, i) => { o[i] += x; })); return o; };
    const crops = (a) => Array.from({ length: 5 }, () => make(a, posture()));
    for (let t = 0; t < N; t++) {
        const a = t % 3, b = (a + 1) % 3, x = crops(a), same = crops(a), other = crops(b);
        if (cos(mean(x), mean(same)) > cos(mean(x), mean(other))) rawOk++;
        const pm = (vs) => mean(vs.map(v => m.project(v)));
        if (cos(pm(x), pm(same)) > cos(pm(x), pm(other))) metricOk++;
    }
    console.log(`    same animal recognised: raw cosine ${(100 * rawOk / N).toFixed(0)}%, in the metric ${(100 * metricOk / N).toFixed(0)}%`);
    ok(metricOk / N > 0.9, `in the metric, an animal looks more like itself than like another in ${(100 * metricOk / N).toFixed(0)}% of new postures (5-crop means)`);
    ok(rawOk / N < 0.7, `negative control: raw cosine manages only ${(100 * rawOk / N).toFixed(0)}% (the postures dominate)`);
    eq(m.dims, 16, 'projects to metricDims directions');
}

group('symmetricEigen — A v = λ v for a random symmetric matrix');
{
    const r = rng(5), n = 12, A = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let j = i; j < n; j++) { A[i * n + j] = A[j * n + i] = gauss(r); }
    const { values, vectors } = SC.symmetricEigen(A, n);
    let worst = 0;
    for (let c = 0; c < n; c++) for (let i = 0; i < n; i++) {
        let s = 0; for (let j = 0; j < n; j++) s += A[i * n + j] * vectors[j * n + c];
        worst = Math.max(worst, Math.abs(s - values[c] * vectors[i * n + c]));
    }
    ok(worst < 1e-9, `residual ${worst.toExponential(1)}`);
}

group('markContactChanges — alternating onsets and ends per pair, follow-ons within one event');
{
    const mk = (frame, a, b, score) => ({ frame, startFrame: frame - 30, identityA: a, identityB: b, nameA: 'id_' + a, nameB: 'id_' + b, score });
    const sc = [mk(100, 0, 1, -2), mk(500, 0, 1, 1.5), mk(900, 0, 1, -1.9), mk(905, 1, 2, -1.2), mk(4000, 0, 1, -2.2)];
    const pts = SC.markContactChanges(sc, { threshold: -0.8, followSeconds: 5, fps: 30 });
    ok(sc[0].kind === 'onset' && sc[0].switchBackAt === 900, '1st contact below threshold: onset, back at the 2nd');
    ok(!sc[1].flagged, 'a positive score is no change');
    ok(sc[2].kind === 'end' && sc[2].switchedAt === 100, '2nd: end of that stretch');
    ok(sc[4].kind === 'onset' && sc[4].switchBackAt == null, '3rd: onset to the end');
    ok(sc[3].kind === 'onset' && sc[3].followOf === 900, 'another pair sharing one identity in the same contact: a follow-on');
    ok(pts.map(x => x.frame).join() === '100,900,905,4000', 'returns the change points, by frame');
}

for (const mode of ['huddle', 'triad']) {
    group(`Image check — a swap in a ${mode === 'huddle' ? 'huddling pair' : 'contact made only through a third animal'} (from #286)`);
    const SWAP = 7, fps = 30;
    const { session, swapSec } = buildContactSession(mode, SWAP, fps);
    const isAB = e => [e.nameA, e.nameB].sort().join() === 'id_0,id_1';
    const res = await SC.checkImageSwitches(session, { fps, getEmbeddings: syntheticEmbedder() });
    ok(res.ok, 'image check ran (' + (res.reason || 'ok') + ')');
    const ab = res.flags.filter(isAB), swapFrame = Math.round(swapSec * fps);
    eq(ab.length, 1, 'one A–B change point');
    ok(ab[0] && ab[0].startFrame <= swapFrame + 30 * fps && ab[0].frame >= swapFrame - 30 * fps && ab[0].switchBackAt == null,
        `at the swap, running to the end (frames ${ab[0] && ab[0].startFrame}–${ab[0] && ab[0].frame}, swap at ${swapFrame}, score ${ab[0] && ab[0].score.toFixed(2)})`);
    eq(res.flags.filter(f => !isAB(f)).length, 0, 'nothing else flagged');
    const clean = await SC.checkImageSwitches(buildContactSession(mode, null, fps).session, { fps, getEmbeddings: syntheticEmbedder() });
    eq(clean.flags.length, 0, 'clean labels → no change points');
}

group('Image check — several frames in flight (so a provider can batch them)');
{
    const SWAP = 16, { session } = buildSession(SWAP, 60, [1, 1, 1]);
    // the synthetic embedder draws its noise in CALL order, so identical scores also mean calls started in frame order
    const tracked = (inner, delay) => {
        const st = { live: 0, max: 0, frames: [] };
        return { st, fn: async (frame, items) => { st.frames.push(frame); st.live++; st.max = Math.max(st.max, st.live);
            try { const r = await inner(frame, items); await new Promise(res => setTimeout(res, delay(frame))); return r; } finally { st.live--; } } };
    };
    const one = tracked(syntheticEmbedder(), () => 0), many = tracked(syntheticEmbedder(), f => (f * 7919) % 5);
    const a = await SC.checkImageSwitches(session, { fps: 60, getEmbeddings: one.fn, inFlight: 1 });
    const b = await SC.checkImageSwitches(session, { fps: 60, getEmbeddings: many.fn, inFlight: 8 });
    ok(one.st.max === 1 && many.st.max > 1 && many.st.max <= 8, `inFlight bounds the requests in flight (1 → ${one.st.max}, 8 → ${many.st.max})`);
    ok(many.st.frames.every((f, i, A) => i === 0 || f > A[i - 1]), 'requests are started in increasing frame order (a streaming reader relies on it)');
    ok(a.ok && b.ok && a.encounters.length === b.encounters.length && a.encounters.every((e, i) => e.score === b.encounters[i].score),
        'results are identical whether 1 or 8 requests are in flight (completing out of order)');
}

group('Image check — timing summary (ui/image-embedder.js)');
{
    globalThis.window = globalThis;
    const E = await import(pathToFileURL(path.join(ROOT, 'ui', 'image-embedder.js')).href);
    const t = E.summarizeEmbedTiming({ frames: 100, crops: 1500, batches: 30, t0: 1000, t1: 11000, decodeMs: 3000, cropMs: 5000, queueMs: 20000, runMs: 900, readMs: 8100, maxBatch: 64 }, 'webgpu', 'fp16');
    ok(Math.abs(t.cropsPerS - 150) < 1e-9 && Math.abs(t.gpuBusyPct - 90) < 1e-9 && t.avgBatch === 50 && t.decodeMsPerFrame === 30,
        `summary: 150 crops/s, GPU busy 90%, batches of 50, decode 30 ms/frame (${JSON.stringify(t).slice(0, 120)}…)`);
    eq(E.formatEmbedTiming(t), '150 crops/s over 10 s · GPU busy 90% (30 batches of ~50, 6.0 ms/crop) · per frame: decode 30 ms, crop 50 ms, queue 200 ms · WebGPU fp16', 'one-line format, with the backend and precision that ran');
    eq(E.formatEmbedTiming({ crops: 0 }), '', 'nothing embedded → no line');
    // how the samples were decoded: at keyframes, or every frame (and what keyframe spacing would fix it)
    const frames = []; for (let f = 0; f < 3200; f += 32) frames.push(f);
    const kf = (gop) => { const k = []; for (let f = 0; f < 3200; f += gop) k.push(f); return k; };
    const plan = (gop, streamed = true) => Object.assign(SC.planKeyframeSamples(frames, kf(gop)), { streamed });
    const dense = E.summarizeKeyframePlans([plan(30), plan(30), plan(30, false)]);
    ok(dense.cameras === 2 && dense.of === 2 && dense.snappedPct === 100, 'keyframes every 30: 2/2 streamed cameras at keyframes (' + JSON.stringify(dense) + ')');
    ok(E.formatEmbedTiming(Object.assign({}, t, { keyframes: dense })).endsWith(' · decoded at keyframes in 2/2 cameras (100% of samples)'), 'line says keyframe decoding');
    const sparse = E.summarizeKeyframePlans([plan(250), plan(250)]);
    ok(sparse.cameras === 0 && sparse.keyframeGap === 250, 'keyframes every 250: none at keyframes');
    ok(E.formatEmbedTiming(Object.assign({}, t, { keyframes: sparse })).endsWith(' · every frame decoded (keyframe every 250 frames; a keyframe every 0.5 s — 35 frames or fewer — would decode only the samples)'),
        'line says every frame was decoded, and what keyframe spacing would avoid it');
}

group('Image check — which device runs the model, and its load (ui/image-embedder.js)');
{
    const E = await import(pathToFileURL(path.join(ROOT, 'ui', 'image-embedder.js')).href);
    eq(E.describeAdapter({ vendor: 'apple', architecture: 'metal-3', device: '', description: '' }), 'Apple metal-3', 'vendor + architecture, vendor capitalised');
    eq(E.describeAdapter({ vendor: 'nvidia', architecture: 'lovelace', description: 'NVIDIA RTX 2000 Ada Generation Laptop GPU' }),
        'NVIDIA RTX 2000 Ada Generation Laptop GPU', 'the description when the browser exposes one');
    eq(E.describeAdapter({ vendor: 'someco', architecture: '' }), 'someco', 'an unknown vendor as given');
    eq(E.describeAdapter({}), '', 'nothing known → empty');
    eq(E.describeAdapter(null), '', 'no info → empty');
    // where the adapter's info comes from: the model's device, else onnxruntime's adapter
    const sw = { vendor: 'google', architecture: 'swiftshader', isFallbackAdapter: true };
    let a = await E.gpuAdapterInfo({ adapterInfo: sw });
    ok(a.name === 'Google swiftshader' && a.fallback === true, 'device.adapterInfo: a software adapter is flagged (' + JSON.stringify(a) + ')');
    a = await E.gpuAdapterInfo({ adapterInfo: { vendor: 'apple', architecture: 'metal-3', isFallbackAdapter: false } });
    ok(a.name === 'Apple metal-3' && a.fallback === false, 'device.adapterInfo: a hardware adapter is not');
    a = await E.gpuAdapterInfo(null, { info: { vendor: 'intel', architecture: 'gen-12lp' }, isFallbackAdapter: true });
    ok(a.name === 'Intel gen-12lp' && a.fallback === true, 'no device info: onnxruntime\'s adapter, with the flag older Chrome kept on the adapter');
    a = await E.gpuAdapterInfo({ adapterInfo: { vendor: 'amd', architecture: 'rdna-3' } }, { info: {}, isFallbackAdapter: false });
    ok(a.name === 'AMD rdna-3' && a.fallback === false, 'device info without the flag: the name from the device, the flag from the adapter');
    a = await E.gpuAdapterInfo({ get adapterInfo() { throw new Error('boom'); } });
    ok(a.name === '' && a.fallback === false, 'a throwing browser → nothing claimed');

    // the rolling load: share of the window spent in model runs
    let m = E.createLoadMeter(5000);
    eq(m(0, 0), null, 'first sample → not measured yet');
    eq(m(400, 300), null, 'under 0.5 s of history → not measured yet');
    ok(Math.abs(m(1000, 800) - 80) < 1e-9, '800 ms busy in 1 s → 80%');
    for (let t = 2000; t <= 10000; t += 1000) m(t, 800 + (t - 1000) * 0.5);   // then half busy
    ok(Math.abs(m(11000, 800 + 10000 * 0.5) - 50) < 1e-9, 'after the window has passed, only the last 5 s count → 50%');
    ok(m(16000, 800 + 10000 * 0.5) === 0, 'idle for a whole window → 0% (fitting runs on the CPU)');
    m = E.createLoadMeter(5000); m(0, 0);
    eq(m(1000, 5000), 100, 'never above 100%');

    // the dialog's line
    const gpu = { backend: 'webgpu', comparing: false, dtype: 'fp16', adapter: 'Apple metal-3', fallback: false };
    eq(E.formatEmbedDevice(gpu, null).text, 'GPU: Apple metal-3 (WebGPU, fp16)', 'before the load is measured');
    let l = E.formatEmbedDevice(gpu, 86.6);
    ok(l.text === 'GPU: Apple metal-3 (WebGPU, fp16) · load 87%' && !l.warn && /last 5 s/.test(l.title) && /other apps/.test(l.title),
        'with the load, and a tooltip saying what it measures ("' + l.text + '")');
    eq(E.formatEmbedDevice(Object.assign({}, gpu, { adapter: '' }), 40).text, 'GPU: WebGPU, fp16 · load 40%', 'no adapter name → just the API');
    eq(E.formatEmbedDevice(Object.assign({}, gpu, { comparing: true }), null).text, 'GPU: Apple metal-3 (WebGPU, fp16; comparing with WebNN)', 'during the WebNN trial');
    l = E.formatEmbedDevice(Object.assign({}, gpu, { fallback: true, adapter: 'Google swiftshader' }), 95);
    ok(l.warn && /^No GPU: WebGPU is running on the CPU/.test(l.text) && !/load/.test(l.text), 'a software adapter is the CPU: warned, no GPU load ("' + l.text + '")');
    l = E.formatEmbedDevice({ backend: 'webnn', dtype: 'fp16', adapter: 'Apple metal-3' }, 70);
    ok(/^WebNN, fp16 \(the browser picks the GPU or the CPU\) · model busy 70%$/.test(l.text) && !/^GPU/.test(l.text), 'WebNN is not claimed to be the GPU ("' + l.text + '")');
    eq(E.formatEmbedDevice(null, 50).text, '', 'no embedder device → no line');

    // no GPU: the CPU workers, said in the warning colour, with why in the tooltip
    l = E.formatEmbedDevice({ backend: 'cpu', dtype: 'fp32', workers: 4, why: 'this browser has no WebGPU', adapter: '', fallback: false }, 90);
    ok(l.text === 'No GPU: running on the CPU (4 workers) — slow' && l.warn && l.title === 'This browser has no WebGPU, so the image model runs on the CPU instead — the same model, much slower.',
        'CPU: warned, the worker count, no load, and why in the tooltip ("' + l.text + '" / "' + l.title + '")');
    eq(E.formatEmbedDevice({ backend: 'cpu', workers: 1, why: '' }, null).text, 'No GPU: running on the CPU (1 worker) — slow', 'one worker, singular');

    // which device lines have a series in the load graph, and the load each one plots
    l = E.formatEmbedDevice(gpu, 86.6);
    ok(l.metered && l.load === 86.6, 'a GPU line is metered and plots the load it shows');
    l = E.formatEmbedDevice(gpu, null);
    ok(l.metered && l.load === null, '…before the load is measured: still metered, nothing to plot yet');
    ok(E.formatEmbedDevice({ backend: 'webnn', dtype: 'fp16' }, 70).metered, 'WebNN\'s "model busy" is plotted too');
    l = E.formatEmbedDevice({ backend: 'cpu', workers: 4, why: '' }, 90);
    ok(!l.metered && l.load === null, 'no GPU: no GPU series, whatever load is passed');
    l = E.formatEmbedDevice(Object.assign({}, gpu, { fallback: true }), 95);
    ok(!l.metered && l.load === null, 'a software adapter: no GPU series either');
    ok(!E.formatEmbedDevice(null, 50).metered, 'no embedder device → no series');

    // the CPU line, above the device line
    let c = E.formatEmbedCpu(12, null);
    ok(c.text === 'CPU: 12 cores' && c.title === '' && c.load === null, 'CPU line before the load is measured ("' + c.text + '")');
    c = E.formatEmbedCpu(12, 7.4);
    ok(c.text === 'CPU: 12 cores · load 7%' && c.load === 7.4, 'CPU line with its load ("' + c.text + '")');
    ok(/12 cores/.test(c.title) && /last 5 s/.test(c.title) && /cropping/.test(c.title) && /fitting/.test(c.title) && /video decoding/.test(c.title) && /other apps/.test(c.title),
       'its tooltip says what it counts and what it cannot ("' + c.title + '")');
    eq(E.formatEmbedCpu(1, 50).text, 'CPU: 1 core · load 50%', 'one core, singular');
    eq(E.formatEmbedCpu(0, 50).text, 'CPU · load 50%', 'unknown core count → no count claimed');
    eq(E.formatEmbedCpu(undefined, null).text, 'CPU', '…nor before the load');

    // (the busy clock, the CPU line's general form and the load graph: tests/test-load-graph.mjs)
    const tc = E.formatEmbedTiming(Object.assign(E.summarizeEmbedTiming({ frames: 10, crops: 100, batches: 5, t0: 0, t1: 10000, decodeMs: 0, cropMs: 0, queueMs: 0, runMs: 9000, readMs: 0, maxBatch: 20 }, 'cpu', 'fp32'), { workers: 4 }));
    ok(/^10 crops\/s over 10 s · model busy 90% /.test(tc) && / · CPU \(4 workers\) fp32$/.test(tc), 'CPU run summary: "model busy", not "GPU busy", and the workers ("' + tc + '")');

    // how many CPU workers: half the cores beyond two, one per 2 GB, 1..16 (1..4 with memory unknown)
    eq(E.cpuModelWorkerCount(12, 8), 4, '12 cores, 8 GB → 4 (memory)');
    eq(E.cpuModelWorkerCount(8, 8), 3, '8 cores → 3');
    eq(E.cpuModelWorkerCount(16, 4), 2, '4 GB → 2');
    eq(E.cpuModelWorkerCount(4, 8), 1, '4 cores → 1');
    eq(E.cpuModelWorkerCount(2, 0.5), 1, 'never fewer than 1');
    eq(E.cpuModelWorkerCount(32, 32), 15, '32 threads, 32 GB (Chrome on a GMKtec EVO-X2) → 15, past the old cap of 4');
    eq(E.cpuModelWorkerCount(12, 32), 5, '12 cores, 32 GB (Chrome on a Jetson AGX Orin, an M2 Pro) → 5');
    eq(E.cpuModelWorkerCount(64, 32), 16, '64 threads → 16 (the cap: 32 GB, Chrome\'s top report, / 2)');
    eq(E.cpuModelWorkerCount(32, 16), 8, '16 GB → 8');
    eq(E.cpuModelWorkerCount(32, undefined), 4, 'memory unknown (Firefox, Safari) → at most 4, as before');
    eq(E.cpuModelWorkerCount(undefined, undefined), 1, 'cores unknown → as if 4');

    // the dialog's sample crop: a model input back to the grey pixels the model sees
    const SZ = 3 * E.INPUT * E.INPUT, rgba = new Uint8ClampedArray(E.INPUT * E.INPUT * 4), tns = new Float32Array(SZ);
    for (const g of [0, 37, 128, 255]) {
        E.writeInputTensor(new Uint8ClampedArray(E.CROP * E.CROP).fill(g), tns, 0);
        E.inputTensorToPixels(tns, rgba);
        let bad = 0; for (let i = 0; i < rgba.length; i += 4) if (rgba[i] !== g || rgba[i + 1] !== g || rgba[i + 2] !== g || rgba[i + 3] !== 255) bad++;
        eq(bad, 0, `a uniform crop of ${g} comes back as ${g} on every pixel, opaque`);
    }
    {   // a left-to-right ramp stays a ramp (the CROP -> INPUT resize in between), in range
        const ramp = new Uint8ClampedArray(E.CROP * E.CROP); for (let y = 0; y < E.CROP; y++) for (let x = 0; x < E.CROP; x++) ramp[y * E.CROP + x] = Math.round(255 * x / (E.CROP - 1));
        E.writeInputTensor(ramp, tns, 0); E.inputTensorToPixels(tns, rgba);
        const row = 100 * E.INPUT; let mono = true; for (let x = 1; x < E.INPUT; x++) if (rgba[4 * (row + x)] < rgba[4 * (row + x - 1)]) mono = false;
        ok(mono && rgba[4 * row] <= 1 && rgba[4 * (row + E.INPUT - 1)] >= 254, `a ramp stays a ramp, 0..255 (${rgba[4 * row]}..${rgba[4 * (row + E.INPUT - 1)]})`);
    }

    // the skeleton over the sample crop: keypoints into model-input pixels (cutCrop's transform, then x INPUT/CROP)
    {
        const near = (a, b) => Math.abs(a - b) < 1e-4, c = E.INPUT / 2, k = E.INPUT / E.CROP;
        let q = E.cropPointsToInput({ cx: 100, cy: 50, angle: 0, scale: 2, pts: [100, 50, 110, 50, 100, 60, NaN, NaN] });
        ok(near(q[0], c) && near(q[1], c) && near(q[2], c + 2 * k * 10) && near(q[3], c) && near(q[4], c) && near(q[5], c + 2 * k * 10) && isNaN(q[6]) && isNaN(q[7]),
            `nose right: the body centre is the crop centre, x and y scale by scale x INPUT/CROP, missing stays missing (${Array.from(q).map(v => v.toFixed(1))})`);
        q = E.cropPointsToInput({ cx: 0, cy: 0, angle: Math.PI / 2, scale: 1, pts: [0, 10, 10, 0] });
        ok(near(q[0], c + k * 10) && near(q[1], c) && near(q[2], c) && near(q[3], c - k * 10),
            `nose pointing down the image: rotated to point right; the animal's left (+x) ends up above (${Array.from(q).map(v => v.toFixed(1))})`);
        const skn = E.skeletonIndex(NODES), pts2 = NODES.map(n => { const [x, y] = TEMPLATE[n]; return [400 + x, 300 - y]; });
        const g2 = E.cropGeometry({ getPoint: i => i === 4 ? null : pts2[i] }, skn);
        ok(skn.n === NODES.length && g2.pts.length === 2 * NODES.length && g2.pts[0] === pts2[0][0] && isNaN(g2.pts[8]) && isNaN(g2.pts[9]),
            'cropGeometry keeps every keypoint (missing = NaN) for the overlay');
    }

    // where the model runs: a HARDWARE adapter, else the CPU (a software adapter included)
    const realNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const withNav = async (nav) => { Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
        try { return await E.pickImageDevice(); } finally { if (realNav) Object.defineProperty(globalThis, 'navigator', realNav); else delete globalThis.navigator; } };
    const adapterOf = (info) => ({ info, requestAdapterInfo: undefined });
    let d = await withNav({});
    ok(d.kind === 'cpu' && d.why === 'this browser has no WebGPU', 'no navigator.gpu → CPU (' + JSON.stringify(d) + ')');
    d = await withNav({ gpu: { requestAdapter: async () => null } });
    ok(d.kind === 'cpu' && d.why === 'WebGPU found no GPU', 'no adapter → CPU');
    d = await withNav({ gpu: { requestAdapter: async () => { throw new Error('blocked'); } } });
    ok(d.kind === 'cpu' && d.why === 'WebGPU found no GPU', 'requestAdapter throws → CPU');
    d = await withNav({ gpu: { requestAdapter: async () => adapterOf({ vendor: 'google', architecture: 'swiftshader', isFallbackAdapter: true }) } });
    ok(d.kind === 'cpu' && d.why === 'WebGPU offers only a software adapter' && d.adapter.name === 'Google swiftshader', 'a software adapter → CPU (it ran the model 10x slower than one CPU worker)');
    d = await withNav({ gpu: { requestAdapter: async () => adapterOf({ vendor: 'apple', architecture: 'metal-3', isFallbackAdapter: false }) } });
    ok(d.kind === 'webgpu' && d.adapter.name === 'Apple metal-3' && !d.why, 'a hardware adapter → WebGPU');
}

group('Image check — embeds only the samples the scoring reads (planImageSamples), and the scoring reads only those');
{
    const { session } = buildSession(16, 60, [1, 1, 1]);
    const o = Object.assign({}, SC.IMAGE_CHECK_DEFAULTS, { fps: 60, backgroundHz: 0.25 });
    const grid = SC.buildGrid(session, o, false), K = grid.K, T = grid.T;
    const every = Math.max(1, Math.round(grid.hz / o.imageHz)), bg = Math.round(grid.hz / every / o.backgroundHz);
    // fixed per-sample features (no metric): what each animal looks like + noise, two cameras
    const r = rng(21);
    const FEAT = new Map();
    for (let i = 0; i < T; i += every) for (let k = 0; k < K; k++) {
        if (!grid.hasCen(i, k)) continue;
        const a = grid.G[i * K + k]._animal;
        FEAT.set(i * K + k, [0, 1].map(c => { const u = Float64Array.from(PROTO[a].subarray(0, 8), v => v + 1.5 * gauss(r)); let n = 0; u.forEach(x => { n += x * x; }); return { c, u: u.map(x => x / Math.sqrt(n)) }; }));
    }
    const newState = () => { const st = { embeddable: new Uint8Array(T), embedded: new Uint8Array(T), got: new Uint8Array(T * K) };
        for (let i = 0; i < T; i += every) st.embeddable[i] = 1; return st; };
    // the samples the scoring asks about (and has features for) when only `plan`'s are embedded
    const readsOutside = (plan, lacks) => {
        const inPlan = new Set(plan), outside = [];
        const feat = (i, k) => { if (!FEAT.has(i * K + k) || (lacks && lacks(i, k))) return null; if (!inPlan.has(i)) { outside.push(i); return null; } return FEAT.get(i * K + k); };
        return { scores: SC.contactChangeScores(grid, feat, o, every), outside };
    };
    const full = SC.contactChangeScores(grid, (i, k) => FEAT.get(i * K + k) || null, o, every);
    const same = (a, b) => a.length === b.length && a.every((e, i) => e.frame === b[i].frame && e.identityA === b[i].identityA && e.score === b[i].score);
    // `has` answers "does it have features?" (scoreContacts' rowHas): the same scores, and feat()
    // is then asked only for the features it averages, not for every sample it looks at
    let featCalls = 0, featCallsHas = 0;
    const plain = SC.contactChangeScores(grid, (i, k) => { featCalls++; return FEAT.get(i * K + k) || null; }, o, every);
    const viaHas = SC.contactChangeScores(grid, (i, k) => { featCallsHas++; return FEAT.get(i * K + k) || null; }, o, every, (i, k) => FEAT.has(i * K + k));
    ok(same(viaHas, plain) && JSON.stringify(viaHas) === JSON.stringify(plain), `contactChangeScores with has(): the same scored contacts (${plain.length})`);
    ok(featCallsHas > 0 && featCallsHas < featCalls, `…asking feat() for fewer samples (${featCallsHas} instead of ${featCalls})`);

    const st = newState(), plan = SC.planImageSamples(grid, o, every, st);
    plan.forEach(i => { st.embedded[i] = 1; for (let k = 0; k < K; k++) if (FEAT.has(i * K + k)) st.got[i * K + k] = 1; });
    const nImage = Math.ceil(T / every);
    ok(plan.length > 0 && plan.length < nImage, `plans a subset of the image samples (${plan.length} of ${nImage})`);
    ok(plan.every((i, j) => i % every === 0 && (j === 0 || i > plan[j - 1])), 'planned samples are image samples, increasing');
    eq(SC.planImageSamples(grid, o, every, st).length, 0, 'every crop came back: nothing left to plan after one round');
    const reads = SC.contactReads(grid, (i, k) => FEAT.has(i * K + k), o, every);
    ok(reads.every(i => plan.includes(i)), `every sample the scoring reads is planned (${reads.length} read)`);
    const readSet = new Set(reads), blocks = new Map();
    plan.filter(i => !readSet.has(i)).forEach(i => { const b = Math.floor(i / every / bg); blocks.set(b, (blocks.get(b) || 0) + 1); });
    let blocksWithRest = 0;
    for (let b = 0; b * bg < nImage; b++) { let rest = false; for (let j = b * bg; j < Math.min(nImage, (b + 1) * bg); j++) if (!readSet.has(j * every)) rest = true; if (rest) blocksWithRest++; }
    ok(blocks.size === blocksWithRest && [...blocks.values()].every(c => c === 1),
        `plus the background: one sample in each block of ${bg} image samples that the scoring does not all read (${blocks.size} blocks)`);
    const planned = readsOutside(plan);
    eq(planned.outside.length, 0, 'with only the planned samples embedded, the scoring asks for no other');
    ok(same(planned.scores, full), `…and its scores are bit-identical to scoring every sample (${full.length} contacts)`);
    // negative control: drop one sample the scoring reads (not a background one) and the check above must fail
    const drop = reads.find(i => (i / every) % bg !== 0);
    const missing = readsOutside(plan.filter(i => i !== drop));
    ok(drop != null && missing.outside.length > 0, `negative control: without sample ${drop} the scoring asks for a sample that was not embedded (${missing.outside.length} asks)`);
    ok(!same(missing.scores, full), 'negative control: and its scores differ');

    // keyframes every 250 frames (sparser than the background): blocks span a keyframe gap, and each block's
    // background sample is the one cheapest to decode — just after a keyframe, or inside a gap the windows decode anyway
    const kf = []; for (let f = 0; f < grid.frames[T - 1] + 250; f += 250) kf.push(f);
    const stK = Object.assign(newState(), { keyframes: [kf, kf] });
    const planK = SC.planImageSamples(grid, o, every, stK);
    // frames a streaming decoder decodes for a plan: per keyframe gap, from the keyframe to the last planned frame in it
    const decoded = (p) => { const last = new Map(); p.forEach(i => { const f = grid.frames[i]; last.set(Math.floor(f / 250), f % 250 + 1); }); let n = 0; last.forEach(v => { n += v; }); return n; };
    const bgOnly = (p) => p.filter(i => !readSet.has(i));
    ok(reads.every(i => planK.includes(i)), 'with keyframes every 250 frames: still every sample the scoring reads');
    ok(bgOnly(planK).length < bgOnly(plan).length && decoded(planK) < decoded(plan),
        `…a background sample per keyframe gap, placed where decoding is cheap: ${bgOnly(planK).length} instead of ${bgOnly(plan).length}, decoding ${decoded(planK)} frames instead of ${decoded(plan)}`);

    // crops that fail (an animal with no croppable view) make the scoring read further: rounds until nothing is left
    const lacks = (i, k) => k === 1 && (i / every) % 3 === 0;
    const st2 = newState();
    let rounds = 0, next, all = [];
    while ((next = SC.planImageSamples(grid, o, every, st2)).length) {
        rounds++; all = all.concat(next);
        next.forEach(i => { st2.embedded[i] = 1; for (let k = 0; k < K; k++) if (FEAT.has(i * K + k) && !lacks(i, k)) st2.got[i * K + k] = 1; });
    }
    const fullLacking = SC.contactChangeScores(grid, (i, k) => (lacks(i, k) ? null : FEAT.get(i * K + k)) || null, o, every);
    const r2 = readsOutside(all.sort((a, b) => a - b), lacks);
    ok(rounds >= 2, `missing crops take another round (${rounds} rounds, ${all.length} samples)`);
    ok(r2.outside.length === 0 && same(r2.scores, fullLacking), 'after the last round the scoring again reads only embedded samples, with the same scores as embedding all');

    // through checkImageSwitches: the frames asked for, per round, and the old behaviour at backgroundHz >= imageHz
    const asked = (bgHz, emb) => {
        const st3 = { rounds: [], grids: [], frames: [] };
        return SC.checkImageSwitches(session, { fps: 60, backgroundHz: bgHz, getEmbeddings: async (f, it) => { st3.frames.push(f); return emb(f, it); },
            prepareFrames: async (frames, items, gridFrames) => { st3.rounds.push(frames.slice()); st3.grids.push(gridFrames); } })
            .then(res => Object.assign(st3, { res }));
    };
    const everything = await asked(2, syntheticEmbedder()), some = await asked(0.25, syntheticEmbedder());
    ok(everything.res.ok && everything.rounds.length === 1 && everything.frames.length === nImage && everything.res.samples.embedded === nImage,
        `backgroundHz >= imageHz: every image sample, in one round, as before (${everything.frames.length})`);
    ok(some.res.ok && some.frames.length === plan.length && some.res.samples.embedded === plan.length && some.res.samples.of === nImage,
        `backgroundHz 0.25: only the planned samples are asked for (${some.frames.length} of ${nImage})`);
    ok(some.grids.every(g => g.length === nImage && some.rounds.every(fr => fr.every(f => g.includes(f)))), 'prepareFrames gets every image sample\'s frame (gridFrames) beside the round\'s frames');
    ok(some.res.encounters.length === everything.res.encounters.length && some.res.flags.length === everything.res.flags.length,
        `same contacts and flags as embedding everything (${some.res.flags.length} flagged)`);
    // an animal with no croppable view: found by a second round, or planned in one when the provider says so up front
    const holes = (f, it) => it.group._animal === 1 && (f / every / grid.step) % 17 === 0;
    // noise drawn per (frame, animal, camera), not in call order: runs asking in different orders get the same vectors
    const keyed = async (f, items) => items.map(it => ['c0', 'c1'].map((cam, c) => { const r2 = rng(f * 7919 + it.group._animal * 104729 + c);
        return { camera: cam, vector: Float32Array.from(PROTO[it.group._animal], v => v + 1.2 * gauss(r2)) }; }));
    const holed = (f, items) => keyed(f, items).then(out => out.map((l, ii) => holes(f, items[ii]) ? [] : l));
    const twoRounds = await asked(0.25, holed);
    const st4 = { rounds: 0 };
    const oneRound = await SC.checkImageSwitches(session, { fps: 60, backgroundHz: 0.25, getEmbeddings: holed,
        prepareFrames: async () => { st4.rounds++; },
        croppable: async (frames, items) => frames.map((f, i) => items[i].map(it => !holes(f, it))) });
    ok(twoRounds.rounds.length >= 2 && st4.rounds === 1, `crops that never come: a second round without croppable (${twoRounds.rounds.length}), one with it (${st4.rounds})`);
    ok(oneRound.samples.embedded === twoRounds.res.samples.embedded && oneRound.encounters.every((e, i) => e.score === twoRounds.res.encounters[i].score),
        'either way the same samples are embedded and the scores are identical');
    const failing = await asked(0.25, async (f, items) => items.map(() => []));
    ok(!failing.res.ok && failing.rounds.length <= SC.MAX_PLAN_ROUNDS && failing.frames.length === nImage,
        `no crop ever comes back: at most ${SC.MAX_PLAN_ROUNDS} rounds, the last asking for every sample left (${failing.rounds.length} rounds)`);
}

group('Identity metric — sample weights (how the image check learns from a planned subset)');
{
    const r = rng(5), n = 120, D = 24, X = new Float64Array(n * D), stretch = new Int32Array(n), sample = new Int32Array(n);
    for (let i = 0; i < n; i++) { const a = i % 3; for (let d = 0; d < D; d++) X[i * D + d] = PROTO[a][d] + 0.8 * gauss(r); stretch[i] = a * 10 + Math.floor(i / 30); sample[i] = Math.floor(i / 3); }
    const o = { metricPcaDims: 8, metricDims: 2, metricReg: 0.1 };
    const probe = Float64Array.from(PROTO[1].subarray(0, D));
    const plain = SC.learnIdentityMetric(X, n, D, stretch, sample, o).project(probe);
    const ones = SC.learnIdentityMetric(X, n, D, stretch, sample, o, new Float64Array(n).fill(1)).project(probe);
    ok(plain.every((v, i) => v === ones[i]), 'weights of 1 are bit-identical to no weights (a run that embeds every sample)');
    // a weight of 2 on a whole sample = that sample twice
    const dupRows = [...Array(n).keys()].concat([30, 31, 32]);
    const Xd = new Float64Array(dupRows.length * D); dupRows.forEach((r2, j) => Xd.set(X.subarray(r2 * D, (r2 + 1) * D), j * D));
    const dup = SC.learnIdentityMetric(Xd, dupRows.length, D, Int32Array.from(dupRows, r2 => stretch[r2]), Int32Array.from(dupRows, (r2, j) => j < n ? sample[r2] : 1000), o).project(probe);
    const w2 = new Float64Array(n).fill(1); w2[30] = w2[31] = w2[32] = 2;
    const wtd = SC.learnIdentityMetric(X, n, D, stretch, sample, o, w2).project(probe);
    const fp = SC.fitPCA(Xd, dupRows.length, D, 4).project(probe), fw = SC.fitPCA(X, n, D, 4, { weights: w2 }).project(probe);
    ok(fp.every((v, i) => Math.abs(Math.abs(v) - Math.abs(fw[i])) < 1e-6), 'fitPCA: a weight of 2 = the row twice');
    ok(Math.abs(Math.abs(dup[0]) - Math.abs(wtd[0])) < 0.05, `learnIdentityMetric: a weight of 2 ≈ the sample twice (${dup[0].toFixed(3)} vs ${wtd[0].toFixed(3)})`);
}

group('Image check — cancellation and failure reasons');
{
    const ctl = new AbortController();
    let calls = 0;
    const slow = async (f, items) => { if (++calls === 10) ctl.abort(); return items.map(() => []); };
    let threw = null;
    try { await SC.checkImageSwitches(buildSession(null).session, { fps: 60, getEmbeddings: slow, signal: ctl.signal }); }
    catch (e) { threw = e; }
    ok(threw && threw.name === 'AbortError' && calls === 10, 'abort signal stops it mid-embedding (AbortError after the 10th frame)');
    const r1 = await SC.checkImageSwitches(buildSession(null).session, { fps: 60 });
    ok(!r1.ok && /embedder/.test(r1.reason), 'no embedder → refused (' + r1.reason + ')');
    const r2 = await SC.checkImageSwitches(buildSession(null).session, { fps: 60, getEmbeddings: async (f, it) => it.map(() => []) });
    ok(!r2.ok && /No crops/.test(r2.reason), 'nothing embeddable → refused (' + r2.reason + ')');
}

group('fitPCA — recovers the dominant direction');
{
    const n = 500, D = 10, X = new Float64Array(n * D), r = rng(5), dir = [3, 1, 0, 0, 0, 0, 0, 0, 0, 2];
    for (let i = 0; i < n; i++) { const a = 4 * gauss(r); for (let d = 0; d < D; d++) X[i * D + d] = a * dir[d] + 0.3 * gauss(r); }
    const pca = SC.fitPCA(X, n, D, 2);
    const v = pca.project(Float64Array.from(dir)), u = pca.project(new Float64Array(D));
    const along = Math.abs(v[0] - u[0]), across = Math.abs(v[1] - u[1]);
    ok(along > 3 && across < 0.3 * along, `first component follows the planted direction (|pc1| ${along.toFixed(2)}, |pc2| ${across.toFixed(2)})`);
}

group('fitPCA keeping every direction = centring only; the identity metric does not care about a rotation');
{
    // The size check asks for metricPcaDims (64) of at most 16 bone lengths: every
    // direction is kept, so the PCA basis could only rotate the centred rows. It
    // now just centres them. That is safe only because learnIdentityMetric's
    // answers (cosines between projected rows) are the same for rotated rows.
    const r = rng(9), n = 240, D = 6, X = new Float64Array(n * D), stretch = new Int32Array(n), sample = new Int32Array(n);
    const proto = [0, 1, 2].map(() => Float64Array.from({ length: D }, () => 2 * gauss(r)));
    for (let i = 0; i < n; i++) {
        const a = i % 3;
        for (let d = 0; d < D; d++) X[i * D + d] = proto[a][d] + 0.7 * gauss(r);
        stretch[i] = a * 10 + Math.floor(i / 40); sample[i] = Math.floor(i / 3);
    }
    const w = Float64Array.from({ length: n }, (_, i) => 1 + (i % 4));
    const pca = SC.fitPCA(X, n, D, 64, { weights: w });
    const mean = new Float64Array(D); let W = 0;
    for (let i = 0; i < n; i++) { W += w[i]; for (let d = 0; d < D; d++) mean[d] += w[i] * X[i * D + d]; }
    for (let d = 0; d < D; d++) mean[d] /= W;
    const probe = Float64Array.from({ length: D }, () => gauss(r));
    const p = pca.project(probe);
    ok(pca.dims === D && p.every((v, d) => v === probe[d] - mean[d]), 'k ≥ D: project = the row minus the (weighted) mean, every dimension kept');
    const into = pca.projectInto(probe, new Float64Array(D + 3), 3);
    ok(p.every((v, d) => v === into[3 + d]), 'projectInto writes the same values at the offset');
    // A random rotation R: rows x -> R x
    const R = new Float64Array(D * D);
    for (let c = 0; c < D; c++) {
        const v = Float64Array.from({ length: D }, () => gauss(r));
        for (let c2 = 0; c2 < c; c2++) { let dot = 0; for (let d = 0; d < D; d++) dot += v[d] * R[d * D + c2]; for (let d = 0; d < D; d++) v[d] -= dot * R[d * D + c2]; }
        let nn = 0; for (let d = 0; d < D; d++) nn += v[d] * v[d]; nn = Math.sqrt(nn);
        for (let d = 0; d < D; d++) R[d * D + c] = v[d] / nn;
    }
    const rot = (x) => { const y = new Float64Array(D); for (let i = 0; i < D; i++) { let s = 0; for (let j = 0; j < D; j++) s += R[i * D + j] * x[j]; y[i] = s; } return y; };
    const XR = new Float64Array(n * D);
    for (let i = 0; i < n; i++) XR.set(rot(X.subarray(i * D, (i + 1) * D)), i * D);
    const o = { metricPcaDims: 64, metricDims: 3, metricReg: 0.1 };
    const m = SC.learnIdentityMetric(X, n, D, stretch, sample, o, w), mR = SC.learnIdentityMetric(XR, n, D, stretch, sample, o, w);
    const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };   // unit vectors
    let worst = 0;
    for (let t = 0; t < 20; t++) {
        const a = X.subarray((t * 11) * D, (t * 11 + 1) * D), b = X.subarray((t * 7 + 3) * D, (t * 7 + 4) * D);
        const d = Math.abs(cos(m.project(a), m.project(b)) - cos(mR.project(rot(a)), mR.project(rot(b))));
        if (!(d <= worst)) worst = d;
    }
    ok(worst < 1e-9, `rotated rows give the same cosines between projected rows (worst difference ${worst.toExponential(1)})`);
}

group('Crop geometry (ui/image-embedder.js)');
{
    globalThis.window = globalThis;           // image-embedder imports app-state, which is DOM-free at import
    const E = await import(pathToFileURL(path.join(ROOT, 'ui', 'image-embedder.js')).href).catch(e => ({ __err: e }));
    if (E.__err) ok(false, 'image-embedder imports headlessly: ' + E.__err.message);
    else {
        const hull = E.convexHull([[0, 0], [2, 0], [2, 2], [0, 2], [1, 1], [1, 0.5]]);
        eq(hull.length, 4, 'convex hull of a square with interior points has 4 corners');
        const pts = NODES.map(n => { const [x, y] = TEMPLATE[n]; return [400 + x, 300 - y]; });   // nose to the right in image coords
        const sk = { nose: 0, tti: 3, body: NODES.map((n, i) => i).filter(i => !/^Tail/.test(NODES[i])) };
        const g = E.cropGeometry({ getPoint: i => pts[i] }, sk);
        ok(g && Math.abs(g.L - 85) < 1e-9 && Math.abs(g.angle) < 1e-9 && Math.abs(g.scale - E.CROP / (1.3 * 85)) < 1e-9,
            `geometry: body length 85, nose angle 0, scale CROP/(1.3 L) (${g && g.L}, ${g && g.angle}, ${g && g.scale.toFixed(4)})`);
        ok(E.cropGeometry({ getPoint: i => i === 0 ? null : pts[i] }, sk) === null, 'no nose → no crop');
        const S = E.CROP, I = E.INPUT;
        ok(S === 160 && I === 192, `crop 160 px, model input 192 px — the calibrated sizes (${S}, ${I})`);
        const crop = new Uint8Array(S * S).fill(255), data = new Float32Array(3 * I * I);
        E.writeInputTensor(crop, data, 0);
        ok(Math.abs(data[0] - (1 - 0.485) / 0.229) < 1e-5 && Math.abs(data[2 * I * I] - (1 - 0.406) / 0.225) < 1e-5,
            `input tensor: ${I}x${I}, ImageNet-normalised per channel`);
        {   // the precomputed resize table must reproduce the per-pixel formula exactly
            let st = 7; const rc = new Uint8Array(S * S).map(() => (st = (st * 1103515245 + 12345) >>> 0) >>> 24);
            const got = new Float32Array(3 * I * I); E.writeInputTensor(rc, got, 0);
            const M = [0.485, 0.456, 0.406], SD = [0.229, 0.224, 0.225], ref = new Float32Array(got.length);
            for (let y = 0; y < I; y++) {
                const sy = Math.min(Math.max((y + 0.5) * S / I - 0.5, 0), S - 1), y0 = Math.floor(sy), y1 = Math.min(y0 + 1, S - 1), fy = sy - y0;
                for (let x = 0; x < I; x++) {
                    const sx = Math.min(Math.max((x + 0.5) * S / I - 0.5, 0), S - 1), x0 = Math.floor(sx), x1 = Math.min(x0 + 1, S - 1), fx = sx - x0;
                    const v = ((rc[y0 * S + x0] * (1 - fx) + rc[y0 * S + x1] * fx) * (1 - fy) + (rc[y1 * S + x0] * (1 - fx) + rc[y1 * S + x1] * fx) * fy) / 255;
                    for (let c = 0; c < 3; c++) ref[c * I * I + y * I + x] = (v - M[c]) / SD[c];
                }
            }
            ok(got.every((v, i) => Object.is(v, ref[i])), 'input tensor: table-driven resize is bit-identical to the per-pixel formula');
        }
        const geos = [{ L: 40 }, null, { L: 90 }, { L: 60 }, { L: 90 }];
        const sv = (k) => Array.from(E.selectViews(geos, k)).sort((a, b) => a - b).join(',');
        eq(sv(0), '0,2,3,4', 'views per animal 0 → every croppable view');
        eq(sv(2), '2,4', 'views per animal 2 → the two largest (ties kept by view order)');
        eq(sv(3), '2,3,4', 'views per animal 3 → skips the uncroppable view and the smallest');
        eq(sv(9), '0,2,3,4', 'more than available → all croppable views');
        const agree = Array.from({ length: 50 }, (_, i) => 0.999 + i * 1e-5);
        const cb = (nnMs, cos) => E.chooseBackend({ gpuMs: 1000, nnMs, crops: 160, cos });
        eq(cb(400, agree).backend, 'webnn', 'WebNN 2.5x faster and consistent → WebNN');
        eq(cb(10000, agree).backend, 'webgpu', 'WebNN 10x slower (macOS) → WebGPU');
        ok(/not faster/.test(cb(950, agree).note), 'WebNN barely faster (<10%) → WebGPU, says why');
        const off = agree.slice(); off[0] = 0.9;
        ok(cb(400, off).backend === 'webgpu' && /differ/.test(cb(400, off).note), 'one crop far off (cosine 0.9) → WebGPU, says the embeddings differ');
        eq(E.chooseBackend({ gpuMs: 0, nnMs: 0, crops: 0, cos: [] }).backend, 'webgpu', 'no timed frames → WebGPU');
    }
}

group('Checklist save / reopen (ui/id-switch-review.js)');
{
    const R = await import(pathToFileURL(path.join(ROOT, 'ui', 'id-switch-review.js')).href);
    ok(R.serializeIdSwitchReview({}) === null && R.serializeIdSwitchReview({ _idSwitch: { results: { size: { ok: false } } } }) === null,
        'no check results → nothing to write (an untouched project keeps its bytes)');
    const pt = (frame, a, b, score, extra) => Object.assign({ frame, nameA: a, nameB: b, score }, extra || {});
    const results = {
        size: { ok: true, encounters: [1, 2, 3], sampleHz: 15, step: 4, fps: 60, fpsFromVideo: false,
                flags: [pt(100, 'id_0', 'id_1', -88.06, { startFrame: 64 }), pt(400, 'id_0', 'id_2', -5, { followOf: 100 }), pt(700, 'id_0', 'id_1', -9, { continues: true })],
                changes: [pt(900, 'id_1', 'id_2', 2.2, { kind: 'end' })] },
        image: { ok: true, encounters: [1, 2], sampleHz: 15, step: 4, fps: 60, fpsFromVideo: false, imageHz: 2, crops: 50, cameras: ['c0'],
                 flags: [pt(130, 'id_1', 'id_0', -30)], changes: [] },
    };
    R.linkIdSwitchResults(results);
    ok(results.size.flags[0].agree === results.image.flags[0], 'same pair (either order) within 1 s → linked as "Both"');
    const sess = { _idSwitch: { results, reviewed: new Set(['size:100:id_0:id_1', 'image:130:id_1:id_0']) } };
    const payload = JSON.parse(JSON.stringify(R.serializeIdSwitchReview(sess)));   // as it comes back from the file
    const back = R.ingestIdSwitchReview({}, payload);
    const st = back._idSwitch;
    ok(st && JSON.stringify(R.serializeIdSwitchReview(back)) === JSON.stringify(payload), 'reopen → re-save is lossless');
    ok(st && R.idSwitchOnsets(st.results.size) === R.idSwitchOnsets(results.size) && R.idSwitchEncounterCount(st.results.size) === 3,
        'restored counts match (possible switches, encounters checked)');
    ok(st && st.results.size.flags.some(m => m.kind === 'end') && st.results.size.flags.some(m => m.followOf === 100) && st.results.size.flags.some(m => m.continues),
        "'end' point, follow-on and repeat survive");
    ok(st && st.results.size.flags[0].agree && st.results.size.flags[0].agree.cue === 'image' && st.reviewed.has('size:100:id_0:id_1'),
        'the "Both" link is rebuilt and the ticks come back');
    ok(st && st.results.size.flags[0].startFrame === 64 && st.results.size.flags[1].startFrame === undefined,
        "an encounter's start frame survives (and stays absent where it was unknown)");
    const old = JSON.parse(JSON.stringify(payload)); old.checks.size.points.forEach(p => p.length = 7);   // saved before startFrame existed
    const st0 = R.ingestIdSwitchReview({}, old)._idSwitch;
    ok(st0 && st0.results.size.flags.length === 4 && st0.results.size.flags.every(m => m.startFrame === undefined), 'a file saved before start frames existed still opens');
    const M = await import(pathToFileURL(path.join(ROOT, 'ui', 'id-switch-modal.js')).href).catch(e => ({ __err: e }));
    if (M.__err) ok(true, 'id-switch-modal needs the browser to import (lead-in checked in the e2e test)');
    else ok(M.idSwitchLeadInFrame({ frame: 100, startFrame: 64 }, 30) === 34 && M.idSwitchLeadInFrame({ frame: 100 }, 60) === 40 &&
            M.idSwitchLeadInFrame({ frame: 10, startFrame: 5 }, 60) === 0, 'lead-in: 1 s before the start (or the end), never below 0');
    let threw = false, n = 0;
    for (const junk of [null, 7, 'x', {}, { v: 2, checks: {} }, { v: 1, checks: null }, { v: 1, checks: { size: { points: 'no' } } },
                        { v: 1, checks: { size: { points: [[1, 2, 3], null, ['a', 'b', 'c', 'd']] } } }]) {
        try { const s2 = R.ingestIdSwitchReview({}, junk); if (!s2._idSwitch || !R.idSwitchMarkers(s2._idSwitch.results.size || { flags: [] }).length) n++; }
        catch (e) { threw = true; }
    }
    ok(!threw && n === 8, `malformed payloads are ignored without throwing (${n}/8)`);
    // a single-camera candidate moment's cues ride along as a 10th column, written only for such a point
    const withLook = { size: { ok: true, encounters: [1], sampleHz: 15, step: 2, fps: 30, fpsFromVideo: true,
        flags: [pt(300, 'id_0', 'id_1', -400, { kind: 'onset', look: ['tracklet', 'ambiguity'] }), pt(600, 'id_0', 'id_2', -80)], changes: [] } };
    R.linkIdSwitchResults(withLook);
    const pl = JSON.parse(JSON.stringify(R.serializeIdSwitchReview({ _idSwitch: { results: withLook, reviewed: new Set() } })));
    ok(pl.checks.size.points[0].length === 10 && pl.checks.size.points[1].length === 9, 'a moment point has a 10th column; an encounter point keeps 9');
    const lk = R.ingestIdSwitchReview({}, pl)._idSwitch.results.size.flags;
    eq(JSON.stringify(lk.map(m => m.look || null)), '[["tracklet","ambiguity"],null]', 'the cues come back on the moment point only');
}

group('Failure reasons');
{
    const empty = new PD.Session([], new PD.Skeleton('m', NODES, []), [], 'e');
    const r1 = await SC.checkSizeSwitches(empty, { fps: 60 });
    ok(!r1.ok && /identit/i.test(r1.reason), 'no identities → asks for Track All (' + r1.reason + ')');
    const bare = new PD.Session([], new PD.Skeleton('m', ['a', 'b', 'c'], []), [], 'b');
    bare.addIdentity('x'); bare.addIdentity('y');
    const r2 = await SC.checkSizeSwitches(bare, { fps: 60 });
    ok(!r2.ok && /size nodes/.test(r2.reason), 'foreign skeleton → explains which nodes are needed');
    const r3 = await SC.checkSizeSwitches(buildSession(null).session, {});
    ok(!r3.ok && /frame rate/i.test(r3.reason), 'no frame rate → refuses rather than guessing (' + r3.reason + ')');
    // A short stretch of tracking (here: the first ~40 s) is too little to learn the animals from.
    const short = buildSession(null).session;
    for (const f of Array.from(short.instanceGroups.keys())) if (f >= 40 * 60) short.instanceGroups.delete(f);
    const r4 = await SC.checkSizeSwitches(short, { fps: 60 });
    ok(!r4.ok && /at least 60 s/.test(r4.reason) && /has 40 s/.test(r4.reason), 'under 60 s of tracking → refused, saying how much there is (' + r4.reason + ')');
}

group('Node names are matched regardless of case (SLEAP skeletons name nodes freely)');
{
    eq(SC.findNode(['nose', 'tti', 'Nose'], 'Nose'), 2, 'an exact match wins');
    eq(SC.findNode(['ear_left', 'nose', 'TTI'], 'Nose'), 1, 'otherwise the first case-insensitive one');
    eq(SC.findNode(['NOSE'], 'nose'), 0, 'either way round');
    eq(SC.findNode(['snout', 'tail_base'], 'Nose'), -1, 'a different name is not matched (-1)');
    ok(['Tail_0', 'TailTip', 'tail_tip', 't0', 'T1', 't2', 't12'].every(SC.isTailNode) && !['tti', 'trunk', 'TTI', 'head', 't', 'tx'].some(SC.isTailNode),
        'tail nodes: a name starting with "tail", or t and a number (t0, t1, t2) — not tti, trunk, t or tx');
    // the same session, its skeleton named in lowercase: the size check must score it identically
    const SWAP = 16, a = buildSession(SWAP), b = buildSession(SWAP);
    b.session.skeleton = new PD.Skeleton('m', NODES.map(n => n.toLowerCase()), []);
    const ra = await SC.checkSizeSwitches(a.session, { fps: 60 }), rb = await SC.checkSizeSwitches(b.session, { fps: 60 });
    ok(rb.ok && JSON.stringify(rb.encounters.map(e => [e.frame, e.score])) === JSON.stringify(ra.encounters.map(e => [e.frame, e.score])) && rb.flags.length === ra.flags.length,
        `size check: a lowercase skeleton scores every contact exactly as the standard names do (${rb.encounters.length} contacts, ${rb.flags.length} flag)`);
    ok(rb.bones.includes('nose–tti') && rb.bones.length === ra.bones.length, `…reading the same ${rb.bones.length} bones, named as the skeleton names them (${rb.bones.slice(0, 3).join(', ')}, …)`);
    globalThis.window = globalThis;
    const E = await import(pathToFileURL(path.join(ROOT, 'ui', 'image-embedder.js')).href).catch(err => ({ __err: err }));
    if (E.__err) ok(false, 'image-embedder imports headlessly: ' + E.__err.message);
    else {
        const lower = E.skeletonIndex(['tail_tip', 'ear_left', 'nose', 'tti', 'head']), std = E.skeletonIndex(['TailTip', 'Ear_L', 'Nose', 'TTI', 'Head']);
        eq(JSON.stringify(E.skeletonIndex(['nose', 't0', 'tti', 't1', 't2', 'tail_tip', 'trunk']).body), '[0,2,6]', 'image check: t0 / t1 / t2 are tail, not body');
        ok(lower.nose === 2 && lower.tti === 3 && JSON.stringify(lower.body) === JSON.stringify(std.body),
            `image check: nose / tti found in a lowercase skeleton (${lower.nose}, ${lower.tti}), the same body nodes as the standard names`);
    }
}

group('Progress callback — awaited before the work and at its end');
{
    const { session } = buildSession(null);
    const seen = [];
    await SC.checkSizeSwitches(session, { fps: 60, onProgress: async (d, t) => { seen.push([d, t]); } });
    ok(seen.length === 2 && seen[0].join() === '0,1' && seen[1].join() === '1,1', `progress reported (${JSON.stringify(seen)})`);
}

group('Keyframe sampling plan — samples move to keyframes only when keyframes are dense enough');
{
    // the image check's samples at 60 fps: every 32nd frame (15 Hz grid, every 8th sample)
    const frames = []; for (let f = 0; f < 6000; f += 32) frames.push(f);
    const kf = (gop, n = 6000) => { const k = []; for (let f = 0; f < n; f += gop) k.push(f); return k; };
    // sparse keyframes (the recordings measured: every 250 frames) → nothing moves: today's decoding exactly
    const sparse = SC.planKeyframeSamples(frames, kf(250));
    eq(sparse.snapped, 0, 'keyframe every 250 frames: no sample moves');
    ok(sparse.decode.every((f, i) => f === frames[i]), 'sparse: every sample decodes its own frame');
    eq(SC.planKeyframeSamples(frames, null).snapped, 0, 'unknown keyframes: no sample moves');
    // every 0.5 s at 60 fps → every sample on a keyframe at most 15 frames (0.25 s) away, strictly increasing
    const p = SC.planKeyframeSamples(frames, kf(30));
    eq(p.snapped, frames.length, 'keyframe every 30 frames: every sample moves to a keyframe');
    ok(p.decode.every(f => f % 30 === 0), 'every decoded frame is a keyframe');
    const shift = Math.max(...p.decode.map((f, i) => Math.abs(f - frames[i])));
    ok(shift <= 15, 'largest move ' + shift + ' frames ≤ 15 (0.25 s)');
    eq(p.maxShift, 16, 'max shift = half the sample spacing');
    ok(p.decode.every((f, i) => i === 0 || f > p.decode[i - 1]), 'decoded frames strictly increasing (no keyframe shared)');
    // GOP up to 10% over the sample spacing still qualifies (32 → 35); beyond, nothing moves
    eq(SC.planKeyframeSamples(frames, kf(32)).snapped, frames.length, 'keyframe every 32 frames (= spacing): all move');
    ok(SC.planKeyframeSamples(frames, kf(35)).snapped > 0.9 * frames.length, 'keyframe every 35 frames (≤ 1.1 × spacing): nearly all move');
    eq(SC.planKeyframeSamples(frames, kf(36)).snapped, 0, 'keyframe every 36 frames (> 1.1 × spacing): none move');
    // a recorder set to a keyframe every 0.5 s at frame rates where the check samples a bit more often:
    // 100 fps → samples every 49 frames, keyframes every 50; 50 fps → every 24, keyframes every 25
    for (const [fps, spacing, gop] of [[100, 49, 50], [50, 24, 25]]) {
        const fr = []; for (let f = 0; f < 120 * fps; f += spacing) fr.push(f);
        const k = []; for (let f = 0; f < 120 * fps; f += gop) k.push(f);
        const pl = SC.planKeyframeSamples(fr, k);
        const move = Math.max(...pl.decode.map((f, i) => Math.abs(f - fr[i])));
        ok(pl.snapped >= 0.95 * fr.length && move <= gop / 2 && move / fps <= 0.25 && pl.decode.every((f, i) => i === 0 || f > pl.decode[i - 1]),
            `${fps} fps, keyframe every 0.5 s (${gop} frames vs samples every ${spacing}): ${pl.snapped}/${fr.length} move, largest ${move} frames = ${(move / fps).toFixed(2)} s`);
    }
    // a keyframe without tracking is skipped for the next nearest; none within reach → the sample stays
    const noTrack = new Set([60, 90]);
    const q = SC.planKeyframeSamples([0, 64, 128], kf(30, 200), f => !noTrack.has(f));
    eq(q.decode.join(','), '0,64,120', 'untracked keyframes skipped; a sample with none in reach keeps its frame');
    // two samples closer than a keyframe gap can't share one keyframe
    const r = SC.planKeyframeSamples([0, 32, 40, 64, 96], kf(30, 200));
    eq(r.decode.join(','), '0,30,40,60,90', 'no keyframe used twice: 40 keeps its frame rather than share 30');
    eq(r.snapped, 4, '…and the other four move');
}

group('Image check — the per-camera fit off the page (o.fitViews) gives the same result, bit for bit');
{
    // What pose/image-fit-pool.js does with a worker per camera, without the workers: each view is
    // structured-cloned (as postMessage copies it) and fitted by fitFeatureView with the numbers-only
    // options a worker receives. Weighted (backgroundHz below imageHz: backgroundWeights) and not.
    const offPage = (seen) => async (views, ctx, onFitted) => views.map((v, i) => {
        const m = structuredClone({ view: v, stretchOf: ctx.stretchOf, o: SC.sizeScoreOptions(ctx.o) });
        seen.push({ n: v.rows.length, D: v.D, weighted: !!v.weights });
        const f = SC.fitFeatureView(m.view, ctx.K, ctx.every, ctx.unitRows, m.stretchOf, m.o);
        if (onFitted) onFitted(i + 1, views.length, 0);
        return f;
    });
    const sameScores = (a, b) => a.encounters.length === b.encounters.length &&
        a.encounters.every((e, i) => Object.is(e.score, b.encounters[i].score) && e.flagged === b.encounters[i].flagged && e.frame === b.encounters[i].frame);
    for (const extra of [{}, { backgroundHz: 0.25 }]) {
        const label = extra.backgroundHz ? 'weighted samples' : 'default sampling';
        const { session } = buildSession(16, 60, [1, 1, 1]);
        const inline = await SC.checkImageSwitches(session, Object.assign({ fps: 60, getEmbeddings: syntheticEmbedder() }, extra));
        const seen = [], stages = [];
        const off = await SC.checkImageSwitches(session, Object.assign({ fps: 60, getEmbeddings: syntheticEmbedder(), fitViews: offPage(seen),
            onProgress: async (stage, d, t) => { if (stage === 'fit') stages.push(d + '/' + t); } }, extra));
        const none = await SC.checkImageSwitches(session, Object.assign({ fps: 60, getEmbeddings: syntheticEmbedder(), fitViews: async () => null }, extra));
        ok(inline.ok && off.ok && none.ok && inline.flags.length > 0, `${label}: all three ran, the swap is flagged (${inline.flags.length} flags)`);
        ok(seen.length === 4 && seen.every(v => v.D === 64 && v.n > 100), `${label}: fitViews got the 4 cameras' features (${seen.map(v => v.n).join(', ')} rows of ${seen[0] && seen[0].D})`);
        if (extra.backgroundHz) ok(seen.every(v => v.weighted), `${label}: …with their sample weights`);
        ok(sameScores(inline, off), `${label}: every contact's score off the page is bit-identical to the fit here (${inline.encounters.length} contacts)`);
        ok(sameScores(inline, none), `${label}: fitViews answering null fits here, the same`);
        ok(stages[0] === '0/4' && stages[stages.length - 1] === '4/4', `${label}: fit progress before and after (${stages.join(' ')})`);
    }
}

console.log(`\n${failed === 0 ? '✓ PASS' : '✗ FAIL'} — ${passed} passed, ${failed} failed`);
if (failed > 0) { console.error('\nFailures:\n - ' + failures.join('\n - ')); process.exit(1); }
