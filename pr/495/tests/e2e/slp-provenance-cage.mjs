/**
 * slp-provenance-cage.mjs — a labelling package from campy-label-pack carries
 * its campy cage in the .slp's provenance ("campy-cage"), so it opens on its
 * own with the 3D view standing on the cage's floor, as a folder with
 * `calibration.cage.json` beside its calibration does
 * (`cageFromProvenance` / `adoptProvenanceCage`, pose/cage-mirrors.js).
 *
 * Fixtures: `tests/fixtures/campy-labelpack-cage/` (real packages, made by
 * campy-label-pack from campy's made-up 3-camera recording, its world tipped
 * so the calibration's up is far from the floor's: `make_fixture.py`).
 *
 *  1. File ▸ Load SLP: the session has the stored cage, the 3D view stands on
 *     it, and the cameras keep the file's numbers.
 *  2. The package packed without a cage: no cage, the calibration's frame.
 *  3. The lazy open (`handleLoadProjectSlpLazy`): the same cage.
 *  4. The round trip the re-base rule relies on: Set as New Calibration moves
 *     the cage with the cameras; File ▸ Save writes the moved cameras and the
 *     provenance unchanged; reopening the saved file finds the same floor in
 *     the new world, eager and lazy.
 *  5. A calibration replaced (one camera moved on its own) and saved: the
 *     reopened file's cage no longer fits and is ignored, and the load's
 *     status says so (eager and lazy); the provenance still goes back as it
 *     came.
 *  6. The package's folder (single-.slp folder loader) with a different
 *     `calibration.cage.json` beside the calibration: the .slp's cage wins.
 *
 * Run: node tests/e2e/slp-provenance-cage.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const FIX = path.join(repoRoot, 'tests', 'fixtures', 'campy-labelpack-cage');
const server = await startServer(repoRoot);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-provenance-cage-'));

let fails = 0;
const check = (c, m, extra) => { console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : ' — ' + extra)); if (!c) fails++; };
const near3 = (a, b, tol = 1e-6) => !!a && !!b && [0, 1, 2].every(k => !(Math.abs(a[k] - b[k]) > tol));
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const b64 = (f) => fs.readFileSync(path.join(FIX, f)).toString('base64');

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('console', m => {
        const t = m.text();
        if (/\[campy\]/.test(t)) console.log('    page: ' + t.slice(0, 200));
        if (m.type() !== 'error' || /Failed to load resource|net::ERR|404/.test(t)) return;
        console.log('  [console.error]', t.slice(0, 300));
        fails++;
    });
    page.on('dialog', d => d.accept());

    await page.goto(`http://localhost:${server.port}/index.html`, { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction(() => window.SleapIO && window.h5wasm && window.__lucid && window.__lucid.state, null, { timeout: 120000 });

    await page.evaluate(([withCage, without]) => {
        const bytes = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
        window.__withCage = bytes(withCage);
        window.__withoutCage = bytes(without);
        let n = 0;
        // The file's provenance and its first session's cameras, read with h5wasm.
        window.__readFile = async (b) => {
            const h5 = window.h5wasm;
            await h5.ready;
            const p = '/cage-' + (n++) + '.slp';
            h5.FS.writeFile(p, b);
            const f = new h5.File(p, 'r');
            try {
                const prov = JSON.parse(f.get('metadata').attrs.json.value).provenance;
                const sj = f.get('sessions_json').value;
                const s0 = JSON.parse(Array.isArray(sj) ? sj[0] : sj);
                const cams = {};
                for (const k of Object.keys(s0.calibration || {})) {
                    const c = s0.calibration[k];
                    if (c && c.name) cams[c.name] = { rotation: c.rotation, translation: c.translation };
                }
                return { prov, cams };
            } finally { f.close(); h5.FS.unlink(p); }
        };
        // File ▸ Save as the app does it without a file handle: build, download.
        window.__save = async () => {
            const sl = await import('/import-export/save-load.js');
            const orig = URL.createObjectURL;
            let blob = null;
            URL.createObjectURL = (b) => { blob = b; return orig.call(URL, b); };
            try { await sl.saveProjectSlp(); } finally { URL.createObjectURL = orig; }
            if (!blob) throw new Error('saveProjectSlp produced no file: ' + (document.getElementById('statusText') || {}).textContent);
            return new Uint8Array(await blob.arrayBuffer());
        };
    }, [b64('with-cage.pkg.slp'), b64('without-cage.pkg.slp')]);

    /** Load page-global bytes through a real loader, dismissing the prompts it raises. */
    async function load(fn, globalName, fileName) {
        await page.evaluate(([fn, g, name]) => {
            window.__loadDone = false;
            (async () => {
                const sl = await import('/import-export/save-load.js');
                sl.newProject(true);
                const file = new File([window[g]], name);
                if (fn === 'eager') await (await import('/import-export/slp-import.js')).handleLoadSlpFile(file);
                else await (await import('/loading/session-loader.js')).handleLoadProjectSlpLazy(file);
            })().then(() => { window.__loadDone = true; }, e => { window.__loadDone = 'ERR ' + (e && e.stack || e); });
        }, [fn, globalName, fileName]);
        for (let i = 0; i < 240; i++) {
            const s = await page.evaluate(() => {
                const b = [...document.querySelectorAll('button')].find(x => x.offsetParent && x.id !== 'loadingCancel' && /^(Skip|Later|Cancel|Not now)$/i.test((x.textContent || '').trim()));
                if (b) { b.click(); return 'clicked'; }
                return { done: window.__loadDone, prompt: !!document.getElementById('videoSelectOverlay') };
            });
            if (s.prompt) await page.keyboard.press('Escape');
            if (s.done) return s.done;
            await page.waitForTimeout(250);
        }
        return 'timeout';
    }

    /** The active session's cage, its cameras and what the 3D view stands in. */
    const look = () => page.evaluate(async () => {
        const AS = await import('/ui/app-state.js');
        const VF = await import('/ui/view-frame-3d.js');
        const s = AS.state.session;
        const f = VF.viewFrameFor(s);
        const vp = AS.viewport3d;
        const shown = vp && vp.shownFrame ? vp.shownFrame() : undefined;
        return {
            sessions: AS.state.sessions.length,
            lazy: !!(s && s.lazyLoader),
            cage: s && s.campyCage ? JSON.parse(JSON.stringify(s.campyCage)) : null,
            cams: s ? Object.fromEntries(s.cameras.map(c => [c.name, { rvec: Array.from(c.rvec), tvec: Array.from(c.tvec) }])) : null,
            frame: f ? { source: f.source, origin: f.origin, zAxis: f.zAxis, xAxis: f.xAxis } : null,
            shown: shown === undefined ? 'no viewport' : (shown ? (shown.source || 'origin') : null),
            status: (document.getElementById('statusText') || {}).textContent || '',
        };
    });

    const orig = await page.evaluate(() => window.__readFile(window.__withCage));
    const ENTRY = orig.prov['campy-cage'];
    check(ENTRY && ENTRY.format === 1 && ENTRY.cameras.length === 3, 'fixture: the package carries campy-label-pack\'s cage entry');
    check(Math.abs(ENTRY.cage.up[2]) < 0.9, 'fixture: the calibration\'s +Z is not the floor\'s up (' + ENTRY.cage.up.map(v => v.toFixed(3)).join(', ') + ')');

    // =================================================================
    console.log('\n1. File ▸ Load SLP: the package stands on its cage\'s floor');
    let v;
    {
        check(await load('eager', '__withCage', 'round1.pkg.slp') === true, 'handleLoadSlpFile opened it');
        v = await look();
        check(v.cage && v.cage.height === ENTRY.cage.height, 'the session has the cage');
        check(v.cage && v.cage.corners.every((p, i) => near3(p, ENTRY.cage.corners[i], 1e-9)), 'its corners as stored (cameras unmoved)');
        check(v.frame && v.frame.source === 'cage' && near3(v.frame.zAxis, ENTRY.cage.up, 1e-6), 'the 3D view\'s up is the cage\'s up');
        check(v.shown === 'cage' || v.shown === 'no viewport', 'the live viewport shows the cage\'s frame (' + v.shown + ')');
        check(ENTRY.cameras.every(c => near3(v.cams[c.name].tvec, c.translation, 1e-9) && near3(v.cams[c.name].rvec, c.rotation, 1e-9)),
            'the cameras keep the file\'s numbers');
        check(!/campy cage/.test(v.status), 'the status says nothing about the cage', v.status);
    }
    const FLOOR_ORIGIN = v.frame && v.frame.origin;

    // =================================================================
    console.log('\n2. The package packed without a cage: nothing changes');
    {
        check(await load('eager', '__withoutCage', 'round1.pkg.slp') === true, 'handleLoadSlpFile opened it');
        v = await look();
        check(v.cage === null && v.frame === null, 'no cage, the calibration\'s frame');
    }

    // =================================================================
    console.log('\n3. The lazy open: the same cage');
    {
        check(await load('lazy', '__withCage', 'round1.pkg.slp') === true, 'handleLoadProjectSlpLazy opened it');
        v = await look();
        check(v.lazy, 'the session is lazy');
        check(v.cage && v.cage.corners.every((p, i) => near3(p, ENTRY.cage.corners[i], 1e-9)) && v.frame && v.frame.source === 'cage',
            'the cage, and the view on its floor');
    }

    // =================================================================
    console.log('\n4. Set as New Calibration → Save → reopen: the same floor in the new world');
    let movedCorners, savedRound;
    {
        check(await load('eager', '__withCage', 'round1.pkg.slp') === true, 'opened the package');
        // Set as New Calibration's engine (ui/origin-rebase.js runs these two) on a frame far from the old one
        const r = await page.evaluate(async () => {
            const AS = await import('/ui/app-state.js');
            const OF = await import('/pose/origin-frame.js');
            const OR = await import('/pose/origin-rebase.js');
            const frame = OF.buildOriginFrame([40, -25, 60], [0.2, 0.9, -0.4], [1, 0, 0]);
            const before = AS.state.session.campyCage;
            const plan = await OR.planOriginRebase(AS.state.sessions, null, frame);
            if (!plan || plan.failed) return { failed: JSON.stringify(plan && plan.failed) };
            OR.applyOriginRebase(plan);
            return {
                want: before.corners.map(p => OF.applyOriginFrame(frame, p)),
                wantUp: OF.mulMat3Vec3(frame.R, before.up),
            };
        });
        check(!r.failed, 'the re-base planned and applied', r.failed);
        v = await look();
        movedCorners = r.want;
        check(v.cage && v.cage.corners.every((p, i) => near3(p, r.want[i], 1e-6)) && near3(v.cage.up, r.wantUp, 1e-9),
            'the cage in memory moved with the cameras');
        check(ENTRY.cameras.some(c => !near3(v.cams[c.name].tvec, c.translation, 1e-3)), 'the session\'s cameras moved');
        const movedFrame = v.frame;

        savedRound = await page.evaluate(async () => { window.__saved = await window.__save(); return window.__readFile(window.__saved); });
        check(eq(savedRound.prov['campy-cage'], ENTRY), 'saved: the provenance\'s cage entry is unchanged');
        const others = (p) => { const o = Object.assign({}, p); delete o.source; delete o.exported_at; delete o.lucid; return o; };
        check(eq(others(savedRound.prov), others(orig.prov)), 'saved: every other provenance key as it came');
        check(ENTRY.cameras.every(c => savedRound.cams[c.name] && !near3(savedRound.cams[c.name].translation, c.translation, 1e-3)),
            'saved: every session camera\'s translation moved');
        check(ENTRY.cameras.every(c => near3(savedRound.cams[c.name].translation, v.cams[c.name].tvec, 1e-9)
            && near3(savedRound.cams[c.name].rotation, v.cams[c.name].rvec, 1e-9)), 'saved: the cameras as they are in memory');

        for (const how of ['eager', 'lazy']) {
            check(await load(how, '__saved', 'round1.labels.slp') === true, how + ': the saved file reopens');
            const w = await look();
            check(w.cage && w.cage.corners.every((p, i) => near3(p, movedCorners[i], 1e-6)),
                how + ': the cage re-based onto the moved cameras = the cage that was moved in memory');
            check(w.frame && w.frame.source === 'cage' && near3(w.frame.origin, movedFrame.origin, 1e-6)
                && near3(w.frame.zAxis, movedFrame.zAxis, 1e-9) && near3(w.frame.xAxis, movedFrame.xAxis, 1e-9),
                how + ': the 3D view stands on the same floor');
        }
        check(!near3(movedFrame.origin, FLOOR_ORIGIN, 1), 'and that floor is in the new world (its middle moved)');

        // Saved again from the reopened file: still the same entry, still the same floor
        const again = await page.evaluate(async () => { window.__saved2 = await window.__save(); return window.__readFile(window.__saved2); });
        check(eq(again.prov['campy-cage'], ENTRY), 'saved again: the entry still unchanged');
        check(await load('eager', '__saved2', 'round1.labels.slp') === true, 'and reopens');
        const w2 = await look();
        check(w2.cage && w2.cage.corners.every((p, i) => near3(p, movedCorners[i], 1e-6)), 'on the same floor');
    }

    // =================================================================
    console.log('\n5. A calibration replaced, not moved: the cage is ignored');
    {
        check(await load('eager', '__withCage', 'round1.pkg.slp') === true, 'opened the package');
        const prov = await page.evaluate(async () => {
            const AS = await import('/ui/app-state.js');
            const cam = AS.state.session.cameras.find(c => c.name === 'Camera2');
            cam.tvec = [cam.tvec[0] + 5, cam.tvec[1], cam.tvec[2]];   // re-calibrated: 5 mm elsewhere
            window.__replaced = await window.__save();
            return (await window.__readFile(window.__replaced)).prov;
        });
        check(eq(prov['campy-cage'], ENTRY), 'saved: the entry goes back as it came');
        for (const how of ['eager', 'lazy']) {
            check(await load(how, '__replaced', 'round1.labels.slp') === true, how + ': the saved file reopens');
            v = await look();
            check(v.cage === null && v.frame === null, how + ': no cage, it no longer fits the cameras');
            check(/campy cage stored in the file no longer fits its cameras \(camera Camera2 moved apart/.test(v.status)
                && /not on its floor/.test(v.status), how + ': the load\'s status says why', v.status);
        }
    }

    // =================================================================
    console.log('\n6. The package\'s folder: the .slp\'s cage wins over calibration.cage.json');
    {
        const dir = path.join(tmpRoot, 'round1');
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(path.join(FIX, 'with-cage.pkg.slp'), path.join(dir, 'round1.pkg.slp'));
        fs.copyFileSync(path.join(FIX, 'calibration.toml'), path.join(dir, 'calibration.toml'));
        // A cage beside the calibration that is not the package's: 300 mm off, up the other way
        const other = JSON.parse(JSON.stringify(ENTRY.cage));
        other.corners = other.corners.map(p => [p[0] + 300, p[1], p[2]]);
        other.up = other.up.map(x => -x);
        fs.writeFileSync(path.join(dir, 'calibration.cage.json'), JSON.stringify(other, null, 1));
        await page.evaluate(async () => { (await import('/import-export/save-load.js')).newProject(true); });
        page.once('filechooser', fc => fc.setFiles(dir));
        const done = await page.evaluate(async () => {
            try { await (await import('/loading/session-loader.js')).handleLoadSessionFolderSingleSlp(); return true; }
            catch (e) { return 'ERR ' + (e && e.stack || e); }
        });
        check(done === true, 'handleLoadSessionFolderSingleSlp opened the folder', done);
        v = await look();
        check(v.cage && v.cage.corners.every((p, i) => near3(p, ENTRY.cage.corners[i], 1e-9)) && near3(v.cage.up, ENTRY.cage.up, 1e-6),
            'the session has the .slp\'s cage, not the file beside the calibration',
            JSON.stringify(v.cage && v.cage.corners[0]));
    }
} catch (e) {
    console.log('  ✗ threw:', e && e.stack || e);
    fails++;
} finally {
    if (browser) await browser.close();
    server.kill();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(fails === 0 ? '\nPASS' : `\nFAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
