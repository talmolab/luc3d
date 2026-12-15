# Temporal Smoothing settings (`smoothingParams`)

What each key of `smoothingParams` in a `--settings` file means, its options
and units, and how the two smoothing methods work. Applies to
`node cli/track.mjs ... --smooth --settings <file.json>` and to the app's
Settings ▸ Temporal Smoothing (the same settings, the same code).

Sources: the LUC3D docs page
[How it works ▸ Temporal Smoothing](https://talmolab.github.io/luc3d-docs/how-it-works/temporal-smoothing/)
(which describes the Median + Gaussian method only; it predates the Adaptive
method), and the code this file was checked against:
`ui/settings.js` (`SMOOTHING_PARAMS`: defaults, ranges),
`pose/temporal-smoothing.js` (`resolveSmoothingParams`, `normalizeWindow`,
`buildSegments`, `smoothSignalInto`) and `pose/adaptive-temporal-averaging.js`
(`ataSmoothSeriesInto`, `dltPointCovarianceInto`, `secondDifferenceSigma`).
An example file: `cli/smoothing-settings.example.json`.

## Quick reference

| Key | Used by | Default | Allowed | Unit | Meaning |
|---|---|---|---|---|---|
| `smoothingMethod` | both | `1` | `0` or `1` | — | `0` = Median + Gaussian, `1` = Adaptive |
| `smoothMedianWindow` | method 0 | `0` (off) | 0–101 | frames, full window width | stage 1: running median |
| `smoothGaussianWindow` | method 0 | `0` (off) | 0–101 | frames, full window width | stage 2: Gaussian weighted average |
| `smoothMaxGap` | method 0 | `5` | 0–1000 | frames | longest absence that does not split the trace |
| `smoothMinSegment` | method 0 | `5` | 1–1000 | frames | shorter segments are left unsmoothed |
| `smoothAtaK` | method 1 | `3` | 0.5–10 | standard deviations (unitless) | the gate: how different a neighbouring frame's point may be and still join the window |
| `smoothAtaHmax` | method 1 | `15` | 0–100 | frames, half-width (each side) | longest window: at most `2 × hmax + 1` frames; `0` = off |

Only the chosen method's keys are used; the others can stay in the file.

## Where the settings come from, and how a file is read

```json
{
  "smoothingParams": {
    "smoothingMethod": 0,
    "smoothMedianWindow": 5,
    "smoothGaussianWindow": 9,
    "smoothMaxGap": 5,
    "smoothMinSegment": 5,
    "smoothAtaK": 3,
    "smoothAtaHmax": 15
  }
}
```

- **A key left out is its default.** An empty `smoothingParams` gives Adaptive with
  gate 3 and half-window 15.
- **A number out of range is clamped** to its range (e.g. `smoothAtaK: 50` → `10`,
  `smoothMedianWindow: 500` → `101`). A value that is not a number is ignored
  (default). The step sizes in the app's sliders are not enforced.
- **Unknown keys are ignored**, with no warning: check the spelling. The log line
  says what ran, e.g. `Temporal Smoothing: ... (median 5 + Gaussian 9)` or
  `... adaptive, gate 3 SD, up to 31 frames`.
- **The file can be your whole app settings** (`copy(localStorage['lucid.settings.v1'])`
  in the browser console); only `smoothingParams` matters here.
- **`--smooth` is what turns smoothing on.** Without it these settings do nothing.
  With it and settings that turn smoothing off (method 0 with both windows off,
  or method 1 with `smoothAtaHmax: 0`), the log says `Temporal Smoothing: skipped`.

## What smoothing does, in both methods

- It runs **after** Triangulate All, on the **3D only**. 2D labels and predictions
  are never changed; the reprojections are recomputed from the smoothed 3D.
- Each **animal (identity)** is smoothed on its own, one **node** at a time; nodes
  never enter each other's windows. Groups with no identity are smoothed as one
  trajectory only when no frame has more than one of them (otherwise two animals
  would be mixed).
- **Missing 3D is never filled in.** A node with no 3D on a frame has none after.
  (anipose/usv-playpen interpolate across every gap; LUC3D does not.)
- **Each run starts from the 3D from before smoothing**, so runs replace each other
  and never add up. The saved `.slp` keeps that unsmoothed 3D
  (`/session_data/unsmoothed_points_3d`) and the settings of the run, so the app's
  Smooth ▸ Remove smoothing gives it back. The H5 exports hold the smoothed 3D.
- Run it on proofread identities: smoothing across an ID swap blends two animals
  into one (the Adaptive gate limits this; the windows do not).
- **Units.** Windows are counted in **frames** of the recording (frame indices),
  not seconds: at 150 fps one frame is 6.7 ms. 3D positions keep the
  calibration's units; no setting depends on them.

## Method 0: Median + Gaussian (`smoothingMethod: 0`)

Two fixed-width filters in a fixed order, the same width for every node and
frame. Run separately on each node's x, y and z.

### Stage 1: median (`smoothMedianWindow`)

Each frame's value becomes the median of the values in a window of
`smoothMedianWindow` frames centred on it. This removes one-frame spikes
without averaging them into their neighbours: a value off by a lot in one
frame is simply not chosen. A window wider than about twice a real feature's
length erases that feature too (the docs' sketch: 3 frames removes a spike and
keeps a fast move; 11 frames flattens the fast move). The docs: "A short window
is usually all you need."

### Stage 2: Gaussian (`smoothGaussianWindow`)

Each frame's value becomes a weighted average over a window of
`smoothGaussianWindow` frames centred on it, the weights a bell curve:

    weight(d) = exp(-d² / (2σ²)),   σ = (window − 1) / 6,   d = −r … r frames

so the window spans ±3σ and the frame itself counts most. This removes
broadband jitter. It runs on the median's output, so a spike is removed before
it could be spread into a bump. The docs: a window of 3 "barely changes
anything" (each frame keeps about 98% of its own value), and 5 is the smallest
that smooths; the docs' sketch at 15 frames damps a fast move to under half its
height.

| Gaussian window (frames) | σ (frames) | σ at 150 fps |
|---|---|---|
| 5 | 0.67 | 4.4 ms |
| 7 | 1 | 6.7 ms |
| 9 | 1.33 | 8.9 ms |
| 13 | 2 | 13 ms |
| 31 | 5 | 33 ms |

### What a window value means exactly

- It is the **full width** in frames: 9 means the frame plus 4 on each side.
- **Even values go up to the next odd** (4 → 5), so the window is centred on the
  frame it writes (an even window would shift the trace half a frame in time).
- **0, 1 and 2 are off** (2 is not rounded up to 3). The smallest window that runs
  is 3.
- Either stage can be off; with both off, method 0 does nothing.

### Gaps: `smoothMaxGap` and `smoothMinSegment`

A frame counts as **present** for an animal when its group has at least one
triangulated node; this is decided once per frame for the whole skeleton, so
all nodes are cut in the same places and the skeleton does not deform.

- **`smoothMaxGap`** (frames, default 5): a run of absent frames **up to** this long
  is a hole inside a segment, and the windows skip over it (the median takes the
  values present; the Gaussian renormalises its weights over them). A **longer**
  absence splits the trace into separate segments, and no window ever reaches
  across the split. `0` splits at every absent frame. A node missing on a
  present frame (the animal is there, that node is not) is always a hole, never a
  split.
- **`smoothMinSegment`** (frames, default 5): a segment shorter than this is left
  exactly as it is (too few samples to filter). The minimum is 1.
- **Near a segment's ends the window shrinks evenly**: its half-width becomes the
  distance to the nearer end, so the first and last frame of each segment are
  never changed and smoothing is weakest there. (A one-sided window would pull
  the value towards the side with data.)
- Inside a window, the median needs at least 3 values present and the Gaussian
  at least 2; otherwise that frame is left as it is.

The docs warn: the reprojection error threshold (Tracking Wizard) removes
3D points, and gaps are where a filter is least accurate, so set that
threshold first, then smooth what is left.

## Method 1: Adaptive (`smoothingMethod: 1`, the default)

3D adaptive temporal averaging (ATA): a covariance-aware 3D version of
Bartovčak & Vrankić's pixel-wise adaptive temporal averaging for video
denoising (Engineering Review 32(2), 64–69, 2012). Instead of one fixed width,
**every node on every frame gets its own window**, as long as its neighbours
agree with it. Run on each node's 3D point (x, y, z together), not on x, y and
z separately.

### How it works, for one node at frame t

1. **Each 3D point has an uncertainty** (a 3×3 covariance S), worked out from
   the camera views that triangulated it (Gauss–Newton, as in `dlt_cov`):

       S = s² (Σ_v J_vᵀ J_v)⁻¹,   s² = (k₀ σ₀² + RSS) / (k₀ + 2m − 3)

   J_v is how the point's image in camera v moves when the point moves (lens
   distortion included), RSS the sum of its squared reprojection errors in
   pixels, m its number of views, and the 2D noise is shrunk towards
   σ₀ = 2 px with k₀ = 4 pseudo-degrees of freedom. So a point seen by 2
   cameras, or by cameras that disagree, is uncertain; one seen by 5 that agree
   is certain; and the depth direction of a narrow pair of cameras is the long
   axis. Only views the solve may use count (Camera Views, the reprojection error
   threshold's rule). A point with fewer than 2 such views gets the same round
   uncertainty for every frame of that node: its noise level estimated from the
   node's own 3D (the median absolute second difference, as a σ).

2. **The window grows** one frame at a time, forward then backward, while the
   added frame u passes the **gate**:

       (x_u − x_t)ᵀ (S_t + S_u)⁻¹ (x_u − x_t)  <  k²       (k = smoothAtaK)

   i.e. the two points are less than k standard deviations apart, judged by both
   points' uncertainty (a Mahalanobis distance). Each side stops at its first
   frame that fails the gate, at the first frame where this node has no 3D, or
   after `smoothAtaHmax` frames. Every frame is compared with frame t, never with
   its neighbour, so the window cannot creep along a steady motion.

3. **The window is made symmetric**: both sides are cut to the shorter one, giving
   [t − h, t + h], h ≤ hmax. Over steady motion a lopsided window would shift the
   point towards its longer side.

4. **The output is the precision-weighted mean** over the window,

       x̂_t = (Σ_u S_u⁻¹)⁻¹ Σ_u S_u⁻¹ x_u

   so certain points count more, direction by direction. With h = 0 (a
   neighbour already fails the gate) the point keeps its value exactly.

Result: long windows on a still node, a frame or two in fast motion (the
next point is already more than k SD away), and no window across a jump such
as an ID swap or across a gap. There is no motion model, so it does not lag
behind fast movement. A point far from its neighbours keeps its own error (its
window stays short) but does not spread it to them. The app's note: on 60 fps
recordings of mice in an 8-camera box it never made a held-out or hand-label
score worse and halved frame-to-frame jitter.

### `smoothAtaK`: the gate, in standard deviations

How far apart (in standard deviations of the difference, under both points'
covariance) frame u's point may be from frame t's and still join the window.
It is unitless. Larger = more frames join = smoother, but small real movements
and small jumps get averaged too. The app's note: at 1 mm of noise, `3` stops
at swaps over about 4 mm.

For two points that differ only by noise, the squared gate distance follows a
χ² distribution with 3 degrees of freedom, so pure noise fails the gate by
chance this often:

| k | pure noise fails the gate |
|---|---|
| 2 | 26 % |
| 3 (default) | 2.9 % |
| 4 | 0.11 % |

Allowed 0.5–10 (a value ≤ 0 or not a number means 3).

### `smoothAtaHmax`: the longest half-window, in frames

The most frames a window reaches **on each side**; the window is at most
`2 × hmax + 1` frames, and only a still node gets that long. `0` turns the
method off (every point keeps its value, and the log says skipped). Allowed
0–100. `max gap` and `minimum segment` do not apply: each node's own gaps end
its own windows.

The default 15 was set for 60 fps video (31 frames, about half a second). The
reach in time depends on your frame rate:

| hmax | longest window | at 60 fps | at 150 fps |
|---|---|---|---|
| 15 (default) | 31 frames | 0.52 s | 0.21 s |
| 38 | 77 frames | 1.28 s | 0.51 s |
| 100 (max) | 201 frames | 3.35 s | 1.34 s |

(To cover the same time as the default at 60 fps, use about 38 at 150 fps. That
is a matching of time spans, not a measured best value for your data.)

## Which numbers mean what, in short

- `smoothingMethod`: **0** = Median + Gaussian (fixed windows), **1** = Adaptive.
  Any other value is clamped into 0–1, and anything but exactly 1 means 0.
- Window keys (`smoothMedianWindow`, `smoothGaussianWindow`): **full** width in
  frames, odd, ≥ 3 to run.
- `smoothAtaHmax`: **half** width in frames (each side).
- `smoothMaxGap`, `smoothMinSegment`: frames.
- `smoothAtaK`: standard deviations (unitless).

## Compared with usv-playpen

usv-playpen's triangulation (aniposelib `triangulate_optim`) smooths inside the
triangulation: one least-squares fit of the whole recording, reprojection error
plus a velocity penalty (`smooth_scale` 4, `n_deriv_smooth` 1), with every gap
interpolated first. Neither LUC3D method reproduces it. The closest in spirit is
method 0 with a Gaussian window (a fixed-strength smoother); method 1 smooths
adaptively and leaves gaps and fast movements alone.
