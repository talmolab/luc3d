/**
 * test-recent-projects.mjs — what File ▸ Open Recent lists (`loading/recent-projects.js`), on
 * made-up entries. Storing real handles and opening from them is e2e `open-recent`.
 *
 *  1. The newest ten stay, newest first, whatever order they are stored in.
 *  2. What a row says: files of one name are told apart, a folder says so.
 *  3. Browsers it can't work in say why, and list nothing.
 */
import { keepNewest, listRecent, noteRecent, recentRows, whyNoRecents, MAX_RECENT } from '../loading/recent-projects.js';

let passed = 0, failed = 0;
const check = (cond, msg, extra) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

console.log('\n1. The newest ten');
{
    const twelve = Array.from({ length: 12 }, (_, i) => ({ id: i, usedAt: 1000 + ((i * 5) % 12) }));
    const before = JSON.stringify(twelve);
    const { keep, drop } = keepNewest(twelve);
    check(MAX_RECENT === 10 && eq(keep.map((e) => e.usedAt), [1011, 1010, 1009, 1008, 1007, 1006, 1005, 1004, 1003, 1002]), 'ten are kept, newest first', keep);
    check(eq(drop.map((e) => e.usedAt), [1001, 1000]), 'the two oldest go', drop);
    check(JSON.stringify(twelve) === before, 'the list handed in is left as it was');
    const few = keepNewest([{ usedAt: 1 }, { usedAt: 2 }]);
    check(few.keep.length === 2 && few.drop.length === 0, 'a short list loses none');
}

console.log('\n2. What a row says');
{
    const entry = (how, name, usedAt, sessions) => ({ id: name + usedAt, how, name, usedAt, sessions });
    const now = at(29, 23, 26);
    const rows = recentRows([
        entry('file', 'labels.slp', at(29, 9, 2), ['mouse-A']),
        entry('file', 'labels.slp', at(28, 17, 31), ['mouse-B', 'mouse-C', 'mouse-D']),
        entry('file', 'other.slp', at(21, 17, 31), ['mouse-E']),
        entry('per-camera', '2026-12-20_fight', at(20, 8, 0), []),
        entry('multi-session', 'december', at(19, 8, 0), ['a', 'b']),
    ], now);
    check(rows[0].detail === 'mouse-A' && rows[1].detail === 'mouse-B and 2 more', 'two files of one name show their sessions', rows.slice(0, 2));
    check(rows[2].detail === '', 'a file with a name of its own shows no more than that', rows[2]);
    check(rows[3].detail === 'folder' && rows[4].detail === 'folder', 'folders say so');
    check(eq(rows.map((r) => r.when.replace(/\s/g, ' ')), ['Today, 9:02 AM', 'Yesterday, 5:31 PM', 'Mon, Dec 21, 5:31 PM', 'Sun, Dec 20, 8:00 AM', 'Sat, Dec 19, 8:00 AM']), 'and when each was last used', rows.map((r) => r.when));
    check(/^Project file other\.slp \(mouse-E\)\. Last used: Mon, Dec 21/.test(rows[2].title) && /^Session folder 2026-12-20_fight\. /.test(rows[3].title)
        && /^Multi-session folder december \(a and 1 more\)\. /.test(rows[4].title), 'the tooltip names what it is and its sessions', rows.map((r) => r.title));
}

console.log('\n3. Browsers it can\'t work in');
{
    const browser = (userAgent, { pickers, brave } = {}) => {
        globalThis.window = pickers ? { showSaveFilePicker() {}, showDirectoryPicker() {} } : {};
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent, ...(brave ? { brave: { isBrave() {} } } : {}) } });
    };
    browser('Mozilla/5.0 Firefox/155.0');
    check(/Chrome and Edge can/.test(whyNoRecents()), 'no file pickers', whyNoRecents());
    check(eq(await listRecent(), []), 'an empty list, without touching a storage that is not there');
    browser('Mozilla/5.0 Chrome/157.0.0.0', { brave: true });
    check(/brave:\/\/flags\/#file-system-access-api/.test(whyNoRecents()), 'Brave with its pickers off: how to turn them on', whyNoRecents());
    browser('Mozilla/5.0 Chrome/155.0.0.0', { pickers: true });
    check(whyNoRecents() === 'Needs Chrome or Edge 156 or later.', 'a Chromium that storing a handle can take down', whyNoRecents());
    check(await noteRecent({ how: 'file', handle: { name: 'a.slp' } }) === false, 'and nothing is stored in it');
    browser('Mozilla/5.0 Chrome/156.0.0.0', { pickers: true });
    check(whyNoRecents() === '', 'Chrome 156 is fine', whyNoRecents());
    // No indexedDB in Node: a storage that fails.
    const warn = console.warn;
    const warned = [];
    console.warn = (...a) => warned.push(a);
    const noted = await noteRecent({ how: 'file', handle: { name: 'a.slp' } });
    console.warn = warn;
    check(noted === false && warned.length === 1, 'a storage that fails is not the caller\'s problem', { noted, warned: warned.length });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
