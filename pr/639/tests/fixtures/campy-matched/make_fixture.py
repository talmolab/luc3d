#!/usr/bin/env python3
"""
A small recording with campy-match's copies in it, for tests/e2e/recorded-videos-win.mjs
and tests/test-video-file-pick.mjs.

Three cameras got 40 triggers, and Camera1 missed trigger 11. alignment.json,
aligned.csv and matched/ are what campy's own campy-align and campy-match
(campy/align.py and campy/match.py, olinesn/campy) wrote. No session.json, as
in a recording made before campy 2.2.0. Every picture says its trigger, in
binary, as eight squares from the left (1 first): white is 1.

    PYTHONPATH=<campy checkout> python3 make_fixture.py [<folder to write recording/ in>]

Needs numpy and ffmpeg. Written with campy dev 3c5500cf on 29 December 2026.
"""
import csv
import os
import shutil
import subprocess
import sys

import numpy as np

from campy import align, match, segments

OUT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(__file__))
FPS, W, H, SIDE = 20, 160, 96, 20
TRIGGERS = {"Camera0": range(1, 41), "Camera1": [k for k in range(1, 41) if k != 11], "Camera2": range(1, 41)}


def picture(trigger, level):
    p = np.full((H, W), level, np.uint8)
    for b in range(8):
        p[4:4 + SIDE, b * SIDE:(b + 1) * SIDE] = 235 if trigger >> b & 1 else 20
    return p


def camera(root, name, triggers, level):
    """A camera's folder as campy leaves it."""
    folder = os.path.join(root, name)
    os.makedirs(folder)
    t = np.array([(k - 1) / FPS for k in triggers])
    np.save(os.path.join(folder, "frametimes.npy"), np.array([np.arange(1, len(t) + 1), t - t[0]]))
    np.save(os.path.join(folder, "hosttimes.npy"), (1e18 + t * 1e9 + 6e6).astype(np.int64))
    subprocess.run([segments.FfmpegExe(), "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{W}x{H}",
                    "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-qp", "18", "-bf", "0", "-g", "10", "-pix_fmt", "yuv420p",
                    os.path.join(folder, "0.mp4")], input=b"".join(picture(k, level).tobytes() for k in triggers), check=True)
    meta = dict(cameraName=name, cameraMake="flir", frameRate=FPS, cameraTrigger="Line0", videoFilename="0.mp4",
                keyframeInterval=0.5, framesWritten=len(t))
    with open(os.path.join(folder, "metadata.csv"), "w", newline="") as f:
        csv.writer(f, quoting=csv.QUOTE_ALL).writerows(meta.items())


root = os.path.join(OUT, "recording")
shutil.rmtree(root, ignore_errors=True)
for i, (name, triggers) in enumerate(TRIGGERS.items()):
    camera(root, name, triggers, 70 + 30 * i)
align.Run(root, log=print)
print(match.Run(root, log=print)[0])
