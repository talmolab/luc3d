/**
 * A `.slp` video that is a list of image files (SLEAP's `ImageVideo`: its file name
 * is the list). LUC3D reads videos and images embedded in a `.slp`, not separate
 * image files, so such a video gets no view: the load says why instead of asking
 * for a video folder no answer can satisfy, and a save writes the video back as the
 * same list, so SLEAP still finds every image.
 *
 * DOM-free.
 */

/**
 * The images of a reader's video record (`parseSlpViaSleapIO`'s `videos[]`), or
 * null when it is not an image list.
 * @param {Object|null|undefined} video
 * @returns {string[]|null}
 */
export function imageListOf(video) {
    var files = video && video.imageFiles;
    return Array.isArray(files) && files.length > 0 ? files : null;
}

/**
 * The status note for a session's cameras whose video is an image list, or ''.
 * @param {Map<string, Object>|null|undefined} fileVideos - `session.fileVideos`
 * @param {string[]} cameraNames - the cameras to name, in order
 * @returns {string}
 */
export function imageListNote(fileVideos, cameraNames) {
    if (!fileVideos) return '';
    var parts = [];
    cameraNames.forEach(function (name) {
        var files = imageListOf(fileVideos.get(name));
        if (!files) return;
        parts.push(name + "'s video is " + files.length.toLocaleString('en-US')
            + (files.length === 1 ? ' image' : ' images') + ' in separate files (' + files[0]
            + (files.length > 1 ? ', …' : '') + ')');
    });
    if (!parts.length) return '';
    return parts.join('; ') + ', which LUC3D cannot show: save the labels with the images'
        + ' embedded (a .pkg.slp) to see them';
}

/**
 * The `SIO.Video` a save writes for a camera whose video is an image list and is
 * not loaded: the list as its file name and the backend record Python sleap-io
 * writes for an `ImageVideo` (`type`, `shape`, `filename`, `filenames`, `height_`,
 * `width_`, `channels_`, `grayscale`, `fps`). Built here, because the reader keeps
 * none of that record (`readVideosStreaming` rebuilds `backendMetadata` from the
 * fields it parses).
 * @param {Object} SIO - window.SleapIO
 * @param {Object} fileVideo - the reader's record, `imageListOf(fileVideo)` non-null
 * @param {number[]} shape - [frames, height, width, channels]
 * @returns {Object} a `SIO.Video`
 */
export function imageListSioVideo(SIO, fileVideo, shape) {
    var files = imageListOf(fileVideo).slice();
    var own = (fileVideo._typedVideo && fileVideo._typedVideo.backendMetadata) || {};
    var channels = Number(shape[3]) || 1;
    var backend = {
        type: 'ImageVideo',
        shape: shape,
        filename: files[0],
        filenames: files,
        height_: Number(shape[1]) || 0,
        width_: Number(shape[2]) || 0,
        channels_: channels,
        grayscale: channels === 1,
        fps: own.fps != null ? own.fps : null,
    };
    var video = new SIO.Video({ filename: files, backendMetadata: backend, openBackend: false });
    video.shape = shape;
    return video;
}
