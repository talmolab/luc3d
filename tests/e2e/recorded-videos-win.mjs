/**
 * recorded-videos-win.mjs — opening a saved project and picking its recording's
 * folder shows the recorded videos, not campy-match's copies of them.
 *
 * campy-match writes copies of a recording's videos into
 * <recording>/matched/<camera>/, without the triggers some camera missed. Their
 * frame numbers are not the recorded videos', so a project's labels sit on the
 * wrong frames of them. In a folder without campy's session.json each camera
 * took whichever of the two the browser listed first
 * (`assignFolderVideos`, loading/video-file-pick.js; `attachVideosForLazyReopen`,
 * loading/session-loader.js).
 *
 * The recording is tests/fixtures/campy-matched/, aligned and matched by campy's
 * own campy-align and campy-match: 40 triggers, of which Camera1 missed the
 * 11th. Every picture says its trigger, so what a view shows is read from its
 * canvas. At frame 20 the recorded videos show triggers 21, 22, 21 and the
 * copies 22, 22, 22.
 *
 *  1. Load SLP and Load Project of a project made on the recorded videos, the
 *     folder listed with the recorded videos first, the copies first, and as
 *     Chrome listed it when this was found (both kinds in one session).
 *  2. The same two with matched/ itself picked: the copies, and a word that the
 *     project was made on the others.
 *  3. A project made on the copies, the recording's folder picked: the copies.
 *  4. A camera's recorded video is gone: no view for it, neither its copy nor
 *     another camera's 0.mp4, and the status says why.
 *  5. Two sessions at once, Select Parent Directory: a `.slp`, and a project
 *     `.json` (which took every video in the folder, and of several with one
 *     name only the first).
 *
 * Run: node tests/e2e/recorded-videos-win.mjs   (serves the app itself)
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURE = path.join(repoRoot, 'tests', 'fixtures', 'campy-matched', 'recording');
const CAMS = ['Camera0', 'Camera1', 'Camera2'];
const FRAME = 20;
const own = (rec) => CAMS.map((c) => `${c}: ${rec}/${c}/0.mp4`).join(', ');
const copies = (rec) => CAMS.map((c) => `${c}: ${rec}/${c}/0.matched.mp4`).join(', ');
const OWN_SHOWS = 'Camera0 21, Camera1 22, Camera2 21', COPIES_SHOW = 'Camera0 22, Camera1 22, Camera2 22';

let fails = 0;
const check = (ok, what, got) => {
    console.log((ok ? '  ✓ ' : '  ✗ ') + what + (!ok && got !== undefined ? ' — got ' + JSON.stringify(got) : ''));
    if (!ok) fails++;
};

const server = await startServer(repoRoot);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-matched-'));
const rec = path.join(tmp, 'rec');
fs.cpSync(FIXTURE, rec, { recursive: true });

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    page.on('pageerror', (e) => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page.addInitScript(() => {
        localStorage.setItem('folderConfirmTipDismissed', '1');
        window.showDirectoryPicker = undefined;   // every folder pick goes through an <input> the test answers
        // The browser lists a folder in the file system's order: here, in the one the test asks for.
        const rank = {
            'recorded first': (copy) => (copy ? 1 : 0),
            'copies first': (copy) => (copy ? 0 : 1),
            'mixed': (copy, camera) => (copy === (camera !== 'Camera0') ? 0 : 1),
        };
        const files = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files');
        Object.defineProperty(HTMLInputElement.prototype, 'files', { configurable: true, set: files.set, get() {
            const list = files.get.call(this);
            if (!this.webkitdirectory || !list) return list;
            const at = (f) => rank[window.__order](/\.matched\.mp4$/.test(f.name), f.webkitRelativePath.split('/').at(-2));
            return Array.from(list).sort((a, b) => at(a) - at(b) || (a.webkitRelativePath < b.webkitRelativePath ? -1 : 1));
        } });
    });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });

    const reset = (order) => page.evaluate(async (order) => {
        window.__order = order;
        (await import('/import-export/save-load.js')).newProject(true);
        const { state } = await import('/ui/app-state.js');
        state.sessions = []; state.activeSessionIdx = 0; state.session = null;
        state.videoFiles = []; state.views = []; state.decoderPool = [];
    }, order);

    /** A project with one labelled animal on frame 20 of each session: `sessions` = {name: {camera: stored video path}}. */
    const project = (sessions, json) => page.evaluate(async ([sessions, json, FRAME]) => {
        const pd = await import('/pose/pose-data.js');
        const { buildProjectSlpLabels } = await import('/import-export/slp-labels-build.js');
        const made = Object.entries(sessions).map(([name, paths]) => {
            const cams = Object.keys(paths).map((c, i) => new pd.Camera(c, [[200, 0, 80], [0, 200, 48], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0.3 * i, 0], [-150 * i, 0, 0], [160, 96]));
            const session = new pd.Session(cams, new pd.Skeleton('skeleton', ['a', 'b'], [[0, 1]]), ['track_0'], name);
            const fg = new pd.FrameGroup(FRAME); session.addFrameGroup(fg);
            const g = new pd.InstanceGroup(1, -1);
            cams.forEach((c) => { const inst = new pd.Instance([[30, 50], [60, 70]], 0, 'user', 1); fg.addInstance(c.name, inst); g.addInstance(c.name, inst); });
            g.points3d = [[1, 2, 3], [4, 5, 6]];
            session.instanceGroups.set(FRAME, [g]);
            return session;
        });
        if (json) {
            return Array.from(new TextEncoder().encode(JSON.stringify({ version: 3, sessions: made.map((s) => ({
                name: s.name, skeleton: { name: 'skeleton', nodes: ['a', 'b'], edges: [[0, 1]] }, tracks: ['track_0'], identities: [],
                cameras: s.cameras.map((c) => ({ name: c.name, matrix: c.matrix, dist: c.dist, rvec: c.rvec, tvec: c.tvec, size: c.size })),
                videoManifest: s.cameras.map((c) => ({ filename: sessions[s.name][c.name].replace(/^.*\/|\.[^.]+$/g, ''), assignedCamera: c.name, videoPath: sessions[s.name][c.name] })),
                frames: { [FRAME]: { instanceGroups: [{ id: 1, identityId: -1, instances: Object.fromEntries(s.cameras.map((c) => [c.name, { points: [[30, 50], [60, 70]], trackIdx: 0, type: 'user' }])) }] } },
            })) })));
        }
        return Array.from(await window.SleapIO.saveSlpToBytes(buildProjectSlpLabels(made,
            (s) => s.cameras.map((c) => ({ name: c.name, videoWidth: 160, videoHeight: 96, frameCount: 40 })),
            (s) => s.cameras.map((c) => ({ name: c.name, assignedCamera: c.name, videoPath: sessions[s.name][c.name] })))));
    }, [sessions, json, FRAME]);
    const refs = (path) => Object.fromEntries(CAMS.map((c) => [c, path(c)]));

    const LOADS = {
        'Load SLP': ['/import-export/slp-import.js', 'handleLoadSlpFile', 'project.slp'],
        'Load Project': ['/loading/session-loader.js', 'handleLoadProjectSlpLazy', 'project.slp'],
        'Load Project (.json)': ['/import-export/save-load.js', 'handleLoadProject', 'project.json'],
    };
    /** Opens `bytes`, answers the video prompt's `button` with `dir`, and says what each view got and shows. */
    async function open(load, bytes, dir, order, button = 'Select Session Folder') {
        await reset(order);
        const [mod, fn, name] = LOADS[load];
        await page.evaluate(({ bytes, mod, fn, name }) => {
            window.__load = (async () => { await (await import(mod))[fn](new File([new Uint8Array(bytes)], name)); })();
        }, { bytes, mod, fn, name });
        await page.waitForSelector('#videoSelectOverlay', { timeout: 20000 });
        page.once('filechooser', (fc) => fc.setFiles(dir));
        await page.click(`#videoSelectOverlay >> text=${button}`);
        if (button === 'Select Parent Directory') {
            await page.click('#parentDirSummaryOverlay >> text=Continue', { timeout: 20000 });
        }
        await page.evaluate(() => window.__load);
        // Two sessions in a `.slp`: the load ends by offering one skeleton file for both.
        if (await page.$('#msSkelSkip')) await page.click('#msSkelSkip');
        return page.evaluate(async (FRAME) => {
            const { state, videoController } = await import('/ui/app-state.js');
            await videoController.seekToFrame(FRAME);
            const shows = state.views.map((v) => {
                const d = v.canvas.getContext('2d').getImageData(0, 14, 160, 1).data;
                let trigger = 0;
                for (let b = 0; b < 8; b++) if (d[4 * (b * 20 + 10)] > 128) trigger += 2 ** b;
                return v.name + ' ' + trigger;
            });
            // Of every session, not only the one on screen.
            const got = {};
            state.sessions.forEach((s, i) => {
                got[s.name] = state.videoFiles.filter((f) => f.sessionIdx === i && f.assignedCamera)
                    .map((f) => f.assignedCamera + ': ' + f.videoPath).sort().join(', ');
            });
            return { got, first: got[state.session.name], shows: shows.sort().join(', '), views: state.views.length,
                status: document.getElementById('statusText').textContent, dot: document.getElementById('statusDot').className };
        }, FRAME);
    }
    const TWO = ['Load SLP', 'Load Project'];
    const ORDERS = ['recorded first', 'copies first', 'mixed'];

    console.log('\n1. A project made on the recorded videos, the recording\'s folder picked');
    const onOwn = await project({ rec: refs((c) => `/data/rec/${c}/0.mp4`) });
    for (const load of TWO) for (const order of ORDERS) {
        const r = await open(load, onOwn, rec, order);
        check(r.first === own('rec') && r.shows === OWN_SHOWS, `${load}, ${order}: the recorded videos, at the labels' own frames`, [r.first, r.shows]);
        check(!/matched/.test(r.status) && /views out of step: Camera1 lost 1 frame/.test(r.status), `${load}, ${order}: the status says Camera1 lost a frame, and nothing of the copies`, r.status);
    }

    console.log('\n2. ... and matched/ itself picked');
    for (const load of TWO) {
        const r = await open(load, onOwn, path.join(rec, 'matched'), 'mixed');
        check(r.first === copies('matched') && r.shows === COPIES_SHOW, `${load}: the copies`, [r.first, r.shows]);
        check(/these are the matched copies, and the project was made on the recorded videos/.test(r.status) && /warning/.test(r.dot),
            `${load}: the status says they are not what the project was made on`, [r.status, r.dot]);
    }

    console.log('\n3. A project made on the copies, the recording\'s folder picked');
    const onCopies = await project({ rec: refs((c) => `matched/${c}/0.matched.mp4`) });
    for (const load of TWO) for (const order of ORDERS) {
        const r = await open(load, onCopies, rec, order);
        check(r.first === copies('rec/matched') && r.shows === COPIES_SHOW, `${load}, ${order}: the copies, at the labels' own frames`, [r.first, r.shows]);
        check(!/matched|out of step/.test(r.status), `${load}, ${order}: nothing to warn of`, r.status);
    }

    // Beside another camera's 0.mp4, whose name is that of the video the project names for every camera.
    for (const gone of ['Camera2', 'Camera0']) {
        console.log(`\n4. ${gone}'s recorded video is gone, its copy is there, and so is a camera the project doesn't have`);
        const part = path.join(tmp, 'without ' + gone, 'rec');
        fs.cpSync(rec, part, { recursive: true });
        fs.renameSync(path.join(part, gone), path.join(part, 'Side'));
        for (const load of TWO) for (const order of ORDERS.slice(0, 2)) {
            const r = await open(load, onOwn, part, order);
            check(r.first === own('rec').split(', ').filter((v) => !v.startsWith(gone)).join(', ') && r.views === 2,
                `${load}, ${order}: the two other cameras' recorded videos, and nothing else`, r.first);
            check(new RegExp(`no video for ${gone}: the folder has only a matched copy`).test(r.status) && /warning/.test(r.dot),
                `${load}, ${order}: the status names ${gone}`, [r.status, r.dot]);
        }
    }

    console.log('\n5. Two sessions, Select Parent Directory');
    const parent = path.join(tmp, 'parent');
    for (const s of ['day1', 'day2']) fs.cpSync(rec, path.join(parent, s), { recursive: true });
    const both = { day1: refs((c) => `day1/${c}/0.mp4`), day2: refs((c) => `day2/${c}/0.mp4`) };
    for (const [load, bytes] of [['Load SLP', await project(both)], ['Load Project (.json)', await project(both, true)]]) {
        for (const order of ORDERS) {
            const r = await open(load, bytes, parent, order, 'Select Parent Directory');
            check(r.got.day1 === own('parent/day1') && r.got.day2 === own('parent/day2') && r.shows === OWN_SHOWS,
                `${load}, ${order}: each session's own recorded videos`, [r.got, r.shows]);
        }
    }
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close();
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fails ? `\nFAIL (${fails})` : '\nPASS');
process.exit(fails ? 1 : 0);
