"""Calibration engines. Both write the anipose ``calibration.toml`` LUC3D loads.

- ``anipose``: aniposelib's ``CameraGroup.calibrate_rows`` with its defaults, the call
  sleap-anipose's ``slap-calibrate`` makes (one focal length + k1 per camera,
  principal point at the image centre). Fed this study's cached detections, so
  subsets (splits, first N seconds) cost no re-detection.
- ``calibrat3``: the app the lab's campy rigs use now
  (https://talmolab.github.io/calibrat3/), run through its command line
  ``cli/calibrate.mjs`` (the app's own detection, intrinsics, extrinsics, bundle
  adjustment and export, in Node, with ffmpeg decoding the videos, HEVC included). Needs
  a calibrat3 checkout that has ``cli/``, Node 20+ and ffmpeg; no browser, so it runs on
  a cluster node. A whole take is linked as is; parts of a take are cut into frame-exact
  H.264 copies (the command line samples frames from a video, it takes no frame list).
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import time
from pathlib import Path

import numpy as np

from boards import Board
from camgeom import Calibration, Camera, read_calibration
from detect import Detections


def calibrate_anipose(dets: list[Detections], board: Board, frames: np.ndarray | None = None,
                      seed: int = 0) -> tuple[Calibration, dict]:
    from aniposelib.cameras import CameraGroup
    np.random.seed(seed)  # bundle_adjust_iter subsamples points with np.random
    ab = board.anipose_board()
    names = [d.camera for d in dets]
    cg = CameraGroup.from_names(names)
    rows = []
    for cam, d in zip(cg.cameras, dets):
        cam.set_size(tuple(int(v) for v in d.size))
        dd = d if frames is None else d.subset(frames)
        r = []
        for f in dd.frames[dd.count > 0]:
            ids, xy = dd.at(f)
            r.append({"framenum": (0, int(f)), "corners": xy.reshape(-1, 1, 2).astype(np.float32),
                      "ids": ids.reshape(-1, 1).astype(np.int32)})
        rows.append(ab.fill_points_rows(r))
    t0 = time.time()
    with contextlib.redirect_stdout(io.StringIO()):
        err = cg.calibrate_rows(rows, ab, init_intrinsics=True, init_extrinsics=True, verbose=False)
    secs = time.time() - t0
    cams = []
    for c in cg.cameras:
        dist = np.zeros(5)
        dv = np.asarray(c.get_distortions(), np.float64).ravel()
        dist[:min(5, len(dv))] = dv[:5]
        cams.append(Camera(c.get_name(), tuple(int(v) for v in c.get_size()), np.asarray(c.get_camera_matrix(), np.float64),
                           dist, np.asarray(c.get_rotation(), np.float64).ravel(),
                           np.asarray(c.get_translation(), np.float64).ravel()))
    return Calibration(cams, {"engine": "aniposelib", "adj_error": float(err)}), {"seconds": secs, "error": float(err)}


# ---- calibrat3 -------------------------------------------------------------------------


def _calibrat3_cli(repo: Path) -> Path:
    cli = Path(repo).expanduser() / "cli" / "calibrate.mjs"
    if not cli.exists():
        raise RuntimeError(f"{cli} not found: --calibrat3 must be a calibrat3 checkout that has the "
                           "command line (cli/calibrate.mjs)")
    return cli


def stop_servers():
    """Nothing to stop: the calibrat3 engine runs its command line, not a server. Kept for callers."""


def link_session(videos: dict[str, str], board: Board, out: Path) -> Path | None:
    """The whole take as a calibrat3 session without copying the videos: board.toml plus a
    link per camera named after the camera (campy names every video 0.mp4, so the link's
    name is what tells calibrat3 the camera). None if a video has an extension calibrat3
    does not open, or if the folder already holds a real file in a link's place (an earlier
    run's H.264 copy, never deleted here); the caller then cuts a copy instead."""
    if not all(Path(v).suffix.lower() in _CALIBRAT3_VIDEO_EXT for v in videos.values()):
        return None
    dsts = {cam: out / f"{cam}{Path(v).suffix.lower()}" for cam, v in videos.items()}
    if any(d.exists() and not d.is_symlink() for d in dsts.values()):
        return None
    out.mkdir(parents=True, exist_ok=True)
    (out / "board.toml").write_text(board.to_toml())
    for cam, v in videos.items():
        dst = dsts[cam]
        if dst.is_symlink():
            if dst.resolve() == Path(v).resolve():
                continue
            dst.unlink()  # a stale link, never a file
        dst.symlink_to(Path(v).resolve())
    return out


_CALIBRAT3_VIDEO_EXT = {".mp4", ".mov", ".m4v", ".webm"}  # calibrat3's loading/folder-loader.js VIDEO_EXT


def cut_session(videos: dict[str, str], frames: np.ndarray, board: Board, out: Path) -> Path:
    """Frame-exact copy of the chosen frames of every camera (same frames in all
    cameras, so sync is kept), in calibrat3's flat layout plus board.toml."""
    out.mkdir(parents=True, exist_ok=True)
    (out / "board.toml").write_text(board.to_toml())
    frames = np.unique(frames)
    expr = "+".join(f"between(n\\,{a}\\,{b})" for a, b in _runs(frames))
    script = out / "select.txt"
    script.write_text(f"select='{expr}',setpts=N/FRAME_RATE/TB")
    for cam, v in videos.items():
        dst = out / f"{cam}.mp4"
        if dst.exists():
            continue
        # passthrough: keep exactly the selected frames (otherwise ffmpeg pads to 25 fps with duplicates)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", v, "-filter_script:v", str(script), "-an", "-fps_mode", "passthrough",
                        "-c:v", "libx264", "-crf", "6", "-preset", "fast", "-pix_fmt", "yuv420p",
                        "-g", "10", str(dst)], check=True)
    return out


def _runs(frames: np.ndarray):
    if not len(frames):
        return []
    br = np.where(np.diff(frames) != 1)[0]
    starts = np.r_[frames[0], frames[br + 1]]
    ends = np.r_[frames[br], frames[-1]]
    return list(zip(starts.tolist(), ends.tolist()))


def calibrat3_takes_frames(repo: Path) -> bool:
    """Whether this calibrat3 checkout's command line has --frames (a frame list)."""
    if repo not in _frames_support:
        try:
            p = subprocess.run([os.environ.get("CALIBRAT3_NODE", "node"), str(_calibrat3_cli(repo)), "--help"],
                               capture_output=True, text=True, timeout=60)
            _frames_support[repo] = "--frames" in p.stdout
        except (OSError, subprocess.SubprocessError):
            _frames_support[repo] = False
    return _frames_support[repo]


_frames_support: dict = {}


def calibrate_calibrat3(session_dir: Path, out_toml: Path, repo: Path, target: int = 600,
                        log: Path | None = None, frames: np.ndarray | None = None) -> tuple[Calibration, dict]:
    """Calibrate a session folder with calibrat3's command line (cli/calibrate.mjs): the
    app's own detection, intrinsics, extrinsics and bundle adjustment in Node, with the
    app's defaults, the videos decoded by ffmpeg (HEVC included). Needs Node 20+ and
    ffmpeg on PATH (CALIBRAT3_NODE names another node binary).

    frames: detect on these frames of the session's videos only (--frames, written to
    <out>.frames.txt), evenly thinned to at most `target` as --target would thin a cut
    copy of them; None = --target over the whole video."""
    cli = _calibrat3_cli(repo)
    node = os.environ.get("CALIBRAT3_NODE", "node")
    report_path = Path(out_toml).with_suffix(".report.json")
    cmd = [node, str(cli), str(session_dir), "--out", str(out_toml), "--report", str(report_path)]
    if frames is None:
        cmd += ["--target", str(int(target))]
    else:
        frames = np.unique(np.asarray(frames, dtype=np.int64))
        stride = max(1, len(frames) // max(1, int(target)))  # stridedFrames over a cut of these frames
        frames_path = Path(out_toml).with_suffix(".frames.txt")
        frames_path.write_text("\n".join(str(int(f)) for f in frames[::stride]) + "\n")
        cmd += ["--frames", f"@{frames_path}"]
    t0 = time.time()
    p = subprocess.run(cmd, capture_output=True, text=True)
    secs = time.time() - t0
    if log:
        log.write_text(" ".join(cmd) + "\n\n" + p.stdout + p.stderr)
    report = {}
    if report_path.exists():
        with contextlib.suppress(ValueError):
            report = json.loads(report_path.read_text())
    if p.returncode != 0 or not Path(out_toml).exists():
        why = report.get("error") or (p.stderr or p.stdout)[-2000:]
        raise RuntimeError(f"calibrat3 failed on {session_dir} (exit {p.returncode}): {why}")
    cal = read_calibration(out_toml)
    cal.meta["engine"] = "calibrat3"
    ex = {"seconds": secs}
    final = ((report.get("final") or {}).get("reprojection") or {}).get("overall") or {}
    for k in ("median", "mean", "p95", "max"):
        if isinstance(final.get(k), (int, float)):
            ex[f"calibrat3_reprojection_{k}_px"] = float(final[k])
    det = report.get("detection") or {}
    if det:
        ex["calibrat3_detection"] = {k: v for k, v in det.items() if isinstance(v, (int, float, str))}
    return cal, ex
