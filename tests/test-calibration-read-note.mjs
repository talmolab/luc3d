/**
 * test-calibration-read-note.mjs — a calibration file that is present but gives
 * no cameras is said, never turned silently into "no calibration".
 *
 * `parseCalibrationTOML` returns [] (no error) for any text without a `[cam_N]`
 * header it can see, e.g. a calibration.toml saved as UTF-16 by Windows
 * PowerShell 5.1's `>` and read with `Blob.text()` as UTF-8. Both folder
 * loaders then set `hasCalibration = false` and said nothing (they warned only
 * on a throw, and the final status overwrote that). They now append
 * `calibrationReadNote` to their final status. `session-loader.js` cannot load
 * in Node (CDN Three.js), so the note is pinned here and the source check below
 * makes sure both loaders still put it in their final status.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calibrationReadNote } from '../loading/calibration-pick.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const check = (cond, msg) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg); }
};

console.log('\n1. A UTF-16 calibration.toml (PowerShell 5.1) is reported');
{
    const utf8 = fs.readFileSync(path.join(ROOT, 'tests/fixtures/multi-session-calib/calibration.toml'), 'utf8');
    const utf16 = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(utf8.replace(/\r?\n/g, '\r\n'), 'utf16le')]);
    const asRead = new TextDecoder('utf-8').decode(utf16);   // what Blob.text() returns
    // The parser finds no camera in it (0 cameras, no error): the user must be told.
    const note = calibrationReadNote('calibration.toml', 0, undefined, asRead);
    check(note.includes('calibration.toml') && /no cameras/.test(note),
        `a present file with 0 cameras is named in a note (got '${note}')`);
    check(/UTF-8/.test(note), 'and the note says to save it as UTF-8');
}

console.log('\n2. A parse that throws is reported with its reason');
{
    const note = calibrationReadNote('calib.json', 0, new SyntaxError('Unexpected token'), '{');
    check(note.includes('calib.json') && note.includes('Unexpected token'), `named, with the error (got '${note}')`);
    check(!/UTF-8/.test(note), 'no encoding hint on plain text');
}

console.log('\n2b. Non-camera JSON that parseCalibrationJSON refuses (#562) is reported too');
{
    // #562 made parseCalibrationJSON throw on JSON with no cameras; the single-.slp
    // folder loader used to log that and fall back to the .slp's own calibration.
    const err = new Error('calibration.json holds no cameras');
    const note = calibrationReadNote('calibration.json', 0, err, '{"foo": 1}');
    check(note.includes('calibration.json') && note.includes('could not be read') && note.includes('holds no cameras'),
        `a thrown parse is a user-visible note, with its reason (got '${note}')`);
}

console.log('\n3. Silent when there is nothing to say');
{
    check(calibrationReadNote(null, 0) === '', 'a folder with no calibration file says nothing');
    check(calibrationReadNote('calibration.toml', 3, undefined, '[cam_0]') === '', 'a calibration that loaded says nothing');
}

console.log('\n4. Both folder loaders put the note in their final status');
{
    const src = fs.readFileSync(path.join(ROOT, 'loading/session-loader.js'), 'utf8');
    const single = src.slice(src.indexOf('export async function handleLoadSessionFolderSingleSlp'),
        src.indexOf('export async function attachVideosForLazyReopen'));
    const perCam = src.slice(src.indexOf('export async function handleLoadSessionFolderPerCamera'));
    check(/catch \((\w+)\) \{[^}]*var calibError = \1;/.test(single)
        && /calibrationReadNote\(calibFile \? calibFile\.name : null, cameras\.length, calibError,/.test(single),
        'the single-.slp loader hands a thrown parse error to the note');
    // The per-camera loader parses its calibration in `scanPerCameraFolder` (#413).
    const scan = src.slice(src.indexOf('export async function scanPerCameraFolder'),
        src.indexOf('export function sessionDataFilePlan'));
    check(/catch \((\w+)\) \{[^}]*calibError = \1;/.test(scan) && /calibError: calibError, calibText: calibText/.test(scan)
        && /calibrationReadNote\(calibFile \? calibFile\.name : null, cameras\.length, scan\.calibError, scan\.calibText\)/.test(perCam),
        'the per-camera loader hands a thrown parse error to the note');
    check(/calibNote = calibrationReadNote\(/.test(single) && /finalMsg \+= ' — ' \+ calibNote/.test(single),
        'the single-.slp folder loader');
    check(/calibNote = calibrationReadNote\(/.test(perCam) && /statusMsg \+= ' — ' \+ calibNote/.test(perCam),
        'the per-camera folder loader');
}

console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'PASS' : 'FAIL');
process.exit(failed === 0 ? 0 : 1);
