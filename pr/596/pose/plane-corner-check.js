/**
 * pose/plane-corner-check.js — do the cameras that clicked a plane's corner
 * agree on it, and if not, which camera is off.
 *
 * campy-live-view's rule for the cage it draws (`Draft` and `CageStatus`,
 * campy/liveview.py), used by Define Planes' Click corners
 * (`ui/plane-click-corners.js`):
 *  - A corner clicked in 2 or more cameras is triangulated, and its cameras
 *    agree when every click is within `CORNER_AGREE_PX` (12 px) of where the
 *    point lands in that camera.
 *  - When they don't and 3 or more saw it, the camera that is off is the one
 *    without which the others agree best (the solve spreads one camera's
 *    error over all of them, so the largest error is not always its own), if
 *    the others then agree. Its cross goes where the others put the corner.
 *
 * Saving a cage (ui/campy-cage-panel.js) asks `cornerSaveProblem` of each
 * floor corner: the same 12 px, but the cameras that are off may be several
 * (`cornerMajority`).
 *
 * Errors are in each camera's own pixels against the clicks; the solve takes
 * undistorted clicks, as `triangulatePlane` (ui/plane-definition.js) does.
 *
 * DOM-free. Depends on: pose/triangulation-core.js.
 */
import { triangulatePointDLT, reprojectPointCamera } from './triangulation-core.js?v=184fe74b2e70';

/** A corner whose cameras disagree by more than this (px) is red (campy's CAGE_CLICK_PX). */
export const CORNER_AGREE_PX = 12;

/**
 * Where the clicks put the corner, or null.
 * @param {{camera:Object, xy:number[]}[]} obs
 * @returns {number[]|null}
 */
function solve(obs) {
    var und = obs.map(function (o) {
        return o.camera.undistortPoint ? o.camera.undistortPoint(o.xy) : o.xy;
    });
    var X = triangulatePointDLT(und, obs.map(function (o) { return o.camera.projectionMatrix; }));
    return X && X.every(Number.isFinite) ? X : null;
}

/** How far (px) the farthest click is from where `X` lands in its camera; Infinity if one can't say. */
function worstError(X, obs) {
    var worst = 0;
    for (var i = 0; i < obs.length; i++) {
        var p = reprojectPointCamera(X, obs[i].camera);
        var d = p ? Math.hypot(p[0] - obs[i].xy[0], p[1] - obs[i].xy[1]) : NaN;
        if (!(d <= worst)) worst = Number.isFinite(d) ? d : Infinity;
    }
    return worst;
}

/**
 * One corner's check.
 * @param {{name:string, camera:Object, xy:number[]}[]} obs - Its clicks, one per camera.
 * @param {number} [tol] - px, default `CORNER_AGREE_PX`.
 * @returns {{views:number, X:number[]|null, worst:number, agree:boolean,
 *            off:{name:string, X:number[], at:number[]|null, px:number}|null}}
 *   `worst` NaN under 2 cameras; `off` names the camera that is off, the
 *   corner where the others put it (`X`), where that lands in it (`at`) and
 *   how far its click is from there (`px`).
 */
export function checkCorner(obs, tol) {
    if (tol == null) tol = CORNER_AGREE_PX;
    var out = { views: obs.length, X: null, worst: NaN, agree: false, off: null };
    if (obs.length < 2) return out;
    out.X = solve(obs);
    out.worst = out.X ? worstError(out.X, obs) : Infinity;
    out.agree = out.worst <= tol;
    if (out.agree || obs.length < 3) return out;
    var best = null;
    for (var leave = 0; leave < obs.length; leave++) {
        var keep = obs.filter(function (_o, i) { return i !== leave; });
        var X = solve(keep);
        if (!X) continue;
        var rest = worstError(X, keep);
        if (best === null || rest < best.rest) best = { rest: rest, i: leave, X: X };
    }
    if (best && best.rest <= tol) {
        var o = obs[best.i];
        var at = reprojectPointCamera(best.X, o.camera);
        out.off = {
            name: o.name, X: best.X, at: at || null,
            px: at ? Math.hypot(at[0] - o.xy[0], at[1] - o.xy[1]) : Infinity,
        };
    }
    return out;
}

/**
 * Which of a corner's cameras agree on it, when one camera alone is not the
 * answer (campy's check before it saves a cage): every pair of cameras
 * proposes the corner, the proposal most cameras land within `tol` of wins
 * (then the smaller total error), and it is solved again from those. Only a
 * strict majority of 2 or more is trusted to say the rest are off.
 * @param {{name:string, camera:Object, xy:number[]}[]} obs - Its clicks.
 * @param {number} [tol] - px, default `CORNER_AGREE_PX`.
 * @returns {{agree:boolean, worst:number, X:number[]|null,
 *            off:{name:string, at:number[]|null, px:number}[]|null}}
 *   `agree` when every camera is within `tol`; else `off` the cameras outside
 *   the majority (where it puts the corner in each, and how far their click
 *   is from there), or null when no majority agrees.
 */
export function cornerMajority(obs, tol) {
    if (tol == null) tol = CORNER_AGREE_PX;
    var out = { agree: obs.length < 2, worst: NaN, X: null, off: null };
    if (obs.length < 2) return out;
    out.X = solve(obs);
    out.worst = out.X ? worstError(out.X, obs) : Infinity;
    out.agree = out.worst <= tol;
    if (out.agree) return out;
    var dist = function (X, o) {
        var p = reprojectPointCamera(X, o.camera);
        var d = p ? Math.hypot(p[0] - o.xy[0], p[1] - o.xy[1]) : Infinity;
        return Number.isFinite(d) ? d : Infinity;
    };
    var inliers = function (X) { return obs.filter(function (o) { return dist(X, o) <= tol; }); };
    var best = null;
    for (var i = 0; i < obs.length; i++) {
        for (var j = i + 1; j < obs.length; j++) {
            var X = solve([obs[i], obs[j]]);
            if (!X) continue;
            var ins = inliers(X);
            var err = ins.reduce(function (a, o) { return a + dist(X, o); }, 0);
            if (!best || ins.length > best.ins.length || (ins.length === best.ins.length && err < best.err)) best = { ins: ins, err: err };
        }
    }
    if (!best || best.ins.length < 2) return out;
    var Xm = solve(best.ins);
    if (!Xm) return out;
    var keep = inliers(Xm);
    if (keep.length < 2 || !(keep.length * 2 > obs.length)) return out;
    out.off = obs.filter(function (o) { return keep.indexOf(o) < 0; }).map(function (o) {
        var at = reprojectPointCamera(Xm, o.camera);
        return { name: o.name, at: at || null, px: dist(Xm, o) };
    });
    out.X = Xm;
    return out;
}

function px(v) { return v < 10 ? v.toFixed(1) : String(Math.round(v)); }

/**
 * Why a cage's corner stops a save, or null when its cameras agree (or it
 * has fewer than 2): the cameras that are off (`cornerMajority`), else that
 * they disagree.
 * @param {string} node - The node's name.
 * @param {{name:string, camera:Object, xy:number[]}[]} obs
 * @param {number} [tol]
 * @returns {string|null}
 */
export function cornerSaveProblem(node, obs, tol) {
    if (tol == null) tol = CORNER_AGREE_PX;
    var m = cornerMajority(obs, tol);
    if (m.agree) return null;
    if (m.off && m.off.length) {
        var far = Math.max.apply(null, m.off.map(function (o) { return o.px; }));
        var one = m.off.length === 1;
        return node + ': ' + m.off.map(function (o) { return o.name; }).join(', ') + (one ? ' is ' : ' are ') +
            (Number.isFinite(far) ? px(far) : '?') + ' px from where the others put it: drag it there, or turn it off in ' +
            (one ? 'that view' : 'those views') + ' (right click)';
    }
    return node + ': its cameras (' + obs.map(function (o) { return o.name; }).join(', ') + ') disagree by ' +
        (Number.isFinite(m.worst) ? px(m.worst) : '?') + ' px (at most ' + tol + ')';
}

/**
 * What the panel says about one corner: green when its cameras agree, red
 * when they don't, yellow when it needs another camera (campy's CageStatus).
 * @param {number} k - 0-based corner number.
 * @param {string} node - The node's name.
 * @param {Object} check - `checkCorner`'s answer.
 * @param {string[]} cameras - Names of the cameras that clicked it.
 * @param {number} [tol]
 * @returns {{text:string, kind:'fine'|'warn'|'need'}}
 */
export function cornerLine(k, node, check, cameras, tol) {
    if (tol == null) tol = CORNER_AGREE_PX;
    var head = 'Corner ' + (k + 1) + ' (' + node + '): ';
    if (check.views < 2) {
        return {
            kind: 'need',
            text: head + 'in ' + check.views + ' camera' + (check.views === 1 ? '' : 's') +
                ': click it in ' + (check.views ? 'another' : '2 cameras'),
        };
    }
    if (check.agree) {
        return { kind: 'fine', text: head + check.views + ' cameras agree within ' + px(check.worst) + ' px' };
    }
    if (check.off) {
        return {
            kind: 'warn',
            text: head + check.off.name + ' is ' + px(check.off.px) +
                ' px from where the others put it: drag its red circle onto its cross there',
        };
    }
    return {
        kind: 'warn',
        text: head + 'its cameras (' + cameras.join(', ') + ') disagree by ' +
            (Number.isFinite(check.worst) ? px(check.worst) : '?') + ' px (at most ' + tol +
            '): is it the same corner in each? Drag a red circle where it belongs',
    };
}

/**
 * The panel's first line: green when the plane is ready (3+ corners, each
 * agreed on by 2+ cameras), else red with the first thing missing.
 * @param {{kind:string, text:string}[]} lines - `cornerLine` per corner.
 * @returns {{text:string, kind:'fine'|'warn'}}
 */
export function cornersSummary(lines) {
    var n = lines.length;
    var problem = null;
    if (n < 3) problem = n + ' corner' + (n === 1 ? '' : 's') + ' so far: a plane needs 3 or more';
    for (var i = 0; !problem && i < n; i++) if (lines[i].kind !== 'fine') problem = lines[i].text;
    if (problem) return { kind: 'warn', text: 'Not ready: ' + problem };
    return { kind: 'fine', text: 'Ready: the cameras agree on all ' + n + ' corners' };
}
