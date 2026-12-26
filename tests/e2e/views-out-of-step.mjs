/**
 * views-out-of-step.mjs — a load says when its views do not show the same
 * moment at the same frame number (`loading/frame-alignment.js`,
 * `checkViewsInStep` and `withOutOfStep` in `loading/session-loader.js`, the
 * Recording section in `ui/recording-info.js`).
 *
 * The folders are tests/fixtures/campy-align/ (alignment.json and aligned.csv
 * written by campy's own campy-align) with a video of the right length in each
 * camera's folder, picked through the real folder input.
 *
 *  1. The four loads that take a folder (Load Session Folder, single-SLP mode,
 *     Load SLP and Load Project with Select Session Folder in their video
 *     prompt): a camera that lost 3 frames partway is named in the status bar,
 *     as a warning, and in the Recording section. The views, their frame counts
 *     and the frame a seek shows are what they were.
 *  2. A recording in step (the trigger paused for every camera, one camera
 *     stopped 5 frames early): no word anywhere.
 *  3. No campy file at all, one video at another frame rate: said from the
 *     videos alone. The section shows that and nothing else.
 *  4. Two sessions open: switching to the one out of step says so, switching
 *     away does not, and the section follows.
 *  5. Nothing of it is saved: the project's bytes do not hold the finding.
 *  6. File ▸ Load Videos, plain files: said from the videos.
 *  7. Load Multi-Session (its directory picker stubbed with these folders): the
 *     final status names the open session and its camera.
 *
 * Run: node tests/e2e/views-out-of-step.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIX = path.join(repoRoot, 'tests', 'fixtures', 'campy-align');
const server = await startServer(repoRoot);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-step-'));

let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };
const LOST = 'Camera1 lost 3 frames, the first after frame 59';

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('console', m => { if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 300)); });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });

    // Small videos, by frame count and rate.
    const made = {};
    const video = async (n, fps) => made[n + '@' + fps] ||= Buffer.from(await page.evaluate(async ([n, fps]) => {
        const enc = await import('/ui/video-encode.js');
        const canvas = document.createElement('canvas');
        canvas.width = 96; canvas.height = 64;
        const c = canvas.getContext('2d');
        const w = await enc.createMp4Writer({ canvas, width: 96, height: 64, fps, bitrate: 100000, frameCount: n, keyFrameEveryFrames: 60 });
        for (let i = 0; i < n; i++) { c.fillStyle = `rgb(${i % 256},60,90)`; c.fillRect(0, 0, 96, 64); await w.addFrame(i); }
        const b = new Uint8Array(await (await w.finish()).blob.arrayBuffer());
        let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
        return btoa(s);
    }, [n, fps]), 'base64');

    /** A recording folder: a fixture's files (or none) and one video per camera, [frames, fps]. */
    async function recording(name, fixture, cams, extra = {}) {
        const dir = path.join(tmpRoot, name);
        if (fixture) fs.cpSync(path.join(FIX, fixture), dir, { recursive: true });
        for (const [cam, [n, fps]] of Object.entries(cams)) {
            fs.mkdirSync(path.join(dir, cam), { recursive: true });
            fs.writeFileSync(path.join(dir, cam, '0.mp4'), await video(n, fps));
        }
        for (const [f, bytes] of Object.entries(extra)) fs.writeFileSync(path.join(dir, f), bytes);
        return dir;
    }
    const resetApp = () => page.evaluate(async () => {
        (await import('/import-export/save-load.js')).newProject(true);
        const { state } = await import('/ui/app-state.js');
        state.sessions = []; state.activeSessionIdx = 0; state.session = null;
        state.videoFiles = []; state.views = []; state.decoderPool = [];
    });
    const pick = (dir) => page.once('filechooser', async (fc) => { await fc.setFiles(dir); });
    const inspect = () => page.evaluate(() => {
        const s = window.__lucid.state, sec = document.getElementById('recordingInfoSection');
        const found = sec.querySelector('.recording-out-of-step');
        return {
            // Sorted: without a calibration the views come in the order the browser lists the folder.
            views: s.views.map(v => v.name + ':' + v.decoder.samples.length).sort().join(' '), total: s.totalFrames,
            status: document.getElementById('statusText').textContent, dot: document.getElementById('statusDot').className,
            hidden: sec.hidden, found: found && found.textContent, rows: sec.querySelectorAll('.recording-row').length,
        };
    });
    const loadPerCamera = async (dir) => {
        pick(dir);
        await page.evaluate(async () => { await (await import('/loading/session-loader.js')).handleLoadSessionFolderPerCamera(); });
    };
    const loadThenFolder = async (mod, fn, dir) => {
        await page.evaluate(({ bytes, mod, fn }) => {
            window.__load = (async () => { await (await import(mod))[fn](new File([new Uint8Array(bytes)], 'project.slp')); })();
        }, { bytes: Array.from(slp), mod, fn });
        await page.waitForSelector('#videoSelectOverlay', { timeout: 20000 });
        pick(dir);
        await page.click('#videoSelectOverlay >> text=Select Session Folder');
        await page.evaluate(() => window.__load);
    };

    // A project naming the fixture's three cameras.
    const slp = Buffer.from(await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js');
        const fio = await import('/import-export/file-io.js');
        const names = ['Camera0', 'Camera1', 'Camera2'];
        const cams = names.map((n, i) => new pd.Camera(n, [[60, 0, 48], [0, 60, 32], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0.3 * i, 0], [-150 * i, 0, 0], [96, 64]));
        const session = new pd.Session(cams, new pd.Skeleton('skeleton', ['a', 'b'], [[0, 1]]), ['track_0'], 'project');
        const fg = new pd.FrameGroup(0); session.addFrameGroup(fg);
        const g = new pd.InstanceGroup(1, -1);
        cams.forEach(c => { const inst = new pd.Instance([[10, 20], [30, 40]], 0, 'user', 1); fg.addInstance(c.name, inst); g.addInstance(c.name, inst); });
        g.points3d = [[1, 2, 3], [4, 5, 6]];
        session.instanceGroups.set(0, [g]);
        return Array.from(await window.SleapIO.saveSlpToBytes(fio.buildSlpLabelsAllViews(session,
            cams.map(c => ({ name: c.name, videoWidth: 96, videoHeight: 64, frameCount: 240 })),
            cams.map(c => ({ name: c.name, assignedCamera: c.name, videoPath: c.name + '/0.mp4' })))));
    }));

    // Single-SLP mode finds a recording's videos through campy's session.json.
    const sessionJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tests', 'fixtures', 'campy-recording', 'session.json'), 'utf8'));
    sessionJson.cameras = [0, 1, 2].map(i => ({ ...sessionJson.cameras[0], index: i, name: 'Camera' + i, folder: 'Camera' + i, video: `Camera${i}/0.mp4` }));
    sessionJson.config.effective.frameRate.value = 60;

    const lostCams = { Camera0: [240, 60], Camera1: [237, 60], Camera2: [240, 60] };
    console.log('\n1. A camera that lost 3 frames partway');
    const loads = [
        ['Load Session Folder', {}, loadPerCamera],
        ['single-SLP mode', { 'project.slp': slp, 'session.json': JSON.stringify(sessionJson) }, async (dir) => {
            pick(dir);
            await page.evaluate(async () => { await (await import('/loading/session-loader.js')).handleLoadSessionFolderSingleSlp(); });
        }],
        ['Load SLP', {}, dir => loadThenFolder('/import-export/slp-import.js', 'handleLoadSlpFile', dir)],
        ['Load Project (lazy)', {}, dir => loadThenFolder('/loading/session-loader.js', 'handleLoadProjectSlpLazy', dir)],
    ];
    for (const [i, [label, extra, load]] of loads.entries()) {
        await resetApp();
        await load(await recording('lost' + i, 'lost', lostCams, extra));
        const r = await inspect();
        check(r.status.includes('views out of step: ' + LOST) && /warning/.test(r.dot), `${label}: ${r.status}`);
        check(!r.hidden && r.found && r.found.includes(LOST) && r.found.includes('LUC3D does not correct it')
            && (r.rows > 0) === ('session.json' in extra), '  and the Recording section says it, above what session.json gives');
        check(r.views === 'Camera0:240 Camera1:237 Camera2:240' && r.total === 240, `  the views are as before (${r.views})`);
    }
    const shown = await page.evaluate(async () => {
        const { state, videoController } = await import('/ui/app-state.js');
        await videoController.seekToFrame(100);
        return [state.currentFrame, state.views.map(v => v.canvas.getContext('2d').getImageData(48, 32, 1, 1).data[0])];
    });
    check(shown[0] === 100 && shown[1].every(p => Math.abs(p - 100) <= 6), `frame 100 is still each video's own frame 100 (${JSON.stringify(shown)})`);

    console.log('\n5. Nothing of it is saved');
    const held = await page.evaluate(async () => {
        const { state } = await import('/ui/app-state.js');
        const text = new TextDecoder('latin1').decode(await window.SleapIO.saveSlpToBytes(
            (await import('/import-export/file-io.js')).buildSlpLabelsAllViews(state.session, state.views, state.videoFiles)));
        return [!!state.session.outOfStep, !!state.session.frameTiming, /outOfStep|frameTiming/.test(text)];
    });
    check(held[0] && held[1] && !held[2], `on the session, not in the file (${held})`);

    console.log('\n2. In step');
    await resetApp();
    await loadPerCamera(await recording('in-step', 'in-step', { Camera0: [240, 60], Camera1: [235, 60] }));
    let r = await inspect();
    check(!/out of step/.test(r.status) && r.hidden && !r.found && r.views === 'Camera0:240 Camera1:235', `nothing said: ${r.status}`);

    console.log('\n3. No campy file, one video at another rate');
    await resetApp();
    await loadPerCamera(await recording('rates', null, { CamA: [240, 60], CamB: [200, 50], CamC: [240, 60] }));
    r = await inspect();
    check(/views out of step: CamB ran at 50 fps, the others at 60 fps$/.test(r.status) && /warning/.test(r.dot), `status bar: ${r.status}`);
    check(!r.hidden && r.found.includes('CamB ran at 50 fps') && r.rows === 0, 'and the section, with nothing else in it');

    console.log('\n4. Two sessions');
    await loadPerCamera(await recording('second', 'in-step', { Camera0: [240, 60], Camera1: [235, 60] }));
    const switchTo = (i) => page.evaluate(async (i) => { await (await import('/ui/sessions-panes.js')).switchSession(i); }, i);
    const open = await page.evaluate(() => [window.__lucid.state.sessions.length, window.__lucid.state.activeSessionIdx]);
    check(open[0] === 2, `two sessions, the second open (${open})`);
    if (open[1] === 0) await switchTo(1);
    r = await inspect();
    check(!/out of step/.test(r.status) && r.hidden, `the one in step: ${r.status}`);
    await switchTo(0);
    r = await inspect();
    check(/^Switched to .* — views out of step: CamB ran at 50 fps/.test(r.status) && /warning/.test(r.dot) && !r.hidden, `the one out of step: ${r.status}`);
    await switchTo(1);
    r = await inspect();
    check(/^Switched to [^—]*$/.test(r.status) && r.hidden, `and back: ${r.status}`);

    console.log('\n6. File ▸ Load Videos');
    await resetApp();
    const plain = [];
    for (const [name, n, fps] of [['CamA', 240, 60], ['CamB', 200, 50], ['CamC', 240, 60]]) {
        plain.push(path.join(tmpRoot, name + '.mp4'));
        fs.writeFileSync(plain[plain.length - 1], await video(n, fps));
    }
    pick(plain);
    await page.evaluate(async () => { await (await import('/loading/session-loader.js')).handleLoadVideos(); });
    r = await inspect();
    check(/^Loaded 3 video\(s\), 3 views active — views out of step: CamB ran at 50 fps, the others at 60 fps$/.test(r.status) && /warning/.test(r.dot),
        `status bar: ${r.status}`);

    console.log('\n7. Load Multi-Session');
    await resetApp();
    const tree = async (name, fixture, cams) => {
        const dir = await recording(name, fixture, cams), files = [];
        (function walk(d, rel) {
            for (const f of fs.readdirSync(d)) {
                const p = path.join(d, f);
                if (fs.statSync(p).isDirectory()) walk(p, rel.concat(f));
                else files.push([rel.concat(f), fs.readFileSync(p).toString('base64')]);
            }
        })(dir, []);
        return [name, files];
    };
    const sessions = [await tree('s1', 'lost', lostCams), await tree('s2', 'in-step', { Camera0: [240, 60], Camera1: [235, 60] })];
    await page.evaluate(async (sessions) => {
        const dir = (name) => ({
            kind: 'directory', name, children: new Map(),
            [Symbol.asyncIterator]: async function* () { yield* this.children; },
        });
        const root = dir('parent');
        for (const [name, files] of sessions) {
            const top = dir(name); root.children.set(name, top);
            for (const [rel, b64] of files) {
                let at = top;
                for (const part of rel.slice(0, -1)) { if (!at.children.has(part)) at.children.set(part, dir(part)); at = at.children.get(part); }
                const base = rel[rel.length - 1], bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
                at.children.set(base, { kind: 'file', name: base, getFile: async () => new File([bytes], base) });
            }
        }
        window.showDirectoryPicker = async () => root;
        window.__multi = (await import('/loading/session-loader.js')).handleLoadMultiSession();
    }, sessions);
    await page.waitForSelector('#msSkelSkip', { timeout: 30000 });
    await page.evaluate(() => window.__multi);
    await page.click('#msSkelSkip');
    await page.waitForFunction(() => /^Loaded 2 sessions/.test(document.getElementById('statusText').textContent), null, { timeout: 10000 }).catch(() => {});
    r = await inspect();
    check(r.status === 'Loaded 2 sessions — s1: views out of step: ' + LOST && /warning/.test(r.dot) && !r.hidden, `status bar: ${r.status}`);
} finally {
    if (browser) await browser.close();
    server.kill();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

console.log(fails === 0 ? '\nPASS' : `\nFAIL: ${fails}`);
process.exit(fails === 0 ? 0 : 1);
