/**
 * test-calibration-toml-unreadable-field.mjs — a calibration camera whose
 * field is present but not numbers of the right shape is refused, naming the
 * camera section and the field.
 *
 * `parseCalibrationTOML` (import-export/file-io.js) kept an unparsable value
 * as its raw text and `props.translation || [0, 0, 0]` let a non-empty string
 * through, so a calibration file cut off mid-write loaded its last camera with
 * tvec = "[ 459.78…, -180.8" (every projection NaN) and no warning. A field
 * the file leaves out still takes its default.
 *
 * Same loader hook as test-calibration-toml-multiline.mjs: every module but
 * file-io.js, calibration-parse.js and pose/pose-data.js is a stub exporting the same names.
 */
import { readFileSync } from 'node:fs';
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
const refusal = (text) => {
    try { parseCalibrationTOML(text); return null; } catch (e) { return e.message; }
};

const full = readFileSync(new URL('./fixtures/multi-session-calib/calibration.toml', import.meta.url), 'utf8');
const STOP = 'translation = [ 459.78373522464585, -180.8';
const cut = full.indexOf(STOP) + STOP.length;
const lastSection = [...full.slice(0, cut).matchAll(/^\[(cam_\d+)\]/gm)].pop()[1];

// 1. A valid sleap-anipose file still loads, every field a number.
{
    const cams = parseCalibrationTOML(full);
    const numeric = v => Array.isArray(v) && v.flat().every(x => typeof x === 'number' && Number.isFinite(x));
    check(cams.length > 1, `valid file: ${cams.length} cameras`);
    check(cams.every(c => numeric(c.size) && numeric(c.matrix) && numeric(c.dist) && numeric(c.rvec) && numeric(c.tvec)),
        'valid file: every camera field is numbers');
}

// 2. Cut off mid-number, and the same with the rest of the block read back as zeros.
for (const [label, text] of [
    ['truncated mid-value', full.slice(0, cut)],
    ['zero-filled tail', full.slice(0, cut) + '\0'.repeat(4096 - (cut % 4096))],
]) {
    const msg = refusal(text);
    check(msg !== null, `${label}: refused (${msg})`);
    check(msg && msg.includes(`[${lastSection}]`) && msg.includes('translation'),
        `${label}: the error names [${lastSection}] and translation`);
}

// 3. Each field, present but wrong, is refused by name.
const CAM = {
    size: '[ 1280, 1024,]',
    matrix: '[ [ 900.0, 0.0, 640.0,], [ 0.0, 901.0, 512.0,], [ 0.0, 0.0, 1.0,],]',
    distortions: '[ -0.1, 0.0, 0.0, 0.0, 0.0,]',
    rotation: '[ 0.5, -0.25, 0.125,]',
    translation: '[ -5.0, 6.0, 700.0,]',
};
const camText = (over) => '[cam_0]\nname = "a"\n'
    + Object.entries({ ...CAM, ...over }).filter(([, v]) => v !== null).map(([k, v]) => `${k} = ${v}`).join('\n') + '\n';
for (const [key, bad] of [
    ['size', '[ 1280,]'],
    ['size', '"1280x1024"'],
    ['matrix', '[ [ 900.0, 0.0, 640.0,], [ 0.0, 901.0, 512.0,],]'],
    ['matrix', '[ [ 900.0, 0.0, "x",], [ 0.0, 901.0, 512.0,], [ 0.0, 0.0, 1.0,],]'],
    ['distortions', '[ -0.1, nan,]'],
    ['rotation', '[ 0.5, -0.25,]'],
    ['translation', '[ -5.0, 6.0,'],
    ['translation', '[ -5.0, 6.0, 700.0, 1.0,]'],
]) {
    const msg = refusal(camText({ [key]: bad }));
    check(msg && msg.includes('[cam_0]') && msg.includes(key), `${key} = ${bad}: refused naming it (${msg})`);
}

// 4. A rotation given as a 3x3 matrix (anipose) still loads.
{
    const msg = refusal(camText({ rotation: '[ [ 1.0, 0.0, 0.0,], [ 0.0, 1.0, 0.0,], [ 0.0, 0.0, 1.0,],]' }));
    check(msg === null, `3x3 rotation loads (${msg})`);
}

// 5. A field the file leaves out keeps its default.
{
    const cams = parseCalibrationTOML(camText({ distortions: null, translation: null }));
    check(cams.length === 1 && JSON.stringify(cams[0].tvec) === '[0,0,0]' && JSON.stringify(cams[0].dist) === '[0,0,0,0,0]',
        'absent translation and distortions take their defaults');
}

// 6. A name with escapes and fields with trailing comments still load.
{
    const text = '[cam_0] # top camera\nname = "a \\"q\\" \\\\ b" # its name\n'
        + Object.entries(CAM).map(([k, v]) => `${k} = ${v} # ${k}`).join('\n') + '\n';
    let cams = null, msg = null;
    try { cams = parseCalibrationTOML(text); } catch (e) { msg = e.message; }
    check(msg === null && cams.length === 1, `escaped name and trailing comments load (${msg})`);
    check(cams && cams[0].name === 'a "q" \\ b', `escaped name reads ${JSON.stringify(cams && cams[0].name)}`);
    check(cams && JSON.stringify(cams[0].tvec) === '[-5,6,700]', `commented translation reads ${JSON.stringify(cams && cams[0].tvec)}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
