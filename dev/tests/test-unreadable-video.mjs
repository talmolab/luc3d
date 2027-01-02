/**
 * test-unreadable-video.mjs — what reads a video for a check (ui/image-embedder.js:
 * `streamingReader`, the image ID-switch check's `getEmbeddings`; ui/tail-mark-reader.js)
 * tells a picture that doesn't decode, which is skipped, from a file that can't be read
 * any more, which ends the check. Skipping the second as well gave "nothing flagged" for a
 * video read only part of the way.
 *
 * Stand-in decoders here; real files moved away, a really damaged video and the app's own
 * status lines are in tests/e2e/checks-video-gone.mjs.
 *
 * The stand-in stream fails the way mediabunny's does: it decodes ahead, so the error comes
 * before samples already decoded are handed over, and every later `next()` throws it again.
 */
import { createImageEmbedder, streamingReader } from '../ui/image-embedder.js';
import { createTailMarkReader } from '../ui/tail-mark-reader.js';
import { createReadWatch } from '../loading/cold-read-guard.js';
import { state } from '../ui/app-state.js';

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) passed++; else { failed++; console.error('  ✗ ' + m); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m + ': ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b));
const outcome = (p) => p.then((v) => ({ v }), (e) => ({ error: e.message }));

// An error of a read that failed for good, as the guard marks it (isWatchedReadFailure).
const readFailure = () => {
    const w = createReadWatch({ name: 'v.mp4', size: 1 }, { recheckMs: 1e6 }); w.arm();
    const e = new Error('NotReadableError'); w.noteFailed(0, 1, e); w.stop();
    return e;
};

/**
 * A decoder whose stream gives pictures `{ frame }`. `bad(f)`: an Error when frame f can't be had.
 * `open`: pictures handed out and not closed yet.
 */
const AHEAD = 3;
const streamed = (bad = () => null) => {
    const d = { opens: 0, open: 0, fileUnreadable: false, getFrame: async () => null };
    d._mbBackend = { _frameTimes: Array.from({ length: 1000 }, (v, i) => i), sink: { samplesAtTimestamps: (ts) => {
        d.opens++;
        let i = 0, error = null, done = false;
        return { [Symbol.asyncIterator]() { return this; },
            async next() {
                if (done) return { value: undefined, done: true };
                for (let k = i; k < Math.min(ts.length, i + AHEAD) && !error; k++) error = bad(ts[k]);
                if (error) throw error;
                if (i >= ts.length) return { value: undefined, done: true };
                const frame = ts[i++];
                d.open++;
                return { done: false, value: { toVideoFrame: () => { d.open++; return { frame, width: 64, height: 48, close: () => { d.open--; } }; }, close: () => { d.open--; } } };
            },
            async return() { done = true; return { value: undefined, done: true }; } };
    } } };
    return d;
};
const readAll = async (reader, frames) => {
    const got = [], errors = [];
    for (const f of frames) {
        try { const p = await reader.get(f); got.push(p ? p.frame : null); if (p) p.close(); }
        catch (e) { got.push('x'); errors.push(e.message); }
    }
    return { got, errors };
};
const frames = Array.from({ length: 12 }, (v, i) => i * 10);

// ---- 1. streamingReader: frames that don't decode
{
    const d = streamed((f) => f === 50 ? new Error('Decoding error') : null);
    const r = streamingReader(d, frames);
    const { got } = await readAll(r, frames);
    eq(got, [0, 10, 20, 30, 40, 'x', 60, 70, 80, 90, 100, 110], 'one frame that doesn\'t decode costs that frame, not the rest of the video');
    eq(d.open, 0, 'every picture is closed');
    r.close();
    const opens = d.opens;
    eq(await r.get(110), null, 'a closed reader gives nothing');
    eq(d.opens, opens, 'and opens nothing');
}
{
    const d = streamed((f) => f >= 50 && f <= 90 ? new Error('Decoding error') : null);
    const { got } = await readAll(streamingReader(d, frames), frames);
    eq(got, [0, 10, 20, 30, 40, 'x', 'x', 'x', 'x', 'x', 100, 110], 'a damaged stretch costs that stretch');
    // 1 to start with, 2 for each of the 2 frames before it that the stream loses with it and for its first, 1 for each of its
    // other 4 and for the first good one, 1 to go on
    eq(d.opens, 1 + 5 + 4 + 1 + 1, 'and each of its frames is tried on its own once: streams opened');
}
{
    const d = streamed((f) => f === 50 ? new Error('Decoding error') : null);
    const some = [0, 40, 70, 110];
    eq((await readAll(streamingReader(d, frames), some)).got, some, 'frames nobody asks for are stepped past, over the damaged one too');
    eq(d.open, 0, 'and closed');
}
{
    const d = streamed();
    eq((await readAll(streamingReader(d, frames), frames)).got, frames, 'a healthy video: every frame');
    eq(d.opens, 1, 'from one stream');
}
// ---- 2. streamingReader: a read that failed
{
    const err = readFailure();
    let gone = true;
    const d = streamed((f) => gone && f >= 50 ? err : null);
    const r = streamingReader(d, frames);
    const first = await readAll(r, frames.slice(0, 6));
    gone = false;      // back by now
    const rest = await readAll(r, frames.slice(6));
    ok(first.got[5] === 'x' && rest.got.every((g) => g === 'x') && rest.errors.every((m) => m === 'NotReadableError'),
        'after a failed read every later frame fails with it, also once the file is back: ' + JSON.stringify([first, rest]));
    eq(d.opens, 1, 'and nothing is tried again');
}

// ---- 3. the image check's getEmbeddings
const NODES = ['Nose', 'Ear_R', 'Ear_L', 'Neck', 'Trunk', 'TTI', 'Tail_0', 'Tail_1'];
const PTS = [[40, 20], [34, 16], [34, 24], [28, 20], [18, 21], [10, 20], [6, 20], [2, 20]];
const inst = { getPoint: (i) => PTS[i] };
const CAMS = ['cA', 'cB'];
const group = { identityId: 1, instances: new Map(CAMS.map((c) => [c, inst])) };
const session = { skeleton: { nodes: NODES }, instanceGroups: new Map(frames.map((f) => [f, [group]])), identities: [{ id: 1, name: 'id_0' }] };
globalThis.OffscreenCanvas = globalThis.OffscreenCanvas || class {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() { return { drawImage() {}, getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }) }; }
};
const views = (...ds) => ds.map((decoder, i) => ({ name: CAMS[i], cameraName: CAMS[i], decoder }));
const embedAt = async (frame, ds, stream) => {
    state.views = views(...ds);
    let crops = 0;
    const e = await createImageEmbedder(session, { cache: false, model: async (data, n) => { crops += n; return Array.from({ length: n }, () => new Float32Array(4)); } });
    if (stream) await e.prepareFrames(frames, frames.map(() => [{ k: 0, group }]), frames);
    const r = await outcome(e.getEmbeddings(frame, [{ k: 0, group }]));
    e.releaseFrames(); state.views = [];
    return Object.assign(r, { crops });
};
const plain = (unreadable, getFrame) => ({ fileUnreadable: unreadable, getFrame: getFrame || (async () => null) });
const GONE = (cam, n) => cam + ' video can\'t be read from about frame ' + n + ' on (its file was moved or changed, or its drive isn\'t answering)';
eq(await embedAt(50, [plain(false), plain(false, async () => { throw new Error('Decoding error'); })]), { v: [[]], crops: 0 },
    'image check: a frame that doesn\'t decode in any camera gives no crops');
eq(await embedAt(50, [plain(true)]), { error: GONE('the', 51), crops: 0 }, 'image check: the file can\'t be read: it rejects, saying from where');
eq(await embedAt(50, [plain(false, async () => { throw readFailure(); })]), { error: GONE('the', 51), crops: 0 },
    'image check: a read that failed counts though the file is back');
{
    const err = readFailure(), healthy = streamed(), gone = streamed(() => err);
    eq(await embedAt(0, [healthy, gone], true), { error: GONE('cB\'s', 1), crops: 0 }, 'image check: one camera of two: it names the camera');
    eq(healthy.open, 0, 'and the other camera\'s picture is closed');
}

// ---- 4. the tail-mark reader, both ways it reads
const tail = async (ds, how) => {
    state.views = views(...ds);
    const r = createTailMarkReader(session, 30);
    if (how === 'next') await r.open(frames);
    const res = await outcome(r[how](50));
    r.close(); state.views = [];
    return res.error ? res : { read: res.v.scores.size };
};
for (const how of ['next', 'at']) {
    eq(await tail([plain(false), plain(false, async () => { throw new Error('Decoding error'); })], how), { read: 0 }, `tail marks, ${how}: frames that don't decode are skipped`);
    eq(await tail([plain(false), plain(true)], how), { error: GONE('cB\'s', 51) }, `tail marks, ${how}: a file that can't be read ends the pass`);
}
{
    const err = readFailure(), healthy = streamed();
    eq(await tail([healthy, streamed(() => err)], 'next'), { error: GONE('cB\'s', 51) }, 'tail marks, streamed: the same');
    eq(healthy.open, 0, 'and the other camera\'s picture is closed');
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
