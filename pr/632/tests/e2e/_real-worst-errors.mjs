/**
 * _real-worst-errors.mjs — the Suggestions panel's Reprojection error method on a real
 * tracked and triangulated project: how long Generate takes, how long it holds the page,
 * and whether it lists the places it should. A measuring tool, not part of the suite.
 *
 *   node tests/e2e/_real-worst-errors.mjs <project.slp> --fps=<rate> [options]
 *     --cutoff=<px>        the panel's Cut-off (default: empty, from the recording)
 *     --places=<n>         the panel's Places (default 50)
 *     --no-tail            tick Leave out the tail
 *     --expected=<json>    places that should be listed: `{first50: [{frame, camera, node}]}`,
 *                          0-based; one is found when a listed place is within 1 s of it
 *     --need=<n>           how many of them (default 45); fewer fails
 *     --max-seconds=<s>    Generate may take this long (more fails)
 *     --eager              open with the eager loader (default: lazily, as File ▸ Open does
 *                          with a large project)
 *     --out=<json>         write the list, each place with every pose on its frame in every
 *                          camera and where the 3D puts its node, to draw or check by eye
 *
 * A project from per-camera predictions: `cli/track.mjs --slp … --calibration …
 * --num-animals N --fps R --no-smooth --out project.slp` (DLT, the app's default).
 * Prints counts, times and px only; the names in the file stay in `--out`.
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const project = args.find(a => !a.startsWith('--'));
const opt = (name, or) => { const a = args.find(x => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : or; };
const fps = Number(opt('fps', 0));
if (!project || !(fps > 0)) { console.error('usage: node tests/e2e/_real-worst-errors.mjs <project.slp> --fps=<rate> [options]'); process.exit(2); }
const places = Number(opt('places', 50)), cutoff = opt('cutoff', '');
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

const server = await startServer();
let browser;
try {
    browser = await launchBrowser({ args: ['--enable-precise-memory-info'] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('crash', () => { console.log('  the tab crashed'); process.exit(1); });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.SleapIO, null, { timeout: 60000 });
    await page.evaluate(() => {
        const i = document.createElement('input');
        i.type = 'file'; i.id = '__file'; i.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(i);
    });
    await page.setInputFiles('#__file', path.resolve(project));
    const t = Date.now();
    await page.evaluate((eager) => {
        window.__load = null;
        const file = document.getElementById('__file').files[0];
        (eager ? import('/import-export/slp-import.js').then(m => m.handleLoadSlpFile(file))
            : import('/loading/session-loader.js').then(m => m.handleLoadProjectSlpLazy(file)))
            .then(() => { window.__load = 'ok'; }, e => { window.__load = String(e && e.stack || e); });
        // The videos stay out: skip the prompt for them.
        const skip = setInterval(() => {
            const b = [...document.querySelectorAll('button')].find(x => /^(Skip|Later)/.test(x.textContent.trim()) && x.offsetParent);
            if (b) b.click();
            else if (window.__load) clearInterval(skip);
        }, 200);
    }, args.includes('--eager'));
    await page.waitForFunction(() => window.__load, null, { timeout: 600000, polling: 200 });
    const info = await page.evaluate(async (rate) => {
        if (window.__load !== 'ok') return { error: window.__load };
        const AS = await import('/ui/app-state.js');
        AS.state.fps = rate;
        (await import('/ui/panel-rail.js')).showPanelTab('tabSuggestions');
        const s = AS.state.session;
        let groups = 0, solved = 0;
        for (const gs of s.instanceGroups.values()) for (const g of gs) { groups++; if (g.points3d) solved++; }
        return { lazy: !!s.lazyLoader, cameras: s.cameras.length, nodes: s.skeleton.nodes.length, animals: s.identities.length,
            frames: s.instanceGroups.size, groups, solved, resident: s.frameGroups.size };
    }, fps);
    if (info.error) throw new Error(info.error);
    console.log(`opened in ${((Date.now() - t) / 1000).toFixed(1)} s:`, JSON.stringify(info));

    await page.selectOption('#suggMethod', 'reprojection_error');
    await page.fill('#suggErrPlaces', String(places));
    await page.fill('#suggErrCutoff', String(cutoff));
    if (args.includes('--no-tail')) await page.check('#suggErrNoTail');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());

    for (let run = 1; run <= 3; run++) {
        const r = await page.evaluate(async () => {
            const over = document.getElementById('loadingOverlay');
            // The longest the page went without running a task: what a key press would wait.
            let held = 0, last = performance.now(), on = true, paints = 0;
            const tick = () => { const n = performance.now(); held = Math.max(held, n - last); last = n; if (on) setTimeout(tick, 1); };
            setTimeout(tick, 1);
            const raf = () => { paints++; if (on) requestAnimationFrame(raf); };
            requestAnimationFrame(raf);
            const t0 = performance.now();
            document.getElementById('suggGenerate').click();
            const cardAtOnce = !over.classList.contains('hidden');
            await new Promise(done => {
                const mo = new MutationObserver(() => { if (over.classList.contains('hidden')) { mo.disconnect(); done(); } });
                mo.observe(over, { attributes: true, attributeFilter: ['class'] });
            });
            const ms = performance.now() - t0;
            await new Promise(res => setTimeout(res, 50));
            on = false;
            return { ms, held, cardAtOnce, paints, resident: window.__lucid.state.session.frameGroups.size,
                status: document.getElementById('statusText').textContent,
                heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : null };
        });
        console.log(`run ${run}: ${(r.ms / 1000).toFixed(2)} s, page held at most ${r.held.toFixed(0)} ms, ${r.paints} paints, heap ${r.heapMB} MB`);
        console.log('  ' + r.status);
        check(r.cardAtOnce && r.resident === info.resident, 'the card came first, and no frame was hydrated');
        const max = Number(opt('max-seconds', 0));
        if (max) check(r.ms <= max * 1000, `within ${max} s`);
    }

    const list = await page.evaluate(async () => {
        const SG = await import('/pose/suggestions.js'), WE = await import('/pose/worst-errors.js');
        const TC = await import('/pose/triangulation-core.js'), PD = await import('/pose/pose-data.js');
        const s = window.__lucid.state.session, names = s.skeleton.nodes;
        return SG.splitErrorRows(s.suggestions).errors.map(r => {
            const e = WE.placeErrorNow(s, Object.assign({ camera: r.camera, frameIdx: r.frameIdx }, SG.parseErrorRow(r.group)));
            const k = names.indexOf(e.node), poses = {}, at = {};
            for (const g of s.instanceGroups.get(r.frameIdx)) for (const [cam, m] of g.instances) {
                const row = m._lazy2d ? s.lazyLoader.storeRowPoints(cam, r.frameIdx, m._rawInstIndex) : null;
                (poses[cam] ||= {})[g.identityId] = names.map((_, i) => row
                    ? (row.start + i < row.end ? [Number(row.x[row.start + i]), Number(row.y[row.start + i])] : [NaN, NaN])
                    : (m.hasPoint(i) ? [m.getX(i), m.getY(i)] : [NaN, NaN]));
                if (g.identityId === e.animal && g.points3d) {
                    const X = PD.unsmoothedPoints3d(g.points3d) || g.points3d;
                    at[cam] = TC.reprojectPointCamera([X[3 * k], X[3 * k + 1], X[3 * k + 2]], s.cameras.find(c => c.name === cam));
                }
            }
            return { frame: r.frameIdx, camera: r.camera, animal: e.animal, node: e.node, px: e.px, poses, reprojected: at };
        });
    });
    const px = list.map(p => p.px);
    check(px.every((v, i) => !i || v <= px[i - 1]), `${list.length} places, worst first: ${px.length ? px[0].toFixed(0) + ' to ' + px[px.length - 1].toFixed(0) : 'no'} px`);
    console.log(`  ${list.filter(p => /^tail/i.test(p.node)).length} of them on a tail node`);
    if (opt('expected')) {
        const want = JSON.parse(fs.readFileSync(opt('expected'), 'utf8')).first50;
        const near = (p, w) => Math.abs(p.frame - w.frame) <= fps;
        const same = (p, w) => p.camera === w.camera && p.node === w.node;
        const hit = want.map(w => list.find(p => near(p, w) && same(p, w)) || list.find(p => near(p, w)));
        const n = hit.filter(Boolean).length, need = Number(opt('need', 45));
        check(n >= need, `${n} of the ${want.length} expected places are listed (${need} needed)`);
        console.log(`  ${want.filter((w, i) => hit[i] && same(hit[i], w)).length} with the same camera and node, `
            + `${want.filter((w, i) => hit[i] && hit[i].frame === w.frame).length} on the very frame`);
        want.forEach((w, i) => { if (!hit[i]) console.log(`  not listed: row ${i + 1}, ${w.px} px, ${w.node}`); });
    }
    if (opt('out')) {
        const nodes = await page.evaluate(() => window.__lucid.state.session.skeleton.nodes);
        fs.writeFileSync(opt('out'), JSON.stringify({ nodes, places: list }));
    }
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close();
    await server.close();
}
console.log(fails ? `\nFAIL (${fails})` : '\nOK');
process.exit(fails ? 1 : 0);
