/**
 * The full log in a dialog (sleap-app's LogTerminalDialog), shared by the Training and
 * Inference panels (Expand, or a click on the log tail).
 *
 * It FOLLOWS the log while it is open: `lines` is read again every POLL_MS and the text is
 * replaced when it changed. A reader at the bottom stays at the bottom; one who scrolled up
 * keeps their place; while text inside it is selected nothing is replaced (it catches up once
 * the selection is gone), so a line can still be copied mid-run.
 *
 * Import-free (plain DOM), so any panel can use it.
 */

const POLL_MS = 300;
const STICK_PX = 24;   // this close to the bottom counts as "at the bottom"

function selectionInside(node) {
    const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    return node.contains(sel.anchorNode) || node.contains(sel.focusNode);
}

/**
 * Open the dialog, or do nothing if one with this id is open.
 * @param {{ id: string, title: string, lines: string[] | (() => string[]) }} opts
 *   `lines`: a function to follow a log whose array is replaced or rebuilt; an array is followed in place.
 * @returns {{ update: () => void, close: () => void } | null}
 */
export function openLogDialog(opts) {
    if (document.getElementById(opts.id)) return null;
    const read = typeof opts.lines === 'function' ? opts.lines : function () { return opts.lines; };
    const scrim = document.createElement('div');
    scrim.className = 'inf-log-scrim';
    scrim.id = opts.id;
    scrim.setAttribute('data-shortcut-modal', '1');
    const box = document.createElement('div');
    box.className = 'inf-log-dialog';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', opts.title);
    const head = document.createElement('div');
    head.className = 'inf-log-head';
    const title = document.createElement('span');
    title.textContent = opts.title;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'btn btn-sm';
    close.textContent = 'Close';
    head.appendChild(title);
    head.appendChild(close);
    const pre = document.createElement('pre');
    pre.className = 'inf-log-full';
    box.appendChild(head);
    box.appendChild(pre);
    scrim.appendChild(box);
    document.body.appendChild(scrim);

    let shown = null;
    function update() {
        if (!scrim.isConnected) return;
        let lines;
        try { lines = read() || []; } catch (e) { return; }
        const text = lines.join('\n');
        if (text === shown) return;
        if (shown !== null && selectionInside(pre)) return;
        const atBottom = shown === null || pre.scrollHeight - pre.scrollTop - pre.clientHeight <= STICK_PX;
        const top = pre.scrollTop;
        pre.textContent = text;
        pre.scrollTop = atBottom ? pre.scrollHeight : top;
        shown = text;
    }
    update();
    const timer = setInterval(update, POLL_MS);

    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); done(); } }
    function done() {
        clearInterval(timer);
        document.removeEventListener('keydown', onKey, true);
        scrim.remove();
    }
    close.addEventListener('click', done);
    scrim.addEventListener('click', function (e) { if (e.target === scrim) done(); });
    document.addEventListener('keydown', onKey, true);
    return { update: update, close: done };
}
