/**
 * test-calibration-toml-name-escapes.mjs — a camera name with a quote, a
 * backslash, a newline or another control character survives a TOML
 * calibration's export and re-import unchanged, and can never add a section.
 *
 * `exportCalibrationTOML` (import-export/file-io.js) wrote the name raw between
 * quotes, so `"` or `\` made a file no TOML reader accepts (`\t` read as a TAB)
 * and a newline in a name wrote a second `[cam_N]` section: one camera exported,
 * two read back. `parseTOMLSection` kept a basic string's escapes, so a name
 * Python's `toml` (aniposelib, sleap-anipose) writes as `"rig\\top \"A\""` read
 * with its backslashes. Names are now written as TOML basic strings with the
 * standard escapes and read back with them decoded; a 'literal' string takes
 * none. An ordinary name is written byte for byte as before.
 *
 * Every module but file-io.js, calibration-parse.js and pose/pose-data.js is served as a stub with the
 * same export names (in-thread `registerHooks`, no loader thread).
 */
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const watchdog = setTimeout(() => { console.log('FAIL watchdog: test did not finish in 60 s'); process.exit(1); }, 60000);
watchdog.unref();

const REAL = [/\/import-export\/file-io\.js$/, /\/import-export\/calibration-parse\.js$/, /\/pose\/pose-data\.js$/];
registerHooks({
    resolve(spec, ctx, next) {
        if (!spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('file:') && !spec.startsWith('node:'))
            return { url: 'stub:' + spec, shortCircuit: true };
        return next(spec, ctx);
    },
    load(url, ctx, next) {
        if (url.startsWith('stub:')) return { format: 'module', source: 'export default {};', shortCircuit: true };
        if (url.startsWith('file:') && !REAL.some(r => r.test(url))) {
            let src = ''; try { src = readFileSync(fileURLToPath(url), 'utf8'); } catch (e) {}
            const names = new Set();
            for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
            for (const m of src.matchAll(/export\s*\{([^}]*)\}/g)) for (const p of m[1].split(',')) { const n = p.trim().split(/\s+as\s+/).pop(); if (n) names.add(n); }
            let out = ''; for (const n of names) out += n === 'default' ? 'export default function(){};\n' : 'export function ' + n + '(){ return undefined; }\n';
            return { format: 'module', source: out, shortCircuit: true };
        }
        const r = next(url, ctx);
        if (url.endsWith('.js')) r.format = 'module';
        return r;
    },
});
const { parseCalibrationTOML, exportCalibrationTOML } = await import(new URL('../import-export/file-io.js', import.meta.url).href);

let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const show = v => JSON.stringify(v);

const K = [[1000, 0, 640], [0, 1000, 512], [0, 0, 1]];
const mk = name => ({ name, size: [1280, 1024], matrix: K, dist: [0, 0, 0, 0, 0], rvec: [0.1, 0.2, 0.3], tvec: [1, 2, 3] });

// 1. Names as Python's `toml.dumps` writes them read as the names it was given.
{
    const cases = [
        ['"rig\\\\top \\"A\\""', 'rig\\top "A"'],
        ['"cam \\"A\\""', 'cam "A"'],
        ['"tab\\there"', 'tab\there'],
        ['"bell\\u0007"', 'bell\u0007'],
        ['"caf\\u00e9 \\U0001F42D"', 'café 🐭'],
        ['"top"', 'top'],
    ];
    for (const [written, name] of cases) {
        const c = parseCalibrationTOML('[cam_0]\nname = ' + written + '\nsize = [ 1280, 1024,]\n')[0];
        check(c && c.name === name, `read: name = ${written} reads ${show(c && c.name)}, file means ${show(name)}`);
    }
    const lit = parseCalibrationTOML("[cam_0]\nname = 'C:\\rig\\top'  # literal\n")[0];
    check(lit && lit.name === 'C:\\rig\\top', `read: a 'literal' string takes no escapes: ${show(lit && lit.name)}`);
    const hash = parseCalibrationTOML('[cam_0]\nname = "a \\" # b"  # comment\n')[0];
    check(hash && hash.name === 'a " # b', `read: an escaped quote does not end the string before its '#': ${show(hash && hash.name)}`);
}

// 2. Export -> re-import: same names, one camera each, no injected section.
{
    const names = ['cam "A"', 'D:\\rig\\top', 'rig\\top', 'top\n[cam_9]\nname = "evil"', 'cr\rlf\n', 'ctl\u0000\u001f\u007f',
        'cam #2', 'a = b', 'x]', '[cam_1]', 'café 🐭', "it's"];
    for (const name of names) {
        const text = exportCalibrationTOML([mk(name), mk('second')]);
        const nameLine = text.split('\n')[1];
        check(/^name = "(?:[^"\\\u0000-\u001f\u007f]|\\["\\bfnrt]|\\u[0-9A-F]{4})*"$/.test(nameLine),
            `write: ${show(name)} is one valid TOML basic-string line: ${show(nameLine)}`);
        const back = parseCalibrationTOML(text);
        check(back.length === 2, `round trip: 2 cameras exported, ${back.length} re-imported for ${show(name)}`);
        check(back[0] && back[0].name === name, `round trip: ${show(name)} re-imported as ${show(back[0] && back[0].name)}`);
        check(back[1] && back[1].name === 'second' && same(back[1].tvec, [1, 2, 3]), `round trip: the next camera is untouched after ${show(name)}`);
    }
}

// 3. An ordinary name is written exactly as before (Export / Set as New Calibration bytes unchanged).
{
    const text = exportCalibrationTOML([mk('back')]);
    check(text === '[cam_0]\nname = "back"\nsize = [1280,1024]\nmatrix = [[1000,0,640],[0,1000,512],[0,0,1]]\n'
        + 'distortions = [0,0,0,0,0]\nrotation = [0.1,0.2,0.3]\ntranslation = [1,2,3]\n\n', `ordinary name: bytes unchanged: ${show(text)}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
