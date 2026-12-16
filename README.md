<p align="center">
  <img src="docs/assets/luc3d-wordmark.png" alt="LUC3D" width="320">
</p>

# luc3d (Label Unification and Correspondence in 3D Annotation GUI)
Label Unification and Correspondence in 3D Annotation GUI in Web Browser
Multi-view pose annotation GUI. No build system — pure vanilla JS served as static files.

<img width="3450" height="1804" alt="luc3d image" src="https://github.com/user-attachments/assets/f013dc6b-c10c-4f1d-a70a-1a18a105dbd0" />

Full documentation, tutorials, and user guides: (https://talmolab.github.io/luc3d-docs)

## Architecture
- `index.html` — Main SPA with all app logic in inline script
- `pose-data.js` — Data model (Skeleton, Camera, Instance, FrameGroup, InstanceGroup, Session)
- `interaction.js` — Mouse/keyboard interaction, hit testing, drag handling
- `overlays.js` — Canvas rendering for pose skeletons and overlays
- `triangulation.js` — DLT triangulation + reprojection math
- `video.js` — WebCodecs video decoding (OnDemandVideoDecoder)
- `viewport3d.js` — Three.js 3D visualization
- `timeline.js` — SLEAP-like timeline widget
- `file-io.js` — File loading, calibration parsing, export (TOML/JSON/SLP)
- `demo-data.js` — Demo skeleton and camera data
- `styles.css` — All styling

## Local Development
The same commands work on macOS, Linux and Windows.
```bash
python3 server.py 8080
# App: http://localhost:8080/
# Tests: http://localhost:8080/tests/test-runner.html
```
`python3 -m http.server 8080 --bind 0.0.0.0` also works, but does not support
`--offline` (below).

### Offline
Four dependencies (three.js, mp4box, dockview-core, yaml) normally load from a
CDN. Fetch them once, while connected, and the app runs with no network:
```bash
python3 scripts/offline_deps.py install
python3 server.py --offline
```

## Command line
`cli/track.mjs` runs Track All, Triangulate All, Temporal Smoothing and Save in
plain Node (no browser, no video), e.g. on a cluster:
```bash
node cli/track.mjs --slp rec/*/*.predictions.slp --calibration rec/calibration.toml --num-animals 3 --fps 30 --out rec/tracked.slp
```
Usage, settings and Slurm notes: [`cli/README.md`](cli/README.md).

## Web Deployment

<a href="https://luc3d.sleap.ai/" target="_blank" rel="noopener noreferrer">Access the live site here</a>

Or copy into the browser:
```
https://luc3d.sleap.ai/
```

The live site is the newest full release, updated whenever a release is
published — pushes to `main` and pre-releases do not change it. `/stable/` is an
alias that redirects here:
```
https://luc3d.sleap.ai/stable/
```


Newest release, pre-releases included.

```
https://luc3d.sleap.ai/latest/
```

Contains most recent pushes to `main` branch

```
https://luc3d.sleap.ai/dev/
```

The menu bar says which one you are on, right of **Settings**: the release
(e.g. `v1.0.5`) on the live site and `/latest/`, `dev · <commit>` on `/dev/`.


## Desktop app (preview)

LUCID also builds as a desktop app for macOS (universal), Windows and Linux with
[Tauri 2](https://v2.tauri.app), the same approach as
[sleap-app](https://github.com/talmolab/sleap-app). It is the same code as the web
app, served from inside the app with every library bundled, so it works offline
and does not need Chrome: Save, Save As and the folder exports write straight to
disk on every OS.

Installers are built by `.github/workflows/desktop.yml` (on pull requests that
touch the desktop files, by hand, and attached to each release). To build one
locally you need Rust, Node and Python 3, plus the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS
(on Linux: `scripts/desktop/linux-deps.sh`):

```bash
python3 scripts/offline_deps.py install          # once
npx --yes @tauri-apps/cli@2 dev                  # runs server.py --offline on :8080 in a window
npx --yes @tauri-apps/cli@2 build                # installers in src-tauri/target/release/bundle/
```

Not in this first version: training and inference with sleap-nn (the native
side is ready for it behind the `sleap-nn` cargo feature), auto-update, and
opening a project by double-clicking it.

## Requirements

Chrome or Edge — the app uses the File System Access and WebCodecs APIs, which
Firefox and Safari do not support. The [desktop app](#desktop-app-preview) needs
no browser.

Nothing to install; all libraries load automatically (~11 MB on first visit,
cached afterwards). Most of them are served from this site, but four still come
from a CDN, so a cold load needs internet — see [Offline](#offline) to remove
that dependency.

## Tests
Browser-based tests in `tests/test-runner.html`. Open in browser to run.

## Python Scripts
- `scripts/offline_deps.py` — Vendor the CDN dependencies into `lib/` for offline
  use (`install` / `check` / `bundle` / `clean`). Standard library only.
- `scripts/json_to_slp.py` — Convert JSON export to SLEAP .slp format
- `scripts/json_to_h5.py` — Convert JSON export to HDF5 format
- `json_to_*.py` require: h5py, numpy
