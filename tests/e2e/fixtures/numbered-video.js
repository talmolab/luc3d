/**
 * numbered-video.js — test videos whose every picture shows its own frame number,
 * and how to read the number back from what a browser shows. For the e2e tests of
 * which picture comes up under a frame number: tests/e2e/h264-open-gop-seeks.mjs,
 * playback-video-gives-up.mjs, playback-first-frame-time.mjs.
 *
 * Imported by Node (to make the videos, with ffmpeg) and, over the test's server,
 * from inside the page (to read them).
 *
 * Frame i, before scaling, is W x H, gray: 16 px blocks 0–11 are the bits of i
 * (white = 1), 12–23 their complement, so a mixed-up picture is no number at all.
 */
export const W = 96, H = 64;
const BLOCK = 16, BITS = 12, COLS = W / BLOCK;

export function numberedFrame(i) {
    const img = new Uint8Array(W * H);
    for (let b = 0; b < 2 * BITS; b++) {
        const on = b < BITS ? (i >> b) & 1 : 1 - ((i >> (b - BITS)) & 1);
        if (!on) continue;
        const x = (b % COLS) * BLOCK, y = Math.floor(b / COLS) * BLOCK;
        for (let r = y; r < y + BLOCK; r++) img.fill(255, r * W + x, r * W + x + BLOCK);
    }
    return img;
}

/** In the page: `read(image)` -> {n: the frame number it shows, -1 for none, 'blank' for no picture; gray: W x H}. */
export function numberReader() {
    const ctx = new OffscreenCanvas(W, H).getContext('2d', { willReadFrequently: true });
    return function read(image) {
        ctx.clearRect(0, 0, W, H);
        ctx.drawImage(image, 0, 0, W, H);
        const px = ctx.getImageData(0, 0, W, H).data;
        if (!px[3]) return { n: 'blank', gray: null };
        const gray = new Uint8Array(W * H);
        for (let i = 0; i < gray.length; i++) gray[i] = px[4 * i + 1];
        const bit = (b) => gray[(Math.floor(b / COLS) * BLOCK + BLOCK / 2) * W + (b % COLS) * BLOCK + BLOCK / 2] > 128 ? 1 : 0;
        let n = 0;
        for (let b = 0; b < BITS; b++) { if (bit(b) === bit(b + BITS)) return { n: -1, gray }; n |= bit(b) << b; }
        return { n, gray };
    };
}

/** ffmpeg's arguments for a keyframe every `gop` frames, in closed or open groups of pictures. */
export const x264 = (open, gop) => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '10',
    '-x264-params', `open-gop=${open}:bframes=3:b-pyramid=normal:b-adapt=0:keyint=${gop}:min-keyint=${gop}:scenecut=0`];
export const x265 = (open, gop) => ['-c:v', 'libx265', '-preset', 'fast', '-crf', '10', '-tag:v', 'hvc1',
    '-x265-params', `open-gop=${open}:bframes=4:b-adapt=0:keyint=${gop}:min-keyint=${gop}:scenecut=0:log-level=error`];

/** Node: write `frames` numbered frames at 30 fps, `scale` times W x H, to `out` (`muxer`: more arguments for the file). Null when ffmpeg can't. */
export async function makeNumberedVideo(out, { frames, scale, encoder, muxer = [] }) {
    const { spawnSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const raw = Buffer.concat(Array.from({ length: frames }, (_, i) => Buffer.from(numberedFrame(i))));
    const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${W}x${H}`, '-r', '30', '-i', 'pipe:0',
        '-vf', `scale=${W * scale}:${H * scale}:flags=neighbor`, ...encoder, '-pix_fmt', 'yuv420p', ...muxer, out], { input: raw });
    return r.status === 0 && fs.existsSync(out) ? out : null;
}
