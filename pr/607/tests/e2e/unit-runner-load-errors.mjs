/**
 * unit-runner-load-errors.mjs — the browser unit runner (run-unit-tests.mjs)
 * fails when a classic test file throws while it loads, and names the file.
 *
 * Such a file registers fewer tests or none, so its tests drop out of the
 * count instead of failing: a stray `});` once left tests/test-slp-merge.js
 * with no tests while the run still read "1714/1714 tests passed".
 * tests/test-framework.js records every error until runAll() starts and
 * reports each as a failed test; this runs the real runner on two fixture
 * pages (tests/fixtures/load-errors/):
 *   §1  runner-broken.html: a SyntaxError, an exception inside describe() and
 *       a missing file, beside a file that loads. The run exits 1 and names
 *       all three files, the line of the first two, and the suite of the second.
 *   §2  runner-clean.html: only the file that loads. The run exits 0.
 *
 *   node tests/e2e/unit-runner-load-errors.mjs
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const RUNNER = path.join(__dirname, 'run-unit-tests.mjs');

let fails = 0;
const check = (c, m, extra) => {
    console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : '  ' + JSON.stringify(extra)));
    if (!c) fails++;
};

function runOn(page) {
    return new Promise((resolve, reject) => {
        // HEADED/DPR from the caller's environment would change the run, not what it reports.
        const env = { ...process.env };
        delete env.HEADED;
        const proc = spawn(process.execPath, [RUNNER, `--page=${page}`], { cwd: repoRoot, env });
        let out = '';
        proc.stdout.on('data', d => { out += d; });
        proc.stderr.on('data', d => { out += d; });
        const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error(`run-unit-tests.mjs on ${page} took over 120 s\n${out}`)); }, 120000);
        proc.on('error', reject);
        proc.on('close', code => { clearTimeout(timer); resolve({ code, out }); });
    });
}

console.log('§1 a page whose test files fail to load');
{
    const { code, out } = await runOn('tests/fixtures/load-errors/runner-broken.html');
    check(code === 1, 'the run exits 1', { code, out });
    const block = out.split('Test files that failed to load:')[1] || '';
    check(block !== '', 'it lists the test files that failed to load', out);
    const line = name => block.split('\n').find(l => l.includes(name)) || '';
    check(/syntax-error\.js: .*SyntaxError.*:6:\d+/.test(line('syntax-error.js')),
        'syntax-error.js: SyntaxError at line 6', line('syntax-error.js'));
    check(/describe-throws\.js: Error: thrown at describe time:4:\d+ \(in describe "load-errors fixture: describe throws"\)/.test(line('describe-throws.js')),
        'describe-throws.js: the error, its line and its suite', block);
    check(/missing\.js: the script could not be loaded/.test(line('missing.js')),
        'missing.js: could not be loaded', line('missing.js'));
    check(!line('good.js'), 'good.js is not listed', block);
    // Also failed tests in the page's own count, so a person opening the page sees them.
    check(/Summary element: 2\/5 tests passed \(3 failed\)/.test(out),
        'the summary counts each file as a failed test (2/5 passed, 3 failed)', out.match(/Summary element:.*/)?.[0]);
}

console.log('§2 a page whose test files all load');
{
    const { code, out } = await runOn('tests/fixtures/load-errors/runner-clean.html');
    check(code === 0, 'the run exits 0', { code, out });
    check(!out.includes('failed to load'), 'it lists no file', out);
    check(/Summary element: 1\/1 tests passed/.test(out), 'the summary reads 1/1 passed', out.match(/Summary element:.*/)?.[0]);
}

console.log(fails ? `\n${fails} check(s) FAILED` : '\nall checks passed');
process.exit(fails ? 1 : 0);
