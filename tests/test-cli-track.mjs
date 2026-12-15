/**
 * test-cli-track.mjs — the command-line LUCID (cli/track.mjs) in plain Node,
 * end to end, on the sample_session scene (tests/e2e/fixtures/cli-scene.mjs:
 * sample_session's four cameras, seeded 3-animal predictions, one `.slp` per
 * camera). Its agreement with the app is tests/e2e/cli-parity.mjs; this checks
 * the CLI's own behaviour:
 *  1. per-camera files + calibration: 3 identities, every group triangulated
 *     (DLT), numAnimals saved, the input's video paths kept; the steps run in
 *     the order Track All, Propagate IDs -> Tracks, Triangulate All;
 *  2. the output reopens as a project: tracking it again (project mode)
 *     gives the same identities and groups;
 *  3. --no-triangulate leaves Track All's own 3D;
 *  4. --frames a-b tracks only a..b (0-based, inclusive);
 *  5. CAMERA=path names a camera; usage errors exit 2 with a message;
 *  6. --fps runs Track All's ID-switch check by body size and saves its
 *     checklist, without changing the tracking; --no-size-check, the settings'
 *     autoSwitchCheck 0 and a missing --fps skip it; a bad --fps is refused.
 *  7. Temporal Smoothing runs after Triangulate All with --smooth (the
 *     toolbar's Smooth, all frames): the smoothed 3D is saved with its source
 *     and the run's settings, and that source is exactly the run without it;
 *     smoothing off in --settings skips it, and so does --no-triangulate.
 *  8. the platform: DiskFile reads lazily and slices like a File, and the
 *     import map resolves the page's bare specifiers.
 *  9. Propagate IDs -> Tracks (on by default; --no-ids-to-tracks skips it):
 *     one track per identity, every grouped pose on its identity's track,
 *     ungrouped poses trackless, and nothing else in the file changes.
 * 10. --session <folder> (Load Single Session Folder): the same project as
 *     the per-camera files; versioned output names (_v1, _v2, never
 *     overwritten), --out-dir / --name, --save points3d / reprojections / all
 *     (the H5 exports), --save video refused; --node-weights changes tracking
 *     and equals the same weights in --settings; --method ba; a camera folder
 *     with several data files is said, and --slp CAMERA=path picks one.
 * 11. --trim-to-min: groups and both H5 files stop at the camera that recorded
 *     the fewest frames (its file's video frame count), as --frames 0-(N-1)
 *     does; with --frames too; a file with no count uses its last pose.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeCliScene } from './e2e/fixtures/cli-scene.mjs';
import { digestSlp, firstDifference, compare3d } from './e2e/fixtures/slp-digest.mjs';
import { DiskFile, installH5wasmGlobal } from '../cli/node-platform.mjs';
import { buildImportMap } from '../cli/node-resolve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '..', 'cli', 'track.mjs');
let passed = 0, failed = 0;
const check = (cond, msg, extra) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg + (extra !== undefined ? '  ' + JSON.stringify(extra).slice(0, 400) : '')); }
};
const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lucid-cli-test-'));
try {
    const sceneDir = path.join(tmp, 'rec');
    const scene = await writeCliScene(sceneDir, { frames: 400 });
    const cams = scene.cameras.map(c => path.join(sceneDir, c, c + '.predictions.slp'));
    const calib = path.join(sceneDir, 'calibration.toml');

    console.log('-- 1. per-camera files --');
    let r = run(['--slp', ...cams, '--calibration', calib, '--num-animals', '3', '--out', path.join(tmp, 'a.slp')]);
    check(r.status === 0, 'exit 0', r.stderr.slice(-400));
    check(/Track All: 3 identities/.test(r.stderr) && /Triangulate All \(DLT\)/.test(r.stderr), 'reports Track All and Triangulate All');
    const stepAt = (re) => r.stderr.search(re);
    check(stepAt(/Track All:/) < stepAt(/Propagate IDs -> Tracks:/) && stepAt(/Propagate IDs -> Tracks:/) < stepAt(/Triangulate All/),
        'in the order Track All, Propagate IDs -> Tracks, Triangulate All');
    const a = await digestSlp(path.join(tmp, 'a.slp'));
    a.stderrText = r.stderr;
    check(a.identities.join(',') === 'id_0,id_1,id_2', '3 identities: ' + a.identities.join(','));
    check(a.groups > 0 && a.with3d === a.groups, 'every group has 3D (' + a.with3d + ' of ' + a.groups + ')');
    // The `metadata.lucid` keys line: what a run saves beyond the poses (a smoothing run, an ID-switch checklist).
    const noKeys = (d) => d.text.replace(/^lucidKeys .*\n/mg, '');
    check(/numAnimals 3/.test(a.text), 'the animal count is saved with the project');
    check(/^ {2}G id_\d dlt /m.test(a.text), 'groups are DLT-triangulated (Group by Identity & Triangulate All)');
    check(/^session rec cameras back,mid,side,top /m.test(a.text), 'session named after the recording folder, cameras in calibration order');
    const SIO = globalThis.SleapIO;
    const labels = await SIO.readSlpStreaming(new DiskFile(path.join(tmp, 'a.slp')), { openVideos: false,
        h5wasmUrl: new URL('../lib/h5wasm/h5wasm.iife.js', import.meta.url).href });
    check(labels.videos.map(v => v.filename).join(',') === 'back.mp4,mid.mp4,side.mp4,top.mp4',
        'the videos the input referenced are kept: ' + labels.videos.map(v => v.filename).join(','));

    console.log('-- 2. the output reopens as a project --');
    r = run(['--slp', path.join(tmp, 'a.slp'), '--out', path.join(tmp, 'b.slp'), '--quiet']);
    check(r.status === 0, 'project mode, animal count from the file: exit 0', r.stderr.slice(-400));
    const b = await digestSlp(path.join(tmp, 'b.slp'));
    check(!firstDifference(a.text, b.text), 're-tracking the saved project gives the same identities and groups',
        firstDifference(a.text, b.text) || undefined);

    console.log('-- 3. --no-triangulate --');
    r = run(['--slp', ...cams, '--calibration', calib, '--num-animals', '3', '--no-triangulate', '--out', path.join(tmp, 'c.slp'), '--quiet']);
    const c = await digestSlp(path.join(tmp, 'c.slp'));
    check(r.status === 0 && !/Triangulate All|Temporal Smoothing/.test(r.stderr) && c.smoothed === 0,
        'stops after Track All: no Triangulate All, no smoothing');
    // Same groups, but Track All's own 3D (its normalized-coordinate solve), not Triangulate All's.
    // (A reopened file calls every group's 3D DLT: the method is not saved, only 'ba' is.)
    check(!firstDifference(noKeys(a), noKeys(c)) && !compare3d(a, c, 0, 'unsmoothed3d').ok, "the same groups, with Track All's 3D");

    console.log('-- 4. --frames --');
    r = run(['--slp', ...cams, '--calibration', calib, '--num-animals', '3', '--frames', '50-149', '--out', path.join(tmp, 'd.slp'), '--quiet']);
    const d = await digestSlp(path.join(tmp, 'd.slp'));
    const tracked = d.text.split('\n').filter((l, i, arr) => /^\d+$/.test(l) && /^ {2}G /.test(arr[i + 1] || '')).map(Number);
    check(r.status === 0 && tracked.length > 0 && tracked[0] === 50 && tracked[tracked.length - 1] === 149,
        'only frames 50..149 are grouped (0-based, inclusive): ' + tracked[0] + '..' + tracked[tracked.length - 1]);

    console.log('-- 5. camera names and usage errors --');
    const named = scene.cameras.map((cn, i) => cn + '=' + cams[i]);
    r = run(['--slp', ...named, '--calibration', calib, '--num-animals', '3', '--out', path.join(tmp, 'e.slp'), '--quiet']);
    const e = await digestSlp(path.join(tmp, 'e.slp'));
    check(r.status === 0 && !firstDifference(a.text, e.text), 'CAMERA=path gives the same project');
    const odd = path.join(tmp, 'odd.slp');
    fs.copyFileSync(cams[0], odd);
    r = run(['--slp', odd, cams[1], '--calibration', calib, '--num-animals', '3', '--out', path.join(tmp, 'x.slp')]);
    check(r.status === 2 && /cannot tell which camera/.test(r.stderr), 'an unmatched file name is refused: ' + r.stderr.trim().slice(0, 120));
    r = run(['--slp', ...cams, '--calibration', calib, '--out', path.join(tmp, 'x.slp')]);
    check(r.status === 2 && /--num-animals is required/.test(r.stderr), 'no animal count is refused');
    r = run(['--slp', ...cams, '--calibration', calib, '--num-animals', '3', '--frames', '9-3', '--out', path.join(tmp, 'x.slp')]);
    check(r.status === 2 && /end is before the start/.test(r.stderr), 'a reversed --frames is refused');
    r = run(['--help']);
    check(r.status === 0 && /FRAMES ARE 0-BASED/.test(r.stdout), '--help says frames are 0-based');
    // "--" pasted from a document arrives as an en dash and a hyphen.
    r = run(['–-session', sceneDir, '--num-animals', '3']);
    check(r.status === 2 && /starts with a dash that is not "-" \(U\+2013.*type it as "--session"/.test(r.stderr),
        'an en dash for "--" says which character and what to type: ' + r.stderr.trim().slice(0, 140));

    console.log('-- 6. ID-switch check by body size --');
    const sizeDir = path.join(tmp, 'rec-size');
    const sizeScene = await writeCliScene(sizeDir, { frames: 2400, sizeSkeleton: true, seed: 11 });
    const sizeCams = sizeScene.cameras.map(c => path.join(sizeDir, c, c + '.predictions.slp'));
    const sizeArgs = (...more) => ['--slp', ...sizeCams, '--calibration', path.join(sizeDir, 'calibration.toml'), '--num-animals', '3', ...more];
    const reviewOf = (d) => { const m = d.text.match(/^idSwitchReview (.*)$/m); return m ? JSON.parse(m[1]) : null; };
    const noReview = (d) => d.text.replace(/^(idSwitchReview|lucidKeys) .*\n/mg, '');
    r = run(sizeArgs('--fps', '30', '--out', path.join(tmp, 's1.slp')));
    const s1 = await digestSlp(path.join(tmp, 's1.slp')), rv = reviewOf(s1);
    check(r.status === 0 && /ID-switch check \(body size\): .* close encounters at 30 fps/.test(r.stderr),
        '--fps 30 runs the check: ' + ((r.stderr.match(/ID-switch check.*$/m) || [''])[0]));
    check(rv && rv.v === 1 && rv.checks.size && rv.checks.size.fps === 30 && rv.checks.size.fpsFromVideo === false &&
        rv.checks.size.encounters > 0 && /lucidKeys .*idSwitchReview/.test(s1.text),
        'its checklist is saved (metadata.lucid.idSwitchReview): ' + (rv ? rv.checks.size.encounters + ' encounters, ' + rv.checks.size.points.length + ' points' : 'none'));
    r = run(sizeArgs('--fps', '30', '--no-size-check', '--out', path.join(tmp, 's2.slp')));
    const s2 = await digestSlp(path.join(tmp, 's2.slp'));
    check(r.status === 0 && !/ID-switch check/.test(r.stderr) && !reviewOf(s2), '--no-size-check: no check, no checklist');
    check(!firstDifference(noReview(s1), noReview(s2)) && compare3d(s1, s2, 0).ok, 'the check changes nothing else in the file');
    fs.writeFileSync(path.join(tmp, 'nocheck.json'), JSON.stringify({ trackingThresholds: { autoSwitchCheck: 0 } }));
    r = run(sizeArgs('--fps', '30', '--settings', path.join(tmp, 'nocheck.json'), '--out', path.join(tmp, 's3.slp')));
    check(r.status === 0 && !/ID-switch check/.test(r.stderr) && !reviewOf(await digestSlp(path.join(tmp, 's3.slp'))),
        'settings autoSwitchCheck 0 (the Tracking Wizard\'s box unticked): no check');
    r = run(sizeArgs('--out', path.join(tmp, 's4.slp')));
    check(r.status === 0 && /body size\): skipped .*--fps/.test(r.stderr) && !reviewOf(await digestSlp(path.join(tmp, 's4.slp'))),
        'without --fps: skipped, and it says why');
    const shortDir = path.join(tmp, 'rec-short');
    const shortScene = await writeCliScene(shortDir, { frames: 900, sizeSkeleton: true, seed: 11 });
    r = run(['--slp', ...shortScene.cameras.map(c => path.join(shortDir, c, c + '.predictions.slp')), '--calibration',
        path.join(shortDir, 'calibration.toml'), '--num-animals', '3', '--fps', '30', '--out', path.join(tmp, 's5.slp')]);
    check(r.status === 0 && /body size\): skipped — needs at least 60 s of tracking/.test(r.stderr), 'a 30 s recording: skipped, as in the app');
    r = run(['--slp', ...cams, '--calibration', calib, '--num-animals', '3', '--fps', '30', '--out', path.join(tmp, 's6.slp')]);
    check(r.status === 0 && /body size\): skipped — The skeleton has too few of the size nodes/.test(r.stderr),
        'a skeleton without the size nodes: skipped, and it says why');
    r = run(sizeArgs('--fps', 'fast', '--out', path.join(tmp, 'x.slp')));
    check(r.status === 2 && /--fps must be a positive number/.test(r.stderr), 'a bad --fps is refused');

    console.log('-- 7. Temporal Smoothing (--smooth) --');
    check(!/Temporal Smoothing/.test(a.stderrText) && a.smoothed === 0 && !/temporalSmoothing/.test(a.text),
        'off by default: no smoothing, nothing saved for it');
    r = run(['--slp', ...cams, '--calibration', calib, '--num-animals', '3', '--smooth', '--out', path.join(tmp, 'sm.slp')]);
    const sm = await digestSlp(path.join(tmp, 'sm.slp'));
    check(r.status === 0 && /Temporal Smoothing: [\d,]+ poses across 3 tracks \(adaptive, gate 3 SD, up to 31 frames; mean window /.test(r.stderr),
        '--smooth runs it, Adaptive by default: ' + ((r.stderr.match(/Temporal Smoothing.*$/m) || [''])[0]));
    check(r.stderr.indexOf('Triangulate All') < r.stderr.indexOf('Temporal Smoothing'), 'after Triangulate All');
    check(sm.smoothed > 0 && sm.smoothed === sm.with3d && /lucidKeys .*temporalSmoothing/.test(sm.text),
        'every group with 3D is saved smoothed (' + sm.smoothed + ' of ' + sm.with3d + '), with the run\'s settings (metadata.lucid.temporalSmoothing)');
    check(!firstDifference(noKeys(sm), noKeys(a)), 'smoothing changes nothing but the 3D (same identities, groups, members)');
    const moved = compare3d(sm, a, 0), source = compare3d(sm, a, 0, 'unsmoothed3d');
    check(!moved.ok && source.ok, 'the smoothed 3D differs, and the source saved with it is the unsmoothed run\'s 3D, bit for bit (' +
        (moved.n - moved.exact).toLocaleString('en-US') + ' of ' + moved.n.toLocaleString('en-US') + ' values moved)');
    fs.writeFileSync(path.join(tmp, 'nosmooth.json'), JSON.stringify({ smoothingParams: { smoothAtaHmax: 0 } }));
    r = run(['--slp', ...cams, '--calibration', calib, '--num-animals', '3', '--smooth', '--settings', path.join(tmp, 'nosmooth.json'), '--out', path.join(tmp, 'n2.slp')]);
    check(r.status === 0 && /Temporal Smoothing: skipped — off in the settings/.test(r.stderr) &&
        (await digestSlp(path.join(tmp, 'n2.slp'))).smoothed === 0, 'smoothing off in --settings (longest half-window 0): skipped, and it says so');

    console.log('-- 8. the Node platform --');
    const f = new DiskFile(calib);
    const text = fs.readFileSync(calib, 'utf8');
    check(f.size === Buffer.byteLength(text) && (await f.text()) === text, 'DiskFile: size and text');
    const sl = f.slice(5, 25);
    check(sl.size === 20 && (await sl.text()) === text.slice(5, 25) && sl instanceof File, 'DiskFile.slice: a File over the range');
    check((await f.slice(-10).text()) === text.slice(-10), 'DiskFile.slice: negative start counts from the end');
    const map = buildImportMap();
    check(['h5wasm', 'mediabunny', 'pako', 'yaml'].every(k => map.has(k)) && /lib\/h5wasm\/hdf5_hl\.js$/.test(map.get('h5wasm')),
        "the import map resolves index.html's bare specifiers");

    console.log('-- 9. Propagate IDs -> Tracks (default) and --no-ids-to-tracks --');
    // `a` (section 1) ran it; `u` is the same run without it.
    r = run(['--slp', ...cams, '--calibration', calib, '--num-animals', '3', '--no-ids-to-tracks', '--out', path.join(tmp, 'u.slp')]);
    check(r.status === 0 && !/Propagate IDs/.test(r.stderr), '--no-ids-to-tracks: exit 0, step skipped', r.stderr.slice(-400));
    const u = await digestSlp(path.join(tmp, 'u.slp'));
    u.stderrText = r.stderr;
    const changedM = /Propagate IDs -> Tracks: 3 tracks \(track_0, track_1, track_2\), ([\d,]+) poses changed track/.exec(a.stderrText);
    check(changedM && Number(changedM[1].replace(/,/g, '')) > 0, 'reports 3 tracks named after the identities, and poses moved: ' +
        ((a.stderrText.match(/Propagate IDs.*$/m) || [''])[0]));
    // The CLI prints the app's console warnings after the save ("Warning: [tag] ..." or
    // "N warnings [tag], the first: ..."). The option must add none to what the same run
    // without it prints (Track All notes, under [commitTrackedFrame], the frames where two
    // animals share a raw track). Those shared tracks once made Propagate IDs -> Tracks warn
    // that rows "stay TRACKLESS" although every pose kept its track (an eager session has
    // no store to lose them).
    const warningTags = (text) => text.split('\n').map(l => (/^(?:Warning: |[\d,]+ warnings )(\[[^\]]+\])/.exec(l) || [])[1]).filter(Boolean);
    const addedWarnings = warningTags(a.stderrText).filter(tag => !warningTags(u.stderrText).includes(tag));
    check(addedWarnings.length === 0, 'adds no app warning to the same run without it', addedWarnings);
    const t = a;
    check(/^tracks track_0,track_1,track_2$/m.test(t.text), 'the saved track list is one track per identity: ' +
        ((t.text.match(/^tracks .*$/m) || [''])[0]));
    // Every member of a group on one track, and each identity on its own track in every frame.
    // A pose reads "<camera>:<type letter><track>@<score>[<keypoints, space-separated>]".
    const tracksIn = (text) => [...text.matchAll(/(?:^|\] )[\w-]+:[a-z](null|-?\d+)@/g)].map(m => m[1]);
    const idTrack = new Map();
    let groupsSeen = 0, badGroups = 0, ungrouped = 0, ungroupedWithTrack = 0;
    for (const line of t.text.split('\n')) {
        const g = /^ {2}G (\S+) \S+ \{(.*)\} /.exec(line);
        if (g) {
            groupsSeen++;
            const tr = new Set(tracksIn(g[2]));
            const only = tr.size === 1 ? [...tr][0] : null;
            if (only == null || only === 'null') { badGroups++; continue; }
            if (!idTrack.has(g[1])) idTrack.set(g[1], new Set());
            idTrack.get(g[1]).add(only);
        }
        const u = /^ {2}U (.*)$/.exec(line);
        if (u && u[1]) for (const tr of tracksIn(u[1])) { ungrouped++; if (tr !== 'null') ungroupedWithTrack++; }
    }
    const pairs = [...idTrack].map(([id, s]) => id + '->' + [...s].join('|')).sort();
    check(groupsSeen === a.groups && badGroups === 0, 'every group\'s poses share one track (' + groupsSeen + ' groups, ' + badGroups + ' mixed or trackless)');
    check(pairs.length === 3 && [...idTrack.values()].every(s => s.size === 1) && new Set(pairs.map(p => p.split('->')[1])).size === 3,
        'each identity has its own track in every frame: ' + pairs.join(', '));
    check(ungroupedWithTrack === 0, 'poses in no group are left with no track (' + ungrouped + ' of them)');
    // Apart from the tracks, the same file as without the option. The identity map's keys
    // name tracks, so its line is left out; the identities themselves are compared through
    // each group's line (read back by the app's own reader).
    const noTracks = (d) => noKeys(d).replace(/^(tracks|frameIdentityMap) .*\n/mg, '').replace(/(:[a-z])(null|-?\d+)@/g, '$1@');
    check(!firstDifference(noTracks(u), noTracks(t)) && compare3d(u, t, 0).ok && compare3d(u, t, 0, 'unsmoothed3d').ok,
        'nothing but the tracks changes: same identities, groups, poses and 3D', firstDifference(noTracks(u), noTracks(t)) || undefined);
    check(!/^tracks track_0,track_1,track_2$/m.test(u.text), 'without it the tracks are the input\'s');
    r = run(['--slp', ...cams, '--calibration', calib, '--num-animals', '3', '--no-triangulate', '--out', path.join(tmp, 't2.slp'), '--quiet']);
    check(r.status === 0 && /^tracks track_0,track_1,track_2$/m.test((await digestSlp(path.join(tmp, 't2.slp'))).text),
        'with --no-triangulate too (straight after Track All)');
    check(/--no-ids-to-tracks/.test(run(['--help']).stdout), '--help lists --no-ids-to-tracks');

    console.log('-- 10. --session, versioned outputs, --save, --node-weights, --method --');
    const sessDir = path.join(tmp, 'copy', 'rec');   // a copy of the scene (same name): outputs land in it
    fs.cpSync(sceneDir, sessDir, { recursive: true });
    r = run(['--session', sessDir, '--num-animals', '3']);
    check(r.status === 0 && fs.existsSync(path.join(sessDir, 'rec_v1.slp')), '--session writes <folder>/rec_v1.slp', r.stderr.slice(-400));
    const v1 = await digestSlp(path.join(sessDir, 'rec_v1.slp'));
    check(!firstDifference(a.text, v1.text) && compare3d(a, v1, 0).ok, 'the same project as the per-camera files with --calibration');
    const v1Bytes = fs.readFileSync(path.join(sessDir, 'rec_v1.slp'));
    r = run(['--session', sessDir, '--num-animals', '3', '--save', 'all', '--quiet']);
    check(r.status === 0 && ['rec_v2.slp', 'rec_v2.points3d.h5', 'rec_v2.reprojections.h5'].every(f => fs.existsSync(path.join(sessDir, f))),
        'a second run writes rec_v2.slp, rec_v2.points3d.h5 and rec_v2.reprojections.h5', fs.readdirSync(sessDir));
    check(v1Bytes.equals(fs.readFileSync(path.join(sessDir, 'rec_v1.slp'))), 'and leaves rec_v1.slp as it was');
    // The H5 exports, read back with h5wasm: the 3D of every group, on one row per identity.
    installH5wasmGlobal();
    await globalThis.h5wasm.ready;
    const readH5 = (file) => {
        const name = 'read-' + path.basename(file);
        globalThis.h5wasm.FS.writeFile(name, fs.readFileSync(file));
        const h = new globalThis.h5wasm.File(name, 'r');
        const get = (k) => ({ shape: h.get(k).shape, value: h.get(k).value });
        return { get, close: () => h.close() };
    };
    let h = readH5(path.join(sessDir, 'rec_v2.points3d.h5'));
    const p3 = h.get('points_3d'), tn = h.get('track_names').value;
    const finite = p3.value.filter(Number.isFinite).length;
    check(p3.shape.join(',') === '400,3,6,3' && tn.join(',') === 'id_0,id_1,id_2' && finite > 0.9 * p3.value.length,
        'points3d.h5: points_3d ' + p3.shape.join('x') + ' (frames x identities x nodes x xyz), ' + finite + ' values, tracks ' + tn.join(','));
    h.close();
    h = readH5(path.join(sessDir, 'rec_v2.reprojections.h5'));
    const rp = h.get('reprojections');
    check(rp.shape.join(',') === '400,3,4,6,2' && h.get('camera_names').value.join(',') === 'back,mid,side,top',
        'reprojections.h5: reprojections ' + rp.shape.join('x') + ' (frames x identities x cameras x nodes x xy)');
    h.close();
    r = run(['--session', sessDir, '--num-animals', '3', '--out-dir', path.join(tmp, 'outs'), '--name', 'trial', '--save', 'points3d', '--quiet']);
    check(r.status === 0 && fs.readdirSync(path.join(tmp, 'outs')).join(',') === 'trial_v1.points3d.h5',
        '--out-dir and --name: only outs/trial_v1.points3d.h5 (no .slp when --save leaves it out)');
    // Nothing existing is ever replaced by a name the CLI picks or one it is given.
    const keepDir = path.join(tmp, 'keep', 'rec');
    fs.cpSync(sceneDir, keepDir, { recursive: true });
    const precious = path.join(keepDir, 'REC_v1.slp');
    fs.writeFileSync(precious, 'MY OWN FILE');
    r = run(['--session', keepDir, '--num-animals', '3', '--quiet']);
    check(r.status === 0 && fs.readFileSync(precious, 'utf8') === 'MY OWN FILE' && fs.existsSync(path.join(keepDir, 'rec_v2.slp')),
        'REC_v1.slp (another case) is counted: the run writes rec_v2.slp and leaves it alone', fs.readdirSync(keepDir));
    const input = path.join(keepDir, 'back', 'back.predictions.slp'), inputBytes = fs.readFileSync(input);
    r = run(['--session', keepDir, '--num-animals', '3', '--out', input]);
    check(r.status === 2 && /it is one of the input files/.test(r.stderr) && inputBytes.equals(fs.readFileSync(input)),
        '--out naming an input file is refused, before any work, and the input is unchanged');
    r = run(['--session', keepDir, '--num-animals', '3', '--out', precious]);
    check(r.status === 2 && /already exists .*--overwrite/.test(r.stderr) && fs.readFileSync(precious, 'utf8') === 'MY OWN FILE',
        '--out naming an existing file is refused without --overwrite');
    r = run(['--session', keepDir, '--num-animals', '3', '--out', precious, '--overwrite', '--quiet']);
    check(r.status === 0 && fs.readFileSync(precious).subarray(1, 4).toString() === 'HDF', '... and replaced with --overwrite');
    r = run(['--session', keepDir, '--num-animals', '3', '--out', path.join(keepDir, 'calibration.toml')]);
    check(r.status === 2 && /--out must name a \.slp file/.test(r.stderr), '--out must name a .slp file');
    // Two runs at once on one folder: both pick the same _vN; one writes, the other stops, nothing is replaced.
    const { spawn } = await import('node:child_process');
    const runAsync = (args) => new Promise(res => {
        const p = spawn(process.execPath, [CLI, ...args]); let err = '';
        p.stderr.on('data', d => { err += d; });
        p.on('close', code => res({ status: code, stderr: err }));
    });
    const before = new Set(fs.readdirSync(keepDir));
    const both = await Promise.all([1, 2].map(() => runAsync(['--session', keepDir, '--num-animals', '3', '--save', 'all', '--quiet'])));
    const made = fs.readdirSync(keepDir).filter(f => !before.has(f)).sort();
    const lost = both.filter(x => x.status !== 0);
    check(lost.length <= 1 && lost.every(x => /already exists .*nothing was replaced/.test(x.stderr)) && !made.some(f => /partial/.test(f)),
        'two runs at once: ' + (lost.length ? 'one stops with nothing replaced' : 'both finished') + ', no temporary file left (' + made.join(', ') + ')',
        both.map(x => x.stderr.trim()));
    r = run(['--session', sessDir, '--num-animals', '3', '--save', 'slp,video']);
    check(r.status === 2 && /video exports need the videos/.test(r.stderr), '--save video is refused, and says where to do it');
    r = run(['--session', path.join(tmp, 'nowhere'), '--num-animals', '3']);
    check(r.status === 2 && /no such folder/.test(r.stderr), 'a missing session folder is refused');

    // Node weights reach the tracker, the same through --node-weights as through --settings.
    r = run(['--session', sessDir, '--num-animals', '3', '--node-weights', 'tail_tip=0,tail_base=0,nose=0', '--out', path.join(tmp, 'w1.slp')]);
    check(r.status === 0 && /Node weights: tail_tip 0, tail_base 0, nose 0/.test(r.stderr), '--node-weights: said in the log');
    const w1 = await digestSlp(path.join(tmp, 'w1.slp'));
    check(firstDifference(a.text, w1.text) != null, 'and changes the tracking');
    fs.writeFileSync(path.join(tmp, 'w.json'), JSON.stringify({ nodeWeights: { tail_tip: 0, tail_base: 0, nose: 0 } }));
    r = run(['--session', sessDir, '--num-animals', '3', '--settings', path.join(tmp, 'w.json'), '--out', path.join(tmp, 'w2.slp'), '--quiet']);
    check(!firstDifference(w1.text, (await digestSlp(path.join(tmp, 'w2.slp'))).text), 'the same weights in --settings give the same project');
    r = run(['--session', sessDir, '--num-animals', '3', '--node-weights', 'TailTip=0', '--out', path.join(tmp, 'w3.slp')]);
    check(r.status === 0 && /not a node of the skeleton, so no effect: TailTip/.test(r.stderr), 'a node the skeleton lacks is named (a typo)');
    r = run(['--session', sessDir, '--num-animals', '3', '--node-weights', 'tail_tip=2', '--out', path.join(tmp, 'x.slp')]);
    check(r.status === 2 && /a weight from 0 to 1/.test(r.stderr), 'a weight outside 0..1 is refused');
    r = run(['--session', sessDir, '--num-animals', '3', '--method', 'ba', '--out', path.join(tmp, 'ba.slp')]);
    check(r.status === 0 && /Triangulate All \(Refined\)/.test(r.stderr), '--method ba: Triangulate All runs Refined');

    // A camera folder with two data files: the folder rule picks one and says so; --slp CAMERA=path picks.
    fs.copyFileSync(path.join(sessDir, 'back', 'back.predictions.slp'), path.join(sessDir, 'back', 'other.slp'));
    r = run(['--session', sessDir, '--num-animals', '3', '--out', path.join(tmp, 'two.slp')]);
    check(r.status === 0 && /Camera back: 2 data files in back\/ .*add --slp back=<file>/.test(r.stderr),
        'two data files in a camera folder: says which it used: ' + ((r.stderr.match(/Camera back.*$/m) || [''])[0]).slice(0, 160));
    r = run(['--session', sessDir, '--slp', 'back=' + path.join(sessDir, 'back', 'back.predictions.slp'), '--num-animals', '3', '--out', path.join(tmp, 'pick.slp')]);
    check(r.status === 0 && /back=back\.predictions\.slp/.test(r.stderr) &&
        !firstDifference(a.text, (await digestSlp(path.join(tmp, 'pick.slp'))).text), '--slp back=<file> picks that file');

    console.log('-- 11. --trim-to-min --');
    // The cameras recorded 400, 397, 400 and 399 frames (calibration order back, mid, side, top):
    // only frames 0..396 are tracked and triangulated, as usv-playpen's total_frame_number_least.
    const trimDir = path.join(tmp, 'trim', 'rec');
    await writeCliScene(trimDir, { frames: 400, videoFrames: [400, 397, 400, 399] });
    r = run(['--session', trimDir, '--num-animals', '3', '--trim-to-min', '--save', 'all']);
    check(r.status === 0 && /Trim to the shortest camera: frames 0-396 \(397 frames; back 400, mid 397, side 400, top 399\)/.test(r.stderr),
        'says which frames and each camera\'s count', r.stderr.slice(-500));
    const tr = await digestSlp(path.join(trimDir, 'rec_v1.slp'));
    const grouped = tr.text.split('\n').filter((l, i, arr) => /^\d+$/.test(l) && /^ {2}G /.test(arr[i + 1] || '')).map(Number);
    check(grouped.length > 0 && grouped[0] === 0 && grouped[grouped.length - 1] === 396, 'groups only on frames 0..396: ' +
        grouped[0] + '..' + grouped[grouped.length - 1]);
    h = readH5(path.join(trimDir, 'rec_v1.points3d.h5'));
    const fiTrim = h.get('frame_indices').value;
    check(h.get('points_3d').shape[0] === 397 && fiTrim[fiTrim.length - 1] === 396, 'points3d.h5 has 397 rows, the last frame 396');
    h.close();
    h = readH5(path.join(trimDir, 'rec_v1.reprojections.h5'));
    check(h.get('reprojections').shape[0] === 397, 'reprojections.h5 has 397 rows too');
    h.close();
    const sameFrames = (d) => d.text.replace(/^lucidKeys .*\n/mg, '');
    const trimTail = (d) => sameFrames(d).split(/\n(?=\d+\n)/).filter(b => !(Number(b.split('\n')[0]) >= 397)).join('\n');
    r = run(['--session', trimDir, '--num-animals', '3', '--frames', '0-396', '--out', path.join(tmp, 'trim-frames.slp'), '--quiet']);
    check(r.status === 0 && !firstDifference(trimTail(tr), trimTail(await digestSlp(path.join(tmp, 'trim-frames.slp')))),
        'the same tracking as --frames 0-396');
    r = run(['--session', trimDir, '--num-animals', '3', '--trim-to-min', '--frames', '100-500', '--out', path.join(tmp, 'trim-range.slp')]);
    check(r.status === 0 && /\(100-396, 0-based\)/.test(r.stderr), 'with --frames, the range stops at the trim too');
    // A file that records no frame count: its last frame with poses (+1) stands in, and the log says so.
    const noCountDir = path.join(tmp, 'trim0', 'rec');
    await writeCliScene(noCountDir, { frames: 400, videoFrames: [0, 400, 400, 400] });
    r = run(['--session', noCountDir, '--num-animals', '3', '--trim-to-min', '--out', path.join(tmp, 'trim0.slp')]);
    check(r.status === 0 && /back 400, .*no video frame count in back's file, so its last frame with poses was used/.test(r.stderr),
        'no frame count in a file: its last frame with poses is used, and said', r.stderr.slice(-400));
    check(/--trim-to-min/.test(run(['--help']).stdout), '--help lists --trim-to-min');
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
