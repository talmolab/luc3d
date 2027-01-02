"""Make the campy-label-pack packages tests/e2e/slp-provenance-cage.mjs opens.

campy's own made-up recording (olinesn/campy tests/test_labelpack.py: three
cameras, 40 frames of small grey video, a campy-live log with 3 animals in 3D,
a sample of 3 sets), packed by campy-label-pack itself:

  with-cage.pkg.slp     a cage beside the calibration: the package carries it
                        in its provenance ("campy-cage")
  without-cage.pkg.slp  the same, packed with --cage off
  calibration.toml      the calibration campy-label-pack writes beside them

campy's calibration world is already z-up with the floor at z = 0, where a
view would stand right without any cage. Here the whole world is first turned
by TIP (cameras R_c·TIPᵀ, translations unchanged; the cage's corners TIP·p and
up TIP·up), so the calibration's own up is far from the floor's, as on a rig
whose calibration board lay on a wall.

Run from the repository root, with a checkout of campy's dev branch:

  uv run --with sleap-io --with numpy --with scipy --with h5py --with pytest \
      --with imageio --with imageio-ffmpeg --with pyyaml --with psutil \
      python -I tests/fixtures/campy-labelpack-cage/make_fixture.py <campy checkout>
"""

import json, os, shutil, sys, tempfile
from pathlib import Path

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
# The world turned 150° about x, then 30° about z: the calibration's up points
# well below the horizon.
def _rot(axis, deg):
	a = np.radians(deg)
	c, s = np.cos(a), np.sin(a)
	if axis == "x":
		return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])
	return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])
TIP = _rot("z", 30) @ _rot("x", 150)


def main(campy):
	sys.path[:0] = [campy, os.path.join(campy, "tests")]
	import test_labelpack as T
	from campy import labelpack, pose3d

	tmp = tempfile.mkdtemp(prefix="lucid-labelpack-")
	try:
		tmp_path = Path(tmp)
		# campy's fixture, by hand (it is a pytest fixture)
		cams = [T.scene3d.look_at(n, *where) for n, where in zip(T.CALIBRATION_NAMES,
			[((0, 30, 700), (0, 0, 0), (0, 1, 0)), ((-550, -300, 450),), ((550, -300, 450),)])]
		# The world tipped: p' = TIP·p, so R_c' = R_c·TIPᵀ and t_c' = t_c
		tipped = [pose3d.Camera(c.name, c.K, c.dist, c.R @ TIP.T, c.t, (1280, 1024)) for c in cams]
		rec = str(tmp_path / "2026-10-23_10-00-00")
		T.write_recording(rec)
		cal = str(tmp_path / "calibration.toml")
		T.write_calibration(cal, tipped)
		truth = T.scene3d.scene(T.FRAMES, n=T.ANIMALS)
		rows = T.make_rows(cams, truth)
		rows["points3d"] = rows["points3d"] @ TIP.T
		log = str(tmp_path / "campy-live_test")
		np.save(log + ".npy", rows)
		with open(log + ".json", "w") as f:
			json.dump({"cameras": T.CAMERAS, "nodes": T.NODE_NAMES, "edges": [[0, 1], [1, 2]],
				"calibration": cal, "calibration_names": T.CALIBRATION_NAMES, "animals": T.ANIMALS}, f)
		flags = str(tmp_path / "flags")
		os.makedirs(flags)
		sample = dict(kind="campy-live-flag sample", version=1, logs=[dict(path=log + ".npy")],
			sets=[dict(log=log + ".npy", row=n - 1, frame=n, time_s=(n - 1) / 60 + 60 * (n == 30), why="missed",
				flags=[dict(reason="missed", camera="Camera1", animal=0, value=1, x=1, y=1)]) for n in T.PICKS])
		with open(os.path.join(flags, "sample.json"), "w") as f:
			json.dump(sample, f)

		# The cage, drawn on the tipped calibration: corners and up turned with the world
		corners = (np.asarray(T.CORNERS) @ TIP.T).tolist()
		up = (TIP @ [0, 0, 1]).tolist()
		loaded = pose3d.LoadCalibration(cal)
		clicks = {c.name: [c.Project(np.array(p)).tolist() for p in corners] for c in loaded}
		pose3d.Cage(corners, up, 180.0, clicks=clicks, reproj_px=0.0).Save(pose3d.CagePath(cal), made="grid")

		for name, cage in (("with-cage", "auto"), ("without-cage", "off")):
			out = labelpack.Pack(os.path.join(flags, "sample.json"), [rec], name="round1",
				out=str(tmp_path / name), cage=cage)
			assert bool(out["cage"]) == (cage == "auto"), out
			shutil.copyfile(out["package"], os.path.join(HERE, name + ".pkg.slp"))
			if cage == "auto":
				# The package folder's calibration (campy-label-pack writes it beside the package)
				shutil.copyfile(os.path.join(out["folder"], "calibration.toml"), os.path.join(HERE, "calibration.toml"))
			print(name, os.path.getsize(out["package"]), "bytes")
	finally:
		shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
	main(os.path.abspath(sys.argv[1]))
