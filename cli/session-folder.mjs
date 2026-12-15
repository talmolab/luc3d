/**
 * session-folder.mjs — what File ▸ Load Single Session Folder reads from a
 * session folder, for the command-line LUCID (cli/track.mjs `--session`):
 *
 *   <session>/
 *   ├── calibration.toml          (any root .toml / .json with "calib" in its name)
 *   ├── <camera 1>/<data>.slp     (one folder per calibration camera)
 *   └── <camera 2>/<data>.slp
 *
 * The same rules as the app, through its own import-free modules:
 *  - the calibration: `pickCalibrationFile` (loading/calibration-pick.js), so
 *    `calibration-rebased.toml` wins, then the first by name; a `.cage.json`
 *    is never a calibration;
 *  - which folder is which camera: `cameraDirMatches`
 *    (import-export/slp-session-build.js: `back`, `camback`, ...);
 *  - which data file a camera folder loads, when it holds several:
 *    `planCameraDataFile` (loading/percam-slp-choice.js). The app asks in a
 *    dialog when the rule cannot decide; here its default is taken and the
 *    caller says so (name the file yourself with `--slp CAMERA=path`). The app
 *    also ranks LUC3D's own exports by the time stamped inside them; that read
 *    is skipped here, so such a folder may need that `--slp`.
 *
 * Nothing here reads a `.slp`: cli/track.mjs loads the files it returns as it
 * loads `--slp` per-camera files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pickCalibrationFile } from '../loading/calibration-pick.js';
import { planCameraDataFile } from '../loading/percam-slp-choice.js';
import { cameraDirMatches } from '../import-export/slp-session-build.js';

/** A file as the app's rules see it: name and modification time. */
function fileEntry(dir, name) {
    return { name: name, path: path.join(dir, name), lastModified: fs.statSync(path.join(dir, name)).mtimeMs };
}

/**
 * The calibration file the app would pick in `folder`, or null.
 * @returns {{ file: string|null, ignored: string[] }}
 */
export function findCalibration(folder) {
    const candidates = fs.readdirSync(folder, { withFileTypes: true })
        .filter(d => d.isFile() && /\.(toml|json)$/i.test(d.name) && d.name.toLowerCase().includes('calib'))
        .map(d => fileEntry(folder, d.name));
    const pick = pickCalibrationFile(candidates);
    return { file: pick.file ? pick.file.path : null, ignored: pick.ambiguous };
}

/**
 * Each calibration camera's data file in `folder`.
 * @param {string} folder
 * @param {string[]} cameraNames  the calibration's cameras, in its order
 * @returns {{ files: Array<{camera: string, file: string}>, missing: string[],
 *             notes: string[] }}  `missing`: cameras with no folder or no data
 *   file; `notes`: what the caller should tell the user (a choice it made).
 */
export function findCameraFiles(folder, cameraNames) {
    const dirs = fs.readdirSync(folder, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
    const files = [], missing = [], notes = [];
    for (const cam of cameraNames) {
        const dir = dirs.find(d => cameraDirMatches(d.toLowerCase(), cam.toLowerCase()));
        if (!dir) { missing.push(cam); continue; }
        const dirPath = path.join(folder, dir);
        // The folder loader's data files: .slp / .h5, not SLEAP's `.externals.` files.
        const candidates = fs.readdirSync(dirPath, { withFileTypes: true })
            .filter(d => d.isFile() && /\.(slp|h5)$/i.test(d.name) && !d.name.toLowerCase().includes('.externals.'))
            .map(d => fileEntry(dirPath, d.name));
        const plan = planCameraDataFile(candidates);
        const chosen = plan.auto || plan.defaultFile;
        if (!chosen) { missing.push(cam); continue; }
        if (!plan.auto) {
            notes.push('Camera ' + cam + ': ' + candidates.length + ' data files in ' + dir + '/ (' +
                candidates.map(f => f.name).join(', ') + '); using ' + chosen.name +
                ' (to choose, add --slp ' + cam + '=<file>)');
        }
        files.push({ camera: cam, file: chosen.path });
    }
    return { files, missing, notes };
}
