/**
 * ui/connect/remote-training.js — the Training panel's remote backend: where each (session, view)
 * video is on the worker, the output folder, and submitting / stopping / cancelling `train` jobs.
 *
 * Port of the remote branch of sleap-app `src/stores/trainingStore.ts` `startTraining`,
 * `stopTraining` / `cancelTraining` (`connectStore.stopJob` / `cancelJob`) and
 * `src/components/connect/RemoteOutputFolder.tsx` @ c97c6a5. Planning: `pose/connect/remote-training-plan.js`.
 *
 * LUCID changes:
 *  - videos of EVERY included session are placed (one `resolveViewVideos` per session, the same
 *    rules / shared folders / `fs.stat` as remote inference); one Locate on worker… per session
 *    root records a rule for the whole root (`inferLocateRule`);
 *  - the output folder is chosen as for remote inference (`defaultOutputDir`); the worker puts
 *    the run folders in `<output folder>/models/`;
 *  - Stop Early sends `jobs.cancel {mode:"stop"}` to the running train job only (the run carries
 *    on with the next model, as locally); Cancel sends `mode:"cancel"` to every active train job
 *    of this run.
 *  - `submitHead` sends one head of a model at a time (the panel's queue decides which is next, so a
 *    pending head can be removed or another model moved ahead), each job with the `run` the store's
 *    split of the whole spec would give it; a pending head is never on the worker yet.
 */
import { useConnectStore, pathRulesFor } from '../../pose/connect/store.js?v=f3188a5275bf';
import { lucidProjectTag } from '../../pose/connect/project-tag.js?v=f3188a5275bf';
import { defaultOutputDir } from '../../pose/connect/remote-output-dir.js?v=f3188a5275bf';
import { VIDEO_EXTENSIONS, resolveViewVideos, describeViewStatus, inferLocateRule, sessionRootOf } from '../../pose/connect/remote-inference-plan.js?v=f3188a5275bf';
import { openRemoteFileBrowser } from './remote-file-browser.js?v=f3188a5275bf';

function S() { return useConnectStore.getState(); }

/**
 * @param {{
 *   sessions: () => Array<{index: number, session: Object}>,
 *   viewDescriptors: (sessionIndex: number) => Array<{view: string, fileName: string, fileSize: number|null, relPath: string, videoPath: string}>,
 *   getProjectInfo: () => {fileName: string|null, sessionFolders: string[]},
 *   onChange: () => void,
 * }} host
 */
export function createRemoteTraining(host) {
    const views = { byKey: {}, busy: false, error: null, token: 0, key: '' };
    const out = { dir: null, source: null, checking: false, token: 0, key: '' };
    const run = { startedAt: 0, cancelled: false };
    let clientSeq = 0;
    const clientIds = new WeakMap();

    function changed() { host.onChange(); }
    function workerId() { return S().selectedWorkerId; }
    function connected() { return S().connectionStatus === 'connected' && !!workerId(); }
    function clientId() {
        const c = S()._client;
        if (!c) return 0;
        if (!clientIds.has(c)) clientIds.set(c, ++clientSeq);
        return clientIds.get(c);
    }
    function mountPaths() { return S().workerMounts.map(function (m) { return m.path; }); }
    function mountLabels() {
        const o = {};
        S().workerMounts.forEach(function (m) { if (m.label) o[m.path] = m.label; });
        return o;
    }
    function tag() {
        const p = host.getProjectInfo();
        return lucidProjectTag({ fileName: p.fileName, sessionFolders: p.sessionFolders });
    }
    function key(sIdx, view) { return sIdx + ':' + view; }

    // ----------------------------------------------------------------- videos on the worker

    function resolveKey() {
        const id = workerId();
        return [id, connected(), clientId(), mountPaths().join(','), JSON.stringify(pathRulesFor(id)),
            host.sessions().map(function (s) {
                return s.index + '=' + host.viewDescriptors(s.index).map(function (d) { return d.view + ':' + (d.relPath || '') + ':' + (d.videoPath || ''); }).join(',');
            }).join('|')].join('\u0001');
    }

    function resolveViews() {
        const token = ++views.token;
        views.busy = true; views.error = null;
        changed();
        const id = workerId();
        Promise.all(host.sessions().map(function (s) {
            const descs = host.viewDescriptors(s.index);
            return resolveViewVideos(descs, {
                rules: pathRulesFor(id), mounts: mountPaths(), sessionName: s.session.name,
                stat: function (p) { return S().statWorkerPath(p); },
            }).then(function (res) { return { index: s.index, res: res }; });
        })).then(function (all) {
            if (token !== views.token) return;
            views.byKey = {};
            all.forEach(function (x) { x.res.forEach(function (r) { views.byKey[key(x.index, r.view)] = r; }); });
        }, function (e) {
            if (token !== views.token) return;
            views.byKey = {};
            views.error = 'Could not check the worker: ' + ((e && e.message) || e);
        }).then(function () { if (token === views.token) { views.busy = false; changed(); } });
    }

    /** The worker path of a (session, view)'s video, once found there. */
    function workerVideo(sIdx, view) {
        const r = views.byKey[key(sIdx, view)];
        return r && r.visible ? r.worker : null;
    }
    /** The short status line of a (session, view): its worker path, or why it has none. */
    function videoStatus(sIdx, view) {
        if (!connected()) return '';
        const r = views.byKey[key(sIdx, view)];
        if (!r) return views.busy ? 'checking on the worker…' : '';
        return describeViewStatus(r);
    }
    function canLocate(sIdx, view) {
        const r = views.byKey[key(sIdx, view)];
        return connected() && !!r && !r.visible && !!r.local;
    }

    async function locate(sIdx, view) {
        const r = views.byKey[key(sIdx, view)];
        if (!connected() || !r || !r.local) return;
        const sess = host.sessions().find(function (s) { return s.index === sIdx; });
        const picked = await openRemoteFileBrowser({
            workerId: workerId(), mounts: mountPaths(), mountLabels: mountLabels(), mode: 'file',
            fileFilter: VIDEO_EXTENSIONS, title: 'Locate ' + view + ' on the worker',
        });
        if (!picked) return;
        const root = sessionRootOf(host.viewDescriptors(sIdx), sess ? sess.session.name : '');
        S().addPathRule(workerId(), inferLocateRule(r.local, picked, root));
        // The rule change re-keys `sync()`, which places every view again.
    }

    // ----------------------------------------------------------------- output folder

    function outKey() {
        const id = workerId();
        const w = S().pairedWorkers.find(function (x) { return x.nodeId === id; });
        return [id, connected(), clientId(), tag().id, w && w.outputDirs ? w.outputDirs[tag().id] || '' : '',
            JSON.stringify(pathRulesFor(id)), mountPaths().join(',')].join('\u0001');
    }

    function firstSessionRoot() {
        const s = host.sessions()[0];
        return s ? sessionRootOf(host.viewDescriptors(s.index), s.session.name) : 'session';
    }

    function resolveOutput() {
        const token = ++out.token;
        const id = workerId();
        const w = S().pairedWorkers.find(function (x) { return x.nodeId === id; });
        const chosen = w && w.outputDirs ? w.outputDirs[tag().id] : null;
        if (chosen) { out.dir = chosen; out.source = 'chosen'; out.checking = false; changed(); return; }
        out.checking = true; out.dir = null; out.source = null;
        changed();
        (async function () {
            const client = await S().clientFor(id);
            const facts = await client.fsMountsAndServeFolder();
            const info = host.getProjectInfo();
            const name = info.fileName || 'untitled.slp';
            const isDir = async function (p) {
                try { const st = await client.fsStat(p); return st.type === 'directory' && st.shared; } catch (e) { return false; }
            };
            return defaultOutputDir({
                projectPath: firstSessionRoot() + '/' + name, projectName: name, rules: pathRulesFor(id),
                mounts: facts.mounts.map(function (m) { return m.path; }), serveFolder: facts.serveFolder, isSharedFolder: isDir,
            });
        })().then(function (res) {
            if (token !== out.token) return;
            out.dir = res ? res.dir : null; out.source = res ? res.source : null;
        }, function () {
            if (token !== out.token) return;
            out.dir = null; out.source = null;
        }).then(function () { if (token === out.token) { out.checking = false; changed(); } });
    }

    async function chooseOutputDir() {
        if (!connected()) return;
        const dir = await openRemoteFileBrowser({
            workerId: workerId(), mounts: mountPaths(), mountLabels: mountLabels(), mode: 'directory', title: 'Output folder on the worker',
        });
        if (dir) S().setOutputDir(workerId(), tag().id, dir);
    }
    function resetOutputDir() { if (workerId()) S().setOutputDir(workerId(), tag().id, null); }

    /** Re-check what changed (worker, rules, sessions): call from the panel's refresh. */
    function sync() {
        if (!connected()) {
            if (views.key !== '') { views.key = ''; views.byKey = {}; views.error = null; }
            if (out.key !== '') { out.key = ''; out.dir = null; out.source = null; }
            return;
        }
        const k = resolveKey();
        if (k !== views.key) { views.key = k; resolveViews(); }
        const ok = outKey();
        if (ok !== out.key) { out.key = ok; resolveOutput(); }
    }

    // ----------------------------------------------------------------- jobs

    function activeTrainJobs() {
        const id = workerId();
        return S().trackedJobs.filter(function (j) {
            return j.workerId === id && j.kind === 'train' && j.state === 'active' && (j.submittedAt || 0) >= run.startedAt;
        });
    }

    /** Begin a run: jobs submitted from now on belong to it. */
    function beginRun() { run.startedAt = Date.now() - 1; run.cancelled = false; }

    /** A new run id: one per model, shared by its heads' jobs (the store's split of a whole spec gives one per spec). */
    function newRunId() {
        return globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function' ? globalThis.crypto.randomUUID()
            : 'run-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    }

    /**
     * Submit ONE head of a model's spec (`headIndex` into its configs) and wait for its job to end. The panel sends a
     * model's heads one at a time (so a pending one can be removed, or another model moved ahead): the job is the one
     * the store's split of the whole spec would send (`config_contents[headIndex]`, its model type,
     * `run {id: runId, index: headIndex, count: heads}`), so the worker still groups a model's heads into one run.
     * @returns {Promise<{success: boolean, modelDir?: string, error?: string, jobId?: string}>}
     */
    function submitHead(spec, headIndex, runId, cb) {
        const types = spec.model_types || [];
        const one = Object.assign({}, spec, {
            config_contents: [spec.config_contents[headIndex]],
            model_types: types[headIndex] ? [types[headIndex]] : [],
        });
        return S().submitJob(one, function (line, progress) { cb.onLog(line, progress); }, {
            onTelemetry: cb.onTelemetry ? function (t) { cb.onTelemetry(t); } : undefined,
            projectTag: tag().id,
            run: { id: runId },
            runPart: { index: headIndex, count: spec.config_contents.length },
        });
    }

    /** Stop Early: the running train job only; sleap-nn saves the model and the run goes on. */
    async function stopCurrent() {
        const jobs = activeTrainJobs();
        if (!jobs.length) return false;
        const j = jobs[jobs.length - 1];
        await S().cancelJobOn(j.workerId, j.jobId, 'stop');
        return true;
    }

    /** Cancel: every active train job of this run, at once. */
    async function cancelAll() {
        run.cancelled = true;
        for (const j of activeTrainJobs()) {
            try { await S().cancelJobOn(j.workerId, j.jobId, 'cancel'); } catch (e) { /* the job may have ended meanwhile */ }
        }
    }

    /** Why a remote run cannot start, or ''. */
    function whyNot() {
        if (!workerId()) return 'Select a worker';
        if (!connected()) return S().connectionStatus === 'connecting' ? 'Connecting to the worker…' : 'Connect to the worker first';
        if (views.busy) return 'Checking video visibility on the worker...';
        if (views.error) return views.error;
        if (out.checking) return 'Checking the output folder on the worker…';
        return '';
    }

    /**
     * Small text files of a run on the worker (View Metrics: `metrics.*.json`, `training_config.yaml`), over
     * `fs.stat` / paged `fs.read` (shared folders only). Capped at 8 MiB; never a checkpoint or an `.npz`.
     */
    const workerFiles = {
        exists: async function (p) {
            try { const st = await (await S().clientFor(workerId())).fsStat(p); return st.type === 'file'; } catch (e) { return false; }
        },
        readText: async function (p) {
            if (/\.(ckpt|pt|pth|pkl|pickle|joblib|npz|npy)$/i.test(p)) throw new Error('not a text file: ' + p);
            const client = await S().clientFor(workerId());
            const parts = [];
            let off = 0;
            for (;;) {
                const r = await client.fsRead(p, off, 1 << 20);
                parts.push(r.content);
                off += r.content.length;
                if (r.eof || !r.content.length) break;
                if (off > 8 << 20) throw new Error(p + ' is over 8 MB');
            }
            const all = new Uint8Array(off);
            let at = 0;
            parts.forEach(function (b) { all.set(b, at); at += b.length; });
            return new TextDecoder().decode(all);
        },
    };

    return {
        workerFiles: workerFiles,
        sync: sync, connected: connected, workerId: workerId, tag: tag,
        workerVideo: workerVideo, videoStatus: videoStatus, canLocate: canLocate, locate: locate,
        outputDir: function () { return out.dir; }, outputSource: function () { return out.source; },
        outputChecking: function () { return out.checking; },
        chooseOutputDir: chooseOutputDir, resetOutputDir: resetOutputDir,
        beginRun: beginRun, submitHead: submitHead, newRunId: newRunId, stopCurrent: stopCurrent, cancelAll: cancelAll,
        cancelled: function () { return run.cancelled; }, whyNot: whyNot,
        _state: function () { return { views: views, out: out, run: run }; },
    };
}
