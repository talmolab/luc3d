#!/usr/bin/env python3
"""
Recordings for tests/test-frame-alignment.mjs, tests/e2e/views-out-of-step.mjs.

Each recording's camera clocks are made up here, so which trigger every frame
belongs to is known; alignment.json and aligned.csv are what campy's own
campy-align (campy/align.py, olinesn/campy) wrote from them.

    PYTHONPATH=<campy checkout> python3 make_fixture.py

Needs numpy. Written with campy dev cfa0ac62 on 25 December 2026.
"""
import csv
import os
import shutil

import numpy as np

from campy import align

HERE = os.path.dirname(os.path.abspath(__file__))
FPS = 60.0
T_TRUE = 1 / FPS * (1 + 150e-6)    # a trigger controller is a little off
HOST0 = 5_000_000_000_000


def write_csv(path, rows, **kw):
    with open(path, "w", newline="") as f:
        csv.writer(f, **kw).writerows(rows)


def camera(root, name, triggers, dropped=(), ppm=20.0, seed=0, first_interval_s=None):
    """One frame per trigger in `triggers`; campy grabbed the `dropped` ones and did not write them."""
    rng = np.random.default_rng(seed)
    folder = os.path.join(root, name)
    os.makedirs(folder)
    kept = [(n, k) for n, k in enumerate(triggers, start=1) if k not in dropped]
    s = np.array([(k - 1) * T_TRUE for _, k in kept])
    t = s * (1 + ppm * 1e-6)
    np.save(os.path.join(folder, "frametimes.npy"), np.array([[n for n, _ in kept], t - t[0]], dtype=np.float64))
    host = [int(HOST0 + x * 1e9 + 6e6 + rng.exponential(1.5e6)) for x in s]
    np.save(os.path.join(folder, "hosttimes.npy"), np.array(host, dtype=np.int64))
    write_meta(folder, name, "flir", FPS, "Line3")


def own_rate(root, name, fps, seconds):
    """A camera set to the trigger's line that ran at a rate of its own (seen on a real rig: 27 fps of 40)."""
    folder = os.path.join(root, name)
    os.makedirs(folder)
    t = np.arange(int(seconds * fps)) / fps
    np.save(os.path.join(folder, "frametimes.npy"), np.array([np.arange(1, len(t) + 1), t], dtype=np.float64))
    np.save(os.path.join(folder, "hosttimes.npy"), np.array([int(HOST0 + x * 1e9 + 6e6) for x in t], dtype=np.int64))
    write_meta(folder, name, "flir", FPS, "Line3")


def ratcam(root, name, fps, seconds):
    """A RatCam: its own clock, with every trigger pulse timed on its SYNC input."""
    folder = os.path.join(root, name)
    os.makedirs(folder)
    us = lambda s: int(round((123.4 + s) * 1e6))
    pulses = [[1000 + k, us(k * T_TRUE), int(HOST0 + k * T_TRUE * 1e9 + 0.3e6)] for k in range(int(seconds * FPS))]
    write_csv(os.path.join(folder, "ratcam_sync.csv"), [["pulse", "t_us", "host_ns"]] + pulses)
    s = 0.01 + np.arange(int((seconds - 0.1) * fps)) / fps
    frames = [[n, 500 + n, us(x), int(HOST0 + (x + 1 / fps) * 1e9)] for n, x in enumerate(s, start=1)]
    write_csv(os.path.join(folder, "ratcam_frames.csv"), [["frame", "camera_frame", "t_us", "host_ns"]] + frames)
    t = np.array([f[2] for f in frames])
    np.save(os.path.join(folder, "frametimes.npy"), np.array([[f[0] for f in frames], (t - t[0]) / 1e6], dtype=np.float64))
    np.save(os.path.join(folder, "hosttimes.npy"), np.array([f[3] for f in frames], dtype=np.int64))
    write_meta(folder, name, "ratcam", fps, "None")


def write_meta(folder, name, make, fps, trigger):
    write_csv(os.path.join(folder, "metadata.csv"), [["cameraName", name], ["cameraMake", make],
        ["frameRate", fps], ["cameraTrigger", trigger]], quoting=csv.QUOTE_ALL)


def recording(name):
    root = os.path.join(HERE, name)
    shutil.rmtree(root, ignore_errors=True)
    os.makedirs(root)
    return root


def finish(root):
    align.Run(root)
    for folder, _, files in os.walk(root):
        for f in files:                       # only what LUC3D reads
            if f not in ("alignment.json", "aligned.csv", "frametimes.npy"):
                os.remove(os.path.join(folder, f))


def main():
    # The trigger paused for every camera at 120..129; Camera1 also missed 60 and lost 200, 201 to campy.
    ks = [k for k in range(1, 251) if not 120 <= k <= 129]
    root = recording("lost")
    camera(root, "Camera0", ks)
    camera(root, "Camera1", [k for k in ks if k != 60], dropped={200, 201}, ppm=-40, seed=2)
    camera(root, "Camera2", ks, ppm=5, seed=3)
    finish(root)

    # The same pause and nothing lost; Camera1 stopped 5 frames before the others.
    root = recording("in-step")
    camera(root, "Camera0", ks)
    camera(root, "Camera1", ks[:-5], ppm=-40, seed=2)
    finish(root)

    # Camera1's first frame is trigger 13.
    root = recording("late-start")
    camera(root, "Camera0", range(1, 251))
    camera(root, "Camera1", range(13, 251), ppm=-40, seed=2)
    finish(root)

    # Camera1 ran at 40.6 fps, not at the trigger's 60.
    root = recording("own-rate")
    camera(root, "Camera0", range(1, 251))
    own_rate(root, "Camera1", 40.6, 250 / FPS)
    finish(root)

    # Eye is a RatCam at 20 fps.
    root = recording("ratcam")
    camera(root, "Camera0", range(1, 251))
    ratcam(root, "Eye", 20.0, 250 / FPS)
    finish(root)


if __name__ == "__main__":
    main()
