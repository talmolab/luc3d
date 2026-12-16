/**
 * slp-image-list.mjs — a `.slp` whose video is a list of image files (SLEAP's
 * `ImageVideo`), opened with File ▸ Open and saved.
 *
 * LUC3D reads videos and images embedded in a `.slp`, not a list of separate images.
 * Such a file used to stop at the "Select folder for: Session 1" video prompt, which
 * keeps only video files, so no answer could give it its images; when skipped, the
 * load said "SLP loaded" with no view and no reason. A save then wrote the video as
 * one file, the list's first image, so SLEAP lost the other images' frames.
 *
 *  1. The load does not ask for videos, finishes, keeps every labelled frame, and its
 *     status says the images are separate files LUC3D cannot show.
 *  2. A save keeps the video as the same list of images: read back by the app's own
 *     reader, and by Python sleap-io when `uv` is there (skipped without it), which
 *     also compares the saved backend record with the fixture's, field for field.
 *
 * Fixture: `tests/fixtures/slp-image-list/` (`make_fixture.py`).
 * Run: node tests/e2e/slp-image-list.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const FIXTURE = path.join(repoRoot, 'tests/fixtures/slp-image-list/image_list.slp');
const NAMES = ['frames/img_000.png', 'frames/img_001.png', 'frames/img_002.png'];

let fails = 0;
const check = (c, m, got) => {
    console.log((c ? '  ✓ ' : '  ✗ ') + m + (!c && got !== undefined ? ' — got ' + JSON.stringify(got) : ''));
    if (!c) fails++;
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const server = await startServer(repoRoot);
const browser = await launchBrowser();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slp-image-list-'));
try {
    const page = await browser.newPage();
    page.on('pageerror', e => { console.log('  page error: ' + e.message); fails++; });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });

    console.log('1. Open');
    await page.evaluate(() => {
        const i = document.createElement('input');
        i.type = 'file'; i.id = '__pick';
        document.body.appendChild(i);
    });
    await page.setInputFiles('#__pick', FIXTURE);
    await page.evaluate(async () => {
        const { handleLoadSlpFile } = await import(new URL('import-export/slp-import.js', document.baseURI).href);
        window.__load = { done: false };
        handleLoadSlpFile(document.getElementById('__pick').files[0]).then(
            r => { window.__load = { done: true, result: r }; },
            e => { window.__load = { done: true, error: e.message }; });
    });
    const outcome = await page.waitForFunction(
        () => (window.__load.done ? 'done' : document.getElementById('videoSelectOverlay') ? 'prompt' : null),
        null, { timeout: 20000 }).then(h => h.jsonValue(), () => 'stuck');
    check(outcome === 'done', 'the load finishes without asking for videos', outcome);
    if (outcome === 'prompt') {
        // The old behaviour: skip the prompt so the rest can still be checked.
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => window.__load.done, null, { timeout: 20000 });
    }
    const opened = await page.evaluate(() => {
        const s = window.__lucid.state;
        return {
            load: window.__load,
            labeled: s.session ? s.session.frameIndices.length : null,
            status: (document.getElementById('statusText') || {}).textContent || '',
        };
    });
    check(opened.load.result === true, 'handleLoadSlpFile resolves true', opened.load);
    check(opened.labeled === 3, 'all 3 labelled frames are in the session', opened.labeled);
    check(/3 images/.test(opened.status) && opened.status.includes(NAMES[0]),
        'the status says the video is 3 separate images, naming the first', opened.status);
    check(/cannot show/.test(opened.status), 'the status says LUC3D cannot show them', opened.status);

    console.log('2. Save');
    await page.evaluate(async () => {
        const sl = await import(new URL('import-export/save-load.js', document.baseURI).href);
        const orig = URL.createObjectURL;
        let blob = null;
        URL.createObjectURL = b => { blob = b; return orig.call(URL, b); };
        try { await sl.saveProjectSlp(); } finally { URL.createObjectURL = orig; }
        if (!blob) throw new Error('saveProjectSlp produced no file: ' + (document.getElementById('statusText') || {}).textContent);
        window.__saved = blob;
    });
    const back = await page.evaluate(async () => {
        const { parseSlpViaSleapIO } = await import(new URL('import-export/slp-read.js', document.baseURI).href);
        const data = await parseSlpViaSleapIO(new File([window.__saved], 'saved.slp'));
        const v = data.videos[0]._typedVideo;
        const u = new Uint8Array(await window.__saved.arrayBuffer());
        let s = '';
        for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768));
        return {
            videos: data.videos.length,
            filename: v.filename,
            shape: v.backendMetadata && v.backendMetadata.shape,
            frames: data.frames.length,
            b64: btoa(s),
        };
    });
    check(back.videos === 1, 'the save lists one video', back.videos);
    check(eq(back.filename, NAMES), 'its file name is still the list of 3 images', back.filename);
    check(eq(back.shape, [3, 4, 4, 1]), 'its shape is the file\'s, [3, 4, 4, 1]', back.shape);
    check(back.frames === 3, 'the save holds the 3 labelled frames', back.frames);

    const saved = path.join(tmp, 'saved.slp');
    fs.writeFileSync(saved, Buffer.from(back.b64, 'base64'));
    const uv = spawnSync('uv', ['--version'], { encoding: 'utf8' });
    if (uv.status !== 0) {
        console.log('SKIP Python sleap-io read of the save (no uv)');
    } else {
        // The raw record too: the app's reader keeps none of a video's backend record.
        const py = spawnSync('uv', ['run', '-q', '--no-project', '--python', '3.12', '--with', 'sleap-io==0.9.5',
            '--with', 'h5py', 'python', '-c', `
import json, sys
import h5py
import sleap_io as sio
labels = sio.load_slp(sys.argv[1], open_videos=False)
v = labels.videos[0]
def backend(path):
    with h5py.File(path, "r") as f:
        return json.loads(f["videos_json"][0])["backend"]
print(json.dumps({"videos": len(labels.videos), "filename": v.filename,
    "frames": sorted(lf.frame_idx for lf in labels.labeled_frames),
    "backend": backend(sys.argv[1]), "fixtureBackend": backend(sys.argv[2])}))
`, saved, FIXTURE], { encoding: 'utf8' });
        let got = null;
        try { got = JSON.parse(py.stdout.trim().split('\n').pop()); } catch (e) { /* below */ }
        check(got && got.videos === 1 && eq(got.filename, NAMES) && eq(got.frames, [0, 1, 2]),
            'Python sleap-io reads the save as the same 3 images, frames 0-2', got || py.stderr.slice(-400));
        check(got && got.backend.type === 'ImageVideo', 'the saved backend record says ImageVideo', got && got.backend);
        const sorted = o => JSON.stringify(Object.keys(o || {}).sort().map(k => [k, o[k]]));
        check(got && sorted(got.backend) === sorted(got.fixtureBackend),
            'the saved backend record is the fixture\'s, field for field', got && [got.backend, got.fixtureBackend]);
    }
    await page.close();
} finally {
    await browser.close();
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fails ? `FAIL (${fails})` : 'PASS');
process.exit(fails ? 1 : 0);
