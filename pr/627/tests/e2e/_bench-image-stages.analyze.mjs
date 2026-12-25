// Stage breakdown of one instrumented image-check run (raw JSON from _bench-image-stages.page.js __runCheck).
// node tests/e2e/_bench-image-stages.analyze.mjs <run.json>...   prints the breakdown; also used by _bench-image-stages.mjs.
import fs from 'node:fs';

const sum = (a) => a.reduce((s, x) => s + x, 0);
const pct = (x, d) => (d > 0 ? (100 * x) / d : 0);
const median = (a) => { if (!a.length) return NaN; const b = a.slice().sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const q = (a, p) => { if (!a.length) return NaN; const b = a.slice().sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(p * b.length))]; };

// value of a cumulative clock (poll column `col`) at time t, linear between samples
function clockAt(poll, col, t) {
    if (!poll.length) return 0;
    if (t <= poll[0][0]) return poll[0][col];
    for (let i = 1; i < poll.length; i++) {
        if (poll[i][0] >= t) {
            const [a, b] = [poll[i - 1], poll[i]];
            return a[col] + ((b[col] - a[col]) * (t - a[0])) / Math.max(1e-9, b[0] - a[0]);
        }
    }
    return poll[poll.length - 1][col];
}

export function analyzeRun(r) {
    const A = { mode: r.mode, cold: r.cold, stub: r.stub, visibility: r.visibility, hidden: r.hiddenAt.length };
    A.totalS = (r.tEnd - r.tStart) / 1000;
    const kf = r.calls.find((c) => c.k === 'keyframes'), cr = r.calls.find((c) => c.k === 'croppable');
    const preps = r.calls.filter((c) => c.k === 'prepareFrames');
    const st = {};
    st.uiBefore = r.createStart - r.tStart;
    st.modelLoad = r.createEnd - r.createStart;
    st.grid = kf ? kf.t0 - r.createEnd : NaN;            // buildGrid (+ the check's setup)
    st.keyframeIndex = kf ? kf.t1 - kf.t0 : 0;
    st.croppable = cr ? cr.t1 - cr.t0 : 0;
    st.planSamples = preps.length ? preps[0].t0 - (cr ? cr.t1 : kf.t1) : NaN;   // planImageSamples (contactReads) round 1
    st.prepare = sum(preps.map((p) => p.t1 - p.t0));
    // embedding: from the first prepare's end to releaseFrames, less later prepares and the re-plans between rounds
    const E0 = preps.length ? preps[0].t1 : r.createEnd, E1 = r.release || r.checkEnd;
    let replan = 0;
    for (let i = 1; i < preps.length; i++) {
        const lastBefore = Math.max(...r.ge.filter((g) => g.t0 < preps[i].t0).map((g) => g.t1));
        replan += preps[i].t0 - lastBefore;
    }
    st.replan = replan;
    st.embed = E1 - E0 - (st.prepare - (preps.length ? preps[0].t1 - preps[0].t0 : 0)) - replan;
    st.fit = r.checkEnd - r.release;                    // backgroundWeights + learnIdentityMetric + contactChangeScores
    st.uiAfter = r.tEnd - r.checkEnd;                    // results: seekbar marks, tab, status
    A.stagesMs = st;
    A.rounds = r.roundsN;
    const E = E1 - E0;
    A.embedWindowS = E / 1000;
    // ---- model
    const s = r.stats || {};
    const busy = clockAt(r.poll, 1, E1) - clockAt(r.poll, 1, E0);
    const cpu = clockAt(r.poll, 2, E1) - clockAt(r.poll, 2, E0);
    A.model = { crops: s.crops, cachedCrops: s.cachedCrops, cachedFrames: s.cachedFrames, frames: s.frames, batches: s.batches,
        avgBatch: s.avgBatch, maxBatch: s.maxBatch, busyPct: pct(busy, E), msPerCrop: s.modelMsPerCrop, cropsPerS: s.crops / (E / 1000),
        submitMs: s.submitMs, gpuWaitMs: s.gpuWaitMs, backend: s.backend, dtype: s.dtype, workers: s.workers, skipped: s.skippedFrames,
        keyframes: s.keyframes };
    A.cpuThreadsBusyAvg = cpu / E;                        // crop workers + inline crops + CPU model workers, summed
    // ---- decode
    const decs = r.decs || [];
    const outsIn = (d) => d.outT.filter((t) => t >= E0 && t <= E1).length;
    const totOut = sum(decs.map(outsIn));
    const hist = [0, 0, 0, 0, 0, 0, 0];
    decs.forEach((d) => d.hist.forEach((v, i) => { hist[i] += v; }));
    const hs = sum(hist);
    A.decode = { decoders: decs.length, framesOut: totOut, framesPerS: totOut / (E / 1000),
        perDecoder: decs.map((d) => outsIn(d)).sort((a, b) => b - a),
        pendingHistPct: hist.map((v) => +pct(v, hs).toFixed(1)),   // time at pending 0,1,2-3,4-7,8-15,16-31,32+ (all decoders, lifetimes)
        idlePct: pct(hist[0], hs) };
    // decoded frames per 1 s bin over the embed window: is decode steady or bursty?
    const bins = new Array(Math.ceil(E / 1000)).fill(0);
    decs.forEach((d) => d.outT.forEach((t) => { if (t >= E0 && t < E1) bins[Math.floor((t - E0) / 1000)]++; }));
    A.decode.perSecond = { p10: q(bins, 0.1), median: median(bins), p90: q(bins, 0.9), max: bins.reduce((m, g) => (g > m ? g : m), 0) };
    // ---- crop jobs
    const ev = r.cropEv || [], jobs = new Map(), grantsBy = new Map(), wantQ = new Map();
    ev.forEach((e) => {
        if (e.dir === 'out' && e.grant) { (grantsBy.get(e.w) || grantsBy.set(e.w, []).get(e.w)).push(e.t); return; }
        if (e.dir === 'out') { jobs.set(e.id, { post: e.t, w: e.w, n: e.n, fr: e.fr }); return; }
        if (e.want) { const j = jobs.get(e.want); if (j) j.want = e.t; (wantQ.get(e.w) || wantQ.set(e.w, []).get(e.w)).push(e.want); return; }
        if (e.release) { const j = jobs.get(e.release); if (j) j.rel = e.t; return; }
        const j = jobs.get(e.id); if (j) j.res = e.t;
    });
    // grants: the k-th grant to worker w answers its k-th want
    grantsBy.forEach((ts, w) => { const ws = wantQ.get(w) || []; ts.forEach((t, k) => { const j = jobs.get(ws[k]); if (j) j.grant = t; }); });
    const J = [...jobs.values()].filter((j) => j.res != null && j.grant != null && j.rel != null);
    const cut = J.map((j) => j.rel - j.grant), tokWait = J.map((j) => j.grant - j.want), tens = J.map((j) => j.res - j.rel),
          inbox = J.map((j) => j.want - j.post), whole = J.map((j) => j.res - j.post);
    A.crop = { jobs: J.length, crops: sum(J.map((j) => j.n)), workers: new Set(J.map((j) => j.w)).size,
        cutMsMedian: median(cut), cutMsP90: q(cut, 0.9), tokenWaitMsMedian: median(tokWait), tokenWaitMsP90: q(tokWait, 0.9),
        tensorMsMedian: median(tens), inboxMsMedian: median(inbox), jobMsMedian: median(whole), jobMsP90: q(whole, 0.9),
        tokenHeldPct: pct(sum(cut), E), tensorBusyPct: pct(sum(tens), E) };
    // ---- per frame: decoded (first job posted), cropped (last result), done
    const ge = r.ge.filter((g) => g.t1 != null);
    const jobsSorted = [...jobs.values()].sort((a, b) => a.post - b.post);
    const byIdx = new Map(ge.map((g) => [g.idx, { g, jobs: [] }]));
    jobsSorted.forEach((j) => {
        let best = null, bd = Infinity;
        for (const g of ge) { if (g.t0 <= j.post && j.post <= g.t1) { const d = j.fr == null ? 0 : Math.abs(g.f - j.fr); if (d < bd) { bd = d; best = g; } } }
        if (best) byIdx.get(best.idx).jobs.push(j);
    });
    const fr = ge.map((g) => {
        const js = byIdx.get(g.idx).jobs;
        const post = js.length ? Math.min(...js.map((j) => j.post)) : g.t1, cropped = js.length ? Math.max(...js.map((j) => j.res ?? g.t1)) : g.t1;
        return { idx: g.idx, t0: g.t0, t1: g.t1, post, cropped, cached: g.cached, c: g.c };
    }).sort((a, b) => a.idx - b.idx);
    const lat = { decode: fr.filter((f) => !f.cached).map((f) => f.post - f.t0), crop: fr.filter((f) => !f.cached).map((f) => f.cropped - f.post),
                  model: fr.filter((f) => !f.cached).map((f) => f.t1 - f.cropped) };
    A.perFrameMsMedian = { decodeWait: median(lat.decode), crop: median(lat.crop), modelQueueAndRun: median(lat.model) };
    // ---- head of line: what the oldest frame the check is waiting for is doing, every 2 ms of the embed window;
    // and while the model is idle, what that head is waiting for
    const hol = { decode: 0, crop: 0, model: 0, loop: 0 }, idleBy = { decode: 0, crop: 0, model: 0, loop: 0 };
    const inflightWhenIdle = new Array(10).fill(0);
    let h = 0, pi = 1;
    const DT = 2;
    for (let t = E0; t < E1; t += DT) {
        // later prepare/replan windows are not embedding
        if (preps.slice(1).some((p) => t >= p.t0 - 1 && t <= p.t1)) continue;
        while (h < fr.length && fr[h].t1 <= t) h++;
        let state;
        if (h >= fr.length || fr[h].t0 > t) state = 'loop';
        else state = t < fr[h].post ? 'decode' : t < fr[h].cropped ? 'crop' : 'model';
        hol[state] += DT;
        while (pi < r.poll.length - 1 && r.poll[pi][0] < t) pi++;
        const a = r.poll[pi - 1], b = r.poll[pi];
        const frac = a && b && b[0] > a[0] ? Math.min(1, Math.max(0, (b[1] - a[1]) / (b[0] - a[0]))) : 0;
        idleBy[state] += (1 - frac) * DT;
        if (a) inflightWhenIdle[Math.min(9, a[3])] += (1 - frac) * DT;
    }
    const holT = sum(Object.values(hol));
    A.headOfLinePct = Object.fromEntries(Object.entries(hol).map(([k, v]) => [k, +pct(v, holT).toFixed(1)]));
    A.modelIdleByHeadPct = Object.fromEntries(Object.entries(idleBy).map(([k, v]) => [k, +pct(v, holT).toFixed(1)]));   // % of embed time
    A.inflightWhenModelIdleMs = inflightWhenIdle.map((v) => Math.round(v));
    // ---- main thread
    const loafIn = (r.loaf || []).filter((l) => l.s >= r.tStart && l.s <= r.tEnd);
    const fnDur = new Map();
    loafIn.forEach((l) => l.sc.forEach((s) => { const k = (s.f || '?') + ' @' + s.u; fnDur.set(k, (fnDur.get(k) || 0) + s.d); }));
    A.mainThread = { longFrames: loafIn.length, longFrameMs: Math.round(sum(loafIn.map((l) => l.d))), blockingMs: Math.round(sum(loafIn.map((l) => l.b || 0))),
        topScripts: [...fnDur.entries()].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, v]) => [k, v]),
        rafPerS: r.raf.n / A.totalS, rafGapsOver50: r.raf.gaps.filter((g) => g > 50).length, rafGapMax: r.raf.gaps.reduce((m, g) => (g > m ? g : m), 0) };
    A.result = r.res;
    return A;
}

const fmtS = (ms) => (ms / 1000).toFixed(2);
export function describe(A) {
    const s = A.stagesMs, L = [];
    L.push(`${A.mode}${A.stub ? ' (no model)' : ''}${A.cold ? ' cold' : ' warm'}: total ${A.totalS.toFixed(1)} s, rounds ${A.rounds.join('+')}, vis ${A.visibility}${A.hidden ? ' HIDDEN x' + A.hidden : ''}`);
    L.push(`  stages s: uiBefore ${fmtS(s.uiBefore)} | model load ${fmtS(s.modelLoad)} | grid ${fmtS(s.grid)} | keyframe idx ${fmtS(s.keyframeIndex)} | croppable ${fmtS(s.croppable)} | plan ${fmtS(s.planSamples)} | prepare ${fmtS(s.prepare)} | embed ${fmtS(s.embed)} | replan ${fmtS(s.replan)} | fit ${fmtS(s.fit)} | uiAfter ${fmtS(s.uiAfter)}`);
    const m = A.model;
    L.push(`  model: ${m.backend}/${m.dtype}${m.workers ? ' x' + m.workers : ''} crops ${m.crops} (+${m.cachedCrops} cached, ${m.cachedFrames} frames from cache), ${m.cropsPerS.toFixed(0)} crops/s, busy ${m.busyPct.toFixed(0)}%, ${m.msPerCrop.toFixed(2)} ms/crop, batches ${m.batches} avg ${(+m.avgBatch).toFixed(1)} max ${m.maxBatch}, skipped ${m.skipped}`);
    const d = A.decode;
    L.push(`  decode: ${d.framesOut} frames by ${d.decoders} decoders, ${d.framesPerS.toFixed(0)}/s (per s p10 ${d.perSecond.p10} med ${d.perSecond.median} p90 ${d.perSecond.p90} max ${d.perSecond.max}); pending0 ${d.idlePct.toFixed(0)}% hist ${d.pendingHistPct.join('/')}`);
    const c = A.crop;
    L.push(`  crop: ${c.jobs} jobs ${c.crops} crops on ${c.workers} workers; cut ${c.cutMsMedian.toFixed(1)} ms (p90 ${c.cutMsP90.toFixed(1)}), token wait ${c.tokenWaitMsMedian.toFixed(1)} (p90 ${c.tokenWaitMsP90.toFixed(1)}), tensor ${c.tensorMsMedian.toFixed(1)}, job ${c.jobMsMedian.toFixed(1)} (p90 ${c.jobMsP90.toFixed(1)}); token held ${c.tokenHeldPct.toFixed(0)}% of embed; CPU threads busy avg ${A.cpuThreadsBusyAvg.toFixed(2)}`);
    L.push(`  per frame (median ms): wait for decode ${A.perFrameMsMedian.decodeWait.toFixed(0)}, crop ${A.perFrameMsMedian.crop.toFixed(0)}, model queue+run ${A.perFrameMsMedian.modelQueueAndRun.toFixed(0)}`);
    L.push(`  head of line % of embed: ${JSON.stringify(A.headOfLinePct)}; model idle while head in: ${JSON.stringify(A.modelIdleByHeadPct)}`);
    L.push(`  main: ${A.mainThread.longFrames} long frames ${A.mainThread.longFrameMs} ms (blocking ${A.mainThread.blockingMs}); rAF ${A.mainThread.rafPerS.toFixed(0)}/s, gaps>50ms ${A.mainThread.rafGapsOver50}, max ${A.mainThread.rafGapMax.toFixed(0)} ms`);
    L.push(`  top long-frame scripts: ${A.mainThread.topScripts.map(([k, v]) => k + ' ' + v).join('; ')}`);
    if (A.result) L.push(`  result: ${A.result.crops} crops, ${A.result.encounters} contacts, ${A.result.flags} flags, samples ${JSON.stringify(A.result.samples)}`);
    return L.join('\n');
}

if (process.argv[1] && process.argv[1].endsWith('analyze.mjs')) {
    for (const f of process.argv.slice(2)) console.log(describe(analyzeRun(JSON.parse(fs.readFileSync(f, 'utf8')))) + '\n');
}
