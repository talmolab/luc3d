/**
 * test-run-mjs-tests-timeout.mjs — tests/run-mjs-tests.mjs's per-file timeout
 * and its results as they come.
 *
 * Runs the runner on a temporary directory (`LUC3D_MJS_DIR`) holding three
 * fixtures, with `LUC3D_MJS_TIMEOUT_S=2`:
 *   - test-a-pass.mjs   exits 0                      -> `ok`, printed before the hang
 *   - test-b-hang.mjs   prints 30 lines, starts a grandchild, never exits
 *                                                    -> `TIMEOUT`, last 20 lines, grandchild killed
 *   - test-c-pass.mjs   exits 0                      -> still runs after the timeout
 * and checks the runner exits non-zero with `FAIL — 1 of 3`. Then the
 * substring filter alone (`pass`): `PASS — 2/2`, exit 0.
 *
 * Run:  node tests/test-run-mjs-tests-timeout.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, 'run-mjs-tests.mjs');
let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log(`  ✓ ${msg}`); }
    else { failed++; console.log(`  ✗ ${msg}`); }
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luc3d-mjs-runner-'));
const pidFile = path.join(dir, 'grandchild.pid');
fs.writeFileSync(path.join(dir, 'test-a-pass.mjs'), `console.log('1 passed, 0 failed');\n`);
fs.writeFileSync(path.join(dir, 'test-c-pass.mjs'), `console.log('1 passed, 0 failed');\n`);
fs.writeFileSync(path.join(dir, 'test-b-hang.mjs'), `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
for (let i = 1; i <= 30; i++) console.log('hang line ' + i);
setInterval(() => {}, 1000);
`);

const runRunner = (args, env) => new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [runner, ...args], {
        env: { ...process.env, LUC3D_MJS_DIR: dir, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const lines = [];   // [ms since start, text], to see what came out when
    let partial = '';
    p.stdout.on('data', d => {
        out += d;
        partial += d;
        const parts = partial.split('\n');
        partial = parts.pop();
        for (const l of parts) lines.push([Date.now() - t0, l]);
    });
    p.stderr.on('data', d => { out += d; });
    const guard = setTimeout(() => p.kill('SIGKILL'), 60_000);
    p.on('close', code => { clearTimeout(guard); resolve({ code, out, lines, ms: Date.now() - t0 }); });
});

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

try {
    console.log('§1 a hanging file times out');
    const r = await runRunner([], { LUC3D_MJS_TIMEOUT_S: '2' });
    check(r.code !== 0, `runner exits non-zero (got ${r.code})`);
    check(/^ {2}TIMEOUT test-b-hang\.mjs/m.test(r.out), 'prints TIMEOUT test-b-hang.mjs');
    check(r.out.includes('hang line 30') && r.out.includes('hang line 11'), 'shows the last 20 lines of its output');
    check(!/hang line 10\b/.test(r.out), 'and not the lines before them');
    check(/ok {3}test-a-pass\.mjs/.test(r.out) && /ok {3}test-c-pass\.mjs/.test(r.out), 'the other files pass, the one after the hang too');
    check(/FAIL — 1 of 3 ESM test files failed \(1 timed out\)/.test(r.out), 'final FAIL line counts it');
    check(r.ms < 30_000, `finishes soon after the timeout (${r.ms} ms)`);
    const okA = r.lines.find(([, l]) => l.includes('test-a-pass.mjs'));
    const tmo = r.lines.find(([, l]) => l.includes('TIMEOUT'));
    check(okA && tmo && tmo[0] - okA[0] >= 1500, 'a file\'s line is printed when it finishes, not at the end');
    if (process.platform !== 'win32') {
        const gpid = Number(fs.readFileSync(pidFile, 'utf8'));
        let alive = isAlive(gpid);
        for (let i = 0; alive && i < 20; i++) { await new Promise(res => setTimeout(res, 100)); alive = isAlive(gpid); }
        check(gpid > 0 && !alive, 'the hanging file\'s grandchild is killed with its process group');
        if (alive) try { process.kill(gpid, 'SIGKILL'); } catch {}
    }

    console.log('§2 the substring filter still works');
    const f = await runRunner(['pass'], { LUC3D_MJS_TIMEOUT_S: '2' });
    check(f.code === 0, `exit 0 (got ${f.code})`);
    check(/running 2 ESM test file\(s\)/.test(f.out) && /PASS — 2\/2 ESM test files/.test(f.out), 'runs only the matching files');
    check(!f.out.includes('test-b-hang'), 'the hanging file is not run');

    console.log('§3 a bad timeout is refused');
    const b = await runRunner(['pass'], { LUC3D_MJS_TIMEOUT_S: 'abc' });
    check(b.code !== 0 && /LUC3D_MJS_TIMEOUT_S/.test(b.out), 'non-numeric LUC3D_MJS_TIMEOUT_S exits non-zero with a message');
} finally {
    fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed === 0 ? '✓ PASS' : '✗ FAIL'} — ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
