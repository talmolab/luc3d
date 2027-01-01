/**
 * session-project.js — a small project of several sessions, each camera with a real video of
 * one colour, for the tests that move videos between sessions and remove sessions.
 *
 * `sessionPage(browser, port)` opens the app and puts these on `window.__sp`:
 *  - `open(specs)`: a project of these sessions (`{name, cams, tracks, nodes, calibrated}`), the first one
 *    opened by the app's own `switchSession`, as a just-saved project;
 *  - `pose(session, frame, cam, x, track, type, linked)`: a pose, known by its first node's x;
 *  - `files(cams)`: these cameras' videos, for a file chooser;
 *  - `views()`: the shown videos and the colour each shows (its camera's number, or null for
 *    a picture that is no camera's).
 * `drag(page, cams, to)` drops videos on a session in the strip and answers the dialog.
 */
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
                    const session = new pd.Session(spec.cams.map(n => new pd.Camera(n, [[900, 0, 48], [0, 900, 32], [0, 0, 1]], [0, 0, 0, 0, 0],
                        [0, spec.calibrated === false ? 0 : 0.2 * camNumber(n), 0], [0, 0, 0], [96, 64])), new pd.Skeleton('mouse', nodes, [[0, 1]]), spec.tracks || ['track_0'], spec.name);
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
