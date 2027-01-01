// ui/settings.js
// Central user-settings store for LUCID: the default triangulation method plus a
// comprehensive catalog of every keyboard shortcut in the app. Settings persist
// to localStorage so they survive reloads.
//
// The keyboard catalog (ACTION_CATALOG) is the single source of truth for the
// Settings ▸ Keyboard Shortcuts panel. Each entry declares its category, default
// binding, whether it is user-editable, and whether it is dispatched centrally:
//   - `dispatched: true`  → the binding is matched live by dispatchEvent() (or by
//     a module calling matchesBinding()), and a handler is attached at runtime
//     via setHandler(). Editing such a binding takes effect immediately.
//   - `dispatched: false` → the shortcut is handled by its own dedicated event
//     handler elsewhere (transport, timeline-controller, interaction, …); the
//     catalog entry exists so the panel lists it accurately as reference.
//
// MAINTENANCE: when you add or change a keyboard shortcut anywhere in the app,
// add/update its entry here so the Settings panel stays complete and truthful.
// (See CLAUDE.md.)

import { shouldIgnoreShortcut } from './keyboard-target.js';

const STORAGE_KEY = 'lucid.settings.v1';

const DEFAULTS = {
    triangulationMethod: 'dlt', // 'dlt' | 'ba'
};

// Default weight for any skeleton node not explicitly overridden. A weight of 1
// means the node participates fully in the tracking cost (epipolar, reprojection,
// instance distance); 0 means it is ignored. Stored overrides are keyed by node
// name so they persist across reloads independently of node ordering.
const DEFAULT_NODE_WEIGHT = 1;

// Default tracking inclusion for any camera view not explicitly overridden. 1 =
// the view participates in cross-view tracking; 0 = it is excluded from the
// association math entirely (still visible/editable in the GUI). Stored overrides
// are keyed by camera name so they persist across reloads.
const DEFAULT_CAMERA_WEIGHT = 1;

// Catalog of every shortcut. `binding` is a "+"-joined accelerator string for
// dispatched entries (modifier tokens: Mod = Ctrl-or-Cmd, Ctrl, Cmd/Meta, Shift,
// Alt/Option/Opt; last token is the key), or a free-form display string for
// fixed reference entries (e.g. "← / →", "Alt+1 – 9").
const ACTION_CATALOG = [
    // --- File ---
    { id: 'save', label: 'Save project', category: 'File', binding: 'Mod+S', editable: false, dispatched: false },
    { id: 'loadSession', label: 'Load single session folder', category: 'File', binding: 'Mod+O', editable: true, dispatched: true },
    { id: 'openSettings', label: 'Open Settings', category: 'File', binding: 'Mod+,', editable: true, dispatched: true },

    // --- Navigation ---
    { id: 'prevNextFrame', label: 'Previous / Next frame', category: 'Navigation', binding: '← / →', editable: false, dispatched: false },
    { id: 'labeledFrame', label: 'Prev / Next user-labeled frame', category: 'Navigation', binding: 'Opt+← / Opt+→', editable: false, dispatched: false },
    { id: 'firstLastFrame', label: 'First / Last frame', category: 'Navigation', binding: 'Home / End', editable: false, dispatched: false },
    { id: 'playPause', label: 'Play / Pause', category: 'Navigation', binding: 'Space', editable: false, dispatched: false },
    { id: 'gotoFrame', label: 'Go to frame number', category: 'Navigation', binding: 'Mod+Shift+J', editable: false, dispatched: false },
    // Suggestions panel (ui/suggestions-panel.js). sleap-app uses Space /
    // Shift+Space, which is Play / Pause here.
    { id: 'nextSuggestion', label: 'Next suggestion', category: 'Navigation', binding: '.', editable: true, dispatched: true },
    { id: 'prevSuggestion', label: 'Previous suggestion', category: 'Navigation', binding: ',', editable: true, dispatched: true },
    // Suggested FRAMES, every view at once, in the list's order (ui/suggested-frame-nav.js).
    { id: 'prevSuggestedFrame', label: 'Previous suggested frame (all views)', category: 'Navigation', binding: 'Alt+Shift+ArrowLeft', editable: true, dispatched: true },
    { id: 'nextSuggestedFrame', label: 'Next suggested frame (all views)', category: 'Navigation', binding: 'Alt+Shift+ArrowRight', editable: true, dispatched: true },

    // --- Editing ---
    { id: 'addInstanceSmart', label: 'Add instance (smart init)', category: 'Editing', binding: 'Mod+I', editable: true, dispatched: true },
    { id: 'addInstance', label: 'Add instance', category: 'Editing', binding: 'n', editable: true, dispatched: true },
    { id: 'copyInstance', label: 'Copy selected instance', category: 'Editing', binding: 'Mod+C', editable: true, dispatched: true },
    { id: 'pasteInstance', label: 'Paste instance into focused video', category: 'Editing', binding: 'Mod+V', editable: true, dispatched: true },
    { id: 'deleteInstance', label: 'Delete selected (Shift: cascade)', category: 'Editing', binding: 'Delete', editable: false, dispatched: false },
    { id: 'ungroup', label: 'Ungroup selected', category: 'Editing', binding: 'Shift+u', editable: true, dispatched: true },
    { id: 'group', label: 'Group selected (assignment mode)', category: 'Editing', binding: 'Shift+g', editable: true, dispatched: true },
    { id: 'groupConfirmLegacy', label: 'Confirm group from assignment (legacy)', category: 'Editing', binding: 'c', editable: false, dispatched: false },
    { id: 'triangulate', label: 'Triangulate current frame', category: 'Editing', binding: 't', editable: true, dispatched: true },
    { id: 'trackFrame', label: 'Track current frame', category: 'Editing', binding: 'Shift+T', editable: true, dispatched: true },
    { id: 'trackAll', label: 'Track all frames', category: 'Editing', binding: 'Mod+Shift+T', editable: true, dispatched: true },
    { id: 'openTrackingWizard', label: 'Open Tracking Wizard', category: 'Editing', binding: 'Mod+Shift+I', editable: true, dispatched: true },
    { id: 'findMatch', label: 'Find match for selection', category: 'Editing', binding: 'f', editable: true, dispatched: true },
    // Mouse gestures, listed so they are discoverable. They have no key to
    // rebind, so they are reference-only (`editable`/`dispatched` false) and
    // their handlers live in `ui/interaction.js`.
    { id: 'moveInstance', label: 'Move whole instance (drag a node)', category: 'Editing', binding: 'Alt+Drag', editable: false, dispatched: false },
    { id: 'rotateInstance', label: 'Rotate instance about the node under the cursor', category: 'Editing', binding: 'Alt+Wheel', editable: false, dispatched: false },
    // As in SLEAP 1.6.5 (ui/pose-copy.js): Ctrl+click, Cmd+click on a Mac,
    // where Ctrl+click is the right-click that hides / shows a node.
    { id: 'copyPose', label: 'Copy the pose under the cursor (drag to place it)', category: 'Editing', binding: 'Mod+Click', editable: false, dispatched: false },
    // As in SLEAP 1.6.5 (pose/pose-done.js): Shift+click on a node or its
    // name marks every node of a user pose touched (green names, saved as
    // `complete`). Cmd/Ctrl+Z right after undoes only that.
    { id: 'markPoseDone', label: 'Mark the pose done (every node touched)', category: 'Editing', binding: 'Shift+Click', editable: false, dispatched: false },
    { id: 'undoMarkPoseDone', label: 'Undo the last Shift+click mark-done', category: 'Editing', binding: 'Mod+Z', editable: true, dispatched: true },

    // --- Selection (as in SLEAP 1.6.5; ui/pose-pick.js) ---
    // In the view under the pointer, else the active one: N picks the Nth pose
    // drawn there (grouped poses first, then ungrouped), ` the next one,
    // wrapping from the last to the first.
    { id: 'selectPose1', label: 'Select pose 1 in the view', category: 'Selection', binding: '1', editable: true, dispatched: true },
    { id: 'selectPose2', label: 'Select pose 2 in the view', category: 'Selection', binding: '2', editable: true, dispatched: true },
    { id: 'selectPose3', label: 'Select pose 3 in the view', category: 'Selection', binding: '3', editable: true, dispatched: true },
    { id: 'selectPose4', label: 'Select pose 4 in the view', category: 'Selection', binding: '4', editable: true, dispatched: true },
    { id: 'selectPose5', label: 'Select pose 5 in the view', category: 'Selection', binding: '5', editable: true, dispatched: true },
    { id: 'selectPose6', label: 'Select pose 6 in the view', category: 'Selection', binding: '6', editable: true, dispatched: true },
    { id: 'selectPose7', label: 'Select pose 7 in the view', category: 'Selection', binding: '7', editable: true, dispatched: true },
    { id: 'selectPose8', label: 'Select pose 8 in the view', category: 'Selection', binding: '8', editable: true, dispatched: true },
    { id: 'selectPose9', label: 'Select pose 9 in the view', category: 'Selection', binding: '9', editable: true, dispatched: true },
    { id: 'selectNextPose', label: 'Select the next pose in the view', category: 'Selection', binding: '`', editable: true, dispatched: true },

    // --- Identity & Tracks (select a group first) ---
    // luc3d #172: an identity switch SWAPS the two identities from the current
    // frame to the end of the timeline, in every view — keep this label honest.
    // Alt (Option on a Mac), because the bare digits pick poses as in SLEAP.
    { id: 'assignIdentity', label: 'Assign identity 1–9 (swaps to end of timeline; Alt is Option on a Mac)', category: 'Identity & Tracks', binding: 'Alt+1 – 9', editable: false, dispatched: false },
    { id: 'assignTrack', label: 'Assign track 1–9 (propagates)', category: 'Identity & Tracks', binding: 'Shift+1 – 9', editable: false, dispatched: false },

    // --- View ---
    { id: 'toggleInfoPanel', label: 'Toggle info panel', category: 'View', binding: 'i', editable: true, dispatched: true },
    { id: 'toggle3D', label: 'Toggle 3D viewport', category: 'View', binding: '\\', editable: true, dispatched: true },
    { id: 'toggleTimeline', label: 'Collapse / show timeline', category: 'View', binding: 'Mod+J', editable: false, dispatched: false },
    { id: 'singleViewMode', label: 'Single-view (solo) mode', category: 'View', binding: 'v', editable: true, dispatched: true },
    { id: 'soloCycleView', label: 'Previous / next view (single-view mode)', category: 'View', binding: '↑ / ↓', editable: false, dispatched: false },
    { id: 'gridMode', label: 'Grid view', category: 'View', binding: 'g', editable: true, dispatched: true },
    { id: 'zoomIn', label: 'Zoom in videos', category: 'View', binding: '+ / =', editable: false, dispatched: false },
    { id: 'zoomOut', label: 'Zoom out videos', category: 'View', binding: '− / _', editable: false, dispatched: false },
    { id: 'zoomReset', label: 'Reset video zoom', category: 'View', binding: '0', editable: false, dispatched: false },
    { id: 'zoomResetView', label: 'Reset the zoom of the view clicked (Alt is Option on a Mac)', category: 'View', binding: 'Alt+Double-click', editable: false, dispatched: false },
    { id: 'nativeResolution', label: 'Native video resolution (1:1) on / off', category: 'View', binding: 'Shift+0', editable: false, dispatched: false },
    { id: 'rotateVideo', label: 'Rotate active video (hold)', category: 'View', binding: 'Shift+R + ← / →', editable: false, dispatched: false },
    { id: 'toggleUser', label: 'Toggle User keypoints', category: 'View', binding: 'u', editable: true, dispatched: true },
    { id: 'togglePredicted', label: 'Toggle Predictions', category: 'View', binding: 'p', editable: true, dispatched: true },
    { id: 'toggleReproj', label: 'Toggle Reprojections', category: 'View', binding: 'r', editable: true, dispatched: true },
    { id: 'toggleErrors', label: 'Toggle Errors', category: 'View', binding: 'e', editable: true, dispatched: true },
    { id: 'toggleOutlines', label: 'Toggle Animal Outlines', category: 'View', binding: 'o', editable: true, dispatched: true },
    { id: 'flagOutline', label: 'Flag the Outline Under the Pointer', category: 'View', binding: 'Shift+o', editable: true, dispatched: true },
    { id: 'outlineBrush', label: 'Outline Brush (hold left to draw, right to erase)', category: 'View', binding: 'b', editable: true, dispatched: true },
    { id: 'definePlanes', label: 'Toggle Defining Plane Mode', category: 'View', binding: 'Mod+Shift+P', editable: true, dispatched: true },

    // --- Help ---
    { id: 'showHotkeys', label: 'Show keyboard shortcuts help', category: 'Help', binding: '?', editable: true, dispatched: true },
];

const _byId = new Map();
ACTION_CATALOG.forEach(function (a) { _byId.set(a.id, a); });

// Runtime handlers for dispatched actions, attached by the owning UI module.
const _handlers = new Map();

let _settings = loadSettings();

// The stored settings object (the localStorage JSON's shape), with every part
// checked: anything missing or malformed falls back to its default.
function settingsFromParsed(parsed) {
    return {
        triangulationMethod: parsed.triangulationMethod === 'ba' ? 'ba' : 'dlt',
        keybindings: (parsed.keybindings && typeof parsed.keybindings === 'object') ? parsed.keybindings : {},
        nodeWeights: (parsed.nodeWeights && typeof parsed.nodeWeights === 'object') ? parsed.nodeWeights : {},
        cameraWeights: (parsed.cameraWeights && typeof parsed.cameraWeights === 'object') ? parsed.cameraWeights : {},
        trackingThresholds: (parsed.trackingThresholds && typeof parsed.trackingThresholds === 'object') ? parsed.trackingThresholds : {},
        smoothingParams: (parsed.smoothingParams && typeof parsed.smoothingParams === 'object') ? parsed.smoothingParams : {},
    };
}

function loadSettings() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) return settingsFromParsed(JSON.parse(raw));
    } catch (e) { /* corrupt/blocked storage — fall back to defaults */ }
    return {
        triangulationMethod: DEFAULTS.triangulationMethod, keybindings: {},
        nodeWeights: {}, cameraWeights: {}, trackingThresholds: {}, smoothingParams: {},
    };
}

/**
 * Replace the settings in effect with `obj` — the same JSON the app keeps in
 * localStorage (`triangulationMethod`, `nodeWeights`, `cameraWeights`,
 * `trackingThresholds`, ...), read with the same checks — WITHOUT storing it.
 * For the command-line LUCID (cli/track.mjs `--settings`), which has no
 * storage; every getter below then answers from it, clamped as usual.
 * @param {Object|null} obj  null = the defaults
 */
export function useSettingsSnapshot(obj) {
    _settings = settingsFromParsed(obj && typeof obj === 'object' ? obj : {});
}

/** The key the app stores its settings under (the JSON `useSettingsSnapshot` reads). */
export const SETTINGS_STORAGE_KEY = STORAGE_KEY;

function persist() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(_settings)); } catch (e) { /* ignore */ }
}

// --- Default triangulation method -----------------------------------------

export function getDefaultTriangulationMethod() {
    return _settings.triangulationMethod === 'ba' ? 'ba' : 'dlt';
}

// Listeners told when the default changes — the toolbar's Triangulate buttons
// show it (#138). A listener that throws must not stop the others or the save.
var _methodListeners = [];

export function onDefaultTriangulationMethodChange(fn) {
    if (typeof fn === 'function') _methodListeners.push(fn);
}

export function setDefaultTriangulationMethod(method) {
    var prev = getDefaultTriangulationMethod();
    _settings.triangulationMethod = method === 'ba' ? 'ba' : 'dlt';
    persist();
    if (_settings.triangulationMethod === prev) return;
    for (var i = 0; i < _methodListeners.length; i++) {
        try { _methodListeners[i](_settings.triangulationMethod); } catch (e) { /* ignore */ }
    }
}

// --- Node weights ----------------------------------------------------------

// Clamp an arbitrary value to a valid weight in [0, 1], or null if not a number.
function clampWeight(v) {
    var n = typeof v === 'number' ? v : parseFloat(v);
    if (!isFinite(n)) return null;
    if (n < 0) return 0;
    if (n > 1) return 1;
    return n;
}

// Effective weight for a single node name (stored override, else default 1).
export function getNodeWeight(name) {
    var w = clampWeight(_settings.nodeWeights[name]);
    return w == null ? DEFAULT_NODE_WEIGHT : w;
}

// Snapshot of all stored node-weight overrides (name → weight). Nodes without an
// override are absent (they default to DEFAULT_NODE_WEIGHT).
export function getNodeWeights() {
    var out = {};
    Object.keys(_settings.nodeWeights).forEach(function (k) {
        var w = clampWeight(_settings.nodeWeights[k]);
        if (w != null) out[k] = w;
    });
    return out;
}

// Resolve a parallel weight array for an ordered list of node names — the form
// the tracker consumes (indexed to match the skeleton's nodes). Unknown/invalid
// entries fall back to DEFAULT_NODE_WEIGHT. Returns null for a non-array input.
export function getNodeWeightArray(nodeNames) {
    if (!Array.isArray(nodeNames)) return null;
    return nodeNames.map(function (n) { return getNodeWeight(n); });
}

// Commit a name → weight override map (from the Tracking Wizard's Apply button).
// Values are clamped to [0, 1]; entries equal to the default are dropped so the
// stored set stays minimal.
export function setNodeWeights(map) {
    var next = {};
    if (map && typeof map === 'object') {
        Object.keys(map).forEach(function (name) {
            var w = clampWeight(map[name]);
            if (w != null && w !== DEFAULT_NODE_WEIGHT) next[name] = w;
        });
    }
    _settings.nodeWeights = next;
    persist();
}

// Commit SOME nodes' weights (Track All's first-use dialog, Track Frame Range),
// keeping every other stored override: weights are keyed by node name per
// browser, so another skeleton's must survive an edit to this one's.
export function updateNodeWeights(map) {
    setNodeWeights(Object.assign(getNodeWeights(), map || {}));
}

// --- Camera tracking inclusion ---------------------------------------------

// Clamp an arbitrary value to a binary include/exclude weight (0 or 1), or null
// if not a number. Any nonzero, finite value counts as "included" (1).
function clampCameraWeight(v) {
    var n = typeof v === 'number' ? v : parseFloat(v);
    if (!isFinite(n)) return null;
    return n === 0 ? 0 : 1;
}

// Effective tracking inclusion for a single camera name (stored override, else
// default 1 = included).
export function getCameraWeight(name) {
    var w = clampCameraWeight(_settings.cameraWeights[name]);
    return w == null ? DEFAULT_CAMERA_WEIGHT : w;
}

// True when the named camera should participate in tracking (weight !== 0).
export function isCameraTracked(name) {
    return getCameraWeight(name) !== 0;
}

// Snapshot of all stored camera-inclusion overrides (name → 0|1). Cameras without
// an override are absent (they default to DEFAULT_CAMERA_WEIGHT = included).
export function getCameraWeights() {
    var out = {};
    Object.keys(_settings.cameraWeights).forEach(function (k) {
        var w = clampCameraWeight(_settings.cameraWeights[k]);
        if (w != null) out[k] = w;
    });
    return out;
}

// Commit a name → weight override map (from the Tracking Wizard's Apply button).
// Values are coerced to 0/1; entries equal to the default (1 = included) are
// dropped so the stored set stays minimal (only excluded views are persisted).
export function setCameraWeights(map) {
    var next = {};
    if (map && typeof map === 'object') {
        Object.keys(map).forEach(function (name) {
            var w = clampCameraWeight(map[name]);
            if (w != null && w !== DEFAULT_CAMERA_WEIGHT) next[name] = w;
        });
    }
    _settings.cameraWeights = next;
    persist();
}

// --- Tracking thresholds ---------------------------------------------------

// Catalog of user-editable cross-view-tracker thresholds (Tier A scoring knobs +
// Tier B reprojection gates). Each entry is the single source of truth for the
// Tracking Wizard's "Tracking Thresholds" section AND the default the tracker
// falls back to. `min`/`max`/`step` drive the number field; `desc` is the inline
// explanation shown under the label.
const TRACKING_THRESHOLDS = [
    {
        id: 'epipolarDecay', label: 'Epipolar error decay', default: 10,
        min: 0.1, max: 1000, step: 0.1,
        desc: 'Scale in the epipolar match score exp(−mean epipolar error / value). Larger values are more tolerant of epipolar misalignment when deciding two views show the same animal.',
    },
    {
        id: 'reprojSigma', label: 'Reprojection tolerance σ (px)', default: 20,
        min: 0.1, max: 1000, step: 0.5,
        desc: 'Keypoint reprojection spread (pixels) for the OKS consistency score; residuals beyond roughly this many pixels are penalized sharply. Raise it to accept noisier detections.',
    },
    {
        id: 'epipolarWeight', label: 'Epipolar score weight', default: 0.4,
        min: 0, max: 1, step: 0.01,
        desc: 'Weight of the epipolar score in the combined cross-view match score. Paired with the reprojection weight (the two defaults sum to 1).',
    },
    {
        id: 'reprojWeight', label: 'Reprojection score weight', default: 0.6,
        min: 0, max: 1, step: 0.01,
        desc: 'Weight of the reprojection (OKS) score in the combined cross-view match score. Paired with the epipolar weight (the two defaults sum to 1).',
    },
    {
        id: 'minMatchScore', label: 'Minimum match score', default: 0.05,
        min: 0, max: 1, step: 0.01,
        desc: 'In auto (unconstrained) mode, candidate cross-view matches scoring below this are discarded. Raise for fewer, higher-confidence matches; lower to keep marginal ones.',
    },
    {
        id: 'prevIdentityBonus', label: 'Previous-identity bonus', default: 0.3,
        min: 0, max: 5, step: 0.05,
        desc: 'Score bonus when two instances shared the same identity in the previous frame, rewarding temporal continuity. Larger values make identities stickier across frames.',
    },
    {
        id: 'reprojGate2', label: 'Reprojection gate — 2 views (px)', default: 100,
        min: 1, max: 2000, step: 1,
        desc: 'Maximum reprojection distance (px) to attach an instance to a 2-view group. Kept tight because a 2-view triangulation seed is fragile.',
    },
    {
        id: 'reprojGate3', label: 'Reprojection gate — 3 views (px)', default: 140,
        min: 1, max: 2000, step: 1,
        desc: 'Maximum reprojection distance (px) to attach an instance to a 3-view group. Looser than the 2-view gate once a third view stabilizes the 3D estimate.',
    },
    {
        id: 'reprojGate4', label: 'Reprojection gate — 4+ views (px)', default: 180,
        min: 1, max: 2000, step: 1,
        desc: 'Maximum reprojection distance (px) to attach an instance to a group of 4 or more views, where the triangulated 3D point is well constrained.',
    },
    {
        id: 'track3dWeight', label: '3D continuity weight', default: 1,
        min: 0, max: 20, step: 0.5,
        desc: 'Weight on the 3D-position term in temporal identity linking (reference correspondence_weight_3d). Raise it to make 3D-position continuity dominate the per-identity cost and suppress sustained ID swaps. 1 = legacy equal weighting; 6 ≈ the benchmark champion.',
    },
    {
        id: 'filterMinVisibleNodes', label: 'Min visible nodes (filter)', default: 0,
        min: 0, max: 30, step: 1,
        desc: 'Detection-pool filter: drop instances with fewer than this many present keypoints before tracking (cross-view matching, or SLEAP\'s tracker on one camera; a dropped detection keeps no track). 0 = off; the sleap-3d reference used 8 on a 15-node skeleton.',
    },
    {
        id: 'filterMinInstanceScore', label: 'Min instance score (filter)', default: 0,
        min: 0, max: 1, step: 0.05,
        desc: 'Detection-pool filter: drop instances whose detection score is below this value (only applies when per-instance scores are available). 0 = off; the sleap-3d reference used 0.85.',
    },
    {
        id: 'filterMinMeanNodeScore', label: 'Min mean node score (filter)', default: 0,
        min: 0, max: 1, step: 0.05,
        desc: 'Detection-pool filter: drop predictions whose mean node score is below this value — the average of the model\'s per-node scores over every node of the skeleton, a missing node counting as 0 (sleap-nn\'s "mean node score"). Applies only to predictions that carry node scores; the Instances tab shows each instance\'s value under its score. 0 = off.',
    },
    // --- CrossViewTracker engine (pose/cross-view-tracker.js) ---
    {
        id: 'corr2dWeight', label: '2D correspondence weight', default: 1,
        min: 0, max: 20, step: 0.5,
        desc: 'Weight on the 2D reprojection term of the cross-view tracker (correspondence_weight_2d). Reference default 1.',
    },
    {
        id: 'corr3dWeight', label: '3D correspondence weight', default: 6,
        min: 0, max: 20, step: 0.5,
        desc: 'Weight on the 3D point-to-ray term of the cross-view tracker (correspondence_weight_3d). 6 = the benchmark champion (fewest sustained ID switches).',
    },
    {
        id: 'velocityThreshold', label: 'Velocity threshold', default: 10,
        min: 0.1, max: 1000, step: 0.5,
        desc: 'Normalizer for the 2D displacement term of the cross-view tracker (velocity_threshold, normalized image units). Bench value 10.',
    },
    {
        id: 'distanceThreshold', label: 'Distance threshold (mm)', default: 25,
        min: 0.1, max: 1000, step: 1,
        desc: 'Normalizer for the 3D point-to-ray term of the cross-view tracker (distance_threshold, world units/mm). 25 = the validated stale-anchor-fix value (was 50); tightening it alongside `stale` measurably cuts sustained ID switches (figs/fig8-bench, 2026-08-14).',
    },
    {
        id: 'timePenalty', label: 'Time penalty', default: 0.1,
        min: 0, max: 10, step: 0.05,
        desc: 'Exponential decay exp(-time_penalty·Δt) applied over frame gaps in the cross-view tracker (time_penalty). Bench value 0.1.',
    },
    {
        id: 'stale', label: 'Stale detection eviction (frames)', default: 20,
        min: 0, max: 500, step: 1,
        desc: 'The stale-anchor fix (pose/cross-view-tracker.js, 2026-08-14): evict a target\'s per-camera detection once it is older than this many frames, before that frame\'s matching runs, so a target cannot be re-triangulated from one fresh view fused with several ancient ones after an occlusion. 0 = off (reproduces the pre-fix, unbounded-staleness reference behavior). Validated default 20; measured to cut sustained ID switches roughly in half to 5x on both benchmark corpora when paired with a lower distance threshold.',
    },
    {
        id: 'matchGate', label: 'Reject negative matches (gate)', default: 0,
        min: 0, max: 1, step: 1, kind: 'toggle',     // an on/off switch in the wizard (stored as 1 / 0)
        desc: 'The match gate (pose/cross-view-tracker.js, 2026-10-03). On: a tracked target only takes a detection it scores positively on (roughly, within the distance threshold of where it is), instead of being forced onto whatever is left. Stops a spare target and an extra detection (e.g. a reflection) from trading a correct match away. Targets lost for longer than the stale window still re-acquire ungated. Off (the default): the pre-gate forced assignment — on proofread benchmarks the gate helped SLAP but gave about 6x the ID switches on Mouse-Dyad-10M and 10x on s-DANNCE (#285).',
    },
    // --- Single-camera tracker (pose/sleap-tracker.js, sleap-nn's tracker) ---
    {
        id: 'scWindowSize', label: 'Single camera: candidate window (frames)', default: 5,
        min: 1, max: 100, step: 1,
        desc: 'Single-camera Track All runs SLEAP\'s tracker (sleap-nn track, local queues): each animal is matched against its last this-many detections. sleap-nn\'s default is 5; much larger windows let old detections from before a crossing outvote new ones.',
    },
    {
        id: 'scOksStddev', label: 'Single camera: OKS tolerance', default: 0.1,
        min: 0.005, max: 1, step: 0.005,
        desc: 'Keypoint spread of the OKS match score (sleap-nn --oks_stddev). sleap-nn\'s default 0.025 is strict: two poses more than ~1.5 body lengths apart score exactly 0, so after a fast move or a gap the assignment comes down to tie-breaking. 0.1 cut lasting swaps by about a third on proofread videos; 0.2 and above get worse again.',
    },
    {
        id: 'scConnectBreaks', label: 'Single camera: connect single breaks', default: 1,
        min: 0, max: 1, step: 1, kind: 'toggle',     // an on/off switch in the wizard (stored as 1 / 0)
        desc: 'sleap-nn --post_connect_single_breaks: after tracking, where exactly one animal\'s track ends and exactly one new track starts on the same frame, join them.',
    },
    {
        id: 'scRemoveDuplicates', label: 'Single camera: remove duplicate detections', default: 0,
        min: 0, max: 1, step: 1, kind: 'toggle',     // an on/off switch in the wizard (stored as 1 / 0)
        desc: 'Before tracking, leave out a detection that duplicates a stronger one in the same frame — box IoU and OKS both at least the two values below. SLEAP sometimes puts a second instance on an animal it already detected; that copy takes a track, and a lone animal can hop onto it. Removed detections keep no track and stay in the project. Off by default: it stops those hops, but elsewhere it changes little and sometimes removes a real animal.',
    },
    {
        id: 'scLoneAnimal', label: 'Single camera: one track while one animal is in view', default: 1,
        min: 0, max: 1, step: 1, kind: 'toggle',     // an on/off switch in the wizard (stored as 1 / 0)
        desc: 'Until two animals are in view together, the one animal there keeps one track, and the review list gets a row where the second arrives. When an animal starts alone (a subject before its partner is put in), the tracker otherwise moves it between tracks: a hand carries it, it comes back at the edge, a stray detection takes its track. Where one animal starts alone it shortens the review list by about a quarter and helps more videos than it hurts; with every animal in view from the start it almost never acts.',
    },
    {
        id: 'scDuplicateIou', label: 'Single camera: duplicate box IoU', default: 0.5,
        min: 0.05, max: 1, step: 0.05,
        desc: 'With duplicate removal on: a detection is a duplicate only if its bounding box overlaps the stronger one\'s by at least this IoU (and their OKS is at least the value below). Box overlap alone would also take two touching animals.',
    },
    {
        id: 'scDuplicateOks', label: 'Single camera: duplicate OKS', default: 0.6,
        min: 0.05, max: 1, step: 0.05,
        desc: 'With duplicate removal on: a detection is a duplicate only if its keypoints match the stronger detection\'s with at least this OKS (its own nodes, scaled by the stronger one\'s size, so a partial copy counts) — and the box IoU above holds too. Keypoints alone would also take two look-alike poses side by side.',
    },
    {
        id: 'maxPenalty', label: 'Cap a far node\'s 3D penalty (x 3D weight)', default: 0,
        min: 0, max: 100, step: 0.5,
        desc: 'A node\'s 3D matching penalty is never below this many times the 3D correspondence weight, so a node the 2D model put in the wrong place (it triangulates far from the animal, often metres away) counts the same however far off it is, instead of deciding the match alone. 4 = flat beyond 5 x the distance threshold (125 mm at 25). 0 = off (no cap). Opt-in: on 22 proofread SLAP sessions it and the reprojection check below together halved the lasting ID switches, but on the 5-mouse recording they added some (ported from olinesn/campy#85).',
    },
    {
        id: 'matchReproj', label: 'Match against views that agree (px)', default: 0,
        min: 0, max: 500, step: 1,
        desc: 'Each animal\'s 3D that the next frame is matched against keeps only the nodes whose views agree within this many pixels: a node over it loses its worst view (down to 2), then is dropped. The 3D written to the groups is unchanged. 20 = the value tried with the cap above. 0 = off. Makes Track All about 60% slower.',
    },
    {
        id: 'autoSwitchCheck', label: 'Check ID switches after tracking (body size)', default: 1,
        min: 0, max: 1, step: 1, kind: 'toggle',     // an on/off switch in the wizard (stored as 1 / 0)
        desc: 'After Track All or Track Frame Range, flag contacts after which each animal\'s body size matches the other\'s before better than its own (Tracks ▸ Check ID Switches; pose/id-switch-check.js). Checks every tracked frame in the session (needs at least 60 s of tracking). Results are marked on the seekbar and listed in the ID Switches tab, which opens only when a possible switch is found.',
    },
    {
        id: 'autoImageSwitchCheck', label: 'Check ID switches after tracking (image detection)', default: 0,
        min: 0, max: 1, step: 1, kind: 'toggle',     // an on/off switch in the wizard (stored as 1 / 0)
        desc: 'After Track All or Track Frame Range, also check close encounters by APPEARANCE: crops of each animal in every camera are embedded with an image model on the GPU (Tracks ▸ Check ID Switches (Images)). Catches animals of similar size that look different (e.g. coat colour), which the size check cannot. Slow — minutes for a long recording — and needs the videos loaded; the model (~43 MB) downloads on first use. Without a GPU (WebGPU) it still runs, on the CPU: about 15x slower, so a long recording can take hours.',
    },
    {
        // A new id, not 'imageCheckThreshold': the score's scale changed (2026-10-09, -4..+4 instead of summed
        // log-probabilities), and an old saved -25 would otherwise be clamped to -4 and flag almost nothing.
        id: 'imageChangeThreshold', label: 'Image check: flag threshold', default: -1.2,
        min: -4, max: 0, step: 0.1,
        desc: 'A contact is a possible switch when its score falls below this. The score compares how each animal looks just before and just after the contact: about +2 means each still looks like itself, about -2 that they look like each other, near 0 that they cannot be told apart there. Closer to 0 catches more but flags more clean contacts: over 24 proofread or tail-marked recordings (4 h 30 min), -1.2 caught 22 label changes with no false mark; -1 caught the same 22 with 2; -0.8 with 3. On 193 held-out single-camera recordings, -1.2 caught 31 with none.',
    },
    {
        id: 'imageCheckHz', label: 'Image check: crops per second', default: 2,
        min: 0.5, max: 15, step: 0.5,
        desc: 'How many frames per second the image ID-switch check crops and embeds, per animal and camera. Higher catches more but takes proportionally longer (2 = ~10 min for 30 min of 5 animals x 8 cameras, 3 views each, on an M-series Mac).',
    },
    {
        id: 'imageCheckBackgroundHz', label: 'Image check: crops per second away from contacts', default: 0.1,
        min: 0, max: 15, step: 0.05,
        desc: 'The image check embeds every sample its scoring reads — up to 10 s either side of each contact, at the crops-per-second rate — and elsewhere only this many per second, placed where the video is cheapest to decode; it learns what tells the animals apart from both. Lower is faster. On 24 test recordings 0.1 flagged exactly the contacts that embedding everything flags. At or above the crops-per-second rate every sample is embedded (as before).',
    },
    {
        id: 'imageCheckMaxViews', label: 'Image check: views per animal', default: 3,
        min: 0, max: 16, step: 1,
        desc: 'Embed only each animal\'s N views where it appears largest (0 = every view it is visible in). The model is the slow part, so time scales with this: 3 views ran 2.5x faster than all 8 with the same accuracy; 2 starts to cost accuracy.',
    },
    {
        // Off by default (talmolab/luc3d#479 review): pre-judging embeds every crops-per-second sample, not the
        // background rate, and the check learns its identity metric from those, so on several cameras it is
        // slower and its own flags may move; neither is measured on a large project yet. One camera always pre-judges.
        id: 'imageCheckPrejudgeMultiCamera', label: 'Image check: pre-judge the review list on several cameras', default: 0,
        min: 0, max: 1, step: 1, kind: 'toggle',
        desc: 'After a multi-camera Track All, also have the image check say at each place on the review list whether the two animals look swapped (as it always does on one camera). It then embeds every sample at the crops-per-second rate instead of the rate away from contacts, so it is slower, and its own flags can differ slightly. On proofread 8-camera recordings it called about half the swaps with a rig\'s own model and about 1 in 4 with the built-in one, with no false alarm (few swaps to go on).',
    },
    {
        // A whole percentage (1-100). New ids, as each time the scale changed (the unreleased
        // imageCheckMaxGpu/Cpu were 10-100, then imageCheckGpuTime/CpuCores 0.10-1.00), so a value saved on
        // an earlier scale is never read on this one — a stored 0.5 would otherwise become 1%.
        // 100 (uncapped) by default: on real data (M5 MacBook Pro, 2026-10-30) the uncapped check, GPU or CPU,
        // dropped no frame of a 1080p60 YouTube video playing beside it — see MODULES.md ui/image-embedder.js.
        id: 'imageCheckGpuTimePct', label: 'Image check: GPU time (%)', default: 100,
        min: 1, max: 100, step: 1,
        desc: 'The share of time the image check may use the GPU (or WebNN device); the rest is left for other apps.',
        tip: 'Fraction of GPU time to run image check, idling the remaining time.',
    },
    {
        // a new id again: the unreleased imageCheckCpuCoresPct capped the thread count, not the time
        id: 'imageCheckCpuTimePct', label: 'Image check: CPU time (%)', default: 100,
        min: 1, max: 100, step: 1,
        desc: 'The share of time each of the image check\'s CPU threads may run; the rest is left for other apps.',
        tip: 'Fraction of CPU time to run image check, idling the remaining time.',
    },
    {
        id: 'imageCheckWebNN', label: 'Image check: try WebNN (experimental)', default: 0,
        min: 0, max: 1, step: 1, kind: 'toggle',     // an on/off switch in the wizard (stored as 1 / 0)
        desc: 'Also try the browser\'s WebNN API, which on Windows can use NVIDIA tensor cores (Chrome: enable chrome://flags/#web-machine-learning-neural-network). The first frames are embedded both ways; WebNN is kept only if it is faster and its embeddings match the calibrated WebGPU model. "About these flags" in the ID Switches tab says which was used. On macOS (Chrome 154) it measured ~10x slower, CPU only, so the trial keeps WebGPU there.',
    },
    {
        id: 'autoBrightnessSwitchCheck', label: 'Check ID switches after single-camera tracking (coat brightness)', default: 1,
        min: 0, max: 1, step: 1, kind: 'toggle',     // an on/off switch in the wizard (stored as 1 / 0)
        desc: 'After Track All on a single-camera session, check for switches by how bright each animal\'s coat is (Tracks ▸ Check ID Switches (Coat Brightness)). Reads the video, but needs no model or GPU. It helps when the animals differ in brightness at their body keypoints: different coat colours, and possibly a dark head implant on one of two light mice (not yet measured). Where they look alike it rarely flags anything (one false row in 193 videos of same-coated mice). Not run automatically on multi-camera sessions, where it is not calibrated.',
    },
    {
        id: 'brightnessCheckThreshold', label: 'Coat brightness check: flag threshold', default: -800,
        min: -5000, max: 0, step: 50,
        desc: 'An encounter starts a possible coat-brightness switch when its score falls below this. Strict on purpose: on one camera most encounters it flagged at a looser threshold were false alarms, while the moments where the tracker nearly chose the swap (tested separately) found the real switches.',
    },
    {
        id: 'brightnessCheckHz', label: 'Coat brightness check: samples per second', default: 4,
        min: 0.5, max: 15, step: 0.5,
        desc: 'How many frames per second the coat brightness check reads, per animal and camera. With no model, decoding the video is its only cost.',
    },
    {
        id: 'reprojErrorThreshold', label: 'Reprojection error threshold (px)', default: 0,
        min: 0, max: 640, step: 1,
        desc: 'Robust triangulation: after the 3D solve, if a node\'s reprojection error in any view (the distance on that view\'s 2D image between the prediction and the reprojection) is over this many pixels, the view that misses by most is dropped for that node and the node is re-triangulated from the rest; this repeats while more than 2 views are left. A node whose last 2 views still miss by more gets no 3D point. 100 to 15 px is the recommended range: lower can drop good views too. 0 = disabled (use all views). Views excluded in the Camera Views panel never contribute to triangulation regardless. Settings ▸ Triangulation Wizard draws it.',
    },
];

const _thrById = new Map();
TRACKING_THRESHOLDS.forEach(function (t) { _thrById.set(t.id, t); });

// Threshold ids surfaced in the Tracking Wizard — the CrossViewTracker's free
// parameters (detection filter + the five cross-view cost knobs). The remaining
// catalog entries drive the legacy bench-only luc3d matcher (pose/tracker.js)
// and are intentionally hidden from the UI; they still resolve to their defaults
// for the benchmark harness.
const WIZARD_THRESHOLD_IDS = new Set([
    'filterMinVisibleNodes', 'filterMinInstanceScore', 'filterMinMeanNodeScore',
    'corr2dWeight', 'corr3dWeight', 'velocityThreshold', 'distanceThreshold', 'timePenalty',
    'stale', 'matchGate', 'maxPenalty', 'matchReproj',
    'scWindowSize', 'scOksStddev', 'scConnectBreaks', 'scLoneAnimal', 'scRemoveDuplicates', 'scDuplicateIou', 'scDuplicateOks',
    'autoSwitchCheck', 'autoImageSwitchCheck', 'imageChangeThreshold', 'imageCheckHz', 'imageCheckBackgroundHz', 'imageCheckMaxViews',
    'imageCheckPrejudgeMultiCamera', 'imageCheckGpuTimePct', 'imageCheckCpuTimePct', 'imageCheckWebNN',
    'autoBrightnessSwitchCheck', 'brightnessCheckThreshold', 'brightnessCheckHz',
    'reprojErrorThreshold',
]);

/**
 * The Tracking Wizard settings shown in its own "ID Switches" section rather than
 * under Tracking Thresholds, in this order: the three after-tracking checks, then the
 * image check's options, then the coat-brightness check's. They configure the checks run AFTER tracking, not the
 * tracker's matching.
 */
export const ID_SWITCH_SETTING_IDS = [
    'autoSwitchCheck', 'autoImageSwitchCheck', 'autoBrightnessSwitchCheck', 'imageChangeThreshold', 'imageCheckHz', 'imageCheckBackgroundHz',
    'imageCheckMaxViews', 'imageCheckPrejudgeMultiCamera', 'imageCheckGpuTimePct', 'imageCheckCpuTimePct', 'imageCheckWebNN',
    'brightnessCheckThreshold', 'brightnessCheckHz',
];

// Clamp a value to a threshold's [min, max] range, or null if not a number.
function clampThreshold(def, v) {
    var n = typeof v === 'number' ? v : parseFloat(v);
    if (!isFinite(n)) return null;
    if (n < def.min) return def.min;
    if (n > def.max) return def.max;
    return n;
}

// Catalog snapshot for the Tracking Wizard: [{ id, label, default, value, min,
// max, step, desc }] with the effective value resolved (override or default).
// Only the CrossViewTracker's wizard-visible parameters are returned; legacy
// bench-only luc3d thresholds are filtered out.
export function getTrackingThresholdDefs() {
    return TRACKING_THRESHOLDS.filter(function (t) { return WIZARD_THRESHOLD_IDS.has(t.id); }).map(function (t) {
        return {
            id: t.id, label: t.label, default: t.default,
            value: getTrackingThreshold(t.id),
            min: t.min, max: t.max, step: t.step, desc: t.desc, kind: t.kind || 'number',
            tip: t.tip || '',
        };
    });
}

// Effective value for one threshold (stored override clamped to range, else the
// catalog default).
export function getTrackingThreshold(id) {
    var def = _thrById.get(id);
    if (!def) return null;
    var v = clampThreshold(def, _settings.trackingThresholds[id]);
    return v == null ? def.default : v;
}

// Effective values for every threshold, as an { id: value } map — the form the
// tracker reads once per run.
export function getTrackingThresholds() {
    var out = {};
    TRACKING_THRESHOLDS.forEach(function (t) { out[t.id] = getTrackingThreshold(t.id); });
    return out;
}

// --- Temporal Smoothing (luc3d #134) ---------------------------------------
//
// Hyperparameters for `pose/temporal-smoothing.js`, surfaced in Settings ▸
// Temporal Smoothing. Deliberately a SEPARATE catalog from TRACKING_THRESHOLDS
// rather than more entries in it: these are post-triangulation filter
// parameters, not cross-view tracker knobs, and the Tracking Wizard's
// "Tracking Thresholds" section renders every threshold the catalog exposes.
//
// Note the `smooth*` prefix rather than `filter*`. `filter` is already taken in
// this file for DETECTION filtering (`filterMinVisibleNodes`,
// `filterMinInstanceScore`), so a `filter*` smoothing parameter would read as
// one of those.
//
// Both kernels default to 0 = off, matching `reprojErrorThreshold`: shipping
// this must not change the 3D of any existing project until someone asks for it.
//
// `method` says which method a parameter belongs to ('windows' | 'adaptive');
// the panel shows only the chosen method's. `smoothingMethod` is a choice stored
// as a number (0 = median + Gaussian, 1 = adaptive; `resolveSmoothingParams`),
// one or the other. The default is Adaptive, which smooths on the first click
// with nothing to set, also for someone whose median or Gaussian window is
// stored (those stay, for when Median + Gaussian is picked). A new id, not the
// PR previews' `smoothMethod`: a choice saved there (an Apply while those
// previews kept stored windows on the windows method) is never read.
export const SMOOTH_METHOD_CHOICES = [
    { value: 1, label: 'Adaptive' },
    { value: 0, label: 'Median + Gaussian' },
];
export const SMOOTHING_PARAMS = [
    {
        id: 'smoothingMethod', label: 'Method', default: 1,
        min: 0, max: 1, step: 1, kind: 'choice', options: SMOOTH_METHOD_CHOICES,
        desc: 'One or the other runs, never both. Adaptive (3D adaptive temporal averaging, the default): each node\'s window, per frame, grows while its next 3D point lies within the gate of this one (judged by both points\' uncertainty, from their camera views) and is cut symmetric, then the points are averaged, the more certain ones counting more. Long windows on a still node, a frame or two in fast motion, and no window across a jump (an ID swap) or a gap. On 60 fps mice it never made the 3D worse and halved frame-to-frame jitter. Median + Gaussian: fixed windows you set, the same for every node and frame, a median first, then a Gaussian.',
    },
    {
        id: 'smoothAtaK', label: 'Gate (standard deviations)', default: 3, method: 'adaptive',
        min: 0.5, max: 10, step: 0.5,
        desc: 'A frame joins the window while its 3D point is within this many standard deviations of the current frame\'s, under both points\' covariance (from each point\'s views and reprojection errors). Wider lets more frames in, smoothing still nodes more, but also averages across smaller jumps: at 1 mm of noise, 3 stops at swaps over about 4 mm. Pure noise fails the gate by chance 2.9% of the time at 3, 26% at 2.',
    },
    {
        id: 'smoothAtaHmax', label: 'Longest half-window (frames)', default: 15, method: 'adaptive',
        min: 0, max: 100, step: 1,
        desc: 'A window reaches at most this many frames each way, so at most 2 x this + 1 frames are averaged (15: 31 frames, half a second at 60 fps). Only a still node gets that long. 0 = off.',
    },
    {
        id: 'smoothMedianWindow', label: 'Median window (frames)', default: 0, method: 'windows',
        min: 0, max: 101, step: 2,
        desc: 'Stage 1, over time. Replaces each node\'s x, y and z with that node\'s median over this many frames, which removes one-frame spikes without averaging. Coerced to the next odd value so the window stays centered on the frame being written. 0 = off. Note that a median filter erases any feature narrower than about half the window, so keep it short for fast motion.',
    },
    {
        id: 'smoothGaussianWindow', label: 'Gaussian window (frames)', default: 0, method: 'windows',
        min: 0, max: 101, step: 2,
        desc: 'Stage 2, over time, applied to the median\'s output. A weighted average of each node\'s x, y and z over this many frames, with sigma = (window-1)/6, so the window spans +/-3 sigma and the current frame counts most. Removes broadband jitter. 3 barely changes anything (each frame keeps about 98% of its own value); 5 is the smallest window that smooths. Coerced to the next odd value. 0 = off.',
    },
    {
        id: 'smoothMaxGap', label: 'Max gap to smooth across (frames)', default: 5, method: 'windows',
        min: 0, max: 1000, step: 1,
        desc: 'An absence longer than this splits the trajectory into separate segments, and no window ever spans the break. This is what stops a filter from drawing a straight line through an occlusion or through the frames where the animal left. Shorter absences stay inside a segment as holes, which the filter skips over. Missing points are never filled in either case.',
    },
    {
        id: 'smoothMinSegment', label: 'Minimum segment length (frames)', default: 5, method: 'windows',
        min: 1, max: 1000, step: 1,
        desc: 'A segment shorter than this is left untouched rather than smoothed from too few samples. The analogue of aniposelib\'s refusal to optimize below 20 finite 3D points.',
    },
];

const _smoothById = new Map();
SMOOTHING_PARAMS.forEach(function (p) { _smoothById.set(p.id, p); });

// Catalog snapshot for the Temporal Smoothing panel, effective values resolved.
export function getSmoothingParamDefs() {
    return SMOOTHING_PARAMS.map(function (p) {
        return {
            id: p.id, label: p.label, default: p.default,
            value: getSmoothingParam(p.id),
            min: p.min, max: p.max, step: p.step, desc: p.desc,
            kind: p.kind || 'number', options: p.options || null, method: p.method || null,
        };
    });
}

// Effective value for one smoothing parameter.
export function getSmoothingParam(id) {
    var def = _smoothById.get(id);
    if (!def) return null;
    var v = clampThreshold(def, _settings.smoothingParams[id]);
    return v == null ? def.default : v;
}

// Effective values as an { id: value } map — the form `smoothSession` reads.
export function getSmoothingParams() {
    var out = {};
    SMOOTHING_PARAMS.forEach(function (p) { out[p.id] = getSmoothingParam(p.id); });
    return out;
}

// Commit an { id: value } override map (from the Temporal Smoothing panel's
// Apply). Clamped to range; entries equal to the default are dropped.
export function setSmoothingParams(map) {
    var next = {};
    if (map && typeof map === 'object') {
        Object.keys(map).forEach(function (id) {
            var def = _smoothById.get(id);
            if (!def) return;
            var v = clampThreshold(def, map[id]);
            if (v != null && v !== def.default) next[id] = v;
        });
    }
    _settings.smoothingParams = next;
    persist();
    for (var i = 0; i < _smoothingListeners.length; i++) {
        try { _smoothingListeners[i](); } catch (e) { /* ignore */ }
    }
}

// Called after every `setSmoothingParams` (the Smooth menu's Method follows
// Settings ▸ Temporal Smoothing's Apply).
const _smoothingListeners = [];
export function onSmoothingParamsChange(fn) {
    if (typeof fn === 'function') _smoothingListeners.push(fn);
}

// Commit an { id: value } override map (from the Tracking Wizard's Apply button).
// Values are clamped to each threshold's range; entries equal to the default are
// dropped so the stored set stays minimal.
export function setTrackingThresholds(map) {
    var next = {};
    if (map && typeof map === 'object') {
        Object.keys(map).forEach(function (id) {
            var def = _thrById.get(id);
            if (!def) return;
            var v = clampThreshold(def, map[id]);
            if (v != null && v !== def.default) next[id] = v;
        });
    }
    _settings.trackingThresholds = next;
    persist();
    for (var i = 0; i < _thresholdListeners.length; i++) {
        try { _thresholdListeners[i](); } catch (e) { /* ignore */ }
    }
}

// Told after every commit of the thresholds, so a control outside Settings can
// show them (the Triangulate menu's Reprojection error field). A listener that
// throws must not stop the others.
var _thresholdListeners = [];

export function onTrackingThresholdsChange(fn) {
    if (typeof fn === 'function') _thresholdListeners.push(fn);
}

// Commit SOME thresholds (Track All's first-use dialog: the image check's
// settings), keeping every other stored override.
export function updateTrackingThresholds(map) {
    setTrackingThresholds(Object.assign({}, _settings.trackingThresholds, map || {}));
}

// --- Keyboard catalog ------------------------------------------------------

// Effective binding string for an action (user override if present, else the
// catalog default).
export function getBinding(id) {
    if (Object.prototype.hasOwnProperty.call(_settings.keybindings, id)) {
        return _settings.keybindings[id];
    }
    const a = _byId.get(id);
    return a ? a.binding : null;
}

// Snapshot of the full catalog for the Settings modal, in catalog order, with
// the effective binding resolved: [{ id, label, category, binding, defaultBinding,
// editable, dispatched }].
export function getActions() {
    return ACTION_CATALOG.map(function (a) {
        return {
            id: a.id,
            label: a.label,
            category: a.category,
            binding: getBinding(a.id),
            defaultBinding: a.binding,
            editable: !!a.editable,
            dispatched: !!a.dispatched,
        };
    });
}

// Attach the runtime handler for a dispatched action (called by the owning UI
// module once at setup).
export function setHandler(id, fn) {
    _handlers.set(id, fn);
}

// Parse an accelerator string into a structured matcher, or null if it is a
// free-form display string (which is never matched live).
function parseBinding(str) {
    if (!str || typeof str !== 'string') return null;
    const parts = str.split('+').map(function (s) { return s.trim(); }).filter(Boolean);
    if (!parts.length) return null;
    const b = { mod: false, ctrl: false, meta: false, shift: false, alt: false, key: null };
    for (let i = 0; i < parts.length; i++) {
        const low = parts[i].toLowerCase();
        if (low === 'mod') b.mod = true;
        else if (low === 'ctrl' || low === 'control') b.ctrl = true;
        else if (low === 'cmd' || low === 'meta' || low === 'command') b.meta = true;
        else if (low === 'shift') b.shift = true;
        else if (low === 'alt' || low === 'option' || low === 'opt') b.alt = true;
        else b.key = parts[i];
    }
    return b.key ? b : null;
}

// Parse a binding string into a SEQUENCE of chord matchers (chords separated by
// whitespace; e.g. "g t" is press-g-then-t, "Mod+Shift+I" is one chord). Returns
// null if any chord is malformed.
function parseSequence(str) {
    if (!str || typeof str !== 'string') return null;
    const chords = str.trim().split(/\s+/).filter(Boolean);
    if (!chords.length) return null;
    const out = [];
    for (let i = 0; i < chords.length; i++) {
        const b = parseBinding(chords[i]);
        if (!b) return null;
        out.push(b);
    }
    return out;
}

// True if a single chord matcher `b` matches a keyboard-event-like `e`
// (`{ key, ctrlKey, metaKey, shiftKey, altKey }`).
function matchChord(b, e) {
    if (!b || !e) return false;
    // Ctrl / Cmd.
    if (b.mod) {
        if (!(e.ctrlKey || e.metaKey)) return false;
    } else {
        if (b.ctrl !== !!e.ctrlKey) return false;
        if (b.meta !== !!e.metaKey) return false;
    }
    // Alt / Option.
    if (b.alt !== !!e.altKey) return false;

    const isAlpha = /^[a-z]$/i.test(b.key);
    // Shift. For a bare letter, shift must NOT be held (Shift+u is a different
    // binding). For a symbol key whose character already implies shift, the shift
    // flag is ignored unless explicitly required.
    if (b.shift) {
        if (!e.shiftKey) return false;
    } else if (isAlpha) {
        if (e.shiftKey) return false;
    }

    const ek = e.key || '';
    return isAlpha ? ek.toLowerCase() === b.key.toLowerCase() : ek === b.key;
}

// True if KeyboardEvent `e` triggers the action `id` under its effective binding.
// Only meaningful for dispatched actions whose binding is a single chord (the
// form used by external owners like timeline-controller).
export function matchesBinding(id, e) {
    const a = _byId.get(id);
    if (!a || !a.dispatched || !e) return false;
    const seq = parseSequence(getBinding(id));
    if (!seq || seq.length !== 1) return false;
    return matchChord(seq[0], e);
}

// Names of keys that are modifiers on their own — ignored as sequence steps so a
// chord like "Shift+T" isn't recorded as two presses.
function isModifierKey(k) {
    return k === 'Shift' || k === 'Control' || k === 'Meta' ||
        k === 'Alt' || k === 'AltGraph' || k === 'CapsLock';
}

// Rolling buffer of recent non-modifier keystrokes, for multi-key sequence
// matching. Reset when too much time elapses between keys.
let _seqBuf = [];
const _SEQ_GAP_MS = 1200;

function _now() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}

// Resolve a KeyboardEvent to a dispatched action and run its handler, supporting
// multi-key sequence bindings. Skips when typing in an input. Returns true if an
// action handled the event (single-chord bindings fire immediately).
export function dispatchEvent(e) {
    if (!e) return false;
    if (shouldIgnoreShortcut(e)) return false;
    if (isModifierKey(e.key)) return false; // wait for the real key in a chord

    const now = _now();
    if (_seqBuf.length && (now - _seqBuf[_seqBuf.length - 1].t) > _SEQ_GAP_MS) _seqBuf = [];
    _seqBuf.push({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey, t: now });
    if (_seqBuf.length > 8) _seqBuf = _seqBuf.slice(-8);

    // Pick the longest sequence whose chords match the tail of the buffer; ties
    // resolve to catalog order (first wins), matching the old single-chord rule.
    let best = null, bestLen = 0;
    for (let i = 0; i < ACTION_CATALOG.length; i++) {
        const a = ACTION_CATALOG[i];
        if (!a.dispatched || !_handlers.has(a.id)) continue;
        const seq = parseSequence(getBinding(a.id));
        if (!seq || seq.length > _seqBuf.length) continue;
        let ok = true;
        const off = _seqBuf.length - seq.length;
        for (let j = 0; j < seq.length; j++) {
            if (!matchChord(seq[j], _seqBuf[off + j])) { ok = false; break; }
        }
        if (ok && seq.length > bestLen) { best = a; bestLen = seq.length; }
    }
    if (best) {
        _seqBuf = [];
        _handlers.get(best.id)();
        return true;
    }
    return false;
}

// Commit an id->binding override map (from the Settings modal's Apply button).
// Only editable actions are accepted; bindings equal to the catalog default are
// dropped so the stored set stays minimal.
export function applyBindings(map) {
    const next = {};
    Object.keys(map).forEach(function (id) {
        const a = _byId.get(id);
        const v = map[id];
        // Only keep editable actions whose binding is a valid, non-default,
        // parseable chord/sequence string.
        if (a && a.editable && v && v !== a.binding && parseSequence(v)) next[id] = v;
    });
    _settings.keybindings = next;
    persist();
}

export function resetBindings() {
    _settings.keybindings = {};
    persist();
}

// True when running on a macOS / iOS device, so the Ctrl-or-Cmd `Mod` token is
// shown as "Cmd" rather than "Ctrl". Falls back to "Ctrl" off-browser (Node).
function isAppleDevice() {
    if (typeof navigator === 'undefined') return false;
    var plat = navigator.platform ||
        (navigator.userAgentData && navigator.userAgentData.platform) ||
        navigator.userAgent || '';
    return /Mac|iPhone|iPad|iPod/i.test(plat);
}

// Prettify a binding string for display: render the platform-appropriate
// modifier for the `Mod` token (Cmd on Apple devices, Ctrl elsewhere), uppercase
// a bare single letter, and join multi-key sequences with a space. Free-form
// reference strings (e.g. "← / →", "Alt+1 – 9") pass through unchanged because the
// per-token formatting is idempotent on them.
export function formatBinding(str) {
    if (!str) return '';
    var mod = isAppleDevice() ? 'Cmd' : 'Ctrl';
    return String(str).trim().split(/\s+/).map(function (chord) {
        var c = chord.replace(/\bmod\b/gi, mod);
        if (/^[a-z]$/.test(c)) return c.toUpperCase();
        // Uppercase the trailing single-letter key of a simple accelerator.
        return c.replace(/\+([a-z])$/, function (_m, ch) { return '+' + ch.toUpperCase(); });
    }).join(' ');
}
