/**
 * load-calibration-keeps-identities.mjs — File ▸ Load Calibration keeps each pose's
 * identity, in the app and in the file the next save writes, whatever cameras the
 * calibration lists and in whatever order.
 *
 * REGRESSION: an identity was stored under its camera's place in the session's camera
 * list, and loading a calibration replaces that list. With the same cameras in another
 * order the app still looked right, and the next save gave every pose another camera's
 * identity. With fewer or more cameras the app was wrong too.
 *
 * All of it is the app's own: the calibration picked in the file chooser, File ▸ Save,
 * the file it downloads, and that file opened again. Three cameras, each with a pose of
 * its own animal on track 0, and an animal grouped over the first and the third on frame 3.
 *
 *  1. The same cameras in another order.
 *  2. Fewer cameras; then all of them again.
 *  3. More cameras, a new one first.
 *  4. Other names in another order: the poses follow, and their identities with them.
 *  5. 1 and 4 on a project opened lazily, as a large one is (the other save path).
 *
 * The rules one by one are tests/test-frame-identity-map.mjs.
 *
 * Run: node tests/e2e/load-calibration-keeps-identities.mjs
 */
import fs from 'node:fs';
import { startServer, launchBrowser, repoRoot } from './lib/harness.mjs';
import { sessionPage } from './fixtures/session-project.js';

let fails = 0;
const same = (got, want, m) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    console.log((ok ? '  ✓ ' : '  ✗ ') + m + (ok ? '' : ' — got ' + JSON.stringify(got)));
    if (!ok) fails++;
};

const server = await startServer(repoRoot);
let browser;
try {
    browser = await launchBrowser();
    const page = await sessionPage(browser, server.port);
    page.on('pageerror', e => { console.log('  [pageerror] ' + String(e).slice(0, 300)); fails++; });

    /** One pose per camera on frame 0 (its first x is 10, 20, 30), and a group over the first and the third on frame 3 (40, 50). */
    const open = (cams = ['cam1', 'cam2', 'cam3']) => page.evaluate(async (cams) => {
        const pd = await import('/pose/pose-data.js');
        await window.__sp.open([{ name: 'Morning', cams }]);
        const s = window.__lucid.state.session;
        ['One', 'Two', 'Three'].forEach((name, i) => {
            s.addIdentity(name);
            window.__sp.pose(0, 0, cams[i], 10 * (i + 1), 0);
            s.setFrameIdentity(0, cams[i], 0, i);
        });
        const group = new pd.InstanceGroup(1, 1);
        [[cams[0], 40], [cams[2], 50]].forEach(([cam, x]) => {
            window.__sp.pose(0, 3, cam, x, 0, 'user', true);
            group.addInstance(cam, s.getFrameGroup(3).getInstances(cam)[0]);
            s.setFrameIdentity(3, cam, 0, 1);
        });
        s.instanceGroups.set(3, [group]);
        window.__poses = () => {
            // `<camera>:<x>` -> who the app says it is.
            const s = window.__lucid.state.session, out = [];
            for (const [frame, fg] of s.frameGroups) {
                for (const m of [fg.instances, fg.unlinkedInstances]) {
                    for (const [cam, list] of m) for (const p of list) {
                        const inst = p.instance || p;
                        out.push([cam + ':' + Math.round(inst.getPoint(0)[0]), s.getIdentityForTrack(inst.trackIdx, cam, frame)?.name]);
                    }
                }
            }
            return Object.fromEntries(out.sort());
        };
    }, cams);
    /** File ▸ Load Calibration with these cameras, in this order. */
    const loadCalibration = async (names) => {
        const toml = names.map((name, i) => `[cam_${i}]\nname = "${name}"\nsize = [ 96, 64,]\n` +
            'matrix = [ [ 900.0, 0.0, 48.0,], [ 0.0, 900.0, 32.0,], [ 0.0, 0.0, 1.0,],]\ndistortions = [ 0.0, 0.0, 0.0, 0.0, 0.0,]\n' +
            `rotation = [ 0.0, ${0.2 * (i + 1)}, 0.0,]\ntranslation = [ 0.0, 0.0, 500.0,]\n`).join('\n');
        // The chooser needs the evaluate's user gesture, which an import can outlast.
        await page.evaluate(async () => { window.__loader = await import('/loading/session-loader.js'); });
        const chooser = page.waitForEvent('filechooser');
        await page.evaluate(() => { window.__loading = window.__loader.handleLoadCalibration(); });
        await (await chooser).setFiles({ name: 'calibration.toml', mimeType: 'text/plain', buffer: Buffer.from(toml) });
        await page.evaluate(() => window.__loading);
        same(await page.evaluate(() => window.__lucid.state.session.cameras.map(c => c.name)), names, 'the session has the calibration\'s cameras');
    };
    /** The file File ▸ Save downloads: `entries`, what it says of each pose on its own; then open it in the app. */
    const saveAndReopen = async () => {
        const download = page.waitForEvent('download');
        await page.evaluate(async () => { await (await import('/import-export/save-load.js')).saveProjectSlp(); });
        const b64 = fs.readFileSync(await (await download).path()).toString('base64');
        return page.evaluate(async (b64) => {
            const file = new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'saved.slp');
            const labels = await window.SleapIO.readSlpStreaming(file,
                { lazy: false, openVideos: false, h5wasmUrl: new URL('lib/h5wasm/h5wasm.iife.js', document.baseURI).href });
            const m = labels.sessions[0].metadata.lucid;
            // An identity's id is its place in the session's list, as the loaders read it.
            const entries = Object.fromEntries(m.frameIdentityMap.filter(([key]) => key.startsWith('0:')).map(([key, id]) => [key, m.identities[id].name]).sort());
            window.__file = file;
            window.__opening = (await import('/import-export/slp-import.js')).handleLoadSlpFile(file);
            return entries;
        }, b64);
    };
    /** Opening a project asks for its videos: go on without. */
    const reopened = async () => {
        await page.waitForSelector('#videoSelectOverlay');
        await page.keyboard.press('Escape');
        same(await page.evaluate(() => window.__opening) !== false, true, 'the saved file opens');
        return page.evaluate(() => window.__poses());
    };
    const check = async (cameras, shown, entries, saved = shown) => {
        await loadCalibration(cameras);
        same(await page.evaluate(() => window.__poses()), shown, 'in the app every pose is who it was');
        same(await saveAndReopen(), entries, 'and so it is in the saved file');
        same(await reopened(), saved, 'and in that file opened again');
    };

    const ALL = { 'cam1:10': 'One', 'cam1:40': 'Two', 'cam2:20': 'Two', 'cam3:30': 'Three', 'cam3:50': 'Two' };
    const ENTRIES = { '0:cam1:0': 'One', '0:cam2:0': 'Two', '0:cam3:0': 'Three' };

    console.log('\n1. The same cameras in another order');
    await open();
    same(await page.evaluate(() => window.__poses()), ALL, 'as labelled');
    await check(['cam3', 'cam1', 'cam2'], ALL, ENTRIES);

    console.log('\n2. Fewer cameras');
    await open();
    await loadCalibration(['cam3', 'cam1']);
    same(await page.evaluate(() => window.__poses()), ALL, 'in the app every pose is who it was');
    await check(['cam2', 'cam3', 'cam1'], ALL, ENTRIES);

    console.log('\n3. More cameras, a new one first');
    await open();
    await check(['cam9', 'cam1', 'cam2', 'cam3'], ALL, ENTRIES);

    console.log('\n4. Other names, in another order');
    await open(['rigcam1', 'rigcam2', 'rigcam3']);
    await check(['cam3', 'cam1', 'cam2'], ALL, ENTRIES);

    console.log('\n5. A project opened lazily');
    for (const cams of [['cam1', 'cam2', 'cam3'], ['rigcam1', 'rigcam2', 'rigcam3']]) {
        await open(cams);
        await saveAndReopen();
        await reopened();
        await page.evaluate(() => { window.__opening = window.__loader.handleLoadProjectSlpLazy(window.__file); });
        await page.waitForSelector('#videoSelectOverlay');
        await page.keyboard.press('Escape');
        await page.evaluate(() => window.__opening);
        same(await page.evaluate(() => [!!window.__lucid.state.session.lazyLoader, window.__lucid.state.session.cameras.map(c => c.name)]), [true, cams], cams[0] + '…: open, lazily');
        await loadCalibration(['cam3', 'cam1', 'cam2']);
        same(await saveAndReopen(), ENTRIES, 'every pose is who it was in the saved file');
        same(await reopened(), ALL, 'and in that file opened again');
    }
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
}
console.log(fails === 0 ? '\nload-calibration-keeps-identities: PASS' : `\nload-calibration-keeps-identities: FAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
