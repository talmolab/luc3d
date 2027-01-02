// ui/video-encode.js — the app's ONE video-encoding seam.
//
// WHY THIS EXISTS (and why it is not sleap-io.js): sleap-io.js has no browser
// video encoder. Its only encoder, `renderVideo()`, spawns a native `ffmpeg`
// binary and is exported solely from the Node entry — never from
// `src/index.browser.ts` — and its own docs say so outright ("there is no
// encoder in the JS port", docs/cropping.md). Confirmed against the source at
// every ref, not just the vendored pin. So encoding is the one piece of the
// export pipeline LUCID has to own.
//
// It owns it as thinly as possible, on top of **mediabunny** — the library
// sleap-io.js itself depends on for decode and which LUCID already vendors in
// full (`lib/mediabunny/mediabunny.min.mjs`, importmap `mediabunny`). That
// replaces the hand-rolled WebCodecs `VideoEncoder` + mp4-muxer pairing that
// used to be duplicated in ui/overlay-export-modal.js and ui/export-modals.js.
//
// What mediabunny does that the hand-rolled path did not:
//   * **Streams to disk.** The old path buffered the entire .mp4 in an
//     `ArrayBufferTarget` until `finalize()`. At medium/1080p30 that is roughly
//     0.93 MB/s of output, so a 10k-frame clip held ~310 MB in RAM — inside
//     V8's pointer-compressed cage, which a Chrome renderer hard-caps near 4 GB
//     (see CLAUDE.md on luc3d #185/#190/#191/#193). Given a `fileHandle` this
//     writes through a `StreamTarget` at a bounded footprint instead.
//   * **moov-at-front while streaming.** Because callers know the frame count up
//     front, `fastStart: 'reserve'` reserves the sample-table space, streams
//     `mdat`, then seeks back and writes `moov` ahead of it — a seekable file
//     without ever holding it in memory. NOTE mediabunny defaults `fastStart` to
//     `'in-memory'` for a BufferTarget but to `false` (moov last) for a
//     StreamTarget, so it is always passed explicitly here.
//   * **Real backpressure.** `source.add()` returns a promise that settles when
//     the encoder has room, replacing a `while (encodeQueueSize > 12) await
//     setTimeout(0)` spin. It also *rejects* on encoder failure, so a dead
//     encoder surfaces as a rejected await instead of an unbounded spin against
//     a queue that will never drain (the old `error:` callback only logged).
//
// Deliberately NOT changed: H.264 only, the callers' own bitrate maths, and a
// keyframe every 60 frames. Codec fallback (VP9/AV1) is a separate decision —
// this module just makes it a one-line change when someone wants it.
//
// Vulkan: where Chrome draws with Vulkan, each frame is copied to memory first and the copy is encoded
// (`VideoSampleSource` instead of `CanvasSource`), because the encoder's own readback of a GPU canvas is
// broken there (see ui/frame-copy.js).
//
// Which encoder: on Windows the exports ask for the SOFTWARE H.264 encoder,
// because Chrome's hardware encoder there loses ~3 MB of GPU memory per frame
// encoded from a canvas holding decoded video, until the browser quits (see
// ui/encoder-acceleration.js). Elsewhere the browser chooses, as before.

import {
    Output,
    Mp4OutputFormat,
    CanvasSource,
    VideoSampleSource,
    VideoSample,
    BufferTarget,
    StreamTarget,
    canEncodeVideo,
} from 'mediabunny';
import { encoderAcceleration } from './encoder-acceleration.js?v=21d92b3f1b20';
import { frameCopyWanted } from './frame-copy.js?v=21d92b3f1b20';

export const MP4_MIME = 'video/mp4';

/** Historical LUCID keyframe cadence, in frames. */
export const KEYFRAME_INTERVAL_FRAMES = 60;

/** True when the platform has WebCodecs video encoding at all. */
export function videoEncodingAvailable() {
    return typeof VideoEncoder !== 'undefined';
}

/**
 * Resolve the H.264 encoder config for W x H, honouring the caller's preferred
 * full codec string (LUCID picks an explicit level via `h264CodecFor()` /
 * `V3D_RES`) but degrading to mediabunny's own level pick when this machine
 * cannot encode that exact string.
 *
 * It first asks for `acceleration` (default: `encoderAcceleration()`, the
 * software encoder on Windows), and if nothing encodes that way, for the
 * browser's own choice, so an export never fails because of the preference.
 *
 * `canEncodeVideo` *validates* `fullCodecString` against the codec and throws a
 * TypeError on a mismatch, so a malformed preference is caught here rather than
 * at `start()` time, mid-export.
 *
 * @param {string|null} [acceleration]  WebCodecs `hardwareAcceleration` to ask
 *   for first; null = the browser's choice; omitted = `encoderAcceleration()`.
 * @returns {Promise<{codec:string, fullCodecString?:string,
 *   hardwareAcceleration?:string}|null>} null when this browser cannot encode
 *   H.264 at this size at all.
 */
export async function resolveH264Config(width, height, bitrate, preferredCodecString, acceleration) {
    if (!videoEncodingAvailable()) return null;
    var accel = acceleration === undefined ? encoderAcceleration() : acceleration;
    var tries = accel ? [accel, null] : [null];
    for (var t = 0; t < tries.length; t++) {
        var cfg = await probeH264(width, height, bitrate, preferredCodecString, tries[t]);
        if (cfg) return cfg;
    }
    return null;
}

async function probeH264(width, height, bitrate, preferredCodecString, accel) {
    var extra = accel ? { hardwareAcceleration: accel } : {};
    if (preferredCodecString) {
        try {
            var okExact = await canEncodeVideo('avc', Object.assign({
                width: width, height: height, bitrate: bitrate,
                fullCodecString: preferredCodecString,
            }, extra));
            if (okExact) return Object.assign({ codec: 'avc', fullCodecString: preferredCodecString }, extra);
        } catch (e) {
            // Malformed/mismatched preference — fall back to the plain codec
            // (said once, on the browser's-choice pass).
            if (!accel) console.warn('[video-encode] ignoring codec string ' + preferredCodecString + ':', e.message);
        }
    }

    try {
        if (await canEncodeVideo('avc', Object.assign({ width: width, height: height, bitrate: bitrate }, extra))) {
            return Object.assign({ codec: 'avc' }, extra);
        }
    } catch (e) { /* treated as unsupported below */ }

    return null;
}

/**
 * Create an .mp4 writer that encodes successive states of ONE canvas.
 *
 * The canvas is sampled at each `addFrame()` call (mediabunny's CanvasSource,
 * or the frame copy, reads it then), so callers draw into it and then call `addFrame`, exactly as
 * they previously did with `new VideoFrame(canvas, …)`.
 *
 * Destination:
 *   * `fileHandle` given → streamed straight to that file, bounded memory. With
 *     `frameCount` also given the file gets a front-loaded `moov`.
 *   * otherwise → buffered in memory; `finish()` hands back a Blob to download.
 *
 * @param {Object} opts
 * @param {HTMLCanvasElement} opts.canvas   frame source; its size must equal width/height
 * @param {number} opts.width               encoder width (even; see `evenDim()`)
 * @param {number} opts.height              encoder height (even)
 * @param {number} opts.fps                 output frame rate
 * @param {number} opts.bitrate             target bits/sec
 * @param {number} [opts.frameCount]        exact number of frames to be added
 * @param {string} [opts.fullCodecString]   preferred H.264 level, e.g. 'avc1.420028'
 * @param {number} [opts.keyFrameEveryFrames=60]
 * @param {FileSystemFileHandle} [opts.fileHandle]
 * @returns {Promise<{addFrame:Function, finish:Function, cancel:Function,
 *                    streaming:boolean, copiesFrames:boolean, codec:string,
 *                    fastStart:(string|false),
 *                    hardwareAcceleration:(string|null)}>}
 */
export async function createMp4Writer(opts) {
    var canvas = opts.canvas;
    var width = opts.width, height = opts.height;
    var fps = opts.fps, bitrate = opts.bitrate;

    if (!canvas) throw new Error('createMp4Writer requires a canvas');
    // A silent size mismatch would make mediabunny rescale every frame rather
    // than fail, so it is worth being loud: the caller's bitrate/codec were
    // chosen for width x height, and the file would claim those dimensions.
    if (canvas.width !== width || canvas.height !== height) {
        throw new Error('createMp4Writer: canvas is ' + canvas.width + '×' + canvas.height +
            ' but the encoder was configured for ' + width + '×' + height);
    }
    if (!(fps > 0)) throw new Error('createMp4Writer: fps must be positive');
    if (!(bitrate > 0)) throw new Error('createMp4Writer: bitrate must be positive');

    var keyEvery = opts.keyFrameEveryFrames > 0
        ? Math.floor(opts.keyFrameEveryFrames) : KEYFRAME_INTERVAL_FRAMES;
    var frameCount = (typeof opts.frameCount === 'number' && opts.frameCount > 0)
        ? Math.floor(opts.frameCount) : null;

    var cfg = await resolveH264Config(width, height, bitrate, opts.fullCodecString);
    if (!cfg) {
        throw new Error('This browser cannot encode H.264 video at ' + width + '×' + height +
            '. Video export needs WebCodecs (Chrome, Edge or a recent Safari).');
    }

    // --- destination ------------------------------------------------------
    var streaming = !!opts.fileHandle;
    var target, fastStart;
    if (streaming) {
        var writable = await opts.fileHandle.createWritable();
        target = new StreamTarget(writable);
        // 'reserve' needs an exact upper bound on packets; without one, fall
        // back to a trailing moov (still a valid, still-streamed .mp4).
        fastStart = frameCount ? 'reserve' : false;
    } else {
        target = new BufferTarget();
        fastStart = 'in-memory';
    }

    var output = new Output({
        format: new Mp4OutputFormat({ fastStart: fastStart }),
        target: target,
    });

    var sourceConfig = {
        codec: cfg.codec,
        bitrate: bitrate,
        // mediabunny expresses this in SECONDS. keyEvery/fps reproduces the
        // historical "keyframe every `keyEvery` frames" exactly: with
        // timestamps of outIdx/fps, floor(ts / (keyEvery/fps)) ticks over at
        // precisely outIdx = keyEvery, 2*keyEvery, … The per-frame `keyFrame`
        // flag in addFrame() is OR'd with this, so the two agree rather than
        // compounding into extra keyframes.
        keyFrameInterval: keyEvery / fps,
    };
    if (cfg.fullCodecString) sourceConfig.fullCodecString = cfg.fullCodecString;
    if (cfg.hardwareAcceleration) sourceConfig.hardwareAcceleration = cfg.hardwareAcceleration;

    var copiesFrames = frameCopyWanted();
    var source = copiesFrames
        ? new VideoSampleSource(sourceConfig)
        : new CanvasSource(canvas, sourceConfig);
    var pixels = null;   // reused: a VideoFrame made from a buffer takes its own copy

    /** The canvas as it is now, as a sample whose pixels are in memory. */
    async function copyCanvas(timestamp, duration) {
        var gpu = new VideoFrame(canvas, { timestamp: 0 });
        var format, colorSpace, layout;
        try {
            // Keep the canvas's own RGB layout (no conversion); ask for RGBA otherwise.
            var native = /^(RGB|BGR)[AX]$/.test(gpu.format);
            format = native ? gpu.format : 'RGBA';
            colorSpace = gpu.colorSpace.toJSON();
            var options = native ? {} : { format: format };
            var size = gpu.allocationSize(options);
            if (!pixels || pixels.length !== size) pixels = new Uint8Array(size);
            layout = await gpu.copyTo(pixels, options);
        } finally {
            gpu.close();
        }
        var frame = new VideoFrame(pixels, {
            format: format, codedWidth: width, codedHeight: height, layout: layout,
            colorSpace: colorSpace, timestamp: Math.round(timestamp * 1e6),
            duration: Math.round(duration * 1e6),
        });
        return new VideoSample(frame, { timestamp: timestamp, duration: duration });
    }

    var trackMeta = { frameRate: fps };
    if (fastStart === 'reserve') trackMeta.maximumPacketCount = frameCount;
    output.addVideoTrack(source, trackMeta);

    await output.start();

    var added = 0;
    var done = false;

    /**
     * Encode the canvas's CURRENT contents as output frame `outIdx`.
     * Awaiting this is what applies encoder backpressure.
     */
    async function addFrame(outIdx) {
        if (done) throw new Error('addFrame after finish/cancel');
        if (frameCount != null && added >= frameCount) {
            // Would blow mediabunny's reserved sample table; say why.
            throw new Error('addFrame: more frames added than the declared frameCount (' +
                frameCount + ')');
        }
        var keyFrame = (outIdx % keyEvery) === 0;
        if (copiesFrames) {
            var sample = await copyCanvas(outIdx / fps, 1 / fps);
            try { await source.add(sample, { keyFrame: keyFrame }); } finally { sample.close(); }
        } else {
            await source.add(outIdx / fps, 1 / fps, { keyFrame: keyFrame });
        }
        added++;
    }

    /**
     * Flush, mux and close. Returns the finished bytes for the buffered path;
     * for the streamed path the file is already on disk (mediabunny closes the
     * writable itself) and `blob` is null.
     */
    async function finish() {
        if (done) throw new Error('finish after finish/cancel');
        done = true;
        await output.finalize();
        if (streaming) return { streamed: true, blob: null, frames: added };
        var buf = target.buffer;
        return {
            streamed: false,
            blob: new Blob([buf], { type: MP4_MIME }),
            frames: added,
        };
    }

    /**
     * Abandon the export. NOTE mediabunny closes the underlying writable here
     * too, which for a FileSystemWritableFileStream COMMITS whatever was
     * written — so a cancelled streamed export leaves a partial, unplayable
     * .mp4 on disk. Callers should say so.
     */
    async function cancel() {
        if (done) return;
        done = true;
        try { await output.cancel(); } catch (e) { /* already torn down */ }
    }

    return {
        addFrame: addFrame,
        finish: finish,
        cancel: cancel,
        streaming: streaming,
        /** Whether each frame is copied to memory before encoding (ui/frame-copy.js). */
        copiesFrames: copiesFrames,
        codec: cfg.fullCodecString || cfg.codec,
        fastStart: fastStart,
        /** The `hardwareAcceleration` asked for, or null for the browser's choice. */
        hardwareAcceleration: cfg.hardwareAcceleration || null,
        get framesAdded() { return added; },
    };
}
