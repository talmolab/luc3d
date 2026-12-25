/**
 * cli/frame-timing.mjs — the app's out-of-step warning for the command line.
 *
 * The app warns when a load's views do not show the same moment at the same
 * frame number (`loading/frame-alignment.js`). The command line opens no video,
 * so it goes by campy's alignment.json alone, in the recording folder above the
 * per-camera folders the .slp files are in.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readFrameTiming, findViewsOutOfStep, outOfStepNote } from '../loading/frame-alignment.js?v=bb3f4b078e90';

/** The warning for per-camera .slp files at <recording>/<camera>/<file>.slp, or ''. */
export async function outOfStepBesideSlps(slpFiles) {
    const roots = new Set(slpFiles.map(f => path.dirname(path.dirname(path.resolve(f)))));
    if (roots.size !== 1) return '';
    const root = [...roots][0];
    if (!fs.existsSync(path.join(root, 'alignment.json'))) return '';
    const files = [{ name: 'alignment.json', webkitRelativePath: 'alignment.json' }];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const name of ['aligned.csv', 'frametimes.npy']) {
            if (fs.existsSync(path.join(root, entry.name, name))) files.push({ name, webkitRelativePath: entry.name + '/' + name });
        }
    }
    const readBytes = async (f) => {
        const b = await fs.promises.readFile(path.join(root, f.webkitRelativePath));
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    };
    return outOfStepNote(findViewsOutOfStep(null, await readFrameTiming(files, readBytes)));
}
