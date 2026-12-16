/**
 * edits-mark-unsaved.mjs — every annotation edit leaves the project unsaved,
 * and loading, playing or looking at it does not.
 *
 * "Unsaved" in LUCID is `state.isDirty`, set only by `markDirty()`
 * (import-export/save-load.js). The window's `beforeunload` handler
 * (ui/ui-wiring.js) reads it, and so does the desktop app's close / update
 * guard (`pageHasUnsavedWork` in src-tauri/js/lucid-desktop.js, which fires a
 * cancelable `beforeunload` and reads `defaultPrevented`); `markDirty()` also
 * sets the active session's own flag, which is what makes a session switch ask
 * before it evicts the session's lazy data. A handler that changes annotations
 * without calling it loses the change silently on close, reload or a session
 * switch.
 *
 * For a long time many of them did not: adding an instance (`n`, Mod+I, the
 * toolbar, Paste, a double-click on a prediction), occluding a node
 * (right-click), Group (Shift+G, the toolbar Group button), Ungroup (Shift+U,
 * the toolbar, Edit ▸ Unlink Group), Edit Group that left two or more members,
 * a click that adopts a prediction, Tracks ▸ New / Rename / Delete / Swap /
 * Propagate, and toolbar Triangulate ▸ All frames once identities exist (it
 * routes to Group by Identity) all left the project "saved".
 *
 * Driven through the real UI (keys, mouse on the overlay canvases, toolbar
 * hover menus, the menu bar, the Skeleton tab) on the demo project (synthetic
 * poses on `sample_session/`, loaded by the app's own `loadDemoSession`):
 *
 *  1. A fresh load, playback, frame stepping, visibility keys, zoom and a
 *     panel fold leave the project clean, and the unsaved-work check passes.
 *  2. Each edit (`n` x3, right-click on an ungrouped and a grouped node,
 *     Shift+G, drag, toolbar Group to ungroup and to group, Shift+U, `c`,
 *     Edit Group, identity key, Delete, double-click a prediction, Tracks ▸
 *     New / Rename / Delete Track and Propagate Tracks → IDs, a click adopting
 *     a grouped prediction, toolbar Triangulate, Skeleton ▸ Add Node), from a
 *     clean project, makes it dirty everywhere the flag
 *     shows (`state.isDirty`, the session's flag, the `•` title, the save dot)
 *     AND makes the unsaved-work check fire. Each step also asserts the edit
 *     really happened, so a step cannot pass on an earlier edit's flag.
 *     A selection click is checked NOT to dirty it.
 *  3. File ▸ Save As makes it clean; reopening the saved file through
 *     File ▸ Open Project (eager) and through the lazy project loader leaves
 *     it clean, and so does stepping and playing the reopened project.
 *
 * With the markDirty() calls this file was written against removed, every
 * "unsaved" check in (2) fails except the drag / Delete / identity / skeleton
 * baselines, which marked it before.
 *
 * Run: node tests/e2e/edits-mark-unsaved.mjs   (spawns its own http.server)
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.PORT || 8333);
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };
const J = (o) => JSON.stringify(o);
const VIEW_NAMES_ON_DISK = ['back', 'mid', 'side', 'top'];   // sample_session/*.mp4

const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: repoRoot, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 1200));

let browser;
try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('console', m => {
        if (m.type() !== 'error') return;
        const t = m.text();
        if (/Failed to load resource|net::ERR|404/.test(t)) return;
        console.log('  [console.error]', t.slice(0, 300));
    });
    // Nothing here should raise a native dialog (the reopen's video prompt is
    // an in-page overlay); a stray confirm() would hide a wrong path.
    page.on('dialog', async d => { console.log('  [unexpected dialog]', d.type(), d.message()); fails++; await d.dismiss(); });

    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });

    // ---- probes ------------------------------------------------------------
    await page.evaluate(async () => {
        const SL = await import('/import-export/save-load.js');
        window.__clean = () => SL.clearDirty();       // what a successful save calls
        window.__probe = () => {
            const s = window.__lucid.state;
            const dot = document.getElementById('saveDirtyDot');
            // The unsaved-work check, as the desktop shim's pageHasUnsavedWork
            // runs it (and as the browser does on close / reload).
            const ev = new Event('beforeunload', { cancelable: true });
            window.dispatchEvent(ev);
            return {
                state: s.isDirty === true,
                session: !!(s.session && s.session.isDirty === true),
                title: document.title.startsWith('•'),
                dot: !!(dot && dot.style.display === 'inline-block'),
                unload: ev.defaultPrevented === true,
            };
        };
        const fg = () => window.__lucid.state.session.getFrameGroup(window.__lucid.state.currentFrame);
        const groups = () => window.__lucid.state.session.instanceGroups.get(window.__lucid.state.currentFrame) || [];
        window.__unlinked = (view, type) => (fg() && fg().unlinkedInstances.get(view) || [])
            .filter(u => !type || u.instance.type === type);
        window.__groups = groups;
        // Video coords of one node of an instance in a view: an ungrouped one of
        // `type`, or the member of the frame's first group.
        window.__nodeAt = (view, where, nodeIdx) => {
            let inst = null;
            if (where === 'group') {
                const g = groups()[0];
                inst = g ? g.getInstance(view) : null;
            } else {
                const u = window.__unlinked(view, where)[0];
                inst = u ? u.instance : null;
            }
            if (!inst || !inst.hasPoint(nodeIdx)) return null;
            return [inst.getX(nodeIdx), inst.getY(nodeIdx)];
        };
        // A node of an instance in `view` that no other instance's node is
        // within 20 px of, so a click on it cannot land on a neighbour.
        // `pick`: 'predicted' (ungrouped) or 'predgroup' (an all-predicted group).
        window.__isolatedNode = (view, pick) => {
            const all = [];
            for (const u of (fg() && fg().unlinkedInstances.get(view) || [])) all.push({ inst: u.instance, ul: true });
            for (const g of groups()) { const i = g.getInstance(view); if (i) all.push({ inst: i, g }); }
            const cands = all.filter(c => pick === 'predgroup'
                ? (c.g && [...c.g.instances.values()].every(i => i.type === 'predicted'))
                : (c.ul && c.inst.type === pick));
            for (const c of cands) {
                for (let k = 0; k < c.inst.numNodes; k++) {
                    if (!c.inst.hasPoint(k)) continue;
                    const x = c.inst.getX(k), y = c.inst.getY(k);
                    let near = Infinity;
                    for (const o of all) {
                        for (let j = 0; j < o.inst.numNodes; j++) {
                            if ((o.inst === c.inst && j === k) || !o.inst.hasPoint(j)) continue;
                            near = Math.min(near, Math.hypot(o.inst.getX(j) - x, o.inst.getY(j) - y));
                        }
                    }
                    if (near > 20) return [x, y];
                }
            }
            return null;
        };
        window.__screen = (view, vx, vy) => {
            const v = window.__lucid.state.views.find(x => x.name === view);
            const c = v.canvas || v.overlayCanvas;
            const r = c.getBoundingClientRect();
            return [r.left + vx / v.videoWidth * r.width, r.top + vy / v.videoHeight * r.height];
        };
    });

    const probe = () => page.evaluate(() => window.__probe());
    const clean = () => page.evaluate(() => window.__clean());
    const dirtyEverywhere = (d) => d.state && d.session && d.title && d.dot && d.unload;
    const cleanEverywhere = (d) => !d.state && !d.session && !d.title && !d.dot && !d.unload;

    const screenOf = (view, vx, vy) => page.evaluate(([a, b, c]) => window.__screen(a, b, c), [view, vx, vy]);
    const nodeScreen = async (view, where, nodeIdx = 0) => {
        const p = await page.evaluate(([v, w, n]) => window.__nodeAt(v, w, n), [view, where, nodeIdx]);
        if (!p) throw new Error(`no ${where} node ${nodeIdx} in ${view}`);
        return screenOf(view, p[0], p[1]);
    };
    const clickNode = async (view, where, opts = {}) => {
        const [x, y] = await nodeScreen(view, where, opts.node || 0);
        await page.mouse.click(x, y, opts.button ? { button: opts.button } : undefined);
        await page.waitForTimeout(80);
    };
    const toolbarItem = async (menuId, itemId) => {
        await page.hover('#' + menuId);
        await page.click('#' + itemId);
        await page.waitForTimeout(80);
    };
    const menuItem = async (menu, itemId) => {
        await page.click(`.menu-item[data-menu="${menu}"]`);
        await page.click('#' + itemId);
        await page.waitForTimeout(80);
    };
    // The reopen asks for the videos: answer through the prompt's own
    // "Select Video Files" button with the demo's videos from disk.
    const SAMPLE_VIDEOS = VIEW_NAMES_ON_DISK.map(n => path.join(repoRoot, 'sample_session', n + '.mp4'));
    const answerVideoPrompt = async () => {
        const btn = await page.$('#videoSelectOverlay button:has-text("Select Video Files")');
        if (!btn) return false;
        const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10000 }), btn.click()]);
        await chooser.setFiles(SAMPLE_VIDEOS);
        await page.waitForTimeout(300);
        return true;
    };
    const edit = async (label, run, didIt) => {
        await clean();
        const before = await probe();
        if (!cleanEverywhere(before)) throw new Error('could not start clean: ' + J(before));
        await run();
        const happened = await didIt();
        const d = await probe();
        check(happened === true, `${label}: the edit happened (${J(happened)})`);
        check(dirtyEverywhere(d), `${label}: project unsaved and the unsaved-work check fires ${J(d)}`);
    };

    // =========================================================================
    // 1. A fresh load, playback and display changes leave it clean
    // =========================================================================
    console.log('1. load / playback / display');
    check(cleanEverywhere(await probe()), 'the empty app starts clean');

    await page.evaluate(async () => {
        await (await import('/pose/initialization.js')).loadDemoSession();
    });
    await page.waitForFunction(() => window.__lucid.state.views.length === 4 &&
        window.__lucid.state.views.every(v => v.overlayCanvas && v.overlayCanvas.getBoundingClientRect().width > 50),
    null, { timeout: 30000 });
    await page.waitForTimeout(300);
    const VIEWS = await page.evaluate(() => window.__lucid.state.views.map(v => v.name));
    check(cleanEverywhere(await probe()), `loading the demo project leaves it clean (views ${VIEWS.join(', ')})`);

    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('End');
    await page.keyboard.press('Home');
    await page.keyboard.press('Space');
    await page.waitForTimeout(600);
    await page.keyboard.press('Space');
    await page.waitForTimeout(150);
    const played = await page.evaluate(() => window.__lucid.state.currentFrame);
    for (const k of ['u', 'u', 'p', 'p', 'r', 'r']) await page.keyboard.press(k);   // visibility toggles
    await page.keyboard.press('=');
    await page.keyboard.press('-');
    await page.keyboard.press('0');
    // Fold and unfold an info-panel section from the rail.
    const rail = '#panelRail .panel-rail-btn[data-tab="tabVisibility"]';
    if (await page.$(rail)) { await page.click(rail); await page.waitForTimeout(100); await page.click(rail); }
    check(cleanEverywhere(await probe()),
        `stepping, playing (reached frame ${played}), visibility keys, zoom and a panel fold leave it clean`);
    await page.keyboard.press('Home');
    await page.waitForTimeout(300);

    // =========================================================================
    // 2. Every edit marks it unsaved
    // =========================================================================
    console.log('2. edits');
    const [A, B, C, D] = VIEWS;

    // ---- Add Instance (`n`) in three views ----
    for (const v of [A, B, C]) {
        const before = await page.evaluate((v) => window.__unlinked(v, 'user').length, v);
        await edit(`n (Add Instance) in ${v}`, async () => {
            const [x, y] = await screenOf(v, 30, 30);   // focus the view on empty canvas
            await page.mouse.click(x, y);
            await page.keyboard.press('n');
            await page.waitForTimeout(80);
        }, async () => (await page.evaluate((v) => window.__unlinked(v, 'user').length, v)) === before + 1);
    }

    // ---- right-click occludes a node of an ungrouped user instance ----
    await page.keyboard.press('Escape');
    await edit('right-click occludes an ungrouped node', async () => {
        await clickNode(A, 'user', { button: 'right', node: 1 });
    }, () => page.evaluate((v) => {
        const u = window.__unlinked(v, 'user')[0];
        return !!(u && u.instance.nulledNodes && u.instance.nulledNodes.has(1));
    }, A));

    // ---- Group with Shift+G ----
    await page.keyboard.press('Escape');
    await edit('Shift+G groups the three instances', async () => {
        await page.keyboard.press('Shift+G');          // assignment mode
        for (const v of [A, B, C]) await clickNode(v, 'user');
        await page.keyboard.press('Shift+G');          // make the group
        await page.waitForTimeout(150);
    }, () => page.evaluate(() => window.__groups().length === 1 && window.__groups()[0].instances.size === 3));

    // ---- right-click occludes a grouped node ----
    await edit('right-click occludes a grouped node', async () => {
        await clickNode(B, 'group', { button: 'right', node: 0 });
    }, () => page.evaluate((v) => {
        const g = window.__groups()[0];
        const i = g && g.getInstance(v);
        return !!(i && i.nulledNodes && i.nulledNodes.has(0));
    }, B));

    // ---- drag a grouped node (marked before this fix: the baseline) ----
    await edit('drag a grouped node', async () => {
        const [x, y] = await nodeScreen(C, 'group', 1);
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 25, y + 15, { steps: 6 });
        await page.mouse.up();
        await page.waitForTimeout(100);
    }, () => page.evaluate((v) => {
        const i = window.__groups()[0].getInstance(v);
        return !!(i && i.modified);
    }, C));

    // ---- a selection click is not an edit ----
    await clean();
    await clickNode(A, 'group');
    const sel = await page.evaluate(() => !!window.__lucid.interactionManager.selectedInstanceGroup);
    check(sel && cleanEverywhere(await probe()), 'clicking a grouped node selects it and leaves the project clean');

    // ---- toolbar Group ▾ › Group on a selected group ungroups it ----
    await edit('toolbar Group on a selected group ungroups it', async () => {
        await toolbarItem('tbGroupMenu', 'tbGroup');
    }, () => page.evaluate(() => window.__groups().length === 0));

    // ---- toolbar Group ▾ › Group, pick three, Group again: a new group ----
    await page.keyboard.press('Escape');
    await edit('toolbar Group makes a group', async () => {
        await toolbarItem('tbGroupMenu', 'tbGroup');   // assignment mode
        for (const v of [A, B, C]) await clickNode(v, 'user');
        await toolbarItem('tbGroupMenu', 'tbGroup');
        await page.waitForTimeout(150);
    }, () => page.evaluate(() => window.__groups().length === 1 && window.__groups()[0].instances.size === 3));

    // ---- Shift+U ungroups ----
    await edit('Shift+U ungroups', async () => {
        await clickNode(A, 'group');
        await page.keyboard.press('Shift+U');
        await page.waitForTimeout(100);
    }, () => page.evaluate(() => window.__groups().length === 0));

    // ---- regroup with the legacy `c` key ----
    await page.keyboard.press('Escape');
    await edit('c confirms an assignment into a group', async () => {
        await page.keyboard.press('Shift+G');
        for (const v of [A, B, C]) await clickNode(v, 'user');
        await page.keyboard.press('c');
        await page.waitForTimeout(150);
    }, () => page.evaluate(() => window.__groups().length === 1));

    // ---- Edit Group: remove one member, two stay grouped ----
    await edit('Edit Group removes a member (two stay)', async () => {
        await clickNode(A, 'group');
        await toolbarItem('tbGroupMenu', 'tbEditGroup');
        await clickNode(C, 'group');                   // remove C from the group
        await page.click('#editGroupContinue');
        await page.waitForTimeout(100);
    }, () => page.evaluate((v) => window.__groups().length === 1 && window.__groups()[0].instances.size === 2 &&
        window.__unlinked(v, 'user').length === 1, C));

    // ---- assign identity 1 to the group (marked before: baseline) ----
    await edit('Alt+1 assigns an identity', async () => {
        await clickNode(A, 'group');
        await page.keyboard.press('Alt+Digit1');   // bare 1 picks a pose (#609)
        await page.waitForTimeout(100);
    }, () => page.evaluate(() => {
        const s = window.__lucid.state.session;
        return s.identities.length >= 1 && window.__groups()[0].identityId === s.identities[0].id;
    }));

    // ---- Delete an ungrouped instance (marked before: baseline) ----
    await page.keyboard.press('Escape');
    await edit('Delete removes an ungrouped instance', async () => {
        await clickNode(C, 'user');
        await page.keyboard.press('Delete');
        await page.waitForTimeout(100);
    }, () => page.evaluate((v) => window.__unlinked(v, 'user').length === 0, C));

    // ---- double-click a prediction: a user copy ----
    await page.keyboard.press('Escape');
    const predView = await page.evaluate((vs) => vs.find(v => window.__unlinked(v, 'predicted').length > 0), VIEWS);
    const usersBefore = await page.evaluate((v) => window.__unlinked(v, 'user').length, predView);
    await edit(`double-click a prediction in ${predView} makes a user instance`, async () => {
        const [x, y] = await nodeScreen(predView, 'predicted', 0);
        await page.mouse.dblclick(x, y);
        await page.waitForTimeout(100);
    }, async () => (await page.evaluate((v) => window.__unlinked(v, 'user').length, predView)) === usersBefore + 1);

    // ---- Tracks ▸ New Track... ----
    await page.keyboard.press('Escape');
    const tracksBefore = await page.evaluate(() => window.__lucid.state.session.tracks.length);
    await edit('Tracks ▸ New Track', async () => {
        await menuItem('tracks', 'menuNewTrack');
        await page.fill('#createNameInput', 'dirty_test_track');
        await page.click('#createApply');
        await page.waitForTimeout(80);
    }, async () => (await page.evaluate(() => window.__lucid.state.session.tracks.length)) === tracksBefore + 1);

    // ---- Tracks ▸ Rename Track... / Delete Track... ----
    await edit('Tracks ▸ Rename Track', async () => {
        await menuItem('tracks', 'menuRenameTrack');
        await page.click('#renameList .rename-list-item:has-text("dirty_test_track")');
        await page.fill('#renameNameInput', 'dirty_test_renamed');
        await page.click('#renameApply');
        await page.waitForTimeout(80);
    }, () => page.evaluate(() => window.__lucid.state.session.tracks.includes('dirty_test_renamed')));
    await edit('Tracks ▸ Delete Track', async () => {
        await menuItem('tracks', 'menuDeleteTrack');
        await page.click('#deleteList .rename-list-item:has-text("dirty_test_renamed")');
        await page.click('#deleteApply');
        await page.waitForTimeout(80);
    }, () => page.evaluate(() => !window.__lucid.state.session.tracks.includes('dirty_test_renamed')));

    // ---- Tracks ▸ Propagate Tracks → IDs ----
    const trustedBefore = await page.evaluate(() => !!window.__lucid.state.session.trustTracks);
    await edit('Tracks ▸ Propagate Tracks → IDs', async () => {
        await menuItem('tracks', 'menuPropagateTracksToIds');
    }, () => page.evaluate((was) => !was && window.__lucid.state.session.trustTracks === true, trustedBefore));

    // ---- a click on a grouped prediction adopts it as a user instance ----
    await page.keyboard.press('Escape');
    const predViews = await page.evaluate((vs) => vs.filter(v => window.__isolatedNode(v, 'predicted')), VIEWS);
    check(predViews.length >= 2, `precondition: two views have a clickable prediction (${predViews.join(', ')})`);
    const clickAt = async (view, pick) => {
        const p = await page.evaluate(([v, k]) => window.__isolatedNode(v, k), [view, pick]);
        if (!p) throw new Error(`no isolated ${pick} node in ${view}`);
        const [x, y] = await screenOf(view, p[0], p[1]);
        await page.mouse.click(x, y);
        await page.waitForTimeout(80);
    };
    await page.keyboard.press('Shift+G');
    for (const v of predViews.slice(0, 2)) await clickAt(v, 'predicted');
    await page.keyboard.press('Shift+G');
    await page.waitForTimeout(150);
    const predGroupMade = await page.evaluate(() => window.__groups().some(g =>
        [...g.instances.values()].every(i => i.type === 'predicted')));
    check(predGroupMade, 'precondition: Shift+G grouped two predictions');
    await page.keyboard.press('Escape');
    await edit('a click on a grouped prediction adopts it', async () => {
        await clickAt(predViews[0], 'predgroup');
    }, () => page.evaluate(() => !window.__groups().some(g =>
        [...g.instances.values()].every(i => i.type === 'predicted'))));

    // ---- toolbar Triangulate (all frames). With identities and the DLT
    // default it regroups by identity and triangulates
    // (`groupByIdentityAndTriangulateAll`), which never marked the project.
    const triPre = await page.evaluate(async () => ({
        method: (await import('/ui/settings.js')).getDefaultTriangulationMethod(),
        identities: window.__lucid.state.session.identities.length,
    }));
    check(triPre.method === 'dlt' && triPre.identities > 0,
        `precondition: Triangulate takes the group-by-identity route (${J(triPre)})`);
    await edit('toolbar Triangulate (all frames, by identity)', async () => {
        await page.evaluate(() => { window.__statusBefore = document.getElementById('statusText').textContent; });
        await page.click('#tbTriangulateAll');
        await page.waitForFunction(() => /^Grouped \d+ identity groups/.test(
            document.getElementById('statusText').textContent || ''), null, { timeout: 60000 });
    }, () => page.evaluate(() => window.__groups().some(g => g.points3d && g.points3d.length > 0)));

    // ---- Skeleton tab: add a node (marked before: baseline) ----
    const nodesBefore = await page.evaluate(() => window.__lucid.state.session.skeleton.nodes.length);
    await edit('Skeleton ▸ Add Node', async () => {
        if (!(await page.isVisible('#nodeNameInput'))) {
            await page.click('#panelRail .panel-rail-btn[data-tab="tabSkeleton"]');
            await page.waitForTimeout(150);
        }
        await page.fill('#nodeNameInput', 'dirty_test_node');
        await page.click('#btnAddNode');
        await page.waitForTimeout(100);
        if (await page.$('#btnSkeletonEditConfirm')) await page.click('#btnSkeletonEditConfirm');
        await page.waitForTimeout(100);
    }, async () => (await page.evaluate(() => window.__lucid.state.session.skeleton.nodes.length)) === nodesBefore + 1);

    // =========================================================================
    // 3. Save makes it clean; a reopened project stays clean
    // =========================================================================
    console.log('3. save / reopen');
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
        window.__savedChunks = [];
        window.showSaveFilePicker = async () => ({
            name: 'edits-mark-unsaved.slp',
            createWritable: async () => ({
                write: async (chunk) => {
                    const data = chunk && chunk.data !== undefined ? chunk.data : chunk;
                    window.__savedChunks.push(data instanceof Uint8Array ? data.slice() : new Uint8Array(
                        data instanceof ArrayBuffer ? data : await new Blob([data]).arrayBuffer()));
                },
                close: async () => {}, abort: async () => {},
            }),
            getFile: async () => new File(window.__savedChunks, 'edits-mark-unsaved.slp'),
        });
    });
    check(dirtyEverywhere(await probe()), 'precondition: the project is unsaved before Save As');
    await menuItem('file', 'menuSaveAs');
    await page.waitForFunction(() => window.__lucid.state.isDirty === false, null, { timeout: 60000 });
    const savedBytes = await page.evaluate(() => window.__savedChunks.reduce((n, c) => n + c.byteLength, 0));
    check(savedBytes > 1000 && cleanEverywhere(await probe()), `File ▸ Save As writes the project (${savedBytes.toLocaleString('en-US')} bytes) and leaves it clean`);

    // File ▸ Open Project on the saved bytes (eager path for a small file).
    await page.evaluate(() => {
        window.__reopenFile = new File(window.__savedChunks, 'edits-mark-unsaved.slp');
        window.showOpenFilePicker = async () => [{ name: 'edits-mark-unsaved.slp', getFile: async () => window.__reopenFile }];
        window.__oldSession = window.__lucid.state.session;
    });
    await menuItem('file', 'menuLoadProject');
    let reopened = false, gaveVideos = false;
    for (let i = 0; i < 240 && !reopened; i++) {
        const st = await page.evaluate(() => ({
            prompt: !!document.getElementById('videoSelectOverlay'),
            done: window.__lucid.state.session && window.__lucid.state.session !== window.__oldSession &&
                window.__lucid.state.views.length === 4 && window.__lucid.state.totalFrames > 0,
        }));
        if (st.prompt) gaveVideos = (await answerVideoPrompt()) || gaveVideos;
        reopened = st.done;
        if (!reopened) await page.waitForTimeout(250);
    }
    await page.waitForTimeout(800);
    const reo = await page.evaluate(() => {
        const s = window.__lucid.state.session;
        let users = 0;
        for (const [, fg] of s.frameGroups) {
            for (const [, l] of fg.unlinkedInstances) users += l.filter(u => u.instance.type === 'user').length;
            for (const [, l] of fg.instances) users += l.filter(i => i.type === 'user').length;
        }
        return { users, nodes: s.skeleton.nodes.length, frames: window.__lucid.state.totalFrames };
    });
    check(reopened && gaveVideos && reo.users > 0 && reo.frames > 1,
        `File ▸ Open Project reopens the saved project with its videos (${J(reo)})`);
    check(cleanEverywhere(await probe()), 'the reopened project is clean');
    const playReopened = async () => {
        for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
        await page.keyboard.press('End');
        await page.keyboard.press('Home');
        await page.waitForTimeout(200);
        await page.keyboard.press('Space');
        await page.waitForTimeout(700);
        await page.keyboard.press('Space');
        await page.waitForTimeout(150);
        return page.evaluate(() => window.__lucid.state.currentFrame);
    };
    let at = await playReopened();
    check(at > 0 && cleanEverywhere(await probe()),
        `stepping and playing the reopened project (reached frame ${at}) leaves it clean`);

    // The lazy project loader (what a large project opens through).
    await page.evaluate(async () => {
        window.__lazyDone = false;
        const SLd = await import('/loading/session-loader.js');
        SLd.handleLoadProjectSlpLazy(window.__reopenFile).then(
            () => { window.__lazyDone = true; }, (e) => { window.__lazyDone = 'ERR ' + e; });
    });
    let lazyVideos = false;
    for (let i = 0; i < 240; i++) {
        const st = await page.evaluate(() => ({ done: window.__lazyDone, prompt: !!document.getElementById('videoSelectOverlay') }));
        if (st.prompt) lazyVideos = (await answerVideoPrompt()) || lazyVideos;
        if (st.done) break;
        await page.waitForTimeout(250);
    }
    await page.waitForFunction(() => window.__lucid.state.views.length === 4 && window.__lucid.state.totalFrames > 1,
        null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(800);
    const lazy = await page.evaluate(() => ({
        done: window.__lazyDone,
        lazy: !!(window.__lucid.state.session && window.__lucid.state.session.lazyLoader),
        frames: window.__lucid.state.totalFrames,
    }));
    check(lazy.done === true && lazy.lazy && lazyVideos && lazy.frames > 1,
        `the lazy loader reopens it with its videos (${J(lazy)})`);
    check(cleanEverywhere(await probe()), 'the lazily reopened project is clean');
    at = await playReopened();
    check(at > 0 && cleanEverywhere(await probe()),
        `stepping and playing the lazily reopened project (reached frame ${at}) leaves it clean`);

    await browser.close();
} catch (e) {
    console.log('  ✗ threw:', e && e.stack || e);
    fails++;
    if (browser) await browser.close();
} finally {
    server.kill();
}

console.log(fails ? `\n${fails} check(s) FAILED` : '\nAll checks passed');
process.exit(fails ? 1 : 0);
