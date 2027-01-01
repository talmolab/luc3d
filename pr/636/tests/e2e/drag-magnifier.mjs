/**
 * drag-magnifier.mjs — while a node is dragged, a zoomed inset in the view's
 * top-right corner shows the video under it (`ui/drag-magnifier.js`).
 *
 * The node's marker hides the feature it is being placed on. The inset shows
 * the video (not the overlay) around the node, 2x what the view shows by
 * default, with − / + buttons. The test paints a known pattern into the
 * view's video canvas (a red 12x12 square, a green 60x16 bar) and reads the
 * inset's own pixels, with real mouse events:
 *   1. a plain click on a node shows no inset;
 *   2. dragging a node onto the red square: the inset is up, upright pane
 *      chrome (a child of the .video-cell), its centre is red, the square is
 *      2x its on-screen size, and the zoom reads "2×";
 *   3. after the release it stays; + makes it 3× (square 1.5x as wide, the
 *      choice kept in localStorage), − twice makes it 1.5×; the pointer
 *      resting on its buttons keeps it; leaving them hides it after the
 *      linger; its picture lets clicks through, only its top bar takes
 *      them, and a new press on the video hides it;
 *   4. the cursor moving into its corner moves it to the top-left;
 *   5. a frame change hides an inset left up after a drag;
 *   6. a node dragged by its NAME: the inset is centred on the node, not
 *      on the cursor;
 *   7. on a view rotated 90°, the horizontal green bar shows vertical, as
 *      on screen;
 *   8. Visibility ▸ "Magnifier while dragging" off: no inset;
 *   9. its size: 270 CSS px in a pane at least 600 px on its smaller side,
 *      45% of the smaller side in a smaller one, sharp at devicePixelRatio.
 *
 * The inset hides on a timer after a release. Where a check reads it after
 * one, the page's clock is stopped before the release and moved on by hand
 * (`page.clock`), so how slow the machine is does not decide whether it is
 * still up.
 *
 * Run: node tests/e2e/drag-magnifier.mjs   (serves the app itself via tests/e2e/lib/harness.mjs)
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

const server = await startServer(repoRoot);
const PORT = server.port;

const RED = [400, 250];      // top-left of the 12x12 red square, video px
const GREEN = [100, 100];    // top-left of the 60x16 green bar

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('console', m => {
        if (m.type() !== 'error') return;
        const t = m.text();
        if (/Failed to load resource|net::ERR|404/.test(t)) return;
        console.log('  [console.error]', t.slice(0, 300));
    });

    // The page's timers run on Playwright's clock: in step with real time
    // until `stopClock`, then only as `page.clock.runFor` moves them.
    await page.clock.install();
    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });

    await page.evaluate(async ([red, green]) => {
        const base = document.baseURI;
        const pd = await import(new URL('pose/pose-data.js', base).href);
        const AS = await import(new URL('ui/app-state.js', base).href);
        const sp = await import(new URL('ui/sessions-panes.js', base).href);
        const R = await import(new URL('ui/rendering.js', base).href);
        const M = await import(new URL('ui/drag-magnifier.js', base).href);
        const { Camera, Session, Skeleton, FrameGroup, Instance, InstanceGroup } = pd;

        const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
        const cams = ['camA', 'camB'].map((n, i) =>
            new Camera(n, K, [0, 0, 0, 0, 0], [0, 0.2 * i, 0], [20 * i, 0, 0], [640, 480]));
        const session = new Session(cams,
            new Skeleton('sk', ['nose_tip_long', 'tail_base_long'], [[0, 1]]), ['track_0'], 'S1');
        const fg = new FrameGroup(0);
        session.addFrameGroup(fg);
        const grouped = new Instance([[200, 200], [330, 300]], 0, 'user', 1);
        fg.addInstance('camA', grouped);
        const group = new InstanceGroup(1, 0);
        group.addInstance('camA', grouped);
        session.instanceGroups.set(0, [group]);

        AS.state.sessions = [session];
        AS.state.activeSessionIdx = 0;
        AS.state.session = session;
        AS.state.totalFrames = 1;
        AS.state.currentFrame = 0;
        AS.state.views = cams.map(c => ({ name: c.name, videoWidth: 640, videoHeight: 480, canvas: null }));
        AS.state.videoFiles = cams.map(c => ({ name: c.name, assignedCamera: c.name }));
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();

        window.__paint = () => {
            const v = AS.state.views.find(x => x.name === 'camA');
            const ctx = v.canvas.getContext('2d');
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.fillStyle = '#000000';
            ctx.fillRect(0, 0, v.canvas.width, v.canvas.height);
            const sx = v.canvas.width / 640, sy = v.canvas.height / 480;
            ctx.fillStyle = '#ff0000';
            ctx.fillRect(red[0] * sx, red[1] * sy, 12 * sx, 12 * sy);
            ctx.fillStyle = '#00ff00';
            ctx.fillRect(green[0] * sx, green[1] * sy, 60 * sx, 16 * sy);
        };
        window.__videoToClient = (viewName, vx, vy) => {
            const v = AS.state.views.find(x => x.name === viewName);
            const el = v.overlayCanvas;
            const r = el.getBoundingClientRect();
            const k = el.offsetWidth / v.videoWidth;
            const rot = (v.rotation || 0) * Math.PI / 180;
            const ox = (vx - v.videoWidth / 2) * k, oy = (vy - v.videoHeight / 2) * k;
            return [r.left + r.width / 2 + ox * Math.cos(rot) - oy * Math.sin(rot),
                r.top + r.height / 2 + ox * Math.sin(rot) + oy * Math.cos(rot)];
        };
        window.__cssPerVideo = (viewName) => {
            const v = AS.state.views.find(x => x.name === viewName);
            return v.overlayCanvas.offsetWidth * ((v.zoom && v.zoom.scale) || 1) / v.videoWidth;
        };
        // The inset: visible?, where, its zoom text, and runs of a colour
        // through its centre (row and column), in CSS px.
        window.__inset = (viewName, colour) => {
            const el = document.querySelector(`.drag-magnifier[data-view-name="${viewName}"]`);
            if (!el) return { exists: false, shown: false };
            const shown = !el.hidden && getComputedStyle(el).display !== 'none';
            if (!shown) return { exists: true, shown: false };
            const c = el.querySelector('canvas');
            const ctx = c.getContext('2d');
            const w = c.width, h = c.height, cx = Math.floor(w / 2), cy = Math.floor(h / 2);
            const dpr = w / c.offsetWidth || 1;
            const is = (x, y) => {
                const d = ctx.getImageData(x, y, 1, 1).data;
                return colour === 'red' ? (d[0] > 200 && d[1] < 80 && d[2] < 80)
                    : (d[1] > 200 && d[0] < 80 && d[2] < 80);
            };
            // Runs are measured 3 CSS px off the centre: the crosshair's arms
            // lie along the centre row and column (outside its 5-px gap).
            const off = Math.round(3 * dpr);
            let row = 0, col = 0;
            for (let x = 0; x < w; x++) if (is(x, cy + off)) row++;
            for (let y = 0; y < h; y++) if (is(cx + off, y)) col++;
            return {
                exists: true, shown,
                parentIsCell: el.parentElement && el.parentElement.classList.contains('video-cell'),
                left: el.classList.contains('drag-magnifier-left'),
                zoomText: (el.querySelector('.drag-magnifier-zoom') || {}).textContent,
                centre: is(cx, cy),   // the crosshair leaves the centre pixel clear
                rowCss: row / dpr, colCss: col / dpr,
                rect: (() => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; })(),
            };
        };
        window.__t = { grouped, AS, R, M };
        try { localStorage.removeItem(M.MAGNIFIER_ZOOM_KEY); } catch (e) { /* */ }
        window.__lucidMagnifierLingerMs = 400;
    }, [RED, GREEN]);
    await page.waitForFunction(
        () => window.__lucid.state.views.every(v => !!v.overlayCanvas), null, { timeout: 30000 });
    await page.evaluate(() => { window.__paint(); window.__t.R.drawAllOverlays(0); });
    await page.waitForTimeout(200);

    const toClient = (view, v) => page.evaluate(([vn, a, b]) => window.__videoToClient(vn, a, b), [view, v[0], v[1]]);
    const inset = (view, colour = 'red') => page.evaluate(([v, c]) => window.__inset(v, c), [view, colour]);
    const nodeAt = (n) => page.evaluate((i) => [window.__t.grouped.getX(i), window.__t.grouped.getY(i)], n);
    const redCentre = [RED[0] + 6, RED[1] + 6];
    const greenCentre = [GREEN[0] + 30, GREEN[1] + 8];

    // Press on `from` (video px) and move to `to` (video px), button held.
    const dragTo = async (view, from, to) => {
        const [x0, y0] = await toClient(view, from);
        const [x1, y1] = await toClient(view, to);
        await page.mouse.move(x0, y0);
        await page.mouse.down();
        for (let s = 1; s <= 8; s++) await page.mouse.move(x0 + (x1 - x0) * s / 8, y0 + (y1 - y0) * s / 8);
    };

    // Stop the page's clock (`page.clock.resume()` starts it). `pauseAt`
    // takes only a time still to come, so stop a minute on.
    const stopClock = async () => page.clock.pauseAt(await page.evaluate(() => Date.now()) + 60000);

    // 1 — a plain click shows nothing.
    {
        const [x, y] = await toClient('camA', await nodeAt(1));
        await page.mouse.click(x, y);
        await page.waitForTimeout(100);
        const m = await inset('camA');
        check(!m.shown, 'a click on a node without a drag shows no magnifier');
    }

    // 2 — drag node 1 onto the red square.
    const cpv = await page.evaluate(() => window.__cssPerVideo('camA'));
    {
        await dragTo('camA', await nodeAt(1), redCentre);
        const m = await inset('camA');
        check(m.shown, 'dragging a node shows the magnifier');
        check(m.parentIsCell, 'it is pane chrome (a child of the .video-cell, upright)');
        check(m.centre, 'its centre shows the video under the node (red)');
        check(m.zoomText === '2×', `it reads 2× (got ${m.zoomText})`);
        const want = 12 * cpv * 2;
        check(Math.abs(m.rowCss - want) <= 2.5,
            `the 12-px square is 2x its on-screen size: ${m.rowCss.toFixed(1)} CSS px, want ${want.toFixed(1)}`);
        check(!m.left, 'it sits top-right');
        await stopClock();   // for section 3, which reads the inset after this release
        await page.mouse.up();
    }

    // 3 — it stays after the release; − / +; hover keeps it; leaving hides it.
    {
        let m = await inset('camA');
        check(m.shown, 'it stays up right after the release');
        const before = m.rowCss;
        const plus = await page.$('.drag-magnifier[data-view-name="camA"] .drag-magnifier-btn[data-step="1"]');
        await plus.hover();
        await page.clock.runFor(600);   // past the 400 ms linger: hovered, so it stays
        m = await inset('camA');
        check(m.shown, 'the pointer resting on it keeps it up past the linger');
        await plus.click();
        m = await inset('camA');
        check(m.zoomText === '3×', `+ makes it 3× (got ${m.zoomText})`);
        check(Math.abs(m.rowCss - before * 1.5) <= 2.5,
            `the square grows 1.5x: ${before.toFixed(1)} -> ${m.rowCss.toFixed(1)} CSS px`);
        const stored = await page.evaluate(() => localStorage.getItem(window.__t.M.MAGNIFIER_ZOOM_KEY));
        check(stored === '3', `the zoom is kept in localStorage (got ${stored})`);
        const minus = await page.$('.drag-magnifier[data-view-name="camA"] .drag-magnifier-btn[data-step="-1"]');
        await minus.click();
        await minus.click();
        m = await inset('camA');
        check(m.zoomText === '1.5×', `− twice makes it 1.5× (got ${m.zoomText})`);
        const moved = await nodeAt(1);
        check(Math.hypot(moved[0] - redCentre[0], moved[1] - redCentre[1]) < 3.5,
            `clicking its buttons did not touch the pose (${moved.map(v => v.toFixed(1))})`);
        await page.mouse.move(5, 5);
        await page.clock.runFor(700);
        m = await inset('camA');
        check(!m.shown, 'leaving it hides it after the linger');
        // Back to 2× for the rest.
        await page.evaluate(() => localStorage.setItem(window.__t.M.MAGNIFIER_ZOOM_KEY, '2'));
        await page.clock.resume();
    }

    // 3b — the picture lets clicks through to what is under it; only the
    // − / + bar takes the mouse. A new press on the video hides it.
    {
        await page.waitForTimeout(700);
        await dragTo('camA', await nodeAt(0), [240, 230]);
        await stopClock();   // so only the press below can hide it
        await page.mouse.up();
        let m = await inset('camA');
        check(m.shown, 'up after a release');
        const hit = await page.evaluate(() => {
            const el = document.querySelector('.drag-magnifier[data-view-name="camA"]');
            const r = el.getBoundingClientRect();
            const bar = el.querySelector('.drag-magnifier-bar').getBoundingClientRect();
            const under = document.elementFromPoint((r.left + r.right) / 2, r.bottom - 10);
            const onBar = document.elementFromPoint((bar.left + bar.right) / 2, (bar.top + bar.bottom) / 2);
            return { pictureThrough: !!under && !el.contains(under), barTakes: !!onBar && el.contains(onBar),
                barAtTop: bar.top - r.top < 12 };
        });
        check(hit.pictureThrough, 'a click on the picture goes through to what is under it');
        check(hit.barTakes, 'the − / + bar takes clicks');
        check(hit.barAtTop, 'the bar sits along its top edge');
        const [ex, ey] = await toClient('camA', [80, 420]);   // empty video
        await page.mouse.click(ex, ey);
        m = await inset('camA');
        check(!m.shown, 'a new press on the video hides it');
        await page.clock.resume();
    }

    // 4 — the cursor in its corner moves it to the top-left.
    {
        await dragTo('camA', await nodeAt(0), [250, 250]);
        let m = await inset('camA');
        check(m.shown && !m.left, 'top-right while the cursor is away');
        const r = m.rect;
        await page.mouse.move((r[0] + r[2]) / 2, (r[1] + r[3]) / 2, { steps: 4 });
        m = await inset('camA');
        check(m.shown && m.left, 'the cursor in its corner moves it to the top-left');
        await page.mouse.up();
    }

    // 5 — a frame change hides an inset left up after a drag.
    {
        await page.waitForTimeout(700);
        await dragTo('camA', await nodeAt(0), [260, 240]);
        await stopClock();   // so only the frame change can hide it
        await page.mouse.up();
        let m = await inset('camA');
        check(m.shown, 'up after a release');
        await page.evaluate(() => window.__t.M.syncDragMagnifierFrame(7));
        m = await inset('camA');
        check(!m.shown, 'a frame change hides it');
        await page.clock.resume();
    }

    // 6 — dragged by its NAME: centred on the node, not the cursor.
    {
        await page.evaluate(() => window.__t.R.drawAllOverlays(0));
        // Put node 1 away from the square, then drag its label so the NODE
        // lands on the square while the cursor is somewhere else.
        const lab = await page.evaluate(() => {
            window.__t.grouped.setPoint(1, 300, 380);
            window.__t.R.drawAllOverlays(0);
            const v = window.__t.AS.state.views.find(x => x.name === 'camA');
            const g = window.__t.grouped;
            const e = v.nodeLabelHits && v.nodeLabelHits.entries.find(x => x.instance === g && x.nodeIdx === 1);
            if (!e) return null;
            const c = e.corners;
            return [g.getX(1) + (c[0] + c[2] + c[4] + c[6]) / 4, g.getY(1) + (c[1] + c[3] + c[5] + c[7]) / 4];
        });
        check(!!lab, 'node 1\'s label is drawn');
        if (lab) {
            const node = await nodeAt(1);
            const off = [lab[0] - node[0], lab[1] - node[1]];
            await dragTo('camA', lab, [redCentre[0] + off[0], redCentre[1] + off[1]]);
            const m = await inset('camA');
            const now = await nodeAt(1);
            check(Math.hypot(now[0] - redCentre[0], now[1] - redCentre[1]) < 3.5,
                `the node landed on the square (${now.map(v => v.toFixed(1))})`);
            check(m.shown && m.centre,
                `the magnifier is centred on the node, not the cursor (shown ${m.shown}, centre red ${m.centre})`);
            await page.mouse.up();
        }
    }

    // 7 — rotated 90°: the horizontal bar shows vertical.
    {
        await page.waitForTimeout(700);
        const ok = await page.evaluate(() => {
            const AS = window.__t.AS;
            const v = AS.state.views.find(x => x.name === 'camA');
            v.rotation = 90;
            if (!AS.videoController || typeof AS.videoController.applyZoom !== 'function') return false;
            AS.videoController.applyZoom(v);
            window.__t.R.drawAllOverlays(0);
            return true;
        });
        check(ok, 'rotated the view');
        if (ok) {
            await page.waitForTimeout(100);
            await dragTo('camA', await nodeAt(0), greenCentre);
            const m = await inset('camA', 'green');
            check(m.shown && m.centre, 'rotated: the inset shows the bar under the node');
            check(m.colCss > m.rowCss * 3,
                `rotated: the horizontal bar shows vertical, as on screen (column ${m.colCss.toFixed(1)} vs row ${m.rowCss.toFixed(1)} CSS px)`);
            await page.mouse.up();
            await page.evaluate(() => {
                const AS = window.__t.AS;
                const v = AS.state.views.find(x => x.name === 'camA');
                v.rotation = 0;
                AS.videoController.applyZoom(v);
                window.__t.R.drawAllOverlays(0);
            });
        }
    }

    // 8 — switched off in the Visibility panel.
    {
        await page.waitForTimeout(700);
        await page.evaluate(() => {
            const el = document.getElementById('visDragMagnifier');
            el.checked = false;
            el.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await dragTo('camA', await nodeAt(0), [300, 260]);
        const m = await inset('camA');
        check(!m.shown, 'with "Magnifier while dragging" off, a drag shows none');
        await page.mouse.up();
        await page.evaluate(() => {
            const el = document.getElementById('visDragMagnifier');
            el.checked = true;
            el.dispatchEvent(new Event('change', { bubbles: true }));
        });
    }

    // 9 — its size: 270 CSS px in a pane at least 600 px on its smaller side
    // (1.5x the old 180), sharp at devicePixelRatio, centred on the node, its
    // − / + bar in the top-right corner; in a smaller pane 45% of the pane's
    // smaller side (the two-view grid here, 280 px wide).
    const sizeAt = async (label) => {
        await page.waitForTimeout(700);
        await page.evaluate(() => { window.__paint(); window.__t.R.drawAllOverlays(0); });
        await page.waitForTimeout(150);
        // Node 1 already sits on the square: take it off and back, so the
        // drag passes the dead zone.
        const [x0, y0] = await toClient('camA', await nodeAt(1));
        const [x1, y1] = await toClient('camA', redCentre);
        await page.mouse.move(x0, y0);
        await page.mouse.down();
        for (let s = 1; s <= 6; s++) await page.mouse.move(x0 + 5 * s, y0 + 5 * s);
        for (let s = 1; s <= 6; s++) await page.mouse.move(x0 + 30 + (x1 - x0 - 30) * s / 6, y0 + 30 + (y1 - y0 - 30) * s / 6);
        const m = await inset('camA');
        const geo = await page.evaluate(() => {
            const el = document.querySelector('.drag-magnifier[data-view-name="camA"]');
            const c = el.querySelector('canvas');
            const cell = el.parentElement;
            const bar = el.querySelector('.drag-magnifier-bar').getBoundingClientRect();
            const r = el.getBoundingClientRect();
            return { cell: [cell.clientWidth, cell.clientHeight], backing: [c.width, c.height],
                css: [c.offsetWidth, c.offsetHeight], box: [el.offsetWidth], dpr: window.devicePixelRatio || 1,
                barRight: r.right - bar.right, barTop: bar.top - r.top };
        });
        await page.mouse.up();
        const short = Math.min(geo.cell[0], geo.cell[1]);
        const want = Math.round(Math.max(96, Math.min(270, short * 0.45)));
        check(m.shown && m.centre, `${label}: shown, centred on the node`);
        check(geo.css[0] === want && geo.css[1] === want,
            `${label}: pane ${geo.cell.join('x')} CSS px -> inset ${geo.css.join('x')}, want ${want}x${want}`);
        check(geo.backing[0] === Math.round(want * geo.dpr) && geo.backing[1] === geo.backing[0],
            `${label}: backing store ${geo.backing.join('x')} at dpr ${geo.dpr}`);
        check(geo.barRight >= 0 && geo.barRight <= 8 && geo.barTop >= 0 && geo.barTop <= 8,
            `${label}: − / + bar in its top-right corner (${geo.barRight.toFixed(1)}, ${geo.barTop.toFixed(1)} px in)`);
        return { want, short };
    };
    {
        const grid = await sizeAt('two-view grid');
        check(grid.want < 270 && grid.want === Math.round(grid.short * 0.45),
            `a narrow pane (${grid.short} px) gets 45% of its smaller side (${grid.want})`);
        await page.setViewportSize({ width: 1600, height: 1000 });
        await page.evaluate(async () => {
            const AS = window.__t.AS;
            const sp = await import(new URL('ui/sessions-panes.js', document.baseURI).href);
            AS.paneManager.clearAll();
            AS.paneManager.addVideoPanel('camA');
            await new Promise(r => requestAnimationFrame(r));
            sp.refreshPaneInteractions();
            await new Promise(r => requestAnimationFrame(r));
        });
        await page.waitForFunction(() => {
            const v = window.__lucid.state.views.find(x => x.name === 'camA');
            return v.overlayCanvas && v.overlayCanvas.isConnected && v.canvas;
        }, null, { timeout: 10000 });
        const single = await sizeAt('camA alone');
        check(single.short >= 600 && single.want === 270,
            `one view alone (${single.short} px on its smaller side) gets the full 270 CSS px (got ${single.want})`);
    }

    await browser.close();
} catch (e) {
    console.log('  ✗ threw:', e && e.stack || e);
    fails++;
    if (browser) await browser.close().catch(() => {});
} finally {
    server.kill();
}

console.log(fails ? `\nFAIL — ${fails} check(s) failed` : '\nPASS');
process.exit(fails ? 1 : 0);
