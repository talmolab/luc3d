/**
 * training-monitor-viz.mjs — the Training Monitor's validation / train image (ui/training-monitor.js) on a
 * local run, read through the REAL desktop shim (`lucidDesktop.fs.readFile`) over a mock Tauri disk.
 *
 * sleap-nn sends `epoch_end` BEFORE it draws and saves that epoch's images (its ZMQ progress callback is
 * registered before the viz callback), so the monitor's first read finds no file or a half-written one.
 * It used to show the broken-image icon for the rest of the epoch: path_stat says `exists: false` for a
 * missing file, the shim read that as 0 bytes, and the monitor marked the empty PNG as shown.
 *
 *  1. The shim: readFile of a missing path rejects ("No such file"); of a file, its bytes.
 *  2. `isCompletePng`: a whole PNG yes; a truncated, empty or missing one no.
 *  3. A running model: no file → "Waiting…", never a broken image; a half-written file is not shown;
 *     the whole file appears by itself (the monitor looks again every second).
 *  4. The next epoch: the previous image stays up while the new one is missing or half-written, then
 *     the new one replaces it.
 *  5. The Train tab with nothing saved waits; it shows the previous epoch's image when only that exists,
 *     then the newest; Validation shows its own again.
 *  6. A finished model whose images are gone: "No image for this epoch …" after a few tries, then no more reads.
 *  7. Switching models in the monitor's strip: the other model's image (same file name, its own run folder),
 *     never the first one's; a model not started yet has no images.
 *  8. Many models (8 views × Centroid / Centered Instance, the user's 16-model run): one chip per view (a dot per
 *     head, coloured by status) in ONE row that scrolls sideways (a wheel scrolls it; the edges fade), and a
 *     Centroid | Centered Instance toggle for the shown view; a chip keeps the shown head; the strip is about two
 *     rows tall, not six; a view with one head hides the toggle; a view whose heads were all removed from the run
 *     has no chip.
 *
 * Usage: node tests/e2e/training-monitor-viz.mjs   (PORT= to move its server)
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const SHIM = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'js', 'lucid-desktop.js'), 'utf8');
const PNG_B64 = fs.readFileSync(path.join(repoRoot, 'tests', 'fixtures', 'sleap-nn-training', 'validation-sample.png')).toString('base64');
const PORT = Number(process.env.PORT || 9433);
const BASE = `http://localhost:${PORT}`;

let fails = 0;
const check = (c, m, extra) => {
    console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 600)));
    if (!c) fails++;
};

/** A mock Tauri disk: path_stat / read_range over a Map, as Rust answers them (a missing file is `exists: false`). */
function installMock() {
    const files = new Map();
    const disk = { files, stats: 0, put(p, b) { files.set(p, b); }, del(p) { files.delete(p); } };
    window.__disk = disk;
    class Channel { constructor() { this.onmessage = null; } }
    window.__TAURI__ = { core: { Channel }, event: { listen: () => Promise.resolve(() => {}) } };
    window.__TAURI_INTERNALS__ = {
        invoke(cmd, args) {
            const name = cmd.replace(/^plugin:lucid\|/, '');
            const a = args || {};
            if (name === 'path_stat') {
                disk.stats++;
                const f = files.get(a.path);
                return Promise.resolve({ exists: !!f, isFile: !!f, isDir: false, size: f ? f.length : 0, mtimeMs: 0 });
            }
            if (name === 'read_range') {
                const f = files.get(a.path);
                return f ? Promise.resolve(f.slice(a.offset, a.offset + a.length).buffer) : Promise.reject('no such file: ' + a.path);
            }
            return Promise.resolve(null);
        },
        transformCallback() { return 0; },
    };
}

const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: repoRoot, stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));
let browser;
try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.setDefaultTimeout(20000);
    page.on('pageerror', (e) => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page.addInitScript(installMock);
    await page.addInitScript(SHIM);
    await page.goto(`${BASE}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.lucidDesktop && window.lucidDesktop.fs, null, { timeout: 60000 });
    await page.evaluate((b64) => {
        const png = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        window.__png = png;
        window.__half = png.slice(0, Math.floor(png.length / 2));
    }, PNG_B64);

    console.log('\n1. The shim\'s readFile');
    const r1 = await page.evaluate(async () => {
        let missing = null;
        try { await window.lucidDesktop.fs.readFile('/run/viz/validation.0000.png'); missing = 'resolved'; } catch (e) { missing = String(e && e.message || e); }
        window.__disk.put('/x.png', window.__png);
        const got = await window.lucidDesktop.fs.readFile('/x.png');
        window.__disk.del('/x.png');
        return { missing, same: got.length === window.__png.length && got.every((v, i) => v === window.__png[i]) };
    });
    check(/^No such file: \/run\/viz\/validation\.0000\.png$/.test(r1.missing), 'a missing file rejects (it used to resolve with 0 bytes)', r1);
    check(r1.same, 'a file reads back byte for byte');

    console.log('\n2. isCompletePng');
    const r2 = await page.evaluate(async () => {
        const { isCompletePng } = await import('./ui/training-monitor.js');
        return [isCompletePng(window.__png), isCompletePng(window.__half), isCompletePng(new Uint8Array(0)), isCompletePng(null),
            isCompletePng(window.__png.slice(0, window.__png.length - 1))];
    });
    check(r2.join() === 'true,false,false,false,false', 'whole PNG yes; half, empty, null, one byte short no', r2);

    // The monitor, opened on a row the test drives (what the Training panel passes for a local run).
    const state = () => page.evaluate(() => {
        const img = document.querySelector('#trnMonitor .trn-mon-vizimg'), empty = document.querySelector('#trnMonitor .trn-mon-vizempty');
        return { shown: !img.hidden, w: img.naturalWidth, label: document.querySelector('#trnMonitor .trn-mon-vizlabel').textContent,
            empty: empty.hidden ? '' : empty.textContent, broken: !img.hidden && img.complete && img.naturalWidth === 0 };
    });
    const open = (status, epochs) => page.evaluate(async ({ status, epochs }) => {
        const { openTrainingMonitor } = await import('./ui/training-monitor.js');
        const { emptyModelProgress } = await import('./pose/connect/job-stream.js');
        const row = Object.assign(emptyModelProgress('Centroid', 200), { status, runDir: '/run', epochStartedAt: Date.now() });
        row.epochSamples = epochs.map((e) => ({ epoch: e, trainLoss: 0.05 / (e + 1), valLoss: 0.04 / (e + 1) }));
        row.epoch = epochs.length;
        window.__row = row;
        window.__mon = openTrainingMonitor({
            row: () => window.__row, runStatus: () => (status === 'running' ? 'running' : 'completed'), isActive: () => status === 'running',
            errorLines: () => [], onStopEarly() {}, onCancel() {},
            readFile: (p) => window.lucidDesktop.fs.readFile(p),
        });
    }, { status, epochs });
    const put = (name, half) => page.evaluate(({ name, half }) => window.__disk.put('/run/viz/' + name, half ? window.__half : window.__png), { name, half });
    const wait = (ms) => page.waitForTimeout(ms);
    const waitShown = (label) => page.waitForFunction((label) => {
        const img = document.querySelector('#trnMonitor .trn-mon-vizimg');
        return !img.hidden && img.naturalWidth > 0 && document.querySelector('#trnMonitor .trn-mon-vizlabel').textContent === label;
    }, label, { timeout: 5000 }).then(() => true, () => false);

    console.log('\n3. A running model, epoch 0');
    await open('running', [0]);
    await wait(400);
    const s3a = await state();
    check(!s3a.shown && !s3a.broken && /^Waiting for sleap-nn to save this epoch's image/.test(s3a.empty) && s3a.label === 'validation.0000.png',
        'no file yet: "Waiting…", no image (no broken icon)', s3a);
    await put('validation.0000.png', true);
    await wait(1600);
    const s3b = await state();
    check(!s3b.shown && !s3b.broken && /^Waiting/.test(s3b.empty), 'a half-written file is not shown', s3b);
    await put('validation.0000.png', false);
    check(await waitShown('validation.0000.png'), 'the whole file appears by itself (looked for again)', await state());

    console.log('\n4. The next epoch');
    await page.evaluate(() => { window.__row.epochSamples.push({ epoch: 1, trainLoss: 0.02, valLoss: 0.015 }); window.__row.epoch = 2; window.__mon.update(); });
    await wait(1300);
    const s4a = await state();
    check(s4a.shown && s4a.w > 0 && s4a.label === 'validation.0000.png', 'its image missing: the previous one stays up', s4a);
    await put('validation.0001.png', true);
    await wait(1300);
    const s4b = await state();
    check(s4b.shown && s4b.label === 'validation.0000.png' && !s4b.broken, 'half-written: still the previous one', s4b);
    await put('validation.0001.png', false);
    check(await waitShown('validation.0001.png'), 'then the new epoch\'s image replaces it', await state());

    console.log('\n5. The Train tab');
    await page.click('#trnMonitor .trn-seg-btn[data-kind="train"]');
    await wait(400);
    const s5a = await state();
    check(!s5a.shown && !s5a.broken && /^Waiting/.test(s5a.empty) && s5a.label === 'train.0001.png', 'nothing saved: waits, no image', s5a);
    await put('train.0000.png', false);
    check(await waitShown('train.0000.png'), 'only the previous epoch\'s image: that one, named', await state());
    await put('train.0001.png', false);
    check(await waitShown('train.0001.png'), 'then the newest', await state());
    await page.click('#trnMonitor .trn-seg-btn[data-kind="validation"]');
    check(await waitShown('validation.0001.png'), 'Validation shows its own again', await state());
    await page.evaluate(() => window.__mon.close());

    console.log('\n6. A finished model whose images are gone');
    await page.evaluate(() => { window.__disk.files.clear(); });
    await open('completed', [0, 1, 2, 3, 4, 5]);
    await page.waitForFunction(() => /^No image for this epoch/.test(document.querySelector('#trnMonitor .trn-mon-vizempty').textContent), null, { timeout: 6000 })
        .then(() => {}, () => {});
    const s6 = await state();
    const n0 = await page.evaluate(() => window.__disk.stats);
    await page.evaluate(() => { for (let i = 0; i < 5; i++) window.__mon.update(); });
    await wait(1500);
    const n1 = await page.evaluate(() => window.__disk.stats);
    check(!s6.shown && !s6.broken && /^No image for this epoch/.test(s6.empty) && s6.label === 'validation.0005.png', '"No image for this epoch …" after a few tries', s6);
    check(n1 === n0, 'then it stops reading, even as the panel repaints', { before: n0, after: n1 });
    await page.evaluate(() => window.__mon.close());

    console.log('\n7. Switching models');
    await page.evaluate(async () => {
        window.__disk.files.clear();
        window.__disk.put('/runA/viz/validation.0000.png', window.__png);
        const { openTrainingMonitor } = await import('./ui/training-monitor.js');
        const { emptyModelProgress } = await import('./pose/connect/job-stream.js');
        const mk = (label, dir, status, epochs) => Object.assign(emptyModelProgress(label, 200), { status, runDir: dir, epochStartedAt: Date.now(),
            epochSamples: epochs.map((e) => ({ epoch: e, trainLoss: 0.05, valLoss: 0.04 })), epoch: epochs.length });
        window.__rows = [mk('Centroid', '/runA', 'completed', [0]), mk('Centered Instance', '/runB', 'running', [0]), mk('Third', null, 'pending', [])];
        window.__mon = openTrainingMonitor({ rows: () => window.__rows, index: 0, runStatus: () => 'running', isActive: (r) => r.status === 'running',
            errorLines: () => [], onStopEarly() {}, onCancel() {}, readFile: (p) => window.lucidDesktop.fs.readFile(p) });
    });
    check(await waitShown('validation.0000.png'), 'Centroid: its image');
    await page.click('#trnMonModels .trn-mon-model[data-index="1"]');
    await wait(500);
    const s7a = await state();
    check(!s7a.shown && !s7a.broken && /^Waiting/.test(s7a.empty), 'Centered Instance, its file not saved yet: waits (not Centroid\'s image of the same name)', s7a);
    await page.evaluate(() => window.__disk.put('/runB/viz/validation.0000.png', window.__png));
    check(await waitShown('validation.0000.png'), 'then its own image');
    await page.click('#trnMonModels .trn-mon-model[data-index="2"]');
    check(await page.evaluate(() => document.getElementById('trnMonViz').hidden), 'a model not started yet: no images');
    await page.click('#trnMonModels .trn-mon-model[data-index="0"]');
    check(await waitShown('validation.0000.png'), 'back to Centroid: its image again');
    await page.evaluate(() => window.__mon.close());

    console.log('\n8. Many models: view chips + head toggle');
    await page.evaluate(async () => {
        const { openTrainingMonitor } = await import('./ui/training-monitor.js');
        const { emptyModelProgress } = await import('./pose/connect/job-stream.js');
        const VIEWS = ['Camera0_mid', 'Camera1_topB', 'Camera2_topC', 'Camera3_topL', 'Camera4_topR', 'Camera5_sideR', 'Camera6_sideC', 'Camera7_sideL'];
        const ST = { 'Camera0_mid|0': 'completed', 'Camera0_mid|1': 'running', 'Camera1_topB|0': 'running', 'Camera2_topC|0': 'failed' };
        const rows = [];
        VIEWS.forEach((v) => ['Centroid', 'Centered Instance'].forEach((h, hi) => {
            const st = ST[v + '|' + hi] || 'pending';
            rows.push(Object.assign(emptyModelProgress(h + ' · ' + v, 200), { status: st, groupId: 'm' + v, groupName: v, headLabel: h,
                epochSamples: st === 'pending' ? [] : [{ epoch: 0, trainLoss: 0.05, valLoss: 0.04 }], epoch: st === 'pending' ? 0 : 1, epochStartedAt: Date.now() }));
        }));
        // The last view trains one head only (a mixed run): its chip has one dot and no head toggle.
        rows.pop();
        window.__rows = rows;
        window.__mon = openTrainingMonitor({ rows: () => window.__rows, index: 1, runStatus: () => 'running', isActive: (r) => r.status === 'running',
            errorLines: () => [], onStopEarly() {}, onCancel() {}, readFile: null });
    });
    const strip8 = () => page.evaluate(() => {
        const chips = document.getElementById('trnMonChips');
        const sel = chips.querySelector('.trn-mon-chip[aria-pressed="true"]');
        const cr = chips.getBoundingClientRect(), sr = sel ? sel.getBoundingClientRect() : null;
        return {
            title: document.getElementById('trnMonTitle').textContent,
            chips: Array.from(chips.children).map((c) => c.querySelector('.trn-mon-chipname').textContent),
            dots: Array.from(chips.children).map((c) => Array.from(c.querySelectorAll('.trn-mon-dot')).map((d) => d.className.replace('trn-mon-dot ', '')).join('+')),
            sel: sel ? sel.querySelector('.trn-mon-chipname').textContent : null,
            heads: Array.from(document.querySelectorAll('#trnMonHeads .trn-mon-head')).map((b) => b.textContent + (b.getAttribute('aria-pressed') === 'true' ? '*' : '')),
            headsShown: !document.getElementById('trnMonHeads').hidden,
            oneRow: new Set(Array.from(chips.children).map((c) => Math.round(c.getBoundingClientRect().top))).size === 1,
            overflow: chips.scrollWidth > chips.clientWidth, scrollLeft: chips.scrollLeft,
            selVisible: !!sr && sr.left >= cr.left - 1 && sr.right <= cr.right + 1,
            fadeL: chips.parentElement.classList.contains('fade-l'), fadeR: chips.parentElement.classList.contains('fade-r'),
            stripH: Math.round(document.getElementById('trnMonModels').getBoundingClientRect().height),
        };
    });
    const a8 = await strip8();
    check(a8.chips.length === 8 && a8.chips[0] === 'Camera0_mid' && a8.chips[7] === 'Camera7_sideL' && a8.oneRow,
        'one chip per view, in one row', a8.chips);
    check(a8.dots[0] === 'done+running' && a8.dots[1] === 'running+pending' && a8.dots[2] === 'failed+pending' && a8.dots[7] === 'pending',
        'each chip: a dot per head, coloured by its status', a8.dots);
    check(a8.title === 'Training Monitor — Centered Instance · Camera0_mid' && a8.sel === 'Camera0_mid' && a8.headsShown
        && a8.heads.join() === 'Centroid,Centered Instance*', 'the shown view\'s heads: Centroid | Centered Instance', a8);
    check(a8.overflow && !a8.fadeL && a8.fadeR && a8.stripH < 90, 'the chips scroll sideways (right edge faded); the strip is about two rows tall', a8);
    if (process.env.SHOT_MODELS) await page.locator('#trnMonitor .trn-mon').screenshot({ path: process.env.SHOT_MODELS });   // the strip as it opens
    await page.click('#trnMonChips .trn-mon-chip[data-group="2"]');
    const b8 = await strip8();
    check(b8.title === 'Training Monitor — Centered Instance · Camera2_topC' && b8.heads.join() === 'Centroid,Centered Instance*',
        'a chip shows that view on the same head (Centered Instance stays)', b8);
    await page.click('#trnMonHeads .trn-mon-head[data-index="4"]');
    check((await strip8()).title === 'Training Monitor — Centroid · Camera2_topC', 'the toggle picks the head');
    await page.evaluate(() => window.__mon.show(14));   // Camera7_sideL: one head (the last row)
    const c8 = await strip8();
    check(c8.sel === 'Camera7_sideL' && !c8.headsShown && c8.selVisible && c8.scrollLeft > 0 && c8.fadeL,
        'the last view (one head): no toggle; its chip scrolled into view, the left edge faded', c8);
    const left0 = c8.scrollLeft;
    await page.mouse.move(...await page.evaluate(() => { const r = document.getElementById('trnMonChips').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }));
    await page.mouse.wheel(0, -300);
    await wait(150);
    check((await strip8()).scrollLeft < left0, 'a vertical wheel scrolls the chips sideways', { before: left0, after: (await strip8()).scrollLeft });
    // Removed from the run: a view with both heads removed has no chip; one with one head removed keeps its chip.
    await page.evaluate(() => {
        [10, 11, 12].forEach((i) => { window.__rows[i] = Object.assign({}, window.__rows[i], { status: 'cancelled', removed: true }); });
        window.__mon.update();
    });
    await page.waitForFunction(() => document.querySelectorAll('#trnMonChips .trn-mon-chip').length === 7, null, { timeout: 3000 }).catch(() => {});   // update() paints at most every 250 ms
    const d8 = await strip8();
    check(d8.chips.length === 7 && d8.chips.indexOf('Camera5_sideR') === -1 && d8.chips[5] === 'Camera6_sideC' && d8.dots[5] === 'cancelled+pending' &&
        d8.sel === 'Camera7_sideL', 'a view whose heads were all removed has no chip; one with a removed head keeps it', d8);
    await page.evaluate(() => window.__mon.close());
} catch (e) {
    console.error(e);
    fails++;
} finally {
    if (browser) await browser.close();
    server.kill();
}
console.log(fails ? `\n${fails} check(s) failed` : '\nAll checks passed');
process.exit(fails ? 1 : 0);
