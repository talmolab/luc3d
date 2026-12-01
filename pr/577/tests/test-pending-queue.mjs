/**
 * test-pending-queue.mjs — pose/pending-queue.js (a run's pending items: remove and reorder, DOM-free):
 *   1. pending / removed / started; the next item to run is the first pending one;
 *   2. blocks: contiguous, with their pending and started counts;
 *   3. a block moves only while it has a pending item and nothing started, and only among the blocks
 *      below every started one (a drop never lands above a running or finished item); no-op places;
 *   4. moveBlock keeps the item objects, moves a whole block (a model's heads together), refuses bad moves;
 *   5. the keyboard step (up / down one block);
 *   6. removal: only pending items; a removed item never runs and keeps its place;
 *   7. one-item blocks (the Inference panel's view jobs).
 */
import assert from 'node:assert/strict';
import {
    isPending, isRemoved, isStarted, nextPending, pendingCount, blocksOf, canMoveBlock, dropTargets, moveBlock,
    stepTarget, canRemove, pendingOfBlock,
} from '../pose/pending-queue.js';

const row = (id, block, status, removed) => ({ id, block, status, removed });
const ids = (items) => items.map((x) => x.id).join(',');

// §1 states.
assert.equal(isPending(row('a', 'A', 'pending')), true);
assert.equal(isPending(row('a', 'A', 'cancelled', true)), false);
assert.equal(isRemoved(row('a', 'A', 'cancelled', true)), true);
assert.equal(isStarted(row('a', 'A', 'cancelled', true)), false, 'a removed item has not started');
assert.equal(isStarted(row('a', 'A', 'cancelled')), true, 'cancelled by the run\'s Cancel counts as started');
for (const s of ['running', 'completed', 'failed']) assert.equal(isStarted(row('a', 'A', s)), true, s);
assert.equal(isPending(null), false);

// A run of three Top-Down models (two heads each): A running its first head, B and C pending.
const run = () => [
    row('A0', 'A', 'running'), row('A1', 'A', 'pending'),
    row('B0', 'B', 'pending'), row('B1', 'B', 'pending'),
    row('C0', 'C', 'pending'), row('C1', 'C', 'pending'),
];
assert.equal(nextPending(run()).id, 'A1');
assert.equal(pendingCount(run()), 5);
assert.equal(nextPending([row('x', 'X', 'completed')]), null);

// §2 blocks.
const bs = blocksOf(run());
assert.deepEqual(bs.map((b) => [b.block, b.start, b.end, b.pending, b.started]), [['A', 0, 2, 1, 1], ['B', 2, 4, 2, 0], ['C', 4, 6, 2, 0]]);
assert.deepEqual(pendingOfBlock(run(), 'A').map((x) => x.id), ['A1']);

// §3 which blocks move, and where.
assert.equal(canMoveBlock(run(), 'A'), false, 'a started model is fixed');
assert.equal(canMoveBlock(run(), 'B'), true);
assert.equal(canMoveBlock(run(), 'C'), true);
assert.deepEqual(dropTargets(run(), 'A'), []);
assert.deepEqual(dropTargets(run(), 'C'), [{ before: 'B', noop: false }, { before: 'C', noop: true }, { before: null, noop: true }],
    'C may go before B, never before the started A');
assert.deepEqual(dropTargets(run(), 'B'), [{ before: 'B', noop: true }, { before: 'C', noop: true }, { before: null, noop: false }]);
// Only one pending model left: nowhere to go.
const two = [row('A0', 'A', 'running'), row('B0', 'B', 'pending')];
assert.equal(canMoveBlock(two, 'B'), false);
// A finished model with a removed head is still started (its other head ran).
const doneFirst = [row('A0', 'A', 'completed'), row('A1', 'A', 'cancelled', true), row('B0', 'B', 'pending'), row('C0', 'C', 'pending')];
assert.deepEqual(dropTargets(doneFirst, 'C').map((t) => t.before), ['B', 'C', null]);
// A block whose every item was removed is not started: a pending block may go above it.
const deadMid = [row('A0', 'A', 'running'), row('B0', 'B', 'cancelled', true), row('C0', 'C', 'pending')];
assert.equal(canMoveBlock(deadMid, 'B'), false, 'nothing pending: no handle');
assert.equal(ids(moveBlock(deadMid, 'C', 'B')), 'A0,C0,B0');
// A block with a removed head and a pending one moves (both together).
const halfRemoved = run();
halfRemoved[3] = row('B1', 'B', 'cancelled', true);
assert.equal(canMoveBlock(halfRemoved, 'B'), true);

// §4 moves.
const items = run();
const moved = moveBlock(items, 'C', 'B');
assert.equal(ids(moved), 'A0,A1,C0,C1,B0,B1', 'the whole model moves, its heads in order');
assert.equal(moved[2], items[4], 'the same item objects');
assert.equal(ids(items), 'A0,A1,B0,B1,C0,C1', 'the input is not changed');
assert.equal(ids(moveBlock(items, 'B', null)), 'A0,A1,C0,C1,B0,B1');
assert.equal(moveBlock(items, 'C', 'A'), null, 'never above a started model');
assert.equal(moveBlock(items, 'A', null), null, 'a started model never moves');
assert.equal(moveBlock(items, 'B', 'C'), null, 'a no-op is null');
assert.equal(moveBlock(items, 'C', null), null, 'a no-op is null');
assert.equal(moveBlock(items, 'Z', null), null, 'an unknown block');
assert.equal(nextPending(moved).id, 'A1', 'the started model finishes first');
moved[1] = row('A1', 'A', 'completed');
assert.equal(nextPending(moved).id, 'C0', 'then the moved one runs');

// §5 keyboard steps.
assert.equal(stepTarget(items, 'C', -1), 'B', 'up: before the block above');
assert.equal(stepTarget(items, 'B', -1), undefined, 'not above the started model');
assert.equal(stepTarget(items, 'B', 1), null, 'down: to the end (the last block)');
assert.equal(stepTarget(items, 'C', 1), undefined, 'already last');
assert.equal(stepTarget(items, 'A', 1), undefined, 'a started model does not move');
const four = run().concat([row('D0', 'D', 'pending')]);
assert.equal(stepTarget(four, 'B', 1), 'D', 'down one: before the block after next');
assert.equal(ids(moveBlock(four, 'B', stepTarget(four, 'B', 1))), 'A0,A1,C0,C1,B0,B1,D0');

// §6 removal.
assert.equal(canRemove(items, 'A0'), false, 'running');
assert.equal(canRemove(items, 'A1'), true, 'the started model\'s pending head');
assert.equal(canRemove(items, 'B0'), true);
assert.equal(canRemove(items, 'nope'), false);
const rm = run();
rm[1] = row('A1', 'A', 'cancelled', true);
assert.equal(canRemove(rm, 'A1'), false, 'already removed');
assert.equal(nextPending(rm).id, 'B0', 'a removed item never runs');
assert.equal(ids(rm), 'A0,A1,B0,B1,C0,C1', 'and keeps its place');

// §7 one-item blocks (view jobs): free reordering below the running one.
const jobs = [row('cam1', 'cam1', 'completed'), row('cam2', 'cam2', 'running'), row('cam3', 'cam3', 'pending'), row('cam4', 'cam4', 'pending'), row('cam5', 'cam5', 'pending')];
assert.equal(ids(moveBlock(jobs, 'cam5', 'cam3')), 'cam1,cam2,cam5,cam3,cam4');
assert.equal(moveBlock(jobs, 'cam5', 'cam2'), null, 'not above the running job');
assert.equal(moveBlock(jobs, 'cam5', 'cam1'), null, 'not above a finished job');
assert.equal(stepTarget(jobs, 'cam3', -1), undefined);
assert.equal(stepTarget(jobs, 'cam4', -1), 'cam3');

console.log('test-pending-queue: ok');
