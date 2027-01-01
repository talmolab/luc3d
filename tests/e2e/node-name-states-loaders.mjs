/**
 * node-name-states-loaders.mjs — every way of opening a project keeps which nodes of a
 * user pose are not yet touched (`Instance.isUntouched`, red names; SLEAP's per-point
 * `complete = 0`), and File ▸ Save writes them back.
 *
 * #612 read the flag in the typed reader (`slp-read.js`) and the lazy store, but the raw
 * worker (`loading/slp-import-worker.js`) never passed it on. That worker is what the
 * per-camera folder reads every camera with on its eager route (the recommended load
 * mode, for any folder below the lazy limit), and what a single `.slp` falls back to.
 * There every placed node read as touched (green), and the next save wrote it so: a
 * file's unchecked nodes were lost with no word. File ▸ Add SLP's merge and the project
 * JSON dropped it too.
 *
 * Fixtures (sleap-io.js, in the page): `side.slp` (video side.mp4 + other.mp4) and
 * `back.slp` (back.mp4, its skeleton's nodes in the reverse order), as a per-camera
 * folder; `project.slp`, the same poses as one plain SLEAP file (a camera per video);
 * `add.slp`, one more pose for File ▸ Add SLP. Each user pose is known by its nose's x;
 * its untouched nodes are given by NAME, so a camera read in another node order is
 * checked on the right node.
 *
 *  A. Per-camera folder, eager (raw worker, columnar): poses on the camera's own video,
 *     a camera on another node order, a pose on another video (kept, not shown).
 *  B. Per-camera folder, lazy.
 *  C. Single `.slp`: eager, lazy, and the raw worker's fallback.
 *  D. Folder with one `.slp`: typed reader, and the raw worker's fallback.
 *  E. File ▸ Add SLP, onto an eager and a lazy project.
 *  F. Project JSON (File ▸ Save Project), reopened.
 * For each: the untouched nodes after the open, and the `complete` flags File ▸ Save writes.
 * Fails on main: A, C-raw, D-raw, E-eager and F read or save every placed node complete.
 *
 * Run: node tests/e2e/node-name-states-loaders.mjs   (serves the app itself via tests/e2e/lib/harness.mjs)
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
let fails = 0;
const J = (x) => JSON.stringify(x);
const check = (c, m, got) => {
    console.log((c ? '  ✓ ' : '  ✗ ') + m + (!c && got !== undefined ? ' — got ' + J(got) : ''));
    if (!c) fails++;
    stallGuard.refresh();
};

const server = await startServer(REPO);
const BASE = `http://localhost:${server.port}/index.html`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'node-states-loaders-'));
const browser = await launchBrowser();
// `page.evaluate` has no timeout: a step waiting on a prompt nobody answers would sit
// silent for good. Closing the browser fails that step.
const stallGuard = setTimeout(() => { console.log('\nStuck: no check for 4 minutes'); browser.close(); }, 4 * 60 * 1000);
stallGuard.unref();

// The poses, by nose x: [video, frame, untouched node names]. Predictions (nose 160)
// carry no flag LUC3D reads.
const SIDE = { 100: ['side.mp4', 0, ['nose', 'tail']], 120: ['side.mp4', 0, []] };
const BACK = { 101: ['back.mp4', 0, ['nose']] };
const OTHER = { 170: ['other.mp4', 0, ['tail']] };       // in side.slp, on a video no camera has
// On its own video: File ▸ Add SLP adds nothing for a one-video file whose video the session
// already has (it would make a one-camera session two-camera; import-export/slp-import.js).
const ADDED = { 130: ['added.mp4', 1, ['neck']] };

async function newAppPage() {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page.goto(BASE);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });
    await page.evaluate(({ SIDE, BACK, OTHER, ADDED }) => {
        const SIO = window.SleapIO;
        const h5url = () => new URL('lib/h5wasm/h5wasm.iife.js', document.baseURI).href;
        const NODES = ['nose', 'neck', 'tail'];
        // A pose's points, nose at x, in the skeleton's own node order.
        const points = (skel, x, untouched) => skel.nodeNames.map((n) => {
            const k = NODES.indexOf(n);
            return { xy: [x + 10 * k, 50 + 20 * k], visible: true, complete: !untouched.includes(n), name: n };
        });
        // One .slp: `poses` = {noseX: [video, frame, untouched]}, plus a prediction at 160 on
        // the first video's frame 0 when `pred`.
        window.__mk = async (poses, { order = NODES, videos, pred = false } = {}) => {
            const skel = new SIO.Skeleton({ nodes: order, edges: [[order[0], order[1]], [order[1], order[2]]], name: 'mouse' });
            const vids = new Map(videos.map(v => [v, new SIO.Video({ filename: v, shape: [10, 64, 64, 1], openBackend: false })]));
            const frames = new Map();
            const frameOf = (v, f) => {
                const key = v + '|' + f;
                if (!frames.has(key)) frames.set(key, new SIO.LabeledFrame({ video: vids.get(v), frameIdx: f, instances: [] }));
                return frames.get(key);
            };
            for (const [x, [v, f, untouched]] of Object.entries(poses)) {
                frameOf(v, f).instances.push(new SIO.Instance({ points: points(skel, Number(x), untouched), skeleton: skel }));
            }
            if (pred) {
                frameOf(videos[0], 0).instances.push(new SIO.PredictedInstance({
                    points: points(skel, 160, []).map(p => ({ ...p, score: 0.9 })), skeleton: skel, score: 0.9 }));
            }
            const labels = new SIO.Labels({ labeledFrames: [...frames.values()], videos: [...vids.values()], skeletons: [skel] });
            return await SIO.saveSlpToBytes(labels);
        };
        window.__fixtures = async () => ({
            side: await window.__mk({ ...SIDE, ...OTHER }, { videos: ['side.mp4', 'other.mp4'], pred: true }),
            back: await window.__mk(BACK, { videos: ['back.mp4'], order: ['tail', 'neck', 'nose'] }),
            project: await window.__mk({ ...SIDE, ...BACK }, { videos: ['side.mp4', 'back.mp4'], pred: true }),
            add: await window.__mk(ADDED, { videos: ['added.mp4'] }),
        });
        // Each user pose's untouched node NAMES in the open project, by nose x.
        window.__states = async () => {
            const s = window.__lucid.state.session;
            if (s.lazyLoader) {
                const tri = await import('/pose/triangulation.js');
                for (const f of [0, 1]) await tri.ensureLazyFrameData(f);
            }
            const names = s.skeleton.nodeNames || s.skeleton.nodes;
            const nose = names.indexOf('nose');
            const out = {};
            const add = (inst) => {
                if (!inst || inst.type !== 'user' || !inst.hasPoint(nose)) return;
                out[Math.round(inst.getX(nose))] = (inst.untouchedNodes() || []).map(k => names[k]).sort();
            };
            for (const [, fg] of s.frameGroups) {
                for (const [, l] of fg.instances) for (const i of l) add(i);
                for (const [, l] of fg.unlinkedInstances) for (const u of l) add(u.instance);
            }
            for (const [, gs] of s.instanceGroups) for (const g of gs) for (const [, m] of g.instances) add(m);
            return out;
        };
        // A saved file's not-complete node names of every user pose, by nose x.
        window.__flags = async (bytes) => {
            const labels = await SIO.readSlpStreaming(new File([bytes], 'r.slp'), { lazy: false, openVideos: false, h5wasmUrl: h5url() });
            const out = {};
            for (const lf of labels.labeledFrames) for (const inst of lf.instances) {
                if (inst instanceof SIO.PredictedInstance) continue;
                const nose = inst.points.find(p => p.name === 'nose');
                out[Math.round(nose.xy[0])] = inst.points.filter(p => !p.complete).map(p => p.name).sort();
            }
            return out;
        };
        /** File ▸ Save's bytes, through `quickSave` and a stand-in for the picked file. */
        window.__saveBytes = async () => {
            const { state } = window.__lucid;
            const chunks = [];
            state.slpFileHandle = {
                createWritable: async () => ({
                    write: async (c) => { chunks.push(new Uint8Array(c.buffer ? c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) : c)); },
                    close: async () => {},
                    abort: async () => {},
                }),
            };
            await (await import('/import-export/save-load.js')).quickSave();
            state.slpFileHandle = null;
            const status = document.getElementById('statusText').textContent;
            if (!/^Saved/.test(status)) throw new Error('save: ' + status);
            const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
            let o = 0;
            for (const c of chunks) { out.set(c, o); o += c.length; }
            return out;
        };
        /** File ▸ Save Project's JSON text. */
        window.__saveJson = async () => {
            const orig = URL.createObjectURL;
            let blob = null;
            URL.createObjectURL = b => { blob = b; return orig.call(URL, b); };
            try { (await import('/import-export/save-load.js')).saveProject(); } finally { URL.createObjectURL = orig; }
            if (!blob) throw new Error('saveProject wrote nothing: ' + document.getElementById('statusText').textContent);
            return await blob.text();
        };
    }, { SIDE, BACK, OTHER, ADDED });
    return page;
}

// Fixture bytes, made once in a page and handed to each test page.
let FIX;
{
    const p = await newAppPage();
    FIX = await p.evaluate(async () => {
        const f = await window.__fixtures();
        const b64 = (u) => { let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768)); return btoa(s); };
        return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, b64(v)]));
    });
    await p.close();
    for (const [k, v] of Object.entries(FIX)) fs.writeFileSync(path.join(tmp, k + '.slp'), Buffer.from(v, 'base64'));
}
const putFixtures = (page) => page.evaluate((fx) => {
    window.__fx = Object.fromEntries(Object.entries(fx).map(([k, v]) => [k, Uint8Array.from(atob(v), c => c.charCodeAt(0))]));
}, FIX);

// Ends in `undefined`: a promise as the last value would wait on the load, which waits on
// `settle` for its prompts.
const startLoad = (page, fn) => page.evaluate(`window.__done = false; (${fn})().then(() => { window.__done = true; }, e => { window.__done = 'ERR ' + (e && e.stack || e); }); undefined`);

/** Answer the prompts a load puts up, until `window.__done` is set. */
async function settle(page, what) {
    let done = false;
    for (const end = Date.now() + 180000; Date.now() < end && !done;) {
        const s = await page.evaluate(() => {
            const shown = [...document.querySelectorAll('button')].filter(x => x.offsetParent);
            // No videos here, so a load waits on the Missing Video Files popup.
            const b = shown.find(x => (x.textContent || '').trim() === 'Continue')
                || shown.find(x => /^(Skip|Later|Cancel|Not now)$/i.test((x.textContent || '').trim()));
            if (b) { b.click(); return { done: false }; }
            return { done: window.__done, prompt: !!document.getElementById('videoSelectOverlay') };
        });
        if (s.prompt) await page.keyboard.press('Escape');
        done = s.done;
        if (!done) await page.waitForTimeout(100);
    }
    if (done !== true) throw new Error(what + ': did not finish: ' + done);
}

const typedReaderOff = page => page.evaluate(() => {
    window.__typedReader = window.SleapIO.readSlpStreaming;
    window.SleapIO.readSlpStreaming = async () => { throw new Error('typed reader off, for this test'); };
});
const typedReaderOn = page => page.evaluate(() => { if (window.__typedReader) window.SleapIO.readSlpStreaming = window.__typedReader; });

function pickFolderOnce(page, name) {
    const dir = fs.mkdtempSync(path.join(tmp, 'folder-'));
    fs.copyFileSync(path.join(tmp, name + '.slp'), path.join(dir, 'project.slp'));
    page.once('filechooser', fc => fc.setFiles(dir));
}

/** The per-camera folder, through the real loader; `lazy` pads each file past the lazy limit. */
const openPerCamera = (lazy) => `async () => {
    const loader = await import('/loading/session-loader.js');
    const tri = await import('/pose/triangulation.js');
    const pad = ${lazy} ? [new Blob([new Uint8Array(tri.LAZY_SLP_THRESHOLD + (1 << 20))])] : [];
    const mk = (bytes, rel) => { const f = new File([bytes].concat(pad), rel.split('/').pop()); Object.defineProperty(f, 'webkitRelativePath', { value: rel }); return f; };
    await loader.handleLoadSessionFolderPerCamera([mk(window.__fx.side, 'root/side/side.slp'), mk(window.__fx.back, 'root/back/back.slp')], false, null);
}`;
const openFile = (how) => how === 'lazy'
    ? `async () => { await (await import('/loading/session-loader.js')).handleLoadProjectSlpLazy(new File([window.__fx.project], 'project.slp')); }`
    : `async () => { await (await import('/import-export/slp-import.js')).handleLoadSlpFile(new File([window.__fx.project], 'project.slp')); }`;
const openFolderSingle = `async () => { await (await import('/loading/session-loader.js')).handleLoadSessionFolderSingleSlp(); }`;

async function open(route) {
    const page = await newAppPage();
    await putFixtures(page);
    if (route.raw) await typedReaderOff(page);
    if (route.kind === 'percam') await startLoad(page, openPerCamera(route.lazy));
    else if (route.kind === 'file') await startLoad(page, openFile(route.lazy ? 'lazy' : 'eager'));
    else { pickFolderOnce(page, 'project'); await startLoad(page, openFolderSingle); }
    await settle(page, route.name);
    await typedReaderOn(page);
    return page;
}

const names = (want) => Object.fromEntries(Object.entries(want).map(([x, v]) => [x, [...v[2]].sort()]));
const shown = (got, want) => Object.keys(want).every(x => J(got[x]) === J(names(want)[x]));
const saved = shown;

async function checkSave(page, label, want) {
    const bytes = await page.evaluate(() => window.__saveBytes().then(b => Array.from(b)));
    const f = await page.evaluate(b => window.__flags(new Uint8Array(b)), bytes);
    check(saved(f, want), `${label}: File ▸ Save writes the same nodes not complete`, { got: f, want: names(want) });
}

try {
    const ROUTES = [
        { name: 'A. per-camera folder, eager', kind: 'percam', lazy: false, want: { ...SIDE, ...BACK }, kept: OTHER },
        { name: 'B. per-camera folder, lazy', kind: 'percam', lazy: true, want: { ...SIDE, ...BACK }, kept: OTHER },
        { name: 'C1. single .slp, eager', kind: 'file', lazy: false, want: { ...SIDE, ...BACK } },
        { name: 'C2. single .slp, lazy', kind: 'file', lazy: true, want: { ...SIDE, ...BACK } },
        { name: 'C3. single .slp, the raw worker', kind: 'file', raw: true, want: { ...SIDE, ...BACK } },
        { name: 'D1. folder with one .slp', kind: 'folder', want: { ...SIDE, ...BACK } },
        { name: 'D2. folder with one .slp, the raw worker', kind: 'folder', raw: true, want: { ...SIDE, ...BACK } },
    ];
    for (const route of ROUTES) {
        console.log(route.name);
        const page = await open(route);
        const lazy = await page.evaluate(() => !!window.__lucid.state.session.lazyLoader);
        check(lazy === !!route.lazy, `opened ${route.lazy ? 'lazy' : 'eager'}`, lazy);
        const st = await page.evaluate(() => window.__states());
        check(shown(st, route.want), 'each user pose has its untouched nodes (red names)', { got: st, want: names(route.want) });
        check(!route.kept || !(170 in st), 'the pose on a video no camera has is not shown', st);
        await checkSave(page, 'saved', { ...route.want, ...(route.kept || {}) });
        await page.close();
    }

    // ---- E. File ▸ Add SLP ----
    for (const lazy of [false, true]) {
        console.log(`E. File ▸ Add SLP onto ${lazy ? 'a lazy' : 'an eager'} project`);
        const page = await open({ name: 'E', kind: 'file', lazy });
        page.once('filechooser', fc => fc.setFiles(path.join(tmp, 'add.slp')));
        await startLoad(page, `async () => { await (await import('/import-export/slp-import.js')).handleAddSlp(); }`);
        await settle(page, 'Add SLP');
        const st = await page.evaluate(() => window.__states());
        const want = { ...SIDE, ...BACK, ...ADDED };
        check(shown(st, want), 'the added pose has its untouched node, and the others keep theirs', { got: st, want: names(want) });
        await checkSave(page, 'saved', want);
        await page.close();
    }

    // ---- F. project JSON ----
    console.log('F. File ▸ Save Project (JSON), reopened');
    {
        const page = await open({ name: 'F', kind: 'file', lazy: false });
        const json = await page.evaluate(() => window.__saveJson());
        await page.close();
        const p2 = await newAppPage();
        await p2.evaluate((text) => { window.__json = text; }, json);
        await startLoad(p2, `async () => { await (await import('/import-export/save-load.js')).handleLoadProject(new File([window.__json], 'project.mvgui.json')); }`);
        await settle(p2, 'project JSON');
        const st = await p2.evaluate(() => window.__states());
        const want = { ...SIDE, ...BACK };
        check(shown(st, want), 'each user pose has its untouched nodes', { got: st, want: names(want) });
        await checkSave(p2, 'saved as .slp', want);
        await p2.close();
    }
} catch (e) {
    console.log('  ✗ ' + (e && e.stack || e));
    fails++;
} finally {
    clearTimeout(stallGuard);
    await browser.close().catch(() => {});
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fails === 0 ? '\nPASS' : `\nFAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
