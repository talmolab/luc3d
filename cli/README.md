# LUCID on the command line

`cli/track.mjs` runs **Track All**, then **Triangulate All**, then **Temporal
Smoothing**, then **saves**, in plain Node: no browser, no Playwright, no video.
The `.slp` it writes opens in LUCID as if you had run those steps in the app and
saved, so the smoothed 3D is what you see first. It runs the app's own code (the
same loaders, tracker, triangulation, smoothing and writer), not a copy; see
"What it runs" below.

Needs Node 22.15 or newer. No `npm install`: everything it uses is in the repo.

## Usage

Per-camera predictions (one `.slp` per camera) and a calibration, as **Load
Session Folder** opens `<recording>/<camera>/<file>.slp`:

```bash
node cli/track.mjs --slp rec/*/*.predictions.slp --calibration rec/calibration.toml --num-animals 3 --fps 30 --out rec/tracked.slp
```

Each file's camera is found from its folder name, then its file name, the way
the app matches camera folders (`back`, `camback`, ...). Name it yourself with
`CAMERA=path`. As in the app, the session shows the skeleton most cameras have
poses on; a camera whose file is on other nodes is not tracked, and its poses
are kept in the saved file:

```bash
node cli/track.mjs --slp back=a.slp mid=b.slp top=c.slp --calibration calibration.toml --num-animals 2 --out tracked.slp
```

A LUCID or SLEAP project `.slp` (a 3D session with its calibration inside), as
**File ▸ Load SLP** opens it:

```bash
node cli/track.mjs --slp project.slp --num-animals 3 --out tracked.slp
```

| Option | |
|---|---|
| `--slp <files...>` | input (above) |
| `--calibration <file>` | calibration `.toml` (or LUCID `.json`), for per-camera files |
| `--num-animals <N\|auto>` | the Track All dialog's answer; saved with the project. Defaults to the count the project already saved |
| `--out <file.slp>` | output (overwritten; written to a temporary name first) |
| `--frames <a-b>` | Track Frame Range a..b, inclusive; frames outside keep what the input had. Triangulate All still covers the project. **Frames are 0-based**, like `.slp` `frame_idx` and the sleap / sleap-nn CLIs (the app's frame readout counts from 1) |
| `--fps <rate>` | the recording's frame rate. With it, Track All's ID-switch check by body size runs (below) |
| `--no-size-check` | don't run that check |
| `--no-triangulate` | stop after Track All (no smoothing either) |
| `--no-smooth` | don't run Temporal Smoothing after Triangulate All |
| `--ids-to-tracks` | last, before the save: Tracks ▸ Propagate IDs → Tracks. Every pose's track becomes its animal's identity (one track per identity, named after it); a pose in no group with an identity is left with no track. Off by default: poses keep the tracks they came with |
| `--settings <file.json>` | tracking, triangulation and smoothing settings (below); without it, the app's defaults |
| `--quiet`, `--verbose` | only errors / also the app's own console output |

### Settings

The app keeps its settings (Settings ▸ Tracking Wizard: thresholds, node
weights, camera views; Settings ▸ Triangulation: the method and the
reprojection error threshold) in the browser. To use yours, open the app, open
the browser console and run

```js
copy(localStorage['lucid.settings.v1'])
```

then paste into `settings.json`. A smaller file works too: anything left out is
the default, and values are clamped as in the app:

```json
{ "triangulationMethod": "ba", "trackingThresholds": { "corr3dWeight": 6, "matchGate": 1 }, "cameraWeights": { "side": 0 } }
```

`triangulationMethod` `"dlt"` (default) makes Triangulate All group by identity
and solve with DLT, as the toolbar does after Track All; `"ba"` triangulates
every group with the Refined method.

## What it runs, and what it does not

- **Load:** `import-export/slp-session-build.js` (`buildSessionFromSlpData` for a
  project; `folderCameraFits`, `noteCameraSlpFile`, `addCameraSlpDataToSession`
  and `moveInstancesToUnlinked` for per-camera files), with the app's readers
  (`import-export/slp-read.js`) and calibration parser. The `metadata.lucid`
  readers (visibility, outline flags, smoothing, planes) run, and the file's
  provenance is kept.
- **Track All:** `pose/track-all-core.js`, as `pose/tracker.js` runs it.
- **Triangulate All:** `pose/triangulate-all-core.js`, choosing the pass as the
  toolbar does (`triangulateAllRoute`).
- **Temporal Smoothing:** the toolbar's Smooth on all frames
  (`pose/temporal-smoothing.js` `smoothSessionAsync`), with the method and windows
  of Settings ▸ Temporal Smoothing (Adaptive by default). The file keeps the 3D
  from before smoothing beside the smoothed, as the app saves it, so in the app
  Smooth ▸ Remove smoothing gives it back. `--no-smooth` skips it, and so does a
  longest half-window of 0 in `--settings`. Other tools (SLEAP, Python
  sleap-io) read only the smoothed 3D (`points_3d`); for the 3D straight from
  Triangulate All, run with `--no-smooth`.
- **Save:** `import-export/slp-labels-build.js` and sleap-io.js's
  `saveSlpToBytes`, File ▸ Save's in-memory writer. With no video open, each
  camera's video is written from the file's own record of it, as the app saves
  a project opened without its videos (the app writes the videos it opened).
  What the input held beyond what the sessions show (poses on other videos or
  skeletons, suggestions) is kept, as File ▸ Load SLP keeps it.
- **ID-switch check by body size:** Track All in the app then checks the new
  identities for switches by body size (Tracking Wizard: "Check ID switches after
  tracking (body size)", on by default), on the tracker's 3D, before Triangulate
  All. The CLI does the same when you give the recording's frame rate with
  `--fps` (the app reads it from the video). Its result is the app's: open the
  output and the flagged contacts are in the ID Switches tab. It needs 60 s or
  more of tracking and a skeleton with the size nodes; otherwise, without `--fps`,
  or with `--no-size-check` or the setting off, it is skipped, and the CLI says why.
- **Review list:** Track All (not `--frames`) leaves the app's review list of places to
  look at in the ID Switches tab: where two animals' 3D paths nearly cross, plus a
  check of who is who where every animal is first in view and at the end. It is
  saved with the ID Switches checklist, at `--fps` (or 30). The app makes it after
  its tail-mark pass, which the CLI skips, so with tail marks the two lists can differ.
- **Not run:** the ID-switch check by images. It needs the videos.
- **Views out of step:** with per-camera files in a campy recording folder, the CLI
  reads campy's `alignment.json` there and warns when a camera lost frames, started
  late or ran at its own rate, as the app does on a load. It tracks them all the same.
- **Memory:** the CLI loads everything at once (the app switches to its lazy,
  windowed mode above 150 MB of `.slp`; Node has no 4 GB tab limit). An
  18,058-frame, 8-camera, 3-mouse session (170 MB of predictions) peaked at
  2.2 GB and took 8 s on an M-series Mac. For a much
  bigger recording raise Node's heap: `node --max-old-space-size=32000 cli/track.mjs ...`.

`tests/e2e/cli-parity.mjs` runs the app (headless) and the CLI on the same
input and checks that the files hold the same identities, per-frame identities,
groups, members and 3D. The 3D is bit-identical when both run in the same
JavaScript engine. Chrome and Node ship different V8 builds whose `Math.atan2`,
`cos`, `sin`, `exp` and `log` can differ in the last bit. On a real 8-camera
recording, 99.98% of the 3D values were bit-identical and the rest differed by
at most 1e-11 (relative). Identities and groups were the same.
`tests/e2e/_real-cli-parity.mjs <folder> <animals>` repeats the check on a
recording folder.

## On a Slurm cluster

Run it as a job, not on a login node. It needs CPUs only, no GPU. Install Node
22.15 or newer where the jobs can see it (download `node-v22.*-linux-x64.tar.xz`
from nodejs.org and unpack it), and clone this repository.

One recording per array task. `recordings.txt` lists one recording folder per
line, each holding `calibration.toml` and `<camera>/*.predictions.slp`:

```bash
#!/bin/bash
#SBATCH -c 2
#SBATCH --mem=16G
#SBATCH -t 01:00:00
#SBATCH -o logs/track-%A_%a.log
export PATH=$HOME/node-v22.23.2-linux-x64/bin:$PATH
REC=$(sed -n "$((SLURM_ARRAY_TASK_ID + 1))p" recordings.txt)
node $HOME/luc3d/cli/track.mjs --slp "$REC"/*/*.predictions.slp --calibration "$REC/calibration.toml" \
    --num-animals 3 --fps 30 --out "$REC/tracked.slp"
```

```bash
sbatch --array=0-$(( $(wc -l < recordings.txt) - 1 )) track.sbatch
```

Track All runs on one core (it is sequential: each frame follows the last), and
so does Triangulate All in Node. Two cores per task are enough. Ask for memory
with the recording in mind (above): a 30-minute, 8-camera, 5-mouse recording
(108,000 frames) peaked at 12.9 GB.
