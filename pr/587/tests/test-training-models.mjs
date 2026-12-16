/**
 * test-training-models.mjs — pose/training-models.js: the models of a training run, their views, the quick
 * splits, problems, the inference model of a view, and run names.
 */
import assert from 'node:assert/strict';
import {
    MODEL_COLORS, ALL_VIEWS_NAME, orderedViews, freeColor, newModelName, createModel, modelViews, setModelViews, toggleModelView,
    addModelViews, removeModelViews, modelsOfView, viewToken, viewTokens, splitViews, modelProblems, inferenceModelOf, modelRunLabel,
    trainingRunName, safeRunPart, RUN_NAME_RE, uniqueRunParts, copyModelName, copyModel, MODEL_NAME_MAX,
} from '../pose/training-models.js';

const ALL = ['Camera0_mid', 'Camera1_topB', 'Camera2_topC', 'Camera3_topL', 'Camera4_topR', 'Camera5_sideR', 'Camera6_sideC', 'Camera7_sideL'];

// §1 order and creation.
{
    assert.deepEqual(orderedViews(['b', 'x', 'a', 'b', ''], ['a', 'b', 'c']), ['a', 'b', 'x']);
    const a = createModel([], { views: ['cam1', 'cam1', 'cam2'], extra: { modelType: 'top_down' } });
    assert.equal(a.id, 'm1');
    assert.equal(a.name, 'Model 1');
    assert.equal(a.color, MODEL_COLORS[0]);
    assert.deepEqual(a.views, ['cam1', 'cam2']);
    assert.equal(a.modelType, 'top_down');
    assert.equal(a.auto, false);
    const b = createModel([a], { name: '  Top views ' });
    assert.equal(b.id, 'm2');
    assert.equal(b.name, 'Top views');
    assert.equal(b.color, MODEL_COLORS[1]);
    assert.equal(newModelName([a, { name: 'Model 2' }]), 'Model 3');
    assert.equal(freeColor(MODEL_COLORS.map((c) => ({ color: c }))), MODEL_COLORS[0]);
}

// §2 auto models follow every view; an edit makes the views explicit.
{
    const m = createModel([], { name: ALL_VIEWS_NAME, views: ['cam1'], auto: true });
    assert.deepEqual(modelViews(m, ['cam1', 'cam2']), ['cam1', 'cam2']);
    toggleModelView(m, 'cam2', ['cam1', 'cam2', 'cam3']);
    assert.equal(m.auto, false);
    assert.deepEqual(m.views, ['cam1', 'cam3']);
    toggleModelView(m, 'cam2', ['cam1', 'cam2', 'cam3']);
    assert.deepEqual(m.views, ['cam1', 'cam2', 'cam3']);
    removeModelViews(m, ['cam1', 'cam3'], ['cam1', 'cam2', 'cam3']);
    assert.deepEqual(m.views, ['cam2']);
    addModelViews(m, ['cam3', 'cam1'], ['cam1', 'cam2', 'cam3']);
    assert.deepEqual(m.views, ['cam1', 'cam2', 'cam3']);
    // A view the project does not show (a session not open) is kept, but does not train.
    setModelViews(m, ['gone', 'cam2'], ['cam1', 'cam2']);
    assert.deepEqual(m.views, ['cam2', 'gone']);
    assert.deepEqual(modelViews(m, ['cam1', 'cam2']), ['cam2']);
}

// §3 name tokens and quick splits.
{
    assert.equal(viewToken('Camera1_topB'), 'top');
    assert.equal(viewToken('Camera6_sideC'), 'side');
    assert.equal(viewToken('Camera0_mid'), 'mid');
    assert.equal(viewToken('back2'), 'back');
    assert.equal(viewToken('cam-A'), 'a');
    assert.deepEqual(viewTokens(ALL), ['mid', 'top', 'side']);
    assert.deepEqual(splitViews('all', ALL), [{ name: 'All views', views: ALL, auto: true }]);
    assert.equal(splitViews('perview', ALL).length, 8);
    assert.deepEqual(splitViews('name', ALL).map((s) => [s.name, s.views.length]), [['Mid views', 1], ['Top views', 4], ['Side views', 3]]);
    assert.deepEqual(splitViews('all', []), []);
}

// §4 problems, a view in two models, and which model a view infers with.
{
    const top = createModel([], { name: 'Top', views: ['Camera0_mid', 'Camera1_topB', 'Camera2_topC'] });
    const side = createModel([top], { name: 'Side', views: ['Camera0_mid', 'Camera5_sideR'] });
    const empty = createModel([top, side], { name: 'Empty' });
    const ms = [top, side, empty];
    const avail = ['Camera0_mid', 'Camera1_topB', 'Camera2_topC', 'Camera5_sideR', 'Camera7_sideL'];
    assert.deepEqual(modelsOfView(ms, 'Camera0_mid', avail).map((m) => m.name), ['Top', 'Side']);
    const p = modelProblems(ms, avail);
    assert.deepEqual(p.unused, ['Camera7_sideL']);
    assert.deepEqual(p.empty.map((m) => m.name), ['Empty']);
    // No model at all (a fresh panel has none): nothing is "in no model"; the panel asks for a model instead.
    assert.deepEqual(modelProblems([], avail), { unused: [], empty: [] });
    assert.deepEqual(modelProblems(null, avail), { unused: [], empty: [] });
    assert.equal(inferenceModelOf([], 'Camera0_mid', {}, avail), null);
    // The most specific model (fewest views) by default; the user's pick when it trains the view.
    assert.equal(inferenceModelOf(ms, 'Camera0_mid', {}, avail).name, 'Side');
    assert.equal(inferenceModelOf(ms, 'Camera0_mid', { Camera0_mid: top.id }, avail).name, 'Top');
    assert.equal(inferenceModelOf(ms, 'Camera0_mid', { Camera0_mid: empty.id }, avail).name, 'Side');
    assert.equal(inferenceModelOf(ms, 'Camera7_sideL', {}, avail), null);
    // A tie keeps the first in the list.
    const a = createModel([], { name: 'A', views: ['x', 'y'] });
    const b = createModel([a], { name: 'B', views: ['x', 'z'] });
    assert.equal(inferenceModelOf([a, b], 'x', null, ['x', 'y', 'z']).name, 'A');
}

// §5 labels and run names.
{
    assert.equal(modelRunLabel('Centroid', { name: 'Top views' }, true), 'Centroid · Top views');
    assert.equal(modelRunLabel('Centroid', { name: 'All views' }, false), 'Centroid');
    assert.equal(trainingRunName({ timestamp: '251123_142211', head: 'centroid', model: { name: 'All views' }, multi: false, nFrames: 168 }),
        '251123_142211.centroid.n=168');
    assert.equal(trainingRunName({ timestamp: '251123_142211', head: 'centered_instance', model: { name: 'Top views/2' }, multi: true, nFrames: 500 }),
        '251123_142211.centered_instance.Top_views_2.n=500');
    assert.equal(trainingRunName({ timestamp: '251123_142211', head: 'bottomup', nFrames: null }), '251123_142211.bottomup');
    assert.equal(safeRunPart('..'), '_');
    assert.equal(safeRunPart('.hidden'), '_hidden');
    assert.equal(safeRunPart(''), '_');
    assert.ok(RUN_NAME_RE.test('251123_142211.centroid.Top_views.n=69'));
    assert.ok(!RUN_NAME_RE.test('../x'));
    assert.ok(!RUN_NAME_RE.test('a/b'));
    assert.ok(!RUN_NAME_RE.test('..'));
    assert.ok(!RUN_NAME_RE.test('.x'));
}

// §6 run parts are unique across a run (names that sanitize alike, case-insensitive file systems).
{
    const parts = uniqueRunParts([{ id: 'a', name: 'Top views' }, { id: 'b', name: 'Top_views' }, { id: 'c', name: '顶部' },
        { id: 'd', name: '侧面' }, { id: 'e', name: 'top_VIEWS' }, { id: 'f', name: 'Side' }]);
    assert.deepEqual([...parts.values()], ['Top_views', 'Top_views_2', '_', '__2', 'top_VIEWS_3', 'Side']);
}

// §7 copies: Finder's names ("X copy", then the first free "X copy N"; a copy of a copy is named from "X"), a deep copy
// with its own id and colour, and run parts that stay distinct.
{
    const named = (...ns) => ns.map((name) => ({ name }));
    assert.equal(copyModelName('Top', named('Top')), 'Top copy');
    assert.equal(copyModelName('Top', named('Top', 'Top copy')), 'Top copy 2');
    assert.equal(copyModelName('Top', named('Top', 'Top copy', 'Top copy 2')), 'Top copy 3');
    assert.equal(copyModelName('Top', named('Top', 'Top copy', 'Top copy 3')), 'Top copy 2', 'the first free name');
    assert.equal(copyModelName('Top copy', named('Top', 'Top copy', 'Top copy 2')), 'Top copy 3', 'a copy of a copy strips " copy"');
    assert.equal(copyModelName('Top copy 2', named('Top', 'Top copy', 'Top copy 2')), 'Top copy 3', '… and " copy N"');
    assert.equal(copyModelName('Top copy', named('Top copy')), 'Top copy 2', 'the original gone: still not its own name');
    assert.equal(copyModelName('Top', named('Top', 'TOP COPY')), 'Top copy 2', 'names compare ignoring case');
    assert.equal(copyModelName('Top Copy', named('Top Copy')), 'Top Copy copy', 'only the copy suffix itself is stripped');
    assert.equal(copyModelName('copy', named('copy')), 'copy copy');
    assert.equal(copyModelName('Camera1 copycat', named('Camera1 copycat')), 'Camera1 copycat copy');
    assert.equal(copyModelName('  Side  ', named('Side')), 'Side copy');

    // A long name: the copy keeps its whole suffix and fits MODEL_NAME_MAX (the name field's limit), the end of "X" cut.
    assert.equal(MODEL_NAME_MAX, 60);
    const L60 = 'Top-down mice in the arena, cameras one to four, overnight A';
    assert.equal(L60.length, 60);
    const c1 = copyModelName(L60, named(L60));
    assert.equal(c1, L60.slice(0, 55) + ' copy');
    const c2 = copyModelName(L60, named(L60, c1));
    assert.equal(c2, L60.slice(0, 53) + ' copy 2');
    assert.equal(copyModelName(c1, named(L60, c1, c2)), L60.slice(0, 53) + ' copy 3', 'a copy of a cut copy is named from the same "X"');
    assert.equal(copyModelName(c2, named(L60, c1, c2)), L60.slice(0, 53) + ' copy 3', '… and of "<cut> copy 2": not "<cut> copy"');
    assert.equal(copyModelName(c2, named(c1, c2, L60)), L60.slice(0, 53) + ' copy 3', 'the original found wherever it is in the list');
    assert.equal(copyModelName(c2, named(c2)), L60.slice(0, 53) + ' copy', 'the original gone: named from the cut "X"');
    assert.equal(copyModelName(c2, named(c1, c2)), L60.slice(0, 53) + ' copy 3', '… or from another copy that holds more of it');
    assert.equal(copyModelName('Top copy', named('Top', 'Top copy', 'Top views')), 'Top copy 2', 'a longer name is the original only if it cuts to the copy');
    let names = named(L60);
    for (let i = 0; i < 120; i++) names.push({ name: copyModelName(L60, names) });
    assert.ok(names.every((m) => m.name.length <= MODEL_NAME_MAX), 'every copy fits, also "copy 100" and up');
    assert.equal(new Set(names.map((m) => m.name.toLowerCase())).size, names.length, 'and they are all different');
    assert.equal(names[names.length - 1].name, L60.slice(0, 51) + ' copy 120');
    const L55 = 'x'.repeat(55);
    assert.equal(copyModelName(L55, named(L55)), L55 + ' copy', 'exactly 60: not cut');
    assert.equal(copyModelName(L55, named(L55, L55 + ' copy')), 'x'.repeat(53) + ' copy 2');
    assert.equal(copyModelName('a'.repeat(54) + ' bcdef', named('x')), 'a'.repeat(54) + ' copy', 'no space left before the suffix');
    assert.equal(copyModelName('😀'.repeat(30), named('x')), '😀'.repeat(27) + ' copy', 'never half an emoji (a surrogate pair)');
    assert.equal(copyModelName('B'.repeat(80), named('x')), 'B'.repeat(55) + ' copy', 'a name already past the limit is cut too');

    const src = createModel([], { name: 'Top', views: ['cam1', 'cam3'], auto: false, extra: {
        modelType: 'top_down', modelTypeTouched: true, activeTab: 'centered_instance', anchorPart: 'thorax',
        slots: { centroid: { name: 'Preset', doc: { trainer_config: { max_epochs: 17 } }, mode: 'finetune', checkpoint: '/runs/a/best.ckpt' } },
        hp: { centroid: { maxEpochs: 17, validationFraction: 0.2 } } } });
    const other = createModel([src], { name: 'Side' });
    const list = [src, other];
    const before = JSON.stringify(src);
    const c = copyModel(src, list, 'm9');
    assert.equal(c.id, 'm9');
    assert.equal(c.name, 'Top copy');
    assert.equal(c.color, MODEL_COLORS[2], 'the first free colour');
    const strip = (m) => { const o = Object.assign({}, m); delete o.id; delete o.name; delete o.color; return o; };
    assert.deepEqual(strip(c), strip(src), 'everything else is the original\'s');
    c.views.push('cam2');
    c.hp.centroid.maxEpochs = 5;
    c.slots.centroid.doc.trainer_config.max_epochs = 5;
    c.slots.centroid.mode = 'scratch';
    c.modelType = 'bottom_up';
    assert.equal(JSON.stringify(src), before, 'editing the copy never changes the original');
    const auto = createModel([], { name: ALL_VIEWS_NAME, views: ['cam1'], auto: true });
    assert.equal(copyModel(auto, [auto], 'm2').auto, true, 'an auto model\'s copy follows every view too');

    // Copies of copies keep their runs apart.
    const chain = [{ id: 'a', name: 'Top' }];
    for (const from of ['Top', 'Top', 'Top copy', 'Top copy 2']) chain.push({ id: 'c' + chain.length, name: copyModelName(from, chain) });
    assert.deepEqual(chain.map((m) => m.name), ['Top', 'Top copy', 'Top copy 2', 'Top copy 3', 'Top copy 4']);
    const parts = [...uniqueRunParts(chain).values()];
    assert.deepEqual(parts, ['Top', 'Top_copy', 'Top_copy_2', 'Top_copy_3', 'Top_copy_4']);
}

console.log('test-training-models: ok');
