/**
 * move-video-keeps-tracks.mjs — a labelled video moved to another session keeps each
 * pose's track, in the app and in the file the next save writes.
 *
 * REGRESSION: the move dialog says "Transferred: UserInstances, track data", and
 * `moveVideosToSession` (ui/sessions-panes.js) handed each pose over with its bare track
 * number. In a session made with "+" that named no track; in one that lists the same
 * tracks in another order it named the other animal.
 *
 * All of it is the app's own: a drop on the session strip, the dialog, File ▸ Save, and
 * the file it downloads read back.
 *
 *  1. Into a session made with the "+" button.
 *  2. Into one with the same tracks in another order, and a pose of its own.
 *  3. Into one whose skeleton has its nodes in another order: refused, nothing moved.
 *  4. Out of a session with no calibration, which loses the camera too: the cameras that stay
 *     keep their own identities, in the saved file as well (each had those of the one before it).
 *
 * The rules one by one are tests/test-move-poses.mjs.
 *
 * Run: node tests/e2e/move-video-keeps-tracks.mjs
 */
import fs from 'node:fs';
import { startServer, launchBrowser, repoRoot } from './lib/harness.mjs';
import { sessionPage, drag, openSession } from './fixtures/session-project.js';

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

    /** cam3's poses: two animals, user-made and linked on frame 0, predicted and not on frame 2; one in cam1. */
    const label = () => page.evaluate(() => {
        window.__sp.pose(0, 0, 'cam3', 10, 0, 'user', true);
        window.__sp.pose(0, 0, 'cam3', 20, 1, 'user', true);
        window.__sp.pose(0, 2, 'cam3', 30, 1, 'predicted');
        window.__sp.pose(0, 2, 'cam3', 40, 0, 'predicted');
        window.__sp.pose(0, 2, 'cam1', 50, 1);
    });
    /** Every pose in the file File ▸ Save downloads: `<video>:<x>` -> its track's name. */
    const save = async () => {
        const download = page.waitForEvent('download');
        await page.evaluate(async () => { await (await import('/import-export/save-load.js')).saveProjectSlp(); });
        const bytes = fs.readFileSync(await (await download).path());
        return page.evaluate(async (b64) => {
            const labels = await window.SleapIO.readSlpStreaming(new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], 'saved.slp'),
                { lazy: false, openVideos: false, h5wasmUrl: new URL('lib/h5wasm/h5wasm.iife.js', document.baseURI).href });
            // An identity's id is its place in the session's list, as the loaders read it.
            window.__savedIdentities = labels.sessions.map(s => s.metadata.lucid).map(m =>
                Object.fromEntries(m.frameIdentityMap.map(([key, id]) => [key, m.identities[id].name]).sort()));
            const rows = labels.labeledFrames.flatMap(lf => lf.instances.map(i =>
                [lf.video.filename.replace(/.*[/\\]|\.mp4$/g, '') + ':' + Math.round(i.numpy()[0][0]), i.track ? i.track.name : null]));
            return Object.fromEntries(rows.sort());
        }, bytes.toString('base64'));
    };

    console.log('\n1. Into a session made with "+"');
    await page.evaluate(() => window.__sp.open([{ name: 'Morning', cams: ['cam1', 'cam2', 'cam3'], tracks: ['left', 'right'] }]));
    await label();
    await page.click('#btnAddSession');
    await openSession(page, 0);
    same(await page.evaluate(() => window.__lucid.state.sessions[1].tracks), ['track_0'], 'the new session lists one track');
    await drag(page, ['cam3'], 1);
    same(await save(), { 'Morning-cam1:50': 'right', 'Morning-cam3:10': 'left', 'Morning-cam3:20': 'right', 'Morning-cam3:30': 'right', 'Morning-cam3:40': 'left' },
        'the saved file has every pose on the track it was on');

    console.log('\n2. Into a session with the same tracks in another order');
    await page.evaluate(() => window.__sp.open([{ name: 'Morning', cams: ['cam1', 'cam2', 'cam3'], tracks: ['left', 'right'] },
        { name: 'Evening', cams: ['cam4'], tracks: ['right', 'left'] }]));
    await label();
    await page.evaluate(() => window.__sp.pose(1, 0, 'cam4', 60, 0));
    await drag(page, ['cam3'], 1);
    same(await save(), { 'Evening-cam4:60': 'right', 'Morning-cam1:50': 'right', 'Morning-cam3:10': 'left', 'Morning-cam3:20': 'right', 'Morning-cam3:30': 'right', 'Morning-cam3:40': 'left' },
        'the saved file has every pose on the track it was on');

    console.log('\n3. Into a session with its nodes in another order');
    await page.evaluate(() => window.__sp.open([{ name: 'Morning', cams: ['cam1', 'cam2', 'cam3'], tracks: ['left', 'right'] },
        { name: 'Evening', cams: ['cam4'], nodes: ['tail', 'nose'] }]));
    await label();
    await drag(page, ['cam3'], 1);
    same(await page.evaluate(() => {
        const [from, to] = window.__lucid.state.sessions;
        return { status: document.getElementById('statusText').textContent.slice(0, 40), cams: to.cameras.map(c => c.name), frames: to.frameGroups.size,
            left: from.getFrameGroup(0).getInstances('cam3').length, videos: [from.videoFileIndices.length, to.videoFileIndices.length] };
    }), { status: 'Nothing moved: Evening has another skele', cams: ['cam4'], frames: 0, left: 2, videos: [3, 1] }, 'nothing moved, and the status bar says why');
    console.log('\n4. Out of a session with no calibration');
    await page.evaluate(() => window.__sp.open([{ name: 'Morning', cams: ['cam1', 'cam2', 'cam3'], calibrated: false }, { name: 'Evening', cams: ['cam4'] }]));
    await page.evaluate(() => ['One', 'Two', 'Three'].forEach((name, i) => {
        const s = window.__lucid.state.session, cam = 'cam' + (i + 1);
        window.__sp.pose(0, 0, cam, 10 * (i + 1), 0);
        s.addIdentity(name);
        s.setFrameIdentity(0, cam, 0, i);
    }));
    await drag(page, ['cam1'], 1);
    same(await page.evaluate(() => window.__lucid.state.sessions.map(s => s.cameras.map(c => c.name + ':' + s.getIdentityForTrack(0, c.name, 0)?.name))),
        [['cam2:Two', 'cam3:Three'], ['cam4:undefined', 'cam1:One']], 'every pose still is who it was');
    await save();
    same(await page.evaluate(() => window.__savedIdentities), [{ '0:cam2:0': 'Two', '0:cam3:0': 'Three' }, { '0:cam1:0': 'One' }], 'and so it is in the saved file');
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
}
console.log(fails === 0 ? '\nmove-video-keeps-tracks: PASS' : `\nmove-video-keeps-tracks: FAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
