/**
 * add-slp-hidden-nodes.mjs — File ▸ Add SLP keeps which nodes the added file has placed
 * but not visible, and File ▸ Save writes them so.
 *
 * In a `.slp` a placed node with `visible = 0` is hidden on a user pose (SLEAP's hide,
 * LUC3D's right-click hide) and occluded on a prediction (the model's call). Every loader
 * reads it so: occluded, and on a user pose also hidden (`nulledNodes`), as
 * `nulledNodesFromOcclusion` / `fileNulledNodes` say. Add SLP onto an eager project
 * merged poses through `mergeSlpFramesIntoSession` (`import-export/slp-merge.js`), which
 * never applied the file's visibility: an added pose's hidden nodes came in shown, and
 * the next save wrote them visible, with no word. The lazy route puts the rows in the
 * store with their `visible` (`loading/lazy-store-rows.js`) and was right.
 *
 * Fixtures (sleap-io.js, in the page): `project.slp` (side.mp4 + back.mp4, nothing
 * hidden); `add.slp` (top.mp4, the session's node order): a user pose with `neck`
 * hidden, a prediction with `tail` not visible; `addrev.slp` (front.mp4, nodes in the
 * reverse order, so `nodeReorderMap` must move the flags with the points): a user pose
 * with `nose` hidden, a prediction with `tail` not visible. Each pose is known by its
 * nose x (positions are kept for a hidden node).
 *
 *  1. Eager project, Add SLP both files (typed reader); then 2. the same with the raw
 *     worker (`parseSlpForImport`'s fallback); 3. a lazy project.
 * For each: every pose's hidden and occluded nodes after the adds, the `visible` flags
 * File ▸ Save writes, and the same nodes again after the saved file is reopened.
 * Fails on main: 1 and 2 show the added poses with nothing hidden or occluded, and save
 * those nodes visible.
 *
 * Run: node tests/e2e/add-slp-hidden-nodes.mjs   (serves the app itself via tests/e2e/lib/harness.mjs)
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'add-slp-hidden-'));
const browser = await launchBrowser();
// `page.evaluate` has no timeout: a step waiting on a prompt nobody answers would sit
// silent for good. Closing the browser fails that step.
const stallGuard = setTimeout(() => { console.log('\nStuck: no check for 4 minutes'); browser.close(); }, 4 * 60 * 1000);
stallGuard.unref();

// The poses, by nose x: [video, frame, type, names of nodes placed but not visible].
const PROJECT = { 100: ['side.mp4', 0, 'user', []], 101: ['back.mp4', 0, 'user', []] };
const ADD = { 130: ['top.mp4', 1, 'user', ['neck']], 160: ['top.mp4', 1, 'pred', ['tail']] };
const ADDREV = { 140: ['front.mp4', 1, 'user', ['nose']], 165: ['front.mp4', 1, 'pred', ['tail']] };
const ALL = { ...PROJECT, ...ADD, ...ADDREV };

async function newAppPage() {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page.goto(BASE);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });
    await page.evaluate(({ PROJECT, ADD, ADDREV }) => {
        const SIO = window.SleapIO;
        const h5url = () => new URL('lib/h5wasm/h5wasm.iife.js', document.baseURI).href;
        const NODES = ['nose', 'neck', 'tail'];
        // A pose's points, nose at x, in the skeleton's own node order.
        const points = (skel, x, hidden, pred) => skel.nodeNames.map((n) => {
            const k = NODES.indexOf(n);
            const p = { xy: [x + 10 * k, 50 + 20 * k], visible: !hidden.includes(n), complete: true, name: n };
            return pred ? { ...p, score: 0.9 } : p;
        });
        const mk = async (poses, order = NODES) => {
            const skel = new SIO.Skeleton({ nodes: order, edges: [[order[0], order[1]], [order[1], order[2]]], name: 'mouse' });
            const vids = new Map();
            const frames = new Map();
            for (const [x, [v, f, type, hidden]] of Object.entries(poses)) {
                if (!vids.has(v)) vids.set(v, new SIO.Video({ filename: v, shape: [10, 64, 64, 1], openBackend: false }));
                const key = v + '|' + f;
                if (!frames.has(key)) frames.set(key, new SIO.LabeledFrame({ video: vids.get(v), frameIdx: f, instances: [] }));
                const pts = points(skel, Number(x), hidden, type === 'pred');
                frames.get(key).instances.push(type === 'pred'
                    ? new SIO.PredictedInstance({ points: pts, skeleton: skel, score: 0.9 })
                    : new SIO.Instance({ points: pts, skeleton: skel }));
            }
            const labels = new SIO.Labels({ labeledFrames: [...frames.values()], videos: [...vids.values()], skeletons: [skel] });
            return await SIO.saveSlpToBytes(labels);
        };
        window.__fixtures = async () => ({
            project: await mk(PROJECT),
            add: await mk(ADD),
            addrev: await mk(ADDREV, ['tail', 'neck', 'nose']),
        });
        // Every pose in the open project, by nose x: its type, hidden (nulled) and
        // occluded node NAMES, and whether each placed node kept its position.
        window.__states = async () => {
            const s = window.__lucid.state.session;
            if (s.lazyLoader) {
                const tri = await import('/pose/triangulation.js');
                for (const f of [0, 1]) await tri.ensureLazyFrameData(f);
            }
            const names = s.skeleton.nodeNames || s.skeleton.nodes;
            const out = {};
            const add = (inst) => {
                if (!inst) return;
                const nose = names.indexOf('nose');
                if (!inst.hasPoint(nose)) return;
                const x = Math.round(inst.getX(nose));
                const sel = (f) => names.map((n, k) => f(k) ? n : null).filter(Boolean).sort();
                out[x] = {
                    type: inst.type === 'predicted' ? 'pred' : 'user',
                    hidden: sel(k => inst.nulledNodes && inst.nulledNodes.has(k)),
                    occluded: sel(k => inst.isOccluded(k)),
                    placed: names.every((n, k) => inst.hasPoint(k)
                        && Math.round(inst.getX(k)) === x + 10 * ['nose', 'neck', 'tail'].indexOf(n)),
                };
            };
            for (const [, fg] of s.frameGroups) {
                for (const [, l] of fg.instances) for (const i of l) add(i);
                for (const [, l] of fg.unlinkedInstances) for (const u of l) add(u.instance);
            }
            for (const [, gs] of s.instanceGroups) for (const g of gs) for (const [, m] of g.instances) add(m);
            return out;
        };
        // A saved file's not-visible node names of every pose, by nose x.
        window.__flags = async (bytes) => {
            const labels = await SIO.readSlpStreaming(new File([bytes], 'r.slp'), { lazy: false, openVideos: false, h5wasmUrl: h5url() });
            const out = {};
            for (const lf of labels.labeledFrames) for (const inst of lf.instances) {
                const nose = inst.points.find(p => p.name === 'nose');
                out[Math.round(nose.xy[0])] = inst.points.filter(p => !p.visible).map(p => p.name).sort();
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
    }, { PROJECT, ADD, ADDREV });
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

const openBytes = (lazy, key) => lazy
    ? `async () => { await (await import('/loading/session-loader.js')).handleLoadProjectSlpLazy(new File([window.__fx.${key}], 'project.slp')); }`
    : `async () => { await (await import('/import-export/slp-import.js')).handleLoadSlpFile(new File([window.__fx.${key}], 'project.slp')); }`;

async function addSlp(page, name) {
    page.once('filechooser', fc => fc.setFiles(path.join(tmp, name + '.slp')));
    await startLoad(page, `async () => { await (await import('/import-export/slp-import.js')).handleAddSlp(); }`);
    await settle(page, 'Add SLP ' + name);
}

/** What `__states` should read, for the poses in `want`. */
const expected = (want) => Object.fromEntries(Object.entries(want).map(([x, [, , type, off]]) => [x, {
    type, hidden: type === 'user' ? [...off].sort() : [], occluded: [...off].sort(), placed: true,
}]));
const sameStates = (got, want) => J(Object.keys(got).sort()) === J(Object.keys(want).sort())
    && Object.keys(want).every(x => J(got[x]) === J(expected(want)[x]));
const sameFlags = (got, want) => J(Object.keys(got).sort()) === J(Object.keys(want).sort())
    && Object.keys(want).every(x => J(got[x]) === J([...want[x][3]].sort()));
const flagsWant = (want) => Object.fromEntries(Object.entries(want).map(([x, v]) => [x, [...v[3]].sort()]));

try {
    const ROUTES = [
        { name: '1. eager project, Add SLP (typed reader)', lazy: false },
        { name: '2. eager project, Add SLP (the raw worker)', lazy: false, raw: true },
        { name: '3. lazy project, Add SLP', lazy: true },
    ];
    for (const route of ROUTES) {
        console.log(route.name);
        const page = await newAppPage();
        await putFixtures(page);
        await startLoad(page, openBytes(route.lazy, 'project'));
        await settle(page, 'open');
        if (route.raw) await typedReaderOff(page);
        await addSlp(page, 'add');
        await addSlp(page, 'addrev');
        await typedReaderOn(page);
        const lazy = await page.evaluate(() => !!window.__lucid.state.session.lazyLoader);
        check(lazy === route.lazy, `opened ${route.lazy ? 'lazy' : 'eager'}`, lazy);
        const st = await page.evaluate(() => window.__states());
        check(sameStates(st, ALL), 'each added pose has its hidden (user) and occluded nodes, at their positions; the others none',
            { got: st, want: expected(ALL) });

        const bytes = await page.evaluate(() => window.__saveBytes().then(b => Array.from(b)));
        const f = await page.evaluate(b => window.__flags(new Uint8Array(b)), bytes);
        check(sameFlags(f, ALL), 'File ▸ Save writes those nodes not visible, and no other', { got: f, want: flagsWant(ALL) });
        await page.close();

        const p2 = await newAppPage();
        await p2.evaluate((b) => { window.__fx = { saved: new Uint8Array(b) }; }, bytes);
        await startLoad(p2, openBytes(route.lazy, 'saved'));
        await settle(p2, 'reopen');
        const st2 = await p2.evaluate(() => window.__states());
        check(sameStates(st2, ALL), 'reopened, the same nodes are hidden and occluded', { got: st2, want: expected(ALL) });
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
