/**
 * ui/training-models-modal.js — the Training panel's "Models to train" modal (Training ▸ Edit models…): the
 * reverse of Inference ▸ Assign models…. The user makes models (+ New model, or a split of the views), gives
 * each one camera views (the views whose labelled frames train it; a view may train several models) and sets
 * each model's settings in a side panel.
 *
 * Layout:
 *   - the centre column: the Models fold (open by default): "Start from" (one model for all views / one per view /
 *     by name, over the views that will train: labelled and checked, every view while none is; the new models
 *     start from the shown model's settings, as + New model does) and + New model, then
 *     one card per model with its view tags (✕ takes a view out, "+ Add view" puts one in), its type and a
 *     line of its settings. A click anywhere on a card selects its model (but on the card's ✕, a tag's ✕ or
 *     "+ Add view"); a right-click anywhere on it (its controls too) opens its menu: Rename (the side panel's name
 *     field, focused with its text selected), Make copy ("X copy", "X copy 2", …, right after it, selected) and
 *     Delete (as its ✕); then the Views table, folded by default and scrolling within a capped height
 *     (one row per camera: its labelled frames, a toggle per model, and which model's predictions it gets
 *     after training when several models train it); then the run's settings, folded (built by the panel);
 *   - the side panel: the selected model's name, a text field (typing renames the card live, Enter commits, Esc
 *     goes back to the name it had when focused; an emptied name keeps the model's last one), its settings (built by
 *     the panel: Model Type & Configs, Hyperparameters, Full Configuration…), and Delete; it folds to a strip.
 *     There is no default model: with
 *     none (a fresh panel, or the last one deleted) the Models area and the side panel say how to add one;
 *   - the 3D view (`ui/models-3d-pane.js`, the Inference modal's): each camera wears its model's colour, the
 *     selected model's pyramids are lit, and HOVER lights a camera (a tag, a row or the camera itself in 3D)
 *     or a model's cameras (its card). A click on a camera in 3D puts it in the selected model or takes it out.
 *
 * Edits go to the working copy the panel passes (`o.work`: `{models, runCfg}`), and EVERY way out hands it back
 * (`onApply`): Continue, Esc, ✕, and a click on the scrim (a press AND a release on it: a drag from inside the
 * card that ends outside never closes). Nothing discards, and closing never waits on a problem (the panel lists
 * them). A dialog above (Full Configuration) takes Esc and its own outside click first; so do, in this order, a
 * card's open menu (Esc, a press elsewhere, even on the scrim) and the name field being typed in (Esc reverts it).
 * The card moves by dragging its header and resizes from its corner; ⤢ fills the window.
 * A `data-shortcut-modal` scrim, so no app shortcut acts on the view behind it.
 *
 * Data: `pose/training-models.js` (plain, Node-tested).
 */
import { trapModal } from './connect/layers.js?v=f45263348f18';
import { createModels3DPane } from './models-3d-pane.js?v=f45263348f18';
import {
    modelViews, modelsOfView, toggleModelView, addModelViews, removeModelViews, splitViews, viewTokens, inferenceModelOf, copyModel,
    MODEL_NAME_MAX,
} from '../pose/training-models.js?v=f45263348f18';

const UNASSIGNED_COLOR = '#6b6b6b';

let current = null;

/** The open modal's handle, or null. */
export function trainingModelsModal() { return current; }

function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
}

function btn(cls, text, title) {
    const b = el('button', cls, text);
    b.type = 'button';
    if (title) { b.title = title; b.setAttribute('aria-label', title); }
    return b;
}

function plural(n, word) { return n.toLocaleString('en-US') + ' ' + word + (n === 1 ? '' : 's'); }

function swatch(color) {
    const s = el('span', 'inf-mm-swatch');
    s.style.background = color;
    return s;
}

/** A swatch split between the colours of every model a view trains (grey: none). */
function viewSwatchBg(ms) {
    if (!ms.length) return UNASSIGNED_COLOR;
    if (ms.length === 1) return ms[0].color;
    const step = 100 / ms.length;
    return 'conic-gradient(' + ms.map(function (m, i) { return m.color + ' ' + (i * step) + '% ' + ((i + 1) * step) + '%'; }).join(', ') + ')';
}

/**
 * Open the modal (one at a time).
 *
 * @param {{
 *   work: {models: object[], runCfg: {inferWith: Object<string,string>}},   // the copy the modal edits
 *   allViews: () => string[],                // every camera of the project, in order
 *   available: () => string[],               // the views that can train (labelled, checked)
 *   viewStats: (view: string) => {frames: number, instances: number},
 *   newModel: (models: object[], o: {name?: string, views?: string[], auto?: boolean}, template: object|null) => object,  // starts from `template`'s settings
 *   typeLabel: (m: object) => string,
 *   metaText: (m: object) => string,
 *   status: () => {warn: boolean, text: string},
 *   buildDrawer: (container: HTMLElement, selected: () => object|null) => void,
 *   buildRunSettings: (container: HTMLElement) => void,
 *   refreshForms: (selected: object|null) => void,
 *   isBusy: () => boolean,
 *   onApply: (work: object) => void,         // on every close (not while busy: then every control is off)
 *   onClose: () => void,
 *   initialModelId?: string|null,
 *   openRun?: boolean,
 * }} o
 */
export function openTrainingModelsModal(o) {
    if (current) return current;
    const work = o.work;
    // The asked-for model when it exists, else the first; none only when there is no model at all.
    let selectedId = o.initialModelId && work.models.some(function (m) { return m.id === o.initialModelId; })
        ? o.initialModelId : (work.models[0] ? work.models[0].id : null);
    let drawerOpen = !!selectedId;
    let hover = null;                 // {kind: 'view'|'model', id}
    let menu = null;                  // a card's open right-click menu: {el, id, prev}
    const checked = new Set();
    // Every id a model has had while the modal is open: a split rebuilds the list, and a new model must never take
    // an old model's id (open forms and the user's after-training picks refer to models by id).
    const usedIds = new Set(work.models.map(function (m) { return m.id; }));
    let idSeq = 0;
    usedIds.forEach(function (id) { const k = /^m(\d+)$/.exec(id); if (k) idSeq = Math.max(idSeq, Number(k[1])); });
    function freshModel(list, p, template) {
        const m = o.newModel(list, p, template);
        if (usedIds.has(m.id)) m.id = 'm' + (++idSeq);
        else { const k = /^m(\d+)$/.exec(m.id); if (k) idSeq = Math.max(idSeq, Number(k[1])); }
        usedIds.add(m.id);
        return m;
    }
    function freshId() {
        let id;
        do id = 'm' + (++idSeq); while (usedIds.has(id));
        usedIds.add(id);
        return id;
    }

    /** Rebuild `box` and give focus back to the control that had it (or its model's first control): keyboard users
     *  keep their place when a toggle, a tag ✕ or "+ Add view" re-renders the cards. */
    function keepFocus(box, rebuild) {
        const a = document.activeElement;
        const key = a && box.contains(a) && a.dataset ? a.dataset.fk : null;
        rebuild();
        if (!key) return;
        let next = box.querySelector('[data-fk="' + CSS.escape(key) + '"]');
        if (!next) {
            // The control went away (a tag's ✕): its card's "+ Add view", else the card's name.
            const kind = key.split('|')[0], owner = key.split('|')[1];
            const tries = kind === 'tagx' ? ['add|' + owner, 'name|' + owner] : ['name|' + owner];
            for (const t of tries) { next = box.querySelector('[data-fk="' + CSS.escape(t) + '"]'); if (next) break; }
        }
        if (next && !next.disabled) next.focus();
    }

    function selected() { return work.models.find(function (m) { return m.id === selectedId; }) || null; }
    function allViews() { return o.allViews(); }
    /** The views Start from splits: those that will train (labelled and checked), in the Views table's order, or
     * every view while none can train yet (nothing labelled). A view with no labelled frame, such as a camera of a
     * session opened by mistake, gets no model of its own. */
    function splitViewList() {
        const all = allViews();
        const avail = o.available();
        const can = all.filter(function (v) { return avail.indexOf(v) !== -1; });
        return can.length ? can : all;
    }

    // ---- shell ----
    const scrim = el('div', 'inf-mm-scrim trn-mm-scrim');
    scrim.id = 'trnModelsModal';
    scrim.setAttribute('data-shortcut-modal', '1');
    const card = el('div', 'inf-mm trn-mm');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'trnMmTitle');
    scrim.appendChild(card);

    const head = el('div', 'inf-mm-head');
    const title = el('span', 'inf-mm-title', 'Models to train');
    title.id = 'trnMmTitle';
    const maxBtn = btn('inf-mm-icon', '⤢', 'Fill the window');
    const closeBtn = btn('inf-mm-icon', '✕', 'Close');
    head.appendChild(title);
    head.appendChild(maxBtn);
    head.appendChild(closeBtn);
    card.appendChild(head);

    const body = el('div', 'inf-mm-body');
    const main = el('div', 'inf-mm-main trn-mm-main');
    const drawer = el('div', 'trn-mm-drawer');
    drawer.id = 'trnMmDrawer';
    const pane3d = createModels3DPane({
        ids: { stage: 'trnMm3dStage', toggle: 'trnMm3dToggle', foot: 'trnMm3dFoot' },
        noCalibrationText: 'No calibration loaded, so the cameras can’t be placed. Models still work.',
        onCameraHover: function (name) {
            if (name) hover = { kind: 'view', id: name };
            else if (hover && hover.kind === 'view') hover = null;
            paintFocus();
        },
        onCameraClick: function (name) {
            const m = selected();
            if (!m || o.isBusy() || allViews().indexOf(name) === -1) return;
            toggleModelView(m, name, allViews());
            renderAll();
        },
    });
    body.appendChild(main);
    body.appendChild(drawer);
    body.appendChild(pane3d.el);
    card.appendChild(body);

    const foot = el('div', 'inf-mm-foot');
    const status = el('div', 'inf-mm-status');
    status.id = 'trnMmStatus';
    // Continue is the only button: every way out keeps the edits (nothing to cancel).
    const applyBtn = btn('btn btn-sm btn-primary', 'Continue');
    applyBtn.id = 'trnMmApply';
    foot.appendChild(status);
    foot.appendChild(applyBtn);
    card.appendChild(foot);

    // ---- centre: the Models fold (start from, + New model, the cards), views, run settings ----
    const modelsFold = el('details', 'trn-mm-fold');
    modelsFold.id = 'trnMmModelsFold';
    modelsFold.open = true;
    const modelsSum = el('summary', 'trn-mm-foldhead');
    modelsSum.appendChild(el('span', 'inf-chevron'));
    modelsSum.appendChild(el('span', 'inf-mm-label', 'Models'));
    const modelsCount = el('span', 'trn-mm-foldnote');
    modelsSum.appendChild(modelsCount);
    modelsFold.appendChild(modelsSum);
    const splitRow = el('div', 'trn-mm-split');
    splitRow.appendChild(el('span', 'inf-mm-label', 'Start from'));
    const splitAll = btn('btn btn-sm inf-btn-outline', 'One model, all views');
    splitAll.id = 'trnMmSplitAll';
    const splitEach = btn('btn btn-sm inf-btn-outline', 'One per view');
    splitEach.id = 'trnMmSplitEach';
    const splitName = btn('btn btn-sm inf-btn-outline', 'By name');
    splitName.id = 'trnMmSplitName';
    const addBtn = btn('btn btn-sm trn-mm-addmodel', '+ New model');
    addBtn.id = 'trnMmAddModel';
    splitRow.appendChild(splitAll);
    splitRow.appendChild(splitEach);
    splitRow.appendChild(splitName);
    splitRow.appendChild(addBtn);
    modelsFold.appendChild(splitRow);
    const modelsBox = el('div', 'trn-mm-models');
    modelsBox.id = 'trnMmModels';
    modelsFold.appendChild(modelsBox);
    main.appendChild(modelsFold);

    const viewsFold = el('details', 'trn-mm-fold');
    viewsFold.id = 'trnMmViewsFold';
    const viewsSum = el('summary', 'trn-mm-foldhead');
    viewsSum.appendChild(el('span', 'inf-chevron'));
    viewsSum.appendChild(el('span', 'inf-mm-label', 'Views'));
    const viewsCount = el('span', 'trn-mm-foldnote');
    viewsSum.appendChild(viewsCount);
    viewsFold.appendChild(viewsSum);
    const bulk = el('div', 'inf-mm-bulk');
    viewsFold.appendChild(bulk);
    const viewsBox = el('div', 'trn-mm-views');
    viewsBox.id = 'trnMmViews';
    viewsFold.appendChild(viewsBox);
    main.appendChild(viewsFold);

    const runFold = el('details', 'trn-mm-fold');
    runFold.id = 'trnMmRunFold';
    runFold.open = !!o.openRun;
    const runSum = el('summary', 'trn-mm-foldhead');
    runSum.appendChild(el('span', 'inf-chevron'));
    runSum.appendChild(el('span', 'inf-mm-label', 'Run settings'));
    runSum.appendChild(el('span', 'trn-mm-foldnote', 'every model'));
    runFold.appendChild(runSum);
    const runBox = el('div', 'trn-mm-run inference-panel training-panel');
    runFold.appendChild(runBox);
    main.appendChild(runFold);
    o.buildRunSettings(runBox);

    // ---- side panel: the selected model's settings ----
    const drawerHead = el('div', 'trn-mm-drawerhead');
    const drawerSw = swatch(UNASSIGNED_COLOR);
    const nameInput = el('input', 'trn-mm-nameinput');
    nameInput.type = 'text';
    nameInput.id = 'trnMmName';
    nameInput.setAttribute('aria-label', 'Model name');
    nameInput.maxLength = MODEL_NAME_MAX;
    const foldBtn = btn('inf-mm-icon', '⟩', 'Hide the model settings');
    foldBtn.id = 'trnMmDrawerFold';
    drawerHead.appendChild(drawerSw);
    drawerHead.appendChild(nameInput);
    drawerHead.appendChild(foldBtn);
    const drawerBody = el('div', 'trn-mm-drawerbody inference-panel training-panel');
    const drawerFoot = el('div', 'trn-mm-drawerfoot');
    const delBtn = btn('btn btn-sm inf-btn-danger', 'Delete this model');
    delBtn.id = 'trnMmDelete';
    drawerFoot.appendChild(delBtn);
    const strip = btn('trn-mm-strip', '');
    strip.id = 'trnMmDrawerOpen';
    const drawerEmpty = el('p', 'inf-mm-empty trn-mm-drawerempty', 'Add a model to see its settings here.');
    drawerEmpty.id = 'trnMmDrawerEmpty';
    drawer.appendChild(drawerHead);
    drawer.appendChild(drawerBody);
    drawer.appendChild(drawerFoot);
    drawer.appendChild(strip);
    drawer.appendChild(drawerEmpty);
    o.buildDrawer(drawerBody, selected);

    // ---- render ----
    // The cards are REBUILT only when what they are made of changes (models, names, views, …). A new type or
    // settings line is written into the cards in place, and the selection is a class: a side-panel field commits
    // its pending edit when the pointer is pressed elsewhere (blur → change), and a rebuild then would replace
    // the card (or its ✕) under that press.
    let modelsKey = '';
    function renderModels() {
        const all = allViews();
        const avail = o.available();
        modelsCount.textContent = plural(work.models.length, 'model');
        const key = JSON.stringify([work.models.map(function (m) {
            return [m.id, m.name, m.color, m.auto, modelViews(m, all)];
        }), avail, o.isBusy()]);
        if (key !== modelsKey) {
            modelsKey = key;
            keepFocus(modelsBox, function () { buildModels(all, avail); });
        }
        work.models.forEach(function (m) {
            const c = modelsBox.querySelector('.trn-mm-card[data-model="' + CSS.escape(m.id) + '"]');
            if (!c) return;
            const badge = c.querySelector('.trn-mm-badge'), meta = c.querySelector('.trn-mm-meta');
            const t = o.typeLabel(m), mt = o.metaText(m);
            if (badge.textContent !== t) badge.textContent = t;
            if (meta.textContent !== mt) meta.textContent = mt;
            c.classList.toggle('sel', m.id === selectedId && drawerOpen);
            c.classList.toggle('ctx', !!menu && menu.id === m.id);   // the card whose menu is open
        });
    }

    function buildModels(all, avail) {
        modelsBox.textContent = '';
        if (!work.models.length) {
            const p = el('p', 'inf-mm-empty', 'No models yet. + New model, or start from a split above.');
            p.id = 'trnMmNoModels';
            modelsBox.appendChild(p);
            return;
        }
        const busy = o.isBusy();
        work.models.forEach(function (m) {
            const views = modelViews(m, all);
            const c = el('div', 'trn-mm-card');
            c.dataset.model = m.id;
            const top = el('div', 'trn-mm-cardtop');
            top.appendChild(swatch(m.color));
            // The name and ⚙ select on their own click too (the keyboard's way in); a pointer anywhere on the card
            // selects through the cards' box (below), so a mouse click on them selects twice, harmlessly. The name
            // is edited in the side panel's field (or right-click ▸ Rename), not here.
            const name = btn('trn-mm-name', m.name);
            name.dataset.fk = 'name|' + m.id;
            name.addEventListener('click', function () { select(m.id); });
            top.appendChild(name);
            top.appendChild(el('span', 'trn-mm-badge'));
            const edit = btn('inf-mm-icon trn-mm-edit', '⚙', 'Settings of ' + m.name);
            edit.dataset.fk = 'edit|' + m.id;
            edit.addEventListener('click', function () { select(m.id); });
            top.appendChild(edit);
            const rm = btn('inf-mm-icon trn-mm-remove', '✕', 'Delete ' + m.name);
            rm.dataset.fk = 'rm|' + m.id;
            rm.disabled = busy;
            rm.addEventListener('click', function () { removeModel(m.id); });
            top.appendChild(rm);
            c.appendChild(top);

            const tags = el('div', 'trn-mm-tags');
            views.forEach(function (v) {
                const t = el('span', 'trn-mm-tag' + (avail.indexOf(v) === -1 ? ' off' : ''));
                t.dataset.view = v;
                t.appendChild(document.createTextNode(v));
                if (avail.indexOf(v) === -1) t.title = v + ' has no labelled frames to train on (or is unchecked in Run settings).';
                const x = btn('trn-mm-tagx', '✕', 'Take ' + v + ' out of ' + m.name);
                x.dataset.fk = 'tagx|' + m.id + '|' + v;
                x.disabled = busy;
                x.addEventListener('click', function () {
                    removeModelViews(m, [v], allViews());
                    // The tag under the pointer goes away: the card's model is what is hovered now.
                    if (hover && hover.kind === 'view' && hover.id === v) hover = { kind: 'model', id: m.id };
                    renderAll();
                });
                t.appendChild(x);
                hoverable(t, 'view', v);
                tags.appendChild(t);
            });
            const rest = all.filter(function (v) { return views.indexOf(v) === -1; });
            if (rest.length) {
                const add = el('select', 'trn-mm-addview');
                add.dataset.fk = 'add|' + m.id;
                add.setAttribute('aria-label', 'Add a view to ' + m.name);
                const ph = el('option', null, views.length ? '+ Add view' : '+ Add a view');
                ph.value = '';
                add.appendChild(ph);
                rest.forEach(function (v) { const op = el('option', null, v); op.value = v; add.appendChild(op); });
                if (rest.length > 1) { const op = el('option', null, 'All the other views'); op.value = '__all__'; add.appendChild(op); }
                add.disabled = busy;
                add.addEventListener('change', function () {
                    if (!add.value) return;
                    addModelViews(m, add.value === '__all__' ? rest : [add.value], allViews());
                    renderAll();
                });
                tags.appendChild(add);
            }
            if (m.auto && views.length) tags.appendChild(el('span', 'trn-mm-auto', 'follows every view'));
            c.appendChild(tags);
            c.appendChild(el('div', 'trn-mm-meta'));   // the type and this line: renderModels, in place
            hoverable(c, 'model', m.id);
            modelsBox.appendChild(c);
        });
    }

    // A press and a release on the same model's card select it, anywhere on the card but its own controls. Matched
    // by MODEL ID on the cards' box (never rebuilt), not by a `click` on the pressed node: a re-render between the
    // press and the release (a structural one still rebuilds) would leave that click with no target.
    const CARD_CONTROLS = '.trn-mm-remove, .trn-mm-tagx, .trn-mm-addview';
    let pressedModel = null;
    function cardModelAt(target) {
        const c = target && target.closest ? target.closest('.trn-mm-card[data-model]') : null;
        return c && modelsBox.contains(c) && !target.closest(CARD_CONTROLS) ? c.dataset.model : null;
    }
    modelsBox.addEventListener('pointerdown', function (e) {
        // Ctrl+click is macOS's right-click: it opens the card's menu, it does not select.
        pressedModel = e.button === 0 && e.isPrimary && !e.ctrlKey ? cardModelAt(e.target) : null;
    });
    modelsBox.addEventListener('pointerup', function (e) {
        const id = e.button === 0 ? cardModelAt(e.target) : null;
        const was = pressedModel;
        pressedModel = null;
        if (id && id === was && work.models.some(function (m) { return m.id === id; })) select(id);
    });
    modelsBox.addEventListener('pointercancel', function () { pressedModel = null; });

    // ---- a card's right-click menu: Rename, Make copy, Delete ----
    // On the scrim (the modal's layer, above the card), in the app's menu look (`.cw-menu`). It closes on Esc (before
    // the modal's own Esc), a press anywhere else (one on the scrim closes only the menu), focus moving elsewhere
    // (Tab), a scroll, a resize, the window losing focus, or a choice.
    modelsBox.addEventListener('contextmenu', function (e) {
        const c = e.target && e.target.closest ? e.target.closest('.trn-mm-card[data-model]') : null;
        if (!c || !modelsBox.contains(c)) return;
        e.preventDefault();
        if (!work.models.some(function (m) { return m.id === c.dataset.model; })) return;
        // The keyboard's menu key reports (0, 0): open it at the card.
        const r = c.getBoundingClientRect();
        const atCard = e.clientX === 0 && e.clientY === 0;
        openCardMenu(c.dataset.model, atCard ? r.left + 24 : e.clientX, atCard ? r.top + 24 : e.clientY);
    });

    function openCardMenu(id, x, y) {
        const prev = menu ? menu.prev : document.activeElement;
        closeMenu(false);
        const busy = o.isBusy();
        const m = work.models.find(function (mm) { return mm.id === id; });
        const box = el('div', 'cw-menu trn-mm-menu');
        box.id = 'trnMmMenu';
        box.dataset.model = id;
        box.setAttribute('role', 'menu');
        box.setAttribute('aria-label', m.name);
        [['Rename', 'trnMmMenuRename', renameModel], ['Make copy', 'trnMmMenuCopy', duplicateModel],
            ['Delete', 'trnMmMenuDelete', deleteFromMenu]].forEach(function (it) {
            const b = btn('cw-menu-item' + (it[1] === 'trnMmMenuDelete' ? ' destructive' : ''), it[0]);
            b.id = it[1];
            b.setAttribute('role', 'menuitem');
            b.disabled = busy;
            b.addEventListener('click', function () { closeMenu(false); if (!o.isBusy()) it[2](id); });
            box.appendChild(b);
        });
        box.addEventListener('contextmenu', function (e) { e.preventDefault(); });
        scrim.appendChild(box);
        const r = box.getBoundingClientRect();
        box.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 4)) + 'px';
        box.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) + 'px';
        menu = { el: box, id: id, prev: prev };
        renderModels();
        const first = box.querySelector('button:not(:disabled)');
        if (first) first.focus({ preventScroll: true });
    }
    /** Close the open menu; `restore` (Esc): focus goes back to where it was, else to the card's name. */
    function closeMenu(restore) {
        if (!menu) return;
        const mm = menu;
        menu = null;
        mm.el.remove();
        renderModels();
        if (!restore) return;
        const back = mm.prev && mm.prev !== document.body && mm.prev.isConnected && card.contains(mm.prev) && !mm.prev.disabled
            ? mm.prev : modelsBox.querySelector('[data-fk="name|' + CSS.escape(mm.id) + '"]');
        if (back) back.focus({ preventScroll: true });
    }
    function onMenuKey(e) {
        if (!menu) return;
        const items = Array.from(menu.el.querySelectorAll('button:not(:disabled)'));
        const k = e.key;
        if (k !== 'ArrowDown' && k !== 'ArrowUp' && k !== 'Home' && k !== 'End') return;
        e.preventDefault();
        e.stopPropagation();
        if (!items.length) return;
        const i = items.indexOf(document.activeElement);
        const n = items.length;
        const next = k === 'Home' ? 0 : k === 'End' ? n - 1 : i === -1 ? (k === 'ArrowDown' ? 0 : n - 1) : (i + (k === 'ArrowDown' ? 1 : -1) + n) % n;
        items[next].focus();
    }
    function onMenuFocus(e) { if (menu && !menu.el.contains(e.target)) closeMenu(false); }
    function onMenuAway() { if (menu) closeMenu(false); }
    document.addEventListener('focusin', onMenuFocus, true);
    document.addEventListener('scroll', onMenuAway, true);
    window.addEventListener('resize', onMenuAway);
    window.addEventListener('blur', onMenuAway);

    /** Rename: show the model and put the caret in its name field, the text selected (typing replaces it). */
    function renameModel(id) {
        if (!work.models.some(function (m) { return m.id === id; })) return;
        select(id);
        nameInput.focus();
        nameInput.select();
    }
    /** Make copy: a deep copy right after the original (a fresh id, the first free colour, "X copy N"), shown. */
    function duplicateModel(id) {
        const i = work.models.findIndex(function (m) { return m.id === id; });
        if (i === -1) return;
        const m = copyModel(work.models[i], work.models, freshId());
        work.models.splice(i + 1, 0, m);
        select(m.id);
        const nb = modelsBox.querySelector('[data-fk="name|' + CSS.escape(m.id) + '"]');
        if (nb) nb.focus({ preventScroll: true });
    }
    /** Delete: as the card's ✕. */
    function deleteFromMenu(id) {
        removeModel(id);
        const sel = selected();
        const next = sel ? modelsBox.querySelector('[data-fk="name|' + CSS.escape(sel.id) + '"]') : null;
        (next || addBtn).focus({ preventScroll: true });
    }

    function renderBulk() {
        bulk.textContent = '';
        const all = allViews();
        const sel = selected();
        if (checked.size) {
            bulk.classList.add('on');
            bulk.appendChild(el('span', null, plural(checked.size, 'view') + ' selected'));
            const add = btn('btn btn-sm btn-primary', sel ? 'Add to ' + sel.name : 'Add to a new model');
            add.id = 'trnMmBulkAdd';
            add.addEventListener('click', function () {
                const vs = all.filter(function (v) { return checked.has(v); });
                if (sel) addModelViews(sel, vs, all);
                else addModel({ views: vs });
                checked.clear();
                renderAll();
            });
            bulk.appendChild(add);
            if (sel) {
                const rm = btn('btn btn-sm', 'Remove from ' + sel.name);
                rm.addEventListener('click', function () { removeModelViews(sel, Array.from(checked), all); checked.clear(); renderAll(); });
                bulk.appendChild(rm);
            }
            const none = btn('btn btn-sm', 'Unselect');
            none.addEventListener('click', function () { checked.clear(); renderAll(); });
            bulk.appendChild(none);
        } else {
            bulk.classList.remove('on');
            bulk.appendChild(el('span', 'inf-mm-hint', 'Tick several views to add them to a model at once.'));
            const allBtn = btn('btn btn-sm', 'Select all');
            allBtn.disabled = !all.length;
            allBtn.addEventListener('click', function () { all.forEach(function (v) { checked.add(v); }); renderAll(); });
            bulk.appendChild(allBtn);
        }
        if (o.isBusy()) bulk.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
    }

    let viewsKey = '';
    function renderViews() {
        const all = allViews();
        const avail = o.available();
        // With no model at all, no view is "in no model" (the Models area asks for a model instead).
        const unused = work.models.length ? avail.filter(function (v) { return !modelsOfView(work.models, v, all).length; }) : [];
        viewsCount.textContent = all.length ? plural(all.length, 'view') + (unused.length ? ' · ' + unused.length + ' in no model' : '') : '';
        viewsCount.classList.toggle('warn', unused.length > 0);
        const key = JSON.stringify([all, avail, work.models.map(function (m) { return [m.id, m.name, m.color, modelViews(m, all)]; }),
            work.runCfg.inferWith, Array.from(checked), o.isBusy()]);
        if (key === viewsKey) return;
        viewsKey = key;
        keepFocus(viewsBox, function () { buildViews(all, avail); });
    }

    function buildViews(all, avail) {
        viewsBox.textContent = '';
        if (!all.length) { viewsBox.appendChild(el('p', 'inf-mm-empty', 'Open a session to see its views.')); return; }
        const busy = o.isBusy();
        const t = el('div', 'trn-mm-vtable');
        const hr = el('div', 'trn-mm-vrow trn-mm-vhead');
        ['', 'View', 'Frames', 'Trains', 'After training'].forEach(function (h) { hr.appendChild(el('span', null, h)); });
        t.appendChild(hr);
        all.forEach(function (v) {
            const ms = modelsOfView(work.models, v, all);
            const st = o.viewStats(v);
            const r = el('div', 'trn-mm-vrow' + (avail.indexOf(v) === -1 ? ' off' : ''));
            r.dataset.view = v;
            const ck = el('input');
            ck.type = 'checkbox';
            ck.checked = checked.has(v);
            ck.disabled = busy;
            ck.setAttribute('aria-label', 'Select ' + v);
            ck.dataset.fk = 'ck|' + v;
            ck.addEventListener('change', function () { if (ck.checked) checked.add(v); else checked.delete(v); renderBulk(); });
            r.appendChild(ck);
            const nm = el('span', 'trn-mm-vname');
            const sw = swatch(UNASSIGNED_COLOR);
            sw.style.background = viewSwatchBg(ms);
            nm.appendChild(sw);
            nm.appendChild(document.createTextNode(' ' + v));
            r.appendChild(nm);
            r.appendChild(el('span', 'inf-mm-num', st.frames.toLocaleString('en-US')));
            const chips = el('span', 'trn-mm-chips');
            work.models.forEach(function (m) {
                const on = ms.indexOf(m) !== -1;
                const c = btn('trn-mm-chip' + (on ? ' on' : ''), '');
                c.dataset.fk = 'chip|' + v + '|' + m.id;
                c.setAttribute('aria-pressed', on ? 'true' : 'false');
                c.setAttribute('aria-label', (on ? 'Take ' + v + ' out of ' : 'Add ' + v + ' to ') + m.name);
                c.title = c.getAttribute('aria-label');
                c.style.setProperty('--m', m.color);
                c.appendChild(el('i'));
                c.appendChild(document.createTextNode(m.name));
                c.disabled = busy;
                c.addEventListener('click', function () { toggleModelView(m, v, all); renderAll(); });
                chips.appendChild(c);
            });
            r.appendChild(chips);
            const inf = el('span', 'trn-mm-infer');
            if (ms.length > 1) {
                const s = el('select', 'inf-mm-select');
                s.dataset.fk = 'inf|' + v;
                s.setAttribute('aria-label', 'Predictions for ' + v + ' after training come from');
                ms.forEach(function (m) { const op = el('option', null, m.name); op.value = m.id; s.appendChild(op); });
                s.value = inferenceModelOf(work.models, v, work.runCfg.inferWith, all).id;
                s.disabled = busy;
                s.addEventListener('change', function () { work.runCfg.inferWith[v] = s.value; renderAll(); });
                inf.appendChild(s);
            } else {
                inf.textContent = ms.length ? ms[0].name : 'not trained';
                inf.classList.add('inf-mm-muted');
            }
            r.appendChild(inf);
            hoverable(r, 'view', v);
            t.appendChild(r);
        });
        viewsBox.appendChild(t);
    }

    function renderDrawer() {
        const m = selected();
        // No model to show (none at all): the placeholder instead of the settings, never folded.
        drawer.classList.toggle('empty', !m);
        drawer.classList.toggle('collapsed', !!m && !drawerOpen);
        if (!m) return;
        drawerSw.style.background = m.color;
        if (document.activeElement !== nameInput) nameInput.value = m.name;
        nameInput.disabled = o.isBusy();
        delBtn.disabled = o.isBusy();
        strip.textContent = '⟨ ' + m.name + ' settings';
        strip.setAttribute('aria-label', 'Show the settings of ' + m.name);
    }

    function renderStatus() {
        const st = o.status();
        status.textContent = st.text;
        status.classList.toggle('inf-mm-warn', !!st.warn);
        const tokens = viewTokens(splitViewList());
        splitName.disabled = tokens.length < 2 || o.isBusy();
        splitName.textContent = tokens.length >= 2 ? 'By name: ' + tokens.join(' · ') : 'By name';
        splitName.title = tokens.length >= 2 ? 'One model per word the view names share' : 'The view names share no word to group by.';
        const noViews = !allViews().length;
        splitAll.disabled = o.isBusy() || noViews;
        splitEach.disabled = o.isBusy() || noViews;
        addBtn.disabled = o.isBusy();
    }

    function renderAll() {
        // The forms first: they settle each model (★ type, missing configs) that the cards then show.
        renderDrawer();
        o.refreshForms(drawerOpen ? selected() : null);
        renderModels();
        renderBulk();
        renderViews();
        renderStatus();
        paintFocus();
    }

    // ---- hover → 3D highlight ----
    function hoverable(node, kind, id) {
        node.addEventListener('mouseenter', function () {
            hover = { kind: kind, id: id };
            paintFocus();
        });
        node.addEventListener('mouseleave', function () {
            if (hover && hover.kind === kind && hover.id === id) {
                // Leaving a tag returns to its card's model.
                const cardEl = kind === 'view' ? node.closest('.trn-mm-card') : null;
                hover = cardEl ? { kind: 'model', id: cardEl.dataset.model } : null;
                paintFocus();
            }
        });
    }
    // A re-render under a still pointer (a tag's ✕, + Add view) removes the hovered node, which then gets no
    // mouseleave: once the pointer is over nothing hoverable (the 3D view keeps its own), nothing is hovered.
    scrim.addEventListener('mouseover', function (e) {
        if (!hover || pane3d.el.contains(e.target)) return;
        if (!e.target.closest('.trn-mm-card[data-model], .trn-mm-tag[data-view], .trn-mm-vrow[data-view]')) {
            hover = null;
            paintFocus();
        }
    });

    function focusViews() {
        const all = allViews();
        if (hover && hover.kind === 'view') return [hover.id];
        if (hover && hover.kind === 'model') {
            const m = work.models.find(function (x) { return x.id === hover.id; });
            return m ? modelViews(m, all) : [];
        }
        const m = drawerOpen ? selected() : null;
        return m ? modelViews(m, all) : null;
    }

    function paintFocus() {
        const all = allViews();
        const focus = focusViews();
        const hm = hover && hover.kind === 'model' ? work.models.find(function (x) { return x.id === hover.id; }) : null;
        const lead = hm || (drawerOpen ? selected() : null);
        card.querySelectorAll('.trn-mm-tag[data-view], .trn-mm-vrow[data-view]').forEach(function (n) {
            n.classList.toggle('hl', !!hover && hover.kind === 'view' && n.dataset.view === hover.id);
        });
        card.querySelectorAll('.trn-mm-card[data-model]').forEach(function (n) {
            const m = work.models.find(function (x) { return x.id === n.dataset.model; });
            const on = !!hover && !!m && (hover.kind === 'model' ? hover.id === m.id : modelViews(m, all).indexOf(hover.id) !== -1);
            n.classList.toggle('hl', on === true);
        });
        const colors = {};
        all.forEach(function (v) {
            const ms = modelsOfView(work.models, v, all);
            const m = lead && ms.indexOf(lead) !== -1 ? lead : ms[0];
            colors[v] = m ? m.color : UNASSIGNED_COLOR;
        });
        pane3d.tint({ colors: colors, defaultColor: UNASSIGNED_COLOR, focus: focus });
        if (hover && hover.kind === 'view') {
            const ms = modelsOfView(work.models, hover.id, all);
            pane3d.setFoot(hover.id + ' → ' + (ms.length ? ms.map(function (m) { return m.name; }).join(', ') : 'no model'));
        } else if (hm) {
            const vs = modelViews(hm, all);
            pane3d.setFoot(hm.name + ' → ' + (vs.length ? vs.join(', ') : 'no views yet'));
        } else {
            const m = drawerOpen ? selected() : null;
            pane3d.setFoot(!all.length ? '' : m
                ? 'Lit: ' + m.name + '. Click a camera to put it in ' + m.name + ' or take it out; hover one to see its models.'
                : 'Hover a model, a view or a camera to light its cameras.');
        }
    }

    // ---- actions ----
    function select(id) {
        selectedId = id;
        drawerOpen = true;
        renderAll();
    }
    function addModel(oo) {
        const m = freshModel(work.models, oo || {}, selected());
        work.models.push(m);
        select(m.id);
        return m;
    }
    function removeModel(id) {
        const i = work.models.findIndex(function (m) { return m.id === id; });
        if (i === -1) return;
        work.models.splice(i, 1);
        Object.keys(work.runCfg.inferWith).forEach(function (v) { if (work.runCfg.inferWith[v] === id) delete work.runCfg.inferWith[v]; });
        if (selectedId === id) selectedId = work.models[0] ? work.models[0].id : null;
        if (hover && hover.kind === 'model' && hover.id === id) hover = null;
        renderAll();
    }
    function split(kind) {
        const parts = splitViews(kind, splitViewList());
        if (!parts.length) return;
        // The new models start from the shown model's settings (a split keeps the recipe).
        const template = selected() || work.models[0] || null;
        work.models.length = 0;
        work.runCfg.inferWith = {};
        parts.forEach(function (p) { work.models.push(freshModel(work.models, p, template)); });
        selectedId = work.models[0].id;
        drawerOpen = true;
        hover = null;
        renderAll();
    }
    addBtn.addEventListener('click', function () {
        const vs = allViews().filter(function (v) { return checked.has(v); });
        checked.clear();
        addModel({ views: vs });
        nameInput.focus();
        nameInput.select();
    });
    splitAll.addEventListener('click', function () { split('all'); });
    splitEach.addEventListener('click', function () { split('perview'); });
    splitName.addEventListener('click', function () { split('name'); });
    nameInput.addEventListener('input', function () {
        const m = selected();
        if (!m) return;
        m.name = nameInput.value.trim() || m.name;
        renderModels();
        renderBulk();
        renderViews();
        strip.textContent = '⟨ ' + m.name + ' settings';
    });
    nameInput.addEventListener('change', function () {
        const m = selected();
        if (m && !nameInput.value.trim()) nameInput.value = m.name;   // a name cannot be empty: the model keeps its last one
        renderAll();
    });
    // Esc (the modal's Esc path, `onEscape` below) goes back to the name the field had when it was focused.
    let nameAtFocus = null;           // {id, name}
    nameInput.addEventListener('focus', function () {
        const m = selected();
        nameAtFocus = m ? { id: m.id, name: m.name } : null;
    });
    nameInput.addEventListener('blur', function () { nameAtFocus = null; });
    nameInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); nameInput.blur(); }   // commits (`change`)
    });
    function revertName() {
        const was = nameAtFocus;
        const m = was ? work.models.find(function (x) { return x.id === was.id; }) : null;
        if (m) { m.name = was.name; nameInput.value = was.name; }
        nameInput.blur();
        renderAll();
    }
    foldBtn.addEventListener('click', function () { drawerOpen = false; renderAll(); });
    strip.addEventListener('click', function () { drawerOpen = true; renderAll(); });
    delBtn.addEventListener('click', function () {
        const m = selected();
        if (!m) return;
        removeModel(m.id);
        if (!work.models.length) addBtn.focus();   // the last one: Delete is gone, + New model is the next step
    });
    viewsFold.addEventListener('toggle', function () { viewsKey = ''; renderViews(); paintFocus(); });

    // ---- move / resize / fill (as the Inference modal) ----
    let restoreRect = null;
    function placeCentered() {
        const w = Math.min(1240, window.innerWidth - 32);
        const h = Math.min(760, window.innerHeight - 32);
        card.style.width = w + 'px';
        card.style.height = h + 'px';
        card.style.left = Math.max(16, (window.innerWidth - w) / 2) + 'px';
        card.style.top = Math.max(16, (window.innerHeight - h) / 2) + 'px';
    }
    function clampIntoWindow() {
        const r = card.getBoundingClientRect();
        card.style.left = Math.min(Math.max(r.left, 60 - r.width), window.innerWidth - 60) + 'px';
        card.style.top = Math.min(Math.max(r.top, 0), window.innerHeight - 40) + 'px';
    }
    function toggleFill() {
        if (card.classList.contains('inf-mm-filled')) {
            card.classList.remove('inf-mm-filled');
            if (restoreRect) Object.assign(card.style, restoreRect);
            maxBtn.title = 'Fill the window';
        } else {
            restoreRect = { left: card.style.left, top: card.style.top, width: card.style.width, height: card.style.height };
            card.classList.add('inf-mm-filled');
            Object.assign(card.style, { left: '16px', top: '16px', width: (window.innerWidth - 32) + 'px', height: (window.innerHeight - 32) + 'px' });
            maxBtn.title = 'Restore the size';
        }
        maxBtn.setAttribute('aria-label', maxBtn.title);
        pane3d.resize();
    }
    head.addEventListener('pointerdown', function (e) {
        if (e.button !== 0 || e.target.closest('button')) return;
        e.preventDefault();
        card.classList.remove('inf-mm-filled');
        const r = card.getBoundingClientRect();
        const dx = e.clientX - r.left, dy = e.clientY - r.top;
        head.setPointerCapture(e.pointerId);
        function move(ev) {
            card.style.left = (ev.clientX - dx) + 'px';
            card.style.top = (ev.clientY - dy) + 'px';
        }
        function up() {
            head.removeEventListener('pointermove', move);
            head.removeEventListener('pointerup', up);
            head.removeEventListener('pointercancel', up);
            clampIntoWindow();
        }
        head.addEventListener('pointermove', move);
        head.addEventListener('pointerup', up);
        head.addEventListener('pointercancel', up);
    });
    head.addEventListener('dblclick', function (e) { if (!e.target.closest('button')) toggleFill(); });
    maxBtn.addEventListener('click', toggleFill);

    // ---- closing: every way out keeps the edits ----
    let trap = null;
    // A click outside the card closes: a press AND a release on the scrim itself. The press is seen on the document
    // (capture), so a press on a dialog above (Full Configuration's scrim, which closes that dialog) or one that starts
    // inside the card (selecting text in a field, resizing the card) and is released on the scrim never counts.
    let pressOnScrim = false;
    // A press outside a card's open menu closes the menu, and only it: one on the scrim does not close the modal too.
    // Seen at `pointerdown` (the header's drag and the 3D view cancel the `mousedown` that follows), and every
    // pointerdown sets `menuPress` afresh, so a press whose `mousedown` never comes cannot swallow a later one.
    let menuPress = false;
    function onDocPointerDown(e) {
        menuPress = !!menu && !menu.el.contains(e.target);
        if (menuPress) closeMenu(false);
    }
    function onDocPress(e) {
        pressOnScrim = e.button === 0 && e.target === scrim && !menuPress;
        menuPress = false;
    }
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('mousedown', onDocPress, true);
    scrim.addEventListener('mouseup', function (e) {
        const hit = pressOnScrim && e.button === 0 && e.target === scrim;
        pressOnScrim = false;
        if (hit) close();
    });

    /** Hand the working copy back and close. While busy (a run) every control is off, so there is nothing to keep. */
    function close() {
        if (!scrim.isConnected) return;
        closeMenu(false);
        // A field still being typed in commits on blur (its `change`); Esc moves no focus, so blur it here first.
        const a = document.activeElement;
        if (a && a !== card && card.contains(a) && typeof a.blur === 'function') a.blur();
        if (!scrim.isConnected) return;
        if (!o.isBusy()) o.onApply(work);
        current = null;
        if (trap) { trap.release(); trap.restoreFocus(); }
        document.removeEventListener('mousedown', onDocPress, true);
        document.removeEventListener('pointerdown', onDocPointerDown, true);
        document.removeEventListener('focusin', onMenuFocus, true);
        document.removeEventListener('scroll', onMenuAway, true);
        window.removeEventListener('resize', onMenuAway);
        window.removeEventListener('blur', onMenuAway);
        window.removeEventListener('resize', clampIntoWindow);
        pane3d.dispose();
        scrim.remove();
        o.onClose();
    }
    closeBtn.addEventListener('click', close);
    applyBtn.addEventListener('click', close);

    current = {
        refresh: renderAll,
        close: close,
        selected: function () { return drawerOpen ? selected() : null; },
        runCfg: function () { return work.runCfg; },
        modelCount: function () { return work.models.length; },
        select: select,
    };
    document.body.appendChild(scrim);
    placeCentered();
    window.addEventListener('resize', clampIntoWindow);
    // Esc: a card's open menu closes first, then a name being typed goes back to what it was; only then the modal.
    trap = trapModal(scrim, card, {
        onEscape: function () {
            if (menu) closeMenu(true);
            else if (document.activeElement === nameInput) revertName();
            else close();
        },
        onKey: onMenuKey,
    });
    renderAll();
    pane3d.mount(allViews().length > 0);
    paintFocus();
    if (o.openRun) runFold.scrollIntoView({ block: 'nearest' });
    applyBtn.focus();
    return current;
}
