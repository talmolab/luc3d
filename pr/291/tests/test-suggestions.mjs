/**
 * test-suggestions.mjs — the Suggestions panel's logic (`pose/suggestions.js`,
 * import-free). The `.slp` side (`import-export/kept-suggestions.js`) is covered by
 * e2e `suggestions-panel`, `eager-save-keeps-suggestions` and `lazy-save-keeps-suggestions`.
 *
 *  1. Stride / Random / Frame chunk match sleap-app's `sampleFrames` /
 *     `frameChunkFrames` (frames already suggested are skipped; a range is a
 *     sampling window, 1-based inclusive).
 *  2. Generate over several views gives each view its own frames.
 *  3. The list edits never mutate their input and dedupe by (camera, frame).
 *  4. Groups: the focused view first, then the session's order, then views
 *     the session no longer has; rows keep the list's order.
 *  5. Prev / Next: from the selected row, else the row on screen, else an end;
 *     wraps.
 *  6. The panel's walk: from any view, Next reaches every row of every view once
 *     before it starts over, and Prev the same backwards, although each step
 *     focuses the view it lands in; a row listed twice is walked once.
 *  7. The Reprojection error method's rows are told by their `group`, a number or
 *     the text a file's reader gives, and no edit of either kind touches the other.
 */
import {
    mulberry32, sampleFrames, frameChunkFrames, generateSuggestions, mergeSuggestions,
    shuffleSuggestions, removeUnlabeledSuggestions, removeSuggestion, suggestionExists,
    labeledSummary, groupSuggestionsByView, suggestionWalk, stepSuggestion, SUGGESTION_METHODS,
    errorRowGroup, parseErrorRow, isErrorRow, splitErrorRows, replaceErrorRows, sameSuggestion,
} from '../pose/suggestions.js';

let passed = 0, failed = 0;
const check = (cond, msg, extra) => {
    if (cond) { passed++; console.log('  ok   ' + msg); }
    else { failed++; console.log('  FAIL ' + msg + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const S = (camera, frameIdx) => ({ camera, frameIdx, group: 0 });

console.log('\n1. Sampling');
{
    check(eq(sampleFrames(1800, 10, 'stride', null, null), [0, 180, 360, 540, 720, 900, 1080, 1260, 1440, 1620]),
        'stride 10 of 1,800 frames');
    check(eq(sampleFrames(10, 20, 'stride', null, null), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
        'stride asks for more than there are: every frame');
    check(eq(sampleFrames(10, 3, 'stride', null, new Set([0, 3])), [1, 4, 6]),
        'stride skips frames already suggested (candidates 1,2,4..9, step 2)');
    check(eq(sampleFrames(1000, 4, 'stride', { from: 101, to: 200 }, null), [100, 125, 150, 175]),
        'a range is a 1-based inclusive sampling window');
    check(eq(sampleFrames(100, 5, 'stride', { from: 50, to: 10 }, null), []), 'an empty range samples nothing');
    check(eq(sampleFrames(100, 0, 'stride', null, null), []), 'Per video 0 samples nothing');
    check(eq(sampleFrames(0, 5, 'stride', null, null), []), 'a view with no frames samples nothing');
    const r1 = sampleFrames(500, 20, 'random', null, null, mulberry32(42));
    const r2 = sampleFrames(500, 20, 'random', null, null, mulberry32(42));
    check(eq(r1, r2), 'random is reproducible with a seeded rng');
    check(r1.length === 20 && new Set(r1).size === 20, 'random picks distinct frames', r1.length);
    check(r1.every((f, i) => i === 0 || f > r1[i - 1]) && r1.every(f => f >= 0 && f < 500), 'random frames are ascending and in range');
    check(eq(sampleFrames(5, 20, 'random', null, null, mulberry32(1)), [0, 1, 2, 3, 4]), 'random with too few frames: every frame');
    check(eq(frameChunkFrames(1800, 11, 15), [10, 11, 12, 13, 14]), 'frame chunk 11..15 → 0-based 10..14');
    check(eq(frameChunkFrames(12, 10, 99), [9, 10, 11]), 'frame chunk clipped to the view');
    check(eq(frameChunkFrames(12, 13, 20), []) && eq(frameChunkFrames(12, 5, 4), []), 'frame chunk past the end, or reversed: nothing');
    check(eq(SUGGESTION_METHODS.map(m => m.label), ['Stride', 'Random', 'Frame chunk', 'Reprojection error']),
        'sleap-app\'s three methods in its order, then LUCID\'s own');
}

console.log('\n2. Generate over views');
{
    const views = [{ camera: 'top', nFrames: 100 }, { camera: 'side', nFrames: 50 }];
    const g = generateSuggestions(views, { method: 'stride', perVideo: 2 });
    check(eq(g, [S('top', 0), S('top', 50), S('side', 0), S('side', 25)]), 'each view sampled on its own frame count', g);
    const again = generateSuggestions(views, { method: 'stride', perVideo: 2 }, g);
    check(!again.some(s => suggestionExists(g, s.camera, s.frameIdx)), 'existing suggestions are not sampled again', again);
    const chunk = generateSuggestions(views, { method: 'frame_chunk', chunk: { from: 49, to: 51 } });
    check(eq(chunk, [S('top', 48), S('top', 49), S('top', 50), S('side', 48), S('side', 49)]), 'frame chunk per view', chunk);
    check(generateSuggestions([], { method: 'stride', perVideo: 5 }).length === 0, 'no views: nothing');
}

console.log('\n3. Edits');
{
    const a = [S('top', 1), S('side', 1)];
    const frozen = JSON.stringify(a);
    const m = mergeSuggestions(a, [S('top', 1), S('top', 2), S('top', 2)]);
    check(eq(m, [S('top', 1), S('side', 1), S('top', 2)]), 'merge appends only new pairs (and dedupes the incoming list)');
    check(eq(removeSuggestion(m, 'top', 1), [S('side', 1), S('top', 2)]), 'remove drops that one pair');
    check(eq(removeUnlabeledSuggestions(m, (c, f) => c === 'side'), [S('side', 1)]), 'remove unlabeled keeps the labeled');
    const sh = shuffleSuggestions(m, mulberry32(3));
    check(sh.length === m.length && m.every(s => suggestionExists(sh, s.camera, s.frameIdx)), 'shuffle keeps every entry');
    check(JSON.stringify(a) === frozen, 'no input was mutated');
    const sum = labeledSummary(m, (c, f) => f === 1);
    check(sum.labeled === 2 && sum.total === 3 && Math.abs(sum.pct - 200 / 3) < 1e-12, 'labeled summary (pct not rounded)', sum);
    check(eq(labeledSummary([], () => true), { labeled: 0, total: 0, pct: 0 }), 'empty summary is 0%');
}

console.log('\n4. Groups');
{
    const list = [S('a', 5), S('c', 1), S('a', 2), S('b', 9), S('gone', 3)];
    const g = groupSuggestionsByView(list, ['a', 'b', 'c'], 'c');
    check(eq(g.map(x => x.camera), ['c', 'a', 'b', 'gone']), 'focused view first, then the session\'s order, then unknown views');
    check(eq(g[1].rows.map(r => r.frameIdx), [5, 2]), 'rows keep the list\'s order');
    check(eq(groupSuggestionsByView(list, ['a', 'b', 'c'], 'zz').map(x => x.camera), ['a', 'b', 'c', 'gone']),
        'a focused view with no suggestions adds no group');
    check(groupSuggestionsByView([], ['a'], 'a').length === 0, 'no suggestions: no groups');
}

console.log('\n5. Prev / Next');
{
    const rows = [S('a', 1), S('a', 2), S('b', 1)];
    check(eq(stepSuggestion(rows, null, null, 1), rows[0]), 'Next with nothing selected: the first row');
    check(eq(stepSuggestion(rows, null, null, -1), rows[2]), 'Prev with nothing selected: the last row');
    check(eq(stepSuggestion(rows, rows[0], null, 1), rows[1]), 'Next from the selected row');
    check(eq(stepSuggestion(rows, rows[2], null, 1), rows[0]), 'Next wraps at the end');
    check(eq(stepSuggestion(rows, rows[0], null, -1), rows[2]), 'Prev wraps at the start');
    check(eq(stepSuggestion(rows, null, { camera: 'a', frameIdx: 2 }, 1), rows[2]), 'from the row on screen when none is selected');
    check(eq(stepSuggestion(rows, { camera: 'x', frameIdx: 0 }, { camera: 'b', frameIdx: 1 }, -1), rows[1]),
        'a stale selection falls back to the row on screen');
    check(stepSuggestion([], null, null, 1) === null, 'no rows: null');
    check(eq(stepSuggestion(rows, null, null, 1, rows[2]), rows[2]) && eq(stepSuggestion(rows, null, null, -1, rows[2]), rows[1]),
        'nothing selected, a top row given: Next goes to it, Prev to the row before it');
}

console.log('\n6. The walk over every view');
{
    const views = ['a', 'b', 'c', 'd'];
    const list = [S('c', 1), S('a', 9), S('a', 2), S('b', 1), S('gone', 3), S('c', 7), S('b', 5)];
    const inOrder = ['a9', 'a2', 'b1', 'b5', 'c1', 'c7', 'gone3'];
    const name = r => r.camera + r.frameIdx;
    // The panel's step: the row it lands on is selected, and its view focused.
    const walk = (l, start, delta, n) => {
        let selected = null, focused = start;
        const out = [];
        for (let i = 0; i < n; i++) {
            const top = groupSuggestionsByView(l, views, focused)[0].rows[0];
            selected = stepSuggestion(suggestionWalk(l, views), selected, { camera: focused, frameIdx: 0 }, delta, top);
            focused = selected.camera;
            out.push(name(selected));
        }
        return out;
    };
    const from = k => inOrder.slice(k).concat(inOrder.slice(0, k));
    for (const [start, at] of [['a', 0], ['b', 2], ['c', 4], ['d', 0]]) {
        const next = walk(list, start, 1, 14), prev = walk(list, start, -1, 14);
        check(eq(next, from(at).concat(from(at))), 'Next from ' + start + ': every row once, then again', next);
        const back = from(at).reverse();
        check(eq(prev, back.concat(back)), 'Prev from ' + start + ': the same backwards', prev);
    }
    const twice = [S('a', 1), S('a', 1), S('b', 2), S('a', 3), S('b', 2)];
    check(eq(walk(twice, 'a', 1, 6), ['a1', 'a3', 'b2', 'a1', 'a3', 'b2']), 'a row listed twice does not hold Next', walk(twice, 'a', 1, 6));
}

console.log('\n7. Error rows');
{
    const E = (camera, frameIdx, animal, noTail) => ({ camera, frameIdx, group: errorRowGroup(animal, noTail) });
    check([-1, 0, 7, 4000].every(a => [false, true].every(t => eq(parseErrorRow(errorRowGroup(a, t)), { animal: a, leaveOutTail: t }))),
        'the group says the animal and whether the tail was left out');
    check(eq(parseErrorRow(String(errorRowGroup(3, true))), { animal: 3, leaveOutTail: true }), 'also as text');
    check([0, 1, 57, -1, null, undefined, '', '0', 'default', 'velocity', 7e6, 73e5, 7100000.5, NaN].every(g => parseErrorRow(g) === null),
        'no other group is one');
    check(Number.isInteger(errorRowGroup(0, false)) && errorRowGroup(0, true) < 2 ** 31, 'an integer other programs can hold');

    const mine = [S('a', 5), S('b', 9)], errs = [E('b', 9, 0), E('a', 5, 1), E('a', 5, 0)];
    const both = mergeSuggestions(mine, errs);
    check(both.length === 5, 'a frame can be in both lists, and one frame and view can hold two animals', both);
    check(eq(splitErrorRows(both), { errors: errs, others: mine }), 'split again, each in order');
    check(suggestionExists(both, 'a', 5) && !suggestionExists(errs, 'a', 5) && suggestionExists(errs, 'a', 5, errs[1].group),
        'an error row does not count as the user\'s suggestion');
    check(eq(replaceErrorRows(both, [E('b', 1, 1)]), mine.concat([E('b', 1, 1)])), 'Generate again replaces the error rows only');
    check(eq(removeSuggestion(both, 'a', 5), [mine[1]].concat(errs)) && eq(removeSuggestion(both, 'a', 5, errs[2].group), mine.concat(errs.slice(0, 2))),
        'Remove takes the row of its own kind and animal');
    check(eq(removeUnlabeledSuggestions(both, () => false), errs), 'Remove unlabeled leaves the error rows');
    const long = Array.from({ length: 30 }, (_, i) => S('a', i)), sh = shuffleSuggestions(long.concat(errs), mulberry32(2));
    check(eq(sh.slice(30), errs) && !eq(sh.slice(0, 30), long), 'Shuffle keeps them worst first');
    check(eq(generateSuggestions([{ camera: 'a', nFrames: 6 }], { method: 'stride', perVideo: 6 }, errs).map(s => s.frameIdx), [0, 1, 2, 3, 4, 5]),
        'Stride does not skip a frame for an error row');
    const rows = errs.concat(mine);
    check(eq(stepSuggestion(rows, errs[0], null, 1), errs[1]) && eq(stepSuggestion(rows, errs[1], null, 1), errs[2]),
        'Next goes down the list, across views and animals of one frame');
    check(eq(stepSuggestion(rows, errs[2], null, 1), mine[0]), 'then on to the other rows');
    check(eq(stepSuggestion(rows, null, { camera: 'b', frameIdx: 9 }, 1), errs[1]), 'from an error row on screen when none is selected');
    // The panel's walk with both kinds: error rows first, in their order, then every view's.
    const views = ['a', 'b', 'c'], own = [S('c', 1), S('b', 9), S('a', 5)];
    const all = errs.concat(suggestionWalk(own, views));
    for (const delta of [1, -1]) {
        let sel = null; const seen = [];
        for (let i = 0; i < 6; i++) { sel = stepSuggestion(all, sel, { camera: 'c', frameIdx: 99 }, delta, errs[0]); seen.push(sel); }
        const want = errs.concat([own[2], own[1], own[0]]);
        check(eq(seen, delta > 0 ? want : want.slice().reverse()), 'error rows, then all three views, once each, ' + (delta > 0 ? 'Next' : 'Prev'), seen);
    }
    check(sameSuggestion({ camera: 'a', frameIdx: 1, group: String(errorRowGroup(2)) }, E('a', 1, 2)) && isErrorRow(errs[0]) && !isErrorRow(mine[0]),
        'text and number are the same row');
}

console.log(`\n${passed} passed, ${failed} failed`);
console.log(failed === 0 ? 'PASS' : 'FAIL');
process.exit(failed === 0 ? 0 : 1);
