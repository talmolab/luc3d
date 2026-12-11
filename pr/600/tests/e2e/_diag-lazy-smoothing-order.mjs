/**
 * _diag-lazy-smoothing-order.mjs — investigation tool, not a test. Opens a
 * project lazily, runs Smooth ▸ All frames (adaptive) from each group's
 * pre-smoothing 3D in several variants, and dumps each result (one row of 3
 * per node, in the file's /session_data/points_3d order) to OUT_DIR:
 *   asis.f64   — as the app runs it (released members read from the store)
 *   hydrate.f64 — store reads off: every frame's members hydrated instead
 *   camorder.f64 — each group's members re-ordered to the session's camera order
 *   source.f64 — the pre-smoothing 3D (to check the row order)
 *
 *   PROJECT=<.slp> OUT_DIR=<dir> node tests/e2e/_diag-lazy-smoothing-order.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROJECT = process.env.PROJECT, OUT = process.env.OUT_DIR;
if (!PROJECT || !OUT) { console.error('set PROJECT and OUT_DIR'); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
const log = (m) => process.stdout.write(m + '\n');

const server = await startServer(repoRoot);
const browser = await launchBrowser({ headless: true });
try {
    const page = await browser.newPage();
    page.on('pageerror', e => log('[pageerror] ' + String(e).slice(0, 300)));
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.SleapIO, null, { timeout: 60000 });
    await page.evaluate(() => {
        setInterval(() => {
            for (const b of Array.from(document.querySelectorAll('button'))) {
                const t = b.textContent.trim();
                if ((t === 'Continue' || t.startsWith('Skip') || t === 'Later') && b.offsetParent !== null) b.click();
            }
        }, 250);
        const inp = document.createElement('input');
        inp.type = 'file'; inp.id = '__projPicker'; inp.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(inp);
    });
    await page.setInputFiles('#__projPicker', PROJECT);
    await page.evaluate(() => {
        window.__load = { done: false, err: null };
        import('/loading/session-loader.js').then(sl =>
            sl.handleLoadProjectSlpLazy(document.getElementById('__projPicker').files[0])
                .then(() => { window.__load.done = true; })
                .catch(e => { window.__load.err = String(e && e.stack || e).slice(0, 400); }));
    });
    await page.waitForFunction(() => window.__load.done || window.__load.err, null, { timeout: 900000, polling: 1000 });
    await page.waitForTimeout(1500);

    const dump = async (name, variant) => {
        const b64 = await page.evaluate(async (variant) => {
            const TS = await import('/pose/temporal-smoothing.js');
            const pd = await import('/pose/pose-data.js');
            const s = window.__lucid.state.session;
            const loader = s.lazyLoader;
            const saved = loader && loader.storeRowPoints;
            const groupsInOrder = () => {
                const out = [];
                for (const f of [...s.instanceGroups.keys()].sort((a, b) => a - b)) {
                    for (const g of s.instanceGroups.get(f) || []) if (g && g.points3d) out.push(g);
                }
                return out;
            };
            let info = '';
            if (variant === 'source') {
                // nothing to run
            } else {
                if (variant === 'hydrate' && loader) loader.storeRowPoints = undefined;
                if (variant === 'camorder') {
                    const order = s.cameras.map(c => c.name);
                    let moved = 0;
                    for (const g of groupsInOrder()) {
                        const before = [...g.instances.keys()].join(',');
                        const entries = [...g.instances.entries()].sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
                        g.instances.clear();
                        for (const [k, v] of entries) g.instances.set(k, v);
                        if ([...g.instances.keys()].join(',') !== before) moved++;
                    }
                    info = 'groups re-ordered: ' + moved;
                }
                const r = await TS.smoothSessionAsync(s, { smoothingMethod: 1 });
                info += ' ran ' + JSON.stringify({ frames: r.frames, nodes: r.nodes, points: r.points, fallback: r.fallbackPoints });
                if (loader) loader.storeRowPoints = saved;
            }
            const gs = groupsInOrder();
            let n = 0;
            for (const g of gs) n += pd.points3dNodeCount(g.points3d) * 3;
            const all = new Float64Array(n);
            let o = 0;
            for (const g of gs) {
                const src = variant === 'source' ? (pd.unsmoothedPoints3d(g.points3d) || g.points3d) : g.points3d;
                const c = pd.points3dNodeCount(g.points3d);
                for (let k = 0; k < c; k++) { all[o++] = src[k * 3]; all[o++] = src[k * 3 + 1]; all[o++] = src[k * 3 + 2]; }
            }
            // first group's member order, for the log
            const order0 = gs.length ? [...gs[0].instances.keys()].join(',') : '';
            const u8 = new Uint8Array(all.buffer);
            let bin = '';
            for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
            window.__lastInfo = info + ' | groups ' + gs.length + ' | first group order ' + order0
                + ' | cameras ' + s.cameras.map(c => c.name).join(',');
            return btoa(bin);
        }, variant);
        fs.writeFileSync(path.join(OUT, name + '.f64'), Buffer.from(b64, 'base64'));
        log(name + ': ' + await page.evaluate(() => window.__lastInfo));
    };
    if (process.env.PROBE) {
        // PROBE=<identity index>,<node>,<frame>: covariances in member order and
        // camera order, the gate distance from the frame to each neighbour, and
        // the half-width each order gives the frame.
        const [pi, pk, pf] = process.env.PROBE.split(',').map(Number);
        const rep = await page.evaluate(async ({ pi, pk, pf }) => {
            const AT = await import('/pose/adaptive-temporal-averaging.js');
            const TC = await import('/pose/triangulation-core.js');
            const pd = await import('/pose/pose-data.js');
            const s = window.__lucid.state.session;
            const id = s.identities[pi].id;
            const camsOrder = s.cameras.filter(c => TC.cameraIncludedInSolves(c.name));
            const thr = TC.solveReprojErrorThreshold();
            const H = 15, T = 2 * H + 1, t0 = pf - H;
            const x = new Float64Array(T * 3).fill(NaN);
            const covM = new Float64Array(T * 6).fill(NaN), covC = new Float64Array(T * 6).fill(NaN);
            const views = (g, f, order) => {
                const list = order ? camsOrder.map(c => [c, g.instances.get(c.name)]).filter(e => e[1])
                    : [...g.instances].map(([cn, m]) => [camsOrder.find(c => c.name === cn), m]).filter(e => e[0]);
                const vc = [], us = new Float64Array(16), vs = new Float64Array(16); let n = 0;
                for (const [c, m] of list) {
                    if (m.nulledNodes && m.nulledNodes.has(pk)) continue;
                    let u, v;
                    if (m._lazy2d) {
                        const r = s.lazyLoader.storeRowPoints(c.name, f, m._rawInstIndex);
                        if (!r || !(r.start + pk < r.end)) continue;
                        u = Number(r.x[r.start + pk]); v = Number(r.y[r.start + pk]);
                    } else { if (!m.hasPoint(pk)) continue; u = m.getX(pk); v = m.getY(pk); }
                    if (Number.isNaN(u) || !Number.isFinite(v)) continue;
                    vc.push(c); us[n] = u; vs[n] = v; n++;
                }
                return { vc, us, vs, n };
            };
            const rows = [];
            for (let i = 0; i < T; i++) {
                const f = t0 + i;
                const g = (s.instanceGroups.get(f) || []).find(g => g && g.points3d && g.identityId === id);
                if (!g) continue;
                const src = pd.unsmoothedPoints3d(g.points3d) || g.points3d;
                const p = [src[pk * 3], src[pk * 3 + 1], src[pk * 3 + 2]];
                if (!Number.isFinite(p[0])) continue;
                x.set(p, i * 3);
                for (const [order, cov] of [[false, covM], [true, covC]]) {
                    const w = views(g, f, order);
                    AT.dltPointCovarianceInto(p, w.vc, w.us, w.vs, w.n, { reprojErrorThreshold: thr }, cov, i * 6);
                }
                rows.push({ f, z: p[2], order: [...g.instances.keys()].join(','),
                    covM: Array.from(covM.subarray(i * 6, i * 6 + 6)), covC: Array.from(covC.subarray(i * 6, i * 6 + 6)) });
            }
            const gate = (cov, t, u) => {
                const S = [0, 1, 2, 3, 4, 5].map(j => cov[t * 6 + j] + cov[u * 6 + j]);
                const [a, b, d, e, f, g] = S;
                const A = e * g - f * f, B = d * f - b * g, C = b * f - d * e, det = a * A + b * B + d * C;
                const dx = x[u * 3] - x[t * 3], dy = x[u * 3 + 1] - x[t * 3 + 1], dz = x[u * 3 + 2] - x[t * 3 + 2];
                const q = dx * (A * dx + B * dy + C * dz) + dy * (B * dx + (a * g - d * d) * dy + (b * d - a * f) * dz)
                    + dz * (C * dx + (b * d - a * f) * dy + (a * e - b * b) * dz);
                return q / det;
            };
            for (const r of rows) {
                const i = r.f - t0;
                r.gateM = gate(covM, H, i); r.gateC = gate(covC, H, i);
            }
            const half = (cov) => { const out = new Float64Array(T * 3), h = new Int32Array(T);
                AT.ataSmoothSeriesInto(x, cov, T, { k: 3, hmax: H, from: H, to: H + 1 }, out, h);
                return { h: h[H], z: out[H * 3 + 2] }; };
            return { rows, memberOrder: half(covM), cameraOrder: half(covC) };
        }, { pi, pk, pf });
        log(JSON.stringify(rep, null, 1));
        if (process.env.PROBE_ONLY) { await browser.close(); server.close(); process.exit(0); }
    }
    await dump('source', 'source');
    await dump('asis', 'asis');
    await dump('hydrate', 'hydrate');
    await dump('camorder', 'camorder');
} finally {
    await browser.close();
    server.close();
}
