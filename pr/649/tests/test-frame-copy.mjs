// tests/test-frame-copy.mjs — which renderers get a video export's frame copy (ui/frame-copy.js).
import { rendererNeedsFrameCopy, frameCopyWanted } from '../ui/frame-copy.js';

let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

const cases = [
    ['ANGLE (NVIDIA, Vulkan 1.4.312 (NVIDIA NVIDIA RTX 4000 Ada Generation (0x000027B2)), NVIDIA)', true],
    ['ANGLE (AMD, Vulkan 1.4.305 (AMD Radeon Graphics (RADV GFX1151) (0x00001586)), radv)', true],
    ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', false],
    ['ANGLE (NVIDIA Corporation, NVIDIA RTX 4000 Ada/PCIe/SSE2, OpenGL ES 3.2)', false],
    ['ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Max, Unspecified Version)', false],
    ['ANGLE (NVIDIA, NVIDIA RTX 4000 Ada (0x000027B2) Direct3D11 vs_5_0 ps_5_0, D3D11)', false],
    // Unknown (Chrome refused a WebGL context, e.g. after its graphics process failed): the copy is right
    // everywhere, a wrong guess the other way is a broken video with no error.
    ['', true],
    [undefined, true],
];
for (const [renderer, want] of cases) {
    check(rendererNeedsFrameCopy(renderer) === want, `${want ? 'copies' : 'no copy'}: ${renderer}`);
}

globalThis.window = { LUCID_VIDEO_FRAME_COPY: 'on' };
check(frameCopyWanted() === true, "LUCID_VIDEO_FRAME_COPY = 'on' forces the copy");
window.LUCID_VIDEO_FRAME_COPY = 'off';
check(frameCopyWanted() === false, "LUCID_VIDEO_FRAME_COPY = 'off' forces no copy");
delete globalThis.window;

// The page's own renderer, when Chrome gives no WebGL context.
globalThis.document = { createElement: () => ({ getContext: () => null }) };
check(frameCopyWanted() === true, 'no WebGL context: copies');
delete globalThis.document;

console.log(fails ? `\nFAIL (${fails})` : '\nPASS');
process.exit(fails ? 1 : 0);
