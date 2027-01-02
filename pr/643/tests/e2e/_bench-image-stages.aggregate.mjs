// Aggregate a results folder's summary.json: per run kind (cold / warm / direct / nomodel), each stage's
// median and range over the repeats; plus the ceilings. node tests/e2e/_bench-image-stages.aggregate.mjs <results dir> [...]
import fs from 'node:fs';
import path from 'node:path';

const med = (a) => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); if (!b.length) return NaN; const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const rng = (a) => { const b = a.filter(Number.isFinite); return b.length ? [Math.min(...b), Math.max(...b)] : [NaN, NaN]; };
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '–');
const cell = (a, k = 1) => { const m = med(a), [lo, hi] = rng(a); return a.length > 1 ? `${(m / k).toFixed(1)} (${(lo / k).toFixed(1)}–${(hi / k).toFixed(1)})` : f1(m / k); };

for (const dir of process.argv.slice(2)) {
    const S = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
    console.log(`\n### ${path.basename(dir)} — ${S.dataset}  ${JSON.stringify(S.session)}  emb ${JSON.stringify(S.emb || {})}`);
    const kind = (r) => r.name.replace(/\d+$/, '');
    const kinds = [...new Set(S.runs.map(kind))];
    const rows = [
        ['total s', (r) => r.totalS * 1000], ['model load', (r) => r.stagesMs.modelLoad], ['grid', (r) => r.stagesMs.grid],
        ['keyframe index', (r) => r.stagesMs.keyframeIndex], ['croppable', (r) => r.stagesMs.croppable], ['plan samples', (r) => r.stagesMs.planSamples],
        ['prepare', (r) => r.stagesMs.prepare], ['embed', (r) => r.stagesMs.embed], ['replan', (r) => r.stagesMs.replan], ['fit+score', (r) => r.stagesMs.fit],
        ['UI after', (r) => r.stagesMs.uiAfter],
    ];
    console.log('| stage (s) | ' + kinds.map((k) => `${k} (n=${S.runs.filter((r) => kind(r) === k).length})`).join(' | ') + ' |');
    console.log('|---|' + kinds.map(() => '---').join('|') + '|');
    for (const [label, get] of rows) console.log(`| ${label} | ` + kinds.map((k) => cell(S.runs.filter((r) => kind(r) === k).map(get), 1000)).join(' | ') + ' |');
    const more = [
        ['crops embedded', (r) => r.model.crops], ['cached crops', (r) => r.model.cachedCrops], ['crops/s (embed)', (r) => r.model.cropsPerS],
        ['model busy %', (r) => r.model.busyPct], ['model ms/crop', (r) => r.model.msPerCrop], ['avg batch', (r) => +r.model.avgBatch],
        ['frames decoded', (r) => r.decode.framesOut], ['decoded/s', (r) => r.decode.framesPerS], ['decoders idle %', (r) => r.decode.idlePct],
        ['crop token held %', (r) => r.crop.tokenHeldPct], ['crop cut ms', (r) => r.crop.cutMsMedian], ['crop token wait ms', (r) => r.crop.tokenWaitMsMedian],
        ['CPU threads busy', (r) => r.cpuThreadsBusyAvg],
        ['head: model %', (r) => r.headOfLinePct.model], ['head: decode %', (r) => r.headOfLinePct.decode], ['head: crop %', (r) => r.headOfLinePct.crop], ['head: loop %', (r) => r.headOfLinePct.loop],
        ['model idle, head decode %', (r) => r.modelIdleByHeadPct.decode], ['model idle, head crop %', (r) => r.modelIdleByHeadPct.crop],
        ['frame wait decode ms', (r) => r.perFrameMsMedian.decodeWait], ['frame crop ms', (r) => r.perFrameMsMedian.crop], ['frame model ms', (r) => r.perFrameMsMedian.modelQueueAndRun],
        ['long frames ms', (r) => r.mainThread.longFrameMs], ['max rAF gap ms', (r) => r.mainThread.rafGapMax],
    ];
    for (const [label, get] of more) console.log(`| ${label} | ` + kinds.map((k) => cell(S.runs.filter((r) => kind(r) === k).map(get))).join(' | ') + ' |');
    const C = S.ceilings || {};
    if (C.decodeReplay) console.log(`decode alone: ${C.decodeReplay.map((d) => (d.ms / 1000).toFixed(1) + ' s / ' + d.decodedFrames + ' fr (' + (d.decodedFrames / (d.ms / 1000)).toFixed(0) + '/s)').join('; ')}`);
    if (C.model) console.log(`model alone: ${C.model.map((m) => Object.entries(m.sizes).map(([b, v]) => `b${b} ${v.msPerCrop.toFixed(2)} ms/crop`).join(', ')).join(' | ')}`);
    if (S.profile) console.log('profile top self: ' + S.profile.top.slice(0, 15).map(([k, v]) => `${k} ${v.toFixed(0)}`).join('; '));
    const flags = S.runs.filter((r) => r.result).map((r) => `${r.name}:${r.result.flags}/${r.result.encounters}`);
    console.log('flags/contacts: ' + flags.join(' '));
}
