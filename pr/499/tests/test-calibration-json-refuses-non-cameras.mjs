// parseCalibrationJSON (import-export/file-io.js) must refuse a JSON file that is
// not a list of cameras, rather than load each element as an identity camera at
// the world origin. A root `*calib*.json` holding something else (camera names,
// frame numbers, a camera list in another tool's K/R/t keys) used to load as N
// identical cameras with no error, and the loader counted it as a calibration.
// The shapes LUC3D writes and documents (matrix/dist/rvec/tvec/size and the
// distortions/rotation/translation spellings, all or some of them) still load.
//
// file-io.js imports browser-only modules, so a loader hook loads the real
// file-io.js, calibration-parse.js and pose/pose-data.js and replaces every other module with stubs
// exporting the same names. The calibration parsers touch none of them.
import { register } from 'node:module';
import assert from 'node:assert/strict';

const HOOK = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const REAL = [/\\/import-export\\/file-io\\.js$/, /\\/import-export\\/calibration-parse\\.js$/, /\\/pose\\/pose-data\\.js$/];
export async function resolve(spec, ctx, next) {
  if (!spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('file:') && !spec.startsWith('node:') && !spec.startsWith('data:'))
    return { url: 'stub:' + spec, shortCircuit: true };
  return next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (url.startsWith('stub:')) return { format: 'module', source: 'export default {};', shortCircuit: true };
  if (url.startsWith('file:') && url.endsWith('.js') && !REAL.some(r => r.test(url))) {
    let src = ''; try { src = readFileSync(fileURLToPath(url), 'utf8'); } catch (e) {}
    const names = new Set();
    for (const m of src.matchAll(/export\\s+(?:async\\s+)?(?:function\\*?|const|let|var|class)\\s+([A-Za-z_$][\\w$]*)/g)) names.add(m[1]);
    for (const m of src.matchAll(/export\\s*\\{([^}]*)\\}/g)) for (const p of m[1].split(',')) { const n = p.trim().split(/\\s+as\\s+/).pop().trim(); if (n) names.add(n); }
    let out = ''; for (const n of names) out += n === 'default' ? 'export default function(){};\\n' : 'export function ' + n + '(){ return undefined; }\\n';
    return { format: 'module', source: out, shortCircuit: true };
  }
  const r = await next(url, ctx);
  if (url.endsWith('.js')) r.format = 'module';
  return r;
}`;
register('data:text/javascript,' + encodeURIComponent(HOOK));
const { parseCalibrationJSON } = await import(new URL('../import-export/file-io.js', import.meta.url).href);

let failures = 0;
function check(label, fn) {
    try { fn(); console.log('PASS ' + label); }
    catch (e) { failures++; console.log('FAIL ' + label + '\n  ' + e.message); }
}
function refusal(text) {
    try { parseCalibrationJSON(text); return null; } catch (e) { return e; }
}

// 1. Lists of things that are not cameras are refused, with a message naming the element.
for (const text of ['[1, 2, 3]', '[12, 40, 95]', '["top", "side"]', '{"cameras": ["top", "side"]}',
    '{"cameras": [true, false]}', '{"cameras": [null]}', '{"cameras": [[1, 2]]}']) {
    check('a list of non-cameras is refused: ' + text, () => {
        const err = refusal(text);
        if (!err) assert.fail('loaded as cameras: ' + JSON.stringify(parseCalibrationJSON(text).map(c => [c.name, c.matrix, c.tvec])));
        assert.match(err.message, /camera 0/, 'the error names the element: ' + err.message);
    });
}

// 2. Objects with none of the calibration keys (another tool's K / R / t) are refused,
//    not loaded as identity cameras at the origin.
check('a camera list in K/R/t keys is refused', () => {
    const text = JSON.stringify({ cameras: [
        { name: 'top', K: [[1000, 0, 640], [0, 1000, 512], [0, 0, 1]], R: [0.1, 0.2, 0.3], t: [10, 20, 30], size: [1280, 1024] },
        { name: 'side', K: [[1500, 0, 640], [0, 1500, 512], [0, 0, 1]], R: [1.1, 0.2, 0.3], t: [99, 20, 30], size: [1280, 1024] },
    ] });
    const err = refusal(text);
    assert.ok(err, 'loaded as identity cameras at the origin');
    assert.match(err.message, /"top"/, 'the error names the camera: ' + err.message);
});
check('a later bad element is refused too', () => {
    const err = refusal(JSON.stringify({ cameras: [{ name: 'a', matrix: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }, 5] }));
    assert.ok(err && /camera 1/.test(err.message), 'second element accepted: ' + (err && err.message));
});
check('JSON null is refused with the format message', () => {
    const err = refusal('null');
    assert.ok(err && /must contain a "cameras" array/.test(err.message), String(err && err.message));
});

// 3. Every documented shape still loads, including cameras with only some fields.
check('the project JSON shape loads', () => {
    const cams = parseCalibrationJSON(JSON.stringify({ cameras: [
        { name: 'back', matrix: [[600, 0, 320], [0, 600, 240], [0, 0, 1]], dist: [0, 0, 0, 0, 0], rvec: [0.1, 0.2, 0.3], tvec: [10, 20, 30], size: [640, 480] },
    ] }));
    assert.equal(cams.length, 1);
    assert.equal(cams[0].name, 'back');
    assert.deepEqual(cams[0].tvec, [10, 20, 30]);
});
check('a bare array with the alternate spellings loads', () => {
    const cams = parseCalibrationJSON(JSON.stringify([
        { matrix: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], distortions: [1, 2, 3, 4, 5], rotation: [0.1, 0.2, 0.3], translation: [4, 5, 6], size: [320, 240] },
    ]));
    assert.equal(cams.length, 1);
    assert.equal(cams[0].name, 'cam_0');
    assert.deepEqual(cams[0].rvec, [0.1, 0.2, 0.3]);
});
check('a camera with only some fields loads, the rest defaulted', () => {
    const cams = parseCalibrationJSON(JSON.stringify({ cameras: [{ name: 'top', tvec: [1, 2, 3] }] }));
    assert.equal(cams.length, 1);
    assert.deepEqual(cams[0].tvec, [1, 2, 3]);
    assert.deepEqual(cams[0].size, [640, 480]);
});
check('an empty list still loads as no cameras', () => {
    assert.equal(parseCalibrationJSON('{"cameras": []}').length, 0);
});

process.exit(failures ? 1 : 0);
