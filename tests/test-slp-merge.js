/**
 * test-slp-merge.js — Tests for multi-SLP additive loading helpers.
 * Covers: validateSkeletonCompatibility, mergeTracksIntoSession,
 *         mergeSlpFramesIntoSession, rebuildInstanceGroupsForFrames
 */

(function () {
    const { describe, it, beforeEach, assert, assertEqual, assertDeepEqual,
        assertNotNull, assertNull, assertTrue, assertFalse } = TestFramework;

describe('SLP Merge Helpers', function () {

    // --- slpVideoByCamera / camerasAlreadyInSession (Load SLP on a video the session has) ---

    describe('camerasAlreadyInSession', function () {
        var cam = function (n) { return new Camera(n, [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]); };
        var videos = [{ filename: '/data/rec_a/top.mp4' }, { sourceFilename: '/data/rec_a/side.mp4', filename: 'side_embedded.slp' }, { filename: '.' }];

        it('records each camera\'s video path as the file names it', function () {
            var m = slpVideoByCamera(videos, { 0: 'top', 1: 'side', 2: 'cam_2' });
            assertDeepEqual(m, { top: '/data/rec_a/top.mp4', side: '/data/rec_a/side.mp4' }, 'sourceFilename first; "." left out');
        });

        it('matches a camera with the same name AND the same video path', function () {
            var s = new Session([cam('top')], new Skeleton('s', ['A'], []), []);
            s.slpVideoByCamera = { top: '/data/rec_a/top.mp4' };
            assertDeepEqual(camerasAlreadyInSession(s, { top: '/data/rec_a/top.mp4' }), ['top']);
        });

        it('does not match the same name on another video (campy: every video is 0.mp4)', function () {
            var s = new Session([cam('0')], new Skeleton('s', ['A'], []), []);
            s.slpVideoByCamera = { 0: '/data/rec/cam_a/0.mp4' };
            assertDeepEqual(camerasAlreadyInSession(s, { 0: '/data/rec/cam_b/0.mp4' }), []);
        });

        it('does not match a camera the session did not get from an SLP, or one it no longer has', function () {
            var s = new Session([cam('top')], new Skeleton('s', ['A'], []), []);
            assertDeepEqual(s.slpVideoByCamera, {}, 'a new session records nothing');
            assertDeepEqual(camerasAlreadyInSession(s, { top: '/data/rec_a/top.mp4' }), [], 'no recorded path: never matched');
            s.slpVideoByCamera = { side: '/data/rec_a/side.mp4' };
            assertDeepEqual(camerasAlreadyInSession(s, { side: '/data/rec_a/side.mp4' }), [], 'recorded, but the camera is gone');
        });

        it('after a reopen, a saved short name is only PERHAPS the full path (the user is asked)', function () {
            var s = new Session([cam('top')], new Skeleton('s', ['A'], []), []);
            s.slpVideoByCamera = { top: 'top.mp4' };           // what the saved file's videos say
            assertDeepEqual(camerasAlreadyInSession(s, { top: '/data/rec_a/top.mp4' }), [], 'not certain from the name alone');
            assertDeepEqual(camerasPerhapsInSession(s, { top: '/data/rec_a/top.mp4' }), ['top'], 'so it may be the same video');
            s.slpVideoByCamera = { top: 'rec_a/top.mp4' };
            assertDeepEqual(camerasAlreadyInSession(s, { top: 'D:\\data\\rec_a\\top.mp4' }), ['top'], 'a folder and the name: certain (Windows separators too)');
            s.slpVideoByCamera = { top: 'rec_b/top.mp4' };
            assertDeepEqual(camerasAlreadyInSession(s, { top: '/data/rec_a/top.mp4' }), [], 'another folder: another video');
            assertDeepEqual(camerasPerhapsInSession(s, { top: '/data/rec_a/top.mp4' }), [], '…not even perhaps');
        });

        it('campy: another camera\'s 0.mp4 with a different frame count is added without asking', function () {
            var s = new Session([cam('0')], new Skeleton('s', ['A'], []), []);
            s.slpVideoByCamera = { 0: '0.mp4' };
            s.slpVideoFramesByCamera = { 0: 3000 };
            assertDeepEqual(camerasPerhapsInSession(s, { 0: '/rec/cam_b/0.mp4' }, { 0: 2999 }), [], 'frame counts differ: another video');
            assertDeepEqual(camerasPerhapsInSession(s, { 0: '/rec/cam_b/0.mp4' }, { 0: 3000 }), ['0'], 'the same count (synced cameras): ask');
            assertDeepEqual(camerasPerhapsInSession(s, { 0: '/rec/cam_b/0.mp4' }, {}), ['0'], 'no count for the new file: ask');
        });

        it('slpVideoFramesByCamera reads shape[0] where the file gives one', function () {
            var m = slpVideoFramesByCamera([{ shape: [60, 32, 256, 1] }, { shape: [0, 32, 256, 1] }, {}], { 0: 'a', 1: 'b', 2: 'c' });
            assertDeepEqual(m, { a: 60 });
        });

        it('a lazy project reads the paths and frame counts its loader holds', function () {
            var s = new Session([cam('top')], new Skeleton('s', ['A'], []), []);
            s.lazyLoader = { videos: new Map([['top', { filename: 'rec_a/top.mp4', shape: [60, 32, 256, 1] }]]) };
            assertDeepEqual(camerasAlreadyInSession(s, { top: '/data/rec_a/top.mp4' }), ['top']);
            assertDeepEqual(camerasAlreadyInSession(s, { top: '/data/rec_a/other.mp4' }), [], 'another video');
            s.lazyLoader = { videos: new Map([['top', { filename: 'top.mp4', shape: [60, 32, 256, 1] }]]) };
            assertDeepEqual(camerasPerhapsInSession(s, { top: '/x/top.mp4' }, { top: 50 }), [], 'its frame count tells them apart');
        });

        it('two files that both name their video just 0.mp4: another frame count is another video, else ask', function () {
            var s = new Session([cam('0')], new Skeleton('s', ['A'], []), []);
            s.slpVideoByCamera = { 0: '0.mp4' };
            s.slpVideoFramesByCamera = { 0: 60 };
            assertDeepEqual(camerasAlreadyInSession(s, { 0: '0.mp4' }, { 0: 60 }), [], 'two equal bare names: not certain');
            assertDeepEqual(camerasPerhapsInSession(s, { 0: '0.mp4' }, { 0: 60 }), ['0'], 'the same count: ask');
            assertDeepEqual(camerasPerhapsInSession(s, { 0: '0.mp4' }, {}), ['0'], 'no count for the new file: ask');
            assertDeepEqual(camerasPerhapsInSession(s, { 0: '0.mp4' }, { 0: 50 }), [], 'another count: another recording, not even perhaps');
            s.cameras.push(cam('0_2'));                         // so Load SLP adds it, under a free name
            s.slpVideoByCamera['0_2'] = '0.mp4';
            s.slpVideoFramesByCamera['0_2'] = 50;
            assertDeepEqual(camerasPerhapsInSession(s, { 0: '0.mp4' }, { 0: 50 }), ['0_2'], 'that recording again: ask about the camera it became');
        });

        it('finds the same video on a camera of another name, and gives the session\'s name for it', function () {
            var s = new Session([cam('mid'), cam('side')], new Skeleton('s', ['A'], []), []);
            s.slpVideoByCamera = { mid: '/data/rec_a/mid/0.mp4', side: '/data/rec_a/side/0.mp4' };
            s.slpVideoFramesByCamera = { mid: 60, side: 60 };
            assertDeepEqual(camerasAlreadyInSession(s, { 0: '/data/rec_a/side/0.mp4' }, { 0: 60 }), ['side']);
            assertDeepEqual(camerasAlreadyInSession(s, { mid: '/data/rec_a/side/0.mp4' }, { mid: 60 }), ['side'], 'the video decides, not the name');
            assertDeepEqual(camerasAlreadyInSession(s, { 0: '/data/rec_b/side/0.mp4' }, { 0: 60 }), [], 'another recording');
            s.slpVideoByCamera.side = s.slpVideoByCamera.mid;
            assertDeepEqual(camerasAlreadyInSession(s, { side: '/data/rec_a/mid/0.mp4' }, { side: 60 }), ['side'], 'two cameras on it: its namesake');
        });

        it('a bare name on a camera of another name says nothing (every campy camera has a 0.mp4)', function () {
            var s = new Session([cam('mid')], new Skeleton('s', ['A'], []), []);
            s.slpVideoByCamera = { mid: '0.mp4' };
            s.slpVideoFramesByCamera = { mid: 60 };
            ['0.mp4', '/data/rec_a/side/0.mp4'].forEach(function (p) {
                assertDeepEqual(camerasAlreadyInSession(s, { 0: p }, { 0: 60 }), [], p + ': not already there');
                assertDeepEqual(camerasPerhapsInSession(s, { 0: p }, { 0: 60 }), [], p + ': and not asked about');
            });
        });

        it('a path without its root, with another frame count, is asked about', function () {
            var s = new Session([cam('mid')], new Skeleton('s', ['A'], []), []);
            s.slpVideoByCamera = { mid: 'mid/0.mp4' };          // a project made from the picked folder rec_a/mid
            s.slpVideoFramesByCamera = { mid: 60 };
            assertDeepEqual(camerasAlreadyInSession(s, { 0: '/data/rec_b/mid/0.mp4' }, { 0: 50 }), [], 'rec_b\'s, perhaps: not certain');
            assertDeepEqual(camerasPerhapsInSession(s, { 0: '/data/rec_b/mid/0.mp4' }, { 0: 50 }), ['mid'], 'ask');
            assertDeepEqual(camerasAlreadyInSession(s, { 0: '/data/rec_a/mid/0.mp4' }, { 0: 60 }), ['mid'], 'the same count: certain');
            // two recordings that both call theirs mid/0.mp4
            assertDeepEqual(camerasAlreadyInSession(s, { mid: 'mid/0.mp4' }, { mid: 50 }), [], 'the same path without a root: not certain');
            assertDeepEqual(camerasPerhapsInSession(s, { mid: 'mid/0.mp4' }, { mid: 50 }), ['mid'], 'ask');
            assertDeepEqual(camerasAlreadyInSession(s, { mid: 'mid/0.mp4' }, { mid: 60 }), ['mid'], 'and the same count: certain');
            ['/data/rec_a/mid/0.mp4', 'C:\\rec_a\\mid\\0.mp4', '\\\\nas\\rec_a\\mid\\0.mp4'].forEach(function (full) {
                s.slpVideoByCamera = { mid: full };
                assertDeepEqual(camerasAlreadyInSession(s, { mid: full }, { mid: 50 }), ['mid'], full + ', the same full path: certain whatever the counts');
            });
        });

        it('still knows a camera\'s video after the camera is renamed (a calibration loaded later)', function () {
            var s = new Session([cam('mid')], new Skeleton('s', ['A'], []), []);
            s.slpVideoByCamera = { 0: '/data/rec_a/mid/0.mp4' };
            s.slpVideoFramesByCamera = { 0: 60 };
            s.renameCameraInAllData('0', 'mid');
            assertDeepEqual(s.slpVideoByCamera, { mid: '/data/rec_a/mid/0.mp4' });
            assertDeepEqual(s.slpVideoFramesByCamera, { mid: 60 });
            assertDeepEqual(camerasAlreadyInSession(s, { 0: '/data/rec_a/mid/0.mp4' }, { 0: 60 }), ['mid']);
        });

        it('videoPathMatch: "path" when equal or matching with a folder, "name" on the file name alone', function () {
            assertEqual(videoPathMatch('/a/b/c.mp4', '/a/b/c.mp4'), 'path', 'equal');
            assertEqual(videoPathMatch('0.mp4', '0.mp4'), 'name', 'two equal bare names');
            assertEqual(videoPathMatch('b/c.mp4', '/a/b/c.mp4'), 'path', 'a folder and the name');
            assertEqual(videoPathMatch('c.mp4', '/a/b/c.mp4'), 'name', 'the name alone');
            assertEqual(videoPathMatch('/rec/cam_a/0.mp4', '/rec/cam_b/0.mp4'), null, 'two full paths to different folders');
            assertNull(videoPathMatch('', '/a/c.mp4'), 'empty');
            assertNull(videoPathMatch('bc.mp4', '/a/c.mp4'), 'whole names only');
        });
    });

    // --- validateSkeletonCompatibility ---

    describe('validateSkeletonCompatibility', function () {

        it('should accept identical skeletons (exact match)', function () {
            var existing = new Skeleton('test', ['A', 'B', 'C'], [[0, 1], [1, 2]]);
            var incoming = new Skeleton('test', ['A', 'B', 'C'], [[0, 1], [1, 2]]);
            var result = validateSkeletonCompatibility(existing, incoming);
            assertNull(result.error, 'Should have no error');
            assertNull(result.reorderMap, 'Should have no reorder map for exact match');
        });

        it('should reject different node counts', function () {
            var existing = new Skeleton('test', ['A', 'B', 'C'], []);
            var incoming = new Skeleton('test', ['A', 'B'], []);
            var result = validateSkeletonCompatibility(existing, incoming);
            assertNotNull(result.error, 'Should have an error');
            assert(result.error.indexOf('Node count mismatch') >= 0, 'Error should mention count mismatch');
        });

        it('should accept same nodes in different order and return reorderMap', function () {
            var existing = new Skeleton('test', ['Nose', 'Ear', 'Tail'], []);
            var incoming = new Skeleton('test', ['Tail', 'Nose', 'Ear'], []);
            var result = validateSkeletonCompatibility(existing, incoming);
            assertNull(result.error, 'Should have no error for same set');
            assertNotNull(result.reorderMap, 'Should have a reorder map');
            // incoming[0]='Tail' -> existing idx 2
            // incoming[1]='Nose' -> existing idx 0
            // incoming[2]='Ear'  -> existing idx 1
            assertDeepEqual(result.reorderMap, [2, 0, 1], 'Reorder map should map incoming to existing');
        });

        it('should reject if node names differ (not just order)', function () {
            var existing = new Skeleton('test', ['A', 'B', 'C'], []);
            var incoming = new Skeleton('test', ['A', 'B', 'D'], []);
            var result = validateSkeletonCompatibility(existing, incoming);
            assertNotNull(result.error, 'Should have error for different node names');
            assert(result.error.indexOf('not found') >= 0, 'Error should mention node not found');
        });

        it('should reject incoming skeleton with duplicate node names', function () {
            var existing = new Skeleton('test', ['A', 'B', 'C'], []);
            var incoming = new Skeleton('test', ['A', 'B', 'A'], []);
            var result = validateSkeletonCompatibility(existing, incoming);
            assertNotNull(result.error, 'Should have error for duplicate names');
        });

        it('should handle real-world SLEAP node ordering (back vs side)', function () {
            // These are the actual reordered node lists from minimal_session SLP files
            var backNodes = ['Nose', 'Ear_R', 'Ear_L', 'TTI', 'TailTip', 'Head', 'Trunk',
                'Tail_0', 'Tail_1', 'Tail_2', 'Shoulder_left', 'Shoulder_right',
                'Haunch_left', 'Haunch_right', 'Neck'];
            var sideNodes = ['Nose', 'Ear_R', 'Ear_L', 'TTI', 'TailTip', 'Head', 'Trunk',
                'Tail_0', 'Tail_1', 'Tail_2', 'Shoulder_left', 'Shoulder_right',
                'Haunch_left', 'Haunch_right', 'Neck'];
            var existing = new Skeleton('mouse', backNodes, []);
            var incoming = new Skeleton('mouse', sideNodes, []);
            var result = validateSkeletonCompatibility(existing, incoming);
            assertNull(result.error, 'Should accept identical node lists from same project');
            assertNull(result.reorderMap, 'No reorder needed for identical lists');
        });

        it('should handle case where old worker produces different global ordering', function () {
            // If old worker code is used, global node order (not skeleton order) would be used
            var backGlobal = ['TailTip', 'Ear_L', 'Haunch_left', 'Tail_1', 'Head', 'Trunk', 'Neck', 'Nose'];
            var sideGlobal = ['Ear_R', 'Ear_L', 'Haunch_left', 'Neck', 'Tail_2', 'Nose', 'TTI', 'Trunk'];
            var existing = new Skeleton('mouse', backGlobal, []);
            var incoming = new Skeleton('mouse', sideGlobal, []);
            var result = validateSkeletonCompatibility(existing, incoming);
            // These have DIFFERENT node sets (different names), should fail
            assertNotNull(result.error, 'Should reject when node sets genuinely differ');
        });
    });

    // --- mergeTracksIntoSession ---

    describe('mergeTracksIntoSession', function () {

        it('should remap matching tracks to existing indices', function () {
            var session = new Session([], new Skeleton('test', ['A'], []), ['animal_0', 'animal_1']);
            var incoming = ['animal_0', 'animal_1'];
            var remap = mergeTracksIntoSession(session, incoming);
            assertEqual(remap.get(0), 0, 'Track 0 maps to 0');
            assertEqual(remap.get(1), 1, 'Track 1 maps to 1');
            assertEqual(session.tracks.length, 2, 'No new tracks added');
        });

        it('should add new tracks and remap correctly', function () {
            var session = new Session([], new Skeleton('test', ['A'], []), ['animal_0']);
            var incoming = ['animal_0', 'animal_1'];
            var remap = mergeTracksIntoSession(session, incoming);
            assertEqual(remap.get(0), 0, 'Existing track maps to 0');
            assertEqual(remap.get(1), 1, 'New track gets index 1');
            assertEqual(session.tracks.length, 2, 'Session now has 2 tracks');
            assertEqual(session.tracks[1], 'animal_1', 'New track name is correct');
        });

        it('should handle empty incoming tracks', function () {
            var session = new Session([], new Skeleton('test', ['A'], []), ['track_0']);
            var remap = mergeTracksIntoSession(session, []);
            assertEqual(remap.size, 0, 'Empty remap for empty incoming');
        });
    });

    // --- mergeSlpFramesIntoSession ---

    describe('mergeSlpFramesIntoSession', function () {

        it('should merge frames from incoming SLP into session', function () {
            var skeleton = new Skeleton('test', ['nose', 'tail'], [[0, 1]]);
            var cam1 = new Camera('back', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
            var cam2 = new Camera('side', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
            var session = new Session([cam1], skeleton, ['track_0']);

            // Add a frame from cam1
            var fg0 = new FrameGroup(0);
            fg0.addInstance('back', new Instance([[100, 200], [300, 400]], 0, 'predicted', 0.9));
            session.addFrameGroup(fg0);

            // Mock SLP data for cam2
            var slpData = {
                frames: [
                    {
                        frameIdx: 0, videoIdx: 0,
                        instances: [{ points: [[150, 250], [350, 450]], trackIdx: 0, type: 'predicted', score: 0.85 }]
                    },
                    {
                        frameIdx: 5, videoIdx: 0,
                        instances: [{ points: [[110, 210], [310, 410]], trackIdx: 0, type: 'predicted', score: 0.88 }]
                    }
                ]
            };
            var videoIdxToCameraName = { 0: 'side' };
            var trackRemap = new Map([[0, 0]]);

            var affected = mergeSlpFramesIntoSession(session, slpData, videoIdxToCameraName, [cam2], trackRemap, null);

            assertEqual(affected.length, 2, 'Two frames affected');
            assert(affected.indexOf(0) >= 0, 'Frame 0 is affected');
            assert(affected.indexOf(5) >= 0, 'Frame 5 is affected');

            // Check frame 0 has both cameras
            var fg = session.frameGroups.get(0);
            assertNotNull(fg, 'Frame 0 should exist');
            var backInsts = fg.getInstances('back');
            var sideInsts = fg.getInstances('side');
            assertEqual(backInsts.length, 1, 'Frame 0 should have 1 back instance');
            assertEqual(sideInsts.length, 1, 'Frame 0 should have 1 side instance');
            assertDeepEqual(sideInsts[0].getPoint(0), [150, 250], 'Side instance point 0 should be correct');

            // Check frame 5 was created
            var fg5 = session.frameGroups.get(5);
            assertNotNull(fg5, 'Frame 5 should exist');
            var sideInsts5 = fg5.getInstances('side');
            assertEqual(sideInsts5.length, 1, 'Frame 5 should have 1 side instance');
        });

        it('should not merge a video with no camera into a camera', function () {
            var skeleton = new Skeleton('test', ['nose', 'tail'], [[0, 1]]);
            var mtx = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
            var camA = new Camera('camA', mtx, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
            var camB = new Camera('camB', mtx, [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
            var frame = function (videoIdx) {
                return { frameIdx: 0, videoIdx: videoIdx, instances: [{ points: [[videoIdx, 0], [videoIdx, 1]], trackIdx: 0, type: 'predicted', score: 0.9 }] };
            };
            var slpData = { frames: [frame(0), frame(1), frame(2)] };
            var trackRemap = new Map([[0, 0]]);

            // The file maps its videos: an unmapped one is no camera's.
            var mapped = new Session([camA, camB], skeleton, ['track_0']);
            mergeSlpFramesIntoSession(mapped, slpData, { 0: 'camA', 1: 'camB' }, [camA, camB], trackRemap, null);
            assertEqual(mapped.frameGroups.get(0).getInstances('camA').length, 1, 'Video 2 is not merged into camA');
            assertEqual(mapped.frameGroups.get(0).getInstances('camB').length, 1, 'camB holds its own');

            // The file maps no video: each camera reads the video at its index, and
            // the one past the last camera does not wrap round to camA.
            var unmapped = new Session([camA, camB], skeleton, ['track_0']);
            mergeSlpFramesIntoSession(unmapped, slpData, {}, [camA, camB], trackRemap, null);
            assertEqual(unmapped.frameGroups.get(0).getInstances('camA').length, 1, 'Video 2 does not wrap round onto camA');
            assertDeepEqual(unmapped.frameGroups.get(0).getInstances('camB')[0].getPoint(0), [1, 0], 'camB reads video 1');
        });

        it('should reorder points when nodeReorderMap is provided', function () {
            // Existing skeleton: ['A', 'B', 'C']
            // Incoming skeleton: ['C', 'A', 'B'] -> reorderMap = [2, 0, 1]
            // incoming point[0] (for node C) -> existing position 2
            // incoming point[1] (for node A) -> existing position 0
            // incoming point[2] (for node B) -> existing position 1
            var skeleton = new Skeleton('test', ['A', 'B', 'C'], []);
            var cam = new Camera('cam', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
            var session = new Session([cam], skeleton, ['track_0']);

            var slpData = {
                frames: [{
                    frameIdx: 0, videoIdx: 0,
                    instances: [{
                        points: [[10, 11], [20, 21], [30, 31]], // C=10,11  A=20,21  B=30,31
                        trackIdx: 0, type: 'predicted', score: 1.0
                    }]
                }]
            };
            var trackRemap = new Map([[0, 0]]);
            var reorderMap = [2, 0, 1]; // incoming[0]->existing[2], incoming[1]->existing[0], incoming[2]->existing[1]

            mergeSlpFramesIntoSession(session, slpData, { 0: 'cam' }, [cam], trackRemap, reorderMap);

            var fg = session.frameGroups.get(0);
            var insts = fg.getInstances('cam');
            assertEqual(insts.length, 1, 'Should have 1 instance');
            // After reorder: position 0 (A) = incoming[1] = [20,21]
            //                position 1 (B) = incoming[2] = [30,31]
            //                position 2 (C) = incoming[0] = [10,11]
            assertDeepEqual(insts[0].getPoint(0), [20, 21], 'Node A should be at position 0');
            assertDeepEqual(insts[0].getPoint(1), [30, 31], 'Node B should be at position 1');
            assertDeepEqual(insts[0].getPoint(2), [10, 11], 'Node C should be at position 2');
        });

        it('keeps the file\'s placed-but-not-visible nodes: hidden on a user pose, occluded on a prediction, through the reorder map', function () {
            // Incoming ['C', 'A', 'B'] → existing ['A', 'B', 'C'] (reorderMap [2, 0, 1]).
            var skeleton = new Skeleton('test', ['A', 'B', 'C'], []);
            var cam = new Camera('cam', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
            var session = new Session([cam], skeleton, ['track_0']);
            var pts = [[10, 11], [20, 21], [30, 31]];
            var slpData = {
                frames: [{
                    frameIdx: 0, videoIdx: 0,
                    instances: [
                        // Incoming node C (index 0) placed, not visible.
                        { points: pts, occluded: [true, false, false], trackIdx: 0, type: 'user', score: 0 },
                        // Incoming node A (index 1) placed, not visible.
                        { points: pts, occluded: [false, true, false], trackIdx: null, type: 'predicted', score: 0.9 },
                    ]
                }]
            };
            mergeSlpFramesIntoSession(session, slpData, { 0: 'cam' }, [cam], new Map([[0, 0]]), [2, 0, 1]);
            var insts = session.frameGroups.get(0).getInstances('cam');
            var user = insts[0], pred = insts[1];
            assertDeepEqual(user.toOccludedArray(), [false, false, true], 'user pose: C occluded, at its own index');
            assertDeepEqual(Array.from(user.nulledNodes || []), [2], 'user pose: C hidden');
            assertDeepEqual(user.getPoint(2), [10, 11], 'user pose: the hidden node keeps its position');
            assertDeepEqual(pred.toOccludedArray(), [true, false, false], 'prediction: A occluded');
            assertTrue(!pred.nulledNodes || pred.nulledNodes.size === 0, 'prediction: nothing hidden');

            // Same order, no reorder map.
            var s2 = new Session([cam], skeleton, ['track_0']);
            mergeSlpFramesIntoSession(s2, slpData, { 0: 'cam' }, [cam], new Map([[0, 0]]), null);
            var u2 = s2.frameGroups.get(0).getInstances('cam')[0];
            assertDeepEqual(u2.toOccludedArray(), [true, false, false], 'no reorder: A occluded');
            assertDeepEqual(Array.from(u2.nulledNodes || []), [0], 'no reorder: A hidden');
        });
    });

    // --- rebuildInstanceGroupsForFrames ---

    describe('rebuildInstanceGroupsForFrames', function () {

        it('should group instances by trackIdx across cameras', function () {
            var skeleton = new Skeleton('test', ['A', 'B'], [[0, 1]]);
            var session = new Session([], skeleton, ['track_0', 'track_1']);

            var fg = new FrameGroup(0);
            fg.addInstance('back', new Instance([[1, 2], [3, 4]], 0, 'predicted', 1.0));
            fg.addInstance('back', new Instance([[5, 6], [7, 8]], 1, 'predicted', 1.0));
            fg.addInstance('side', new Instance([[11, 12], [13, 14]], 0, 'predicted', 1.0));
            fg.addInstance('side', new Instance([[15, 16], [17, 18]], 1, 'predicted', 1.0));
            session.addFrameGroup(fg);

            rebuildInstanceGroupsForFrames(session, [0]);

            var allGroups = session.instanceGroups.get(0);
            assertNotNull(allGroups, 'Instance groups should exist for frame 0');
            assertEqual(allGroups.length, 2, 'Should have 2 groups');

            // Track 0 should have instances from both cameras
            var track0Groups = allGroups.filter(function(g) { return g.identityId === 0; });
            assertEqual(track0Groups.length, 1, 'One group for track 0');
            assertNotNull(track0Groups[0].getInstance('back'), 'Track 0 should have back instance');
            assertNotNull(track0Groups[0].getInstance('side'), 'Track 0 should have side instance');

            // Track 1 should have instances from both cameras
            var track1Groups = allGroups.filter(function(g) { return g.identityId === 1; });
            assertEqual(track1Groups.length, 1, 'One group for track 1');
            assertNotNull(track1Groups[0].getInstance('back'), 'Track 1 should have back instance');
            assertNotNull(track1Groups[0].getInstance('side'), 'Track 1 should have side instance');
        });

        it('should handle frames with only one camera', function () {
            var skeleton = new Skeleton('test', ['A'], []);
            var session = new Session([], skeleton, ['track_0']);

            var fg = new FrameGroup(10);
            fg.addInstance('back', new Instance([[1, 2]], 0, 'predicted', 1.0));
            session.addFrameGroup(fg);

            rebuildInstanceGroupsForFrames(session, [10]);

            var allGroups = session.instanceGroups.get(10);
            assertNotNull(allGroups, 'Instance groups should exist');
            assertEqual(allGroups.length, 1, 'One group');
            assertNotNull(allGroups[0].getInstance('back'), 'Has back instance');
            assertNull(allGroups[0].getInstance('side'), 'No side instance yet');
        });
    });

    // --- Full additive merge flow (data model only, no DOM) ---

    describe('Full additive merge flow', function () {

        it('should merge two single-camera SLPs into one multi-camera session', function () {
            var skeleton = new Skeleton('mouse', ['Nose', 'Tail'], [[0, 1]]);
            var cam1 = new Camera('back', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);

            // --- First SLP load (creates session) ---
            var session = new Session([cam1], skeleton, ['track_0']);
            var fg0 = new FrameGroup(0);
            fg0.addInstance('back', new Instance([[100, 200], [300, 400]], 0, 'predicted', 0.9));
            session.addFrameGroup(fg0);
            var fg5 = new FrameGroup(5);
            fg5.addInstance('back', new Instance([[110, 210], [310, 410]], 0, 'predicted', 0.88));
            session.addFrameGroup(fg5);

            // Build initial instance groups
            rebuildInstanceGroupsForFrames(session, [0, 5]);

            assertEqual(session.cameras.length, 1, 'Session starts with 1 camera');
            assertEqual(session.numFrames, 2, 'Session starts with 2 frames');

            // --- Second SLP load (additive merge) ---
            var incomingSkeleton = new Skeleton('mouse', ['Nose', 'Tail'], [[0, 1]]);

            // Validate
            var skelResult = validateSkeletonCompatibility(session.skeleton, incomingSkeleton);
            assertNull(skelResult.error, 'Skeletons should be compatible');

            // New camera
            var cam2 = new Camera('side', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);

            // Check duplicate camera names
            var isDup = session.cameras.some(function (c) { return c.name === cam2.name; });
            assert(!isDup, 'side should not be duplicate');

            // Merge tracks
            var trackRemap = mergeTracksIntoSession(session, ['track_0']);
            assertEqual(trackRemap.get(0), 0, 'Track maps to existing');

            // Add camera
            session.cameras.push(cam2);

            // Merge frames
            var slpData2 = {
                frames: [
                    { frameIdx: 0, videoIdx: 0, instances: [{ points: [[150, 250], [350, 450]], trackIdx: 0, type: 'predicted', score: 0.85 }] },
                    { frameIdx: 5, videoIdx: 0, instances: [{ points: [[160, 260], [360, 460]], trackIdx: 0, type: 'predicted', score: 0.82 }] },
                    { frameIdx: 10, videoIdx: 0, instances: [{ points: [[170, 270], [370, 470]], trackIdx: 0, type: 'predicted', score: 0.80 }] }
                ]
            };
            var affected = mergeSlpFramesIntoSession(session, slpData2, { 0: 'side' }, [cam2], trackRemap, skelResult.reorderMap);

            // Rebuild instance groups
            rebuildInstanceGroupsForFrames(session, affected);

            // Verify
            assertEqual(session.cameras.length, 2, 'Session now has 2 cameras');
            assertEqual(session.numFrames, 3, 'Session has 3 frames (0, 5, 10)');

            // Frame 0: both cameras
            var fg0Check = session.frameGroups.get(0);
            assertEqual(fg0Check.getInstances('back').length, 1, 'Frame 0: 1 back instance');
            assertEqual(fg0Check.getInstances('side').length, 1, 'Frame 0: 1 side instance');

            // Instance group for frame 0: track 0 should have both cameras
            var ig0 = session.instanceGroups.get(0);
            assertEqual(ig0.length, 1, 'Frame 0: 1 group');
            assertNotNull(ig0[0].getInstance('back'), 'Group has back');
            assertNotNull(ig0[0].getInstance('side'), 'Group has side');

            // Frame 10: side only
            var fg10 = session.frameGroups.get(10);
            assertEqual(fg10.getInstances('back').length, 0, 'Frame 10: no back instance');
            assertEqual(fg10.getInstances('side').length, 1, 'Frame 10: 1 side instance');
        });

        it('should handle node reordering in full merge flow', function () {
            // Existing: nodes in order [A, B, C]
            var existingSkel = new Skeleton('test', ['A', 'B', 'C'], [[0, 1], [1, 2]]);
            var cam1 = new Camera('cam1', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
            var session = new Session([cam1], existingSkel, ['track_0']);

            var fg = new FrameGroup(0);
            // Points in existing order: A=[10,11], B=[20,21], C=[30,31]
            fg.addInstance('cam1', new Instance([[10, 11], [20, 21], [30, 31]], 0, 'predicted', 1.0));
            session.addFrameGroup(fg);
            rebuildInstanceGroupsForFrames(session, [0]);

            // Incoming: same nodes but order [C, A, B]
            var incomingSkel = new Skeleton('test', ['C', 'A', 'B'], [[0, 1], [1, 2]]);
            var skelResult = validateSkeletonCompatibility(session.skeleton, incomingSkel);
            assertNull(skelResult.error, 'Skeletons should be compatible');
            assertNotNull(skelResult.reorderMap, 'Should have reorder map');
            // reorderMap: incoming[0]=C->existing[2], incoming[1]=A->existing[0], incoming[2]=B->existing[1]
            assertDeepEqual(skelResult.reorderMap, [2, 0, 1]);

            var cam2 = new Camera('cam2', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
            session.cameras.push(cam2);

            var trackRemap = mergeTracksIntoSession(session, ['track_0']);
            var slpData = {
                frames: [{
                    frameIdx: 0, videoIdx: 0,
                    instances: [{
                        // Points in INCOMING order: C=[130,131], A=[110,111], B=[120,121]
                        points: [[130, 131], [110, 111], [120, 121]],
                        trackIdx: 0, type: 'predicted', score: 1.0
                    }]
                }]
            };

            var affected = mergeSlpFramesIntoSession(session, slpData, { 0: 'cam2' }, [cam2], trackRemap, skelResult.reorderMap);
            rebuildInstanceGroupsForFrames(session, affected);

            // Verify cam2 points are in existing order [A, B, C]
            var fgCheck = session.frameGroups.get(0);
            var cam2Insts = fgCheck.getInstances('cam2');
            assertEqual(cam2Insts.length, 1, 'Should have 1 cam2 instance');
            assertDeepEqual(cam2Insts[0].getPoint(0), [110, 111], 'Node A at position 0');
            assertDeepEqual(cam2Insts[0].getPoint(1), [120, 121], 'Node B at position 1');
            assertDeepEqual(cam2Insts[0].getPoint(2), [130, 131], 'Node C at position 2');
        });
    });
});

})();
