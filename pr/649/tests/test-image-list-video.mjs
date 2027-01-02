// import-export/image-list-video.js: a .slp video that is a list of image files.
// The load and save through the app: tests/e2e/slp-image-list.mjs.
import assert from 'node:assert/strict';
import { imageListOf, imageListNote, imageListSioVideo } from '../import-export/image-list-video.js';

let n = 0;
function test(name, fn) { fn(); n++; console.log('  ✓ ' + name); }

const files = ['out/png/a.png', 'out/png/b.png', 'out/png/c.png'];
const record = {
    filename: files[0], imageFiles: files, shape: [3, 8, 6, 1],
    _typedVideo: { backendMetadata: { type: 'ImageVideo', height_: 8, width_: 6, channels_: 1, grayscale: true,
        fps: null, filenames: files, lucidFileFrames: 3 } },
};

test('imageListOf: the list, or null for a video, an empty list or nothing', () => {
    assert.deepEqual(imageListOf(record), files);
    assert.equal(imageListOf({ filename: 'cam1.mp4', imageFiles: null }), null);
    assert.equal(imageListOf({ imageFiles: [] }), null);
    assert.equal(imageListOf(null), null);
    assert.equal(imageListOf(undefined), null);
});

test('imageListNote: names each camera, its count and first image, and what to do', () => {
    const fv = new Map([['top', record], ['side', { filename: 'side.mp4' }]]);
    const note = imageListNote(fv, ['top', 'side']);
    assert.equal(note, "top's video is 3 images in separate files (out/png/a.png, …), which LUC3D cannot show:"
        + ' save the labels with the images embedded (a .pkg.slp) to see them');
    assert.equal(imageListNote(fv, ['side']), '');
    assert.equal(imageListNote(null, ['top']), '');
    const one = new Map([['c', { imageFiles: ['x.png'] }]]);
    assert.match(imageListNote(one, ['c']), /^c's video is 1 image in separate files \(x\.png\), which/);
    const many = new Map([['c', { imageFiles: Array.from({ length: 1200 }, (_, i) => i + '.png') }]]);
    assert.match(imageListNote(many, ['c']), /is 1,200 images/);
});

test('imageListSioVideo: the list as file name, the record Python writes for an ImageVideo', () => {
    class Video { constructor(o) { Object.assign(this, o); } }
    const v = imageListSioVideo({ Video }, record, [3, 8, 6, 1]);
    assert.deepEqual(v.filename, files);
    assert.notEqual(v.filename, files, 'a copy, not the record\'s own array');
    assert.equal(v.openBackend, false);
    assert.deepEqual(v.shape, [3, 8, 6, 1]);
    assert.deepEqual(v.backendMetadata, {
        type: 'ImageVideo', shape: [3, 8, 6, 1], filename: files[0], filenames: files,
        height_: 8, width_: 6, channels_: 1, grayscale: true, fps: null,
    });
    // Colour, a frame rate the reader kept, and no reader record at all.
    const colour = imageListSioVideo({ Video }, { imageFiles: files, _typedVideo: { backendMetadata: { fps: 25 } } }, [3, 8, 6, 3]);
    assert.equal(colour.backendMetadata.grayscale, false);
    assert.equal(colour.backendMetadata.channels_, 3);
    assert.equal(colour.backendMetadata.fps, 25);
    const bare = imageListSioVideo({ Video }, { imageFiles: files }, [3, 0, 0, 1]);
    assert.equal(bare.backendMetadata.type, 'ImageVideo');
    assert.equal(bare.backendMetadata.fps, null);
});

console.log(`test-image-list-video: ${n} passed`);
