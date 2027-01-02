/**
 * ui/retrack-warning.js — asks before a single-camera Track All replaces
 * tracks a person made.
 *
 * Track All on one camera tracks every detection again and replaces the
 * session's tracks (`pose/single-camera-tracking.js`), and a new run clears the
 * ID Switches tab. When the session holds work that a person did — tracks they
 * named (a proofread file's subject / partner) or changed, hand-labelled instances on a
 * track, identities they renamed or corrected, or fixes and ticked rows in the
 * ID Switches tab — `retrackLosses`
 * counts it and this dialog says what would be lost, with no undo. Raw
 * predictions (SLEAP's own `track_<n>` names) never ask.
 *
 * Title + one sentence + counts, through `ui/confirm-dialog.js` (Cancel
 * focused, Esc cancels).
 *
 * Exports: confirmRetrack(losses) -> Promise<boolean>
 * Depends on: ui/confirm-dialog.js
 */

import { confirmDialog } from './confirm-dialog.js?v=b753c2805d1c';

/** How many track or identity names the dialog lists before "and N more". */
var NAMES_SHOWN = 4;

function plural(n, one, many) {
    return n.toLocaleString('en-US') + ' ' + (n === 1 ? one : (many || one + 's'));
}

/** "a, b, c, d and 2 more" */
function listed(names) {
    var more = names.length - NAMES_SHOWN;
    return names.slice(0, NAMES_SHOWN).join(', ') + (more > 0 ? ' and ' + more.toLocaleString('en-US') + ' more' : '');
}

/** "once", "3 times" */
function times(n) { return n === 1 ? 'once' : n.toLocaleString('en-US') + ' times'; }

/**
 * Ask before Track All replaces the tracks `losses` (from `retrackLosses`)
 * describes. Resolves true to track, false to keep them.
 * @param {{names: string[], namedDetections: number, handTracks: number, user: number, identities: ?{names: string[], changes: number},
 *          fixes: number, reviewed: number}} losses
 * @returns {Promise<boolean>}
 */
export function confirmRetrack(losses) {
    var items = [];
    if (losses.names && losses.names.length) {
        items.push('tracks named ' + listed(losses.names) + ' (' + plural(losses.namedDetections, 'detection') + ')');
    }
    if (losses.handTracks) items.push('tracks changed by hand ' + times(losses.handTracks));
    if (losses.user) items.push(plural(losses.user, 'hand-labelled instance') + ' on a track');
    if (losses.identities) {
        var n = losses.identities.changes;
        items.push('every identity (' + listed(losses.identities.names) + ')' +
                   (n ? ', changed by hand ' + times(n) : ''));
    }
    if (losses.fixes || losses.reviewed) {
        var parts = [];
        if (losses.fixes) parts.push(plural(losses.fixes, 'fix', 'fixes'));
        if (losses.reviewed) parts.push(plural(losses.reviewed, 'reviewed place'));
        items.push(parts.join(' and ') + ' in the ID Switches tab');
    }
    return confirmDialog({
        title: losses.identities ? 'Replace these tracks and identities?' : 'Replace these tracks?',
        intro: 'Track All tracks every detection again and replaces what is here now, with no undo:',
        items: items,
        tip: 'To keep them, cancel and save a copy of the project first.',
        okLabel: 'Replace tracks',
        className: 'retrack-warning-modal',
        idPrefix: 'retrackWarn',
    });
}
