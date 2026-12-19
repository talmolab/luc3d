"""Build `image_list.slp` for `tests/e2e/slp-image-list.mjs`.

A SLEAP labels file whose video is an image sequence (SLEAP's `ImageVideo`): its
file name is a list of image files, here the three 4x4 grey PNGs in `frames/`.
SLEAP writes one when the frames to label were exported as separate images, and
names such a file `.pkg.slp` only when it embeds the images, which this one does not.
One animal, three nodes, a user pose on each of the three frames.

Python sleap-io writes it with the images in place, so the video's record is the
one a real labelling project has (type ImageVideo, `filenames`, the shape it read):

    uv run --no-project --python 3.12 --with "sleap-io==0.9.5" --with imageio \
        python tests/fixtures/slp-image-list/make_fixture.py
"""
import os
from pathlib import Path

import imageio.v3 as iio
import numpy as np
import sleap_io as sio

HERE = Path(__file__).resolve().parent
os.chdir(HERE)   # the list holds relative names, as the owner's files do

names = []
(HERE / "frames").mkdir(exist_ok=True)
for i in range(3):
    name = f"frames/img_{i:03d}.png"
    iio.imwrite(name, np.full((4, 4), 40 + 80 * i, dtype=np.uint8))
    names.append(name)

skeleton = sio.Skeleton(["head", "body", "tail"], edges=[("head", "body"), ("body", "tail")], name="mouse")
video = sio.Video(filename=names)
frames = []
for i in range(3):
    pts = np.array([[1.0, 1.0 + i * 0.1], [2.0, 2.0], [3.0, 3.0 - i * 0.1]])
    frames.append(sio.LabeledFrame(video=video, frame_idx=i,
                                   instances=[sio.Instance.from_numpy(pts, skeleton=skeleton)]))
labels = sio.Labels(labeled_frames=frames, videos=[video], skeletons=[skeleton])
sio.save_slp(labels, "image_list.slp")

back = sio.load_slp("image_list.slp", open_videos=False)
assert back.videos[0].filename == names, back.videos[0].filename
assert len(back.labeled_frames) == 3
print("wrote", HERE / "image_list.slp")
