// loading/calibration-pick.js — which calibration file a session folder loads,
// and what the re-based one is called.
//
// Two tiny things that several modules need and that must not disagree, in a
// file with NO imports: `loading/session-loader.js` reaches Three.js through a
// CDN specifier and `import-export/file-io.js` pulls in the browser world, so
// neither can be loaded by a Node test. This one can, which is the whole point
// — the selection rule below is exactly the kind of thing that wants a unit
// test and exactly the kind of thing that never gets one if testing it needs a
// headless browser.
//
// It also sidesteps a cycle: `ui/origin-rebase.js` and `ui/origin-definition.js`
// are circular by design, so a `const` exported from either and imported by the
// other is in TDZ for whichever side initializes second.

/**
 * The file name BOTH origin actions write.
 *
 * `Export New Calibration` and `Set as New Calibration` produce byte-identical
 * TOML for a given origin — same cameras, same `rebaseExtrinsics`, same writer.
 * The only difference is whether the project moved to match, which is a
 * property of the PROJECT and not of the file, so giving the two outputs
 * different names implied a distinction the bytes do not carry.
 *
 * Deliberately NOT `calibration.toml`: the calibration a project was annotated
 * against is usually shared with tools outside LUCID, and silently rewriting it
 * is not either action's business.
 */
export const REBASED_CALIBRATION_NAME = 'calibration-rebased.toml';

/**
 * The campy cage `Set as New Calibration` writes beside the re-based
 * calibration (the session's cage moved into the new frame): the name
 * `pickCalibrationFile` pairs with `REBASED_CALIBRATION_NAME`, so a folder
 * reopened after a re-base keeps its cage.
 */
export const REBASED_CAGE_NAME = REBASED_CALIBRATION_NAME.replace(/\.[^.]*$/, '') + '.cage.json';

/**
 * Choose ONE calibration file out of everything in a folder matching
 * `*calib*.toml` / `*calib*.json`.
 *
 * Both folder loaders used to do `calibFile = file` as they scanned, so with
 * two matches the winner was whichever the enumeration happened to yield LAST
 * — an order neither the File System Access API nor `webkitdirectory` promises.
 * That was harmless only as long as a folder could hold one match, which
 * stopped being true when `Set as New Calibration` began writing a NEW file
 * instead of overwriting `calibration.toml`. A project can now sit beside both,
 * and picking the wrong one is the quiet failure the whole re-base flow warns
 * about: the stale file parses, every camera loads, every number looks
 * plausible, and every reprojection is wrong.
 *
 * The rule, in order:
 *  1. `REBASED_CALIBRATION_NAME` (case-insensitive — a folder handed back by a
 *     case-insensitive filesystem can spell it differently). It was written by
 *     an origin re-base, so it is the newer statement about where the world is,
 *     and it is the one matching a project whose 3D has already moved.
 *  2. Otherwise the lexicographically first match, so that the choice is at
 *     least DETERMINISTIC across loads of the same folder. An arbitrary pick
 *     that changes between sessions would move a project's frame with nothing
 *     said about it.
 *
 * A campy cage (`*.cage.json`, campy's `campy-cage`: the box's floor and walls,
 * saved beside the calibration it was made with) matches `*calib*.json` too,
 * and sorts before `calibration.toml`: it is never a calibration. The cage of
 * the picked file (`<its name without extension>.cage.json`) comes back as
 * `cage`; a cage made with another calibration (the original beside a
 * re-based one) is in another frame, and none comes back.
 *
 * A macOS AppleDouble sidecar (`._<name>`, which macOS writes beside every
 * file with extended attributes on exFAT/FAT drives and SMB shares) matches
 * too and sorts first ('.' before 'c'): it is binary, parses to no cameras,
 * and is never a candidate or a cage, nor named in `ambiguous`.
 *
 * Does not mutate its argument: the loaders keep scanning afterwards, and
 * re-ordering their list under them would be a nasty thing to debug.
 *
 * @param {Array<{name: string}>} matches - every candidate found at the folder root
 * @returns {{file: Object|null, ambiguous: string[], cage: Object|null}} the
 *   pick, plus the names of the also-present candidates when there was more
 *   than one, so the caller can say which file it used and which it ignored,
 *   and the pick's campy cage when the folder has it.
 */
export function pickCalibrationFile(matches) {
    if (!matches || !matches.length) return { file: null, ambiguous: [], cage: null };
    matches = matches.filter(function (f) { return String(f && f.name || '').indexOf('._') !== 0; });
    var isCage = function (f) { return /\.cage\.json$/i.test(String(f && f.name || '')); };
    var cages = matches.filter(isCage);
    matches = matches.filter(function (f) { return !isCage(f); });
    if (!matches.length) return { file: null, ambiguous: [], cage: null };
    var sorted = matches.slice().sort(function (a, b) {
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    var pick = null;
    for (var i = 0; i < sorted.length; i++) {
        if (sorted[i].name.toLowerCase() === REBASED_CALIBRATION_NAME) {
            pick = sorted[i];
            break;
        }
    }
    if (!pick) pick = sorted[0];
    var others = [];
    for (var j = 0; j < sorted.length; j++) {
        if (sorted[j] !== pick) others.push(sorted[j].name);
    }
    var stem = pick.name.replace(/\.[^.]*$/, '').toLowerCase();
    var cage = null;
    for (var k = 0; k < cages.length; k++) if (cages[k].name.toLowerCase() === stem + '.cage.json') { cage = cages[k]; break; }
    return { file: pick, ambiguous: others, cage: cage };
}

/**
 * What a folder loader tells the user when the calibration file it picked gave
 * it no cameras, or '' when there is nothing to say.
 *
 * A calibration file that is present but reads as nothing (a parse that
 * throws, or one that finds no camera, e.g. a `calibration.toml` saved as
 * UTF-16 by Windows PowerShell 5.1's `>`) used to turn the session into an
 * uncalibrated one with no word: the loaders only warned on a throw, and that
 * warning was overwritten by the load's final status. A folder with NO
 * calibration file stays silent (pass `fileName` null).
 *
 * @param {string|null} fileName - the picked calibration file's name, or null
 * @param {number} cameraCount - cameras read from it
 * @param {*} [error] - what the parser threw, if it did
 * @param {string} [text] - the file's text as read, for an encoding hint
 * @returns {string}
 */
export function calibrationReadNote(fileName, cameraCount, error, text) {
    if (!fileName || (cameraCount > 0 && !error)) return '';
    var why = error ? 'could not be read (' + String(error && error.message || error) + ')'
        : 'has no cameras LUC3D can read';
    var hint = (typeof text === 'string' && /[\u0000�]/.test(text))
        ? ' (it does not look like UTF-8 text: save it as UTF-8)' : '';
    return 'calibration file ' + fileName + ' ' + why + hint + ', so it was not used';
}
