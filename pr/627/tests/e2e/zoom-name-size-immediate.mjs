/**
 * zoom-name-size-immediate.mjs — after a mouse-wheel zoom step, node and track
 * names are already at their own size in the very next frame painted.
 *
 * Names keep a constant on-screen size whatever the zoom: the overlay draws
 * them at `labelDisplayScale` backing px per CSS px, which has the zoom in its
 * denominator. But the overlay canvas sits in the `.canvas-wrapper` that
 * `applyZoom` CSS-scales, so between a zoom and the overlay's next redraw the
 * names (and nodes and lines) are magnified with the picture. The redraw used
 * to wait for a 200 ms debounce (`onZoomChange`), so on every wheel step the
 * names grew or shrank with the video and only snapped back once the wheel had
 * rested for 200 ms: "latency with changes to the node label text size".
 *
 * Measured here through the real wheel handler and the real render path:
 *   1. the frame painted right after one wheel step already shows the names
 *      at the size they settle at for that zoom (read in a rAF queued from a
 *      bubble-phase wheel listener, which runs after any rAF the app queued
 *      from its own handler; settled = 400 ms later, past the old debounce),
 *      and how long they took to get there;
 *   2. a wheel step over one view redraws that view only (a redraw per step
 *      must not redraw every camera of an 8-camera project);
 *   3. a burst of wheel events within one frame redraws once;
 *   4. a zoom of every view (the `+` key's path) redraws each, at its size.
 *
 * On-screen name size = the label font's backing px × (box CSS px × zoom now)
 * / the overlay's full virtual width at its last draw.
 *
 * Run: node tests/e2e/zoom-name-size-immediate.mjs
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
// Names are drawn in whole backing pixels, so at a given zoom their size can
// sit ~2 % off the label size (12.24 px for 12 at zoom 1.21); "at size" allows
// 5 %. Lag is checked against the size the names settle at, at the same zoom
// (LAG_TOL): one wheel notch is 10 %, the zooms in §3–§4 25–46 %.
const TOL = 0.05;
const LAG_TOL = 0.005;

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + String(e).slice(0, 300)));
    page.on('console', m => { if (m.type() === 'error') errs.push('console.error: ' + m.text().slice(0, 300)); });

    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });

    // ---- fixture: two cameras in a grid, one labelled animal in each ----
    await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js');
        const AS = await import('/ui/app-state.js');
        const sp = await import('/ui/sessions-panes.js');
        const rendering = await import('/ui/rendering.js');
        const { Skeleton, Camera, Instance, InstanceGroup, FrameGroup, Session } = pd;
        const names = ['camA', 'camB'];
        const cams = names.map(n => new Camera(n, [[600, 0, 320], [0, 600, 240], [0, 0, 1]],
            [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]));
        const skel = new Skeleton('sk', ['nose', 'neck', 'tail'], [[0, 1], [1, 2]]);
        const session = new Session(cams, skel, ['track_0'], 'ZoomNames');
        const fg = new FrameGroup(0);
        session.addFrameGroup(fg);
        const g = new InstanceGroup(10, null);
        for (const n of names) {
            const inst = new Instance([[300, 220], [330, 240], [380, 260]], 0, 'user', 1);
            g.addInstance(n, inst);
            fg.addInstance(n, inst);
        }
        session.instanceGroups.set(0, [g]);
        AS.state.sessions = [session];
        AS.state.activeSessionIdx = 0;
        AS.state.session = session;
        AS.state.totalFrames = 10;
        AS.state.currentFrame = 0;
        AS.state.fps = 30;
        AS.state.isPlaying = false;
        AS.state.triangulationResults = new Map();
        const decoder = { getFrame: () => Promise.resolve(null), releaseFrames() {} };
        AS.state.views = names.map(n => ({ name: n, videoWidth: 640, videoHeight: 480, canvas: null, decoder }));
        AS.state.videoFiles = names.map(n => ({ name: n, assignedCamera: n }));
        AS.state.viewMode = 'grid';
        AS.state.singleViewIndex = 0;
        AS.paneManager.clearAll();
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();
        await new Promise(r => requestAnimationFrame(r));
        sp.refreshPaneInteractions();
        await new Promise(r => requestAnimationFrame(r));

        // The last bold (label) font set on each overlay canvas, and a count
        // of overlay draws per view (`drawAllOverlays` gives every view it
        // draws a new `nodeLabelHits`).
        const proto = CanvasRenderingContext2D.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'font');
        window.__labelPx = new Map();
        Object.defineProperty(proto, 'font', {
            configurable: true,
            get() { return desc.get.call(this); },
            set(v) {
                const m = /^bold (\d+(?:\.\d+)?)px/.exec(String(v));
                if (m) window.__labelPx.set(this.canvas, parseFloat(m[1]));
                desc.set.call(this, v);
            },
        });
        window.__draws = {};
        for (const v of AS.state.views) {
            window.__draws[v.name] = 0;
            let hits = v.nodeLabelHits;
            Object.defineProperty(v, 'nodeLabelHits', {
                configurable: true,
                get() { return hits; },
                set(x) { hits = x; window.__draws[v.name]++; },
            });
        }
        window.__view = (n) => AS.state.views.find(v => v.name === n);
        /** The names' on-screen size (CSS px) as the page shows them now. */
        window.__namePx = (n) => {
            const v = window.__view(n);
            const px = window.__labelPx.get(v.overlayCanvas);
            const plan = v._overlayPlan;
            if (px == null || !plan) return NaN;
            const boxW = parseFloat(v.canvas.style.width) || v.canvas.offsetWidth;
            return px * boxW * (v.zoom ? v.zoom.scale : 1) / plan.fullW;
        };
        rendering.drawAllOverlays(0);
    });
    await page.waitForTimeout(300);

    const want = await page.evaluate(() =>
        parseInt(document.getElementById('visUserLabelSize').value, 10) || 11);
    const restA = await page.evaluate(() => window.__namePx('camA'));
    check(Math.abs(restA - want) <= want * TOL,
        `precondition: at rest camA's names are ${want} CSS px on screen (got ${restA.toFixed(2)})`);

    const cellCentre = (n) => page.evaluate((n) => {
        const r = window.__view(n).canvas.closest('.video-cell').getBoundingClientRect();
        return [r.left + r.width / 2, r.top + r.height / 2];
    }, n);

    // ---- 1. one wheel step: the next painted frame has the names at size ----
    async function wheelStep(deltaY) {
        await page.evaluate(({ LAG_TOL }) => {
            window.__drawsBefore = Object.assign({}, window.__draws);
            window.__watch = new Promise((resolve) => {
                const onWheel = () => {
                    window.removeEventListener('wheel', onWheel);
                    const t0 = performance.now();
                    const samples = [];
                    const tick = () => {
                        samples.push([performance.now() - t0, window.__namePx('camA')]);
                        if (samples[samples.length - 1][0] < 400) { requestAnimationFrame(tick); return; }
                        const settled = samples[samples.length - 1][1];
                        const at = samples.find(([, px]) => Math.abs(px - settled) <= settled * LAG_TOL);
                        resolve({ first: samples[0][1], settled, settledMs: at ? at[0] : Infinity });
                    };
                    requestAnimationFrame(tick);
                };
                // Bubble phase on window: runs after the view's own wheel
                // handler, so this rAF is queued after any the app queued.
                window.addEventListener('wheel', onWheel);
            });
        }, { LAG_TOL });
        const [x, y] = await cellCentre('camA');
        await page.mouse.move(x, y);
        await page.mouse.wheel(0, deltaY);
        return page.evaluate(() => window.__watch);
    }

    for (const [label, dy] of [['in', -100], ['in again', -100], ['out', 100]]) {
        const zBefore = await page.evaluate(() => window.__view('camA').zoom.scale);
        const r = await wheelStep(dy);
        const zAfter = await page.evaluate(() => window.__view('camA').zoom.scale);
        console.log(`  wheel ${label}: zoom ${zBefore.toFixed(3)} → ${zAfter.toFixed(3)}; names in the next frame ${r.first.toFixed(2)} px, settled ${r.settled.toFixed(2)} px (label size ${want}); at their settled size after ${r.settledMs === Infinity ? '> 400' : r.settledMs.toFixed(1)} ms`);
        check(zAfter !== zBefore, `precondition: the wheel ${label} changed camA's zoom`);
        check(Math.abs(r.first - r.settled) <= r.settled * LAG_TOL,
            `wheel ${label}: the frame painted after the step shows names at their settled size (${r.first.toFixed(2)} vs ${r.settled.toFixed(2)} px)`);
        check(Math.abs(r.settled - want) <= want * TOL,
            `wheel ${label}: … which is the label size, ${want} px (got ${r.settled.toFixed(2)})`);
    }

    // ---- 2. only the zoomed view is redrawn ----
    await page.waitForTimeout(400); // past the old 200 ms debounce
    const d2 = await page.evaluate(() => ({ before: window.__drawsBefore, now: window.__draws }));
    check(d2.now.camB === d2.before.camB,
        `a wheel step over camA leaves camB undrawn (camB draws ${d2.before.camB} → ${d2.now.camB})`);
    check(d2.now.camA > d2.before.camA, `… and redraws camA (${d2.before.camA} → ${d2.now.camA})`);

    // ---- 3. a burst of wheel events in one frame draws once ----
    const burst = await page.evaluate(async () => {
        const v = window.__view('camA');
        const cell = v.canvas.closest('.video-cell');
        const r = cell.getBoundingClientRect();
        await new Promise(res => requestAnimationFrame(res));
        const before = window.__draws.camA;
        const z0 = v.zoom.scale;
        for (let i = 0; i < 4; i++) {
            cell.dispatchEvent(new WheelEvent('wheel', {
                deltaY: -100, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
                bubbles: true, cancelable: true,
            }));
        }
        const z1 = v.zoom.scale;
        await new Promise(res => requestAnimationFrame(res));
        await new Promise(res => setTimeout(res, 0));
        return { draws: window.__draws.camA - before, z0, z1, px: window.__namePx('camA') };
    });
    check(burst.z1 > burst.z0 * 1.3, `precondition: four wheel events zoomed camA ${burst.z0.toFixed(2)} → ${burst.z1.toFixed(2)}`);
    check(burst.draws === 1, `four wheel events in one frame redraw camA once (got ${burst.draws})`);
    check(Math.abs(burst.px - want) <= want * TOL, `… at ${want} px (got ${burst.px.toFixed(2)})`);

    // ---- 4. zooming every view redraws each, at its size, next frame ----
    const all = await page.evaluate(async () => {
        const AS = await import('/ui/app-state.js');
        await new Promise(res => requestAnimationFrame(res));
        const before = Object.assign({}, window.__draws);
        AS.videoController.zoomAllVideos(1.25);
        await new Promise(res => requestAnimationFrame(res));
        await new Promise(res => setTimeout(res, 0));
        return {
            drawsA: window.__draws.camA - before.camA, drawsB: window.__draws.camB - before.camB,
            a: window.__namePx('camA'), b: window.__namePx('camB'),
        };
    });
    check(all.drawsA === 1 && all.drawsB === 1, `zooming every view redraws each once (camA ${all.drawsA}, camB ${all.drawsB})`);
    check(Math.abs(all.a - want) <= want * TOL && Math.abs(all.b - want) <= want * TOL,
        `… names at ${want} px in both the next frame (camA ${all.a.toFixed(2)}, camB ${all.b.toFixed(2)})`);

    check(errs.length === 0, `no page errors${errs.length ? ': ' + errs.join(' | ') : ''}`);
} catch (e) {
    console.error(e);
    fails++;
} finally {
    if (browser) await browser.close();
    server.kill("SIGTERM");
}
console.log(fails ? `\nFAIL: ${fails} check(s)` : '\nPASS');
process.exit(fails ? 1 : 0);
