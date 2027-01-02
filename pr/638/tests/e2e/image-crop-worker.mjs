/**
 * image-crop-worker.mjs — the image ID-switch check's crop workers
 * (ui/image-crop-worker.js, pooled by ui/image-embedder.js `createCropPool`).
 *
 * The check was calibrated on crops cut on the main thread, so the workers must
 * produce EXACTLY the same model inputs. A synthetic frame (gradients + shapes,
 * so masking, rotation and resampling all matter) holds three animals in a
 * view; asserted:
 *  1. Pool output == inline `cutCrop` + `writeInputTensor`, bit for bit, from a
 *     transferred VideoFrame and from an ImageBitmap.
 *  2. Several views in flight at once come back to the right callers.
 *  3. A bad job rejects (with the worker's message) without breaking the pool.
 *  4. `LUCID_CROP_WORKERS = 0` turns the pool off (the caller crops inline).
 *  5. The pool's busy clock (`createBusyClock`, the progress dialog's CPU load)
 *     gets only each job's compute, as its worker timed it (`cpuMs`: cutting and
 *     writing the inputs): exactly the sum of the jobs' `cpuMs`, each no longer
 *     than the job was out, and in all less than the time the jobs held a worker
 *     (the waits in a worker's queue and for the read token are left out) — at
 *     most workers x the wall clock; it does not grow while idle or terminated.
 *  6. The read token: no two workers ever cut crops from a frame at once (every
 *     grant is handed back before the next), one grant per job; a job whose crops
 *     reach past the frame's border is bit-identical to inline crops too.
 *  7. One copy per frame, one worker, jobs alternating between DECODED video
 *     frames (tests/fixtures/bframes-test: hardware-decoded where the machine has
 *     it, software elsewhere) and ImageBitmaps of them (the getFrame fallback's
 *     kind), each a kind of frame of its own: every job's crops are bit-identical
 *     to inline crops of the same image; per kind, the first COPY_CHECK_JOBS (3)
 *     jobs cut from the image only (`copied` 0: the copy is being checked); after
 *     them either every inside crop comes from the copy (it matched) or none does
 *     (it did not: cut from the image, as before); a crop reaching past the border
 *     never comes from the copy. ImageBitmaps match their copy (Apple M2 Pro), so
 *     the copy path runs; software-decoded I420 frames do not (up to 85 grey
 *     levels off), so the fallback runs. Which way the decoded frames went is
 *     printed. A job with one inside crop cuts it from the image (a copy costs
 *     more than one crop). `cropInsideFrame` agrees with the reach test of §6.
 *
 * Run: node tests/e2e/image-crop-worker.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const server = await startServer(repoRoot);
const PORT = server.port;
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + String(e).slice(0, 300)));
    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });

    const r = await page.evaluate(async () => {
        const E = await import('/ui/image-embedder.js');
        const W = 640, H = 480, cv = new OffscreenCanvas(W, H), c = cv.getContext('2d');
        const grad = c.createLinearGradient(0, 0, W, H); grad.addColorStop(0, '#203040'); grad.addColorStop(1, '#e0c0a0');
        c.fillStyle = grad; c.fillRect(0, 0, W, H);
        for (let i = 0; i < 40; i++) { c.fillStyle = `hsl(${i * 37 % 360},60%,${30 + i % 50}%)`; c.beginPath(); c.arc((i * 97) % W, (i * 61) % H, 6 + i % 17, 0, 7); c.fill(); }
        // three animals: body keypoints (non-tail) around a centre, nose along a heading
        const sk = { nose: 0, tti: 3, body: [0, 1, 2, 3, 4, 5, 6] };
        const animal = (cx, cy, h, s) => {
            const t = [[45, 0], [25, -11], [25, 11], [-40, 0], [30, 0], [-5, 0], [10, 12]];
            const pts = t.map(([x, y]) => [cx + s * (Math.cos(h) * x - Math.sin(h) * y), cy + s * (Math.sin(h) * x + Math.cos(h) * y)]);
            return E.cropGeometry({ getPoint: i => pts[i] || null }, sk);
        };
        const geos = [animal(200, 200, 0.3, 1.2), animal(300, 260, 2.5, 1.0), animal(450, 150, -1.2, 0.9)];
        // a fourth near the bottom-left corner, rotated: its crop reaches past the frame's border
        const edgeGeo = animal(28, 455, 0.7, 1.0);
        const crops = geos.map((g, i) => ({ g, others: geos.filter((x, j) => j !== i).map(x => x.hull) }));
        const SZ = 3 * E.INPUT * E.INPUT, canvas = new OffscreenCanvas(E.CROP, E.CROP);
        const vf0 = new VideoFrame(cv, { timestamp: 0 });
        const inline = crops.map(cc => { const t = new Float32Array(SZ); E.writeInputTensor(E.cutCrop(vf0, cc.g, cc.others, canvas), t, 0); return t; });
        const same = (a, b) => a.length === b.length && a.every((t, i) => t.length === b[i].length && t.every((v, k) => Object.is(v, b[i][k])));
        const nonBlank = inline.every(t => new Set(t).size > 200 && t.some(v => v < -2) && t.some(v => v > 0));

        // watch the read token: grants the pool posts, releases the workers post
        const tok = { holders: 0, max: 0, grants: 0, releases: 0 };
        const post = Worker.prototype.postMessage;
        // and each job: when it went out, when it came back, and the compute its worker reported (cpuMs)
        const jobT = new Map();
        Worker.prototype.postMessage = function (m, t) {
            if (m && m.grant) { tok.grants++; tok.max = Math.max(tok.max, ++tok.holders); }
            if (m && m.id != null && m.crops) jobT.set(m.id, { out: performance.now() });
            return post.call(this, m, t);
        };
        const NativeWorker = window.Worker;
        window.Worker = function (url, o) {
            const w = new NativeWorker(url, o);
            w.addEventListener('message', (e) => {
                if (e.data && e.data.release) { tok.releases++; tok.holders--; }
                const j = e.data && e.data.id != null && !e.data.want && !e.data.release ? jobT.get(e.data.id) : null;
                if (j) { j.back = performance.now(); j.cpuMs = e.data.cpuMs; }
            });
            return w;
        };
        window.Worker.prototype = NativeWorker.prototype;
        window.LUCID_CROP_WORKERS = 3;
        const clock = (await import('/ui/load-graph.js')).createBusyClock(), pool = E.createCropPool(clock);
        window.Worker = NativeWorker;
        const fromFrame = await pool.run(vf0.clone(), crops);
        // an ImageBitmap source (the getFrame fallback's cached frames) against inline crops of the same bitmap
        const bm = await createImageBitmap(vf0);
        const inlineBm = crops.map(cc => { const t = new Float32Array(SZ); E.writeInputTensor(E.cutCrop(bm, cc.g, cc.others, canvas), t, 0); return t; });
        const fromBitmap = await pool.run(await createImageBitmap(bm), crops);
        // several in flight: each a different subset, so a mix-up shows
        const subsets = [[0], [1, 2], [2], [0, 1, 2], [1]];
        const busy0 = clock.ms(), t0 = performance.now(), ids0 = new Set(jobT.keys());
        const many = await Promise.all(subsets.map(ix => pool.run(vf0.clone(), ix.map(i => crops[i]))));
        const manyWall = performance.now() - t0, manyBusy = clock.ms() - busy0;
        const manyJobs = [...jobT].filter(([id]) => !ids0.has(id)).map(([, j]) => j);
        const manyCpu = manyJobs.reduce((a, j) => a + j.cpuMs, 0), manyHeld = manyJobs.reduce((a, j) => a + (j.back - j.out), 0);
        const eachOk = manyJobs.length === subsets.length && manyJobs.every(j => j.cpuMs > 0 && j.cpuMs <= j.back - j.out + 0.5);
        const manyOk = many.every((ts, k) => same(ts, subsets[k].map(i => inline[i])));
        // the border: the corner animal's crop and the others in one job
        const edgeCrops = [{ g: edgeGeo, others: geos.map(x => x.hull) }].concat(crops);
        const edgeInline = edgeCrops.map(cc => { const t = new Float32Array(SZ); E.writeInputTensor(E.cutCrop(vf0, cc.g, cc.others, canvas), t, 0); return t; });
        const edgeOk = same(await pool.run(vf0.clone(), edgeCrops), edgeInline);
        const reach = (g) => (E.CROP / 2 / g.scale) * (Math.abs(Math.cos(g.angle)) + Math.abs(Math.sin(g.angle))) + 4 + 8 / g.scale;
        const edgeOutside = edgeGeo.cx - reach(edgeGeo) < 0 || edgeGeo.cy + reach(edgeGeo) > H, othersInside = geos.every(g => g.cx - reach(g) >= 0 && g.cy - reach(g) >= 0 && g.cx + reach(g) <= W && g.cy + reach(g) <= H);
        const jobsSoFar = 3 + subsets.length;
        let badMsg = null;
        try { await pool.run(vf0.clone(), [{ g: null, others: [] }]); } catch (e) { badMsg = e.message; }
        const afterBad = await pool.run(vf0.clone(), crops);
        const broken = pool.broken;
        const idle0 = clock.ms(); await new Promise(res => setTimeout(res, 60)); const idleGrew = clock.ms() - idle0;
        pool.run(vf0.clone(), crops).catch(() => {});      // in flight when the pool is terminated
        await new Promise(res => setTimeout(res, 0));
        pool.terminate();
        const closed0 = clock.ms(); await new Promise(res => setTimeout(res, 60)); const closedGrew = clock.ms() - closed0;
        window.LUCID_CROP_WORKERS = 0;
        const off = E.createCropPool();
        delete window.LUCID_CROP_WORKERS;
        vf0.close();
        Worker.prototype.postMessage = post;
        // 7. decoded frames through a one-worker pool: the frame copy (ui/image-crop-worker.js)
        const vmod = await import('/loading/video.js');
        const file = new File([await (await fetch('/tests/fixtures/bframes-test/bframes-test.mp4')).blob()], 'bframes-test.mp4', { type: 'video/mp4' });
        const dec = new vmod.OnDemandVideoDecoder({ cacheSize: 60, lookahead: 10 });
        await dec.init(file);
        const seen = [];
        const NW = window.Worker;
        window.Worker = function (url, o) { const w = new NW(url, o); w.addEventListener('message', (e) => { if (e.data && e.data.tensors) seen.push(e.data.copied); }); return w; };
        window.Worker.prototype = NW.prototype;
        window.LUCID_CROP_WORKERS = 1;
        const pool1 = E.createCropPool();
        window.Worker = NW; delete window.LUCID_CROP_WORKERS;
        const dgeos = [animal(110, 120, 0.4, 0.5), animal(200, 110, 2.2, 0.55), animal(160, 150, -1.0, 0.45)];
        const dEdge = animal(20, 225, 0.9, 0.5);
        const dCrops = dgeos.map((g, i) => ({ g, others: dgeos.filter((x, j) => j !== i).map(x => x.hull) })).concat([{ g: dEdge, others: dgeos.map(x => x.hull) }]);
        const inside = dCrops.map(cc => E.cropInsideFrame(cc.g, 320, 240));
        const want = []; for (let f = 0; f < 12; f++) want.push(f * 2);
        const reader = E.streamingReader(dec, want, want, null, {});
        const dec7 = { jobs: 0, sameAll: true, copied: null, kind: null, nonBlank: true };
        for (const f of want) {
            const vf = await reader.get(f);
            if (!vf) continue;
            dec7.kind = dec7.kind || (vf.constructor.name + ' ' + vf.format + ' ' + vf.displayWidth + 'x' + vf.displayHeight);
            const inl = dCrops.map(cc => { const t = new Float32Array(SZ); E.writeInputTensor(E.cutCrop(vf, cc.g, cc.others, canvas), t, 0); return t; });
            if (!inl.slice(0, 3).every(t => new Set(t).size > 50)) dec7.nonBlank = false;
            const got = await pool1.run(vf.clone(), dCrops);
            const bm = await createImageBitmap(vf);
            vf.close();
            const inlBm = dCrops.map(cc => { const t = new Float32Array(SZ); E.writeInputTensor(E.cutCrop(bm, cc.g, cc.others, canvas), t, 0); return t; });
            const gotBm = await pool1.run(await createImageBitmap(bm), dCrops);
            bm.close();
            dec7.jobs++;
            if (!same(got, inl) || !same(gotBm, inlBm)) dec7.sameAll = false;
        }
        reader.close();
        // a job with ONE inside crop (and the border one) is cut from the image, copy trusted or not
        const one = [dCrops[0], dCrops[3]];
        const bmOne = await createImageBitmap(cv, { resizeWidth: 320, resizeHeight: 240 });   // the trusted kind: ImageBitmap 320x240
        const inlOne = one.map(cc => { const t = new Float32Array(SZ); E.writeInputTensor(E.cutCrop(bmOne, cc.g, cc.others, canvas), t, 0); return t; });
        dec7.oneSame = same(await pool1.run(await createImageBitmap(bmOne), one), inlOne);
        bmOne.close();
        pool1.terminate();
        dec7.oneCopied = seen.pop();
        dec7.copied = seen;
        dec7.inside = inside;
        dec7.reachAgrees = E.cropInsideFrame(edgeGeo, W, H) === false && geos.every(g => E.cropInsideFrame(g, W, H) === true);
        return { dec7, tok, jobsSoFar, edgeOk, edgeOutside, othersInside, nonBlank, frameOk: same(fromFrame, inline), bitmapOk: same(fromBitmap, inlineBm), manyOk,
                 badMsg, afterBadOk: same(afterBad, inline), broken, off, manyWall, manyBusy, manyCpu, manyHeld, eachOk, idleGrew, closedGrew };
    });
    check(r.nonBlank, 'fixture crops have real content (masking/resampling are exercised)');
    check(r.frameOk, 'worker crops from a transferred VideoFrame are bit-identical to inline crops');
    check(r.bitmapOk, 'worker crops from an ImageBitmap are bit-identical to inline crops');
    check(r.manyOk, 'five views in flight at once each come back to their caller');
    check(r.badMsg && r.afterBadOk && !r.broken, `a bad job rejects ("${r.badMsg}") and the pool keeps working`);
    check(r.off === null, 'LUCID_CROP_WORKERS = 0 → no pool (inline cropping)');
    check(r.eachOk && Math.abs(r.manyBusy - r.manyCpu) < 1e-6,
          `busy clock = the jobs' reported compute: ${r.manyBusy.toFixed(1)} vs ${r.manyCpu.toFixed(1)} ms, each job's no longer than it was out`);
    check(r.manyBusy > 0 && r.manyBusy < r.manyHeld && r.manyBusy <= 3 * r.manyWall + 1,
          `…which leaves out the waits: ${r.manyBusy.toFixed(1)} ms of compute, where the jobs held a worker ${r.manyHeld.toFixed(1)} ms, over ${r.manyWall.toFixed(1)} ms on 3 workers`);
    check(r.idleGrew === 0 && r.closedGrew === 0, `…and it stops when the workers are idle (+${r.idleGrew}) and once terminated mid-job (+${r.closedGrew})`);
    check(r.edgeOutside && r.othersInside, 'precondition: one crop reaches past the frame\'s border, the other three lie inside it');
    check(r.edgeOk, 'a job with a crop reaching past the frame\'s border is bit-identical to inline crops');
    check(r.tok.max === 1 && r.tok.grants >= r.jobsSoFar && r.tok.releases === r.tok.grants,
          `read token: at most ${r.tok.max} worker cutting at a time, ${r.tok.grants} grants, ${r.tok.releases} handed back`);
    const d = r.dec7, nIn = d.inside.filter(Boolean).length;
    const vfCopied = d.copied.filter((_, k) => k % 2 === 0), bmCopied = d.copied.filter((_, k) => k % 2 === 1);
    check(d.inside.join() === 'true,true,true,false' && d.reachAgrees, `cropInsideFrame: 3 decoded-frame crops inside, the corner one not (${d.inside.join(', ')}); agrees with §6's reach test`);
    check(d.jobs === 12 && d.copied.length === 24 && d.nonBlank, `12 decoded frames (${d.kind}) and 12 ImageBitmaps of them went through one worker, crops not blank`);
    check(d.sameAll, 'every job\'s crops (decoded frames and their ImageBitmaps) are bit-identical to inline crops of the same image');
    for (const [name, c] of [['decoded frames', vfCopied], ['ImageBitmaps', bmCopied]]) {
        const later = c.slice(3);
        check(c.slice(0, 3).every(x => x === 0) && later.every(x => x === later[0]) && (later[0] === nIn || later[0] === 0),
              `${name}: the first 3 jobs cut from the image while the copy is checked, then every inside crop comes from the copy or none does; never the border crop (copied: ${c.join(', ')} of ${nIn} inside)`);
    }
    check(bmCopied.slice(3).every(x => x === nIn), `ImageBitmaps match their copy, so after the check every inside crop is cut from it (copied: ${bmCopied.slice(3).join(', ')})`);
    check(d.oneCopied === 0 && d.oneSame, `a job with one inside crop cuts it from the image, the copy trusted or not (copied ${d.oneCopied}), bit-identical`);
    console.log(`  · this machine's decoded frames: ${vfCopied[3] === nIn ? 'the copy matched: inside crops are cut from it' : 'the copy differed: every crop is cut from the frame, as before'} (${d.kind})`);
    check(errs.length === 0, 'no page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
} catch (e) {
    console.error(e); fails++;
} finally {
    if (browser) await browser.close();
    server.kill();
}
console.log(fails ? `FAIL (${fails})` : 'PASS');
process.exit(fails ? 1 : 0);
