/**
 * test-video-controller.js - Tests for VideoController (video.js)
 *
 * Tests: seekToFrame, scrubToFrame, togglePlayback, startPlayback, stopPlayback,
 * zoom/pan helpers, and callback invocation.
 * Uses mock decoders (no real video files needed).
 */

(function () {
    const { describe, it, beforeEach, assertEqual, assertNotNull,
        assertTrue, assertFalse, assertGreaterThan, assertNull, assertDeepEqual } = TestFramework;

    // Mock decoder - simulates OnDemandVideoDecoder without real video
    function createMockDecoder(width, height, totalFrames) {
        var w = width || 640;
        var h = height || 480;
        // Create a real offscreen canvas that drawImage can accept
        var offCanvas = document.createElement('canvas');
        offCanvas.width = w;
        offCanvas.height = h;

        return {
            samples: new Array(totalFrames || 100),
            _fps: 30,
            _videoReady: true,
            videoTrack: { video: { width: w, height: h } },
            cache: new Map(),
            lastSeekedFrame: null,
            playingNative: false,
            pausedNative: false,
            _mockCanvas: offCanvas,

            getFrame: function (frameIndex) {
                this.lastSeekedFrame = frameIndex;
                // Return a canvas element (valid for drawImage)
                return Promise.resolve(this._mockCanvas);
            },
            drawCurrentFrame: function (ctx, w, h) {
                // Mock: just fill with a color
                return true;
            },
            getCurrentFrameIndex: function () {
                return this.lastSeekedFrame || 0;
            },
            playNative: function () {
                this.playingNative = true;
            },
            pauseNative: function () {
                this.pausedNative = true;
                this.playingNative = false;
            },
            seekNative: function (frameIndex) {
                this.lastSeekedFrame = frameIndex;
            },
        };
    }

    // Mock canvas with a stubbed 2d context
    function createMockCanvas(width, height) {
        var canvas = document.createElement('canvas');
        canvas.width = width || 640;
        canvas.height = height || 480;
        return canvas;
    }

    function createMockView(name, width, height, totalFrames) {
        var canvas = createMockCanvas(width, height);
        var overlayCanvas = createMockCanvas(width, height);
        return {
            name: name || 'cam1',
            decoder: createMockDecoder(width, height, totalFrames),
            canvas: canvas,
            ctx: canvas.getContext('2d'),
            overlayCanvas: overlayCanvas,
            overlayCtx: overlayCanvas.getContext('2d'),
            videoWidth: width || 640,
            videoHeight: height || 480,
        };
    }

    function createTestState(numViews, totalFrames) {
        numViews = numViews || 1;
        totalFrames = totalFrames || 100;
        var views = [];
        for (var i = 0; i < numViews; i++) {
            views.push(createMockView('cam' + i, 640, 480, totalFrames));
        }
        return {
            views: views,
            currentFrame: 0,
            totalFrames: totalFrames,
            fps: 30,
            isPlaying: false,
            playInterval: null,
        };
    }

    describe('VideoController - Construction', function () {
        it('creates controller with state and callbacks', function () {
            var state = createTestState();
            var ctrl = new VideoController(state, {});
            assertNotNull(ctrl);
            assertEqual(ctrl.state, state);
        });
    });

    describe('VideoController - seekToFrame', function () {
        var state, ctrl, overlaysCalled, seekbarFrame;

        beforeEach(function () {
            overlaysCalled = false;
            seekbarFrame = -1;
            state = createTestState(2, 100);
            ctrl = new VideoController(state, {
                drawOverlays: function (f) { overlaysCalled = true; },
                updateSeekbar: function (f) { seekbarFrame = f; },
            });
        });

        it('updates state.currentFrame', async function () {
            await ctrl.seekToFrame(42);
            assertEqual(state.currentFrame, 42);
        });

        it('clamps negative frames to 0', async function () {
            await ctrl.seekToFrame(-5);
            assertEqual(state.currentFrame, 0);
        });

        it('clamps frames exceeding total to totalFrames-1', async function () {
            await ctrl.seekToFrame(999);
            assertEqual(state.currentFrame, 99);
        });

        it('calls drawOverlays callback', async function () {
            await ctrl.seekToFrame(10);
            assertTrue(overlaysCalled, 'drawOverlays should be called');
        });

        it('calls updateSeekbar callback with correct frame', async function () {
            await ctrl.seekToFrame(25);
            assertEqual(seekbarFrame, 25);
        });

        it('seeks all views in parallel', async function () {
            await ctrl.seekToFrame(33);
            for (var i = 0; i < state.views.length; i++) {
                assertEqual(state.views[i].decoder.lastSeekedFrame, 33,
                    'View ' + i + ' should seek to frame 33');
            }
        });
    });

    // A view whose decoder stops asking for its picture once the user has moved on
    // (`opts.stillWanted()` false: loading/video.js `_mbGetFrameAskingAgain` while Chrome
    // refuses decoders) rejects with `lucidSuperseded`. That seek must paint nothing:
    // painting the other views and this frame's poses would leave that view's older
    // picture under them until what took over paints.
    describe('VideoController - seekToFrame with a view moved past', function () {
        var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
        var state, ctrl, overlayFrames, draws;

        // the decoder answers after `ms`, unless (when `heeds`) stillWanted() turns false first
        function slowDecoder(dec, ms, heeds) {
            dec.calls = 0;
            dec.getFrame = function (frameIndex, opts) {
                var self = this, t0 = performance.now();
                self.calls++;
                self.lastSeekedFrame = frameIndex;
                return new Promise(function (resolve, reject) {
                    (function poll() {
                        if (heeds && opts && opts.stillWanted && !opts.stillWanted()) {
                            var e = new Error('moved on'); e.lucidSuperseded = true; reject(e); return;
                        }
                        if (performance.now() - t0 >= ms) { resolve(self._mockCanvas); return; }
                        setTimeout(poll, 5);
                    })();
                });
            };
        }

        beforeEach(function () {
            overlayFrames = [];
            state = createTestState(2, 100);
            draws = [0, 0];
            state.views.forEach(function (v, i) {
                var di = v.ctx.drawImage.bind(v.ctx);
                v.ctx.drawImage = function () { draws[i]++; return di.apply(null, arguments); };
            });
            ctrl = new VideoController(state, {
                drawOverlays: function (f) { overlayFrames.push(f); },
            });
        });

        it('paints nothing once playback takes over', async function () {
            slowDecoder(state.views[1].decoder, 200, true);
            var seek = ctrl.seekToFrame(10);
            await sleep(30);
            state.isPlaying = true;            // Play pressed while view 1 waits
            await seek;
            assertDeepEqual(overlayFrames, [], 'no poses drawn for the frame moved past');
            assertEqual(draws[0], 0, 'view 0 keeps its picture too');
            assertEqual(draws[1], 0, 'view 1 drew nothing');
        });

        it('asks again when what took over went away without painting', async function () {
            slowDecoder(state.views[0].decoder, 120, false);   // still decoding when view 1 is moved past
            slowDecoder(state.views[1].decoder, 60, true);
            var seek = ctrl.seekToFrame(10);
            await sleep(20);
            state.isPlaying = true;            // Play, then stopped at once with nothing painted
            await sleep(30);
            state.isPlaying = false;
            await seek;
            assertDeepEqual(overlayFrames, [10], 'frame 10 painted once, after asking again');
            assertEqual(state.views[1].decoder.calls, 2, 'view 1 asked again');
            assertEqual(state.views[0].decoder.calls, 2, 'view 0 asked again too');
            assertEqual(draws[0], 1, 'view 0 drawn once');
            assertEqual(draws[1], 1, 'view 1 drawn once');
        });
    });

    describe('VideoController - scrubToFrame', function () {
        var state, ctrl, seekbarFrame;

        beforeEach(function () {
            seekbarFrame = -1;
            state = createTestState(1, 100);
            ctrl = new VideoController(state, {
                updateSeekbar: function (f) { seekbarFrame = f; },
            });
        });

        it('scrubs to target frame', async function () {
            ctrl.scrubToFrame(50);
            // Wait for async processing
            await new Promise(function (r) { setTimeout(r, 50); });
            assertEqual(state.currentFrame, 50);
        });

        it('coalesces rapid scrub requests', async function () {
            // Fire multiple scrubs rapidly
            ctrl.scrubToFrame(10);
            ctrl.scrubToFrame(20);
            ctrl.scrubToFrame(30);
            ctrl.scrubToFrame(40);
            // Wait for processing
            await new Promise(function (r) { setTimeout(r, 100); });
            // Should end at last target (40), possibly skipping intermediate
            assertEqual(state.currentFrame, 40, 'Should end at last scrub target');
        });

        // Issue #115 followup: arrow-key stepping (and the transport
        // Next/Prev buttons) call scrubToFrame(state.currentFrame + 1), NOT
        // seekToFrame directly, precisely so rapid presses (faster than one
        // real decode round-trip) coalesce to the final target instead of
        // queuing/decoding/painting every intermediate frame in order — which
        // visibly lags the display behind the input and can even paint stale
        // frames out of order. This uses a decoder with artificial decode
        // latency (a real per-frame WebCodecs decode isn't instant) to prove
        // that firing several rapid relative "+1" steps (the exact call
        // pattern ui-wiring.js's arrow handler uses) settles correctly
        // WITHOUT decoding every intermediate frame one-by-one.
        it('coalesces rapid relative "+1" steps (arrow-key stepping pattern) instead of decoding every intermediate frame', async function () {
            var decodeCalls = [];
            var slowState = createTestState(1, 100);
            slowState.views[0].decoder.getFrame = function (frameIndex) {
                decodeCalls.push(frameIndex);
                return new Promise(function (resolve) {
                    setTimeout(function () { resolve(slowState.views[0].decoder._mockCanvas); }, 20);
                });
            };
            var slowCtrl = new VideoController(slowState, { updateSeekbar: function () {} });

            // Mirror the real arrow-key handler exactly: read state.currentFrame
            // at call time, request +1, fired rapidly without awaiting.
            for (var i = 0; i < 6; i++) {
                slowCtrl.scrubToFrame(slowState.currentFrame + 1);
                await new Promise(function (r) { setTimeout(r, 3); }); // faster than the 20ms decode
            }
            await new Promise(function (r) { setTimeout(r, 200); }); // let everything settle

            assertTrue(decodeCalls.length < 6, 'fewer decode calls than requests — intermediate frames were coalesced, not all individually decoded (got ' + decodeCalls.length + ' calls: ' + JSON.stringify(decodeCalls) + ')');
            assertTrue(slowState.currentFrame > 0, 'still advanced forward from frame 0 (got ' + slowState.currentFrame + ')');
        });
    });

    // A browser's player can give up on a video whose file is fine and whose frames
    // decode (H.264 with open GOPs, in real videos: tests/e2e/playback-video-gives-up.mjs).
    describe('VideoController - a <video> that gives up', function () {
        var state, ctrl, told, sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

        /** Two cameras, both decodable frame by frame; `dead[i]` says that camera's <video> has given up. */
        var dead;
        beforeEach(function () {
            dead = [false, false];
            told = [];
            state = createTestState(2, 100);
            state.fps = 100;
            state.views.forEach(function (v, i) {
                v.decoder._mbBackend = {};
                v.decoder._readWatch = { check: function () { return Promise.resolve(true); } };
                v.decoder.playbackVideoDead = function () { return dead[i]; };
                v.decoder.decoded = [];
                v.decoder.getFrame = function (f) { this.decoded.push(f); return Promise.resolve(this._mockCanvas); };
            });
            ctrl = new VideoController(state, {
                drawOverlays: function () {}, updateSeekbar: function () {},
            });
        });

        /** Hear what the app would say, for the length of `fn`. */
        async function listening(fn) {
            var V = await import('../loading/video.js?v=00293feadf57');
            V.setVideoDiedListener(function (views, playsOn) { told.push([views.map(function (v) { return v.name; }), playsOn]); });
            try { await fn(); } finally { V.setVideoDiedListener(null); ctrl.stopPlayback(); }
        }
        var listened = function (name, fn) { it(name, function () { return listening(fn); }); };

        listened('at the start: plays on by decoding frames, in every camera, and names the one', async function () {
            dead[1] = true;
            state.currentFrame = 30;
            ctrl.startPlayback();
            await sleep(300);
            assertTrue(state.isPlaying, 'still playing');
            assertTrue(state.currentFrame > 32, 'the frame moves on (at ' + state.currentFrame + ')');
            state.views.forEach(function (v, i) {
                assertFalse(v.decoder.playingNative, 'camera ' + i + "'s <video> is not playing");
                assertTrue(v.decoder.decoded.length > 2 && v.decoder.decoded[0] >= 30, 'camera ' + i + ' shows decoded frames from there on');
            });
            assertDeepEqual(state.views[0].decoder.decoded, state.views[1].decoder.decoded, 'both cameras show the same frames');
            assertDeepEqual(told, [[[state.views[1].name], true]], 'told once: which one, and that playback goes on');
            ctrl.stopPlayback();
            var at = state.currentFrame;
            await sleep(60);
            assertEqual(state.currentFrame, at, 'and it stops when told to');
        });

        listened('midway: plays on from the frame on screen', async function () {
            state.currentFrame = 40;
            ctrl.startPlayback();
            await sleep(50);
            assertTrue(state.views[0].decoder.playingNative, 'the <video>s play at first');
            state.currentFrame = 50;
            dead[0] = true;
            await sleep(300);
            assertTrue(state.isPlaying && state.currentFrame > 52, 'goes on (at ' + state.currentFrame + ')');
            assertTrue(state.views[1].decoder.decoded[0] >= 50, 'from frame 50 or after, not from the start');
            assertFalse(state.views[1].decoder.playingNative, "the other camera's <video> stopped too: they stay together");
            assertEqual(told.length, 1, 'told once');
        });

        listened('the next Play tries the <video>s again', async function () {
            dead[1] = true;
            ctrl.startPlayback();
            await sleep(60);
            ctrl.stopPlayback();
            dead[1] = false;
            ctrl.startPlayback();
            await sleep(30);
            assertTrue(state.views[0].decoder.playingNative && state.views[1].decoder.playingNative, 'both play on their <video>');
            assertEqual(told.length, 1, 'nothing more to say');
        });

        listened("when its file can't be read: pauses, and leaves the saying to the file's own message", async function () {
            dead[1] = true;
            state.views[1].decoder._readWatch.check = function () { return Promise.resolve(false); };
            ctrl.startPlayback();
            await sleep(30);
            assertFalse(state.isPlaying, 'paused');
            assertEqual(told.length, 0);
        });

        listened('with no other way to decode that video: pauses, and says so', async function () {
            dead[0] = true;
            state.views[0].decoder._mbBackend = null;
            ctrl.startPlayback();
            await sleep(30);
            assertFalse(state.isPlaying, 'paused');
            assertDeepEqual(told, [[[state.views[0].name], false]]);
        });

        listened('paused while its file is being asked: stays paused', async function () {
            dead[1] = true;
            var answer;
            state.views[1].decoder._readWatch.check = function () { return new Promise(function (r) { answer = r; }); };
            ctrl.startPlayback();
            await sleep(20);
            ctrl.stopPlayback();
            answer(true);
            await sleep(30);
            assertFalse(state.isPlaying);
            assertEqual(told.length, 0);
        });

        it('the status line names the cameras, and says whether playback goes on', async function () {
            var text = (await import('../ui/video-read-status.js?v=00293feadf57')).videoDiedText;
            var v = ['a', 'b', 'c', 'd', 'e'].map(function (n) { return { name: n }; });
            assertTrue(/can't play a's video from here.*frame by frame/.test(text([v[0]], true)), text([v[0]], true));
            assertTrue(/the videos of a, b, c and 2 more from here.*frame by frame/.test(text(v, true)), text(v, true));
            assertTrue(/b's video from here, so playback stopped/.test(text([v[1]], false)), text([v[1]], false));
        });

        it('playbackVideoDead: an error, or a seek that ended elsewhere', async function () {
            var Decoder = (await import('../loading/video.js?v=00293feadf57')).OnDemandVideoDecoder;
            var d = new Decoder({});
            d._fps = 30;
            d.samples = new Array(120);
            var is = function (el, at) { d._videoEl = el; return d.playbackVideoDead(at); };
            assertFalse(is(null), 'no <video>');
            assertTrue(is({ error: { code: 3 }, currentTime: 0 }), 'a decode error');
            assertFalse(is({ error: { code: 2 }, currentTime: 0 }, 30), "a failed read is the file's own case");
            assertFalse(is({ error: null, seeking: false, currentTime: 1 }, 30), 'on the frame');
            assertFalse(is({ error: null, seeking: false, currentTime: 30.5 / 30 }, 30), "on the frame's middle");
            assertTrue(is({ error: null, seeking: false, ended: true, currentTime: 4 }, 30), 'sent to 1 s, at the end of the video');
            assertFalse(is({ error: null, seeking: true, currentTime: 1 }, 30), 'still on its way');
            assertFalse(is({ error: null, seeking: false, ended: true, currentTime: 4 }, 130), "a frame past this camera's end");
            assertTrue(is({ error: null, seeking: false, ended: true, currentTime: 1 }, 30), 'at the end, and currentTime does not say so yet');
            assertFalse(is({ error: null, seeking: false, ended: true, currentTime: 4 }, 119), 'sent to the last frame');
            assertFalse(is({ error: null, ended: true, currentTime: 4 }), 'while playing only an error tells: another frame rate ends early');
        });
    });

    describe('VideoController - Playback', function () {
        var state, ctrl, playbackState;

        beforeEach(function () {
            playbackState = null;
            state = createTestState(2, 100);
            ctrl = new VideoController(state, {
                onPlaybackStateChange: function (isPlaying) { playbackState = isPlaying; },
                drawOverlays: function () {},
                updateSeekbar: function () {},
            });
        });

        it('togglePlayback starts playback when stopped', function () {
            assertFalse(state.isPlaying);
            ctrl.togglePlayback();
            assertTrue(state.isPlaying, 'Should be playing after toggle');
            assertTrue(playbackState, 'Callback should report playing');
            ctrl.stopPlayback(); // cleanup
        });

        it('togglePlayback stops playback when playing', function () {
            ctrl.startPlayback();
            assertTrue(state.isPlaying);
            ctrl.togglePlayback();
            assertFalse(state.isPlaying, 'Should be stopped after toggle');
            assertFalse(playbackState, 'Callback should report stopped');
        });

        it('startPlayback does nothing if already playing', function () {
            ctrl.startPlayback();
            assertTrue(state.isPlaying);
            ctrl.startPlayback(); // should not error
            assertTrue(state.isPlaying);
            ctrl.stopPlayback();
        });

        it('startPlayback calls playNative on decoders', async function () {
            ctrl.startPlayback();
            // play() now starts only AFTER the pre-play seek settles (async), so
            // flush microtasks/timers before asserting (issue #115 followup).
            await new Promise(function (r) { setTimeout(r, 0); });
            for (var i = 0; i < state.views.length; i++) {
                assertTrue(state.views[i].decoder.playingNative,
                    'Decoder ' + i + ' should be playing');
            }
            ctrl.stopPlayback();
        });

        it('stopPlayback calls pauseNative on decoders', function () {
            ctrl.startPlayback();
            ctrl.stopPlayback();
            for (var i = 0; i < state.views.length; i++) {
                assertTrue(state.views[i].decoder.pausedNative,
                    'Decoder ' + i + ' should be paused');
            }
        });

        it('pausePlayback stops and re-decodes the frame it stopped on (no forward step)', async function () {
            var overlaid = [];
            ctrl.callbacks.drawOverlays = function (f) { overlaid.push(f); };
            ctrl.startPlayback();
            await new Promise(function (r) { setTimeout(r, 0); });
            state.views.forEach(function (v) { v.decoder.lastSeekedFrame = null; });
            state.currentFrame = 10;
            ctrl.pausePlayback();
            await new Promise(function (r) { setTimeout(r, 0); });   // seekToFrame is async
            assertFalse(state.isPlaying, 'paused');
            assertEqual(state.currentFrame, 10, 'rests on the frame playback stopped on — no +1 step');
            state.views.forEach(function (v, i) {
                assertEqual(v.decoder.lastSeekedFrame, 10, 'view ' + i + ' re-decoded frame 10 via getFrame');
            });
            assertEqual(overlaid[overlaid.length - 1], 10, 'overlay redrawn at the same frame after the re-decode');
        });

        it('pausePlayback at the last frame stays on the last frame', async function () {
            ctrl.startPlayback();
            await new Promise(function (r) { setTimeout(r, 0); });
            state.currentFrame = state.totalFrames - 1;   // 99
            ctrl.pausePlayback();
            await new Promise(function (r) { setTimeout(r, 0); });
            assertEqual(state.currentFrame, state.totalFrames - 1, 'stays on the last frame');
        });

        it('pausePlayback does not re-decode when not playing', async function () {
            state.currentFrame = 20;
            assertFalse(state.isPlaying);
            ctrl.pausePlayback();   // wasPlaying false → stop only
            await new Promise(function (r) { setTimeout(r, 0); });
            assertEqual(state.currentFrame, 20, 'frame unchanged when already paused');
            state.views.forEach(function (v, i) {
                assertEqual(v.decoder.lastSeekedFrame, null, 'view ' + i + ' not re-decoded');
            });
        });

        it('stopPlayback cancels animation frame', async function () {
            ctrl.startPlayback();
            // the rAF loop now starts after the pre-play seek settles (async).
            await new Promise(function (r) { setTimeout(r, 0); });
            assertNotNull(ctrl._playRAF, 'Should have RAF handle');
            ctrl.stopPlayback();
            // _playRAF should be cleared
            assertTrue(ctrl._playRAF === null || ctrl._playRAF === undefined,
                'RAF handle should be cleared');
        });
    });

    describe('VideoController - Zoom', function () {
        var state, ctrl;

        beforeEach(function () {
            state = createTestState(2, 100);
            ctrl = new VideoController(state, {});
        });

        it('initZoom sets default zoom state', function () {
            var view = state.views[0];
            ctrl.initZoom(view);
            assertNotNull(view.zoom);
            assertEqual(view.zoom.scale, 1.0);
            assertEqual(view.zoom.offsetX, 0);
            assertEqual(view.zoom.offsetY, 0);
        });

        it('zoomVideo changes scale', function () {
            var view = state.views[0];
            ctrl.initZoom(view);
            ctrl.zoomVideo(view, 2.0);
            assertEqual(view.zoom.scale, 2.0);
        });

        it('zoomVideo clamps scale to range [0.25, 10]', function () {
            var view = state.views[0];
            ctrl.initZoom(view);
            ctrl.zoomVideo(view, 100); // would be 100x
            assertEqual(view.zoom.scale, 10, 'Should clamp to 10');
            ctrl.zoomVideo(view, 0.001); // would be 0.01
            assertTrue(view.zoom.scale >= 0.25, 'Should not go below 0.25');
        });

        it('resetZoom restores default', function () {
            var view = state.views[0];
            ctrl.initZoom(view);
            ctrl.zoomVideo(view, 3.0);
            ctrl.resetZoom(view);
            assertEqual(view.zoom.scale, 1.0);
            assertEqual(view.zoom.offsetX, 0);
            assertEqual(view.zoom.offsetY, 0);
        });

        it('zoomAllVideos applies to all views', function () {
            ctrl.initZoom(state.views[0]);
            ctrl.initZoom(state.views[1]);
            ctrl.zoomAllVideos(2.0);
            for (var i = 0; i < state.views.length; i++) {
                assertEqual(state.views[i].zoom.scale, 2.0,
                    'View ' + i + ' should be at 2x zoom');
            }
        });

        it('resetAllZoom resets all views', function () {
            ctrl.initZoom(state.views[0]);
            ctrl.initZoom(state.views[1]);
            ctrl.zoomAllVideos(3.0);
            ctrl.resetAllZoom();
            for (var i = 0; i < state.views.length; i++) {
                assertEqual(state.views[i].zoom.scale, 1.0,
                    'View ' + i + ' should be at 1x zoom');
            }
        });

        it('zoomVideo with cursor position adjusts offset', function () {
            var view = state.views[0];
            ctrl.initZoom(view);
            // Zoom in at position (100, 100) by 2x
            ctrl.zoomVideo(view, 2.0, 100, 100);
            assertEqual(view.zoom.scale, 2.0);
            // Offset should be adjusted so (100,100) stays in place
            // At 1x with offset 0: content point = (100, 100)
            // At 2x: offset should be 100 - 100*2 = -100
            assertEqual(view.zoom.offsetX, -100);
            assertEqual(view.zoom.offsetY, -100);
        });
    });

    // View ▸ Native Resolution (Shift+0) and the snap to it. The pixel-exact
    // behaviour needs real layout and a real compositor, so it is pinned by
    // tests/e2e/native-resolution-zoom.mjs; these cover the pure rule and the
    // no-layout fallbacks.
    describe('VideoController - Native resolution (1:1)', function () {
        var state, ctrl;

        beforeEach(function () {
            state = createTestState(2, 100);
            ctrl = new VideoController(state, {});
        });

        it('snapZoomToNative lands a step that crosses 1:1 on it, from either side', function () {
            var up = snapZoomToNative(1.40, 1.54, 1.5);
            assertTrue(up.snapped, 'zoom in through 1:1 snaps');
            assertEqual(up.scale, 1.5);
            var down = snapZoomToNative(1.60, 1.45, 1.5);
            assertTrue(down.snapped, 'zoom out through 1:1 snaps');
            assertEqual(down.scale, 1.5);
        });

        it('snapZoomToNative lands a step that ends just short of 1:1 on it', function () {
            var s = snapZoomToNative(1.30, 1.5 * (1 - NATIVE_SNAP_TOL / 2), 1.5);
            assertTrue(s.snapped, 'within the tolerance');
            assertEqual(s.scale, 1.5);
        });

        it('snapZoomToNative leaves other steps alone', function () {
            var s = snapZoomToNative(1.0, 1.1, 1.5);
            assertFalse(s.snapped);
            assertEqual(s.scale, 1.1);
            var n = snapZoomToNative(1.0, 1.1, null);
            assertFalse(n.snapped, 'no 1:1 scale known → no snap');
            assertEqual(n.scale, 1.1);
        });

        it('snapZoomToNative does not pull a step that STARTS on 1:1 back to it', function () {
            var s = snapZoomToNative(1.5, 1.5 * 1.1, 1.5);
            assertFalse(s.snapped, 'leaving 1:1 is not a crossing');
            assertEqual(s.scale, 1.5 * 1.1);
            var t = snapZoomToNative(1.5, 1.5 * 1.01, 1.5);
            assertFalse(t.snapped, 'not even a small step');
        });

        it('zoomPercentLabel reads the zoom as a percentage of 1:1', function () {
            assertEqual(zoomPercentLabel(1.5, 1.5, true), '100%', 'at 1:1');
            assertEqual(zoomPercentLabel(1.875, 1.5, false), '125%');
            assertEqual(zoomPercentLabel(0.75, 1.5, false), '50%');
            assertEqual(zoomPercentLabel(15, 1.5, false), '1000%');
            assertEqual(zoomPercentLabel(2, null, false), 'Zoomed', 'no 1:1 scale known');
        });

        it('zoomPercentLabel never reads "100%" for a view that is not exactly at 1:1', function () {
            assertEqual(zoomPercentLabel(1.497, 1.5, false), '99.8%', 'just under');
            assertEqual(zoomPercentLabel(1.5 * 1.003, 1.5, false), '100.3%', 'just over');
            assertEqual(zoomPercentLabel(1.5 * 0.9999, 1.5, false), '≈100%', 'a hair under');
            assertEqual(zoomPercentLabel(1.5, 1.5, false), '≈100%', 'the 1:1 scale, but not held at 1:1');
        });

        it('the badge presets are 50 / 100 / 150 / 200 % of 1:1', function () {
            assertEqual(JSON.stringify(ZOOM_PRESET_PERCENTS), JSON.stringify([50, 100, 150, 200]));
        });

        it('zoomRatioLabel gives screen:video pixels in lowest terms', function () {
            assertEqual(zoomRatioLabel(50), '1:2');
            assertEqual(zoomRatioLabel(100), '1:1');
            assertEqual(zoomRatioLabel(150), '3:2');
            assertEqual(zoomRatioLabel(200), '2:1');
            assertEqual(zoomRatioLabel(125), '5:4');
            assertEqual(zoomRatioLabel(300), '3:1');
        });

        it('without layout, setZoomPercent does nothing and zoomPercent is null', function () {
            var view = state.views[0];
            ctrl.initZoom(view);
            assertFalse(ctrl.setZoomPercent(view, 150), 'no 1:1 scale → no preset');
            assertEqual(view.zoom.scale, 1.0, 'scale untouched');
            assertNull(ctrl.zoomPercent(view));
            assertFalse(ctrl.setZoomPercent(view, 0), 'a non-positive percentage is refused');
        });

        it('nativeZoomScales is null for a canvas that is not laid out', function () {
            assertNull(ctrl.nativeZoomScales(state.views[0]), 'detached canvas');
            assertNull(ctrl.nativeZoomScales({ videoWidth: 640, videoHeight: 480 }), 'no canvas');
        });

        it('without layout, zoomVideo never snaps and setNativeResolution is a no-op', function () {
            var view = state.views[0];
            ctrl.initZoom(view);
            assertFalse(ctrl.zoomVideo(view, 2.0), 'no snap');
            assertFalse(!!view.zoom.native);
            assertFalse(ctrl.setNativeResolution(true), 'no laid-out view → not on');
            assertFalse(!!state.nativeResolution);
        });

        it('initZoom seeds the 1:1 flag from state.nativeResolution', function () {
            state.nativeResolution = true;
            ctrl.initZoom(state.views[0]);
            assertTrue(state.views[0].zoom.native, 'a pane rebuild keeps 1:1');
            state.nativeResolution = false;
            ctrl.initZoom(state.views[1]);
            assertFalse(state.views[1].zoom.native);
        });

        it('_rotatedBBox takes a separate vertical scale (90° swaps it into the width)', function () {
            var b0 = ctrl._rotatedBBox(100, 50, 2, 0, 3);
            assertEqual(b0.width, 200);
            assertEqual(b0.height, 150);
            var b90 = ctrl._rotatedBBox(100, 50, 2, 90, 3);
            assertEqual(b90.width, 150, 'height × scaleY becomes the width');
            assertEqual(b90.height, 200);
            var same = ctrl._rotatedBBox(100, 50, 2, 90);
            assertEqual(same.width, 100, 'scaleY defaults to scale');
        });
    });

    // Only the views on screen are decoded and played (`callbacks.isViewShown`,
    // which the app feeds `isViewDocked`): with one camera solo'd out of 17,
    // the other 16 used to decode every step and play during playback.
    describe('VideoController - Only shown views (isViewShown)', function () {
        var state, ctrl, shown;

        beforeEach(function () {
            state = createTestState(3, 100);
            shown = { cam0: false, cam1: true, cam2: false };
            ctrl = new VideoController(state, {
                drawOverlays: function () {},
                updateSeekbar: function () {},
                isViewShown: function (v) { return !!shown[v.name]; },
            });
        });

        it('seekToFrame decodes the shown views only', async function () {
            await ctrl.seekToFrame(42);
            assertEqual(state.views[1].decoder.lastSeekedFrame, 42, 'shown cam1 decoded');
            assertEqual(state.views[0].decoder.lastSeekedFrame, null, 'hidden cam0 not decoded');
            assertEqual(state.views[2].decoder.lastSeekedFrame, null, 'hidden cam2 not decoded');
            assertEqual(state.currentFrame, 42);
        });

        it('with no view shown, seekToFrame decodes every view (as without the callback)', async function () {
            shown = {};
            await ctrl.seekToFrame(7);
            for (var i = 0; i < state.views.length; i++) {
                assertEqual(state.views[i].decoder.lastSeekedFrame, 7, 'view ' + i + ' decoded');
            }
        });

        it('startPlayback plays the shown views only', async function () {
            ctrl.startPlayback();
            await new Promise(function (r) { setTimeout(r, 0); });
            assertTrue(state.views[1].decoder.playingNative, 'shown cam1 plays');
            assertFalse(state.views[0].decoder.playingNative, 'hidden cam0 does not play');
            assertFalse(state.views[2].decoder.playingNative, 'hidden cam2 does not play');
            ctrl.stopPlayback();
        });

        it('a change of shown views during playback restarts it on the new views', async function () {
            ctrl.startPlayback();
            await new Promise(function (r) { setTimeout(r, 0); });
            assertTrue(state.views[1].decoder.playingNative, 'cam1 plays first');
            shown = { cam0: false, cam1: false, cam2: true };   // the solo view switched
            for (var i = 0; i < 20 && !state.views[2].decoder.playingNative; i++) {
                await new Promise(function (r) { setTimeout(r, 20); });
            }
            assertTrue(state.isPlaying, 'still playing after the switch');
            assertTrue(state.views[2].decoder.playingNative, 'newly shown cam2 plays');
            assertFalse(state.views[1].decoder.playingNative, 'no-longer-shown cam1 is paused');
            ctrl.stopPlayback();
        });

        it('a view that goes off screen has its decoded frames released; a shown one keeps them', async function () {
            var released = [0, 0, 0];
            state.views.forEach(function (v, i) { v.decoder.releaseFrames = function () { released[i]++; }; });
            await ctrl.seekToFrame(5);                       // cam1 shown
            assertEqual(released.join(), '0,0,0', 'nothing released while the shown set is unchanged');
            shown = { cam0: false, cam1: false, cam2: true };   // the solo view switched to cam2
            await ctrl.seekToFrame(6);
            assertEqual(released[1], 1, 'cam1, no longer shown, released its frames');
            assertEqual(released[2], 0, 'cam2, now shown, keeps its frames');
            assertEqual(released[0], 0, 'cam0, never shown, untouched');
            await ctrl.seekToFrame(7);
            assertEqual(released[1], 1, 'released once, on the transition — not on every step');
        });

        it('a decoder reused by a shown view is not released (decoders are pooled across sessions)', async function () {
            var released = 0;
            var shared = state.views[1].decoder;
            shared.releaseFrames = function () { released++; };
            await ctrl.seekToFrame(5);                       // cam1 (shared decoder) shown
            // A session switch: new view objects, cam2 now holds the same decoder.
            state.views[2].decoder = shared;
            shown = { cam0: false, cam1: false, cam2: true };
            await ctrl.seekToFrame(6);
            assertEqual(released, 0, 'the shared decoder is still shown through cam2, so it keeps its frames');
        });

        it('pausePlayback re-decodes the shown views only', async function () {
            ctrl.startPlayback();
            await new Promise(function (r) { setTimeout(r, 0); });
            state.views.forEach(function (v) { v.decoder.lastSeekedFrame = null; });
            state.currentFrame = 10;
            ctrl.pausePlayback();
            await new Promise(function (r) { setTimeout(r, 0); });
            assertEqual(state.views[1].decoder.lastSeekedFrame, 10, 'shown cam1 re-decoded');
            assertEqual(state.views[0].decoder.lastSeekedFrame, null, 'hidden cam0 not re-decoded');
        });
    });

    // Decoded-frame cache budget: every decoder used to cache a fixed 60
    // frames, ~8 GB of ImageBitmaps on 17 cameras at 1680x1200, and Chrome then
    // garbage-collected most of the time. The shown views now share a budget.
    describe('VideoController - decoded-frame cache budget', function () {
        var FRAME_1680 = 1680 * 1200 * 4, FRAME_1280 = 1280 * 1024 * 4, FRAME_640 = 640 * 480 * 4;
        function times(n, v) { var a = []; for (var i = 0; i < n; i++) a.push(v); return a; }

        it('frameCacheFrames splits a budget across views, within [MIN, MAX]', function () {
            assertEqual(frameCacheFrames(2560, times(17, FRAME_1680)), 19, '17 cameras at 1680x1200 in 2560 MB');
            assertEqual(frameCacheFrames(2560, times(1, FRAME_1680)), FRAME_CACHE_MAX, 'one camera: capped at the old 60');
            assertEqual(frameCacheFrames(2560, times(8, FRAME_1280)), FRAME_CACHE_MAX, '8 cameras at 1280x1024: still 60 (unchanged)');
            assertEqual(frameCacheFrames(2560, times(60, FRAME_1680)), FRAME_CACHE_MIN, 'so many cameras the share is tiny: the floor');
            assertEqual(frameCacheFrames(2560, []), FRAME_CACHE_MAX, 'no frame sizes known: the old 60');
            assertEqual(FRAME_CACHE_MAX, 60);
            assertEqual(FRAME_CACHE_MIN, 12);
        });

        function spySizes(state) {
            var sizes = {};
            state.views.forEach(function (v) { v.decoder.setCacheSize = function (n) { sizes[v.name] = n; }; });
            return sizes;
        }
        async function withBudget(mb, fn) {
            var saved = window.LUCID_FRAME_CACHE_MB;
            window.LUCID_FRAME_CACHE_MB = mb;
            try { await fn(); } finally { window.LUCID_FRAME_CACHE_MB = saved; }
        }

        it('sizes every shown view from the budget, and re-sizes when the shown set changes', async function () {
            // 60 MB over three 640x480 views (1.17 MB a frame): 17 each; over one: 51.
            await withBudget(60, async function () {
                var state = createTestState(3, 100);
                var sizes = spySizes(state);
                var shown = { cam0: true, cam1: true, cam2: true };
                var ctrl = new VideoController(state, {
                    drawOverlays: function () {}, updateSeekbar: function () {},
                    isViewShown: function (v) { return !!shown[v.name]; },
                });
                await ctrl.seekToFrame(1);
                assertEqual(JSON.stringify(sizes), JSON.stringify({ cam0: 17, cam1: 17, cam2: 17 }), 'grid: 17 each');
                assertEqual(Math.floor(60 * 1048576 / (3 * FRAME_640)), 17, 'arithmetic of the expectation');
                shown = { cam1: true };
                await ctrl.seekToFrame(2);
                assertEqual(sizes.cam1, 51, 'solo: the shown view gets the whole budget');
                assertEqual(sizes.cam0, 17, 'hidden: the all-views share (the export preview decodes every view)');
                assertEqual(sizes.cam2, 17, 'hidden: the all-views share');
                for (var k in sizes) delete sizes[k];
                await ctrl.seekToFrame(3);
                assertEqual(Object.keys(sizes).length, 0, 'unchanged shown set: no re-sizing on every step');
            });
        });

        it('applies without an isViewShown callback (every view counts as shown)', async function () {
            await withBudget(60, async function () {
                var state = createTestState(3, 100);
                var sizes = spySizes(state);
                var ctrl = new VideoController(state, { drawOverlays: function () {}, updateSeekbar: function () {} });
                await ctrl.seekToFrame(1);
                assertEqual(JSON.stringify(sizes), JSON.stringify({ cam0: 17, cam1: 17, cam2: 17 }));
            });
        });

        it('startPlayback releases every view\'s cached frames', async function () {
            var state = createTestState(2, 100);
            var released = [0, 0];
            state.views.forEach(function (v, i) { v.decoder.releaseFrames = function () { released[i]++; }; });
            var ctrl = new VideoController(state, { drawOverlays: function () {}, updateSeekbar: function () {} });
            ctrl.startPlayback();
            assertEqual(released.join(), '1,1', 'each decoder released once at playback start');
            ctrl.stopPlayback();
        });

        it('OnDemandVideoDecoder.setCacheSize evicts down to the new size, farthest from the last step first', function () {
            var dec = new OnDemandVideoDecoder({ cacheSize: 60 });
            var closed = [];
            var cache = new Map();
            for (var f = 0; f < 30; f++) {
                (function (k) { cache.set(k, { close: function () { closed.push(k); } }); })(f);
            }
            dec._mbBackend = { cache: cache, cacheSize: 60 };
            dec._lastStepFrame = 20;
            dec.setCacheSize(10);
            assertEqual(dec.cacheSize, 10, 'decoder cacheSize');
            assertEqual(dec._mbBackend.cacheSize, 10, 'backend cacheSize');
            assertEqual(cache.size, 10, 'cache trimmed to 10');
            assertTrue(cache.has(20), 'the current frame is kept');
            cache.forEach(function (_, k) { assertTrue(Math.abs(k - 20) <= 5, 'kept frame ' + k + ' is near the current one'); });
            assertEqual(closed.length, 20, 'every evicted bitmap was closed');
            dec.setCacheSize(40);
            assertEqual(cache.size, 10, 'growing evicts nothing');
            assertEqual(dec._mbBackend.cacheSize, 40);
        });
    });

    describe('VideoController - Views without decoders', function () {
        it('seekToFrame skips views without decoder', async function () {
            var state = createTestState(1, 100);
            // Add a view with no decoder
            state.views.push({
                name: 'empty',
                decoder: null,
                canvas: createMockCanvas(),
                ctx: createMockCanvas().getContext('2d'),
                overlayCanvas: createMockCanvas(),
                overlayCtx: createMockCanvas().getContext('2d'),
            });

            var ctrl = new VideoController(state, {});
            // Should not throw
            await ctrl.seekToFrame(10);
            assertEqual(state.currentFrame, 10);
        });
    });

})();
