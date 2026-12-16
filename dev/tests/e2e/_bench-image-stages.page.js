// Page-side runners for _bench-image-stages.mjs (evaluated in the app page after it boots).
//   __runCheck({mode: 'modal'|'direct', cold, stub})  one image check, instrumented
//   __modelCeiling({sizes, reps})                     the model alone (WebGPU), batches back to back
//   __decodeReplay(plan)                              decode alone: the last run's frames, per camera
(function () {
    const now = () => performance.now();
    const I = window.__ins;

    // Wrap the real embedder: time every provider call, poll GPU/CPU busy clocks.
    function wrapEmbedder(emb, R) {
        const w = Object.assign({}, emb);
        ['keyframes', 'croppable', 'prepareFrames'].forEach((k) => {
            const f = emb[k]; if (typeof f !== 'function') return;
            w[k] = async function (...a) {
                const e = { k, t0: now(), n: Array.isArray(a[0]) ? a[0].length : null };
                if (k === 'prepareFrames') R.rounds.push({ frames: a[0], items: a[1] ? a[1].map((l) => l.map((it) => ({ k: it.k, group: it.group }))) : null, grid: a[2] });
                R.calls.push(e);
                try { return await f.apply(emb, a); } finally { e.t1 = now(); }
            };
        });
        w.getEmbeddings = async function (frame, items) {
            const e = { f: frame, t0: now(), n: items.length, idx: R.ge.length };
            R.ge.push(e); R.inflight++;
            try {
                const r = await emb.getEmbeddings(frame, items);
                e.c = r.reduce((s, l) => s + l.length, 0);
                e.cached = r.every((l) => l.every((x) => x.cached));
                return r;
            } finally { e.t1 = now(); R.inflight--; }
        };
        w.releaseFrames = function () { if (!R.release) R.release = now(); return emb.releaseFrames(); };
        w.backend = function () { if (!R.checkEnd) R.checkEnd = now(); return emb.backend(); };
        w.stats = function () { const s = emb.stats(); R.stats = s; return s; };
        const iv = setInterval(() => R.poll.push([now(), emb.busyMs(), emb.cpuBusyMs ? emb.cpuBusyMs() : 0, R.inflight]), 20);
        R.stopPoll = () => clearInterval(iv);
        return w;
    }

    // a stand-in model: a vector from the crop's own pixels (so the fit still has signal), ~free
    const stubModel = async function (data, n) {
        const SZ = data.length / n, out = [];
        for (let i = 0; i < n; i++) {
            const v = new Float32Array(384);
            for (let j = 0; j < 384; j++) v[j] = data[i * SZ + ((j * 7919) % SZ)];
            out.push(v);
        }
        return out;
    };

    window.__runCheck = async function (opts) {
        opts = opts || {};
        const AS = await import('./ui/app-state.js'), E = await import('./ui/image-embedder.js');
        const M = await import('./ui/id-switch-modal.js'), ST = await import('./ui/settings.js'), SC = await import('./pose/id-switch-check.js');
        const R = { mode: opts.mode || 'modal', cold: !!opts.cold, stub: !!opts.stub, calls: [], ge: [], rounds: [], poll: [], inflight: 0,
                    hiddenAt: [], visibility: document.visibilityState };
        if (opts.cold) E.clearEmbeddingCache();
        if (window.gc) window.gc();
        await new Promise((r) => setTimeout(r, 300));
        const onVis = () => R.hiddenAt.push([now(), document.visibilityState]);
        document.addEventListener('visibilitychange', onVis);
        const raf = []; let rafOn = true;
        const loop = (ts) => { raf.push(ts); if (rafOn) requestAnimationFrame(loop); };
        requestAnimationFrame(loop);
        I.reset(); I.recording = true;
        R.tStart = now();
        const factory = async (s, o) => {
            R.createStart = now();
            const o2 = Object.assign({}, o, opts.stub ? { model: stubModel, cache: false } : {}, opts.embOpts || {});
            const emb = await E.createImageEmbedder(s, o2);
            R.createEnd = now();
            return wrapEmbedder(emb, R);
        };
        let res;
        try {
            if (R.mode === 'modal') {
                const out = await M.runIdSwitchChecks({ image: true, inject: { createEmbedder: factory } });
                res = out && out.image;
            } else {
                const session = AS.state.session;
                const emb = await factory(session, { maxViewsPerAnimal: ST.getTrackingThreshold('imageCheckMaxViews'),
                    maxGpuPct: ST.getTrackingThreshold('imageCheckGpuTimePct'), maxCpuPct: ST.getTrackingThreshold('imageCheckCpuTimePct') });
                try {
                    res = await SC.checkImageSwitches(session, {
                        fps: AS.state.fps > 0 ? AS.state.fps : session.fps, imageHz: ST.getTrackingThreshold('imageCheckHz') || 2,
                        backgroundHz: ST.getTrackingThreshold('imageCheckBackgroundHz'), threshold: ST.getTrackingThreshold('imageChangeThreshold'),
                        getEmbeddings: emb.getEmbeddings, prepareFrames: emb.prepareFrames, croppable: emb.croppable, keyframes: emb.keyframes,
                        inFlight: emb.inFlight || 2, releaseFrames: emb.releaseFrames,
                    });
                    emb.backend(); emb.stats();
                } finally { emb.releaseFrames(); }
            }
        } finally {
            R.tEnd = now(); rafOn = false; I.recording = false; I.flush();
            if (R.stopPoll) R.stopPoll();
            document.removeEventListener('visibilitychange', onVis);
        }
        // crop job -> the frame its VideoFrame shows (views[0]'s frame times; all cameras share the rate here)
        const be = AS.state.views[0] && AS.state.views[0].decoder && AS.state.views[0].decoder._mbBackend;
        const ft = be && be._frameTimes;
        const frameOfTs = (us) => {
            if (!ft || us == null) return null;
            const t = us / 1e6; let lo = 0, hi = ft.length - 1;
            while (lo < hi) { const m = (lo + hi) >> 1; if (ft[m] < t) lo = m + 1; else hi = m; }
            return lo > 0 && Math.abs(ft[lo - 1] - t) < Math.abs(ft[lo] - t) ? lo - 1 : lo;
        };
        const cropEv = I.cropEv.map((e) => (e.ts != null ? Object.assign({ fr: frameOfTs(e.ts) }, e) : e));
        // decoders that worked during this run
        const decs = I.decs.filter((d) => d.outT.length || d.inT.length).map((d) => ({
            id: d.id, codec: d.codec, hw: d.hw, created: d.created, closed: d.closed, hist: Array.from(d.hist),
            ins: d.inT.length, outs: d.outT.length, outT: d.outT.map((x) => Math.round(x)), inFirst: d.inT[0], inLast: d.inT[d.inT.length - 1],
        }));
        const rafGaps = []; for (let i = 1; i < raf.length; i++) rafGaps.push(raf[i] - raf[i - 1]);
        const out = {
            mode: R.mode, cold: R.cold, stub: R.stub, visibility: R.visibility, hiddenAt: R.hiddenAt,
            tStart: R.tStart, tEnd: R.tEnd, createStart: R.createStart, createEnd: R.createEnd, release: R.release, checkEnd: R.checkEnd,
            calls: R.calls, ge: R.ge, poll: R.poll, stats: R.stats || (res && res.timing) || null,
            roundsN: R.rounds.map((r) => r.frames.length),
            res: res ? { ok: res.ok, reason: res.reason, crops: res.crops, flags: (res.flags || []).length, encounters: (res.encounters || []).length,
                         samples: res.samples, elapsedMs: res.elapsedMs, sampledFrames: res.sampledFrames, cameras: res.cameras,
                         scores: (res.encounters || []).map((e) => e.score) } : null,
            cropEv, modelEv: I.modelEv, loaf: I.loaf, decs, raf: { n: raf.length, gaps: rafGaps.map((g) => Math.round(g * 10) / 10) },
            hw: { cores: navigator.hardwareConcurrency, mem: navigator.deviceMemory, ua: navigator.userAgent },
            fps: AS.state.fps,
        };
        // keep the last real run's plan for __decodeReplay
        if (!opts.stub) window.__lastPlan = R.rounds;
        return out;
    };

    // The model alone: batches of random inputs back to back, timed to GPU completion.
    window.__modelCeiling = async function (opts) {
        opts = opts || {};
        const E = await import('./ui/image-embedder.js');
        const { T, model, device, dtype } = await E.loadImageModel();
        const S = E.INPUT, out = { dtype, input: S, sizes: {} };
        for (const n of (opts.sizes || [8, 16, 32, 64])) {
            const data = new Float32Array(n * 3 * S * S);
            for (let i = 0; i < data.length; i++) data[i] = (Math.random() - 0.5) * 2;
            const one = async () => {
                const r = await model({ pixel_values: new T.Tensor('float32', data, [n, 3, S, S]) });
                if (device) await device.queue.onSubmittedWorkDone();
                for (const k in r) { const t = r[k]; if (t && t.location === 'gpu-buffer' && t.dispose) t.dispose(); }
            };
            for (let i = 0; i < 3; i++) await one();
            const reps = opts.reps || Math.max(5, Math.round(1280 / n)), t0 = now();
            for (let i = 0; i < reps; i++) await one();
            const ms = now() - t0;
            out.sizes[n] = { reps, ms, msPerBatch: ms / reps, cropsPerS: 1000 * reps * n / ms, msPerCrop: ms / (reps * n) };
        }
        return out;
    };

    // Decode alone: the last real run's frames, per camera, the frames each camera would decode
    // (same keyframe plan, same per-camera crop selection), every camera streaming at once.
    window.__decodeReplay = async function (opts) {
        opts = opts || {};
        const AS = await import('./ui/app-state.js'), E = await import('./ui/image-embedder.js'), SC = await import('./pose/id-switch-check.js');
        const ST = await import('./ui/settings.js');
        const session = AS.state.session, plan = window.__lastPlan;
        if (!plan || !plan.length) return { error: 'no plan' };
        const views = AS.state.views.filter((v) => v && v.decoder && typeof v.decoder.getFrame === 'function');
        const cams = views.map((v) => v.cameraName || v.name);
        const sk = E.skeletonIndex(session.skeleton.nodes);
        const maxViews = ST.getTrackingThreshold('imageCheckMaxViews') || 0;
        const tracked = (f) => session.instanceGroups.has(f);
        const res = { rounds: [] };
        if (window.gc) window.gc();
        I.reset(); I.recording = true;
        const T0 = now();
        try {
            for (const round of plan) {
                const grid = round.grid && round.grid.length >= round.frames.length ? round.grid : round.frames;
                const gi = new Map(grid.map((f, i) => [f, i]));
                const per = await Promise.all(views.map(async (v) => {
                    const kf = opts.keyframes === false ? null : await E.keyframeIndices(v.decoder);
                    const p = SC.planKeyframeSamples(grid, kf, tracked);
                    return round.frames.map((f) => { const i = gi.get(f); return i == null ? f : p.decode[i]; });
                }));
                const need = views.map(() => []);
                round.frames.forEach((f, i) => {
                    const items = round.items ? round.items[i] : [];
                    const at = views.map((v, vi) => per[vi][i]);
                    const geo = E.frameCropGeometry(session, f, items, cams, at, sk);
                    const used = new Set();
                    items.forEach((it, ii) => E.selectViews(geo.map((g) => g[ii]), maxViews).forEach((vi) => used.add(vi)));
                    used.forEach((vi) => need[vi].push(i));
                });
                const t0 = now();
                const perCam = await Promise.all(views.map(async (v, vi) => {
                    if (!need[vi].length) return { frames: 0, ms: 0 };
                    const sk2 = opts.skip === false ? null : await E.unreferencedSkipper(v.decoder);
                    const cnt = { skipped: 0 };
                    const r = E.streamingReader(v.decoder, need[vi].map((i) => round.frames[i]), need[vi].map((i) => per[vi][i]), sk2, cnt);
                    const a = now();
                    for (const i of need[vi]) { const img = await r.get(round.frames[i]); if (img) img.close(); }
                    r.close();
                    return { frames: need[vi].length, ms: now() - a, skipped: cnt.skipped || 0 };
                }));
                res.rounds.push({ ms: now() - t0, perCam });
            }
        } finally { I.recording = false; I.flush(); }
        res.ms = now() - T0;
        res.decs = I.decs.filter((d) => d.outT.length).map((d) => ({ id: d.id, outs: d.outT.length, ins: d.inT.length, hist: Array.from(d.hist),
            span: d.outT.length ? d.outT[d.outT.length - 1] - d.outT[0] : 0 }));
        res.decodedFrames = res.decs.reduce((s, d) => s + d.outs, 0);
        return res;
    };
})();

// Crop micro-benchmark, in ONE module worker (as the pool's workers cut): real decoded VideoFrames of camera 0,
// three 160-px crops each (real crop geometry when the frame has tracked animals, else centred squares):
//   perCrop   cutCrop straight from the VideoFrame, per crop (what the app does)
//   viaCanvas the frame drawn once into a full-size CPU canvas, then the crops cut from it
//   viaBitmap createImageBitmap(frame) once, then the crops cut from it
//   copyTo    frame.copyTo(buffer): the raw planes read back once (no crop)
// Crop-cutting micro-benchmark: one module worker, `frames` frames of one camera, every
// identity's crop per frame (others = the other animals' hulls, as in the check). Each mode
// cuts the same frames; pixels are compared to the first 'perCrop' pass (today's cutCrop).
//   perCrop    cutCrop per crop from the VideoFrame (today)
//   atlas      all of a frame's crops in ONE canvas (tiles, clipped), ONE getImageData
//   viaCanvas  the frame drawn once into a full-size CPU canvas, then cutCrop from it
//              (import = what must hold the read token; cut = CPU-only, could run in parallel)
//   viaBitmap  createImageBitmap(frame) once, then cutCrop from the bitmap
//   gpuAtlas   atlas on a GPU-backed canvas (no willReadFrequently)
//   perCrop2   control: today's cut again (decode determinism)
window.__cropBench = async function (opts) {
    opts = opts || {};
    const AS = await import('./ui/app-state.js'), E = await import('./ui/image-embedder.js');
    const session = AS.state.session, views = AS.state.views.filter((v) => v && v.decoder);
    const vi = opts.view || 0, v = views[vi], cams = views.map((x) => x.cameraName || x.name);
    const sk = E.skeletonIndex(session.skeleton.nodes);
    const n = opts.frames || 40, start = opts.start || 3000, step = opts.step || 30;
    const frames = [], geos = [];
    for (let f = start; frames.length < n && f < start + step * n * 4; f += step) {
        const groups = (session.instanceGroups.get(f) || []).filter((g) => g.identityId != null);
        const items = groups.map((g, k) => ({ k, group: g }));
        let gs = [];
        try { gs = E.frameCropGeometry(session, f, items, cams, cams.map(() => f), sk)[vi].filter(Boolean); } catch (e) { gs = []; }
        if (gs.length < 2) continue;
        const plain = gs.map((g) => ({ cx: g.cx, cy: g.cy, angle: g.angle, scale: g.scale, L: g.L, hull: g.hull }));
        frames.push(f);
        geos.push(plain.map((g, i) => ({ g, others: plain.filter((_, j) => j !== i).map((o) => o.hull) })));
    }
    const base = new URL('./ui/image-embedder.js', document.baseURI).href;
    const src = `
        import { cutCrop, CROP } from '${base}';
        const small = new OffscreenCanvas(CROP, CROP);
        let atlasC = null, gpuC = null, full = null;
        function grey(px, off, stride, out) {
            for (let y = 0, i = 0; y < CROP; y++) for (let x = 0; x < CROP; x++, i++) {
                const j = (y * stride + off + x) * 4;
                out[i] = px[j + 3] ? Math.round(0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]) : 0;
            }
            return out;
        }
        function atlas(image, crops, canvas, ctx) {
            const k = crops.length, W = k * CROP;
            ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = 'source-over'; ctx.clearRect(0, 0, canvas.width, canvas.height);
            crops.forEach(function (c, t) {
                const g = c.g;
                ctx.save();
                ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.beginPath(); ctx.rect(t * CROP, 0, CROP, CROP); ctx.clip();
                const toCrop = function () { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.translate(t * CROP + CROP / 2, CROP / 2); ctx.scale(g.scale, g.scale); ctx.rotate(-g.angle); ctx.translate(-g.cx, -g.cy); };
                const hullPath = function (hull) { ctx.beginPath(); hull.forEach(function (q, i) { i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); }); ctx.closePath(); };
                toCrop();
                ctx.fillStyle = '#fff'; ctx.strokeStyle = '#fff'; ctx.lineJoin = 'round'; ctx.lineWidth = g.L / 2;
                hullPath(g.hull); ctx.fill(); ctx.stroke();
                ctx.globalCompositeOperation = 'destination-out';
                for (const h of c.others) if (h.length >= 3) { hullPath(h); ctx.fill(); }
                ctx.globalCompositeOperation = 'source-in';
                ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(image, 0, 0);
                ctx.restore();
            });
            ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = 'source-over';
            const px = ctx.getImageData(0, 0, W, CROP).data;
            return crops.map(function (_, t) { return grey(px, t * CROP, W, new Uint8Array(CROP * CROP)); });
        }
        function sized(c, w, h) { if (!c || c.width !== w || c.height !== h) return new OffscreenCanvas(w, h); return c; }
        self.onmessage = async (e) => {
            const { frame, crops, mode } = e.data, t0 = performance.now();
            let out = [], importMs = null;
            if (mode.startsWith('perCrop')) out = crops.map((c) => cutCrop(frame, c.g, c.others, small));
            else if (mode === 'atlas') { atlasC = sized(atlasC, crops.length * CROP, CROP); out = atlas(frame, crops, atlasC, atlasC.getContext('2d', { willReadFrequently: true })); }
            else if (mode === 'gpuAtlas') { gpuC = sized(gpuC, crops.length * CROP, CROP); out = atlas(frame, crops, gpuC, gpuC.getContext('2d')); }
            else if (mode === 'viaCanvas') {
                full = sized(full, frame.displayWidth, frame.displayHeight);
                const fx = full.getContext('2d', { willReadFrequently: true });
                fx.clearRect(0, 0, full.width, full.height); fx.drawImage(frame, 0, 0); fx.getImageData(0, 0, 1, 1);
                importMs = performance.now() - t0;
                out = crops.map((c) => cutCrop(full, c.g, c.others, small));
            } else if (mode === 'viaRegion') {
                // the union of the crops' footprints (rotated square + margin, as cropInsideFrame), clamped to the frame
                const W = frame.displayWidth, H = frame.displayHeight;
                let x0 = W, y0 = H, x1 = 0, y1 = 0;
                const reach = (g) => (80 / g.scale) * (Math.abs(Math.cos(g.angle)) + Math.abs(Math.sin(g.angle))) + 4 + 8 / g.scale;
                for (const c of crops) { const r = reach(c.g); x0 = Math.min(x0, c.g.cx - r); y0 = Math.min(y0, c.g.cy - r); x1 = Math.max(x1, c.g.cx + r); y1 = Math.max(y1, c.g.cy + r); }
                x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0)); x1 = Math.min(W, Math.ceil(x1)); y1 = Math.min(H, Math.ceil(y1));
                const rw = x1 - x0, rh = y1 - y0;
                const reg = new OffscreenCanvas(rw, rh), rx = reg.getContext('2d', { willReadFrequently: true });
                rx.drawImage(frame, x0, y0, rw, rh, 0, 0, rw, rh); rx.getImageData(0, 0, 1, 1);
                importMs = performance.now() - t0;
                out = crops.map((c) => cutCrop(reg, Object.assign({}, c.g, { cx: c.g.cx - x0, cy: c.g.cy - y0, hull: c.g.hull.map((q) => [q[0] - x0, q[1] - y0]) }),
                    c.others.map((h) => h.map((q) => [q[0] - x0, q[1] - y0])), small));
            } else if (mode === 'viaBitmap') {
                const bm = await createImageBitmap(frame); importMs = performance.now() - t0;
                out = crops.map((c) => cutCrop(bm, c.g, c.others, small)); bm.close();
            }
            const ms = performance.now() - t0; frame.close();
            self.postMessage({ ms, importMs, out }, out.map((a) => a.buffer));
        };`;
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })), { type: 'module' });
    const ask = (frame, crops, mode) => new Promise((res) => { w.onmessage = (e) => res(e.data); w.postMessage({ frame, crops, mode }, [frame]); });
    const res = { frames: frames.length, crops: geos.reduce((s, g) => s + g.length, 0) }, ref = [];
    const q = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : null; };
    const modes = opts.modes || ['perCrop', 'atlas', 'viaCanvas', 'viaBitmap', 'gpuAtlas', 'perCrop2'];
    if (opts.region) modes.splice(3, 0, 'viaRegion');
    for (const mode of modes) {
        const r = E.streamingReader(v.decoder, frames, frames, null, {});
        const ms = [], imp = [];
        let edgeSame = 0, edgeAll = 0, cropsSame = 0, cropsAll = 0, pxDiff = 0, pxAll = 0, maxAbs = 0, sumAbs = 0, interiorDiff = 0;
        for (let i = 0; i < frames.length; i++) {
            const vf = await r.get(frames[i]);
            if (!vf) continue;
            // crops that run off the frame: the first animal's shape moved to each edge and corner
            const W = vf.displayWidth, Hh = vf.displayHeight, g0 = geos[i][0].g;
            const at = (x, y) => { const dx = x - g0.cx, dy = y - g0.cy; return { g: Object.assign({}, g0, { cx: x, cy: y, hull: g0.hull.map((q) => [q[0] + dx, q[1] + dy]) }), others: [] }; };
            const nEdge = opts.edges === false ? 0 : 6;
            const crops = geos[i].concat(nEdge ? [at(4, Hh / 2), at(W - 4, Hh / 3), at(W / 2, 2), at(W / 3, Hh - 3), at(1, 1), at(W - 1, Hh - 1)] : []);
            const a = await ask(vf, crops, mode);
            ms.push(a.ms); if (a.importMs != null) imp.push(a.importMs);
            if (mode === 'perCrop') { ref[i] = a.out; continue; }
            if (!ref[i]) continue;
            a.out.forEach((px, c) => {
                const isEdge = c >= geos[i].length;
                if (isEdge) { edgeAll++; let same = true; for (let k = 0; k < px.length; k++) if (px[k] !== ref[i][c][k]) { same = false; break; } if (same) edgeSame++; }
                const rp = ref[i][c]; let same = true;
                cropsAll++;
                for (let k = 0; k < px.length; k++) {
                    const d = Math.abs(px[k] - rp[k]); pxAll++;
                    if (d) { same = false; pxDiff++; sumAbs += d; if (d > maxAbs) maxAbs = d;
                        const x = k % 160, y = (k / 160) | 0; if (x > 2 && x < 157 && y > 2 && y < 157) interiorDiff++; }
                }
                if (same) cropsSame++;
            });
        }
        r.close();
        res[mode] = { n: ms.length, medianMs: q(ms, 0.5), p90Ms: q(ms, 0.9), importMedianMs: imp.length ? q(imp, 0.5) : null,
            identical: mode === 'perCrop' ? null : { edgeSame, edgeAll, cropsSame, cropsAll, pxDiffFrac: pxAll ? pxDiff / pxAll : null, maxAbs, meanAbsWhereDiff: pxDiff ? sumAbs / pxDiff : 0, interiorDiff } };
    }
    w.terminate();
    return res;
};
