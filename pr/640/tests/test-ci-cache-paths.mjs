/**
 * test-ci-cache-paths.mjs — every folder the workflows hand to `actions/cache` is
 * one it accepts, and the e2e tests' downloads are cached where the tests keep them.
 *
 * actions/cache refuses a path with a `.` or `..` part ("Invalid pattern …
 * Relative pathing '.' and '..' is not allowed"), but only as a warning at the end
 * of the job, which stays green. From talmolab/luc3d#463 the e2e downloads had such
 * a path, so nothing was ever kept: every shard fetched three.js, dockview and the
 * image model live, and on 27 December 2026 a bad moment at jsdelivr failed `main`.
 *
 * The workflows are read line by line: the Node suite has no YAML reader (CI runs
 * it before any `npm install`).
 *
 * Run:  node tests/test-ci-cache-paths.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKFLOWS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows');

let passed = 0, failed = 0;
function check(ok, m) {
    if (ok) passed++;
    else { failed++; console.error('  ✗ ' + m); }
}

const indentOf = (line) => line.length - line.trimStart().length;

/** The path patterns of every actions/cache step of a workflow, with `${{ env.X }}` and the workspace filled in. */
function cachePaths(text) {
    const lines = text.split('\n').filter(l => l.trim() && !l.trim().startsWith('#'));
    const env = {};
    for (const l of lines) { const m = /^\s+([A-Z][A-Z0-9_]*):\s*(\S.*)$/.exec(l); if (m) env[m[1]] = m[2].trim(); }
    const fill = (v) => v.replace(/\$\{\{\s*env\.(\w+)\s*\}\}/g, (all, name) => (name in env ? env[name] : all))
        .replace(/\$\{\{\s*github\.workspace\s*\}\}/g, '/home/runner/work/repo/repo');
    const found = [];
    lines.forEach((l, i) => {
        if (!/uses:\s*actions\/cache(\/(restore|save))?@/.test(l)) return;
        const step = indentOf(l) - (l.trimStart().startsWith('- ') ? 0 : 2);   // the step's `-`
        for (let k = i + 1; k < lines.length && indentOf(lines[k]) > step; k++) {
            const m = /^\s+path:\s*(.*)$/.exec(lines[k]);
            if (!m) continue;
            if (!/^[|>]/.test(m[1])) { found.push(m[1]); break; }
            for (let j = k + 1; j < lines.length && indentOf(lines[j]) > indentOf(lines[k]); j++) found.push(lines[j].trim());
            break;
        }
    });
    return { env, paths: found.map(fill) };
}

/** actions/cache's own rule (`@actions/glob`): no `..` part, and `.` only as the first one. */
const accepted = (pattern) => pattern.replace(/^!+/, '').split('/').every((part, i) => part !== '..' && (part !== '.' || i === 0));

// The reader and the rule, on a workflow with the old path.
const old = cachePaths(['env:', '  STORE: ${{ github.workspace }}/../store', 'jobs:', '  a:', '    steps:',
    '      - name: One', '        uses: actions/cache@v6', '        with:', '          path: ${{ env.STORE }}', '          key: k',
    '      - uses: actions/cache@v6', '        with:', '          key: k', '          path: |', '            ~/debs/*', '            !~/debs/x', '      - run: echo'].join('\n')).paths;
check(JSON.stringify(old) === JSON.stringify(['/home/runner/work/repo/repo/../store', '~/debs/*', '!~/debs/x']), 'reads one path and a list of them (got ' + JSON.stringify(old) + ')');
check(!accepted(old[0]) && accepted(old[1]) && accepted(old[2]), 'refuses a path with `..`, takes the others');

let steps = 0;
for (const file of readdirSync(WORKFLOWS).filter(f => /\.ya?ml$/.test(f))) {
    const { paths } = cachePaths(readFileSync(path.join(WORKFLOWS, file), 'utf8'));
    steps += paths.length;
    for (const p of paths) {
        check(accepted(p), `${file}: actions/cache refuses the path ${p} (a \`.\` or \`..\` part), so nothing would be kept`);
        check(!p.includes('${{'), `${file}: the cached path ${p} has a value this test can't read`);
    }
}
check(steps >= 3, `found the cache steps (${steps} paths)`);

// The folder the tests write to (`cacheDir`, tests/e2e/lib/harness.mjs) is the one that is kept.
const { env, paths } = cachePaths(readFileSync(path.join(WORKFLOWS, 'tests.yml'), 'utf8'));
const folder = env.LUC3D_E2E_CACHE || '';
check(path.posix.isAbsolute(folder), `LUC3D_E2E_CACHE is an absolute path: Node does not expand ~ (got ${folder || 'nothing'})`);
check(paths.some(p => p === folder || p === folder + '/*'), 'tests.yml caches the folder in LUC3D_E2E_CACHE');

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
