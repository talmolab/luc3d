/**
 * camera-prefix-video-match.mjs — a camera whose name begins another camera's
 * (`back` / `backL` / `backR`) gets its own video and its own poses, on every
 * path that matches a video, or a name, to a camera.
 *
 * Reported on a real 8-camera cage (back, backL, mid, midL, side, sideL, top,
 * topL; videos `<camera>-<timestamp>-0000_h265_CRF12_denoised.mp4`): File ▸
 * Load Single Session Folder gave camera `back` the `backL` video and loaded 4
 * views of 8. The matchers took the FIRST camera whose name was anywhere in the
 * video's name (`back` is in `backL-…` too), so the answer depended on which
 * camera, or which video, happened to be listed first
 * (`pose/camera-name-match.js` has the rule they now share).
 *
 * Each camera's video has its own size and its poses their own x, so every
 * check names which file and which poses landed on which camera. Every loader
 * runs twice, with the cameras listed back-first and backL-first: the answer
 * must not depend on the order.
 *  1. File ▸ Load Single Session Folder: project.slp + videos/ (the report).
 *  2. The same loader with a plain SLEAP .slp beside calibration.toml: the
 *     .slp's videos go to the calibration's cameras by their file names.
 *  3. File ▸ Load SLP, the videos picked one by one.
 *  4. File ▸ Add SLP, the videos picked one by one.
 *  5. File ▸ Load Calibration renames a plain file's 2D (its cameras are named
 *     after its videos) onto the calibration's cameras.
 *  6. A lazily reopened project's videos (`attachVideosForLazyReopen`), one
 *     flat folder: by name, and by the file names the project references.
 *  7. File ▸ Load Videos (`autoAssignVideosToCameras`): a video named exactly
 *     after a camera keeps it, whatever was listed before it.
 *
 * Negative control: on the pre-fix build every section fails in at least one
 * of its orders.
 *
 * Run: node tests/e2e/camera-prefix-video-match.mjs   (serves the app itself)
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const server = await startServer(repoRoot);
const PORT = server.port;

let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

// The cameras, each with its video (named as the cage's are), the video's
// size, and the x its poses sit at.
const CAMS = ['back', 'backL', 'backR'];
const SPEC = {
    back: { file: 'back-10072022145417-0000_h265_CRF12_denoised.mp4', w: 320, h: 240, n: 8, x: 100 },
    backL: { file: 'backL-10072022145413-0000_h265_CRF12_denoised.mp4', w: 336, h: 256, n: 10, x: 200 },
    backR: { file: 'backR-10072022145415-0000_h265_CRF12_denoised.mp4', w: 352, h: 272, n: 12, x: 300 },
};
// The two orders every loader runs in.
const ORDERS = { 'back first': ['back', 'backL', 'backR'], 'backL first': ['backL', 'back', 'backR'] };
const slug = (label) => label.replace(/\W+/g, '-');
const EXPECTED_VIEWS = CAMS.map(c => c + ':' + SPEC[c].w + 'x' + SPEC[c].h).join(', ');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-cam-prefix-'));

function calibrationToml(order) {
    return order.map((cn, i) => '[cam_' + i + ']\nname = "' + cn + '"\nsize = [320, 240]\n'
        + 'matrix = [[600.0, 0.0, 160.0], [0.0, 600.0, 120.0], [0.0, 0.0, 1.0]]\n'
        + 'distortions = [0.0, 0.0, 0.0, 0.0, 0.0]\n'
        + 'rotation = [0.0, ' + (0.2 * CAMS.indexOf(cn)) + ', 0.0]\n'
        + 'translation = [' + (15 * CAMS.indexOf(cn)) + ', 0.0, 0.0]\n\n').join('')
        + '[metadata]\n';
}

/** Write `bytes` to `rel` under the folder `dirName`; returns the path. */
function writeAt(dirName, rel, bytes) {
    const p = path.join(tmpRoot, dirName, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, bytes);
    return p;
}

/** Every camera's poses sit at its own x (frame 0). */
function posesOnOwnCameras(xs) {
    return CAMS.every(c => Array.isArray(xs[c]) && xs[c].length > 0 && xs[c].every(x => x === SPEC[c].x));
}

/** Each camera's video entry names that camera's file, once. */
function boundToOwnFiles(bound) {
    return CAMS.every(c => bound.filter(b => b.startsWith(c + '<-')).length === 1
        && bound.includes(c + '<-' + SPEC[c].file));
}

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errs = [];
    page.on('pageerror', e => errs.push(String(e).slice(0, 300)));
    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });

    // ---- fixtures, built in the page ----
    const fx = await page.evaluate(async ({ CAMS, SPEC, ORDERS }) => {
        const enc = await import('/ui/video-encode.js');
        const fio = await import('/import-export/file-io.js');
        const pd = await import('/pose/pose-data.js');
        const S = window.SleapIO;
        const b64 = (u8) => {
            let s = ''; const C = 0x8000;
            for (let o = 0; o < u8.length; o += C) s += String.fromCharCode.apply(null, u8.subarray(o, o + C));
            return btoa(s);
        };
        async function makeMp4({ w, h, n }) {
            const canvas = document.createElement('canvas');
            canvas.width = w; canvas.height = h;
            const cx = canvas.getContext('2d');
            const wr = await enc.createMp4Writer({ canvas, width: w, height: h, fps: 10, bitrate: 300000, frameCount: n, keyFrameEveryFrames: 4 });
            for (let i = 0; i < n; i++) { cx.fillStyle = 'rgb(' + (6 * i) + ',50,90)'; cx.fillRect(0, 0, w, h); await wr.addFrame(i); }
            return new Uint8Array(await (await wr.finish()).blob.arrayBuffer());
        }
        const out = { videos: {}, project: {}, plain: {}, plainSuffixed: {} };
        for (const c of CAMS) out.videos[c] = b64(await makeMp4(SPEC[c]));

        // A calibrated LUC3D project, cameras in `order`, each camera's poses at its x.
        const K = [[600, 0, 160], [0, 600, 120], [0, 0, 1]];
        for (const [label, order] of Object.entries(ORDERS)) {
            const cams = order.map(n => new pd.Camera(n, K, [0, 0, 0, 0, 0],
                [0, 0.2 * CAMS.indexOf(n), 0], [15 * CAMS.indexOf(n), 0, 0], [320, 240]));
            const s = new pd.Session(cams, new pd.Skeleton('sk', ['a', 'b'], [[0, 1]]), ['t0'], 'cage');
            for (let f = 0; f < 4; f++) {
                const fg = new pd.FrameGroup(f); s.addFrameGroup(fg);
                for (const c of order) fg.addInstance(c, new pd.Instance([[SPEC[c].x + f, 20], [SPEC[c].x + 10, 40]], 0, 'user', 1));
            }
            const labels = fio.buildSlpLabelsAllViews(s,
                order.map(c => ({ name: c, videoWidth: SPEC[c].w, videoHeight: SPEC[c].h, frameCount: SPEC[c].n })),
                order.map(c => ({ name: c, assignedCamera: c, videoPath: 'videos/' + SPEC[c].file })));
            out.project[label] = b64(await S.saveSlpToBytes(labels));
        }

        // A plain SLEAP file (no session): one video per camera, listed in
        // `order`, referenced as `/data/<name>.mp4`.
        const nodes = ['a', 'b'].map(n => new S.Node(n));
        const skeleton = new S.Skeleton({ nodes, edges: [new S.Edge(nodes[0], nodes[1])], name: 'sk' });
        const plain = async (order, nameOf) => {
            const videos = order.map(c => {
                const fn = '/data/' + nameOf(c) + '.mp4';
                const v = new S.Video({ filename: fn, backendMetadata: { type: 'MediaVideo', shape: [SPEC[c].n, SPEC[c].h, SPEC[c].w, 1], filename: fn }, openBackend: false });
                v.shape = [SPEC[c].n, SPEC[c].h, SPEC[c].w, 1];
                return v;
            });
            const lfs = [];
            order.forEach((c, vi) => {
                for (let f = 0; f < 4; f++) {
                    lfs.push(new S.LabeledFrame({ video: videos[vi], frameIdx: f, instances: [new S.PredictedInstance({
                        points: [{ xy: [SPEC[c].x + f, 20], visible: true, complete: true, score: 0.9 },
                            { xy: [SPEC[c].x + 10, 40], visible: true, complete: true, score: 0.9 }],
                        skeleton, score: 0.9,
                    })] }));
                }
            });
            return b64(await S.saveSlpToBytes(new S.Labels({ labeledFrames: lfs, videos, skeletons: [skeleton], tracks: [], sessions: [], provenance: {} })));
        };
        for (const [label, order] of Object.entries(ORDERS)) {
            out.plain[label] = await plain(order, c => c);
            out.plainSuffixed[label] = await plain(order, c => c + '-1007');
        }

        // What every section reads back: each view's size, each video's
        // camera, each camera's poses' x (frame 0).
        window.__tstRead = () => {
            const s = window.__lucid.state;
            const xs = {};
            const fg = s.session && s.session.frameGroups.get(0);
            if (fg) {
                for (const [cam, insts] of fg.instances) for (const inst of insts) (xs[cam] = xs[cam] || []).push(Math.round(inst.getX(0)));
                for (const [cam, uls] of fg.unlinkedInstances) for (const ul of uls) (xs[cam] = xs[cam] || []).push(Math.round(ul.instance.getX(0)));
            }
            const dims = (v) => {
                const vv = v.decoder && v.decoder.videoTrack && v.decoder.videoTrack.video;
                return (v.videoWidth || (vv && vv.width)) + 'x' + (v.videoHeight || (vv && vv.height));
            };
            return {
                views: s.views.map(v => v.name + ':' + dims(v)).sort().join(', '),
                bound: s.videoFiles.filter(vf => vf.file).map(vf => vf.assignedCamera + '<-' + vf.file.name).sort(),
                cameras: s.session ? s.session.cameras.map(c => c.name) : [],
                xs,
                status: (document.getElementById('statusText') || {}).textContent || '',
            };
        };
        // A hidden input the test fills, for loaders handed a File.
        const inp = document.createElement('input');
        inp.type = 'file'; inp.id = '__tstPick'; inp.multiple = true; inp.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(inp);
        return out;
    }, { CAMS, SPEC, ORDERS });
    const VIDEO_BYTES = Object.fromEntries(CAMS.map(c => [c, Buffer.from(fx.videos[c], 'base64')]));
    check(CAMS.every(c => VIDEO_BYTES[c].length > 0), 'fixtures: three videos; per order a project and two plain .slp files');

    async function resetPage() {
        await page.evaluate(async () => {
            const sl = await import('/import-export/save-load.js');
            sl.newProject(true);
        });
    }

    /**
     * Start `kind` (a load the page runs in the background), answer each of
     * its prompts with `answers` in turn, wait for it, and read the state.
     */
    async function runLoad(kind, answers) {
        // A file chooser the load opens at once must be waited for before it starts.
        if (answers[0] && answers[0].arm) answers[0].arm();
        await page.evaluate((k) => {
            window.__loadDone = false;
            (async () => {
                const picked = () => Array.from(document.getElementById('__tstPick').files);
                if (k === 'single') {
                    await (await import('/loading/session-loader.js')).handleLoadSessionFolderSingleSlp();
                } else if (k === 'loadslp') {
                    await (await import('/import-export/slp-import.js')).handleLoadSlpFile(picked()[0]);
                } else if (k === 'addslp') {
                    (await import('/loading/session-loader.js')).handleEmptySession();
                    await (await import('/import-export/slp-import.js')).handleAddSlp();
                } else if (k === 'calibration') {
                    await (await import('/loading/session-loader.js')).handleLoadCalibration();
                }
            })().then(() => { window.__loadDone = true; }, e => { window.__loadDone = 'ERR ' + (e && e.stack || e); });
        }, kind);
        for (const answer of answers) await answer();
        await page.waitForFunction(() => window.__loadDone !== false, null, { timeout: 90000 });
        const done = await page.evaluate(() => window.__loadDone);
        await page.waitForTimeout(150);
        const r = await page.evaluate(() => window.__tstRead());
        r.done = done;
        return r;
    }
    const chooseFiles = (paths) => {
        let waiting = null;
        const answer = async () => {
            const fc = await (waiting || page.waitForEvent('filechooser', { timeout: 30000 }));
            await fc.setFiles(paths);
        };
        answer.arm = () => { waiting = page.waitForEvent('filechooser', { timeout: 30000 }); };
        return answer;
    };
    const selectVideoFiles = (paths) => async () => {
        await page.waitForSelector('#videoSelectOverlay', { timeout: 30000 });
        const fcp = page.waitForEvent('filechooser', { timeout: 30000 });
        await page.click('#videoSelectOverlay >> text=Select Video Files');
        await (await fcp).setFiles(paths);
    };
    const continueWithoutVideo = () => async () => {
        await page.waitForSelector('#videoSelectOverlay', { timeout: 30000 });
        await page.keyboard.press('Escape');
    };
    const pickInto = async (paths) => { await page.setInputFiles('#__tstPick', paths); };
    function sectionChecks(r, label, opts = {}) {
        console.log('  measured:', JSON.stringify(r).slice(0, 700));
        check(r.done === true, `${label}: the load finished` + (r.done === true ? '' : ' — ' + String(r.done).slice(0, 300)));
        if (!opts.noVideos) {
            check(r.views === EXPECTED_VIEWS, `${label}: each camera's view shows its own video (${r.views})`);
            check(boundToOwnFiles(r.bound), `${label}: each camera's video entry names its own file, once`);
        }
        check(posesOnOwnCameras(r.xs), `${label}: each camera's poses are its own (${JSON.stringify(r.xs)})`);
    }

    console.log('\n1. File ▸ Load Single Session Folder: project.slp + videos/ (the report)');
    for (const [label, order] of Object.entries(ORDERS)) {
        await resetPage();
        const dir = 'single-' + slug(label);
        writeAt(dir, 'project.slp', Buffer.from(fx.project[label], 'base64'));
        for (const c of order) writeAt(dir, 'videos/' + SPEC[c].file, VIDEO_BYTES[c]);
        sectionChecks(await runLoad('single', [chooseFiles(path.join(tmpRoot, dir))]), label);
    }

    console.log('\n2. The same loader, a plain SLEAP .slp beside calibration.toml');
    for (const [label, order] of Object.entries(ORDERS)) {
        await resetPage();
        const dir = 'plaincal-' + slug(label);
        writeAt(dir, 'predictions.slp', Buffer.from(fx.plain[label], 'base64'));
        writeAt(dir, 'calibration.toml', Buffer.from(calibrationToml(CAMS)));
        for (const c of order) writeAt(dir, 'videos/' + SPEC[c].file, VIDEO_BYTES[c]);
        sectionChecks(await runLoad('single', [chooseFiles(path.join(tmpRoot, dir))]), label);
    }

    console.log('\n3. File ▸ Load SLP, the videos picked one by one');
    for (const [label, order] of Object.entries(ORDERS)) {
        await resetPage();
        const dir = 'loadslp-' + slug(label);
        await pickInto([writeAt(dir, 'predictions.slp', Buffer.from(fx.plain[label], 'base64'))]);
        const vids = order.map(c => writeAt(dir, 'picked/' + SPEC[c].file, VIDEO_BYTES[c]));
        sectionChecks(await runLoad('loadslp', [selectVideoFiles(vids)]), label);
    }

    console.log('\n4. File ▸ Add SLP, the videos picked one by one');
    for (const [label, order] of Object.entries(ORDERS)) {
        await resetPage();
        const dir = 'addslp-' + slug(label);
        const slp = writeAt(dir, 'predictions.slp', Buffer.from(fx.plain[label], 'base64'));
        const vids = order.map(c => writeAt(dir, 'picked/' + SPEC[c].file, VIDEO_BYTES[c]));
        sectionChecks(await runLoad('addslp', [chooseFiles([slp]), selectVideoFiles(vids)]), label);
    }

    console.log('\n5. File ▸ Load Calibration renames a plain file\'s 2D onto its cameras');
    for (const [label] of Object.entries(ORDERS)) {
        await resetPage();
        const dir = 'calib-' + slug(label);
        await pickInto([writeAt(dir, 'predictions.slp', Buffer.from(fx.plainSuffixed[label], 'base64'))]);
        const before = await runLoad('loadslp', [continueWithoutVideo()]);
        check(before.done === true && before.cameras.length === 3 && before.cameras.every(c => /-1007$/.test(c)),
            `${label}: the plain file opened with cameras named after its videos (${before.cameras.join(', ')})`);
        const cal = writeAt(dir, 'calibration.toml', Buffer.from(calibrationToml(CAMS)));
        const r = await runLoad('calibration', [chooseFiles([cal])]);
        sectionChecks(r, label, { noVideos: true });
    }

    console.log('\n6. A lazily reopened project\'s videos, one flat folder');
    for (const [label, order] of Object.entries(ORDERS)) {
        for (const refs of [false, true]) {
            await resetPage();
            const dir = 'lazy-' + slug(label);
            await pickInto(order.map(c => writeAt(dir, SPEC[c].file, VIDEO_BYTES[c])));
            const r = await page.evaluate(async ({ CAMS, SPEC, refs }) => {
                const pd = await import('/pose/pose-data.js');
                const loader = await import('/loading/session-loader.js');
                const AS = await import('/ui/app-state.js');
                const K = [[600, 0, 160], [0, 600, 120], [0, 0, 1]];
                const sess = new pd.Session(CAMS.map((n, i) => new pd.Camera(n, K, [0, 0, 0, 0, 0], [0, 0.2 * i, 0], [15 * i, 0, 0], [320, 240])),
                    new pd.Skeleton('sk', ['a', 'b'], [[0, 1]]), ['t0'], 'lazy');
                for (let f = 0; f < 2; f++) {
                    const fg = new pd.FrameGroup(f); sess.addFrameGroup(fg);
                    for (const c of CAMS) fg.addInstance(c, new pd.Instance([[SPEC[c].x + f, 20], [SPEC[c].x + 10, 40]], 0, 'user', 1));
                }
                AS.state.sessions = [sess]; AS.state.activeSessionIdx = 0; AS.state.session = sess;
                AS.state.videoFiles = []; AS.state.views = [];
                // Each picked file as a folder pick hands it over: in `cage/videos/`.
                const files = Array.from(document.getElementById('__tstPick').files).map(f => {
                    const g = new File([f], f.name, { type: 'video/mp4' });
                    Object.defineProperty(g, 'webkitRelativePath', { value: 'cage/videos/' + f.name });
                    return g;
                });
                const videos = new Map(refs ? CAMS.map(c => [c, { filename: '/data/cage/videos/' + SPEC[c].file }]) : []);
                let done = true;
                try { await loader.attachVideosForLazyReopen(sess, { videos }, files); } catch (e) { done = 'ERR ' + e; }
                const out = window.__tstRead();
                out.done = done;
                return out;
            }, { CAMS, SPEC, refs });
            sectionChecks(r, label + (refs ? ', with the referenced file names' : ', by name'));
        }
    }

    console.log('\n7. File ▸ Load Videos: a video named exactly after a camera keeps it');
    {
        const r = await page.evaluate(async () => {
            const pd = await import('/pose/pose-data.js');
            const loader = await import('/loading/session-loader.js');
            const AS = await import('/ui/app-state.js');
            const K = [[600, 0, 160], [0, 600, 120], [0, 0, 1]];
            const run = (names) => {
                AS.state.session = new pd.Session(['back', 'backL', 'backR'].map((n, i) =>
                    new pd.Camera(n, K, [0, 0, 0, 0, 0], [0, 0.2 * i, 0], [15 * i, 0, 0], [320, 240])),
                    new pd.Skeleton('sk', ['a', 'b'], [[0, 1]]), ['t0'], 'lv');
                AS.state.videoFiles = names.map(n => ({ name: n, assignedCamera: null }));
                loader.autoAssignVideosToCameras();
                return AS.state.videoFiles.map(vf => vf.name + '->' + vf.assignedCamera);
            };
            const out = {
                stems: run(['backL-1007', 'back-1007', 'backR-1007']),
                stemsOtherOrder: run(['back-1007', 'backL-1007', 'backR-1007']),
                exactSecond: run(['backL-1007', 'back']),
            };
            AS.state.videoFiles = []; AS.state.session = null;
            return out;
        });
        console.log('  measured:', JSON.stringify(r));
        check(r.stems.join(',') === 'backL-1007->backL,back-1007->back,backR-1007->backR',
            `stems, backL's first: each video to its own camera (${r.stems.join(', ')})`);
        check(r.stemsOtherOrder.join(',') === 'back-1007->back,backL-1007->backL,backR-1007->backR',
            `stems, back's first: the same (${r.stemsOtherOrder.join(', ')})`);
        check(r.exactSecond.join(',') === 'backL-1007->backL,back->back',
            `a video named "back", listed after backL's, still gets camera back (${r.exactSecond.join(', ')})`);
    }

    check(errs.length === 0, 'no page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
} finally {
    if (browser) await browser.close();
    server.kill();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

console.log(fails === 0 ? '\nPASS' : `\nFAIL: ${fails}`);
process.exit(fails === 0 ? 0 : 1);
