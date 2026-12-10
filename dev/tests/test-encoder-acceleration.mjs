/**
 * test-encoder-acceleration.mjs — which H.264 encoder the video exports ask for.
 *
 * On Windows, Chrome's hardware H.264 encoder loses ~3 MB of GPU memory per frame
 * encoded from a canvas holding decoded video, until the browser quits, so the
 * exports ask for the software encoder there (ui/encoder-acceleration.js). On
 * other platforms they leave the choice to the browser. `window.LUCID_VIDEO_ENCODER`
 * overrides it. The module has no imports, so Node can load it.
 */
import { encoderAccelerationFor } from '../ui/encoder-acceleration.js';

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg); }
};

const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

console.log('\n-- platform default --');
check(encoderAccelerationFor({ userAgent: WIN_UA, platform: 'Windows' }) === 'prefer-software',
    'Windows (userAgentData.platform) asks for the software encoder');
check(encoderAccelerationFor({ userAgent: WIN_UA, platform: 'Win32' }) === 'prefer-software',
    'Windows (navigator.platform "Win32") asks for the software encoder');
check(encoderAccelerationFor({ userAgent: WIN_UA }) === 'prefer-software',
    'Windows known only from the user agent asks for the software encoder');
check(encoderAccelerationFor({ userAgent: MAC_UA, platform: 'macOS' }) === null,
    'macOS leaves the choice to the browser');
check(encoderAccelerationFor({ userAgent: LINUX_UA, platform: 'Linux' }) === null,
    'Linux leaves the choice to the browser');
check(encoderAccelerationFor({ userAgent: LINUX_UA }) === null,
    'a non-Windows user agent alone leaves the choice to the browser');
check(encoderAccelerationFor() === null, 'nothing known: the browser chooses');
check(encoderAccelerationFor({ userAgent: WIN_UA, platform: 'macOS' }) === null,
    'the platform, when given, wins over the user agent');

console.log('\n-- override (window.LUCID_VIDEO_ENCODER) --');
check(encoderAccelerationFor({ userAgent: MAC_UA, platform: 'macOS', override: 'software' }) === 'prefer-software',
    "'software' forces the software encoder anywhere");
check(encoderAccelerationFor({ userAgent: WIN_UA, platform: 'Windows', override: 'hardware' }) === 'prefer-hardware',
    "'hardware' asks for the hardware encoder, even on Windows");
check(encoderAccelerationFor({ userAgent: WIN_UA, platform: 'Windows', override: 'auto' }) === null,
    "'auto' leaves the choice to the browser, even on Windows");
check(encoderAccelerationFor({ userAgent: WIN_UA, platform: 'Windows', override: 'Software' }) === 'prefer-software',
    'the override ignores case');
check(encoderAccelerationFor({ userAgent: WIN_UA, platform: 'Windows', override: 'bogus' }) === 'prefer-software',
    'an unknown override keeps the platform default');
check(encoderAccelerationFor({ userAgent: WIN_UA, platform: 'Windows', override: 1 }) === 'prefer-software',
    'a non-string override keeps the platform default');

console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'PASS' : 'FAIL');
process.exit(failed === 0 ? 0 : 1);
