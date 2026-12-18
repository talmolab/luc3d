/**
 * Overlay rendering for multi-view pose proofreading
 * Combines skeleton rendering (from slp-viewer) with reprojection visualization (from calibration-studio)
 *
 * Draws pose overlays on transparent canvas elements that sit on top of video canvases.
 */

import { labelCornerOffsets } from './node-label-hits.js?v=f531c286fc74';

// SLEAP default "alphabet" palette — 26 visually distinct colors (Green-Armytage)
// Red entries removed: red is reserved exclusively for ReprojectedInstances.
// Track mode's palette — see UNIDENTIFIED_TRACK_COLORS for Identity mode.
export const TRACK_COLORS = [
    '#ff6b6b',  // red
    '#4ecdc4',  // teal
    '#ffe66d',  // yellow
    '#a78bfa',  // purple
    '#2bce48',  // green
    '#ff9f43',  // orange
    '#5ef1f2',  // cyan
    '#ff6eb4',  // hot pink
    '#69db7c',  // lime
    '#ffa405',  // amber
    '#74b9ff',  // sky blue
    '#f0a3ff',  // lavender
    '#ffd93d',  // gold
    '#6bcb77',  // emerald
    '#ff8a5c',  // salmon
    '#a8e6cf',  // mint
    '#dda0dd',  // plum
    '#87ceeb',  // light blue
    '#ffb347',  // tangerine
    '#98fb98',  // pale green
];

// When coloring by Identity, a track color is NEVER an identity color. A track
// is not an animal; an identity is. In that mode the two share the canvas — a
// track with no identity on the frame falls back to its track color — and the
// identity palette (`IDENTITY_COLORS`, pose/pose-data.js) is full-saturation
// neon spanning the whole hue wheel, so the vivid palette above always lands
// on some identity's hue (track_4's green read as id_0). Identity mode draws
// tracks in MUTED EARTH TONES instead, separated from the neon by saturation
// and lightness rather than hue. Every entry is >= ΔE2000 20 from every
// identity color and >= 15 from the reprojection red, the ungrouped peach and
// the no-ID gray; `tests/test-track-identity-palette.mjs` enforces it. None is
// darker than L* 52: a name label's pill is translucent black, and over a
// white mouse a darker muted color all but vanishes into it. Ordered
// farthest-first, so the first few tracks are the most distinct.
export const UNIDENTIFIED_TRACK_COLORS = [
    '#a6766b',  // terracotta
    '#539c9b',  // teal
    '#908e51',  // olive
    '#8f86b0',  // dusty violet
    '#84aa87',  // sage
    '#b890a1',  // mauve
    '#b6ab87',  // khaki
    '#95765d',  // brown
    '#608a7b',  // pine
    '#76875f',  // moss
    '#ac926c',  // ochre
];

// Fixed color for all ReprojectedInstances
export const REPROJECTION_COLOR = '#e53e3e';

// Fixed color for ungrouped UserInstances
export const UNGROUPED_USER_COLOR = '#F8B195';

// Space gray for instances the tracker explicitly marked as having no identity
// (the -1 sentinel). Only applied when coloring by identity — see
// Session.isExplicitNoIdentity.
export const NULL_ID_COLOR = '#a7adba';

/**
 * A track's color: from TRACK_COLORS when coloring by Track, from
 * UNIDENTIFIED_TRACK_COLORS when coloring by Identity (`colorByIdentity`
 * truthy), so a track never wears an identity's color. Same index, same slot
 * position in either palette.
 */
export function getTrackColor(trackIdx, colorByIdentity) {
    // Color is keyed on the RAW trackIdx, so the same index in different cameras
    // draws the same color. For per-camera prediction `.slp` files (lazy sessions)
    // track ids are independent across cameras, so same-color ≠ same animal — this
    // is cosmetic only (cross-camera correspondence is carried by identity, not
    // trackIdx). See `scratch/cross-camera-trackidx.md`.
    //
    // Guard against null / negative / non-finite indices: JS `-1 % n === -1`,
    // and TRACK_COLORS[-1] is undefined, which would crash the color helpers
    // (hexToRgb). Normalize into a valid, in-range slot.
    var palette = colorByIdentity ? UNIDENTIFIED_TRACK_COLORS : TRACK_COLORS;
    var n = palette.length;
    var i = Number.isFinite(trackIdx) ? ((trackIdx % n) + n) % n : 0;
    return palette[i];
}

/**
 * Adjust the brightness (V in HSV) of a hex color.
 * @param {string} hex - e.g. '#ff8800'
 * @param {number} factor - 0..1, where 1 = original brightness
 * @returns {string} adjusted hex color
 */
export function adjustColorBrightness(hex, factor) {
    var r = parseInt(hex.slice(1, 3), 16);
    var g = parseInt(hex.slice(3, 5), 16);
    var b = parseInt(hex.slice(5, 7), 16);
    r = Math.round(Math.min(255, r * factor));
    g = Math.round(Math.min(255, g * factor));
    b = Math.round(Math.min(255, b * factor));
    return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
}

export function getGroupColor(group, session, useIdentity, frameIdx, cameraName) {
    // --- Identity-color path (only when coloring by identity) ------------
    // The per-frame identity keyed by the group's LIVE `trackIdx` on this view
    // is the source of truth — the SAME rationale the track-color path below
    // relies on. `group.identityId` is only refreshed on the frame where an
    // identity is (re)assigned, so it goes STALE on every other frame once a
    // swap fix is propagated forward; consulting it first painted the pre-fix
    // identity on those frames (issue #155: "setting ID does not propagate").
    // So resolve per-frame FIRST, and use `group.identityId` only as a fallback
    // for a group with no per-frame entry yet (e.g. freshly grouped / empty).
    if (useIdentity && session) {
        // A per-camera `trackIdx` is only a valid key into `frameIdentityMap`
        // when paired with the SAME camera it came from — resolve identity by
        // trying each of the group's OWN (camera, trackIdx) pairs in turn,
        // each queried paired with its own camera. NEVER fall back to
        // `session.getIdentityForTrack`'s cameraName-less "search any camera
        // in the whole frame for this trackIdx NUMBER" mode: that matches
        // purely on the number, and per-camera trackIdx numbering is
        // independent (see getTrackColor's comment above), so it can hit a
        // completely unrelated group/animal that happens to share the same
        // local trackIdx (issue #168: duplicate-colored reprojection AND
        // duplicate-colored 3D instances — the 3D-viewport color callback,
        // `pose/initialization.js`/`ui/export-modals.js`, never passes a
        // `cameraName` at all, so it always hit this wildcard mode).
        //
        // When a specific `cameraName` was requested AND the group has a
        // real instance there, that view's own data is AUTHORITATIVE — it is
        // the only candidate. It must never fall through to a sibling
        // camera's identity just because its own per-frame entry is absent
        // or an explicit no-identity marker rather than a positive identity
        // (a sibling's identity is not "this view"'s answer). Only when
        // there's no specific view to be authoritative for — no `cameraName`
        // given at all (the 3D-viewport color callback), or the group has no
        // real instance in the requested `cameraName` (a reprojection into a
        // false-negative view) — do we search every OTHER member camera the
        // group has a real instance in, in `group.instances`' iteration
        // order, since the tracker assigns the SAME identity to every real
        // member camera of a group each frame (`commitTrackedFrame`).
        var candidates = [];
        if (cameraName && group.instances.has(cameraName)) {
            var pInst = group.instances.get(cameraName);
            if (pInst && pInst.trackIdx != null) candidates.push([cameraName, pInst.trackIdx]);
        } else {
            for (var [pCam, pI] of group.instances) {
                if (pI && pI.trackIdx != null) candidates.push([pCam, pI.trackIdx]);
            }
        }
        // (1) Positive per-frame identity for the live track wins — try each
        //     candidate camera/trackIdx pair (in preference order) in turn.
        if (session.getIdentityForTrack) {
            for (var ci = 0; ci < candidates.length; ci++) {
                var tIdentity = session.getIdentityForTrack(candidates[ci][1], candidates[ci][0], frameIdx);
                if (tIdentity && tIdentity.color) return tIdentity.color;
            }
        }
        // (2) Fallback: an explicitly-assigned group identity — used only when
        //     the per-frame lookup didn't resolve (no entry yet / empty group).
        if (group.identityId != null && group.identityId >= 0 && session.getIdentity) {
            var gIdentity = session.getIdentity(group.identityId);
            if (gIdentity && gIdentity.color) return gIdentity.color;
        }
        // (3) Explicit "no identity" (negative per-frame sentinel) → space gray.
        //     Checked AFTER group.identityId so it never overrides a valid
        //     assigned group identity (preserves the prior precedence exactly).
        if (session.isExplicitNoIdentity) {
            for (var ci2 = 0; ci2 < candidates.length; ci2++) {
                if (session.isExplicitNoIdentity(candidates[ci2][0], candidates[ci2][1], frameIdx)) {
                    return NULL_ID_COLOR;
                }
            }
        }
    }

    // --- Track-color path ------------------------------------------------
    // Source of truth is the per-instance `trackIdx` on the current view.
    // `group.identityId` is only updated at the frame where the dropdown
    // fires, so consulting it here would show stale colors for any group
    // whose past-frame instances still carry the old trackIdx.
    var effectiveTrackIdx = null;
    var effectiveTrackCam = null;
    if (cameraName && group.instances.has(cameraName)) {
        var camInst = group.instances.get(cameraName);
        if (camInst && camInst.trackIdx != null) { effectiveTrackIdx = camInst.trackIdx; effectiveTrackCam = cameraName; }
    }
    if (effectiveTrackIdx == null) {
        for (var [otherCam, inst] of group.instances) {
            if (inst && inst.trackIdx != null) { effectiveTrackIdx = inst.trackIdx; effectiveTrackCam = otherCam; break; }
        }
    }
    // Same-frame raw-trackIdx collision: `commitTrackedFrame`'s
    // `writtenThisFrame` guard marks a (frame,cam,trackIdx) key -1/ambiguous
    // in frameIdentityMap ONLY when the raw per-camera tracker briefly
    // assigned that exact trackIdx to two DIFFERENT groups this one frame
    // (most common on frame 0, before it has history to differentiate them —
    // -1 is written nowhere else, so this check is unambiguous). Coloring
    // purely by that (collided) trackIdx would paint both groups identically
    // on this one frame — fall back to this group's own `identityId`
    // (unambiguous, never shared between two colliding groups) just for this
    // frame, exactly like the "no trackIdx at all" fallback below.
    if (effectiveTrackIdx != null && effectiveTrackCam && session &&
        session.isExplicitNoIdentity && session.isExplicitNoIdentity(effectiveTrackCam, effectiveTrackIdx, frameIdx)) {
        effectiveTrackIdx = null;
    }
    if (effectiveTrackIdx == null) {
        effectiveTrackIdx = group.identityId != null && group.identityId >= 0 ? group.identityId : 0;
    }
    // The "No ID" track is the null track → same gray as the ID panel.
    if (session && session.isNoIdTrack && session.isNoIdTrack(effectiveTrackIdx)) return NULL_ID_COLOR;
    return getTrackColor(effectiveTrackIdx, useIdentity);
}

/**
 * Get color for an instance using the track→identity map.
 * Used for unlinked/ungrouped predictions. Trackless instances
 * (trackIdx == null, e.g., reprojections imported as UserInstance with
 * track=null from SLEAP 2D exports) render with UNGROUPED_USER_COLOR so
 * they're visually distinct from track-0 instances.
 */
export function getInstanceColor(instance, session, cameraName, useIdentity, frameIdx) {
    if (useIdentity && session && instance.trackIdx != null) {
        // Explicit "no identity" (-1) → space gray, not a track color.
        if (session.isExplicitNoIdentity &&
            session.isExplicitNoIdentity(cameraName, instance.trackIdx, frameIdx)) {
            return NULL_ID_COLOR;
        }
        var identity = session.getIdentityForTrack(instance.trackIdx, cameraName, frameIdx);
        if (identity && identity.color) return identity.color;
    }
    // A TRACKLESS unlinked instance can still carry an identity — retained on
    // the instance by unlinkGroup (luc3d #201; the map cannot key a null
    // track). Same animal, same color as when it was grouped.
    if (useIdentity && session && instance.trackIdx == null &&
        instance.identityId != null && instance.identityId >= 0 && session.getIdentity) {
        var retained = session.getIdentity(instance.identityId);
        if (retained && retained.color) return retained.color;
    }
    if (instance.trackIdx == null) return UNGROUPED_USER_COLOR;
    // The "No ID" track is the null track → same gray as the ID panel.
    if (session && session.isNoIdTrack && session.isNoIdTrack(instance.trackIdx)) return NULL_ID_COLOR;
    return getTrackColor(instance.trackIdx, useIdentity);
}

/**
 * Which occurrence of its raw `trackIdx` each UNLINKED instance is among those
 * drawn together — the same type (`typeFilter`; null = all), with a track and
 * at least one node. 0 = the first. See the same-trackIdx note in
 * `drawUnlinkedInstances`, the one place this decides a color; exported so the
 * node tooltip (`ui/interaction.js`) names the color actually drawn.
 *
 * @param {UnlinkedInstance[]} unlinkedInstances - in draw order
 * @param {string|null} typeFilter
 * @returns {Map<Instance, number>}
 */
export function unlinkedDupIndices(unlinkedInstances, typeFilter) {
    var dupIndexByInstance = new Map();
    var seenCount = new Map();  // trackIdx -> count so far
    for (let u = 0; u < unlinkedInstances.length; u++) {
        const inst = unlinkedInstances[u].instance;
        if (!inst || inst.numNodes === 0) continue;
        const type = inst.type || 'user';
        if (typeFilter && type !== typeFilter) continue;
        if (inst.trackIdx == null) continue;
        const count = seenCount.get(inst.trackIdx) || 0;
        dupIndexByInstance.set(inst, count);
        seenCount.set(inst.trackIdx, count + 1);
    }
    return dupIndexByInstance;
}

/**
 * The color an UNLINKED instance is drawn FROM — its track (or identity)
 * color, darkened for the 2nd+ instance sharing a `trackIdx` in the same draw
 * (`unlinkedDupIndices`) — before a prediction's desaturation or a selection
 * override. `drawUnlinkedInstances` and the node tooltip both take it from
 * here, so the two cannot disagree about which skeleton a color means.
 *
 * @param {Instance} instance
 * @param {number} dupIdx - from `unlinkedDupIndices` (0 = first)
 * @returns {string} hex color
 */
export function unlinkedBaseColor(instance, dupIdx, session, cameraName, useIdentity, frameIdx) {
    var color = getInstanceColor(instance, session, cameraName, useIdentity, frameIdx) ||
        (instance.type === 'predicted' ? '#888888' : UNGROUPED_USER_COLOR);
    if (dupIdx > 0) {
        // adjustColorBrightness clamps each RGB channel at 255, so a
        // factor > 1 has little/no visible effect on already-saturated
        // palette colors — darken monotonically instead, floored so
        // several duplicates never converge to pure black.
        color = adjustColorBrightness(color, Math.max(0.35, 1 - 0.22 * dupIdx));
    }
    return color;
}

export function getLineDashPattern(style) {
    if (style === 'dotted') return [2, 3];
    if (style === 'dashed') return [6, 4];
    return []; // solid (and wedge, which is filled and outlined solid)
}

// ============================================
// Wedge edges
// ============================================

// SLEAP's View > Edge Style > Wedge (`QtEdge.setLine`): a triangle with its base
// on the edge's source node and its tip on the destination, so an edge shows its
// direction. Half the node radius wide on each side, filled at half opacity and
// outlined in the full colour at the edge weight.
const WEDGE_FILL_ALPHA = 0.5;

/** Half-width of a wedge at its source node, for a node radius. Hit tests use it too. */
export function wedgeHalfWidth(nodeSize) {
    return nodeSize / 2;
}

/**
 * Add one edge to the current path: a line, or a wedge when `wedgeHalf` > 0.
 * Every wedge winds the same way, so a path of them fills as one shape and
 * overlapping wedges do not darken or cancel, just as one stroked path of lines.
 */
function traceEdge(ctx, src, dst, wedgeHalf) {
    if (!wedgeHalf) {
        ctx.moveTo(src.x, src.y);
        ctx.lineTo(dst.x, dst.y);
        return;
    }
    const dx = dst.x - src.x, dy = dst.y - src.y;
    const len = Math.sqrt(dx * dx + dy * dy);
    if (!(len > 0)) return;     // no direction to point in (also catches NaN)
    const nx = -dy / len * wedgeHalf, ny = dx / len * wedgeHalf;
    ctx.moveTo(src.x + nx, src.y + ny);
    ctx.lineTo(dst.x, dst.y);
    ctx.lineTo(src.x - nx, src.y - ny);
    ctx.closePath();
}

/** Paint a path built by `traceEdge` in the current `strokeStyle` and `globalAlpha`. */
function paintEdges(ctx, wedgeHalf) {
    if (wedgeHalf) {
        const alpha = ctx.globalAlpha;
        ctx.lineJoin = 'round';     // a miter join would spike past the tip
        ctx.fillStyle = ctx.strokeStyle;
        ctx.globalAlpha = alpha * WEDGE_FILL_ALPHA;
        ctx.fill();
        ctx.globalAlpha = alpha;
    }
    ctx.stroke();
}

// ============================================
// Symmetry edges
// ============================================

// Thin grey lines between a skeleton's left/right node pairs (Ear_L to Ear_R).
// Drawn behind the skeleton and always solid, so they read as background.
const SYMMETRY_EDGE_COLOR = '#888888';

// One name's side and what is left of it once the side is taken out, or null:
// `left`/`right` anywhere (Shoulder_left, leftEar), L/R as its own token, digits
// allowed (Ear_L, r_paw, Paw.L1), or L/R against a capital boundary (EarL, LEar;
// not LED, whose "L" starts an acronym).
function nodeSide(name) {
    let m = /left|right/i.exec(name);
    if (m) return { side: m[0].charAt(0).toLowerCase(), rest: name.slice(0, m.index) + '\0' + name.slice(m.index + m[0].length) };
    m = /(?:^|[^a-zA-Z0-9])([LlRr])(?=\d*(?:$|[^a-zA-Z0-9]))/.exec(name)
        || /[a-z0-9]([LR])(?=\d*$)/.exec(name)
        || /^([LR])(?=[A-Z][a-z])/.exec(name);
    if (!m) return null;
    const at = m.index + m[0].length - 1;
    return { side: m[1].toLowerCase(), rest: name.slice(0, at) + '\0' + name.slice(at + 1) };
}

/**
 * Left/right node pairs, found from the node names alone, as index pairs.
 * Case-insensitive. A name with no single opposite (two `ear_l`s) pairs with
 * nothing, because the line would be a guess.
 *
 * @param {string[]} names
 * @returns {number[][]} [leftIdx, rightIdx] pairs, in order of the left node
 */
export function symmetricNodePairs(names) {
    const sides = new Map();    // rest of the name -> { l: [indices], r: [indices] }
    names.forEach(function (name, i) {
        const found = nodeSide(String(name));
        if (!found) return;
        const key = found.rest.toLowerCase();
        if (!sides.has(key)) sides.set(key, { l: [], r: [] });
        sides.get(key)[found.side].push(i);
    });
    const pairs = [];
    sides.forEach(function (s) {
        if (s.l.length === 1 && s.r.length === 1) pairs.push([s.l[0], s.r[0]]);
    });
    return pairs.sort(function (a, b) { return a[0] - b[0]; });
}

// The pairs that are not already skeleton edges. Asked for once per drawn view
// per frame, so the last answer is kept; the key follows skeleton edits, which
// change `nodes` and `edges` in place.
let _symmetryKey = null, _symmetryEdges = null;
export function symmetryEdgesFor(skeleton) {
    const names = (skeleton.nodes || []).map(function (node) {
        return typeof node === 'string' ? node : (node && node.name) || '';
    });
    const edges = skeleton.edges || [];
    const key = names.join('\0') + '\u0001' + edges.join(';');
    if (key !== _symmetryKey) {
        _symmetryKey = key;
        _symmetryEdges = symmetricNodePairs(names).filter(function (p) {
            return !edges.some(function (e) {
                return (e[0] === p[0] && e[1] === p[1]) || (e[0] === p[1] && e[1] === p[0]);
            });
        });
    }
    return _symmetryEdges;
}

// Behind the skeleton's own edges, so call it first. Takes its pairs and width
// from `options` (`drawFrameOverlays` fills them in only while the option is on)
// and leaves out a nulled node's lines, like the node itself.
function drawSymmetryEdges(ctx, canvasPoints, nulledNodes, options) {
    const pairs = options.symmetryEdges;
    if (!pairs || pairs.length === 0) return;
    ctx.save();
    ctx.setLineDash([]);
    ctx.strokeStyle = SYMMETRY_EDGE_COLOR;
    ctx.lineWidth = options.symmetryLineWidth;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (let i = 0; i < pairs.length; i++) {
        const a = canvasPoints[pairs[i][0]], b = canvasPoints[pairs[i][1]];
        if (!a || !b) continue;
        if (nulledNodes && (nulledNodes.has(pairs[i][0]) || nulledNodes.has(pairs[i][1]))) continue;
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
    ctx.restore();
}

// ============================================
// Coordinate transforms
// ============================================

/**
 * Convert video pixel coordinates to canvas coordinates.
 * Handles aspect-ratio-preserving fit (letterboxing / pillarboxing).
 *
 * @param {number} x - X in video pixels
 * @param {number} y - Y in video pixels
 * @param {number} videoWidth - Original video width
 * @param {number} videoHeight - Original video height
 * @param {number} canvasWidth - Overlay canvas width
 * @param {number} canvasHeight - Overlay canvas height
 * @returns {{ x: number, y: number, scale: number }}
 */
export function videoToCanvas(x, y, videoWidth, videoHeight, canvasWidth, canvasHeight) {
    const scaleX = canvasWidth / videoWidth;
    const scaleY = canvasHeight / videoHeight;
    const scale = Math.min(scaleX, scaleY);
    const offsetX = (canvasWidth - videoWidth * scale) / 2;
    const offsetY = (canvasHeight - videoHeight * scale) / 2;

    return {
        x: x * scale + offsetX,
        y: y * scale + offsetY,
        scale: scale,
    };
}

/**
 * Convenience: compute only the scale + offset once for a given
 * video/canvas size pair.  Returns a transform function that maps
 * (vx, vy) -> { x, y }.
 */
export function makeVideoToCanvasTransform(videoWidth, videoHeight, canvasWidth, canvasHeight) {
    const scaleX = canvasWidth / videoWidth;
    const scaleY = canvasHeight / videoHeight;
    const scale = Math.min(scaleX, scaleY);
    const offsetX = (canvasWidth - videoWidth * scale) / 2;
    const offsetY = (canvasHeight - videoHeight * scale) / 2;

    function transform(vx, vy) {
        return {
            x: vx * scale + offsetX,
            y: vy * scale + offsetY,
        };
    }
    transform.scale = scale;
    return transform;
}

/**
 * Backing-canvas pixels per CSS pixel, for sizing text that must come out the
 * same number of SCREEN pixels no matter how the canvas is displayed.
 *
 * Labels are the one thing drawn in screen-relative units: node/edge sizes are
 * video-relative (they scale with the video, which is what an annotator wants),
 * but a name is chrome and has to stay readable at a fixed point size.
 *
 * Callers that know the view's real display geometry should pass
 * `options.labelDisplayScale`. The fallback below is only correct for an
 * UNROTATED canvas: `getBoundingClientRect()` returns the AXIS-ALIGNED BOUNDING
 * BOX of the element after CSS transforms, and `applyZoom` rotates the whole
 * `.canvas-wrapper`, so a rotated view reports a width that is not its own —
 * wider off-axis (labels came out too small, worst at 45 degrees) and, at
 * 90/270 on a landscape video, the video's HEIGHT instead (labels came out too
 * big). Measured on a 640x480 view asking for 12 CSS px: 19 px at 45 degrees
 * and 32 px at 90, against a correct 24. Zoom alone is fine — a uniform scale
 * leaves the rect exact — which is why this went unnoticed until rotation.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} cw - backing-store width being drawn into
 * @param {object} options - draw options; `labelDisplayScale` wins when finite
 * @returns {number}
 */
export function resolveLabelDisplayScale(ctx, cw, options) {
    const given = options ? options.labelDisplayScale : null;
    if (given != null && isFinite(given) && given > 0) return given;
    let rectW = 0;
    const canvas = ctx && ctx.canvas;
    if (canvas && typeof canvas.getBoundingClientRect === 'function') {
        rectW = canvas.getBoundingClientRect().width || 0;
    }
    return cw / (rectW || cw);
}

/**
 * Radians to rotate the canvas by so that text drawn in it comes out
 * HORIZONTAL on screen (issue #162).
 *
 * The live app rotates a view by putting a CSS transform on the whole
 * `.canvas-wrapper` (`applyZoom`, loading/video.js) — the overlay canvas's own
 * transform is untouched, so every glyph drawn into it is rotated with the
 * video and, past about 45 degrees, stops being readable (at 180 it is upside
 * down). Undoing that per label is the only option: the video itself must stay
 * rotated, and so must the skeleton, which is pinned to the animal.
 *
 * Negative of `options.labelRotation` because we are cancelling the view's
 * rotation, not repeating it. Canvas y points DOWN, so a positive angle is
 * clockwise in both frames and no sign juggling is needed beyond this.
 *
 * @param {object} options - draw options; `labelRotation` is in DEGREES
 * @returns {number} radians, 0 when the view is unrotated
 */
export function uprightLabelRadians(options) {
    const deg = options ? options.labelRotation : 0;
    if (!deg || !isFinite(deg)) return 0;
    return -deg * Math.PI / 180;
}

/**
 * Push a canvas frame centred on (ax, ay) whose axes are SCREEN-aligned, so
 * text drawn at small offsets from the origin reads horizontally however the
 * view is rotated.
 *
 * ALWAYS pushes state — every call must be paired with a `ctx.restore()` — but
 * touches the TRANSFORM only when there is a rotation to cancel, so an
 * unrotated view (every export path, and the common case in the app) draws
 * through exactly the coordinates and canvas state it did before issue #162.
 * That is why call sites pair this with `uprightOriginX/Y`: the origin to
 * measure offsets from is the anchor when nothing was translated, and (0, 0)
 * once it was.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} rad - from `uprightLabelRadians`
 * @param {number} ax - anchor x, in canvas pixels
 * @param {number} ay - anchor y, in canvas pixels
 */
function beginUprightFrame(ctx, rad, ax, ay) {
    ctx.save();
    if (rad) {
        ctx.translate(ax, ay);
        ctx.rotate(rad);
    }
}

/** The x a `beginUprightFrame(ctx, rad, ax, ay)` call's offsets hang off. */
function uprightOriginX(rad, ax) { return rad ? 0 : ax; }

/** The y a `beginUprightFrame(ctx, rad, ax, ay)` call's offsets hang off. */
function uprightOriginY(rad, ay) { return rad ? 0 : ay; }

// ============================================
// Color helpers
// ============================================

/**
 * Return a CSS color string for a reprojection error magnitude.
 *   < 2 px  -> green
 *   2-5 px  -> yellow
 *   > 5 px  -> red
 */
export function errorColor(errorPx) {
    if (errorPx < 2) return '#4ade80';  // green
    if (errorPx <= 5) return '#fbbf24'; // yellow
    return '#ef4444';                    // red
}

/**
 * Parse a hex color into { r, g, b } integers.
 */
export function hexToRgb(hex) {
    const h = hex.replace('#', '');
    return {
        r: parseInt(h.substring(0, 2), 16),
        g: parseInt(h.substring(2, 4), 16),
        b: parseInt(h.substring(4, 6), 16),
    };
}

/** Lighten a hex color by a factor (0-1). factor=0.4 means 40% closer to white. */
export function brightenColor(hex, factor) {
    const rgb = hexToRgb(hex);
    const r = Math.min(255, Math.round(rgb.r + (255 - rgb.r) * factor));
    const g = Math.min(255, Math.round(rgb.g + (255 - rgb.g) * factor));
    const b = Math.min(255, Math.round(rgb.b + (255 - rgb.b) * factor));
    return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
}

/** Desaturate a hex color by blending toward mid-gray. amount=0.5 means 50% gray. */
export function desaturateColor(hex, amount) {
    const rgb = hexToRgb(hex);
    const gray = 128;
    const r = Math.round(rgb.r + (gray - rgb.r) * amount);
    const g = Math.round(rgb.g + (gray - rgb.g) * amount);
    const b = Math.round(rgb.b + (gray - rgb.b) * amount);
    return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
}

/**
 * Compute a complementary (opposite hue) color for visual contrast.
 * Shifts hue by 180 degrees in HSL space.
 * @param {string} hex - Hex color string
 * @returns {string} Complementary hex color
 */
export function complementaryColor(hex) {
    var rgb = hexToRgb(hex);
    var r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b);
    var h, s, l = (max + min) / 2;
    if (max === min) {
        h = 0; s = 0;
    } else {
        var d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
        else if (max === g) h = ((b - r) / d + 2) / 6;
        else h = ((r - g) / d + 4) / 6;
    }
    // Shift hue by 180 degrees, boost saturation
    h = (h + 0.5) % 1.0;
    s = Math.min(1.0, s * 1.2 + 0.2);
    // HSL to RGB
    function hue2rgb(p, q, t) {
        if (t < 0) t += 1; if (t > 1) t -= 1;
        if (t < 1/6) return p + (q - p) * 6 * t;
        if (t < 1/2) return q;
        if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
        return p;
    }
    var rr, gg, bb;
    if (s === 0) { rr = gg = bb = l; }
    else {
        var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        var p = 2 * l - q;
        rr = hue2rgb(p, q, h + 1/3);
        gg = hue2rgb(p, q, h);
        bb = hue2rgb(p, q, h - 1/3);
    }
    var ri = Math.round(rr * 255), gi = Math.round(gg * 255), bi = Math.round(bb * 255);
    return '#' + ((1 << 24) + (ri << 16) + (gi << 8) + bi).toString(16).slice(1);
}

// ============================================
// SLEAP-style label placement
// ============================================

/**
 * What node names keep clear of in one view (`drawFrameOverlays`' name
 * layer, `nameLayer.avoid`): every pose's nodes and lines, the names already
 * placed and the track-name pills. All in the view's UPRIGHT frame (the
 * frame `beginUprightFrame` draws text in, `rad` from `uprightLabelRadians`),
 * where every name and pill is an axis-aligned box.
 *
 * @param {number} rad
 */
export function makeNameAvoid(rad) {
    return { rad: rad || 0, discs: [], segs: [], boxes: [] };
}

/** A canvas point in `avoid`'s upright frame. */
function avoidUp(avoid, x, y) {
    const c = Math.cos(avoid.rad), sn = Math.sin(avoid.rad);
    return { u: x * c + y * sn, v: -x * sn + y * c };
}

/**
 * Register one pose's nodes (discs of radius `reach`) and lines (segments of
 * half-width `half`) as obstacles; `owner` tells its own apart (a name keeps
 * clear of its pose's other nodes, but not of its own lines, which SLEAP's
 * gap-finding already works around).
 */
export function registerPoseObstacles(avoid, owner, canvasPoints, edges, reach, half, withNodes) {
    if (!avoid) return;
    const up = canvasPoints.map(p => (p ? avoidUp(avoid, p.x, p.y) : null));
    if (withNodes !== false) {
        for (let i = 0; i < up.length; i++) {
            if (up[i]) avoid.discs.push({ owner, nodeIdx: i, u: up[i].u, v: up[i].v, r: reach });
        }
    }
    if (edges) {
        for (let e = 0; e < edges.length; e++) {
            const a = up[edges[e][0]], b = up[edges[e][1]];
            if (a && b) avoid.segs.push({ owner, u1: a.u, v1: a.v, u2: b.u, v2: b.v, hw: half });
        }
    }
}

/**
 * True when segment `sg` comes within `sg.hw` of box `b`: the segment is
 * clipped (Liang-Barsky) against the box grown by `hw` on every side. The
 * grown box's corners are square, so a line passing a corner diagonally can
 * count up to 0.42 x hw nearer than it is; a name then keeps a little more
 * room than needed, never less. No allocation: this runs for every candidate
 * spot of every name on every redraw.
 */
function segHitsBox(sg, b) {
    const hw = sg.hw;
    const x0 = b.u0 - hw, x1 = b.u1 + hw, y0 = b.v0 - hw, y1 = b.v1 + hw;
    const ax = sg.u1, ay = sg.v1, dx = sg.u2 - ax, dy = sg.v2 - ay;
    let t0 = 0, t1 = 1;
    // Each pair: p, q for the four sides (left, right, top, bottom).
    let p = -dx, q = ax - x0;
    if (p === 0) { if (q < 0) return false; } else { const r = q / p; if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; } }
    p = dx; q = x1 - ax;
    if (p === 0) { if (q < 0) return false; } else { const r = q / p; if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; } }
    p = -dy; q = ay - y0;
    if (p === 0) { if (q < 0) return false; } else { const r = q / p; if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; } }
    p = dy; q = y1 - ay;
    if (p === 0) { if (q < 0) return false; } else { const r = q / p; if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; } }
    return t0 <= t1;
}

/**
 * How badly the box `b` (upright frame) sits on things in `near`: 0 when it
 * meets nothing it should keep off. Text on text is what makes names
 * unreadable, so it counts far the most: `NAME_ON_NAME` x the share of the
 * box's area another name covers. Over another node, `NAME_ON_NODE` each;
 * across another pose's line, `NAME_ON_LINE` each: the "little overlap" a name
 * may take to stay by its node (`placeNodeName`). Weights chosen on the demo
 * clip (8 cameras, two mice) among rings 2-4 and heavier or lighter node and
 * line weights: zoomed in to label, these left no name covered over a third
 * by another (worst 15 %) with every name within 30 px of its node.
 */
const NAME_ON_NAME = 10;
const NAME_ON_NODE = 0.2;
const NAME_ON_LINE = 0.05;
function nameBoxCost(near, owner, nodeIdx, b, limit) {
    // Text on text first (the heaviest), and stop once the cost reaches
    // `limit` (the best spot so far): such a spot is not taken whatever the
    // rest adds, and in a pile-up with no free spot every candidate is scored.
    const discs = near.discs, segs = near.segs, boxes = near.boxes;
    let cost = 0;
    const area = (b.u1 - b.u0) * (b.v1 - b.v0);
    for (let i = 0; i < boxes.length; i++) {
        const o = boxes[i];
        const ou = Math.min(b.u1, o.u1) - Math.max(b.u0, o.u0);
        const ov = Math.min(b.v1, o.v1) - Math.max(b.v0, o.v0);
        if (ou > 0 && ov > 0) {
            cost += NAME_ON_NAME * (area > 0 ? (ou * ov) / area : 1);
            if (cost >= limit) return cost;
        }
    }
    for (let i = 0; i < discs.length; i++) {
        const d = discs[i];
        if (d.owner === owner && d.nodeIdx === nodeIdx) continue;   // its own node: `clearance`
        const cx = d.u < b.u0 ? b.u0 - d.u : (d.u > b.u1 ? d.u - b.u1 : 0);
        const cy = d.v < b.v0 ? b.v0 - d.v : (d.v > b.v1 ? d.v - b.v1 : 0);
        if (cx * cx + cy * cy < d.r * d.r) {
            cost += NAME_ON_NODE;
            if (cost >= limit) return cost;
        }
    }
    for (let i = 0; i < segs.length; i++) {
        if (segs[i].owner !== owner && segHitsBox(segs[i], b)) {
            cost += NAME_ON_LINE;
            if (cost >= limit) return cost;
        }
    }
    return cost;
}

/**
 * The obstacles of `avoid` that a name searched for round (u, v) out to
 * `reach` could touch: a pile-up of 5 animals has hundreds, a name's
 * neighbourhood a few dozen.
 */
function nearObstacles(avoid, owner, u, v, reach) {
    const out = { discs: [], segs: [], boxes: [] };
    for (let i = 0; i < avoid.discs.length; i++) {
        const d = avoid.discs[i];
        if (Math.abs(d.u - u) < reach + d.r && Math.abs(d.v - v) < reach + d.r) out.discs.push(d);
    }
    for (let i = 0; i < avoid.segs.length; i++) {
        const sg = avoid.segs[i];
        if (sg.owner === owner) continue;
        const r = reach + sg.hw;
        if (Math.min(sg.u1, sg.u2) < u + r && Math.max(sg.u1, sg.u2) > u - r &&
            Math.min(sg.v1, sg.v2) < v + r && Math.max(sg.v1, sg.v2) > v - r) out.segs.push(sg);
    }
    for (let i = 0; i < avoid.boxes.length; i++) {
        const o = avoid.boxes[i];
        if (o.u0 < u + reach && o.u1 > u - reach && o.v0 < v + reach && o.v1 > v - reach) out.boxes.push(o);
    }
    return out;
}

/**
 * How far `placeNodeName` moves a name: 3 rings, so at most 1.5 x the font
 * size past the spot just off its node (~17 px at 11 px). #608 searched 6
 * rings (up to ~41 px) for a spot touching nothing, and a name could end up
 * so far from its node that it read as another node's (the owner's picture of
 * one mouse, its Neck name ~4 font heights above the neck): "prevent text
 * labels from getting pushed so far from their nodes. It's ok if they overlap
 * a little." 2 rings put names on names (worst 85 % covered on the demo
 * clip); 4 moved them up to 39 px away.
 */
const NAME_SEARCH_RINGS = 3;

/**
 * Where a node's name goes when other things are on screen: SLEAP's spot
 * (`computeLabelOffset`, kept off its own node by `clearance`) when nothing
 * in `avoid` is there; otherwise the nearest free spot, trying directions
 * round the node in 22.5-degree steps either side of that gap, then each
 * farther out by 3/4 of the font size, `NAME_SEARCH_RINGS` times. If none is
 * free, the spot among those that overlaps least (`nameBoxCost`; the nearer
 * on a tie), so a name stays by its node and overlaps a little rather than
 * moving far away. The chosen box is added to `avoid.boxes`, so later names
 * keep clear of it.
 *
 * @returns {{dx:number, dy:number}} offset from the node in the upright frame
 */
export function placeNodeName(avoid, owner, nodeIdx, canvasPoints, skeleton, text, fontSize, ctx, rotationDeg, clearance) {
    const pref = computeLabelOffset(nodeIdx, canvasPoints, skeleton, text, fontSize, ctx, rotationDeg, clearance);
    const cp = canvasPoints[nodeIdx];
    if (!avoid || !cp) return pref;
    const w = ctx.measureText(text).width, h = fontSize;
    const pad = Math.max(1, Math.round(fontSize * 0.15)) / 2 + 1;   // outline + a pixel
    const at = avoidUp(avoid, cp.x, cp.y);
    const boxAt = (dx, dy) => ({ u0: at.u + dx - pad, u1: at.u + dx + w + pad, v0: at.v + dy - h - pad, v1: at.v + dy + pad });
    // Only what the search can reach: its farthest box is within this of the node.
    const reach = clearance + (NAME_SEARCH_RINGS - 1) * h * 0.75 + w + h + 2 * pad + 2;
    const near = nearObstacles(avoid, owner, at.u, at.v, reach);
    let chosen = null;
    let best = pref, bestCost = nameBoxCost(near, owner, nodeIdx, boxAt(pref.dx, pref.dy), Infinity);
    if (bestCost === 0) chosen = pref;
    if (!chosen) {
        // The 17 directions' spots just off the node, then each farther out.
        const dirs = [];
        for (let j = 0; j <= 16; j++) {
            const step = (j % 2 ? 1 : -1) * Math.ceil(j / 2);
            const th = pref.angle + step * Math.PI / 8;
            const ux = Math.cos(th), uy = Math.sin(th);
            let dx = w * (ux * 0.6 - 0.5), dy = h * (uy * 0.6 - 0.5);
            for (let k = 0; k < 600 && labelBoxDistance(dx, dy, w, h) < clearance; k++) { dx += ux * 0.5; dy += uy * 0.5; }
            dirs.push({ th, ux, uy, dx, dy });
        }
        for (let ring = 0; !chosen && ring < NAME_SEARCH_RINGS; ring++) {
            for (let j = 0; !chosen && j <= 16; j++) {
                if (ring === 0 && j === 0) continue;                // that is `pref`
                const D = dirs[j];
                const dx = D.dx + D.ux * ring * h * 0.75, dy = D.dy + D.uy * ring * h * 0.75;
                const cost = nameBoxCost(near, owner, nodeIdx, boxAt(dx, dy), bestCost);
                if (cost === 0) chosen = { dx, dy, angle: D.th };
                else if (cost < bestCost) { bestCost = cost; best = { dx, dy, angle: D.th }; }
            }
        }
    }
    if (!chosen) chosen = best;
    const b = boxAt(chosen.dx, chosen.dy);
    avoid.boxes.push({ owner, u0: b.u0 + pad, u1: b.u1 - pad, v0: b.v0 + pad, v1: b.v1 - pad });
    return chosen;
}

/**
 * Distance from the node (the origin) to a label's box, drawn `textAlign:
 * 'left'`, `textBaseline: 'bottom'` at (dx, dy): the box is [dx, dx + w] x
 * [dy - h, dy]. 0 when the box covers the node's centre.
 */
function labelBoxDistance(dx, dy, w, h) {
    var cx = 0 < dx ? dx : (0 > dx + w ? dx + w : 0);
    var cy = 0 < dy - h ? dy - h : (0 > dy ? dy : 0);
    return Math.sqrt(cx * cx + cy * cy);
}

/**
 * The clearance a node's name keeps from its node (`computeLabelOffset`'s
 * `clearance`): the reach of the largest node shape (`drawNodeShape`'s
 * diamond, 1.4 x the node size; a circle's is 1 x), half the name's outline,
 * and a pixel.
 */
function nodeNameClearance(nodeSize, fontSize) {
    return nodeSize * 1.4 + Math.max(1, Math.round(fontSize * 0.15)) / 2 + 1;
}

/**
 * Compute label offset for a node using SLEAP-style placement.
 * Finds the largest arc gap between connected edges and places the label
 * at the bisector angle of that gap.
 *
 * The returned offset is relative to the node, in the frame the label is drawn
 * in — which for a rotated view is the SCREEN-aligned one `beginUprightFrame`
 * pushes, not canvas space. That is why `rotationDeg` exists: the gap is found
 * among canvas-space edge angles, but the label box it has to fit in is
 * axis-aligned on screen, so the bisector is carried into screen space
 * (`+ rotationDeg`) before the shift factors size the box against it.
 * Rotating the glyphs without this would keep each label pointing at the gap
 * it had at rotation 0 — i.e. into the skeleton for most angles.
 *
 * @param {number} nodeIdx - Index of the node
 * @param {Array} canvasPoints - Array of {x, y} or null for each node
 * @param {Object} skeleton - Skeleton with .edges
 * @param {string} labelText - The label text (for measuring width)
 * @param {number} fontSize - Font size in canvas pixels
 * @param {CanvasRenderingContext2D} ctx - Canvas context (for text measurement)
 * @param {number} [rotationDeg] - the view's rotation; 0 / omitted = unrotated
 * @param {number} [clearance] - keep the label's box at least this far (canvas
 *   px) from the node's centre: the node's radius plus the text outline. SLEAP's
 *   shift factors alone can leave a corner of the label on the node (a gap
 *   pointing down-right puts the box's corner at the centre), so the label
 *   is moved on along the same bisector until it clears. Omitted or 0: the
 *   plain SLEAP placement.
 * @returns {{dx: number, dy: number}} Offset from node position
 */
export function computeLabelOffset(nodeIdx, canvasPoints, skeleton, labelText, fontSize, ctx, rotationDeg, clearance) {
    var cp = canvasPoints[nodeIdx];
    if (!cp) return { dx: fontSize * 0.3, dy: -fontSize * 0.3 };

    // Measure label dimensions
    var labelWidth = ctx.measureText(labelText).width;
    var labelHeight = fontSize;

    // Collect angles to neighboring nodes
    var angles = [];
    if (skeleton && skeleton.edges) {
        for (var e = 0; e < skeleton.edges.length; e++) {
            var edge = skeleton.edges[e];
            var neighborIdx = -1;
            if (edge[0] === nodeIdx) neighborIdx = edge[1];
            else if (edge[1] === nodeIdx) neighborIdx = edge[0];
            if (neighborIdx < 0) continue;
            var np = canvasPoints[neighborIdx];
            if (!np) continue;
            angles.push(Math.atan2(np.y - cp.y, np.x - cp.x));
        }
    }

    // The view's rotation, taking a canvas-space direction to the screen-space
    // one it appears at. Canvas y is down and CSS `rotate()` is clockwise, so
    // both are clockwise-positive and this is a plain addition.
    var rot = (rotationDeg && isFinite(rotationDeg)) ? rotationDeg * Math.PI / 180 : 0;

    // Default: no neighbors, so no gap to find — angle 0, i.e. upper-right.
    // (SLEAP default: shift_angle=0 → shift_factor_x = 0.6-0.5 = 0.1,
    // shift_factor_y = 0-0.5 = -0.5, which the shared formula below reproduces
    // exactly for bisector 0.)
    var bestBisector = 0;

    if (angles.length > 0) {
        // Sort angles and find the largest arc gap (SLEAP algorithm)
        angles.sort(function (a, b) { return a - b; });

        // Append first angle + 2π for wrap-around
        angles.push(angles[0] + Math.PI * 2);

        var bestGapSize = 0;
        for (var i = 0; i < angles.length - 1; i++) {
            var gapSize = angles[i + 1] - angles[i];
            var bisector = (angles[i + 1] + angles[i]) / 2;
            if (gapSize > bestGapSize) {
                bestGapSize = gapSize;
                bestBisector = bisector;
            }
        }

        // Normalize bisector to [0, 2π)
        bestBisector = bestBisector % (2 * Math.PI);
    }

    // SLEAP shift factors: (cos(angle) * 0.6) - 0.5
    var placeAngle = bestBisector + rot;
    var shiftX = (Math.cos(placeAngle) * 0.6) - 0.5;
    var shiftY = (Math.sin(placeAngle) * 0.6) - 0.5;

    var dx = labelWidth * shiftX, dy = labelHeight * shiftY;
    if (clearance > 0) {
        var ux = Math.cos(placeAngle), uy = Math.sin(placeAngle);
        for (var k = 0; k < 600 && labelBoxDistance(dx, dy, labelWidth, labelHeight) < clearance; k++) {
            dx += ux * 0.5;
            dy += uy * 0.5;
        }
    }
    return { dx: dx, dy: dy, angle: placeAngle };
}

// ============================================
// Skeleton rendering
// ============================================

/**
 * Draw a single skeleton (edges + nodes) for one instance.
 *
 * @param {CanvasRenderingContext2D} ctx - Overlay canvas context
 * @param {Object} instance - Instance (flat coords; read via hasPoint/getX/getY) with .trackIdx
 * @param {Object} skeleton - Skeleton with .nodes (array of { name }) and .edges (array of [srcIdx, dstIdx])
 * @param {Object} [options]
 * @param {string}  [options.color]        - Override color (default: track color)
 * @param {number}  [options.nodeSize]     - Radius in video pixels (default: 4)
 * @param {number}  [options.lineWidth]    - Edge width in video pixels (default: 2)
 * @param {number}  [options.alpha]        - Global alpha (default: 1.0)
 * @param {number}  [options.videoWidth]
 * @param {number}  [options.videoHeight]
 * @param {number}  [options.canvasWidth]
 * @param {number}  [options.canvasHeight]
 * @param {boolean} [options.showLabels]   - Draw node name labels (default: false)
 */
/**
 * Draw a single keypoint marker in one of four styles.
 * Shapes: 'circle' (filled disc), 'x' (cross), 'triangle' (filled), 'square'
 * (filled). `size` is the circle radius; the other shapes are scaled to read
 * at a comparable visual weight.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} x  canvas x
 * @param {number} y  canvas y
 * @param {string} shape  'circle' | 'x' | 'triangle' | 'square'
 * @param {number} size  base node size (circle radius)
 * @param {string} color
 */
export function drawNodeShape(ctx, x, y, shape, size, color) {
    switch (shape) {
        case 'x': {
            var xr = size * 0.9;
            ctx.strokeStyle = color;
            ctx.lineWidth = Math.max(2, size * 0.35);
            ctx.beginPath();
            ctx.moveTo(x - xr, y - xr); ctx.lineTo(x + xr, y + xr);
            ctx.moveTo(x + xr, y - xr); ctx.lineTo(x - xr, y + xr);
            ctx.stroke();
            break;
        }
        case 'square': {
            var s = size * 1.6;
            ctx.fillStyle = color;
            ctx.fillRect(x - s / 2, y - s / 2, s, s);
            break;
        }
        case 'triangle': {
            var r = size * 1.3;
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.moveTo(x, y - r);
            ctx.lineTo(x + r * 0.866, y + r * 0.5);
            ctx.lineTo(x - r * 0.866, y + r * 0.5);
            ctx.closePath();
            ctx.fill();
            break;
        }
        case 'diamond': {
            var dr = size * 1.4;
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.moveTo(x, y - dr);
            ctx.lineTo(x + dr, y);
            ctx.lineTo(x, y + dr);
            ctx.lineTo(x - dr, y);
            ctx.closePath();
            ctx.fill();
            break;
        }
        case 'cross': {
            // Plus-sign cross (distinct from 'x', which is the diagonal form).
            var cr = size * 1.2;
            ctx.strokeStyle = color;
            ctx.lineWidth = Math.max(2, size * 0.35);
            ctx.beginPath();
            ctx.moveTo(x - cr, y); ctx.lineTo(x + cr, y);
            ctx.moveTo(x, y - cr); ctx.lineTo(x, y + cr);
            ctx.stroke();
            break;
        }
        case 'circle':
        default: {
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(x, y, size, 0, Math.PI * 2);
            ctx.fill();
            break;
        }
    }
}

export function drawSkeleton(ctx, instance, skeleton, options) {
    options = options || {};
    const nPts = instance.numNodes;
    if (nPts === 0) return;

    const color = options.color || (instance.trackIdx != null ? getTrackColor(instance.trackIdx) : UNGROUPED_USER_COLOR);
    const edgeColor = options.edgeColor || color;
    const baseNodeSize = options.nodeSize != null ? options.nodeSize : 4;
    const baseLabelSize = options.labelSize != null ? options.labelSize : 11;
    const baseLineWidth = options.lineWidth != null ? options.lineWidth : 2;
    const alpha = options.alpha != null ? options.alpha : 1.0;
    const labelAlpha = options.labelAlpha != null ? options.labelAlpha : 1.0;
    const showLabels = !!options.showLabels;
    // Where each node name lands, for grabbing a node by its name
    // (`ui/node-label-hits.js`); only the live app passes it.
    const labelHits = Array.isArray(options.labelHits) ? options.labelHits : null;
    const lineStyle = options.lineStyle || (options.dashed ? 'dashed' : 'solid');
    const dashPattern = getLineDashPattern(lineStyle);

    const vw = options.videoWidth;
    const vh = options.videoHeight;
    const cw = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    const ch = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;

    const needsTransform = vw != null && vh != null;
    const toCanvas = needsTransform
        ? makeVideoToCanvasTransform(vw, vh, cw, ch)
        : null;
    const scale = toCanvas ? toCanvas.scale : 1;

    // Screen-relative label sizing: scale baseLabelSize so labels appear the
    // same visual size regardless of canvas backing resolution.
    const displayScale = resolveLabelDisplayScale(ctx, cw, options);
    const adjustedLabelSize = Math.round(baseLabelSize * displayScale);

    // Keep label text horizontal on screen for a rotated view (issue #162).
    const labelRotationDeg = options.labelRotation || 0;
    const uprightRad = uprightLabelRadians(options);

    const nodeShape = options.nodeShape || 'circle';
    const nodeSize = baseNodeSize;
    const lineWidth = baseLineWidth;
    const wedgeHalf = lineStyle === 'wedge' ? wedgeHalfWidth(nodeSize) : 0;
    const nulledNodes = instance.nulledNodes || null;
    // SLEAP-parity independent node/edge visibility (issue #190). Default true so
    // every existing caller keeps drawing both.
    const showNodes = options.showNodes !== false;
    const showEdges = options.showEdges !== false;

    // Pre-compute canvas positions for each point. Read straight out of the
    // flat coords (luc3d #189 follow-up #1) — this is the per-frame draw path,
    // so no boxed [x,y] row is materialized on the way.
    const canvasPoints = new Array(nPts);
    for (let i = 0; i < nPts; i++) {
        if (!instance.hasPoint(i)) {
            canvasPoints[i] = null;
            continue;
        }
        const px = instance.getX(i), py = instance.getY(i);
        canvasPoints[i] = toCanvas ? toCanvas(px, py) : { x: px, y: py };
    }

    ctx.save();
    ctx.globalAlpha = alpha;

    // --- 1. Draw edges ---
    if (skeleton.edges && showEdges) {
        drawSymmetryEdges(ctx, canvasPoints, nulledNodes, options);
        ctx.lineCap = 'round';
        if (dashPattern.length) ctx.setLineDash(dashPattern);
        // Draw normal edges first, then grayed edges
        for (var pass = 0; pass < 2; pass++) {
            ctx.lineWidth = lineWidth;
            ctx.beginPath();
            var hasStrokes = false;
            for (let i = 0; i < skeleton.edges.length; i++) {
                const edge = skeleton.edges[i];
                const srcIdx = edge[0];
                const dstIdx = edge[1];
                const src = canvasPoints[srcIdx];
                const dst = canvasPoints[dstIdx];
                if (!src || !dst) continue;
                var srcNulled = nulledNodes && nulledNodes.has(srcIdx);
                var dstNulled = nulledNodes && nulledNodes.has(dstIdx);
                var edgeGray = srcNulled || dstNulled;
                if (pass === 0 && !edgeGray) {
                    traceEdge(ctx, src, dst, wedgeHalf);
                    hasStrokes = true;
                } else if (pass === 1 && edgeGray) {
                    traceEdge(ctx, src, dst, wedgeHalf);
                    hasStrokes = true;
                }
            }
            if (hasStrokes) {
                if (pass === 0) {
                    ctx.strokeStyle = edgeColor;
                } else {
                    ctx.strokeStyle = '#888888';
                    ctx.globalAlpha = alpha * 0.4;
                }
                paintEdges(ctx, wedgeHalf);
                if (pass === 1) ctx.globalAlpha = alpha;
            }
        }
        if (dashPattern.length) ctx.setLineDash([]);
    }

    // --- 2. Draw nodes ---
    // Normal nodes
    if (showNodes) for (let i = 0; i < canvasPoints.length; i++) {
        const cp = canvasPoints[i];
        if (!cp) continue;
        if (nulledNodes && nulledNodes.has(i)) continue;
        drawNodeShape(ctx, cp.x, cp.y, nodeShape, nodeSize, color);
    }
    // Grayed-out (nulled) nodes
    if (showNodes && nulledNodes && nulledNodes.size > 0) {
        ctx.globalAlpha = alpha * 0.55;
        for (const ni of nulledNodes) {
            const cp = canvasPoints[ni];
            if (!cp) continue;
            drawNodeShape(ctx, cp.x, cp.y, nodeShape, nodeSize, '#999999');
        }
        ctx.globalAlpha = alpha;
    }

    // --- 3. Optional labels (SLEAP-style with dark outline) ---
    // Drawn on top of every pose: with `options.nameLayer` (an array, as
    // `drawFrameOverlays` passes) they are queued there and painted after all
    // poses and the drag preview, so no node, of this pose or another, covers
    // a name. Without it they are painted here, as before.
    const nameAvoid = Array.isArray(options.nameLayer) ? (options.nameLayer.avoid || null) : null;
    // A user pose's names say what the user did to each node (`nodeNameStyle`,
    // as SLEAP 1.6.5 colours them); any other pose's (a reprojection) are
    // white, the selected one's a light tint of its colour (`nameColor`).
    const nameColor = options.nameColor || '#ffffff';
    if (nameAvoid) {
        registerPoseObstacles(nameAvoid, instance, canvasPoints, showEdges ? skeleton.edges : null,
            nodeNameClearance(nodeSize, adjustedLabelSize), Math.max(lineWidth / 2, wedgeHalf) + 1, showNodes);
    }
    const paintNames = () => {
        // Use independent label size (scaled to canvas coordinates)
        var fontSize = adjustedLabelSize;
        if (fontSize <= 0) return;
        ctx.save();
        ctx.globalAlpha = labelAlpha;
        ctx.lineWidth = Math.max(1, Math.round(fontSize * 0.15));
        ctx.font = 'bold ' + fontSize + 'px sans-serif';
        ctx.textBaseline = 'bottom';
        ctx.textAlign = 'left';
        for (var li = 0; li < canvasPoints.length; li++) {
            var lp = canvasPoints[li];
            if (!lp) continue;
            var isNulled = nulledNodes && nulledNodes.has(li);
            var node = skeleton.nodes ? skeleton.nodes[li] : undefined;
            var name = typeof node === 'string' ? node : (node && node.name ? node.name : 'node_' + li);
            var nameStyle = nodeNameStyle(instance, li, isNulled, nameColor);
            ctx.font = nameStyle.font + ' ' + fontSize + 'px sans-serif';
            var labelOff = placeNodeName(nameAvoid, instance, li, canvasPoints, skeleton, name, fontSize, ctx,
                labelRotationDeg, nodeNameClearance(nodeSize, fontSize));
            ctx.fillStyle = nameStyle.color;
            if (nameStyle.hidden) {
                ctx.globalAlpha = 0.4 * labelAlpha;
                ctx.strokeStyle = 'rgba(0, 0, 0, 0.4)';
            } else {
                ctx.globalAlpha = labelAlpha;
                ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
            }
            // Offsets are relative to the node inside the upright frame, so the
            // label reads horizontally and still sits in the skeleton's gap.
            beginUprightFrame(ctx, uprightRad, lp.x, lp.y);
            var tx = uprightOriginX(uprightRad, lp.x) + labelOff.dx;
            var ty = uprightOriginY(uprightRad, lp.y) + labelOff.dy;
            ctx.strokeText(name, tx, ty);
            ctx.fillText(name, tx, ty);
            ctx.restore();
            if (labelHits) {
                labelHits.push({ instance: instance, nodeIdx: li,
                    corners: labelCornerOffsets(labelOff.dx, labelOff.dy, ctx.measureText(name).width,
                        fontSize, uprightRad, scale, ctx.lineWidth) });
            }
        }
        ctx.restore();
    };

    ctx.restore();
    if (showLabels) {
        if (Array.isArray(options.nameLayer)) {
            paintNames.first = !!options.namesFirst;   // the selected pose's names are placed first
            options.nameLayer.push(paintNames);
        } else paintNames();
    }
}

/**
 * Draw a reprojected skeleton with a visually distinct style:
 *   - Edges in `options.lineStyle` (solid/dotted/dashed; [4, 4] dash if unset)
 *   - X markers instead of filled circles
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {Array} reprojectedPoints - Array of [x,y] or null
 * @param {Object} skeleton - Skeleton with .nodes and .edges
 * @param {Object} [options] - Same shape as drawSkeleton options
 */
export function drawReprojectedSkeleton(ctx, reprojectedPoints, skeleton, options) {
    options = options || {};
    if (!reprojectedPoints || reprojectedPoints.length === 0) return;

    // `color` is the X-marker (node) color — defaults to the designated
    // reprojection node color the caller picks. `edgeColor` is the line
    // color connecting the X marks; it defaults to `color` for
    // backwards-compatible callers but should be set to the track color
    // so reprojections stay visually distinct from user nodes.
    const color = options.color || '#ff6b6b';
    const edgeColor = options.edgeColor || color;
    const baseNodeSize = options.nodeSize != null ? options.nodeSize : 4;
    const baseLineWidth = options.lineWidth != null ? options.lineWidth : 2;
    const alpha = options.alpha != null ? options.alpha : 0.85;

    const vw = options.videoWidth;
    const vh = options.videoHeight;
    const cw = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    const ch = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;

    const needsTransform = vw != null && vh != null;
    const toCanvas = needsTransform
        ? makeVideoToCanvasTransform(vw, vh, cw, ch)
        : null;
    const scale = toCanvas ? toCanvas.scale : 1;

    const markerSize = baseNodeSize;  // half-extent of the X
    const lineWidth = baseLineWidth;

    // Pre-compute canvas positions
    const canvasPoints = new Array(reprojectedPoints.length);
    for (let i = 0; i < reprojectedPoints.length; i++) {
        const pt = reprojectedPoints[i];
        if (pt == null) {
            canvasPoints[i] = null;
            continue;
        }
        if (toCanvas) {
            canvasPoints[i] = toCanvas(pt[0], pt[1]);
        } else {
            canvasPoints[i] = { x: pt[0], y: pt[1] };
        }
    }

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';

    // --- 1. Draw edges as dashed lines (track-colored) ---
    // `showEdges`/`showNodes` default true (issue #190 SLEAP-parity toggles).
    if (skeleton.edges && options.showEdges !== false) {
        drawSymmetryEdges(ctx, canvasPoints, null, options);
        ctx.strokeStyle = edgeColor;
        // Honor the Visibility panel's reprojection Edge Style; callers that
        // pass no lineStyle keep this primitive's historical [4, 4] dash.
        ctx.setLineDash(options.lineStyle ? getLineDashPattern(options.lineStyle) : [4, 4]);
        const wedgeHalf = options.lineStyle === 'wedge' ? wedgeHalfWidth(markerSize) : 0;
        ctx.beginPath();
        for (let i = 0; i < skeleton.edges.length; i++) {
            const edge = skeleton.edges[i];
            const src = canvasPoints[edge[0]];
            const dst = canvasPoints[edge[1]];
            if (src && dst) traceEdge(ctx, src, dst, wedgeHalf);
        }
        paintEdges(ctx, wedgeHalf);
        ctx.setLineDash([]);
    }

    // --- 2. Draw markers (designated reprojection color) ---
    // Primitive default stays 'x' for backwards compatibility; the user-facing
    // default (reproj marker = 3D marker = circle, issue #95) is supplied by
    // getVisibilitySettings via options.nodeShape at the production call sites.
    const reprojShape = options.nodeShape || 'x';
    if (options.showNodes !== false) for (let i = 0; i < canvasPoints.length; i++) {
        const cp = canvasPoints[i];
        if (!cp) continue;
        drawNodeShape(ctx, cp.x, cp.y, reprojShape, markerSize, color);
    }

    ctx.restore();
}

/**
 * Draw error vectors from observed (detected) to reprojected points.
 * Line color encodes error magnitude (green < 2px, yellow 2-5px, red > 5px).
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {Array} observedPoints  - Array of [x,y] or null (video coords)
 * @param {Array} reprojectedPoints - Array of [x,y] or null (video coords)
 * @param {Object} [options]
 */
export function drawReprojectionErrors(ctx, observedPoints, reprojectedPoints, options) {
    options = options || {};
    if (!observedPoints || !reprojectedPoints) return;

    const vw = options.videoWidth;
    const vh = options.videoHeight;
    const cw = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    const ch = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;

    const needsTransform = vw != null && vh != null;
    const toCanvas = needsTransform
        ? makeVideoToCanvasTransform(vw, vh, cw, ch)
        : null;
    const scale = toCanvas ? toCanvas.scale : 1;

    const lineWidth = Math.max(1, 1 * scale);

    ctx.save();
    ctx.globalAlpha = 0.9;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';

    const len = Math.min(observedPoints.length, reprojectedPoints.length);
    for (let i = 0; i < len; i++) {
        const obs = observedPoints[i];
        const rep = reprojectedPoints[i];
        if (obs == null || rep == null) continue;

        // Compute error in video-pixel space
        const dx = rep[0] - obs[0];
        const dy = rep[1] - obs[1];
        const errPx = Math.sqrt(dx * dx + dy * dy);

        // Transform to canvas coordinates
        let co, cr;
        if (toCanvas) {
            co = toCanvas(obs[0], obs[1]);
            cr = toCanvas(rep[0], rep[1]);
        } else {
            co = { x: obs[0], y: obs[1] };
            cr = { x: rep[0], y: rep[1] };
        }

        ctx.strokeStyle = errorColor(errPx);
        ctx.beginPath();
        ctx.moveTo(co.x, co.y);
        ctx.lineTo(cr.x, cr.y);
        ctx.stroke();
    }

    ctx.restore();
}

// ============================================
// Selection, hover, drag, and label rendering
// ============================================

/**
 * The selection box, as SLEAP 1.6.5 draws it (`QtInstance.updateBox`): a
 * dashed rectangle round the pose's points in the pose's own colour at 0.8
 * opacity. The pose itself is left as drawn, in its own colours.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {(number[]|null)[]} points - Instance points in video coords
 * @param {Object} [options]
 * @param {string}  [options.color]     - The pose's colour
 * @param {number}  [options.nodeSize]  - Base node radius (backing px, default 4); the box sits 3 radii out
 * @param {number}  [options.lineWidth] - The pose's line width (backing px, default 2)
 * @param {number}  [options.videoWidth]
 * @param {number}  [options.videoHeight]
 * @param {number}  [options.canvasWidth]
 * @param {number}  [options.canvasHeight]
 */
export function drawSelectionBox(ctx, points, options) {
    options = options || {};
    if (!points || points.length === 0) return;
    const vw = options.videoWidth, vh = options.videoHeight;
    const cw = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    const ch = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;
    const toCanvas = vw != null && vh != null ? makeVideoToCanvasTransform(vw, vh, cw, ch) : null;
    const scale = toCanvas ? toCanvas.scale : 1;
    const nodeSize = options.nodeSize != null ? options.nodeSize : 4;
    const lineWidth = options.lineWidth != null ? options.lineWidth : 2;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        if (pt == null || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
        const cp = toCanvas ? toCanvas(pt[0], pt[1]) : { x: pt[0], y: pt[1] };
        if (cp.x < minX) minX = cp.x;
        if (cp.y < minY) minY = cp.y;
        if (cp.x > maxX) maxX = cp.x;
        if (cp.y > maxY) maxY = cp.y;
    }
    if (!(minX < Infinity)) return;
    const pad = nodeSize * 3;
    ctx.save();
    ctx.globalAlpha = 0.8;
    ctx.strokeStyle = options.color || '#ffffff';
    ctx.lineWidth = Math.max(1 * scale, lineWidth * 0.75);
    ctx.setLineDash([6 * scale, 4 * scale]);
    ctx.strokeRect(minX - pad, minY - pad, (maxX - minX) + 2 * pad, (maxY - minY) + 2 * pad);
    ctx.setLineDash([]);
    ctx.restore();
}

/**
 * Draw a hover highlight around a single node.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {number[]} point - [u, v] in video coords
 * @param {number} nodeIdx - Index of the hovered node
 * @param {Object} [options]
 * @param {string}  [options.color]       - Track color
 * @param {number}  [options.nodeSize]    - Base node radius (video px, default 4)
 * @param {number}  [options.videoWidth]
 * @param {number}  [options.videoHeight]
 * @param {number}  [options.canvasWidth]
 * @param {number}  [options.canvasHeight]
 * @returns {string} Suggested CSS cursor type ('grab')
 */
export function drawHoverHighlight(ctx, point, nodeIdx, options) {
    options = options || {};
    if (!point) return 'default';

    const color = options.color || '#667eea';
    const baseNodeSize = options.nodeSize != null ? options.nodeSize : 4;

    const vw = options.videoWidth;
    const vh = options.videoHeight;
    const cw = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    const ch = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;

    const needsTransform = vw != null && vh != null;
    const toCanvas = needsTransform
        ? makeVideoToCanvasTransform(vw, vh, cw, ch)
        : null;
    const scale = toCanvas ? toCanvas.scale : 1;

    const nodeSize = baseNodeSize * scale;

    let cp;
    if (toCanvas) {
        cp = toCanvas(point[0], point[1]);
    } else {
        cp = { x: point[0], y: point[1] };
    }

    ctx.save();

    // Semi-transparent glow circle (radius increased by 50%, alpha 0.3)
    const rgb = hexToRgb(color);
    const hoverRadius = nodeSize * 1.5;
    ctx.fillStyle = 'rgba(' + rgb.r + ',' + rgb.g + ',' + rgb.b + ',0.3)';
    ctx.beginPath();
    ctx.arc(cp.x, cp.y, hoverRadius, 0, Math.PI * 2);
    ctx.fill();

    // White outline ring
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
    ctx.lineWidth = 1.5 * scale;
    ctx.beginPath();
    ctx.arc(cp.x, cp.y, hoverRadius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.restore();

    return 'grab';
}

/**
 * Draw a ghost/preview skeleton with a single node dragged to a new position.
 * Rendered semi-transparently with dashed edges to the dragged node.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {(number[]|null)[]} points - Original instance points in video coords
 * @param {number} dragNodeIdx - Index of the node being dragged
 * @param {number[]} dragPos - [u, v] current drag position in video coords
 * @param {Object} skeleton - Skeleton with .nodes and .edges
 * @param {Object} [options]
 * @param {string}  [options.color]       - Track color (the lines)
 * @param {string}  [options.nodeColor]   - The nodes' colour (default `color`);
 *   `drawFrameOverlays` passes `poseNodeColor(color)`, as for any pose
 * @param {number}  [options.nodeSize]    - Base node radius (video px, default 4)
 * @param {number}  [options.lineWidth]   - Base line width (video px, default 2)
 * @param {number}  [options.videoWidth]
 * @param {number}  [options.videoHeight]
 * @param {number}  [options.canvasWidth]
 * @param {number}  [options.canvasHeight]
 */
export function drawDragPreview(ctx, points, dragNodeIdx, dragPos, skeleton, options) {
    options = options || {};
    if (!points || !dragPos || dragNodeIdx < 0 || dragNodeIdx >= points.length) return;

    const color = options.color || '#667eea';
    const baseNodeSize = options.nodeSize != null ? options.nodeSize : 4;
    const baseLineWidth = options.lineWidth != null ? options.lineWidth : 2;

    const vw = options.videoWidth;
    const vh = options.videoHeight;
    const cw = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    const ch = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;

    const needsTransform = vw != null && vh != null;
    const toCanvas = needsTransform
        ? makeVideoToCanvasTransform(vw, vh, cw, ch)
        : null;
    const scale = toCanvas ? toCanvas.scale : 1;

    const nodeSize = baseNodeSize;
    const lineWidth = baseLineWidth;

    // Build canvas points with the dragged node at its new position
    const canvasPoints = new Array(points.length);
    for (let i = 0; i < points.length; i++) {
        let pt;
        if (i === dragNodeIdx) {
            pt = dragPos;
        } else {
            pt = points[i];
        }
        if (pt == null) { canvasPoints[i] = null; continue; }
        if (toCanvas) {
            canvasPoints[i] = toCanvas(pt[0], pt[1]);
        } else {
            canvasPoints[i] = { x: pt[0], y: pt[1] };
        }
    }

    ctx.save();
    ctx.globalAlpha = 0.4;

    // --- 1. Draw edges ---
    if (skeleton.edges) {
        ctx.strokeStyle = color;
        ctx.lineWidth = lineWidth;
        ctx.lineCap = 'round';
        for (let i = 0; i < skeleton.edges.length; i++) {
            const edge = skeleton.edges[i];
            const src = canvasPoints[edge[0]];
            const dst = canvasPoints[edge[1]];
            if (!src || !dst) continue;

            // Use dashed style for edges connected to the dragged node
            const connectsToDrag = (edge[0] === dragNodeIdx || edge[1] === dragNodeIdx);
            if (connectsToDrag) {
                ctx.setLineDash([4, 4]);
            } else {
                ctx.setLineDash([]);
            }
            ctx.beginPath();
            ctx.moveTo(src.x, src.y);
            ctx.lineTo(dst.x, dst.y);
            ctx.stroke();
        }
        ctx.setLineDash([]);
    }

    // --- 2. Draw nodes ---
    ctx.fillStyle = options.nodeColor || color;
    for (let i = 0; i < canvasPoints.length; i++) {
        const cp = canvasPoints[i];
        if (!cp) continue;
        ctx.beginPath();
        ctx.arc(cp.x, cp.y, nodeSize, 0, Math.PI * 2);
        ctx.fill();
    }

    // No ring round the dragged node: it covered the spot being placed, and
    // the drag magnifier (ui/drag-magnifier.js) shows where the node is.

    ctx.restore();
}

/**
 * Where a pose's name pill goes: below the pose, at its left, as SLEAP 1.6.5
 * puts its track label (`QtInstance.updateBox`: the bounding box's
 * bottom-left, then a gap). Above the first node, where it used to go, it
 * covered that node's own name. Below the lowest node only a name can be, and
 * only so far: `computeLabelOffset` puts a name at most 0.1 x the font size
 * below its node, or, when it moves one off its node, with its top at most
 * its clearance (+ a half-pixel step) below it; `poseNamePillPad` keeps the
 * pill below both.
 *
 * "Below" and "left" are on screen: the extremes are taken in the frame
 * `beginUprightFrame` draws the pill in, so a rotated view's pill also sits
 * under the pose as the user sees it.
 *
 * @param {({x:number,y:number}|null)[]} canvasPoints - the pose's nodes, canvas px
 * @param {number} rad - from `uprightLabelRadians`; 0 = unrotated view
 * @param {number} pad - clearance from the outermost nodes, canvas px
 * @returns {{x:number,y:number}|null} the anchor in canvas px, for
 *   `drawNamePill(..., below = true)`; null when no node is placed
 */
export function poseNamePillAnchor(canvasPoints, rad, pad) {
    const c = rad ? Math.cos(rad) : 1, sn = rad ? Math.sin(rad) : 0;
    let minU = Infinity, maxV = -Infinity;
    for (let i = 0; i < canvasPoints.length; i++) {
        const p = canvasPoints[i];
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        // The upright frame's axes in canvas space are R(rad) applied to x, y.
        const u = p.x * c + p.y * sn, v = -p.x * sn + p.y * c;
        if (u < minU) minU = u;
        if (v > maxV) maxV = v;
    }
    if (!(minU < Infinity)) return null;
    const u = minU - pad, v = maxV + pad;
    return { x: u * c - v * sn, y: u * sn + v * c };
}

/**
 * The clearance a pose's name pill keeps below its nodes
 * (`poseNamePillAnchor`): the selection box's margin (3 x the node size,
 * `drawSelectionBox`), and never less than the farthest a node's name can
 * reach below its node (its clearance, a half-pixel step and its height),
 * plus its outline.
 */
function poseNamePillPad(nodeSize, fontSize) {
    const lw = Math.max(1, Math.round(fontSize * 0.15));
    return Math.max(nodeSize * 3, nodeNameClearance(nodeSize, fontSize) + 0.5 + fontSize + lw / 2);
}

/**
 * Draw ONE track/identity name pill anchored above a canvas point.
 *
 * Factored out of `drawInstanceLabels` so the LINKED and UNLINKED paths draw
 * the same pill at the same place: an ungroup must not move (or delete) an
 * animal's name, which is exactly the bug this shared helper closes (see
 * `drawUnlinkedInstances`). Anything that reads as a difference between the
 * two states has to come from the NAME, not from the geometry.
 *
 * Drawn inside `beginUprightFrame`, so for a rotated view the pill sits
 * directly above its anchor ON SCREEN and reads horizontally (issue #162) —
 * plate and text together, since a plate that did not follow would leave the
 * text hanging outside it.
 *
 * The frame's `save()`/`restore()` is also what protects the caller's
 * `textAlign` / `textBaseline` / `fillStyle` (it replaces a narrower manual
 * save of the two text properties): the unlinked caller interleaves this with
 * the "?" badge, which sets `center`, and per-node labels, which set `left`,
 * while `drawInstanceLabels` was relying on the canvas default `start` still
 * being in effect — true only for the first instance in its own loop.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {{x:number,y:number}} cp - anchor (the instance's first visible point)
 * @param {string} text
 * @param {string} color
 * @param {number} fontSize - already display-scaled; <= 0 draws nothing
 * @param {number} [uprightRad] - from `uprightLabelRadians`; 0 = unrotated view
 * @param {boolean} [below] - hang the pill below `cp` (its top a few px under
 *   it), as for a `poseNamePillAnchor`; otherwise it sits above `cp`
 */
function drawNamePill(ctx, cp, text, color, fontSize, uprightRad, below, avoid) {
    if (!cp || !text || !(fontSize > 0)) return;

    const rad = uprightRad || 0;
    beginUprightFrame(ctx, rad, cp.x, cp.y);
    const ox = uprightOriginX(rad, cp.x);
    const oy = uprightOriginY(rad, cp.y);
    ctx.font = 'bold ' + fontSize + 'px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';

    const textWidth = ctx.measureText(text).width;
    const pillPad = 3;
    const labelYOffset = below ? -(pillPad * 2 + fontSize) : fontSize * 1.5;
    const pillX = ox - pillPad;
    const pillY = oy - labelYOffset - fontSize - pillPad;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.beginPath();
    if (ctx.roundRect) {
        ctx.roundRect(pillX, pillY, textWidth + pillPad * 2, fontSize + pillPad * 2, 3);
    } else {
        ctx.rect(pillX, pillY, textWidth + pillPad * 2, fontSize + pillPad * 2);
    }
    ctx.fill();
    // Node names keep clear of the pill (`placeNodeName`).
    if (avoid) {
        const at = avoidUp(avoid, cp.x, cp.y);
        avoid.boxes.push({ owner: null, u0: at.u + pillX - ox, u1: at.u + pillX - ox + textWidth + pillPad * 2,
            v0: at.v + pillY - oy, v1: at.v + pillY - oy + fontSize + pillPad * 2 });
    }

    ctx.fillStyle = color;
    ctx.fillText(text, ox, oy - labelYOffset);

    ctx.restore();
}

/** The 2D pose check's mark colors: amber for an uncommon pose, red for an outlier. */
export const POSE_FLAG_COLORS = { uncommon: '#ffb300', outlier: '#ff3b30' };

/**
 * The 2D pose check's mark on one prediction (pose/pose-check.js, after Track
 * All): a "?" badge at the corner of an uncommon pose's box, and for an outlier
 * an "✕" badge on a dashed red box around it.
 * The badge is sized in screen pixels and drawn upright however the view is
 * rotated, like a name label; the box is pinned to the animal. It sits at the
 * box's BOTTOM-right corner: the name label is drawn above the skeleton, and a
 * badge at the top corner covered it.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {Object} inst  the Instance (its visible nodes set the box)
 * @param {number} cls   1 = uncommon, 2 = outlier (anything else draws nothing)
 * @param {Object} options  render options: video/canvas size, labelDisplayScale, labelRotation
 */
export function drawPoseFlag(ctx, inst, cls, options) {
    if (!(cls === 1 || cls === 2) || !inst || !(inst.numNodes > 0)) return;
    var cw = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    var ch = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;
    var toCanvas = makeVideoToCanvasTransform(options.videoWidth || cw, options.videoHeight || ch, cw, ch);
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (var k = 0; k < inst.numNodes; k++) {
        var x = inst.getX(k), y = inst.getY(k);
        if (!(x === x && y === y)) continue;
        var cp = toCanvas(x, y);
        if (cp.x < x0) x0 = cp.x; if (cp.x > x1) x1 = cp.x;
        if (cp.y < y0) y0 = cp.y; if (cp.y > y1) y1 = cp.y;
    }
    if (!(x1 >= x0)) return;
    var px = resolveLabelDisplayScale(ctx, cw, options);   // backing pixels per CSS pixel
    var color = cls === 2 ? POSE_FLAG_COLORS.outlier : POSE_FLAG_COLORS.uncommon;
    var pad = 4 * px;
    ctx.save();
    if (cls === 2) {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5 * px;
        ctx.setLineDash([5 * px, 4 * px]);
        ctx.strokeRect(x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad);
        ctx.setLineDash([]);
    }
    var r = 7 * px, ax = x1 + pad, ay = y1 + pad;
    var rad = uprightLabelRadians(options);
    beginUprightFrame(ctx, rad, ax, ay);
    var ox = uprightOriginX(rad, ax), oy = uprightOriginY(rad, ay);
    ctx.beginPath();
    ctx.arc(ox, oy, r, 0, 2 * Math.PI);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.5 * px;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.75)';
    ctx.stroke();
    ctx.fillStyle = '#000000';
    ctx.font = 'bold ' + Math.round(11 * px) + 'px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(cls === 2 ? '✕' : '?', ox, oy + 0.5 * px);
    ctx.restore();
    ctx.restore();
}

/**
 * The identity a LINKED instance's label should name, resolved in the same two
 * steps `getGroupColor` uses so the pill's text and its color can never name
 * different animals:
 *
 *   1. the per-frame `frameIdentityMap` entry for this (camera, trackIdx);
 *   2. failing that, the parent group's own `identityId`.
 *
 * Only the COLOR path had step 2. A group that has an identity but no per-frame
 * entry yet — which is every group made with the Group button, since
 * `createGroupFromUnlinked` sets `identityId` without writing the map — was
 * therefore drawn in the identity's color under the raw TRACK name: "track_1",
 * in green-for-id_1.
 *
 * @returns {Object|null} the Identity, or null when there is none to name (the
 *   caller then falls back to the track name, as it always did)
 */
function resolveLabelIdentity(session, instance, group, cameraName, frameIdx) {
    if (!session || !instance) return null;
    var ident = session.getIdentityForTrack
        ? session.getIdentityForTrack(instance.trackIdx, cameraName, frameIdx)
        : null;
    if (ident) return ident;
    if (group && group.identityId != null && group.identityId >= 0 && session.getIdentity) {
        return session.getIdentity(group.identityId) || null;
    }
    return null;
}

/**
 * The name to print on one instance's pill — the TEXT counterpart of
 * `getInstanceColor`, and deliberately resolved in the same order so the two
 * can never name different animals:
 *
 *   1. ID mode, tracked   -> the per-frame `frameIdentityMap` identity.
 *   2. ID mode, TRACKLESS -> the identity retained on the instance
 *      (`Instance.identityId`, written by `unlinkGroup` — the map cannot key a
 *      null track; luc3d #201). `getInstanceColor` already colors from this,
 *      so omitting it here would paint an identity color under a track name.
 *   3. Otherwise the raw track name, matching `drawInstanceLabels`' fallback
 *      (including `'Track N'` for a trackIdx with no entry in `session.tracks`).
 *
 * An explicit "no identity" per-frame marker resolves to `null` at step 1 and
 * falls through to the track name — the same thing the linked-instance label
 * path does, so ungrouping doesn't change it either.
 *
 * @returns {string|null} null only when there is genuinely nothing to name
 *   (no track AND no identity) — the caller draws no pill at all rather than
 *   inventing a positional index that means nothing to the user.
 */
export function getInstanceLabelName(instance, session, cameraName, useIdentity, frameIdx) {
    if (!instance) return null;
    if (useIdentity && session) {
        var ident = null;
        if (instance.trackIdx != null && session.getIdentityForTrack) {
            ident = session.getIdentityForTrack(instance.trackIdx, cameraName, frameIdx);
        } else if (instance.trackIdx == null && session.getIdentity &&
                   instance.identityId != null && instance.identityId >= 0) {
            ident = session.getIdentity(instance.identityId);
        }
        if (ident && ident.name) return ident.name;
    }
    if (instance.trackIdx == null) return null;
    var tracks = session && session.tracks ? session.tracks : null;
    return (tracks && tracks[instance.trackIdx]) || ('Track ' + instance.trackIdx);
}

/**
 * Draw track name and node name labels near instances.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {Instance[]} instances - Array of Instance objects for a camera view
 * @param {Object} skeleton - Skeleton with .nodes
 * @param {string} viewName - Camera / view name
 * @param {Object} [options]
 * @param {string[]} [options.trackNames]     - Track name strings indexed by trackIdx
 * @param {string[]} [options.nameByIndex]    - Per-instance names, indexed like
 *   `instances`. Wins over `trackNames` where set. Use this whenever the name
 *   is a property of the INSTANCE (an identity) rather than of its track.
 * @param {string[]} [options.colorByIndex]   - Per-instance label colors, same
 *   indexing and precedence as `nameByIndex`.
 * @param {number}   [options.selectedInstanceIdx] - Index of the selected instance (for node labels), or -1
 * @param {number}   [options.nodeSize]       - Base node radius (video px, default 4)
 * @param {number}   [options.videoWidth]
 * @param {number}   [options.videoHeight]
 * @param {number}   [options.canvasWidth]
 * @param {number}   [options.canvasHeight]
 */
export function drawInstanceLabels(ctx, instances, skeleton, viewName, options) {
    options = options || {};
    if (!instances || instances.length === 0) return;

    const trackNames = options.trackNames || [];
    // Per-instance overrides, indexed the same as `instances`. `trackNames` /
    // `trackColors` are keyed by trackIdx, which CANNOT express two instances
    // in one view that share a trackIdx — a real state the raw per-camera
    // tracker produces (see `getGroupColor`'s writtenThisFrame note, and the
    // dup-index handling in `drawUnlinkedInstances`) — nor a trackless one,
    // whose `null` key silently collapses every trackless instance onto one
    // entry. The color path already tells such instances apart per instance;
    // these let the label path do the same instead of last-write-wins.
    const nameByIndex = options.nameByIndex || null;
    const colorByIndex = options.colorByIndex || null;
    const selectedInstanceIdx = options.selectedInstanceIdx != null ? options.selectedInstanceIdx : -1;
    const baseNodeSize = options.nodeSize != null ? options.nodeSize : 4;
    const baseLabelSize = options.labelSize != null ? options.labelSize : 11;

    const vw = options.videoWidth;
    const vh = options.videoHeight;
    const cw = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    const ch = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;

    const needsTransform = vw != null && vh != null;
    const toCanvas = needsTransform
        ? makeVideoToCanvasTransform(vw, vh, cw, ch)
        : null;
    const scale = toCanvas ? toCanvas.scale : 1;

    // Screen-relative label sizing
    const displayScale = resolveLabelDisplayScale(ctx, cw, options);
    const adjustedLabelSize = Math.round(baseLabelSize * displayScale);

    // Keep label text horizontal on screen for a rotated view (issue #162).
    const labelRotationDeg = options.labelRotation || 0;
    const uprightRad = uprightLabelRadians(options);

    const nodeSize = baseNodeSize;

    ctx.save();

    for (let instIdx = 0; instIdx < instances.length; instIdx++) {
        const inst = instances[instIdx];
        if (inst.numNodes === 0) continue;

        // Find first non-null point for track label placement
        let firstCp = null;
        for (let i = 0; i < inst.numNodes; i++) {
            if (!inst.hasPoint(i)) continue;
            const px = inst.getX(i), py = inst.getY(i);
            firstCp = toCanvas ? toCanvas(px, py) : { x: px, y: py };
            break;
        }

        if (!firstCp) continue;

        // Draw track name label. `nameByIndex`/`colorByIndex` are PER-INSTANCE
        // and win over the trackIdx-keyed maps — see the option docs above.
        var trackColors = options.trackColors || null;
        const trackName = (nameByIndex && nameByIndex[instIdx])
            ? nameByIndex[instIdx]
            : (inst.trackIdx != null && trackNames[inst.trackIdx]
                ? trackNames[inst.trackIdx]
                : ('Track ' + (inst.trackIdx != null ? inst.trackIdx : instIdx)));
        const color = (colorByIndex && colorByIndex[instIdx])
            ? colorByIndex[instIdx]
            : ((trackColors && trackColors[inst.trackIdx])
                ? trackColors[inst.trackIdx]
                : (options.color || getTrackColor(inst.trackIdx != null ? inst.trackIdx : instIdx)));

        var fontSize = adjustedLabelSize;
        if (fontSize <= 0) continue; // label size 0 = hidden
        var pillPts = new Array(inst.numNodes);
        for (let n = 0; n < inst.numNodes; n++) {
            if (!inst.hasPoint(n)) { pillPts[n] = null; continue; }
            pillPts[n] = toCanvas ? toCanvas(inst.getX(n), inst.getY(n)) : { x: inst.getX(n), y: inst.getY(n) };
        }
        drawNamePill(ctx, poseNamePillAnchor(pillPts, uprightRad, poseNamePillPad(nodeSize, fontSize)) || firstCp,
            trackName, color, fontSize, uprightRad, true,
            Array.isArray(options.nameLayer) ? options.nameLayer.avoid || null : null);

        // Draw node name labels for the selected instance
        if (instIdx === selectedInstanceIdx && skeleton && skeleton.nodes) {
            var nodeFontSize = adjustedLabelSize;
            if (nodeFontSize <= 0) continue;
            ctx.font = nodeFontSize + 'px sans-serif';
            ctx.fillStyle = '#ffffff';
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
            ctx.lineWidth = Math.max(1, Math.round(nodeFontSize * 0.15));
            ctx.textBaseline = 'bottom';
            ctx.textAlign = 'left';
            // Build canvasPoints for label offset computation
            var instCanvasPoints = new Array(inst.numNodes);
            for (let n = 0; n < inst.numNodes; n++) {
                if (!inst.hasPoint(n)) { instCanvasPoints[n] = null; continue; }
                const npx = inst.getX(n), npy = inst.getY(n);
                instCanvasPoints[n] = toCanvas ? toCanvas(npx, npy) : { x: npx, y: npy };
            }
            var instNulled = inst.nulledNodes || null;
            for (let n = 0; n < inst.numNodes; n++) {
                var cp = instCanvasPoints[n];
                if (!cp) continue;
                const nodeName = typeof skeleton.nodes[n] === 'string'
                    ? skeleton.nodes[n]
                    : (skeleton.nodes[n] && skeleton.nodes[n].name ? skeleton.nodes[n].name : '');
                if (nodeName) {
                    var isNodeNulled = instNulled && instNulled.has(n);
                    if (isNodeNulled) {
                        ctx.globalAlpha = 0.4;
                        ctx.fillStyle = '#888888';
                        ctx.strokeStyle = 'rgba(0, 0, 0, 0.4)';
                    } else {
                        ctx.globalAlpha = 1.0;
                        ctx.fillStyle = '#ffffff';
                        ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
                    }
                    var loff = computeLabelOffset(n, instCanvasPoints, skeleton, nodeName,
                                                  nodeFontSize, ctx, labelRotationDeg,
                                                  nodeNameClearance(nodeSize, nodeFontSize));
                    beginUprightFrame(ctx, uprightRad, cp.x, cp.y);
                    var lx = uprightOriginX(uprightRad, cp.x) + loff.dx;
                    var ly = uprightOriginY(uprightRad, cp.y) + loff.dy;
                    ctx.strokeText(nodeName, lx, ly);
                    ctx.fillText(nodeName, lx, ly);
                    ctx.restore();
                }
            }
            ctx.globalAlpha = 1.0;
        }
    }

    ctx.restore();
}

/**
 * Draw a small type-indicator badge near an instance.
 *   - 'predicted': small "P" badge
 *   - 'user': small "U" badge
 *   - If instance.modified is true: small "*" indicator appended
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {(number[]|null)[]} points - Instance points in video coords
 * @param {string} type - 'predicted' or 'user'
 * @param {Object} [options]
 * @param {boolean} [options.modified]    - Whether the instance has been modified
 * @param {string}  [options.color]       - Track color
 * @param {number}  [options.nodeSize]    - Base node radius (video px, default 4)
 * @param {number}  [options.videoWidth]
 * @param {number}  [options.videoHeight]
 * @param {number}  [options.canvasWidth]
 * @param {number}  [options.canvasHeight]
 */
export function drawInstanceTypeIndicator(ctx, points, type, options) {
    options = options || {};
    if (!points || points.length === 0) return;

    const modified = !!options.modified;
    const baseNodeSize = options.nodeSize != null ? options.nodeSize : 4;

    const vw = options.videoWidth;
    const vh = options.videoHeight;
    const cw = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    const ch = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;

    const needsTransform = vw != null && vh != null;
    const toCanvas = needsTransform
        ? makeVideoToCanvasTransform(vw, vh, cw, ch)
        : null;
    const scale = toCanvas ? toCanvas.scale : 1;

    const nodeSize = baseNodeSize * scale;

    // Find the topmost, leftmost non-null point for badge placement
    let anchorCp = null;
    let bestY = Infinity;
    for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        if (pt == null) continue;
        let cp;
        if (toCanvas) {
            cp = toCanvas(pt[0], pt[1]);
        } else {
            cp = { x: pt[0], y: pt[1] };
        }
        if (cp.y < bestY) {
            bestY = cp.y;
            anchorCp = cp;
        }
    }
    if (!anchorCp) return;

    ctx.save();

    let badgeText = type === 'predicted' ? 'P' : 'U';
    if (modified) badgeText += '*';

    const fontSize = Math.round(9 * scale);
    ctx.font = 'bold ' + fontSize + 'px sans-serif';
    const textW = ctx.measureText(badgeText).width;
    const pad = 2 * scale;
    const badgeW = textW + pad * 2;
    const badgeH = fontSize + pad * 2;
    const badgeX = anchorCp.x + nodeSize + 2 * scale;
    const badgeY = anchorCp.y - badgeH;

    // Badge background
    const bgColor = type === 'predicted' ? 'rgba(168, 85, 247, 0.7)' : 'rgba(6, 182, 212, 0.7)';
    ctx.fillStyle = bgColor;
    ctx.beginPath();
    if (ctx.roundRect) {
        ctx.roundRect(badgeX, badgeY, badgeW, badgeH, 2);
    } else {
        ctx.rect(badgeX, badgeY, badgeW, badgeH);
    }
    ctx.fill();

    // Badge text
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'top';
    ctx.fillText(badgeText, badgeX + pad, badgeY + pad);

    ctx.restore();
}

// ============================================
// Unlinked instance rendering
// ============================================

/** How much thicker a selected-for-grouping ungrouped pose's lines are. */
export const ASSIGN_SELECTED_EDGE_SCALE = 2;

/**
 * Draw unlinked instances with a visually distinct style:
 *   - Dashed skeleton edges
 *   - Semi-transparent nodes
 *   - "?" badge to indicate unlinked status
 *   - Selected for grouping: the whole pose in the assignment colour (amber),
 *     opaque, its lines `ASSIGN_SELECTED_EDGE_SCALE` times as thick, and no
 *     ring round its nodes (removed at the owner's request: the rings covered
 *     what was around each node; the thicker lines are the owner's choice in
 *     their place, so amber-like track colours still show the selection)
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {UnlinkedInstance[]} unlinkedInstances - Array of UnlinkedInstance objects
 * @param {Object} skeleton - Skeleton with .nodes and .edges
 * @param {Object} [options]
 * @param {number}   [options.nodeSize]
 * @param {number}   [options.lineWidth]
 * @param {number}   [options.videoWidth]
 * @param {number}   [options.videoHeight]
 * @param {number}   [options.canvasWidth]
 * @param {number}   [options.canvasHeight]
 * @param {number[]} [options.assignmentSelectedIds] - IDs of unlinked instances selected for assignment
 * @param {string}   [options.assignmentColor] - Color for assignment selection highlight
 * @param {string}   [options.typeFilter] - If set, only draw instances matching this type ('user' or 'predicted')
 * @param {boolean}  [options.showUnlinkedBadge=true] - Draw the "?" badge. Set false
 *   to keep the unlinked STYLING (dashed edges, reduced opacity) without the
 *   editing affordance — used by the overlay video export.
 */
export function drawUnlinkedInstances(ctx, unlinkedInstances, skeleton, options) {
    options = options || {};
    if (!unlinkedInstances || unlinkedInstances.length === 0) return;

    const baseNodeSize = options.nodeSize != null ? options.nodeSize : 4;
    const baseLineWidth = options.lineWidth != null ? options.lineWidth : 2;
    const baseLabelSize = options.labelSize != null ? options.labelSize : 11;
    const showLabels = options.showLabels !== false; // default true for unlinked
    // See `drawSkeleton`'s `labelHits`.
    const ulLabelHits = Array.isArray(options.labelHits) ? options.labelHits : null;
    // See `drawSkeleton`'s `nameAvoid`.
    const ulAvoid = Array.isArray(options.nameLayer) ? options.nameLayer.avoid || null : null;
    const assignmentSelectedIds = options.assignmentSelectedIds || [];
    const assignmentColor = options.assignmentColor || '#fbbf24';
    const ulColorByIdentity = !!options.colorByIdentity;
    const ulSession = options.session || null;
    const ulFrameIdx = options.frameIdx != null ? options.frameIdx : null;
    // Plumbed from `InteractionManager.selectedUnlinked` but deliberately not
    // drawn: clicking an unlinked instance always adds it to
    // `assignmentSelection` too, so its amber colour already marks it, and
    // `addToAssignmentSelection`'s toggle-off now clears both together. Kept as
    // the hook for ever distinguishing the PRIMARY (Delete-target) selection
    // from the rest of a multi-camera selection.
    const selectedUnlinkedId = options.selectedUnlinkedId || null;  // eslint-disable-line no-unused-vars
    const predictedRender = options.predictedRender || null;
    // Defaults TRUE: the live app relies on this badge, so only a caller that
    // explicitly opts out (the overlay video export) loses it.
    const showUnlinkedBadge = options.showUnlinkedBadge !== false;

    const vw = options.videoWidth;
    const vh = options.videoHeight;
    const cw = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    const ch = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;

    const needsTransform = vw != null && vh != null;
    const toCanvas = needsTransform
        ? makeVideoToCanvasTransform(vw, vh, cw, ch)
        : null;
    const scale = toCanvas ? toCanvas.scale : 1;

    // Screen-relative label sizing
    const displayScale = resolveLabelDisplayScale(ctx, cw, options);
    const adjustedLabelSize = Math.round(baseLabelSize * displayScale);

    // Keep label text horizontal on screen for a rotated view (issue #162).
    const labelRotationDeg = options.labelRotation || 0;
    const uprightRad = uprightLabelRadians(options);

    const nodeSize = baseNodeSize;
    const lineWidth = baseLineWidth;

    const typeFilter = options.typeFilter || null;

    // Same-trackIdx collision among UNLINKED instances: unlike linked/grouped
    // instances (which have a `group.identityId` fallback — see getGroupColor
    // — for the analogous collision `commitTrackedFrame`'s writtenThisFrame
    // guard flags), an unlinked instance has no group and no identity at all,
    // so `getInstanceColor` colors it purely by its raw per-camera `trackIdx`
    // — a property of the raw prediction data itself, not something LUCID's
    // tracker assigns. Two DIFFERENT unlinked instances in the same (camera,
    // frame) can legitimately share that raw trackIdx (upstream tracking
    // ambiguity, most common early in a video before per-camera track
    // numbering has settled) and would otherwise render as the exact same
    // color with nothing to tell them apart. Give every occurrence after the
    // first a brightness-shifted variant of the shared base color so they
    // stay visually distinct — computed over the type-filtered set actually
    // drawn together in this call, not the whole unfiltered array.
    // (`unlinkedDupIndices` / `unlinkedBaseColor`, shared with the node tooltip.)
    var dupIndexByInstance = unlinkedDupIndices(unlinkedInstances, typeFilter);

    for (let u = 0; u < unlinkedInstances.length; u++) {
        const ul = unlinkedInstances[u];
        const instance = ul.instance;
        const nUlPts = instance.numNodes;
        if (nUlPts === 0) continue;

        // Filter by type if typeFilter is set
        const instType = instance.type || 'user';
        if (typeFilter && instType !== typeFilter) continue;

        // Use per-type render options for predicted instances
        const isPredicted = instance.type === 'predicted';
        const instNodeSize = isPredicted && predictedRender ? (predictedRender.nodeSize || nodeSize) : nodeSize;
        const instLineWidth = isPredicted && predictedRender ? (predictedRender.lineWidth || lineWidth) : lineWidth;
        const instNodeShape = isPredicted && predictedRender
            ? (predictedRender.nodeStyle || 'circle')
            : (options.nodeStyle || 'circle');

        const isAssignSelected = assignmentSelectedIds.indexOf(ul.id) >= 0;
        const isSelected = isAssignSelected;
        var baseTrackColor = unlinkedBaseColor(instance, dupIndexByInstance.get(instance) || 0,
            ulSession, ul.cameraName, ulColorByIdentity, ulFrameIdx);
        const color = isAssignSelected ? assignmentColor : (isPredicted ? desaturateColor(baseTrackColor, 0.15) : baseTrackColor);
        const ulEdgeColor = isPredicted && !isAssignSelected ? desaturateColor(baseTrackColor, 0.3) : color;
        // While another pose is selected this one is dimmed (`dimOthers`),
        // so the selected pose stands out by its nodes, lines and names.
        const alpha = isSelected ? 0.95
            : Math.min(isPredicted ? 0.8 : 0.5, options.dimOthers ? DIMMED_POSE_ALPHA : 1);
        const ulNameColor = isSelected ? selectedNameColor(color) : '#ffffff';
        const ulNameAlpha = !isSelected && options.dimOthers ? DIMMED_NAME_ALPHA : 1.0;

        // Pre-compute canvas positions
        const canvasPoints = new Array(nUlPts);
        for (let i = 0; i < nUlPts; i++) {
            if (!instance.hasPoint(i)) { canvasPoints[i] = null; continue; }
            const upx = instance.getX(i), upy = instance.getY(i);
            canvasPoints[i] = toCanvas ? toCanvas(upx, upy) : { x: upx, y: upy };
        }

        const nulledNodes = instance.nulledNodes || null;
        if (ulAvoid) {
            const ulEdgeW = isSelected ? instLineWidth * ASSIGN_SELECTED_EDGE_SCALE : instLineWidth;
            registerPoseObstacles(ulAvoid, instance, canvasPoints, skeleton.edges,
                nodeNameClearance(instNodeSize, adjustedLabelSize), ulEdgeW / 2 + 1);
        }

        ctx.save();
        ctx.globalAlpha = alpha;

        // Edges with per-type line style
        if (skeleton.edges) {
            const instLineStyle = isPredicted && predictedRender && predictedRender.lineStyle
                ? predictedRender.lineStyle : (options.lineStyle || 'dashed');
            const instDashPattern = getLineDashPattern(instLineStyle);
            const instWedgeHalf = instLineStyle === 'wedge' ? wedgeHalfWidth(instNodeSize) : 0;
            drawSymmetryEdges(ctx, canvasPoints, nulledNodes, options);
            // Selected for grouping: lines twice as thick, as well as amber
            // and opaque, so the selection shows on an amber-like track
            // colour too, without circling the nodes.
            ctx.lineWidth = isSelected ? instLineWidth * ASSIGN_SELECTED_EDGE_SCALE : instLineWidth;
            ctx.lineCap = 'round';
            if (instDashPattern.length) ctx.setLineDash(instDashPattern);
            // Two-pass: normal edges, then grayed (nulled) edges
            for (var ePass = 0; ePass < 2; ePass++) {
                ctx.beginPath();
                var hasEdgeStrokes = false;
                for (let i = 0; i < skeleton.edges.length; i++) {
                    const edge = skeleton.edges[i];
                    const src = canvasPoints[edge[0]];
                    const dst = canvasPoints[edge[1]];
                    if (!src || !dst) continue;
                    var srcNulled = nulledNodes && nulledNodes.has(edge[0]);
                    var dstNulled = nulledNodes && nulledNodes.has(edge[1]);
                    var edgeGray = srcNulled || dstNulled;
                    if (ePass === 0 && !edgeGray) {
                        traceEdge(ctx, src, dst, instWedgeHalf);
                        hasEdgeStrokes = true;
                    } else if (ePass === 1 && edgeGray) {
                        traceEdge(ctx, src, dst, instWedgeHalf);
                        hasEdgeStrokes = true;
                    }
                }
                if (hasEdgeStrokes) {
                    if (ePass === 0) {
                        ctx.strokeStyle = ulEdgeColor;
                    } else {
                        ctx.strokeStyle = '#888888';
                        ctx.globalAlpha = alpha * 0.4;
                    }
                    paintEdges(ctx, instWedgeHalf);
                    if (ePass === 1) ctx.globalAlpha = alpha;
                }
            }
            if (instDashPattern.length) ctx.setLineDash([]);
        }

        // Normal nodes
        for (let i = 0; i < canvasPoints.length; i++) {
            const cp = canvasPoints[i];
            if (!cp) continue;
            if (nulledNodes && nulledNodes.has(i)) continue;
            drawNodeShape(ctx, cp.x, cp.y, instNodeShape, instNodeSize, poseNodeColor(color));
        }
        // Grayed-out (nulled) nodes
        if (nulledNodes && nulledNodes.size > 0) {
            ctx.globalAlpha = alpha * 0.55;
            for (const ni of nulledNodes) {
                const cp = canvasPoints[ni];
                if (!cp) continue;
                drawNodeShape(ctx, cp.x, cp.y, instNodeShape, instNodeSize, '#999999');
            }
            ctx.globalAlpha = alpha;
        }

        // "?" badge near the first visible point. Suppressible because it is an
        // EDITING affordance — it flags "this needs assigning", which is noise in
        // a rendered video where nobody can act on it. The dashed edges and the
        // lower opacity still distinguish unlinked instances without it.
        let anchorCp = null;
        for (let i = 0; i < canvasPoints.length; i++) {
            if (canvasPoints[i]) { anchorCp = canvasPoints[i]; break; }
        }
        if (anchorCp && showUnlinkedBadge) {
            const badgeSize = 10;
            ctx.globalAlpha = 0.9;
            // Inside the upright frame the disc keeps the same screen position
            // relative to the instance at every rotation (it is a circle, so it
            // is the POSITION the frame is buying here, not the shape) and the
            // "?" stays the right way up inside it.
            beginUprightFrame(ctx, uprightRad, anchorCp.x, anchorCp.y);
            const bx = uprightOriginX(uprightRad, anchorCp.x) - instNodeSize * 2;
            const by = uprightOriginY(uprightRad, anchorCp.y) - instNodeSize * 2;
            ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
            ctx.beginPath();
            ctx.arc(bx, by, badgeSize, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#fbbf24';
            ctx.font = 'bold ' + badgeSize + 'px sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('?', bx, by);
            ctx.restore();
        }

        // Track / identity NAME pill — the same label, at the same anchor, that
        // `drawInstanceLabels` gives a LINKED instance. Without it, ungrouping an
        // animal to correct one view's ID (the whole reason to ungroup — luc3d
        // #201) silently erased its "track_1"/"id_1" name from the video, leaving
        // the user no way to tell which detached detection matched which
        // Ungrouped Instances row. Nothing about the DATA changes across an
        // ungroup: `unlinkGroup` keeps `trackIdx` and retains the identity, so
        // the name was always resolvable — only the drawing was missing.
        //
        // Gated exactly like the linked counterparts so the two states can't
        // diverge: user instances follow the Visibility panel's "show labels"
        // (section 4a), predicted ones appear only in ID mode (section 3a,
        // which is ungated by showLabels — an identity is the point there).
        if (anchorCp && (isPredicted ? ulColorByIdentity : showLabels)) {
            var ulName = getInstanceLabelName(instance, ulSession, ul.cameraName,
                                              ulColorByIdentity, ulFrameIdx);
            if (ulName) {
                ctx.globalAlpha = 1.0;
                drawNamePill(ctx,
                    poseNamePillAnchor(canvasPoints, uprightRad, poseNamePillPad(instNodeSize, adjustedLabelSize)) || anchorCp,
                    ulName, color, adjustedLabelSize, uprightRad, true, ulAvoid);
                ctx.globalAlpha = alpha;
            }
        }

        // Node name labels (never for predicted instances); on top of every
        // pose through `options.nameLayer`, as in `drawSkeleton`.
        const paintUlNames = (fontSize) => {
            ctx.save();
            ctx.globalAlpha = ulNameAlpha;
            ctx.fillStyle = ulNameColor;
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
            if (fontSize > 0) {
                ctx.lineWidth = Math.max(1, Math.round(fontSize * 0.15));
                ctx.font = 'bold ' + fontSize + 'px sans-serif';
                ctx.textBaseline = 'bottom';
                ctx.textAlign = 'left';
                for (var li = 0; li < canvasPoints.length; li++) {
                    var lp = canvasPoints[li];
                    if (!lp) continue;
                    var isLabelNulled = nulledNodes && nulledNodes.has(li);
                    var node2 = skeleton.nodes ? skeleton.nodes[li] : undefined;
                    var lname = typeof node2 === 'string' ? node2 : (node2 && node2.name ? node2.name : 'node_' + li);
                    var ulStyle = nodeNameStyle(instance, li, isLabelNulled, ulNameColor);
                    ctx.font = ulStyle.font + ' ' + fontSize + 'px sans-serif';
                    var labelOff2 = placeNodeName(ulAvoid, instance, li, canvasPoints, skeleton, lname,
                                                  fontSize, ctx, labelRotationDeg,
                                                  nodeNameClearance(instNodeSize, fontSize));
                    ctx.fillStyle = ulStyle.color;
                    if (ulStyle.hidden) {
                        ctx.globalAlpha = 0.4 * ulNameAlpha;
                        ctx.strokeStyle = 'rgba(0, 0, 0, 0.4)';
                    } else {
                        ctx.globalAlpha = ulNameAlpha;
                        ctx.strokeStyle = 'rgba(0, 0, 0, 0.8)';
                    }
                    beginUprightFrame(ctx, uprightRad, lp.x, lp.y);
                    var ltx = uprightOriginX(uprightRad, lp.x) + labelOff2.dx;
                    var lty = uprightOriginY(uprightRad, lp.y) + labelOff2.dy;
                    ctx.strokeText(lname, ltx, lty);
                    ctx.fillText(lname, ltx, lty);
                    ctx.restore();
                    if (ulLabelHits) {
                        ulLabelHits.push({ instance: instance, nodeIdx: li,
                            corners: labelCornerOffsets(labelOff2.dx, labelOff2.dy,
                                ctx.measureText(lname).width, fontSize, uprightRad, scale,
                                ctx.lineWidth) });
                    }
                }
            }
            ctx.restore();
        };
        if (showLabels && !isPredicted) {
            const fs = adjustedLabelSize;
            if (Array.isArray(options.nameLayer)) {
                const paint = () => paintUlNames(fs);
                paint.first = isSelected;
                options.nameLayer.push(paint);
            }
            else paintUlNames(fs);
        }

        ctx.restore();
    }
}

// ============================================
// Full frame overlay rendering
// ============================================

/**
 * Draw all overlays for a single camera view at the current frame.
 *
 * @param {CanvasRenderingContext2D} ctx - Overlay canvas context
 * @param {string} viewName - Camera name (e.g. 'back', 'mid', 'side', 'top')
 * @param {Object} frameGroup - FrameGroup for the current frame; has per-camera
 *        instance arrays, e.g. frameGroup.instances[viewName] = [Instance, ...]
 * @param {Array}  instanceGroups - InstanceGroup[] for current frame; each has:
 *        .trackIdx, .reprojections[viewName] = [x,y][] or null, and
 *        .observedPoints[viewName] = [x,y][] or null (a DERIVED getter over
 *        .instances — allocates per access, so hoist it out of loops)
 * @param {Object} session - Session object with .cameras, .skeleton
 * @param {Object} [options]
 * @param {boolean} [options.showDetected]    - Show original 2D detections (default true)
 * @param {boolean} [options.showReprojected] - Show reprojected from 3D (default true)
 * @param {boolean} [options.showErrors]      - Show error vectors (default true)
 * @param {number}  [options.nodeSize]        - Node radius in video px (default 4)
 * @param {number}  [options.lineWidth]       - Edge width in video px (default 2)
 * @param {number}  [options.videoWidth]      - Original video width
 * @param {number}  [options.videoHeight]     - Original video height
 * @param {number}  [options.canvasWidth]     - Override canvas width
 * @param {number}  [options.canvasHeight]    - Override canvas height
 * @param {boolean} [options.showLabels]      - Show node labels (default false)
 * @param {boolean} [options.showLegend]      - Show legend (default true)
 * @param {Object|null}  [options.selectedInstanceGroup] - Currently selected InstanceGroup, or null
 * @param {Object|null}  [options.hoveredNode]           - { viewName, instanceGroupIdx, nodeIdx } or null
 * @param {Object|null}  [options.dragInfo]              - { viewName, nodeIdx, currentPos } or null
 * @param {UnlinkedInstance[]} [options.unlinkedInstances] - Unlinked instances for this view
 * @param {number[]}    [options.assignmentSelectedIds]  - IDs of unlinked instances selected for assignment
 * @param {boolean}     [options.assignmentMode]         - Whether assignment mode is active
 */
/**
 * Node-trail shades — how far a trail's color departs from its track's, so the
 * skeleton on the current frame stands apart from the history behind it (SLEAP
 * 1.4's View ▸ Trail Shade: Dark ×0.6 / Normal / Light). Picked from the Tracks
 * ▸ Node Trails submenu or the toolbar's Trails button, and in the overlay-video
 * export. `amount` < 0 darkens (the RGB channels are scaled by 1 + amount,
 * SLEAP's multiply), > 0 lightens by blending toward white — SLEAP's ×1.25 does
 * nothing to a channel already at 255, which is most of TRACK_COLORS. 'normal'
 * is the track's own color, the look trails had before shades existed.
 */
export const TRAIL_SHADES = [
    { key: 'veryDark', name: 'Very dark', amount: -0.65 },
    { key: 'dark', name: 'Dark', amount: -0.4 },
    { key: 'normal', name: 'Normal', amount: 0 },
    { key: 'light', name: 'Light', amount: 0.4 },
    { key: 'veryLight', name: 'Very light', amount: 0.7 },
];

/**
 * The shade a trail is drawn in until the user picks another — and for a
 * missing or unknown key. Dark: at Normal the newest segment is the track's own
 * color, so it reads as part of the current skeleton.
 */
export const DEFAULT_TRAIL_SHADE = 'dark';

/**
 * The shade a pose's NODES are drawn in, against its lines in the pose's own
 * colour, so nodes stand out from edges: the same 'dark' shade as the default
 * node trail and the reprojections' "Dark" node colour (`trailColor`). Used
 * for labelled poses, predictions and ungrouped poses; reprojections keep
 * their own Node Color setting.
 */
export const POSE_NODE_SHADE = 'dark';

/**
 * While a pose is selected every other pose is drawn at this opacity, and its
 * names at `DIMMED_NAME_ALPHA`, so the selected pose's nodes, lines and names
 * stand out without changing its colours (the owner chose this over bigger
 * nodes or a border). Nothing selected: nothing is dimmed.
 */
export const DIMMED_POSE_ALPHA = 0.4;
export const DIMMED_NAME_ALPHA = 0.6;

/**
 * Node-name colours of a user pose, SLEAP 1.6.5's (`QtNodeLabel`): a node the
 * user has touched, one not yet touched, and one hidden.
 */
export const NODE_NAME_TOUCHED = '#50c29f';     // QColor(80, 194, 159)
export const NODE_NAME_UNTOUCHED = '#e82d20';   // QColor(232, 45, 32)
export const NODE_NAME_HIDDEN = '#808080';      // QColor(128, 128, 128)

/**
 * How node `k`'s name is painted: `{ color, font, hidden }` (`font` is the
 * weight and style before the size; `hidden` paints it faint). SLEAP 1.6.5's
 * `QtNodeLabel.adjustStyle` for a user pose: hidden (nulled, or placed and not
 * visible) grey bold italic, else not yet touched (`Instance.isUntouched`) red,
 * else touched green bold. The selection does not change it, as in SLEAP,
 * where a dashed box marks the selected pose. Any other pose (a reprojection;
 * a prediction shows no names, as in SLEAP) keeps `otherColor`, its hidden
 * nodes grey.
 * @param {Instance} instance @param {number} k @param {boolean} nulled
 * @param {string} otherColor
 */
export function nodeNameStyle(instance, k, nulled, otherColor) {
    if (instance && instance.type === 'user') {
        if (nulled || (typeof instance.isOccluded === 'function' && instance.isOccluded(k))) {
            return { color: NODE_NAME_HIDDEN, font: 'italic bold', hidden: true };
        }
        if (typeof instance.isUntouched === 'function' && instance.isUntouched(k)) {
            return { color: NODE_NAME_UNTOUCHED, font: 'normal', hidden: false };
        }
        return { color: NODE_NAME_TOUCHED, font: 'bold', hidden: false };
    }
    if (nulled) return { color: '#888888', font: 'bold', hidden: true };
    return { color: otherColor, font: 'bold', hidden: false };
}

/**
 * A selected reprojection's node names: a light tint of its colour (`hex` 60 %
 * of the way to white), with the same dark outline as every name, where every
 * other reprojection's are white. A user pose's names follow `nodeNameStyle`.
 */
export function selectedNameColor(hex) {
    return brightenColor(hex, 0.6);
}

/** A pose's node colour for its colour `hex`: `hex` in `POSE_NODE_SHADE`. */
export function poseNodeColor(hex) {
    return trailColor(hex, POSE_NODE_SHADE);
}

/** The TRAIL_SHADES entry named `key`, or null. */
export function trailShadeFor(key) {
    for (var i = 0; i < TRAIL_SHADES.length; i++) {
        if (TRAIL_SHADES[i].key === key) return TRAIL_SHADES[i];
    }
    return null;
}

// How much further an old trail segment moves than the newest one: at the far
// end, a dark or normal trail is darkened by up to this much more and a light
// one blended this much further toward white.
var TRAIL_AGE_SHIFT = 0.45;

function shadeTrailHex(hex, amount, age) {
    if (amount > 0) return brightenColor(hex, amount + (1 - amount) * TRAIL_AGE_SHIFT * age);
    return adjustColorBrightness(hex, (1 + amount) * (1 - TRAIL_AGE_SHIFT * age));
}

/**
 * A trail segment's color: the track color `hex` in shade `shadeKey`, moved
 * further the same way with `age` (0 = the newest segment, toward 1 = the
 * oldest), so a trail never fades back toward the track's own color. An
 * unknown `shadeKey` is DEFAULT_TRAIL_SHADE.
 * @param {string} hex - '#rrggbb'
 * @param {string} shadeKey - a TRAIL_SHADES key
 * @param {number} [age] - 0..1, default 0
 * @returns {string} '#rrggbb'
 */
export function trailColor(hex, shadeKey, age) {
    var shade = trailShadeFor(shadeKey) || trailShadeFor(DEFAULT_TRAIL_SHADE);
    return shadeTrailHex(hex, shade.amount, age || 0);
}

// All instances visible in `viewName` at a frame, LINKED and UNLINKED. Trails must
// cover unlinked instances: identities are inspected BEFORE cross-view linking, so
// pre-link (ungrouped) detections need trails too. Unlinked entries wrap the real
// Instance in `.instance`.
function trailViewInstances(fg, viewName) {
    var out = [];
    if (!fg) return out;
    var linked = fg.instances instanceof Map ? fg.instances.get(viewName)
        : (fg.instances ? fg.instances[viewName] : null);
    if (linked) for (var i = 0; i < linked.length; i++) out.push(linked[i]);
    var ul = fg.getUnlinkedInstances ? fg.getUnlinkedInstances(viewName) : null;
    if (ul) for (var j = 0; j < ul.length; j++) {
        var inst = ul[j] && ul[j].instance ? ul[j].instance : ul[j];
        if (inst) out.push(inst);
    }
    return out;
}

// Draw fading, shrinking node trails (issue #102 — mirrors SLEAP's
// TrackTrailOverlay). The trail window is the last `trailLength`+1 PRESENT frames
// up to and including `frameIdx` — like SLEAP's `labels.find(video,
// range(0,frame_idx+1))[-trail_length:]`: sparse-aware, and only reads frames
// already in `session.frameGroups` (no lazy-H5 fetch — the perf concern in #102).
// On a lazy project the window ends at the first frame that is not resident
// (see `trailWindowFrames`); the draw path hydrates it beforehand.
//
// Trails attach to the nodes the user is looking at: only displayed layers get
// them — User instances (`options.trailUser`), Predictions
// (`options.trailPredicted`), Reprojections (`options.trailReprojected`);
// `drawFrameOverlays` passes the toolbar's visibility for each, and an omitted
// one is on. There are two sets, drawn back to front like the skeletons:
//  - 2D trails follow a per-view `trackIdx` through the displayed User and
//    Predicted instances, linked and unlinked alike (identities are inspected
//    BEFORE cross-view linking, so pre-link detections need trails too). One
//    trail per track across both types, so a prediction corrected into a user
//    instance does not break it; where a frame has both, the user instance —
//    drawn on top — is the one followed.
//  - Reprojection trails follow a 3D group across frames by its identity
//    (`groupTrailKey`), through its reprojection into this view: the cached one
//    when there is one, else the group's 3D points projected through the
//    view's camera (`groupReprojection`) — never a re-triangulation.
// Every track/animal that appears anywhere in the window gets a trail —
// including ones that have VANISHED from the current frame, so a trail lingers
// and fades out instead of disappearing the instant its instance is gone.
// Each node's positions join into a polyline that, toward the past, thins and
// fades. Its newest segment is exactly as thick as that layer's skeleton edges
// (`options.lineWidth` / `predictedLineWidth` / `reprojLineWidth`), so a trail
// never looks heavier than the skeleton it belongs to. Each segment is colored
// by its track's color AT that frame, so an identity/color switch shows up as a
// color change along the trail — for reprojections the reprojection's own color
// (dimmed by `options.reprojBrightness`, like its skeleton), which also keeps
// the two sets apart when both are shown. That color is drawn in
// `options.trailShade` (a TRAIL_SHADES key, default DEFAULT_TRAIL_SHADE) and
// moves further from the track's color with age — darker, or for a light shade
// lighter (`trailColor`).
export function drawNodeTrails(ctx, viewName, session, frameIdx, options) {
    options = options || {};
    var trailLength = options.trailLength || 0;
    if (trailLength <= 0 || !session || frameIdx == null || !session.frameGroups) return;
    var showUser = options.trailUser !== false;
    var showPredicted = options.trailPredicted !== false;
    var showReproj = options.trailReprojected !== false;
    if (!showUser && !showPredicted && !showReproj) return;

    var windowIdx = trailWindowFrames(session.frameGroups, frameIdx, trailLength, !!session.lazyLoader);
    if (windowIdx.length < 2) return;                 // need at least one segment
    var W = windowIdx.length;

    var colorByIdentity = !!options.colorByIdentity;
    var userWidth = options.lineWidth != null ? options.lineWidth : 2;
    var predictedWidth = options.predictedLineWidth != null ? options.predictedLineWidth : userWidth;
    var reprojWidth = options.reprojLineWidth != null ? options.reprojLineWidth : userWidth;
    var reprojBrightness = options.reprojBrightness != null ? options.reprojBrightness : 0.5;

    // Per set and window frame (index 0 = current): key -> { inst, color,
    // width }, where `inst` is anything with numNodes / hasPoint / getX / getY.
    var reprojByFrame = [], twoDByFrame = [];
    var cams = null;
    if (showReproj && session.cameras) {
        cams = new Map();
        for (var ci = 0; ci < session.cameras.length; ci++) cams.set(session.cameras[ci].name, session.cameras[ci]);
    }
    for (var w = 0; w < W; w++) {
        var idx = windowIdx[w];
        var tm = new Map(), rm = new Map();
        if (showUser || showPredicted) {
            var insts = trailViewInstances(session.frameGroups.get(idx), viewName);
            for (var k = 0; k < insts.length; k++) {
                var inst = insts[k];
                if (inst.trackIdx == null) continue;
                var isPred = inst.type === 'predicted';
                if (isPred ? !showPredicted : !showUser) continue;
                var had = tm.get(inst.trackIdx);
                if (isPred && had && had.inst.type !== 'predicted') continue;   // the user instance wins
                tm.set(inst.trackIdx, {
                    inst: inst,
                    color: getInstanceColor(inst, session, viewName, colorByIdentity, idx),
                    width: isPred ? predictedWidth : userWidth,
                });
            }
        }
        if (showReproj && session.instanceGroups) {
            var groups = session.instanceGroups.get(idx);
            if (groups) for (var g = 0; g < groups.length; g++) {
                var group = groups[g];
                var key = groupTrailKey(group, session, viewName, idx);
                if (key == null) continue;
                var rp = groupReprojection(group, viewName, cams ? cams.get(viewName) : null);
                if (!rp) continue;
                var base = getGroupColor(group, session, colorByIdentity, idx, viewName);
                rm.set(key, {
                    inst: rp,
                    color: reprojBrightness < 1 ? adjustColorBrightness(base, reprojBrightness) : base,
                    width: reprojWidth,
                });
            }
        }
        twoDByFrame.push(tm); reprojByFrame.push(rm);
    }

    var toCanvas = makeVideoToCanvasTransform(
        options.videoWidth, options.videoHeight, options.canvasWidth, options.canvasHeight);
    var shade = trailShadeFor(options.trailShade) || trailShadeFor(DEFAULT_TRAIL_SHADE);

    // Style ramp per window index (0 = current). Older → thinner, more
    // transparent, and further from the track's color (`trailColor`). `t` runs
    // 1 (near) → ~0 (far). `ramp.taper` scales the edge width: exactly 1 at the
    // newest segment (k = 1), down to 1/(W-1) at the oldest.
    var ramp = { alpha: [], taper: [], age: [] };
    for (var k0 = 0; k0 < W; k0++) {
        var t0 = 1 - k0 / (W + 1);
        ramp.alpha.push(Math.max(0.1, 0.9 * t0));
        ramp.taper.push((W - k0) / (W - 1));
        ramp.age.push(1 - t0);
    }

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (showReproj) drawTrailLayer(ctx, reprojByFrame, W, toCanvas, ramp, shade.amount);
    if (showUser || showPredicted) drawTrailLayer(ctx, twoDByFrame, W, toCanvas, ramp, shade.amount);
    ctx.restore();
}

// One set of trails (2D or reprojections). `byFrame[k]` maps a track/animal key
// to its entry at window frame k (0 = current).
function drawTrailLayer(ctx, byFrame, W, toCanvas, ramp, shadeAmount) {
    var keys = new Set();
    byFrame.forEach(function (m) { m.forEach(function (_v, key) { keys.add(key); }); });
    keys.forEach(function (key) {
        // Historical, shaded and aged color per window frame for this key
        // (reused across nodes), and the width of the segment ending there: its
        // layer's edge weight, tapered with age. The floor keeps an old segment
        // visible, but never above the edge width itself. null / 0 where the
        // key is absent in that frame.
        var colAtK = [], widthAtK = [];
        var sample = null;
        for (var k = 0; k < W; k++) {
            var e = byFrame[k].get(key);
            if (e && !sample) sample = e.inst;
            colAtK.push(e ? shadeTrailHex(e.color, shadeAmount, ramp.age[k]) : null);
            widthAtK.push(e ? Math.max(Math.min(0.8, e.width), e.width * ramp.taper[k]) : 0);
        }
        if (!sample || sample.numNodes === 0) return;
        var N = sample.numNodes;

        // Canvas position of every node at every window frame (NaN = absent), so
        // each point is transformed once rather than once per segment end.
        var pts = new Float64Array(W * N * 2);
        for (var kp = 0; kp < W; kp++) {
            var ek = byFrame[kp].get(key);
            var ik = ek ? ek.inst : null;
            for (var np = 0; np < N; np++) {
                var o = (kp * N + np) * 2;
                if (ik && np < ik.numNodes && ik.hasPoint(np)) {
                    var c = toCanvas(ik.getX(np), ik.getY(np));
                    pts[o] = c.x; pts[o + 1] = c.y;
                } else {
                    pts[o] = NaN; pts[o + 1] = NaN;
                }
            }
        }

        // ONE path per age step: every node's segment newer(k-1) → older(k) has
        // the same style — the older endpoint's alpha / width / historical color —
        // so they share a single stroke() instead of one each. That is N (the
        // skeleton's node count) times fewer strokes; it was the per-trail-frame
        // cost that made long trails stutter playback. A missing endpoint breaks
        // the line exactly as before (no segment across a gap).
        for (var k2 = 1; k2 < W; k2++) {
            if (!colAtK[k2]) continue;
            var started = false;
            for (var n = 0; n < N; n++) {
                var a = ((k2 - 1) * N + n) * 2, b = (k2 * N + n) * 2;
                if (pts[a] !== pts[a] || pts[b] !== pts[b]) continue;   // NaN: absent
                if (!started) { ctx.beginPath(); started = true; }
                ctx.moveTo(pts[a], pts[a + 1]);
                ctx.lineTo(pts[b], pts[b + 1]);
            }
            if (!started) continue;
            ctx.globalAlpha = ramp.alpha[k2];
            ctx.strokeStyle = colAtK[k2];
            ctx.lineWidth = widthAtK[k2];
            ctx.stroke();
        }
    });
}

/**
 * Which 3D animal an InstanceGroup is, so its reprojection trail can follow it
 * from frame to frame (each frame has its own group objects). Its per-frame
 * identity, resolved the way `getGroupColor` does — this view's member first,
 * else every member — then the identity assigned to the group; failing both
 * (never tracked), a member's track on this view, else on another. null when
 * the group has no member with a track and no identity.
 */
export function groupTrailKey(group, session, viewName, frameIdx) {
    var cands = [];
    if (group.instances && group.instances.has(viewName)) {
        var own = group.instances.get(viewName);
        if (own && own.trackIdx != null) cands.push([viewName, own.trackIdx]);
    } else if (group.instances) {
        for (var [cam, inst] of group.instances) {
            if (inst && inst.trackIdx != null) cands.push([cam, inst.trackIdx]);
        }
    }
    if (session && session.getIdentityForTrack) {
        for (var i = 0; i < cands.length; i++) {
            var ident = session.getIdentityForTrack(cands[i][1], cands[i][0], frameIdx);
            if (ident && ident.id != null) return 'i' + ident.id;
        }
    }
    if (group.identityId != null && group.identityId >= 0) return 'i' + group.identityId;
    return cands.length ? 't' + cands[0][0] + ':' + cands[0][1] : null;
}

/**
 * A group's reprojection into `viewName`, as the reprojection skeleton draws
 * it: the cached reprojected Instance, else the cached raw reprojection
 * (`group.reprojections`), else — on a frame nothing has drawn since its caches
 * were dropped (Triangulate All's sweep, lazy eviction) — its 3D points
 * projected through `camera` with the lens distortion, which is what
 * `reprojectPointsCamera` (pose/triangulation-core.js) computes. Read-only: it
 * never writes those caches, which other code reads as "this frame was
 * triangulated" (the info panel, the error vectors). null when there is
 * nothing to project.
 * @returns {{numNodes:number, hasPoint:function, getX:function, getY:function}|null}
 */
export function groupReprojection(group, viewName, camera) {
    if (group.reprojectedInstances && group.reprojectedInstances.size > 0 && group.getReprojectedInstance) {
        var ri = group.getReprojectedInstance(viewName);
        if (ri) return ri;
    }
    var xy;
    var raw = group.reprojections ? group.reprojections[viewName] : null;
    if (raw && raw.length) {
        xy = new Float64Array(raw.length * 2);
        for (var i = 0; i < raw.length; i++) {
            var p = raw[i];
            xy[2 * i] = p ? p[0] : NaN;
            xy[2 * i + 1] = p ? p[1] : NaN;
        }
    } else {
        var p3 = group.points3d;
        var n = p3 ? (p3.length / 3) | 0 : 0;
        if (!n || !camera || !camera.project) return null;
        xy = new Float64Array(n * 2);
        var any = false, q = [0, 0, 0];
        for (var j = 0; j < n; j++) {
            q[0] = p3[3 * j]; q[1] = p3[3 * j + 1]; q[2] = p3[3 * j + 2];
            if (!(isFinite(q[0]) && isFinite(q[1]) && isFinite(q[2]))) { xy[2 * j] = NaN; xy[2 * j + 1] = NaN; continue; }
            var uv = camera.project(q);
            if (camera.distortPoint) uv = camera.distortPoint(uv);
            xy[2 * j] = uv[0]; xy[2 * j + 1] = uv[1];
            any = true;
        }
        if (!any) return null;
    }
    return {
        numNodes: xy.length >> 1,
        hasPoint: function (k) { return xy[2 * k] === xy[2 * k] && xy[2 * k + 1] === xy[2 * k + 1]; },
        getX: function (k) { return xy[2 * k]; },
        getY: function (k) { return xy[2 * k + 1]; },
    };
}

/**
 * Whether the selected animal (`group`, an InstanceGroup) is drawn in
 * `viewName`: a pose of it there, or its reprojection there while
 * reprojections are shown. Other animals are dimmed only then.
 */
function selectedAnimalInView(group, viewName, showReprojected) {
    if (!group) return false;
    if (group.getInstance && group.getInstance(viewName)) return true;
    if (!showReprojected) return false;
    if (group.getReprojectedInstance && group.reprojectedInstances && group.reprojectedInstances.size > 0 &&
        group.getReprojectedInstance(viewName)) return true;
    return !!(group.reprojections && group.reprojections[viewName]);
}

/**
 * The trail window: the last `trailLength`+1 PRESENT frames <= `frameIdx`,
 * nearest first (index 0 = current) — sparse-aware, like SLEAP.
 *
 * Walks BACK from `frameIdx` instead of scanning and sorting every loaded
 * frame: on a project held fully in memory (36,000 frames for an 8-camera recording) the
 * scan + sort ran for every view on every redraw — a fixed ~3 ms of each
 * playback frame as soon as trails were on, growing the further into the video
 * you were. The walk touches ~`trailLength` frames. On a SPARSE project
 * (labelled frames far apart) walking could take many more steps than there
 * are frames, so after `frameGroups.size` steps it falls back to the scan,
 * which then costs no more than the walk already did.
 *
 * `residentOnly` is for a LAZY project, where `frameGroups` is a residency
 * window: a missing frame there is one not hydrated yet, not one with no
 * labels. Skipping it would join the trail to whatever is still resident from
 * before a seek, thousands of frames back — so the window ends at the first
 * missing frame instead. `ensureLazyTrailWindow` (pose/triangulation.js)
 * hydrates the window before a draw, so this only shortens a trail while its
 * frames are still arriving.
 */
export function trailWindowFrames(frameGroups, frameIdx, trailLength, residentOnly) {
    var want = trailLength + 1;
    var out = [];
    if (residentOnly) {
        for (var r = frameIdx; r >= 0 && out.length < want && frameGroups.has(r); r--) out.push(r);
        return out;
    }
    var limit = frameGroups.size;
    var idx = frameIdx, steps = 0;
    for (; idx >= 0 && out.length < want && steps < limit; idx--, steps++) {
        if (frameGroups.has(idx)) out.push(idx);
    }
    if (out.length < want && idx >= 0) {
        // Ran out of step budget before reaching frame 0: sparse — scan instead.
        out = [];
        frameGroups.forEach(function (_fg, i) { if (i <= frameIdx) out.push(i); });
        out.sort(function (x, y) { return y - x; });
        out = out.slice(0, want);
    }
    return out;
}

export function drawFrameOverlays(ctx, viewName, frameGroup, instanceGroups, session, options) {
    options = options || {};
    var _frameIdx = frameGroup ? frameGroup.frameIdx : null;

    // Per-type visibility flags
    const showUser        = options.showUser !== undefined ? options.showUser : (options.showDetected !== false);
    const showPredicted   = options.showPredicted !== undefined ? options.showPredicted : (options.showDetected !== false);
    const showReprojected = options.showReprojected !== false;
    const reprojNodeColor = options.reprojNodeColor || 'white';
    const showErrors      = options.showErrors !== false;
    const showLegend      = options.showLegend === true;
    const colorByIdentity = !!options.colorByIdentity;

    // Per-type rendering options (fall back to flat options for backward compat)
    const defaultOpts = {
        nodeSize: options.nodeSize != null ? options.nodeSize : 4,
        lineWidth: options.lineWidth != null ? options.lineWidth : 2,
        labelSize: options.labelSize != null ? options.labelSize : 11,
        alpha: 1.0,
        showLabels: !!options.showLabels,
    };
    const userOpts = options.userOpts || defaultOpts;
    const predictedOpts = options.predictedOpts || Object.assign({}, defaultOpts, { showLabels: false });
    const reprojOpts = options.reprojOpts || defaultOpts;

    const selectedInstanceGroup = options.selectedInstanceGroup || null;
    const selectedReprojected   = options.selectedReprojected || false;
    const hoveredNode           = options.hoveredNode || null;
    const dragInfo              = options.dragInfo || null;

    const canvasW = options.canvasWidth != null ? options.canvasWidth : ctx.canvas.width;
    const canvasH = options.canvasHeight != null ? options.canvasHeight : ctx.canvas.height;
    const videoW  = options.videoWidth;
    const videoH  = options.videoHeight;

    const skeleton = session && session.skeleton ? session.skeleton : { nodes: [], edges: [] };

    // Shared geometry options (used for coordinate transforms)
    const geoOpts = {
        videoWidth: videoW,
        videoHeight: videoH,
        canvasWidth: canvasW,
        canvasHeight: canvasH,
        // Rotation-safe screen-relative label sizing; see
        // `resolveLabelDisplayScale`. Undefined falls back to the bounding rect.
        labelDisplayScale: options.labelDisplayScale,
        // The view's rotation in DEGREES, so labels can cancel it and stay
        // horizontal (issue #162). Undefined / 0 = unrotated, and every label
        // path then takes exactly the code it took before.
        labelRotation: options.labelRotation,
    };

    // Node radii and line widths are in BACKING pixels. `ui/rendering.js` no
    // longer supersamples the backing store by the full zoom factor (luc3d
    // #200), so it passes the ratio it did use and those sizes are scaled by it
    // to keep a constant on-screen size. 1 (or absent, as for the overlay-video
    // export, which does its own sizing) leaves every size exactly as it was.
    const sizeScale = Number.isFinite(options.overlaySizeScale) && options.overlaySizeScale > 0
        ? options.overlaySizeScale : 1;
    const scaleSize = (v, dflt) => (v != null ? v : dflt) * sizeScale;

    const symmetryEdges = options.showSymmetryEdges ? symmetryEdgesFor(skeleton) : null;
    const symmetryLineWidth = scaleSize(options.symmetryEdgeWeight, 1);

    // Build per-type render option sets with geometry info
    // Node names, queued by every pose's draw and painted after step 7, so no
    // node (another pose's, or the drag preview's) covers a name.
    // Names also keep clear of every pose's nodes and lines, of each other and
    // of the track-name pills (`placeNodeName`); the selected pose's are
    // placed first, so they keep their usual spots.
    const nameLayer = [];
    nameLayer.avoid = makeNameAvoid(uprightLabelRadians(geoOpts));
    // A selected animal (its pose or its reprojection) dims every OTHER
    // animal's poses, as the owner chose: only in a view where the selected
    // animal is drawn (else nothing would stand out), never its own pose or
    // reprojection, and not while grouping, where the poses left to click
    // must stay plain. See DIMMED_POSE_ALPHA.
    const grouping = !!options.assignmentMode ||
        (Array.isArray(options.assignmentSelectedIds) && options.assignmentSelectedIds.length > 0);
    const dimOthers = !grouping && selectedAnimalInView(selectedInstanceGroup, viewName, showReprojected);
    const otherAnimal = (group) => dimOthers && group !== selectedInstanceGroup;
    function makeRenderOpts(typeOpts) {
        const o = Object.assign({}, typeOpts, geoOpts);
        o.nameLayer = nameLayer;
        if (sizeScale !== 1) {
            o.nodeSize = scaleSize(o.nodeSize, 4);
            o.lineWidth = scaleSize(o.lineWidth, 2);
        }
        if (symmetryEdges) {
            o.symmetryEdges = symmetryEdges;
            o.symmetryLineWidth = symmetryLineWidth;
        }
        return o;
    }

    var userRender = makeRenderOpts(userOpts);
    var predictedRender = makeRenderOpts(predictedOpts);
    var reprojRender = makeRenderOpts(reprojOpts);

    // 1. Clear overlay — the whole canvas, whatever transform the caller set:
    // the live view draws a zoomed-in overlay WINDOW through a translate
    // (`ui/overlay-window.js`), under which a plain clearRect would miss part
    // of it. Same pixels as a plain clearRect under an identity transform.
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.restore();

    // 1b. Node trails (issue #102) — behind everything, so live skeletons draw
    // on top. Uses the real `session.frameGroups` to walk loaded history. Each
    // displayed layer has trails — User, Predictions, Reprojections — and only a
    // displayed one, so a trail always ends on a skeleton that is on screen.
    if (options.trailLength > 0 && session) {
        drawNodeTrails(ctx, viewName, session, _frameIdx, {
            trailLength: options.trailLength,
            trailShade: options.trailShade,
            trailUser: showUser,
            trailPredicted: showPredicted,
            trailReprojected: showReprojected,
            colorByIdentity: colorByIdentity,
            videoWidth: videoW,
            videoHeight: videoH,
            canvasWidth: canvasW,
            canvasHeight: canvasH,
            nodeSize: scaleSize((userOpts && userOpts.nodeSize) || null, 3),
            lineWidth: scaleSize((userOpts && userOpts.lineWidth) || null, 2),
            predictedLineWidth: scaleSize((predictedOpts && predictedOpts.lineWidth) || null, 2),
            reprojLineWidth: scaleSize((reprojOpts && reprojOpts.lineWidth) || null, 2),
            reprojBrightness: reprojOpts && reprojOpts.brightness != null ? reprojOpts.brightness : 0.5,
        });
    }

    // Gather view instances once for both passes
    let viewInstances = null;
    if (frameGroup && frameGroup.instances) {
        viewInstances = frameGroup.instances instanceof Map
            ? frameGroup.instances.get(viewName)
            : frameGroup.instances[viewName];
    }

    const unlinkedInstances = options.unlinkedInstances || [];
    const unlinkedOpts = {
        lineStyle: userOpts.preLineStyle || 'dashed',
        predictedRender: Object.assign({}, predictedRender, {
            lineStyle: predictedOpts.preLineStyle || 'solid',
        }),
        assignmentSelectedIds: options.assignmentSelectedIds || [],
        assignmentColor: '#fbbf24',
        selectedUnlinkedId: options.selectedUnlinkedId || null,
        // Spread into BOTH drawUnlinkedInstances passes below (user + predicted),
        // so one flag covers every badge rather than only one type's.
        showUnlinkedBadge: options.showUnlinkedBadge !== false,
    };

    // 2. Draw reprojected instances + error vectors (back layer)
    if (instanceGroups) {
        for (let g = 0; g < instanceGroups.length; g++) {
            const group = instanceGroups[g];

            // Draw reprojected instances — same color as group/3D viewer
            var trackBaseColor = getGroupColor(group, session, colorByIdentity, _frameIdx, viewName);
            var reprojBrightness = reprojOpts.brightness != null ? reprojOpts.brightness : 0.5;
            var reprojTrackColor = reprojBrightness < 1.0
                ? adjustColorBrightness(trackBaseColor, reprojBrightness)
                : trackBaseColor;

            // Always draw reprojections — one per group per view
            if (showReprojected) {
                var reprojInst = (group.reprojectedInstances && group.reprojectedInstances.size > 0)
                    ? (group.getReprojectedInstance ? group.getReprojectedInstance(viewName) : null)
                    : null;

                // Shared by both branches below (materialized Instance vs. raw
                // reprojection fallback) so the Visibility panel's reprojection
                // color setting applies regardless of which one a group takes.
                // A selected reprojection is drawn as any other, plus a dashed
                // box in its group's colour (below), as a selected pose is
                // (step 5). It used to be repainted white.
                var isSelected = selectedReprojected && selectedInstanceGroup && selectedInstanceGroup === group;
                var reprojXColor = reprojNodeColor === 'black' ? '#000000'
                    : reprojNodeColor === 'track' ? reprojTrackColor
                    // From the Brightness-adjusted color, so nodes stay darker
                    // than their edges at any Brightness.
                    : reprojNodeColor === 'dark' ? trailColor(reprojTrackColor, 'dark')
                    : '#ffffff';

                var reprojDim = otherAnimal(group);
                if (reprojInst) {
                    drawSkeleton(ctx, reprojInst, skeleton, Object.assign({}, reprojRender, {
                        color: reprojXColor,
                        edgeColor: reprojTrackColor,
                        lineStyle: reprojOpts.lineStyle || 'solid',
                        nodeShape: reprojOpts.nodeStyle || 'circle',
                    }, reprojDim ? { alpha: Math.min(reprojRender.alpha != null ? reprojRender.alpha : 1, DIMMED_POSE_ALPHA),
                        labelAlpha: DIMMED_NAME_ALPHA } : null,
                    isSelected ? { nameColor: selectedNameColor(reprojTrackColor), namesFirst: true } : null));

                    if (reprojOpts.showLabels) {
                        const trackNames = session && session.tracks ? session.tracks : [];
                        drawInstanceLabels(ctx, [reprojInst], skeleton, viewName, Object.assign({}, reprojRender, {
                            trackNames: trackNames,
                            color: reprojTrackColor,
                        }));
                    }
                } else {
                    // Fall back to raw reprojection data. Bulk/"Triangulate
                    // All" sweeps (pose/triangulation.js triangulateAllFrames)
                    // populate `group.reprojections` without ever
                    // materializing `reprojectedInstances`, so this branch is
                    // the common case for BA-triangulated groups.
                    var reprojPts = group.reprojections ? group.reprojections[viewName] : null;
                    if (reprojPts) {
                        drawReprojectedSkeleton(ctx, reprojPts, skeleton, Object.assign({}, reprojRender, {
                            color: reprojXColor,
                            edgeColor: reprojTrackColor,
                            nodeShape: reprojOpts.nodeStyle || 'circle',
                        }, reprojDim ? { alpha: Math.min(reprojRender.alpha != null ? reprojRender.alpha : 0.85, DIMMED_POSE_ALPHA) } : null));
                    }
                }
                if (isSelected) {
                    var selReprojPts = reprojInst ? reprojInst.toPointsArray()
                        : (group.reprojections ? group.reprojections[viewName] : null);
                    if (selReprojPts) {
                        drawSelectionBox(ctx, selReprojPts, Object.assign({}, reprojRender, {
                            color: trackBaseColor,
                        }));
                    }
                }
            }

            // Error vectors: need both observed and reprojected
            const reprojPtsForErrors = group.reprojections ? group.reprojections[viewName] : null;
            if (showErrors && reprojPtsForErrors) {
                // Straight to the member instance rather than group.observedPoints,
                // which is derived and would allocate a whole object per view
                // inside this per-frame draw loop (luc3d #189).
                const observedInst = group.getInstance(viewName);
                const observedPts = observedInst ? observedInst.toPointsArray() : null;
                if (observedPts) {
                    drawReprojectionErrors(ctx, observedPts, reprojPtsForErrors, reprojRender);
                }
            }
        }
    }

    // Build map of instance -> group for identity coloring
    var instToGroup = new Map();
    if (instanceGroups) {
        for (var _ig = 0; _ig < instanceGroups.length; _ig++) {
            var _g = instanceGroups[_ig];
            var _inst = _g.getInstance ? _g.getInstance(viewName) : null;
            if (_inst) instToGroup.set(_inst, _g);
        }
    }

    // 3. Linked predicted instances — drawn OVER reprojections so they're visible
    if (viewInstances && showPredicted) {
        var predictedInstances = [];
        var predictedBaseColors = [];
        for (let i = 0; i < viewInstances.length; i++) {
            const inst = viewInstances[i];
            const instType = inst.type || 'user';
            if (instType !== 'predicted') continue;

            var parentGroup = instToGroup.get(inst);
            var baseColor = parentGroup ? getGroupColor(parentGroup, session, colorByIdentity, _frameIdx, viewName) : getInstanceColor(inst, session, viewName, colorByIdentity, _frameIdx);
            var isSelected = !selectedReprojected && selectedInstanceGroup &&
                selectedInstanceGroup.getInstance &&
                selectedInstanceGroup.getInstance(viewName) === inst;
            // A selected pose keeps its colours, as in SLEAP 1.6.5; the
            // selection box (step 5) marks it.
            var drawColor = poseNodeColor(desaturateColor(baseColor, 0.2));
            var drawAlpha = isSelected ? 1.0 : (otherAnimal(parentGroup || null) ? DIMMED_POSE_ALPHA : 0.85);
            drawSkeleton(ctx, inst, skeleton, Object.assign({}, predictedRender, {
                color: drawColor,
                edgeColor: desaturateColor(baseColor, 0.4),
                alpha: drawAlpha,
                lineStyle: predictedOpts.postLineStyle || 'solid',
                nodeShape: predictedOpts.nodeStyle || 'x',
            }, isSelected ? { nameColor: selectedNameColor(baseColor), namesFirst: true }
                : otherAnimal(parentGroup || null) ? { labelAlpha: DIMMED_NAME_ALPHA } : null));

            predictedInstances.push(inst);
            predictedBaseColors.push(baseColor);
        }

        // 3a. ID overlays — label predicted instances with their identity in ID
        // mode. The cross-view tracker emits PREDICTED instances, so without this
        // its identities are invisible as text (the user-label path only labels
        // user instances). Gated on ID mode so Tracks mode stays uncluttered.
        if (colorByIdentity && session && predictedInstances.length > 0) {
            var pLabelNames = session.tracks ? session.tracks.slice() : [];
            var pNameByIdx = new Array(predictedInstances.length);
            var pColorByIdx = new Array(predictedInstances.length);
            for (var pl = 0; pl < predictedInstances.length; pl++) {
                var pInst = predictedInstances[pl];
                var pIdentity = resolveLabelIdentity(session, pInst, instToGroup.get(pInst),
                                                     viewName, _frameIdx);
                if (pIdentity) {
                    pNameByIdx[pl] = pIdentity.name;
                    pColorByIdx[pl] = pIdentity.color;
                } else {
                    // No identity: the label wears its skeleton's color (an
                    // Identity-mode track color, or the no-ID gray), never
                    // drawInstanceLabels' Track-mode fallback.
                    pColorByIdx[pl] = predictedBaseColors[pl];
                }
            }
            drawInstanceLabels(ctx, predictedInstances, skeleton, viewName, Object.assign({}, predictedRender, {
                trackNames: pLabelNames,
                nameByIndex: pNameByIdx,
                colorByIndex: pColorByIdx,
                labelSize: (userOpts && userOpts.labelSize) || 11,
            }));
        }
    }

    // 3b. Unlinked predicted instances
    if (unlinkedInstances.length > 0) {
        drawUnlinkedInstances(ctx, unlinkedInstances, skeleton, Object.assign({}, userRender, unlinkedOpts, { dimOthers: dimOthers,
            typeFilter: 'predicted',
            colorByIdentity: colorByIdentity,
            session: session,
            frameIdx: _frameIdx,
        }));
    }

    // 4. Linked user instances (front layer) + user labels
    if (viewInstances && showUser) {
        var userInstances = [];
        var userBaseColors = [];
        for (let i = 0; i < viewInstances.length; i++) {
            const inst = viewInstances[i];
            const instType = inst.type || 'user';
            if (instType === 'predicted') continue;

            var parentGroup = instToGroup.get(inst);
            var baseColor = parentGroup ? getGroupColor(parentGroup, session, colorByIdentity, _frameIdx, viewName) : getInstanceColor(inst, session, viewName, colorByIdentity, _frameIdx);
            // A selected pose keeps its colours, as in SLEAP 1.6.5; the
            // selection box (step 5) marks it and the other poses are dimmed.
            // Its names, like every user pose's, say which nodes the user has
            // touched (`nodeNameStyle`); its names are placed first.
            var userSelected = !selectedReprojected && selectedInstanceGroup &&
                selectedInstanceGroup.getInstance &&
                selectedInstanceGroup.getInstance(viewName) === inst;
            drawSkeleton(ctx, inst, skeleton, Object.assign({}, userRender, {
                color: poseNodeColor(baseColor),    // nodes darker than ...
                edgeColor: baseColor,               // ... the lines
                lineStyle: userOpts.postLineStyle || 'solid',
                nodeShape: userOpts.nodeStyle || 'circle',
                labelHits: options.labelHits || null,
            }, userSelected ? { nameColor: selectedNameColor(baseColor), namesFirst: true }
                : otherAnimal(parentGroup || null) ? { alpha: DIMMED_POSE_ALPHA, labelAlpha: DIMMED_NAME_ALPHA } : null));

            userInstances.push(inst);
            userBaseColors.push(baseColor);
        }

        // 4a. Draw track name labels (user instances only)
        if (userOpts.showLabels && userInstances.length > 0) {
            var labelNames = session && session.tracks ? session.tracks.slice() : [];
            var nameByIdx = null, colorByIdx = null;
            // When coloring by identity, show identity names and colors on labels.
            // Resolution lives in `resolveLabelIdentity` so it stays the same
            // two steps `getGroupColor` uses — see that function's note.
            if (colorByIdentity && session) {
                nameByIdx = new Array(userInstances.length);
                colorByIdx = new Array(userInstances.length);
                for (var li = 0; li < userInstances.length; li++) {
                    var lInst = userInstances[li];
                    var lIdentity = resolveLabelIdentity(session, lInst, instToGroup.get(lInst),
                                                         viewName, _frameIdx);
                    if (lIdentity) {
                        nameByIdx[li] = lIdentity.name;
                        colorByIdx[li] = lIdentity.color;
                    } else {
                        colorByIdx[li] = userBaseColors[li];   // as for predictions above
                    }
                }
            }
            drawInstanceLabels(ctx, userInstances, skeleton, viewName, Object.assign({}, userRender, {
                trackNames: labelNames,
                nameByIndex: nameByIdx,
                colorByIndex: colorByIdx,
            }));
        }
    }

    // 4b. Unlinked user instances
    if (unlinkedInstances.length > 0) {
        drawUnlinkedInstances(ctx, unlinkedInstances, skeleton, Object.assign({}, userRender, unlinkedOpts, { dimOthers: dimOthers,
            typeFilter: 'user',
            labelHits: options.labelHits || null,
            colorByIdentity: colorByIdentity,
            session: session,
            frameIdx: _frameIdx,
        }));
    }

    // 5. Selection: as in SLEAP 1.6.5, a dashed box round the pose in its own
    // colour; the pose itself is drawn as it always is (steps 3 and 4). It used
    // to be repainted white, which the owner did not like.
    const selColor = selectedInstanceGroup
        ? getGroupColor(selectedInstanceGroup, session, colorByIdentity, _frameIdx, viewName)
        : null;
    const selBoxed = !!(selectedInstanceGroup && !selectedReprojected);
    if (selBoxed) {
        const selInst = selectedInstanceGroup.getInstance
            ? selectedInstanceGroup.getInstance(viewName)
            : (selectedInstanceGroup.instances ? selectedInstanceGroup.instances[viewName] : null);
        if (selInst && selInst.numNodes > 0) {
            drawSelectionBox(ctx, selInst.toPointsArray(), Object.assign({}, userRender, {
                color: selColor,
            }));
        }
    }

    // 5b. Edit Group: the group being edited is marked as a selection is (step
    // 5), with a dashed box in its own colour, and drawn as it always is. It
    // used to be repainted white, as a selected pose was. One box only when it
    // is also the selected group.
    var editGroupTarget = options.editGroupTarget || null;
    if (editGroupTarget && !(selBoxed && editGroupTarget === selectedInstanceGroup)) {
        var egInst = editGroupTarget.getInstance
            ? editGroupTarget.getInstance(viewName)
            : null;
        if (egInst && egInst.numNodes > 0) {
            drawSelectionBox(ctx, egInst.toPointsArray(), Object.assign({}, userRender, {
                color: getGroupColor(editGroupTarget, session, colorByIdentity, _frameIdx, viewName),
            }));
        }
    }

    // 6. Hover highlight — disabled (cursor change handled by interaction manager)

    // 7. Drag preview
    if (dragInfo && dragInfo.viewName === viewName && selectedInstanceGroup) {
        const dragInst = selectedInstanceGroup.getInstance
            ? selectedInstanceGroup.getInstance(viewName)
            : (selectedInstanceGroup.instances ? selectedInstanceGroup.instances[viewName] : null);
        if (dragInst && dragInst.numNodes > 0) {
            drawDragPreview(ctx, dragInst.toPointsArray(), dragInfo.nodeIdx, dragInfo.currentPos, skeleton,
                Object.assign({}, userRender, {
                    color: selColor || '#ffffff',
                    nodeColor: selColor ? poseNodeColor(selColor) : '#ffffff',
                }));
        }
    }

    // 7.1 Node names, on top of everything above: the selected pose's first,
    // so they take their usual spots and the others make way.
    for (let i = 0; i < nameLayer.length; i++) if (nameLayer[i].first) nameLayer[i]();
    for (let i = 0; i < nameLayer.length; i++) if (!nameLayer[i].first) nameLayer[i]();

    // 7.4 The 2D pose check's marks (Track All; pose/pose-check.js): "?" by an
    // uncommon prediction, "✕" and a dashed box around an outlier. On the
    // predictions layer, so only while it is shown. `poseCheckOf(inst)` is the
    // renderer's (pose/pose-check-session.js), null when no check has run.
    if (options.poseCheckOf && showPredicted) {
        var poseInsts = [];
        if (viewInstances) {
            for (var _pi = 0; _pi < viewInstances.length; _pi++) {
                if (viewInstances[_pi].type === 'predicted') poseInsts.push(viewInstances[_pi]);
            }
        }
        var _poseUl = options.unlinkedInstances || [];
        for (var _pu = 0; _pu < _poseUl.length; _pu++) {
            if (_poseUl[_pu].instance && _poseUl[_pu].instance.type === 'predicted') poseInsts.push(_poseUl[_pu].instance);
        }
        for (var _pf = 0; _pf < poseInsts.length; _pf++) {
            var _pv = options.poseCheckOf(poseInsts[_pf]);
            if (_pv && _pv.cls > 0) drawPoseFlag(ctx, poseInsts[_pf], _pv.cls, predictedRender);
        }
    }

    // 7.5 Tracking-excluded grey-out. When this view is turned off in the
    // Tracking Wizard (Camera Views → 0), recolor everything drawn so far to a
    // flat grey so it's visually obvious the view won't take part in the
    // association math. `source-atop` paints only where overlay pixels already
    // exist, so the underlying video is untouched — just the nodes/edges/labels
    // go grey. Done before the legend so the legend key stays readable.
    if (options.trackingExcluded) {
        ctx.save();
        // The whole canvas, whatever transform the caller set (a zoomed-in
        // overlay WINDOW draws through a translate — see the clear in step 1).
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = 'source-atop';
        ctx.fillStyle = 'rgba(140, 140, 140, 0.85)';
        ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.restore();
    }

    // 8. Legend
    if (showLegend) {
        drawLegend(ctx, {
            showDetected: showUser || showPredicted,
            showReprojected: showReprojected,
            showErrors: showErrors,
        });
    }
}

/**
 * Draw a small legend in the top-right corner of the overlay canvas.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {Object} [options]
 * @param {boolean} [options.showDetected]
 * @param {boolean} [options.showReprojected]
 * @param {boolean} [options.showErrors]
 */
export function drawLegend(ctx, options) {
    options = options || {};
    const showDetected    = options.showDetected !== false;
    const showReprojected = options.showReprojected !== false;
    const showErrors      = options.showErrors !== false;

    // Collect legend items
    const items = [];
    if (showDetected) {
        items.push({ type: 'detected', label: 'Detected' });
    }
    if (showReprojected) {
        items.push({ type: 'reprojected', label: 'Reprojected' });
    }
    if (showErrors) {
        items.push({ type: 'error', label: 'Error vector' });
    }
    if (items.length === 0) return;

    const fontSize = 28;
    const itemHeight = 40;
    const padding = 18;
    const iconWidth = 32;
    const iconGap = 14;
    const boxWidth = 310;
    const boxHeight = padding * 2 + items.length * itemHeight;

    // Render legend at 2x resolution on an offscreen canvas for crisp text
    const scale = 2;
    const offCanvas = document.createElement('canvas');
    offCanvas.width = boxWidth * scale;
    offCanvas.height = boxHeight * scale;
    const oc = offCanvas.getContext('2d');
    oc.scale(scale, scale);

    // Background
    oc.fillStyle = 'rgba(0, 0, 0, 0.6)';
    oc.beginPath();
    if (oc.roundRect) {
        oc.roundRect(0, 0, boxWidth, boxHeight, 4);
    } else {
        oc.rect(0, 0, boxWidth, boxHeight);
    }
    oc.fill();

    oc.font = fontSize + 'px sans-serif';
    oc.textBaseline = 'middle';

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const iy = padding + i * itemHeight + itemHeight / 2;
        const ix = padding;

        if (item.type === 'detected') {
            oc.fillStyle = TRACK_COLORS[0];
            oc.beginPath();
            oc.arc(ix + iconWidth / 2, iy, 8, 0, Math.PI * 2);
            oc.fill();
        } else if (item.type === 'reprojected') {
            const cx = ix + iconWidth / 2;
            oc.strokeStyle = REPROJECTION_COLOR;
            oc.lineWidth = 4;
            oc.beginPath();
            oc.moveTo(cx - 8, iy - 8);
            oc.lineTo(cx + 8, iy + 8);
            oc.moveTo(cx + 8, iy - 8);
            oc.lineTo(cx - 8, iy + 8);
            oc.stroke();
        } else if (item.type === 'error') {
            const lx = ix + 2;
            oc.lineWidth = 4;
            oc.lineCap = 'round';
            oc.strokeStyle = '#4ade80';
            oc.beginPath();
            oc.moveTo(lx, iy);
            oc.lineTo(lx + 8, iy);
            oc.stroke();
            oc.strokeStyle = '#fbbf24';
            oc.beginPath();
            oc.moveTo(lx + 8, iy);
            oc.lineTo(lx + 16, iy);
            oc.stroke();
            oc.strokeStyle = '#ef4444';
            oc.beginPath();
            oc.moveTo(lx + 16, iy);
            oc.lineTo(lx + 24, iy);
            oc.stroke();
        }

        oc.fillStyle = '#ffffff';
        oc.fillText(item.label, ix + iconWidth + iconGap, iy);
    }

    // Draw the hi-res offscreen canvas onto the main canvas at 1x size
    const destX = ctx.canvas.width - boxWidth - 16;
    const destY = 16;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(offCanvas, destX, destY, boxWidth, boxHeight);
    ctx.restore();
}

/**
 * Draw a view / camera name in the TOP-LEFT corner of an overlay canvas.
 *
 * Behind "Export Video Overlays" ▸ Layers ▸ Render Video Names. The composed
 * `.mp4` otherwise carries no labels at all: the dock's per-tile name chip is UI
 * chrome (styles.css › #ovDock) and is never encoded, so without this a
 * five-camera composition ships as five anonymous rectangles.
 *
 * TOP-left, to sit exactly where the dock's own tab chip sits — the rendered
 * output then carries the same tag the composition shows, just without the close
 * X. (It was bottom-left first, on the reasoning that the corner was free; that
 * put a SECOND label on screen in the preview, one top-left as chrome and one
 * bottom-left burned in, which is not what a tag should look like.) No collision
 * with `drawLegend`, which owns the top-RIGHT.
 *
 * Anchored to the CANVAS box (like `drawLegend`), which in a stitched export is
 * exactly the tile's rect — so on a letterboxed tile the name lands in the black
 * bar rather than over the animal.
 *
 * Sized off the canvas, NOT fixed. The same tile is drawn twice — once at the
 * small preview size, once at the output pixel size — and a fixed font would be
 * unreadable in one and hairline in the other. (`drawLegend`'s fixed 28px does
 * drift this way; not copied on purpose.)
 *
 * Readable over BOTH bright and dark video: a translucent plate under the text AND
 * a shadow on the glyphs, so white text survives a white frame even with the plate
 * disabled.
 *
 * Call it OUTSIDE any view transform. It resets to the identity transform itself,
 * but a caption must stay upright for a rotated camera — at rotation 180 an
 * in-transform label prints upside down (see `drawTileContent` in
 * ui/overlay-export-modal.js, which hoists this out for the same reason as the
 * legend).
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} text                   - the view / camera name
 * @param {Object}  [options]
 * @param {number}  [options.fontSize]    - px; default scales with the canvas
 * @param {string}  [options.color]       - text colour, default '#ffffff'
 * @param {boolean} [options.plate]       - translucent backing plate, default true
 * @param {string}  [options.corner]      - 'top-left' (default) or 'bottom-left'
 */
export function drawViewNameLabel(ctx, text, options) {
    const label = String(text == null ? '' : text);
    if (!label) return;
    options = options || {};
    const w = ctx.canvas.width;
    const h = ctx.canvas.height;
    // Kept as an option rather than hard-coded: `drawLegend` owns the top-right, so
    // a caller that wants the caption out of the way of a busy top-left frame has
    // somewhere to put it.
    const bottom = options.corner === 'bottom-left';
    // ~4.5% of the tile's SHORT side. Floored so a thumbnail-sized preview tile is
    // still legible, capped so a 2160p tile doesn't shout.
    const fontSize = options.fontSize > 0
        ? options.fontSize
        : Math.max(9, Math.min(48, Math.round(Math.min(w, h) * 0.045)));
    const pad = Math.max(2, Math.round(fontSize * 0.4));
    const boxH = Math.round(fontSize * 1.35);
    ctx.save();
    // Identity transform + no filter: this is a caption on the finished tile and
    // must inherit neither the video's brightness/contrast nor its rotation.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.filter = 'none';
    ctx.globalAlpha = 1;
    ctx.font = '600 ' + fontSize + 'px sans-serif';
    ctx.textBaseline = 'alphabetic';
    const textW = ctx.measureText(label).width;
    const bx = pad;
    const by = bottom ? h - pad - boxH : pad;
    if (options.plate !== false) {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(bx, by, textW + pad * 2, boxH, 3);
        else ctx.rect(bx, by, textW + pad * 2, boxH);
        ctx.fill();
    }
    ctx.fillStyle = options.color || '#ffffff';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 2;
    ctx.shadowOffsetY = 1;
    ctx.fillText(label, bx + pad, by + fontSize);
    ctx.restore();
}

// ============================================
// Info panel helpers
// ============================================

/**
 * Compute summary statistics for the info panel.
 *
 * @param {Object} frameGroup - FrameGroup for current frame
 * @param {Array}  instanceGroups - InstanceGroup[] for current frame
 * @param {Array}  cameras - Array of camera name strings
 * @returns {{
 *   numInstances: number,
 *   numInstanceGroups: number,
 *   meanReprojError: number,
 *   maxReprojError: number,
 *   perCameraErrors: Object.<string, { mean: number, max: number, count: number }>,
 *   perTrackErrors: Object.<number, { mean: number, max: number, count: number }>
 * }}
 */
export function getFrameStats(frameGroup, instanceGroups, cameras) {
    const stats = {
        numInstances: 0,
        numInstanceGroups: 0,
        meanReprojError: 0,
        maxReprojError: 0,
        perCameraErrors: {},
        perTrackErrors: {},
    };

    // Count total instances across all cameras
    if (frameGroup && frameGroup.instances) {
        const isMap = frameGroup.instances instanceof Map;
        if (cameras) {
            for (let c = 0; c < cameras.length; c++) {
                const camName = cameras[c];
                const insts = isMap ? frameGroup.instances.get(camName) : frameGroup.instances[camName];
                if (insts) {
                    stats.numInstances += insts.length;
                }
            }
        } else {
            // Iterate over all entries
            const entries = isMap ? Array.from(frameGroup.instances.entries()) : Object.entries(frameGroup.instances);
            for (let k = 0; k < entries.length; k++) {
                const insts = entries[k][1];
                if (insts) {
                    stats.numInstances += insts.length;
                }
            }
        }
    }

    if (!instanceGroups) return stats;
    stats.numInstanceGroups = instanceGroups.length;

    // Initialize per-camera accumulators
    if (cameras) {
        for (let c = 0; c < cameras.length; c++) {
            stats.perCameraErrors[cameras[c]] = { sum: 0, max: 0, count: 0 };
        }
    }

    // Accumulate reprojection errors
    let globalSum = 0;
    let globalMax = 0;
    let globalCount = 0;

    for (let g = 0; g < instanceGroups.length; g++) {
        const group = instanceGroups[g];
        const trackIdx = group.identityId >= 0 ? group.identityId : g;
        const reproj = group.reprojections;
        // Derived (luc3d #189) — hoisted, since each access rebuilds the object.
        // It is never null now, so the old `!observed` skip becomes an emptiness
        // check: a group with no member instances contributes no errors.
        const observed = group.observedPoints;
        if (!reproj || Object.keys(observed).length === 0) continue;

        if (!stats.perTrackErrors[trackIdx]) {
            stats.perTrackErrors[trackIdx] = { sum: 0, max: 0, count: 0 };
        }
        const trackAcc = stats.perTrackErrors[trackIdx];

        const camKeys = cameras || Object.keys(reproj);
        for (let c = 0; c < camKeys.length; c++) {
            const camName = camKeys[c];
            const rPts = reproj[camName];
            const oPts = observed[camName];
            if (!rPts || !oPts) continue;

            // Ensure per-camera accumulator exists
            if (!stats.perCameraErrors[camName]) {
                stats.perCameraErrors[camName] = { sum: 0, max: 0, count: 0 };
            }
            const camAcc = stats.perCameraErrors[camName];

            const len = Math.min(rPts.length, oPts.length);
            for (let i = 0; i < len; i++) {
                const rp = rPts[i];
                const op = oPts[i];
                if (rp == null || op == null) continue;

                const dx = rp[0] - op[0];
                const dy = rp[1] - op[1];
                const err = Math.sqrt(dx * dx + dy * dy);

                globalSum += err;
                if (err > globalMax) globalMax = err;
                globalCount++;

                camAcc.sum += err;
                if (err > camAcc.max) camAcc.max = err;
                camAcc.count++;

                trackAcc.sum += err;
                if (err > trackAcc.max) trackAcc.max = err;
                trackAcc.count++;
            }
        }
    }

    stats.meanReprojError = globalCount > 0 ? globalSum / globalCount : 0;
    stats.maxReprojError = globalMax;

    // Finalize per-camera: replace sum with mean
    const camNames = Object.keys(stats.perCameraErrors);
    for (let c = 0; c < camNames.length; c++) {
        const acc = stats.perCameraErrors[camNames[c]];
        acc.mean = acc.count > 0 ? acc.sum / acc.count : 0;
        delete acc.sum;
    }

    // Finalize per-track: replace sum with mean
    const trackIdxs = Object.keys(stats.perTrackErrors);
    for (let t = 0; t < trackIdxs.length; t++) {
        const acc = stats.perTrackErrors[trackIdxs[t]];
        acc.mean = acc.count > 0 ? acc.sum / acc.count : 0;
        delete acc.sum;
    }

    return stats;
}
