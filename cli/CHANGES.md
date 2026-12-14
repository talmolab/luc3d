# Command-line LUCID: what changed

This page lists what changed in `cli/` and why. How to use it is in
[`README.md`](README.md); `node cli/track.mjs --help` prints the options.

## In one paragraph

`cli/track.mjs` runs the same steps you click in the app, in the same order, with
no browser and no video:

**Load Single Session Folder → Track All (N animals, node weights) → Propagate IDs →
Tracks → Triangulate All (DLT) → save `<session>_vN.slp`**

A typical run:

```bash
node cli/track.mjs --session my_session --num-animals 2 \
    --node-weights TailTip=0,Tail_0=0,Tail_1=0,Tail_2=0 --save all
```

It calls the app's own code for every step, so the saved file is the file the
app would save. `tests/e2e/cli-parity.mjs` checks this for every option: same
identities, tracks, groups and 3D, bit for bit on the test scenes.

## Changes

### 1. The steps run in the app's click order

| Step | Before | Now |
|---|---|---|
| Track All | always | always |
| Propagate IDs → Tracks | only with `--ids-to-tracks`, and **last**, after smoothing | **on by default, right after Track All**; `--no-ids-to-tracks` skips it |
| Triangulate All | always (unless `--no-triangulate`) | same |
| Temporal Smoothing | **on by default** (`--no-smooth` to skip) | **off by default**; `--smooth` runs it after Triangulate All |

Why: the CLI should do what you click in the app. Running the propagation
before triangulation is what the app does when you click in that order, and the
parity test now clicks the app's buttons in that order too. `--ids-to-tracks`
and `--no-smooth` are still accepted, so older scripts run unchanged. A script
that relied on smoothing being on now needs `--smooth`.

### 2. A session folder is the input: `--session <folder>`

```
my_session/
├── calibration.toml        ← found automatically (or --calibration)
├── back/  back.predictions.slp
├── mid/   mid.predictions.slp
└── top/   top.predictions.slp
```

`--session` reads the folder the way **File ▸ Load Single Session Folder**
does, using the app's own rules (new file `cli/session-folder.mjs`):

- **Calibration:** a `.toml` or `.json` in the folder with "calib" in its name.
  `calibration-rebased.toml` comes first, then the first by name.
  `--calibration` overrides it.
- **Cameras:** each sub-folder is matched to a calibration camera by name
  (`back`, `camback`, ...).
- **Data file per camera:** when a camera folder holds more than one `.slp`,
  the app asks you to choose. The CLI takes the app's default choice, names the
  file it used, and lets you pick another with `--slp CAMERA=path`.

The older inputs still work: `--slp` with one file per camera plus
`--calibration`, or `--slp` with a project `.slp`.

### 3. Node weights and the method are options

- `--node-weights TailTip=0,Tail_0=0,Tail_1=0,Tail_2=0` sets the Tracking
  Wizard's node weights (0 = the tracker ignores that keypoint, 1 = the
  default). The log prints the weights in use. A name the skeleton doesn't have
  is reported, because it would otherwise do nothing without a word (node names
  are case-sensitive). A weight outside 0 to 1 is refused.
- `--method dlt|ba` sets Triangulate All's method (DLT is the default).

Both go on top of `--settings settings.json` (your app settings, copied from
the browser), which still covers everything else.

### 4. Saving: versioned names and the 3D H5 exports

- **Nothing is overwritten.** Outputs are named `<name>_v1.slp`, then
  `<name>_v2.slp`, and so on: the next number no file in the output folder
  uses yet, which is the app's `_vN` naming. `<name>` is the session folder's
  name (or `--name`). The default output folder is the session folder (or
  `--out-dir`). `--out file.slp` still writes exactly one path, for scripts
  that want it.
- **Checks against overwriting:** all output paths are worked out and checked
  before tracking starts. The run stops, with nothing written, if an output
  already exists, if two outputs would share a name, or if an output is one of
  the input files. Each file is then created only if nothing is at that path at
  that moment, so two runs started at once on one folder cannot both take
  `_vN`. The version scan ignores letter case. `--out` no longer replaces an
  existing file unless you add `--overwrite`, and must end in `.slp`.
  *Before these checks, three cases overwrote files (each reproduced, then
  fixed and tested): an existing `REC_v1.slp` was replaced by `rec_v1.slp`
  (the scan was case-sensitive, Windows is not); `--out` naming an input
  replaced the predictions; and two runs at once could write the same `_vN`.
  Reading the code showed a fourth: two sessions whose names clean up alike
  wrote one H5 file.*
- **`--save slp,points3d,reprojections` (or `all`)** picks what to write:

  | `--save` | Writes | Same code as the app's |
  |---|---|---|
  | `slp` (default) | `<name>_vN.slp`, the whole project | File ▸ Save |
  | `points3d` | `<name>_vN.points3d.h5` | File ▸ Export 3D Points (H5) |
  | `reprojections` | `<name>_vN.reprojections.h5` | File ▸ Export Reprojections (H5) |

- **Video exports are not on the command line.** Export Video Overlays and
  Export 3D Video draw over the videos and encode them with the browser's video
  encoder, which Node does not have. Rebuilding them for the command line would
  mean a second renderer and encoder, which would drift from the app's look,
  and the repository's rules allow only one encoder. `--save video` stops and
  says to open the saved `.slp` in the app and export there.

### 5. Easier to set up and to read

- Set up: Node 22.15 or newer plus a copy of the repository. No `npm install`,
  no Python. `README.md` has step-by-step setup for a laptop and for a cluster
  account without admin rights, and an updated Slurm array script that takes
  one session folder per task.
- `cli/track.mjs` is now one short function per step (`loadSessions`,
  `trackAll`, `propagateIdsToTracks`, `triangulateAll`, `smooth`, `save`), and
  `main` calls them in pipeline order, so the order you read is the order it
  runs.

### 6. Trim to the shortest camera: `--trim-to-min`

Cameras that run a moment longer record a few extra frames at the end (e.g.
180,201 to 180,206 frames across five cameras). usv-playpen triangulates only
frames 0 to `total_frame_number_least` - 1, read from its
`*_camera_frame_count_dict.json`. `--trim-to-min` does the same without that
file: each camera's count is its video's frame count as its `.slp` records it
(on real data these match the JSON exactly), and N is the smallest. Track All
runs on frames 0 to N-1 only, and any groups from N on are cleared, so
Triangulate All, smoothing and the H5 exports stop at N-1 too. The 2D poses past
N stay in the saved `.slp` (trackless), so nothing of the input is lost. A
camera file with no frame count counts to its last frame with poses + 1 (a lower
bound), and the log says so. The log lists every camera's count. With `--frames`,
the range also stops at N-1. Off by default.

## Files changed

| File | Change |
|---|---|
| `cli/track.mjs` | reorganized into one function per step; new order; `--session`, `--node-weights`, `--method`, `--smooth`, `--no-ids-to-tracks`, `--trim-to-min`, `--save`, `--out-dir`, `--name`, `--overwrite`; versioned output names, planned and checked before tracking (`planOutputs`), written only if nothing is there (`writeFileSafely`) |
| `cli/session-folder.mjs` | **new**: finds a session folder's calibration and each camera's data file, using the app's own rules |
| `cli/node-platform.mjs` | `installH5wasmGlobal()`: the page's global `h5wasm` in Node, for the H5 exports |
| `import-export/points-h5.js` | **new**: the 3D points and reprojections H5 exports, moved unchanged out of `file-io.js` so Node can run them (`file-io.js` imports browser-only code). `file-io.js` re-exports them, so the app is unchanged |
| `import-export/file-io.js` | the H5 code moved out (see above) |
| `cli/README.md` | rewritten around the session-folder workflow; a table of the smoothing keys |
| `cli/SMOOTHING.md` | **new**: every `smoothingParams` key (meaning, default, range, units), and how Median + Gaussian and Adaptive work, checked against `pose/temporal-smoothing.js` and `pose/adaptive-temporal-averaging.js` |
| `cli/smoothing-settings.example.json` | **new**: an example `--settings` file for `--smooth` |
| `cli/CHANGES.md` | **new**: this file |
| `tests/test-cli-track.mjs` | sections 7 and 9 updated to the new defaults; new section 10: `--session`, versioned names, `--save`, the H5 files read back, `--node-weights`, `--method`, a camera folder with two data files; section 11: `--trim-to-min` (groups and both H5 files stop at the shortest camera, same tracking as `--frames 0-(N-1)`, with `--frames`, a file with no frame count). `tests/e2e/fixtures/cli-scene.mjs` takes `videoFrames` (default unchanged) |
| `tests/e2e/cli-parity.mjs` | the app side clicks Track All → Propagate IDs → Tracks → Triangulate All; A uses `--session` and a node weight; new G: `--no-ids-to-tracks` with weights from `--settings` |
| `tests/test-h5-status-guard.mjs` | the owner of the global `h5wasm` is now `points-h5.js` |
| `MODULES.md`, `CLAUDE.md` | the CLI and `points-h5.js` entries |

## Tested (Windows 11, Node 22.24 and 26.15)

- `tests/test-cli-track.mjs`: 82 of 82 checks pass (including the overwrite
  cases above: a different-case existing file, `--out` naming an input or an
  existing file, and two runs started at once).
- `tests/e2e/cli-parity.mjs`: all checks pass. In sections A to G the app
  (clicking in the new order) and the CLI save the same identities, tracks,
  groups and members, and bit-identical 3D.
- The app's H5 export tests (`points3d-h5-long-recording`,
  `reproj-h5-long-recording`, `slp-damaged-chunk`, `slp-failed-write`,
  `triangulate-all-ba-*`) and `stamped-build` pass after the move to
  `points-h5.js`.
- These fail on this Windows machine with or without these changes (checked on
  an untouched checkout), so they come from Windows, not from this work:
  6 timeline-playhead browser unit tests (a sub-pixel rounding difference) and
  6 Node test files (`test-browser-lock`, `test-campy-session`,
  `test-cold-read-guard`, `test-h5-status-guard`, `test-slp-image-copy`,
  `test-workerfs-cold-read`; mostly Windows paths). The part of
  `test-h5-status-guard` that this change touches was run on its own and
  passes.
- Real data: 5-camera sessions of 2 mice, about 180,000 frames each (20 min at
  150 fps). One full run (`--session`, 2 animals, tail node weights 0,
  `--save all`) wrote a 464 MB `.slp` with 99.8% of the 3D points finite.
  `--trim-to-min` read each camera's frame count from its `.slp` (180,201 to
  180,206, the same as usv-playpen's `*_camera_frame_count_dict.json`) and
  wrote a 3D H5 of 180,201 frames; that run took 35 s.

## Not done yet

- Reading a `skeleton.json` in the session folder (the app's folder loader
  reads one).
- **Export SLEAP File Per Session / By Cam** (one 2D `.slp` per camera, the
  app's other `_vN` export). Its code in `file-io.js` depends on the browser's
  triangulation module, so it needs a refactor like the one `points-h5.js` got.
- Flags for the smoothing settings (they are set through `--settings` for now).
