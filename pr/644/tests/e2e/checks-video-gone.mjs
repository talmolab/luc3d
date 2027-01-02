/**
 * checks-video-gone.mjs — a check that reads the videos doesn't pass a video it read only
 * part of. Real video files of two cameras (a marked and a plain tail painted in), the
 * app's own decoders, tracker, tail-mark pass and image ID-switch check; only the image
 * model is a stand-in. A file is renamed away at a read past a chosen share of it: the read
 * then fails by itself.
 *  1. Precondition: with both files readable, Track All's tail-mark pass swaps the labels
 *     (so a pass over part of the video had something to get wrong), and the image check
 *     reads the whole video.
 *  2. Camera 1's file goes during the tail-mark pass: it says it failed, which camera and
 *     from about which frame, in the status bar and the summary, and the labels stay as
 *     tracked. Before, it relabelled the whole session from what it had read.
 *  3. It goes during the image check: failed, with camera and frame; no result is kept and
 *     an earlier result stays. Before: "nothing flagged". The embedding cache holds the
 *     crops that were cut and nothing else: the next run, file back, equals one without it.
 *  4. A file gone for only a second costs the check nothing.
 *  5. A damaged video (one packet overwritten in the middle of a keyframe interval, and one
 *     keyframe): only the frames that need those packets are missing, every other picture is
 *     the healthy video's. Before, everything after the first was. The image check on it
 *     runs to the end.
 *
 * Without the files: tests/test-unreadable-video.mjs. Viewing and playing such a file:
 * video-file-gone.mjs. Needs ffmpeg (libx264); skipped with a note if absent.
 * Run: node tests/e2e/checks-video-gone.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import { answerTrackSetup } from './fixtures/track-setup.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fails = 0;
const check = (c, m, extra) => {
    console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 900)));
    if (!c) fails++;
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-checks-gone-'));
const N = 2400, FPS = 30, GOP = 30, W = 640, H = 360;

// The scene, the same in the page (poses) and in the videos (tails): two animals lying still, seen by two cameras side
// by side, so every tail is a level line. Noise in the lower half makes the files far larger than what is read ahead.
const SC = 0.06, Z = 48, F = 600, CX = 320, CY = 90, SHIFT = [0, -3];   // SHIFT: each camera's x translation
const AT = [[8, 4], [-8, -4]];                                          // animal 0 (marked), animal 1
const TTI = -40, TAIL1 = -140;
const px = (cam, a, x) => F * (AT[a][0] + x * SC + SHIFT[cam]) / Z + CX, py = (a) => F * AT[a][1] / Z + CY;
const makeVideo = (cam) => {
    const out = path.join(tmp, `cam${cam}.mp4`), boxes = [`drawbox=0:0:${W}:180:0x0c0c0c:fill`];
    for (const a of [0, 1]) {
        const x0 = px(cam, a, TAIL1), x1 = px(cam, a, TTI), y = py(a);
        boxes.push(`drawbox=${Math.round(x0)}:${Math.round(y - 2)}:${Math.round(x1 - x0)}:5:0x666666:fill`);
        if (a === 0) for (const u of [0.2, 0.45, 0.7]) boxes.push(`drawbox=${Math.round(x1 - (u + 0.04) * (x1 - x0))}:${Math.round(y - 5)}:6:11:0x0c0c0c:fill`);
    }
    const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=0x404040:size=${W}x${H}:rate=${FPS},noise=alls=24:allf=t,${boxes.join(',')}`,
        '-frames:v', String(N), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-g', String(GOP), '-keyint_min', String(GOP), '-sc_threshold', '0', '-pix_fmt', 'yuv420p', out]);
    if (r.status !== 0) console.log(String(r.stderr || r.error).slice(0, 300));
    return r.status === 0 && fs.existsSync(out) ? out : null;
};
const videos = [makeVideo(0), makeVideo(1)];
if (!videos[0] || !videos[1]) {
    console.log('SKIP — ffmpeg with libx264 is not installed');
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
}
console.log(`  videos: ${(fs.statSync(videos[1]).size / 1048576).toFixed(0)} MiB each, ${N} frames`);
const away = () => fs.existsSync(videos[1] + '.away');
const hide = () => fs.renameSync(videos[1], videos[1] + '.away');
const show = () => { if (away()) fs.renameSync(videos[1] + '.away', videos[1]); };

const server = await startServer();
let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (e) => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await answerTrackSetup(page, 2);
    await page.exposeFunction('__takeAway', (ms) => { hide(); if (ms) setTimeout(show, ms); });
    await page.addInitScript(() => {
        // Only WHEN the file goes is chosen here.
        const from = new WeakMap(), S = Blob.prototype.slice, AB = Blob.prototype.arrayBuffer;
        window.__drop = { armed: false, at: 0, ms: 0 };   // at: share of the file; ms: back after that long, 0: gone for good
        Blob.prototype.slice = function (a, b, t) { const r = S.call(this, a, b, t); if (this instanceof File) from.set(r, [this, a]); return r; };
        Blob.prototype.arrayBuffer = async function () {
            const o = from.get(this), d = window.__drop;
            if (d.armed && o && o[0].name === 'cam1.mp4' && o[1] >= o[0].size * d.at) { d.armed = false; await window.__takeAway(d.ms); }
            return AB.call(this);
        };
    });
    await page.goto(`${server.url}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 120000 });
    await page.evaluate(() => { const i = document.createElement('input'); i.type = 'file'; i.multiple = true; i.id = '__files'; document.body.appendChild(i); });

    await page.evaluate(async (g) => {
        const AS = await import('/ui/app-state.js'), pd = await import('/pose/pose-data.js'), E = await import('/ui/image-embedder.js');
        const V = await import('/loading/video.js'), M = await import('/ui/id-switch-modal.js'), tr = await import('/pose/tracker.js');
        (await import('/ui/settings.js')).setTrackingThresholds({ autoSwitchCheck: 0, autoImageSwitchCheck: 0,
            imageCheckHz: 2, imageCheckBackgroundHz: 2 });   // every image sample, not a few: nothing here comes close
        const T = { Nose: [45, 0], Ear_R: [25, -11], Ear_L: [25, 11], Head: [30, 0], Neck: [20, 0], Trunk: [-5, 0], Haunch_left: [-25, 15], Haunch_right: [-25, -15],
            TTI: [g.TTI, 0], Tail_0: [-90, 0], Tail_1: [g.TAIL1, 0], Tail_2: [-180, 0], TailTip: [-220, 0] };
        const NODES = Object.keys(T), CAMS = g.SHIFT.map((x, i) => new pd.Camera('cam' + i, [[g.F, 0, g.CX], [0, g.F, g.CY], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [x, 0, 0], [g.W, g.H]));
        const t = window.__t = { AS, E, M };
        t.build = () => {
            const s = new pd.Session(CAMS, new pd.Skeleton('mouse', NODES, []), ['track_0', 'track_1'], 'fixture');
            for (let f = 0; f < g.N; f++) {
                const fg = new pd.FrameGroup(f);
                for (const a of [1, 0]) for (const c of CAMS) fg.addInstance(c.name, new pd.Instance(NODES.map((n) => c.project([g.AT[a][0] + T[n][0] * g.SC, g.AT[a][1] + T[n][1] * g.SC, g.Z])), a, 'predicted', 1));
                s.addFrameGroup(fg);
            }
            Object.assign(AS.state, { sessions: [s], activeSessionIdx: 0, session: s, totalFrames: g.N, currentFrame: 0, fps: g.FPS, views: [], triangulationResults: new Map() });
            if (AS.timeline) { AS.timeline.setTotalFrames(g.N); AS.timeline.setData(s); }
        };
        /** The app's decoders on these files, as views. */
        t.open = async (files) => {
            (t.views || []).forEach((v) => v.decoder.close && v.decoder.close());
            t.views = [];
            for (const file of files) {
                const decoder = new V.OnDemandVideoDecoder({ cacheSize: 60, lookahead: 10 });
                await decoder.init(file);
                const name = file.name.replace(/\.mp4$/, '');
                t.views.push({ name, cameraName: name, decoder });
            }
            return t.views.map((v) => ({ mb: !!v.decoder._mbBackend, n: v.decoder.samples.length }));
        };
        /** The identity names animal 0 (the marked one) carries, with the frames of each. */
        t.marked = () => {
            const s = AS.state.session, out = {};
            for (const groups of s.instanceGroups.values()) for (const gr of groups) {
                if (gr.instances.get('cam0').trackIdx !== 0) continue;
                const nm = s.identities.find((i) => i.id === gr.identityId).name;
                out[nm] = (out[nm] || 0) + 1;
            }
            return out;
        };
        /** Track All on a fresh session, the tail marks belonging to `name` ('' = no pass). Views only while it runs: nothing is on screen here. */
        t.trackAll = async (name) => {
            t.build();
            tr.setTrackerNumAnimals(2); tr.setTailMarkedIdentity(name || null);
            AS.state.views = t.views;
            await tr.trackAll();
            AS.state.views = [];
            const box = document.getElementById('trackSummaryTailMarks'), note = box ? box.textContent : '';
            const close = document.getElementById('trackSummaryClose'); if (close) close.click();
            return { marked: t.marked(), status: document.getElementById('statusText').textContent, note, unreadable: t.views[1].decoder.fileUnreadable };
        };
        /** The image check as the menu runs it, with a stand-in model (each crop's mean and a few pixels). */
        t.imageCheck = async (opts) => {
            const vecs = {}; let crops = 0;
            const model = async (data, n) => {
                const S = data.length / n; crops += n;
                return Array.from({ length: n }, (q, c) => { let m = 0; for (let i = 0; i < S; i++) m += data[c * S + i];
                    return Float32Array.from({ length: 32 }, (q2, d) => d ? data[c * S + d * 1601] : m / S); });
            };
            AS.state.views = t.views;
            const res = (await M.runIdSwitchChecks({ image: true, inject: { createEmbedder: async (s, o) => {
                const e = await E.createImageEmbedder(s, Object.assign({}, o, { model, maxViewsPerAnimal: 0 }, opts)), get = e.getEmbeddings;
                e.getEmbeddings = async (f, items) => { const out = await get(f, items);
                    out.forEach((l, i) => l.forEach((x) => { vecs[f + '|' + items[i].group.identityId + '|' + x.camera] = Array.from(x.vector).join(); })); return out; };
                return e;
            } } })).image;
            AS.state.views = [];
            const st = AS.state.session._idSwitch, kept = st && st.results.image;
            return { ok: res.ok, n: res.crops, model: crops, vecs, kept: !!kept, same: !!kept && kept === t.earlier, status: document.getElementById('statusText').textContent,
                cached: E.embeddingCacheInfo().entries, unreadable: t.views[1].decoder.fileUnreadable };
        };
        t.healthy = async () => { while (t.views[1].decoder.fileUnreadable) await new Promise((r) => setTimeout(r, 100)); };
    }, { N, FPS, W, H, SC, Z, F, CX, CY, SHIFT, AT, TTI, TAIL1 });
    const open = async (files) => {
        await page.setInputFiles('#__files', files);
        return page.evaluate(() => window.__t.open([...document.getElementById('__files').files]));
    };
    const drop = (at, ms = 0) => page.evaluate((d) => { window.__drop = Object.assign({ armed: true }, d); }, { at, ms });
    const back = async () => { show(); await page.evaluate(() => window.__t.healthy()); };
    const sec = (s) => console.log('\n' + s);
    // cam1's video can't be read from about frame N: where the file went away is that share of the way into the video
    const saysWhere = (text, at) => {
        const m = /cam1's video can't be read from about frame ([\d,]+) on/.exec(text), f = m ? +m[1].replace(/,/g, '') : NaN;
        return f > N * (at - 0.2) && f < N * (at + 0.2);
    };

    sec('1. Both files readable');
    const opened = await open(videos);
    check(opened.every((v) => v.mb && v.n === N), 'both videos open with the frame-accurate decoder', opened);
    const tracked = await page.evaluate(() => window.__t.trackAll(''));
    const own = Object.keys(tracked.marked)[0], other = own === 'id_0' ? 'id_1' : 'id_0';
    check(Object.keys(tracked.marked).length === 1, `as tracked, the marked animal is ${own} throughout`, tracked.marked);
    const whole = await page.evaluate((n) => window.__t.trackAll(n), other);
    check(whole.marked[other] === N && /tail marks on id_\d \(1 stretch relabelled\)/.test(whole.status), `the tail-mark pass puts it on ${other}: "${whole.status.slice(0, 160)}"`, whole);

    sec('2. A file goes away during the tail-mark pass');
    await drop(0.7);
    const gone = await page.evaluate((n) => window.__t.trackAll(n), other);
    check(away() && gone.unreadable, 'the file went away during the pass', gone);
    check(/tail marks not used: failed — cam1's video/.test(gone.status) && saysWhere(gone.status, 0.7), `the status says so: "${gone.status.slice(0, 260)}"`, gone);
    check(saysWhere(gone.note, 0.7), `and the summary: "${gone.note}"`, gone.note);
    check(gone.marked[own] === N, 'the labels stay as tracked', gone.marked);
    await back();

    sec('3. A file goes away during the image check');
    await page.evaluate(() => { window.__t.E.clearEmbeddingCache(); });
    await drop(0.4);
    const img = await page.evaluate(() => window.__t.imageCheck());
    check(away() && img.unreadable, 'the file went away during the check', { ...img, vecs: 0 });
    check(!img.ok && /^Check ID Switches \(images\): failed — cam1's video/.test(img.status) && saysWhere(img.status, 0.4), `the status says it failed: "${img.status}"`, { ...img, vecs: 0 });
    check(!img.kept, 'no result is kept');
    await back();
    const again = await page.evaluate(() => window.__t.imageCheck());
    const plain = await page.evaluate(() => window.__t.imageCheck({ cache: false }));
    check(plain.ok && plain.n > 100 && again.ok && again.n === plain.n, `the file is back: the check reads the whole video (${again.n} crops, ${plain.n} with no cache): "${again.status}"`, { ok: again.ok, n: again.n });
    check(img.cached > 0 && img.cached < plain.n && again.model === plain.n - img.cached, `it reuses the ${img.cached} crops cut before the file went, and embeds the other ${again.model}`);
    check(JSON.stringify(Object.entries(again.vecs).sort()) === JSON.stringify(Object.entries(plain.vecs).sort()), 'with every crop\'s embedding the same as in a run with no cache');
    await page.evaluate(() => { const t = window.__t; t.earlier = t.AS.state.session._idSwitch.results.image; });
    await drop(0.4);
    const later = await page.evaluate(() => window.__t.imageCheck({ cache: false }));
    check(!later.ok && /failed — cam1's video/.test(later.status) && later.same, 'it goes away again: failed, and the earlier result is still the one kept', { ...later, vecs: 0 });
    await back();

    sec('4. A file gone for a second');
    await drop(0.4, 1000);
    const blink = await page.evaluate(async () => { const r = await window.__t.imageCheck({ cache: false }); return Object.assign(r, { armed: window.__drop.armed }); });
    check(!blink.armed && blink.ok && blink.n === plain.n, `the check reads the whole video (${blink.n} crops)`, { ...blink, vecs: 0 });

    sec('5. A damaged video');
    // overwrite two packets: one in the middle of a keyframe interval, one keyframe
    const MID = 20 * GOP + 15, KEY = 40 * GOP;
    const where = await page.evaluate(async (list) => {
        const buf = await document.getElementById('__files').files[1].arrayBuffer(), mp4 = window.MP4Box.createFile();
        buf.fileStart = 0;
        const info = new Promise((r) => { mp4.onReady = r; });
        mp4.appendBuffer(buf); mp4.flush();
        const track = (await info).videoTracks[0].id, s = mp4.getTrackSamplesInfo(track);
        return list.map((i) => ({ offset: s[i].offset, size: s[i].size, key: s[i].is_sync }));
    }, [MID, KEY]);
    check(!where[0].key && where[1].key, `packets ${MID} (not a keyframe) and ${KEY} (a keyframe) overwritten`, where);
    const bytes = fs.readFileSync(videos[1]);
    where.forEach((p) => bytes.fill(0xff, p.offset, p.offset + p.size));
    const damaged = path.join(tmp, 'damaged', 'cam1.mp4');
    fs.mkdirSync(path.dirname(damaged)); fs.writeFileSync(damaged, bytes);
    const read = (files) => open(files).then(() => page.evaluate(async ({ N }) => {
        const t = window.__t, dec = t.views[1].decoder, frames = Array.from({ length: N / 5 }, (v, i) => 5 * i);
        const r = t.E.streamingReader(dec, frames, frames, await t.E.unreferencedSkipper(dec), { skipped: 0 }), out = {};
        for (const f of frames) {
            let p = null;
            try { p = await r.get(f); } catch (e) { /* not this one */ }
            if (!p) { out[f] = null; continue; }
            const b = new Uint8Array(p.allocationSize()); await p.copyTo(b); p.close();
            let h = 0x811c9dc5; for (let i = 0; i < b.length; i += 7) h = Math.imul(h ^ b[i], 16777619) >>> 0;
            out[f] = h;
        }
        r.close();
        return out;
    }, { N }));
    const good = await read(videos), bad = await read([videos[0], damaged]);
    const all = Object.keys(good).map(Number);
    const missing = all.filter((f) => bad[f] === null), wrong = all.filter((f) => bad[f] !== null && bad[f] !== good[f]);
    const needs = all.filter((f) => (f >= MID && f < 21 * GOP) || (f >= KEY && f < KEY + GOP));
    check(all.every((f) => good[f] !== null) && new Set(Object.values(good)).size === all.length, `healthy: ${all.length} frames, every picture different`);
    check(JSON.stringify(missing) === JSON.stringify(needs), `damaged: only the ${needs.length} frames that need those packets are missing`, { missing: missing.length, first: missing.slice(0, 12), needs });
    check(wrong.length === 0, 'every other picture is the healthy video\'s', wrong.slice(0, 12));
    const dmg = await page.evaluate(() => window.__t.imageCheck({ cache: false, keyframes: false }));
    await open(videos);
    const sound = await page.evaluate(() => window.__t.imageCheck({ cache: false, keyframes: false }));
    const lost = Object.keys(sound.vecs).filter((k) => !(k in dmg.vecs)), at = lost.map((k) => +k.split('|')[0]);
    check(dmg.ok && sound.ok && lost.every((k) => /cam1$/.test(k)) && at.every((f) => needs.some((n) => n >= f - 4 && n <= f + 4)) && Object.keys(dmg.vecs).some((k) => +k.split('|')[0] > KEY + GOP && /cam1$/.test(k)),
        `the image check runs to the end of the damaged video, without the ${lost.length} crops of its damaged frames (of ${sound.n})`, { ok: dmg.ok, n: dmg.n, sound: sound.n, lost: lost.slice(0, 10), status: dmg.status });
} catch (e) {
    console.error(e);
    fails++;
} finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `\nFAILED: ${fails}` : '\nAll passed.');
process.exit(fails ? 1 : 0);
