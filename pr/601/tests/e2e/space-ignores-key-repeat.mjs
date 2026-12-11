/**
 * space-ignores-key-repeat.mjs — one press of Space toggles Play once, however
 * long it is held.
 *
 * A key held past the system's key-repeat delay sends more keydowns, with
 * `repeat` set. The Space handler (`ui/ui-wiring.js`) toggled playback on each,
 * so a press held a little long started Play and stopped it again at once:
 * seen live on a remote desktop, where the compositor's repeat starts at 125 ms
 * and a 136 ms tap got one repeat at 127 ms.
 *
 *  1. Paused, Space held (one keydown + three repeats): playing, and still
 *     playing after the release.
 *  2. Space pressed again: paused, and held: still paused.
 *  3. The keydowns the page saw really were repeats (`repeat: true`), and each
 *     had its default prevented (no page scroll).
 *  4. Video-less project (timer-driven playback): the same.
 *
 * Fake decoders as in seekbar-click-keeps-playback.mjs.
 *
 * Run: node tests/e2e/space-ignores-key-repeat.mjs   (serves the app itself)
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
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('console', m => {
        if (m.type() !== 'error') return;
        const t = m.text();
        if (/Failed to load resource|net::ERR|404/.test(t)) return;   // absent demo assets
        console.log('  [console.error]', t.slice(0, 300));
        fails++;
    });

    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });

    const N = 3000;
    const CAMS = ['camA', 'camB'];

    // A 2-camera session, every view backed by a fake decoder.
    await page.evaluate(async ({ camNames, N }) => {
        const pd = await import('/pose/pose-data.js');
        const AS = await import('/ui/app-state.js');
        const sp = await import('/ui/sessions-panes.js');
        const { Skeleton, Camera, Session } = pd;

        const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
        const skel = new Skeleton('sk', ['a', 'b'], [[0, 1]]);
        const cams = camNames.map((n, i) =>
            new Camera(n, K, [0, 0, 0, 0, 0], [0, 0.2 * i, 0], [20 * i, 0, 0], [640, 480]));
        const session = new Session(cams, skel, ['track_0'], 'S1');

        function fakeDecoder(vi) {
            const src = document.createElement('canvas');
            src.width = 64; src.height = 48;
            const sctx = src.getContext('2d');
            const d = {
                samples: new Array(N), _fps: 30, _videoReady: true,
                playing: false, pos: 0, t0: 0,
                async getFrame(f) {
                    sctx.fillStyle = `rgb(${f % 256},${40 * vi},7)`;
                    sctx.fillRect(0, 0, 64, 48);
                    return createImageBitmap(src);
                },
                drawCurrentFrame(ctx, w, h) {
                    ctx.fillStyle = `rgb(${d.getCurrentFrameIndex() % 256},${40 * vi},7)`;
                    ctx.fillRect(0, 0, w, h);
                    return true;
                },
                getCurrentFrameIndex() {
                    if (!d.playing) return d.pos;
                    return Math.min(N - 1, d.pos + Math.floor((performance.now() - d.t0) * 30 / 1000));
                },
                seekNativeSettled(f) { d.pos = f; return Promise.resolve(); },
                playNative() { d.playing = true; d.t0 = performance.now(); },
                pauseNative() { if (d.playing) d.pos = d.getCurrentFrameIndex(); d.playing = false; },
                releaseFrames() {},
            };
            return d;
        }

        AS.state.sessions = [session];
        AS.state.session = session;
        AS.state.activeSessionIdx = 0;
        AS.state.totalFrames = N;
        AS.state.fps = 30;
        AS.state.currentFrame = 0;
        AS.state.views = cams.map((c, i) => ({
            name: c.name, videoWidth: 640, videoHeight: 480, canvas: null, decoder: fakeDecoder(i),
        }));
        AS.state.videoFiles = cams.map(c => ({ name: c.name, assignedCamera: c.name }));
        AS.state.viewMode = 'grid';
        AS.state.singleViewIndex = 0;
        AS.paneManager.clearAll();
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();

        // Every Space keydown the page sees, after the app's own handlers ran.
        window.__spaceDowns = [];
        window.addEventListener('keydown', (e) => {
            if (e.key === ' ') window.__spaceDowns.push({ repeat: e.repeat, prevented: e.defaultPrevented });
        });
        await new Promise(r => requestAnimationFrame(r));
    }, { camNames: CAMS, N });

    const wait = (ms) => page.evaluate(ms => new Promise(r => setTimeout(r, ms)), ms);
    const playing = () => page.evaluate(() => !!window.__lucid.state.isPlaying);
    const downs = () => page.evaluate(() => window.__spaceDowns.splice(0));

    // Space held: one keydown, `repeats` auto-repeated keydowns (Playwright marks
    // a second `down` of a held key as a repeat), then the release. Returns
    // whether playback ran right after the first keydown and after the release.
    const holdSpace = async (repeats) => {
        await page.keyboard.down(' ');
        await wait(150);
        const afterFirst = await playing();
        for (let i = 0; i < repeats; i++) { await page.keyboard.down(' '); await wait(40); }
        await page.keyboard.up(' ');
        await wait(150);
        return { afterFirst, afterRelease: await playing() };
    };

    const run = async (label) => {
        await page.evaluate(() => { document.activeElement && document.activeElement.blur && document.activeElement.blur(); document.body.focus(); });
        check(!(await playing()), `${label}: precondition: paused`);
        await downs();

        // 1 — held Space starts Play and the repeats leave it playing
        let r = await holdSpace(3);
        check(r.afterFirst, `${label}: Space starts Play`);
        check(r.afterRelease, `${label}: still playing after Space held through 3 repeats`);

        // 3 — the page really saw repeats, every one with its default prevented
        let d = await downs();
        check(d.length === 4 && !d[0].repeat && d.slice(1).every(x => x.repeat),
            `${label}: the page saw 1 keydown + 3 repeats (${JSON.stringify(d.map(x => x.repeat))})`);
        check(d.every(x => x.prevented), `${label}: every Space keydown had its default prevented`);

        // 2 — the next press pauses, and holding it keeps it paused
        r = await holdSpace(3);
        check(!r.afterFirst, `${label}: the next Space pauses`);
        check(!r.afterRelease, `${label}: still paused after Space held through 3 repeats`);
        await downs();

        // A quick tap still toggles once each way.
        await page.keyboard.press(' ');
        await wait(150);
        check(await playing(), `${label}: a quick tap plays`);
        await page.keyboard.press(' ');
        await wait(150);
        check(!(await playing()), `${label}: a quick tap pauses`);
    };

    check(await page.evaluate(async () => (await import('/ui/app-state.js')).hasRealVideo()), 'precondition: real video (fake decoders)');
    await run('video');

    // =================================================================
    // 4 — video-less project: timer-driven playback, its own Space branch
    // =================================================================
    await page.evaluate(async () => {
        for (const v of window.__lucid.state.views) v.decoder = null;
        await new Promise(r => requestAnimationFrame(r));
    });
    check(!(await page.evaluate(async () => (await import('/ui/app-state.js')).hasRealVideo())), 'precondition: no real video');
    await run('no video');

    await browser.close();
} catch (e) {
    console.log('  ✗ threw:', e && e.message ? e.message : String(e));
    fails++;
    if (browser) await browser.close().catch(() => {});
} finally {
    server.kill();
}

console.log(fails === 0 ? '\nspace-ignores-key-repeat: PASS' : `\nspace-ignores-key-repeat: FAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
