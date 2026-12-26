/**
 * hand-identities.js — does this session hold identities a person set or
 * corrected, which Track All would replace?
 *
 * Track All starts from nothing (`clearTrackingState`), so a swap fixed by hand,
 * a renamed identity or a hand-made group is gone after it, with no undo. It asks
 * first, but only then: people run it over and over while tuning it.
 *
 * `Session.noteHandIdentityChange` (pose/pose-data.js) counts the changes since
 * tracking last ran. What came with a file cannot be told apart: neither a `.slp`
 * nor the project JSON says who set an identity. So identities that were there
 * before tracking first ran in this page count as "may be someone's work", and
 * Track All asks about them once; what it then makes is its own.
 *
 * DOM-free, imports nothing. In memory only: nothing here is saved.
 */

/**
 * A tracking run is about to write `session`'s identities.
 * @param {Object} session
 * @param {boolean} wholeSession Track All: whatever was there is gone, so the
 *   count starts again. False for one frame or a range: the rest of the session
 *   stays, and so does what is known about it, unless it had no identity at all.
 */
export function noteTrackerIdentities(session, wholeSession) {
    var h = session.handIdentity;
    // The run writes over what a swap changed, so the same swap after it is a new
    // correction, not that one taken back.
    h.swaps.length = 0;
    if (!wholeSession && (h.changes || session.identities.length)) return;
    h.tracked = true;
    h.changes = 0;
}

/** @returns {boolean} whether any frame has a group. */
function hasGroups(session) {
    for (var list of session.instanceGroups.values()) if (list && list.length) return true;
    return false;
}

/**
 * What Track All should ask about before it replaces `session`'s identities.
 * @param {Object} session
 * @returns {{changes: number, sinceTracking: boolean, names: string[], reviewed: number}|null}
 *   null: nothing to lose, or all of it is a tracking run's own. `changes`: how
 *   often a person changed something (0 = the identities came with the project,
 *   and nobody can say). `sinceTracking`: they changed a tracking run's result.
 *   `reviewed`: rows ticked in the ID Switches tab, which a run clears too. Ticks
 *   alone are no reason to ask: the rows are about the labels being replaced.
 */
export function identitiesToAskAbout(session) {
    var h = session.handIdentity, ids = session.identities;
    if (!ids.length && !hasGroups(session)) return null;
    if (!h.changes && (h.tracked || !ids.length)) return null;
    var ticked = session._idSwitch && session._idSwitch.reviewed;
    return { changes: h.changes, sinceTracking: h.tracked, names: ids.map(function (i) { return i.name; }),
        reviewed: ticked ? ticked.size : 0 };
}
