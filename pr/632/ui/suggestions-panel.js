/**
 * ui/suggestions-panel.js — the Suggestions panel (`#tabSuggestions`, right-edge
 * rail): frames suggested for labelling, per camera view.
 *
 * A port of sleap-app's Suggestions panel (`src/components/panels/
 * SuggestionsPanel.tsx`: count pill, method, Per video, On Generate Add /
 * Replace, Target, Add labeled frames / Shuffle / Remove unlabeled, Limit to
 * frame range, Generate, a table, Add current frame / Remove / Clear all,
 * Prev / Next with "x/N labeled (%)"), changed for LUCID's multi-camera
 * sessions, where each camera view is one video:
 *   - Target is a radio pair, "All videos in session" or "Current video
 *     <camera>": the focused view (`interactionManager.lastInteractedView`,
 *     set by clicking a pane or the view strip).
 *   - The table is grouped by view. Each view with suggestions is a
 *     collapsible group whose header names the camera and shows its labeled
 *     count and bar; the focused view's group comes first, is tagged
 *     "current" and opens by itself. Prev / Next walk every group in the
 *     session's view order, whichever is first here, and open the one they
 *     land in (`suggestionWalk`).
 *   - Replace swaps the Target's views only (sleap-app swaps the whole list),
 *     so "Current video" + Replace leaves the other views' suggestions alone.
 * Methods: Stride, Random, Frame chunk (sleap-app's that need no predictions or
 * image features), and Reprojection error, LUCID's own (`pose/worst-errors.js`): the
 * places where a pose is furthest from its 3D, worst first over every camera. Its
 * rows (`isErrorRow`) have a table of their own above the views', with an "Off by"
 * column (animal, node, px) read from the poses as they are now, so it drops once
 * the node is fixed. Prev / Next walk them first, in that order. Its Generate
 * replaces its own earlier rows and no others, so it has no Add / Replace or Target;
 * it runs only on Generate, in slices under the progress card (Esc cancels).
 * Frame numbers are shown 1-based, like the frame readout.
 *
 * The list is the active session's `Session.suggestions` (`{camera, frameIdx,
 * group}`), saved in the `.slp` as SLEAP's `suggestions_json`
 * (saved by `import-export/kept-suggestions.js`); every edit marks the project dirty.
 * The logic is DOM-free in `pose/suggestions.js`. Which groups are open is not
 * remembered (it follows the focused view).
 *
 * The panel works only while it is on screen (`isPanelOnScreen`): it is
 * repainted by `refreshSuggestionsPanel`, called after each overlay redraw
 * (`ui/rendering.js`) and when the focused pane changes
 * (`ui/sessions-panes.js`), and once more when the rail shows it. During
 * playback only the row highlight moves. Its one scroller is the info panel:
 * the table grows (CLAUDE.md, one scroller per panel), and the groups fold.
 *
 * Seeking and focusing a view are handed in by `setupSuggestionsPanel`
 * (`pose/initialization.js`), like `setupPanelRail`'s `toggleInfoPanel`.
 */
import { state, interactionManager } from './app-state.js?v=a75e9c902323';
import { isPanelOnScreen, onPanelRailChange } from './panel-rail.js?v=a75e9c902323';
import { setStatus, markDirty } from '../import-export/save-load.js?v=a75e9c902323';
import { formatFrameNumber } from './frame-readout.js?v=a75e9c902323';
import { frameUserCountInView } from './frame-counters.js?v=a75e9c902323';
import { showPlaneDialog } from './plane-dialog.js?v=a75e9c902323';
import { isPlaneModeActive } from './plane-definition.js?v=a75e9c902323';
import { refreshSuggestedFrameMarks } from './suggested-frame-nav.js?v=a75e9c902323';
import { showLoadingProgress, hideLoading, yieldToPaint, createProgressPacer } from './loading-overlay.js?v=a75e9c902323';
import { setInfoTip, ICON_INFO } from './info-tip.js?v=a75e9c902323';
import {
    SUGGESTION_METHODS, DEFAULT_PER_VIDEO, mulberry32, generateSuggestions,
    mergeSuggestions, shuffleSuggestions, removeUnlabeledSuggestions, removeSuggestion,
    suggestionExists, labeledSummary, groupSuggestionsByView, suggestionWalk, stepSuggestion,
    suggestionKey, sameSuggestion, errorRowGroup, parseErrorRow, isErrorRow, splitErrorRows, replaceErrorRows,
} from '../pose/suggestions.js?v=a75e9c902323';
import {
    worstErrorSteps, placeErrorNow, hasTailNodes, DEFAULT_PLACES, AUTO_CUTOFF_FACTOR, NO_ANIMAL,
} from '../pose/worst-errors.js?v=a75e9c902323';

const TAB = 'tabSuggestions';
const ERROR_METHOD = 'reprojection_error';
const ERROR_INFO = 'Lists the places where a node is furthest from where the 3D of all cameras puts it, '
    + 'worst first: one row per animal, however long the mistake lasts. Needs 3D (Triangulate All).';
const STALE_NOTE = 'Edited since its 3D was solved: triangulate the frame (t) for the true distance';
/** The longest the run holds the page before it lets it paint and take keys, ms. */
const ERROR_SLICE_MS = 100;

let _els = null;
let _seek = null;
let _focusView = null;
/** Panel settings (sleap-app keeps them in component state: per page load). */
const _opts = {
    method: 'stride', perVideo: DEFAULT_PER_VIDEO, mode: 'add', target: 'all',
    range: false, rangeFrom: 1, rangeTo: 1000, chunkFrom: 1, chunkTo: 1000,
    // Reprojection error: `cutoff` null = from the recording (AUTO_CUTOFF_FACTOR x its median).
    places: DEFAULT_PLACES, cutoff: null, leaveOutTail: false,
};
/** Session -> the cut-off its last run worked out, shown in the empty field. */
const _autoCutoff = new WeakMap();
let _scanning = false;
/** The selected row, `{camera, frameIdx, group}`, or null. */
let _selected = null;
/** Open groups (camera names), and the error rows' own. */
let _open = new Set();
let _errorsOpen = true;
/** The focused view and session at the last repaint, to open its group on a change. */
let _lastCurrent = null;
let _lastSession = null;
let _stale = true;
/**
 * Labeled / score / error per row, so stepping does not re-read every row
 * (a store walk each on a lazy project). Kept across a seek, except for the
 * frame now on screen; dropped by a redraw of the SAME frame (an edit, or a
 * bulk operation, which ends by redrawing the frame on screen — the rule the
 * status-bar counters use, `ui/frame-counters.js`) and by any list change.
 */
let _cache = new Map();
let _cacheFrame = null;
let _cacheList = null;

// --------------------------------------------------------------------------
// The session and its views
// --------------------------------------------------------------------------

function session() { return state.session || null; }

function suggestions() {
    const s = session();
    return s && Array.isArray(s.suggestions) ? s.suggestions : [];
}

function setSuggestions(list) {
    const s = session();
    if (!s) return;
    s.suggestions = list;
    markDirty();
    // The suggested frames' ticks on the seekbar (ui/suggested-frame-nav.js).
    refreshSuggestedFrameMarks();
}

/** The session's view names, in the view strip's order. */
function viewNames() {
    const s = session();
    if (state.views && state.views.length) return state.views.map(function (v) { return v.name; });
    return s ? s.cameras.map(function (c) { return c.name; }) : [];
}

/** The focused view: the last pane clicked, else the first view. */
export function currentViewName() {
    const names = viewNames();
    const v = interactionManager ? interactionManager.lastInteractedView : null;
    if (v && names.indexOf(v) !== -1) return v;
    return names.length ? names[0] : null;
}

function viewFrameCount(name) {
    for (let i = 0; i < state.views.length; i++) {
        const d = state.views[i].name === name ? state.views[i].decoder : null;
        if (d && d.samples && d.samples.length) return d.samples.length;
    }
    const s = session();
    return state.totalFrames || (s && s.lazyLoader && s.lazyLoader.nFrames) || 0;
}

function videoFileName(name) {
    for (let i = 0; i < state.videoFiles.length; i++) {
        const vf = state.videoFiles[i];
        if (vf.assignedCamera === name) return vf.name || (vf.file && vf.file.name) || name;
    }
    return name;
}

/** True when `camera` has a user instance on `frameIdx`. */
function isLabeled(camera, frameIdx) {
    const s = session();
    return !!s && frameUserCountInView(s, camera, frameIdx) > 0;
}

/** `{frameIdx, labeled, score, error}` for one row, from `_cache` (see there). */
function rowInfo(camera, frameIdx, group) {
    const k = suggestionKey(camera, frameIdx, group);
    let v = _cache.get(k);
    if (!v) {
        v = { frameIdx: frameIdx, labeled: isLabeled(camera, frameIdx), score: null, error: undefined };
        _cache.set(k, v);
    }
    return v;
}

/** What an error row reads now: `{px, node, animal}`, or null (`placeErrorNow`). */
function rowError(r) {
    const v = rowInfo(r.camera, r.frameIdx, r.group);
    if (v.error === undefined) {
        v.error = placeErrorNow(session(), Object.assign({ camera: r.camera, frameIdx: r.frameIdx }, parseErrorRow(r.group)));
    }
    return v.error;
}

/** "id_0 TailTip", or the node alone when its animal has no identity. */
function errorName(e) {
    const identity = e.animal === NO_ANIMAL ? null : session().getIdentity(e.animal);
    return (identity ? identity.name + ' ' : '') + e.node;
}

function pxText(px) {
    return px.toLocaleString('en-US', px < 9.95 ? { minimumFractionDigits: 1, maximumFractionDigits: 1 } : { maximumFractionDigits: 0 }) + ' px';
}

function rowScore(camera, frameIdx) {
    const v = rowInfo(camera, frameIdx);
    if (v.score === null) v.score = meanScore(camera, frameIdx);
    return v.score;
}

/** Drop what may be stale before a repaint (rules at `_cache`). */
function syncCache(list) {
    const f = state.currentFrame;
    if (list !== _cacheList || f === _cacheFrame) {
        _cache = new Map();
    } else {
        _cache.forEach(function (v, k) { if (v.frameIdx === f) _cache.delete(k); });
    }
    _cacheList = list;
    _cacheFrame = f;
}

/** Mean score of the predicted instances in one view-frame, or NaN. */
function meanScore(camera, frameIdx) {
    const s = session();
    if (!s) return NaN;
    let sum = 0, n = 0;
    const add = function (inst) {
        if (inst && inst.type === 'predicted' && Number.isFinite(inst.score)) { sum += inst.score; n++; }
    };
    const fg = s.frameGroups.get(frameIdx);
    if (fg) {
        (fg.instances.get(camera) || []).forEach(add);
        (fg.getUnlinkedInstances(camera) || []).forEach(function (u) { add(u.instance); });
    } else if (s.lazyLoader && typeof s.lazyLoader.forEachInstanceRow === 'function'
        && typeof s.lazyLoader.instanceScore === 'function') {
        const loader = s.lazyLoader;
        loader.forEachInstanceRow(function (cam, f, trk, info) {
            if (cam !== camera || f !== frameIdx || !info || info.type !== 'predicted') return;
            const sc = loader.instanceScore(cam, info.instanceRow);
            if (Number.isFinite(sc)) { sum += sc; n++; }
        }, { camera: camera, start: frameIdx, end: frameIdx + 1 });
    }
    return n ? sum / n : NaN;
}

// --------------------------------------------------------------------------
// Actions
// --------------------------------------------------------------------------

function seekTo(row) {
    if (!row) return;
    _selected = { camera: row.camera, frameIdx: row.frameIdx, group: row.group };
    if (isErrorRow(row)) _errorsOpen = true; else _open.add(row.camera);
    if (_focusView) _focusView(row.camera);
    if (_seek) _seek(row.frameIdx);
    if (isErrorRow(row)) sayErrorRow(row);
    refreshSuggestionsPanel({ force: true });
    scrollSelectedIntoView();
}

/** The status line on an error row: which of the list it is, and what is off there. */
function sayErrorRow(row) {
    const rows = splitErrorRows(suggestions()).errors;
    const at = rows.findIndex(function (r) { return sameSuggestion(r, row); }) + 1;
    const e = rowError(row);
    setStatus('Place ' + at.toLocaleString('en-US') + ' of ' + rows.length.toLocaleString('en-US') + ', frame '
        + formatFrameNumber(row.frameIdx + 1) + ' in ' + row.camera + ': '
        + (e ? errorName(e) + ' is ' + pxText(e.px) + ' off its 3D' + (e.stale ? '. ' + STALE_NOTE : '') : 'no pose with 3D there any more'), 'info');
}

/** The panel's top row, open or not: the first error row, else the focused view's first. */
function topRow() {
    const split = splitErrorRows(suggestions());
    if (split.errors.length) return split.errors[0];
    const groups = groupSuggestionsByView(split.others, viewNames(), currentViewName());
    return groups.length ? groups[0].rows[0] : null;
}

/**
 * Previous / Next suggested frame (Opt+Shift+← / →, ui/suggested-frame-nav.js) has put
 * `frameIdx` on screen: select the focused view's row there, if it has one, else an
 * error row there (any view's), so Prev / Next go on from it; else none is selected
 * and they go on from the row on screen.
 */
export function selectSuggestionOnScreen(frameIdx) {
    const cur = currentViewName();
    if (suggestionExists(suggestions(), cur, frameIdx)) {
        _selected = { camera: cur, frameIdx: frameIdx };
        _open.add(cur);
    } else {
        _selected = suggestions().find(function (r) { return isErrorRow(r) && r.frameIdx === frameIdx; }) || null;
    }
    refreshSuggestionsPanel({ force: true });
}

/** Prev (-1) / Next (+1) suggestion (also the `,` / `.` shortcuts). */
export function stepSuggestionNav(delta) {
    // Define Planes hides the rail and freezes the views; don't move them.
    if (isPlaneModeActive()) return;
    const split = splitErrorRows(suggestions());
    const rows = split.errors.concat(suggestionWalk(split.others, viewNames()));
    if (!rows.length) { setStatus('No suggestions', 'info'); return; }
    const here = { camera: currentViewName(), frameIdx: state.currentFrame };
    seekTo(stepSuggestion(rows, _selected, here, delta > 0 ? 1 : -1, topRow()));
}

/**
 * Generate, Reprojection error: list the worst places instead of the ones an earlier
 * run listed. Every other suggestion stays as it is.
 */
async function generateErrorRows(s) {
    if (_scanning) return;
    _scanning = true;
    const leaveOutTail = _opts.leaveOutTail && hasTailNodes(s.skeleton);
    const card = { title: 'Reprojection error', detail: 'Esc cancels' };
    const label = 'Comparing 2D with 3D';
    let stop = false, found = null;
    const onKey = function (e) { if (e.key === 'Escape') { stop = true; e.preventDefault(); e.stopPropagation(); } };
    document.addEventListener('keydown', onKey, true);
    try {
        showLoadingProgress(label, 0, 1, card);
        await yieldToPaint();
        const steps = worstErrorSteps(s, {
            fps: state.fps, places: _opts.places, cutoff: _opts.cutoff, leaveOutTail: leaveOutTail,
            range: _opts.range ? { from: _opts.rangeFrom, to: _opts.rangeTo } : null,
        });
        const pacer = createProgressPacer(ERROR_SLICE_MS);
        let step;
        while (!(step = steps.next()).done && !stop) {
            if (!pacer.due()) continue;
            showLoadingProgress(label, step.value.done, step.value.total, card);
            await pacer.yield();
        }
        if (!stop) found = step.value;
    } catch (e) {
        console.error('[suggestions] reprojection error:', e);
        setStatus('Reprojection error failed: ' + (e && e.message || e), 'error');
        return;
    } finally {
        document.removeEventListener('keydown', onKey, true);
        _scanning = false;
        hideLoading();
    }
    if (stop) { setStatus('Reprojection error cancelled: the suggestions are as they were', 'info'); return; }
    if (session() !== s) return;
    if (!found.groups) {
        setStatus('No 3D points to compare with: run Triangulate All, then Generate again', 'warning');
        return;
    }
    if (_opts.cutoff == null) _autoCutoff.set(s, found.cutoff);
    const rows = found.places.map(function (p) {
        return { camera: p.camera, frameIdx: p.frameIdx, group: errorRowGroup(p.animal, leaveOutTail) };
    });
    if (rows.length || suggestions().some(isErrorRow)) setSuggestions(replaceErrorRows(suggestions(), rows));
    _selected = null;
    _errorsOpen = true;
    setStatus(errorRunSummary(found), rows.length ? 'success' : 'info');
    refreshSuggestionsPanel({ force: true });
}

/** What a run found, and what it could not look at. */
function errorRunSummary(found) {
    const n = function (v, one, many) { return v.toLocaleString('en-US') + ' ' + (v === 1 ? one : many); };
    const over = 'more than ' + pxText(found.cutoff) + ' off' + (_opts.cutoff == null
        ? ' (' + AUTO_CUTOFF_FACTOR + ' x the median)' : '');
    const listed = found.places.length;
    let text = !found.found ? 'No place is ' + over
        : (listed < found.found ? 'The worst ' + listed.toLocaleString('en-US') + ' of ' : '')
            + n(found.found, 'place', 'places') + ' ' + over;
    const without = [];
    if (found.posesNo3d) without.push(n(found.posesNo3d, 'pose', 'poses'));
    if (found.nodesNo3d) without.push(n(found.nodesNo3d, 'node', 'nodes'));
    if (without.length) text += '. Not checked, no 3D: ' + without.join(' and ');
    return text;
}

function generate() {
    const s = session();
    if (!s) { setStatus('No session', 'warning'); return; }
    if (_opts.method === ERROR_METHOD) return generateErrorRows(s);
    const cur = currentViewName();
    const names = _opts.target === 'current' ? (cur ? [cur] : []) : viewNames();
    const views = names.map(function (n) { return { camera: n, nFrames: viewFrameCount(n) }; });
    if (_opts.method !== 'frame_chunk' && !(_opts.perVideo > 0)) {
        setStatus('Per video must be at least 1', 'warning');
        return;
    }
    const replace = _opts.mode === 'replace';
    const fresh = generateSuggestions(views, {
        method: _opts.method,
        perVideo: _opts.perVideo,
        range: _opts.range ? { from: _opts.rangeFrom, to: _opts.rangeTo } : null,
        chunk: { from: _opts.chunkFrom, to: _opts.chunkTo },
        rng: mulberry32((Date.now() ^ (Math.random() * 0x7fffffff)) >>> 0),
    }, replace ? [] : suggestions());
    const before = suggestions().length;
    // Replace swaps the Target's views only: with Target "Current video" the
    // other views keep their suggestions (sleap-app replaces the whole list,
    // but there every video is in its one flat table).
    const kept = replace ? suggestions().filter(function (s) { return names.indexOf(s.camera) === -1; }) : suggestions();
    const next = mergeSuggestions(kept, fresh);
    setSuggestions(next);
    _selected = null;
    if (cur) _open.add(cur);
    const added = replace ? fresh.length : next.length - before;
    const where = names.length === 1 ? names[0] : names.length.toLocaleString('en-US') + ' views';
    setStatus((replace ? 'Replaced with ' : 'Added ') + added.toLocaleString('en-US') + ' suggestion'
        + (added === 1 ? '' : 's') + ' (' + where + ')', added ? 'success' : 'info');
    refreshSuggestionsPanel({ force: true });
}

/** Every (view, frame) of the session with a user instance. */
function userLabeledViewFrames() {
    const s = session();
    if (!s) return [];
    const names = viewNames();
    const out = [];
    const seen = new Set();
    const push = function (cam, f) {
        const k = cam + '\u0000' + f;
        if (seen.has(k)) return;
        seen.add(k);
        out.push({ camera: cam, frameIdx: f, group: 0 });
    };
    const frames = Array.from(s.frameGroups.keys()).sort(function (a, b) { return a - b; });
    frames.forEach(function (f) {
        names.forEach(function (cam) { if (frameUserCountInView(s, cam, f) > 0) push(cam, f); });
    });
    const loader = s.lazyLoader;
    if (loader && typeof loader.forEachInstanceRow === 'function') {
        const candidates = [];
        loader.forEachInstanceRow(function (cam, f, trk, info) {
            if (s.frameGroups.has(f) || !info || info.type !== 'user') return;
            if (names.indexOf(cam) !== -1) candidates.push([cam, f]);
        });
        candidates.sort(function (a, b) { return a[1] - b[1]; });
        candidates.forEach(function (c) { if (frameUserCountInView(s, c[0], c[1]) > 0) push(c[0], c[1]); });
    }
    return out;
}

function addLabeledFrames() {
    const before = suggestions().length;
    const next = mergeSuggestions(suggestions(), userLabeledViewFrames());
    const added = next.length - before;
    if (added) setSuggestions(next);
    setStatus(added ? 'Added ' + added.toLocaleString('en-US') + ' labeled frame' + (added === 1 ? '' : 's')
        : 'Every labeled frame is already a suggestion', 'info');
    refreshSuggestionsPanel({ force: true });
}

function shuffle() {
    // Without their places in the file, so the save writes the shuffled order
    // (import-export/kept-suggestions.js).
    var shuffled = shuffleSuggestions(suggestions(), mulberry32((Math.random() * 0x7fffffff) >>> 0));
    setSuggestions(shuffled.map(function (s) {
        var copy = Object.assign({}, s);
        delete copy.order; delete copy.seq;
        return copy;
    }));
    setStatus('Shuffled suggestions', 'info');
    refreshSuggestionsPanel({ force: true });
}

function removeUnlabeled() {
    const before = suggestions().length;
    const next = removeUnlabeledSuggestions(suggestions(), isLabeled);
    const removed = before - next.length;
    if (removed) setSuggestions(next);
    if (_selected && !suggestionExists(next, _selected.camera, _selected.frameIdx, _selected.group)) _selected = null;
    setStatus(removed ? 'Removed ' + removed.toLocaleString('en-US') + ' unlabeled suggestion' + (removed === 1 ? '' : 's')
        : 'No unlabeled suggestions to remove', 'info');
    refreshSuggestionsPanel({ force: true });
}

function addCurrentFrame() {
    const cam = currentViewName();
    if (!session() || !cam) return;
    const f = state.currentFrame;
    if (suggestionExists(suggestions(), cam, f)) {
        setStatus('This frame is already a suggestion', 'info');
        return;
    }
    setSuggestions(suggestions().concat([{ camera: cam, frameIdx: f, group: 0 }]));
    _selected = { camera: cam, frameIdx: f };
    _open.add(cam);
    setStatus('Added ' + cam + ' frame ' + formatFrameNumber(f + 1) + ' as a suggestion', 'success');
    refreshSuggestionsPanel({ force: true });
}

function removeSelected() {
    if (!_selected) return;
    setSuggestions(removeSuggestion(suggestions(), _selected.camera, _selected.frameIdx, _selected.group));
    _selected = null;
    refreshSuggestionsPanel({ force: true });
}

function clearAll() {
    const n = suggestions().length;
    if (!n) return;
    showPlaneDialog({
        title: 'Clear suggestions',
        message: 'Remove all ' + n.toLocaleString('en-US') + ' suggestions from this session?',
        confirmLabel: 'Clear all',
        onConfirm: function () {
            setSuggestions([]);
            _selected = null;
            setStatus('Cleared all suggestions', 'info');
            refreshSuggestionsPanel({ force: true });
        },
    });
}

// --------------------------------------------------------------------------
// DOM
// --------------------------------------------------------------------------

function el(tag, props, children) {
    const e = document.createElement(tag);
    if (props) {
        Object.keys(props).forEach(function (k) {
            if (k === 'text') e.textContent = props[k];
            else if (k === 'className') e.className = props[k];
            else if (k === 'dataset') Object.assign(e.dataset, props[k]);
            else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), props[k]);
            else e.setAttribute(k, props[k]);
        });
    }
    (children || []).forEach(function (c) { if (c) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
}

function numberInput(id, value, label, onChange) {
    const input = el('input', { type: 'number', id: id, min: '1', step: '1', 'aria-label': label, className: 'sugg-num' });
    input.value = String(value);
    let last = value;
    input.addEventListener('change', function () {
        const v = parseInt(input.value, 10);
        if (Number.isFinite(v) && v >= 1) { last = v; onChange(v); }
        else input.value = String(last);
    });
    return input;
}

function build(pane) {
    pane.textContent = '';
    const els = {};
    const top = el('div', { className: 'info-section sugg-controls' });

    els.pill = el('span', { className: 'sugg-pill', id: 'suggCount' });
    top.appendChild(el('div', { className: 'sugg-row' }, [els.pill]));

    els.method = el('select', { id: 'suggMethod', 'aria-label': 'Suggestion method', className: 'sugg-select' });
    SUGGESTION_METHODS.forEach(function (m) {
        const o = el('option', { value: m.value, text: m.label });
        els.method.appendChild(o);
    });
    els.method.value = _opts.method;
    els.method.addEventListener('change', function () { _opts.method = els.method.value; syncControls(); });
    els.methodInfo = el('button', { className: 'info-tip-btn', id: 'suggMethodInfo', type: 'button' });
    els.methodInfo.innerHTML = ICON_INFO;
    setInfoTip(els.methodInfo, ERROR_INFO);
    top.appendChild(el('div', { className: 'sugg-row sugg-method-row' }, [els.method, els.methodInfo]));

    // Reprojection error: how many places, from how many px, and with the tail or not.
    els.cutoff = el('input', { type: 'number', id: 'suggErrCutoff', min: '0', step: 'any',
        'aria-label': 'Cut-off in pixels', className: 'sugg-num sugg-cutoff',
        title: 'List a place when a node is off by more than this. Empty: ' + AUTO_CUTOFF_FACTOR
            + " times the recording's median error" });
    els.cutoff.value = _opts.cutoff == null ? '' : String(_opts.cutoff);
    els.cutoff.addEventListener('change', function () {
        const v = parseFloat(els.cutoff.value);
        _opts.cutoff = v > 0 && Number.isFinite(v) ? v : null;
        els.cutoff.value = _opts.cutoff == null ? '' : String(v);
    });
    els.errRow = el('div', { className: 'sugg-row' }, [
        el('span', { className: 'sugg-label', text: 'Places' }),
        numberInput('suggErrPlaces', _opts.places, 'Places to list', function (v) { _opts.places = v; }),
        el('span', { className: 'sugg-label', text: 'Cut-off' }),
        els.cutoff,
        el('span', { className: 'sugg-label', text: 'px' }),
    ]);
    top.appendChild(els.errRow);
    els.noTail = el('input', { type: 'checkbox', id: 'suggErrNoTail' });
    els.noTail.checked = _opts.leaveOutTail;
    els.noTail.addEventListener('change', function () { _opts.leaveOutTail = els.noTail.checked; });
    els.noTailRow = el('label', { className: 'sugg-check', for: 'suggErrNoTail',
        title: 'Ignore the nodes whose names start with "tail"' }, [els.noTail, 'Leave out the tail']);
    top.appendChild(els.noTailRow);

    els.perRow = el('div', { className: 'sugg-row' }, [
        el('span', { className: 'sugg-label', text: 'Per video' }),
        numberInput('suggPerVideo', _opts.perVideo, 'Per video', function (v) { _opts.perVideo = v; }),
    ]);
    top.appendChild(els.perRow);

    els.chunkRow = el('div', { className: 'sugg-row' }, [
        el('span', { className: 'sugg-label', text: 'From' }),
        numberInput('suggChunkFrom', _opts.chunkFrom, 'Frame chunk from', function (v) { _opts.chunkFrom = v; }),
        el('span', { className: 'sugg-label', text: 'To' }),
        numberInput('suggChunkTo', _opts.chunkTo, 'Frame chunk to', function (v) { _opts.chunkTo = v; }),
    ]);
    top.appendChild(els.chunkRow);

    els.btnAdd = el('button', { className: 'sugg-toggle', id: 'suggModeAdd', type: 'button', text: 'Add',
        title: 'Generate adds to the list', onclick: function () { _opts.mode = 'add'; syncControls(); } });
    els.btnReplace = el('button', { className: 'sugg-toggle', id: 'suggModeReplace', type: 'button', text: 'Replace',
        title: 'Generate replaces the list', onclick: function () { _opts.mode = 'replace'; syncControls(); } });
    els.modeRow = el('div', { className: 'sugg-row' }, [
        el('span', { className: 'sugg-label', text: 'On Generate' }), els.btnAdd, els.btnReplace,
    ]);
    top.appendChild(els.modeRow);

    // Target: a radio pair. "Current video" names the focused view.
    const radio = function (value, id) {
        const r = el('input', { type: 'radio', name: 'suggTarget', id: id, value: value });
        r.checked = _opts.target === value;
        r.addEventListener('change', function () { if (r.checked) { _opts.target = value; syncControls(); } });
        return r;
    };
    els.targetAll = radio('all', 'suggTargetAll');
    els.targetCurrent = radio('current', 'suggTargetCurrent');
    els.allCount = el('span', { className: 'sugg-hint', id: 'suggTargetAllCount' });
    els.currentName = el('span', { className: 'sugg-cam', id: 'suggTargetCurrentName' });
    els.targetRow = el('div', { className: 'sugg-row sugg-target', role: 'radiogroup', 'aria-label': 'Target videos' }, [
        el('span', { className: 'sugg-label', text: 'Target' }),
        el('div', { className: 'sugg-radios' }, [
            el('label', { for: 'suggTargetAll' }, [els.targetAll, 'All videos in session ', els.allCount]),
            el('label', { for: 'suggTargetCurrent', title: 'The focused camera view (click a pane to change it)' },
                [els.targetCurrent, 'Current video ', els.currentName]),
        ]),
    ]);
    top.appendChild(els.targetRow);

    els.btnAddLabeled = el('button', { className: 'panel-btn', id: 'suggAddLabeled', type: 'button',
        text: 'Add labeled frames', title: 'Add every view-frame with a user instance', onclick: addLabeledFrames });
    els.btnShuffle = el('button', { className: 'panel-btn', id: 'suggShuffle', type: 'button',
        text: 'Shuffle', title: 'Put the suggestions in random order', onclick: shuffle });
    els.btnRemoveUnlabeled = el('button', { className: 'panel-btn', id: 'suggRemoveUnlabeled', type: 'button',
        text: 'Remove unlabeled', title: 'Remove suggestions with no user instance in their view', onclick: removeUnlabeled });
    top.appendChild(el('div', { className: 'panel-button-row sugg-btns' }, [els.btnAddLabeled, els.btnShuffle, els.btnRemoveUnlabeled]));

    els.rangeOn = el('input', { type: 'checkbox', id: 'suggRangeOn' });
    els.rangeOn.checked = _opts.range;
    els.rangeOn.addEventListener('change', function () { _opts.range = els.rangeOn.checked; syncControls(); });
    els.rangeFrom = numberInput('suggRangeFrom', _opts.rangeFrom, 'Frame range from', function (v) { _opts.rangeFrom = v; });
    els.rangeTo = numberInput('suggRangeTo', _opts.rangeTo, 'Frame range to', function (v) { _opts.rangeTo = v; });
    top.appendChild(el('label', { className: 'sugg-check', for: 'suggRangeOn' }, [els.rangeOn, 'Limit to frame range']));
    els.rangeRow = el('div', { className: 'sugg-row' }, [
        el('span', { className: 'sugg-label', text: 'From' }), els.rangeFrom,
        el('span', { className: 'sugg-label', text: 'To' }), els.rangeTo,
    ]);
    top.appendChild(els.rangeRow);

    els.btnGenerate = el('button', { className: 'sugg-generate', id: 'suggGenerate', type: 'button',
        text: 'Generate Suggestions', onclick: generate });
    top.appendChild(els.btnGenerate);
    pane.appendChild(top);

    // The error rows' table, then the one grouped by view.
    const listSec = el('div', { className: 'info-section sugg-list' });
    els.errTable = el('table', { className: 'data-table sugg-table sugg-err-table', id: 'suggErrTable' });
    els.errTable.appendChild(el('colgroup', null, [
        el('col', { style: 'width:62px' }), el('col', { style: 'width:26%' }), el('col'),
    ]));
    els.errTable.appendChild(el('thead', null, [el('tr', null, [
        el('th', { className: 'sugg-r', text: 'Frame' }),
        el('th', { text: 'View' }),
        el('th', { text: 'Off by', title: 'The worst node of that animal in that view, as the poses are now' }),
    ])]));
    els.errBody = el('tbody');
    els.errTable.appendChild(els.errBody);
    els.errTable.addEventListener('click', onTableClick);
    listSec.appendChild(els.errTable);
    els.table = el('table', { className: 'data-table sugg-table', id: 'suggTable' });
    els.table.appendChild(el('colgroup', null, [
        el('col'), el('col', { style: 'width:52px' }), el('col', { style: 'width:62px' }), el('col', { style: 'width:62px' }),
    ]));
    els.table.appendChild(el('thead', null, [el('tr', null, [
        el('th', { className: 'sugg-r', text: 'Frame' }),
        el('th', { className: 'sugg-r', text: 'Group' }),
        el('th', { className: 'sugg-c', text: 'Labeled' }),
        el('th', { className: 'sugg-r', text: 'Score', title: 'Mean score of the predicted instances in that view and frame' }),
    ])]));
    els.tbody = el('tbody');
    els.table.appendChild(els.tbody);
    els.table.addEventListener('click', onTableClick);
    listSec.appendChild(els.table);
    els.empty = el('div', { className: 'table-empty', id: 'suggEmpty',
        text: 'No suggestions yet. Click Generate Suggestions to create some.' });
    listSec.appendChild(els.empty);
    pane.appendChild(listSec);

    // Footer: edit row, then Prev / status / Next.
    const foot = el('div', { className: 'info-section sugg-foot' });
    els.btnAddCurrent = el('button', { className: 'panel-btn', id: 'suggAddCurrent', type: 'button',
        text: 'Add current frame', title: 'Suggest the frame on screen in the focused view', onclick: addCurrentFrame });
    els.btnRemove = el('button', { className: 'panel-btn', id: 'suggRemove', type: 'button',
        text: 'Remove', title: 'Remove the selected suggestion', onclick: removeSelected });
    els.btnClear = el('button', { className: 'panel-btn', id: 'suggClearAll', type: 'button',
        text: 'Clear all', onclick: clearAll });
    foot.appendChild(el('div', { className: 'panel-button-row sugg-btns' }, [els.btnAddCurrent, els.btnRemove, els.btnClear]));
    els.btnPrev = el('button', { className: 'panel-btn sugg-nav-btn', id: 'suggPrev', type: 'button',
        text: '◀ Prev', title: 'Previous suggestion (,)', onclick: function () { stepSuggestionNav(-1); } });
    els.btnNext = el('button', { className: 'panel-btn sugg-nav-btn', id: 'suggNext', type: 'button',
        text: 'Next ▶', title: 'Next suggestion (.)', onclick: function () { stepSuggestionNav(1); } });
    els.status = el('span', { className: 'sugg-status', id: 'suggStatus' });
    foot.appendChild(el('div', { className: 'sugg-nav' }, [els.btnPrev, els.status, els.btnNext]));
    pane.appendChild(foot);
    return els;
}

function onTableClick(e) {
    const head = e.target.closest('tr.sugg-group');
    if (head) {
        const cam = head.dataset.camera;
        if (cam === undefined) _errorsOpen = !_errorsOpen;
        else if (_open.has(cam)) _open.delete(cam); else _open.add(cam);
        refreshSuggestionsPanel({ force: true });
        return;
    }
    const tr = e.target.closest('tr.sugg-item');
    if (!tr) return;
    const group = tr.dataset.group;
    seekTo({ camera: tr.dataset.camera, frameIdx: Number(tr.dataset.frame), group: group === undefined ? undefined : Number(group) });
}

/** Controls whose state does not depend on the list. */
function syncControls() {
    if (!_els) return;
    const chunk = _opts.method === 'frame_chunk';
    const errors = _opts.method === ERROR_METHOD;
    const s = session();
    _els.perRow.hidden = chunk || errors;
    _els.chunkRow.hidden = !chunk;
    _els.modeRow.hidden = errors;
    _els.targetRow.hidden = errors;
    _els.methodInfo.hidden = !errors;
    _els.errRow.hidden = !errors;
    _els.noTailRow.hidden = !errors || !s || !hasTailNodes(s.skeleton);
    const auto = s && _autoCutoff.get(s);
    _els.cutoff.placeholder = auto ? 'auto ' + Math.round(auto).toLocaleString('en-US') : 'auto';
    _els.btnAdd.classList.toggle('on', _opts.mode === 'add');
    _els.btnAdd.setAttribute('aria-pressed', String(_opts.mode === 'add'));
    _els.btnReplace.classList.toggle('on', _opts.mode === 'replace');
    _els.btnReplace.setAttribute('aria-pressed', String(_opts.mode === 'replace'));
    _els.targetAll.checked = _opts.target === 'all';
    _els.targetCurrent.checked = _opts.target === 'current';
    _els.rangeRow.hidden = !_opts.range;
    const names = viewNames();
    const cur = currentViewName();
    _els.allCount.textContent = '(' + names.length.toLocaleString('en-US') + ')';
    _els.currentName.textContent = cur || '—';
    const hasSession = !!session() && names.length > 0;
    _els.btnGenerate.disabled = !hasSession;
    _els.btnAddLabeled.disabled = !hasSession;
    _els.btnAddCurrent.disabled = !hasSession;
}

function scrollSelectedIntoView() {
    if (!_els) return;
    const row = _els.errBody.querySelector('tr.selected') || _els.tbody.querySelector('tr.selected');
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
}

function isHere(r, cur) {
    return r.camera === cur && r.frameIdx === state.currentFrame;
}

function isSelected(r) {
    return !!_selected && sameSuggestion(_selected, r);
}

/** An item row's classes: selected, on screen. */
function itemClass(r, cur) {
    return 'sugg-item' + (isSelected(r) ? ' selected' : '') + (isHere(r, cur) ? ' sugg-here' : '');
}

function labeledDot() { return el('span', { className: 'sugg-dot', title: 'Has user labels' }); }

/** A foldable header row: caret, name, tag, labeled count and bar. */
function groupHead(props, columns, open, name, tag, sum) {
    const head = el('tr', Object.assign({ 'aria-expanded': String(open) }, props));
    const td = el('td', { colspan: String(columns) });
    td.appendChild(el('span', { className: 'sugg-caret', text: open ? '▾' : '▸' }));
    td.appendChild(el('span', { className: 'sugg-camname', text: name }));
    if (tag) td.appendChild(el('span', { className: 'sugg-tag', text: tag }));
    td.appendChild(el('span', { className: 'sugg-group-count', text:
        sum.labeled.toLocaleString('en-US') + '/' + sum.total.toLocaleString('en-US') }));
    const bar = el('div', { className: 'sugg-bar' });
    const fill = el('i');
    fill.style.width = (sum.pct || 0).toFixed(1) + '%';
    bar.appendChild(fill);
    td.appendChild(bar);
    head.appendChild(td);
    return head;
}

/** The error rows' table: worst first, whatever view each is in. */
function renderErrorRows(rows, labeled, cur) {
    _els.errTable.hidden = rows.length === 0;
    _els.errBody.textContent = '';
    if (!rows.length) return;
    const frag = document.createDocumentFragment();
    frag.appendChild(groupHead({ className: 'sugg-group', title: 'Worst first, over every view' }, 3, _errorsOpen,
        'Reprojection error', 'worst first', labeledSummary(rows, labeled)));
    (_errorsOpen ? rows : []).forEach(function (r) {
        const tr = el('tr', { className: itemClass(r, cur),
            dataset: { camera: r.camera, frame: String(r.frameIdx), group: String(r.group) } });
        const frame = el('td', { className: 'sugg-r mono' });
        if (labeled(r.camera, r.frameIdx)) frame.appendChild(labeledDot());
        frame.appendChild(document.createTextNode(formatFrameNumber(r.frameIdx + 1)));
        tr.appendChild(frame);
        tr.appendChild(el('td', { className: 'sugg-err-view', text: r.camera, title: r.camera }));
        const e = rowError(r);
        const off = el('td', { className: 'sugg-off' });
        const cell = el('div', { className: 'sugg-off-by' });
        if (e) {
            cell.appendChild(el('span', { className: 'sugg-off-name', text: errorName(e) }));
            cell.appendChild(el('span', e.stale
                ? { className: 'sugg-off-px sugg-off-stale mono', text: pxText(e.px), title: STALE_NOTE }
                : { className: 'sugg-off-px mono', text: pxText(e.px) }));
        } else {
            cell.appendChild(el('span', { className: 'sugg-off-name', text: '--', title: 'No pose with 3D there any more' }));
        }
        off.appendChild(cell);
        tr.appendChild(off);
        frag.appendChild(tr);
    });
    _els.errBody.appendChild(frag);
}

/** Full repaint of the list, counts and buttons. */
function render() {
    const list = suggestions();
    const cur = currentViewName();
    const s = session();
    if (s !== _lastSession) { _lastSession = s; _selected = null; _open = new Set(); _lastCurrent = null; }
    if (cur !== _lastCurrent) { if (cur) _open.add(cur); _lastCurrent = cur; }
    if (_selected && !suggestionExists(list, _selected.camera, _selected.frameIdx, _selected.group)) _selected = null;
    syncControls();

    syncCache(list);
    const labeled = function (cam, f) { return rowInfo(cam, f).labeled; };
    const total = list.length;
    _els.pill.textContent = total.toLocaleString('en-US') + ' suggestion' + (total === 1 ? '' : 's');

    const split = splitErrorRows(list);
    renderErrorRows(split.errors, labeled, cur);

    const groups = groupSuggestionsByView(split.others, viewNames(), cur);
    const frag = document.createDocumentFragment();
    groups.forEach(function (g) {
        const open = _open.has(g.camera);
        frag.appendChild(groupHead({ className: 'sugg-group' + (g.camera === cur ? ' sugg-current' : ''),
            dataset: { camera: g.camera }, title: videoFileName(g.camera) }, 4, open, g.camera,
        g.camera === cur ? 'current' : '', labeledSummary(g.rows, labeled)));
        if (!open) return;
        g.rows.forEach(function (r) {
            const sc = rowScore(r.camera, r.frameIdx);
            const tr = el('tr', { className: itemClass(r, cur), dataset: { camera: r.camera, frame: String(r.frameIdx) } });
            tr.appendChild(el('td', { className: 'sugg-r mono', text: formatFrameNumber(r.frameIdx + 1) }));
            tr.appendChild(el('td', { className: 'sugg-r mono sugg-dim', text: String(r.group != null ? r.group : 0) }));
            const lab = el('td', { className: 'sugg-c' });
            if (labeled(r.camera, r.frameIdx)) lab.appendChild(labeledDot());
            tr.appendChild(lab);
            tr.appendChild(el('td', { className: 'sugg-r mono sugg-dim', text: Number.isFinite(sc) ? sc.toFixed(2) : '--' }));
            frag.appendChild(tr);
        });
    });
    _els.tbody.textContent = '';
    _els.tbody.appendChild(frag);
    _els.table.hidden = split.others.length === 0;
    _els.empty.hidden = total > 0;

    const all = labeledSummary(list, labeled);
    _els.status.textContent = total
        ? all.labeled.toLocaleString('en-US') + '/' + total.toLocaleString('en-US') + ' labeled (' + all.pct.toFixed(1) + '%)'
        : '';
    // Neither touches the error rows (pose/suggestions.js).
    _els.btnShuffle.disabled = split.others.length === 0;
    _els.btnRemoveUnlabeled.disabled = split.others.length === 0;
    _els.btnClear.disabled = total === 0;
    _els.btnRemove.disabled = !_selected;
    _els.btnPrev.disabled = total === 0;
    _els.btnNext.disabled = total === 0;
    _stale = false;
}

/** Playback: move only the "on screen" highlight. */
function moveHighlight() {
    const cur = currentViewName();
    if (cur !== _lastCurrent) { render(); return; }
    [_els.errBody, _els.tbody].forEach(function (body) {
        body.querySelectorAll('tr.sugg-item').forEach(function (tr) {
            tr.classList.toggle('sugg-here', tr.dataset.camera === cur && Number(tr.dataset.frame) === state.currentFrame);
        });
    });
}

/**
 * Repaint the panel if it is on screen, else mark it stale for when it is.
 * Called after every overlay redraw and on a focused-pane change.
 * @param {{force?: boolean}} [opts] - `force`: a full repaint even mid-playback
 */
export function refreshSuggestionsPanel(opts) {
    if (!_els) return;
    if (!isPanelOnScreen(TAB)) { _stale = true; return; }
    if (state.isPlaying && !_stale && !(opts && opts.force)) { moveHighlight(); return; }
    render();
}

/**
 * Build the panel into `#tabSuggestions`.
 * @param {{seekToFrame: function(number), focusView: function(string)}} deps
 */
export function setupSuggestionsPanel(deps) {
    const pane = document.getElementById(TAB);
    if (!pane) return;
    _seek = deps && deps.seekToFrame;
    _focusView = deps && deps.focusView;
    _els = build(pane);
    syncControls();
    onPanelRailChange(function () { if (_stale) refreshSuggestionsPanel(); });
    refreshSuggestionsPanel();
}
