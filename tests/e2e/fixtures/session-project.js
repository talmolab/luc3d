/**
 * session-project.js — a small project of several sessions, each camera with a real video of
 * one colour, for the tests that move videos between sessions and remove sessions.
 *
 * `sessionPage(browser, port)` opens the app and puts these on `window.__sp`:
 *  - `open(specs)`: a project of these sessions (`{name, cams, tracks, nodes, calibrated, arc}`), the first one
 *    opened by the app's own `switchSession`, as a just-saved project. `calibrated: false` leaves every camera
 *    without a calibration, a list all but those it names; `arc: true` stands the calibrated ones on an arc
 *    round (0, 0, 40), so that they can solve 3D (all at one place without it);
 *  - `pose(session, frame, cam, x, track, type, linked)`: a pose, known by its first node's x;
 *  - `files(cams)`: these cameras' videos, for a file chooser;
 *  - `views()`: the shown videos and the colour each shows (its camera's number, or null for
 *    a picture that is no camera's).
 * `drag(page, cams, to)` drops videos on a session in the strip and answers the dialog.
 * `loadCalibration(page, names)` is File ▸ Load Calibration, `saveProject(page)` File ▸ Save, and
 * `saved3d(page)` File ▸ Save and each group's 3D in that file; `reopen(page)` opens the file it downloaded.
 */
import fs from 'node:fs';

export async function sessionPage(browser, port) {
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    page.on('dialog', d => { if (d.type() !== 'beforeunload') d.accept(); });
    await page.goto(`http://localhost:${port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });
    await page.evaluate(async () => {
        const [pd, panes, save, enc] = await Promise.all(['/pose/pose-data.js', '/ui/sessions-panes.js', '/import-export/save-load.js', '/ui/video-encode.js'].map(m => import(m)));
        const { state } = window.__lucid;
        const red = (n) => 30 + 45 * n;      // camera n's videos are this red
        const made = {};
        const video = (n) => made[n] ||= (async () => {
            const canvas = Object.assign(document.createElement('canvas'), { width: 96, height: 64 }), c = canvas.getContext('2d');
            const w = await enc.createMp4Writer({ canvas, width: 96, height: 64, fps: 10, bitrate: 200000, frameCount: 8, keyFrameEveryFrames: 4 });
            for (let i = 0; i < 8; i++) { c.fillStyle = `rgb(${red(n)},80,80)`; c.fillRect(0, 0, 96, 64); await w.addFrame(i); }
            return (await w.finish()).blob.arrayBuffer();
        })();
        const camNumber = (name) => Number(name.match(/\d+$/)[0]);
        window.__sp = {
            async open(specs) {
                save.newProject(true);
                state.sessions = []; state.videoFiles = []; state.views = []; state.decoderPool = []; state._decoderPoolCold = [];
                for (const spec of specs) {
                    const nodes = spec.nodes || ['nose', 'tail'];
                    const turn = (n) => spec.calibrated === false || (spec.calibrated && !spec.calibrated.includes(n)) ? 0 : 0.2 * camNumber(n);
                    const session = new pd.Session(spec.cams.map(n => new pd.Camera(n, [[900, 0, 48], [0, 900, 32], [0, 0, 1]], [0, 0, 0, 0, 0],
                        [0, turn(n), 0], spec.arc ? [-40 * Math.sin(turn(n)), 0, 40 * (1 - Math.cos(turn(n)))] : [0, 0, 0], [96, 64])), new pd.Skeleton('mouse', nodes, [[0, 1]]), spec.tracks || ['track_0'], spec.name);
                    for (const cam of spec.cams) {
                        const file = new File([await video(camNumber(cam))], `${spec.name}-${cam}.mp4`, { type: 'video/mp4' });
                        session.videoFileIndices.push(state.videoFiles.push({ file, name: cam, assignedCamera: cam, videoPath: file.name,
                            decoder: null, videoWidth: 0, videoHeight: 0, frameCount: 0, sessionIdx: state.sessions.length }) - 1);
                    }
                    state.sessions.push(session);
                }
                // `switchSession` leaves one session for another: start from one that is then dropped.
                state.activeSessionIdx = state.sessions.push(new pd.Session([], state.sessions[0].skeleton, [], 'none')) - 1;
                state.session = state.sessions[state.activeSessionIdx];
                await panes.switchSession(0);
                state.sessions.pop();
                panes.populateSessionStrip();
                save.clearDirty();
            },
            pose(s, frame, cam, x, track, type = 'user', linked = false) {
                const session = state.sessions[s], inst = new pd.Instance([[x, 20], [x + 5, 40]], track, type, 1);
                if (!session.frameGroups.has(frame)) session.addFrameGroup(new pd.FrameGroup(frame));
                const fg = session.getFrameGroup(frame);
                if (linked) fg.addInstance(cam, inst); else fg.addUnlinkedInstance(cam, new pd.UnlinkedInstance(inst, cam));
            },
            /** These cameras' videos, to hand to a file chooser. */
            files: (cams) => Promise.all(cams.map(async (n) => ({ name: `cam${n}.mp4`,
                b64: btoa(String.fromCharCode(...new Uint8Array(await video(n)))) }))),
            views() {
                return Object.fromEntries(state.views.map(v => {
                    const seen = v.ctx ? v.ctx.getImageData(v.canvas.width >> 1, v.canvas.height >> 1, 1, 1).data[0] : -1;
                    const n = Math.round((seen - 30) / 45);
                    return [v.name, n >= 0 && Math.abs(red(n) - seen) <= 12 ? n : null];
                }));
            },
        };
    });
    return page;
}

/** File ▸ Load Calibration with these cameras, in this order; or with `file`, as Playwright's `setFiles` takes it. */
export async function loadCalibration(page, names, file) {
    const toml = names.map((name, i) => `[cam_${i}]\nname = "${name}"\nsize = [ 96, 64,]\n` +
        'matrix = [ [ 900.0, 0.0, 48.0,], [ 0.0, 900.0, 32.0,], [ 0.0, 0.0, 1.0,],]\ndistortions = [ 0.0, 0.0, 0.0, 0.0, 0.0,]\n' +
        `rotation = [ 0.0, ${0.2 * (i + 1)}, 0.0,]\ntranslation = [ 0.0, 0.0, 500.0,]\n`).join('\n');
    // The chooser needs the evaluate's user gesture, which an import can outlast.
    await page.evaluate(async () => { window.__loader = await import('/loading/session-loader.js'); });
    const chooser = page.waitForEvent('filechooser');
    await page.evaluate(() => { window.__loading = window.__loader.handleLoadCalibration(); });
    await (await chooser).setFiles(file || { name: 'calibration.toml', mimeType: 'text/plain', buffer: Buffer.from(toml) });
    await page.evaluate(() => window.__loading);
}

/** File ▸ Save: the file it downloads goes on `window.__file`, and its first session's own metadata comes back. */
export async function saveProject(page) {
    const download = page.waitForEvent('download');
    await page.evaluate(async () => { await (await import('/import-export/save-load.js')).saveProjectSlp(); });
    const b64 = fs.readFileSync(await (await download).path()).toString('base64');
    return page.evaluate(async (b64) => {
        window.__file = new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'saved.slp');
        const labels = await window.SleapIO.readSlpStreaming(window.__file,
            { lazy: false, openVideos: false, h5wasmUrl: new URL('lib/h5wasm/h5wasm.iife.js', document.baseURI).href });
        return labels.sessions[0].metadata.lucid;
    }, b64);
}

/** File ▸ Save, and each group's 3D in the first session of the file: its points, null for a point it lacks, or null for no 3D. */
export async function saved3d(page) {
    await saveProject(page);
    return page.evaluate(async () => {
        const labels = await window.SleapIO.readSlpStreaming(window.__file,
            { lazy: false, openVideos: false, h5wasmUrl: new URL('lib/h5wasm/h5wasm.iife.js', document.baseURI).href });
        return [...labels.sessions[0].frameGroups.values()].flatMap(fg => fg.instanceGroups).map(g =>
            g.instance3d ? Array.from(g.instance3d.points.flat ? g.instance3d.points.flat() : g.instance3d.points, v => Number.isNaN(v) ? null : v) : null);
    });
}

/** Open that file, whole or `lazy`, without its videos. -> whether it opened. */
export async function reopen(page, lazy = false) {
    await page.evaluate(async (lazy) => {
        const open = lazy ? (await import('/loading/session-loader.js')).handleLoadProjectSlpLazy : (await import('/import-export/slp-import.js')).handleLoadSlpFile;
        window.__opening = open(window.__file);
    }, lazy);
    await page.waitForSelector('#videoSelectOverlay');
    await page.keyboard.press('Escape');
    return page.evaluate(async () => (await window.__opening) !== false);
}

export async function drag(page, cams, to) {
    await page.evaluate(({ cams, to }) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.setData('text/plain', JSON.stringify(cams));
        document.querySelectorAll('#sessionStripList .session-strip-item')[to].dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    }, { cams, to });
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
}

/** Press a session in the strip and wait until the app has opened it. */
export async function openSession(page, i) {
    const name = await page.evaluate((i) => window.__lucid.state.sessions[i].name, i);
    await page.locator('#sessionStripList .session-strip-item').nth(i).click();
    await page.waitForFunction((n) => document.getElementById('statusText').textContent.startsWith('Switched to ' + n), name, { timeout: 30000 });
}
