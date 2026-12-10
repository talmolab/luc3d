// ui/view-frame-3d.js — which frame the 3D view stands in: the active
// session's arena floor when it has a campy cage (`session.campyCage`, read
// beside the calibration by `adoptCampyCage`), else the calibration's own.
// View ▸ Align 3D View to Cage turns it off; that choice is browser-local
// display taste (localStorage), never the `.slp`.
//
// Only the drawing moves (`Viewport3D.setViewFrame`): no point, camera or
// calibration changes, and a user's own origin (Set Origin) wins.

import { state } from './app-state.js?v=065678d66435';
import { cageViewFrame } from '../pose/view-frame.js?v=065678d66435';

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
