// ui/encoder-acceleration.js — which H.264 encoder the video exports ask for (import-free, so Node tests load it).
//
// On Windows, Chrome's HARDWARE H.264 VideoEncoder loses GPU memory on every frame it encodes from a canvas
// that holds decoded video: about 3 MB per 1080p frame, charged to the GPU process and never given back,
// not when the encoder closes, not on GC, not when the tab closes — only when the browser quits. One
// 600-frame overlay export of an 8-camera project left ~1.9 GB behind (two left ~3.95 GB) on an NVIDIA
// RTX 4000 Ada (Chrome 158, driver 597.16); an Intel Arc Pro B50 also held ~3.7 GB after one export.
// The same export with the SOFTWARE encoder leaves nothing, and took 6.3 s instead of 6.0 s.
// So on Windows the exports ask for the software encoder; elsewhere (no such leak measured) they keep the
// browser's choice. `resolveH264Config` (ui/video-encode.js) falls back to the browser's choice when the
// software encoder cannot encode the size.
//
// Override for testing or comparison: window.LUCID_VIDEO_ENCODER = 'software' | 'hardware' | 'auto'.

/** WebCodecs `hardwareAcceleration` value for this platform, or null for the browser's own choice. */
export function encoderAccelerationFor({ userAgent = '', platform = '', override = null } = {}) {
    const o = typeof override === 'string' ? override.toLowerCase() : null;
    if (o === 'software') return 'prefer-software';
    if (o === 'hardware') return 'prefer-hardware';
    if (o === 'auto') return null;
    return isWindows(userAgent, platform) ? 'prefer-software' : null;
}

function isWindows(userAgent, platform) {
    if (typeof platform === 'string' && platform) return /^win/i.test(platform);
    return /Windows/.test(userAgent || '');
}

/** The value for this page (navigator + window.LUCID_VIDEO_ENCODER). */
export function encoderAcceleration() {
    const nav = typeof navigator !== 'undefined' ? navigator : {};
    const override = typeof window !== 'undefined' ? window.LUCID_VIDEO_ENCODER : null;
    const platform = (nav.userAgentData && nav.userAgentData.platform) || nav.platform || '';
    return encoderAccelerationFor({ userAgent: nav.userAgent || '', platform, override });
}
