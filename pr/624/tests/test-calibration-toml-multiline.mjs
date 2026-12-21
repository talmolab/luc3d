/**
 * test-calibration-toml-multiline.mjs — a TOML calibration whose arrays span
 * several lines loads with the numbers the file holds.
 *
 * `parseTOMLSection` (import-export/file-io.js) read one line at a time, so
 * `size = [` was stored as the STRING "[" and the element lines below it were
 * skipped. Every camera still loaded, counted as calibrated, and projected to
 * NaN, with no error. Multi-line arrays are valid TOML and are what wrapping
 * writers such as Python's tomli_w emit.
 *
 * file-io.js imports browser modules (three.js via CDN specifiers, the DOM UI),
 * so a loader hook serves every module except file-io.js, calibration-parse.js and pose/pose-data.js
 * as a stub exporting the same names; the calibration parser touches none of
 * them. ESM, so `tests/run-mjs-tests.mjs` picks it up.
 */
import { register } from 'node:module';

const HOOK = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const REAL = [/\\/import-export\\/file-io\\.js$/, /\\/import-export\\/calibration-parse\\.js$/, /\\/pose\\/pose-data\\.js$/];
export async function resolve(spec, ctx, next) {
  if (!spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('file:') && !spec.startsWith('node:'))
    return { url: 'stub:' + spec, shortCircuit: true };
  return next(spec, ctx);
}
export async function load(url, ctx, next) {
  if (url.startsWith('stub:')) return { format: 'module', source: 'export default {};', shortCircuit: true };
  if (url.startsWith('file:') && !REAL.some(r => r.test(url))) {
    let src = ''; try { src = readFileSync(fileURLToPath(url), 'utf8'); } catch (e) {}
    const names = new Set();
    for (const m of src.matchAll(/export\\s+(?:async\\s+)?(?:function\\*?|const|let|var|class)\\s+([A-Za-z_$][\\w$]*)/g)) names.add(m[1]);
    for (const m of src.matchAll(/export\\s*\\{([^}]*)\\}/g)) for (const p of m[1].split(',')) { const n = p.trim().split(/\\s+as\\s+/).pop(); if (n) names.add(n); }
    let out = ''; for (const n of names) out += n === 'default' ? 'export default function(){};\\n' : 'export function ' + n + '(){ return undefined; }\\n';
    return { format: 'module', source: out, shortCircuit: true };
  }
  const r = await next(url, ctx);
  if (url.endsWith('.js')) r.format = 'module';
  return r;
}`;
register('data:text/javascript,' + encodeURIComponent(HOOK));
const { parseCalibrationTOML, exportCalibrationTOML } = await import(new URL('../import-export/file-io.js', import.meta.url).href);

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const FIELDS = { size: 'size', matrix: 'matrix', dist: 'distortions', rvec: 'rotation', tvec: 'translation' };

function expectCamera(cam, want, label) {
    for (const [k, tomlKey] of Object.entries(FIELDS)) {
        check(same(cam && cam[k], want[k]),
            `${label}: ${tomlKey} reads ${JSON.stringify(cam && cam[k])}, file has ${JSON.stringify(want[k])}`);
    }
}

// 1. tomli_w's layout: every element on its own line, trailing commas.
{
    const toml = `[cam_0]
name = "top"
size = [
    1280,
    1024,
]
matrix = [
    [
        1203.5,
        0.0,
        640.25,
    ],
    [
        0.0,
        1201.75,
        512.5,
    ],
    [
        0.0,
        0.0,
        1.0,
    ],
]
distortions = [
    -0.21,
    0.05,
    0.0,
    0.0,
    0.0,
]
rotation = [
    0.1,
    -0.2,
    0.3,
]
translation = [
    10.0,
    -20.0,
    300.0,
]

[cam_1]
name = "side"
size = [ 640, 480,]
matrix = [ [ 800.0, 0.0, 320.0,], [ 0.0, 800.0, 240.0,], [ 0.0, 0.0, 1.0,],]
distortions = [ 0.0, 0.0, 0.0, 0.0, 0.0,]
rotation = [ 0.0, 0.0, 0.0,]
translation = [ 1.0, 2.0, 3.0,]
`;
    const cams = parseCalibrationTOML(toml);
    check(cams.length === 2, `tomli_w layout: ${cams.length} cameras, file has 2`);
    expectCamera(cams[0], {
        size: [1280, 1024], matrix: [[1203.5, 0, 640.25], [0, 1201.75, 512.5], [0, 0, 1]],
        dist: [-0.21, 0.05, 0, 0, 0], rvec: [0.1, -0.2, 0.3], tvec: [10, -20, 300],
    }, 'tomli_w layout, multi-line camera');
    check(cams[1] && cams[1].name === 'side', 'tomli_w layout: the camera after it keeps its name');
    expectCamera(cams[1], {
        size: [640, 480], matrix: [[800, 0, 320], [0, 800, 240], [0, 0, 1]],
        dist: [0, 0, 0, 0, 0], rvec: [0, 0, 0], tvec: [1, 2, 3],
    }, 'tomli_w layout, one-line camera after it');
}

// 2. A hand-formatted matrix: one row per line.
{
    const toml = [
        '[cam_0]',
        'name = "back"',
        'size = [',
        '    1280,',
        '    1024,',
        ']',
        'matrix = [',
        '    [ 1000.5, 0.0, 640.25,],',
        '    [ 0.0, 1001.5, 512.75,],',
        '    [ 0.0, 0.0, 1.0,],',
        ']',
        'distortions = [',
        '    -0.1, 0.01, 0.0, 0.0, 0.0,',
        ']',
        'rotation = [',
        '    0.1, 0.2, 0.3,',
        ']',
        'translation = [',
        '    10.0, 20.0, 30.0,',
        ']',
        '',
    ].join('\n');
    const cams = parseCalibrationTOML(toml);
    check(cams.length === 1, `row per line: ${cams.length} cameras, file has 1`);
    expectCamera(cams[0], {
        size: [1280, 1024], matrix: [[1000.5, 0, 640.25], [0, 1001.5, 512.75], [0, 0, 1]],
        dist: [-0.1, 0.01, 0, 0, 0], rvec: [0.1, 0.2, 0.3], tvec: [10, 20, 30],
    }, 'row per line');
}

// 3. What LUC3D itself writes still round-trips unchanged.
{
    const cams = parseCalibrationTOML(`[cam_0]
name = "a"
size = [ 1280, 1024,]
matrix = [ [ 900.0, 0.0, 640.0,], [ 0.0, 901.0, 512.0,], [ 0.0, 0.0, 1.0,],]
distortions = [ -0.1, 0.0, 0.0, 0.0, 0.0,]
rotation = [ 0.5, -0.25, 0.125,]
translation = [ -5.0, 6.0, 700.0,]
`);
    const again = parseCalibrationTOML(exportCalibrationTOML(cams));
    check(again.length === 1, 'round trip: one camera');
    expectCamera(again[0], cams[0], 'round trip');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
