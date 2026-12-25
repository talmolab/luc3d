/**
 * test-frame-alignment.mjs — is frame N the same moment in every view?
 * (`loading/frame-alignment.js`)
 *
 * The recordings in tests/fixtures/campy-align/ have made-up camera clocks, so
 * the truth is known (make_fixture.py); their alignment.json and aligned.csv
 * were written by campy's own campy-align.
 *
 *  1. alignment.json: a camera that lost frames (missed by the camera and
 *     dropped by campy), with where; a pause of the trigger that every camera
 *     has is no loss, nor is a camera that stopped early.
 *  2. A late start; a camera at a rate of its own, which campy-align calls
 *     aligned with nothing missed; a RatCam on its own clock.
 *  3. frametimes.npy without alignment.json, incl. a file of another video of
 *     the folder, and the long first interval older campy wrote.
 *  4. The videos' own rates and counts, on the numbers of real recordings: one
 *     that lost frames, the furthest apart that lost none, a camera at 27 fps.
 *  5. What is not said: a plain difference in counts, short videos, one view.
 *  6. The command line's line.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    findFrameTimingFiles, frameTimingFilesAmong, parseFrameTimes, summarizeFrameTimes, readFrameTiming,
    findViewsOutOfStep, outOfStepNote, withOutOfStep,
} from '../loading/frame-alignment.js';
import { outOfStepBesideSlps } from '../cli/frame-timing.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(__dirname, 'fixtures', 'campy-align');

let passed = 0, failed = 0;
const check = (ok, msg) => { console.log((ok ? '  ✓ ' : '  ✗ ') + msg); if (ok) passed++; else failed++; };
const same = (got, want, msg) => check(JSON.stringify(got) === JSON.stringify(want),
    msg + (JSON.stringify(got) === JSON.stringify(want) ? '' : `\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`));

/** A recording's files as a folder picker gives them (reversed: no order is promised). */
function picked(name, keep = () => true) {
    const out = [];
    (function walk(dir, rel) {
        for (const f of readdirSync(dir).reverse()) {
            const p = path.join(dir, f), r = rel + '/' + f;
            if (statSync(p).isDirectory()) walk(p, r);
            else if (keep(f)) out.push({ name: f, webkitRelativePath: r, disk: p });
        }
    })(path.join(FIX, name), name);
    return out;
}
const readBytes = async (f) => { const b = f.bytes || readFileSync(f.disk); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const video = (rec, cam, frames, seconds = null) => ({ name: cam, path: `${rec}/${cam}/0.mp4`, frames, seconds });
const noteFor = async (files, videos) => outOfStepNote(findViewsOutOfStep(videos, await readFrameTiming(files, readBytes)));
/** A frametimes.npy as numpy writes it. */
function npy(seconds) {
    const head = `{'descr': '<f8', 'fortran_order': False, 'shape': (2, ${seconds.length}), }`;
    const pad = head + ' '.repeat((64 - (10 + head.length + 1) % 64) % 64) + '\n';
    const b = Buffer.alloc(10 + pad.length + seconds.length * 16);
    b.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]); b.writeUInt16LE(pad.length, 8); b.write(pad, 10, 'latin1');
    seconds.forEach((t, i) => { b.writeDoubleLE(i + 1, 10 + pad.length + i * 8); b.writeDoubleLE(t, 10 + pad.length + (seconds.length + i) * 8); });
    return b;
}
const timesFile = (rec, cam, seconds) => ({ name: 'frametimes.npy', webkitRelativePath: `${rec}/${cam}/frametimes.npy`, bytes: npy(seconds) });

console.log('\n1. campy-align\'s files: frames lost partway');
{
    const three = [video('lost', 'Camera0', 240), video('lost', 'Camera1', 237), video('lost', 'Camera2', 240)];
    same(await noteFor(picked('lost'), three), 'views out of step: Camera1 lost 3 frames, the first after frame 59',
        'one missed, two dropped by campy; the first after trigger 59 (the pause is not where)');
    same(await noteFor(picked('lost', f => f !== 'aligned.csv'), three), 'views out of step: Camera1 lost 3 frames', 'without aligned.csv: how many, not where');
    same(await noteFor(picked('in-step'), [video('in-step', 'Camera0', 240), video('in-step', 'Camera1', 235)]), '',
        'the trigger paused for every camera and one stopped 5 frames early: nothing to say');
    same(await noteFor(picked('lost'), [video('lost', 'Camera0', 240), video('lost', 'Camera1', 250), video('lost', 'Camera2', 240)]), '',
        'a video of another length (4 % longer) is not the one these times are of');
}

console.log('\n2. A late start, a rate of its own');
{
    same(await noteFor(picked('late-start'), [video('late-start', 'Camera0', 250), video('late-start', 'Camera1', 238)]),
        'views out of step: Camera1 starts 12 frames after the others', 'first frame at trigger 13');
    const truth = JSON.parse(readFileSync(path.join(FIX, 'own-rate', 'alignment.json'), 'utf8')).cameras.Camera1;
    check(truth.aligned === true && truth.missed_by_camera === 0 && truth.triggers_without_frame === 0,
        'campy-align itself calls the 40.6 fps camera aligned, with nothing missed');
    const own = [video('own-rate', 'Camera0', 250), video('own-rate', 'Camera1', 169)];
    same(await noteFor(picked('own-rate'), own), 'views out of step: Camera1 ran at 40.6 fps, the others at 59.99 fps', 'and LUC3D says its rate');
    same(await noteFor(picked('own-rate', f => f !== 'frametimes.npy'), own), 'views out of step: Camera1 ran on its own clock', 'without its frametimes.npy, only that');
    same(await noteFor(picked('ratcam'), [video('ratcam', 'Camera0', 250), video('ratcam', 'Eye', 81)]),
        'views out of step: Eye ran at 20 fps, the others at 59.99 fps', 'a RatCam');
}

console.log('\n3. frametimes.npy alone');
{
    const only = f => f === 'frametimes.npy';
    same(await noteFor(picked('lost', only), [video('lost', 'Camera0', 240), video('lost', 'Camera1', 237), video('lost', 'Camera2', 240)]),
        'views out of step: Camera1 lost 3 frames, the first after frame 59', 'the same answer as campy-align\'s');
    same(await noteFor(picked('in-step', only), [video('in-step', 'Camera0', 240), video('in-step', 'Camera1', 235)]), '', 'a shared pause is no loss');
    same(await noteFor(picked('own-rate', only), [video('own-rate', 'Camera0', 250), video('own-rate', 'Camera1', 169)]),
        'views out of step: Camera1 ran at 40.6 fps, the others at 59.99 fps', 'a rate of its own');
    // Another rig: 8 cameras at 40 fps, one at 27.09, and a first interval of 1.2 s in all of them (older campy).
    const run = (period, n) => Array.from({ length: n }, (_, i) => i ? 1.2182 + (i - 1) * period : 0);
    const files = [0, 1, 2, 3].map(c => timesFile('old', 'Camera' + c, c === 1 ? run(0.036914, 983) : run(0.025026, 1450)));
    same(await noteFor(files, [0, 1, 2, 3].map(c => video('old', 'Camera' + c, c === 1 ? 983 : 1450))),
        'views out of step: Camera1 ran at 27.09 fps, the others at 39.96 fps', 'older campy\'s files');
    same(await noteFor(files, [0, 1, 2, 3].map(c => video('old', 'Camera' + c, c === 1 ? 1500 : 1452))), '',
        'the folder\'s other videos, which these times are not of');
    // Frames timed late by the computer, the next ones on time: no loss.
    const late = run(0.02, 500).map((t, i) => i % 50 === 7 ? t + 0.019 : t);
    same(await noteFor([timesFile('j', 'A', run(0.02, 500)), timesFile('j', 'B', late)], [video('j', 'A', 500), video('j', 'B', 500)]), '', 'a late time stamp is no loss');
    check(parseFrameTimes(new Uint8Array(40).buffer) === null && summarizeFrameTimes(new Float64Array(2)) === null, 'not an .npy, or two frames: nothing');
    const cut = npy(run(0.02, 100)).subarray(0, 900);
    check(parseFrameTimes(cut) === null, 'a file cut short: nothing');
    check(await readFrameTiming([{ name: 'alignment.json', webkitRelativePath: 'r/alignment.json', bytes: Buffer.from('not json') }], readBytes) === null, 'an alignment.json that is not JSON: nothing');
}

console.log('\n4. The videos alone, on real recordings\' numbers');
{
    // 18 March 2026, a 5-camera rig (4 recorded): two cameras lost 526 and 412 frames.
    const rates = (rows) => rows.map(([n, fps], i) => video('', 'cam' + (i + 1), n, n / fps));
    const lost = findViewsOutOfStep(rates([[180057, 150.1064], [179542, 149.6679], [179657, 149.7626], [180058, 150.1066]]), null);
    same(lost.map(i => i.name + ' ' + i.kind), ['cam2 fewer', 'cam3 fewer'], 'the two cameras');
    check(Math.abs(lost[0].frames - 526) <= 1 && Math.abs(lost[1].frames - 412) <= 1,
        `within a frame of what their frame index gives, 526 and 412 (${lost.map(i => i.frames.toFixed(1))}: the clocks differ by up to 5 millionths)`);
    same(outOfStepNote(lost.slice(0, 1)), 'views out of step: cam2 has about 526 frames fewer than the others for the same time', 'in words');
    same(await noteFor([], rates([[135037, 150.1057], [135311, 150.1055], [135307, 150.1057], [135311, 150.1053], [135037, 150.106]])), '',
        '274 frames apart, none lost: the cameras stopped apart');
    same(await noteFor([], rates([[540452, 150.1046], [540450, 150.1044], [540451, 150.1046], [540299, 150.1042], [540451, 150.1049]])), '',
        'an hour, clocks 5 millionths apart (the widest seen)');
    // The 40 fps rig: its videos all say 40, so only the counts tell.
    const at40 = (n) => n / 40;
    same(await noteFor([], [14432, 9786, 14432, 14432].map((n, i) => video('', 'Camera' + i, n, at40(n)))),
        'views may be out of step: Camera1 has 9,786 frames, the others about 14,432 (another frame rate, or it stopped early)', 'a camera a third short');
    same(await noteFor([], [video('', 'A', 3000, 100), video('', 'B', 2500, 100), video('', 'C', 3000, 100)]),
        'views out of step: B ran at 25 fps, the others at 30 fps', 'videos at two frame rates');
}

console.log('\n5. What is not said');
{
    same(await noteFor([], [9241, 9125, 9241].map((n, i) => video('', 'c' + i, n, n / 150))), '', '1.3 % apart (the widest harmless difference)');
    same(await noteFor([], [video('', 'A', 20, 1), video('', 'B', 7, 0.35)]), '', 'short clips');
    same(await noteFor([], [video('', 'A', 600, 20), video('', 'B', 599, 20)]), '', 'one frame more in the same length: how a file rounds, not a loss');
    same(await noteFor([], [video('', 'A', 5000, 100)]), '', 'one view');
    check(findViewsOutOfStep([], null) === null, 'no view');
    same(await noteFor([], [video('', 'A', 5000), video('', 'B', 5003)]), '', 'lengths unknown');
    same(outOfStepNote([1, 2, 3, 4, 5].map(i => ({ name: 'C' + i, kind: 'lost', frames: 1, after: 9 }))),
        'views out of step: C1 lost 1 frame after frame 10; C2 lost 1 frame after frame 10; C3 lost 1 frame after frame 10; and 2 more views', 'at most three by name');
}

console.log('\n6. Finding the files; the status; the command line');
{
    const s = { name: 'day 2', outOfStep: [{ name: 'A', kind: 'late', frames: 1 }] };
    same([withOutOfStep('Loaded', 'success', s), withOutOfStep('Loaded 2', 'error', s, true), withOutOfStep('Loaded', 'success', { outOfStep: null }), withOutOfStep('x', 'info', null)],
        [{ message: 'Loaded — views out of step: A starts 1 frame after the others', kind: 'warning' },
            { message: 'Loaded 2 — day 2: views out of step: A starts 1 frame after the others', kind: 'error' },
            { message: 'Loaded', kind: 'success' }, { message: 'x', kind: 'info' }], 'a load\'s status');
    const all = picked('lost').concat(picked('in-step').map(f => ({ ...f, webkitRelativePath: 'lost/old/' + f.webkitRelativePath })));
    const found = findFrameTimingFiles(all);
    check(found.alignment.webkitRelativePath === 'lost/alignment.json' && found.cameras.length === 3, 'the shallowest alignment.json, and its own cameras');
    check(frameTimingFilesAmong(picked('lost')).length === 7 && frameTimingFilesAmong([{ name: 'x.mp4' }]).length === 0, 'as a flat list');
    const slps = ['Camera0', 'Camera1', 'Camera2'].map(c => path.join(FIX, 'lost', c, 'predictions.slp'));
    same(await outOfStepBesideSlps(slps), 'views out of step: Camera1 lost 3 frames, the first after frame 59', 'cli/track.mjs: from the folder above the .slp files');
    same(await outOfStepBesideSlps(slps.concat(path.join(FIX, 'in-step', 'Camera0', 'p.slp'))), '', 'files of two recordings: nothing');
    same(await outOfStepBesideSlps([path.join(__dirname, 'a', 'x.slp')]), '', 'no alignment.json: nothing');
}

console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'PASS' : 'FAIL');
process.exit(failed === 0 ? 0 : 1);
