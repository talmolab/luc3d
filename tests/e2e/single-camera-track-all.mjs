/**
 * single-camera-track-all.mjs — Track All and the ID-switch checks on a
 * SINGLE-CAMERA session, in the real app (pose/single-camera-tracking.js,
 * pose/sleap-tracker.js, ui/id-switch-modal.js).
 *
 * The fixture is what File ▸ Load SLP makes of a one-video SLEAP predictions
 * file: one placeholder camera, every detection unlinked, on fragmented
 * tracklets. Three mouse-shaped animals of different size, 75 s at 30 fps;
 * animals 0 and 1 meet every 10 s. Asserted:
 *  1. The Track All button runs SLEAP's tracker (one track per animal across all
 *     the input's tracklet breaks), says so, colours by ID, marks the project
 *     dirty, turns node trails on at ¼ s (as after a multi-camera Track All),
 *     and says the body-size check is not run automatically on one camera
 *     (it is optional there; the menu runs it — see 3).
 *  2. Track Frame and Track Frame Range (the call and its dialog) refuse on one
 *     camera, saying why — not asking for a calibration — and change nothing.
 *  3. A swap planted in the tracks (animals 0 and 1 exchanged for the last 26%)
 *     is found by Tracks ▸ Check ID Switches (Body Size) as a row; Fix switch
 *     names the TRACKS in its dialog and puts every detection back on its
 *     animal's track; Undo plants the swap back exactly. The row's window (its
 *     landing frame, progress bar and where Fix takes the current frame as the
 *     boundary) reaches 2 s either side of the close spell on one camera.
 *  4. Where to look: Track All leaves candidate moments on the session, and the
 *     coat-brightness check (what Tracks ▸ Check ID Switches (Coat Brightness)
 *     runs; here with a stand-in sampler — the coats differ) tests them. A swap
 *     planted while the two animals are far apart, with a candidate moment
 *     there, gets a row AT the moment, saying why it was looked at — which
 *     survives the saved checklist (metadata.lucid.idSwitchReview) — on top of
 *     the encounter rows, which are what they were without it.
 *     Its progress dialog has no sample-crop square: that is the image
 *     check's, and this check cuts no crops (it showed an empty black one).
 *  5. A swap planted at a contact, which both the (label-free) size check and the
 *     coat-brightness check find, is ONE "Both" row on the size result (violet +
 *     amber), and its ticks are on the seekbar.
 *  6. The single-camera options (`skipEmpty`, `clearestEndLeads`) are the
 *     coat-brightness check's: the label-free size and image checks (stand-in
 *     embedder) take none of them.
 *  6b. The image check uses the image model package the session chose
 *     (`session.imageModel`), not the built-in model, although on one camera it
 *     reads a stand-in session: the embedder is handed the package, the result
 *     names it and flags at its threshold, and the progress dialog names it. (A
 *     tiny folder package; the injected embedder stands in for its weights.)
 *  7. Duplicate removal is offered in the Tracking Wizard, off by default (box
 *     IoU 0.5, OKS 0.6); switched on, Track All leaves a planted partial copy of
 *     an animal without a track and says so, and every animal keeps its track.
 *  7b. The Wizard's detection filters apply on one camera: at Min visible nodes
 *     12 the Wizard counts the one detection with 11 nodes, and Track All leaves
 *     it without a track, saying so in the status and the summary box (as
 *     filtered, not as a duplicate).
 *  7c. The Instances tab's Ungrouped table shows each instance's mean node
 *     score under its instance score (a missing node counts as 0; "-" without
 *     node scores), explained on the "Score / Node" header
 *     (tests/e2e/info-panel-instance-tables.mjs checks the table fits).
 *  8. The review list: a lone animal hopping onto the tracks of SLEAP's copies of
 *     itself (a second animal elsewhere, a third entering later) leaves places
 *     to review: the status counts them, the ID Switches tab lists them as grey
 *     rows saying why ("a lone animal's track changes"), the summary box counts
 *     them and makes reviewing the next step; Fix on a review row swaps from the
 *     frame you are on to the end of the video, between two tracks picked in the
 *     dialog (three tracks here), and Esc cancels it; the fixed row offers Fix
 *     again…, which from a frame past its own window (before the next place)
 *     swaps back, leaving only the stretch between the two fixes swapped.
 *  9. The review list starts with a check row where every animal is first in
 *     view ("every animal first in view: note who is who") and ends with one at
 *     the last tracked frame ("the end of the tracking: check who is who"); on a
 *     place, "◂ Earlier encounter" goes
 *     to 1 s before the pair's close encounters before it, latest first, then says
 *     there is none; after it the place's Fix may start before the place (and
 *     the dialog says why), without it a frame before the place still falls back
 *     to just after it.
 * 10. With a review list, the image check embeds every image sample and
 *     pre-judges each row (pose/image-prejudge.js): "images: look right" /
 *     "look swapped" on the rows and a count under the list (the end-of-tracking
 *     row is left out: nothing follows it; so is the row where every animal is
 *     first in view: a look at who is who, not a suspected swap). With the built-in
 *     model there is no gate (look-alikes are "unsure") and a "How to train
 *     one…" prompt opens the image model dialog on its training steps, and Esc
 *     closes it; with a model package, animals that look too alike get "can't
 *     tell these two apart" instead, and no prompt.
 * 11. A Fix on grouped detections, with a pair other than the row's picked in
 *     the dialog, one of the two out of sight by then: it swaps their tracks,
 *     every group follows (so does the saved file), the row shows as Fixed and
 *     ticked, and Undo restores tracks, identities, groups, row and tick. An
 *     identity on no track in the video is named as the reason a Fix can only
 *     swap identities.
 *  1b. Track All ends on the summary box, planned for one camera: it counts
 *     tracks, lists coat brightness / images / body size, recommends reviewing
 *     the list (here only its check rows where every animal is first in view
 *     and at the end) then saving, and
 *     never Triangulate All, has an Identities row per track, and the ID
 *     Switches tab reopens it.
 *
 * Run: node tests/e2e/single-camera-track-all.mjs
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import { answerTrackSetup } from './fixtures/track-setup.js';

let fails = 0;
const check = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) fails++; };

const server = await startServer();

let browser;
try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    const errs = [];
    page.on('pageerror', e => errs.push(String(e).slice(0, 300)));
    await answerTrackSetup(page, 3);   // Track All's first-run dialog: the animal count
    await page.goto(`${server.url}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state, { timeout: 20000 });

    await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js'); const AS = await import('/ui/app-state.js');
        const NODES = ['Nose', 'Ear_R', 'Ear_L', 'TTI', 'TailTip', 'Head', 'Trunk', 'Tail_0', 'Tail_1', 'Tail_2',
            'Shoulder_left', 'Shoulder_right', 'Haunch_left', 'Haunch_right', 'Neck'];
        const T = { Nose: [45, 0], Ear_R: [25, -11], Ear_L: [25, 11], Head: [30, 0], Neck: [20, 0], Trunk: [-5, 0], TTI: [-40, 0],
            Shoulder_left: [10, 12], Shoulder_right: [10, -12], Haunch_left: [-25, 15], Haunch_right: [-25, -15],
            Tail_0: [-65, 0], Tail_1: [-88, 0], Tail_2: [-110, 0], TailTip: [-132, 0] };
        const FPS = 30, FRAMES = 75 * FPS, SIZES = [0.5, 0.8, 1.0];
        let seed = 5; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const pose = (a, f) => {
            const t = f / FPS, phase = (t % 10) / 10;
            let cx, cy;
            if (a === 2) { cx = 520 + 40 * Math.sin(t / 3); cy = 380 + 30 * Math.cos(t / 4); }
            else { const d = 140 * Math.abs(Math.cos(Math.PI * phase)); cx = 280 + (a === 0 ? -d : d); cy = 200 + 20 * Math.sin(t + a); }
            const h = a === 2 ? t / 2 : (a === 0 ? 0 : Math.PI) + 0.3 * Math.sin(t), c = Math.cos(h), s = Math.sin(h);
            return NODES.map(n => { const [x, y] = T[n]; const X = x * SIZES[a], Y = y * SIZES[a]; return [cx + c * X - s * Y + (rnd() - 0.5), cy + s * X + c * Y + (rnd() - 0.5)]; });
        };
        const cam = new pd.Camera('mouse_video', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [640, 480]);
        const tracks = []; for (let i = 0; i < 60; i++) tracks.push('track_' + i);
        const s = new pd.Session([cam], new pd.Skeleton('mouse', NODES, []), tracks, 'one camera');
        for (let f = 0; f < FRAMES; f++) for (let a = 0; a < 3; a++) {
            s.addUnlinkedInstance(f, cam.name, new pd.Instance(pose(a, f), (3 * Math.floor(f / 120) + a) % 60, 'predicted', 0.9));
        }
        AS.state.sessions = [s]; AS.state.activeSessionIdx = 0; AS.state.session = s;
        AS.state.totalFrames = FRAMES; AS.state.currentFrame = 0; AS.state.views = []; AS.state.fps = FPS;
        if (AS.timeline) { AS.timeline.setTotalFrames(FRAMES); AS.timeline.setData(s); }
        // per frame: the track of animal 0, 1, 2 (instances are added in animal order)
        window.__tracks = () => {
            const S = AS.state.session, out = [];
            for (let f = 0; f < FRAMES; f++) out.push(S.frameGroups.get(f).getUnlinkedInstances('mouse_video').map(u => u.instance.trackIdx));
            return out;
        };
    });
    const status = () => page.evaluate(() => document.getElementById('statusText').textContent);

    console.log('\n1. Track All on one camera runs SLEAP\'s tracker');
    await page.evaluate(() => { window.__lucid.state.isDirty = false; });
    await page.click('#tbTrackAll');
    await page.waitForFunction(() => /ID-switch check|error/.test(document.getElementById('statusText').textContent), { timeout: 60000 });
    const st1 = await status();
    check(/^Tracked 3 animals across 2,250 frames with SLEAP's tracker/.test(st1) && /now coloring by ID/.test(st1),
        'status names SLEAP\'s tracker and the switch to Color: ID: ' + st1.slice(0, 90));
    const trails = await page.evaluate(() => window.__lucid.state.trailSeconds);
    check(trails === 0.25 && /node trails on \(¼ second\)/.test(st1), `node trails turned on at ¼ s, as after a multi-camera Track All (${trails}), and the status says so`);
    check(/ID-switch check \(body size\): not run automatically on one camera \(optional/.test(st1) && !/possible switch/.test(st1),
        'the automatic body-size check is not run on one camera, and the status says so');
    check(/ID-switch check \(coat brightness\): skipped — needs the session's videos to be loaded/.test(st1),
        'the automatic coat-brightness check runs instead (here skipped: no video in this fixture)');
    const tr = await page.evaluate(() => window.__tracks());
    const perAnimal = [0, 1, 2].map(a => new Set(tr.map(r => r[a])));
    check(perAnimal.every(x => x.size === 1) && new Set(perAnimal.map(x => [...x][0])).size === 3,
        'each animal on ONE track for all 75 s, across the input\'s 18 tracklet breaks');
    const info = await page.evaluate(() => {
        const S = window.__lucid.state.session;
        return { tracks: S.tracks.join(','), ids: S.identities.map(i => i.name).join(','), dirty: window.__lucid.state.isDirty };
    });
    check(info.tracks === 'track_0,track_1,track_2' && info.ids === 'id_0,id_1,id_2', `tracks and identities rewritten (${info.tracks} / ${info.ids})`);
    check(info.dirty === true, 'the project is marked dirty');

    console.log('\n1b. Track All ends on the summary box, planned for one camera');
    const box = await page.evaluate(() => {
        const o = document.getElementById('trackSummaryOverlay');
        if (!o) return null;
        return { text: o.textContent, stats: [...o.querySelectorAll('.track-summary-stat')].map(r => r.textContent),
                 checks: [...o.querySelectorAll('.track-summary-check')].map(r => r.getAttribute('data-cue') + ':' + r.className.replace(/.*\bis-/, '') + ':' + (r.title || '')),
                 primary: (o.querySelector('#trackSummaryPrimary') || {}).textContent, ids: o.querySelectorAll('.track-summary-id').length,
                 gallery: o.querySelectorAll('#identityGallery .identity-gallery-row').length };
    });
    check(!!box && /Track All finished/.test(box.text), 'the summary box opens after single-camera Track All');
    check(box && box.stats[0] === 'Tracks3for 3 animals' && box.ids === 3, `it counts the TRACKS, one per animal (${box && box.stats[0]}, ${box && box.ids} bars)`);
    check(box && box.checks.join('|').startsWith('brightness:skipped:') && /^image:off:/.test(box.checks[1]) && /^size:off:not run automatically on one camera — optional/.test(box.checks[2]),
        'its checks: coat brightness (skipped here: no video), images (not run), body size (not run on one camera, the reason on hover)');
    // the review list holds only its check rows here (no other place), so reviewing comes before saving
    const rows1 = await page.evaluate(() => window.__lucid.state.session._idSwitch.results.review.flags.map(m => [m.frame, m.look.join(), m.identityA, m.identityB].join(':')));
    check(rows1.join('|') === '0:videoStart:0:1|2249:videoEnd:0:1',
        `the review list holds only its check rows: where every animal is first in view (frame 0) and at the last tracked frame (${rows1.join(' | ')})`);
    check(box && !/Triangulate/.test(box.text) && box.primary === 'Review the list' && /File ▸ Save/.test(box.text),
        `no Triangulate All on one camera: review the list (its check rows), then save (primary "${box && box.primary}")`);
    check(box && box.gallery === 3, `the Identities section has a row per track (${box && box.gallery}), from the single-camera stand-in`);
    await page.click('#trackSummaryClose');
    const re = await page.evaluate(async () => {
        const b = document.getElementById('idSwitchTrackSummary');
        if (!b) return { button: false };
        b.click();
        const o = document.getElementById('trackSummaryOverlay');
        const out = { button: true, reopened: !!o, stats: o ? o.querySelector('.track-summary-stat').textContent : '' };
        if (o) document.getElementById('trackSummaryClose').click();
        return out;
    });
    check(re.button && re.reopened && re.stats === 'Tracks3for 3 animals', `the ID Switches tab reopens it (${JSON.stringify(re)})`);

    console.log('\n2. Track Frame and Track Frame Range refuse on one camera');
    await page.hover('#tbTrackAll');                  // Track ▾: its menu opens on hover (#395); "This frame" is in it
    await page.waitForTimeout(250);
    await page.click('#tbTrackFrame');
    check(/on a single camera use Track All/.test(await status()), 'Track Frame says to use Track All');
    const range = await page.evaluate(async () => { const t = await import('/pose/tracker.js'); return t.trackFrameRange(0, 300); });
    check(range.ok === false && /Track Frame Range is for multi-camera sessions/.test(await status()), 'Track Frame Range refuses, saying why');
    // Its dialog refuses the same way, before opening, and does not ask for a calibration (one camera needs none).
    await page.evaluate(() => { document.getElementById('statusText').textContent = ''; });
    const dlgOpened = await page.evaluate(async () => { const m = await import('/ui/track-range-modal.js');
        m.showTrackRangeModal({}); const el = document.querySelector('.track-range-modal'); if (el) el.closest('.multi-frame-modal-overlay').remove(); return !!el; });
    const rangeMsg = await status();
    check(!dlgOpened && /Track Frame Range is for multi-camera sessions/.test(rangeMsg) && !/calibration/i.test(rangeMsg),
        `…and so does its dialog, without asking for a calibration (opened ${dlgOpened}: ${rangeMsg.slice(0, 90)})`);
    check(JSON.stringify(await page.evaluate(() => window.__tracks())) === JSON.stringify(tr), '…and neither changed a track');

    console.log('\n3. A planted swap: found, fixed on the tracks, undone');
    const [t0, t1] = [tr[0][0], tr[0][1]];
    const planted = await page.evaluate(([t0, t1]) => {
        const S = window.__lucid.state.session;
        for (let f = 1655; f < 2250; f++) for (const u of S.frameGroups.get(f).getUnlinkedInstances('mouse_video')) {
            if (u.instance.trackIdx === t0) u.instance.trackIdx = t1; else if (u.instance.trackIdx === t1) u.instance.trackIdx = t0;
        }
        return window.__tracks();
    }, [t0, t1]);
    await page.click('#menuCheckSizeSwitches', { force: true }).catch(() => page.evaluate(() => document.getElementById('menuCheckSizeSwitches').click()));
    await page.waitForFunction(() => /Check ID Switches: /.test(document.getElementById('statusText').textContent), { timeout: 60000 });
    check(/Check ID Switches: 1 possible switch/.test(await status()), 'the size check finds one possible switch: ' + (await status()).slice(0, 80));
    const rowFrames = await page.evaluate(() => Array.from(document.querySelectorAll('#idSwitchPanel .id-switch-row:not(.cue-review)')).map(r => Number(r.dataset.frame)));
    const rowFrame = rowFrames.find(f => Math.abs(f - 1650) < 60);
    check(rowFrames.length === 1 && rowFrame != null, `its one row is at the planted encounter (rows at ${rowFrames.join(', ')})`);
    const rowSel = `#idSwitchPanel .id-switch-row[data-frame="${rowFrame}"]`;
    await page.click(rowSel + ' .id-switch-line1');
    const win = await page.evaluate((rf) => {
        const S = window.__lucid.state.session, m = S._idSwitch.results.size.flags.find(x => x.frame === rf);
        const row = document.querySelector(`#idSwitchPanel .id-switch-row[data-frame="${rf}"]`), bar = document.querySelector('#idSwitchPanel .id-switch-pbar');
        return { start: m.startFrame, go: Number(row.dataset.go), now: window.__lucid.state.currentFrame, fps: window.__lucid.state.fps || 30,
                 p0: bar && Number(bar.dataset.p0), p1: bar && Number(bar.dataset.p1), title: bar ? bar.getAttribute('title') : '' };
    }, rowFrame);
    check(win.go === Math.max(0, win.start - 2 * win.fps) && win.now === win.go && win.p0 === win.go && win.p1 === rowFrame + 2 * win.fps && /^2 s before/.test(win.title),
        `on one camera the row's window reaches 2 s either side: lands at ${win.go} (close ${win.start}–${rowFrame}), bar ${win.p0}–${win.p1}, "${win.title.slice(0, 40)}"`);
    const cur = rowFrame + Math.round(1.5 * win.fps);                   // 1.5 s after the close spell: outside a ±1 s window
    await page.evaluate(async (f) => { const I = await import('/pose/initialization.js'); I.navigateToFrame(f); }, cur);
    await page.click(rowSel + ' .id-switch-fix');
    const dlg = await page.evaluate(() => { const d = document.querySelector('.id-switch-fix-modal'); return d ? d.textContent : ''; });
    check(/\(their tracks\)/.test(dlg) && !/in every camera view/.test(dlg), 'the dialog says it swaps their tracks');
    check(new RegExp('Starts at frame ' + (cur + 1).toLocaleString('en-US') + ': the frame you are on').test(dlg),   // frames shown 1-based
        `the boundary is the current frame, 1.5 s after the close spell (inside the 2-s window): "${(dlg.match(/Starts at[^.]*\./) || [''])[0]}"`);
    await page.click('#idSwitchFixOk');
    const fixed = await page.evaluate(() => window.__tracks());
    let wrong = 0;
    for (let f = cur; f < 2250; f++) for (let a = 0; a < 3; a++) if (fixed[f][a] !== tr[f][a]) wrong++;
    check(wrong === 0, `after Fix every detection from the fix on is back on its animal's track (${wrong} wrong)`);
    check(JSON.stringify(fixed.slice(0, 1655)) === JSON.stringify(tr.slice(0, 1655)), '…and nothing before the swap moved');
    // A SLEAP export writes identities as the tracks (#423, `_exportTrackSource`). On one camera the Fix moved
    // tracks and the identities with them, so the exported file holds the session's own tracks: the fix included.
    const exported = await page.evaluate(async () => {
        const fio = await import('/import-export/file-io.js');
        const S = window.__lucid.state.session, labels = fio.buildSlpLabels(S, 'mouse_video', null, null);
        const key = (x, y) => Math.round(x * 100) + ',' + Math.round(y * 100);
        const want = new Map();
        for (const [f, fg] of S.frameGroups) for (const u of fg.getUnlinkedInstances('mouse_video')) {
            const p = u.instance.getPoint(0);
            want.set(f + ':' + key(p[0], p[1]), u.instance.trackIdx != null ? S.tracks[u.instance.trackIdx] : null);
        }
        let n = 0, differ = 0, first = null;
        for (const lf of labels.labeledFrames) for (const inst of lf.instances) {
            const xy = inst.points[0].xy, k = lf.frameIdx + ':' + key(xy[0], xy[1]);
            const got = inst.track ? inst.track.name : null;
            n++;
            if (!want.has(k) || want.get(k) !== got) { differ++; if (!first) first = { k, want: want.get(k), got }; }
        }
        return { n, want: want.size, differ, first, tracks: (labels.tracks || []).map(t => t.name).join(',') };
    });
    check(exported.n === exported.want && exported.differ === 0 && exported.tracks === 'track_0,track_1,track_2',
        `a SLEAP export after the Fix writes every detection on its session track, fix included (${exported.n} of ${exported.want}, ${exported.differ} differ; tracks ${exported.tracks})`, exported.first);
    await page.click(rowSel + ' .id-switch-line1');
    await page.click(rowSel + ' .id-switch-undo');
    check(JSON.stringify(await page.evaluate(() => window.__tracks())) === JSON.stringify(planted), 'Undo puts the planted swap back exactly');
    // An identity edited apart from its track inside the range: the Fix can swap identities only, and says so before and after.
    const edit = await page.evaluate((f) => { const S = window.__lucid.state.session, was = S.getIdentityIdForTrack('mouse_video', 0, f);
        S.setFrameIdentity(f, 'mouse_video', 0, 2); return { f, was }; }, cur + 10);
    await page.evaluate(async (f) => { const I = await import('/pose/initialization.js'); I.navigateToFrame(f); }, cur);
    await page.click(rowSel + ' .id-switch-line1');
    await page.evaluate(async (f) => { const I = await import('/pose/initialization.js'); I.navigateToFrame(f); }, cur);
    await page.click(rowSel + ' .id-switch-fix');
    const dlgIds = await page.evaluate(() => { const d = document.querySelector('.id-switch-fix-modal'), w = d && d.querySelector('#idSwitchFixIdsOnly');
        return { text: d ? d.textContent : '', warn: !!w && getComputedStyle(w).display !== 'none' }; });
    check(/\(their identities only\)/.test(dlgIds.text) && dlgIds.warn && /SLEAP will not carry the fix/.test(dlgIds.text),
        'an identity edited apart from its track: the dialog says the Fix swaps identities only, and that SLEAP will not see it');
    await page.click('#idSwitchFixOk');
    const stIds = await page.evaluate(() => ({ text: document.getElementById('statusText').textContent, tr: window.__tracks() }));
    check(/^Fixed the identities only/.test(stIds.text) && /SLEAP will not carry this fix/.test(stIds.text) &&
        JSON.stringify(stIds.tr) === JSON.stringify(planted), '…the status says so too, and no track moved: ' + stIds.text.slice(0, 80));
    await page.click(rowSel + ' .id-switch-line1');
    await page.click(rowSel + ' .id-switch-undo');
    await page.evaluate((e) => { window.__lucid.state.session.setFrameIdentity(e.f, 'mouse_video', 0, e.was); }, edit);

    console.log('\n4. A switch away from every encounter, found at a candidate moment');
    const cand = await page.evaluate(() => Array.isArray(window.__lucid.state.session._idSwitchCandidates));
    check(cand, 'Track All left the candidate moments on the session');
    const row4 = await page.evaluate(async ([t0, t1, tr]) => {
        const S = window.__lucid.state.session, B = await import('/ui/brightness-sampler.js'), Set_ = await import('/ui/settings.js'), M0 = await import('/ui/id-switch-modal.js');
        // a stand-in for the video: each animal's coat is the brightness of its size (animals 0 / 1 / 2 by how they
        // were added), with noise re-seeded per run so two runs see the same vectors
        const coatOf = new Map();
        for (const fg of S.frameGroups.values()) fg.getUnlinkedInstances('mouse_video').forEach((u, a) => coatOf.set(u.instance, [40, 120, 210][a]));
        window.__fakeBright = (session) => {
            let seed = 9; const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
            return { views: ['mouse_video'], inFlight: 2, prepareFrames: async () => {}, releaseFrames: () => {},
                getEmbeddings: async (frame, items) => items.map(it => {
                    // what the progress dialog shows while it reads: the sample-crop square is the image check's
                    const sq = document.querySelector('.id-switch-progress-crop');
                    window.__brightSquare = window.__brightSquare || (sq ? (sq.hidden ? 'hidden' : 'shown') : 'no dialog');
                    const inst = it.group.instances.get('mouse_video');
                    return [{ camera: 'mouse_video', vector: B.brightnessFeatures(Array.from({ length: 11 }, () => coatOf.get(inst) * (0.85 + 0.3 * r()))) }];
                }) };
        };
        Set_.setTrackingThresholds({ brightnessCheckThreshold: -50 });   // encounter rows too (the default -800 is for real coats)
        M0.clearIdSwitchResults(S);                                     // 3's size rows are about other tracks
        // back to the clean tracks, then swap animals 0 and 1 from frame 1800 (the last 20%), where they are 280 px apart
        for (let f = 0; f < 2250; f++) S.frameGroups.get(f).getUnlinkedInstances('mouse_video').forEach((u, a) => {
            u.instance.trackIdx = f >= 1800 && a < 2 ? tr[f][1 - a] : tr[f][a];
        });
        S._idSwitchCandidates = [{ frame: 1800, startFrame: 1796, identityA: Math.min(t0, t1), identityB: Math.max(t0, t1), cues: ['tracklet'] }];
        const M = await import('/ui/id-switch-modal.js');
        const cands = S._idSwitchCandidates;
        S._idSwitchCandidates = null;
        const run = () => M.runIdSwitchChecks({ brightness: true, inject: { createBrightnessSampler: window.__fakeBright } });
        await run();
        const without = Array.from(document.querySelectorAll('#idSwitchPanel .id-switch-row')).map(r => ({ frame: Number(r.dataset.frame), key: r.dataset.key }));
        S._idSwitchCandidates = cands;
        await run();
        const rows = Array.from(document.querySelectorAll('#idSwitchPanel .id-switch-row')).map(r => ({ frame: Number(r.dataset.frame), key: r.dataset.key, text: r.textContent }));
        const repeats = S._idSwitch.results.brightness.flags.filter(m => m.continues).map(m => m.frame);
        const R = await import('/ui/id-switch-review.js');
        const saved = JSON.parse(JSON.stringify(R.serializeIdSwitchReview(S)));
        const copy = { _idSwitch: null };
        R.ingestIdSwitchReview(copy, saved);
        const back = copy._idSwitch ? copy._idSwitch.results.brightness.flags.filter(m => m.look) : [];
        return { rows, without, repeats, back: back.map(m => [m.frame, m.look]), square: window.__brightSquare };
    }, [t0, t1, tr]);
    const mrow = row4.rows.find(r => Math.abs(r.frame - 1800) <= 2);
    check(!row4.without.some(r => Math.abs(r.frame - 1800) <= 2) && mrow, `the moment adds a row AT the switch (rows ${row4.rows.map(r => r.frame).join(', ')}; without it ${row4.without.map(r => r.frame).join(', ')})`);
    // Without the moment the swap's only row is the pair's encounter BEFORE it, whose evidence window ran across
    // the switch. That is the same swapped stretch, so the moment's row takes it over (one row, one fix) …
    const pairOf = k => k.split(':').slice(2).sort().join();
    const taken = row4.without.filter(r => r.frame < 1800 && pairOf(r.key) === pairOf(mrow.key));
    check(taken.length === 1 && !row4.rows.some(r => r.key === taken[0].key) && row4.repeats.includes(taken[0].frame),
        `…taking over the pair's encounter row before it, now a repeat (${taken.map(r => r.frame)})`);
    // … and leaves every other row as it was
    check(JSON.stringify(row4.rows.filter(r => r !== mrow).map(r => r.key)) === JSON.stringify(row4.without.filter(r => !taken.includes(r)).map(r => r.key)),
        '…and every other row is as it was without moments');
    check(mrow && /input tracklet changes animal/.test(mrow.text) && !/close/.test(mrow.text),
        'the row says why it was looked at, and does not call it a close encounter: ' + (mrow || {}).text);
    check(row4.back.length === 1 && JSON.stringify(row4.back[0][1]) === '["tracklet"]', 'the cue survives the saved checklist: ' + JSON.stringify(row4.back));
    check(row4.square === 'hidden', 'its progress dialog shows no sample-crop square (it cuts no crops; it was an empty black one): ' + row4.square);

    console.log('\n5. "Both": a swap at a contact, found by the size and coat-brightness checks');
    const br = await page.evaluate(async (planted) => {
        const S = window.__lucid.state.session, M = await import('/ui/id-switch-modal.js');
        // the planted swap of 3 (animals 0 and 1 exchanged at their encounter, frame 1655 on)
        for (let f = 0; f < 2250; f++) S.frameGroups.get(f).getUnlinkedInstances('mouse_video').forEach((u, a) => { u.instance.trackIdx = planted[f][a]; });
        S._idSwitchCandidates = null;
        await M.runIdSwitchChecks({ size: true, brightness: true, inject: { createBrightnessSampler: window.__fakeBright } });
        const rows = Array.from(document.querySelectorAll('#idSwitchPanel .id-switch-row')).map(r => ({ frame: Number(r.dataset.frame), cls: r.className, text: r.textContent }));
        const st = S._idSwitch;
        return { status: document.getElementById('statusText').textContent, rows,
                 brOk: !!(st.results.brightness && st.results.brightness.ok),
                 marks: Array.from(document.querySelectorAll('#seekbarMarks .seekbar-mark')).map(m => m.className) };
    }, planted);
    check(br.brOk && /Check ID Switches \(coat brightness\): \d+ possible switch/.test(br.status), 'the brightness check ran: ' + br.status.slice(0, 120));
    const bothRow = br.rows.find(r => Math.abs(r.frame - 1650) <= 60 && /cue-both/.test(r.cls));
    check(bothRow && /cue-both-size-brightness/.test(bothRow.cls) && /Both/.test(bothRow.text),
        'the switch both checks find is one "Both" row (size + brightness): ' + JSON.stringify(br.rows.map(r => [r.frame, r.cls.replace('id-switch-row ', '')])));
    check(br.rows.filter(r => Math.abs(r.frame - 1650) <= 60).length === 1, '…listed once');
    check(br.marks.some(c => /cue-both-size-brightness/.test(c)), 'and its seekbar tick wears both colours');

    console.log('\n6. The single-camera options: coat brightness takes them, the label-free size and image checks do not');
    const img = await page.evaluate(async () => {
        const S = window.__lucid.state.session, M = await import('/ui/id-switch-modal.js');
        const animalOf = new Map();
        for (const fg of S.frameGroups.values()) fg.getUnlinkedInstances('mouse_video').forEach((u, a) => animalOf.set(u.instance, a));
        let seed = 5; const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const proto = [0, 1, 2].map(a => Float32Array.from({ length: 16 }, (_, i) => Math.sin(3 * a + i)));
        const fake = async () => ({ views: ['mouse_video'], inFlight: 2, getEmbeddings: async (frame, items) => items.map(it =>
            [{ camera: 'mouse_video', vector: Float32Array.from(proto[animalOf.get(it.group.instances.get('mouse_video'))], v => v + 0.3 * (r() - 0.5)) }]) });
        await M.runIdSwitchChecks({ image: true, inject: { createEmbedder: fake, hasWebGPU: async () => true } });
        const res = S._idSwitch.results.image;
        return { ok: !!(res && res.ok), threshold: res && res.threshold, continueBelow: res && res.continueBelow, skipEmpty: res && res.skipEmpty,
                 lead: ['size', 'image', 'brightness'].map(c => S._idSwitch.results[c] && S._idSwitch.results[c].clearestEndLeads),
                 sizeSkip: S._idSwitch.results.size && S._idSwitch.results.size.skipEmpty, brSkip: S._idSwitch.results.brightness && S._idSwitch.results.brightness.skipEmpty,
                 own: (await import('/pose/id-switch-check.js')).IMAGE_CHECK_DEFAULTS.threshold };
    });
    check(img.ok && img.threshold === img.own && img.continueBelow === undefined && !img.skipEmpty,
        `the image check ran label-free at its own threshold (${img.threshold}), with no single-camera options (continueBelow ${img.continueBelow}, skipEmpty ${img.skipEmpty})`);
    check(img.brSkip === true && img.sizeSkip === undefined,
        `coat brightness on one camera skips encounters with no samples; the label-free size check has no such rule (size ${img.sizeSkip}, brightness ${img.brSkip})`);
    check(img.lead[0] === undefined && img.lead[1] === undefined && img.lead[2] === true,
        `…and lets the clearest of nearby 'end' rows lead (size / image / brightness: ${img.lead})`);

    console.log('\n6b. The image check embeds with the image model package the session chose, on one camera too');
    const pk = await page.evaluate(async () => {
        const S = window.__lucid.state.session, M = await import('/ui/id-switch-modal.js');
        const P = await import('/ui/image-model-package.js'), Man = await import('/pose/image-model-manifest.js');
        const E = await import('/ui/image-embedder.js');
        // A tiny package from a "folder" (files as <input webkitdirectory> gives them): the injected embedder
        // stands in for the model, so its weights are a few bytes and never run.
        const file = (p, body) => { const f = new File([body], p.split('/').pop()); Object.defineProperty(f, 'webkitRelativePath', { value: 'tiny-package/' + p }); return f; };
        const manifest = { format: 'lucid-image-model', version: 1, name: 'Tiny test package', base: 'test', license: 'test',
            input: 168, crop: P.PACKAGE_CROP, threshold: -0.7, fp16: false };
        P.clearModelPackages();
        const pkg = await P.loadModelPackageFromFiles([file('lucid-model.json', JSON.stringify(manifest)), file('config.json', '{}'),
            file('onnx/model.onnx', new Uint8Array([1, 2, 3, 4]))]);
        S.imageModel = Man.modelChoiceOf(pkg);
        const animalOf = new Map();
        for (const fg of S.frameGroups.values()) fg.getUnlinkedInstances('mouse_video').forEach((u, a) => animalOf.set(u.instance, a));
        const proto = [0, 1, 2].map(a => Float32Array.from({ length: 16 }, (_, i) => Math.sin(3 * a + i)));
        let given;
        const fake = async (target, opts) => { given = opts.imageModel;
            return { views: ['mouse_video'], inFlight: 2, getEmbeddings: async (frame, items) => items.map(it =>
                [{ camera: 'mouse_video', vector: Float32Array.from(proto[animalOf.get(it.group.instances.get('mouse_video'))]) }]) }; };
        const titles = [];
        const seen = new MutationObserver(() => document.querySelectorAll('.id-switch-progress').forEach(d => titles.push(d.textContent)));
        seen.observe(document.body, { childList: true, subtree: true });
        await M.runIdSwitchChecks({ image: true, inject: { createEmbedder: fake, hasWebGPU: async () => true } });
        seen.disconnect();
        const res = S._idSwitch.results.image;
        const out = { key: pkg.key, given: given ? given.key : null, ok: !!(res && res.ok), threshold: res && res.threshold,
                      model: res && res.imageModel, title: titles.some(t => /Tiny test package/.test(t)) };
        S.imageModel = null; E.setActiveImageModel(null); P.clearModelPackages();
        return out;
    });
    check(pk.ok && pk.given === pk.key, `the embedder is handed the session's package (key ${String(pk.given).slice(0, 8)}, chosen ${pk.key.slice(0, 8)}), not the built-in model`);
    check(pk.threshold === -0.7 && pk.model && pk.model.key === pk.key && pk.model.name === 'Tiny test package',
        `…flags at the package's own threshold (${pk.threshold}) and the result names it (${JSON.stringify(pk.model)})`);
    check(pk.title, '…and the progress dialog names it');

    console.log('\n7. Duplicate removal: opt-in in the Tracking Wizard, then a planted copy keeps no track');
    await page.evaluate(async () => { const M = await import('/ui/settings-modal.js'); M.showSettingsModal('wizard'); });
    const wiz = await page.evaluate(() => {
        const q = l => document.querySelector(`.settings-overlay [aria-label="${l}"]`);
        const t = q('Single camera: remove duplicate detections'), iou = q('Single camera: duplicate box IoU'), oks = q('Single camera: duplicate OKS');
        return { toggle: t ? t.checked : null, iou: iou && Number(iou.value), oks: oks && Number(oks.value) };
    });
    check(wiz.toggle === false && wiz.iou === 0.5 && wiz.oks === 0.6,
        `the wizard offers it, off by default, with box IoU 0.5 and OKS 0.6 (${JSON.stringify(wiz)})`);
    await page.locator('.settings-overlay [aria-label="Single camera: remove duplicate detections"]').locator('xpath=..').scrollIntoViewIfNeeded();
    await page.locator('.settings-overlay [aria-label="Single camera: remove duplicate detections"]').locator('xpath=..').click();   // the switch's label
    await page.click('.settings-overlay .settings-btn-apply');
    check(await page.evaluate(async () => (await import('/ui/settings.js')).getTrackingThreshold('scRemoveDuplicates')) === 1, 'switched on with Apply');
    await page.click('.settings-overlay .settings-btn-cancel');   // Apply keeps Settings open (#417): Close
    await page.waitForSelector('.settings-overlay', { state: 'detached' });
    const dup = await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js'), S = window.__lucid.state.session;
        // SLEAP's second, partial instance on animal 0 at frame 300, a little weaker
        const a0 = S.frameGroups.get(300).getUnlinkedInstances('mouse_video')[0].instance;
        const pts = []; for (let k = 0; k < a0.numNodes; k++) pts.push(k % 4 === 0 ? null : [a0.getX(k) + 1, a0.getY(k) - 1]);
        const copy = new pd.Instance(pts, null, 'predicted', 0.5);
        S.addUnlinkedInstance(300, 'mouse_video', copy);
        window.__copy = copy;
    });
    await page.evaluate(() => { document.getElementById('statusText').textContent = ''; document.getElementById('tbTrackAll').click(); });
    await page.waitForFunction(() => /Tracked \d+ animal|Track All error/.test(document.getElementById('statusText').textContent), { timeout: 60000 });
    const st7 = await status(), after = await page.evaluate(() => ({ copy: window.__copy.trackIdx, tr: window.__tracks() }));
    check(/1 duplicate detection removed first \(left without a track\)/.test(st7), 'the status says one duplicate was removed: ' + st7.slice(0, 160));
    check(after.copy === null, 'the copy keeps no track');
    const per7 = [0, 1, 2].map(a => new Set(after.tr.map(r => r[a])));
    check(per7.every(x => x.size === 1) && new Set(per7.map(x => [...x][0])).size === 3, 'each animal is still on one track throughout');
    const box7 = await page.evaluate(() => { const o = document.getElementById('trackSummaryOverlay'); return o ? [...o.querySelectorAll('.track-summary-stat')].map(r => r.textContent) : null; });
    check(box7 && box7.includes('Without a track1 detection1 duplicate removed first'), 'the summary box counts the removed duplicate: ' + JSON.stringify(box7 && box7.slice(-2)));
    await page.evaluate(() => { const c = document.getElementById('trackSummaryClose'); if (c) c.click(); });
    await page.evaluate(async () => (await import('/ui/settings.js')).setTrackingThresholds({ scRemoveDuplicates: 0 }));

    console.log('\n7b. The Tracking Wizard\'s detection filters apply on one camera, as the Wizard counts them');
    // The planted copy (11 of 15 nodes) is the one detection below a minimum of 12 visible nodes.
    await page.evaluate(async () => { const M = await import('/ui/settings-modal.js'); M.showSettingsModal('wizard'); });
    await page.evaluate(() => {
        const i = document.querySelector('.settings-overlay .settings-num-input[aria-label="Min visible nodes (filter)"]');
        i.value = '12'; i.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForFunction(() => {
        const r = document.querySelector('.settings-overlay [data-testid="detection-filter-preview"]');
        return r && r.querySelector('tr[data-camera="mouse_video"] .dfp-removed');
    }, { timeout: 20000 });
    const readout = await page.evaluate(() =>
        document.querySelector('.settings-overlay [data-testid="detection-filter-preview"] tr[data-camera="mouse_video"] .dfp-removed').textContent.trim());
    check(/\(1\)$/.test(readout), 'the Wizard counts the one detection the filter removes on this camera: ' + readout);
    await page.click('.settings-overlay .settings-btn-apply');
    check(await page.evaluate(async () => (await import('/ui/settings.js')).getTrackingThreshold('filterMinVisibleNodes')) === 12, 'set with Apply');
    await page.click('.settings-overlay .settings-btn-cancel');   // Apply keeps Settings open (#417): Close
    await page.waitForSelector('.settings-overlay', { state: 'detached' });
    await page.evaluate(() => { document.getElementById('statusText').textContent = ''; document.getElementById('tbTrackAll').click(); });
    await page.waitForFunction(() => /Tracked \d+ animal|Track All error/.test(document.getElementById('statusText').textContent), { timeout: 60000 });
    const st7b = await status(), after7b = await page.evaluate(() => ({ copy: window.__copy.trackIdx, tr: window.__tracks() }));
    check(/1 detection removed by the detection filters \(left without a track\)/.test(st7b) && !/duplicate/.test(st7b),
        'the status counts it as filtered, not as a duplicate: ' + st7b.slice(0, 200));
    check(after7b.copy === null, 'the filtered detection keeps no track');
    const per7b = [0, 1, 2].map(a => new Set(after7b.tr.map(r => r[a])));
    check(per7b.every(x => x.size === 1) && new Set(per7b.map(x => [...x][0])).size === 3, 'each animal is still on one track throughout');
    const box7b = await page.evaluate(() => { const o = document.getElementById('trackSummaryOverlay'); return o ? [...o.querySelectorAll('.track-summary-stat')].map(r => r.textContent) : null; });
    check(box7b && box7b.includes('Without a track1 detection1 removed by the detection filters'),
        'the summary box counts it under the filters: ' + JSON.stringify(box7b && box7b.slice(-2)));
    await page.evaluate(() => { const c = document.getElementById('trackSummaryClose'); if (c) c.click(); });
    await page.evaluate(async () => (await import('/ui/settings.js')).setTrackingThresholds({ filterMinVisibleNodes: 0 }));

    console.log('\n7c. The Instances tab shows each instance\'s mean node score, under its instance score');
    const ns = await page.evaluate(async () => {
        const S = window.__lucid.state.session, IP = await import('/ui/info-panel.js');
        // node scores of 0.6 on every node: 0.60 for animal 0 (15 nodes), 0.44 for the 11-node copy (a missing node is 0)
        const a0 = S.frameGroups.get(300).getUnlinkedInstances('mouse_video')[0].instance;
        a0.setPointScores(new Array(15).fill(0.6)); window.__copy.setPointScores(new Array(15).fill(0.6));
        window.__lucid.state.currentFrame = 300; IP.updateInfoPanel(); IP.updateFrameInfo(300, []);
        const t = document.getElementById('unlinkedTable');
        const heads = [...t.querySelectorAll('thead th')].map(th => th.textContent.trim());
        const col = heads.indexOf('Score / Node');
        const cells = [...t.querySelectorAll('tbody tr')].filter(tr => tr.children.length === heads.length)
            .map(tr => [...tr.children[col].querySelectorAll(':scope > div')].map(d => d.textContent).join('/'));
        const head = t.querySelectorAll('thead th')[col];
        return { heads, cells, tip: head && head.dataset.infotip || '' };
    });
    check(ns.heads.join('|') === 'Track / Identity|Type|Points|Score / Node', 'the Ungrouped table\'s last column is Score / Node: ' + ns.heads.join('|'));
    check(ns.cells.slice().sort().join(',') === '0.50/0.44,0.90/-,0.90/-,0.90/0.60',
        'under each instance score, its mean node score: 0.60 and 0.44 (a missing node counts as 0), "-" without node scores: ' + ns.cells.join(','));
    check(/Min mean node score/.test(ns.tip), 'its header explains the second line is what the "Min mean node score" filter tests');

    console.log('\n8. The review list: a lone animal hopping tracks is on it, and a review row Fixes from here to the end');
    await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js'), AS = await import('/ui/app-state.js');
        const NODES = ['Nose', 'Ear_R', 'Ear_L', 'TTI', 'TailTip', 'Head', 'Trunk', 'Tail_0', 'Tail_1', 'Tail_2',
            'Shoulder_left', 'Shoulder_right', 'Haunch_left', 'Haunch_right', 'Neck'];
        const T = { Nose: [45, 0], Ear_R: [25, -11], Ear_L: [25, 11], Head: [30, 0], Neck: [20, 0], Trunk: [-5, 0], TTI: [-40, 0],
            Shoulder_left: [10, 12], Shoulder_right: [10, -12], Haunch_left: [-25, 15], Haunch_right: [-25, -15],
            Tail_0: [-65, 0], Tail_1: [-88, 0], Tail_2: [-110, 0], TailTip: [-132, 0] };
        const at = (cx, cy, h = 0) => NODES.map(n => { const [x, y] = T[n], c = Math.cos(h), si = Math.sin(h); return [cx + c * x - si * y, cy + si * x + c * y]; });
        const N = 900, ENTER = 600, walk = f => [600 + 300 * Math.sin(f / 30), 240 + 40 * Math.sin(f / 50)];
        const cam = new pd.Camera('lone_video', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [1280, 960]);
        const s = new pd.Session([cam], new pd.Skeleton('mouse', NODES, []), ['t0', 't1', 't2'], 'lone');
        for (let f = 0; f < N; f++) {
            const [x, y] = walk(f);
            s.addUnlinkedInstance(f, cam.name, new pd.Instance(at(x, y), 0, 'predicted', 0.9));           // A: alone, fast
            s.addUnlinkedInstance(f, cam.name, new pd.Instance(at(300, 800), 2, 'predicted', 0.9));       // C: far away, still
            if (f >= ENTER) s.addUnlinkedInstance(f, cam.name, new pd.Instance(at(1150, 600 - 0.2 * (f - ENTER), Math.PI), 1, 'predicted', 0.9));
            else if (f % 50 === 25) { const [nx, ny] = walk(f + 1); s.addUnlinkedInstance(f, cam.name, new pd.Instance(at(nx, ny), null, 'predicted', 0.7)); }
        }
        AS.state.sessions = [s]; AS.state.activeSessionIdx = 0; AS.state.session = s;
        AS.state.totalFrames = N; AS.state.currentFrame = 0; AS.state.fps = 30;
        if (AS.timeline) { AS.timeline.setTotalFrames(N); AS.timeline.setData(s); }
        window.__lone = () => { const S = AS.state.session, out = [];
            for (let f = 0; f < N; f++) out.push(S.frameGroups.get(f).getUnlinkedInstances('lone_video').map(u => u.instance.trackIdx));
            return out; };
    });
    // Its tracks are named (t0, t1, t2: not SLEAP's track_<n>), as a proofread file's are, so Track All asks before
    // replacing them (ui/retrack-warning.js): Esc keeps them; Replace tracks goes on.
    const lone0 = await page.evaluate(() => JSON.stringify(window.__lone()));
    await page.evaluate(() => { document.getElementById('statusText').textContent = ''; document.getElementById('tbTrackAll').click(); });
    await page.waitForSelector('.retrack-warning-modal', { timeout: 10000 });
    const ask = await page.evaluate(() => ({ text: document.querySelector('.retrack-warning-modal').textContent,
        focus: document.activeElement && document.activeElement.id }));
    check(/tracks named t0, t1, t2 \([\d,]+ detections\)/.test(ask.text) && ask.focus === 'retrackWarnCancel',
        'named tracks: Track All asks before replacing them, lists them, and focuses Cancel: ' + ask.text);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.retrack-warning-modal') &&
        /Track All cancelled/.test(document.getElementById('statusText').textContent), { timeout: 10000 });
    check(await page.evaluate(() => JSON.stringify(window.__lone())) === lone0, 'Esc cancels it: every track is as it was');
    await page.evaluate(() => { document.getElementById('statusText').textContent = ''; document.getElementById('tbTrackAll').click(); });
    await page.waitForSelector('.retrack-warning-modal', { timeout: 10000 });
    await page.click('#retrackWarnOk');
    await page.waitForFunction(() => /Tracked \d+ animal|Track All error/.test(document.getElementById('statusText').textContent), { timeout: 60000 });
    const st8 = await status();
    const rv = await page.evaluate(() => {
        const r = window.__lucid.state.session._idSwitch && window.__lucid.state.session._idSwitch.results.review;
        return r ? { n: r.flags.length, handover: r.flags.filter(m => m.look.includes('handover')).length } : null;
    });
    check(!!rv && rv.n > 0 && rv.handover > 0 && new RegExp(rv.n + ' places? to review in the ID Switches tab').test(st8),
        `Track All leaves ${rv && rv.n} places to review (${rv && rv.handover} handovers), and the status says so: …${st8.slice(st8.indexOf('detection') - 20, st8.indexOf('ID Switches tab') + 15)}`);
    // every track is first in view together where SLEAP's first copy of the lone animal is (frame 25): the place there
    // (its clip runs from 2 s before its start to 5 s after it) shows that frame, so there is no separate check row for it
    const start8 = await page.evaluate(() => {
        const flags = window.__lucid.state.session._idSwitch.results.review.flags, tr = window.__lone();
        const all = new Set(tr.flat().filter(t => t != null && t >= 0)), first = tr.findIndex(r => new Set(r.filter(t => t != null && t >= 0)).size === all.size);
        return { first, start: flags.filter(m => m.look.includes('videoStart')).length,
                 covered: flags.some(m => !m.look.includes('videoEnd') && first >= Math.min(m.startFrame, m.frame) - 60 && first <= m.frame + 150) };
    });
    check(start8.first > 0 && start8.covered && start8.start === 0,
        `no check row where every animal is first in view (frame ${start8.first}): a place's clip already shows it (${JSON.stringify(start8)})`);
    const box8 = await page.evaluate(() => { const o = document.getElementById('trackSummaryOverlay'); return o ? { stats: [...o.querySelectorAll('.track-summary-stat')].map(r => r.textContent),
        primary: (o.querySelector('#trackSummaryPrimary') || {}).textContent, text: o.textContent } : null; });
    check(box8 && box8.stats.some(x => new RegExp('^To review' + rv.n + ' place').test(x)) && box8.primary === 'Review the list' && /most likely to hold a switch/.test(box8.text),
        `the summary box counts them and makes reviewing them the next step (primary "${box8 && box8.primary}")`);
    await page.click('#trackSummaryPrimary');                                     // Review the list: the tab, on the first row
    const tab = await page.evaluate(() => ({ rows: document.querySelectorAll('#idSwitchPanel .id-switch-row.cue-review').length,
        head: (document.querySelector('#idSwitchPanel .id-switch-summary') || {}).textContent || '',
        note: (document.querySelector('#idSwitchPanel .id-switch-row.cue-review .id-switch-line2') || {}).textContent || '',
        score: document.querySelectorAll('#idSwitchPanel .id-switch-row.cue-review .id-switch-score').length,
        current: !!document.querySelector('#idSwitchPanel .id-switch-row.is-current'),
        ticks: document.querySelectorAll('.seekbar-mark.cue-review').length }));
    check(tab.rows === rv.n && new RegExp(rv.n + ' places? to look at').test(tab.head) && tab.score === 0,
        `the ID Switches tab lists them as review rows, with no score (${tab.rows} rows, "${tab.head}")`);
    check(/a lone animal's track changes/.test(tab.note), 'a row says why it is on the list: ' + tab.note.slice(0, 90));
    check(tab.current && tab.ticks > 0, `"Review the list" lands on the first row, and the rows have grey seekbar ticks (${tab.ticks})`);
    const before = await page.evaluate(() => window.__lone());
    const sel = await page.evaluate(() => { const r = document.querySelector('#idSwitchPanel .id-switch-row.cue-review'); return r.dataset.key; });
    const rowSel8 = `#idSwitchPanel .id-switch-row[data-key="${sel}"]`;
    await page.click(rowSel8 + ' .id-switch-line1');
    const here = await page.evaluate(() => window.__lucid.state.currentFrame);
    await page.click(rowSel8 + ' .id-switch-fix');
    const fixDlg = await page.evaluate(() => { const d = document.querySelector('.id-switch-fix-modal'); return d ? { text: d.textContent,
        picks: d.querySelectorAll('select.id-switch-pair-pick').length, a: (d.querySelector('#idSwitchFixA') || {}).value, b: (d.querySelector('#idSwitchFixB') || {}).value } : null; });
    check(fixDlg && fixDlg.picks === 2 && /the end of the video — later places on the list fix their own stretches/.test(fixDlg.text) &&
        /Starts at frame [\d,]+: the frame you are on/.test(fixDlg.text),
        `Fix on a review row: two tracks to pick (three tracks here), from the frame you are on to the end of the video (${fixDlg && fixDlg.a} ↔ ${fixDlg && fixDlg.b})`);
    await page.keyboard.press('Escape');
    check(await page.evaluate(() => !document.querySelector('.id-switch-fix-modal')) && JSON.stringify(await page.evaluate(() => window.__lone())) === JSON.stringify(before),
        'Esc cancels it and changes nothing');
    await page.click(rowSel8 + ' .id-switch-fix');
    const pickA = fixDlg.a, pickB = fixDlg.a === 'id_2' ? 'id_0' : 'id_2';      // a pair other than the row's
    await page.selectOption('#idSwitchFixB', pickB);
    await page.click('#idSwitchFixOk');
    const after8 = await page.evaluate(() => window.__lone());
    const ida = Number(pickA.slice(3)), idb = Number(pickB.slice(3));
    let bad = 0, swapped = 0;
    for (let f = 0; f < before.length; f++) for (let q = 0; q < before[f].length; q++) {
        const t = before[f][q], want = f < here ? t : t === ida ? idb : t === idb ? ida : t;
        if (after8[f][q] !== want) bad++; else if (want !== t) swapped++;
    }
    check(bad === 0 && swapped > 0, `it swaps the two PICKED tracks (${pickA} ↔ ${pickB}) from the frame you were on to the end (${swapped} detections moved, ${bad} wrong)`);

    // Labels that swap back before the next place: Fix again on the same row, from a frame past its own window.
    const acts = await page.evaluate((s) => [...document.querySelectorAll(s + ' .id-switch-actions button')].map(b => b.textContent), rowSel8);
    check(acts.includes('Fix again…') && acts.includes('Undo fix'), `a fixed review row keeps a "Fix again…" button beside Undo (${acts.join(', ')})`);
    const later = await page.evaluate((key) => {
        const S = window.__lucid.state.session, flags = S._idSwitch.results.review.flags;
        const m = flags.find(x => 'review:' + x.frame + ':' + x.nameA + ':' + x.nameB === key) || flags[0];
        const next = flags.filter(x => x.frame > m.frame).map(x => Math.min(x.startFrame, x.frame));
        return { own: m.frame + 60, next: next.length ? Math.min(...next) : window.__lucid.state.totalFrames };
    }, sel);
    const here2 = Math.min(later.next - 1, later.own + 30);
    check(here2 > later.own && here2 > here, `a frame past the row's own window but before the next place (${here2}; window to ${later.own}, next place at ${later.next})`);
    await page.evaluate(async (f) => { const I = await import('/pose/initialization.js'); I.navigateToFrame(f); }, here2);
    await page.click(rowSel8 + ' .id-switch-fix');
    const dlg2 = await page.evaluate(() => (document.querySelector('.id-switch-fix-modal') || {}).textContent || '');
    check(/Starts at frame [\d,]+: the frame you are on/.test(dlg2) && /before the next place, go to where they do and click Fix again on this row/.test(dlg2),
        'Fix again starts from the frame you are on, and the dialog says when to use it');
    await page.selectOption('#idSwitchFixA', pickA);
    await page.selectOption('#idSwitchFixB', pickB);
    await page.click('#idSwitchFixOk');
    const after8b = await page.evaluate(() => window.__lone());
    bad = 0; swapped = 0;
    for (let f = 0; f < before.length; f++) for (let q = 0; q < before[f].length; q++) {
        const t = before[f][q], want = f < here || f >= here2 ? t : t === ida ? idb : t === idb ? ida : t;
        if (after8b[f][q] !== want) bad++; else if (want !== t) swapped++;
    }
    check(bad === 0 && swapped > 0, `the two fixes leave only the stretch between them swapped (${swapped} detections, ${bad} wrong)`);
    await page.click(rowSel8 + ' .id-switch-line1');
    const note2 = await page.evaluate((s) => (document.querySelector(s + ' .id-switch-fixed-note') || {}).textContent || '', rowSel8);
    check(/^Fixed: .* swapped on frames [\d,]+–[\d,]+; again on frames [\d,]+–[\d,]+$/.test(note2), 'the row lists both fixes: ' + note2);

    // A check's row on the review list (the tab shows the two as one row): it offers the check's Fix switch… and,
    // beside it, the place's own "Fix from here…"; once fixed it keeps "Fix again…" — the place's fix, from the
    // frame you are on — as a review row does.
    for (let k = 0; k < 2; k++) { await page.click(rowSel8 + ' .id-switch-line1'); await page.click(rowSel8 + ' .id-switch-undo'); }
    check(JSON.stringify(await page.evaluate(() => window.__lone())) === JSON.stringify(before), 'Undo twice takes back both fixes');
    const merged = await page.evaluate(async (key) => {
        const S = window.__lucid.state.session, st = S._idSwitch, flags = st.results.review.flags;
        const m = flags.find(x => 'review:' + x.frame + ':' + x.nameA + ':' + x.nameB === key);
        if (!m) return null;
        st.results.brightness = { ok: true, fps: 30, sampleHz: 10, step: 3, imageHz: 4, crops: 0, cameras: [S.cameras[0].name], encounters: [], changes: [], flags: [{ frame: m.frame, startFrame: m.startFrame,
            identityA: m.identityA, identityB: m.identityB, nameA: m.nameA, nameB: m.nameB, kind: 'onset', score: -500, switchBackAt: null }] };
        const R = await import('/ui/id-switch-review.js'), M = await import('/ui/id-switch-modal.js');
        R.linkIdSwitchResults(st.results); M.refreshIdSwitchPanel(S);
        return { key: 'brightness:' + m.frame + ':' + m.nameA + ':' + m.nameB, frame: m.frame, a: m.nameA, b: m.nameB, total: window.__lucid.state.totalFrames };
    }, sel);
    check(!!merged, 'the place to put a check row on');
    const rowSelM = `#idSwitchPanel .id-switch-row[data-key="${merged.key}"]`;
    check(await page.evaluate((s) => { const r = document.querySelector(s); return !!r && r.classList.contains('cue-both') && /on the review list/.test(r.textContent); }, rowSelM),
        'the check row and the place show as one row, "on the review list"');
    const beforeM = await page.evaluate(() => window.__lone());
    await page.click(rowSelM + ' .id-switch-line1');
    const acts0 = await page.evaluate((s) => [...document.querySelectorAll(s + ' .id-switch-actions button')].map(b => b.textContent), rowSelM);
    check(JSON.stringify(acts0) === JSON.stringify(['Fix switch…', 'Fix from here…', '◂ Earlier encounter']), `unfixed, it offers the check's Fix and the place's (${acts0.join(', ')})`);
    await page.click(rowSelM + ' .id-switch-fix[data-place]');
    const dlgP = await page.evaluate(() => (document.querySelector('.id-switch-fix-modal') || {}).textContent || '');
    check(/the end of the video — later places on the list fix their own stretches/.test(dlgP), 'Fix from here… is the place\'s fix, to the end of the video');
    await page.click('#idSwitchFixCancel');
    check(JSON.stringify(await page.evaluate(() => window.__lone())) === JSON.stringify(beforeM), '…and Cancel changes nothing');
    await page.click(rowSelM + ' .id-switch-fix');
    const dlgM = await page.evaluate(() => (document.querySelector('.id-switch-fix-modal') || {}).textContent || '');
    check(!/later places on the list fix their own stretches/.test(dlgM) && !(await page.$('#idSwitchFixA')),
        'its first Fix is the check\'s own (no pair to pick, not "to the end of the video")');
    await page.click('#idSwitchFixOk');
    const actsM = await page.evaluate((s) => [...document.querySelectorAll(s + ' .id-switch-actions button')].map(b => b.textContent), rowSelM);
    check(actsM.includes('Fix again…') && actsM.includes('Undo fix'), `once fixed it keeps "Fix again…" beside Undo (${actsM.join(', ')})`);
    const midM = await page.evaluate(() => window.__lone());
    const hereM = Math.min(merged.frame + 40, merged.total - 2);
    await page.evaluate(async (f) => { const I = await import('/pose/initialization.js'); I.navigateToFrame(f); }, hereM);
    await page.click(rowSelM + ' .id-switch-fix');
    const dlgM2 = await page.evaluate(() => (document.querySelector('.id-switch-fix-modal') || {}).textContent || '');
    check(/Starts at frame [\d,]+: the frame you are on/.test(dlgM2) && /the end of the video — later places on the list fix their own stretches/.test(dlgM2),
        'Fix again is the place\'s fix: from the frame you are on to the end of the video');
    const pa = await page.$eval('#idSwitchFixA', e => e.value).catch(() => merged.a), pb = await page.$eval('#idSwitchFixB', e => e.value).catch(() => merged.b);
    await page.click('#idSwitchFixOk');
    const afterM = await page.evaluate(() => window.__lone());
    const ma = Number(pa.slice(3)), mb = Number(pb.slice(3));
    bad = 0; swapped = 0;
    for (let f = 0; f < midM.length; f++) for (let q = 0; q < midM[f].length; q++) {
        const t = midM[f][q], want = f < hereM ? t : t === ma ? mb : t === mb ? ma : t;
        if (afterM[f][q] !== want) bad++; else if (want !== t) swapped++;
    }
    check(bad === 0 && swapped > 0 && JSON.stringify(midM) !== JSON.stringify(beforeM),
        `Fix again swaps ${pa} ↔ ${pb} from the frame you are on to the end (${swapped} detections moved, ${bad} wrong)`);
    const noteM = await page.evaluate((s) => { const r = document.querySelector(s);
        return { current: !!r && r.classList.contains('is-current'), note: (r && r.querySelector('.id-switch-fixed-note') || {}).textContent || '' }; }, rowSelM);
    check(noteM.current && /^Fixed: .* swapped on frames [\d,]+–[\d,]+; again on frames [\d,]+–[\d,]+$/.test(noteM.note),
        `the row stays selected and lists both fixes: ${noteM.note}`);

    // A place that is not on the review list: a coat-brightness row where an animal comes back (`look` 'return')
    // shown as one row with an image row. Once the image row's Fix is taken it still offers the return's own fix.
    for (let k = 0; k < 2; k++) { await page.click(rowSelM + ' .id-switch-line1'); await page.click(rowSelM + ' .id-switch-undo'); }
    const ret = await page.evaluate(async (frame) => {
        const S = window.__lucid.state.session, st = S._idSwitch, m = st.results.review.flags.find(x => x.frame === frame);
        const row = (cue, extra) => Object.assign({ frame: m.frame, startFrame: m.startFrame, identityA: m.identityA, identityB: m.identityB,
            nameA: m.nameA, nameB: m.nameB, kind: 'onset', score: -500, switchBackAt: null }, extra);
        st.results.image = { ok: true, fps: 30, sampleHz: 10, step: 3, imageHz: 4, crops: 0, cameras: [S.cameras[0].name], encounters: [], changes: [],
            flags: [row('image', {})] };
        st.results.brightness.flags = [row('brightness', { look: ['return'] })];
        st.results.review.flags = st.results.review.flags.filter(x => x !== m);     // not on the review list
        const R = await import('/ui/id-switch-review.js'), M = await import('/ui/id-switch-modal.js');
        R.linkIdSwitchResults(st.results); M.refreshIdSwitchPanel(S);
        return { key: 'image:' + m.frame + ':' + m.nameA + ':' + m.nameB, frame: m.frame, total: window.__lucid.state.totalFrames };
    }, merged.frame);
    const rowSelR = `#idSwitchPanel .id-switch-row[data-key="${ret.key}"]`;
    await page.click(rowSelR + ' .id-switch-line1');
    const actsR0 = await page.evaluate((s) => [...document.querySelectorAll(s + ' .id-switch-actions button')].map(b => b.textContent), rowSelR);
    check(JSON.stringify(actsR0) === JSON.stringify(['Fix switch…', 'Fix from here…', '◂ Earlier encounter']), `an image row shown with a return offers both fixes (${actsR0.join(', ')})`);
    await page.click(rowSelR + ' .id-switch-fix');
    await page.click('#idSwitchFixOk');
    const actsR = await page.evaluate((s) => [...document.querySelectorAll(s + ' .id-switch-actions button')].map(b => b.textContent), rowSelR);
    check(actsR.includes('Fix again…') && actsR.includes('Undo fix'), `once its image Fix is taken it keeps "Fix again…" for the return (${actsR.join(', ')})`);
    const midR = await page.evaluate(() => window.__lone()), hereR = Math.min(ret.frame + 40, ret.total - 2);
    await page.evaluate(async (f) => { const I = await import('/pose/initialization.js'); I.navigateToFrame(f); }, hereR);
    await page.click(rowSelR + ' .id-switch-fix');
    const dlgR = await page.evaluate(() => (document.querySelector('.id-switch-fix-modal') || {}).textContent || '');
    check(/Starts at frame [\d,]+: the frame you are on/.test(dlgR) && /the end of the video — later places/.test(dlgR),
        'Fix again on it is the return\'s fix: from the frame you are on to the end of the video');
    const ra = await page.$eval('#idSwitchFixA', e => e.value).catch(() => null), rb = await page.$eval('#idSwitchFixB', e => e.value).catch(() => null);
    await page.click('#idSwitchFixOk');
    const afterR = await page.evaluate(() => window.__lone());
    const fixR = await page.evaluate(() => { const f = window.__lucid.state.session._idSwitch.fixes; return f[f.length - 1]; });
    const xa = Number((ra || fixR.nameA).slice(3)), xb = Number((rb || fixR.nameB).slice(3));
    bad = 0; swapped = 0;
    for (let f = 0; f < midR.length; f++) for (let q = 0; q < midR[f].length; q++) {
        const t = midR[f][q], want = f < hereR ? t : t === xa ? xb : t === xb ? xa : t;
        if (afterR[f][q] !== want) bad++; else if (want !== t) swapped++;
    }
    check(bad === 0 && swapped > 0 && fixR.from === hereR && fixR.key.startsWith('brightness:'),
        `it swaps from the frame you are on to the end, as the return's fix (${swapped} detections moved, ${bad} wrong)`);

    console.log('\n9. A check row at the end, and "Earlier encounter" steps back through the pair\'s close encounters');
    // Two animals that meet every 10 s (around 0:05, 0:15, 0:25), 30 s; then one place at 0:27 stands in for a row
    // the reviewer reaches with the labels already swapped.
    const enc9 = await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js'), AS = await import('/ui/app-state.js');
        const NODES = ['Nose', 'Ear_R', 'Ear_L', 'TTI', 'TailTip', 'Head', 'Trunk', 'Tail_0', 'Tail_1', 'Tail_2',
            'Shoulder_left', 'Shoulder_right', 'Haunch_left', 'Haunch_right', 'Neck'];
        const T = { Nose: [45, 0], Ear_R: [25, -11], Ear_L: [25, 11], Head: [30, 0], Neck: [20, 0], Trunk: [-5, 0], TTI: [-40, 0],
            Shoulder_left: [10, 12], Shoulder_right: [10, -12], Haunch_left: [-25, 15], Haunch_right: [-25, -15],
            Tail_0: [-65, 0], Tail_1: [-88, 0], Tail_2: [-110, 0], TailTip: [-132, 0] };
        const at = (cx, cy, h) => NODES.map(n => { const [x, y] = T[n], c = Math.cos(h), si = Math.sin(h); return [cx + c * x - si * y, cy + si * x + c * y]; });
        const N = 900, cam = new pd.Camera('meet_video', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [1280, 960]);
        const s = new pd.Session([cam], new pd.Skeleton('mouse', NODES, []), ['track_0', 'track_1'], 'meet');   // SLEAP's own names: Track All asks nothing
        for (let f = 0; f < N; f++) for (let a = 0; a < 2; a++) {
            const t = f / 30, d = 300 * Math.abs(Math.cos(Math.PI * ((t % 10) / 10)));
            s.addUnlinkedInstance(f, cam.name, new pd.Instance(at(640 + (a ? d : -d), 400 + 60 * a, a ? Math.PI : 0), a, 'predicted', 0.9));
        }
        AS.state.sessions = [s]; AS.state.activeSessionIdx = 0; AS.state.session = s;
        AS.state.totalFrames = N; AS.state.currentFrame = 0; AS.state.fps = 30;
        if (AS.timeline) { AS.timeline.setTotalFrames(N); AS.timeline.setData(s); }
        window.__meet = () => { const S = AS.state.session, out = [];
            for (let f = 0; f < N; f++) out.push(S.frameGroups.get(f).getUnlinkedInstances('meet_video').map(u => u.instance.trackIdx));
            return out; };
    });
    await page.evaluate(() => { document.getElementById('statusText').textContent = ''; document.getElementById('tbTrackAll').click(); });
    await page.waitForFunction(() => /Tracked \d+ animal|Track All error/.test(document.getElementById('statusText').textContent), { timeout: 60000 });
    const start9 = await page.evaluate(() => { const m = window.__lucid.state.session._idSwitch.results.review.flags[0];
        return m ? { frame: m.frame, look: m.look, a: m.identityA, b: m.identityB } : null; });
    check(start9 && start9.frame === 0 && start9.look.join() === 'videoStart' && start9.a === 0 && start9.b === 1,
        `the review list starts with a check row where every animal is first in view (${JSON.stringify(start9)})`);
    const end9 = await page.evaluate(() => { const r = window.__lucid.state.session._idSwitch.results.review;
        const m = r.flags[r.flags.length - 1]; return m ? { frame: m.frame, look: m.look } : null; });
    check(end9 && end9.frame === 899 && end9.look.join() === 'videoEnd', `the review list ends with a check row at the last tracked frame (${JSON.stringify(end9)})`);
    await page.click('#trackSummaryPrimary').catch(() => {});
    const endNote = await page.evaluate(() => { const r = [...document.querySelectorAll('#idSwitchPanel .id-switch-row.cue-review')].pop(); return r ? r.textContent : ''; });
    check(/the end of the tracking: check who is who/.test(endNote), 'its row says so: …' + endNote.slice(endNote.indexOf('the end of the tracking'), endNote.indexOf('the end of the tracking') + 40));
    const startNote = await page.evaluate(() => { const r = document.querySelector('#idSwitchPanel .id-switch-row.cue-review'); return r ? r.textContent : ''; });
    check(/every animal first in view: note who is who/.test(startNote), 'the first row says why: …' + startNote.slice(startNote.indexOf('every animal'), startNote.indexOf('every animal') + 50));
    // one place at 0:27 (frame 810), between id_0 and id_1
    const key9 = await page.evaluate(async () => {
        const S = window.__lucid.state.session, st = S._idSwitch, R = await import('/ui/id-switch-review.js'), M = await import('/ui/id-switch-modal.js');
        st.results.review.flags = [{ frame: 810, startFrame: 810, identityA: 0, identityB: 1, nameA: 'id_0', nameB: 'id_1', kind: 'onset', score: 0,
            look: ['handover'], switchBackAt: null, cue: 'review' }];
        R.linkIdSwitchResults(st.results); M.refreshIdSwitchPanel(S);
        const P = await import('/pose/single-camera-tracking.js');
        window.__enc = P.pairEncounters(S, 0, 1, 0, 749, { fps: 30 });
        return R.idSwitchRowKey(st.results.review.flags[0]);
    });
    const enc = await page.evaluate(() => window.__enc);
    check(enc.length === 3, `the pair's close encounters before the place's lead-in: three (${JSON.stringify(enc)})`);
    const rowSel9 = `#idSwitchPanel .id-switch-row[data-key="${key9}"]`;
    await page.click(rowSel9 + ' .id-switch-line1');
    const acts9 = await page.evaluate((s) => [...document.querySelectorAll(s + ' .id-switch-actions button')].map(b => b.textContent), rowSel9);
    check(acts9.includes('◂ Earlier encounter'), `the selected place offers "◂ Earlier encounter" (${acts9.join(', ')})`);
    const steps = [];
    for (let i = 0; i < 4; i++) {
        await page.click(rowSel9 + ' .id-switch-back');
        await page.waitForTimeout(150);
        steps.push(await page.evaluate(() => ({ f: window.__lucid.state.currentFrame, st: document.getElementById('statusText').textContent })));
    }
    const want = enc.slice().reverse().map(e => Math.max(0, e.start - 30));
    check(steps.slice(0, 3).every((x, i) => x.f === want[i] && /^Earlier encounter of id_0 ↔ id_1: /.test(x.st) && x.st.includes('(' + (i + 1) + ' back)')),
        `each press goes to 1 s before the next earlier encounter, latest first (${steps.slice(0, 3).map(x => x.f)}; want ${want})`);
    check(/^No earlier close encounter of id_0 and id_1 before this place/.test(steps[3].st) && steps[3].f === want[2],
        'past the first, it says there is none and stays: ' + steps[3].st.slice(0, 60));
    // Fix from a frame before the place: allowed once stepped back, and the dialog says why
    const from9 = want[1] + 20, before9 = await page.evaluate(() => window.__meet());
    await page.evaluate(async (f) => { const I = await import('/pose/initialization.js'); I.navigateToFrame(f); }, from9);
    await page.click(rowSel9 + ' .id-switch-fix');
    const dlg9 = await page.evaluate(() => (document.querySelector('.id-switch-fix-modal') || {}).textContent || '');
    check(/Starts at frame [\d,]+: the frame you are on, before this place \(you went back to an earlier encounter\)/.test(dlg9),
        'the Fix starts at the frame you are on, before the place: ' + dlg9.slice(dlg9.indexOf('Starts at'), dlg9.indexOf('Starts at') + 110));
    await page.click('#idSwitchFixOk');
    const after9 = await page.evaluate(() => window.__meet());
    let bad9 = 0, sw9 = 0;
    for (let f = 0; f < before9.length; f++) for (let q = 0; q < before9[f].length; q++) {
        const t = before9[f][q], w = f < from9 ? t : 1 - t;
        if (after9[f][q] !== w) bad9++; else if (w !== t) sw9++;
    }
    check(bad9 === 0 && sw9 > 0, `it swaps the pair from there to the end (${sw9} detections moved, ${bad9} wrong)`);
    // without stepping back, a frame before the place still falls back to just after it (unchanged)
    await page.evaluate(async () => { const S = window.__lucid.state.session; S._idSwitch.stepBack = null; S._idSwitch.fixes = []; });
    await page.evaluate(async (f) => { const I = await import('/pose/initialization.js'); I.navigateToFrame(f); }, 300);
    await page.click(rowSel9 + ' .id-switch-line1');
    await page.evaluate(async (f) => { const I = await import('/pose/initialization.js'); I.navigateToFrame(f); }, 300);
    await page.click(rowSel9 + ' .id-switch-fix');
    const dlg9b = await page.evaluate(() => (document.querySelector('.id-switch-fix-modal') || {}).textContent || '');
    check(/just after this place/.test(dlg9b), 'without "Earlier encounter", a frame before the place still starts the Fix just after it');
    await page.keyboard.press('Escape');

    console.log('\n10. The image check pre-judges the review list, unless the animals look too alike to tell apart');
    // Two animals meeting every 10 s for 75 s (the image check needs 60 s). The stand-in embedder gives each
    // animal (known by its height in the frame) its own look, and swaps the two looks from 0:40 on: the images
    // then say the labels change hands there although the tracks follow the animals.
    await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js'), AS = await import('/ui/app-state.js');
        const NODES = ['Nose', 'Ear_R', 'Ear_L', 'TTI', 'TailTip', 'Head', 'Trunk', 'Tail_0', 'Tail_1', 'Tail_2',
            'Shoulder_left', 'Shoulder_right', 'Haunch_left', 'Haunch_right', 'Neck'];
        const T = { Nose: [45, 0], Ear_R: [25, -11], Ear_L: [25, 11], Head: [30, 0], Neck: [20, 0], Trunk: [-5, 0], TTI: [-40, 0],
            Shoulder_left: [10, 12], Shoulder_right: [10, -12], Haunch_left: [-25, 15], Haunch_right: [-25, -15],
            Tail_0: [-65, 0], Tail_1: [-88, 0], Tail_2: [-110, 0], TailTip: [-132, 0] };
        const at = (cx, cy, h) => NODES.map(n => { const [x, y] = T[n], c = Math.cos(h), si = Math.sin(h); return [cx + c * x - si * y, cy + si * x + c * y]; });
        const N = 2250, cam = new pd.Camera('look_video', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [1280, 960]);
        const s = new pd.Session([cam], new pd.Skeleton('mouse', NODES, []), ['track_0', 'track_1'], 'look');   // SLEAP's own names: Track All asks nothing
        for (let f = 0; f < N; f++) for (let a = 0; a < 2; a++) {
            const t = f / 30, d = 300 * Math.abs(Math.cos(Math.PI * ((t % 10) / 10)));
            s.addUnlinkedInstance(f, cam.name, new pd.Instance(at(640 + (a ? d : -d), 400 + 60 * a, a ? Math.PI : 0), a, 'predicted', 0.9));
        }
        AS.state.sessions = [s]; AS.state.activeSessionIdx = 0; AS.state.session = s;
        AS.state.totalFrames = N; AS.state.currentFrame = 0; AS.state.fps = 30;
        if (AS.timeline) { AS.timeline.setTotalFrames(N); AS.timeline.setData(s); }
        window.__looks = (alike) => {
            let seed = 11; const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
            const proto = [0, 1].map(a => Float32Array.from({ length: 16 }, (_, i) => Math.sin((alike ? 0 : 3 * a) + i)));
            return async () => ({ views: ['look_video'], inFlight: 2, getEmbeddings: async (frame, items) => items.map(it => {
                const inst = it.group.instances.get('look_video'), a = Math.round((inst.getY(0) - 400) / 60), look = frame >= 1200 ? 1 - a : a;
                return [{ camera: 'look_video', vector: Float32Array.from(proto[look], v => v + 0.3 * (r() - 0.5)) }];
            }) });
        };
    });
    await page.evaluate(() => { document.getElementById('statusText').textContent = ''; document.getElementById('tbTrackAll').click(); });
    await page.waitForFunction(() => /Tracked \d+ animal|Track All error/.test(document.getElementById('statusText').textContent), { timeout: 60000 });
    await page.click('#trackSummaryPrimary').catch(() => {});
    const runLooks = async (alike, pkg) => page.evaluate(async ([alike, pkg]) => {
        const S = window.__lucid.state.session, st = S._idSwitch, R = await import('/ui/id-switch-review.js'), M = await import('/ui/id-switch-modal.js');
        const row = (frame) => ({ frame: frame + 5, startFrame: frame - 5, identityA: 0, identityB: 1, nameA: 'id_0', nameB: 'id_1', kind: 'onset', score: 0,
            look: ['ambiguity'], switchBackAt: null, cue: 'review' });
        // ...and the check rows where every animal is first in view and at the end, which the pre-judge leaves out
        st.results.review.flags = [Object.assign(row(0), { frame: 0, startFrame: 0, look: ['videoStart'] }), row(600), row(1200),
            Object.assign(row(2239), { frame: 2244, startFrame: 2244, look: ['videoEnd'] })];
        delete st.results.image;
        R.linkIdSwitchResults(st.results); M.refreshIdSwitchPanel(S);
        await M.runIdSwitchChecks({ image: true, inject: { createEmbedder: window.__looks(alike), hasWebGPU: async () => true,
            imageModel: pkg ? { key: 'stand-in', name: 'stand-in package', threshold: -1.2, input: 192 } : null } });
        const res = st.results.image, rows = [...document.querySelectorAll('#idSwitchPanel .id-switch-row')];
        const text = (f) => { const el = rows.find(x => Number(x.dataset.frame) === f); return el ? el.querySelector('.id-switch-line2').textContent : ''; };
        return { ok: !!(res && res.ok), reason: res && res.reason, all: res && res.samples && res.samples.embedded === res.samples.of,
                 verdicts: res && res.prejudge ? res.prejudge.rows.map(p => p.verdict) : null, cos: res && res.prejudge ? res.prejudge.pairs.map(q => q.cos) : null,
                 at600: text(605), at1200: text(1205), atEnd: text(2244), atStart: text(0),
                 summary: (document.querySelector('#idSwitchPanel .id-switch-prejudge-summary') || {}).textContent || '',
                 prompt: (document.querySelector('#idSwitchPanel .id-switch-train-prompt') || {}).textContent || '',
                 tip: ((rows.find(x => Number(x.dataset.frame) === 1205) || document).querySelector('.id-switch-prejudge') || {}).title || '' };
    }, [alike, !!pkg]);
    const lk = await runLooks(false);
    check(lk.ok && lk.all, `the image check ran and, with a review list, embedded every image sample (${lk.reason || 'ok'})`);
    check(JSON.stringify(lk.verdicts) === '["kept","swapped"]', `verdicts: the place at 0:20 looks right, the one at 0:40 looks swapped (${JSON.stringify(lk.verdicts)}, cos ${lk.cos})`);
    check(/images: look right/.test(lk.at600) && /images: look swapped/.test(lk.at1200), `the rows say so: "${lk.at600.slice(-30)}" / "${lk.at1200.slice(-30)}"`);
    check(/^Image pre-judge: 1 looks swapped · 1 looks right · 0 unsure/.test(lk.summary) && !/too few/.test(lk.summary), 'the review list\'s summary counts them: ' + lk.summary);
    check(lk.atEnd && !/images/.test(lk.atEnd), 'the end-of-tracking row has no pre-judge (not "too few crops"): ' + lk.atEnd.slice(-60));
    check(/every animal first in view/.test(lk.atStart) && !/images/.test(lk.atStart), 'nor has the row where every animal is first in view: ' + lk.atStart.slice(-60));
    check(/built-in image model/.test(lk.prompt) && /How to train one…/.test(lk.prompt), 'with the built-in model, a prompt to train one for this rig: ' + lk.prompt.slice(0, 60));
    check(/below −0\.2 looks swapped/.test(lk.tip) && /no check of how alike/.test(lk.tip), 'the built-in model: margin 0.2, no gate (row tooltip): ' + lk.tip);
    const bl = await runLooks(true, false);
    check(JSON.stringify(bl.verdicts) === '["unsure","unsure"]', `look-alike animals, the built-in model: no gate, so "unsure" (${JSON.stringify(bl.verdicts)})`);
    check(/^Image pre-judge: 0 look swapped · 0 look right · 2 unsure/.test(bl.summary), 'the built-in model\'s summary: ' + bl.summary);
    await page.click('#idSwitchPanel .image-model-train-open');
    const train = await page.evaluate(() => { const d = document.querySelector('.image-model-modal .image-model-train');
        return d ? { open: d.open, text: d.textContent } : null; });
    check(train && train.open && /train_image_model\.py/.test(train.text) && /Load package folder…/.test(train.text),
        '"How to train one…" opens the image model dialog on its training steps');
    await page.keyboard.press('Escape');
    check(await page.evaluate(() => !document.querySelector('.image-model-modal')), 'Esc closes it');
    const pp = await runLooks(false, true);
    check(JSON.stringify(pp.verdicts) === '["kept","swapped"]' && !pp.prompt, `a model package: the same verdicts, no training prompt (${JSON.stringify(pp.verdicts)})`);
    const al = await runLooks(true, true);
    check(JSON.stringify(al.verdicts) === '["alike","alike"]', `look-alike animals, a model package: no verdict (${JSON.stringify(al.verdicts)}, cos ${al.cos})`);
    check(/images can't tell these two apart/.test(al.at1200) && /^Images can't tell these two animals apart \(how alike they look: [\d.]+; a verdict needs under 0\.70\)/.test(al.summary),
        'the rows and the summary say the images can\'t tell them apart: ' + al.summary);
    // a row with too few crops to judge shows nothing; the summary still counts it
    const few = await page.evaluate(async () => {
        const S = window.__lucid.state.session, M = await import('/ui/id-switch-modal.js'), pj = S._idSwitch.results.image.prejudge;
        pj.rows.forEach((p, i) => { p.verdict = ['sparse', 'unknown'][i]; });
        M.refreshIdSwitchPanel(S);
        const rows = [...document.querySelectorAll('#idSwitchPanel .id-switch-row')];
        const text = (f) => { const el = rows.find(x => Number(x.dataset.frame) === f); return el ? el.querySelector('.id-switch-line2').textContent : ''; };
        return { at600: text(605), at1200: text(1205), summary: (document.querySelector('#idSwitchPanel .id-switch-prejudge-summary') || {}).textContent || '' };
    });
    check(few.at600 && few.at1200 && !/images/.test(few.at600 + few.at1200), `rows with too few crops (or frames) say nothing about images: "${few.at600.slice(-40)}" / "${few.at1200.slice(-40)}"`);
    check(/· 2 too few crops$/.test(few.summary), 'the summary still counts them: ' + few.summary);
    await page.evaluate(async () => (await import('/ui/image-embedder.js')).setActiveImageModel(null));

    console.log('\n11. A Fix on grouped detections, with another pair picked: tracks, groups, the file, the row, and Undo');
    await page.evaluate(async () => {
        const pd = await import('/pose/pose-data.js'), AS = await import('/ui/app-state.js');
        const N = 600, GONE = 300, cam = new pd.Camera('grouped_video', [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [0, 0, 0, 0, 0], [0, 0, 0], [0, 0, 0], [1280, 960]);
        const s = new pd.Session([cam], new pd.Skeleton('mouse', ['n', 'l', 'r', 'c', 't'], []), ['track_0', 'track_1', 'track_2'], 'grouped');
        for (let f = 0; f < N; f++) for (let a = 0; a < (f < GONE ? 3 : 2); a++) {      // the third animal leaves half-way
            const x = 200 + 400 * a + 40 * Math.sin(f / 40), y = 200 + 200 * a;
            s.addUnlinkedInstance(f, cam.name, new pd.Instance([[45, 0], [25, -11], [25, 11], [0, 0], [-40, 0]].map(([i, j]) => [x + i, y + j]), a, 'predicted', 0.9));
            s.createGroupFromUnlinked(f, s.frameGroups.get(f).getUnlinkedInstances(cam.name).slice(-1), 0);
        }
        s.identities = []; s.handIdentity.changes = 0;                                  // as a load leaves it: nobody's work to ask about
        AS.state.sessions = [s]; AS.state.activeSessionIdx = 0; AS.state.session = s;
        AS.state.totalFrames = N; AS.state.currentFrame = 0; AS.state.fps = 30;
        if (AS.timeline) { AS.timeline.setTotalFrames(N); AS.timeline.setData(s); }
        window.__grouped = () => { const out = [];
            for (let f = 0; f < N; f++) out.push(s.instanceGroups.get(f).map(g => { const t = g.instances.get(cam.name).trackIdx; return [t, s.getIdentityIdForTrack(cam.name, t, f), g.identityId]; }));
            return out; };
        // what a save writes, read back: per group, its identity's name and its detection's track name
        window.__groupedFile = async () => {
            const fio = await import('/import-export/file-io.js'), SIO = window.SleapIO;
            const bytes = await SIO.saveSlpToBytes(fio.buildSlpLabelsAllViews(s, AS.state.views, AS.state.videoFiles));
            const labels = await SIO.readSlpStreaming(new File([bytes], 'x.slp'), { openVideos: false, h5wasmUrl: new URL('lib/h5wasm/h5wasm.iife.js', document.baseURI).href });
            let n = 0, differ = 0, first = null;
            for (const rs of labels.sessions) for (const [f, fg] of rs.frameGroups) for (const ig of fg.instanceGroups) {
                const inst = [...(ig.instanceByCamera || ig._instanceByCamera).values()][0], id = ig.identity && ig.identity.name, tr = inst.track && inst.track.name;
                n++;
                if (String(id).replace('id_', '') !== String(tr).replace('track_', '')) { differ++; first = first || { f, id, tr }; }
            }
            return { n, differ, first };
        };
    });
    await page.evaluate(() => { document.getElementById('statusText').textContent = ''; document.getElementById('tbTrackAll').click(); });
    await page.waitForFunction(() => /Tracked \d+ animal|Track All error/.test(document.getElementById('statusText').textContent), { timeout: 60000 });
    await page.click('#trackSummaryPrimary').catch(() => {});
    const inStep = (g) => g.reduce((n, L) => n + L.filter(([t, id, group]) => id !== t || group !== t).length, 0);
    const before11 = await page.evaluate(() => window.__grouped()), file11 = await page.evaluate(() => window.__groupedFile());
    check(inStep(before11) === 0 && file11.n === 1500 && file11.differ === 0, `after Track All every group has its detection's identity, in the saved file too (${JSON.stringify(file11)})`);
    const row11 = '#idSwitchPanel .id-switch-row.cue-review[data-frame="599"]';           // the check row at the end of the tracking
    await page.click(row11 + ' .id-switch-line1');
    const seen11 = () => page.evaluate((s) => { const r = document.querySelector(s); return { key: r.dataset.key, pair: r.querySelector('.id-switch-pair').textContent, fixed: r.classList.contains('is-fixed'),
        ticked: r.querySelector('.id-switch-tick').checked, current: r.classList.contains('is-current'), undo: !!r.querySelector('.id-switch-undo') }; }, row11);
    const row0 = await seen11();
    await page.evaluate(() => window.__lucid.state.session.addIdentity('spare'));          // an identity no detection ever had
    await page.click(row11 + ' .id-switch-fix');
    const dlg11 = () => page.evaluate(() => { const w = document.querySelector('#idSwitchFixIdsOnly');
        return { where: document.querySelector('#idSwitchFixWhere').textContent, warn: getComputedStyle(w).display === 'none' ? '' : w.textContent, a: document.querySelector('#idSwitchFixA').value, b: document.querySelector('#idSwitchFixB').value }; });
    await page.selectOption('#idSwitchFixB', 'spare');
    const sp11 = await dlg11();
    check(sp11.where === '(their identities only)' && /spare is on no track in this video/.test(sp11.warn) && !/edited/.test(sp11.warn),
        `an identity on no track: identities only, and that is the reason given (${JSON.stringify(sp11)})`);
    await page.selectOption('#idSwitchFixB', 'id_2');
    const gone11 = await dlg11();
    check(gone11.where === '(their tracks)' && gone11.warn === '' && gone11.a === 'id_0', `one of the two out of sight since frame 300: still their tracks (${JSON.stringify(gone11)})`);
    await page.click('#idSwitchFixOk');
    const after11 = await page.evaluate(() => window.__grouped()), st11 = await status(), from11 = await page.evaluate(() => window.__lucid.state.session._idSwitch.fixes[0].from);
    let bad11 = 0;
    for (let f = 0; f < 600; f++) before11[f].forEach(([t], q) => { if (after11[f][q][0] !== (f < from11 ? t : t === 0 ? 2 : t)) bad11++; });
    check(/^Fixed: swapped id_0 ↔ id_2/.test(st11) && from11 > 300 && from11 < 599 && bad11 === 0, `the animal in view has the other's track from frame ${from11} on, nothing else moved (${bad11} wrong): ${st11.slice(0, 70)}`);
    const fileFix = await page.evaluate(() => window.__groupedFile());
    check(inStep(after11) === 0 && fileFix.n === 1500 && fileFix.differ === 0, `every group still has its detection's identity (${inStep(after11)} do not), in the saved file too (${JSON.stringify(fileFix)})`);
    const fixed11 = await seen11();
    check(fixed11.fixed && fixed11.ticked && fixed11.current && fixed11.undo && fixed11.key !== row0.key,
        `the row, now about the other animal, is selected, Fixed and ticked, with Undo (${JSON.stringify(fixed11)})`);
    if (fixed11.undo) {
        await page.click(row11 + ' .id-switch-undo');
        check(JSON.stringify(await page.evaluate(() => window.__grouped())) === JSON.stringify(before11), 'Undo restores every track, identity and group');
        const undone11 = await seen11();
        check(undone11.key === row0.key && undone11.pair === row0.pair && !undone11.fixed && !undone11.ticked, `…and the row, its names and its tick (${JSON.stringify(undone11)})`);
    }

    check(errs.length === 0, 'no page errors' + (errs.length ? ': ' + errs.join(' | ') : ''));
} finally {
    if (browser) await browser.close();
    server.close();
}
console.log(fails ? `\n✗ ${fails} check(s) failed` : '\n✓ all checks passed');
process.exit(fails ? 1 : 0);
