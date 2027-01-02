// ui/frame-copy.js — whether a video export copies each frame to memory before encoding it (import-free, so Node tests load it).
//
// In Chrome's Vulkan mode the encoder's own readback of a GPU canvas is broken: it takes 70-150 ms a 1080p
// frame, and the video comes out solid green or the export stops (Chrome 158, Linux on Wayland: NVIDIA RTX
// 4000 Ada; an AMD machine with the same flags hung after 3 frames). An ordinary `VideoFrame.copyTo` of the
// same canvas takes 3.4 ms, so there `ui/video-encode.js` copies the frame first and encodes the copy.
// Only there: elsewhere the copy costs speed for nothing (real overlay export without Vulkan: 95 fps with
// it, 129 without).
//
// Override for testing or comparison: window.LUCID_VIDEO_FRAME_COPY = 'on' | 'off'.

/** True when this WebGL renderer string means Chrome draws with Vulkan on a GPU. */
export function rendererNeedsFrameCopy(renderer) {
    const r = typeof renderer === 'string' ? renderer : '';
    // SwiftShader (software) also says Vulkan, but there is no GPU to read back from.
    return /Vulkan/i.test(r) && !/SwiftShader/i.test(r);
}

let cachedRenderer = null;

function webglRenderer() {
    if (cachedRenderer !== null) return cachedRenderer;
    cachedRenderer = '';
    try {
        const gl = document.createElement('canvas').getContext('webgl');
        if (gl) {
            const ext = gl.getExtension('WEBGL_debug_renderer_info');
            cachedRenderer = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '');
            const lose = gl.getExtension('WEBGL_lose_context');
            if (lose) lose.loseContext();
        }
    } catch (e) { /* unknown: keep the browser's own path */ }
    return cachedRenderer;
}

/** The answer for this page (its WebGL renderer, or window.LUCID_VIDEO_FRAME_COPY). */
export function frameCopyWanted() {
    const override = typeof window !== 'undefined' ? window.LUCID_VIDEO_FRAME_COPY : null;
    if (override === 'on') return true;
    if (override === 'off') return false;
    return rendererNeedsFrameCopy(webglRenderer());
}
