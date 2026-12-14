# LUCID on the command line

`cli/track.mjs` does what you would click in the app, in the same order, in
plain Node: no browser, no Playwright, no video.

1. **Load**: File ▸ Load Single Session Folder (or File ▸ Load SLP)
2. **Track**: Track All, with your number of animals and node weights
3. **IDs**: Tracks ▸ Propagate IDs → Tracks
4. **3D**: Triangulate All (DLT, the default method)
5. **Smooth**: Temporal Smoothing, all frames (only with `--smooth`)
6. **Save**: the project `.slp`, plus the 3D H5 exports if asked, named
   `_v1`, `_v2`, ... so an earlier file is never overwritten

It runs the app's own code (the same loaders, tracker, triangulation,
smoothing and writers), not a copy, so the `.slp` it writes opens in LUCID as
if you had clicked those steps and saved. See "What it runs" below.

What changed in this version, and why: [`CHANGES.md`](CHANGES.md).

## Set up

You need **Node 22.15 or newer** (tested on 22.24 and 26.15) and a copy of this repository. Nothing else:
no `npm install`, no Python.

- **Your computer:** install Node from <https://nodejs.org> (LTS), or
  `winget install OpenJS.NodeJS.LTS` on Windows, `brew install node` on a Mac.
  Then `git clone https://github.com/talmolab/luc3d.git`.
- **A cluster (no admin rights):** download the Linux build and unpack it in
  your home folder:
  ```bash
  cd ~ && curl -O https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-x64.tar.xz
  tar xf node-v22.24.0-linux-x64.tar.xz
  export PATH=$HOME/node-v22.24.0-linux-x64/bin:$PATH   # add this line to ~/.bashrc
  git clone https://github.com/talmolab/luc3d.git
  ```

Check it works: `node luc3d/cli/track.mjs --help`.

## Usage

A session folder, laid out as **Load Single Session Folder** reads it:

```
my_session/
├── calibration.toml
├── back/   back.predictions.slp
├── mid/    mid.predictions.slp
└── top/    top.predictions.slp
```

```bash
node cli/track.mjs --session my_session --num-animals 2 \
    --node-weights TailTip=0,Tail_0=0,Tail_1=0,Tail_2=0
```

That writes `my_session/my_session_v1.slp`. Run it again and you get
`my_session_v2.slp` next to it. Add `--save all` to also write
`my_session_v1.points3d.h5` and `my_session_v1.reprojections.h5`.

The calibration is the folder's `.toml` (or `.json`) with "calib" in its name,
as in the app; give another one with `--calibration path/to/calibration.toml`.
Each camera folder is matched to a calibration camera by name (`back`,
`camback`, ...). If a camera folder holds more than one `.slp`, the app would
ask which; the CLI takes the app's default, says which file it used, and you
can choose with `--slp back=my_session/back/other.slp`.

### Options

| Option | |
|---|---|
| `--session <folder>` | the session folder (above) |
| `--calibration <file>` | the calibration, if not the one in the folder (or for `--slp` per-camera files) |
| `--num-animals <N\|auto>` | the Track All dialog's answer; saved with the project |
| `--node-weights <list>` | Tracking Wizard ▸ node weights, `NODE=weight,...` with weights from 0 (ignored by the tracker) to 1 (the default). Node names are the skeleton's, and the CLI warns about a name the skeleton doesn't have |
| `--method <dlt\|ba>` | Triangulate All's method: `dlt` (default) or `ba` (Refined) |
| `--fps <rate>` | the recording's frame rate. With it, Track All's ID-switch check by body size runs (below) |
| `--frames <a-b>` | track frames a..b only (Track Frame Range). **Frames are 0-based**, like `.slp` `frame_idx` (the app's frame readout counts from 1). Triangulate All still covers every frame |
| `--trim-to-min` | track and triangulate only the frames **every** camera recorded: 0 to N-1, N the fewest frames of any camera, read from each camera `.slp`'s video record (what usv-playpen calls `total_frame_number_least`; no `_camera_frame_count_dict.json` needed). Later frames get no tracking and no 3D, so the H5 exports stop at N-1; their 2D poses stay in the saved `.slp`, trackless. A file with no frame count counts to its last frame with poses, and the log says so. With `--frames`, the range stops at N-1 too |
| `--no-ids-to-tracks` | skip Propagate IDs → Tracks: poses keep the tracks they came with |
| `--no-triangulate` | stop after Track All and Propagate IDs → Tracks |
| `--smooth` | also run Temporal Smoothing after Triangulate All |
| `--no-size-check` | don't run the ID-switch check by body size |
| `--settings <file.json>` | your app settings (below); `--node-weights` and `--method` go on top |
| `--save <list>` | what to write, comma-separated: `slp` (default), `points3d`, `reprojections`, or `all` |
| `--out-dir <dir>` | where to write (default: the session folder) |
| `--name <name>` | the file name before `_vN` (default: the session folder's name) |
| `--out <file.slp>` | write exactly this file instead; H5 exports go beside it. An existing file stops the run unless you add `--overwrite` |
| `--overwrite` | with `--out`: replace existing files (an input file is never replaced) |
| `--quiet`, `--verbose` | only errors / also the app's own console output |

### What `--save` writes

| `--save` | File | Same as the app's |
|---|---|---|
| `slp` | `<name>_vN.slp`: the whole project (2D, identities, tracks, groups, 3D, calibration) | File ▸ Save |
| `points3d` | `<name>_vN.points3d.h5`: `points_3d` (frames × animals × nodes × xyz), `frame_indices`, `track_names`, `node_names` | File ▸ Export 3D Points (H5) |
| `reprojections` | `<name>_vN.reprojections.h5`: `reprojections` (frames × animals × cameras × nodes × xy), `camera_names`, ... | File ▸ Export Reprojections (H5) |

One run uses one N for all its files: one past the highest `_vN` any file of
that name in the output folder has (letter case ignored, as Windows and macOS
ignore it).

**Nothing is overwritten.** Before tracking starts, the CLI works out every
file it will write and stops, with nothing done, if one already exists, if two
outputs would share a name, or if one is an input file (with `--out` too, and
even with `--overwrite`). When writing, it creates each file only if nothing is
at that path at that moment, so two runs started at once on the same folder
cannot both take `_v3`: the second stops and replaces nothing. Each file is
written to a temporary `<file>.partial-<pid>` first and then moved into place,
so a run that fails leaves no half-written output (a job killed outright can
leave the `.partial-` file, which you can delete).

**Videos are not exported from the command line.** Export Video Overlays and
Export 3D Video draw on the videos and encode with the browser's video
encoder, which Node does not have. Open the saved `.slp` in the app (with its
videos) and export from there. `--save video` stops with this message.

### Other inputs

The CLI still reads the inputs it read before `--session`:

```bash
# One predictions .slp per camera, plus a calibration:
node cli/track.mjs --slp rec/*/*.predictions.slp --calibration rec/calibration.toml --num-animals 2
# Name the cameras yourself:
node cli/track.mjs --slp back=a.slp mid=b.slp top=c.slp --calibration calibration.toml --num-animals 2
# A LUCID or SLEAP project .slp, with its calibration inside (File ▸ Load SLP):
node cli/track.mjs --slp project_v1.slp --num-animals 2      # writes project_v2.slp beside it
```

### Settings

`--node-weights` and `--method` cover the settings most people change. For
the rest (Tracking Wizard thresholds, camera views, smoothing windows), copy
your app settings: open the app, open the browser console and run

```js
copy(localStorage['lucid.settings.v1'])
```

then paste into `settings.json` and pass `--settings settings.json`. A smaller
file works too: anything left out is the default, and values are clamped as in
the app:

```json
{ "nodeWeights": { "TailTip": 0, "Tail_0": 0 }, "trackingThresholds": { "matchGate": 1 }, "cameraWeights": { "side": 0 } }
```

**Smoothing windows** (with `--smooth`): `cli/smoothing-settings.example.json` is a
starting point; copy it, edit it and pass `--smooth --settings <your copy>`.

| Key | Default | What it sets (frames) |
|---|---|---|
| `smoothingMethod` | 1 | 0 = Median + Gaussian (the four rows below), 1 = Adaptive (the last two) |
| `smoothMedianWindow` | 0 (off) | median over this many frames (removes one-frame spikes); 0-101, made odd |
| `smoothGaussianWindow` | 0 (off) | then a Gaussian average over this many, sigma = (window-1)/6; 0-101, made odd |
| `smoothMaxGap` | 5 | a gap longer than this splits the trace; no window spans it; gaps are never filled |
| `smoothMinSegment` | 5 | a segment shorter than this is left unsmoothed |
| `smoothAtaK` | 3 | Adaptive: gate in standard deviations |
| `smoothAtaHmax` | 15 | Adaptive: longest half-window |

With method 0, set at least one window, or nothing is smoothed. Only the chosen
method's keys are used; the others may stay in the file. What each key means
and how both methods work: [`SMOOTHING.md`](SMOOTHING.md).

## Troubleshooting

- **`unknown argument "–-session"`, or "starts with a dash that is not "-"":**
  the command was copied from a document, e-mail or chat app, which turns `--`
  into an en dash `–` or em dash `—`. Retype the dashes (and any curly quotes
  `“ ”`) by hand.
- **In PowerShell,** continue a long command on the next line with a backtick
  `` ` `` (not `\`), and quote paths that contain spaces: `--session "F:\My Data\session1"`.

## What it runs, and what it does not

- **Load:** `--session` finds the calibration and each camera's file with the
  app's own rules (`cli/session-folder.mjs`: `pickCalibrationFile`,
  `cameraDirMatches`, `planCameraDataFile`), then reads them as Load Session
  Folder does: `import-export/slp-session-build.js` (`folderCameraFits`,
  `noteCameraSlpFile`, `addCameraSlpDataToSession`,
  `moveInstancesToUnlinked`), with the app's readers
  (`import-export/slp-read.js`) and calibration parser. A project `.slp` loads
  as File ▸ Load SLP (`buildSessionFromSlpData`); its `metadata.lucid`
  settings (visibility, outline flags, smoothing, planes) and provenance are
  kept. As in the app, the session shows the skeleton most cameras have poses
  on; a camera whose file is on other nodes is not tracked, and its poses are
  kept in the saved file. Not read: a `skeleton.json` in the session folder.
- **Track All:** `pose/track-all-core.js`, as `pose/tracker.js` runs it, with
  the node weights in effect.
- **ID-switch check by body size:** Track All in the app then checks the new
  identities for switches by body size (Tracking Wizard: "Check ID switches
  after tracking (body size)", on by default), on the tracker's 3D. The CLI
  does the same when you give the frame rate with `--fps` (the app reads it
  from the video). Open the output and the flagged contacts are in the ID
  Switches tab. It needs 60 s or more of tracking and a skeleton with the size
  nodes; otherwise, without `--fps`, or with `--no-size-check`, it is skipped,
  and the CLI says why.
- **Propagate IDs → Tracks:** `Session.propagateIdentitiesToTracks`, what the
  Tracks menu item calls: one track per identity, named after it; a pose in no
  group with an identity is left with no track.
- **Triangulate All:** `pose/triangulate-all-core.js`, choosing the pass as the
  toolbar does (`triangulateAllRoute`): after Track All, DLT groups by identity
  (Group by Identity & Triangulate); `--method ba` triangulates every group
  with the Refined method.
- **Temporal Smoothing (`--smooth`):** the toolbar's Smooth on all frames
  (`pose/temporal-smoothing.js` `smoothSessionAsync`) with Settings ▸ Temporal
  Smoothing's method (Adaptive by default). The file keeps the 3D from before
  smoothing beside the smoothed, so in the app Smooth ▸ Remove smoothing gives
  it back. Other tools (SLEAP, Python sleap-io, the H5 exports) read only the
  smoothed 3D.
- **Save:** `import-export/slp-labels-build.js` and sleap-io.js's
  `saveSlpToBytes` (File ▸ Save's in-memory writer); the H5 exports are
  `import-export/points-h5.js` (the app's File ▸ Export code). With no video
  open, each camera's video is written from the input's own record of it, as
  the app saves a project opened without its videos. What the input held
  beyond what the session shows (poses on other videos or skeletons,
  suggestions) is kept.
- **Not run:** the ID-switch check by images and the tail-mark pass (they read
  the videos), and the video exports (above).
- **Memory:** the CLI loads everything at once (the app switches to its lazy,
  windowed mode above 150 MB of `.slp`; Node has no 4 GB tab limit). An
  18,058-frame, 8-camera, 3-mouse session (170 MB of predictions) peaked at
  2.2 GB and took 8 s on an M-series Mac; a 30-minute, 8-camera, 5-mouse
  recording (108,000 frames) peaked at 12.9 GB. For a big recording raise
  Node's heap: `node --max-old-space-size=32000 cli/track.mjs ...`.

`tests/e2e/cli-parity.mjs` runs the app (headless) and the CLI on the same
input, clicking the same steps in the same order, and checks that the files
hold the same identities, per-frame identities, tracks, groups, members and
3D. The 3D is bit-identical when both run in the same JavaScript engine.
Chrome and Node ship different V8 builds whose `Math.atan2`, `cos`, `sin`,
`exp` and `log` can differ in the last bit; on a real 8-camera recording,
99.98% of the 3D values were bit-identical and the rest differed by at most
1e-11 (relative). `tests/e2e/_real-cli-parity.mjs <folder> <animals>` repeats
the check on a recording folder of yours.

## On a Slurm cluster

Run it as a job, not on a login node. It needs CPUs only, no GPU. Set up Node
and the repository as above.

One session per array task. `sessions.txt` lists one session folder per line:

```bash
#!/bin/bash
#SBATCH -c 2
#SBATCH --mem=16G
#SBATCH -t 01:00:00
#SBATCH -o logs/track-%A_%a.log
export PATH=$HOME/node-v22.24.0-linux-x64/bin:$PATH
SESSION=$(sed -n "$((SLURM_ARRAY_TASK_ID + 1))p" sessions.txt)
node $HOME/luc3d/cli/track.mjs --session "$SESSION" --num-animals 2 --fps 30 \
    --node-weights TailTip=0,Tail_0=0,Tail_1=0,Tail_2=0 --save all
```

```bash
mkdir -p logs && sbatch --array=0-$(( $(wc -l < sessions.txt) - 1 )) track.sbatch
```

Track All runs on one core (each frame follows the last), and so does
Triangulate All in Node; two cores per task are enough. Ask for memory with the
recording in mind (above).
