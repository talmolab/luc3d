/**
 * log-dialog-follow.mjs — the full-log window (ui/log-dialog.js, Training and Inference
 * panels' Expand) follows the log while it is open.
 *
 *   1. It opens on the whole log, scrolled to the bottom; a second open of the same id is refused.
 *   2. A line added while open shows up, and a reader at the bottom stays at the bottom.
 *   3. A reader who scrolled up keeps their place while lines arrive.
 *   4. While text inside is selected nothing is replaced; it catches up once the selection is gone.
 *   5. `lines` as a function follows a log whose array is REPLACED (a new run).
 *   6. Esc and a click on the scrim close it.
 * The panels' own wiring is covered by connect-training.mjs §4 and connect-inference-merge.mjs §3.
 *
 * Usage: node tests/e2e/log-dialog-follow.mjs   (PORT= to move its server)
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.PORT || 8147);
let fails = 0;
const check = (c, m, extra) => {
    console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 500)));
    if (!c) fails++;
};

const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: repoRoot, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 1200));
let browser;
try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.evaluate(async () => {
        const m = await import('./ui/log-dialog.js');
        window.__log = Array.from({ length: 300 }, (_, i) => 'line ' + i);
        window.__dlg = m.openLogDialog({ id: 'testLogDialog', title: 'Test log', lines: window.__log });
        window.__second = m.openLogDialog({ id: 'testLogDialog', title: 'Test log', lines: [] });
        window.__open = m.openLogDialog;
    });
    const pre = '#testLogDialog .inf-log-full';
    const atBottom = () => page.evaluate((s) => { const p = document.querySelector(s); return p.scrollHeight - p.scrollTop - p.clientHeight <= 24; }, pre);
    const has = (t) => page.evaluate(([s, t]) => document.querySelector(s).textContent.includes(t), [pre, t]);
    const waitFor = (t) => page.waitForFunction(([s, t]) => document.querySelector(s).textContent.includes(t), [pre, t], { timeout: 3000 }).then(() => true, () => false);

    console.log('\n1. Opens on the whole log, at the bottom');
    check(await has('line 0') && await has('line 299'), 'the whole log is shown');
    check(await atBottom(), 'scrolled to the bottom');
    check(await page.evaluate(() => window.__second === null && document.querySelectorAll('#testLogDialog').length === 1), 'a second open of the same id is refused');

    console.log('\n2. A line added while open shows up');
    await page.evaluate(() => window.__log.push('added while open'));
    check(await waitFor('added while open'), 'the new line shows up');
    check(await atBottom(), 'a reader at the bottom stays at the bottom');

    console.log('\n3. A reader who scrolled up keeps their place');
    await page.evaluate((s) => { document.querySelector(s).scrollTop = 100; }, pre);
    await page.evaluate(() => window.__log.push('added while scrolled up'));
    check(await waitFor('added while scrolled up'), 'the new line shows up');
    check(await page.evaluate((s) => document.querySelector(s).scrollTop === 100, pre), 'the scroll position is kept');

    console.log('\n4. A selection holds the text until it is gone');
    await page.evaluate((s) => {
        const p = document.querySelector(s);
        const r = document.createRange();
        r.setStart(p.firstChild, 0); r.setEnd(p.firstChild, 6);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        window.__log.push('added while selected');
    }, pre);
    await page.waitForTimeout(900);
    check(!(await has('added while selected')), 'nothing is replaced while text inside is selected');
    check(await page.evaluate(() => window.getSelection().toString() === 'line 0'), 'the selection survives');
    await page.evaluate(() => window.getSelection().removeAllRanges());
    check(await waitFor('added while selected'), 'it catches up once the selection is gone');

    console.log('\n5. A function follows a replaced array');
    await page.keyboard.press('Escape');
    check(await page.evaluate(() => !document.getElementById('testLogDialog')), 'Esc closes it');
    await page.evaluate(() => {
        window.__run = { log: ['first run'] };
        window.__open({ id: 'testLogDialog', title: 'Test log', lines: () => window.__run.log });
        window.__run.log = ['second run'];
    });
    check(await waitFor('second run') && !(await has('first run')), 'the new array is shown');

    console.log('\n6. A click on the scrim closes it');
    await page.mouse.click(10, 10);
    check(await page.evaluate(() => !document.getElementById('testLogDialog')), 'closed');
} catch (e) {
    console.log('  ✗ ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close();
    server.kill();
}
console.log(fails ? `\n${fails} failed` : '\nall passed');
process.exit(fails ? 1 : 0);
