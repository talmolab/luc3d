/**
 * move-remove-marks-unsaved.mjs — moving a video to another session and removing a session
 * mark the project unsaved, so the browser asks before closing the tab drops the change.
 *
 * REGRESSION: neither called `markDirty()` (ui/sessions-panes.js). Right after a save, both
 * left the title without its dot and the tab closed with no question.
 *
 * Through the app's own controls: a drop on the session strip and the dialog, the strip's
 * "-" button. "Asks" is the app's own `beforeunload` listener cancelling the event.
 *
 *  1. A just-saved project closes without a question.
 *  2. A moved video: both sessions have unsaved changes.
 *  3. A removed session.
 *  4. The last session removed: nothing is left to save, so nothing asks.
 *
 * Run: node tests/e2e/move-remove-marks-unsaved.mjs
 */
import { startServer, launchBrowser, repoRoot } from './lib/harness.mjs';
import { sessionPage, drag } from './fixtures/session-project.js';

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
    const open = () => page.evaluate(() => window.__sp.open([{ name: 'A', cams: ['cam1', 'cam2', 'cam3'] }, { name: 'B', cams: ['cam4'] }]));
    const unsaved = () => page.evaluate(() => {
        const closing = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(closing);
        return { asks: closing.defaultPrevented, dot: document.title.startsWith('• '),
            sessions: window.__lucid.state.sessions.filter(s => s.isDirty).map(s => s.name) };
    });
    const sessions = () => page.evaluate(() => window.__lucid.state.sessions.map(s => s.name + ':' + s.videoFileIndices.length));

    console.log('\n1. Just saved');
    await open();
    same(await unsaved(), { asks: false, dot: false, sessions: [] }, 'closing asks nothing');

    console.log('\n2. A video moved to another session');
    await drag(page, ['cam3'], 1);
    same(await sessions(), ['A:2', 'B:2'], 'it moved');
    same(await unsaved(), { asks: true, dot: true, sessions: ['A', 'B'] }, 'closing asks, and both sessions are unsaved');

    console.log('\n3. A session removed');
    await open();
    await page.click('#btnRemoveSession');
    same(await sessions(), ['B:1'], 'it is gone');
    same(await unsaved(), { asks: true, dot: true, sessions: ['B'] }, 'closing asks');

    console.log('\n4. The last session removed');
    await page.evaluate(async () => (await import('/import-export/save-load.js')).clearDirty());
    await page.click('#btnRemoveSession');
    same([await sessions(), await unsaved()], [[], { asks: false, dot: false, sessions: [] }], 'nothing is left to save, so closing asks nothing');
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
}
console.log(fails === 0 ? '\nmove-remove-marks-unsaved: PASS' : `\nmove-remove-marks-unsaved: FAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
