/**
 * pose-pick-keys.mjs — keys 1–9 and the backtick pick a pose, as in SLEAP 1.6.5.
 *
 * SLEAP 1.6.5's video player selects the Nth pose it draws on a number key and
 * the next pose on the backtick (Go ▸ Select Next Instance), wrapping from the
 * last to the first; a number past the last pose selects nothing. LUC3D does
 * the same in the view under the pointer (else the active one), through the
 * selection a click makes, so the dashed box and the dimming follow. Its old
 * bare-digit binding, Assign identity, moved to Alt+1–9 (the owner's choice).
 *
 * Real key presses on the real app, two cameras on frame 0:
 *   camA: group A (user), group B (predicted), one ungrouped user pose;
 *   camB: group B only.
 * Checks:
 *   1. pointer over camA: 1 picks A, 2 picks B, and 2 assigns no identity to A
 *      (it used to swap A's and B's identities);
 *   2. 3 picks the ungrouped pose (as a click does: it joins the grouping
 *      selection); 4 (past the last pose) changes nothing;
 *   3. ` goes from the last pose back to A, then to B;
 *   4. with Predictions hidden, 2 picks the ungrouped pose (B is not drawn);
 *   5. pointer over camB: 1 picks B, the only pose there;
 *   6. Alt+2 on the selected pose assigns identity 2 (the moved binding);
 *   7. typing a digit in a text field picks nothing;
 *   8. the catalog lists the ten keys as rebindable, and a rebinding works;
 *   9. in Edit Group mode (where a click edits the group) a key picks nothing.
 *
 * Run: node tests/e2e/pose-pick-keys.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

const server = await startServer(repoRoot);
const PORT = server.port;
let browser;

try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + String(e).slice(0, 300)));
    page.on('console', m => { if (m.type() === 'error') errs.push('console.error: ' + m.text().slice(0, 300)); });

    await page.goto(`http://localhost:${PORT}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, null, { timeout: 30000 });

    await page.evaluate(async () => {
        const base = document.baseURI;
        const pd = await import(new URL('pose/pose-data.js', base).href);
        const AS = await import(new URL('ui/app-state.js', base).href);
        const sp = await import(new URL('ui/sessions-panes.js', base).href);
        const R = await import(new URL('ui/rendering.js', base).href);
        const { Camera, Session, Skeleton, FrameGroup, Instance, InstanceGroup } = pd;

        const K = [[600, 0, 320], [0, 600, 240], [0, 0, 1]];
        const cams = ['camA', 'camB'].map((n, i) =>
            new Camera(n, K, [0, 0, 0, 0, 0], [0, 0.2 * i, 0], [20 * i, 0, 0], [640, 480]));
        const session = new Session(cams, new Skeleton('sk', ['head', 'tail'], [[0, 1]]),
            ['track_0', 'track_1'], 'S1');
        const idA = session.addIdentity('animal_A');
        const idB = session.addIdentity('animal_B');
        const fg = new FrameGroup(0);
        session.addFrameGroup(fg);
        const add = (g, cam, inst) => { g.addInstance(cam, inst); fg.addInstance(cam, inst); };
        const gA = new InstanceGroup(1, idA.id);
        add(gA, 'camA', new Instance([[120, 120], [180, 160]], 0, 'user', 1));
        const gB = new InstanceGroup(2, idB.id);
        add(gB, 'camA', new Instance([[320, 120], [380, 160]], 1, 'predicted', 0.9));
        add(gB, 'camB', new Instance([[300, 300], [360, 340]], 1, 'predicted', 0.9));
        session.instanceGroups.set(0, [gA, gB]);
        const ul = session.addUnlinkedInstance(0, 'camA', new Instance([[480, 300], [540, 340]], 0, 'user', 1));

        AS.state.sessions = [session];
        AS.state.activeSessionIdx = 0;
        AS.state.session = session;
        AS.state.totalFrames = 1;
        AS.state.currentFrame = 0;
        AS.state.views = cams.map(c => ({ name: c.name, videoWidth: 640, videoHeight: 480, canvas: null }));
        AS.state.videoFiles = cams.map(c => ({ name: c.name, assignedCamera: c.name }));
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();
        window.__t = { gA, gB, ul, idA, idB, R, AS };
        window.__sel = () => {
            const im = AS.interactionManager;
            const g = im.selectedInstanceGroup;
            return {
                group: g === gA ? 'A' : g === gB ? 'B' : g ? 'other' : null,
                unlinked: im.selectedUnlinked ? (im.selectedUnlinked === ul ? 'ul' : 'other') : null,
                assign: im.assignmentSelection.map(u => (u === ul ? 'ul' : 'other')).join(','),
                idOfA: session.getIdentity(gA.identityId) ? session.getIdentity(gA.identityId).name : null,
                idOfB: session.getIdentity(gB.identityId) ? session.getIdentity(gB.identityId).name : null,
            };
        };
    });
    await page.waitForFunction(
        () => window.__lucid.state.views.every(v => !!v.overlayCanvas), null, { timeout: 30000 });
    await page.evaluate(() => window.__t.R.drawAllOverlays(0));

    // Put the pointer over a view, on an empty spot near its top-left corner.
    const hover = async (viewName) => {
        const [x, y] = await page.evaluate((vn) => {
            const v = window.__lucid.state.views.find(x => x.name === vn);
            const r = v.overlayCanvas.getBoundingClientRect();
            return [r.left + r.width * 0.05, r.top + r.height * 0.05];
        }, viewName);
        await page.mouse.move(x - 2, y - 2);
        await page.mouse.move(x, y);
    };
    const sel = () => page.evaluate(() => window.__sel());
    const press = async (k) => { await page.keyboard.press(k); await page.waitForTimeout(30); };

    // 1 — numbers in camA.
    await hover('camA');
    await press('1');
    let s = await sel();
    check(s.group === 'A', `1 over camA picks group A (got ${JSON.stringify(s)})`);
    await press('2');
    s = await sel();
    check(s.group === 'B', `2 picks group B, the grouped prediction (got ${s.group})`);
    check(s.idOfA === 'animal_A' && s.idOfB === 'animal_B',
        `2 assigns no identity: A is animal_A, B animal_B (got ${s.idOfA}, ${s.idOfB})`);

    // 2 — the ungrouped pose; past the last pose.
    await press('3');
    s = await sel();
    check(s.group === null && s.unlinked === 'ul' && s.assign === 'ul',
        `3 picks the ungrouped pose, in the grouping selection as a click puts it (got ${JSON.stringify(s)})`);
    await press('4');
    s = await sel();
    check(s.unlinked === 'ul' && s.group === null, `4, past the last pose, changes nothing (got ${JSON.stringify(s)})`);
    await press('3');
    s = await sel();
    check(s.assign === 'ul', `3 again keeps it selected, never toggles it off (got ${s.assign})`);

    // 3 — backtick wraps.
    await press('Backquote');
    s = await sel();
    check(s.group === 'A' && s.unlinked === null && s.assign === '',
        `\` after the last pose goes back to A (got ${JSON.stringify(s)})`);
    await press('Backquote');
    s = await sel();
    check(s.group === 'B', `\` again: B (got ${s.group})`);

    // 4 — Predictions hidden: B is not drawn, so not counted.
    await page.evaluate(() => {
        const cb = document.getElementById('visPredicted');
        cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await press('1');
    await press('2');
    s = await sel();
    check(s.unlinked === 'ul' && s.group === null,
        `with Predictions hidden, 2 picks the ungrouped pose (got ${JSON.stringify(s)})`);
    await page.evaluate(() => {
        const cb = document.getElementById('visPredicted');
        cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // 5 — camB numbers its own poses.
    await hover('camB');
    await press('1');
    s = await sel();
    check(s.group === 'B', `1 over camB picks B, the only pose there (got ${JSON.stringify(s)})`);

    // 6 — Alt+2 assigns identity 2 (animal_B) to the selected pose.
    await hover('camA');
    await press('1');
    await press('Alt+Digit2');
    s = await sel();
    check(s.idOfA === 'animal_B', `Alt+2 gives the selected pose (A) identity 2 (got ${s.idOfA})`);
    check(s.group === 'A', `and leaves the selection on it (got ${s.group})`);

    // 7 — digits typed in a text field.
    await press('Backquote');   // B
    await page.evaluate(() => {
        const t = document.createElement('input');
        t.id = '__poseKeyField'; document.body.appendChild(t); t.focus();
    });
    await press('1');
    s = await sel();
    check(s.group === 'B', `typing 1 in a text field picks nothing (got ${s.group})`);
    await page.evaluate(() => { const t = document.getElementById('__poseKeyField'); t.blur(); t.remove(); });

    // 8 — catalog entries, and a rebinding.
    const cat = await page.evaluate(async () => {
        const S = await import(new URL('ui/settings.js', document.baseURI).href);
        const acts = S.getActions();
        const want = ['selectPose1', 'selectPose2', 'selectPose3', 'selectPose4', 'selectPose5',
            'selectPose6', 'selectPose7', 'selectPose8', 'selectPose9', 'selectNextPose'];
        const found = want.map(id => acts.find(a => a.id === id));
        S.applyBindings({ selectPose2: 'Shift+w' });
        return {
            ok: found.every(a => a && a.editable && a.dispatched),
            bindings: found.map(a => a && a.binding).join(' '),
            identity: (acts.find(a => a.id === 'assignIdentity') || {}).binding,
        };
    });
    check(cat.ok, 'the ten keys are rebindable catalog actions');
    check(cat.bindings === '1 2 3 4 5 6 7 8 9 `', `their keys are 1–9 and \` (got ${cat.bindings})`);
    check(cat.identity === 'Alt+1 – 9', `Assign identity lists Alt+1 – 9 (got ${cat.identity})`);
    await press('1');
    await press('Shift+KeyW');
    s = await sel();
    check(s.group === 'B', `rebound to Shift+W, it picks pose 2 (got ${s.group})`);
    await press('1');
    await press('2');
    s = await sel();
    check(s.group === 'A', `and 2 no longer does (got ${s.group})`);
    await page.evaluate(async () => {
        const S = await import(new URL('ui/settings.js', document.baseURI).href);
        S.resetBindings();
    });

    // 9 — Edit Group mode.
    await press('1');
    await page.evaluate(() => window.__t.AS.interactionManager.setEditGroupMode(true, window.__t.gA));
    await press('2');
    await press('Backquote');
    s = await sel();
    check(s.group === 'A', `in Edit Group mode 2 and \` pick nothing (got ${s.group})`);
    await page.evaluate(() => window.__t.AS.interactionManager.setEditGroupMode(false));

    check(errs.length === 0, `no page errors (got ${errs.length}${errs.length ? ': ' + errs[0] : ''})`);
} catch (e) {
    console.error(e);
    fails++;
} finally {
    if (browser) await browser.close().catch(() => {});
    server.kill();
}

console.log(fails ? `\nFAIL (${fails})` : '\nPASS');
process.exit(fails ? 1 : 0);
