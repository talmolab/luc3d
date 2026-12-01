/**
 * ui/training-monitor.js — the Training Monitor: one model's live loss curves, opened from its
 * progress row in the Training panel.
 *
 * Port of sleap-app `src/components/monitors/LossViewerDialog.tsx` @ c97c6a5: title "Training
 * Monitor — <model>", the runtime lines (`pose/training-metrics.js`, bold numbers as sleap-app's
 * `renderTitleLine`), the loss plot, the error output of a failed run, and Stop Early / Cancel pinned
 * at the bottom while the shown model is the one training.
 *
 * LUCID changes:
 *  - a strip under the title switches between the run's models (Centroid | Centered Instance …); one not
 *    started yet shows "Empty" in the plot (sleap-app opens one model per dialog and none before it starts);
 *  - the plot is LUCID's canvas port of `LossPlot.tsx` (`ui/connect/loss-plot.js`, the Connect job
 *    viewer's), drawn in LUCID's colours rather than on sleap-app's white plot;
 *  - vanilla DOM card (Esc / ✕ / scrim close, Tab trapped, `data-shortcut-modal`); it redraws on
 *    the panel's refresh, at most every 250 ms;
 *  - the validation / train images (`VizImageViewer`): local runs only (`readFile`), read from the
 *    run folder's `viz/` while sleap-nn writes them (it deletes them when the run ends unless
 *    `keep_viz`); a worker's run folder is not reachable from the page. sleap-nn sends `epoch_end`
 *    before it saves that epoch's images, so an image is shown only once it is a whole PNG, and the
 *    monitor looks again every second (sleap-app reads once per epoch).
 */
import { createLossPlot } from './connect/loss-plot.js?v=f45263348f18';
import { trapModal } from './connect/layers.js?v=f45263348f18';
import { el, button } from './panel-form.js?v=f45263348f18';
import { rowRuntimeLines } from '../pose/training-metrics.js?v=f45263348f18';

let open = null;

/** How often, and how many times while the model trains, the monitor looks again for an epoch's image. */
const VIZ_RETRY_MS = 1000;
const VIZ_MAX_TRIES = 120;

/** sleap-nn's viz file for an epoch (0-based): `validation.0003.png`. */
function vizName(kind, epoch) { return kind + '.' + String(epoch).padStart(4, '0') + '.png'; }

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const PNG_IEND = [0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82];   // "IEND" + its CRC: the last 8 bytes

/**
 * A whole PNG file: the signature at the start and the IEND chunk at the end. A file sleap-nn is still
 * writing (or one that does not exist yet: 0 bytes) is not, and would show as a broken image.
 * @param {Uint8Array|null|undefined} b
 */
export function isCompletePng(b) {
    if (!b || b.length < PNG_SIGNATURE.length + 12) return false;
    for (let i = 0; i < 8; i++) if (b[i] !== PNG_SIGNATURE[i] || b[b.length - 8 + i] !== PNG_IEND[i]) return false;
    return true;
}

/** Wrap numbers (ints, decimals, mm:ss, exponents) in <strong> (sleap-app `renderTitleLine`). */
function titleLine(text) {
    const d = el('div');
    String(text).split(/(\d+:\d+|\d+\.\d+e[-+]?\d+|\d+(?:\.\d+)?)/g).forEach(function (p) {
        if (/^(?:\d+:\d+|\d+\.\d+e[-+]?\d+|\d+(?:\.\d+)?)$/.test(p)) d.appendChild(el('strong', null, p));
        else if (p) d.appendChild(document.createTextNode(p));
    });
    return d;
}

/**
 * Open the monitor (one at a time; opening another replaces the shown one).
 * @param {{
 *   rows?: () => Object[],          // every model of the run, in order: a strip above the plot switches between them
 *   index?: number,                 // the one shown first (default 0)
 *   row?: () => Object,             // or one model only (a progress row: `emptyModelProgress` shape + times)
 *   runStatus: () => string,        // 'running' | 'completed' | 'error' | 'idle'
 *   isActive: (row: Object) => boolean,   // that model is the one training now (Stop Early / Cancel)
 *   errorLines: () => string[],
 *   onStopEarly: () => void, onCancel: () => void,
 *   onShow?: (index: number) => void,     // another model was picked in the strip
 *   readFile?: ((path: string) => Promise<Uint8Array>) | null,   // local runs: the viz images
 * }} o
 * @returns {{update: () => void, close: () => void, isOpen: () => boolean, show: (index: number) => void, index: () => number}}
 */
export function openTrainingMonitor(o) {
    if (open) open.close();
    const scrim = el('div', 'trn-mon-scrim');
    scrim.id = 'trnMonitor';
    scrim.setAttribute('data-shortcut-modal', '1');
    const card = el('div', 'trn-mon');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    const head = el('div', 'trn-mon-head');
    const title = el('span', 'trn-mon-title');
    title.id = 'trnMonTitle';
    const x = button('', 'trn-mon-x', 'x');
    x.setAttribute('aria-label', 'Close');
    head.appendChild(title); head.appendChild(x);
    card.setAttribute('aria-labelledby', 'trnMonTitle');
    // The run's models (e.g. Centroid | Centered Instance): shown only when there are several.
    const rowsOf = o.rows || function () { const r = o.row(); return r ? [r] : []; };
    let idx = Math.max(0, o.index || 0), modelsKey = null;
    const models = el('div', 'trn-seg trn-mon-models');
    models.id = 'trnMonModels';
    models.setAttribute('role', 'tablist');
    models.setAttribute('aria-label', 'Models');
    const body = el('div', 'trn-mon-body');
    const errBox = el('div', 'trn-errout');
    errBox.appendChild(el('span', 'inf-label', 'Training error output (sleap-nn)'));
    const errPre = el('pre', 'inf-log');
    errBox.appendChild(errPre);
    const runtime = el('div', 'trn-mon-runtime');
    runtime.id = 'trnMonRuntime';
    const plotHost = el('div', 'trn-mon-plot');
    body.appendChild(errBox); body.appendChild(runtime); body.appendChild(plotHost);
    // Validation / train prediction images (sleap-nn: <run>/viz/{validation,train}.NNNN.png, 0-based).
    const viz = el('div', 'trn-mon-viz');
    viz.id = 'trnMonViz';
    const vizHead = el('div', 'trn-mon-vizhead');
    const vizTabs = el('div', 'trn-seg');
    let vizKind = 'validation';
    [['validation', 'Validation'], ['train', 'Train']].forEach(function (k) {
        const b = button(k[1], 'trn-seg-btn');
        b.dataset.kind = k[0];
        b.addEventListener('click', function () {
            vizKind = k[0]; vizShown = ''; vizWant = '';
            if (vizRetry) { clearTimeout(vizRetry); vizRetry = null; }
            paint();
        });
        vizTabs.appendChild(b);
    });
    const vizLabel = el('span', 'trn-mon-vizlabel');
    vizHead.appendChild(vizTabs); vizHead.appendChild(vizLabel);
    const vizImg = el('img', 'trn-mon-vizimg');
    vizImg.alt = 'Sample predictions of the shown epoch';
    const vizEmpty = el('div', 'trn-mon-vizempty');
    viz.appendChild(vizHead); viz.appendChild(vizImg); viz.appendChild(vizEmpty);
    body.appendChild(viz);
    // vizShown: the image on screen (a complete file); vizWant / vizTries: the newest epoch's image and how
    // often it was not ready yet (sleap-nn sends epoch_end BEFORE it draws and saves that epoch's images).
    let vizShown = '', vizUrl = null, vizBusy = false, vizRetry = null, vizWant = '', vizTries = 0;
    const foot = el('div', 'trn-mon-foot');
    const stop = button('Stop Early', 'btn btn-sm trn-stop');
    stop.id = 'trnMonStopEarly';
    const cancel = button('Cancel', 'btn btn-sm inf-btn-danger');
    cancel.id = 'trnMonCancel';
    foot.appendChild(stop); foot.appendChild(cancel);
    card.appendChild(head); card.appendChild(models); card.appendChild(body); card.appendChild(foot);
    scrim.appendChild(card);
    document.body.appendChild(scrim);

    const plot = createLossPlot(plotHost, { height: 320, titleLines: false });
    const trap = trapModal(scrim, card, { onEscape: function () { close(); } });
    let last = 0, pending = null, closed = false;

    function paint() {
        if (closed) return;
        last = Date.now();
        const rows = rowsOf();
        if (idx >= rows.length) idx = Math.max(0, rows.length - 1);
        const r = rows[idx];
        if (!r) return;
        paintModels(rows);
        const st = o.runStatus();
        title.textContent = 'Training Monitor — ' + r.label;
        runtime.textContent = '';
        if (r.epochSamples.length || r.status === 'running') rowRuntimeLines(r, Date.now()).forEach(function (l) { runtime.appendChild(titleLine(l)); });
        // A model that has not started yet (the run's later ones): "Empty", not "Waiting for first epoch".
        plot.update({ model: r, status: r.status === 'running' ? 'running' : st, emptyText: r.status === 'pending' ? 'Empty' : null });
        paintViz(r);
        const errs = st === 'error' ? o.errorLines() : [];
        errBox.hidden = errs.length === 0;
        errPre.textContent = errs.join('\n');
        foot.hidden = !o.isActive(r);
    }
    function paintModels(rows) {
        models.hidden = rows.length < 2;
        const key = rows.map(function (r) { return r.label; }).join('\n');
        if (key !== modelsKey) {
            modelsKey = key;
            models.textContent = '';
            rows.forEach(function (r, i) {
                const b = button(r.label, 'trn-seg-btn trn-mon-model');
                b.dataset.index = String(i);
                b.setAttribute('role', 'tab');
                b.addEventListener('click', function () { show(i); });
                models.appendChild(b);
            });
        }
        rows.forEach(function (r, i) {
            const b = models.children[i];
            b.setAttribute('aria-selected', i === idx ? 'true' : 'false');
            b.setAttribute('aria-pressed', i === idx ? 'true' : 'false');
            b.title = r.status === 'pending' ? 'Not started yet' : '';
        });
    }
    /** Show the run's model `i` (its plot, runtime lines, images, Stop Early / Cancel). */
    function show(i) {
        if (closed || i === idx || i < 0 || i >= rowsOf().length) return;
        // The card keeps the tallest height it has had, so the strip stays under the pointer going back and forth
        // (a model with no plot yet is shorter, and the card is centred).
        card.style.minHeight = Math.max(parseFloat(card.style.minHeight) || 0, card.offsetHeight) + 'px';
        idx = i;
        vizShown = ''; vizWant = ''; vizTries = 0;
        if (vizRetry) { clearTimeout(vizRetry); vizRetry = null; }
        vizImg.hidden = true; vizLabel.textContent = '';
        plot.resetZoom();
        if (o.onShow) o.onShow(i);
        paint();
    }
    /** The images' source: the shown model's run folder + Validation / Train (an image read for another is dropped). */
    function vizKey() { const r = rowsOf()[idx]; return (r && r.runDir) + '|' + vizKind; }
    function paintViz(r) {
        viz.hidden = !o.readFile || !r.runDir;
        if (viz.hidden) return;
        for (const b of vizTabs.children) b.setAttribute('aria-pressed', b.dataset.kind === vizKind ? 'true' : 'false');
        const last = r.epochSamples.length ? r.epochSamples[r.epochSamples.length - 1].epoch : null;
        if (last == null) { vizLabel.textContent = ''; vizImg.hidden = true; vizEmpty.textContent = 'Images appear after the first epoch.'; vizEmpty.hidden = false; return; }
        const want = vizName(vizKind, last);
        if (want !== vizWant) { vizWant = want; vizTries = 0; }
        const limit = r.status === 'running' ? VIZ_MAX_TRIES : 3;
        if (want === vizShown || vizBusy || vizRetry || vizTries >= limit) return;
        vizBusy = true;
        const sep = String(r.runDir).indexOf('\\') !== -1 && String(r.runDir).indexOf('/') === -1 ? '\\' : '/';
        const read = function (name) {
            return o.readFile(r.runDir + sep + 'viz' + sep + name).then(function (b) { return isCompletePng(b) ? b : null; }, function () { return null; });
        };
        // The newest image; while it is missing or half-written, the previous epoch's (when none of this kind is up).
        const key = vizKey(), shownKind = vizShown.indexOf(vizKind + '.') === 0;
        read(want).then(function (bytes) {
            if (bytes) return { name: want, bytes: bytes };
            if (shownKind || last < 1) return null;
            const prev = vizName(vizKind, last - 1);
            return read(prev).then(function (b) { return b ? { name: prev, bytes: b } : null; });
        }).then(function (got) {
            vizBusy = false;
            if (closed) return;
            if (key !== vizKey()) { paint(); return; }   // another model or tab was picked meanwhile
            if (got) showViz(got.name, got.bytes);
            if (got && got.name === want) return;
            vizTries++;
            // Not written yet: look again while the model trains (sleap-nn deletes viz/ when a run ends, unless
            // it keeps it), a few times after that.
            if (vizTries < limit) {
                vizRetry = setTimeout(function () { vizRetry = null; paint(); }, VIZ_RETRY_MS);
            }
            if (!got && !shownKind) {
                vizLabel.textContent = want;
                vizImg.hidden = true;
                vizEmpty.textContent = vizRetry ? 'Waiting for sleap-nn to save this epoch\'s image…'
                    : 'No image for this epoch (sleap-nn removes them when a run ends, unless it keeps them).';
                vizEmpty.hidden = false;
            }
        });
    }
    function showViz(name, bytes) {
        if (vizUrl) URL.revokeObjectURL(vizUrl);
        vizUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
        vizImg.src = vizUrl;
        vizImg.hidden = false;
        vizEmpty.hidden = true;
        vizLabel.textContent = name;
        vizShown = name;
    }
    // Never the broken-image icon: a file that passed the PNG check but does not decode is named instead.
    vizImg.addEventListener('error', function () {
        if (closed || vizImg.hidden) return;
        vizImg.hidden = true;
        vizEmpty.textContent = 'Could not show ' + vizShown + '.';
        vizEmpty.hidden = false;
    });

    function update() {
        if (closed) return;
        const wait = 250 - (Date.now() - last);
        if (wait <= 0) { paint(); return; }
        if (!pending) pending = setTimeout(function () { pending = null; paint(); }, wait);
    }
    function close() {
        if (closed) return;
        closed = true;
        if (pending) clearTimeout(pending);
        if (vizRetry) clearTimeout(vizRetry);
        trap.release();
        trap.restoreFocus();
        plot.destroy();
        if (vizUrl) URL.revokeObjectURL(vizUrl);
        scrim.remove();
        if (open === api) open = null;
    }
    x.addEventListener('click', close);
    scrim.addEventListener('mousedown', function (e) { if (e.target === scrim) close(); });
    stop.addEventListener('click', function () { o.onStopEarly(); });
    cancel.addEventListener('click', function () { o.onCancel(); });
    const api = { update: update, close: close, isOpen: function () { return !closed; }, show: show, index: function () { return idx; } };
    open = api;
    paint();
    x.focus();
    return api;
}

/** The open monitor, or null. */
export function trainingMonitor() { return open; }
