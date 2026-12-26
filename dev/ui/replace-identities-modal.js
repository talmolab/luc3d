/**
 * ui/replace-identities-modal.js — Track All's question before it replaces
 * identities a person changed, or may have (`pose/hand-identities.js` decides
 * whether there is one). It says what goes and what stays, and offers to stop, to
 * track only a range, or to go on.
 *
 * Stop is focused, and Esc or a click beside the card stops too: this is the one
 * place to change one's mind, as there is no undo after it. Every key ends at the
 * dialog, so no app shortcut acts under it, and a held Enter's repeats are no
 * answer: one that pressed the Track button would run through to a button here.
 *
 * Focus: back to what opened it when nothing starts (`returnFocusTo`), only the
 * place when the run does (`returnPlaceTo`), as in ui/track-setup-modal.js.
 *
 * Exports: askReplaceIdentities(work) -> Promise<'stop'|'range'|'replace'>
 * Depends on: ui/toolbar-menu-keys.js
 */

import { keyboardFocus, returnFocusTo, returnPlaceTo } from './toolbar-menu-keys.js?v=5bec574053e6';

/** How many identity names the question lists before "and N more". */
var NAMES_SHOWN = 6;

/**
 * @param {{changes: number, sinceTracking: boolean, names: string[], reviewed: number}} work `identitiesToAskAbout`
 * @returns {Promise<'stop'|'range'|'replace'>}
 */
export function askReplaceIdentities(work) {
    if (document.querySelector('.replace-identities-modal')) return Promise.resolve('stop');
    var opener = keyboardFocus();
    return new Promise(function (resolve) {
        var overlay = document.createElement('div');
        overlay.className = 'multi-frame-modal-overlay';
        var card = document.createElement('div');
        card.className = 'multi-frame-modal replace-identities-modal';
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.setAttribute('aria-labelledby', 'replaceIdentitiesTitle');

        // Text only: the names come from a file or a person.
        function add(parent, tag, text, cls) {
            var el = document.createElement(tag);
            if (cls) el.className = cls;
            el.textContent = text;
            parent.appendChild(el);
            return el;
        }
        add(card, 'h3', 'Replace this session’s identities?').id = 'replaceIdentitiesTitle';
        add(card, 'p', work.changes
            ? 'You have changed identities or groups by hand ' +
                (work.changes === 1 ? 'once' : work.changes.toLocaleString('en-US') + ' times') +
                (work.sinceTracking ? ' since tracking last ran.' : '.')
            : 'They came with the project, and LUC3D can’t tell whether a person set or corrected them.');

        var names = work.names.slice(0, NAMES_SHOWN).join(', ');
        if (work.names.length > NAMES_SHOWN) {
            names += ' and ' + (work.names.length - NAMES_SHOWN).toLocaleString('en-US') + ' more';
        }
        var list = add(card, 'ul', '', 'replace-identities-list');
        add(list, 'li', 'Replaced, with no undo: every identity' + (names ? ' (' + names + ')' : '') +
            ', every group and its 3D' + (work.reviewed ? ', and the ID Switches tab’s list (' +
                work.reviewed.toLocaleString('en-US') + ' ticked)' : '') + '.');
        add(list, 'li', 'Kept: the 2D poses and the tracks.');
        add(card, 'p', 'Frame range… tracks only the frames you choose and leaves the other frames’ identities alone. ' +
            'To be able to go back, stop and save a copy first (File ▸ Save As).', 'replace-identities-tip');

        var row = add(card, 'div', '', 'modal-actions');
        var stop = add(row, 'button', 'Stop');
        stop.id = 'replaceIdentitiesStop';
        stop.addEventListener('click', function () { finish('stop'); });
        var range = add(row, 'button', 'Frame range…');
        range.id = 'replaceIdentitiesRange';
        range.addEventListener('click', function () { finish('range'); });
        var go = add(row, 'button', 'Replace and track all', 'danger');
        go.id = 'replaceIdentitiesGo';
        go.addEventListener('click', function () { finish('replace'); });

        function finish(answer) {
            document.removeEventListener('keydown', onKey, true);
            if (answer === 'replace') returnPlaceTo(opener);
            else returnFocusTo(opener);
            overlay.remove();
            resolve(answer);
        }
        function onKey(e) {
            e.stopPropagation();
            if (e.key === 'Escape') { e.preventDefault(); finish('stop'); }
            else if (e.key === 'Enter' && e.repeat) e.preventDefault();
        }
        document.addEventListener('keydown', onKey, true);
        overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) finish('stop'); });

        overlay.appendChild(card);
        document.body.appendChild(overlay);
        stop.focus();
    });
}
