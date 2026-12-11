/**
 * run-mjs-tests.mjs — runner for the native-ESM Node tests, `tests/test-*.mjs`.
 *
 * ## Why this file exists
 *
 * There were three test populations and only two runners:
 *
 *   tests/*.js         classic scripts  -> tests/test-runner.html (browser), and
 *                                         tests/run-node.js (vm sandbox, since
 *                                         retired — it had silently gone red)
 *   tests/e2e/*.mjs    Playwright       -> run individually
 *   tests/test-*.mjs   native ESM       -> NOTHING
 *
 * So eight ESM test files were orphaned: nothing imported them, no runner
 * referenced them, and `run-unit-tests.mjs` reporting "1201/1201 passed" never
 * touched them. Four had been broken for some time, including a hard
 * `ReferenceError: ptsB is not defined` in `pose/tracker.js` that had been live
 * since the luc3d #185 typed-array refactor, plus three test files left reading
 * pre-#185 shapes (boxed `Instance.points`, boxed `points3d` rows, legacy string
 * `frameIdentityMap` keys). None of it was visible because nothing ran them.
 *
 * Each file is spawned in its own process (they are standalone, set their own exit
 * code, and some install module loader hooks that must not leak between files).
 *
 * ## Results as they come, and a timeout per file
 *
 * Each file's line (`ok` / `FAIL file summary`) is printed the moment that file
 * finishes. On PR #560 one file hung on CI; the runner printed everything only at
 * the end, so the job sat until its 20-minute timeout and the log said nothing
 * after "running N ESM test file(s)" — nobody could tell which file it was.
 *
 * Each file also gets a timeout (`LUC3D_MJS_TIMEOUT_S`, default 120 s; the
 * slowest file today, `test-id-switch-check.mjs`, takes ~21 s). On timeout the
 * child's whole process group is killed (it is spawned detached, so it leads
 * one; on Windows only the child is killed), `TIMEOUT <file>` is printed with
 * the last 20 lines of its output, and the file counts as failed.
 *
 * `LUC3D_MJS_DIR` points the runner at another directory of `test-*.mjs` files
 * (absolute, or relative to the repo root); `tests/test-run-mjs-tests-timeout.mjs`
 * uses it to run a hanging fixture.
 *
 * Usage:
 *   node tests/run-mjs-tests.mjs            # all
 *   node tests/run-mjs-tests.mjs trails id  # only files matching a substring
 *   LUC3D_MJS_TIMEOUT_S=300 node tests/run-mjs-tests.mjs
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const filters = process.argv.slice(2);
const testDir = process.env.LUC3D_MJS_DIR
    ? path.resolve(repoRoot, process.env.LUC3D_MJS_DIR)
    : __dirname;
const timeoutS = Number(process.env.LUC3D_MJS_TIMEOUT_S ?? 120);
if (!(timeoutS > 0)) {
    console.error(`LUC3D_MJS_TIMEOUT_S must be a positive number of seconds, got "${process.env.LUC3D_MJS_TIMEOUT_S}"`);
    process.exit(1);
}
const TAIL_LINES = 20;

// `test-*.mjs` only: other .mjs files here are shared helpers (e.g.
// `tracker-gui-hooks.mjs`, a module-loader hook), not runnable suites.
const files = readdirSync(testDir)
    .filter(f => f.startsWith('test-') && f.endsWith('.mjs'))
    .filter(f => filters.length === 0 || filters.some(s => f.includes(s)))
    .sort();

if (files.length === 0) {
    console.error(`no matching test-*.mjs in ${path.relative(repoRoot, testDir) || '.'}`);
    process.exit(1);
}

// Kill the child and everything it started. It was spawned detached, so on
// POSIX it leads its own process group and `-pid` reaches the whole group.
const killTree = (p) => {
    if (process.platform !== 'win32') {
        try { process.kill(-p.pid, 'SIGKILL'); return; } catch { /* group gone: fall through */ }
    }
    try { p.kill('SIGKILL'); } catch { /* already exited */ }
};

// A detached child is not in our process group, so Ctrl-C (or CI cancelling the
// job) would not reach it: pass the signal on to the running file's group.
let current = null;
for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
        if (current) killTree(current);
        process.exit(130);
    });
}

const run = (file) => new Promise((resolve) => {
    const p = current = spawn(process.execPath, [path.join(testDir, file)], {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
    });
    let out = '';
    let timedOut = false;
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => { timedOut = true; killTree(p); }, timeoutS * 1000);
    p.on('close', code => {
        clearTimeout(timer);
        current = null;
        // A grandchild that outlived the child would keep running after us.
        if (!timedOut && process.platform !== 'win32') {
            try { process.kill(-p.pid, 'SIGKILL'); } catch { /* group already empty */ }
        }
        resolve({ file, code, out, timedOut });
    });
});

const report = (r) => {
    if (r.timedOut) {
        console.log(`  TIMEOUT ${r.file} (no result after ${timeoutS} s; LUC3D_MJS_TIMEOUT_S)`);
        const lines = r.out.replace(/\n+$/, '').split('\n');
        console.log(`         last ${Math.min(TAIL_LINES, lines.length)} line(s) of output:`);
        for (const l of lines.slice(-TAIL_LINES)) console.log(`         ${l.slice(0, 200)}`);
        return false;
    }
    // Suites print their own "✓ PASS — N passed, M failed" summary; surface it
    // when present so the runner's output is useful on its own.
    const summary = (r.out.match(/[✓✗] (?:PASS|FAIL) — \d+ passed, \d+ failed/) ||
        r.out.match(/\d+ passed, \d+ failed/) || [''])[0];
    const okMark = r.code === 0 ? 'ok  ' : 'FAIL';
    console.log(`  ${okMark} ${r.file.padEnd(38)} ${summary}`);
    if (r.code !== 0) {
        // Only the failure lines, so one broken file does not bury the rest.
        const lines = r.out.split('\n').filter(l => /✗|Error|error:|not defined|expected/.test(l));
        for (const l of lines.slice(0, 14)) console.log(`         ${l.trim().slice(0, 200)}`);
        if (lines.length > 14) console.log(`         ... ${lines.length - 14} more line(s)`);
    }
    return r.code === 0;
};

console.log(`running ${files.length} ESM test file(s)\n`);
let failed = 0;
let timedOut = 0;
for (const f of files) {
    const r = await run(f);
    if (r.timedOut) timedOut++;
    if (!report(r)) failed++;
}

console.log('');
console.log(failed === 0
    ? `PASS — ${files.length}/${files.length} ESM test files`
    : `FAIL — ${failed} of ${files.length} ESM test files failed` +
      (timedOut ? ` (${timedOut} timed out)` : ''));
process.exit(failed === 0 ? 0 : 1);
