/**
 * remove-session-shows-all-views.mjs — after a session is removed, the one left shows every
 * one of its videos, each with its own picture.
 *
 * REGRESSION: `switchSession` trims the decoder pool to the session it opens and grows it for
 * a larger one; `removeSession` (ui/sessions-panes.js) built a view only while the pool had a
 * decoder left. Open a 2-camera session and remove it, and the 4-camera one came back with
 * two of its videos; an empty one, and it came back with none, and no error. A session that
 * had never been opened came back with every view blank, 0 x 0: its videos' sizes were not
 * known yet.
 *
 * Real videos, one colour per camera, so a view that shows another camera's video fails too.
 *
 *  1. A 2-camera session opened and removed, next to a 4-camera one.
 *  2. An empty one.
 *  3. One removed while another is on screen whose videos came by File ▸ Load Videos (their
 *     decoders are not in the pool).
 *  4. The session left was never opened.
 *  5. "+" pressed in the session left, before the other one was opened: "+" keeps the views it
 *     leaves, and they came back blank, since other videos had taken their decoders.
 *
 * Run: node tests/e2e/remove-session-shows-all-views.mjs
 */
import { startServer, launchBrowser, repoRoot } from './lib/harness.mjs';
import { sessionPage, openSession } from './fixtures/session-project.js';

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
    const four = { cam1: 1, cam2: 2, cam3: 3, cam4: 4 };
    /** The shown videos, once they are `want` or 10 s have passed. */
    const views = async (want) => {
        await page.waitForFunction((want) => JSON.stringify(window.__sp.views()) === want, JSON.stringify(want), { timeout: 10000 }).catch(() => {});
        return page.evaluate(() => window.__sp.views());
    };
    const open = (...specs) => page.evaluate((specs) => window.__sp.open(specs), specs);
    const shown = () => page.evaluate(() => window.__lucid.state.session.name);

    for (const [title, small] of [['1. A 2-camera session', ['cam0', 'cam5']], ['2. An empty session', []]]) {
        console.log(`\n${title}, opened and removed`);
        await open({ name: 'Four', cams: Object.keys(four) }, { name: 'Small', cams: small });
        same(await views(four), four, 'the 4-camera session shows its four videos');
        await openSession(page, 1);
        await page.click('#btnRemoveSession');
        same(await shown(), 'Four', 'it is the one left');
        same(await views(four), four, 'and shows all four again, each its own');
    }

    console.log('\n3. Another session removed, with videos from File ▸ Load Videos on screen');
    await open({ name: 'Two', cams: ['cam0', 'cam5'] });
    await page.click('#btnAddSession');
    const files = await page.evaluate(() => window.__sp.files([1, 2, 3, 4]));
    page.once('filechooser', fc => fc.setFiles(files.map(f => ({ name: f.name, mimeType: 'video/mp4', buffer: Buffer.from(f.b64, 'base64') }))));
    await page.evaluate(async () => { await (await import('/loading/session-loader.js')).handleLoadVideos(); });
    same(await views(four), four, 'four videos loaded into a new session');
    await page.evaluate(async () => { (await import('/ui/sessions-panes.js')).removeSession(0); });
    await page.waitForTimeout(300);
    same(await views(four), four, 'all four are still shown');

    console.log('\n4. The session left was never opened');
    await open({ name: 'Three', cams: ['cam3', 'cam4', 'cam5'] }, { name: 'Two', cams: ['cam1', 'cam2'] });
    await page.click('#btnRemoveSession');
    same(await views({ cam1: 1, cam2: 2 }), { cam1: 1, cam2: 2 }, 'it shows its two videos');
    same(await page.evaluate(() => window.__lucid.state.views.map(v => v.videoWidth + 'x' + v.videoHeight)), ['96x64', '96x64'], 'at their own size');

    console.log('\n5. "+" pressed in the session left, earlier');
    await open({ name: 'Two', cams: ['cam0', 'cam5'] }, { name: 'Four', cams: Object.keys(four) });
    await openSession(page, 1);
    await page.click('#btnAddSession');
    await openSession(page, 0);
    await page.click('#btnRemoveSession');
    same([await shown(), await views(four)], ['Four', four], 'it shows its four videos');
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
}
console.log(fails === 0 ? '\nremove-session-shows-all-views: PASS' : `\nremove-session-shows-all-views: FAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
