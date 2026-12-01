/**
 * test-loading-overlay.mjs — the shared loading-overlay progress bar
 * (ui/loading-overlay.js) and the progress contract of the bulk sweep that
 * feeds it (`sweepLazyFrameWindows`, pose/triangulation.js).
 *
 * Pins:
 *   - `showLoadingProgress` writes "<label>: done/total frames…" (the format
 *     Track All always used, now shared by Triangulate All; the counts with
 *     thousands commas, "2,000,000/2,000,000"), the percentage under the bar
 *     (the image check's dialog style — so the line no longer repeats it), the
 *     card's title (kept to hideLoading), the playhead with the fill, sets the bar
 *     fraction, and puts "Step k of n" / detail on the line under the bar;
 *   - a new stage SNAPS the bar (no transition) instead of animating backwards;
 *   - `showLoading` / `hideLoading` hide the bar again;
 *   - the second line estimates the time remaining from the recent rate, says
 *     "Estimating…" until it has data, resets per stage, and clears at 100%;
 *   - `createProgressPacer().due()` is clock-gated, and `yield()` never waits on
 *     an animation frame unless the page is visible (Node, a hidden tab);
 *   - the sweep reports monotonic positions that end exactly at `total`, in both
 *     branches, even when most frames have no data;
 *   - Cancel (`setLoadingCancel` / `opts.onCancel`, a session-folder load): the
 *     button and Esc call the handler ONCE, the line then reads "Cancelling…"
 *     whatever the run writes next, Esc is left to a dialog open over the card,
 *     and `hideLoading` takes the button and the key listener away.
 *
 * Run:  node tests/test-loading-overlay.mjs
 */
import { register } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let passed = 0, failed = 0;
const failures = [];
function ok(cond, msg) {
    if (cond) { passed++; }
    else { failed++; failures.push(msg); console.error('  ✗ ' + msg); }
}
function eq(actual, expected, msg) {
    ok(actual === expected, `${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}
function group(name) { console.log('\n• ' + name); }

// --- a DOM just big enough for the overlay ----------------------------------
function fakeEl(id, classes = []) {
    const set = new Set(classes);
    const attrs = {};
    return {
        id, textContent: '', style: {}, dataset: {},
        classList: {
            add: (c) => set.add(c), remove: (c) => set.delete(c),
            contains: (c) => set.has(c),
            toggle: (c, on) => { if (on === undefined) on = !set.has(c); on ? set.add(c) : set.delete(c); return on; },
        },
        setAttribute: (k, v) => { attrs[k] = v; },
        getAttribute: (k) => attrs[k],
    };
}
const els = {
    loadingOverlay: fakeEl('loadingOverlay', ['hidden']),
    loadingStatus: fakeEl('loadingStatus'),
    loadingEta: fakeEl('loadingEta', ['hidden']),
    loadingProgress: fakeEl('loadingProgress', ['hidden']),
    loadingProgressFill: fakeEl('loadingProgressFill'),
    loadingSubstatus: fakeEl('loadingSubstatus', ['hidden']),
    loadingTitle: fakeEl('loadingTitle', ['hidden']),
    loadingSpinner: fakeEl('loadingSpinner'),
    loadingPct: fakeEl('loadingPct', ['hidden']),
    loadingProgressHead: fakeEl('loadingProgressHead'),
    loadingCancel: Object.assign(fakeEl('loadingCancel'), { hidden: true, disabled: false, onclick: null }),
};
globalThis.__BENCH = { nodeWeights: {}, thresholds: {} };
globalThis.document = { getElementById: (id) => els[id] || null };
globalThis.window = globalThis;

register(pathToFileURL(path.join(ROOT, 'scripts', 'bench', 'hooks.mjs')).href);
const overlay = await import(pathToFileURL(path.join(ROOT, 'ui', 'loading-overlay.js')).href);
const { showLoading, hideLoading, showLoadingProgress, createProgressPacer,
        estimateRemainingMs, formatRemaining, __setLoadingOverlayClock,
        setLoadingCancel, CANCELLING_TEXT } = overlay;
const { state } = await import(pathToFileURL(path.join(ROOT, 'ui', 'app-state.js')).href);
const { sweepLazyFrameWindows } =
    await import(pathToFileURL(path.join(ROOT, 'pose', 'triangulation.js')).href);

const hidden = (id) => els[id].classList.contains('hidden');
const frac = () => parseFloat(els.loadingProgressFill.dataset.fraction);
const snapped = () => els.loadingProgressFill.classList.contains('no-anim');

// ---------------------------------------------------------------------------
group('showLoadingProgress — text, bar, step line');
{
    showLoadingProgress('Assigning identities', 9000, 36000);
    eq(els.loadingStatus.textContent, 'Assigning identities: 9,000/36,000 frames…',
        'Track All keeps its exact text, the counts with thousands commas');
    ok(!hidden('loadingOverlay'), 'overlay shown');
    ok(!hidden('loadingProgress'), 'bar shown');
    eq(frac(), 0.25, 'bar fraction = done/total');
    eq(els.loadingProgressFill.style.transform, 'scaleX(0.25)', 'fill scaled with a transform');
    eq(els.loadingProgress.getAttribute('aria-valuenow'), '25', 'aria-valuenow tracks the percentage');
    ok(hidden('loadingSubstatus'), 'no step/detail line for a single-stage run with no detail');

    showLoadingProgress('Triangulating', 12000, 36000, { detail: 'Refined · 36,000 groups' });
    eq(els.loadingStatus.textContent, 'Triangulating: 12,000/36,000 frames…',
        'Triangulate All uses the same format');
    eq(els.loadingSubstatus.textContent, 'Refined · 36,000 groups', 'detail goes under the bar');
    showLoadingProgress('Triangulating', 2000000, 2000000);
    eq(els.loadingStatus.textContent, 'Triangulating: 2,000,000/2,000,000 frames…', 'a comma every three digits, however big');
    showLoadingProgress('Triangulating', 999, 1000);
    eq(els.loadingStatus.textContent, 'Triangulating: 999/1,000 frames…', '…and none below a thousand');

    showLoadingProgress('Assigning identities', 1, 2, { step: 2, steps: 2 });
    eq(els.loadingSubstatus.textContent, 'Step 2 of 2', 'multi-stage runs label the step');
    showLoadingProgress('Assigning identities', 1, 2, { step: 1, steps: 1 });
    ok(hidden('loadingSubstatus'), '"Step 1 of 1" is never shown');

    showLoadingProgress('X', 35999, 36000);
    eq(els.loadingStatus.textContent, 'X: 35,999/36,000 frames…', 'no percentage on the line: it is the number under the bar');
    eq(els.loadingPct.textContent, '99%', 'the percentage under the bar is floored — 100% only when done');
    ok(!hidden('loadingPct') && hidden('loadingSpinner'), 'with a bar: the percentage shows, the spinner does not');
    eq(els.loadingProgressHead.style.transform, 'translateX(' + (100 * 35999 / 36000) + '%)', 'the playhead moves with the fill');
    showLoadingProgress('X', 5, 0);
    eq(frac(), 0, 'total 0 does not divide by zero');
}

group('showLoadingProgress — animate forward, snap on a new stage');
{
    hideLoading();
    showLoadingProgress('Loading frames', 0, 100, { step: 1, steps: 2 });
    ok(snapped(), 'first update after the bar was hidden snaps');
    showLoadingProgress('Loading frames', 50, 100, { step: 1, steps: 2 });
    ok(!snapped(), 'forward progress animates');
    showLoadingProgress('Loading frames', 100, 100, { step: 1, steps: 2 });
    showLoadingProgress('Assigning identities', 0, 100, { step: 2, steps: 2 });
    ok(snapped(), 'the next stage starting at 0 snaps instead of rewinding visibly');
    eq(frac(), 0, 'new stage starts empty');
}

group('showLoading / hideLoading hide the bar');
{
    showLoadingProgress('Triangulating', 10, 100, { detail: 'DLT' });
    showLoading('Loading videos…');
    ok(hidden('loadingProgress'), 'indeterminate showLoading hides the bar');
    ok(hidden('loadingSubstatus'), '…and the detail line');
    ok(hidden('loadingPct') && !hidden('loadingSpinner'), '…and the percentage, and shows the spinner instead');
    eq(els.loadingStatus.textContent, 'Loading videos…', 'text replaced');
    showLoadingProgress('Triangulating', 10, 100);
    hideLoading();
    ok(hidden('loadingOverlay') && hidden('loadingProgress'), 'hideLoading hides overlay and bar');
    eq(frac(), 0, 'hideLoading resets the fill');
    eq(els.loadingProgressHead.style.transform, 'translateX(0%)', '…and the playhead');
}

group('the card\'s title: set by an operation, kept to hideLoading');
{
    hideLoading();
    ok(hidden('loadingTitle'), 'no title unless an operation gives one');
    showLoadingProgress('Triangulating', 0, 100, { title: 'Triangulate All', detail: 'DLT' });
    ok(!hidden('loadingTitle') && els.loadingTitle.textContent === 'Triangulate All', 'an operation names itself');
    showLoadingProgress('Triangulating', 50, 100, { detail: 'DLT' });
    eq(els.loadingTitle.textContent, 'Triangulate All', 'progress calls deep in the run need not repeat it');
    showLoading('Loading frames…');
    eq(els.loadingTitle.textContent, 'Triangulate All', '…nor does a message mid-run');
    showLoading('Checking…', { title: 'Checking ID switches (body size)' });
    eq(els.loadingTitle.textContent, 'Checking ID switches (body size)', 'another title replaces it');
    hideLoading();
    ok(hidden('loadingTitle') && els.loadingTitle.textContent === '', 'hideLoading clears it, so the next operation starts untitled');
    showLoading('Loading project…');
    ok(hidden('loadingTitle'), '…as a load that names none shows none');
    hideLoading();
}

group('Cancel — opt-in, once, "Cancelling…", Esc, removed with the card');
{
    // a window just big enough for the key listener
    const keyListeners = [];
    globalThis.addEventListener = (type, fn, capture) => { if (type === 'keydown') keyListeners.push({ fn, capture }); };
    globalThis.removeEventListener = (type, fn, capture) => {
        const i = keyListeners.findIndex((l) => l.fn === fn && l.capture === capture);
        if (type === 'keydown' && i >= 0) keyListeners.splice(i, 1);
    };
    const press = (key) => {
        const e = { key, defaultPrevented: false, stopped: false,
            preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
        keyListeners.slice().forEach((l) => l.fn(e));
        return e;
    };
    const btn = els.loadingCancel;
    try {
        hideLoading();
        showLoading('Loading project…');
        ok(btn.hidden && keyListeners.length === 0, 'a card without onCancel has no Cancel and takes no key');
        eq(press('Escape').defaultPrevented, false, '…so Esc goes on to the app');

        let calls = 0;
        const onCancel = () => { calls++; };
        showLoading('Scanning folder...', { onCancel });
        ok(!btn.hidden && !btn.disabled, 'onCancel shows the Cancel button');
        eq(keyListeners.length, 1, 'one key listener');
        ok(keyListeners[0].capture === true, 'in the capture phase, ahead of the app\'s own Esc handlers');
        showLoadingProgress('Parsing annotations', 1, 4, { unit: 'cameras' });
        ok(!btn.hidden && keyListeners.length === 1, 'kept across the run\'s later calls, which need not repeat it');
        showLoading('Loading calibration...', { onCancel });
        eq(keyListeners.length, 1, 'arming again with the same handler adds no second listener');

        btn.onclick();
        eq(calls, 1, 'the button calls onCancel');
        eq(els.loadingStatus.textContent, CANCELLING_TEXT, 'the line reads "Cancelling…"');
        ok(btn.disabled, 'the button is disabled once cancelled');
        btn.onclick();
        const e = press('Escape');
        eq(calls, 1, 'a second click / Esc does not call it again');
        ok(e.defaultPrevented && e.stopped, 'Esc on a cancellable card is still taken (not passed to the app)');
        showLoadingProgress('Loading videos', 2, 4, { unit: 'videos' });
        eq(els.loadingStatus.textContent, CANCELLING_TEXT, 'progress written after the cancel keeps "Cancelling…"');
        showLoading('Building session data...');
        eq(els.loadingStatus.textContent, CANCELLING_TEXT, '…as does a message');
        showLoading('Loading calibration...', { onCancel });
        eq(els.loadingStatus.textContent, CANCELLING_TEXT, 're-arming with the same handler keeps the cancel asked for');

        hideLoading();
        ok(btn.hidden && keyListeners.length === 0 && btn.onclick === null, 'hideLoading removes the button and the key listener');
        showLoading('Next operation');
        eq(els.loadingStatus.textContent, 'Next operation', 'the next card starts afresh');

        // Esc
        let escCalls = 0;
        setLoadingCancel(() => { escCalls++; });
        eq(press('a').defaultPrevented, false, 'other keys pass');
        const esc = press('Escape');
        ok(escCalls === 1 && esc.defaultPrevented && esc.stopped, 'Esc cancels, and is stopped there');
        hideLoading();

        // a dialog over the card keeps its own Esc
        let underDialog = 0;
        showLoading('Scanning folder...', { onCancel: () => { underDialog++; } });
        globalThis.document.querySelectorAll = () => [{ getClientRects: () => [1] }];
        eq(press('Escape').defaultPrevented, false, 'with a dialog open over the card, Esc is the dialog\'s');
        eq(underDialog, 0, '…and does not cancel');
        globalThis.document.querySelectorAll = () => [{ getClientRects: () => [] }];
        press('Escape');
        eq(underDialog, 1, 'a hidden dialog layer does not count');
        delete globalThis.document.querySelectorAll;

        // the card hidden: Esc is not the card's
        showLoading('x', { onCancel: () => { underDialog++; } });
        els.loadingOverlay.classList.add('hidden');
        press('Escape');
        eq(underDialog, 1, 'a hidden card takes no Esc');
        setLoadingCancel(null);
        ok(btn.hidden && keyListeners.length === 0, 'setLoadingCancel(null) takes Cancel away without hiding the card');
        hideLoading();
    } finally {
        delete globalThis.addEventListener;
        delete globalThis.removeEventListener;
    }
}

group('time remaining — formatting');
{
    eq(formatRemaining(4000), 'Less than 10 s remaining', 'under 10 s');
    eq(formatRemaining(43000), 'About 45 s remaining', 'rounded to 5 s');
    eq(formatRemaining(60000), 'About 1 min remaining', 'whole minute');
    eq(formatRemaining(71000), 'About 1 min 10 s remaining', 'min + s');
    eq(formatRemaining(14.4 * 60000), 'About 14 min remaining', 'minutes past 10 min');
    eq(formatRemaining(125 * 60000), 'About 2 h 5 min remaining', 'hours');
}

group('time remaining — estimator');
{
    const lin = (n, perSec) => Array.from({ length: n }, (_, i) => ({ t: i * 250, done: Math.round(i * 250 / 1000 * perSec) }));
    eq(estimateRemainingMs(lin(4, 400), 300, 36000), null, 'null before 1.5 s of samples');
    const s = lin(41, 400);                        // 10 s at 400 frames/s -> done 4000
    eq(Math.round(estimateRemainingMs(s, 4000, 36000)), 80000, 'steady rate: (36000-4000)/400 = 80 s');
    // Work slows to 100 frames/s for the last 10 s: the window follows it.
    const slow = s.concat(Array.from({ length: 40 }, (_, i) => ({ t: 10000 + (i + 1) * 250, done: 4000 + (i + 1) * 25 })));
    eq(Math.round(estimateRemainingMs(slow, 5000, 36000)), 310000, 'the recent rate wins after a slowdown');
    eq(estimateRemainingMs([{ t: 0, done: 10 }, { t: 2000, done: 10 }], 10, 36000), null,
        'no progress at all -> still estimating, never Infinity');
}

group('time remaining — the second line in the overlay');
{
    let now = 0;
    __setLoadingOverlayClock(() => now);
    hideLoading();
    showLoadingProgress('Triangulating', 0, 36000);
    eq(els.loadingEta.textContent, 'Estimating time remaining…', 'starts as "Estimating…"');
    ok(!hidden('loadingEta'), 'ETA line shown');
    for (let i = 1; i <= 40; i++) { now = i * 250; showLoadingProgress('Triangulating', i * 100, 36000); }
    // 4000 frames in 10 s = 400/s; 32000 left -> 80 s.
    eq(els.loadingEta.textContent, 'About 1 min 20 s remaining', 'estimate from the measured rate');
    eq(els.loadingEta.dataset.ms, '80000', 'raw estimate exposed as data-ms (bench reads it)');

    showLoadingProgress('Triangulating', 36000, 36000);
    ok(hidden('loadingEta'), 'cleared at 100%');

    hideLoading();
    showLoadingProgress('Loading frames', 0, 1000, { step: 1, steps: 2 });
    for (let i = 1; i <= 8; i++) { now += 250; showLoadingProgress('Loading frames', i * 50, 1000, { step: 1, steps: 2 }); }
    ok(/in this step$/.test(els.loadingEta.textContent), `multi-stage ETA is scoped to the step ("${els.loadingEta.textContent}")`);
    showLoadingProgress('Assigning identities', 0, 1000, { step: 2, steps: 2 });
    eq(els.loadingEta.textContent, 'Estimating time remaining…', 'a new stage starts a fresh estimate');

    showLoading('Loading videos…');
    ok(hidden('loadingEta'), 'indeterminate showLoading hides the ETA');
    __setLoadingOverlayClock(null);
}

group('createProgressPacer');
{
    const p = createProgressPacer(40);
    ok(!p.due(), 'not due immediately');
    const t = performance.now();
    while (performance.now() - t < 45) { /* spin */ }
    ok(p.due(), 'due once the interval has passed');
    ok(!p.due(), 'due() resets the clock');

    // yield() must not wait for an animation frame unless the page is visible: a
    // hidden tab suspends rAF, so a yield that asked for one would sit on the
    // 100 ms fallback timer, which a background tab throttles to >= 1 s. Pinned by
    // mechanism — a rAF stub that records calls and never fires — not by elapsed
    // time, which flaked under CPU load. The 5 s limit only turns a hang into a
    // failure.
    const settle = (promise) => {
        let timer;
        const hang = new Promise((r) => { timer = setTimeout(() => r('timed out'), 5000); });
        return Promise.race([promise.then(() => 'resolved'), hang]).finally(() => clearTimeout(timer));
    };
    const rafCalls = [];
    globalThis.requestAnimationFrame = (cb) => rafCalls.push(cb);
    try {
        eq(await settle(p.yield()), 'resolved', 'yield() resolves with no visibilityState (the Node path)');
        ok(!p.due(), 'the interval restarts after a yield');
        document.visibilityState = 'hidden';
        eq(await settle(p.yield()), 'resolved', 'yield() resolves in a hidden tab, whose rAF never fires');
        eq(rafCalls.length, 0, 'neither path asked for an animation frame');
        // Control: a visible page DOES ask for one (so the 0 above is not
        // vacuous), and resolves on the fallback timer when it never comes.
        document.visibilityState = 'visible';
        eq(await settle(p.yield()), 'resolved', 'a visible page resolves on the fallback timer when rAF never fires');
        eq(rafCalls.length, 1, 'a visible page asks for an animation frame (control)');
    } finally {
        delete globalThis.requestAnimationFrame;
        delete document.visibilityState;
    }
}

// ---------------------------------------------------------------------------
function makeSession(nFrames, twoD, { windowed = true } = {}) {
    const session = {
        frameGroups: new Map(), instanceGroups: new Map(),
        addFrameGroup(fg) { this.frameGroups.set(fg.frameIdx, fg); },
    };
    for (const f of twoD) session.frameGroups.set(f, { frameIdx: f, instances: new Map(), unlinkedInstances: new Map() });
    if (windowed) {
        session.lazyLoader = { isSync: true, nFrames, getFrameSync() { return null; }, releaseWindow() {} };
    }
    return session;
}
async function sweepProgress(session, opts, workMs) {
    state.session = session;
    state.currentFrame = 0;
    const calls = [];
    await sweepLazyFrameWindows(session, function () {
        const t = performance.now();
        while (performance.now() - t < workMs) { /* simulate work */ }
    }, { ...opts, onProgress: (d, t) => { calls.push([d, t]); } });
    return calls;
}
const monotone = (calls) => calls.every((c, i) => i === 0 || c[0] >= calls[i - 1][0]);

group('sweepLazyFrameWindows — windowed progress is a monotonic position ending at total');
{
    // 5,000 frames, only every 10th has data, ~1.2 s of work: several pacer ticks,
    // across window boundaries (2,000-frame windows).
    const data = Array.from({ length: 500 }, (_, i) => i * 10);
    const calls = await sweepProgress(makeSession(5000, data), {}, 2.4);
    ok(calls.length >= 3, `reports several times on a ~1.2 s sweep (got ${calls.length})`);
    ok(monotone(calls), 'positions never go backwards');
    ok(calls.every(c => c[1] === 5000), 'total is the frame span');
    eq(JSON.stringify(calls[calls.length - 1]), JSON.stringify([5000, 5000]), 'last report is total/total');
}

group('sweepLazyFrameWindows — range-offset sweep reports positions within the range');
{
    const calls = await sweepProgress(makeSession(5000, [1000, 1500, 2999]), { start: 1000, end: 2999 }, 0);
    eq(JSON.stringify(calls[calls.length - 1]), JSON.stringify([2000, 2000]), 'ends at range length');
    ok(calls.every(c => c[0] <= c[1]), 'never exceeds total');
}

group('sweepLazyFrameWindows — non-windowed progress ends at total');
{
    const calls = await sweepProgress(makeSession(0, Array.from({ length: 300 }, (_, i) => i), { windowed: false }), {}, 2.5);
    ok(calls.length >= 2, `reports during the sweep (got ${calls.length})`);
    ok(monotone(calls), 'monotonic');
    eq(JSON.stringify(calls[calls.length - 1]), JSON.stringify([300, 300]), 'last report is total/total');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
    console.error('\nFailures:');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
}
