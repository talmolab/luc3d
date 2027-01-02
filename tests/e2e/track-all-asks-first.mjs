/**
 * track-all-asks-first.mjs — Track All asks before it replaces identities a
 * person changed, and only then (pose/hand-identities.js,
 * ui/replace-identities-modal.js). Through the real buttons, keys and menus, on
 * two synthetic animals in three calibrated views, reading what Track All wrote:
 *   1. a first run and a second one ask nothing; nor does one after Triangulate
 *      All, Smooth, Propagate IDs → Tracks, This frame and a deleted pose;
 *   2. two identities swapped by hand (Alt+2): the button asks, saying what goes
 *      and what stays. Esc, Stop and a click beside the card leave the project
 *      exactly as it was, still saved, and app shortcuts do nothing under it. The
 *      menu's All frames and Ctrl+Shift+T ask too; a held Enter answers nothing;
 *   3. Frame range… opens that dialog, nothing replaced;
 *   4. Replace and track all runs; the poses and tracks are as before, and the
 *      next run asks nothing;
 *   5. the other ways to change identities or groups by hand each ask; the same
 *      swap taken back does not;
 *   6. a script's `trackAll()` never stops at the question;
 *   7. a project saved and reopened: it says it cannot tell, once;
 *   8. one camera (SLEAP's tracker, ui/retrack-warning.js): raw predictions and its
 *      own result ask nothing, also saved and reopened; a renamed identity and one
 *      corrected apart from its track are named in its one question, before and
 *      after a save; a script's `trackAll()` runs; a track changed by hand (the
 *      panel's menu, "(none)", Shift+2, Swap Tracks, Delete Track) asks too.
 *
 * Without the question, Track All replaced a swap over 30 frames and a renamed
 * identity with no word but "Assigned 2 identities", and Cmd+Z had nothing to undo.
 *
 * Run: node tests/e2e/track-all-asks-first.mjs   (SHOTS=<dir> keeps pictures)
 */
import { startServer, launchBrowser, repoRoot } from './lib/harness.mjs';
import { answerTrackSetup } from './fixtures/track-setup.js';

const server = await startServer(repoRoot);
let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };
const J = JSON.stringify;
const MODAL = '.replace-identities-modal';
const N = 60;

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    page.setDefaultTimeout(20000);
    const errs = [];
    page.on('pageerror', e => errs.push(String(e).slice(0, 300)));
    await answerTrackSetup(page, 2);
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });

    await page.evaluate(async (N) => {
        const pd = await import('/pose/pose-data.js');
        const AS = await import('/ui/app-state.js');
        const sp = await import('/ui/sessions-panes.js');
        const OFF = [[0, 0, 0], [2, 1, 0], [-2, 1, 0], [0, -2, 1], [1.5, 0, -1.5], [-1.5, 0, 1.5]];
        const cam = (n, r, t) => new pd.Camera(n, [[600, 0, 320], [0, 600, 240], [0, 0, 1]], [0, 0, 0, 0, 0], r, t, [640, 480]);
        const CAMS = [cam('c0', [0, 0, 0], [0, 0, 0]), cam('c1', [0, 0.35, 0], [-12, 0, 3]), cam('c2', [0.35, 0, 0], [0, -12, 3])];
        const s = new pd.Session(CAMS, new pd.Skeleton('sk', OFF.map((_, i) => 'n' + i), [[0, 1], [0, 2]]), ['track_0', 'track_1'], 'S');
        for (let f = 0; f < N; f++) {
            const fg = new pd.FrameGroup(f);
            [[-7, 0, 48], [7, 0, 48]].forEach((c, a) => CAMS.forEach(C => fg.addInstance(C.name, new pd.Instance(
                OFF.map(o => C.project([c[0] + 0.05 * f * (a ? -1 : 1) + o[0], c[1] + o[1] + 0.3 * Math.sin(f / 5 + a), c[2] + o[2]])), a, 'predicted', 1))));
            s.addFrameGroup(fg);
        }
        AS.state.sessions = [s];
        AS.state.activeSessionIdx = 0;
        AS.state.session = s;
        AS.state.totalFrames = N;
        AS.state.currentFrame = 0;
        AS.state.fps = 30;
        AS.state.triangulationResults = new Map();
        AS.state.views = CAMS.map(c => ({ name: c.name, videoWidth: 640, videoHeight: 480, canvas: null }));
        AS.state.videoFiles = CAMS.map(c => ({ name: c.name, assignedCamera: c.name }));
        sp.populateViewStrip();
        AS.paneManager.addAllViewsAsGrid();
        if (AS.timeline) { AS.timeline.setTotalFrames(N); AS.timeline.setData(s); }
        // Which identity each animal carries, frame by frame ("left" is the one that starts at x < 0,
        // told by its picture position, so it holds whatever happens to tracks and groups). Read in c1:
        // the poses deleted below are c0's.
        window.__ids = () => {
            const s = window.__lucid.state.session, runs = [];
            const nm = id => (s.getIdentity(id) || { name: '-' }).name;
            for (let f = 0; f < N; f++) {
                const gs = (s.instanceGroups.get(f) || []).filter(g => g.getInstance('c1'))
                    .sort((a, b) => a.getInstance('c1').getX(0) - b.getInstance('c1').getX(0));
                const k = gs.map(g => nm(g.identityId)).join('|'), last = runs[runs.length - 1];
                if (last && last.k === k) last.to = f; else runs.push({ k, from: f, to: f });
            }
            return s.identities.map(i => i.name).join(',') + '  ' + runs.map(r => r.from + '-' + r.to + ' ' + r.k).join('; ');
        };
        window.__poses = () => {
            const s = window.__lucid.state.session, out = [];
            for (const [f, fg] of s.frameGroups) for (const c of s.cameras) {
                const all = (fg.instances.get(c.name) || []).concat((fg.unlinkedInstances.get(c.name) || []).map(u => u.instance));
                out.push(f + c.name + all.map(i => i.trackIdx + ':' + i.toPointsArray().flat().map(v => v.toFixed(3)).join()).sort().join('/'));
            }
            return s.tracks.join() + out.join('\n');
        };
    }, N);
    await page.waitForFunction(() => window.__lucid.state.views.every(v => !!v.overlayCanvas), null, { timeout: 30000 });

    const ids = () => page.evaluate(() => window.__ids());
    /** The tracker's own result: one identity per animal throughout (which gets id_0 follows the poses' order). */
    const isTrackers = (t) => new RegExp(`^id_0,id_1  0-${N - 1} (id_0\\|id_1|id_1\\|id_0)$`).test(t);
    const poses = () => page.evaluate(() => window.__poses());
    const dirty = () => page.evaluate(() => window.__lucid.state.isDirty === true);
    const clean = () => page.evaluate(async () => (await import('/import-export/save-load.js')).clearDirty());
    const goTo = async (f) => { await page.evaluate(async (f) => (await import('/pose/initialization.js')).navigateToFrame(f), f); await page.waitForTimeout(150); };
    /** What pressing a Track All control led to: the question, or a finished run (its summary closed). */
    const outcome = async () => {
        await page.waitForSelector(MODAL + ', #trackSummaryClose', { timeout: 30000 });
        if (await page.$(MODAL)) return 'question';
        await page.click('#trackSummaryClose');
        return 'ran';
    };
    const press = async () => { await page.click('#tbTrackAll'); return outcome(); };
    /** Track All with no question, to start a check from a tracker's own result. */
    const startOver = async () => {
        await page.evaluate(async () => (await import('/pose/tracker.js')).trackAll());
        await page.click('#trackSummaryClose');
    };
    const waitStatus = async (re, act) => {
        await page.evaluate(() => { document.getElementById('statusText').textContent = ''; });
        await act();
        await page.waitForFunction(src => new RegExp(src).test(document.getElementById('statusText').textContent), re.source, { timeout: 20000 });
    };
    const menu = (id) => page.evaluate(id => document.getElementById(id).click(), id);
    /** Pick the Nth pose drawn in the first view, as the number keys do. */
    const pick = async (n) => {
        const [x, y] = await page.evaluate(() => {
            const r = window.__lucid.state.views[0].overlayCanvas.getBoundingClientRect();
            return [r.left + 8, r.top + 8];
        });
        await page.mouse.move(x, y); await page.mouse.move(x + 2, y + 2);
        await page.keyboard.press(String(n));
        await page.waitForTimeout(60);
    };
    const key = async (k) => { await page.keyboard.press(k); await page.waitForTimeout(80); };
    const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/' + name + '.png' }); };

    console.log('1. nothing by hand: no question');
    check(await press() === 'ran', 'a first Track All runs');
    const byTracker = await ids();
    check(byTracker === `id_0,id_1  0-${N - 1} id_0|id_1`, 'precondition: each animal has one identity throughout: ' + byTracker);
    check(await press() === 'ran', 'a second one runs');
    await waitStatus(/^(Triangulated|Grouped) /, () => page.click('#tbTriangulateAll'));
    await waitStatus(/^Smoothed /, () => page.click('#tbSmooth'));
    await waitStatus(/^Propagate IDs/, () => menu('menuPropagateIdsToTracks'));
    await waitStatus(/cross-view targets/, () => page.keyboard.press('Shift+T'));
    await goTo(5);
    const before = (await poses()).length;
    await pick(1); await key('Delete');
    check((await poses()).length < before, 'precondition: Delete removed a pose');
    check(await press() === 'ran', 'one after Triangulate All, Smooth, Propagate IDs → Tracks, This frame and a deleted pose runs');

    console.log('2. a swap by hand: it asks, and stopping changes nothing');
    await goTo(30);
    await pick(1); await key('Alt+Digit2');
    const swapped = `id_0,id_1  0-29 id_0|id_1; 30-${N - 1} id_1|id_0`;
    check(await ids() === swapped, 'precondition: Alt+2 on frame 31 swapped the two from there on: ' + await ids());
    await clean();
    const posesNow = await poses();
    check(await press() === 'question', 'the Track button asks');
    if (!await page.$(MODAL)) throw new Error('no question: the rest needs it. Identities now: ' + await ids());
    const q = await page.evaluate(sel => {
        const m = document.querySelector(sel);
        return { title: m.querySelector('h3').textContent, lead: m.querySelector('p').textContent,
            list: [...m.querySelectorAll('li')].map(e => e.textContent),
            buttons: [...m.querySelectorAll('button')].map(b => b.textContent), focused: document.activeElement.textContent };
    }, MODAL);
    await shot('question-by-hand');
    check(q.title === 'Replace this session’s identities?', 'title: ' + q.title);
    check(q.lead === 'You have changed identities or groups by hand once since tracking last ran.', 'it says why it asks: ' + q.lead);
    check(/^Replaced, with no undo: every identity \(id_0, id_1\), every group and its 3D\.$/.test(q.list[0]), 'what goes: ' + q.list[0]);
    check(q.list[1] === 'Kept: the 2D poses and the tracks.', 'what stays: ' + q.list[1]);
    check(J(q.buttons) === J(['Stop', 'Frame range…', 'Replace and track all']) && q.focused === 'Stop', 'buttons, Stop focused: ' + J(q.buttons));
    const predicted = () => page.evaluate(() => document.getElementById('visPredicted').checked);
    const p0 = await predicted();
    await key('p');
    check(await predicted() === p0, '`p` (Toggle Predictions) does nothing under it');
    await page.evaluate(sel => document.querySelector(sel).dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', bubbles: true })), MODAL);
    const heldEnter = await page.evaluate(() => !document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })));
    check(heldEnter && !!await page.$(MODAL), 'a held Enter presses no button');
    await key('Escape');
    check(!await page.$(MODAL) && await ids() === swapped, 'Esc: gone, the swap is still there');
    await press(); await page.click('#replaceIdentitiesStop');
    check(!await page.$(MODAL) && await ids() === swapped, 'Stop: the same');
    await press(); await page.mouse.click(20, 500);
    check(!await page.$(MODAL) && await ids() === swapped, 'a click beside the card: the same');
    check(await poses() === posesNow && !await dirty(), 'the poses are untouched and the project still counts as saved');
    await page.hover('#tbTrackAll'); await page.waitForTimeout(150);
    await page.click('#tbTrackAllFrames');
    check(await outcome() === 'question', 'Track ▾ ▸ All frames asks');
    await key('Escape');
    await page.mouse.move(800, 600);
    await page.keyboard.press('ControlOrMeta+Shift+T');
    check(await outcome() === 'question', 'Ctrl+Shift+T asks');

    console.log('3. Frame range…');
    await page.click('#replaceIdentitiesRange');
    check(await page.waitForSelector('.track-range-modal', { timeout: 5000 }).then(() => true, () => false), 'it opens the Track Frame Range dialog');
    await key('Escape');
    check(await ids() === swapped && !await dirty(), 'nothing was replaced');

    console.log('4. Replace and track all');
    await press(); await page.click('#replaceIdentitiesGo');
    check(await outcome() === 'ran' && await ids() === byTracker, 'it tracks again: the tracker\'s identities are back: ' + await ids());
    check(await poses() === posesNow, 'the 2D poses and the tracks are as they were');
    check(await press() === 'ran', 'the next Track All asks nothing');

    console.log('5. the other ways to change them by hand');
    const lead = () => page.evaluate(sel => document.querySelector(sel).querySelector('p').textContent, MODAL);
    const asks = async (what, act, times) => {
        await startOver();
        await goTo(30);
        const was = await ids();
        await act();
        const now = await ids();
        check(times ? now !== was : now === was, `${what}: precondition, identities or groups ${times ? 'changed' : 'are as they were'}: ${now}`);
        const got = await press();
        if (!times) { check(got === 'ran', `${what}: no question`); return; }
        const said = got === 'question' ? await lead() : '(no question)';
        check(said.includes(times), `${what}: asks (${said})`);
        if (got === 'question') await key('Escape');
    };
    await asks('Rename Identity', async () => {
        await menu('menuRenameIdentity'); await page.fill('#renameNameInput', 'resident'); await page.click('#renameApply');
    }, 'by hand once');
    await asks('New Identity', async () => {
        await menu('menuNewIdentity'); await page.fill('#createNameInput', 'intruder'); await page.click('#createApply');
    }, 'by hand once');
    await asks('Delete Identity', async () => { await menu('menuDeleteIdentity'); await page.click('#deleteApply'); }, 'by hand once');
    await asks('Ungroup (Shift+U)', async () => { await pick(1); await key('Shift+U'); }, 'by hand once');
    /** Click the first node of the c1 member of the group being edited; again, once it is out, to put it back. */
    const clickMember = async () => {
        const [x, y] = await page.evaluate(async () => {
            const im = (await import('/ui/app-state.js')).interactionManager;
            const inst = window.__member = im.editGroupTarget.getInstance('c1') || window.__member;
            const v = window.__lucid.state.views.find(v => v.name === 'c1'), q = (v.canvas || v.overlayCanvas).getBoundingClientRect();
            return [q.left + inst.getX(0) * q.width / v.videoWidth, q.top + inst.getY(0) * q.height / v.videoHeight];
        });
        await page.mouse.click(x, y);
        await page.waitForTimeout(100);
    };
    await asks('Edit Group, one view taken out', async () => {
        await pick(1); await menu('tbEditGroup');
        await clickMember();
        await page.click('#editGroupContinue');
    }, 'by hand once');
    await asks('...and put back', async () => {
        await pick(1); await menu('tbEditGroup');
        await clickMember();
        const without = await ids();
        await clickMember();
        check(await ids() !== without, 'Edit Group, precondition: the second click put the pose back');
        await page.click('#editGroupContinue');
        await menu('menuRenameIdentity'); await page.fill('#renameNameInput', 'resident'); await page.click('#renameApply');
    }, 'by hand 3 times');
    await asks('the panel\'s identity menu', async () => {
        const sel = page.locator('#infoPanel select').filter({ has: page.locator('option', { hasText: '(+) New Identity' }) }).first();
        const other = await sel.evaluate(e => [...e.options].map(o => o.value).find(v => /^\d+$/.test(v) && v !== e.value));
        await sel.selectOption(other); await page.waitForTimeout(100);
    }, 'by hand once');
    await asks('Shift+2 or Shift+1 on a group (its track, and its identity with it)', async () => {
        await pick(1);
        const cur = await page.evaluate(async () => (await import('/ui/app-state.js')).interactionManager.selectedInstanceGroup.identityId);
        await key(cur === 0 ? 'Shift+Digit2' : 'Shift+Digit1');
    }, 'by hand once');
    await asks('two fixes', async () => {
        await pick(1); await key('Alt+Digit2'); await goTo(40); await pick(1); await key('Alt+Digit1');
    }, 'by hand 2 times');
    await asks('a swap taken back', async () => { await pick(1); await key('Alt+Digit2'); await key('Alt+Digit1'); }, null);

    await startOver();
    await goTo(30); await pick(1); await key('Alt+Digit2');
    await page.evaluate(async () => {
        await (await import('/pose/tracker.js')).trackFrameRange(30, 59);
    });
    await goTo(30); await pick(1); await key('Alt+Digit2');
    check(await press() === 'question', 'a swap, that stretch tracked again, the same swap again: asks');
    await key('Escape');
    await page.evaluate(() => {
        window.__lucid.state.session._idSwitch = { results: {}, reviewed: new Set(['size:30:id_0:id_1']), fixes: [] };
    });
    await press();
    const goes = await page.evaluate(sel => document.querySelector(sel + ' li').textContent, MODAL);
    check(/, and the ID Switches tab’s list \(1 ticked\)\.$/.test(goes), 'rows ticked in the ID Switches tab are named among what goes: ' + goes);
    await key('Escape');

    console.log('6. a script');
    await goTo(30); await pick(1); await key('Alt+Digit2');
    const byScript = await page.evaluate(async () => (await import('/pose/tracker.js')).trackAll());
    await page.click('#trackSummaryClose');
    check(byScript.ok && isTrackers(await ids()), 'trackAll() runs to its end with a swap by hand in the session');

    console.log('7. saved and reopened');
    await pick(1); await key('Alt+Digit2'); await key('Alt+Digit1'); await key('Alt+Digit2');
    const saved = await ids();
    check(!isTrackers(saved), 'precondition: swapped by hand from frame 31: ' + saved);
    await page.evaluate(async () => {
        const io = await import('/import-export/file-io.js');
        const st = window.__lucid.state;
        const views = st.session.cameras.map(c => ({ name: c.name, videoWidth: 640, videoHeight: 480, frameCount: st.totalFrames }));
        const files = views.map(v => ({ name: v.name + '.mp4', assignedCamera: v.name, frameCount: st.totalFrames, videoWidth: 640, videoHeight: 480 }));
        const bytes = await window.SleapIO.saveSlpToBytes(io.buildSlpLabelsAllViews(st.session, views, files));
        window.__loaded = null;
        (await import('/import-export/slp-import.js')).handleLoadSlpFile(new File([bytes], 'saved.slp'))
            .then(() => { window.__loaded = 'ok'; }, e => { window.__loaded = 'ERR ' + (e && e.stack || e); });
    });
    for (let i = 0; i < 200 && !await page.evaluate(() => window.__loaded); i++) {
        if (await page.$('#videoSelectOverlay')) await page.keyboard.press('Escape');
        await page.waitForTimeout(100);
    }
    check(await page.evaluate(() => window.__loaded) === 'ok' && await ids() === saved, 'precondition: the file has the swap: ' + await ids());
    check(await press() === 'question', 'Track All asks');
    if (await page.$(MODAL)) {
        await shot('question-reopened');
        check(await lead() === 'They came with the project, and LUC3D can’t tell whether a person set or corrected them.', 'and says it cannot tell: ' + await lead());
        await page.click('#replaceIdentitiesGo');
        check(await outcome() === 'ran' && await press() === 'ran', 'once replaced, the next run asks nothing');
    }

    console.log('8. one camera');
    const one = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    one.setDefaultTimeout(20000);
    one.on('pageerror', e => errs.push('one camera: ' + String(e).slice(0, 300)));
    await answerTrackSetup(one, 2);
    await one.goto(`http://localhost:${server.port}/index.html`);
    await one.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 30000 });
    await one.evaluate(async (N) => {
        const pd = await import('/pose/pose-data.js'), AS = await import('/ui/app-state.js');
        const at = (x, y) => [[45, 0], [25, -11], [25, 11], [0, 0], [-40, 0]].map(([a, b]) => [x + a, y + b]);
        const cam = new pd.Camera('top', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
        const s = new pd.Session([cam], new pd.Skeleton('m', ['n', 'l', 'r', 'c', 't'], []), ['track_0', 'track_1'], 'one camera');
        for (let f = 0; f < N; f++) {
            s.addUnlinkedInstance(f, 'top', new pd.Instance(at(150 + 40 * Math.sin(f / 20), 120), 0, 'predicted', 0.9));
            s.addUnlinkedInstance(f, 'top', new pd.Instance(at(450 + 40 * Math.cos(f / 25), 350), 1, 'predicted', 0.9));
        }
        Object.assign(AS.state, { sessions: [s], activeSessionIdx: 0, session: s, totalFrames: N, currentFrame: 0, views: [], fps: 30 });
        if (AS.timeline) { AS.timeline.setTotalFrames(N); AS.timeline.setData(s); }
    }, N);
    /** Identity names, then which one each track has on frames 11 and 41. */
    const ids1 = () => one.evaluate(() => {
        const s = window.__lucid.state.session, cam = s.cameras[0].name;
        const on = f => [0, 1].map(t => (s.getIdentity(s.getIdentityIdForTrack(cam, t, f)) || { name: '-' }).name).join('|');
        return s.identities.map(i => i.name).join() + '  ' + on(10) + ' ' + on(40);
    });
    /** Press Track All: 'ran' (its summary closed), or what its question lists, answered with Esc or `replace`. */
    const press1 = async (replace) => {
        await one.click('#tbTrackAll');
        await one.waitForSelector(`.retrack-warning-modal, ${MODAL}, #trackSummaryClose`, { timeout: 30000 });
        if (await one.$(MODAL)) throw new Error('one camera: the several-camera question opened');
        const said = await one.evaluate(() => { const m = document.querySelector('.retrack-warning-modal');
            return m && [...m.querySelectorAll('li')].map(e => e.textContent).join('; '); });
        if (said != null && !replace) { await one.keyboard.press('Escape'); return said; }
        if (said != null) { await one.click('#retrackWarnOk'); await one.waitForSelector('#trackSummaryClose', { timeout: 30000 }); }
        await one.click('#trackSummaryClose');
        return said == null ? 'ran' : said;
    };
    const rename1 = async (name) => {
        await one.evaluate(() => document.getElementById('menuRenameIdentity').click());
        await one.fill('#renameNameInput', name); await one.click('#renameApply');
    };
    const reopen1 = async () => {
        await one.evaluate(async (N) => {
            const io = await import('/import-export/file-io.js'), s = window.__lucid.state.session;
            const v = { name: s.cameras[0].name, videoWidth: 640, videoHeight: 480, frameCount: N };
            const bytes = await window.SleapIO.saveSlpToBytes(io.buildSlpLabelsAllViews(s, [v], [Object.assign({}, v, { name: v.name + '.mp4', assignedCamera: v.name })]));
            window.__loaded = null;
            (await import('/import-export/slp-import.js')).handleLoadSlpFile(new File([bytes], 'one.slp'))
                .then(() => { window.__loaded = 'ok'; }, e => { window.__loaded = 'ERR ' + (e && e.stack || e); });
        }, N);
        for (let i = 0; i < 200 && !await one.evaluate(() => window.__loaded); i++) {
            if (await one.$('#videoSelectOverlay')) await one.keyboard.press('Escape');
            await one.waitForTimeout(100);
        }
        const loaded = await one.evaluate(() => window.__loaded);
        if (loaded !== 'ok') throw new Error('one camera: reopening failed: ' + loaded);
    };
    const own = 'id_0,id_1  id_0|id_1 id_0|id_1';
    check(await press1() === 'ran' && await ids1() === own, 'raw predictions: it runs: ' + await ids1());
    check(await press1() === 'ran', 'its own result: it runs again');
    await reopen1();
    check(await ids1() === own && await press1() === 'ran', 'its own result, saved and reopened: it runs');
    await rename1('resident');
    const q1 = await press1();
    check(q1 === 'every identity (resident, id_1), changed by hand once', 'a renamed identity: it asks: ' + q1);
    check(/^resident,id_1 /.test(await ids1()), 'Esc keeps it: ' + await ids1());
    await reopen1();
    const q2 = await press1(true);
    check(q2 === 'every identity (resident, id_1)', '…also once saved and reopened: ' + q2);
    check(await ids1() === own && await press1() === 'ran', 'replaced: the tracker\'s identities are back, and the next run asks nothing: ' + await ids1());
    await one.evaluate(async (N) => {
        window.__lucid.state.totalFrames = N;                                     // reopened without its video: no frame count, so no frame 31
        (await import('/pose/initialization.js')).navigateToFrame(30);
    }, N);
    await one.waitForTimeout(150);
    await one.evaluate(() => {                                                    // the identity menu of an ungrouped pose
        const sel = [...document.querySelectorAll('#infoPanel select')].find(s => [...s.options].some(o => /New Identity/.test(o.textContent)));
        sel.value = [...sel.options].map(o => o.value).find(v => /^\d+$/.test(v) && v !== sel.value);
        sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const apart = 'id_0,id_1  id_0|id_1 id_1|id_0';
    check(await ids1() === apart, 'precondition: two identities swapped from frame 31, their tracks left alone: ' + await ids1());
    const q3 = await press1();
    check(q3 === 'every identity (id_0, id_1), changed by hand once', 'identities corrected apart from their tracks: it asks: ' + q3);
    await reopen1();
    const q4 = await press1();
    check(await ids1() === apart && q4 === 'every identity (id_0, id_1)', '…also once saved and reopened: ' + q4);
    const script1 = await one.evaluate(async () => (await import('/pose/tracker.js')).trackAll());
    await one.click('#trackSummaryClose');
    check(script1.ok && await ids1() === own, 'trackAll() from a script runs to its end, with no question');

    const goto31 = async () => {
        await one.evaluate(async (N) => { window.__lucid.state.totalFrames = N; (await import('/pose/initialization.js')).navigateToFrame(30); }, N);
        await one.waitForTimeout(150);
    };
    /** Pick `to` in the track menu of the pose on `from`, on the frame shown. */
    const pickTrack = (from, to) => one.evaluate(([from, to]) => {
        const text = (s) => s.options[s.selectedIndex] && s.options[s.selectedIndex].textContent.trim();
        const all = [...document.querySelectorAll('#infoPanel select')], sel = all.find(s => text(s) === from);
        if (!sel) throw new Error('no track menu on ' + from + ': ' + all.map(text).join());
        sel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));         // the menu is filled when it is opened
        sel.value = [...sel.options].find(o => o.textContent.trim() === to).value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
    }, [from, to]);
    /** The tracks of frame 31's two poses, left one first. */
    const on31 = () => one.evaluate(() => { const s = window.__lucid.state.session;
        const fg = s.frameGroups.get(30), cam = s.cameras[0].name;
        return [...fg.getInstances(cam), ...fg.getUnlinkedInstances(cam).map(u => u.instance)].sort((a, b) => a.getPoint(0)[0] - b.getPoint(0)[0])
            .map(i => i.trackIdx).join(); });
    const before31 = await on31();
    /** One way to change a track: it changed, Track All asks (`n` changes) and Esc keeps it; then replace, and the next run asks nothing. */
    const asksAfter = async (what, change, n = 1) => {
        await goto31();
        await one.evaluate(async () => (await import('/import-export/save-load.js')).clearDirty());
        await change();
        check(await one.evaluate(() => window.__lucid.state.isDirty), what + ': the project has unsaved changes');
        const changed = await on31(), said = await press1();
        check(changed !== before31 && said.includes('tracks changed by hand ' + (n === 1 ? 'once' : n + ' times')) && await on31() === changed,
            what + ': it asks, and Esc keeps it: ' + before31 + ' -> ' + changed + ' · ' + said);
    };
    const replaced = async (what) => { await press1(true); check(await press1() === 'ran', what + ', replaced: the next run asks nothing'); };
    await asksAfter('the panel\'s track menu', () => pickTrack('track_0', 'track_1'));
    await reopen1();
    const q5 = await press1();
    check(q5 === 'tracks changed by hand once', '…also once saved and reopened: ' + q5);
    await asksAfter('a second change', () => pickTrack('track_0', '(none)'), 2);
    await replaced('both');
    await asksAfter('Shift+2', async () => {
        await one.evaluate(async () => {
            const AS = await import('/ui/app-state.js'), s = AS.state.session, cam = s.cameras[0].name;
            AS.interactionManager.selectedInstanceGroup = null;
            AS.interactionManager.selectedUnlinked = s.frameGroups.get(30).getUnlinkedInstances(cam).find(u => u.instance.trackIdx === 0);
        });
        await one.keyboard.press('Shift+Digit2');
    });
    await replaced('that');
    await asksAfter('Swap Tracks', async () => {
        const answers = ['1', '2', '11', '41'], answer = d => d.accept(answers.shift());
        one.on('dialog', answer);
        await one.evaluate(() => document.getElementById('menuSwapTracks').click());
        one.off('dialog', answer);
    });
    await replaced('that');
    await asksAfter('Delete Track', async () => {
        await one.evaluate(() => document.getElementById('menuDeleteTrack').click());
        await one.click('#deleteApply');
    });
    await replaced('that');
    await asksAfter('"(none)" on a grouped pose', async () => {
        await one.evaluate(async () => {
            const s = window.__lucid.state.session, cam = s.cameras[0].name;
            s.createGroupFromUnlinked(30, [s.frameGroups.get(30).getUnlinkedInstances(cam).find(u => u.instance.trackIdx === 0)]);
            (await import('/pose/initialization.js')).navigateToFrame(30);
            (await import('/ui/info-panel.js')).updateInfoPanel();
        });
        await pickTrack('track_0', '(none)');
    });
    await replaced('that');
    /** Does `act` leave the project with unsaved changes? */
    const dirties = async (what, act) => {
        await one.evaluate(async () => (await import('/import-export/save-load.js')).clearDirty());
        await act();
        check(await one.evaluate(() => window.__lucid.state.isDirty), what + ': the project has unsaved changes');
    };
    await dirties('an identity renamed', () => rename1('resident'));
    await dirties('a track created', async () => {
        await one.evaluate(() => document.getElementById('menuNewTrack').click());
        await one.fill('#createNameInput', 'visitor'); await one.click('#createApply');
    });
    check(errs.length === 0, 'no page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
} catch (e) {
    console.log('  ✗ ' + (e && e.stack || e)); fails++;
} finally {
    if (browser) await browser.close();
    server.kill();
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
