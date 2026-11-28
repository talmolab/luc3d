/**
 * ui/timeline-controller.js — timeline toggle/fit/shortcut controller.
 *
 * Encapsulates:
 *   - toggleTimeline()        — collapse/expand the timeline, caching the
 *                                prior height so the next expand restores it.
 *   - collapseTimeline()      — collapse it if open (never opens it).
 *   - fitTimelineToData()     — size the timeline container to fit all tracks,
 *                                capped at 30% of window.innerHeight.
 *   - syncTimelineToggleButton() — keep the toolbar button's `.active` class
 *                                in sync with the container's collapsed state.
 *   - get/setTimelineDisplayMode() — the Tracks / IDs / Both toggle: its
 *                                buttons and the Timeline's rows together.
 *   - installTimelineShortcuts() — register the Ctrl/Cmd+J (toggle) and
 *                                Ctrl/Cmd+Shift+J (legacy "Change Frame
 *                                Number") keyboard shortcuts. Idempotent.
 *
 * Module-level cache:
 *   _cachedHeight — last known explicit container height in pixels. Saved on
 *                   collapse, restored on the next expand. Cleared / reset
 *                   via the test accessors `getCachedTimelineHeight()` /
 *                   `setCachedTimelineHeight(px)`.
 *
 * The module reads the Timeline instance via `state.timeline` from
 * `ui/app-state.js`. That module is intentionally lightweight — it does not
 * transitively import `app.js` — so this module can be safely bridged into
 * the test runner.
 */

import { state, timeline } from './app-state.js?v=e86e6981736f';

// ----------------------------------------------------------------------------
// Module-level state
// ----------------------------------------------------------------------------

var _cachedHeight = 0;
var _installed = false;

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function _getTimeline() {
    // `setTimeline()` (app-state.js) sets the exported `timeline` binding — it
    // never set `state.timeline`, which this used to read, so the expand's
    // resize and first-expand fit never ran. Read lazily on every call (a live
    // binding), so module-load order does not matter; `state.timeline` is kept
    // as a fallback for callers that set it.
    return timeline || (state && state.timeline) || null;
}

function _getContainer() {
    if (typeof document === 'undefined' || !document.getElementById) return null;
    return document.getElementById('timelineContainer');
}

// ----------------------------------------------------------------------------
// Public API
// ----------------------------------------------------------------------------

/**
 * Toggle the timeline between collapsed (height:0) and expanded states.
 * Caches the explicit height on collapse and restores it on the next expand.
 * Null-safe — if the timeline instance has not been created yet (e.g., in
 * test environments without full app init) the function still flips the
 * `.collapsed` class and updates the toolbar button.
 */
export function toggleTimeline() {
    var container = _getContainer();
    if (!container) return;

    var timeline = _getTimeline();
    var willCollapse = !container.classList.contains('collapsed');

    if (willCollapse) {
        // Cache the current explicit height so the next expand can
        // restore it. Prefer the inline style value (set by user resize
        // or `fitTimelineToData`); fall back to the measured client rect
        // when no inline height is set.
        var styleH = parseFloat(container.style && container.style.height);
        if (!isNaN(styleH) && styleH > 0) {
            _cachedHeight = styleH;
        } else if (typeof container.getBoundingClientRect === 'function') {
            var rect = container.getBoundingClientRect();
            if (rect && rect.height > 0) _cachedHeight = rect.height;
        }
        container.classList.add('collapsed');
        // Clear inline height so the CSS `.collapsed { height: 0 }` rule
        // takes effect cleanly.
        if (container.style) container.style.height = '';
    } else {
        container.classList.remove('collapsed');
        // Rows a refresh skipped while collapsed (Timeline.refreshTracks), before
        // anything below measures them.
        if (timeline && typeof timeline.catchUp === 'function') timeline.catchUp();
        // Unconditionally restore the cached height when we have one;
        // only fall back to fitTimelineToData() when no cache exists
        // (e.g., first-ever expand on a fresh project).
        if (_cachedHeight > 0) {
            container.style.height = _cachedHeight + 'px';
        } else {
            fitTimelineToData();
        }
        if (timeline && typeof timeline.resize === 'function') {
            setTimeout(function () {
                var tl = _getTimeline();
                if (tl && typeof tl.resize === 'function') tl.resize();
            }, 16);
        }
    }

    syncTimelineToggleButton();
}

/**
 * Collapse the timeline if it is open; a no-op when it is already collapsed.
 * Unlike `toggleTimeline()` this never OPENS it, so a caller can close it
 * without knowing its state. Goes through `toggleTimeline()` so the height
 * cache and the toolbar button stay exactly as a manual collapse leaves them.
 * Used by Track All (`pose/tracker.js`).
 *
 * @returns {boolean} true if it was open and is now collapsed
 */
export function collapseTimeline() {
    var container = _getContainer();
    if (!container || container.classList.contains('collapsed')) return false;
    toggleTimeline();
    return true;
}

/**
 * The timeline's display mode: what the Tracks / IDs / Both toggle
 * (`#timelineModeToggle`) shows. Read from the Timeline instance, or from the
 * highlighted button before one exists.
 *
 * @returns {'tracks'|'identities'|'both'}
 */
export function getTimelineDisplayMode() {
    if (timeline && typeof timeline.getDisplayMode === 'function') return timeline.getDisplayMode();
    var btn = (typeof document !== 'undefined' && document.querySelector)
        ? document.querySelector('#timelineModeToggle .timeline-mode-btn.active')
        : null;
    return (btn && btn.getAttribute('data-mode')) || 'tracks';
}

/**
 * Show the timeline's rows by track, identity or both. The one setter for that
 * choice, used by the toggle's own buttons (`pose/initialization.js`) and by
 * Track All (`pose/tracker.js`), so the highlighted button and the rows always
 * agree. Not stored anywhere (a reload starts on Tracks), never in the `.slp`.
 *
 * @param {'tracks'|'identities'|'both'} mode
 * @param {{refresh?: boolean}} [opts]  passed to `Timeline.setDisplayMode`
 * @returns {boolean} whether the mode changed
 */
export function setTimelineDisplayMode(mode, opts) {
    var changed = getTimelineDisplayMode() !== mode;
    var toggle = (typeof document !== 'undefined' && document.getElementById)
        ? document.getElementById('timelineModeToggle')
        : null;
    if (toggle) {
        toggle.querySelectorAll('.timeline-mode-btn').forEach(function (b) {
            b.classList.toggle('active', b.getAttribute('data-mode') === mode);
        });
    }
    if (timeline && typeof timeline.setDisplayMode === 'function') timeline.setDisplayMode(mode, opts);
    return changed;
}

/**
 * Resize the timeline container to fit the currently loaded tracks,
 * capped at 30% of `window.innerHeight`. Skips when the user has
 * explicitly collapsed the timeline via the toolbar button.
 */
export function fitTimelineToData() {
    var timeline = _getTimeline();
    if (!timeline) return;
    var container = _getContainer();
    if (!container) return;
    if (container.classList && container.classList.contains('collapsed')) return;

    var preferred = (typeof timeline.getPreferredHeight === 'function')
        ? timeline.getPreferredHeight()
        : 0;
    var winH = (typeof window !== 'undefined' && window.innerHeight)
        ? window.innerHeight
        : 1080;
    var cap = Math.floor(0.3 * winH);
    var target = Math.min(preferred, cap);
    if (target > 0) container.style.height = target + 'px';
    if (typeof timeline.resize === 'function') timeline.resize();
}

/**
 * Update the toolbar toggle button's `.active` class so it reflects the
 * current collapsed/expanded state. No-op if the button isn't in the DOM.
 */
export function syncTimelineToggleButton() {
    if (typeof document === 'undefined' || !document.getElementById) return;
    var btn = document.getElementById('timelineToggleBtn');
    if (!btn) return;
    var container = _getContainer();
    var collapsed = container && container.classList && container.classList.contains('collapsed');
    btn.classList.toggle('active', !collapsed);
}

/**
 * Install the global Ctrl/Cmd+J (toggle timeline) and Ctrl/Cmd+Shift+J
 * (legacy "Change Frame Number" dblclick on #currentFrame) keyboard
 * shortcuts. Idempotent — subsequent calls are a no-op.
 */
export function installTimelineShortcuts() {
    if (_installed) return;
    if (typeof document === 'undefined' || !document.addEventListener) return;
    document.addEventListener('keydown', _shortcutHandler);
    _installed = true;
}

function _shortcutHandler(e) {
    if (!e) return;
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.altKey) return;
    var key = (e.key || '').toLowerCase();
    if (key !== 'j') return;

    if (e.shiftKey) {
        // Ctrl/Cmd+Shift+J — legacy "Change Frame Number" shortcut, which
        // fires a dblclick on the visible frame label so the user can edit
        // the frame number inline.
        if (typeof e.preventDefault === 'function') e.preventDefault();
        var frameEl = (typeof document !== 'undefined' && document.getElementById)
            ? document.getElementById('currentFrame')
            : null;
        if (frameEl && typeof frameEl.dispatchEvent === 'function') {
            frameEl.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        }
    } else {
        // Plain Ctrl/Cmd+J — toggle the timeline visibility.
        if (typeof e.preventDefault === 'function') e.preventDefault();
        toggleTimeline();
    }
}

// ----------------------------------------------------------------------------
// Test accessors
// ----------------------------------------------------------------------------

/**
 * Test helper: read the module-level height cache. Used by the
 * timeline-toggle test to verify the cache is updated on collapse.
 */
export function getCachedTimelineHeight() {
    return _cachedHeight;
}

/**
 * Test helper / future resize-handle hook: explicitly set the cached
 * timeline height. The cache is otherwise updated only on collapse, so
 * drag-resize logic can call this directly to keep "restore on re-show"
 * accurate without round-tripping through collapse.
 */
export function setCachedTimelineHeight(px) {
    var n = parseFloat(px);
    if (!isNaN(n) && n >= 0) _cachedHeight = n;
}
