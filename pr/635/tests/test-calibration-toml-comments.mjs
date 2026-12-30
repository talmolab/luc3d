/**
 * test-calibration-toml-comments.mjs — a TOML calibration with end-of-line
 * `# comments` loads with the names and numbers the file holds.
 *
 * `parseTOMLSection` (import-export/file-io.js) kept a trailing comment as part
 * of the value, so `name = "top"  # ceiling camera` read as the string
 * `"top"  # ceiling camera` (quotes and all, matching no camera folder) and
 * `translation = [ ... ]  # mm` failed JSON.parse and was stored as text. The
 * camera still loaded, with no error. End-of-line comments are valid TOML.
 *
 * Same loader hook as tests/test-calibration-toml-multiline.mjs: every module
 * but file-io.js, calibration-parse.js and pose/pose-data.js is served as a stub with the same names.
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
const { parseCalibrationTOML } = await import(new URL('../import-export/file-io.js', import.meta.url).href);

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const show = v => JSON.stringify(v);

// 1. One-line values with a comment after them.
{
    const cams = parseCalibrationTOML(`[cam_0]
name = "top"  # ceiling camera
size = [ 1280, 1024,]  # px
matrix = [ [ 1203.5, 0.0, 640.25,], [ 0.0, 1201.75, 512.5,], [ 0.0, 0.0, 1.0,],]
distortions = [ -0.21, 0.05, 0.0, 0.0, 0.0,]
rotation = [ 0.1, -0.2, 0.3,]# refined 2026-03-01
translation = [ 10.0, -20.0, 300.0,]  # mm, measured 2026-03
`);
    const c = cams[0];
    check(cams.length === 1, `one-line values: ${cams.length} cameras, file has 1`);
    check(c && c.name === 'top', `one-line values: name reads ${show(c && c.name)}, file has "top"`);
    check(same(c && c.size, [1280, 1024]), `one-line values: size reads ${show(c && c.size)}`);
    check(same(c && c.rvec, [0.1, -0.2, 0.3]), `one-line values: rotation reads ${show(c && c.rvec)}`);
    check(same(c && c.tvec, [10, -20, 300]), `one-line values: translation reads ${show(c && c.tvec)}`);
}

// 2. Comments on the lines of a multi-line array, brackets in a comment included.
{
    const cams = parseCalibrationTOML([
        '[cam_0]',
        'name = "back" # [not an array]',
        'size = [ 640, 480,]',
        'matrix = [  # rows [fx 0 cx], [0 fy cy], [0 0 1]',
        '    [ 800.0, 0.0, 320.0,],  # row 0',
        '    # a whole-line comment inside the array',
        '    [ 0.0, 800.0, 240.0,],',
        '    [ 0.0, 0.0, 1.0,],',
        ']  # end',
        'distortions = [ 0.0, 0.0, 0.0, 0.0, 0.0,]',
        'rotation = [ 0.0, 0.0, 0.0,]',
        'translation = [',
        '    1.0,  # x',
        '    2.0,  # y',
        '    3.0,  # z',
        ']',
        '',
    ].join('\n'));
    const c = cams[0];
    check(c && c.name === 'back', `multi-line: name reads ${show(c && c.name)}, file has "back"`);
    check(same(c && c.matrix, [[800, 0, 320], [0, 800, 240], [0, 0, 1]]), `multi-line: matrix reads ${show(c && c.matrix)}`);
    check(same(c && c.tvec, [1, 2, 3]), `multi-line: translation reads ${show(c && c.tvec)}`);
}

// 3. A '#' inside a string is part of the string.
{
    const cams = parseCalibrationTOML(`[cam_0]
name = "cam #2"  # the second camera
size = [ 640, 480,]
`);
    check(cams[0] && cams[0].name === 'cam #2', `'#' in a string: name reads ${show(cams[0] && cams[0].name)}, file has "cam #2"`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
