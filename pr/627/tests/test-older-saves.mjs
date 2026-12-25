/**
 * test-older-saves.mjs — which older saves are kept (`import-export/older-saves.js`), on
 * made-up days. Copying, listing and restoring real files is e2e `older-saves`.
 *
 *  1. Yesterday's last save outlives any number of saves today.
 *  2. Three weeks of work: never more than 8, the newest three and one per day for five days.
 *  3. A replaced file with an old date (a restored backup) still counts as the last save.
 *  4. Room: the oldest go first, over all projects, and never a project's newest.
 *  5. What a version is called.
 *  6. The browsers it is not tried in: Chromium before 156 can crash on it.
 */
import {
    versionsToDrop, versionsToMakeRoom, versionLabel, notKeptNote, browserTooOld, isRoomError, KEEP_LAST, KEEP_DAYS, TOTAL_LIMIT, FILE_LIMIT,
} from '../import-export/older-saves.js';

let passed = 0, failed = 0;
const check = (cond, msg, extra) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
let n = 0;
const version = (savedAt, keptAt = savedAt + 1, extra = {}) => ({ id: 'v' + n++, projectId: 'p', savedAt, keptAt, bytes: 100, ...extra });
/** Save after save, dropping as the app does: what is left. */
const keepThrough = (times) => {
    let kept = [];
    let most = 0;
    // The file saved at times[i] is replaced, and so kept, at times[i + 1].
    for (let i = 0; i + 1 < times.length; i++) {
        kept.push(version(times[i], times[i + 1]));
        const drop = versionsToDrop(kept);
        kept = kept.filter((v) => !drop.includes(v));
        most = Math.max(most, kept.length);
    }
    return { times: kept.map((v) => v.savedAt).sort((a, b) => a - b), most };
};

console.log('\n1. Many saves today');
{
    const yesterday = [at(23, 10), at(23, 14), at(23, 17, 31)];
    const today = Array.from({ length: 40 }, (_, i) => at(24, 9, i));
    const { times } = keepThrough([...yesterday, ...today]);
    check(times.includes(at(23, 17, 31)), 'yesterday\'s last save is still kept after 40 saves today', times.map((t) => new Date(t).toString()));
    check(!times.includes(at(23, 10)), 'yesterday\'s earlier saves are not');
    check(eq(times.slice(-3), [at(24, 9, 36), at(24, 9, 37), at(24, 9, 38)]), 'and the last three replaced today are');
}

console.log('\n2. Three weeks of work');
{
    const saves = [];
    for (let d = 1; d <= 21; d++) if (d % 7 !== 6 && d % 7 !== 0) for (const h of [9, 12, 17]) saves.push(at(d, h));
    const { times, most } = keepThrough(saves);
    check(most <= KEEP_LAST + KEEP_DAYS, 'never more than ' + (KEEP_LAST + KEEP_DAYS), most);
    const days = [...new Set(times.map((t) => new Date(t).getDate()))];
    check(eq(days, [15, 16, 17, 18, 19]), 'one for each of the last five days worked', days);
    check(days.slice(0, -1).every((d) => times.includes(at(d, 17))), 'and it is that day\'s last save', times.map((t) => new Date(t).toString()));
}

console.log('\n3. A file with an old date');
{
    const recent = [version(at(20, 9)), version(at(21, 9)), version(at(22, 9)), version(at(23, 9)), version(at(24, 9)), version(at(24, 10))];
    const backup = version(new Date(2025, 2, 1).getTime(), at(24, 11));
    check(!versionsToDrop([...recent, backup]).includes(backup), 'replaced last, so it is one of the last three');
}

console.log('\n4. Room');
{
    const a1 = version(at(1, 9), at(1, 10), { projectId: 'a', bytes: 400 });
    const a2 = version(at(5, 9), at(5, 10), { projectId: 'a', bytes: 300 });
    const b1 = version(at(2, 9), at(2, 10), { projectId: 'b', bytes: 200 });
    const b2 = version(at(3, 9), at(3, 10), { projectId: 'b', bytes: 100 });
    const all = [a2, b1, a1, b2];
    check(eq(versionsToMakeRoom(all, 0, 1000), { drop: [], enough: true }), 'exactly full: nothing goes');
    check(eq(versionsToMakeRoom(all, 1, 1000), { drop: [a1], enough: true }), 'one byte over: the oldest goes');
    check(eq(versionsToMakeRoom(all, 401, 1000), { drop: [a1, b1], enough: true }), 'then the next oldest, in the other project');
    check(eq(versionsToMakeRoom(all, 600, 1000), { drop: [a1, b1], enough: true }), 'down to each project\'s newest');
    check(eq(versionsToMakeRoom(all, 601, 1000), { drop: [a1, b1], enough: false }), 'which never go: all that may go is not enough');
    check(eq(all, [a2, b1, a1, b2]), 'the list it was given is unchanged');
    check(FILE_LIMIT <= TOTAL_LIMIT, 'the largest file that is copied fits');
}

console.log('\n5. Names');
{
    const now = at(24, 18);
    const plain = (s) => s.replace(/\s/g, ' ');   // newer ICU puts a narrow space before AM/PM
    check(plain(versionLabel(at(24, 9, 2), now)) === 'Today, 9:02 AM', 'today', versionLabel(at(24, 9, 2), now));
    check(plain(versionLabel(at(23, 23, 59), now)) === 'Yesterday, 11:59 PM', 'yesterday, by the calendar', versionLabel(at(23, 23, 59), now));
    check(plain(versionLabel(at(21, 17, 31), now)) === 'Mon, Dec 21, 5:31 PM', 'this year', versionLabel(at(21, 17, 31), now));
    check(plain(versionLabel(new Date(2025, 11, 24, 17, 31).getTime(), now)) === 'Wed, Dec 24, 2025, 5:31 PM', 'another year');
    check(plain(versionLabel(new Date(2026, 11, 31, 20).getTime(), new Date(2027, 0, 1, 8).getTime())) === 'Yesterday, 8:00 PM', 'yesterday over New Year');
    check(isRoomError(new DOMException('x', 'QuotaExceededError')) && isRoomError(new Error('could not write the temporary copy of the file, perhaps for lack of room (wrote 0)')), 'a save without room is told apart');
    check(!isRoomError(new Error('the file has moved')) && !isRoomError(new DOMException('x', 'NotAllowedError')) && !isRoomError(null), 'from one that failed otherwise');
    check(/^\. The earlier version was not kept: x$/.test(notKeptNote('x')), 'the status note follows "Saved (… MB)"');
}

console.log('\n6. Browsers');
{
    const ua = (v) => 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ' + v + ' Safari/537.36';
    check(browserTooOld(ua('Chrome/153.0.0.0')) && browserTooOld(ua('Chrome/155.0.0.0')) && browserTooOld(ua('HeadlessChrome/99.0.0.0')) === browserTooOld(ua('Chrome/99.0.0.0')), 'Chrome before 156, headless too');
    check(browserTooOld(ua('Chrome/153.0.0.0') + ' Edg/153.0.0.0'), 'Edge before 156');
    check(!browserTooOld(ua('Chrome/156.0.0.0')) && !browserTooOld(ua('Chrome/1000.0.0.0')), '156 and later are not');
    check(!browserTooOld('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:162.0) Gecko/20100101 Firefox/162.0') && !browserTooOld(undefined), 'nor are other browsers');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
