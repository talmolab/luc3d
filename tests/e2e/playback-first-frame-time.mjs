/**
 * playback-first-frame-time.mjs — a video whose first frame is not at time zero plays
 * with each picture under its own poses.
 *
 * Playback takes the frame number from the browser player's clock. A file can start its
 * first frame late (frames stored out of order, and no "edit list" to correct for it) or
 * early (cut without encoding it again: it still holds the frames from the keyframe
 * before the cut, which no player shows). LUC3D took the first frame to be at zero, so
 * poses were drawn 2 frames ahead of the picture, or 6 behind it. Stepping was right.
 * `firstFrameTime` (loading/video.js) works the time out from the file, as the players
 * do. Not from mediabunny's frame times, which ignore the edit list of a fragmented
 * file: that would break campy's own videos, hence they are here.
 *
 * Real videos that show their own frame number, one layout each, in the real app, the
 * other camera's video starting at zero. Asserted for each: played from the start and from the middle, every picture is the one
 * its poses are drawn for; Pause rests on it; the `<video>` seek (for a browser that
 * can't decode the video otherwise) gives the frame asked for. But not the frame just
 * before a keyframe in a file without an edit list: Chrome's own player goes to the
 * keyframe for that one.
 * The arithmetic is in tests/test-playback-frame-sync.js.
 *
 * Needs ffmpeg (libx264); skipped with a note if absent.
 * Run: node tests/e2e/playback-first-frame-time.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import { x264, makeNumberedVideo } from './fixtures/numbered-video.js';
import { writeRecording, openRecording } from './fixtures/numbered-recording.mjs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const N = 120, GOP = 24;
let fails = 0;
const check = (c, m, extra) => { console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 400))); if (!c) fails++; };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-first-frame-'));
const make = (name, muxer) => makeNumberedVideo(path.join(tmp, name + '.mp4'), { frames: N, scale: 4, encoder: x264(0, GOP), muxer });
const plain = await make('plain', []);
if (!plain) {
    console.log('SKIP — ffmpeg with libx264 is not installed');
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
}
const cut = path.join(tmp, 'cut.mp4');
spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-ss', '1.0', '-i', plain, '-c', 'copy', cut]);
// name, file, when its player shows frame 0 (s), the number its frame 0 shows
const LAYOUTS = [
    ['starts at zero, as most do', plain, 0, 0],
    ["campy's: in fragments, with an edit list", await make('campy', ['-movflags', '+frag_keyframe+empty_moov+delay_moov+default_base_moof']), 0, 0],
    ['in fragments, no edit list: 2 frames late', await make('frag', ['-movflags', '+frag_keyframe+empty_moov+default_base_moof']), 2 / 30, 0],
    ['no edit list: 2 frames late', await make('noedit', ['-use_editlist', '0']), 2 / 30, 0],
    ['starts a second late', await make('late', ['-output_ts_offset', '1']), 1, 0],
    ['cut at 1 s without encoding it again: 6 frames early', cut, -0.2, 24],
];

const server = await startServer(repoRoot);
let browser;
try {
    browser = await launchBrowser();
    console.log(`  ${process.env.LUC3D_E2E_CHANNEL || 'chromium'} ${browser.version()}`);
    await Promise.all(LAYOUTS.map(async ([name, file, first, number], i) => {
        const page = await openRecording(browser, server.url, writeRecording(path.join(tmp, 'rec' + i), [plain, file]), { onPageError: () => { fails++; }, firstNumbers: [0, number] });
        const opened = await page.evaluate(async () => { const d = (await import('/ui/app-state.js')).state.views[1].decoder; return { first: d._firstTime, frames: d.samples.length, backend: !!d._mbBackend }; });
        const runs = [];
        for (const from of [0, 45]) runs.push([from, await page.evaluate((from) => window.__play({ from }), from)]);
        const seeks = await page.evaluate(async ({ number, hidden, noEditList }) => {
            const V = await import('/loading/video.js'), read = (await import('/tests/e2e/fixtures/numbered-video.js')).numberReader();
            const file = (await import('/ui/app-state.js')).state.views[1].decoder.file;
            window.LUCID_VIDEO_BACKEND = 'html5';
            const d = new V.OnDemandVideoDecoder({ cacheSize: 60 });
            await d.init(file);
            const wrong = [];
            for (const f of [0, 1, 2, 5, 6, 7, 23, 24, 25, 60, 80].filter(f => f >= hidden && !(noEditList && f === 23))) { const b = await d.getFrame(f), n = b ? read(b).n - number : 'none'; if (n !== f) wrong.push([f, n]); }
            d.close();
            return wrong;
        }, { number, hidden: first < 0 ? Math.round(-first * 30) : 0, noEditList: /no edit list/.test(name) });
        // printed in one go: the layouts run side by side
        console.log('\n• ' + name);
        check(opened.backend && Math.abs(opened.first - first) < 0.001, `its player shows frame 0 at ${first.toFixed(3)} s`, opened);
        for (const [from, r] of runs) {
            check(r.playing && r.seen.every(n => n >= 12) && !r.mismatched.length, `played from frame ${from}, beside one that starts at zero: every picture is the one its poses are drawn for`, { mismatched: r.mismatched, shown: r.seen, playing: r.playing });
            check(r.rest.every(n => n === r.at) && !r.status && !r.gaveUp, '…Pause rests both on the same frame, and nothing is said', { at: r.at, rest: r.rest, status: r.status });
        }
        check(!seeks.length, 'the <video> seek gives the frame asked for', seeks);
        await page.context().close();
    }));
} finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
process.exit(fails ? 1 : 0);
