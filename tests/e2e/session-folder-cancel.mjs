/**
 * session-folder-cancel.mjs — a session folder load (File ▸ Load Single Session
 * Folder, per camera) can be cancelled, and leaves the app exactly as it was.
 *
 * ## Why
 * A folder picked by mistake (a folder of sleap-nn training runs, whose run
 * folders each hold a .slp) loaded as a session of a dozen bogus cameras, with
 * no way to stop it: the loading card had no Cancel, the missing-files popup
 * only Continue. The load also detached the open session BEFORE it scanned the
 * folder, so two of its early exits ("No camera directories…", a lazy-open
 * failure) left the app with no session and blank panes.
 *
 * Playwright's headless Chromium has no `showDirectoryPicker`, so it is stubbed
 * with in-memory folders (as `save-opens-in-recording-folder.mjs` does); a
 * GATED folder stalls its walk, to cancel during the scan. The video step is
 * held by wrapping `OnDemandVideoDecoder.prototype.init` (same module instance
 * as the loader's), to cancel after the new session was pushed.
 *
 *  a. A session (A) is open at frame 4; open folder B; Cancel during the scan →
 *     same sessions / active session / views / video controller / frame /
 *     frame count / camera-folder map, the panes still docked and repainted at
 *     frame 4, the 3D cameras unchanged, not dirty, "Folder load cancelled.";
 *     the stalled walk is not waited for, and stops when it resumes.
 *  b. Cancel while B's videos open (B already in `state.sessions`): the same,
 *     plus no leaked `state.videoFiles` / `state.decoderPool` entries, and
 *     every decoder B created is closed once its init settles.
 *  c. Esc does what the button does — and no other Esc handler sees it.
 *  d. From an empty app: back to empty (no session, no views, dock empty).
 *  e. The missing-files popup (a training-runs folder: run folders holding a
 *     .slp, no video) has Cancel and takes Esc; nothing changes. Continue
 *     still goes on (here into "No camera directories…" for a calibration that
 *     matches no folder — which now keeps the open session).
 *  f. A load that is not cancelled loads as before, from the File menu, and the
 *     Cancel button is gone when it ends.
 *
 * Run: node tests/e2e/session-folder-cancel.mjs   (spawns its own http.server;
 * PORT= to move it)
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.PORT || 8433);

let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: repoRoot, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 1200));

let browser;
try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    const pageErrs = [];
    page.on('pageerror', e => pageErrs.push(String(e).slice(0, 300)));
    page.on('console', m => { if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200)); });

    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });

    // ------------------------------------------------------------------ fixtures
    await page.evaluate(async () => {
        const enc = await import('./ui/video-encode.js');
        const fio = await import('./import-export/file-io.js');
        const pd = await import('./pose/pose-data.js');
        const video = await import('./loading/video.js');
        const t = window.__t = {};
        t.unhandled = [];
        window.addEventListener('unhandledrejection', e => t.unhandled.push(String(e.reason).slice(0, 200)));

        async function makeMp4(n, base) {
            const canvas = document.createElement('canvas');
            canvas.width = 160; canvas.height = 120;
            const cctx = canvas.getContext('2d');
            const wr = await enc.createMp4Writer({ canvas, width: 160, height: 120, fps: 10,
                bitrate: 300000, frameCount: n, keyFrameEveryFrames: 5 });
            for (let i = 0; i < n; i++) {
                cctx.fillStyle = 'rgb(' + (base + 20 * i) + ',60,90)'; cctx.fillRect(0, 0, 160, 120);
                await wr.addFrame(i);
            }
            return new Uint8Array(await (await wr.finish()).blob.arrayBuffer());
        }
        const toml = (names) => names.map((n, i) => '[cam_' + i + ']\nname = "' + n + '"\nsize = [160, 120]\n' +
            'matrix = [[300.0, 0.0, 80.0], [0.0, 300.0, 60.0], [0.0, 0.0, 1.0]]\n' +
            'distortions = [0.0, 0.0, 0.0, 0.0, 0.0]\n' +
            'rotation = [0.0, ' + (0.3 * i) + ', 0.0]\ntranslation = [' + (-150 * i) + ', 0.0, 0.0]\n').join('\n');
        async function makeSlp(cams, cam, root) {
            const K = [[300, 0, 80], [0, 300, 60], [0, 0, 1]];
            const cs = cams.map((n, i) => new pd.Camera(n, K, [0, 0, 0, 0, 0], [0, 0.3 * i, 0], [-150 * i, 0, 0], [160, 120]));
            const s = new pd.Session(cs, new pd.Skeleton('sk', ['a', 'b'], [[0, 1]]), ['t0'], 'gen');
            for (let f = 0; f < 3; f++) {
                const fg = new pd.FrameGroup(f);
                s.addFrameGroup(fg);
                fg.addInstance(cam, new pd.Instance([[10 + f, 20], [30, 40]], 0, 'user', 1));
            }
            return new Uint8Array(await (await fio.exportSlpClientSide(s, cam, false,
                { videoPath: root + '/' + cam + '/' + cam + '.mp4', file: null, videoWidth: 160, videoHeight: 120, frameCount: 10 },
                cam + '.slp', null)).arrayBuffer());
        }

        // In-memory handles; `t.reads` counts getFile() calls (the walk's progress).
        t.reads = 0;
        const fileHandle = (name, bytes, type) => ({
            kind: 'file', name,
            getFile: async () => { t.reads++; return new File([bytes], name, { type: type || '' }); },
        });
        // `gate`: a promise the walk waits on after its first entry (a slow share).
        const dirHandle = (name, entries, gate) => {
            async function* walk() {
                for (let i = 0; i < entries.length; i++) {
                    if (i === 1 && gate) await gate();
                    yield [entries[i].name, entries[i]];
                }
            }
            return { kind: 'directory', name, [Symbol.asyncIterator]: walk, entries: walk };
        };
        t.dirHandle = dirHandle;
        t.fileHandle = fileHandle;

        const mp4A = await makeMp4(10, 0), mp4B = await makeMp4(12, 40);
        const A = ['Camera0', 'Camera1'], B = ['camB0', 'camB1', 'camB2'];
        const slpA = {}, slpB = {};
        for (const c of A) slpA[c] = await makeSlp(A, c, 'recA');
        for (const c of B) slpB[c] = await makeSlp(B, c, 'recB');
        t.recA = () => dirHandle('recA', [fileHandle('calibration.toml', toml(A))].concat(A.map(c =>
            dirHandle(c, [fileHandle(c + '.mp4', mp4A, 'video/mp4'), fileHandle(c + '.slp', slpA[c])]))));
        t.recB = (gate) => dirHandle('recB', [fileHandle('calibration.toml', toml(B))].concat(B.map(c =>
            dirHandle(c, [fileHandle(c + '.mp4', mp4B, 'video/mp4'), fileHandle(c + '.slp', slpB[c])]))), gate);
        // A folder of training runs: each run folder holds a .slp and no video.
        t.runs = () => dirHandle('models', ['run_centroid', 'run_centered', 'run_bottomup'].map(r =>
            dirHandle(r, [fileHandle('labels_gt.train.slp', slpA.Camera0), fileHandle('training_config.yaml', 'x: 1')])));
        // A calibration whose cameras match none of the folders.
        t.unmatched = () => dirHandle('odd', [fileHandle('calibration.toml', toml(['zz1', 'zz2'])),
            dirHandle('other', [fileHandle('notes.txt', 'hi')])]);

        t.nextDir = null;
        window.showDirectoryPicker = async () => t.nextDir;

        // Hold the video step: every decoder init waits on `t.videoGate` (when set).
        t.decs = [];
        const origInit = video.OnDemandVideoDecoder.prototype.init;
        video.OnDemandVideoDecoder.prototype.init = async function (src) {
            t.decs.push(this);
            if (t.videoGate) await t.videoGate.promise;
            return origInit.call(this, src);
        };
        t.gate = () => { let open; const promise = new Promise(r => { open = r; }); return { promise, open }; };

        t.loader = await import('./loading/session-loader.js');
        t.save = await import('./import-export/save-load.js');
        t.state = (await import('./ui/app-state.js')).state;
        // Esc that reaches the app (bubble phase, on the document).
        t.escSeen = 0;
        document.addEventListener('keydown', e => { if (e.key === 'Escape') t.escSeen++; });

        t.pixel = (v) => {
            if (!v.canvas || !v.ctx || !v.canvas.width) return null;
            const d = v.ctx.getImageData(Math.floor(v.canvas.width / 2), Math.floor(v.canvas.height / 2), 1, 1).data;
            return [d[0], d[1], d[2]];
        };
        t.summary = () => {
            const s = t.state, L = window.__lucid;
            const pm = L.paneManager, vc = L.videoController, vp = L.viewport3d;
            return {
                sessions: s.sessions.map(x => x.name),
                active: s.activeSessionIdx,
                session: s.session ? s.session.name : null,
                sessionIsActive: s.session === (s.sessions[s.activeSessionIdx] || null),
                views: s.views.map(v => v.name),
                viewsOnScreen: s.views.map(v => !!(v.canvas && v.canvas.isConnected)),
                pixels: s.views.map(v => t.pixel(v)),
                panels: pm && pm.api ? pm.api.panels.length : 0,
                dockEmptyShown: !document.getElementById('videoDockEmpty').classList.contains('hidden'),
                controller: vc ? (vc.__tag || 'untagged') : null,
                currentFrame: s.currentFrame, totalFrames: s.totalFrames, fps: s.fps,
                videoFiles: s.videoFiles.length, decoderPool: s.decoderPool.length,
                cameraDirMap: JSON.stringify(s.cameraDirMap || {}),
                triSame: s.triangulationResults === t.triRef,
                vp3d: vp && vp.cameras ? vp.cameras.map(c => c.name).join(',') : null,
                viewStrip: (document.getElementById('viewStripList') || {}).textContent || '',
                sessionStrip: (document.getElementById('sessionStripList') || {}).textContent || '',
                dirty: !!s.isDirty, sessionDirty: s.session ? !!s.session.isDirty : null,
                overlayShown: !document.getElementById('loadingOverlay').classList.contains('hidden'),
                cancelShown: !document.getElementById('loadingCancel').hidden,
                status: document.getElementById('statusText').textContent,
            };
        };
        t.panes = await import('./ui/sessions-panes.js');
        t.reset = () => {
            t.save.newProject(true);
            const s = t.state;
            s.sessions = []; s.activeSessionIdx = 0; s.session = null;
            s.videoFiles = []; s.views = []; s.decoderPool = [];
            t.panes.populateViewStrip(); t.panes.populateSessionStrip(); t.panes.populateSessionsPanel();
        };
        /** Open `dir` through the loader (the same function File ▸ Load Single Session Folder runs). */
        t.open = (dir) => { t.nextDir = dir; t.pending = t.loader.handleLoadSessionFolderPerCamera(); return null; };
    });

    const S = () => page.evaluate(() => window.__t.summary());
    const waitFor = (fn, arg, ms = 20000) => page.waitForFunction(fn, arg, { timeout: ms });
    const settle = () => page.evaluate(async () => { await window.__t.pending; await new Promise(r => setTimeout(r, 400)); });
    /** Open recording A and park it at frame 4: the state every cancel must give back. */
    const openA = async () => {
        await page.evaluate(async () => {
            const t = window.__t;
            t.reset();
            t.open(t.recA());
            await t.pending;
            await window.__lucid.videoController.seekToFrame(4);
            window.__lucid.videoController.__tag = 'A';
            t.triRef = t.state.triangulationResults;
            await new Promise(r => setTimeout(r, 400));
        });
        return S();
    };
    const same = (before, after, what) => {
        const keys = ['sessions', 'active', 'session', 'sessionIsActive', 'views', 'viewsOnScreen', 'panels', 'dockEmptyShown',
            'controller', 'currentFrame', 'totalFrames', 'fps', 'videoFiles', 'decoderPool', 'cameraDirMap', 'triSame',
            'vp3d', 'viewStrip', 'sessionStrip', 'dirty', 'sessionDirty'];
        const diff = keys.filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
        check(diff.length === 0, what + ': the app is as it was' +
            (diff.length ? ' — differs in ' + diff.map(k => k + ' ' + JSON.stringify(before[k]) + ' → ' + JSON.stringify(after[k])).join('; ') : ''));
        const near = (p, q) => p && q && p.every((x, i) => Math.abs(x - q[i]) <= 12);
        check(after.pixels.length === before.pixels.length && after.pixels.every((p, i) => near(p, before.pixels[i])),
            what + ': every pane is repainted at the same frame (' + JSON.stringify(before.pixels) + ' → ' + JSON.stringify(after.pixels) + ')');
        check(!after.overlayShown && !after.cancelShown, what + ': the card and its Cancel are gone');
        check(after.status === 'Folder load cancelled.', what + `: status "Folder load cancelled." (got "${after.status}")`);
    };

    // ===================================================================== a
    console.log('\na. Cancel during the scan, a session open');
    {
        const before = await openA();
        check(before.session === 'recA' && before.views.join() === 'Camera0,Camera1' && before.currentFrame === 4 &&
            before.pixels.every(p => p && p[0] > 60), `A is open at frame 4, painted (${JSON.stringify(before)})`.slice(0, 400));
        await page.evaluate(() => {
            const t = window.__t;
            t.scanGate = t.gate();
            t.reads = 0;
            t.open(t.recB(() => t.scanGate.promise));
        });
        await waitFor(() => !document.getElementById('loadingCancel').hidden &&
            /Scanning folder/.test(document.getElementById('loadingStatus').textContent));
        check(true, 'the card shows "Scanning folder…" with Cancel while the folder is read');
        await page.click('#loadingCancel');
        const cancelling = await page.evaluate(() => document.getElementById('loadingStatus').textContent);
        check(cancelling === 'Cancelling…' || !(await page.evaluate(() => !document.getElementById('loadingOverlay').classList.contains('hidden'))),
            `the line reads "Cancelling…" (got "${cancelling}")`);
        // The stalled walk is not waited for: the load ends with the gate still closed.
        await page.evaluate(() => window.__t.pending);
        await page.waitForTimeout(400);
        same(before, await S(), 'cancel during the scan');
        const readsAtCancel = await page.evaluate(() => window.__t.reads);
        await page.evaluate(async () => { window.__t.scanGate.open(); await new Promise(r => setTimeout(r, 300)); });
        const readsAfter = await page.evaluate(() => window.__t.reads);
        check(readsAfter === readsAtCancel, `the walk stops when it resumes (files read: ${readsAtCancel} → ${readsAfter}, of 7)`);
    }

    // ===================================================================== b
    console.log('\nb. Cancel while the new session\'s videos open');
    {
        const before = await openA();
        await page.evaluate(() => {
            const t = window.__t;
            t.decs = [];
            t.videoGate = t.gate();
            t.open(t.recB());
        });
        await waitFor(() => window.__t.state.sessions.length === 2 &&
            /Loading videos/.test(document.getElementById('loadingStatus').textContent) &&
            window.__t.decs.length === 3);
        const mid = await S();
        check(mid.sessions.join() === 'recA,recB' && mid.session === 'recB' && mid.cancelShown,
            `B is in the sessions and active, its videos opening, Cancel shown (${mid.sessions}, ${mid.session})`);
        await page.click('#loadingCancel');
        await page.evaluate(() => window.__t.pending);       // the gate is still closed
        await page.waitForTimeout(400);
        same(before, await S(), 'cancel during the video step');
        const decs = await page.evaluate(async () => {
            const t = window.__t;
            t.videoGate.open(); t.videoGate = null;
            await new Promise(r => setTimeout(r, 1500));
            return t.decs.map(d => ({ closed: d.videoTrack === null && d.samples.length === 0,
                inPool: t.state.decoderPool.indexOf(d) >= 0 }));
        });
        check(decs.length === 3 && decs.every(d => d.closed && !d.inPool),
            `B's 3 decoders are closed once their inits settle, none in the pool (${JSON.stringify(decs)})`);
        const after2 = await S();
        check(after2.videoFiles === before.videoFiles && after2.decoderPool === before.decoderPool,
            `no leaked videoFiles / decoders (${after2.videoFiles}/${after2.decoderPool})`);
        // A's views still work: step a frame.
        const stepped = await page.evaluate(async () => {
            await window.__lucid.videoController.seekToFrame(6);
            await new Promise(r => setTimeout(r, 300));
            return { frame: window.__t.state.currentFrame, px: window.__t.state.views.map(v => window.__t.pixel(v)) };
        });
        check(stepped.frame === 6 && stepped.px.every(p => p && Math.abs(p[0] - 120) <= 14),
            `A still plays after the cancel (frame ${stepped.frame}, ${JSON.stringify(stepped.px)})`);
    }

    // ===================================================================== c
    console.log('\nc. Esc = Cancel, and only Cancel');
    {
        const before = await openA();
        await page.evaluate(() => {
            const t = window.__t;
            t.decs = []; t.escSeen = 0;
            t.videoGate = t.gate();
            t.open(t.recB());
        });
        await waitFor(() => window.__t.state.sessions.length === 2 && window.__t.decs.length === 3);
        await page.keyboard.press('Escape');
        await page.evaluate(() => window.__t.pending);
        await page.waitForTimeout(400);
        same(before, await S(), 'Esc during the video step');
        check(await page.evaluate(() => window.__t.escSeen) === 0, 'no other Esc handler saw the key');
        await page.evaluate(async () => { window.__t.videoGate.open(); window.__t.videoGate = null; await new Promise(r => setTimeout(r, 800)); });
        await page.keyboard.press('Escape');
        check(await page.evaluate(() => window.__t.escSeen) === 1, 'after the card is gone, Esc reaches the app again (listener removed)');
    }

    // ===================================================================== d
    console.log('\nd. From an empty app');
    {
        await page.evaluate(() => { window.__t.reset(); window.__t.triRef = window.__t.state.triangulationResults; });
        await page.waitForTimeout(200);
        const before = await S();
        check(before.sessions.length === 0 && before.views.length === 0 && before.dockEmptyShown, 'the app is empty');
        await page.evaluate(() => {
            const t = window.__t;
            t.decs = [];
            t.videoGate = t.gate();
            t.open(t.recB());
        });
        await waitFor(() => window.__t.state.sessions.length === 1 && window.__t.decs.length === 3);
        await page.click('#loadingCancel');
        await page.evaluate(() => window.__t.pending);
        await page.waitForTimeout(300);
        const after = await S();
        same(before, after, 'cancel from an empty app');
        check(after.session === null && after.sessions.length === 0 && after.videoFiles === 0 && after.decoderPool === 0 &&
            after.panels === 0 && after.dockEmptyShown, 'back to empty: no session, no video, the dock\'s empty message');
        await page.evaluate(async () => { window.__t.videoGate.open(); window.__t.videoGate = null; await new Promise(r => setTimeout(r, 800)); });
    }

    // ===================================================================== e
    console.log('\ne. The missing-files popup: Cancel, Esc, Continue');
    {
        const before = await openA();
        await page.evaluate(() => { const t = window.__t; t.open(t.runs()); });
        await waitFor(() => document.querySelector('.missing-files-overlay'));
        const popup = await page.evaluate(() => ({
            text: document.querySelector('.missing-files-overlay').textContent,
            buttons: Array.from(document.querySelectorAll('.missing-files-overlay button')).map(b => b.textContent),
        }));
        check(/Missing Video Files/.test(popup.text) && /run_centroid/.test(popup.text),
            'a training-runs folder shows its run folders as cameras with no video');
        check(popup.buttons.indexOf('Cancel') >= 0 && popup.buttons.indexOf('Continue') >= 0, `Cancel beside Continue (${popup.buttons})`);
        await page.click('.missing-files-overlay .missing-files-cancel');
        await settle();
        check(!(await page.evaluate(() => !!document.querySelector('.missing-files-overlay'))), 'the popup closes');
        same(before, await S(), 'the popup\'s Cancel');

        await page.evaluate(() => { const t = window.__t; t.escSeen = 0; t.open(t.runs()); });
        await waitFor(() => document.querySelector('.missing-files-overlay'));
        await page.keyboard.press('Escape');
        await settle();
        check(!(await page.evaluate(() => !!document.querySelector('.missing-files-overlay'))), 'Esc closes the popup');
        same(before, await S(), 'Esc on the popup');
        check(await page.evaluate(() => window.__t.escSeen) === 0, 'the popup\'s Esc reaches nothing under it');

        // Continue keeps its old meaning; here it ends in "no camera directories", which now keeps A open.
        await page.evaluate(() => { const t = window.__t; t.open(t.unmatched()); });
        await waitFor(() => document.querySelector('.missing-files-overlay'));
        await page.click('.missing-files-overlay .missing-files-continue');
        await settle();
        const after = await S();
        check(/No camera directories/.test(after.status), `Continue goes on (got "${after.status}")`);
        check(after.session === 'recA' && after.views.join() === before.views.join() && after.viewsOnScreen.every(Boolean) &&
            after.controller === 'A' && after.sessions.join() === before.sessions.join(),
            `"No camera directories…" keeps the open session and its panes (session ${after.session}, views ${after.views})`);
    }

    // ===================================================================== f
    console.log('\nf. A load that is not cancelled, from the File menu');
    {
        const before = await openA();
        await page.evaluate(() => {
            const t = window.__t;
            t.nextDir = t.recB();
            t.sawCancel = false;
            const btn = document.getElementById('loadingCancel');
            t.mo = new MutationObserver(() => { if (!btn.hidden) t.sawCancel = true; });
            t.mo.observe(btn, { attributes: true });
            document.getElementById('menuLoadSessionFolder').click();
        });
        await waitFor(() => /^Loaded 3 camera/.test(document.getElementById('statusText').textContent), null, 30000);
        await page.waitForTimeout(500);
        const after = await S();
        check(after.sessions.join() === 'recA,recB' && after.session === 'recB' && after.active === 1,
            `B is loaded and active (${after.sessions}, ${after.session})`);
        check(after.views.join() === 'camB0,camB1,camB2' && after.viewsOnScreen.every(Boolean) && after.panels === 3,
            `B's three views are docked (${after.views}, ${after.panels} panels)`);
        check(after.videoFiles === before.videoFiles + 3 && after.decoderPool === before.decoderPool + 3,
            `three more videos and decoders (${after.videoFiles}, ${after.decoderPool})`);
        check(after.vp3d === 'camB0,camB1,camB2', `the 3D view shows B's cameras (${after.vp3d})`);
        check(await page.evaluate(() => window.__t.sawCancel), 'Cancel was offered during the load');
        check(!after.overlayShown && !after.cancelShown, 'the card and its Cancel are gone when it ends');
        check(!after.dirty, 'not marked dirty');
        await page.evaluate(() => window.__t.mo.disconnect());
    }

    const unhandled = await page.evaluate(() => window.__t.unhandled);
    check(unhandled.length === 0, `no unhandled promise rejection (${JSON.stringify(unhandled)})`);
    check(pageErrs.length === 0, `no page errors (${pageErrs.join(' | ')})`);
} finally {
    if (browser) await browser.close();
    server.kill();
}
console.log(fails ? `\nFAIL (${fails})` : '\nPASS');
process.exit(fails ? 1 : 0);
