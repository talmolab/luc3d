/**
 * server-revalidation-browser.mjs — a real browser must run the module on disk
 * when checkouts take turns serving the same localhost port, whether or not they
 * have server.py's ETag-only revalidation. Every `tauri dev` shares one WebKit
 * cache, so a module cached from one checkout is revalidated against another.
 *
 *   A. the fixed server.py serves m.js, then an UNFIXED server (the stdlib
 *      handler, which every server.py before the fix is) serves an OLDER m.js
 *      with different bytes on the same port: the reload runs the file on disk,
 *      and the browser had no date to send (server.py sends no Last-Modified).
 *   B. the reverse: the unfixed server first, then server.py with an older file
 *      (server.py ignores If-Modified-Since).
 *   C. server.py on both sides, file unchanged: the reload is still a cheap 304.
 *
 * Statuses and the validators the browser sent are read from the servers' own
 * logs (a revalidated 304 looks different in each browser's devtools), and
 * correctness from what the page ran.
 *
 *   node tests/e2e/server-revalidation-browser.mjs
 *   BROWSER=webkit node tests/e2e/server-revalidation-browser.mjs
 */
import playwright from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PY = process.platform === 'win32' ? 'py' : 'python3';
const BROWSER = process.env.BROWSER || 'chromium';

let passed = 0, failed = 0; const failures = [];
function ok(c, m) { if (c) passed++; else { failed++; failures.push(m); console.error('  ✗ ' + m); } }
function group(n) { console.log('\n• ' + n); }

const freePort = () => new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-reval-browser-'));
fs.writeFileSync(path.join(tmp, 'index.html'),
    '<!doctype html><script type="module">import { v } from "./m.js"; document.title = v;</script>\n');
const writeModule = (value, mtime) => {
    const p = path.join(tmp, 'm.js');
    fs.writeFileSync(p, `export const v = '${value}';\n`);
    if (mtime) fs.utimesSync(p, mtime, mtime);
};
const OLD_MTIME = new Date('2020-01-01T00:00:00Z');

// The server.py of a checkout without the fix: the stdlib handler's send_head
// (304 when If-Modified-Since is not older than the file, unless If-None-Match
// is present), threaded + HTTP/1.1 like server.py, logging the validators sent.
const UNFIXED = [
    'import sys',
    'from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer',
    'class H(SimpleHTTPRequestHandler):',
    '    protocol_version = "HTTP/1.1"',
    '    def send_head(self):',
    '        sys.stderr.write("COND %s inm=%d ims=%d\\n" % (self.path,',
    '            "If-None-Match" in self.headers, "If-Modified-Since" in self.headers))',
    '        return super().send_head()',
    'ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()',
].join('\n');

const alive = (p) => p.exitCode === null && p.signalCode === null;
async function serve(kind, port) {
    const args = kind === 'fixed'
        ? [path.join(ROOT, 'server.py'), String(port)]
        : ['-c', UNFIXED, String(port)];
    const proc = spawn(PY, args, { cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'] });
    proc.log = '';
    proc.stdout.on('data', d => { proc.log += d; });
    proc.stderr.on('data', d => { proc.log += d; });
    for (let i = 0; i < 150 && alive(proc); i++) {
        try { await (await fetch(`http://127.0.0.1:${port}/index.html`)).arrayBuffer(); return proc; }
        catch { await new Promise(r => setTimeout(r, 100)); }
    }
    throw new Error(`${kind} server on ${port} never came up:\n${proc.log}`);
}
async function stop(proc) {
    if (!alive(proc)) return;
    const exited = new Promise(r => proc.once('exit', r));
    proc.kill();
    await exited;
}
// '"GET /m.js HTTP/1.1" 304 -' lines -> ['304', ...]
const moduleStatuses = (proc) => [...proc.log.matchAll(/"GET \/m\.js HTTP\/1\.[01]" (\d{3})/g)].map(m => m[1]);
// The unfixed server's 'COND /m.js inm=1 ims=0' lines -> ['inm=1 ims=0', ...]
const moduleValidators = (proc) => [...proc.log.matchAll(/COND \/m\.js (inm=\d ims=\d)/g)].map(m => m[1]);

async function titleAfter(page, action) {
    await action();
    await page.waitForFunction(() => document.title, null, { timeout: 15000 });
    return page.title();
}

const browser = await playwright[BROWSER].launch({ headless: true });
console.log('browser: ' + BROWSER + ' ' + browser.version());
const procs = new Set();
const start = async (kind, port) => { const p = await serve(kind, port); procs.add(p); return p; };

try {
    group('A. server.py, then an unfixed server with an OLDER, different m.js');
    {
        const port = await freePort();
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        let lastModified = null;
        page.on('response', r => { if (r.url().endsWith('/m.js') && lastModified === null) lastModified = r.headers()['last-modified'] ?? ''; });

        writeModule('NEW-A');
        const fixed = await start('fixed', port);
        ok(await titleAfter(page, () => page.goto(`http://127.0.0.1:${port}/`)) === 'NEW-A', 'server.py: the page runs NEW-A');
        ok(lastModified === '', `server.py sent no Last-Modified (got ${lastModified})`);
        await stop(fixed);

        writeModule('OLD-A', OLD_MTIME);
        const unfixed = await start('unfixed', port);
        const t = await titleAfter(page, () => page.reload());
        ok(t === 'OLD-A', `unfixed server: the reload runs the file on disk, OLD-A (got ${t})`);
        ok(moduleStatuses(unfixed).join() === '200', `the unfixed server answered m.js with 200 (got ${moduleStatuses(unfixed).join() || 'nothing'})`);
        const sent = moduleValidators(unfixed).join();
        console.log(`    the browser revalidated m.js with: ${sent}`);
        ok(sent === 'inm=1 ims=0', `the browser sent the ETag and no date (got ${sent})`);
        await stop(unfixed);
        await ctx.close();
    }

    group('B. an unfixed server, then server.py with an OLDER, different m.js');
    {
        const port = await freePort();
        const ctx = await browser.newContext();
        const page = await ctx.newPage();

        writeModule('NEW-B');
        const unfixed = await start('unfixed', port);
        ok(await titleAfter(page, () => page.goto(`http://127.0.0.1:${port}/`)) === 'NEW-B', 'unfixed server: the page runs NEW-B');
        await stop(unfixed);

        writeModule('OLD-B', OLD_MTIME);
        const fixed = await start('fixed', port);
        const t = await titleAfter(page, () => page.reload());
        ok(t === 'OLD-B', `server.py: the reload runs the file on disk, OLD-B (got ${t})`);
        ok(moduleStatuses(fixed).join() === '200', `server.py answered m.js with 200 (got ${moduleStatuses(fixed).join() || 'nothing'})`);
        await stop(fixed);
        await ctx.close();
    }

    group('C. server.py, file unchanged: the reload revalidates with a 304');
    {
        const port = await freePort();
        const ctx = await browser.newContext();
        const page = await ctx.newPage();

        writeModule('SAME-C');
        const fixed = await start('fixed', port);
        ok(await titleAfter(page, () => page.goto(`http://127.0.0.1:${port}/`)) === 'SAME-C', 'first load runs SAME-C');
        ok(await titleAfter(page, () => page.reload()) === 'SAME-C', 'the reload runs SAME-C');
        ok(moduleStatuses(fixed).join() === '200,304', `m.js: 200 then 304 (got ${moduleStatuses(fixed).join()})`);
        await stop(fixed);
        await ctx.close();
    }
} catch (e) {
    ok(false, `threw: ${e && e.stack || e}`);
} finally {
    for (const p of procs) await stop(p);
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${failed ? '✗ FAIL' : '✓ PASS'} — ${passed} passed, ${failed} failed`);
if (failed) { for (const f of failures) console.error('  - ' + f.split('\n')[0]); process.exit(1); }
