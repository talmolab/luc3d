/**
 * pose/pending-queue.js — the rules for changing a run's PENDING items while the run goes on: which
 * ones can be removed and how they can be reordered. DOM-free; the controls are `ui/pending-queue.js`.
 *
 * Used by the Training panel's progress rows (one per head per model) and the Inference panel's view
 * jobs (local runs). An item is `{id, block, status, removed?}` and the array order is the run order:
 * what runs next is always the FIRST pending item (`nextPending`), decided when the previous one ends.
 *  - pending: `status === 'pending'` and not `removed`; removed: `removed === true` (the caller also
 *    sets its own status, e.g. a training row's 'cancelled');
 *  - started: neither pending nor removed (running, completed, failed, or cancelled by Cancel).
 * A BLOCK is what moves: a training model (its heads stay together, in their order) or one view job
 * (its own block). A block's items are contiguous.
 *
 * Rules:
 *  - a block moves only while it has a pending item and no started one (`canMoveBlock`);
 *  - it moves only below every block that has started (started blocks are a prefix of the run, since
 *    the first pending item is the next to run), so a drop can never land above a running or finished
 *    item (`dropTargets`, `moveBlock`);
 *  - any pending item can be removed (`canRemove`); a removed item never runs and keeps its place;
 *  - a block ALL of whose items are removed is gone (`blockRemoved`): it is no drop target and takes no
 *    place in a move (the Training panel no longer lists such a model; an Inference job stays listed as
 *    removed, and a move simply passes it).
 *
 * Node tests: tests/test-pending-queue.mjs.
 */

/** Not started and not removed. */
export function isPending(item) {
    return !!item && item.status === 'pending' && item.removed !== true;
}

/** Removed from the run before it started. */
export function isRemoved(item) {
    return !!item && item.removed === true;
}

/** Running, finished, failed, or cancelled by the run's Cancel (anything but pending or removed). */
export function isStarted(item) {
    return !!item && !isPending(item) && !isRemoved(item);
}

/** The first pending item (the next to run), or null. */
export function nextPending(items) {
    for (const it of items || []) if (isPending(it)) return it;
    return null;
}

/** How many items are still pending. */
export function pendingCount(items) {
    let n = 0;
    for (const it of items || []) if (isPending(it)) n++;
    return n;
}

/**
 * The blocks in run order: `{block, start, end, ids, pending, started}` (`start`/`end`: the first and
 * one-past-last index of its items; `pending`/`started`: how many of its items are).
 */
export function blocksOf(items) {
    const out = [];
    (items || []).forEach(function (it, i) {
        const last = out[out.length - 1];
        if (!last || last.block !== it.block) out.push({ block: it.block, start: i, end: i + 1, ids: [it.id], pending: 0, started: 0 });
        else { last.end = i + 1; last.ids.push(it.id); }
        const b = out[out.length - 1];
        if (isPending(it)) b.pending++;
        else if (isStarted(it)) b.started++;
    });
    return out;
}

/** Whether every item of `block` was removed (and it has at least one): the block is gone from the run. */
export function blockRemoved(items, block) {
    let n = 0;
    for (const it of items || []) {
        if (it.block !== block) continue;
        if (!isRemoved(it)) return false;
        n++;
    }
    return n > 0;
}

/** The blocks that are still in the run (`blocksOf` without the ones all of whose items were removed). */
function liveBlocks(items) {
    return blocksOf(items).filter(function (b) { return b.pending > 0 || b.started > 0; });
}

/** Index (in `liveBlocks`) of the first block a moved block may go before: just after the last started block. */
function firstFreeBlock(bs) {
    let free = 0;
    bs.forEach(function (b, i) { if (b.started > 0) free = i + 1; });
    return free;
}

/** Whether `block` can move at all: it has a pending item, none started, and there is somewhere else to put it. */
export function canMoveBlock(items, block) {
    return dropTargets(items, block).some(function (t) { return !t.noop; });
}

/**
 * Where `block` may be dropped: `[{before, noop}]`, `before` the key of the block it would go before
 * (null = the end), `noop` true for the two places that leave the order as it is. Empty when the
 * block cannot move.
 */
export function dropTargets(items, block) {
    const bs = liveBlocks(items);
    const at = bs.findIndex(function (b) { return b.block === block; });
    if (at === -1) return [];
    const me = bs[at];
    if (me.pending === 0 || me.started > 0) return [];
    const free = firstFreeBlock(bs);
    const out = [];
    for (let i = free; i < bs.length; i++) out.push({ before: bs[i].block, noop: i === at || i === at + 1 });
    out.push({ before: null, noop: at === bs.length - 1 });
    return out;
}

/**
 * `items` with `block` moved before block `before` (null = to the end); the same item objects, in a
 * new array. Null when the move is not allowed or changes nothing.
 */
export function moveBlock(items, block, before) {
    const t = dropTargets(items, block).find(function (x) { return x.before === before; });
    if (!t || t.noop) return null;
    const bs = blocksOf(items);
    const me = bs.find(function (b) { return b.block === block; });
    const moving = items.slice(me.start, me.end);
    const rest = items.slice(0, me.start).concat(items.slice(me.end));
    let at = rest.length;
    if (before != null) at = rest.findIndex(function (it) { return it.block === before; });
    if (at === -1) return null;
    return rest.slice(0, at).concat(moving, rest.slice(at));
}

/**
 * The keyboard's one step: the `before` that moves `block` one block up (`dir` -1) or down (+1), or
 * undefined when it cannot go that way.
 */
export function stepTarget(items, block, dir) {
    const ts = dropTargets(items, block);
    if (!ts.length) return undefined;
    const bs = liveBlocks(items);
    const at = bs.findIndex(function (b) { return b.block === block; });
    let want;
    if (dir < 0) want = at - 1 >= 0 ? bs[at - 1].block : undefined;
    else want = at + 2 < bs.length ? bs[at + 2].block : (at + 1 < bs.length ? null : undefined);
    if (want === undefined) return undefined;
    const t = ts.find(function (x) { return x.before === want; });
    return t && !t.noop ? want : undefined;
}

/** Whether item `id` can be removed from the run now (it is pending). */
export function canRemove(items, id) {
    return isPending((items || []).find(function (it) { return it.id === id; }));
}

/** The pending items of `block`, in run order. */
export function pendingOfBlock(items, block) {
    return (items || []).filter(function (it) { return it.block === block && isPending(it); });
}
