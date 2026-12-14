/**
 * _real-cli-parity.mjs — tests/e2e/cli-parity.mjs's pass A on a real recording
 * folder (an investigation tool, not part of the suite): the app loads the
 * folder (Load Session Folder, videos deferred), runs Track All, the toolbar's
 * Triangulate All and its Smooth (all frames) and saves; the CLI runs on the folder's per-camera
 * `.slp` files and calibration; both files are compared by digest.
 *
 * A large folder (over the app's 150 MB lazy threshold) is LAZY in the app —
 * windowed sweeps and the streaming writer — while the CLI loads it eagerly,
 * so this also compares those two paths.
 *
 *   node tests/e2e/_real-cli-parity.mjs <recording-folder> <animals> [pattern]
 *
 * Both run Track All's ID-switch check by body size: the app at its fps box's
 * rate (30 with the videos deferred), the CLI at `--fps` (FPS=, default 30); the
 * script refuses to compare if the two differ.
 *
 * `<recording-folder>/calibration.toml` and `<recording-folder>/<cam>/*<pattern>`
 * (default `.predictions.slp`); copy the folder locally first (a cold cloud
 * file reads slowly). Headless; prints both run times.
 */
import { chromium } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestSlp, firstDifference, compare3d } from './fixtures/slp-digest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const DIR = path.resolve(process.argv[2] || '');
const ANIMALS = Number(process.argv[3] || 0);
const PATTERN = process.argv[4] || '.predictions.slp';
const FPS = Number(process.env.FPS || 30);
const PORT = Number(process.env.PORT || 8474);
if (!fs.existsSync(path.join(DIR, 'calibration.toml')) || !ANIMALS) {
    console.error('usage: node tests/e2e/_real-cli-parity.mjs <recording-folder> <animals> [pattern]');
    process.exit(2);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-real-cli-'));
// Only the calibration and each camera's predictions go to the app (its folder loader would ask about the rest).
const stage = path.join(tmp, path.basename(DIR));
fs.mkdirSync(stage);
fs.copyFileSync(path.join(DIR, 'calibration.toml'), path.join(stage, 'calibration.toml'));
const camFiles = [];
for (const d of fs.readdirSync(DIR)) {
    const cd = path.join(DIR, d);
    if (!fs.statSync(cd).isDirectory()) continue;
    const f = fs.readdirSync(cd).find(n => n.endsWith(PATTERN));
    if (!f) continue;
    fs.mkdirSync(path.join(stage, d));
    fs.copyFileSync(path.join(cd, f), path.join(stage, d, f));   // a directory upload skips symlinks
    camFiles.push(path.join(stage, d, f));
}
console.log(camFiles.length + ' cameras');

let t = Date.now();
const r = spawnSync(process.execPath, [path.join(repoRoot, 'cli', 'track.mjs'), '--slp', ...camFiles,
    '--calibration', path.join(stage, 'calibration.toml'), '--num-animals', String(ANIMALS), '--fps', String(FPS),
    '--out', path.join(tmp, 'cli.slp')], { encoding: 'utf8' });
console.log(r.stderr.trim().split('\n').map(l => '  cli: ' + l.slice(0, 200)).join('\n'));
console.log('CLI ' + ((Date.now() - t) / 1000).toFixed(1) + ' s, exit ' + r.status);

const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: repoRoot, stdio: 'ignore' });
await new Promise(res => setTimeout(res, 1200));
const browser = await chromium.launch();
try {
    const ctx = await browser.newContext({ acceptDownloads: true });
    const page = await ctx.newPage();
    page.setDefaultTimeout(0);
    page.on('pageerror', e => console.log('  pageerror ' + String(e).slice(0, 200)));
    page.on('console', m => { if (/error|fail/i.test(m.text())) console.log('  console ' + m.text().slice(0, 300)); });
    // TRI_WORKERS=0: the app's Triangulate All solves inline (its kill switch), as the CLI does.
    if (process.env.TRI_WORKERS != null) {
        await page.addInitScript((n) => { window.LUCID_TRIANGULATION_WORKERS = n; }, Number(process.env.TRI_WORKERS));
    }
    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 60000 });
    t = Date.now();
    await page.evaluate(() => {
        const inp = document.createElement('input');
        inp.type = 'file'; inp.multiple = true; inp.webkitdirectory = true; inp.id = '__dir';
        document.body.appendChild(inp);
        setInterval(() => { for (const b of document.querySelectorAll('button')) {
            const x = b.textContent.trim(); if ((x === 'Continue' || x === 'OK') && b.offsetParent !== null) b.click(); } }, 300);
    });
    await page.setInputFiles('#__dir', stage);
    const info = await page.evaluate(async (n) => {
        const sl = await import('/loading/session-loader.js');
        await sl.handleLoadSessionFolderPerCamera(Array.from(document.getElementById('__dir').files), true);
        const s = window.__lucid.state.session;
        if (!s) return { error: document.getElementById('statusText').textContent };
        const tr = await import('/pose/tracker.js');
        tr.setTrackerNumAnimals(n);
        await tr.trackAll();
        document.querySelectorAll('.track-summary-modal, .modal-overlay').forEach(e => e.remove());
        return { lazy: !!s.lazyLoader, cams: s.cameras.length, fps: window.__lucid.state.fps };
    }, ANIMALS);
    if (info.error) throw new Error('the app did not load the folder: ' + info.error);
    if (info.fps !== FPS) throw new Error('the app checked ID switches at ' + info.fps + ' fps, the CLI at ' + FPS + ': set FPS=' + info.fps);
    await page.evaluate(() => { document.getElementById('statusText').textContent = ''; document.getElementById('tbTriangulateAll').click(); });
    await page.waitForFunction(() => /^(Grouped|Triangulated)/.test(document.getElementById('statusText').textContent));
    await page.evaluate(() => { document.getElementById('statusText').textContent = ''; document.getElementById('tbSmooth').click(); });
    await page.waitForFunction(() => /^(Smoothed|Temporal smoothing)/.test(document.getElementById('statusText').textContent), null, { timeout: 600000 });
    console.log('  app: ' + (await page.evaluate(() => document.getElementById('statusText').textContent)).slice(0, 200));
    const dl = page.waitForEvent('download');
    await page.evaluate(async () => { const sl = await import('/import-export/save-load.js'); await sl.saveProjectSlp(); });
    await (await dl).saveAs(path.join(tmp, 'app.slp'));
    console.log('app ' + ((Date.now() - t) / 1000).toFixed(1) + ' s (' + (info.lazy ? 'lazy' : 'eager') + ', ' + info.cams + ' cameras)');
} finally {
    await browser.close();
    server.kill();
}
const a = await digestSlp(path.join(tmp, 'app.slp')), b = await digestSlp(path.join(tmp, 'cli.slp'));
// Both ran Track All's body-size ID-switch check, so the digests include the
// checklist it saved (`idSwitchReview`).
const review = (d) => (d.text.match(/^idSwitchReview .*$/m) || ['(none)'])[0];
console.log('ID-switch checklist: ' + (review(a) === review(b) ? 'identical' : 'DIFFERENT') + ', ' + review(a).slice(0, 160));
const diff = firstDifference(a.text, b.text);
// The 3D going into smoothing is held to 1e-9 (the engines' last-bit differences, see compare3d).
// Smoothing carries those differences on: its adaptive windows and weights depend on the
// 3D, so a value 1e-13 apart can come out further apart. On a real 6-camera recording the
// eager app and the CLI agreed bit for bit on 2,403,662 of 2,403,855 smoothed values, the
// rest within 2.65e-6 relative. So the smoothed 3D is held to 1e-5.
const c3 = compare3d(a, b, 1e-5), u3 = compare3d(a, b, 1e-9, 'unsmoothed3d');
console.log('Smoothed groups: app ' + a.smoothed.toLocaleString('en-US') + ', CLI ' + b.smoothed.toLocaleString('en-US') +
    '; 3D from before smoothing: ' + u3.exact.toLocaleString('en-US') + ' of ' + u3.n.toLocaleString('en-US') + ' bit-identical' +
    (u3.ok ? ' (within 1e-9)' : ' (OVER 1e-9)'));
console.log((diff ? 'DIFFERENT' : 'IDENTICAL') + ' identities, per-frame identities, groups, members and unlinked poses: ' +
    a.groups.toLocaleString('en-US') + ' groups, ' + a.with3d.toLocaleString('en-US') + ' with 3D, identities ' + a.identities.join(','));
if (diff) console.log(JSON.stringify(diff, null, 1));
console.log('3D: ' + c3.exact.toLocaleString('en-US') + ' of ' + c3.n.toLocaleString('en-US') + ' values bit-identical, largest relative difference ' +
    c3.maxRel.toExponential(2) + (c3.nanMismatch ? ', ' + c3.nanMismatch + ' NaN mismatches' : '') + (c3.ok ? ' (within 1e-5)' : ' (OVER 1e-5)'));
console.log('files in ' + tmp);
process.exit(diff || !c3.ok || !u3.ok || a.smoothed !== b.smoothed ? 1 : 0);
