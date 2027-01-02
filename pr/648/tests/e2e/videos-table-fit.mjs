/**
 * videos-table-fit.mjs — the Videos table fits the 300px info panel with long
 * names and 108,000-frame counts (the 7-column table was ~570px and clipped),
 * and counts are compact with the exact number as the title.
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const server = await startServer(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
const browser = await launchBrowser();
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e)); fails++; });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });
    await page.evaluate(async () => {
        document.querySelector('.panel-rail-btn[data-tab="tabVideos"]').click();
        const s = window.__lucid.state;
        const names = ['Camera0_sideR', 'Camera1_sideL', 'Camera2_topDown', 'Camera3_backCorner'];
        const inst = [{ score: 0.87, type: 'predicted' }];
        const fg = { instances: new Map(names.map(n => [n, inst])), unlinkedInstances: new Map() };
        const grp = [{ instances: new Map(names.map(n => [n, inst[0]])) }];
        const frameGroups = new Map(), instanceGroups = new Map();
        for (let f = 0; f < 98765; f++) frameGroups.set(f, fg);
        for (let f = 0; f < 87654; f++) instanceGroups.set(f, grp);
        s.videoFiles = names.map(n => ({ name: n, assignedCamera: n, frameCount: 108000,
            videoPath: '/Volumes/talmo/recordings/2026-11-04_cohort3_five_mice/session_0007/' + n + '/0.mp4' }));
        s.session = Object.assign(Object.create(null), { frameGroups, instanceGroups });
        (await import(new URL('ui/info-panel.js', document.baseURI).href)).populateVideosTable();
    });
    await page.waitForFunction(() => {
        const tds = [...document.querySelectorAll('#videosTable tbody td')];
        return tds.length > 0 && tds.every(td => td.textContent !== '…' && td.textContent !== '');
    }, null, { timeout: 30000 });

    const r = await page.evaluate(() => {
        const ip = document.getElementById('infoPanel');
        const p = ip.getBoundingClientRect();
        return {
            outside: [...document.querySelectorAll('#videosTable th, #videosTable td')]
                .filter(c => { const b = c.getBoundingClientRect(); return b.left < p.left - 0.5 || b.right > p.right + 0.5; })
                .map(c => c.textContent),
            hScroll: ip.scrollWidth - ip.clientWidth,
            cells: [...document.querySelector('#videosTable tbody tr').querySelectorAll('td.mono')]
                .map(td => td.textContent + '|' + td.title),
        };
    });
    check(r.outside.length === 0, 'every table cell is inside the panel ' + JSON.stringify(r.outside));
    check(r.hScroll <= 1, 'the panel does not scroll sideways');
    for (const want of ['108k|108,000', '98.8k|98,765', '87.7k|87,654']) {
        check(r.cells.includes(want), `a cell reads ${want} (${r.cells.join(' ')})`);
    }
} finally {
    await browser.close();
    server.kill();
}
console.log(fails === 0 ? '\nPASS' : `\nFAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
