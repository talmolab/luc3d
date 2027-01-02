// ui/frame-copy.js — whether a video export copies each frame to memory before encoding it (no page work at import, so Node tests load it).
//
// In Chrome's Vulkan mode the encoder's own readback of a GPU canvas is broken: it takes 70-150 ms a 1080p
// frame, and the video comes out solid green or the export stops (Chrome 158, Linux on Wayland: NVIDIA RTX
// 4000 Ada; an AMD Radeon 8060S with Vulkan turned on hung after 3 frames). An ordinary `VideoFrame.copyTo` of the
// same canvas takes 3.4 ms, so there `ui/video-encode.js` copies the frame first and encodes the copy.
// Only there: elsewhere the copy costs speed for nothing (the same overlay export without Vulkan: 94 fps
// with it, 127 without). A page that can't name its renderer copies too: the copy is right everywhere, and
// guessing wrong the other way gives a broken video with no error.
//
// Override for testing or comparison: window.LUCID_VIDEO_FRAME_COPY = 'on' | 'off'.

import { graphicsRenderer } from '../loading/video-codec-diagnosis.js?v=21d92b3f1b20';

/** True when this WebGL renderer string means Chrome draws with Vulkan on a GPU, or is unknown (''). */
export function rendererNeedsFrameCopy(renderer) {
    const r = typeof renderer === 'string' ? renderer : '';
    if (!r) return true;
    // SwiftShader (software) also says Vulkan, but there is no GPU to read back from.
    return /Vulkan/i.test(r) && !/SwiftShader/i.test(r);
}

/** The answer for this page (its WebGL renderer, or window.LUCID_VIDEO_FRAME_COPY). */
export function frameCopyWanted() {
    const override = typeof window !== 'undefined' ? window.LUCID_VIDEO_FRAME_COPY : null;
    if (override === 'on') return true;
    if (override === 'off') return false;
    return rendererNeedsFrameCopy(graphicsRenderer());
}
