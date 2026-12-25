// frame-alignment.js — is frame N the same moment in every view?
//
// LUC3D gives every view the same frame number (`seekToFrame`, triangulation,
// tracking). That is right only while every camera has a frame for every
// trigger. A camera that lost frames partway, started late or ran at a rate of
// its own shows another moment from there on, and its 3D is wrong with nothing
// on screen to say so. This module finds such cameras and words the warning. It
// changes no frame number and writes nothing.
//
// What it goes by, surest first; a camera one of them speaks for is not asked
// about by the next:
//  1. campy's `alignment.json` (campy-align: the trigger behind every frame),
//     with `aligned.csv` in the camera's folder for where the first loss is.
//  2. `frametimes.npy` in each camera's folder (campy: every frame's number and
//     time), where there is no alignment.json. Only a file with as many frames
//     as the camera's video: older campy wrote each recording's over the last
//     one's, so a folder of several videos holds the times of one of them.
//  3. The videos' own frame rates. Some recorders store each camera's real rate
//     (frames / seconds), and then a camera that lost frames reads slower. Over
//     936 sessions of a 5-camera rig the rates of cameras in step differed by at
//     most 0.0005 %; the one session that lost frames read 0.29 % apart.
//  4. The frame counts, only when far apart. A plain difference says nothing:
//     cameras stop a few frames apart (1,001 of 1,010 sessions of that rig, up
//     to 516 frames and 1.3 %), and a recorder that stops every camera at a set
//     count hides a loss.
//
// Not seen: a loss in a recording without any of these whose cameras stop at a
// set count, or whose videos all say one nominal rate (a recorder's raw chunk
// files can: the one session above reads 25 fps in all of them). DOM-free, so Node tests and the command line load it.

import { parseCampyJson } from './campy-session.js?v=430269d5867a';

/** Rates further apart than this fraction, and by this many frames, are not one clock's. */
export var RATE_FRACTION = 2e-5;
export var RATE_FRAMES = 3;
/** Rates further apart than this are two frame rates, not lost frames. */
export var OWN_RATE_FRACTION = 0.01;
/** Counts further apart than this fraction, and by this many seconds, are worth a word. */
export var COUNT_FRACTION = 0.05;
export var COUNT_SECONDS = 3;
/** campy-align calls a trigger not periodic when more steps than this share are irregular. */
var IRREGULAR_SHARE = 0.2;

function relPathOf(file) { return (file && (file.webkitRelativePath || file.name)) || ''; }
function dirOf(path) { var i = path.lastIndexOf('/'); return i < 0 ? '' : path.substring(0, i); }
function baseOf(path) { return path.substring(path.lastIndexOf('/') + 1); }
function count(n) { return Math.round(n).toLocaleString('en-US'); }
function plural(n, one) { return count(n) + ' ' + one + (Math.round(n) === 1 ? '' : 's'); }
function fpsText(fps) { return (Math.round(fps * 100) / 100).toLocaleString('en-US') + ' fps'; }

// ------------------------------------------------------------------ the files

/**
 * campy's timing files among a picked folder's files: the shallowest
 * alignment.json with the camera folders beside it, or, without one, the
 * shallowest folder whose camera folders hold a frametimes.npy.
 *
 * @param {ArrayLike<File>} files — with `webkitRelativePath`
 * @returns {{alignment: File|null, cameras: Array<{dir: string, aligned: File|null, times: File|null}>}|null}
 */
export function findFrameTimingFiles(files) {
    var alignment = null, depth = Infinity, byRoot = new Map();
    Array.from(files || []).forEach(function (f) {
        var rel = relPathOf(f), base = baseOf(rel), dir = dirOf(rel);
        if (base === 'alignment.json') {
            var d = rel.split('/').length;
            if (d < depth) { alignment = f; depth = d; }
        } else if ((base === 'aligned.csv' || base === 'frametimes.npy') && dir) {
            var root = dirOf(dir);
            if (!byRoot.has(root)) byRoot.set(root, new Map());
            var cams = byRoot.get(root);
            if (!cams.has(dir)) cams.set(dir, { dir: dir, aligned: null, times: null });
            cams.get(dir)[base === 'aligned.csv' ? 'aligned' : 'times'] = f;
        }
    });
    if (alignment) {
        var beside = byRoot.get(dirOf(relPathOf(alignment)));
        return { alignment: alignment, cameras: beside ? Array.from(beside.values()) : [] };
    }
    var best = null;
    byRoot.forEach(function (cams, root) {
        var timed = Array.from(cams.values()).filter(function (c) { return c.times; });
        if (timed.length < 2) return;
        var d = root ? root.split('/').length : 0;
        if (!best || d < best.depth) best = { depth: d, cameras: timed };
    });
    return best ? { alignment: null, cameras: best.cameras } : null;
}

/** `findFrameTimingFiles` as a flat list, for a prompt that passes on only some of a folder's files. */
export function frameTimingFilesAmong(files) {
    var found = findFrameTimingFiles(files);
    if (!found) return [];
    var out = found.alignment ? [found.alignment] : [];
    found.cameras.forEach(function (c) {
        if (c.aligned) out.push(c.aligned);
        if (c.times) out.push(c.times);
    });
    return out;
}

/** A 2-row float64 .npy (campy's frametimes: frame numbers, seconds) as its rows, or null. */
export function parseFrameTimes(buffer) {
    var b = new Uint8Array(buffer);
    if (b.length < 12 || b[0] !== 0x93 || String.fromCharCode(b[1], b[2], b[3], b[4], b[5]) !== 'NUMPY') return null;
    var view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    var start = b[6] === 1 ? 10 : 12;
    var data = start + (b[6] === 1 ? view.getUint16(8, true) : view.getUint32(8, true));
    var header = '';
    for (var i = start; i < Math.min(data, b.length); i++) header += String.fromCharCode(b[i]);
    var shape = /'shape':\s*\((\d+),\s*(\d+)\)/.exec(header);
    if (!shape || +shape[1] !== 2 || !/'descr':\s*'<f8'/.test(header) || !/'fortran_order':\s*False/.test(header)) return null;
    var n = +shape[2];
    if (b.length < data + n * 16) return null;
    var all = new Float64Array(b.slice(data, data + n * 16).buffer);
    return { numbers: all.subarray(0, n), seconds: all.subarray(n, 2 * n) };
}

/**
 * One camera's frame times as its period and the triggers it has no frame for.
 * A frame timed late and the next on time are no loss: the step after a gap
 * gives back what it took.
 *
 * @returns {{frames: number, period: number, gaps: Array<{row: number, trigger: number, missing: number}>}|null}
 *   `row`: the last frame before the gap (0-based); `trigger`: the first one
 *   missing, counted from the camera's first frame
 */
export function summarizeFrameTimes(seconds) {
    var n = seconds.length;
    if (n < 3) return null;
    var steps = new Float64Array(n - 1);
    for (var i = 1; i < n; i++) steps[i - 1] = seconds[i] - seconds[i - 1];
    var period = Float64Array.from(steps).sort()[(n - 1) >> 1];
    if (!(period > 0)) return null;
    var gaps = [], trigger = 0;
    for (var j = 0; j < n - 1; j++) {
        var s = Math.max(0, Math.round(steps[j] / period));
        if (s > 1) gaps.push({ row: j, trigger: trigger + 1, missing: s - 1 });
        else if (s === 0 && gaps.length && j - gaps[gaps.length - 1].row < 10) gaps[gaps.length - 1].missing--;
        trigger += s;
    }
    return { frames: n, period: period, gaps: gaps.filter(function (g) { return g.missing > 0; }) };
}

/**
 * The first row of campy's aligned.csv after which triggers have no frame,
 * other than where the trigger paused for every camera; -1 for none.
 */
function firstLossInAlignedCsv(text, pauses) {
    var lines = text.split('\n');
    var column = lines[0].trim().split(',').indexOf('trigger');
    if (column < 0) return -1;
    var last = NaN;
    for (var i = 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        var trigger = +lines[i].split(',')[column];
        var missing = trigger - last - 1;
        if (missing > 0) {
            pauses.forEach(function (p) {
                missing -= Math.max(0, Math.min(trigger, p.first_trigger + p.triggers) - Math.max(last + 1, p.first_trigger));
            });
            if (missing > 0) return i - 2;
        }
        last = trigger;
    }
    return -1;
}

/**
 * Read a folder's timing files into what `findViewsOutOfStep` compares. Null
 * when there are none or none could be read. Never throws.
 *
 * @param {ArrayLike<File>} files
 * @param {(file: File) => Promise<ArrayBuffer>} readBytes
 */
export async function readFrameTiming(files, readBytes) {
    var found = findFrameTimingFiles(files);
    if (!found) return null;
    var warn = function (f, e) { console.warn('[frame-alignment] could not read ' + relPathOf(f) + ':', e); };
    var readTimes = async function (f) {
        try {
            var t = parseFrameTimes(await readBytes(f));
            return t && summarizeFrameTimes(t.seconds);
        } catch (e) { warn(f, e); return null; }
    };
    if (!found.alignment) {
        var cameras = [];
        for (var i = 0; i < found.cameras.length; i++) {
            var summary = await readTimes(found.cameras[i].times);
            if (summary) cameras.push(Object.assign({ dir: found.cameras[i].dir, name: baseOf(found.cameras[i].dir) }, summary));
        }
        return cameras.length > 1 ? { source: 'frametimes.npy', cameras: cameras } : null;
    }
    var json = null;
    try { json = parseCampyJson(new TextDecoder().decode(await readBytes(found.alignment))); } catch (e) { warn(found.alignment, e); }
    if (!json || !json.cameras) return null;
    var root = dirOf(relPathOf(found.alignment));
    var pauses = Array.isArray(json.trigger_pauses) ? json.trigger_pauses : [];
    var paused = pauses.reduce(function (sum, p) { return sum + p.triggers; }, 0);
    var out = [];
    for (var name in json.cameras) {
        var c = json.cameras[name];
        var cam = {
            name: name, dir: (root ? root + '/' : '') + name, frames: c.frames, placed: !!c.aligned,
            lost: (c.dropped_by_campy || 0) + (c.missed_by_camera || 0), after: -1,
            first: c.first_trigger, unsure: !!c.start_unsure, drift: 0, fps: null, ownRate: false,
        };
        var own = found.cameras.find(function (x) { return x.dir === cam.dir; });
        if (cam.lost > 0 && own && own.aligned) {
            try { cam.after = firstLossInAlignedCsv(new TextDecoder().decode(await readBytes(own.aligned)), pauses); } catch (e) { warn(own.aligned, e); }
        }
        // campy-align counts a camera that ran at a rate of its own as aligned with
        // nothing missed, and says so only in a warning.
        var irregular = (c.warnings || []).reduce(function (most, w) {
            var m = /^(\d+) steps between frames are not a whole number/.exec(w);
            return m ? Math.max(most, +m[1]) : most;
        }, 0);
        if (cam.placed && irregular > IRREGULAR_SHARE * (c.frames - 1)) {
            cam.ownRate = true;
            var times = own && own.times ? await readTimes(own.times) : null;
            if (times) cam.fps = 1 / times.period;
        } else if (cam.placed && c.make === 'ratcam' && c.frames > 1) {
            // On its own clock, timed against the trigger's pulses.
            var triggers = c.last_trigger - c.first_trigger;
            cam.drift = triggers - paused - (c.frames - 1);
            cam.fps = (c.frames - 1) / (triggers * json.trigger_period_s);
        }
        out.push(cam);
    }
    return { source: 'alignment.json', fps: 1 / json.trigger_period_s, cameras: out };
}

// ------------------------------------------------------------------ the check

/** The value most of `values` are within `tolerance` (a fraction) of; on a tie the larger, or the `lower`. */
function commonValue(values, tolerance, lower) {
    var best = null, most = 0;
    values.slice().sort(function (a, b) { return lower ? a - b : b - a; }).forEach(function (v) {
        var n = values.filter(function (w) { return Math.abs(w - v) <= tolerance * v; }).length;
        if (n > most) { best = v; most = n; }
    });
    return best;
}

function fromAlignment(cameras, timing, items) {
    var placed = cameras.filter(function (c) { return c.placed && c.first != null; });
    var start = commonValue(placed.map(function (c) { return Math.round(c.first); }), 0, true);
    cameras.forEach(function (c) {
        if (!c.placed) items.push({ name: c.view, kind: 'unplaced' });
        else if (c.ownRate || Math.abs(c.drift) >= RATE_FRAMES) {
            items.push({ name: c.view, kind: 'own-rate', fps: c.fps, others: timing.fps, frames: Math.round(Math.abs(c.drift)) });
        } else if (c.lost > 0) items.push({ name: c.view, kind: 'lost', frames: c.lost, after: c.after });
        else {
            var late = c.first - start;     // a RatCam's first frame is between two triggers
            if (Math.abs(late) >= (c.unsure ? 2 : 1)) items.push({ name: c.view, kind: late > 0 ? 'late' : 'early', frames: Math.round(Math.abs(late)) });
        }
    });
}

function fromFrameTimes(cameras, items) {
    // With two cameras nothing here says which one follows the trigger. The slower is named:
    // a camera that can't keep up is the likelier fault.
    var period = commonValue(cameras.map(function (c) { return c.period; }), 1e-3, true);
    var inTime = cameras.filter(function (c) { return Math.abs(c.period / period - 1) <= 1e-3; });
    cameras.forEach(function (c) {
        if (inTime.indexOf(c) < 0) {
            items.push({ name: c.view, kind: 'own-rate', fps: 1 / c.period, others: 1 / period, frames: 0 });
            return;
        }
        // A gap every camera has is a pause of the trigger: the views still match.
        // Cameras can start a few triggers apart, so a pause is looked for within a second.
        var lost = 0, after = -1;
        c.gaps.forEach(function (g) {
            var shared = inTime.length < 2 ? 0 : g.missing;
            inTime.forEach(function (o) {
                if (o === c) return;
                shared = Math.min(shared, o.gaps.reduce(function (sum, h) {
                    return Math.abs(h.trigger - g.trigger) * period <= 1 ? Math.max(sum, h.missing) : sum;
                }, 0));
            });
            if (g.missing > shared) {
                if (after < 0) after = g.row;
                lost += g.missing - shared;
            }
        });
        if (lost > 0) items.push({ name: c.view, kind: 'lost', frames: lost, after: after });
    });
}

/**
 * The views whose frame numbers are not the other views', or null when none
 * are known to be.
 *
 * @param {Array<{name: string, path: string, frames: number, seconds: number|null}>|null} videos —
 *   the loaded views: the video's relative path, its frame count, and its length
 *   where the file gives one. Null when no video is loaded (the command line):
 *   then only alignment.json is used, for every camera in it.
 * @param {object|null} timing — `readFrameTiming`'s
 * @returns {Array<{name: string, kind: string}>|null} in the order of `videos`
 */
export function findViewsOutOfStep(videos, timing) {
    var items = [], covered = new Set();
    if (timing) {
        var exact = timing.source === 'frametimes.npy';
        var cameras = [];
        if (!videos) {
            if (!exact) cameras = timing.cameras.map(function (c) { return Object.assign({ view: c.name }, c); });
        } else {
            videos.forEach(function (v) {
                var dir = dirOf(v.path || '');
                var c = dir && timing.cameras.find(function (x) { return x.dir === dir; });
                // A folder can hold another video than the one these times are of.
                if (!c || Math.abs(c.frames - v.frames) > (exact ? 1 : 0.02 * c.frames)) return;
                cameras.push(Object.assign({ view: v.name }, c));
            });
        }
        if (cameras.length > 1) {
            if (exact) fromFrameTimes(cameras, items); else fromAlignment(cameras, timing, items);
            cameras.forEach(function (c) { covered.add(c.view); });
        }
    }
    if (!videos) return items.length ? items : null;

    var timed = videos.filter(function (v) { return v.seconds > 0 && v.frames > 1; });
    var rate = commonValue(timed.map(function (v) { return v.frames / v.seconds; }), RATE_FRACTION);
    timed.forEach(function (v) {
        if (covered.has(v.name)) return;
        var own = v.frames / v.seconds, off = rate * v.seconds - v.frames;
        if (Math.abs(own / rate - 1) <= RATE_FRACTION || Math.abs(off) <= RATE_FRAMES) return;
        covered.add(v.name);
        items.push(Math.abs(own / rate - 1) > OWN_RATE_FRACTION
            ? { name: v.name, kind: 'own-rate', fps: own, others: rate, frames: 0 }
            : { name: v.name, kind: off > 0 ? 'fewer' : 'more', frames: Math.abs(off) });
    });

    var counted = videos.filter(function (v) { return v.frames > 0; });
    var frames = commonValue(counted.map(function (v) { return v.frames; }), COUNT_FRACTION);
    counted.forEach(function (v) {
        if (covered.has(v.name)) return;
        var off = Math.abs(v.frames - frames);
        if (off > COUNT_FRACTION * Math.max(frames, v.frames) && off > COUNT_SECONDS * (rate || 30)) {
            items.push({ name: v.name, kind: 'count', frames: v.frames, others: frames });
        }
    });
    if (!items.length) return null;
    var order = videos.map(function (v) { return v.name; });
    return items.sort(function (a, b) { return order.indexOf(a.name) - order.indexOf(b.name); });
}

// ------------------------------------------------------------------ the words

/** One view's trouble, in words. Frame numbers as the readout shows them (from 1). */
export function outOfStepText(item) {
    var n = item.name;
    switch (item.kind) {
        case 'lost':
            return n + ' lost ' + plural(item.frames, 'frame')
                + (item.after >= 0 ? (Math.round(item.frames) === 1 ? ' after frame ' : ', the first after frame ') + count(item.after + 1) : '');
        case 'late': return n + ' starts ' + plural(item.frames, 'frame') + ' after the others';
        case 'early': return n + ' starts ' + plural(item.frames, 'frame') + ' before the others';
        case 'own-rate':
            if (item.fps && item.others && Math.abs(item.fps / item.others - 1) > OWN_RATE_FRACTION) {
                return n + ' ran at ' + fpsText(item.fps) + ', the others at ' + fpsText(item.others);
            }
            return n + ' ran on its own clock' + (item.frames ? ', ' + plural(item.frames, 'frame') + ' from the others by the end' : '');
        case 'unplaced': return n + ' could not be placed on the trigger by campy-align';
        case 'fewer':
        case 'more':
            return n + ' has about ' + plural(item.frames, 'frame') + ' ' + item.kind + ' than the others for the same time';
        default:
            return n + ' has ' + plural(item.frames, 'frame') + ', the others about ' + count(item.others)
                + ' (another frame rate, or it stopped early)';
    }
}

/**
 * The warning for a status line, or '' when every view is in step. Names at
 * most three views. "May be" when all there is to go by is the frame counts.
 */
export function outOfStepNote(items) {
    if (!items || !items.length) return '';
    var sure = items.some(function (i) { return i.kind !== 'count'; });
    return (sure ? 'views out of step: ' : 'views may be out of step: ')
        + items.slice(0, 3).map(outOfStepText).join('; ')
        + (items.length > 3 ? '; and ' + plural(items.length - 3, 'more view') : '');
}

/**
 * A load's status with the warning added: 'success' (or 'info') becomes
 * 'warning', 'error' stays. `named` puts the session's name before it, where
 * the message is about several.
 */
export function withOutOfStep(message, kind, session, named) {
    var note = outOfStepNote(session && session.outOfStep);
    if (!note) return { message: message, kind: kind };
    return { message: message + ' — ' + (named ? session.name + ': ' : '') + note, kind: kind === 'error' ? 'error' : 'warning' };
}
