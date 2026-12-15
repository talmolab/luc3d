"""End-to-end checks.

1. A synthetic 3-camera rig: simulate a board (random motion, plus a still test
   recording), run the study, and require the calibration to come back close to the
   truth. About two minutes on 8+ cores. The simulation writes detections, not videos,
   so it never decodes a video.
2. With a calibrat3 checkout (``--calibrat3``): real pixels in HEVC, as campy records.
   calibrat3's ``sample_session`` (4 cameras, 21 frames of a printed board) is re-encoded
   with x265 (B-frames, fragmented MP4) into campy's layout,
   ``<camera>/calibration_images/0.mp4``, and run through the study with both engines and
   2 splits. Every calibration must succeed with a low reprojection error, and calibrat3
   must read the HEVC videos themselves (linked; the splits by ``--frames``), never an
   H.264 copy. About a minute. Needs ffmpeg with libx265."""
from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
from argparse import Namespace
from pathlib import Path

import numpy as np

import simulate
import study
from camgeom import Calibration, Camera, write_calibration


def _look_at(pos, target):
    import cv2
    z = np.asarray(target, float) - pos
    z /= np.linalg.norm(z)
    x = np.cross([0, 0, 1.0], z)
    x /= np.linalg.norm(x)
    y = np.cross(z, x)
    R = np.stack([x, y, z])
    return cv2.Rodrigues(R)[0].ravel(), -R @ pos


def main(keep: Path | None = None, calibrat3: Path | None = None) -> bool:
    root = keep or Path(tempfile.mkdtemp(prefix="board_study_selftest_"))
    root.mkdir(parents=True, exist_ok=True)
    ok = cpus()
    ok = simulated(root) and ok
    if calibrat3 is None:
        print("HEVC check skipped: give --calibrat3 <checkout> (its sample_session is the footage)")
    else:
        ok = hevc(root, Path(calibrat3).expanduser()) and ok
    print("SELFTEST", "PASSED" if ok else "FAILED", f"(files in {root})")
    (root / "selftest.json").write_text(json.dumps({"ok": bool(ok)}))
    return bool(ok)


def cpus() -> bool:
    """Worker pools take the CPUs this process was given, not the whole machine's (a Slurm
    job of 16 CPUs on a 144-CPU node). Checked where the share can be set (Linux)."""
    import os
    import detect
    if not hasattr(os, "sched_setaffinity"):
        print("CPU share check skipped: this system has no sched_setaffinity (Linux only)")
        return True
    before = os.sched_getaffinity(0)
    if len(before) < 3:
        print(f"CPU share check skipped: only {len(before)} CPUs here")
        return True
    try:
        os.sched_setaffinity(0, sorted(before)[:2])
        got = detect.default_workers()
    finally:
        os.sched_setaffinity(0, before)
    ok = got == 1
    print(f"CPU share: given 2 of {os.cpu_count()} CPUs, detection would start {got} worker(s)"
          + ("" if ok else "  <- FAILED (expected 1)"))
    return ok


def simulated(root: Path) -> bool:
    K = np.array([[900.0, 0, 640], [0, 900, 512], [0, 0, 1]])
    cams = []
    for i, ang in enumerate((0, 120, 240)):
        a = np.radians(ang)
        pos = np.array([600 * np.cos(a), 600 * np.sin(a), 450.0])
        r, t = _look_at(pos, [0, 0, 0])
        cams.append(Camera(f"cam{i}", (1280, 1024), K, np.array([-0.2, 0.05, 0, 0, 0]), r, t))
    write_calibration(Calibration(cams), root / "rig.toml", "self-test rig")
    a = Namespace(rig_calibration=root / "rig.toml", rig="selftest", boards="calibio-300x200-coarse", takes=2,
                  seconds=20, fps=5, trajectory=None, trajectory_take=None, frame_step=1, volume_mm=350,
                  exposure_ms=1.0, noise=2.0, white=180, black=25, corner_jitter=0.1, test_poses=8,
                  test_board="calibio-300x200-coarse", seed=3, workers=None, out=root / "sim")
    simulate.main(a)
    res = study.run(root / "sim" / "study.toml", root / "out", ("anipose",), splits=2, block_s=5.0, prefixes=(10,))
    full = [c for c in res["calibrations"] if c["variant"] == "full" and not c.get("failed")]
    ok = len(full) == 2
    for c in full:
        t, g = c["truth"]["vs_truth_median_mm"], c["heldout"]["geometry"]["long_length_err_pct"]
        print(f"{c['take']}: 3D error vs truth {t:.3f} mm, held-out ruler error {g:.3f} %, "
              f"reprojection {c['self']['median_px']:.3f} px")
        ok &= t < 0.5 and g < 0.5 and c["self"]["median_px"] < 0.5
    print("simulated rig:", "passed" if ok else "FAILED")
    return bool(ok)


def _probe(video: Path) -> dict:
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=codec_name,has_b_frames,nb_read_frames", "-count_frames", "-of", "json", str(video)],
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)["streams"][0]


def hevc(root: Path, calibrat3: Path) -> bool:
    """calibrat3's sample session as campy-style HEVC, through the study with both engines."""
    src = calibrat3 / "sample_session"
    vids = sorted(src.glob("*.mp4"))
    if not vids or not (src / "board.toml").exists():
        print(f"HEVC check FAILED: no sample_session videos and board.toml in {src}")
        return False
    enc = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True).stdout
    if "libx265" not in enc:
        print("HEVC check FAILED: this ffmpeg has no libx265 encoder")
        return False
    take = root / "hevc" / "sample-hevc"
    if take.exists():
        shutil.rmtree(take)
    for v in vids:
        dst = take / v.stem / "calibration_images" / "0.mp4"  # campy names every video 0.mp4
        dst.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(v), "-an", "-c:v", "libx265", "-crf", "10",
                        "-x265-params", "bframes=3:log-level=error", "-pix_fmt", "yuv420p", "-tag:v", "hvc1",
                        "-movflags", "frag_keyframe+empty_moov", str(dst)], check=True)
    shutil.copy(src / "board.toml", take / "board.toml")
    ok = True
    for v in vids:
        want = _probe(v)["nb_read_frames"]
        got = _probe(take / v.stem / "calibration_images" / "0.mp4")
        good = got["codec_name"] == "hevc" and int(got["has_b_frames"]) > 0 and got["nb_read_frames"] == want
        print(f"  {v.stem}: {got['codec_name']}, B-frames {got['has_b_frames']}, {got['nb_read_frames']} of {want} frames")
        ok &= good
    (root / "hevc" / "study.toml").write_text(f'[study]\nname = "self-test: HEVC"\n\n[[take]]\nid = "sample-hevc"\n'
                                              f'rig = "sample"\nsession = "sample"\npath = "{take}"\n')
    res = study.run(root / "hevc" / "study.toml", root / "hevc" / "out", ("anipose", "calibrat3"), splits=2,
                    block_s=0.2, prefixes=(), calibrat3=calibrat3)
    recs = res["calibrations"]
    want_variants = {("anipose", "full"), ("calibrat3", "full"), ("calibrat3", "split1of2"), ("calibrat3", "split2of2")}
    have = {(c["engine"], c["variant"]) for c in recs if not c.get("failed")}
    if not want_variants <= have:
        print("  missing or failed:", sorted(want_variants - have), [c.get("failed") for c in recs if c.get("failed")])
        ok = False
    for c in recs:
        if c.get("failed"):
            continue
        line = f"  {c['engine']}/{c['variant']}: study reprojection {c['self']['median_px']:.3f} px"
        good = c["self"]["median_px"] < 1.0
        if c["engine"] == "calibrat3":
            own = c.get("calibrat3_reprojection_median_px", float("nan"))
            line += f", calibrat3's own {own:.3f} px, input: {c.get('calibrat3_input')}"
            good &= own < 0.2 and c.get("calibrat3_input") == "linked videos"
        print(line + ("" if good else "  <- FAILED"))
        ok &= good
    print("HEVC:", "passed" if ok else "FAILED")
    return bool(ok)
