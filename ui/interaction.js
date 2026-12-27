/**
 * interaction.js - Mouse and keyboard interaction system for the multi-view
 * pose proofreading GUI.
 *
 * Handles node selection, dragging, instance conversion, and all user
 * interaction with the overlay canvases. Works with the data model classes
 * from pose-data.js (Skeleton, Camera, Instance, FrameGroup, InstanceGroup,
 * Session).
 *
 * All coordinates are kept in video pixel space for data consistency. The
 * overlay canvases have the same dimensions as the video, so the default
 * coordinate transform is 1:1 unless zoom/pan is applied via CSS transforms.
 *
 * ES module. Exports `InteractionManager` and `isInteractiveClickTarget`.
 */

import { Instance } from '../pose/pose-data.js';
import { getOrComputeReprojectedInstance } from '../pose/triangulation.js';
import { shouldIgnoreShortcut } from './keyboard-target.js';
import { deleteTargetsFromStore, groupMemberTargets, unlinkedTarget } from './custom-delete-ops.js';
import { nodeTooltipText, setNodeTooltipTarget, hideNodeTooltip } from './node-tooltip.js';
import { findLabelHit } from './node-label-hits.js';
import { posesInView as posesDrawnInView, poseNumber, nextPose } from './pose-pick.js';
import { showDragMagnifier, releaseDragMagnifier, hideDragMagnifiers } from './drag-magnifier.js';
import { getGroupColor, unlinkedDupIndices, unlinkedBaseColor, wedgeHalfWidth } from './overlays.js';
import { copyPose, isCopyPoseClick, isNodeToggleClick } from './pose-copy.js';
import { isMarkDoneClick, markPoseDone, undoMarkPoseDone } from '../pose/pose-done.js';

// ============================================
// Alt + wheel instance rotation
// ============================================

/**
 * Degrees the skeleton turns per wheel notch. Matches SLEAP, whose
 * `QtNode.wheelEvent` does `angleDelta / 20` on Qt's 120-units-per-notch
 * scale (`sleap/gui/widgets/video.py`) — 6 degrees a notch.
 * @type {number}
 */
const ROTATE_DEG_PER_NOTCH = 6;

/**
 * How long (ms) a hover rotation gesture stays latched after the last wheel
 * event before it commits. A wheel gesture has no "mouse up", so the commit —
 * re-triangulation, the 3D rebuild, the timeline's modified flag — is deferred
 * to the end of the burst instead of running on every tick, exactly as a drag
 * commits once on release rather than on every mousemove.
 * @type {number}
 */
const ROTATE_IDLE_COMMIT_MS = 200;

/**
 * Wheel movement in notches, positive for a downward/away scroll.
 *
 * `deltaY` is only comparable across devices after `deltaMode` is folded in:
 * Chrome reports ~100 px per notch for a mouse, Firefox 3 lines. A macOS
 * trackpad reports pixels too, just many small ones — which is what makes the
 * rotation continuous rather than stepped there (see the module note on
 * trackpad support).
 *
 * `deltaX` is deliberately ignored. SLEAP sums Qt's x and y deltas, but on a
 * trackpad the incidental horizontal component of a two-finger scroll then
 * fights the vertical one and can cancel it outright.
 *
 * @param {WheelEvent} e
 * @returns {number}
 */
function wheelNotches(e) {
    if (e.deltaMode === 1) return e.deltaY / 3;    // DOM_DELTA_LINE
    if (e.deltaMode === 2) return e.deltaY;        // DOM_DELTA_PAGE
    return e.deltaY / 100;                         // DOM_DELTA_PIXEL
}

// ============================================
// InteractionManager
// ============================================

export class InteractionManager {
    /**
     * @param {Object} callbacks - Functions the interaction manager uses to
     *   communicate with the rest of the application.
     * @param {Function} callbacks.getState - Returns the current application
     *   state object. Expected shape:
     *   {
     *     currentFrame: number,
     *     session: Session,
     *     views: Array<{ name, overlayCanvas, videoWidth, videoHeight, zoom? }>,
     *   }
     * @param {Function} callbacks.getInstanceGroups - (frameIdx) => InstanceGroup[]
     *   Returns all instance groups for the given frame index.
     * @param {Function} callbacks.onSelectionChanged - (selectedInstanceGroup, selectedNodeIdx) => void
     *   Called whenever the selection state changes.
     * @param {Function} callbacks.onNodeMoved - (viewName, instanceGroup, nodeIdx, newPos) => void
     *   Called when a node drag operation completes. newPos is [u, v] in video coords.
     * @param {Function} callbacks.onInstanceConverted - (instanceGroup) => void
     *   Called after a predicted instance is converted to a user instance
     *   (double-click interaction).
     * @param {Function} callbacks.onNodeSetNull - (viewName, instanceGroup, nodeIdx) => void  (toggle null state)
     *   Called after a right-click toggles a node's visibility.
     * @param {Function} [callbacks.onUnlinkedNodeSetNull] - (viewName, instance, nodeIdx) => void
     *   Called after a right-click toggles a node of an unlinked (ungrouped) instance.
     * @param {Function} callbacks.requestRedraw - () => void
     *   Triggers a full overlay redraw across all views.
     * @param {Function} [callbacks.isPlaneEditMode] - () => boolean
     *   True while "Defining Plane Mode" is active. Plane annotations are ONLY
     *   editable in that mode; outside it they draw but never take a click, so
     *   they can never compete with pose instances during normal annotation.
     * @param {Function} [callbacks.getPlaneInstances] - (viewName) => PlaneInstance[]
     *   The plane annotation on a view. Supplied as a callback (rather than an
     *   import) to keep this module free of a dependency on the plane feature.
     * @param {Function} [callbacks.getPlaneNodeIndices] - (viewName) => number[]|null
     *   Which node indices of those instances are actually SHOWN on this view.
     *   A plane instance covers the feature's whole node pool, and a node whose
     *   only plane is not placed here draws nothing — without this filter it
     *   would still take a click, so the user would grab an invisible node.
     *   null (or no callback) means "all of them".
     * @param {Function} [callbacks.getPlaneEdges] - (planeInstance) => [number,number][]
     *   The connections drawn on that view, as index pairs, for edge hit testing.
     * @param {Function} [callbacks.getPlaneNodeSize] - () => number
     *   The drawn plane-node radius in canvas px, so the hit radius follows the
     *   Plane Appearance ▸ Node Size slider.
     * @param {Function} [callbacks.beginPlaneDrag] -
     *   (viewName, nodeIdx, wholePlane) => {allowed:boolean, indices:number[]|null}
     *   Asked once, at mousedown, before a plane drag starts. `allowed:false`
     *   refuses it (the feature reports why — a node may be pinned), and the
     *   click still selects. `indices` restricts a whole-plane translate to
     *   those node indices; null means every point of the instance. Without the
     *   callback a drag is allowed and unrestricted.
     * @param {Function} [callbacks.isPlaneDataLocked] - () => boolean
     *   True while something ELSE is reading plane geometry and must not have
     *   it change underneath — the Set Angle dialog, which stays open over a
     *   live 3D view. Plane nodes still hit-test, select and hover (so a click
     *   meant for a corner cannot fall through and grab a pose node instead);
     *   only the MUTATIONS are refused. The drag path asks `beginPlaneDrag`,
     *   which refuses for this reason among others; the right-click null toggle
     *   has no such gate of its own, so it asks this directly. Like
     *   `beginPlaneDrag`'s `allowed:false`, the callback reports the reason to
     *   the user itself — a refusal this module cannot explain would read as a
     *   broken click.
     * @param {Function} [callbacks.onPlaneChanged] - (planeInstance,
     *   movedIndices|null, {moved:boolean}) => void. `moved` distinguishes a
     *   DRAG (the user positioned these points) from a null-toggle (they did
     *   not), which the plane feature needs to decide whether a reprojected
     *   point has become the user's own annotation.
     *   Called after a plane node/instance drag completes or a node is toggled
     *   off, so the app can invalidate exactly what changed and refresh the
     *   Define Plane panel. `movedIndices` are the node indices the edit
     *   touched; null means "unknown".
     * @param {Function} [callbacks.onPlaneSelectionChanged] - (planeInstance|null) => void
     *   Called when the selected plane changes.
     */
    constructor(callbacks) {
        /** @type {Object} */
        this.callbacks = callbacks || {};

        // ------------------------------------------------------------------
        // Selection state
        // ------------------------------------------------------------------

        /** @type {InstanceGroup|null} Currently selected instance group */
        this.selectedInstanceGroup = null;

        /** @type {number} Currently selected node index (-1 = no node selected) */
        this.selectedNodeIdx = -1;

        /** @type {boolean} Whether the selection targets the reprojected sub-entry */
        this.selectedReprojected = false;

        /**
         * Node currently under the cursor, or null.
         * @type {{ viewName: string, instanceGroupIdx: number, nodeIdx: number }|null}
         */
        this.hoveredNode = null;

        /** Last known cursor position in video coordinates for the last interacted view */
        this.lastCursorPos = null; // [vx, vy] or null

        // ------------------------------------------------------------------
        // Drag state
        // ------------------------------------------------------------------

        /** @type {boolean} Whether a drag is in progress */
        this.isDragging = false;

        /** @type {boolean} Whether drag is allowed (set true on mouseup, false on mousedown) */
        this._canDrag = false;

        /**
         * Details of the active drag, or null.
         * @type {{
         *   mode: 'node'|'instance',
         *   viewName: string,
         *   instanceGroupIdx: number,
         *   nodeIdx: number,
         *   startPos: number[],
         *   currentPos: number[],
         *   originalPoints: (number[]|null)[]|null,
         *   pivot: number[]|null,
         *   rotationDeg: number
         * }|null}
         */
        this.dragInfo = null;

        // ------------------------------------------------------------------
        // Alt + wheel rotation state
        // ------------------------------------------------------------------

        /**
         * The in-flight hover rotation gesture (Alt+wheel over a node with no
         * button held), or null. The button-held variant rides on `dragInfo`
         * instead — see `_onDragWheel`.
         * @type {{
         *   viewName: string,
         *   frameIdx: number,
         *   instance: Instance,
         *   group: InstanceGroup|null,
         *   unlinked: UnlinkedInstance|null,
         *   nodeIdx: number,
         *   pivot: number[],
         *   originalPoints: (number[]|null)[],
         *   angleDeg: number,
         *   timer: number|null
         * }|null}
         * @private
         */
        this._rotateGesture = null;

        // ------------------------------------------------------------------
        // Assignment mode state
        // ------------------------------------------------------------------

        /** @type {boolean} Whether assignment mode is active */
        this.assignmentMode = false;

        /** @type {UnlinkedInstance[]} Currently selected unlinked instances for assignment */
        this.assignmentSelection = [];

        /** @type {UnlinkedInstance|null} Currently selected unlinked instance (for editing/deletion) */
        this.selectedUnlinked = null;

        /** @private Whether the clicked unlinked instance was already in assignment selection */
        this._unlinkedWasSelected = false;
        /** @private The unlinked instance clicked on mousedown (for deselect-on-click logic) */
        this._unlinkedClickTarget = null;

        // ------------------------------------------------------------------
        // Edit Group mode state
        // ------------------------------------------------------------------

        /** @type {boolean} Whether edit group mode is active */
        this.editGroupMode = false;

        /** @type {InstanceGroup|null} The group being edited */
        this.editGroupTarget = null;

        // ------------------------------------------------------------------
        // Plane annotation state (View ▸ Define Planes)
        // ------------------------------------------------------------------

        /** @type {PlaneInstance|null} Currently selected plane placement */
        this.selectedPlane = null;

        /** @type {number} Selected plane node index (-1 = whole instance) */
        this.selectedPlaneNodeIdx = -1;

        /**
         * @type {{viewName:string, planeId:number, nodeIdx:number}|null}
         * Hovered plane node, for the hover highlight.
         */
        this.hoveredPlaneNode = null;

        // ------------------------------------------------------------------
        // Hit-test configuration
        // ------------------------------------------------------------------

        /** @type {number} Maximum distance in video pixels for a hit-test match */
        this.hitThreshold = 12;

        /**
         * @type {number} Hit radius for plane nodes, in video px before the
         * display-to-video correction. Planes draw at a fixed canvas-px size
         * (they have no Visibility-panel slider to read), so this is a
         * constant rather than a slider lookup.
         */
        this.planeHitRadius = 8;

        // ------------------------------------------------------------------
        // Internal bookkeeping for attach/detach
        // ------------------------------------------------------------------

        /** @type {string|null} Last view where user interacted (for per-camera delete) */
        this.lastInteractedView = null;

        /** @type {Map<string, Object>} viewName -> { handlers } */
        this._boundHandlers = new Map();

        /** @type {Function|null} Bound keydown handler (document-level) */
        this._keyHandler = null;
    }

    // ======================================================================
    // Coordinate transforms
    // ======================================================================

    /**
     * Convert mouse coordinates to video pixel coordinates.
     *
     * Uses clientX/clientY with getBoundingClientRect() which correctly
     * accounts for CSS transforms (zoom/pan). The bounding rect reflects
     * the actual on-screen position after all transforms, so dividing by
     * rect dimensions gives the correct mapping regardless of zoom state.
     *
     * @param {number} clientX - event.clientX (viewport coordinate)
     * @param {number} clientY - event.clientY (viewport coordinate)
     * @param {string} viewName - Camera view name (e.g. 'back')
     * @returns {number[]} [videoX, videoY] in video pixel coordinates
     */
    canvasToVideo(clientX, clientY, viewName) {
        const state = this._getState();
        if (!state) return [clientX, clientY];

        const view = this._findView(state, viewName);
        if (!view) return [clientX, clientY];

        // The VIDEO canvas's box: the overlay canvas shares it, except on a
        // zoomed-in view, where it is a window onto part of it
        // (`ui/overlay-window.js`). Both sit in the same zoomed wrapper.
        const canvas = view.canvas || view.overlayCanvas;
        if (!canvas) return [clientX, clientY];

        // getBoundingClientRect() includes CSS transforms (zoom/pan/rotation),
        // so the position and size reflect what's actually on screen.
        const rect = canvas.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return [clientX, clientY];

        const rot = (view.rotation || 0) * Math.PI / 180;

        if (Math.abs(rot) < 0.0001) {
            // No rotation — fast path
            const displayX = clientX - rect.left;
            const displayY = clientY - rect.top;
            const videoX = displayX * ((view.videoWidth || canvas.width) / rect.width);
            const videoY = displayY * ((view.videoHeight || canvas.height) / rect.height);
            return [videoX, videoY];
        }

        // With rotation, getBoundingClientRect() returns the AABB of the rotated
        // canvas, so we can't map directly. Instead, compute the screen-space
        // center of the canvas, then inverse-rotate the mouse offset from center
        // to get the un-rotated canvas-relative position.
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const dx = clientX - centerX;
        const dy = clientY - centerY;

        // Inverse-rotate around center
        const cosR = Math.cos(-rot);
        const sinR = Math.sin(-rot);
        const unrotX = dx * cosR - dy * sinR;
        const unrotY = dx * sinR + dy * cosR;

        // The un-rotated canvas display size (CSS size * zoom scale). At
        // native resolution the vertical scale differs a hair from the
        // horizontal one (`VideoController.nativeZoomScales`).
        const wrapper = canvas.closest('.canvas-wrapper');
        const zoom = view.zoom ? view.zoom.scale : 1;
        const zoomY = (view.zoom && view.zoom.native && view.zoom.scaleY > 0) ? view.zoom.scaleY : zoom;
        const cssW = parseFloat(canvas.style.width) || canvas.offsetWidth;
        const cssH = parseFloat(canvas.style.height) || canvas.offsetHeight;
        const displayW = cssW * zoom;
        const displayH = cssH * zoomY;

        // Position relative to the un-rotated canvas top-left
        const canvasX = unrotX + displayW / 2;
        const canvasY = unrotY + displayH / 2;

        // Convert from display pixels to video pixels
        const videoX = canvasX * ((view.videoWidth || canvas.width) / displayW);
        const videoY = canvasY * ((view.videoHeight || canvas.height) / displayH);
        return [videoX, videoY];
    }

    // ======================================================================
    // Hit testing
    // ======================================================================

    /**
     * Compute the shortest distance from point (px, py) to a line segment
     * defined by endpoints (ax, ay) and (bx, by).
     * With `wedgeHalf` > 0 the edge is drawn as a wedge from A (that half-width)
     * to a tip at B, and the distance is measured from the wedge, 0 inside it.
     * @returns {number} Distance in the same coordinate space.
     */
    _pointToSegmentDist(px, py, ax, ay, bx, by, wedgeHalf) {
        const dx = bx - ax;
        const dy = by - ay;
        const lenSq = dx * dx + dy * dy;
        if (lenSq === 0) return Math.sqrt((px - ax) * (px - ax) + (py - ay) * (py - ay));
        // Project point onto segment, clamped to [0,1]
        var t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
        if (t < 0) t = 0;
        if (t > 1) t = 1;
        const projX = ax + t * dx;
        const projY = ay + t * dy;
        const dist = Math.sqrt((px - projX) * (px - projX) + (py - projY) * (py - projY));
        return wedgeHalf ? Math.max(0, dist - wedgeHalf * (1 - t)) : dist;
    }

    /**
     * Half-width of the wedges an instance type is drawn with, 0 when it draws
     * lines. `lineStyleId` is the Visibility row that styles it.
     * @private
     */
    _edgeWedgeHalf(lineStyleId, nodeSizeId) {
        const styleEl = document.getElementById(lineStyleId);
        if (!styleEl || styleEl.getAttribute('data-value') !== 'wedge') return 0;
        const sizeEl = document.getElementById(nodeSizeId);
        return wedgeHalfWidth(sizeEl ? parseInt(sizeEl.value) || 4 : 4);
    }

    /**
     * Display-to-video scale: how many video pixels span one CSS pixel on screen
     * for `viewName`, accounting for the view's current zoom. Multiply a
     * screen-space (CSS px) threshold by this to keep it constant on screen
     * regardless of zoom level / display size. Returns 1 if the view can't be
     * resolved.
     * @private
     */
    _displayToVideo(state, viewName) {
        if (!state) return 1;
        const view = this._findView(state, viewName);
        // The video box (see `canvasToVideo` for why not the overlay canvas).
        const boxEl = view ? (view.canvas || view.overlayCanvas) : null;
        if (boxEl) {
            const cssW = parseFloat(boxEl.style.width) || boxEl.offsetWidth;
            const zoom = view.zoom ? view.zoom.scale : 1;
            const displayW = cssW * zoom;
            if (displayW > 0) {
                return (view.videoWidth || boxEl.width) / displayW;
            }
        }
        return 1;
    }

    /**
     * Find the nearest visible node or edge to the given video-space position
     * in a specific camera view at a given frame.
     *
     * Hit testing checks nodes first (using visual node size as threshold),
     * then skeleton edges (using edge weight as threshold). Clicking empty
     * space between nodes/edges returns null.
     *
     * @param {number} videoX - X coordinate in video pixels
     * @param {number} videoY - Y coordinate in video pixels
     * @param {string} viewName - Camera view name
     * @param {number} frameIdx - Frame index
     * @returns {{
     *   instanceGroupIdx: number,
     *   instanceGroup: InstanceGroup,
     *   instanceIdx: number,
     *   nodeIdx: number,
     *   distance: number,
     * }|null} The nearest hit, or null if nothing is within threshold.
     */
    findNearestNode(videoX, videoY, viewName, frameIdx) {
        const hit = this._findNearestNodeShape(videoX, videoY, viewName, frameIdx);
        // A user node under the cursor wins; otherwise a node NAME under it
        // grabs its node, as in SLEAP, ahead of an edge or a prediction drawn
        // beneath the label.
        if (hit && hit.nodeIdx >= 0 && !hit.hitReprojected && !this._isPredictedHit(hit, viewName)) {
            return hit;
        }
        const label = this._findNodeLabel(viewName, frameIdx, videoX, videoY);
        if (label) {
            const groups = this._getInstanceGroups(frameIdx) || [];
            for (let g = 0; g < groups.length; g++) {
                if (groups[g].getInstance(viewName) !== label.instance) continue;
                return {
                    instanceGroupIdx: g,
                    instanceGroup: groups[g],
                    instanceIdx: g,
                    nodeIdx: label.nodeIdx,
                    // Loses to any node or edge of an ungrouped instance in
                    // `onMouseDown`'s comparison; ties with an ungrouped
                    // label go to that one, which is drawn on top.
                    distance: Number.MAX_VALUE,
                    hitReprojected: false,
                    viaLabel: true,
                };
            }
        }
        return hit;
    }

    /**
     * True when a `_findNearestNodeShape` hit is on a predicted instance.
     * @private
     */
    _isPredictedHit(hit, viewName) {
        const inst = hit.instanceGroup ? hit.instanceGroup.getInstance(viewName) : null;
        return !!inst && inst.type === 'predicted';
    }

    /**
     * The user-instance node whose NAME label is under (videoX, videoY) on
     * this view, from where the last overlay draw painted the labels
     * (`view.nodeLabelHits`, `ui/node-label-hits.js`). Only a draw of this
     * same frame counts.
     *
     * @returns {{instance: Object, nodeIdx: number}|null}
     * @private
     */
    _findNodeLabel(viewName, frameIdx, videoX, videoY) {
        const state = this._getState();
        const view = state ? this._findView(state, viewName) : null;
        const rec = view ? view.nodeLabelHits : null;
        if (!rec || rec.frameIdx !== frameIdx) return null;
        return findLabelHit(rec.entries, videoX, videoY, function (inst) {
            const t = inst.type || 'user';
            return t !== 'predicted' && t !== 'reprojected';
        });
    }

    /**
     * `findNearestNode`'s geometric test: nodes, then edges, no labels.
     * @private
     */
    _findNearestNodeShape(videoX, videoY, viewName, frameIdx) {
        const groups = this._getInstanceGroups(frameIdx);
        if (!groups || groups.length === 0) return null;

        // Compute a display-to-video scale factor so thresholds feel consistent
        // regardless of display size and zoom level.
        const state = this._getState();
        const displayToVideo = this._displayToVideo(state, viewName);

        // Node threshold = visual node size (video px) + screen-space padding (3 CSS px → video px)
        const sliderEl = document.getElementById('visUserNodeSize');
        const nodeSize = sliderEl ? parseInt(sliderEl.value) || 4 : 4;
        const nodeThreshold = nodeSize + 1 * displayToVideo;

        // Edge threshold = edge weight (video px) + screen-space padding (3 CSS px → video px)
        const edgeSliderEl = document.getElementById('visUserEdgeWeight');
        const edgeWeight = edgeSliderEl ? parseInt(edgeSliderEl.value) || 2 : 2;
        const edgeThreshold = edgeWeight + 1 * displayToVideo;

        // Get skeleton edges for edge hit testing
        const skeleton = (state && state.session) ? state.session.skeleton : null;
        const edges = skeleton ? skeleton.edges : null;

        let best = null;
        let bestDist = Infinity;

        // Two-pass hit testing: user instances first (front), then predicted/reprojected (back)
        const typePassFilters = [
            function(t) { return t !== 'predicted' && t !== 'reprojected'; },
            function(t) { return t === 'predicted' || t === 'reprojected'; },
        ];

        for (let pass = 0; pass < typePassFilters.length; pass++) {
            for (let g = 0; g < groups.length; g++) {
                const group = groups[g];

                // Collect candidate instances for this group in this view
                var candidates = [];
                var mainInst = group.getInstance(viewName);
                if (mainInst && mainInst.numNodes > 0) {
                    var mainType = mainInst.type || 'user';
                    var visUserEl = document.getElementById('visUser');
                    var visPredEl = document.getElementById('visPredicted');
                    var visReprojEl = document.getElementById('visReprojections');
                    var mainVisible = (mainType === 'user' && (!visUserEl || visUserEl.checked)) ||
                        (mainType === 'predicted' && (!visPredEl || visPredEl.checked)) ||
                        (mainType === 'reprojected' && (!visReprojEl || visReprojEl.checked));
                    if (mainVisible && typePassFilters[pass](mainType)) {
                        candidates.push({ inst: mainInst, isReproj: false });
                    }
                }
                // Also consider reprojected instance, but ONLY if there's no main
                // instance for this view — reprojected should never block clicking
                // the main instance (user or predicted)
                if (!mainInst || mainInst.numNodes === 0) {
                    var visReprojEl2 = document.getElementById('visReprojections');
                    if (typePassFilters[pass]('reprojected') &&
                        (!visReprojEl2 || visReprojEl2.checked)) {
                        var reprojInst = getOrComputeReprojectedInstance(group, viewName);
                        if (reprojInst && reprojInst.numNodes > 0) {
                            candidates.push({ inst: reprojInst, isReproj: true });
                        }
                    }
                }

                for (let ci = 0; ci < candidates.length; ci++) {
                    var instance = candidates[ci].inst;
                    var hitReprojected = candidates[ci].isReproj;

                    // --- Node hit testing ---
                    for (let n = 0; n < instance.numNodes; n++) {
                        if (!instance.hasPoint(n)) continue;

                        const dx = instance.getX(n) - videoX;
                        const dy = instance.getY(n) - videoY;
                        const dist = Math.sqrt(dx * dx + dy * dy);

                        if (dist < nodeThreshold && dist < bestDist) {
                            bestDist = dist;
                            best = {
                                instanceGroupIdx: g,
                                instanceGroup: group,
                                instanceIdx: g,
                                nodeIdx: n,
                                distance: dist,
                                hitReprojected: hitReprojected,
                            };
                        }
                    }

                    // --- Edge hit testing (only if no node was hit for this instance) ---
                    if (edges && !best) {
                        const wedgeHalf = hitReprojected
                            ? this._edgeWedgeHalf('visReprojLineStyle', 'visReprojNodeSize')
                            : instance.type === 'predicted'
                                ? this._edgeWedgeHalf('visPredPostLineStyle', 'visPredNodeSize')
                                : this._edgeWedgeHalf('visUserPostLineStyle', 'visUserNodeSize');
                        for (let ei = 0; ei < edges.length; ei++) {
                            const edge = edges[ei];
                            if (!instance.hasPoint(edge[0]) || !instance.hasPoint(edge[1])) continue;

                            const edgeDist = this._pointToSegmentDist(
                                videoX, videoY,
                                instance.getX(edge[0]), instance.getY(edge[0]),
                                instance.getX(edge[1]), instance.getY(edge[1]), wedgeHalf);

                            if (edgeDist < edgeThreshold && edgeDist < bestDist) {
                                bestDist = edgeDist;
                                best = {
                                    instanceGroupIdx: g,
                                    instanceGroup: group,
                                    instanceIdx: g,
                                    nodeIdx: -1, // edge hit, no specific node
                                    distance: edgeDist,
                                    hitReprojected: hitReprojected,
                                };
                            }
                        }
                    }
                }
            }
            // If we found a hit in the user pass, return immediately
            if (best) return best;
        }

        return best;
    }

    /**
     * True while plane annotations are editable — i.e. "Defining Plane Mode"
     * is on AND the app supplied the plane callbacks. Every plane branch below
     * is gated on this, so with no callbacks wired the whole feature is inert.
     * @returns {boolean}
     * @private
     */
    _planeEditable() {
        return !!(this.callbacks.isPlaneEditMode &&
            this.callbacks.isPlaneEditMode() &&
            this.callbacks.getPlaneInstances);
    }

    /**
     * True while Define Planes' Click corners is on: clicks off the plane
     * nodes belong to it (`ui/plane-click-corners.js`), so poses are not
     * edited.
     * @returns {boolean}
     * @private
     */
    _planeClickMode() {
        return !!(this._planeEditable() && this.callbacks.isPlaneClickMode &&
            this.callbacks.isPlaneClickMode());
    }

    /**
     * Find the nearest plane node (or plane edge) to a video-space position.
     *
     * Mirrors `findNearestNode`: nodes first, then edges, with the same
     * screen-space-constant thresholds so the feel matches pose editing at
     * every zoom level. An edge hit returns `nodeIdx: -1`, which the caller
     * resolves via `_resolveNearestNode`.
     *
     * Only the indices `getPlaneNodeIndices` reports as shown here are
     * considered — see that callback's note: an instance covers the feature's
     * whole node pool, so without the filter a node that draws nothing on this
     * view would still be grabbable.
     *
     * @param {number} videoX
     * @param {number} videoY
     * @param {string} viewName
     * @returns {{ plane: PlaneInstance, nodeIdx: number, distance: number }|null}
     */
    findNearestPlaneNode(videoX, videoY, viewName) {
        if (!this._planeEditable()) return null;
        const planes = this.callbacks.getPlaneInstances(viewName);
        if (!planes || planes.length === 0) return null;
        const shown = this.planeNodeIndexSet(viewName);

        const state = this._getState();
        const displayToVideo = this._displayToVideo(state, viewName);
        // Follow the shared Node Size slider so what you can grab is always
        // what you can see; `planeHitRadius` is the fallback when the plane
        // feature supplies no size callback.
        const nodeSize = this.callbacks.getPlaneNodeSize
            ? this.callbacks.getPlaneNodeSize() : this.planeHitRadius;
        const nodeThreshold = nodeSize + 3 + 2 * displayToVideo;
        const edgeThreshold = 3 + 2 * displayToVideo;

        let best = null;
        let bestDist = Infinity;

        for (let p = 0; p < planes.length; p++) {
            const plane = planes[p];
            if (!plane || plane.numNodes === 0) continue;

            for (let n = 0; n < plane.numNodes; n++) {
                if (shown && !shown.has(n)) continue;
                if (!plane.hasPoint(n)) continue;
                const dx = plane.getX(n) - videoX;
                const dy = plane.getY(n) - videoY;
                const dist = Math.sqrt(dx * dx + dy * dy);
                if (dist < nodeThreshold && dist < bestDist) {
                    bestDist = dist;
                    best = { plane: plane, nodeIdx: n, distance: dist };
                }
            }
        }
        // Nodes always win over edges, so only fall back to edge hit testing
        // when nothing landed on a node.
        if (best) return best;

        const edgesFor = this.callbacks.getPlaneEdges;
        if (!edgesFor) return null;
        for (let p2 = 0; p2 < planes.length; p2++) {
            const plane2 = planes[p2];
            if (!plane2 || plane2.numNodes === 0) continue;
            const edges = edgesFor(plane2) || [];
            for (let ei = 0; ei < edges.length; ei++) {
                const a = edges[ei][0], b = edges[ei][1];
                if (!plane2.hasPoint(a) || !plane2.hasPoint(b)) continue;
                const d = this._pointToSegmentDist(
                    videoX, videoY,
                    plane2.getX(a), plane2.getY(a),
                    plane2.getX(b), plane2.getY(b));
                if (d < edgeThreshold && d < bestDist) {
                    bestDist = d;
                    best = { plane: plane2, nodeIdx: -1, distance: d };
                }
            }
        }
        return best;
    }

    /**
     * The set of plane-node indices shown on a view, or null for "all".
     * @param {string} viewName
     * @returns {Set<number>|null}
     * @private
     */
    planeNodeIndexSet(viewName) {
        if (!this.callbacks.getPlaneNodeIndices) return null;
        const list = this.callbacks.getPlaneNodeIndices(viewName);
        return list ? new Set(list) : null;
    }

    /**
     * Select a plane placement (and optionally one of its nodes). Selecting a
     * plane clears the pose selection and vice versa — they are mutually
     * exclusive, so the status bar and panel never claim two things at once.
     *
     * @param {PlaneInstance|null} plane
     * @param {number} [nodeIdx=-1]
     */
    selectPlane(plane, nodeIdx) {
        if (nodeIdx === undefined) nodeIdx = -1;
        const changed = (this.selectedPlane !== plane ||
            this.selectedPlaneNodeIdx !== nodeIdx);
        this.selectedPlane = plane;
        this.selectedPlaneNodeIdx = nodeIdx;
        if (plane) {
            // Mutually exclusive with the pose selection.
            this.selectedInstanceGroup = null;
            this.selectedNodeIdx = -1;
            this.selectedReprojected = false;
            this.selectedUnlinked = null;
        }
        if (changed && this.callbacks.onPlaneSelectionChanged) {
            this.callbacks.onPlaneSelectionChanged(plane);
        }
    }

    /**
     * Find the nearest unlinked instance node to the given video-space position.
     *
     * @param {number} videoX
     * @param {number} videoY
     * @param {string} viewName
     * @param {number} frameIdx
     * @returns {{ unlinked: UnlinkedInstance, nodeIdx: number, distance: number }|null}
     */
    findNearestUnlinkedNode(videoX, videoY, viewName, frameIdx) {
        const hit = this._findNearestUnlinkedShape(videoX, videoY, viewName, frameIdx);
        // As `findNearestNode`: a user node wins, then a node's name label.
        if (hit && hit.nodeIdx >= 0 && hit.unlinked.instance &&
            hit.unlinked.instance.type !== 'predicted') {
            return hit;
        }
        const label = this._findNodeLabel(viewName, frameIdx, videoX, videoY);
        if (label) {
            const state = this._getState();
            const fg = state && state.session ? state.session.getFrameGroup(frameIdx) : null;
            const list = fg ? (fg.getUnlinkedInstances(viewName) || []) : [];
            for (let u = 0; u < list.length; u++) {
                if (list[u].instance !== label.instance) continue;
                return {
                    unlinked: list[u],
                    nodeIdx: label.nodeIdx,
                    distance: Number.MAX_VALUE,
                    viaLabel: true,
                };
            }
        }
        return hit;
    }

    /**
     * `findNearestUnlinkedNode`'s geometric test: nodes, then edges, no labels.
     * @private
     */
    _findNearestUnlinkedShape(videoX, videoY, viewName, frameIdx) {
        const state = this._getState();
        if (!state || !state.session) return null;

        const fg = state.session.getFrameGroup(frameIdx);
        if (!fg) return null;

        const unlinkedList = fg.getUnlinkedInstances(viewName);
        if (!unlinkedList || unlinkedList.length === 0) return null;

        // Compute display-to-video scale factor
        const displayToVideo = this._displayToVideo(state, viewName);

        // Node threshold = visual node size (video px) + screen-space padding (3 CSS px → video px)
        const sliderEl = document.getElementById('visUserNodeSize');
        const nodeSize = sliderEl ? parseInt(sliderEl.value) || 4 : 4;
        const nodeThreshold = nodeSize + 1 * displayToVideo;

        // Edge threshold = edge weight (video px) + screen-space padding (3 CSS px → video px)
        const edgeSliderEl = document.getElementById('visUserEdgeWeight');
        const edgeWeight = edgeSliderEl ? parseInt(edgeSliderEl.value) || 2 : 2;
        const edgeThreshold = edgeWeight + 1 * displayToVideo;

        // Get skeleton edges for edge hit testing
        const skeleton = state.session.skeleton;
        const edges = skeleton ? skeleton.edges : null;

        let best = null;
        let bestDist = Infinity;

        // Two-pass hit testing: user instances first (front), then predicted (back)
        const ulTypePassFilters = [
            function(t) { return t !== 'predicted'; },
            function(t) { return t === 'predicted'; },
        ];

        for (let pass = 0; pass < ulTypePassFilters.length; pass++) {
            for (let u = 0; u < unlinkedList.length; u++) {
                const ul = unlinkedList[u];
                if (ul.instance.numNodes === 0) continue;

                var ulType = ul.instance.type || 'user';
                var visUserChk = document.getElementById('visUser');
                var visPredChk = document.getElementById('visPredicted');
                if (ulType === 'user' && visUserChk && !visUserChk.checked) continue;
                if (ulType === 'predicted' && visPredChk && !visPredChk.checked) continue;

                if (!ulTypePassFilters[pass](ulType)) continue;

                // --- Node hit testing ---
                // Use <= so later (newer) instances in the array win ties,
                // matching the render order where newer instances draw on top.
                for (let n = 0; n < ul.instance.numNodes; n++) {
                    if (!ul.instance.hasPoint(n)) continue;

                    const dx = ul.instance.getX(n) - videoX;
                    const dy = ul.instance.getY(n) - videoY;
                    const dist = Math.sqrt(dx * dx + dy * dy);

                    if (dist < nodeThreshold && dist <= bestDist) {
                        bestDist = dist;
                        best = {
                            unlinked: ul,
                            nodeIdx: n,
                            distance: dist,
                        };
                    }
                }

                // --- Edge hit testing (only if no node was hit for this instance) ---
                if (edges && !best) {
                    const wedgeHalf = ulType === 'predicted'
                        ? this._edgeWedgeHalf('visPredPreLineStyle', 'visPredNodeSize')
                        : this._edgeWedgeHalf('visUserPreLineStyle', 'visUserNodeSize');
                    for (let ei = 0; ei < edges.length; ei++) {
                        const edge = edges[ei];
                        if (!ul.instance.hasPoint(edge[0]) || !ul.instance.hasPoint(edge[1])) continue;

                        const edgeDist = this._pointToSegmentDist(
                            videoX, videoY,
                            ul.instance.getX(edge[0]), ul.instance.getY(edge[0]),
                            ul.instance.getX(edge[1]), ul.instance.getY(edge[1]), wedgeHalf);

                        if (edgeDist < edgeThreshold && edgeDist <= bestDist) {
                            bestDist = edgeDist;
                            best = {
                                unlinked: ul,
                                nodeIdx: -1,
                                distance: edgeDist,
                            };
                        }
                    }
                }
            }
            if (best) return best;
        }

        return best;
    }

    // ======================================================================
    // Assignment mode
    // ======================================================================

    /**
     * Toggle assignment mode on/off.
     * @param {boolean} [enabled] - Force on/off; omit to toggle
     */
    setAssignmentMode(enabled) {
        if (enabled === undefined) enabled = !this.assignmentMode;
        this.assignmentMode = enabled;
        if (!enabled) {
            this.assignmentSelection = [];
        }
        this._requestRedraw();
    }

    /**
     * Toggle edit group mode on/off.
     * @param {boolean} enabled
     * @param {InstanceGroup} [group] - The group to edit (required when enabling)
     */
    setEditGroupMode(enabled, group) {
        this.editGroupMode = !!enabled;
        this.editGroupTarget = enabled ? group : null;
        this._requestRedraw();
    }

    /**
     * Add an unlinked instance to the assignment selection.
     * Only allows one selection per camera view.
     * @param {UnlinkedInstance} unlinked
     */
    addToAssignmentSelection(unlinked) {
        // Mutually exclusive with a grouped selection: clear any selected
        // InstanceGroup before building an unlinked multi-selection.
        if (this.selectedInstanceGroup) {
            this.selectedInstanceGroup = null;
            this.selectedNodeIdx = -1;
            this.selectedReprojected = false;
            if (this.callbacks.onSelectionChanged) {
                this.callbacks.onSelectionChanged(null, -1);
            }
        }
        // Check if we already have one from this camera — reject duplicates
        for (let i = 0; i < this.assignmentSelection.length; i++) {
            if (this.assignmentSelection[i].cameraName === unlinked.cameraName) {
                if (this.assignmentSelection[i].id === unlinked.id) {
                    // Toggle off: clicking the same instance removes it
                    this.assignmentSelection.splice(i, 1);
                    // …and it stops being THE selection. `selectedUnlinked` is
                    // what `_deleteSelected` acts on, while the amber ring is
                    // driven by `assignmentSelection` — leaving the two out of
                    // step meant a toggled-off instance was still armed for
                    // Delete with nothing on screen (and no highlighted row in
                    // the Ungrouped Instances table) to say so.
                    if (this.selectedUnlinked && this.selectedUnlinked.id === unlinked.id) {
                        this.selectedUnlinked = null;
                    }
                    this._requestRedraw();
                    if (this.callbacks.onAssignmentSelectionChanged) {
                        this.callbacks.onAssignmentSelectionChanged(this.assignmentSelection.length);
                    }
                    return;
                }
                // Different instance from same camera — replace
                this.assignmentSelection[i] = unlinked;
                this._requestRedraw();
                if (this.callbacks.onAssignmentSelectionChanged) {
                    this.callbacks.onAssignmentSelectionChanged(this.assignmentSelection.length);
                }
                return;
            }
        }
        this.assignmentSelection.push(unlinked);
        this._requestRedraw();
        if (this.callbacks.onAssignmentSelectionChanged) {
            this.callbacks.onAssignmentSelectionChanged(this.assignmentSelection.length);
        }
    }

    /**
     * Get the IDs of currently selected unlinked instances for assignment.
     * @returns {number[]}
     */
    getAssignmentSelectedIds() {
        return this.assignmentSelection.map(function (ul) { return ul.id; });
    }

    // ======================================================================
    // Selection
    // ======================================================================

    /**
     * Select an instance group and optionally a specific node.
     *
     * @param {InstanceGroup|null} instanceGroup - The group to select, or
     *   null to clear.
     * @param {number} [nodeIdx=-1] - Node index to select, or -1 for none.
     */
    select(instanceGroup, nodeIdx, reprojected) {
        if (nodeIdx === undefined) nodeIdx = -1;

        const changed = (
            this.selectedInstanceGroup !== instanceGroup ||
            this.selectedNodeIdx !== nodeIdx
        );

        this.selectedInstanceGroup = instanceGroup;
        this.selectedNodeIdx = nodeIdx;
        this.selectedReprojected = !!reprojected;

        // A pose selection and a plane selection are mutually exclusive (see
        // selectPlane) so exactly one thing is ever reported as selected.
        if (this.selectedPlane) this.selectPlane(null, -1);

        // When clearing linked selection (null), also clear unlinked selection
        if (!instanceGroup) {
            this.selectedUnlinked = null;
        } else {
            // A grouped selection is mutually exclusive with unlinked
            // multi-selection. Selecting an InstanceGroup must clear any
            // pending assignment selection so the user can't form a new
            // group that mixes a GroupedInstance with UnlinkedInstances.
            this.selectedUnlinked = null;
            if (this.assignmentMode || this.assignmentSelection.length > 0) {
                this.assignmentSelection = [];
                this.assignmentMode = false;
                if (this.callbacks.onAssignmentSelectionChanged) {
                    this.callbacks.onAssignmentSelectionChanged(0);
                }
            }
        }

        if (changed && this.callbacks.onSelectionChanged) {
            this.callbacks.onSelectionChanged(this.selectedInstanceGroup, this.selectedNodeIdx);
        }
    }

    /**
     * Clear the current selection entirely (linked and unlinked).
     */
    clearSelection() {
        this.select(null, -1);
        this.selectedUnlinked = null;
        this.selectPlane(null, -1);
    }

    // ======================================================================
    // Mouse event handlers
    // ======================================================================

    /**
     * Handle mousedown on an overlay canvas.
     *
     * - Left click on node: select the instance group + node, begin drag.
     * - Left click on empty area: clear selection.
     * - Double-click on a predicted instance: convert to user instance.
     * - Right-click on a node: toggle node visibility (null <-> restore).
     *
     * @param {MouseEvent} e
     * @param {string} viewName
     */
    onMouseDown(e, viewName) {
        var state = this._getState();
        if (!state) return;

        // Any click ends an in-flight Alt+wheel rotation, so it cannot be
        // reinterpreted as part of whatever gesture starts here.
        this._commitRotateGesture();

        this.lastInteractedView = viewName;

        // A magnifier left up from the last drag shows a node this press is
        // moving on from; a new drag brings it back.
        hideDragMagnifiers();

        // Guard: clean up any stale drag state from a missed mouseup
        if (this.isDragging) {
            this._endDrag();
            // After cleaning up a stale drag, allow the new mousedown to drag
            this._canDrag = true;
        }

        this._canDrag = false;

        var coords = this.canvasToVideo(e.clientX, e.clientY, viewName);
        var vx = coords[0], vy = coords[1];
        var frameIdx = state.currentFrame;

        // --- Ctrl+click (Cmd+click on a Mac): copy the pose under the
        // pointer, as in SLEAP 1.6.5 (ui/pose-copy.js). The copy follows the
        // mouse until the button is let go. Off in Defining Plane Mode (which
        // locks Add Instance) and Edit Group mode (clicks edit the group):
        // there it is a plain click.
        if (isCopyPoseClick(e) && this._copyPoseAt(viewName, vx, vy, frameIdx)) {
            e.preventDefault();
            e.stopPropagation();
            e._consumedByInteraction = true;
            this._requestRedraw();
            return;
        }

        // --- Right-click / Ctrl+click on a Mac (its right-click): toggle node null ---
        if (isNodeToggleClick(e)) {
            e.preventDefault();

            // Planes take priority while Defining Plane Mode is on. Outside
            // that mode `_planeEditable()` is false and this never fires, so
            // normal annotation is untouched.
            var planeNullHit = this.findNearestPlaneNode(vx, vy, viewName);
            if (planeNullHit) {
                var pnIdx = planeNullHit.nodeIdx;
                if (pnIdx === -1) {
                    pnIdx = this._resolveNearestNode(planeNullHit.plane, vx, vy,
                        this.planeNodeIndexSet(viewName));
                }
                if (pnIdx < 0) return;
                // Nulling a plane node invalidates its 3D (`onPlaneChanged` >
                // `invalidateNode3D`), so it is a geometry edit like a drag —
                // and like a refused drag, the click still SELECTS, so the node
                // stays reachable.
                if (this.callbacks.isPlaneDataLocked &&
                    this.callbacks.isPlaneDataLocked()) {
                    this.selectPlane(planeNullHit.plane, -1);
                    this._requestRedraw();
                    return;
                }
                planeNullHit.plane.toggleNodeNull(pnIdx);
                this.selectPlane(planeNullHit.plane, -1);
                if (this.callbacks.onPlaneChanged) {
                    // `moved: false` — toggling a node off is not the user
                    // placing it, so it must not be treated as one. See the
                    // callback's doc for what turns on that distinction.
                    this.callbacks.onPlaneChanged(planeNullHit.plane, [pnIdx],
                        { moved: false });
                }
                this._requestRedraw();
                return;
            }
            // Clicking a plane's corners (ui/plane-click-corners.js): a right
            // click off the nodes is a corner that view does not see, not a
            // pose edit.
            if (this._planeClickMode()) return;

            // Check both linked (InstanceGroup) and unlinked instances
            var hit = this.findNearestNode(vx, vy, viewName, frameIdx);
            var ulHit = this.findNearestUnlinkedNode(vx, vy, viewName, frameIdx);

            // Prefer unlinked (ungrouped) when equal distance — they render on top
            if (hit && ulHit) {
                if (ulHit.distance <= hit.distance) hit = null;
                else ulHit = null;
            }

            if (hit) {
                // Determine which instance was hit (reprojected or main)
                var hitInstance;
                if (hit.hitReprojected) {
                    hitInstance = hit.instanceGroup.reprojectedInstances
                        ? hit.instanceGroup.reprojectedInstances.get(viewName) : null;
                } else {
                    hitInstance = hit.instanceGroup.getInstance(viewName);
                }
                // Block null toggle for predicted instances
                if (hitInstance && hitInstance.type === 'predicted') return;
                // Resolve edge hits to nearest node
                var nullNodeIdx = hit.nodeIdx;
                if (nullNodeIdx === -1) {
                    nullNodeIdx = this._resolveNearestNode(hitInstance, vx, vy);
                }
                if (nullNodeIdx < 0) return; // no valid node found
                // Select group and toggle null
                this.select(hit.instanceGroup, -1, hit.hitReprojected);
                if (hit.hitReprojected) {
                    // Toggle null directly on the reprojected instance
                    hitInstance.toggleNulled(nullNodeIdx);
                    this._requestRedraw();
                    if (this.callbacks.onNodeSetNull) {
                        this.callbacks.onNodeSetNull(viewName, hit.instanceGroup, nullNodeIdx);
                    }
                } else {
                    this._toggleNodeNull(viewName, hit.instanceGroup, nullNodeIdx);
                }
            } else if (ulHit) {
                var ulInst = ulHit.unlinked.instance;
                if (ulInst && ulInst.type === 'predicted') return;
                // Resolve edge hits to nearest node
                var ulNullNodeIdx = ulHit.nodeIdx;
                if (ulNullNodeIdx === -1) {
                    ulNullNodeIdx = this._resolveNearestNode(ulInst, vx, vy);
                }
                if (ulNullNodeIdx < 0) return;
                // Toggle null directly on the unlinked instance (`toggleNulled`
                // also clears a loaded node's occlusion when un-hiding it).
                ulInst.toggleNulled(ulNullNodeIdx);
                this._requestRedraw();
                if (this.callbacks.onUnlinkedNodeSetNull) {
                    this.callbacks.onUnlinkedNodeSetNull(viewName, ulInst, ulNullNodeIdx);
                }
            }
            return;
        }

        // --- Left click only ---
        if (e.button !== 0) return;

        // --- Plane annotation (Defining Plane Mode only) ---
        // Checked before everything else so a plane node is always grabbable
        // while the mode is on, even when it sits on top of a pose instance.
        // A MISS falls through to the normal handling below, so pose editing
        // keeps working inside the mode.
        var planeHit = this.findNearestPlaneNode(vx, vy, viewName);
        if (planeHit) {
            var planeInst = planeHit.plane;
            var planeNodeIdx = planeHit.nodeIdx;
            if (planeNodeIdx === -1) {
                planeNodeIdx = this._resolveNearestNode(planeInst, vx, vy,
                    this.planeNodeIndexSet(viewName));
            }
            this.selectPlane(planeInst, -1);
            if (planeNodeIdx >= 0) {
                // Ask the plane feature whether this drag may start at all (a
                // pinned node refuses) and, for an Alt+drag, which points it
                // may carry — a plane instance covers every node in the pool,
                // so translating all of them would drag unrelated planes too.
                var planePlan = this.callbacks.beginPlaneDrag
                    ? this.callbacks.beginPlaneDrag(viewName, planeNodeIdx, !!e.altKey)
                    : { allowed: true, indices: null };
                // Alt+drag translates the whole plane; plain drag moves the
                // one node. Same two modes as a UserInstance drag — see
                // _startDrag's `altDragSource`.
                if (!planePlan || planePlan.allowed !== false) {
                    this._startDrag(viewName, -1, planeNodeIdx, vx, vy, null,
                        e.altKey ? planeInst : null, planeInst,
                        planePlan ? planePlan.indices : null);
                }
            }
            e.preventDefault();
            e.stopPropagation();
            e._consumedByInteraction = true;
            this._requestRedraw();
            return;
        }
        // Clicking a plane's corners: a press off the nodes is a corner on
        // release, or a pan if it moves, never a pose edit. Not consumed, so
        // the view still pans.
        if (this._planeClickMode()) return;

        // --- Edit Group mode: intercept clicks ---
        if (this.editGroupMode && this.editGroupTarget) {
            var egLinked = this.findNearestNode(vx, vy, viewName, frameIdx);
            var egUnlinked = this.findNearestUnlinkedNode(vx, vy, viewName, frameIdx);

            // Skip reprojected hits — only interact with real instances in edit group mode
            if (egLinked && egLinked.hitReprojected) {
                egLinked = null;
            }

            if (egLinked) {
                // Check if clicked instance belongs to the edit target group
                if (egLinked.instanceGroup === this.editGroupTarget) {
                    // Remove this instance from the group
                    if (this.callbacks.onEditGroupRemove) {
                        this.callbacks.onEditGroupRemove(this.editGroupTarget, viewName);
                    }
                } else {
                    // Instance belongs to another group
                    if (this.callbacks.onEditGroupError) {
                        this.callbacks.onEditGroupError('Cannot add: instance belongs to another group');
                    }
                }
            } else if (egUnlinked) {
                var group = this.editGroupTarget;
                // Validate: can't add if group already has this view
                if (group.getInstance(viewName)) {
                    if (this.callbacks.onEditGroupError) {
                        this.callbacks.onEditGroupError('Cannot add: group already has an instance from this view');
                    }
                } else {
                    if (this.callbacks.onEditGroupAdd) {
                        this.callbacks.onEditGroupAdd(group, viewName, egUnlinked.unlinked);
                    }
                }
            }
            // Consume event only if a node/instance was clicked;
            // let empty-space clicks pass through for pan/zoom.
            if (egLinked || egUnlinked) {
                e.preventDefault();
                e.stopPropagation();
                e._consumedByInteraction = true;
                this._requestRedraw();
            }
            return;
        }

        // --- Shift+click on a node or its name: mark the pose done (every
        // node touched), as in SLEAP 1.6.5 (pose/pose-done.js). After the plane
        // and Edit Group handling above, so a plane node and a group edit take
        // a Shift+click as a plain click. Anywhere else (an edge, empty space)
        // it is a plain click too.
        if (isMarkDoneClick(e) && this._markPoseDoneAt(viewName, vx, vy, frameIdx)) {
            e.preventDefault();
            e.stopPropagation();
            e._consumedByInteraction = true;
            this._requestRedraw();
            return;
        }

        // --- Find the closest node (linked or unlinked) ---
        var linkedHit = this.findNearestNode(vx, vy, viewName, frameIdx);
        var ulHit = this.findNearestUnlinkedNode(vx, vy, viewName, frameIdx);

        var useLinked = false;
        var useUnlinked = false;
        if (linkedHit && ulHit) {
            // In assignment mode, prefer unlinked targets so clicks always
            // add to the assignment selection instead of exiting the mode.
            if (this.assignmentMode) {
                useUnlinked = true;
            } else {
                // Grouped instances always win over unlinked predicted —
                // user labels take priority, and predicted groups auto-convert on click
                var ulIsPredicted = ulHit.unlinked.instance && ulHit.unlinked.instance.type === 'predicted';
                if (ulIsPredicted) {
                    useLinked = true;
                } else {
                    // Both are user type — prefer closer, unlinked wins ties (renders on top)
                    useLinked = linkedHit.distance < ulHit.distance;
                    useUnlinked = !useLinked;
                }
            }
        } else if (linkedHit) {
            useLinked = true;
        } else if (ulHit) {
            useUnlinked = true;
        }

        // --- Double-click on reprojected instance: create user instance ---
        if (e.detail >= 2 && useLinked && linkedHit.hitReprojected) {
            if (this.callbacks.onDoubleClickReprojected) {
                this.callbacks.onDoubleClickReprojected(linkedHit.instanceGroup, viewName);
            }
            e.preventDefault();
            e.stopPropagation();
            e._consumedByInteraction = true;
            this._requestRedraw();
            return;
        }

        // --- Double-click on linked predicted instance: clone as user group ---
        if (e.detail >= 2 && useLinked) {
            var firstGroupInst = linkedHit.instanceGroup.instances.values().next().value;
            if (firstGroupInst && firstGroupInst.type === 'predicted') {
                // Clone predicted group as a new user group, keeping original intact
                if (this.callbacks.onClonePredictedGroup) {
                    this.callbacks.onClonePredictedGroup(linkedHit.instanceGroup);
                }
                e.preventDefault();
                e.stopPropagation();
                e._consumedByInteraction = true;
                this._requestRedraw();
                return;
            }
        }

        // --- Linked node: select or drag ---
        if (useLinked) {
            this.selectedUnlinked = null;
            // Exit assignment mode if active
            if (this.assignmentMode) {
                this.assignmentSelection = [];
                this.setAssignmentMode(false);
                if (this.callbacks.onAssignmentCancelled) {
                    this.callbacks.onAssignmentCancelled();
                }
            }
            var hitInst = linkedHit.instanceGroup.getInstance(viewName);
            // Block drag for reprojected; auto-convert predicted to user for editing
            if (linkedHit.hitReprojected) {
                // Reprojected hit only occurs when no main instance exists for this view
                // (findNearestNode excludes reprojected when main exists)
                // Select only — double-click handled separately above
                this.select(linkedHit.instanceGroup, linkedHit.nodeIdx, true);
                this._requestRedraw();
                e.preventDefault();
                e.stopPropagation();
                e._consumedByInteraction = true;
            } else if (hitInst && hitInst.type === 'reprojected') {
                // Reprojected (non-editable projection): select only, no drag
                this.select(linkedHit.instanceGroup, linkedHit.nodeIdx);
                this._requestRedraw();
                e.preventDefault();
                e.stopPropagation();
                e._consumedByInteraction = true;
            } else if (hitInst && hitInst.type === 'predicted') {
                // Predicted instance: auto-convert to user so it becomes editable,
                // then fall through to the drag logic below.
                this._convertToUserInstance(linkedHit.instanceGroup);
                hitInst = linkedHit.instanceGroup.getInstance(viewName);
            }

            // User instance (or freshly converted predicted): select + drag
            if (hitInst && hitInst.type !== 'reprojected' && !linkedHit.hitReprojected) {
                // Resolve edge hits (nodeIdx=-1) to the nearest node
                var dragNodeIdx = linkedHit.nodeIdx;
                if (dragNodeIdx === -1) {
                    dragNodeIdx = this._resolveNearestNode(hitInst, vx, vy);
                }
                // Select group only (no node-level selection) — matches
                // ungrouped behavior where dragging doesn't require
                // pre-selecting a specific node.
                this.select(linkedHit.instanceGroup, -1);
                // Always start drag — thresholdMet in _startDrag prevents
                // accidental movement on click-without-drag.
                if (dragNodeIdx >= 0) {
                    this._startDrag(viewName, linkedHit.instanceGroupIdx, dragNodeIdx,
                        vx, vy, null, e.altKey ? linkedHit.instanceGroup.getInstance(viewName) : null);
                    if (linkedHit.viaLabel) this._grabByLabel(hitInst, dragNodeIdx, vx, vy);
                }
                e.preventDefault();
                e.stopPropagation();
                e._consumedByInteraction = true;
            }

        // --- Unlinked node: double-click predicted → create user instance ---
        } else if (useUnlinked && e.detail >= 2 && ulHit.unlinked.instance && ulHit.unlinked.instance.type === 'predicted') {
            var predInst = ulHit.unlinked.instance;
            // Compute centroid of visible points for placing missing nodes
            var _cx = 0, _cy = 0, _cc = 0;
            for (var _pi = 0; _pi < predInst.numNodes; _pi++) {
                if (predInst.hasPoint(_pi)) {
                    _cx += predInst.getX(_pi); _cy += predInst.getY(_pi); _cc++;
                }
            }
            if (_cc > 0) { _cx = Math.round(_cx / _cc); _cy = Math.round(_cy / _cc); }
            var _nulled = new Set();
            var _nullCount = 0;
            for (var _ni = 0; _ni < predInst.numNodes; _ni++) {
                if (!predInst.hasPoint(_ni)) _nullCount++;
            }
            var _nullIdx = 0;
            var clonedPoints = predInst.toPointsArray().map(function(pt, idx) {
                if (pt != null) return [pt[0], pt[1]];
                // Missing point — fan out from centroid so they don't overlap
                if (_cc > 0) {
                    _nulled.add(idx);
                    var angle = (2 * Math.PI * _nullIdx) / Math.max(_nullCount, 1);
                    var spread = 20;
                    _nullIdx++;
                    return [Math.round(_cx + Math.cos(angle) * spread),
                            Math.round(_cy + Math.sin(angle) * spread)];
                }
                return null;
            });
            var newInst = new Instance(clonedPoints, predInst.trackIdx, 'user', 1.0);
            newInst.markAllUntouched();        // a copy of a prediction: nothing touched yet
            if (_nulled.size > 0) newInst.nulledNodes = _nulled;
            newInst.modified = true;
            var newUl = state.session.addUnlinkedInstance(frameIdx, viewName, newInst);
            this.select(null, -1);
            // Match the regular unlinked-click flow: enter assignment mode
            // (if not already on) and add the new user via
            // `addToAssignmentSelection`. The latter handles same-camera
            // replacement automatically — the original predicted's entry
            // for this camera gets swapped out for the new user, so its
            // selection highlight goes away. Crucially, OTHER cameras'
            // entries in `assignmentSelection` are preserved so any
            // multi-select in progress survives the double-click.
            if (!this.assignmentMode) {
                this.assignmentMode = true;
            }
            this.selectedUnlinked = newUl;
            this.addToAssignmentSelection(newUl);
            if (this.callbacks.onUserInstanceCreated) {
                this.callbacks.onUserInstanceCreated(viewName, clonedPoints);
            }
            e.preventDefault();
            e.stopPropagation();
            e._consumedByInteraction = true;
            this._requestRedraw();

        // --- Unlinked node: select, auto-enter assignment mode, or drag ---
        } else if (useUnlinked) {
            this.select(null, -1);
            this.selectedUnlinked = ulHit.unlinked;
            // Auto-enter assignment mode
            if (!this.assignmentMode) {
                this.assignmentMode = true;
                this.assignmentSelection = [];
            }
            // Check if already selected (for deselect-on-click-only logic)
            var wasAlreadySelected = false;
            for (var asi = 0; asi < this.assignmentSelection.length; asi++) {
                if (this.assignmentSelection[asi].id === ulHit.unlinked.id) {
                    wasAlreadySelected = true;
                    break;
                }
            }
            // Always ensure selected on mousedown (don't toggle yet)
            if (!wasAlreadySelected) {
                this.addToAssignmentSelection(ulHit.unlinked);
            }
            // Still allow drag for repositioning
            // Block drag for predicted unlinked instances (select only)
            var ulInstType = ulHit.unlinked.instance ? ulHit.unlinked.instance.type : 'user';
            if (ulInstType !== 'predicted') {
                // Store flag for mouseup to decide whether to deselect
                this._unlinkedWasSelected = wasAlreadySelected;
                this._unlinkedClickTarget = ulHit.unlinked;
                // Resolve edge hits to nearest node
                var ulDragNodeIdx = ulHit.nodeIdx;
                if (ulDragNodeIdx === -1) {
                    ulDragNodeIdx = this._resolveNearestNode(ulHit.unlinked.instance, vx, vy);
                }
                if (ulDragNodeIdx >= 0) {
                    this._startDrag(viewName, -1, ulDragNodeIdx,
                        vx, vy, ulHit.unlinked, e.altKey ? ulHit.unlinked : null);
                    if (ulHit.viaLabel) this._grabByLabel(ulHit.unlinked.instance, ulDragNodeIdx, vx, vy);
                }
            } else {
                // Predicted: no drag, toggle immediately on click
                if (wasAlreadySelected) {
                    this.addToAssignmentSelection(ulHit.unlinked); // toggles off
                }
            }
            e.preventDefault();
            e.stopPropagation();
            e._consumedByInteraction = true;

        // --- Clicked empty space: clear selection, maybe keep assignment mode ---
        } else {
            if (this.assignmentMode) {
                // Check if the click is in a different view than any selected
                var clickedInNewView = true;
                for (var ai = 0; ai < this.assignmentSelection.length; ai++) {
                    if (this.assignmentSelection[ai].cameraName === viewName) {
                        clickedInNewView = false;
                        break;
                    }
                }
                if (clickedInNewView && viewName) {
                    // Clicking empty space in a new view: keep assignment mode active
                } else {
                    // Same view or outside views: exit assignment mode
                    this.assignmentSelection = [];
                    this.setAssignmentMode(false);
                    if (this.callbacks.onAssignmentCancelled) {
                        this.callbacks.onAssignmentCancelled();
                    }
                }
            }
            this.clearSelection();
            // Double-click on empty space: reset zoom — unless the view has
            // just done so (`_viewZoomReset`: Alt+double-click anywhere in the
            // view, `loading/video.js`, as in SLEAP 1.6.5).
            if (e.detail >= 2 && !e._viewZoomReset && this.callbacks.onDoubleClickEmpty) {
                this.callbacks.onDoubleClickEmpty(viewName);
            }
        }

        this._requestRedraw();
    }

    /**
     * Handle mousemove on an overlay canvas (hover tracking only).
     * During active drags, movement is handled by _onDragMove at the
     * document level instead.
     *
     * @param {MouseEvent} e
     * @param {string} viewName
     */
    onMouseMove(e, viewName) {
        // During drags, all movement is handled by _onDragMove (document-level)
        if (this.isDragging) return;

        var state = this._getState();
        if (!state) return;

        var coords = this.canvasToVideo(e.clientX, e.clientY, viewName);
        var vx = coords[0], vy = coords[1];

        // Track cursor position for new instance placement
        this.lastCursorPos = [vx, vy];
        this.lastInteractedView = viewName;

        // Plane hover takes priority for the same reason mousedown does —
        // inside the mode a plane node must always be the thing you can grab.
        var prevPlaneHover = this.hoveredPlaneNode;
        var planeHover = this.findNearestPlaneNode(vx, vy, viewName);
        var planeHoverNodeIdx = planeHover ? planeHover.nodeIdx : -1;
        if (planeHover && planeHoverNodeIdx === -1) {
            planeHoverNodeIdx = this._resolveNearestNode(planeHover.plane, vx, vy,
                this.planeNodeIndexSet(viewName));
        }
        this.hoveredPlaneNode = planeHover
            ? { viewName: viewName, planeId: planeHover.plane.id, nodeIdx: planeHoverNodeIdx }
            : null;
        var planeHoverChanged = !this._planeHoversEqual(prevPlaneHover, this.hoveredPlaneNode);

        // Update hover state
        var frameIdx = state.currentFrame;
        var hit = planeHover ? null : this.findNearestNode(vx, vy, viewName, frameIdx);
        // A grouped node's name loses to an ungrouped user instance under it,
        // as on a press (`onMouseDown`), so the hover shows what a press grabs.
        if (hit && hit.viaLabel) {
            var ulOver = this.findNearestUnlinkedNode(vx, vy, viewName, frameIdx);
            if (ulOver && ulOver.unlinked.instance &&
                ulOver.unlinked.instance.type !== 'predicted') hit = null;
        }

        var prevHover = this.hoveredNode;
        if (hit) {
            this.hoveredNode = {
                viewName: viewName,
                instanceGroupIdx: hit.instanceGroupIdx,
                nodeIdx: hit.nodeIdx,
            };
        } else {
            this.hoveredNode = null;
        }

        // Also check unlinked instances for cursor feedback
        var hoverUnlinked = false;
        var ulHit = null;
        if (!this.hoveredNode && !planeHover) {
            ulHit = this.findNearestUnlinkedNode(vx, vy, viewName, frameIdx);
            if (ulHit) hoverUnlinked = true;
        }

        // The node's name, and a prediction's per-node score, as SLEAP's
        // tooltip shows them (ui/node-tooltip.js).
        // Not over a name label: the name is already right there.
        var overLabel = (hit && hit.viaLabel) || (!hit && ulHit && ulHit.viaLabel);
        setNodeTooltipTarget(overLabel ? null
            : this._nodeTooltipTarget(state, viewName, frameIdx, hit, ulHit),
            e.clientX, e.clientY);

        // Update cursor style on the overlay canvas
        var anyHover = this.hoveredNode || hoverUnlinked || planeHover;
        var view = this._findView(state, viewName);
        if (view && view.overlayCanvas) {
            if (anyHover && e.altKey) {
                view.overlayCanvas.style.cursor = 'move';
            } else {
                view.overlayCanvas.style.cursor = anyHover ? 'pointer' : 'default';
            }
        }

        // Redraw if hover state changed (for highlight rendering)
        var hoverChanged = !this._hoveredNodesEqual(prevHover, this.hoveredNode);
        if (hoverChanged || planeHoverChanged) {
            this._requestRedraw();
        }
    }

    /**
     * What the node tooltip says about this hover, or null when it says
     * nothing: on an edge (SLEAP's tooltips are on nodes), a plane node, or
     * empty space. The score is the node's own, and only a prediction has one
     * (`Session.predictedNodeScore`); a reprojection is named without one.
     *
     * `color` is the color the hovered instance is drawn FROM — its group's,
     * or for an ungrouped one its track's, darkened when it shares a track
     * number with another ungrouped instance in the view — taken from the same
     * functions the renderer uses (`ui/overlays.js`), in the current Tracks /
     * Identity mode. Where skeletons overlap, that is what says which one the
     * tip is about.
     *
     * @param {Object} state
     * @param {string} viewName
     * @param {number} frameIdx
     * @param {Object|null} hit - `findNearestNode`'s result
     * @param {Object|null} ulHit - `findNearestUnlinkedNode`'s result
     * @returns {{key: string, text: string, frameIdx: number, color: string|null}|null}
     * @private
     */
    _nodeTooltipTarget(state, viewName, frameIdx, hit, ulHit) {
        const session = state.session;
        if (!session || !session.skeleton || !session.skeleton.nodes) return null;
        const byIdentity = !!state.colorByIdentity;
        let inst = null, nodeIdx = -1, who = '', color = null;
        if (hit) {
            nodeIdx = hit.nodeIdx;
            who = 'g' + hit.instanceGroupIdx + (hit.hitReprojected ? 'r' : '');
            if (!hit.hitReprojected) inst = hit.instanceGroup.getInstance(viewName);
            if (nodeIdx >= 0) color = getGroupColor(hit.instanceGroup, session, byIdentity, frameIdx, viewName);
        } else if (ulHit) {
            nodeIdx = ulHit.nodeIdx;
            who = 'u' + ulHit.unlinked.id;
            inst = ulHit.unlinked.instance;
            if (nodeIdx >= 0) {
                // Duplicates are counted per type, as the renderer draws
                // ungrouped predictions and user instances in separate passes.
                const fg = session.getFrameGroup(frameIdx);
                const list = fg ? fg.getUnlinkedInstances(viewName) : [];
                const dup = unlinkedDupIndices(list, inst.type || 'user').get(inst) || 0;
                color = unlinkedBaseColor(inst, dup, session, ulHit.unlinked.cameraName, byIdentity, frameIdx);
            }
        }
        const name = nodeIdx >= 0 ? session.skeleton.nodes[nodeIdx] : undefined;
        if (name == null) return null;
        return {
            key: viewName + '|' + frameIdx + '|' + who + '|' + nodeIdx,
            text: nodeTooltipText(name, session.predictedNodeScore(viewName, frameIdx, inst, nodeIdx)),
            frameIdx: frameIdx,
            color: color || null,
        };
    }

    /**
     * Compare two hoveredPlaneNode objects for equality.
     * @private
     */
    _planeHoversEqual(a, b) {
        if (a === b) return true;
        if (a == null || b == null) return false;
        return a.viewName === b.viewName && a.planeId === b.planeId &&
            a.nodeIdx === b.nodeIdx;
    }

    /**
     * Handle mouseup on an overlay canvas.
     *
     * If a drag was in progress: finalize the node position, mark the
     * instance as modified, and invoke the onNodeMoved callback so the
     * application can re-triangulate.
     *
     * @param {MouseEvent} e
     * @param {string} viewName
     */
    onMouseUp(e, viewName) {
        if (!this.isDragging || !this.dragInfo) return;

        const state = this._getState();
        if (!state) {
            this._endDrag();
            return;
        }

        const info = this.dragInfo;

        // Only finalize if the drag actually moved
        const dx = info.currentPos[0] - info.startPos[0];
        const dy = info.currentPos[1] - info.startPos[1];
        // A pure Alt+wheel rotation never clears the drag deadzone, so it has
        // to count as a change in its own right.
        const didRotate = !!info.rotationDeg;
        const didMove = didRotate ||
            (info.thresholdMet && Math.sqrt(dx * dx + dy * dy) > 0.5);

        if (didMove) {
            // Determine the instance being dragged (plane, linked or unlinked)
            let instance = null;
            let group = null;
            if (info.plane) {
                instance = info.plane;
            } else if (info.unlinked) {
                instance = info.unlinked.instance;
            } else {
                const groups = this._getInstanceGroups(state.currentFrame);
                if (groups && groups.length > info.instanceGroupIdx) {
                    group = groups[info.instanceGroupIdx];
                    instance = group.getInstance(info.viewName);
                }
            }

            if (instance && instance.numNodes > 0) {
                // A dragged pose instance is promoted to 'user' (that is how
                // nudging a prediction adopts it). A plane keeps its own type —
                // promoting it would put a PlaneInstance into the pose
                // pipeline's vocabulary.
                const promoteType = !info.plane;
                if (info.mode === 'instance' && info.originalPoints) {
                    // Whole-instance drag: finalize the rotate-then-translate,
                    // restricted to the grabbed plane's nodes when this is a
                    // plane (`indexFilter`).
                    const d = this._dragDelta(info);
                    this._applyInstanceTransform(instance, info.originalPoints,
                        info.pivot, info.rotationDeg, d[0], d[1], info.indexFilter);
                    // Moving the whole pose touches no node (as in SLEAP 1.6.5).
                    if (promoteType) instance.becomeUser();
                } else if (info.nodeIdx >= 0 && instance.numNodes > info.nodeIdx) {
                    // Single-node drag: finalize the single point
                    const t = this._nodeDragTarget(info, state);
                    instance.setPoint(info.nodeIdx, t[0], t[1]);
                    if (promoteType) {
                        instance.becomeUser();
                        instance.setUntouched(info.nodeIdx, false);
                    }
                }

                instance.modified = true;

                // Notify the application
                if (info.plane) {
                    if (this.callbacks.onPlaneChanged) {
                        // Name exactly which nodes moved, so the feature can
                        // invalidate their 3D and nothing else's.
                        this.callbacks.onPlaneChanged(info.plane,
                            info.mode === 'instance'
                                ? (info.indexFilter ? Array.from(info.indexFilter) : null)
                                : [info.nodeIdx],
                            { moved: true });
                    }
                } else if (group && this.callbacks.onNodeMoved) {
                    this.callbacks.onNodeMoved(
                        info.viewName,
                        group,
                        info.nodeIdx,
                        info.mode === 'instance'
                            ? [info.currentPos[0], info.currentPos[1]]
                            : this._nodeDragTarget(info, state).slice()
                    );
                } else if (info.unlinked && this.callbacks.onUnlinkedNodeMoved) {
                    this.callbacks.onUnlinkedNodeMoved(
                        info.viewName,
                        instance
                    );
                }
            }
        }

        // Deselect unlinked instance only on plain click (no drag) of already-selected instance
        if (!didMove && this._unlinkedWasSelected && this._unlinkedClickTarget) {
            this.addToAssignmentSelection(this._unlinkedClickTarget); // toggles off
        }
        this._unlinkedWasSelected = false;
        this._unlinkedClickTarget = null;

        this._endDrag();
        this._requestRedraw();
    }

    /**
     * Handle mouse leaving an overlay canvas. Clears hover state.
     *
     * @param {string} viewName
     */
    onMouseLeave(viewName) {
        if (this.lastInteractedView === viewName) {
            this.lastCursorPos = null;
        }
        hideNodeTooltip();
        var hadPlaneHover = false;
        if (this.hoveredPlaneNode && this.hoveredPlaneNode.viewName === viewName) {
            this.hoveredPlaneNode = null;
            hadPlaneHover = true;
        }
        if (hadPlaneHover || (this.hoveredNode && this.hoveredNode.viewName === viewName)) {
            this.hoveredNode = null;

            const state = this._getState();
            const view = state ? this._findView(state, viewName) : null;
            if (view && view.overlayCanvas) {
                view.overlayCanvas.style.cursor = 'default';
            }

            this._requestRedraw();
        }
    }

    // ======================================================================
    // Alt + wheel instance rotation
    // ======================================================================

    /**
     * Rigidly place every point of `instance` from the snapshot in
     * `originalPoints`: rotate `angleDeg` about `pivot`, then translate by
     * (dx, dy).
     *
     * Always recomputed from the snapshot rather than applied incrementally,
     * so a long burst of wheel ticks cannot accumulate rounding drift and the
     * rotation composes cleanly with an Alt+drag happening at the same time.
     *
     * Video coordinates are y-down, so a positive `angleDeg` reads as
     * clockwise on screen — the same sense as SLEAP's `setRotation`.
     *
     * Points absent from the snapshot stay absent; the pivot node is
     * invariant under the rotation and only follows the translation.
     *
     * @param {Instance} instance
     * @param {(number[]|null)[]} originalPoints
     * @param {number[]|null} pivot - [x, y] in video coords; no rotation without one
     * @param {number} angleDeg
     * @param {number} dx
     * @param {number} dy
     * @param {Set<number>|null} [indexFilter] - Move only these node indices.
     *   Plane annotation needs it: a `PlaneInstance` covers a SHARED node pool,
     *   so a drag must carry the grabbed plane's nodes and leave every other
     *   plane's where they are. null = every point, which is every pose drag.
     * @private
     */
    _applyInstanceTransform(instance, originalPoints, pivot, angleDeg, dx, dy, indexFilter) {
        const rad = (angleDeg || 0) * Math.PI / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const px = pivot ? pivot[0] : 0;
        const py = pivot ? pivot[1] : 0;
        const rotate = !!pivot && rad !== 0;

        for (let i = 0; i < instance.numNodes; i++) {
            if (indexFilter && !indexFilter.has(i)) continue;
            const p = originalPoints[i];
            if (!p) continue;
            if (rotate) {
                const ox = p[0] - px;
                const oy = p[1] - py;
                instance.setPoint(i,
                    px + ox * cos - oy * sin + dx,
                    py + ox * sin + oy * cos + dy);
            } else {
                instance.setPoint(i, p[0] + dx, p[1] + dy);
            }
        }
    }

    /**
     * Translation applied by the drag portion of an Alt+drag so far. Zero
     * until the drag deadzone is cleared, so scrolling without moving the
     * mouse rotates in place.
     * @param {Object} info - `this.dragInfo`
     * @returns {number[]} [dx, dy]
     * @private
     */
    _dragDelta(info) {
        if (!info.thresholdMet) return [0, 0];
        return [info.currentPos[0] - info.startPos[0],
                info.currentPos[1] - info.startPos[1]];
    }

    /**
     * The instance an active drag is moving (grouped or ungrouped), or null.
     * @param {Object} info - `this.dragInfo`
     * @returns {Instance|null}
     * @private
     */
    _dragInstance(info) {
        // A PLANE is carried on `dragInfo` directly: it lives outside
        // `frameGroups` and its drag passes `instanceGroupIdx = -1`, so the
        // group lookup below would index `groups[-1]` and throw. Checked first
        // for the same reason `_onDragMove` resolves it first.
        if (info.plane) return info.plane;
        if (info.unlinked) return info.unlinked.instance;
        const state = this._getState();
        if (!state) return null;
        if (info.instanceGroupIdx < 0) return null;
        const groups = this._getInstanceGroups(state.currentFrame);
        if (!groups || groups.length <= info.instanceGroupIdx) return null;
        return groups[info.instanceGroupIdx].getInstance(info.viewName);
    }

    /**
     * Wheel during an active Alt+drag (whole-instance drag): rotate the
     * instance about the node the drag started on.
     *
     * This is SLEAP's gesture — Alt+press a node, keep the button down, then
     * scroll (`QtNode.mousePressEvent` arms `dragParent` and sets the
     * transform origin; `QtNode.wheelEvent` turns the instance). As there, the
     * cursor does not have to stay over the node and Alt does not have to stay
     * down once the drag is armed: the handler is document-level, in the
     * capture phase, so it also beats the video cell's wheel-to-zoom.
     *
     * @param {WheelEvent} e
     * @private
     */
    _onDragWheel(e) {
        if (!this.isDragging || !this.dragInfo) return;
        const info = this.dragInfo;
        // A plain single-node drag has nothing to rotate — leave the wheel to
        // the zoom handler rather than silently swallowing it.
        if (info.mode !== 'instance' || !info.originalPoints || !info.pivot) return;

        const notches = wheelNotches(e);
        if (notches) {
            // Scroll up (negative deltaY) turns clockwise, matching SLEAP.
            info.rotationDeg -= notches * ROTATE_DEG_PER_NOTCH;
            const instance = this._dragInstance(info);
            if (instance && instance.numNodes > 0) {
                const d = this._dragDelta(info);
                this._applyInstanceTransform(instance, info.originalPoints,
                    info.pivot, info.rotationDeg, d[0], d[1], info.indexFilter);
            }
            this._requestRedraw();
        }

        e.preventDefault();
        e.stopPropagation();
    }

    /**
     * Handle a wheel event over an overlay canvas.
     *
     * Alt+wheel over a node rotates that node's instance about it, with no
     * mouse button held. This is a deliberate superset of SLEAP's gesture:
     * SLEAP requires the button to stay down, which on a macOS trackpad means
     * click-and-hold while two-finger scrolling. Hold-free Alt+wheel makes the
     * feature usable from a trackpad. The button-held form still works and is
     * handled by `_onDragWheel`.
     *
     * A wheel with no Alt is left alone, so plain scroll still zooms. An
     * Alt+wheel is ALWAYS consumed, even when there is nothing under the
     * cursor to turn: while Option is held the wheel belongs to rotation, and
     * a stray event that wandered off the skeleton must not zoom the view out
     * from under a rotation in progress. `loading/video.js` stands its
     * wheel-to-zoom down on `altKey` for the same reason, covering the
     * letterbox margin of the cell where this canvas is not under the cursor
     * at all. Releasing Option restores zoom immediately.
     *
     * @param {WheelEvent} e
     * @param {string} viewName
     */
    onWheel(e, viewName) {
        if (!e.altKey) return;
        // An armed Alt+drag owns the wheel; its document-level capture handler
        // normally stops the event before it reaches us, but never rotate twice.
        if (this.isDragging) return;

        const notches = wheelNotches(e);
        if (!notches) { this._consumeWheel(e); return; }

        const state = this._getState();
        if (!state) { this._consumeWheel(e); return; }

        let g = this._rotateGesture;
        if (g && (g.viewName !== viewName || g.frameIdx !== state.currentFrame)) {
            // The gesture belongs to another view or another frame — bank it
            // and start over rather than turning a stale instance.
            this._commitRotateGesture();
            g = null;
        }
        if (!g) {
            g = this._beginRotateGesture(e, viewName, state);
            // Nothing rotatable under the cursor. Swallow it anyway rather
            // than falling through to zoom — see the note above.
            if (!g) { this._consumeWheel(e); return; }
        }

        g.angleDeg -= notches * ROTATE_DEG_PER_NOTCH;
        this._applyInstanceTransform(g.instance, g.originalPoints, g.pivot,
            g.angleDeg, 0, 0);
        this._scheduleRotateCommit();
        this._requestRedraw();
        this._consumeWheel(e);
    }

    /**
     * Take a wheel event out of circulation: no browser default, and no
     * bubbling to the `.video-cell` wheel-to-zoom handler that encloses every
     * overlay canvas.
     * @param {WheelEvent} e
     * @private
     */
    _consumeWheel(e) {
        e.preventDefault();
        e.stopPropagation();
    }

    /**
     * Arm a hover rotation gesture on whatever editable instance sits under
     * the cursor. Mirrors the Alt+drag entry rules: reprojected instances are
     * not editable, a predicted one is converted to user first, and an edge
     * hit resolves to its nearest node.
     *
     * @param {WheelEvent} e
     * @param {string} viewName
     * @param {Object} state
     * @returns {Object|null} The new gesture, or null if there is nothing to rotate.
     * @private
     */
    _beginRotateGesture(e, viewName, state) {
        const coords = this.canvasToVideo(e.clientX, e.clientY, viewName);
        const vx = coords[0], vy = coords[1];
        const frameIdx = state.currentFrame;

        let instance = null;
        let group = null;
        let unlinked = null;

        const hit = this.findNearestNode(vx, vy, viewName, frameIdx);
        if (hit && !hit.hitReprojected) {
            group = hit.instanceGroup;
            let inst = group.getInstance(viewName);
            if (inst && inst.type === 'reprojected') return null;
            if (inst && inst.type === 'predicted') {
                this._convertToUserInstance(group);
                inst = group.getInstance(viewName);
            }
            instance = inst;
        } else if (!hit) {
            const ulHit = this.findNearestUnlinkedNode(vx, vy, viewName, frameIdx);
            // Predicted ungrouped instances are select-only, as for dragging.
            if (ulHit && ulHit.unlinked.instance &&
                ulHit.unlinked.instance.type !== 'predicted') {
                unlinked = ulHit.unlinked;
                instance = unlinked.instance;
            }
        }

        if (!instance || instance.numNodes === 0) return null;

        const nodeIdx = this._resolveNearestNode(instance, vx, vy);
        if (nodeIdx < 0) return null;

        const originalPoints = instance.toPointsArray();
        const pivot = originalPoints[nodeIdx];
        if (!pivot) return null;

        // Same feedback as starting an Alt+drag on the instance.
        if (group) this.select(group, -1);

        this._rotateGesture = {
            viewName: viewName,
            frameIdx: frameIdx,
            instance: instance,
            group: group,
            unlinked: unlinked,
            nodeIdx: nodeIdx,
            pivot: [pivot[0], pivot[1]],
            originalPoints: originalPoints,
            angleDeg: 0,
            timer: null,
        };
        return this._rotateGesture;
    }

    /**
     * (Re)start the idle timer that ends the current hover rotation gesture.
     * @private
     */
    _scheduleRotateCommit() {
        const g = this._rotateGesture;
        if (!g) return;
        if (g.timer !== null) clearTimeout(g.timer);
        const self = this;
        g.timer = setTimeout(function () { self._commitRotateGesture(); },
            ROTATE_IDLE_COMMIT_MS);
    }

    /**
     * End the in-flight hover rotation gesture, notifying the application the
     * same way a finished drag does. The points were already moved on each
     * wheel tick; this is the one deferred, expensive half (dirty flag,
     * re-triangulation, 3D rebuild).
     * @private
     */
    _commitRotateGesture() {
        const g = this._rotateGesture;
        if (!g) return;
        if (g.timer !== null) clearTimeout(g.timer);
        this._rotateGesture = null;

        if (!g.angleDeg) return;

        if (g.instance.type === 'predicted' && g.instance.becomeUser) g.instance.becomeUser();
        else g.instance.type = 'user';
        g.instance.modified = true;

        if (g.group && this.callbacks.onNodeMoved) {
            this.callbacks.onNodeMoved(g.viewName, g.group, g.nodeIdx,
                [g.pivot[0], g.pivot[1]]);
        } else if (g.unlinked && this.callbacks.onUnlinkedNodeMoved) {
            this.callbacks.onUnlinkedNodeMoved(g.viewName, g.instance);
        }
        this._requestRedraw();
    }

    // ======================================================================
    // Keyboard event handler
    // ======================================================================

    /**
     * Handle keydown events for interaction shortcuts.
     *
     * - Delete / Backspace: delete the selected instance (via callback).
     * - N: add a new empty instance at the current frame (via callback).
     * - C: create group from assignment selection.
     *
     * @param {KeyboardEvent} e
     */
    onKeyDown(e) {
        // Bank a pending Alt+wheel rotation before a key that might change the
        // frame (the arrows, Home/End, a frame jump) lands, so the commit
        // cannot attribute the edit to the frame the user moved to. Modifiers
        // are excluded — Alt is held down for the whole rotation gesture.
        if (e.key !== 'Alt' && e.key !== 'Shift' && e.key !== 'Control' &&
            e.key !== 'Meta' && e.key !== 'AltGraph') {
            this._commitRotateGesture();
        }

        // Do not intercept a key that belongs to whatever has focus (a text
        // field takes every key; a checkbox takes only Space) — see #163.
        if (shouldIgnoreShortcut(e)) return;

        const state = this._getState();
        if (!state) return;

        // Edit Group mode: Escape cancels, Enter finishes
        if (this.editGroupMode) {
            if (e.key === 'Escape') {
                e.preventDefault();
                if (this.callbacks.onEditGroupCancelled) {
                    this.callbacks.onEditGroupCancelled();
                }
                return;
            }
            if (e.key === 'Enter') {
                e.preventDefault();
                if (this.callbacks.onEditGroupFinished) {
                    this.callbacks.onEditGroupFinished();
                }
                return;
            }
        }

        switch (e.key) {
            case 'Delete':
            case 'Backspace': {
                if (this.selectedInstanceGroup || this.selectedUnlinked) {
                    e.preventDefault();
                    this._deleteSelected(e.shiftKey);
                }
                break;
            }

            // Legacy 'c' confirm-group key. The primary grouping shortcut is the
            // catalog-dispatched Shift+G (wired in ui-wiring.js); 'c' is kept as a
            // secondary alias that confirms a ready assignment selection.
            case 'c':
            case 'C': {
                if (!e.ctrlKey && !e.metaKey && !e.altKey) {
                    if (this.assignmentMode && this.assignmentSelection.length >= 2) {
                        e.preventDefault();
                        this._createGroupFromAssignment();
                    }
                }
                break;
            }
        }
    }

    // ======================================================================
    // Attach / Detach
    // ======================================================================

    /**
     * Attach event listeners to all overlay canvases and the document
     * (for keyboard).
     *
     * @param {Array<{ name: string, overlayCanvas: HTMLCanvasElement }>} views
     *   The view objects containing overlay canvases.
     */
    attach(views) {
        // Remove any previously-bound handlers so we never stack duplicates
        this.detach();

        if (!views || views.length === 0) return;

        var self = this;
        for (var vi = 0; vi < views.length; vi++) {
            var view = views[vi];
            var canvas = view.overlayCanvas;
            if (!canvas) continue;

            var viewName = view.name;

            // Create bound handlers so we can remove them later.
            // Use IIFE to capture viewName properly in the closure.
            var handlers = (function (vn) {
                return {
                    mousedown: function (e) { self.onMouseDown(e, vn); },
                    mousemove: function (e) { self.onMouseMove(e, vn); },
                    mouseup: function (e) {
                        if (!self.isDragging) {
                            self._canDrag = true;
                        }
                    },
                    mouseleave: function () { self.onMouseLeave(vn); },
                    contextmenu: function (e) { e.preventDefault(); },
                    wheel: function (e) { self.onWheel(e, vn); },
                };
            })(viewName);

            canvas.addEventListener('mousedown', handlers.mousedown);
            canvas.addEventListener('mousemove', handlers.mousemove);
            canvas.addEventListener('mouseup', handlers.mouseup);
            canvas.addEventListener('mouseleave', handlers.mouseleave);
            canvas.addEventListener('contextmenu', handlers.contextmenu);
            // Non-passive: Alt+wheel over a node rotates instead of zooming,
            // which needs preventDefault. The listener sits on the overlay
            // canvas, inside the `.video-cell` that owns wheel-to-zoom, so a
            // stopPropagation here is what keeps the two from both firing.
            canvas.addEventListener('wheel', handlers.wheel, { passive: false });

            this._boundHandlers.set(viewName, { canvas: canvas, handlers: handlers });
        }

        // Keyboard handler
        this._keyHandler = function (e) { self.onKeyDown(e); };
        document.addEventListener('keydown', this._keyHandler);
    }

    /**
     * Remove all event listeners that were added by attach().
     */
    detach() {
        for (var entry of this._boundHandlers.values()) {
            var canvas = entry.canvas;
            var h = entry.handlers;
            canvas.removeEventListener('mousedown', h.mousedown);
            canvas.removeEventListener('mousemove', h.mousemove);
            canvas.removeEventListener('mouseup', h.mouseup);
            canvas.removeEventListener('mouseleave', h.mouseleave);
            canvas.removeEventListener('contextmenu', h.contextmenu);
            canvas.removeEventListener('wheel', h.wheel, { passive: false });
        }
        this._boundHandlers.clear();

        // Bank an in-flight rotation before the listeners go away, so its
        // already-applied points are not left uncommitted.
        this._commitRotateGesture();

        // Clean up any active drag listeners
        this._removeDragListeners();

        if (this._keyHandler) {
            document.removeEventListener('keydown', this._keyHandler);
            this._keyHandler = null;
        }
    }

    // ======================================================================
    // Internal helpers
    // ======================================================================

    /**
     * Resolve an edge hit (nodeIdx === -1) to the nearest node.
     * When a click lands on a skeleton edge rather than directly on a node,
     * findNearestNode returns nodeIdx=-1. This method finds the closest
     * node to the click point so that drag and null-toggle work correctly.
     *
     * @param {Instance} instance - The instance whose points to search
     * @param {number} vx - Click X in video coordinates
     * @param {number} vy - Click Y in video coordinates
     * @param {Set<number>|null} [allowed] - Restrict to these indices. Plane
     *   annotation passes the nodes actually shown on the view, so an edge hit
     *   cannot resolve to a node that draws nothing there.
     * @returns {number} Resolved node index, or -1 if no valid node found
     * @private
     */
    _resolveNearestNode(instance, vx, vy, allowed) {
        if (!instance || instance.numNodes === 0) return -1;
        var bestIdx = -1;
        var bestDist = Infinity;
        for (var ni = 0; ni < instance.numNodes; ni++) {
            if (allowed && !allowed.has(ni)) continue;
            if (!instance.hasPoint(ni)) continue;
            var dx = instance.getX(ni) - vx;
            var dy = instance.getY(ni) - vy;
            var d = Math.sqrt(dx * dx + dy * dy);
            if (d < bestDist) {
                bestDist = d;
                bestIdx = ni;
            }
        }
        return bestIdx;
    }

    /**
     * Safely call getState from callbacks.
     * @returns {Object|null}
     * @private
     */
    _getState() {
        if (this.callbacks.getState) {
            return this.callbacks.getState();
        }
        return null;
    }

    /**
     * Safely call getInstanceGroups from callbacks.
     * @param {number} frameIdx
     * @returns {InstanceGroup[]|null}
     * @private
     */
    _getInstanceGroups(frameIdx) {
        if (this.callbacks.getInstanceGroups) {
            return this.callbacks.getInstanceGroups(frameIdx);
        }
        return null;
    }

    /**
     * Safely call requestRedraw from callbacks.
     * @private
     */
    _requestRedraw() {
        if (this.callbacks.requestRedraw) {
            this.callbacks.requestRedraw();
        }
    }

    /**
     * Find a view object by name from the current application state.
     * @param {Object} state
     * @param {string} viewName
     * @returns {Object|null}
     * @private
     */
    _findView(state, viewName) {
        if (!state || !state.views) return null;
        for (let i = 0; i < state.views.length; i++) {
            if (state.views[i].name === viewName) return state.views[i];
        }
        return null;
    }

    /**
     * Start a drag operation. Sets up document-level mousemove + mouseup
     * listeners so the drag works even if the mouse leaves the overlay canvas.
     *
     * @param {string} viewName
     * @param {number} instanceGroupIdx - Index in groups array, or -1 for unlinked
     * @param {number} nodeIdx
     * @param {number} vx - Start X in video coords
     * @param {number} vy - Start Y in video coords
     * @param {UnlinkedInstance|null} unlinked
     * @param {Object|null} altDragSource - If Alt+drag, the instance or unlinked to copy points from
     * @param {PlaneInstance|null} [plane] - When dragging a plane annotation,
     *   the instance itself. Planes live outside `frameGroups`, so unlike a
     *   grouped instance they cannot be re-resolved from `instanceGroupIdx`
     *   mid-drag and are carried on `dragInfo` directly.
     * @param {number[]|null} [indexFilter] - Whole-instance drags move only
     *   these node indices. Used by plane annotation, whose instance covers a
     *   shared node pool: an Alt+drag must carry the grabbed plane's nodes and
     *   leave every other plane's where they are. null = every point.
     * @private
     */
    _startDrag(viewName, instanceGroupIdx, nodeIdx, vx, vy, unlinked, altDragSource, plane,
        indexFilter) {
        // Clean up any previous drag listeners
        this._removeDragListeners();

        var originalPoints = null;
        var pivot = null;
        var mode = 'node';
        if (altDragSource) {
            mode = 'instance';
            var srcInst = unlinked ? unlinked.instance : altDragSource;
            if (srcInst && srcInst.numNodes > 0) {
                originalPoints = srcInst.toPointsArray();
                // The grabbed node is the rotation pivot for Alt+wheel, the
                // same point SLEAP passes to `setTransformOriginPoint`.
                var pv = (nodeIdx >= 0) ? originalPoints[nodeIdx] : null;
                if (pv) pivot = [pv[0], pv[1]];
            }
        }

        this.isDragging = true;
        // TODO(Pass 3): promote __mvguiDragging to a real shared module export
        // once video.js is converted. video.js currently reads window.__mvguiDragging.
        window.__mvguiDragging = true;
        this.dragInfo = {
            mode: mode,
            viewName: viewName,
            instanceGroupIdx: instanceGroupIdx,
            nodeIdx: nodeIdx,
            startPos: [vx, vy],
            currentPos: [vx, vy],
            unlinked: unlinked,
            plane: plane || null,
            originalPoints: originalPoints,
            indexFilter: (indexFilter && indexFilter.length) ? new Set(indexFilter) : null,
            pivot: pivot,
            rotationDeg: 0,
            thresholdMet: false,
        };

        // Install document-level listeners for the drag duration
        var self = this;
        this._dragMoveHandler = function (e) { self._onDragMove(e); };
        this._dragUpHandler = function (e) { self._onDragUp(e); };
        this._dragWheelHandler = function (e) { self._onDragWheel(e); };
        document.addEventListener('mousemove', this._dragMoveHandler, true); // capture phase
        document.addEventListener('mouseup', this._dragUpHandler, true); // capture phase
        // Capture phase and non-passive so Alt+wheel rotation beats the video
        // cell's wheel-to-zoom no matter where the cursor has wandered to.
        document.addEventListener('wheel', this._dragWheelHandler,
            { capture: true, passive: false });
    }

    /**
     * A node drag that began on the node's name label: from here on the node
     * moves with the cursor by the same offset it had at the press (SLEAP
     * hands the label's drag to its node, which moves by the drag's delta).
     * @private
     */
    _grabByLabel(instance, nodeIdx, vx, vy) {
        if (!this.dragInfo || !instance || !instance.hasPoint(nodeIdx)) return;
        this.dragInfo.grabOffset = [instance.getX(nodeIdx) - vx, instance.getY(nodeIdx) - vy];
    }

    /**
     * Where a single-node drag puts its node: under the cursor
     * (`info.currentPos`), or, for a drag started on the node's name, at the
     * offset it had from the cursor at the press. Both the moves and the
     * release go through this, or the release would snap the node back
     * under the cursor.
     * @returns {number[]} [x, y] in video px
     * @private
     */
    _nodeDragTarget(info, state) {
        if (!info.grabOffset) return info.currentPos;
        return [this._clampToView(state, info.viewName, info.currentPos[0] + info.grabOffset[0], 0),
            this._clampToView(state, info.viewName, info.currentPos[1] + info.grabOffset[1], 1)];
    }

    /**
     * `dragInfo` for the overlay's drag preview, whose `currentPos` is where
     * the dragged node IS (`_nodeDragTarget`), not the cursor: they differ
     * for a drag started on the node's name.
     * @returns {Object|null}
     */
    dragPreviewInfo() {
        const info = this.dragInfo;
        if (!info || !info.grabOffset || info.mode === 'instance') return info;
        return Object.assign({}, info, { currentPos: this._nodeDragTarget(info, this._getState()) });
    }

    /**
     * Clamp one video coordinate (axis 0 = x, 1 = y) to the view's video.
     * @private
     */
    _clampToView(state, viewName, v, axis) {
        if (v < 0) v = 0;
        var view = state ? this._findView(state, viewName) : null;
        if (view) {
            var max = axis === 0
                ? (view.videoWidth || (view.overlayCanvas ? view.overlayCanvas.width : 0))
                : (view.videoHeight || (view.overlayCanvas ? view.overlayCanvas.height : 0));
            if (max > 0 && v > max) v = max;
        }
        return v;
    }

    /**
     * Document-level mousemove during a drag. Uses capture phase so it
     * fires before any other handlers, preventing zoom interference.
     * @param {MouseEvent} e
     * @private
     */
    _onDragMove(e) {
        if (!this.isDragging || !this.dragInfo) return;

        var info = this.dragInfo;
        var coords = this.canvasToVideo(e.clientX, e.clientY, info.viewName);
        var vx = coords[0], vy = coords[1];

        // Clamp to view bounds so nodes can't be dragged outside the video
        var state = this._getState();
        if (state) {
            var view = this._findView(state, info.viewName);
            if (view) {
                var maxW = view.videoWidth || (view.overlayCanvas ? view.overlayCanvas.width : 0);
                var maxH = view.videoHeight || (view.overlayCanvas ? view.overlayCanvas.height : 0);
                if (vx < 0) vx = 0;
                if (vy < 0) vy = 0;
                if (maxW > 0 && vx > maxW) vx = maxW;
                if (maxH > 0 && vy > maxH) vy = maxH;
            }
        }

        info.currentPos = [vx, vy];

        // Require minimum movement before committing to a drag. The deadzone is a
        // constant ~3 CSS px on screen — converted to video px via displayToVideo
        // so it shrinks as you zoom in (otherwise a fixed 3 video-px deadzone
        // forces a large on-screen drag at high zoom, blocking fine adjustments).
        if (!info.thresholdMet) {
            var tdx = vx - info.startPos[0];
            var tdy = vy - info.startPos[1];
            var dragDeadzone = 3 * this._displayToVideo(state, info.viewName);
            if (Math.sqrt(tdx * tdx + tdy * tdy) < dragDeadzone) {
                return; // Don't update position yet
            }
            info.thresholdMet = true;
        }

        // Determine the instance being dragged
        var instance = null;
        if (info.plane) {
            instance = info.plane;
        } else if (info.unlinked) {
            instance = info.unlinked.instance;
        } else {
            if (!state) state = this._getState();
            if (state) {
                var groups = this._getInstanceGroups(state.currentFrame);
                if (groups && groups.length > info.instanceGroupIdx) {
                    var group = groups[info.instanceGroupIdx];
                    instance = group.getInstance(info.viewName);
                }
            }
        }

        if (instance && instance.numNodes > 0) {
            if (info.mode === 'instance' && info.originalPoints) {
                // Rotation (Alt+wheel) and translation share one transform so
                // the two compose within a single gesture. `indexFilter` keeps
                // a plane drag to the grabbed plane's own nodes.
                this._applyInstanceTransform(instance, info.originalPoints,
                    info.pivot, info.rotationDeg,
                    vx - info.startPos[0], vy - info.startPos[1],
                    info.indexFilter);
            } else if (info.nodeIdx >= 0 && instance.numNodes > info.nodeIdx) {
                var target = this._nodeDragTarget(info, state);
                instance.setPoint(info.nodeIdx, target[0], target[1]);
            }
        }

        this._showMagnifier(info, instance, state, e);

        e.preventDefault();
        e.stopPropagation();
        this._requestRedraw();
    }

    /**
     * The drag magnifier (`ui/drag-magnifier.js`): the video under the
     * grabbed node, zoomed, in the view's corner, where the node's own marker
     * does not hide it. The grabbed node is `info.nodeIdx` for a node drag
     * and the pivot of an Alt+drag; both are read off the instance after it
     * moved, so the inset follows the node, not the cursor.
     * @private
     */
    _showMagnifier(info, instance, state, e) {
        if (!instance || !(info.nodeIdx >= 0) || typeof instance.hasPoint !== 'function' ||
            !(info.nodeIdx < instance.numNodes) || !instance.hasPoint(info.nodeIdx)) return;
        if (!state) state = this._getState();
        const view = state ? this._findView(state, info.viewName) : null;
        if (!view) return;
        const d2v = this._displayToVideo(state, info.viewName);
        showDragMagnifier(view, [instance.getX(info.nodeIdx), instance.getY(info.nodeIdx)], {
            cssPerVideo: d2v > 0 ? 1 / d2v : 1,
            frameIdx: state.currentFrame,
            clientX: e ? e.clientX : NaN,
            clientY: e ? e.clientY : NaN,
        });
    }

    /**
     * Document-level mouseup during a drag. Finalizes the drag and removes
     * the temporary document listeners.
     * @param {MouseEvent} e
     * @private
     */
    _onDragUp(e) {
        if (!this.isDragging || !this.dragInfo) {
            this._endDrag();
            return;
        }

        // Delegate to the existing onMouseUp logic
        this.onMouseUp(e, this.dragInfo.viewName);
    }

    /**
     * End the current drag operation without finalizing (internal cleanup).
     * Removes document-level drag listeners.
     * @private
     */
    _endDrag() {
        // The magnifier stays a moment so its − / + can be clicked.
        if (this.dragInfo) releaseDragMagnifier(this.dragInfo.viewName);
        this.isDragging = false;
        this.dragInfo = null;
        window.__mvguiDragging = false;
        this._removeDragListeners();
    }

    /**
     * Remove temporary document-level drag listeners.
     * @private
     */
    _removeDragListeners() {
        if (this._dragMoveHandler) {
            document.removeEventListener('mousemove', this._dragMoveHandler, true);
            this._dragMoveHandler = null;
        }
        if (this._dragUpHandler) {
            document.removeEventListener('mouseup', this._dragUpHandler, true);
            this._dragUpHandler = null;
        }
        if (this._dragWheelHandler) {
            document.removeEventListener('wheel', this._dragWheelHandler,
                { capture: true });
            this._dragWheelHandler = null;
        }
    }

    /**
     * Compare two hoveredNode objects for equality.
     * @param {Object|null} a
     * @param {Object|null} b
     * @returns {boolean}
     * @private
     */
    _hoveredNodesEqual(a, b) {
        if (a === b) return true;
        if (a == null || b == null) return false;
        return (
            a.viewName === b.viewName &&
            a.instanceGroupIdx === b.instanceGroupIdx &&
            a.nodeIdx === b.nodeIdx
        );
    }

    /**
     * Toggle a node's null state (right-click action).
     * Nulled nodes keep their coordinates but are rendered grayed out
     * and excluded from triangulation.
     *
     * @param {string} viewName
     * @param {InstanceGroup} group
     * @param {number} nodeIdx
     * @private
     */
    _toggleNodeNull(viewName, group, nodeIdx) {
        const instance = group.getInstance(viewName);
        if (!instance || instance.numNodes === 0) return;

        // `toggleNulled` also clears a loaded node's occlusion when un-hiding
        // it, so the save writes it visible again.
        instance.toggleNulled(nodeIdx);

        if (this.callbacks.onNodeSetNull) {
            this.callbacks.onNodeSetNull(viewName, group, nodeIdx);
        }

        this._requestRedraw();
    }

    /**
     * Shift+click on a node or its name in `viewName` (pose/pose-done.js):
     * select the pose a plain click would take, without a drag, and if it is
     * a user pose mark every node touched, as SLEAP 1.6.5. A prediction or a
     * reprojection is selected and left as it was (a plain click would turn a
     * prediction into a user pose). Remembers the change for
     * `undoMarkPoseDone`.
     *
     * @returns {boolean} whether the press was taken (false: a plain click)
     * @private
     */
    _markPoseDoneAt(viewName, vx, vy, frameIdx) {
        if (this.editGroupMode) return false;
        var state = this._getState();
        if (!state || !state.session) return false;

        var linkedHit = this.findNearestNode(vx, vy, viewName, frameIdx);
        var ulHit = this.findNearestUnlinkedNode(vx, vy, viewName, frameIdx);
        // The plain click's choice (onMouseDown): in assignment mode an
        // ungrouped pose; else a grouped pose wins over an ungrouped
        // prediction, else the nearer, an ungrouped one on a tie.
        if (linkedHit && ulHit) {
            var ulPredicted = ulHit.unlinked.instance && ulHit.unlinked.instance.type === 'predicted';
            if (this.assignmentMode) linkedHit = null;
            else if (ulPredicted || linkedHit.distance < ulHit.distance) ulHit = null;
            else linkedHit = null;
        }
        var hit = linkedHit || ulHit;
        // A node or its name, as SLEAP (QtNode, QtNodeLabel); an edge is a
        // plain click.
        if (!hit || hit.nodeIdx < 0) return false;

        var inst = null, group = null, unlinked = null;
        if (linkedHit) {
            group = linkedHit.instanceGroup;
            inst = linkedHit.hitReprojected
                ? (group.reprojectedInstances ? group.reprojectedInstances.get(viewName) : null)
                : group.getInstance(viewName);
            this.selectedUnlinked = null;
            if (this.assignmentMode) {
                this.assignmentSelection = [];
                this.setAssignmentMode(false);
                if (this.callbacks.onAssignmentCancelled) this.callbacks.onAssignmentCancelled();
            }
            this.select(group, -1, !!linkedHit.hitReprojected);
        } else {
            unlinked = ulHit.unlinked;
            inst = unlinked.instance;
            this.select(null, -1);
            this.selectedUnlinked = unlinked;
            if (!this.assignmentMode) {
                this.assignmentMode = true;
                this.assignmentSelection = [];
            }
            var already = false;
            for (var i = 0; i < this.assignmentSelection.length; i++) {
                if (this.assignmentSelection[i].id === unlinked.id) { already = true; break; }
            }
            if (!already) this.addToAssignmentSelection(unlinked);
        }

        var rec = markPoseDone(inst);
        // Only the last Shift+click can be undone.
        this._markDoneUndo = rec ? {
            rec: rec, session: state.session, frameIdx: frameIdx, viewName: viewName,
            group: linkedHit && !linkedHit.hitReprojected ? group : null, unlinked: unlinked,
        } : null;
        if (this.callbacks.onPoseMarkedDone) {
            this.callbacks.onPoseMarkedDone(viewName, inst, {
                changed: !!rec,
                count: rec ? rec.before.length : 0,
                reason: rec ? null : (inst && inst.type === 'user' ? 'done' : 'notUser'),
            });
        }
        return true;
    }

    /**
     * Undo the last Shift+click mark-done (Cmd/Ctrl+Z; pose/pose-done.js):
     * the nodes it touched are untouched again. Only while the same session
     * shows the same frame, the pose is still where it was, and it has not
     * been edited since. One step: a second undo finds nothing.
     *
     * @returns {{undone: boolean, viewName?: string, instance?: object, count?: number}}
     */
    undoMarkPoseDone() {
        var u = this._markDoneUndo;
        if (!u) return { undone: false };
        var state = this._getState();
        var stillThere = function () {
            if (!state || state.session !== u.session || state.currentFrame !== u.frameIdx) return false;
            var inst = u.rec.instance;
            if (u.group) {
                var groups = u.session.getInstanceGroupsForFrame(u.frameIdx);
                return groups.indexOf(u.group) >= 0 && u.group.getInstance(u.viewName) === inst;
            }
            var fg = u.session.getFrameGroup(u.frameIdx);
            var list = fg ? fg.getUnlinkedInstances(u.viewName) : [];
            for (var i = 0; i < list.length; i++) if (list[i] === u.unlinked && list[i].instance === inst) return true;
            return false;
        };
        if (!undoMarkPoseDone(u.rec, stillThere)) return { undone: false };
        this._markDoneUndo = null;
        return { undone: true, viewName: u.viewName, instance: u.rec.instance, count: u.rec.before.length };
    }

    /**
     * Copy the pose under the pointer in `viewName` (Ctrl+click, Cmd+click on
     * a Mac; ui/pose-copy.js): a new ungrouped user pose on the same spot,
     * selected as a click on an ungrouped pose selects it, and dragged whole
     * from the clicked node until the button is let go, as SLEAP grabs its
     * copy. The source is the pose a plain click would take, a prediction or a
     * reprojection too, and is left as it was.
     *
     * @returns {boolean} whether a copy was made
     * @private
     */
    _copyPoseAt(viewName, vx, vy, frameIdx) {
        if (this.editGroupMode) return false;
        if (this.callbacks.isPlaneEditMode && this.callbacks.isPlaneEditMode()) return false;
        var state = this._getState();
        if (!state || !state.session) return false;

        var linkedHit = this.findNearestNode(vx, vy, viewName, frameIdx);
        var ulHit = this.findNearestUnlinkedNode(vx, vy, viewName, frameIdx);
        // The plain click's choice: a grouped pose wins over an ungrouped
        // prediction, else the nearer, an ungrouped one on a tie (drawn on top).
        if (linkedHit && ulHit) {
            var ulPredicted = ulHit.unlinked.instance && ulHit.unlinked.instance.type === 'predicted';
            if (ulPredicted || linkedHit.distance < ulHit.distance) ulHit = null;
            else linkedHit = null;
        }
        var source = null;
        if (linkedHit) {
            source = linkedHit.hitReprojected
                ? (linkedHit.instanceGroup.reprojectedInstances
                    ? linkedHit.instanceGroup.reprojectedInstances.get(viewName) : null)
                : linkedHit.instanceGroup.getInstance(viewName);
        } else if (ulHit) {
            source = ulHit.unlinked.instance;
        }
        var copy = copyPose(source);
        if (!copy) return false;

        var ul = state.session.addUnlinkedInstance(frameIdx, viewName, copy);
        this.select(null, -1);
        this.selectedUnlinked = ul;
        if (!this.assignmentMode) {
            this.assignmentMode = true;
            this.assignmentSelection = [];
        }
        this.addToAssignmentSelection(ul);
        if (this.callbacks.onPoseCopied) this.callbacks.onPoseCopied(viewName, ul, source);

        var nodeIdx = this._resolveNearestNode(copy, vx, vy);
        if (nodeIdx >= 0) {
            this._unlinkedWasSelected = false;
            this._unlinkedClickTarget = ul;
            this._startDrag(viewName, -1, nodeIdx, vx, vy, ul, ul);
        }
        return true;
    }

    /**
     * Convert all instances in an InstanceGroup from 'predicted' to 'user'.
     * This creates a deep copy of the point data so edits do not corrupt
     * the original predictions.
     *
     * @param {InstanceGroup} group
     * @private
     */
    _convertToUserInstance(group) {
        if (!group || !group.instances) return;

        let converted = false;

        // Iterate over all views in the group
        for (const [camName, instance] of group.instances) {
            if (instance.type === 'predicted') {
                // For null points, try to fill from reprojected instance and mark occluded
                var reprojInst = getOrComputeReprojectedInstance(group, camName);
                var nulled = instance.nulledNodes || new Set();

                // Compute centroid of visible points as fallback for missing nodes
                var cx = 0, cy = 0, cCount = 0;
                for (var ci = 0; ci < instance.numNodes; ci++) {
                    if (instance.hasPoint(ci)) {
                        cx += instance.getX(ci);
                        cy += instance.getY(ci);
                        cCount++;
                    }
                }
                if (cCount > 0) { cx = Math.round(cx / cCount); cy = Math.round(cy / cCount); }

                // Count null points for fan-out spacing
                var nullTotal = 0;
                for (var ni = 0; ni < instance.numNodes; ni++) {
                    if (!instance.hasPoint(ni)) nullTotal++;
                }
                var nullSeq = 0;

                // Deep copy the points array, filling nulls from reprojection or centroid
                instance.setPointsFrom(instance.toPointsArray().map(function (pt, idx) {
                    if (pt != null) return [pt[0], pt[1]];
                    // Point is null — try reprojection first
                    if (reprojInst && reprojInst.hasPoint(idx)) {
                        nulled.add(idx);
                        return reprojInst.getPoint(idx);
                    }
                    // No reprojection — fan out from centroid so nodes don't overlap
                    if (cCount > 0) {
                        nulled.add(idx);
                        var angle = (2 * Math.PI * nullSeq) / Math.max(nullTotal, 1);
                        var spread = 20;
                        nullSeq++;
                        return [Math.round(cx + Math.cos(angle) * spread),
                                Math.round(cy + Math.sin(angle) * spread)];
                    }
                    return null;
                }));
                if (nulled.size > 0) {
                    instance.nulledNodes = nulled;
                }

                instance.becomeUser();
                converted = true;
            }
        }

        if (converted) {
            this.select(group, this.selectedNodeIdx);

            if (this.callbacks.onInstanceConverted) {
                this.callbacks.onInstanceConverted(group);
            }

            this._requestRedraw();
        }
    }

    // ======================================================================
    // Picking a pose by keyboard (keys 1–9 and `, as in SLEAP 1.6.5)
    // ======================================================================

    /**
     * The poses drawn in `viewName` on the current frame, in the order keys
     * 1–9 count them (`posesInView`, ui/pose-pick.js): grouped poses, then
     * ungrouped ones, each only while User / Predictions are shown.
     *
     * @param {string} viewName
     * @returns {Array<{group: InstanceGroup}|{unlinked: UnlinkedInstance}>}
     */
    posesInView(viewName) {
        const state = this._getState();
        if (!state || !state.session || !viewName) return [];
        const frameIdx = state.currentFrame;
        const groups = this._getInstanceGroups(frameIdx) || [];
        const fg = state.session.getFrameGroup ? state.session.getFrameGroup(frameIdx) : null;
        const unlinked = fg && fg.getUnlinkedInstances ? (fg.getUnlinkedInstances(viewName) || []) : [];
        const box = function (id) {
            const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
            return !el || !!el.checked;
        };
        return posesDrawnInView(groups, unlinked, viewName, {
            user: box('visUser'),
            predicted: box('visPredicted'),
            reprojected: box('visReprojections'),
        });
    }

    /**
     * Select the `n`th pose (1–9) drawn in `viewName`. Past the last pose
     * nothing changes, as in SLEAP; nor in Edit Group mode, where a click on a
     * pose edits the group instead of selecting.
     *
     * @param {string} viewName
     * @param {number} n
     * @returns {{group: InstanceGroup}|{unlinked: UnlinkedInstance}|null} the
     *   pose selected, or null
     */
    selectPoseByNumber(viewName, n) {
        if (this.editGroupMode) return null;   // clicks edit the group there
        const entry = poseNumber(this.posesInView(viewName), n);
        if (entry) this._selectPoseEntry(entry, viewName);
        return entry;
    }

    /**
     * Select the pose after the current one in `viewName`, from the last back
     * to the first; the first when the selection is not a pose drawn there.
     *
     * @param {string} viewName
     * @returns {{group: InstanceGroup}|{unlinked: UnlinkedInstance}|null}
     */
    selectNextPose(viewName) {
        if (this.editGroupMode) return null;
        const current = this.selectedInstanceGroup && !this.selectedReprojected
            ? { group: this.selectedInstanceGroup }
            : (this.selectedUnlinked ? { unlinked: this.selectedUnlinked } : null);
        const entry = nextPose(this.posesInView(viewName), current);
        if (entry) this._selectPoseEntry(entry, viewName);
        return entry;
    }

    /**
     * Select a pose the way a click on it does, without the click's edits (a
     * click on a grouped prediction turns it into a user pose; a key only
     * selects). A grouped pose becomes the selected group, so the dashed box
     * and the dimming of other animals follow. An ungrouped
     * pose joins the grouping selection, replacing any pose of the same view
     * there, as a click does; it is never toggled off by a key.
     * @private
     */
    _selectPoseEntry(entry, viewName) {
        this.lastInteractedView = viewName;
        if (entry.group) {
            this.selectedUnlinked = null;
            if (this.assignmentMode) {
                this.assignmentSelection = [];
                this.setAssignmentMode(false);
                if (this.callbacks.onAssignmentCancelled) this.callbacks.onAssignmentCancelled();
            }
            this.select(entry.group, -1);
        } else {
            const ul = entry.unlinked;
            this.select(null, -1);
            this.selectedUnlinked = ul;
            if (!this.assignmentMode) {
                this.assignmentMode = true;
                this.assignmentSelection = [];
            }
            let already = false;
            for (let i = 0; i < this.assignmentSelection.length; i++) {
                if (this.assignmentSelection[i].id === ul.id) { already = true; break; }
            }
            if (!already) this.addToAssignmentSelection(ul);
        }
        this._requestRedraw();
    }

    /**
     * Delete the currently selected instance group.
     *
     * If deleteAll is true (Shift+Del) or no lastInteractedView is set,
     * removes the entire group from all cameras.
     * Otherwise, removes only the instance for the last-clicked camera.
     * If that was the last camera in the group, removes the whole group.
     *
     * On a lazy project every path first removes the deleted instances' rows
     * from the columnar store (`deleteTargetsFromStore`) and only then edits
     * the resident frame. Editing the frame alone is not a delete there: a
     * predicted-only frame is released by every windowed sweep and playback
     * eviction and re-hydrated from the store, and the streaming save writes
     * the store rows of any camera-frame without a user instance — so the
     * instance came back either way. The store call must come FIRST, while the
     * victims are still in the group and frame, because it renumbers the
     * survivors' `_rawInstIndex` and recognises the victims by theirs.
     *
     * @param {boolean} [deleteAll=false] - If true, delete from all cameras
     * @private
     */
    _deleteSelected(deleteAll) {
        const state = this._getState();
        if (!state || !state.session) return;

        const frameIdx = state.currentFrame;
        const viewName = this.lastInteractedView;

        // Handle unlinked instance deletion
        if (this.selectedUnlinked) {
            const ul = this.selectedUnlinked;
            const deletedViews = viewName ? [viewName] : [];
            this.clearSelection();

            deleteTargetsFromStore(state.session, [unlinkedTarget(frameIdx, ul)]);
            const fg = state.session.getFrameGroup(frameIdx);
            if (fg) {
                fg.removeUnlinkedById(ul.id);
            }

            if (this.callbacks.onInstanceDeleted) {
                this.callbacks.onInstanceDeleted(frameIdx, null, deletedViews);
            }

            this._requestRedraw();
            return;
        }

        // Handle linked instance group deletion
        if (!this.selectedInstanceGroup) return;

        const group = this.selectedInstanceGroup;

        // Capture affected view names before deletion
        var deletedViews;
        if (deleteAll || !viewName) {
            deletedViews = Array.from(group.instances.keys());
        } else {
            deletedViews = [viewName];
        }

        // Clear selection before modifying data
        this.clearSelection();

        deleteTargetsFromStore(state.session, groupMemberTargets(frameIdx, group, deletedViews));

        if (deleteAll || !viewName) {
            // Full group removal (existing behavior)
            state.session.removeInstanceGroup(frameIdx, group);
        } else {
            // Per-camera removal: remove only this view's instance.
            // Capture pre-deletion mixed-group state so an auto-ungroup
            // of a previously-mixed group (which is no longer mixed once
            // the deleted member is gone) still promotes the survivor to
            // user — matching the Issue 2 contract.
            let _hasUser = false, _hasPred = false;
            for (const [, _gInst] of group.instances) {
                if (_gInst.type === 'user') _hasUser = true;
                else if (_gInst.type === 'predicted') _hasPred = true;
            }
            const wasMixed = _hasUser && _hasPred;

            const instance = group.getInstance(viewName);
            if (instance) {
                group.instances.delete(viewName);

                // Drops the reprojection-error connector lines for this view
                // immediately: overlays.js draws them from the member instance's
                // points → group.reprojections[viewName], and `observedPoints` is
                // derived from `group.instances` (luc3d #189), so deleting the
                // member above is what stops the draw.

                // Remove from FrameGroup too
                const fg = state.session.getFrameGroup(frameIdx);
                if (fg) {
                    const camInstances = fg.instances.get(viewName);
                    if (camInstances) {
                        const idx = camInstances.indexOf(instance);
                        if (idx >= 0) camInstances.splice(idx, 1);
                        if (camInstances.length === 0) fg.instances.delete(viewName);
                    }
                }
            }

            if (group.instances.size === 0) {
                // Group is now empty — remove the whole group.
                state.session.removeInstanceGroup(frameIdx, group);
            } else if (group.instances.size === 1) {
                // A group must have ≥2 instances — auto-ungroup the lone
                // survivor back to the unlinked pool. `wasMixed` forces
                // promotion when the deleted partner was a user but the
                // remaining instance is predicted.
                state.session.unlinkGroup(frameIdx, group, wasMixed);
            }
        }

        // Notify the application (e.g. to update 3D viewport, info panel, timeline)
        if (this.callbacks.onInstanceDeleted) {
            this.callbacks.onInstanceDeleted(frameIdx, group, deletedViews);
        }

        this._requestRedraw();
    }

    /**
     * Create an InstanceGroup from the current assignment selection.
     * @private
     */
    _createGroupFromAssignment() {
        const state = this._getState();
        if (!state || !state.session) return;
        // A group must contain ≥2 instances by definition.
        if (this.assignmentSelection.length < 2) return;

        const frameIdx = state.currentFrame;
        const group = state.session.createGroupFromUnlinked(frameIdx, this.assignmentSelection);

        // Clear assignment mode
        this.assignmentSelection = [];
        this.assignmentMode = false;

        // Select the newly created group
        this.select(group, -1);
        this._requestRedraw();

        // Notify host to clean up toast and refresh UI
        if (this.callbacks.onAssignmentGroupCreated) {
            this.callbacks.onAssignmentGroupCreated(group);
        }
    }

    /**
     * Add a new empty instance at the current frame. This is a stub that
     * relies on the application providing a callback for actual creation.
     * Since the callbacks spec does not include an addInstance callback,
     * this method is provided as a hook point. Subclasses or future
     * callback additions can extend this.
     *
     * @private
     */
    _addNewInstance(initialPoints, cursorPos) {
        const state = this._getState();
        if (!state || !state.session) return;

        const skeleton = state.session.skeleton;
        const numNodes = skeleton ? skeleton.nodes.length : 0;

        // Target camera = last clicked view, fallback to first view
        let targetCamera = this.lastInteractedView;
        if (!targetCamera && state.views && state.views.length > 0) {
            targetCamera = state.views[0].name;
        }
        if (!targetCamera) return;

        // Get video dimensions
        let vw = 640, vh = 480;
        if (state.views) {
            for (const v of state.views) {
                if (v.name === targetCamera) {
                    vw = v.videoWidth || vw;
                    vh = v.videoHeight || vh;
                    break;
                }
            }
        }

        let points = null;
        // Node indices we place as occluded because the template left them null
        // (e.g. a node that was occluded / untriangulatable in the source
        // instance). Recorded onto instance.nulledNodes below.
        let occludedFill = null;
        if (initialPoints && initialPoints.length === numNodes) {
            // Copy the template — but NEVER leave a node unreachable. A null slot
            // draws no marker, so it could never be clicked to place / un-occlude
            // it, and the user could never build a full-keypoint instance (issue:
            // occlusion-node-availability). Give each null slot a fallback
            // position (fanned out from the centroid of the placed nodes) and
            // flag it occluded — same treatment as _convertToUserInstance — so
            // every node has a clickable marker, occluded ones just flagged.
            let fcx = 0, fcy = 0, fCount = 0, nullTotal = 0;
            for (let i = 0; i < numNodes; i++) {
                if (initialPoints[i] != null) { fcx += initialPoints[i][0]; fcy += initialPoints[i][1]; fCount++; }
                else nullTotal++;
            }
            if (fCount > 0 && nullTotal > 0) {
                fcx = Math.round(fcx / fCount); fcy = Math.round(fcy / fCount);
                occludedFill = new Set();
                let nullSeq = 0;
                const spread = 20;
                points = initialPoints.map((pt, idx) => {
                    if (pt != null) return [pt[0], pt[1]];
                    occludedFill.add(idx);
                    const angle = (2 * Math.PI * nullSeq) / Math.max(nullTotal, 1);
                    nullSeq++;
                    return [Math.round(fcx + Math.cos(angle) * spread), Math.round(fcy + Math.sin(angle) * spread)];
                });
            } else if (nullTotal === 0) {
                // No nulls — use the template as-is.
                points = initialPoints;
            }
            // else (fCount === 0, all-null template): leave points null → full
            // topology layout below places every node.
        }
        if (!points) {
            // Topology-based layout using skeleton edges
            // Center at cursor position if available and within view bounds, else view center
            let cx = vw / 2, cy = vh / 2;
            if (cursorPos && cursorPos[0] >= 0 && cursorPos[0] <= vw && cursorPos[1] >= 0 && cursorPos[1] <= vh) {
                cx = cursorPos[0];
                cy = cursorPos[1];
            }
            const spacing = Math.min(vw, vh) * 0.04;
            points = new Array(numNodes);

            if (skeleton && skeleton.edges && skeleton.edges.length > 0 && numNodes > 0) {
                // Build adjacency list
                const adj = new Array(numNodes);
                const degree = new Array(numNodes).fill(0);
                for (let i = 0; i < numNodes; i++) adj[i] = [];
                for (const edge of skeleton.edges) {
                    adj[edge[0]].push(edge[1]);
                    adj[edge[1]].push(edge[0]);
                    degree[edge[0]]++;
                    degree[edge[1]]++;
                }

                // Find root: node with most connections
                let root = 0;
                for (let i = 1; i < numNodes; i++) {
                    if (degree[i] > degree[root]) root = i;
                }

                // BFS from root, placing children at evenly distributed angles
                const visited = new Array(numNodes).fill(false);
                const queue = [root];
                visited[root] = true;
                points[root] = [cx, cy];
                let parentAngle = new Array(numNodes).fill(-Math.PI / 2); // default upward

                while (queue.length > 0) {
                    const node = queue.shift();
                    const children = adj[node].filter(c => !visited[c]);
                    const baseAngle = parentAngle[node];
                    const spread = Math.PI; // spread children over 180 degrees
                    for (let i = 0; i < children.length; i++) {
                        const child = children[i];
                        visited[child] = true;
                        let angle;
                        if (children.length === 1) {
                            angle = baseAngle;
                        } else {
                            angle = baseAngle - spread / 2 + (spread * i) / (children.length - 1);
                        }
                        points[child] = [
                            points[node][0] + Math.cos(angle) * spacing * 2,
                            points[node][1] + Math.sin(angle) * spacing * 2
                        ];
                        parentAngle[child] = angle;
                        queue.push(child);
                    }
                }

                // Handle any disconnected nodes
                for (let i = 0; i < numNodes; i++) {
                    if (!visited[i]) {
                        const offset = i - (numNodes - 1) / 2;
                        points[i] = [cx + offset * spacing * 0.3, cy + offset * spacing];
                    }
                }
            } else {
                // Fallback: simple vertical line
                for (let n = 0; n < numNodes; n++) {
                    const offset = n - (numNodes - 1) / 2;
                    points[n] = [cx + offset * spacing * 0.3, cy + offset * spacing];
                }
            }
        }

        const instance = new Instance(points, 0, 'user', 1.0);
        instance.modified = true;
        instance.markAllUntouched();           // a new pose: nothing touched yet (SLEAP 1.6.5)
        // Nodes we filled in for null template slots start occluded (positioned
        // but flagged), so they draw a clickable marker the user can un-occlude.
        if (occludedFill && occludedFill.size > 0) instance.nulledNodes = occludedFill;

        state.session.addUnlinkedInstance(state.currentFrame, targetCamera, instance);
        if (this.callbacks.onUserInstanceCreated) {
            this.callbacks.onUserInstanceCreated(targetCamera, points);
        }
        this._requestRedraw();
    }
}

/**
 * isInteractiveClickTarget(target)
 *
 * Returns true when the given event target is (or is a descendant of)
 * a form control the user is actively interacting with — SELECT, OPTION,
 * INPUT, BUTTON, TEXTAREA, or LABEL. The Grouped/Ungrouped Instances
 * tables use this to guard their <tr> click handlers so a mousedown /
 * mouseup / click inside a dropdown doesn't rebuild the DOM out from
 * under the user, which was the root cause of the "Track/Identity
 * pulldown hides on mouseup" bug.
 *
 * The walk stops after a few ancestors — dropdowns are shallow in the
 * info panel, and a bounded walk keeps us safe from freshly-built fake
 * targets that might have cyclic parentNode pointers in tests.
 */
export function isInteractiveClickTarget(target) {
    if (!target) return false;
    var INTERACTIVE = { SELECT: 1, OPTION: 1, INPUT: 1, BUTTON: 1, TEXTAREA: 1, LABEL: 1 };
    var node = target;
    for (var hops = 0; node && hops < 6; hops++) {
        var tag = node.tagName;
        if (tag && INTERACTIVE[String(tag).toUpperCase()]) return true;
        node = node.parentNode;
    }
    return false;
}
