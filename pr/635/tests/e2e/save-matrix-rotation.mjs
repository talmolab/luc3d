/**
 * save-matrix-rotation.mjs — a calibration that gives a camera's rotation as a 3x3
 * matrix saves to a `.slp` Python opens, with every camera where it was.
 *
 * LUC3D takes a rotation as 3 numbers or as a 3x3 and keeps it as given. Both save
 * paths wrote the 3x3 into the file, and Python's `load_slp` refuses the whole file
 * for one such camera ("_rvec must be ... of size (3,)"), so SLEAP does too.
 *
 *  A. Open a project, File ▸ Load Calibration with 3x3 rotations, File ▸ Save: the
 *     eager writer and the streaming one. Python opens each save and its cameras
 *     project to the same pixels as the calibration's own matrices.
 *  B. A file saved that way before the fix, two sessions, by three loaders: LUC3D shows
 *     the cameras where they are, and a save repairs the file, also the session the lazy
 *     and the folder loader leave closed.
 *  C. A camera given as 3 numbers is written as those 3 numbers.
 *  D. The Session tab's camera details open for a 3x3.
 *
 * The cameras include one turned exactly 180 degrees and two near it, with the digits
 * calibration files are printed with: there the angle from acos(trace) is wrong by
 * hundreds of pixels.
 *
 * Needs `uv` for Python (skipped without it).
 *
 * Run: node tests/e2e/save-matrix-rotation.mjs   (serves the app itself; PORT= to move it)
 */
import { startServer, launchBrowser } from './lib/harness.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PY_SPEC = process.env.SLEAP_IO_SPEC || 'sleap-io==0.9.5';
const MAX_PX = 0.1;   // the 4-digit camera's own rounding is 0.04 px

let fails = 0;
const check = (c, m, got) => {
    console.log((c ? '  ✓ ' : '  ✗ ') + m + (!c && got !== undefined ? ' — got ' + JSON.stringify(got) : ''));
    if (!c) fails++;
};

if (spawnSync('uv', ['--version'], { encoding: 'utf8' }).status !== 0) {
    console.log('SKIP: no uv (Python reads each save)');
    process.exit(0);
}

const PY_WRITE = `
import json, os, sys
import h5py
import numpy as np
import sleap_io as sio
from sleap_io.model.camera import Instance3D

out = sys.argv[1]
sk = sio.Skeleton(nodes=["nose", "tail"], edges=[("nose", "tail")])
T = [sio.Track(name="mouse1"), sio.Track(name="mouse2")]
K = [[1000.0, 0.0, 640.0], [0.0, 1000.0, 512.0], [0.0, 0.0, 1.0]]

def turned(axis, angle):
    k = np.array(axis, dtype=float) / np.linalg.norm(axis)
    X = np.array([[0, -k[2], k[1]], [k[2], 0, -k[0]], [-k[1], k[0], 0]])
    return np.eye(3) + np.sin(angle) * X + (1 - np.cos(angle)) * X @ X

# name: rotation as a calibration file gives it. "rounded" is the digits it is printed with.
CAMS = {
    "generic": turned([0.3, -0.8, 0.5], 1.2),
    "half_turn": turned([1.0, 0.4, 0.2], np.pi).round(8),
    "near_half_turn": turned([1.0, 0.4, 0.2], np.pi - 0.01).round(6),
    "near_half_turn_4_digits": turned([-0.2, 1.0, 0.1], np.pi - 0.003).round(4),
    "none": np.eye(3),
    "numbers": [0.1, -0.2, 0.3],
}
OTHER = {"other_half_turn": turned([0.1, 0.2, 1.0], np.pi).round(8), "other_generic": turned([1, 1, 1], 0.7)}
cameras = {}
for i, (name, r) in enumerate({**CAMS, **OTHER}.items()):
    cameras[name] = {"name": name, "size": [1280, 1024], "matrix": K, "distortions": [0.0] * 5,
                     "rotation": np.asarray(r).tolist(), "translation": [10.0 * i, -20.0, 500.0 + i]}

def session(names, base):
    cams, videos, frames = [], [], []
    for i, n in enumerate(names):
        c = sio.Camera(name=n, rvec=np.array([0.0, 0.1 * i, 0.0]), tvec=np.array([0.0, 0.0, 500.0]),
                       matrix=np.array(K), dist=np.zeros(5), size=(1280, 1024))
        v = sio.Video(filename=n + ".mp4", open_backend=False)
        v.backend_metadata["shape"] = (100, 1024, 1280, 1)
        cams.append(c); videos.append(v)
        frames.append([sio.LabeledFrame(video=v, frame_idx=f, instances=[
            sio.PredictedInstance.from_numpy(np.array([[base + 10.0 * i + 50 * t + f, 10.0], [base + 20.0 * i + 50 * t + f, 20.0]]),
                                             skeleton=sk, track=T[t], score=0.9, point_scores=np.array([0.5, 0.8]))
            for t in range(2)]) for f in range(3)])
    s = sio.RecordingSession(camera_group=sio.CameraGroup(cameras=cams))
    for c, v in zip(cams, videos):
        s.add_video(v, c)
    for f in range(3):
        s.frame_groups[f] = sio.FrameGroup(frame_idx=f, instance_groups=[
            sio.InstanceGroup(instance_by_camera={c: lfs[f].instances[t] for c, lfs in zip(cams, frames)}, score=0.5,
                              instance_3d=Instance3D(points=np.array([[1.0 + t + f, 2.0, 3.0], [4.0, 5.0, 6.0 + t]]), skeleton=sk))
            for t in range(2)], labeled_frame_by_camera={c: lfs[f] for c, lfs in zip(cams, frames)})
    return s, videos, [lf for lfs in frames for lf in lfs]

def save(name, parts):
    path = os.path.join(out, name + ".slp")
    sio.Labels(labeled_frames=[lf for p in parts for lf in p[2]], videos=[v for p in parts for v in p[1]], skeletons=[sk], tracks=T,
               sessions=[p[0] for p in parts]).save(path, embed=False)
    return path

save("project", [session(CAMS, 100)])

# As LUC3D saved it before the fix: the same file, each rotation as the calibration gave it.
path = save("saved_before", [session(CAMS, 100), session(OTHER, 400)])
with h5py.File(path, "r+") as f:
    dicts = [json.loads(x) for x in f["sessions_json"][()]]
    for d in dicts:
        for key, cam in d["calibration"].items():
            if key != "metadata":
                d["calibration"][key] = {**cam, **cameras[cam["name"]]}
    del f["sessions_json"]
    f.create_dataset("sessions_json", data=[json.dumps(d).encode() for d in dicts])

def toml(names):
    keys = ("name", "size", "matrix", "distortions", "rotation", "translation")
    return "".join("[cam_%d]\\n" % i + "".join("%s = %s\\n" % (k, json.dumps(cameras[n][k])) for k in keys) + "\\n" for i, n in enumerate(names))

with open(os.path.join(out, "calibration.toml"), "w") as f:
    f.write(toml(CAMS))
json.dump({"cameras": cameras, "sessions": [list(CAMS), list(OTHER)]}, open(os.path.join(out, "cameras.json"), "w"))
`;

// Per save: does it open, and each camera's largest distance in pixels between a point
// projected by the camera Python read and by the matrices the calibration gave.
const PY_READ = `
import json, sys
import h5py
import numpy as np
import sleap_io as sio

given = json.load(open(sys.argv[1]))["cameras"]

def pixels(K, R, t, X):
    p = np.array(K) @ (np.array(R) @ X.T + np.array(t)[:, None])
    return (p[:2] / p[2]).T

def as_matrix(cam):
    r = np.array(cam["rotation"])
    return r if r.ndim == 2 else sio.Camera(rvec=r).extrinsic_matrix[:3, :3]

def read(path):
    try:
        labels = sio.load_slp(path, open_videos=False)
    except Exception as e:
        return {"error": type(e).__name__ + ": " + str(e)[:160]}
    out = {"error": None, "sessions": [], "poses": sum(len(lf.instances) for lf in labels.labeled_frames), "groups": 0, "offBy": {}}
    with h5py.File(path, "r") as f:
        dicts = [json.loads(x) for x in f["sessions_json"][()]]
    out["stored"] = {c["name"]: c["rotation"] for d in dicts for k, c in d["calibration"].items() if k != "metadata"}
    for s in labels.sessions:
        out["sessions"].append([c.name for c in s.camera_group.cameras])
        out["groups"] += sum(len(fg.instance_groups) for fg in s.frame_groups.values())
        for c in s.camera_group.cameras:
            g = given[c.name]
            R, t = as_matrix(g), np.array(g["translation"])
            seen = np.array([[-0.5, -0.4, 1], [0.5, 0.4, 1], [0, 0, 1], [0.5, -0.4, 1.5]]) * 500.0
            X = (seen - t) @ np.linalg.inv(R).T
            E = c.extrinsic_matrix
            out["offBy"][c.name] = float(np.abs(pixels(c.matrix, E[:3, :3], E[:3, 3], X) - pixels(g["matrix"], R, t, X)).max())
    return out

print(json.dumps([read(p) for p in sys.argv[2:]]))
`;

function python(script, args) {
    const r = spawnSync('uv', ['run', '--no-project', '--quiet', '--python', '3.12', '--with', PY_SPEC, '--with', 'numpy', '--with', 'h5py', 'python', '-I', '-c', script, ...args],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300000 });
    if (r.status !== 0) throw new Error('python failed: ' + (r.stderr || '').trim().split('\n').slice(-6).join(' | '));
    return r.stdout;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-rotation-'));
const server = await startServer(repoRoot);
const browser = await launchBrowser();
// `page.evaluate` has no timeout: a step that hangs would sit silent for good.
const stall = setTimeout(() => { console.log('\nStuck: not done after 8 minutes'); browser.close(); }, 8 * 60 * 1000);
stall.unref();

/** Run `fn` in the page and answer the prompts it puts up until it is done. */
async function run(page, what, fn) {
    await page.evaluate(`window.__done = false; (${fn})().then(() => { window.__done = true; }, e => { window.__done = 'ERR ' + (e && e.stack || e); }); undefined`);
    for (const end = Date.now() + 120000; Date.now() < end;) {
        const s = await page.evaluate(() => {
            const shown = [...document.querySelectorAll('button')].filter(x => x.offsetParent);
            const b = shown.find(x => (x.textContent || '').trim() === 'Continue')
                || shown.find(x => /^(Skip|Later|Cancel|Not now)$/i.test((x.textContent || '').trim()));
            if (b) { b.click(); return { done: false }; }
            return { done: window.__done, prompt: !!document.getElementById('videoSelectOverlay') };
        });
        if (s.done === true) return;
        if (s.done) throw new Error(what + ': ' + s.done);
        if (s.prompt) await page.keyboard.press('Escape');
        await page.waitForTimeout(100);
    }
    throw new Error(what + ': did not finish');
}

const LOADERS = {
    file: `async () => { await (await import('/import-export/slp-import.js')).handleLoadSlpFile(new File([window.__file], 'project.slp')); }`,
    lazy: `async () => { await (await import('/loading/session-loader.js')).handleLoadProjectSlpLazy(new File([window.__file], 'project.slp')); }`,
    folder: `async () => { await (await import('/loading/session-loader.js')).handleLoadSessionFolderSingleSlp(); }`,
};

async function open(loader, name) {
    const page = await browser.newPage();
    page.on('pageerror', e => { console.log('  [pageerror]', String(e).slice(0, 300)); fails++; });
    await page.goto(`http://localhost:${server.port}/index.html`);
    await page.waitForFunction(() => window.__lucid && window.__lucid.state && window.SleapIO, null, { timeout: 60000 });
    const bytes = fs.readFileSync(path.join(tmp, name + '.slp'));
    await page.evaluate(b64 => { window.__file = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); }, bytes.toString('base64'));
    if (loader === 'folder') {
        const dir = fs.mkdtempSync(path.join(tmp, 'folder-'));
        fs.writeFileSync(path.join(dir, 'project.slp'), bytes);
        page.once('filechooser', fc => fc.setFiles(dir));
    }
    await run(page, loader + ' load', LOADERS[loader]);
    check(await page.evaluate(() => !!window.__lucid.state.session.lazyLoader) === (loader === 'lazy'), `${loader}: opened by the ${loader === 'lazy' ? 'lazy' : 'eager'} route`);
    return page;
}

const toPython = [];   // [{ file, what, sessions }]: one Python run reads every save
async function save(page, what, sessions) {
    const b64 = await page.evaluate(async () => {
        const sl = await import('/import-export/save-load.js');
        const orig = URL.createObjectURL;
        let blob = null;
        URL.createObjectURL = b => { blob = b; return orig.call(URL, b); };
        try { await sl.saveProjectSlp(); } finally { URL.createObjectURL = orig; }
        if (!blob) throw new Error('no file saved: ' + (document.getElementById('statusText') || {}).textContent);
        const u = new Uint8Array(await blob.arrayBuffer());
        let s = '';
        for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768));
        return btoa(s);
    });
    const file = path.join(tmp, 'saved-' + toPython.length + '.slp');
    fs.writeFileSync(file, Buffer.from(b64, 'base64'));
    toPython.push({ file, what, sessions });
}

/** The camera with the largest distance (px) between where the app projects and where `given` does. */
const appOffBy = (page, given) => page.evaluate(async cameras => {
    const { Camera } = await import('/pose/pose-data.js');
    let worst = 0, cams = 0;
    for (const s of window.__lucid.state.sessions) for (const c of s.cameras) {
        const g = cameras[c.name];
        const ref = new Camera(g.name, g.matrix, g.distortions, g.rotation, g.translation, g.size);
        const R = ref.rotationMatrix, t = ref.tvec;
        for (const seen of [[-250, -200, 500], [250, 200, 500], [0, 0, 700]]) {
            const X = [0, 1, 2].map(k => [0, 1, 2].reduce((sum, r) => sum + R[r][k] * (seen[r] - t[r]), 0));
            const a = c.project(X), b = ref.project(X);
            const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
            if (!(d <= worst)) worst = d;
        }
        cams++;
    }
    return { worst, cams };
}, given);

try {
    python(PY_WRITE, [tmp]);
    const { cameras, sessions } = JSON.parse(fs.readFileSync(path.join(tmp, 'cameras.json'), 'utf8'));

    console.log('A. A calibration with 3x3 rotations, loaded and saved');
    for (const loader of ['file', 'lazy']) {
        const page = await open(loader, 'project');
        page.once('filechooser', fc => fc.setFiles(path.join(tmp, 'calibration.toml')));
        await run(page, 'load calibration', `async () => { await (await import('/loading/session-loader.js')).handleLoadCalibration(); }`);
        const off = await appOffBy(page, cameras);
        check(off.cams === 6 && off.worst === 0, `${loader}: the app has the calibration's cameras`, off);
        await save(page, `${loader}, Load Calibration`, [sessions[0]]);
        if (loader === 'file') {
            const shown = await page.evaluate(async () => {
                const { showCameraDetail } = await import('/ui/info-panel.js');
                try { showCameraDetail(window.__lucid.state.session.cameras.find(c => c.name === 'half_turn')); } catch (e) { return String(e); }
                return document.getElementById('cameraDetail').textContent;
            });
            check(/Rotation \(rvec\)2\.868, 1\.147, 0\.574/.test(shown), 'D. a 3x3 camera\'s details open, its rotation as 3 numbers', shown);
        }
        await page.close();
    }

    console.log('B. A file an older LUC3D saved with 3x3 rotations');
    for (const loader of ['file', 'lazy', 'folder']) {
        const page = await open(loader, 'saved_before');
        const off = await appOffBy(page, cameras);
        check(off.cams === (loader === 'file' ? 8 : 6) && off.worst < 1e-6, `${loader}: opens with every camera where it is`, off);
        await save(page, `${loader}, saved again`, sessions);
        await page.close();
    }

    console.log('Python reads them');
    const before = JSON.parse(python(PY_READ, [path.join(tmp, 'cameras.json'), path.join(tmp, 'saved_before.slp')]))[0];
    check(/_rvec/.test(before.error || ''), 'the file before the fix is one Python refuses', before.error);
    const read = JSON.parse(python(PY_READ, [path.join(tmp, 'cameras.json'), ...toPython.map(s => s.file)]));
    toPython.forEach(({ what, sessions: want }, i) => {
        const got = read[i];
        check(!got.error, `${what}: opens`, got.error);
        if (got.error) return;
        check(JSON.stringify(got.sessions) === JSON.stringify(want), `${what}: every session and camera`, got.sessions);
        const names = want.flat();
        const worst = names.reduce((a, b) => (got.offBy[b] <= got.offBy[a] ? a : b));
        check(names.every(n => got.offBy[n] <= MAX_PX), `${what}: every camera projects within ${MAX_PX} px of its calibration (worst ${worst}: ${got.offBy[worst].toExponential(1)} px)`, got.offBy);
        check(JSON.stringify(got.stored.numbers) === JSON.stringify(cameras.numbers.rotation), `${what}: C. 3 numbers are written as they were`, got.stored.numbers);
        check(got.poses === names.length * 6 && got.groups === want.length * 6, `${what}: every pose and group`, { poses: got.poses, groups: got.groups });
    });
} catch (e) {
    console.log('  ✗ ' + (e && e.stack || e));
    fails++;
} finally {
    clearTimeout(stall);
    await browser.close();
    server.close && server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fails ? `\nFAIL: ${fails} failed` : '\nPASS');
process.exit(fails ? 1 : 0);
