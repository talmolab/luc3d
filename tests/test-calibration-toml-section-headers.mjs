/**
 * test-calibration-toml-section-headers.mjs — every legal TOML table header of
 * a calibration starts its own section, so each camera loads with its own
 * numbers.
 *
 * `parseCalibrationTOML` (import-export/file-io.js) matched headers with
 * /^\[([^\]]+)\]\s*$/: a header with a comment after it (`[cam_1]  # side`)
 * was not a header at all, and one with spaces inside the brackets
 * (`[ cam_2 ]`) kept them and failed the `cam_` test. Either way that
 * section's keys were read into the camera before it, overwriting its values,
 * and the camera vanished with no error. `[metadata]  # ...` let metadata's
 * `name` rename the last camera.
 *
 * Same loader hook as test-calibration-toml-multiline.mjs: every module but
 * file-io.js, calibration-parse.js and pose/pose-data.js is a stub exporting the same names.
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
const cam = (name, f, t) => [
    `name = "${name}"`,
    'size = [ 1280, 1024,]',
    `matrix = [ [ ${f}, 0.0, 640.0,], [ 0.0, ${f}, 512.0,], [ 0.0, 0.0, 1.0,],]`,
    'distortions = [ 0.0, 0.0, 0.0, 0.0, 0.0,]',
    'rotation = [ 0.1, 0.2, 0.3,]',
    `translation = [ ${t}, 0.0, 0.0,]`,
    '',
].join('\n');
const summary = cams => cams.map(c => [c.name, c.matrix[0][0], c.tvec[0]]);

// 1. A comment after a header, spaces inside the brackets, indentation.
{
    const toml = ['[cam_0]', cam('top', 1000.0, 1.0),
        '[cam_1]  # side camera', cam('side', 1500.0, 2.0),
        '[ cam_2 ]', cam('front', 1700.0, 3.0),
        '  [cam_3]\t# indented', cam('back', 1900.0, 4.0),
        '[metadata]', ''].join('\n');
    const got = summary(parseCalibrationTOML(toml));
    const want = [['top', 1000, 1], ['side', 1500, 2], ['front', 1700, 3], ['back', 1900, 4]];
    check(same(got, want), `header forms: cameras read ${JSON.stringify(got)}, file has ${JSON.stringify(want)}`);
}

// 2. A commented [metadata] header ends the last camera: its keys stay out.
{
    const toml = ['[cam_0]', cam('back', 1000.0, 10.0),
        '[metadata]  # written by calibrate.py', 'name = "rig-2"', ''].join('\n');
    const got = summary(parseCalibrationTOML(toml));
    check(same(got, [['back', 1000, 10]]), `commented [metadata]: cameras read ${JSON.stringify(got)}`);
}

// 3. CRLF line endings still split sections.
{
    const toml = ['[cam_0]', cam('a', 900.0, 5.0), '[cam_1] # b', cam('b', 950.0, 6.0)].join('\n').replace(/\n/g, '\r\n');
    const got = summary(parseCalibrationTOML(toml));
    check(same(got, [['a', 900, 5], ['b', 950, 6]]), `CRLF: cameras read ${JSON.stringify(got)}`);
}

// 4. What LUC3D writes still round-trips.
{
    const cams = parseCalibrationTOML(['[cam_0]', cam('a', 900.0, 5.0), '[cam_1]', cam('b', 950.0, 6.0)].join('\n'));
    const again = summary(parseCalibrationTOML(exportCalibrationTOML(cams)));
    check(same(again, summary(cams)), `round trip: ${JSON.stringify(again)}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
