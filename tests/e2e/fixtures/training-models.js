/**
 * Shared by the Training panel e2e tests: the Models modal (Training ▸ Edit models…, `ui/training-models-modal.js`)
 * holds every model's settings and the run settings; the panel shows a summary. These open it, close it (every way
 * out keeps the edits: Continue, Esc, ✕, a click outside), add the all-views model (a fresh panel has none) and set
 * the shown model's type through it.
 */

/** Open the Models modal; `o.run`: through the Run summary's Edit (the Run settings fold opens). */
export async function openModels(page, o) {
    await page.click(o && o.run ? '#trnEditRun' : '#trnEditModels');
    await page.waitForSelector('#trnModelsModal');
    if (o && o.run) await page.waitForFunction(() => document.getElementById('trnMmRunFold').open);
}

/** Continue: close the modal (its edits are kept) and wait for it to be gone. */
export async function applyModels(page) {
    await closeModels(page, 'continue');
}

/**
 * Close the modal one way (each keeps the edits) and wait for it to be gone, with real input:
 * 'continue' (the button), 'esc', 'x' (the header's ✕) or 'outside' (a click on the scrim, beside the card).
 */
export async function closeModels(page, how) {
    if (!how || how === 'continue') await page.locator('#trnMmApply').click();
    else if (how === 'esc') await page.keyboard.press('Escape');
    else if (how === 'x') await page.locator('#trnModelsModal .inf-mm-head button[aria-label="Close"]').click();
    else if (how === 'outside') {
        const r = await page.locator('#trnModelsModal .trn-mm').boundingBox();
        const vp = page.viewportSize();
        // The widest margin beside the card (it is centred, at most 1240 px wide).
        const x = r.x > vp.width - (r.x + r.width) ? r.x / 2 : (r.x + r.width + vp.width) / 2;
        await page.mouse.click(x, r.y + r.height / 2);
    } else throw new Error('closeModels: unknown way ' + how);
    await page.waitForFunction(() => !document.getElementById('trnModelsModal'));
}

/**
 * Add sleap-app's training as a user would (a fresh panel has no model): Edit models… ▸ One model, all views ▸ Continue.
 * Needs a session open (the split is off without views).
 */
export async function addAllViewsModel(page) {
    await openModels(page);
    await page.click('#trnMmSplitAll');
    await page.waitForSelector('#trnMmModels .trn-mm-card[data-model]');
    await applyModels(page);
}

/** Set the shown model's Model Type in the modal and Continue. */
export async function setModelType(page, type) {
    await openModels(page);
    await page.selectOption('#trnModelType', type);
    await applyModels(page);
}

/** Set a number field of the shown model in the open modal (e.g. '#trnMaxEpochs'). */
export async function setModelNumber(page, sel, value) {
    await page.fill(sel, String(value));
    await page.dispatchEvent(sel, 'change');
}
