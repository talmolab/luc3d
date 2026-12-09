// ui/view-frame-3d.js — which frame the 3D view stands in: the active
// session's arena floor when it has a campy cage (`session.campyCage`, read
// beside the calibration by `adoptCampyCage`), else the calibration's own.
// View ▸ Align 3D View to Cage turns it off; that choice is browser-local
// display taste (localStorage), never the `.slp`.
//
// Only the drawing moves (`Viewport3D.setViewFrame`): no point, camera or
// calibration changes, and a user's own origin (Set Origin) wins.
//
// What the view shows is one rule for every place that draws or measures in
// 3D (`shownFrameFor`): the user's origin, else the cage's floor, else the
// calibration's frame. The main view gets it through its two frames
// (`Viewport3D.shownFrame`); the export viewports through `applyShownFrames`;
// 3D mesh objects measure and export in it (ui/mesh-objects.js).

import { state } from './app-state.js?v=947364264cc1';
import { originState } from './plane-state.js?v=947364264cc1';
import { cageViewFrame } from '../pose/view-frame.js?v=947364264cc1';

const STORAGE_KEY = 'view3dAlignToCage';

/** Is View ▸ Align 3D View to Cage on? On unless turned off; on when storage fails. */
export function alignToCageEnabled() {
    try { return localStorage.getItem(STORAGE_KEY) !== 'off'; } catch (e) { return true; }
}

/** Remember the choice (best effort). */
export function setAlignToCage(on) {
    try {
        if (on) localStorage.removeItem(STORAGE_KEY);
        else localStorage.setItem(STORAGE_KEY, 'off');
    } catch (e) { /* storage unavailable: the choice lasts until reload */ }
}

/** The view frame for `session`: its cage's floor, or null. */
export function viewFrameFor(session) {
    if (!alignToCageEnabled() || !session || !session.campyCage) return null;
    return cageViewFrame(session.campyCage);
}

/** The view frame for the active session (`Viewport3D`'s `getViewFrame`). */
export function activeViewFrame() {
    return viewFrameFor(state.session);
}

/**
 * The frame the 3D view stands in for `session`: the user's origin (Set
 * Origin, `originState.frame`) when there is one, else its cage's floor, else
 * null (the calibration's own frame). Same precedence as
 * `Viewport3D.shownFrame`.
 */
export function shownFrameFor(session) {
    return originState.frame || viewFrameFor(session);
}

/** `shownFrameFor` the active session. */
export function activeShownFrame() {
    return shownFrameFor(state.session);
}

/**
 * Give a second `Viewport3D` (Export 3D Video, Overlay Export's 3D pane) the
 * main view's frames, both of them, so it shows what the main view shows: the
 * user's origin when set, else the cage's floor.
 */
export function applyShownFrames(vp, session) {
    if (!vp) return;
    vp.setViewFrame(viewFrameFor(session));
    vp.setOriginFrame(originState.frame || null);
}

/** Words for where `shownFrameFor(session)` stands, for status lines. */
export function shownFrameWords(session) {
    var f = shownFrameFor(session);
    if (!f) return "in the calibration's frame";
    if (f.source === 'cage') return 'standing on the cage floor';
    return 'in the origin at "' + f.sourceNode + '"';
}
