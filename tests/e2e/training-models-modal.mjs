/**
 * training-models-modal.mjs — Training ▸ Edit models… (`ui/training-models-modal.js`): the models a run trains, each
 * on its camera views with its own settings, and the panel's summary of them, on the shared two-view session
 * (cam1, cam2; 6 labelled frames each):
 *   0. No default model: a fresh panel has none ("Models · 0", one line, Edit models… on), Start is off with "Add a
 *      model to train" and the problems list is NOT a list of every view. The modal: the Models area's empty state,
 *      the side panel's placeholder, no "in no model" on the Views fold. One model, all views ▸ Continue adds one, and
 *      Start moves on to its next reason.
 *   1. The panel: one model "All views" (sleap-app's training) with both views, its settings line, the Run summary;
 *      no settings on the panel itself. Edit models… opens the modal on it ("follows every view").
 *   2. The Views table is folded; open, it lists each view's labelled frames and scrolls within a capped height.
 *   3. + New model with cam2 ticked: "Model 2" on cam2, shown in the side panel; cam2 now trains both models and
 *      gets the most specific one after training (Model 2), unless the user picks another.
 *   4. A tag's ✕ takes a view out (the model stops following every view; the footer warns about the unused view);
 *      "+ Add view" puts it back. By name is off when the views share no word.
 *   5. Hover lights cameras in the 3D view (`Viewport3D.tintCameras` focus): a model card → its views, a tag → that
 *      view; nothing hovered → the shown model's views.
 *   6. Every way out keeps the edits (the footer is Continue alone, no Cancel): ✕ hands over both models; Esc keeps
 *      a number still being typed (Side's Max Epochs); a click outside keeps a Delete; a press inside released on
 *      the scrim (selecting the name) or the reverse does not close; Continue with no edit leaves the panel's
 *      models as they were (the same objects).
 *   7. A split's new models never take an old model's id, and a config picked right after the split goes to the
 *      new model; the validation fraction survives a change of model type; a tag's ✕ by keyboard leaves focus on
 *      its card's "+ Add view".
 *   8. Deleting every model (Delete in the side panel, real clicks) leaves zero: the empty state and the placeholder,
 *      no default re-created; Continue hands over zero models (Start off again, no problems listed); + New model then
 *      shows its settings again (its name focused: a first Esc only leaves the field), and Esc keeps it.
 *   9. The Models fold: open by default, "Models" with the count, holding Start from, + New model and the cards;
 *      it folds and opens again (real clicks).
 *  10. Full Configuration over the modal: Esc closes only it, and so does a click outside it (on its scrim, where
 *      the Models modal's scrim is under it too).
 *  11. Eight views, one model per view: 30 real-mouse clicks on the cards in shuffled order at varied spots (the
 *      name, the dot, the type badge, a tag's text, the tags' empty space, the settings line, the card's padding),
 *      hovering other cards, tags and the 3D view in between, some right after typing in a side-panel field: each
 *      click selects that card and the side panel shows its model; a number still being typed goes to the model it
 *      was typed for.
 *  12. A card's right-click menu (real right-clicks): at the pointer, over the modal, Rename / Make copy / Delete, the
 *      browser's own menu prevented; arrows move through it; Esc closes only it (the modal stays); a right-click on
 *      the card's ✕, a tag's ✕, + Add view, its name or ⚙ opens that card's menu and does nothing else; a click on
 *      the title bar, a click on the scrim (the modal stays), Tab, a wheel scroll of the centre column and a resize
 *      each close it.
 *  13. The side panel's name is a text field that looks like one (border and fill, stronger on hover and focus, same
 *      size and weight). Rename (side panel folded) selects the model, opens the side panel and focuses its name with
 *      all of it selected; typing renames the card live (focus and caret kept); Esc goes back and keeps the modal;
 *      Enter keeps a new name; an emptied name keeps the model's. A card's name has no "Edit" tooltip and still selects.
 *  14. Make copy: "X copy" right after the original (new id, first free colour, selected), equal to it in everything
 *      else (Top-Down, its tab, 17 epochs, anchor); again "X copy 2" right after X; a copy of the copy "X copy 3" right
 *      after it. Editing a copy (epochs, a view added, its type) changes no other model; their run names stay apart.
 *  15. Delete from the menu takes out that model (no question, as its ✕); deleting the shown one shows the first.
 *  16. The heads' box: on a Top-Down model the head tabs (Centroid | Centered Instance) and that head's own fields
 *      (Max Epochs, Batch Size, Rotation / Scale Augmentation) share one framed container, the selected tab labels
 *      it; the model's own fields (Model Type, Anchor Part, Full Configuration…) are outside it; each tab shows its
 *      head's values. A one-head model (Bottom-Up): the same fields, no tabs and no frame.
 *  17. A long name: a model named with the field's full 60 characters copies to "<cut> copy" and "<cut> copy 2",
 *      each at most 60 characters, whole in the name field and on its card.
 *  18. Start from covers only the views that will train: with five views, two of them unlabelled (the user's case: a
 *      second session's "cameras" that are sleap-nn run folders, no label), One per view makes three models, By name
 *      groups only the labelled views, and a view unchecked in Run settings gets no model either.
 * Usage: node tests/e2e/training-models-modal.mjs   (PORT= to move its server; SHOT=file.png screenshots the modal;
 *        SHOT_HEADS=file.png the side panel with a Top-Down model's heads' box)
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTrainingSession } from './fixtures/training-session.js';
import { openModels, applyModels, closeModels, addAllViewsModel, setModelNumber } from './fixtures/training-models.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.PORT || 9402);
const BASE = `http://localhost:${PORT}`;

let fails = 0;
const check = (c, m, extra) => {
    console.log((c ? '  ✓ ' : '  ✗ ') + m + (c || extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 900)));
    if (!c) fails++;
};

const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: repoRoot, stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 1200));
let browser;
try {
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    page.on('dialog', (d) => d.accept());
    await page.goto(`${BASE}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });
    await page.waitForSelector('.panel-rail-btn[data-tab="tabTraining"]', { state: 'attached' });
    await page.evaluate(async () => { (await import('./ui/training-panel.js')).showTrainingPanel(); });
    await loadTrainingSession(page);
    // Record what the modal's 3D view is told to light (`tintCameras`), whatever WebGL does.
    await page.evaluate(async () => {
        const V = (await import('./ui/viewport3d.js')).Viewport3D;
        const orig = V.prototype.tintCameras;
        V.prototype.tintCameras = function (spec) { window.__tint = JSON.parse(JSON.stringify(spec)); return orig.call(this, spec); };
    });
    const cards = () => page.$$eval('#trnModelCards .trn-sum-card', (cs) => cs.map((c) => ({
        name: c.querySelector('.trn-sum-name').textContent, tags: Array.from(c.querySelectorAll('.trn-sum-tag')).map((t) => t.textContent),
        meta: c.querySelector('.trn-sum-meta').textContent })));
    const mcards = () => page.$$eval('#trnMmModels .trn-mm-card', (cs) => cs.map((c) => ({
        name: c.querySelector('.trn-mm-name').textContent, sel: c.classList.contains('sel'),
        tags: Array.from(c.querySelectorAll('.trn-mm-tag')).map((t) => t.dataset.view), auto: !!c.querySelector('.trn-mm-auto') })));
    const status = () => page.evaluate(() => ({ text: document.getElementById('trnMmStatus').textContent, warn: document.getElementById('trnMmStatus').classList.contains('inf-mm-warn') }));
    // The panel with its models, Start and the problems list; the modal's empty states (null while it is closed).
    const zero = () => page.evaluate(async () => {
        const vis = (id) => { const e = document.getElementById(id); return !!e && e.offsetParent !== null; };
        const probs = document.getElementById('trnProblems');
        return {
            models: (await import('./ui/training-panel.js'))._trainingState().models.length,
            count: document.getElementById('trnModelCount').textContent, note: vis('trnNoModels') ? document.getElementById('trnNoModels').textContent : null,
            cards: document.querySelectorAll('#trnModelCards .trn-sum-card').length, edit: !document.getElementById('trnEditModels').disabled,
            start: document.getElementById('trnStart').disabled, why: document.getElementById('trnWhy').textContent,
            probs: probs.hidden ? '' : probs.textContent,
            modal: document.getElementById('trnModelsModal') ? {
                empty: vis('trnMmNoModels') ? document.getElementById('trnMmNoModels').textContent : null,
                drawer: vis('trnMmDrawerEmpty') ? document.getElementById('trnMmDrawerEmpty').textContent : null,
                settings: vis('trnModelType') || vis('trnMmName') || vis('trnMmDelete') || vis('trnMmDrawerOpen'),
                fold: document.querySelector('#trnMmViewsFold .trn-mm-foldnote').textContent,
                cards: document.querySelectorAll('#trnMmModels .trn-mm-card').length,
            } : null,
        };
    });

    console.log('\n0. No default model');
    await page.waitForFunction(() => /Add a model/.test(document.getElementById('trnWhy').textContent));
    const z0 = await zero();
    check(z0.models === 0 && z0.cards === 0 && z0.count === 'Models · 0' && z0.note === 'No models yet: Edit models… to add one.' && z0.edit,
        'a fresh panel has no model: one line, Edit models… on', z0);
    check(z0.start && z0.why === 'Add a model to train (Edit models…).', 'Start is off: add a model to train', z0);
    check(z0.probs === '', 'the problems list is empty, not every view "in no model"', z0.probs);
    await page.locator('#trnEditModels').click();
    await page.waitForSelector('#trnModelsModal');
    const z0m = (await zero()).modal;
    check(z0m && z0m.cards === 0 && z0m.empty === 'No models yet. + New model, or start from a split above.', 'the modal\'s Models area: the empty state', z0m);
    check(z0m && z0m.drawer === 'Add a model to see its settings here.' && !z0m.settings, 'the side panel: a placeholder, no model settings', z0m);
    check(z0m && z0m.fold === '2 views', 'the Views fold counts the views, none "in no model"', z0m);
    check((await status()).text === 'No models yet: + New model, or start from a split above.', 'footer: no models yet', await status());
    await page.locator('#trnMmSplitAll').click();
    await page.waitForSelector('#trnMmModels .trn-mm-card[data-model]');
    const z0s = (await zero()).modal;
    check(z0s.cards === 1 && z0s.drawer === null && z0s.empty === null && await page.inputValue('#trnMmName') === 'All views',
        'One model, all views: one model, its settings in the side panel', z0s);
    await page.locator('#trnMmApply').click();
    await page.waitForFunction(() => !document.getElementById('trnModelsModal'));
    await page.waitForFunction(() => !/Add a model/.test(document.getElementById('trnWhy').textContent));
    const z0a = await zero();
    check(z0a.models === 1 && z0a.cards === 1 && z0a.note === null && z0a.why === 'Select a worker',
        'applied: one model, and Start moves on to its next reason (a worker, on the web)', z0a);

    console.log('\n1. The panel and the modal');
    await page.waitForFunction(() => document.querySelectorAll('#trnModelCards .trn-sum-card').length === 1);
    const c1 = await cards();
    check(c1.length === 1 && c1[0].name === 'All views' && c1[0].tags.join() === 'cam1,cam2' && /^12 labelled frames · /.test(c1[0].meta),
        'one model, All views, on cam1 and cam2 (12 labelled frames)', c1);
    const panelIds = await page.evaluate(() => ['trnModelType', 'trnMaxEpochs', 'trnFullConfig', 'trnViews', 'trnPostTarget'].filter((id) => document.getElementById(id)));
    check(panelIds.length === 0, 'no settings on the panel itself', panelIds);
    const run = await page.$$eval('#trnRunSummary span', (ss) => ss.map((s) => s.textContent));
    check(run[0] === 'Validation' && /^10% of each model’s frames/.test(run[1]) && run[2] === 'Afterwards' && run[3] === 'inference on 20 random frames',
        'Run summary: validation and post-training inference', run);
    await openModels(page);
    const m1 = await mcards();
    check(m1.length === 1 && m1[0].sel && m1[0].tags.join() === 'cam1,cam2' && m1[0].auto, 'the modal shows All views, following every view', m1);
    check(await page.inputValue('#trnMmName') === 'All views' && await page.isVisible('#trnModelType') && await page.isVisible('#trnFullConfig'),
        'its settings in the side panel');
    check((await status()).text === 'Every labelled view trains a model · 1 model · 1 training job', 'footer: every view trains a model', await status());

    console.log('\n2. The Views table');
    check(await page.evaluate(() => !document.getElementById('trnMmViewsFold').open), 'folded by default');
    await page.click('#trnMmViewsFold > summary');
    const v2 = await page.evaluate(() => {
        const box = document.getElementById('trnMmViews');
        const cs = getComputedStyle(box);
        return { rows: Array.from(box.querySelectorAll('.trn-mm-vrow[data-view]')).map((r) => r.dataset.view + ':' + r.children[2].textContent),
            maxH: cs.maxHeight, overflow: cs.overflowY };
    });
    check(v2.rows.join() === 'cam1:6,cam2:6' && v2.maxH === '240px' && v2.overflow === 'auto', 'each view with its 6 frames, in a capped scrolling box', v2);

    console.log('\n3. A second model, a view in both');
    await page.check('#trnMmViews .trn-mm-vrow[data-view="cam2"] input[type="checkbox"]');
    await page.click('#trnMmAddModel');
    const m3 = await mcards();
    check(m3.length === 2 && m3[1].name === 'Model 2' && m3[1].sel && m3[1].tags.join() === 'cam2' && await page.inputValue('#trnMmName') === 'Model 2',
        '+ New model takes the ticked view and shows the new model', m3);
    await page.fill('#trnMmName', 'Side');
    await page.dispatchEvent('#trnMmName', 'change');
    check((await mcards())[1].name === 'Side', 'renamed in the side panel', await mcards());
    const inf = await page.evaluate(() => {
        const r = document.querySelector('#trnMmViews .trn-mm-vrow[data-view="cam2"]');
        const s = r.querySelector('.trn-mm-infer select');
        return { chips: Array.from(r.querySelectorAll('.trn-mm-chip')).map((c) => c.textContent + (c.classList.contains('on') ? '+' : '-')),
            options: s ? Array.from(s.options).map((o) => o.textContent) : null, value: s ? s.options[s.selectedIndex].textContent : null,
            cam1: document.querySelector('#trnMmViews .trn-mm-vrow[data-view="cam1"] .trn-mm-infer').textContent };
    });
    check(inf.chips.join() === 'All views+,Side+' && inf.options && inf.options.join() === 'All views,Side' && inf.value === 'Side' && inf.cam1 === 'All views',
        'cam2 trains both; after training it gets the more specific model (Side)', inf);
    await page.selectOption('#trnMmViews .trn-mm-vrow[data-view="cam2"] .trn-mm-infer select', { label: 'All views' });
    const pref = await page.evaluate(async () => (await import('./ui/training-panel.js'))._trainingState().work.runCfg.inferWith);
    check(pref.cam2 === 'm1', 'the user\'s pick is kept for cam2', pref);
    check((await status()).text === 'Every labelled view trains a model · 2 models · 2 training jobs', 'footer counts both models', await status());

    console.log('\n4. Tags');
    await page.click('#trnMmModels .trn-mm-card:nth-child(1) .trn-mm-tag[data-view="cam1"] .trn-mm-tagx');
    const m4 = await mcards();
    const s4 = await status();
    check(m4[0].tags.join() === 'cam2' && !m4[0].auto, '✕ takes cam1 out of All views (no longer following every view)', m4);
    check(s4.warn && s4.text === 'cam1 trains no model: its 6 labelled frames go unused.', 'the footer warns about cam1', s4);
    await page.selectOption('#trnMmModels .trn-mm-card:nth-child(1) .trn-mm-addview', 'cam1');
    check((await mcards())[0].tags.join() === 'cam1,cam2' && !(await status()).warn, '+ Add view puts it back, in view order');
    const byName = await page.evaluate(() => { const b = document.getElementById('trnMmSplitName'); return { disabled: b.disabled, text: b.textContent }; });
    check(byName.disabled && byName.text === 'By name', 'By name is off: cam1 and cam2 share no word to group by', byName);

    console.log('\n5. Hover lights cameras');
    const tint = () => page.evaluate(() => window.__tint || null);
    await page.mouse.move(5, 5);
    const t0 = await tint();
    check(!!t0 && (t0.focus || []).join() === 'cam2' && t0.colors.cam2, 'nothing hovered: the shown model (Side) is lit', t0);
    await page.hover('#trnMmModels .trn-mm-card:nth-child(1) .trn-mm-meta');
    const t1 = await tint();
    check((t1.focus || []).join() === 'cam1,cam2', 'hovering All views lights both its cameras', t1);
    await page.hover('#trnMmModels .trn-mm-card:nth-child(1) .trn-mm-tag[data-view="cam1"]');
    const t2 = await tint();
    const foot = await page.textContent('#trnMm3dFoot');
    check((t2.focus || []).join() === 'cam1' && foot === 'cam1 → All views', 'hovering a tag lights that camera, named with its models', { t2, foot });
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

    console.log('\n6. Every way out keeps the edits');
    const foot6 = await page.evaluate(() => Array.from(document.querySelectorAll('#trnModelsModal .inf-mm-foot button')).map((b) => b.id + ':' + b.textContent));
    check(foot6.join() === 'trnMmApply:Continue' && !(await page.$('#trnMmCancel')), 'the footer: Continue alone, no Cancel', foot6);
    await closeModels(page, 'x');
    const c6 = await cards();
    check(c6.length === 2 && c6[0].name === 'All views' && c6[0].tags.join() === 'cam1,cam2' && c6[1].name === 'Side' && c6[1].tags.join() === 'cam2',
        '✕ keeps the edits: All views and Side on the panel', c6);
    const inf6 = await page.evaluate(async () => (await import('./ui/training-panel.js'))._trainingState().runCfg.inferWith);
    check(inf6.cam2 === 'm1', '… and the pick of All views for cam2 after training', inf6);
    await page.locator('#trnModelCards .trn-sum-card:nth-child(2) .trn-sum-edit').click();
    await page.waitForSelector('#trnModelsModal');
    check(await page.inputValue('#trnMmName') === 'Side', 'a card\'s pencil opens the modal on that model');
    await page.locator('#trnMaxEpochs').fill('9');   // typed, not committed yet (no change event)
    await closeModels(page, 'esc');
    const c6b = await cards();
    check(c6b.length === 2 && /9 epochs$/.test(c6b[1].meta) && /200 epochs$/.test(c6b[0].meta), 'Esc keeps the edits, even a number still being typed (Side: 9 epochs)', c6b);
    const st = await page.evaluate(async () => (await import('./ui/training-panel.js'))._trainingState().groups.map((g) => g.name + ':' + g.views.join('+')));
    check(st.join() === 'All views:cam1+cam2,Side:cam2', 'the next run trains both models', st);
    await page.locator('#trnModelCards .trn-sum-card:nth-child(2) .trn-sum-edit').click();
    await page.waitForSelector('#trnModelsModal');
    await page.locator('#trnMmDelete').click();
    check((await mcards()).map((m) => m.name).join() === 'All views', 'Delete removes the shown model');
    await closeModels(page, 'outside');
    check((await cards()).map((c) => c.name).join() === 'All views', 'a click outside keeps the edits: Side is gone from the panel');
    await openModels(page);
    const isOpen = () => page.evaluate(() => !!document.getElementById('trnModelsModal'));
    const nb = await page.locator('#trnMmName').boundingBox();
    const cb = await page.locator('#trnModelsModal .trn-mm').boundingBox();
    await page.mouse.move(nb.x + nb.width - 4, nb.y + nb.height / 2);
    await page.mouse.down();
    await page.mouse.move(cb.x + cb.width + 40, nb.y + nb.height / 2, { steps: 8 });
    const onScrim = await page.evaluate(([x, y]) => document.elementFromPoint(x, y).id, [cb.x + cb.width + 40, nb.y + nb.height / 2]);
    await page.mouse.up();
    check(onScrim === 'trnModelsModal' && await isOpen(), 'a press inside (selecting the name) released on the scrim does not close', onScrim);
    await page.mouse.move(cb.x / 2, cb.y + 120);
    await page.mouse.down();
    await page.mouse.move(cb.x + 200, cb.y + 120, { steps: 8 });
    await page.mouse.up();
    check(await isOpen(), 'nor does a press on the scrim released inside the card');
    await page.evaluate(async () => { window.__models6 = (await import('./ui/training-panel.js'))._trainingState().models; });
    await applyModels(page);
    check(await page.evaluate(async () => (await import('./ui/training-panel.js'))._trainingState().models === window.__models6),
        'Continue with no edit leaves the panel\'s models as they were (the same objects)');

    console.log('\n7. Splits, the validation fraction, keyboard focus');
    await openModels(page);
    const W = () => page.evaluate(async () => (await import('./ui/training-panel.js'))._trainingState().work.models
        .map((m) => ({ id: m.id, name: m.name, centroid: m.slots.centroid ? m.slots.centroid.name : null, type: m.modelType,
            vf: Object.values(m.hp).map((h) => h.validationFraction) })));
    const before = (await W()).map((m) => m.id);
    await page.selectOption('#trnModelType', 'top_down');
    await page.click('#trnMmSplitEach');
    const after = await W();
    check(after.length === 2 && after.every((m) => before.indexOf(m.id) === -1) && after.every((m) => m.type === 'top_down'),
        'the split\'s models have new ids and the shown model\'s Top-Down', { before, after });
    await page.selectOption('#trnSlot-centroid', 'preset:baseline_large_rf.centroid.yaml');
    const w7 = await W();
    check(w7[0].centroid === 'Preset: Centroid (Large RF)' && w7[1].centroid === 'Preset: Centroid (Medium RF)',
        'a config picked right after the split goes to the shown new model only', w7.map((m) => m.centroid));
    await page.click('#trnMmRunFold > summary');
    await page.fill('#trnValFraction', '0.2');
    await page.dispatchEvent('#trnValFraction', 'change');
    await page.selectOption('#trnModelType', 'bottom_up');
    const w7b = await W();
    check(w7b[0].type === 'bottom_up' && w7b.every((m) => m.vf.every((v) => v === 0.2)), 'a new model type keeps the run\'s validation fraction (0.2)', w7b);
    await page.focus('#trnMmModels .trn-mm-card:nth-child(1) .trn-mm-tag .trn-mm-tagx');
    await page.keyboard.press('Enter');
    const fk = await page.evaluate(() => document.activeElement && document.activeElement.dataset.fk);
    check(fk === 'add|' + w7b[0].id, 'a tag\'s ✕ by keyboard: focus moves to its card\'s + Add view', fk);
    await applyModels(page);

    console.log('\n8. Deleting the last model');
    await page.locator('#trnEditModels').click();
    await page.waitForSelector('#trnModelsModal');
    const n8 = (await mcards()).length;
    for (let i = 0; i < n8; i++) {
        await page.locator('#trnMmDelete').click();
        await page.waitForFunction((n) => document.querySelectorAll('#trnMmModels .trn-mm-card').length === n, n8 - i - 1);
    }
    const z8 = (await zero()).modal;
    const w8 = await page.evaluate(async () => (await import('./ui/training-panel.js'))._trainingState().work.models.length);
    check(n8 === 2 && w8 === 0 && z8.cards === 0 && z8.empty && z8.drawer && !z8.settings, 'Delete on each model leaves zero: the empty state and the placeholder', { n8, w8, z8 });
    check(await page.evaluate(() => document.activeElement && document.activeElement.id) === 'trnMmAddModel', 'focus moves to + New model');
    await applyModels(page);
    await page.waitForFunction(() => /Add a model/.test(document.getElementById('trnWhy').textContent));
    const z8a = await zero();
    check(z8a.models === 0 && z8a.cards === 0 && z8a.note && z8a.start && z8a.probs === '',
        'applied: zero models on the panel (no default re-created), Start off, no problems listed', z8a);
    await page.locator('#trnEditModels').click();
    await page.waitForSelector('#trnModelsModal');
    await page.locator('#trnMmAddModel').click();
    const z8n = (await zero()).modal;
    check(z8n.cards === 1 && z8n.drawer === null && await page.isVisible('#trnModelType') && await page.inputValue('#trnMmName') === 'Model 1',
        '+ New model shows its settings again', z8n);
    // + New model puts the caret in the new model's name: the first Esc only leaves that field, the next closes.
    await page.keyboard.press('Escape');
    check(await isOpen() && await page.evaluate(() => document.activeElement.id !== 'trnMmName') && await page.inputValue('#trnMmName') === 'Model 1',
        'Esc in the new model\'s name (focused by + New model) leaves the field, the modal stays open');
    await closeModels(page, 'esc');
    check((await zero()).models === 1, 'a second Esc closes, keeping the new model');

    console.log('\n9. The Models fold');
    await openModels(page);
    const fold = () => page.evaluate(() => {
        const f = document.getElementById('trnMmModelsFold');
        const box = document.getElementById('trnMmModels');
        return { open: f.open, label: f.querySelector('summary .inf-mm-label').textContent, note: f.querySelector('summary .trn-mm-foldnote').textContent,
            holds: ['trnMmSplitAll', 'trnMmSplitEach', 'trnMmSplitName', 'trnMmAddModel', 'trnMmModels'].every((id) => f.contains(document.getElementById(id))),
            cardsShown: box.checkVisibility(), overflow: getComputedStyle(box).overflowY, first: f === f.parentElement.firstElementChild };
    });
    const f9 = await fold();
    check(f9.open && f9.label === 'Models' && f9.note === '1 model' && f9.holds && f9.cardsShown && f9.first && f9.overflow === 'visible',
        'open by default: "Models · 1 model", holding Start from, + New model and the cards (no scroller of its own)', f9);
    await page.locator('#trnMmModelsFold > summary').click();
    const f9b = await fold();
    check(!f9b.open && !f9b.cardsShown, 'a click on its header folds it', f9b);
    await page.locator('#trnMmModelsFold > summary').click();
    const f9c = await fold();
    check(f9c.open && f9c.cardsShown, 'and opens it again', f9c);
    await page.locator('#trnMmSplitEach').click();
    check((await fold()).note === '2 models', 'the count follows the models', await fold());

    console.log('\n10. Full Configuration over the modal');
    await page.locator('#trnFullConfig').click();
    await page.waitForSelector('#trnConfigDialog');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#trnConfigDialog', { state: 'detached' });
    check(await isOpen(), 'Esc closes Full Configuration only');
    await page.locator('#trnFullConfig').click();
    await page.waitForSelector('#trnConfigDialog');
    const hit10 = await page.evaluate(() => document.elementFromPoint(5, 5).id);
    await page.mouse.click(5, 5);   // outside both cards: on Full Configuration's scrim, over the Models modal's
    await page.waitForSelector('#trnConfigDialog', { state: 'detached' });
    check(hit10 === 'trnConfigDialog' && await isOpen(), 'a click outside Full Configuration closes only it', hit10);
    await closeModels(page, 'esc');
    check((await cards()).length === 2, 'then Esc closes the modal, keeping the split (two models)', await cards());

    console.log('\n11. Eight views: every click on a card selects it');
    const page8 = await context.newPage();
    page8.setDefaultTimeout(30000);
    page8.on('pageerror', (e) => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page8.goto(`${BASE}/index.html`);
    await page8.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });
    await page8.waitForSelector('.panel-rail-btn[data-tab="tabTraining"]', { state: 'attached' });
    await page8.evaluate(async () => { (await import('./ui/training-panel.js')).showTrainingPanel(); });
    const CAMS = ['Camera1_sideA', 'Camera2_sideA', 'Camera3_sideB', 'Camera4_sideB', 'Camera5_sideC', 'Camera6_sideC', 'Camera7_top', 'Camera8_top'];
    await loadTrainingSession(page8, { cams: CAMS });
    await openModels(page8);
    await page8.locator('#trnMmSplitEach').click();
    await page8.waitForFunction(() => document.querySelectorAll('#trnMmModels .trn-mm-card').length === 8);
    await page8.selectOption('#trnModelType', 'top_down');   // the user's screenshot: Top-Down cards
    const ids = await page8.$$eval('#trnMmModels .trn-mm-card', (cs) => cs.map((c) => c.dataset.model));
    const shown = () => page8.evaluate(async () => ({
        sel: Array.from(document.querySelectorAll('#trnMmModels .trn-mm-card.sel')).map((c) => c.dataset.model),
        drawer: document.getElementById('trnMmName').value,
        cfg: ((await import('./ui/training-panel.js'))._trainingState().cfg || {}).id || null }));
    const cardSel = (i) => `#trnMmModels .trn-mm-card[data-model="${ids[i]}"]`;
    const centre = async (sel, dx) => { const b = await page8.locator(sel).first().boundingBox(); return [dx == null ? b.x + b.width / 2 : (dx < 0 ? b.x + b.width + dx : b.x + dx), b.y + b.height / 2]; };
    const SPOTS = {
        name: (i) => centre(cardSel(i) + ' .trn-mm-name'),
        dot: (i) => centre(cardSel(i) + ' .inf-mm-swatch'),
        badge: (i) => centre(cardSel(i) + ' .trn-mm-badge'),
        tag: (i) => centre(cardSel(i) + ' .trn-mm-tag', 8),
        tagspace: (i) => centre(cardSel(i) + ' .trn-mm-tags', -8),
        meta: (i) => centre(cardSel(i) + ' .trn-mm-meta', 12),
        padding: async (i) => { const b = await page8.locator(cardSel(i)).boundingBox(); return [b.x + b.width - 5, b.y + b.height - 3]; },
    };
    const kinds = Object.keys(SPOTS);
    let seed = 20261130;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const order = [];
    for (let k = 0; k < 30; k++) {
        let i;
        do { i = Math.floor(rnd() * 8); } while (order.length && order[order.length - 1] === i);
        order.push(i);
    }
    const stage = await page8.locator('#trnMm3dStage').boundingBox();
    let good = 0, typedChecks = 0, typedGood = 0;
    const misses = [];
    for (let k = 0; k < order.length; k++) {
        const i = order[k], kind = kinds[k % kinds.length];
        await page8.locator(cardSel(i)).scrollIntoViewIfNeeded();
        // Wander as a user does: over another card's tag, sometimes the 3D view, before the click.
        const j = (i + 1 + Math.floor(rnd() * 7)) % 8;
        const tb = await page8.locator(cardSel(j) + ' .trn-mm-tag').first().boundingBox();
        if (tb) await page8.mouse.move(tb.x + 6, tb.y + tb.height / 2, { steps: 4 });
        if (k % 3 === 1 && stage) await page8.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2, { steps: 4 });
        // Every fourth click comes right after typing a number in the side panel (committed by the press itself).
        let typed = null;
        if (k % 4 === 3) {
            const before = (await shown()).cfg;
            typed = { id: before, value: String(30 + k) };
            await page8.locator('#trnMaxEpochs').click();
            await page8.keyboard.press('ControlOrMeta+A');
            await page8.keyboard.type(typed.value);
        }
        const [x, y] = await SPOTS[kind](i);
        await page8.mouse.move(x, y, { steps: 5 });
        await page8.mouse.down();
        await page8.mouse.up();
        const st = await shown();
        const ok = st.sel.length === 1 && st.sel[0] === ids[i] && st.drawer === CAMS[i] && st.cfg === ids[i];
        if (ok) good++; else misses.push({ k, kind, want: CAMS[i], got: st });
        if (typed) {
            typedChecks++;
            const ep = await page8.evaluate(async () => Object.fromEntries((await import('./ui/training-panel.js'))._trainingState().work.models
                .map((m) => [m.id, Object.values(m.hp).map((h) => h.maxEpochs)])));
            if (ep[typed.id].includes(Number(typed.value)) && !ep[ids[i]].includes(Number(typed.value))) typedGood++;
            else misses.push({ k, typed, epochs: ep });
        }
    }
    check(good === order.length, `${good} of ${order.length} real-mouse clicks selected the clicked card and showed its model`, misses);
    check(typedChecks >= 7 && typedGood === typedChecks, `a number typed before the click went to the model it was typed for (${typedGood} of ${typedChecks})`, misses);
    await closeModels(page8, 'outside');
    check((await page8.$$eval('#trnModelCards .trn-sum-card', (cs) => cs.length)) === 8, 'a click outside hands the eight models to the panel');
    await page8.close();

    console.log('\n12. A card\'s right-click menu');
    await page.bringToFront();
    await openModels(page);
    await page.evaluate(() => { window.__ctxPrevented = []; window.addEventListener('contextmenu', (e) => window.__ctxPrevented.push(e.defaultPrevented)); });
    const menu = () => page.evaluate(() => {
        const m = document.getElementById('trnMmMenu');
        if (!m) return null;
        const r = m.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return { model: m.dataset.model, items: Array.from(m.querySelectorAll('[role="menuitem"]')).map((b) => b.textContent + (b.disabled ? ' (off)' : '')),
            x: r.x, y: r.y, onTop: !!hit && m.contains(hit), focus: document.activeElement && document.activeElement.id,
            ctx: Array.from(document.querySelectorAll('#trnMmModels .trn-mm-card.ctx')).map((c) => c.dataset.model) };
    });
    const cardOf = (id) => `#trnMmModels .trn-mm-card[data-model="${id}"]`;
    const rightClick = async (sel, dx) => {
        const b = await page.locator(sel).first().boundingBox();
        const x = b.x + (dx == null ? b.width / 2 : dx), y = b.y + b.height / 2;
        await page.mouse.move(x, y, { steps: 3 });
        await page.mouse.click(x, y, { button: 'right' });
        return [x, y];
    };
    const ids12 = await page.$$eval('#trnMmModels .trn-mm-card', (cs) => cs.map((c) => c.dataset.model));
    const names12 = (await mcards()).map((m) => m.name);
    const cards12 = JSON.stringify(await mcards());
    const [mx, my] = await rightClick(cardOf(ids12[0]) + ' .trn-mm-meta', 12);
    const m12 = await menu();
    check(ids12.length === 2 && !!m12 && m12.model === ids12[0] && m12.items.join() === 'Rename,Make copy,Delete' && m12.onTop
        && Math.abs(m12.x - mx) < 1.5 && Math.abs(m12.y - my) < 1.5 && m12.ctx.join() === ids12[0] && m12.focus === 'trnMmMenuRename',
        'a right-click on a card opens its menu at the pointer, over the modal: Rename, Make copy, Delete (the card marked, Rename focused)', { m12, mx, my });
    const prevented = await page.evaluate(() => window.__ctxPrevented);
    check(prevented.length === 1 && prevented[0] === true, 'the browser\'s own menu is prevented', prevented);
    await page.keyboard.press('ArrowDown');
    const a1 = (await menu()).focus;
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    const a2 = (await menu()).focus;
    check(a1 === 'trnMmMenuCopy' && a2 === 'trnMmMenuDelete', 'the arrow keys move through its items (wrapping)', { a1, a2 });
    await page.keyboard.press('Escape');
    check(!(await menu()) && await isOpen() && (await page.$$('#trnMmModels .trn-mm-card.ctx')).length === 0, 'Esc closes the menu only: the modal stays open');
    const onCtl = [];
    for (const [what, sel] of [['its ✕', '.trn-mm-remove'], ['a tag\'s ✕', '.trn-mm-tagx'], ['+ Add view', '.trn-mm-addview'], ['its name', '.trn-mm-name'], ['its ⚙', '.trn-mm-edit']]) {
        await rightClick(cardOf(ids12[1]) + ' ' + sel);   // each press also closes the menu before
        const s = await menu();
        onCtl.push(what + ': ' + (s ? s.model === ids12[1] : 'no menu'));
    }
    check(onCtl.every((s) => s.endsWith(': true')), 'a right-click on a card\'s controls opens that card\'s menu too', onCtl);
    check(JSON.stringify(await mcards()) === cards12, '… and does nothing else (no model deleted, no view taken out or added)', await mcards());
    const tb = await page.locator('#trnMmTitle').boundingBox();
    await page.mouse.click(tb.x + 5, tb.y + tb.height / 2);
    check(!(await menu()) && await isOpen(), 'a click elsewhere (the modal\'s title bar) closes the menu');
    await rightClick(cardOf(ids12[0]) + ' .trn-mm-meta', 12);
    const cb12 = await page.locator('#trnModelsModal .trn-mm').boundingBox();
    await page.mouse.click(cb12.x / 2, cb12.y + cb12.height / 2);
    check(!(await menu()) && await isOpen(), 'a click on the scrim closes the menu, not the modal');
    await rightClick(cardOf(ids12[0]) + ' .trn-mm-meta', 12);
    await page.keyboard.press('Tab');
    check(!(await menu()) && await isOpen(), 'Tab (focus moving elsewhere) closes it');
    // The centre column scrolls once the Views and Run settings folds are open.
    await page.locator('#trnMmViewsFold > summary').click();
    await page.locator('#trnMmRunFold > summary').click();
    const main12 = page.locator('#trnModelsModal .trn-mm-main');
    const scrollable = await main12.evaluate((n) => n.scrollHeight > n.clientHeight + 20);
    await rightClick(cardOf(ids12[0]) + ' .trn-mm-meta', 12);
    const opened = !!(await menu());
    const vb = await page.locator('#trnMmViewsFold').boundingBox();
    await page.mouse.move(vb.x + vb.width / 2, vb.y + Math.min(vb.height / 2, 60));
    await page.mouse.wheel(0, 240);
    await page.waitForFunction(() => !document.getElementById('trnMmMenu'), null, { timeout: 3000 }).catch(() => {});
    const scrolled = await main12.evaluate((n) => n.scrollTop);
    check(scrollable && opened && scrolled > 0 && !(await menu()) && await isOpen(), 'a scroll (the centre column, by the wheel) closes it', { scrollable, opened, scrolled });
    await main12.evaluate((n) => { n.scrollTop = 0; });
    await page.locator('#trnMmViewsFold > summary').click();
    await page.locator('#trnMmRunFold > summary').click();
    await rightClick(cardOf(ids12[0]) + ' .trn-mm-meta', 12);
    await page.setViewportSize({ width: 1490, height: 950 });
    await page.waitForFunction(() => !document.getElementById('trnMmMenu'), null, { timeout: 3000 }).catch(() => {});
    check(!(await menu()) && await isOpen(), 'a resize closes it');
    await page.setViewportSize({ width: 1500, height: 950 });

    console.log('\n13. Rename and the name field');
    const nameState = () => page.evaluate(() => {
        const n = document.getElementById('trnMmName');
        return { focused: document.activeElement === n, value: n.value, s: n.selectionStart, e: n.selectionEnd,
            collapsed: document.getElementById('trnMmDrawer').classList.contains('collapsed'),
            sel: Array.from(document.querySelectorAll('#trnMmModels .trn-mm-card.sel')).map((c) => c.dataset.model) };
    });
    const look = () => page.evaluate(() => {
        const cs = getComputedStyle(document.getElementById('trnMmName'));
        return { border: cs.borderTopColor, bg: cs.backgroundColor, size: cs.fontSize, weight: cs.fontWeight };
    });
    await page.mouse.move(cb12.x + 30, cb12.y + cb12.height - 20);
    const l0 = await look();
    await page.locator('#trnMmName').hover();
    const l1 = await look();
    await page.locator('#trnMmName').click();
    const l2 = await look();
    await page.keyboard.press('Escape');
    const clear = 'rgba(0, 0, 0, 0)';
    check(l0.border !== clear && l0.bg !== clear && l1.border !== l0.border && l2.border !== l1.border && l0.size === '13px' && l0.weight === '600',
        'the side panel\'s name looks like a text field (a border and a fill, stronger on hover and focus; 13 px, bold as before)', { l0, l1, l2 });
    check(await isOpen() && !(await nameState()).focused, 'Esc in the name field leaves it, and the modal stays open');
    await page.locator('#trnMmDrawerFold').click();
    check((await nameState()).collapsed, 'the side panel folded');
    await rightClick(cardOf(ids12[1]) + ' .trn-mm-meta', 12);
    await page.locator('#trnMmMenuRename').click();
    const r13 = await nameState();
    check(!(await menu()) && r13.focused && !r13.collapsed && r13.value === names12[1] && r13.s === 0 && r13.e === names12[1].length && r13.sel.join() === ids12[1],
        'Rename selects the model, opens the side panel and focuses its name, all of it selected', r13);
    await page.keyboard.type('Top cams');
    const r13b = await nameState();
    const n13b = (await mcards())[1].name;
    check(r13b.focused && r13b.value === 'Top cams' && r13b.s === 8 && n13b === 'Top cams', 'typing renames the card live; the field keeps its focus and caret', { r13b, n13b });
    await page.keyboard.press('Escape');
    const r13c = await nameState();
    check(await isOpen() && !r13c.focused && r13c.value === names12[1] && (await mcards())[1].name === names12[1],
        'Esc goes back to the name it had, leaves the field, and keeps the modal open', { r13c, cards: await mcards() });
    await page.locator('#trnMmName').click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('Top');
    await page.keyboard.press('Enter');
    const r13d = await nameState();
    check(await isOpen() && !r13d.focused && r13d.value === 'Top' && (await mcards())[1].name === 'Top', 'Enter keeps the new name and leaves the field', r13d);
    await page.locator('#trnMmName').click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    const emptied = (await mcards())[1].name;
    await page.keyboard.press('Enter');
    const r13e = await nameState();
    check(emptied === 'Top' && r13e.value === 'Top' && (await mcards())[1].name === 'Top', 'an emptied name keeps the model\'s name', { emptied, r13e });
    const t13 = await page.$$eval('#trnMmModels .trn-mm-name', (ns) => ns.map((n) => n.title));
    check(t13.every((t) => t === ''), 'a card\'s name is no "Edit" control any more', t13);
    await page.locator(cardOf(ids12[0]) + ' .trn-mm-name').click();
    const r13f = await nameState();
    check(r13f.sel.join() === ids12[0] && r13f.value === names12[0], 'a click on a card\'s name still selects its model', r13f);

    console.log('\n14. Make copy');
    // The original (names12[0], shown) with settings of its own: Top-Down, the instance tab, 17 epochs on it, an anchor.
    await page.selectOption('#trnModelType', 'top_down');
    await page.locator('#trnMmDrawer .trn-headtab[data-slot="centered_instance"]').click();
    await setModelNumber(page, '#trnMaxEpochs', 17);
    const anchorOpt = await page.$$eval('#trnAnchor option', (os) => (os.find((o) => o.value) || {}).value || null);
    if (anchorOpt) await page.selectOption('#trnAnchor', anchorOpt);
    const W14 = () => page.evaluate(async () => JSON.parse(JSON.stringify((await import('./ui/training-panel.js'))._trainingState().work.models)));
    const bare = (m) => { const o = Object.assign({}, m); delete o.id; delete o.name; delete o.color; return JSON.stringify(o); };
    const COLORS = await page.evaluate(async () => (await import('./pose/training-models.js')).MODEL_COLORS);
    const w14a = await W14();
    const orig = w14a[0];
    check(orig.name === names12[0] && orig.modelType === 'top_down' && orig.activeTab === 'centered_instance' && orig.hp.centered_instance.maxEpochs === 17
        && orig.modelTypeTouched === true && (!anchorOpt || orig.anchorPart === anchorOpt), 'the original: Top-Down, its instance tab, 17 epochs, an anchor', orig);
    const copyOf = async (id) => { await rightClick(cardOf(id) + ' .trn-mm-meta', 12); await page.locator('#trnMmMenuCopy').click(); };
    await copyOf(orig.id);
    const w14b = await W14();
    const cp1 = w14b[1];
    const free1 = COLORS.find((c) => !w14a.some((m) => m.color === c));
    const r14 = await nameState();
    check(w14b.length === 3 && cp1.name === names12[0] + ' copy' && w14a.every((m) => m.id !== cp1.id) && cp1.color === free1
        && r14.sel.join() === cp1.id && r14.value === cp1.name && (await mcards())[1].name === cp1.name,
        'Make copy: "' + names12[0] + ' copy" right after the original, a new id and the first free colour, selected and shown', { w14b: w14b.map((m) => [m.id, m.name, m.color]), r14 });
    check(bare(cp1) === bare(orig), 'the copy holds everything the original does (views, type, configs, hyperparameters, tab, anchor, mode)', { cp1, orig });
    await copyOf(orig.id);
    await copyOf((await W14())[2].id);   // a copy of the copy
    const w14c = await W14();
    check(w14c.map((m) => m.name).join('|') === [names12[0], names12[0] + ' copy 2', names12[0] + ' copy', names12[0] + ' copy 3', 'Top'].join('|')
        && new Set(w14c.map((m) => m.id)).size === 5 && new Set(w14c.map((m) => m.color)).size === 5,
        'again: "copy 2" right after the original; a copy of the copy: "copy 3" right after it (ids and colours all distinct)', w14c.map((m) => [m.id, m.name, m.color]));
    check(w14c.slice(0, 4).every((m) => bare(m) === bare(orig)), 'every copy equals the original but for its id, name and colour');
    // Edit the last copy (shown): its epochs, a view, its type; nothing else moves.
    const last = w14c[3];
    check((await nameState()).sel.join() === last.id && orig.views.join() === 'cam1', 'the newest copy is shown (copied from a model on cam1)', orig.views);
    await setModelNumber(page, '#trnMaxEpochs', 5);
    await page.selectOption(cardOf(last.id) + ' .trn-mm-addview', 'cam2');
    await page.selectOption('#trnModelType', 'bottom_up');
    const w14d = await W14();
    const editedLast = w14d.find((m) => m.id === last.id);
    check(editedLast.modelType === 'bottom_up' && editedLast.views.join() === 'cam1,cam2' && !editedLast.auto,
        'the copy is edited (Bottom-Up, cam2 added)', { type: editedLast.modelType, views: editedLast.views });
    check(w14d.filter((m) => m.id !== last.id).every((m) => JSON.stringify(m) === JSON.stringify(w14c.find((x) => x.id === m.id))),
        'the original and the other copies do not change', w14d.map((m) => [m.name, m.modelType, m.views]));
    await applyModels(page);
    const runParts = await page.evaluate(async () => {
        const TM = await import('./pose/training-models.js');
        return [...TM.uniqueRunParts((await import('./ui/training-panel.js'))._trainingState().models).values()];
    });
    check((await cards()).map((c) => c.name).join('|') === w14c.map((m) => m.name).join('|') && new Set(runParts.map((p) => p.toLowerCase())).size === 5,
        'Continue: the panel has the five models, and their runs are named apart', runParts);

    console.log('\n15. Delete from the menu');
    await openModels(page);
    const w15 = await W14();
    const shown15 = (await nameState()).sel[0];
    const victim = w15[1];   // "… copy 2", not the shown model
    await rightClick(cardOf(victim.id) + ' .trn-mm-meta', 12);
    await page.locator('#trnMmMenuDelete').click();
    const w15b = await W14();
    const r15 = await nameState();
    check(w15b.length === 4 && !w15b.some((m) => m.id === victim.id) && r15.sel.join() === shown15 && !(await menu()),
        'Delete takes that model out (as its ✕: no question asked); the shown model stays shown', { names: w15b.map((m) => m.name), r15 });
    await rightClick(cardOf(shown15) + ' .trn-mm-meta', 12);
    await page.locator('#trnMmMenuDelete').click();
    const w15c = await W14();
    const r15b = await nameState();
    const fk15 = await page.evaluate(() => document.activeElement && document.activeElement.dataset.fk);
    check(w15c.length === 3 && !w15c.some((m) => m.id === shown15) && r15b.sel.join() === w15c[0].id && fk15 === 'name|' + w15c[0].id,
        'deleting the shown model shows the first one (focus on its card)', { names: w15c.map((m) => m.name), r15b, fk15 });
    await applyModels(page);
    check((await cards()).map((c) => c.name).join('|') === w15c.map((m) => m.name).join('|'), 'Continue hands the three models to the panel', await cards());

    console.log('\n16. The heads\' box');
    await openModels(page);
    await page.selectOption('#trnModelType', 'top_down');
    await page.locator('#trnMmDrawer .trn-headtab[data-slot="centroid"]').click();
    await setModelNumber(page, '#trnMaxEpochs', 11);
    await page.locator('#trnMmDrawer .trn-headtab[data-slot="centered_instance"]').click();
    await setModelNumber(page, '#trnMaxEpochs', 22);
    const boxState = () => page.evaluate(() => {
        const box = document.getElementById('trnHeadBox');
        const inBox = (id) => !!document.getElementById(id) && box.contains(document.getElementById(id));
        const tabs = Array.from(box.querySelectorAll('[role="tablist"] .trn-headtab'));
        const body = document.getElementById('trnHeadBody');
        const cs = getComputedStyle(body);
        return {
            tabs: tabs.map((t) => t.textContent), tabsShown: tabs.length > 0 && !tabs[0].parentElement.hidden,
            selected: tabs.filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.dataset.slot),
            labelledBy: body.getAttribute('aria-labelledby'), role: body.getAttribute('role'),
            inside: ['trnMaxEpochs', 'trnBatchSize', 'trnRotation'].filter(inBox).concat(Array.from(body.querySelectorAll('.inf-check')).some((l) => /Scale Augmentation/.test(l.textContent)) ? ['scale'] : []),
            outside: ['trnModelType', 'trnAnchor', 'trnFullConfig'].filter((id) => document.getElementById(id) && !inBox(id)),
            border: cs.borderTopWidth + ' ' + cs.borderTopStyle, epochs: document.getElementById('trnMaxEpochs').value,
        };
    });
    const b16 = await boxState();
    check(b16.tabsShown && b16.tabs.join('|') === 'Centroid|Centered Instance' && b16.selected.join() === 'centered_instance'
        && b16.role === 'tabpanel' && b16.labelledBy === 'trnHeadTab-centered_instance',
        'Top-Down: the head tabs sit on the box, the selected one labels its panel', b16);
    check(b16.inside.join() === 'trnMaxEpochs,trnBatchSize,trnRotation,scale' && b16.border === '1px solid',
        'the per-head fields share the framed box with the tabs', b16);
    check(b16.outside.join() === 'trnModelType,trnAnchor,trnFullConfig', 'the model\'s own fields (Model Type, Anchor Part, Full Configuration) are outside it', b16);
    check(b16.epochs === '22', 'the Centered Instance tab shows its head\'s Max Epochs', b16.epochs);
    if (process.env.SHOT_HEADS) {
        await page.locator('#trnHeadBox').scrollIntoViewIfNeeded();
        await page.locator('#trnMmDrawer').screenshot({ path: process.env.SHOT_HEADS });
    }
    await page.locator('#trnMmDrawer .trn-headtab[data-slot="centroid"]').click();
    const b16b = await boxState();
    check(b16b.selected.join() === 'centroid' && b16b.labelledBy === 'trnHeadTab-centroid' && b16b.epochs === '11', 'the Centroid tab shows the centroid head\'s', b16b);
    await page.selectOption('#trnModelType', 'bottom_up');
    const b16c = await boxState();
    check(!b16c.tabsShown && b16c.role === null && b16c.inside.join() === 'trnMaxEpochs,trnBatchSize,trnRotation,scale' && b16c.border.startsWith('0px'),
        'one head (Bottom-Up): the same fields, no tabs and no frame', b16c);
    await applyModels(page);

    console.log('\n17. Copies of a long name fit the name field');
    await openModels(page);
    const L60 = 'Top-down mice in the arena, cameras one to four, overnight A';
    const maxLen = await page.$eval('#trnMmName', (n) => n.maxLength);
    await page.locator('#trnMmName').fill(L60);
    await page.keyboard.press('Enter');
    const long17 = (await W14()).find((m) => m.name === L60);
    check(maxLen === 60 && L60.length === 60 && !!long17, 'the name field takes a 60-character name', { maxLen, names: (await W14()).map((m) => m.name) });
    await copyOf(long17.id);
    await copyOf(long17.id);
    const w17 = await W14();
    const copies17 = w17.filter((m) => m.id !== long17.id && m.name.startsWith(L60.slice(0, 50)));
    const shown17 = await nameState();
    check(copies17.map((m) => m.name).sort().join('|') === [L60.slice(0, 53) + ' copy 2', L60.slice(0, 55) + ' copy'].sort().join('|')
        && copies17.every((m) => m.name.length <= 60),
        'its copies are "<cut> copy" and "<cut> copy 2", at most 60 characters each', copies17.map((m) => [m.name, m.name.length]));
    check(shown17.value === L60.slice(0, 53) + ' copy 2' && (await mcards()).some((c) => c.name === shown17.value),
        'the newest copy\'s whole name is in the name field and on its card', shown17.value);
    await applyModels(page);

    console.log('\n18. Start from: only the views that will train');
    const page18 = await context.newPage();
    page18.setDefaultTimeout(30000);
    page18.on('pageerror', (e) => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page18.goto(`${BASE}/index.html`);
    await page18.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });
    await page18.waitForSelector('.panel-rail-btn[data-tab="tabTraining"]', { state: 'attached' });
    await page18.evaluate(async () => { (await import('./ui/training-panel.js')).showTrainingPanel(); });
    const CAMS18 = ['Camera0_mid', 'Camera1_topB', 'Camera5_sideR', '261124_233647.centered_instance.n=800', '261124_233647.centroid.n=800'];
    const r18load = await loadTrainingSession(page18, { cams: CAMS18, unlabelled: CAMS18.slice(3) });
    await openModels(page18);
    const names18 = () => page18.$$eval('#trnMmModels .trn-mm-card .trn-mm-name', (ns) => ns.map((n) => n.textContent));
    const byName18 = await page18.$eval('#trnMmSplitName', (b) => b.textContent);
    check(r18load.views.length === 5 && byName18 === 'By name: mid · top · side',
        'five views (two unlabelled): By name groups only the labelled ones', { views: r18load.views, byName18 });
    await page18.locator('#trnMmSplitEach').click();
    const each18 = await names18();
    check(each18.join() === 'Camera0_mid,Camera1_topB,Camera5_sideR', 'One per view: one model per labelled view, none for the two unlabelled', each18);
    await page18.locator('#trnMmSplitName').click();
    check((await names18()).join() === 'Mid views,Top views,Side views', 'By name: one model per word of the labelled views', await names18());
    // Uncheck a labelled view in Run settings: it will not train, so One per view leaves it out too.
    await page18.click('#trnMmRunFold > summary');
    const box18 = page18.locator('#trnMmRunFold .trn-vrow[data-view="Camera1_topB"] input[type="checkbox"]').first();
    const hasBox = await box18.count();
    if (hasBox) await box18.uncheck();
    await page18.locator('#trnMmSplitEach').click();
    const each18b = await names18();
    check(hasBox > 0 && each18b.join() === 'Camera0_mid,Camera5_sideR', 'a view unchecked in Run settings gets no model either', { hasBox, each18b });
    await closeModels(page18);
    await page18.close();
} catch (e) {
    console.log('  ✗ threw: ' + (e && e.stack || e));
    fails++;
} finally {
    if (browser) await browser.close();
    server.kill();
}
console.log(fails ? `\n${fails} check(s) failed` : '\nall checks passed');
process.exit(fails ? 1 : 0);
