// Page-side instrumentation for _bench-image-stages.mjs. Installed with page.addInitScript
// BEFORE the app loads, so the app's own VideoDecoders and Workers are the wrapped
// ones. Nothing in the app changes: subclasses record times and pass everything on.
//   window.__ins.decs     per VideoDecoder: decodes in / frames out, time at each
//                         pending depth (pending = decode() calls not yet output)
//   window.__ins.cropEv   crop-worker messages (job out, want/grant/release, result)
//   window.__ins.modelEv  CPU model-worker messages (run out, result in)
//   window.__ins.loaf     long animation frames (> 50 ms) with their top scripts
// Only while window.__ins.recording is true (one check run).
window.__installLucidBenchInstrument = function () {
    if (window.__ins) return;
    const now = () => performance.now();
    const I = window.__ins = { decs: [], cropEv: [], modelEv: [], loaf: [], recording: false, wid: 0 };
    const H = 7;   // pending-depth buckets: 0, 1, 2-3, 4-7, 8-15, 16-31, 32+
    const bucket = (n) => n <= 0 ? 0 : n === 1 ? 1 : n <= 3 ? 2 : n <= 7 ? 3 : n <= 15 ? 4 : n <= 31 ? 5 : 6;
    I.reset = function () {
        I.cropEv = []; I.modelEv = []; I.loaf = [];
        const t = now();
        I.decs.forEach((r) => { r.upd(); r.hist = new Float64Array(H); r.outT = []; r.inT = []; r.last = t; });
    };
    I.flush = function () { I.decs.forEach((r) => r.upd()); };
    const VD = window.VideoDecoder;
    if (VD) {
        window.VideoDecoder = class extends VD {
            constructor(init) {
                const rec = { id: I.decs.length, pending: 0, last: now(), hist: new Float64Array(H), decodes: 0, outs: 0,
                              created: now(), closed: 0, codec: null, hw: null, outT: [], inT: [] };
                rec.upd = () => { const t = now(); rec.hist[bucket(rec.pending)] += t - rec.last; rec.last = t; };
                super({
                    output: (f) => {
                        rec.upd(); rec.pending = Math.max(0, rec.pending - 1); rec.outs++;
                        if (I.recording) rec.outT.push(now());
                        init.output(f);
                    },
                    error: init.error,
                });
                this.__rec = rec;
                I.decs.push(rec);
            }
            configure(c) { this.__rec.codec = c && c.codec; this.__rec.hw = c && c.hardwareAcceleration; return super.configure(c); }
            decode(ch) {
                const r = this.__rec; r.upd(); r.pending++; r.decodes++;
                if (I.recording) r.inT.push(now());
                return super.decode(ch);
            }
            reset() { const r = this.__rec; r.upd(); r.pending = 0; return super.reset(); }
            close() { const r = this.__rec; r.upd(); r.pending = 0; r.closed = now(); return super.close(); }
        };
    }
    const W = window.Worker;
    window.Worker = class extends W {
        constructor(url, opts) {
            super(url, opts);
            const u = String(url);
            const kind = /image-crop-worker/.test(u) ? 'crop' : /image-model-worker/.test(u) ? 'model' : null;
            this.__k = kind; this.__wid = ++I.wid;
            if (kind) this.addEventListener('message', (e) => {
                if (!I.recording) return;
                const d = e.data || {}, ev = { t: now(), w: this.__wid, dir: 'in' };
                if (kind === 'crop') {
                    if (d.want) ev.want = d.want; else if (d.release) ev.release = d.release;
                    else { ev.id = d.id; ev.n = d.tensors ? d.tensors.length : 0; if (d.error) ev.err = d.error; }
                    I.cropEv.push(ev);
                } else { ev.type = d.type; ev.id = d.id; I.modelEv.push(ev); }
            });
        }
        postMessage(m, t) {
            if (this.__k && I.recording) {
                const ev = { t: now(), w: this.__wid, dir: 'out' };
                if (this.__k === 'crop') {
                    if (m && m.grant) ev.grant = 1;
                    else { ev.id = m.id; ev.n = m.crops ? m.crops.length : 0; ev.ts = m.image && m.image.timestamp; }
                    I.cropEv.push(ev);
                } else { ev.type = m && m.type; ev.id = m && m.id; ev.n = m && m.n; I.modelEv.push(ev); }
            }
            return super.postMessage(m, t);
        }
    };
    try {
        new PerformanceObserver((l) => {
            if (!I.recording) return;
            for (const e of l.getEntries()) {
                I.loaf.push({ s: e.startTime, d: e.duration, b: e.blockingDuration,
                    sc: (e.scripts || []).slice().sort((a, b) => b.duration - a.duration).slice(0, 3)
                        .map((s) => ({ f: s.sourceFunctionName, u: (s.sourceURL || '').split('/').pop().split('?')[0], d: Math.round(s.duration), inv: s.invoker })) });
            }
        }).observe({ type: 'long-animation-frame', buffered: false });
    } catch (e) { /* no LoAF */ }
};
window.__installLucidBenchInstrument();
