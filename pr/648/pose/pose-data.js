// pose-data.js - Data model for multi-view pose data
// All vanilla JS classes, no imports/exports.

/**
 * Name of the dedicated track that `propagateIdentitiesToTracks` collects
 * explicitly-un-identified ("no identity") instances onto. Treated as the
 * null track everywhere: rendered in `NULL_ID_COLOR` (the same gray the ID
 * panel uses for its "No ID" row) rather than a palette color.
 */
export const NO_ID_TRACK_NAME = 'No ID';

/**
 * Parse a `Session.frameIdentityMap` key ("frameIdx:camName:trackIdx") into
 * its parts. Splits on the FIRST colon for frameIdx and the LAST colon for
 * trackIdx — camera names aren't guaranteed colon-free, so a naive 3-way
 * split would misparse one whose name contains ':'. Mirrors the equivalent
 * inline parsing in `ui/timeline.js` (`_parseFrameIdentityKey`) and
 * `ui/track-identity-ops.js` (`deleteTrackAt`) — duplicated rather than
 * imported since this file is deliberately import/export-free vanilla JS.
 * @param {string} key
 * @returns {{frameIdx: number, camName: string, trackIdx: number}|null}
 */
function _parseFrameIdentityKey(key) {
    var i1 = key.indexOf(':');
    var i2 = key.lastIndexOf(':');
    if (i1 < 0 || i2 <= i1) return null;
    var frameIdx = parseInt(key.substring(0, i1), 10);
    var trackIdx = parseInt(key.substring(i2 + 1), 10);
    var camName = key.substring(i1 + 1, i2);
    if (!Number.isFinite(frameIdx) || !Number.isFinite(trackIdx)) return null;
    return { frameIdx: frameIdx, camName: camName, trackIdx: trackIdx };
}

/** One swap of two identities, the same whichever is named first (`Session.noteHandIdentityChange`). */
function swapKey(startFrame, endFrame, identityA, identityB, cameraName) {
    return [startFrame, endFrame, Math.min(identityA, identityB), Math.max(identityA, identityB), cameraName].join(':');
}

/*
 * ---------------------------------------------------------------------------
 * `frameIdentityMap` key codec (luc3d #185 follow-up #3)
 * ---------------------------------------------------------------------------
 * `Session.frameIdentityMap` maps (frameIdx, camera, rawTrackIdx) -> identityId
 * and holds ONE ENTRY PER 2D DETECTION in the project: 2,627,447 of them on the
 * real 180,210-frame x 5-camera project. Keyed by the string
 * `"frameIdx:camName:trackIdx"` that cost a measured **132 MB** of V8's
 * pointer-compressed heap (strip-and-GC attribution), which a Chrome renderer
 * hard-caps near 4 GB — and that ceiling is what makes both the merged save and
 * the project reload fail on that project.
 *
 * Keys are now packed into a single exact-integer Number, so the Map holds no
 * per-entry string at all:
 *
 *     key = frameIdx * 2^23  +  camIdx * 2^17  +  (trackIdx + 1)
 *
 * Bit budget (total 53, the exact-integer limit for IEEE-754 doubles):
 *   - low  17 bits: `trackIdx + 1`, so the -1 "untracked/no-identity" sentinel
 *     encodes as 0. Range trackIdx in [-1, 131070].
 *   - next  6 bits: the camera's NUMBER in this session (up to 64 names), given
 *     out as names come up (`Session._fimCamIdx`). It is not a place in
 *     `session.cameras`: that list is replaced, sorted and added to, and an entry
 *     must stay with its camera.
 *   - top  30 bits: frameIdx (up to 1,073,741,823 frames).
 *
 * Anything outside those ranges cannot be encoded; `Session._fimKey` returns
 * null and its callers fall back to the legacy string key so such a project
 * keeps working (correctness over compactness) rather than silently dropping
 * identities. `_fimIsPacked` distinguishes the two at read time.
 *
 * ON-DISK FORMAT IS UNCHANGED: `Session.exportFrameIdentityEntries()` emits the
 * original `"frameIdx:camName:trackIdx"` strings, and
 * `ingestFrameIdentityEntries()` accepts BOTH packed numbers and legacy strings.
 * Every already-saved project — including the real 1.4 GB one — keeps loading,
 * and files written now stay readable by older builds.
 */
var FIM_TRACK_STRIDE = 131072;                        // 2^17
var FIM_CAM_STRIDE = FIM_TRACK_STRIDE * 64;           // 2^23
var FIM_MAX_CAM = 63;
var FIM_MAX_TRACK = FIM_TRACK_STRIDE - 2;             // trackIdx+1 must fit in 17 bits
var FIM_MAX_FRAME = 1073741823;                       // 2^30 - 1

/** True for a packed numeric key (as opposed to a legacy string key). */
function _fimIsPacked(key) {
    return typeof key === 'number';
}

/**
 * Pack (frameIdx, camIdx, trackIdx) into one exact-integer Number.
 * @returns {number|null} null when any component is out of encodable range
 */
function _fimPack(frameIdx, camIdx, trackIdx) {
    if (!Number.isInteger(frameIdx) || frameIdx < 0 || frameIdx > FIM_MAX_FRAME) return null;
    if (!Number.isInteger(camIdx) || camIdx < 0 || camIdx > FIM_MAX_CAM) return null;
    if (!Number.isInteger(trackIdx) || trackIdx < -1 || trackIdx > FIM_MAX_TRACK) return null;
    return frameIdx * FIM_CAM_STRIDE + camIdx * FIM_TRACK_STRIDE + (trackIdx + 1);
}

/**
 * Inverse of `_fimPack`.
 * @returns {{frameIdx:number, camIdx:number, trackIdx:number}}
 */
function _fimUnpack(key) {
    var frameIdx = Math.floor(key / FIM_CAM_STRIDE);
    var rem = key - frameIdx * FIM_CAM_STRIDE;
    var camIdx = Math.floor(rem / FIM_TRACK_STRIDE);
    return { frameIdx: frameIdx, camIdx: camIdx, trackIdx: (rem - camIdx * FIM_TRACK_STRIDE) - 1 };
}

/**
 * `Session.frameIdentityMap`'s storage: a `Map` whose numeric keys and values
 * live in TYPED ARRAYS instead of in V8's hash table.
 *
 * WHY: a packed key (`frameIdx * 2^23 + ...`) is above V8's small-integer range
 * for every frame past 127, so a plain Map stores each one as its own heap
 * Number — 4,147,806 of them on the 8-camera, 108,000-frame project after Track
 * All, each marked by every full GC, on top of the Map's multi-million-slot
 * table, which every full GC scans as well. Measured at ~29 ms of a ~195 ms full
 * GC, and 103 MB of V8 heap (`_bench-playback.mjs HEAPPROBE=1`). Here a key is 8 bytes in a
 * `Float64Array`, its value 8 more, and the hash index an `Int32Array`: all
 * backing stores, none of them scanned.
 *
 * It IS a Map (`extends Map`, so `instanceof Map` holds) and keeps a Map's
 * semantics exactly — every method is overridden and the inherited storage is
 * never used:
 *   - INSERTION ORDER is iteration order, and `set` on an existing key keeps its
 *     place. This is load-bearing: `exportFrameIdentityEntries` writes entries in
 *     this order, so a different order would move the saved bytes
 *     (`tests/e2e/save-golden-digest.mjs`).
 *   - SameValueZero keys (`-0` is `0`); any value. Keys that are not plain
 *     numbers (the legacy `"frame:cam:null"` strings, NaN) and values that are
 *     not numbers go to small side Maps — still in insertion order.
 *   - Iteration is live like a Map's: an entry deleted before it is reached is
 *     skipped, one added during iteration is visited.
 * One difference, by design: deleted entries leave a hole that is reclaimed only
 * when the arrays next GROW (if most entries are dead, they are compacted
 * instead). Compacting renumbers entries, so an iterator still open across it
 * THROWS rather than silently skipping or repeating — adding many new keys
 * while iterating a map that is mostly deleted entries is the only way to get
 * there, and nothing in the app does.
 */
var _fimMixF = new Float64Array(1), _fimMixU = new Uint32Array(_fimMixF.buffer);
function _fimHashNum(k) {
    var lo, hi;
    if (k >= 0 && k <= 9007199254740991 && Math.floor(k) === k) {
        lo = k >>> 0; hi = ((k - lo) / 4294967296) >>> 0;
    } else {
        _fimMixF[0] = k; lo = _fimMixU[0]; hi = _fimMixU[1];
    }
    var h = lo ^ Math.imul(hi, 0x9e3779b1);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return (h ^ (h >>> 16)) >>> 0;
}
var FIM_LIVE = 1, FIM_BOXED_KEY = 2, FIM_BOXED_VAL = 4;

export class FrameIdentityMap extends Map {
    /** @param {Iterable<[any, any]>} [entries] - copied in iteration order */
    constructor(entries) {
        super();
        this._reset(16);
        if (entries) for (var e of entries) this.set(e[0], e[1]);
    }

    /** A FrameIdentityMap holding `m`'s entries in `m`'s order. */
    static from(m) { return new FrameIdentityMap(m); }

    _reset(cap) {
        this._keys = new Float64Array(cap);
        this._vals = new Float64Array(cap);
        this._state = new Uint8Array(cap);
        this._slots = new Int32Array(cap * 2);   // entry index + 1; 0 empty, -1 deleted
        this._mask = cap * 2 - 1;
        this._n = 0;           // entries used (live + deleted)
        this._size = 0;        // live entries
        this._slotsUsed = 0;   // occupied + tombstoned slots
        this._clears = (this._clears || 0) + 1;       // an open iterator just ends
        this._compactions = this._compactions || 0;   // an open iterator throws
        this._boxKeyIdx = null;   // non-number key -> entry index
        this._boxKeyOf = null;    // entry index -> non-number key
        this._boxVal = null;      // entry index -> non-number value
    }

    get size() { return this._size; }

    _isNumKey(k) { return typeof k === 'number' && k === k; }

    /** Entry index of `k`, or -1. */
    _find(k) {
        if (this._isNumKey(k)) {
            if (k === 0) k = 0;   // -0 -> 0 (SameValueZero)
            var mask = this._mask, slots = this._slots, keys = this._keys;
            for (var i = _fimHashNum(k) & mask; ; i = (i + 1) & mask) {
                var s = slots[i];
                if (s === 0) return -1;
                if (s > 0 && keys[s - 1] === k && (this._state[s - 1] & (FIM_LIVE | FIM_BOXED_KEY)) === FIM_LIVE) return s - 1;
            }
        }
        if (!this._boxKeyIdx) return -1;
        var bi = this._boxKeyIdx.get(k);
        return bi === undefined ? -1 : bi;
    }

    get(k) {
        var i = this._find(k);
        if (i < 0) return undefined;
        return (this._state[i] & FIM_BOXED_VAL) ? this._boxVal.get(i) : this._vals[i];
    }

    has(k) { return this._find(k) >= 0; }

    set(k, v) {
        var i = this._find(k);
        if (i < 0) i = this._append(k);
        if (typeof v === 'number') {
            this._vals[i] = v;
            if (this._state[i] & FIM_BOXED_VAL) { this._state[i] &= ~FIM_BOXED_VAL; this._boxVal.delete(i); }
        } else {
            if (!this._boxVal) this._boxVal = new Map();
            this._boxVal.set(i, v);
            this._state[i] |= FIM_BOXED_VAL;
        }
        return this;
    }

    _append(k) {
        if (this._n === this._keys.length) this._growOrCompact();
        if (this._isNumKey(k)) {
            if (k === 0) k = 0;
            // Room in the index FIRST (rehashing re-inserts every live entry, so
            // the new one must not be live yet or it would get two slots).
            if ((this._slotsUsed + 1) * 2 > this._slots.length) {
                // Sized from the LIVE count, so a table full of deleted slots
                // shrinks back rather than doubling again.
                var ns = 32; while (ns < (this._size + 2) * 4) ns <<= 1;
                this._rehash(ns);
            }
            var ni = this._n++;
            this._size++;
            this._keys[ni] = k;
            this._state[ni] = FIM_LIVE;
            this._insertSlot(k, ni);
            return ni;
        }
        var bi = this._n++;
        this._size++;
        this._keys[bi] = NaN;
        this._state[bi] = FIM_LIVE | FIM_BOXED_KEY;
        if (!this._boxKeyIdx) { this._boxKeyIdx = new Map(); this._boxKeyOf = new Map(); }
        this._boxKeyIdx.set(k, bi);
        this._boxKeyOf.set(bi, k);
        return bi;
    }

    _insertSlot(k, i) {
        var mask = this._mask, slots = this._slots;
        var j = _fimHashNum(k) & mask;
        while (slots[j] > 0) j = (j + 1) & mask;
        if (slots[j] === 0) this._slotsUsed++;
        slots[j] = i + 1;
    }

    _rehash(nSlots) {
        this._slots = new Int32Array(nSlots);
        this._mask = nSlots - 1;
        this._slotsUsed = 0;
        for (var i = 0; i < this._n; i++) {
            if ((this._state[i] & (FIM_LIVE | FIM_BOXED_KEY)) === FIM_LIVE) this._insertSlot(this._keys[i], i);
        }
    }

    _growOrCompact() {
        var dead = this._n - this._size;
        if (dead > this._size) {
            // Mostly holes: renumber the live entries in order instead of growing.
            var keys = this._keys, vals = this._vals, state = this._state;
            var bKeyOf = this._boxKeyOf, bVal = this._boxVal, w = 0;
            var nKeyIdx = bKeyOf ? new Map() : null, nKeyOf = bKeyOf ? new Map() : null, nVal = bVal ? new Map() : null;
            for (var r = 0; r < this._n; r++) {
                if (!(state[r] & FIM_LIVE)) continue;
                keys[w] = keys[r]; vals[w] = vals[r]; state[w] = state[r];
                if (state[r] & FIM_BOXED_KEY) { var bk = bKeyOf.get(r); nKeyIdx.set(bk, w); nKeyOf.set(w, bk); }
                if (state[r] & FIM_BOXED_VAL) nVal.set(w, bVal.get(r));
                w++;
            }
            state.fill(0, w, this._n);
            this._n = w;
            if (bKeyOf) { this._boxKeyIdx = nKeyIdx; this._boxKeyOf = nKeyOf; }
            if (bVal) this._boxVal = nVal;
            this._compactions++;
            this._rehash(this._slots.length);
            if (this._n < this._keys.length) return;
        }
        var cap = this._keys.length * 2;
        var nk = new Float64Array(cap); nk.set(this._keys); this._keys = nk;
        var nv = new Float64Array(cap); nv.set(this._vals); this._vals = nv;
        var ns = new Uint8Array(cap); ns.set(this._state); this._state = ns;
    }

    delete(k) {
        var i = this._find(k);
        if (i < 0) return false;
        if (this._state[i] & FIM_BOXED_KEY) {
            this._boxKeyIdx.delete(k);
            this._boxKeyOf.delete(i);
        } else {
            var mask = this._mask, slots = this._slots;
            for (var j = _fimHashNum(this._keys[i]) & mask; slots[j] !== 0; j = (j + 1) & mask) {
                if (slots[j] === i + 1) { slots[j] = -1; break; }
            }
        }
        if (this._state[i] & FIM_BOXED_VAL) this._boxVal.delete(i);
        this._state[i] = 0;
        this._size--;
        return true;
    }

    clear() { this._reset(16); }

    _keyAt(i) { return (this._state[i] & FIM_BOXED_KEY) ? this._boxKeyOf.get(i) : this._keys[i]; }
    _valAt(i) { return (this._state[i] & FIM_BOXED_VAL) ? this._boxVal.get(i) : this._vals[i]; }

    /** Live entries in insertion order; `kind` 0 = [k, v], 1 = key, 2 = value. */
    *_iter(kind) {
        var compactions = this._compactions, clears = this._clears;
        for (var i = 0; i < this._n; i++) {
            if (this._clears !== clears) return;   // cleared: iteration ends, as a Map's does
            if (this._compactions !== compactions) {
                throw new Error('FrameIdentityMap compacted while being iterated');
            }
            if (!(this._state[i] & FIM_LIVE)) continue;
            yield kind === 1 ? this._keyAt(i) : kind === 2 ? this._valAt(i) : [this._keyAt(i), this._valAt(i)];
        }
    }

    entries() { return this._iter(0); }
    keys() { return this._iter(1); }
    values() { return this._iter(2); }
    [Symbol.iterator]() { return this._iter(0); }

    forEach(cb, thisArg) {
        for (var e of this._iter(0)) cb.call(thisArg, e[1], e[0], this);
    }

    /**
     * `cb(key, value)` for every live entry, in insertion order, with no
     * allocation per entry (the iterators build a `[k, v]` array each, ~4M of
     * them on a large project). `cb` must not modify the map.
     * `from` / `to` (entry positions, default 0 / `entrySpan()`) visit a stretch,
     * so a long scan can be done in pieces: consecutive stretches visit what one
     * call visits, in the same order, while `layoutStamp()` is unchanged.
     * @returns {number} where the next stretch starts (`to`)
     */
    forEachKeyValue(cb, from, to) {
        var end = to == null ? this._n : Math.min(to, this._n);
        for (var i = from > 0 ? from : 0; i < end; i++) {
            if (!(this._state[i] & FIM_LIVE)) continue;
            cb(this._keyAt(i), this._valAt(i));
        }
        return end;
    }

    /** Entry positions in use (live + deleted): `forEachKeyValue`'s whole range. */
    entrySpan() { return this._n; }

    /**
     * Changes when entries move to other positions (a clear or a compaction), so a
     * scan done in stretches knows its positions no longer mean the same entries.
     */
    layoutStamp() { return this._clears + ':' + this._compactions; }
}

export class Skeleton {
    /**
     * @param {string} name
     * @param {string[]} nodes - Node names (e.g. ['nose', 'head', ...])
     * @param {[number, number][]} edges - Pairs of indices into the nodes array
     */
    constructor(name, nodes, edges) {
        this.name = name;
        this.nodes = nodes;
        this.edges = edges;
    }

    /**
     * Add a new node to the skeleton.
     * @param {string} name - Node name
     * @returns {number} Index of the new node
     */
    addNode(name) {
        this.nodes.push(name);
        return this.nodes.length - 1;
    }

    /**
     * Remove a node by index. Also removes edges referencing this node
     * and adjusts edge indices for nodes that shift down.
     * @param {number} nodeIdx
     * @returns {string|null} The removed node name, or null if invalid
     */
    removeNode(nodeIdx) {
        if (nodeIdx < 0 || nodeIdx >= this.nodes.length) return null;
        const name = this.nodes.splice(nodeIdx, 1)[0];

        // Remove edges that reference this node and adjust indices
        this.edges = this.edges.filter(function (edge) {
            return edge[0] !== nodeIdx && edge[1] !== nodeIdx;
        }).map(function (edge) {
            return [
                edge[0] > nodeIdx ? edge[0] - 1 : edge[0],
                edge[1] > nodeIdx ? edge[1] - 1 : edge[1],
            ];
        });

        return name;
    }

    /**
     * Add an edge between two nodes.
     * @param {number} srcIdx - Source node index
     * @param {number} dstIdx - Destination node index
     * @returns {boolean} True if added, false if invalid or duplicate
     */
    addEdge(srcIdx, dstIdx) {
        if (srcIdx < 0 || srcIdx >= this.nodes.length) return false;
        if (dstIdx < 0 || dstIdx >= this.nodes.length) return false;
        if (srcIdx === dstIdx) return false;
        // Check for duplicate
        for (let i = 0; i < this.edges.length; i++) {
            if ((this.edges[i][0] === srcIdx && this.edges[i][1] === dstIdx) ||
                (this.edges[i][0] === dstIdx && this.edges[i][1] === srcIdx)) {
                return false;
            }
        }
        this.edges.push([srcIdx, dstIdx]);
        return true;
    }

    /**
     * Remove an edge by index.
     * @param {number} edgeIdx
     * @returns {boolean} True if removed
     */
    removeEdge(edgeIdx) {
        if (edgeIdx < 0 || edgeIdx >= this.edges.length) return false;
        this.edges.splice(edgeIdx, 1);
        return true;
    }

    /**
     * Create a default 6-node mouse skeleton.
     * Nodes: nose, head, neck, body, tail_base, tail_tip
     * Edges: nose-head, head-neck, neck-body, body-tail_base, tail_base-tail_tip
     * @returns {Skeleton}
     */
    static defaultMouse() {
        return new Skeleton(
            'mouse',
            ['nose', 'head', 'neck', 'body', 'tail_base', 'tail_tip'],
            [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]]
        );
    }

    /**
     * Deep copy with fresh nodes/edges arrays so the clone shares no mutable
     * state with this skeleton (used to seed new sessions without aliasing).
     * @returns {Skeleton}
     */
    clone() {
        return new Skeleton(
            this.name,
            this.nodes.slice(),
            this.edges.map(function (e) { return [e[0], e[1]]; })
        );
    }

    /**
     * Canonical, order-independent identity of this skeleton's *shape*: the set
     * of node names plus the set of edges expressed as unordered name pairs. Two
     * skeletons share a key iff they have the same node names and the same edges
     * regardless of node ordering — exactly the condition under which a copied
     * instance can be pasted onto another skeleton (points are remapped by node
     * name). Used by the instance copy/paste feature.
     * @returns {string}
     */
    compatibilityKey() {
        var nodes = this.nodes;
        var names = nodes.slice().sort();
        var edges = this.edges.map(function (e) {
            var a = nodes[e[0]], b = nodes[e[1]];
            return a < b ? a + '\u0001' + b : b + '\u0001' + a;
        }).sort();
        return names.join('\u0000') + '\u0002' + edges.join('\u0000');
    }
}


export class Camera {
    /**
     * @param {string} name
     * @param {number[][]} matrix - 3x3 intrinsic matrix K
     * @param {number[]} dist - 5 distortion coefficients [k1, k2, p1, p2, k3]
     * @param {number[]} rvec - 3-element rotation vector (Rodrigues)
     * @param {number[]} tvec - 3-element translation vector
     * @param {[number, number]} size - [width, height]
     */
    constructor(name, matrix, dist, rvec, tvec, size) {
        this.name = name;
        this.matrix = matrix;
        this.dist = dist;
        this.rvec = rvec;
        this.tvec = tvec;
        this.size = size;
    }

    /**
     * Compute 3x3 rotation matrix from rvec.
     *
     * Handles two input formats:
     *   - 3x3 rotation matrix (e.g. from anipose TOML): returned directly
     *   - 3-element Rodrigues vector: converted via Rodrigues formula
     *
     * @returns {number[][]} 3x3 rotation matrix
     */
    get rotationMatrix() {
        if (this._cachedR) return this._cachedR;

        // If rvec is already a 3x3 rotation matrix, return it directly.
        // This handles anipose TOML format which stores rotation as a matrix.
        if (Array.isArray(this.rvec) && Array.isArray(this.rvec[0])) {
            this._cachedR = this.rvec;
            return this.rvec;
        }

        const [rx, ry, rz] = this.rvec;
        const theta = Math.sqrt(rx * rx + ry * ry + rz * rz);

        // If theta is near zero, rotation is identity
        if (theta < 1e-12) {
            return [
                [1, 0, 0],
                [0, 1, 0],
                [0, 0, 1]
            ];
        }

        // Unit axis
        const kx = rx / theta;
        const ky = ry / theta;
        const kz = rz / theta;

        // Skew-symmetric matrix K of the unit axis k
        //     [  0, -kz,  ky ]
        // K = [ kz,   0, -kx ]
        //     [-ky,  kx,   0 ]
        const K = [
            [0, -kz, ky],
            [kz, 0, -kx],
            [-ky, kx, 0]
        ];

        // K*K (matrix multiply K by K)
        const KK = mat3x3Multiply(K, K);

        const sinT = Math.sin(theta);
        const cosT = Math.cos(theta);
        const oneMinusCosT = 1 - cosT;

        // R = I + sin(theta)*K + (1 - cos(theta))*K*K
        const R = [
            [0, 0, 0],
            [0, 0, 0],
            [0, 0, 0]
        ];
        for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++) {
                R[i][j] = (i === j ? 1 : 0) + sinT * K[i][j] + oneMinusCosT * KK[i][j];
            }
        }
        this._cachedR = R;
        return R;
    }

    /**
     * Compute the 3x4 extrinsic matrix [R | t].
     * @returns {number[][]} 3x4 matrix
     */
    get extrinsicMatrix() {
        if (this._cachedRt) return this._cachedRt;
        const R = this.rotationMatrix;
        const t = this.tvec;
        this._cachedRt = [
            [R[0][0], R[0][1], R[0][2], t[0]],
            [R[1][0], R[1][1], R[1][2], t[1]],
            [R[2][0], R[2][1], R[2][2], t[2]]
        ];
        return this._cachedRt;
    }

    /**
     * Compute the 3x4 projection matrix P = K * [R | t].
     * @returns {number[][]} 3x4 projection matrix
     */
    get projectionMatrix() {
        if (!this._cachedP) {
            const K = this.matrix;
            const Rt = this.extrinsicMatrix;
            this._cachedP = mat3x3Multiply3x4(K, Rt);
        }
        return this._cachedP;
    }

    /**
     * Replace the extrinsics IN PLACE, dropping every derived cache.
     *
     * `rotationMatrix`, `extrinsicMatrix` and `projectionMatrix` each memoize on
     * first read and there is no other way to invalidate them, so assigning
     * `rvec`/`tvec` directly leaves a camera that reports its NEW vectors and
     * projects with its OLD ones — a divergence nothing would flag. Mutating
     * rather than replacing the object is deliberate: callers all over the app
     * hold `Camera` references obtained by name lookup, and swapping in a new
     * instance would leave some of them on the old extrinsics.
     *
     * Written for the origin re-base (`pose/origin-rebase.js`), which moves the
     * world and therefore every camera in it.
     *
     * @param {number[]|number[][]} rvec - Rodrigues triple or a 3x3 rotation,
     *   the same two shapes the constructor accepts.
     * @param {number[]} tvec
     */
    setExtrinsics(rvec, tvec) {
        this.rvec = rvec;
        this.tvec = tvec;
        this._cachedR = null;
        this._cachedRt = null;
        this._cachedP = null;
    }

    /**
     * Project a single 3D point [x, y, z] to 2D [u, v] using the projection matrix.
     * No distortion applied (for simplicity).
     * @param {number[]} point3d - [x, y, z]
     * @returns {number[]} [u, v]
     */
    project(point3d) {
        const P = this.projectionMatrix;
        const [X, Y, Z] = point3d;

        // Homogeneous multiplication: [u', v', w'] = P * [X, Y, Z, 1]^T
        const w = P[2][0] * X + P[2][1] * Y + P[2][2] * Z + P[2][3];
        const u = (P[0][0] * X + P[0][1] * Y + P[0][2] * Z + P[0][3]) / w;
        const v = (P[1][0] * X + P[1][1] * Y + P[1][2] * Z + P[1][3]) / w;

        return [u, v];
    }

    /**
     * Project an array of 3D points to 2D.
     * @param {number[][]} points3d - Array of [x, y, z]
     * @returns {number[][]} Array of [u, v]
     */
    projectPoints(points3d) {
        return points3d.map(p => this.project(p));
    }

    /**
     * Undistort a 2D pixel point using OpenCV's distortion model.
     * Converts distorted pixel coords to ideal (undistorted) pixel coords.
     * Uses iterative refinement (OpenCV's undistortPoints approach).
     *
     * @param {number[]} point2d - [u, v] distorted pixel coordinates
     * @returns {number[]} [u, v] undistorted pixel coordinates
     */
    undistortPoint(point2d) {
        const K = this.matrix;
        const d = this.dist;
        if (!d || (d[0] === 0 && d[1] === 0 && d[2] === 0 && d[3] === 0 && (d.length < 5 || d[4] === 0))) {
            return point2d; // No distortion
        }

        const fx = K[0][0], fy = K[1][1], cx = K[0][2], cy = K[1][2];
        const k1 = d[0], k2 = d[1], p1 = d[2], p2 = d[3], k3 = d.length > 4 ? d[4] : 0;

        // Normalize to camera coordinates
        let x = (point2d[0] - cx) / fx;
        let y = (point2d[1] - cy) / fy;

        // Iterative undistortion (Newton's method, ~10 iterations is plenty)
        let x0 = x, y0 = y;
        for (let iter = 0; iter < 10; iter++) {
            const r2 = x * x + y * y;
            const r4 = r2 * r2;
            const r6 = r4 * r2;
            const radial = 1 + k1 * r2 + k2 * r4 + k3 * r6;
            const dx = 2 * p1 * x * y + p2 * (r2 + 2 * x * x);
            const dy = p1 * (r2 + 2 * y * y) + 2 * p2 * x * y;
            x = (x0 - dx) / radial;
            y = (y0 - dy) / radial;
        }

        // Back to pixel coordinates
        return [x * fx + cx, y * fy + cy];
    }

    /**
     * Apply the OpenCV distortion model to an ideal (undistorted) pixel point.
     * Converts ideal pinhole pixel coords to the distorted pixel coords that the
     * real (lens-distorted) camera would observe. This is the forward inverse of
     * `undistortPoint`.
     *
     * Used to re-distort reprojected 3D points back into the native image space
     * so reprojection markers and errors line up with the raw observed keypoints
     * — without it, reprojections drift outward near the frame edges ("fisheyed
     * coordinates") wherever radial distortion is significant.
     *
     * @param {number[]} point2d - [u, v] ideal (undistorted) pixel coordinates
     * @returns {number[]} [u, v] distorted pixel coordinates
     */
    distortPoint(point2d) {
        const K = this.matrix;
        const d = this.dist;
        if (!d || (d[0] === 0 && d[1] === 0 && d[2] === 0 && d[3] === 0 && (d.length < 5 || d[4] === 0))) {
            return point2d; // No distortion
        }

        const fx = K[0][0], fy = K[1][1], cx = K[0][2], cy = K[1][2];
        const k1 = d[0], k2 = d[1], p1 = d[2], p2 = d[3], k3 = d.length > 4 ? d[4] : 0;

        // Ideal pixel -> normalized camera coordinates
        const x = (point2d[0] - cx) / fx;
        const y = (point2d[1] - cy) / fy;

        const r2 = x * x + y * y;
        const r4 = r2 * r2;
        const r6 = r4 * r2;
        const radial = 1 + k1 * r2 + k2 * r4 + k3 * r6;

        // Tangential distortion
        const xd = x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x);
        const yd = y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y;

        // Distorted normalized -> pixel coordinates
        return [xd * fx + cx, yd * fy + cy];
    }
}


/**
 * A 2D pose in one camera view.
 *
 * ## Storage (luc3d #189 follow-up #1)
 *
 * Coordinates live in a flat **`Float64Array(2 * nNodes)`** (`_xy`) — node `k`
 * at `[2k, 2k+1]` — with **NaN in the x slot meaning "no point"**, replacing the
 * old `null` row. Occlusion lives in a **bit set** (`_occ`): a plain Number when
 * `nNodes <= 32`, else a `Uint32Array`.
 *
 * WHY: this project's real workload holds 2,630,632 Instances (5 cameras x
 * ~526,000 each) covering 39,459,480 keypoints. As boxed `[u,v]|null` rows plus
 * a `boolean[]`, that measured **824 B per instance = 2,065 MB**, all of it in
 * V8's pointer-compressed heap, which a Chrome renderer hard-caps near 4 GB.
 * Flat, it is **168 B per instance in the cage (421 MB)** plus a backing store
 * allocated outside the cap. Measured, not modelled:
 * `tests/e2e/_diag-repr-sizing.mjs`.
 *
 * f64 rather than f32 is deliberate — identical cage cost (only the external
 * store doubles), and every coordinate stays bit-identical, so
 * `tests/e2e/save-golden-digest.mjs` gates the conversion byte-for-byte.
 *
 * ## The `points` / `occluded` fields are GONE, on purpose
 *
 * They are not kept as compatibility getters. Two of the three ways this
 * refactor could go wrong are SILENT rather than loud:
 *   - `inst.points.length` meant *nNodes* at ~30 sites; on a `Float64Array(2n)`
 *     it silently DOUBLES instead of throwing.
 *   - `inst.occluded[k]` on a Number bitmask silently yields `undefined`
 *     (falsy), so occlusion would vanish from every export with no error.
 * Removing the fields converts both classes of bug into an immediate
 * `TypeError: Cannot read properties of undefined`. Use the accessors below.
 *
 * The CONSTRUCTOR still takes the boxed form (or a `Float64Array`) and
 * normalizes, so the ~23 construction sites are unchanged.
 */
export class Instance {
    /**
     * @param {(number[]|null)[]|Float64Array} points - Boxed `[u,v]|null` rows
     *   (normalized to the flat form) or an already-flat `Float64Array(2n)`,
     *   which is ADOPTED by reference.
     * @param {number} trackIdx - Track index
     * @param {'user'|'predicted'|'reprojected'} type
     * @param {number} score - Confidence 0-1
     */
    constructor(points, trackIdx, type, score) {
        /** @type {Float64Array} Flat [u,v] per node; NaN x = no point. */
        this._xy = xyFromPoints(points);
        /** @type {number|Uint32Array} Occlusion bit set. */
        this._occ = makeOccSet(this._xy.length >> 1);
        this.trackIdx = trackIdx;
        this.type = type;
        this.score = score;
        /**
         * @type {number|null} Identity carried by a TRACKLESS UNLINKED
         * instance (luc3d #201). `frameIdentityMap` is keyed by raw trackIdx,
         * so a null track keys one shared per-camera slot that cannot name an
         * individual — this field is where an ungrouped trackless detection's
         * identity lives instead. Stamped by `Session.unlinkGroup` from the
         * disbanding group's `identityId`, consumed (and cleared) when the
         * instance joins a group again. Ignored while the instance is grouped
         * or has a track; not persisted to SLP.
         */
        this.identityId = null;
        /** @type {boolean} Whether the user has edited this instance */
        this.modified = false;
        /** @type {Float64Array|null} Backup of original coords before editing */
        this._originalXY = null;
        /** @type {number|Uint32Array|null} Backup of original occlusion */
        this._originalOcc = null;
        /**
         * @type {number} The model's per-node scores, as a handle into the
         * shared score pool (see `storePointScores`); -1 = none. Set only on
         * predictions read from an EAGER load — a lazy project's stay in its
         * store (`Session.predictedNodeScore`).
         */
        this._ps = -1;
    }

    /** Number of skeleton nodes this instance covers. @returns {number} */
    get numNodes() { return this._xy.length >> 1; }

    /** Does node `k` have a position? @param {number} k @returns {boolean} */
    hasPoint(k) {
        return k >= 0 && k < this.numNodes && !Number.isNaN(this._xy[k << 1]);
    }

    /** X of node `k` (NaN when absent). @param {number} k @returns {number} */
    getX(k) { return this._xy[k << 1]; }
    /** Y of node `k` (NaN when absent). @param {number} k @returns {number} */
    getY(k) { return this._xy[(k << 1) + 1]; }

    /**
     * Node `k` as a boxed `[u,v]`, or null when absent. ALLOCATES — use
     * `readPoint` inside loops.
     * @param {number} k @returns {number[]|null}
     */
    getPoint(k) {
        if (!this.hasPoint(k)) return null;
        const o = k << 1;
        return [this._xy[o], this._xy[o + 1]];
    }

    /**
     * Allocation-free read of node `k` into a caller-owned 2-element `out`.
     * @param {number} k @param {number[]} out @returns {number[]|null}
     */
    readPoint(k, out) {
        if (!this.hasPoint(k)) return null;
        const o = k << 1;
        out[0] = this._xy[o]; out[1] = this._xy[o + 1];
        return out;
    }

    /**
     * Give this instance a private copy of its coordinates before an IN-PLACE
     * write, if it is still on the shared lazy placeholder (`lazyPlaceholderXY`):
     * that one buffer stands in for the 2D of every group member whose frame is
     * not resident, so writing into it would move them all. Every in-place writer
     * below calls this first; writers that assign a new array need not.
     * @private
     */
    _ownXY() {
        if (isLazyPlaceholderXY(this._xy)) this._xy = new Float64Array(this._xy);
    }

    /** Set node `k`. @param {number} k @param {number} x @param {number} y */
    setPoint(k, x, y) {
        if (k < 0 || k >= this.numNodes) return;
        this._ownXY();
        const o = k << 1;
        this._xy[o] = x; this._xy[o + 1] = y;
    }

    /**
     * Set node `k` from a boxed `[u,v]`, or clear it when null/undefined.
     * @param {number} k @param {number[]|null} xy
     */
    setPointFrom(k, xy) {
        if (xy == null) this.clearPoint(k);
        else this.setPoint(k, xy[0], xy[1]);
    }

    /** Remove node `k`'s position (and its occlusion flag). @param {number} k */
    clearPoint(k) {
        if (k < 0 || k >= this.numNodes) return;
        this._ownXY();
        const o = k << 1;
        this._xy[o] = NaN; this._xy[o + 1] = NaN;
        this._occ = occSet(this._occ, k, false);
    }

    /** Is node `k` occluded? @param {number} k @returns {boolean} */
    isOccluded(k) { return occGet(this._occ, k); }

    /** Set node `k`'s occlusion. @param {number} k @param {boolean} v */
    setOccluded(k, v) {
        if (k < 0 || k >= this.numNodes) return;
        this._occ = occSet(this._occ, k, !!v);
    }

    /** Does any node carry the occluded flag? @returns {boolean} */
    anyOccluded() {
        for (let k = 0, n = this.numNodes; k < n; k++) if (occGet(this._occ, k)) return true;
        return false;
    }

    /** Any node with a position at all. @returns {boolean} */
    hasAnyPoint() {
        for (let k = 0, n = this.numNodes; k < n; k++) if (this.hasPoint(k)) return true;
        return false;
    }

    /**
     * Any node with a position that is NOT flagged in `nulledNodes` — i.e. a
     * point that may contribute to triangulation. Collapses the repeated
     * `points.some((p, i) => p != null && !nulledNodes.has(i))` idiom.
     * @returns {boolean}
     */
    hasAnyUsablePoint() {
        for (let k = 0, n = this.numNodes; k < n; k++) {
            if (this.hasPoint(k) && !(this.nulledNodes && this.nulledNodes.has(k))) return true;
        }
        return false;
    }

    /** How many nodes have a position. @returns {number} */
    countPoints() {
        let c = 0;
        for (let k = 0, n = this.numNodes; k < n; k++) if (this.hasPoint(k)) c++;
        return c;
    }

    /**
     * Boxed `[[u,v]|null, ...]` view, for the serialization boundaries that must
     * keep emitting the legacy shape (the JSON project format, the JSON label
     * export). ALLOCATES the whole structure.
     * @returns {(number[]|null)[]}
     */
    toPointsArray() {
        const n = this.numNodes, out = new Array(n);
        for (let k = 0; k < n; k++) out[k] = this.getPoint(k);
        return out;
    }

    /** Boxed `boolean[]` occlusion view, for serialization. @returns {boolean[]} */
    toOccludedArray() {
        const n = this.numNodes, out = new Array(n);
        for (let k = 0; k < n; k++) out[k] = occGet(this._occ, k);
        return out;
    }

    /**
     * Replace every coordinate (the old `inst.points = ...`). Accepts boxed rows
     * or a flat `Float64Array`, which is adopted by reference.
     * @param {(number[]|null)[]|Float64Array} points
     */
    setPointsFrom(points) {
        const next = xyFromPoints(points);
        if ((next.length >> 1) !== this.numNodes) {
            this._occ = makeOccSet(next.length >> 1);
            if (this.anyUntouched()) this._untouched = makeOccSet(next.length >> 1);
        }
        this._xy = next;
    }

    /**
     * Replace occlusion (the old `inst.occluded = ...`) from a boolean/0-1 array.
     * @param {ArrayLike<boolean|number>} arr
     */
    setOccludedFrom(arr) {
        this._occ = makeOccSet(this.numNodes);
        if (!arr) return;
        for (let k = 0, n = Math.min(this.numNodes, arr.length); k < n; k++) {
            if (arr[k]) this._occ = occSet(this._occ, k, true);
        }
    }

    /**
     * Share another instance's coordinate + occlusion buffers BY REFERENCE.
     * Preserves the deliberate aliasing in the lazy-2D hydration path, where a
     * placeholder member adopts the freshly-decoded instance's arrays.
     * @param {Instance} other
     */
    adoptPointsFrom(other) {
        this._xy = other._xy;
        this._occ = other._occ;
        if (other._untouched !== this._untouched) this._untouched = other._untouched;
    }

    /**
     * Keep the model's per-node scores — one per node, read from
     * `src[start ..]` (NaN or null = no score for that node). Null clears them.
     * @param {ArrayLike<number>|null} src
     * @param {number} [start=0]
     */
    setPointScores(src, start) {
        this._ps = storePointScores(src, start || 0, this.numNodes);
    }

    /** Share another instance's per-node scores (they are never edited in place). */
    adoptPointScoresFrom(other) {
        this._ps = other ? other._ps : -1;
    }

    /**
     * Has the user not yet touched node `k` of this pose? SLEAP's per-point
     * `complete`, inverted: a pose copied from a prediction or made from a
     * template starts with every node untouched, dragging a node or hiding /
     * showing it touches it, and a `.slp` point saved `complete = 0` reads back
     * untouched. Node names show it (`nodeNameColor`, ui/overlays.js), as SLEAP
     * 1.6.5 does. A bit set like `_occ`; the prototype's 0 means none, so a
     * pose that never had one costs nothing and saves as before.
     * @param {number} k @returns {boolean}
     */
    isUntouched(k) { return occGet(this._untouched, k); }

    /** Mark node `k` untouched (`v`) or touched. @param {number} k @param {boolean} v */
    setUntouched(k, v) {
        const n = this.numNodes;
        if (k < 0 || k >= n) return;
        let u = this._untouched;
        if (!v && !this.anyUntouched()) return;
        // A fresh set, never a write through one `adoptPointsFrom` shares.
        if (typeof u === 'number') { if (n > 32) u = makeOccSet(n); }
        else u = new Uint32Array(u);
        this._untouched = occSet(u, k, !!v);
    }

    /** Every node untouched: the pose has just become the user's. */
    markAllUntouched() {
        const n = this.numNodes;
        let u = makeOccSet(n);
        for (let k = 0; k < n; k++) u = occSet(u, k, true);
        this._untouched = u;
    }

    /** Is any node untouched? @returns {boolean} */
    anyUntouched() { return !occAllClear(this._untouched); }

    /** The untouched nodes, ascending, or null when none. @returns {number[]|null} */
    untouchedNodes() {
        if (!this.anyUntouched()) return null;
        const out = [];
        for (let k = 0, n = this.numNodes; k < n; k++) if (occGet(this._untouched, k)) out.push(k);
        return out;
    }

    /** Mark exactly `nodes` untouched (a list from `untouchedNodes`, or null for none). */
    setUntouchedNodes(nodes) {
        if (!nodes || nodes.length === 0) { if (this.anyUntouched()) this._untouched = makeOccSet(this.numNodes); return; }
        let u = makeOccSet(this.numNodes);
        for (let i = 0; i < nodes.length; i++) {
            const k = nodes[i];
            if (k >= 0 && k < this.numNodes) u = occSet(u, k, true);
        }
        this._untouched = u;
    }

    /**
     * What a save writes as node `k`'s `complete`: placed and not untouched.
     * @param {number} k @returns {boolean}
     */
    isComplete(k) { return this.hasPoint(k) && !occGet(this._untouched, k); }

    /**
     * A prediction becomes the user's pose, every node untouched (SLEAP 1.6.5
     * copies a prediction with `complete = False`). Anything else is left as it
     * is. Every edit that turns a prediction into a user pose goes through here.
     */
    becomeUser() {
        if (this.type !== 'predicted') return;
        this.type = 'user';
        this.markAllUntouched();
    }

    /** Take over what the file said about this detection (import-export/detection-labels.js). */
    adoptFileLabelsFrom(other) {
        if (!other) return;
        if (other.trackingScore) this.trackingScore = other.trackingScore;
        if (other.fileLabels) this.fileLabels = other.fileLabels;
    }

    /** Does this instance carry the model's per-node scores? @returns {boolean} */
    hasPointScores() { return this._ps >= 0; }

    /**
     * The model's score for node `k`, NaN when there is none. Only a
     * prediction's score means anything — once the user edits an instance it
     * is no longer what the model scored (and becomes `'user'`) — so callers
     * check the type; `Session.predictedNodeScore` does.
     * @param {number} k @returns {number}
     */
    pointScore(k) {
        // Integer only: `null >= 0` is true, and would read node 0.
        if (!Number.isInteger(k) || k < 0 || k >= this.numNodes) return NaN;
        return readPointScore(this._ps, k);
    }

    /**
     * Toggle node `k` in `nulledNodes` (the right-click hide/unhide). Returns
     * whether it is now nulled.
     *
     * Un-hiding also clears the node's occlusion bit on a non-predicted
     * instance. A node loaded hidden carries BOTH flags (the file's
     * `visible=0` sets the bit, `nulledNodes` is derived from it), and every
     * writer saves `visible = !nulled && !occluded`, so clearing only
     * `nulledNodes` kept writing it hidden. A prediction's occlusion is the
     * model's and stays (predictions cannot be nulled anyway). Hiding leaves
     * the bit alone: a nulled node is written invisible regardless.
     * @param {number} k @returns {boolean}
     */
    toggleNulled(k) {
        this.setUntouched(k, false);       // hiding or showing a node touches it
        if (this.nulledNodes && this.nulledNodes.has(k)) {
            this.nulledNodes.delete(k);
            if (this.type !== 'predicted' && occGet(this._occ, k)) {
                // A fresh set, never a write through one `adoptPointsFrom` shares.
                if (typeof this._occ !== 'number') this._occ = new Uint32Array(this._occ);
                this._occ = occSet(this._occ, k, false);
            }
            return false;
        }
        if (!this.nulledNodes) this.nulledNodes = new Set();
        this.nulledNodes.add(k);
        return true;
    }

    /**
     * Toggle the occluded state of a node.
     * Only works if the point has valid coordinates.
     * @param {number} nodeIdx
     */
    toggleOccluded(nodeIdx) {
        if (nodeIdx < 0 || nodeIdx >= this.numNodes) return;
        if (!this.hasPoint(nodeIdx)) return;
        this._occ = occSet(this._occ, nodeIdx, !occGet(this._occ, nodeIdx));
    }

    /**
     * Set visibility of a specific point by node index.
     * When hiding, the point is cleared. When showing, it is restored
     * from the backup if available.
     * @param {number} nodeIdx
     * @param {boolean} visible
     */
    setPointVisible(nodeIdx, visible) {
        if (nodeIdx < 0 || nodeIdx >= this.numNodes) return;
        if (visible) {
            const o = nodeIdx << 1;
            if (!this.hasPoint(nodeIdx) && this._originalXY &&
                    !Number.isNaN(this._originalXY[o])) {
                this._ownXY();
                this._xy[o] = this._originalXY[o];
                this._xy[o + 1] = this._originalXY[o + 1];
            }
        } else {
            this.clearPoint(nodeIdx);
        }
    }

    /**
     * Save a backup of the current coordinates + occlusion.
     * Subsequent calls overwrite the previous backup.
     */
    backupPoints() {
        this._originalXY = new Float64Array(this._xy);
        this._originalOcc = (typeof this._occ === 'number') ? this._occ : new Uint32Array(this._occ);
    }

    /** Restore coordinates + occlusion from the backup. Does nothing without one. */
    restorePoints() {
        if (this._originalXY) this._xy = new Float64Array(this._originalXY);
        if (this._originalOcc != null) {
            this._occ = (typeof this._originalOcc === 'number')
                ? this._originalOcc : new Uint32Array(this._originalOcc);
        }
    }

    /** Does a backup exist? @returns {boolean} */
    hasBackup() { return this._originalXY != null; }

    /**
     * Insert an empty node at `idx` (skeleton node added). Grows every buffer,
     * including any backup, so a later `restorePoints()` stays node-aligned.
     * @param {number} idx
     */
    insertNodeAt(idx) {
        const n = this.numNodes;
        if (idx < 0 || idx > n) return;
        this._ps = splicePointScores(this._ps, n, idx, 0);
        this._xy = spliceXY(this._xy, idx, 0);
        this._occ = spliceOcc(this._occ, n, idx, 0);
        if (this.anyUntouched()) this._untouched = spliceOcc(this._untouched, n, idx, 0);
        if (this._originalXY) {
            this._originalOcc = spliceOcc(this._originalOcc, n, idx, 0);
            this._originalXY = spliceXY(this._originalXY, idx, 0);
        }
    }

    /**
     * Remove node `idx` (skeleton node removed). Shrinks every buffer.
     * @param {number} idx
     */
    removeNodeAt(idx) {
        const n = this.numNodes;
        if (idx < 0 || idx >= n) return;
        this._ps = splicePointScores(this._ps, n, idx, 1);
        this._xy = spliceXY(this._xy, idx, 1);
        this._occ = spliceOcc(this._occ, n, idx, 1);
        if (this.anyUntouched()) this._untouched = spliceOcc(this._untouched, n, idx, 1);
        if (this._originalXY) {
            this._originalOcc = spliceOcc(this._originalOcc, n, idx, 1);
            this._originalXY = spliceXY(this._originalXY, idx, 1);
        }
    }
}

// What the file said about a detection, carried through a save unread and unused
// (import-export/detection-labels.js). Defaults here, so one with none costs nothing.
Instance.prototype.trackingScore = 0;
// No node untouched (`isUntouched`); an own set only once a pose has one.
Instance.prototype._untouched = 0;
Instance.prototype.fileLabels = null;


// --------------------------------------------------------------------------
// Instance storage helpers (module-private)
// --------------------------------------------------------------------------

/**
 * Normalize a constructor/setter `points` argument into the flat form.
 * A `Float64Array` is ADOPTED (no copy); boxed rows are converted; a plain
 * number is read as a node count.
 * @param {(number[]|null)[]|Float64Array|number} points
 * @returns {Float64Array}
 */
function xyFromPoints(points) {
    if (points instanceof Float64Array) return points;
    if (typeof points === 'number') {
        const a = new Float64Array(points * 2); a.fill(NaN); return a;
    }
    if (points == null) return new Float64Array(0);
    if (ArrayBuffer.isView(points)) return new Float64Array(points);
    const n = points.length;
    const xy = new Float64Array(n * 2);
    for (let k = 0; k < n; k++) {
        const p = points[k];
        const o = k << 1;
        if (p == null) { xy[o] = NaN; xy[o + 1] = NaN; }
        else { xy[o] = p[0]; xy[o + 1] = p[1]; }
    }
    return xy;
}

/** Fresh all-clear occlusion set for `n` nodes. */
/**
 * ONE NaN-filled `Float64Array(2n)` per node count, shared by every lazy
 * InstanceGroup member whose 2D lives only in the store: a reopened project's
 * placeholders (`reconstructInstanceGroupsFromSessionLazy`) and members whose
 * frame went non-resident (`releaseFrameMembers2d`, pose/lazy-residency.js).
 * After a Track All on the 8-camera 108,000-frame project that is 4,152,565
 * members, and a buffer EACH was 1.39 GB and ~4.2M ArrayBuffers for every GC
 * to sweep. Re-hydration replaces the reference (`adoptPointsFrom`), and
 * `Instance._ownXY` copies it before any in-place write, so it is never
 * written.
 * @param {number} numNodes
 * @returns {Float64Array}
 */
const _lazyPlaceholders = new Map();
export function lazyPlaceholderXY(numNodes) {
    var a = _lazyPlaceholders.get(numNodes);
    if (!a) { a = new Float64Array(numNodes * 2).fill(NaN); _lazyPlaceholders.set(numNodes, a); }
    return a;
}

/** Is `xy` the shared placeholder for its node count? @param {Float64Array} xy */
export function isLazyPlaceholderXY(xy) {
    return xy != null && _lazyPlaceholders.get(xy.length >> 1) === xy;
}

/** Is no bit set? */
function occAllClear(occ) {
    if (typeof occ === 'number') return occ === 0;
    for (let i = 0; i < occ.length; i++) if (occ[i] !== 0) return false;
    return true;
}

function makeOccSet(n) {
    return n <= 32 ? 0 : new Uint32Array((n + 31) >> 5);
}

/** Read bit `k` from an occlusion set. */
function occGet(occ, k) {
    if (k < 0) return false;
    if (typeof occ === 'number') return k < 32 && (occ & (1 << k)) !== 0;
    const w = k >> 5;
    return w < occ.length && (occ[w] & (1 << (k & 31))) !== 0;
}

/** Write bit `k`; returns the (possibly new) occlusion set. */
function occSet(occ, k, v) {
    if (k < 0) return occ;
    if (typeof occ === 'number') {
        if (k >= 32) return occ;              // unreachable: >32 nodes uses Uint32Array
        return v ? (occ | (1 << k)) : (occ & ~(1 << k));
    }
    const w = k >> 5;
    if (w >= occ.length) return occ;
    if (v) occ[w] |= (1 << (k & 31));
    else occ[w] &= ~(1 << (k & 31));
    return occ;
}

/** Insert (`del`=0) or delete (`del`=1) one node slot in a flat xy buffer. */
function spliceXY(xy, idx, del) {
    const n = xy.length >> 1;
    const out = new Float64Array((n + (del ? -1 : 1)) * 2);
    out.fill(NaN);
    for (let k = 0, w = 0; k < n; k++) {
        if (del && k === idx) continue;
        if (!del && k === idx) w++;           // leave the inserted slot NaN
        out[w << 1] = xy[k << 1];
        out[(w << 1) + 1] = xy[(k << 1) + 1];
        w++;
    }
    return out;
}

/** Insert/delete one node slot in an occlusion set of `n` nodes. */
function spliceOcc(occ, n, idx, del) {
    const nextN = n + (del ? -1 : 1);
    let out = makeOccSet(nextN);
    for (let k = 0, w = 0; k < n; k++) {
        if (del && k === idx) continue;
        if (!del && k === idx) w++;           // inserted slot starts un-occluded
        out = occSet(out, w, occGet(occ, k));
        w++;
    }
    return out;
}

/*
 * ---------------------------------------------------------------------------
 * Per-node model scores — ONE pool for the whole project
 * ---------------------------------------------------------------------------
 * A predicted instance read from an `.slp` carries the model's confidence in
 * each node (`pred_points.score`), which the node tooltip shows and the save
 * writes back. They are kept here, in shared `Float32Array` chunks, and an
 * Instance holds only the integer offset of its first node (`Instance._ps`).
 *
 * WHY a pool and not an array per instance: measured in V8, a
 * `Float32Array(15)` per instance costs ~320 B of heap and one more ArrayBuffer
 * for every GC to sweep, against ~8 B for the integer — and an EAGER per-camera
 * folder can hold millions of predicted instances (each camera up to the 150 MB
 * lazy threshold). The same reasoning as `lazyPlaceholderXY` above.
 *
 * Segments are written once and never changed, so two instances may share one
 * (`adoptPointScoresFrom`), and a node insert/remove writes a new segment
 * rather than editing the old. Nothing is ever freed: a deleted instance leaves
 * its few floats behind, which is bounded by what was loaded, and loading a
 * project reloads the page.
 *
 * A lazy project does NOT use this: its scores stay in the columnar store and
 * are read from there on demand (`Session.predictedNodeScore`), since frames
 * are re-hydrated on every revisit and would refill the pool each time.
 *
 * Float32 because the scores are only ever displayed to 2 decimals and LUCID
 * writes `pred_points` as float32 anyway.
 */

/** Scores per chunk. A segment never straddles two chunks. */
const SCORE_CHUNK = 1 << 20;
/** The first chunk starts small and doubles up to `SCORE_CHUNK`. */
const SCORE_FIRST_CHUNK = 4096;
const _scoreChunks = [];
let _scoreFill = 0;

/**
 * Copy `n` scores from `src[start ..]` into the pool.
 * @param {ArrayLike<number>} src
 * @param {number} start
 * @param {number} n
 * @returns {number} the handle (offset of the first score), or -1 for none
 */
function storePointScores(src, start, n) {
    if (src == null || !(n > 0) || n > SCORE_CHUNK) return -1;
    let c = _scoreChunks.length - 1;
    let buf = c >= 0 ? _scoreChunks[c] : null;
    if (!buf || _scoreFill + n > buf.length) {
        if (buf && buf.length < SCORE_CHUNK) {
            // Grow the last chunk in place: its handles stay valid, because
            // readers always look the chunk up by index.
            let len = buf.length * 2;
            while (len < _scoreFill + n) len *= 2;
            const grown = new Float32Array(Math.min(len, SCORE_CHUNK));
            grown.set(buf);
            _scoreChunks[c] = buf = grown;
        }
        if (!buf || _scoreFill + n > buf.length) {
            buf = new Float32Array(c < 0 ? Math.max(SCORE_FIRST_CHUNK, n) : SCORE_CHUNK);
            _scoreChunks.push(buf);
            c++;
            _scoreFill = 0;
        }
    }
    const o = _scoreFill;
    for (let k = 0; k < n; k++) {
        const v = src[start + k];
        buf[o + k] = v == null ? NaN : v;
    }
    _scoreFill += n;
    return c * SCORE_CHUNK + o;
}

/** Score `k` of the segment at `handle` (NaN for -1). */
function readPointScore(handle, k) {
    if (handle < 0) return NaN;
    return _scoreChunks[Math.floor(handle / SCORE_CHUNK)][handle % SCORE_CHUNK + k];
}

/**
 * Insert (`del`=0, a NaN score) or delete (`del`=1) one node slot in the
 * `n`-node segment at `handle`. Writes a NEW segment — segments may be shared.
 * @returns {number} the new handle (-1 stays -1)
 */
function splicePointScores(handle, n, idx, del) {
    if (handle < 0) return -1;
    const out = new Array(n + (del ? -1 : 1)).fill(NaN);
    for (let k = 0, w = 0; k < n; k++) {
        if (del && k === idx) continue;
        if (!del && k === idx) w++;           // the inserted node has no score
        out[w++] = readPointScore(handle, k);
    }
    return storePointScores(out, 0, out.length);
}

// --------------------------------------------------------------------------
// Skeleton-edit helpers (module-private)
//
// Used by `Session.propagateNodeAdded` / `propagateNodeRemoved`. They keep the
// three things a skeleton node edit has to move — the 2D buffers, the per-
// instance `nulledNodes` set, and the group's flat 3D — on ONE node index
// space. Anything that drifts here mis-seats every node past the edit onto its
// neighbour, which is the same class of bug the plane pool's "address by id,
// never by index" rule exists to prevent.
// --------------------------------------------------------------------------

/** Fan-out radius, in source pixels, for a hidden node placed near a centroid. */
const HIDDEN_NODE_SPREAD = 20;

/**
 * Give node `idx` a position near the instance's placed points and switch it
 * off, so it draws a grey, clickable marker instead of nothing at all.
 *
 * Only for USER instances with something to centre on: a predicted instance's
 * points are model output and must not be invented, and an instance with no
 * placed points has no centroid, so both are left empty.
 *
 * The offset angle is derived from how many nodes are already switched off, so
 * two nodes added in a row do not land on top of each other.
 *
 * @param {Instance} inst
 * @param {number} idx
 */
function placeHiddenNode(inst, idx) {
    if (!inst || inst.type !== 'user') return;
    let cx = 0, cy = 0, c = 0;
    for (let k = 0, n = inst.numNodes; k < n; k++) {
        if (k === idx || !inst.hasPoint(k)) continue;
        cx += inst.getX(k); cy += inst.getY(k); c++;
    }
    if (c === 0) return;
    cx /= c; cy /= c;
    if (!inst.nulledNodes) inst.nulledNodes = new Set();
    const seq = inst.nulledNodes.size;
    const angle = (2 * Math.PI * seq) / 8;
    inst.setPoint(idx,
        Math.round(cx + Math.cos(angle) * HIDDEN_NODE_SPREAD),
        Math.round(cy + Math.sin(angle) * HIDDEN_NODE_SPREAD));
    inst.nulledNodes.add(idx);
}

/**
 * Re-seat `inst.nulledNodes` after node `idx` was spliced out. The set holds
 * node INDICES, so every member above the removed one shifts down by one —
 * leave it alone and a switched-off node silently becomes its neighbour.
 * @param {Instance} inst
 * @param {number} idx
 */
function dropNulledNode(inst, idx) {
    const nn = inst && inst.nulledNodes;
    if (!nn || nn.size === 0) return;
    const next = new Set();
    for (const k of nn) {
        if (k === idx) continue;
        next.add(k > idx ? k - 1 : k);
    }
    inst.nulledNodes = next;
}

/**
 * Append one absent (all-NaN) keypoint to a flat `Float64Array(3N)`.
 * @param {Float64Array} pts @returns {Float64Array}
 */
function grow3dByOneNode(pts) {
    const out = new Float64Array(pts.length + POINT3D_STRIDE);
    out.set(pts, 0);
    for (let i = pts.length; i < out.length; i++) out[i] = NaN;
    return out;
}

/**
 * Splice keypoint `idx` out of a flat `Float64Array(3N)`, keeping every other
 * keypoint's value exactly.
 * @param {Float64Array} pts @param {number} idx @returns {Float64Array}
 */
function remove3dNode(pts, idx) {
    const n = (pts.length / POINT3D_STRIDE) | 0;
    if (idx < 0 || idx >= n) return pts;
    const out = new Float64Array(pts.length - POINT3D_STRIDE);
    const head = idx * POINT3D_STRIDE;
    out.set(pts.subarray(0, head), 0);
    out.set(pts.subarray(head + POINT3D_STRIDE), head);
    return out;
}

/**
 * Drop a group's cached reprojections. Both caches are per-node arrays built at
 * the OLD node count — `reprojections` is the raw `{cam: [[x,y]|null, …]}` the
 * triangulation sweeps store, and `reprojectedInstances` is the `Instance`
 * form `getOrComputeReprojectedInstance` hands the renderer. Left behind, they
 * draw the previous skeleton over the new one until something re-triangulates.
 *
 * `reprojectedInstances` is handed back to `NO_REPROJECTED_INSTANCES` rather
 * than `clear()`ed: a group with nothing cached is exactly what the shared
 * empty map is for, and a cleared Map of its own would keep the JSMap this
 * project-wide sweep has just emptied.
 * @param {InstanceGroup} group
 */
function clearGroupReprojections(group) {
    if (group.reprojectedInstances !== NO_REPROJECTED_INSTANCES) {
        group.reprojectedInstances = NO_REPROJECTED_INSTANCES;
    }
    if (group.reprojections) group.reprojections = null;
}


/** Auto-incrementing ID counter for UnlinkedInstance */
let _unlinkedIdCounter = 0;

export class UnlinkedInstance {
    /**
     * A 2D prediction in a single camera view that has not yet been assigned
     * to a cross-view InstanceGroup.
     *
     * @param {Instance} instance - The 2D instance data
     * @param {string} cameraName - Which camera view this belongs to
     * @param {number} [id] - Unique ID (auto-generated if not provided)
     */
    constructor(instance, cameraName, id) {
        this.instance = instance;
        this.cameraName = cameraName;
        this.id = id !== undefined ? id : _unlinkedIdCounter++;
    }
}


export class FrameGroup {
    /**
     * @param {number} frameIdx
     */
    constructor(frameIdx) {
        this.frameIdx = frameIdx;
        /** @type {Map<string, Instance[]>} camera name -> instances in that view */
        this.instances = new Map();
        /** @type {Map<string, UnlinkedInstance[]>} camera name -> unlinked instances */
        this.unlinkedInstances = new Map();
    }

    /**
     * Add an instance for a given camera view.
     * @param {string} cameraName
     * @param {Instance} instance
     */
    addInstance(cameraName, instance) {
        if (!this.instances.has(cameraName)) {
            this.instances.set(cameraName, []);
        }
        this.instances.get(cameraName).push(instance);
    }

    /**
     * Get all instances for a given camera view.
     * @param {string} cameraName
     * @returns {Instance[]}
     */
    getInstances(cameraName) {
        return this.instances.get(cameraName) || [];
    }

    /**
     * Add an unlinked instance for a given camera view.
     * @param {string} cameraName
     * @param {UnlinkedInstance} unlinked
     */
    addUnlinkedInstance(cameraName, unlinked) {
        if (!this.unlinkedInstances.has(cameraName)) {
            this.unlinkedInstances.set(cameraName, []);
        }
        this.unlinkedInstances.get(cameraName).push(unlinked);
    }

    /**
     * Get all unlinked instances for a given camera view.
     * @param {string} cameraName
     * @returns {UnlinkedInstance[]}
     */
    getUnlinkedInstances(cameraName) {
        return this.unlinkedInstances.get(cameraName) || [];
    }

    /**
     * Remove an unlinked instance by ID.
     * @param {number} unlinkedId
     * @returns {UnlinkedInstance|null} The removed instance, or null
     */
    removeUnlinkedById(unlinkedId) {
        for (const [camName, list] of this.unlinkedInstances) {
            for (let i = 0; i < list.length; i++) {
                if (list[i].id === unlinkedId) {
                    return list.splice(i, 1)[0];
                }
            }
        }
        return null;
    }
}


var _identityIdCounter = 0;

// Identity N takes entry N, so a project with N animals uses the first N.
// The first 7 are the original neon set. Entries 7-19 were chosen one at a
// time, each as far as possible (CIEDE2000) from every entry before it, so the
// closest pair stays as wide as it can for each animal count: 18.0 at 8
// animals, 16.4 at 9, 15.0 at 10, 13.7 at 12. The old entries 7-19 put id_7
// (#88ff00) 6.0 from id_0 and the palette's closest pair at 1.4. Every entry
// is also vivid and at least L* 55, so it reads on dark video, and kept clear
// of Identity mode's muted track colors and the canvas's fixed colors. See
// tests/test-track-identity-palette.mjs.
export var IDENTITY_COLORS = [
    '#00ff00', '#ff00ff', '#00ffff', '#ffff00', '#ff8800',
    '#0088ff', '#ff0088', '#50ffbe', '#d7ffa0', '#ffcd0f',
    '#a5d200', '#00afff', '#87fa8c', '#b4ff3c', '#f505b9',
    '#fffa8c', '#ff6900', '#ff6eff', '#00f5d7', '#00d705',
];

// The palette before entries 7-19 were replaced. A saved project stores each
// identity's color, and LUCID has no control for picking one, so a stored
// color equal to this list's entry for its identity IS that old default: the
// constructor upgrades it to the current one. Any other color (one from
// another tool, say) is kept.
var LEGACY_IDENTITY_COLORS = [
    '#00ff00', '#ff00ff', '#00ffff', '#ffff00', '#ff8800',
    '#0088ff', '#ff0088', '#88ff00', '#8800ff', '#00ff88',
    '#ff0000', '#0000ff', '#00ff44', '#ff4400', '#4400ff',
    '#44ff00', '#ff0044', '#0044ff', '#ffaa00', '#aa00ff',
];

export class Identity {
    constructor(id, name, color) {
        this.id = id != null ? id : _identityIdCounter++;
        this.name = name || ('id_' + this.id);
        var slot = this.id % IDENTITY_COLORS.length;
        if (typeof color === 'string' && color.toLowerCase() === LEGACY_IDENTITY_COLORS[slot]) color = null;
        this.color = color || IDENTITY_COLORS[slot];
    }
}

/**
 * The `reprojectedInstances` every InstanceGroup starts with: ONE shared, empty,
 * read-only Map. A group gets a Map of its own on its first
 * `addReprojectedInstance` — which almost none ever do: the bulk sweeps keep
 * reprojections as raw points (`group.reprojections`) and only the single-frame
 * paths build reprojected Instances. On the 8-camera, 108,000-frame project
 * after Track All + Triangulate All that was 539,545 empty Maps (each a JSMap
 * plus its hash table) holding 40 entries between them, all marked by every
 * full GC.
 *
 * Reading, iterating, `clear()` and `delete()` behave exactly as on any empty
 * Map. `set()` THROWS, so a writer that bypasses `addReprojectedInstance` fails
 * loudly instead of filling the map every group shares.
 */
class SharedEmptyReprojectedInstances extends Map {
    set() {
        throw new Error('InstanceGroup.reprojectedInstances is the shared empty map until ' +
            'addReprojectedInstance() gives the group its own — add through it, or assign a new Map');
    }
}
export var NO_REPROJECTED_INSTANCES = new SharedEmptyReprojectedInstances();

export class InstanceGroup {
    /**
     * @param {number} id
     * @param {number} identityId
     */
    constructor(id, identityId) {
        this.id = id;
        this.identityId = identityId != null ? identityId : -1;
        /** @type {Map<string, Instance>} camera name -> single instance */
        this.instances = new Map();
        /** @type {number[][]|null} N x [x, y, z] triangulated 3D points, or null */
        this.points3d = null;
        /** @type {boolean} True when re-triangulation is needed */
        this.dirty = false;
        /** @type {Set<string>|null} Camera names used for last triangulation */
        this.usedCameras = null;
        /**
         * Which solver produced `points3d`: `'ba'` | `'dlt'` | undefined (never
         * triangulated). Read by `resolveTriangulationMethod` (a re-solve keeps the
         * group's method), by `ui/rendering.js`'s lazy reprojection fill (so the
         * reported error matches the 3D actually on hand), by `adoptPrior3d` (a
         * regroup only reuses 3D produced by the method being asked for) and by the
         * Info Panel's method label. NOT reconstructable from `points_3d`, so it is
         * PERSISTED in per-group `metadata.lucid.triangulationMethod` (written only
         * when `'ba'`; absent means DLT) and restored on import.
         * @type {'ba'|'dlt'|undefined}
         */
        this.triangulationMethod = undefined;
        /**
         * The solve settings `points3d` was produced under
         * (`triangulationSettingsKey`, pose/triangulation.js): `adoptPrior3d` only
         * reuses 3D solved under the settings in force now. In memory only, so 3D
         * read from a file has none and is re-solved rather than trusted.
         * @type {string|undefined}
         */
        this.solveSettings = undefined;
        /**
         * @type {Map<string, Instance>} camera name -> reprojected instance.
         * Starts as the shared read-only `NO_REPROJECTED_INSTANCES`; write
         * through `addReprojectedInstance`.
         */
        this.reprojectedInstances = NO_REPROJECTED_INSTANCES;
    }

    /**
     * Add (or replace) the instance for a given camera view.
     * @param {string} cameraName
     * @param {Instance} instance
     */
    addInstance(cameraName, instance) {
        this.instances.set(cameraName, instance);
    }

    /**
     * Get the instance for a given camera view.
     * @param {string} cameraName
     * @returns {Instance|undefined}
     */
    getInstance(cameraName) {
        return this.instances.get(cameraName);
    }

    /**
     * List of camera names that have instances in this group.
     * @returns {string[]}
     */
    get cameraNames() {
        return Array.from(this.instances.keys());
    }

    /**
     * The 2D points paired with this group's reprojections, per camera —
     * `{ cameraName: [[x,y]|null, ...] }` for every member instance.
     *
     * DERIVED, not stored (luc3d #189). It was previously an own property that
     * nine sites rebuilt as exactly this object right after triangulating, and
     * that two more hand-patched on member add/remove to "keep observedPoints in
     * sync" — the sync a getter does for free. As a stored object it was 531,799
     * plain objects on the real project, a measured 74 MB of the ~4 GB
     * pointer-compressed heap that both the merged save and the project reload
     * run out of.
     *
     * Read-only ON PURPOSE: there is no setter, so a leftover
     * `group.observedPoints = ...` throws a TypeError in strict mode (all ES
     * modules) rather than silently reintroducing a stored copy that can drift
     * from `instances`.
     *
     * ALLOCATES a fresh object per access — hoist it into a local before reading
     * it per camera in a loop.
     *
     * Since luc3d #189 follow-up #1 the per-camera value is a fresh BOXED
     * SNAPSHOT (`Instance.toPointsArray()`), not the member's live array — the
     * member stores coordinates in a flat `Float64Array` now. Liveness is
     * unaffected in practice because the getter re-derives on every read, so a
     * drag in progress is reflected the next time a consumer asks; what is gone
     * is reference IDENTITY (`observedPoints[cam] === someArray`).
     *
     * @returns {Object.<string, (number[]|null)[]>}
     */
    get observedPoints() {
        var out = {};
        for (var [camName, inst] of this.instances) {
            if (inst) out[camName] = inst.toPointsArray();
        }
        return out;
    }

    /**
     * Mark this group as needing re-triangulation.
     */
    markDirty() {
        this.dirty = true;
    }

    /**
     * Mark this group as up-to-date (no re-triangulation needed).
     */
    markClean() {
        this.dirty = false;
    }

    /**
     * Add (or replace) the reprojected instance for a given camera view.
     * @param {string} cameraName
     * @param {Instance} instance
     */
    addReprojectedInstance(cameraName, instance) {
        if (this.reprojectedInstances === NO_REPROJECTED_INSTANCES || !this.reprojectedInstances) {
            this.reprojectedInstances = new Map();
        }
        this.reprojectedInstances.set(cameraName, instance);
    }

    /**
     * Get the reprojected instance for a given camera view.
     * @param {string} cameraName
     * @returns {Instance|undefined}
     */
    getReprojectedInstance(cameraName) {
        return this.reprojectedInstances.get(cameraName);
    }
}

/** True for a trackIdx that can index `session.tracks` / key `frameIdentityMap`. */
function _isTrackIdx(t) {
    return Number.isInteger(t) && t >= 0;
}

/**
 * The name a status line uses for an InstanceGroup — never `undefined`/`null`.
 *
 * A group has NO `trackIdx` (its members do, and since luc3d #273 a member's can
 * be `null`), and `identityId` is an identity id, not an index into
 * `session.tracks`. Reading either as a track index is what printed
 * "Converted Track undefined to user instance". Resolved in the order the
 * overlays label and color a group (`getGroupColor`, `resolveLabelIdentity` in
 * `ui/overlays.js`):
 *
 *   1. the per-frame identity of a member's (camera, trackIdx) at `frameIdx` —
 *      first, because `group.identityId` goes stale off the frame it was set on
 *      (issue #155);
 *   2. the group's own `identityId`;
 *   3. a member's track name (`'Track N'` for an index with no name, as the
 *      2D labels do);
 *   4. `'group'`.
 *
 * @param {Session|null} session
 * @param {InstanceGroup|null} group
 * @param {number} [frameIdx] - frame the group is on; without it step 1 is skipped
 * @returns {string}
 */
export function groupDisplayName(session, group, frameIdx) {
    if (!group) return 'group';
    var members = group.instances instanceof Map ? group.instances : new Map();
    if (session) {
        if (frameIdx != null && session.getIdentityForTrack) {
            for (var [cam, inst] of members) {
                if (!inst || !_isTrackIdx(inst.trackIdx)) continue;
                var ident = session.getIdentityForTrack(inst.trackIdx, cam, frameIdx);
                if (ident && ident.name) return ident.name;
            }
        }
        if (group.identityId != null && group.identityId >= 0 && session.getIdentity) {
            var gIdent = session.getIdentity(group.identityId);
            if (gIdent && gIdent.name) return gIdent.name;
        }
    }
    var tracks = session && session.tracks ? session.tracks : [];
    for (var m of members.values()) {
        if (m && _isTrackIdx(m.trackIdx)) return tracks[m.trackIdx] || ('Track ' + m.trackIdx);
    }
    return 'group';
}


export class Session {
    /**
     * @param {Camera[]} cameras
     * @param {Skeleton} skeleton
     * @param {string[]} tracks - Track names
     * @param {string} name - Session name (optional, defaults to 'Session 1')
     */
    /**
     * (frameIdx, camera, raw trackIdx) -> identityId, one entry per 2D
     * detection project-wide. Always a `FrameIdentityMap`: its packed keys would
     * each cost a heap Number in a plain Map (4,147,806 after Track All on an
     * 8-camera, 108,000-frame project, ~29 ms of every full GC). Assigning a
     * plain Map — `deleteTrackAt`, Track All, tests — converts it, keeping its
     * order; null stays null.
     * @type {FrameIdentityMap|null}
     */
    get frameIdentityMap() { return this._frameIdentityMap; }
    set frameIdentityMap(m) {
        this._frameIdentityMap = (m == null || m instanceof FrameIdentityMap) ? m : new FrameIdentityMap(m);
    }

    constructor(cameras, skeleton, tracks, name) {
        this.cameras = cameras;
        this.skeleton = skeleton;
        // Copy the tracks array so each session owns it. Tracks are per-session
        // (like identities): two sessions must never share one array, or
        // deleting/adding/renaming a track in one would mutate the others.
        this.tracks = Array.isArray(tracks) ? tracks.slice() : (tracks || []);
        this.name = name || 'Session 1';
        this.videoFileIndices = [];
        this.lastFrame = 0;
        /** @type {Map<number, FrameGroup>} frameIdx -> FrameGroup */
        this.frameGroups = new Map();
        /** @type {Map<number, InstanceGroup[]>} frameIdx -> InstanceGroup[] */
        this.instanceGroups = new Map();
        /** @type {Identity[]} */
        this.identities = [];
        /**
         * What a person changed since tracking last ran: `noteHandIdentityChange`
         * counts, `pose/hand-identities.js` reads it before Track All replaces
         * everything. `tracked`: the identities here started out as a tracking
         * run's. In memory only.
         */
        this.handIdentity = { tracked: false, changes: 0, swaps: [], open: false };
        this.trustTracks = false;
        /**
         * @type {Map<string, number>} "frameIdx:camName:trackIdx" → identityId.
         * The SINGLE source of per-instance identity. A negative value is an
         * explicit "no identity" marker. There is deliberately no global
         * "camName:trackIdx" default map: a track's identity is a per-frame
         * property (tracklets swap), and a global fallback painted stale
         * duplicate identities whenever per-frame reality diverged from it.
         */
        // A FrameIdentityMap (typed-array storage, Map semantics) — see the
        // accessor below; assigning a plain Map converts it.
        this.frameIdentityMap = new FrameIdentityMap();
        // The camera numbers in its keys (`_fimCamIdx`): number -> name, and back.
        this._fimCamNames = [];
        this._fimCamNumbers = new Map();
        /**
         * @type {Object<string, number>} cameraName -> contrast setting, an
         * integer in [-100, 100]. Display-only (a CSS filter on the view
         * canvas), but per-SESSION and persisted in the `.slp`
         * (`metadata.lucid.videoContrast`) — `state.views` is rebuilt from
         * scratch on every session switch, so a per-view field would reset.
         * Default (0) entries are never stored; see `ui/video-filters.js`.
         */
        this.videoContrast = {};
        /**
         * @type {Object<string, number>} cameraName -> brightness percentage,
         * an integer in [0, 200]. Same lifecycle as `videoContrast` above
         * (`metadata.lucid.videoBrightness`); default (100) entries are never
         * stored. Before this was session-backed it lived on the transient view
         * object, so it silently reset on every session switch.
         */
        this.videoBrightness = {};
        /**
         * @type {Object<string, number>} cameraName -> rotation in degrees, an
         * integer in [-179, 180]. Unlike brightness/contrast this is NOT
         * display-only: the renderer and hit-testing consume it via
         * `view.rotation`, which is restored from here whenever a pane is built.
         * Persisted as `metadata.lucid.videoRotation`; default (0) entries are
         * never stored.
         */
        this.videoRotation = {};
        /**
         * @type {number|'auto'|null} The number of animals every tracking run
         * on this session caps identities at: a positive integer, `'auto'` to
         * auto-detect it, or `null` when nobody has said yet — which is what
         * makes Track Frame / Track All prompt for it. Per SESSION because a
         * session is one recording, and two recordings in one project can hold
         * different animals. Persisted as `metadata.lucid.numAnimals`
         * (`import-export/visibility-metadata.js`); `null` is never written.
         * Read and set through `pose/tracker.js` (`getTrackerNumAnimals` /
         * `setTrackerNumAnimals`), which also marks the project dirty.
         */
        this.numAnimals = null;
        /**
         * Which identity has the tail marks ("id_0"), for Track All's tail-mark
         * pass (pose/tail-mark.js), or null for off. Persisted as
         * `metadata.lucid.tailMarkedIdentity`.
         * @type {?string}
         */
        this.tailMarkedIdentity = null;
        /**
         * What each identity should show, per identity cue (pose/identity-cues.js):
         * `{tailBands: {id_0: 0, id_1: 1, ...}}` (cue id -> identity name -> class), or
         * null for none. Track All then relabels so each identity holds the animal that
         * shows it. Persisted as `metadata.lucid.identityMarks`.
         * @type {?Object<string, Object<string, *>>}
         */
        this.identityMarks = null;
        /**
         * The image ID-switch check's model for this session: null = the
         * built-in one; else a package choice (`modelChoiceOf`,
         * pose/image-model-manifest.js: key, name, input, threshold, url or
         * folder). Persisted as `metadata.lucid.imageModel`.
         * @type {?Object}
         */
        this.imageModel = null;
        /**
         * @type {Object<string, string|null>|null} For each camera whose data
         * file the user chose in the per-camera folder loader's chooser (#413):
         * `"<camera dir>/<file name>"`, or null for "None". Null when the
         * loader settled every camera on its own. Persisted as
         * `metadata.lucid.dataFileChoices` (import-export/visibility-metadata.js).
         */
        this.dataFileChoices = null;
        /** @type {LazyFrameLoader|null} Set when using lazy H5 loading */
        this.lazyLoader = null;
        /**
         * True once `commitSessionForMultiSessionSave` has dropped this session's
         * loader and groups on purpose. No save will write it from then on
         * (`saveRefusal`, import-export/save-load.js). File ▸ Save never does this.
         */
        this.lazyEvicted = false;
        /** @type {Map<string,{data:Uint8Array,nTracks:number,nFrames:number}>|null} Per-camera track occupancy for timeline */
        this.trackOccupancy = null;
        /**
         * The provenance of the .slp this session was loaded from, without
         * LUC3D's own keys (e.g. campy-live-export's copies of the recording's
         * session.json). Written back on save — `import-export/slp-provenance.js`.
         * In memory only, never in `metadata.lucid`; null when there was none.
         * @type {Object|null}
         */
        this.fileProvenance = null;
        /**
         * Frames suggested for labelling (Suggestions panel, `pose/suggestions.js`):
         * one entry per (camera view, frame), saved as SLEAP's `suggestions_json`
         * (`import-export/kept-suggestions.js`). A loaded file's suggestions on this
         * session's cameras land here (with `order`, `seq` and `video` for the save); the
         * rest stay in `keptSuggestions`.
         * Empty unless the file or the user makes some.
         * @type {Array<{camera: string, frameIdx: number, group: number}>}
         */
        this.suggestions = [];
        /**
         * Eager loads only: poses of the loaded .slp this session does not show.
         * `frames` are on a video no session names, `otherSkeletonFrames` (the
         * reader's own sleap-io.js instances) on another skeleton, on any video. A
         * save writes them back on their own video and skeleton
         * (`import-export/outside-frames.js`). A lazy session keeps these in its
         * store. Null when there are none.
         * @type {{videos: Array, tracks: string[], frames: Array<{video: number, frameIdx: number, instances: Instance[]}>, otherSkeletonFrames: Array<{video: number, frameIdx: number, instances: Object[]}>}|null}
         */
        this.outsideFrames = null;
        /**
         * A loader that opens only a file's first session (lazy, or the single-`.slp`
         * folder loader): the file's other recording sessions, as typed columns
         * (`import-export/unopened-sessions.js`). Not shown and not editable; a save
         * writes them back whole. Null when the file has no other.
         * @type {{sessions: Array, identities: Array, eager: (Object|undefined)}|null}
         */
        this.unopenedSessions = null;
        /**
         * Lazy sessions only: frame index -> the file's groups that link a pose this
         * session does not show (`keepGroupAside`, `import-export/outside-frames.js`).
         * Not shown, and written back as they were. Null when there are none.
         * @type {Map<number, Array<{members: Map<string, {row: number, offset: number}>, instance3d: Object, identity: Object, score: number, metadata: Object}>>|null}
         */
        this.outsideGroups = null;
        /**
         * Eager loads only: suggestions of the loaded .slp (`suggestions_json`, SLEAP's
         * frames to label next). Not shown; a save writes them back on their own video
         * (`import-export/kept-suggestions.js`). `camera` is the camera whose video it
         * is on, null for a video no camera of this session reads. Null when there are
         * none.
         * @type {Array<{camera: string|null, video: Object, frameIdx: number, group: *, order: number}>|null}
         */
        this.keptSuggestions = null;
    }

    addIdentity(name, color) {
        var maxId = this.identities.reduce(function (m, id) { return Math.max(m, id.id); }, -1);
        var identity = new Identity(maxId + 1, name, color);
        this.identities.push(identity);
        return identity;
    }

    /**
     * A person changed which identity something has, or which poses make a group.
     * Track All asks before it replaces such work (`pose/hand-identities.js`).
     * The methods below that change identities call it themselves; a change made
     * around them (a rename, `unlinkGroup`, Edit Group) calls it at its place in
     * the UI. Loaders and Triangulate use none of these; the tail-mark pass does,
     * inside Track All, which starts the count again after it.
     *
     * One action is one change, however many calls it takes: calls in the same
     * task count once.
     * @param {string} [swap] names a swap, which is its own inverse: the same one
     *   again takes the last back (an undone ID-switch fix, Alt+2 then Alt+1).
     */
    noteHandIdentityChange(swap) {
        var h = this.handIdentity;
        if (h.open) { h.swaps.length = 0; return; }
        h.open = true;
        queueMicrotask(function () { h.open = false; });
        if (swap && h.swaps[h.swaps.length - 1] === swap) { h.swaps.pop(); h.changes--; return; }
        h.changes++;
        if (swap) h.swaps.push(swap);
        else h.swaps.length = 0;
    }

    getIdentity(identityId) {
        for (var i = 0; i < this.identities.length; i++) {
            if (this.identities[i].id === identityId) return this.identities[i];
        }
        return null;
    }

    getOrCreateIdentityForTrack(trackIdx) {
        // Return the canonical "id_N" identity for a track, creating it if
        // absent. Pure lookup/create — it does NOT assign the identity to any
        // instance. Callers stamp per-frame identity themselves (via
        // setFrameIdentity / assignTrackToIdentity) so this stays O(1) even
        // when called once per (frame, track).
        var idName = 'id_' + trackIdx;
        for (var i = 0; i < this.identities.length; i++) {
            if (this.identities[i].name === idName) return this.identities[i];
        }
        return this.addIdentity(idName);
    }

    /**
     * Assign an identity to a group, enforcing per-frame uniqueness.
     * If another InstanceGroup in the same frame already has identityId,
     * give that group the identity that `group` is moving away from
     * ("swap"). Without this, the viewer's identity-color path would
     * paint two skeletons in the same view with the same color.
     *
     * Across frames, multiple groups may legitimately hold the same
     * identity (the same physical subject across time) — the swap is
     * scoped to the single frame containing `group`.
     *
     * @param {number} [hostFrameIdx] - the frame containing `group`, if the
     *   caller already knows it (e.g. a project-wide sweep already iterating
     *   `instanceGroups` frame-by-frame). Omit for the normal single-group
     *   interactive callers (info panel / identity-assignment UI) — this
     *   falls back to an O(project) search. Passing it turns a call made
     *   once per group in a full sweep from O(frames) into O(1) each,
     *   avoiding an O(frames^2) blowup over the whole sweep.
     */
    assignIdentityToGroup(group, identityId, hostFrameIdx) {
        var oldIdentityId = group.identityId;
        if (oldIdentityId === identityId) return;
        this.noteHandIdentityChange();

        // Find the frame containing this group and check for colliders.
        if (hostFrameIdx == null) {
            for (var [frameIdx, groups] of this.instanceGroups) {
                if (groups.indexOf(group) >= 0) { hostFrameIdx = frameIdx; break; }
            }
        }
        if (hostFrameIdx != null && identityId != null && identityId >= 0) {
            var siblings = this.instanceGroups.get(hostFrameIdx);
            for (var si = 0; si < siblings.length; si++) {
                var other = siblings[si];
                if (other === group) continue;
                if (other.identityId === identityId) {
                    // Collision — hand the colliding group `group`'s previous identity.
                    other.identityId = (oldIdentityId != null && oldIdentityId >= 0) ? oldIdentityId : -1;
                }
            }
        }

        group.identityId = identityId;
    }

    /**
     * Walk every frame and resolve any pre-existing per-frame identity
     * collisions among InstanceGroup objects. Groups beyond the first
     * holder of an identity in a given frame have their identityId
     * cleared (-1). Useful for repairing data loaded from an SLP / project
     * that was authored before the per-frame uniqueness invariant was
     * enforced.
     *
     * @returns {number} count of groups whose identityId was cleared
     */
    deduplicateFrameIdentities() {
        var cleared = 0;
        for (var [frameIdx, groups] of this.instanceGroups) {
            var seen = new Set();
            for (var i = 0; i < groups.length; i++) {
                var g = groups[i];
                if (g.identityId == null || g.identityId < 0) continue;
                if (seen.has(g.identityId)) {
                    g.identityId = -1;
                    cleared++;
                } else {
                    seen.add(g.identityId);
                }
            }
        }
        return cleared;
    }

    /**
     * Walk every frame and move any "orphan" linked instances — instances
     * in `fg.instances` that are not members of any InstanceGroup AND
     * are not already in `fg.unlinkedInstances` — into the unlinked pool.
     *
     * Without this, the viewer's linked-instance pass renders these
     * orphans (because it iterates `fg.instances` directly), but the
     * info-panel doesn't list them in either the GROUPED or UNGROUPED
     * tables (grouped iterates `instanceGroups`, unlinked iterates
     * `fg.unlinkedInstances`). End-user symptom: skeleton visible in the
     * viewer but missing from the Instances panel.
     *
     * Operations like Track All / Auto Assign / manual re-grouping can
     * leave orphans behind; running this on load (and on demand) restores
     * the invariant that every linked instance is either grouped or
     * explicitly unlinked.
     *
     * @returns {number} count of instances moved to the unlinked pool
     */
    scrubOrphanInstances() {
        var moved = 0;
        for (var [frameIdx, fg] of this.frameGroups) {
            var groups = this.instanceGroups.get(frameIdx) || [];
            // Build the set of all instances claimed by some group.
            var groupedInstances = new Set();
            for (var gi = 0; gi < groups.length; gi++) {
                for (var [, gInst] of groups[gi].instances) {
                    groupedInstances.add(gInst);
                }
            }
            // For each (camera, [instances]) in fg.instances, separate into
            // grouped (kept) and orphan (moved to unlinked pool).
            for (var [camName, instances] of fg.instances) {
                var existingUl = fg.getUnlinkedInstances(camName) || [];
                var existingUlInstances = new Set();
                for (var ui = 0; ui < existingUl.length; ui++) {
                    existingUlInstances.add(existingUl[ui].instance);
                }
                var kept = [];
                for (var ii = 0; ii < instances.length; ii++) {
                    var inst = instances[ii];
                    if (groupedInstances.has(inst)) {
                        kept.push(inst);
                    } else if (!existingUlInstances.has(inst)) {
                        // Orphan — move to unlinked pool.
                        fg.addUnlinkedInstance(camName, new UnlinkedInstance(inst, camName));
                        moved++;
                    }
                    // else: already in unlinked pool; drop from fg.instances
                    // to avoid double-listing.
                }
                fg.instances.set(camName, kept);
            }
        }
        return moved;
    }

    /**
     * The tracks that "Propagate IDs → Tracks" would make: one per identity
     * assigned anywhere in the project, in identities-array order so the indices
     * are stable. Reads `frameIdentityMap` and `instanceGroups`, both
     * whole-project and never evicted (a group counts where its identity
     * decides a member's track: no raw track, or no usable map entry). The SLP exporters use the same plan, so an export writes the same
     * tracks whether or not the command was run. Changes nothing.
     *
     * @returns {{names: string[], idToTrackIdx: Map<number, number>}} `names` is
     *   empty when no identity is assigned.
     */
    identityTrackPlan() {
        var usedSet = new Set();
        for (var idVal of this.frameIdentityMap.values()) {
            if (idVal != null && idVal >= 0) usedSet.add(idVal);
        }
        // A group's identity is also used wherever it is what decides a
        // member's track: the member has no raw track (per-camera predictions
        // made without a tracker, which Track All writes no map entry for,
        // luc3d #623), or the map has no usable entry for it (absent, or the
        // -1 collision marker). Same precedence as `remapInstance` and
        // `getGroupColor`: the map first, the group as the fallback, so a
        // group identity the map overrides on every member adds no track.
        for (var [frameIdxU, groupsU] of this.instanceGroups) {
            for (var gu = 0; gu < groupsU.length; gu++) {
                var gid = groupsU[gu].identityId;
                if (gid == null || gid < 0 || usedSet.has(gid)) continue;
                for (var [camU, instU] of groupsU[gu].instances) {
                    var trkU = instU ? instU.trackIdx : null;
                    if (trkU == null || trkU < 0 || this.getIdentityIdForTrack(camU, trkU, frameIdxU) == null) {
                        usedSet.add(gid);
                        break;
                    }
                }
            }
        }
        var names = [];
        var idToTrackIdx = new Map();
        var nameSeen = {};
        // Auto-generated identity names look like "id_<identityId>" (the
        // placeholder `getOrCreateIdentityForTrack` stamps when "Propagate
        // Tracks → IDs" ran with no custom naming) — using that literally as
        // a track name breaks the app's normal "track_N" naming convention
        // (e.g. a Tracks-→-IDs-→-Tracks round trip would otherwise rename
        // track_0/track_1 to id_0/id_1 instead of restoring track_0/track_1).
        // A genuinely user-given name (e.g. "Alice") is still preserved as-is.
        var AUTO_IDENTITY_NAME_RE = /^id_\d+$/;
        for (var ix = 0; ix < this.identities.length; ix++) {
            var ident = this.identities[ix];
            if (!usedSet.has(ident.id)) continue;
            var trimmedName = ident.name != null ? String(ident.name).trim() : '';
            var base = (trimmedName !== '' && !AUTO_IDENTITY_NAME_RE.test(trimmedName))
                ? trimmedName : ('track_' + names.length);
            var name = base, dup = 2;
            while (nameSeen[name]) { name = base + '_' + dup; dup++; }  // de-dup
            nameSeen[name] = true;
            idToTrackIdx.set(ident.id, names.length);
            names.push(name);
        }
        return { names: names, idToTrackIdx: idToTrackIdx };
    }

    /**
     * "Propagate IDs → Tracks": overwrite every instance's track with its
     * identity. Identity/grouping is the source of truth here — each instance
     * that belongs to an identity-bearing InstanceGroup gets a trackIdx whose
     * NAME is that identity's name. Instances with no identity — whether they
     * have no identity entry at all OR are explicitly marked "no identity" (the
     * negative per-frame sentinel) — become trackless (trackIdx = null). A null
     * identity propagates to a null track; we do NOT create a dedicated "No ID"
     * track for explicit-none instances.
     *
     * This rewrites the session-level `tracks` name list to one entry per used
     * identity and rewrites `frameIdentityMap`
     * under the new trackIdx keys, so each instance's track resolves back to its
     * identity (Color-by-Track and Color-by-Identity then show the same
     * partition). Identity lives purely per-frame — there is no global default
     * map to rebuild.
     *
     * SLP-export hazards this guards against: identity names are de-duplicated
     * (a numeric suffix is appended on collision) and never empty, so the
     * exported .slp gets exactly one uniquely-named Track per identity and no
     * instance points at the wrong track name.
     *
     * With no identity assigned anywhere (`identityTrackPlan()` names no
     * track) it changes nothing and returns `tracks: 0`: going on would leave
     * every pose trackless and the track list empty.
     *
     * @returns {{tracks:number, instances:number, lazyErrorRows:number,
     *   ambiguousRawKeys:number}} new track count; number of instances whose
     *   trackIdx changed; store rows that failed to remap; and (frame, camera,
     *   raw trackIdx) keys two identities share that left a lazy store row
     *   trackless (always 0 on an eager session, which has no store).
     */
    propagateIdentitiesToTracks() {
        // `frameIdentityMap` ("frameIdx:cam:trackIdx" → identityId) is the
        // single, always-resident, WHOLE-PROJECT source of per-instance
        // identity (see its doc comment above the constructor field) — Track
        // All/triangulation write it per-frame as they process every frame,
        // and nothing ever evicts it, unlike `frameGroups` which under lazy
        // loading only holds a small resident window of visited frames (see
        // `numFrames`'s doc). Driving steps 1-2 from `frameIdentityMap`
        // instead of walking `frameGroups` means this is correct and complete
        // for the whole project regardless of what's currently materialized —
        // walking `frameGroups` used to both under-cover unvisited frames AND
        // (via the old step 3's wholesale replace) silently DESTROY identity
        // data for every frame outside the resident window.
        var self = this;

        // 1. Which identities are assigned, and the track each one becomes.
        var plan = this.identityTrackPlan();
        var newTracks = plan.names;
        var idToTrackIdx = plan.idToTrackIdx;   // identityId → new trackIdx
        if (!newTracks.length) return { tracks: 0, instances: 0, lazyErrorRows: 0, ambiguousRawKeys: 0 };

        // 2. Remap the EXISTING, complete frameIdentityMap onto the new track
        //    indices. No frameGroups walk needed for this — every
        //    (frame,cam,oldTrack)→identityId fact the project has is already
        //    in the map. Entries whose identity is unused/explicit-none are
        //    intentionally dropped (that instance is trackless post-
        //    propagate, so no "frame:cam:track" entry is needed for it).
        var newFrameMap = new FrameIdentityMap();   // packed (frame,cam,newTrackIdx) → identityId
        // packed (frame,cam,oldTrackIdx) → newTrackIdx, for step 4's lazy
        // columnar remap below. Collected free while we're already iterating
        // every entry here, so step 4's per-instance-row callback can do ONE
        // direct Map.get instead of re-deriving the same fact via
        // getIdentityIdForTrack + idToTrackIdx (two hash lookups per row,
        // across potentially millions of rows). Both maps use the packed key
        // codec, so neither holds a per-entry string.
        var oldKeyToNewTrackIdx = new FrameIdentityMap();   // packed keys: no heap Number each
        for (var rec of this.frameIdentityEntries()) {
            var oldIdVal = rec.identityId;
            if (oldIdVal == null || oldIdVal < 0 || !idToTrackIdx.has(oldIdVal)) continue;
            var newTrackIdx = idToTrackIdx.get(oldIdVal);
            newFrameMap.set(this._fimKey(rec.frameIdx, rec.camName, newTrackIdx), oldIdVal);
            oldKeyToNewTrackIdx.set(rec.key, newTrackIdx);
        }

        // 2b. Repair/supplement `newFrameMap` from `instanceGroups` directly
        //    (first-frame color regression: raw-trackIdx collision).
        //    `commitTrackedFrame`'s `writtenThisFrame` guard deliberately marks
        //    a (frame,cam,rawTrackIdx) key -1/ambiguous in frameIdentityMap
        //    when the raw per-camera tracker briefly assigns the SAME trackIdx
        //    to two different animals (most common on frame 0, before the
        //    tracker has history to differentiate them) — correct for
        //    protecting the 2D overlay's per-camera-per-frame color lookup
        //    from confidently showing the wrong one's color. But the pass
        //    above (correctly) SKIPS that ambiguous entry, so NEITHER
        //    identity's new key got written at all — every consumer that
        //    reads frameIdentityMap only (Timeline's ID view via
        //    `_buildIdentitySegments`) then showed that frame as having no
        //    identity for either animal, on both cameras' rows. Each
        //    instance's own group already has an unambiguous identity
        //    (`group.identityId`, set once per group at creation, never
        //    shared across two colliding groups) — write it in directly,
        //    independent of the raw-key collision.
        //
        //    The same repair is owed to `oldKeyToNewTrackIdx` (luc3d #203). That
        //    map is what step 4 remaps the COLUMNAR STORE through, and a key
        //    missing from it means "no track" there — so an instance on a marked
        //    frame kept the correct track in memory (step 3's `instanceToIdentity`
        //    fallback) but went TRACKLESS in the store, permanently: it exports
        //    trackless, the Tracks Timeline has a hole at the start, and
        //    store-derived `trackOccupancy` disagrees with resident `frameGroups`
        //    for exactly the first frames — which is what "extra tracks that
        //    overlap the originals, in the first few frames" looks like. Measured
        //    on the lazy fixture with one animal marked on frame 0 of one camera:
        //    that camera's store track column came back `[0,-1,0,1,0,1]`.
        //
        //    Only an UNCONTESTED key is repaired. `remapTracksFromIdentity`'s
        //    callback is keyed by (camera, frame, oldTrackIdx) and cannot see
        //    which ROW it is remapping, so when two different identities really do
        //    share one raw trackIdx on a frame there is no answer it could give
        //    that is right for both — mapping would put two instances on ONE track
        //    in that frame, which is invalid (SLEAP allows at most one instance per
        //    track per frame). Those stay trackless, as before, and are counted and
        //    reported rather than dropped silently.
        //    Resolution is PER ROW, not per track. A group member carries
        //    `_rawInstIndex` — its index within its camera-frame in the columnar
        //    store, the same quantity `remapTracksFromIdentity` now hands its
        //    callback as `offsetInFrame` — so each store row can be mapped to its
        //    own group's identity even when two animals share one raw trackIdx on
        //    that frame. That is what makes the genuine collision recoverable
        //    rather than merely detected.
        var rowClaim = new FrameIdentityMap();   // (frame, cam, offsetInFrame) -> newTrackIdx
        var rawClaim = new Map();       // (frame, cam, rawTrack) -> identityId, or -1 when contested
        for (var [frameIdxG, groupsG] of this.instanceGroups) {
            for (var giG = 0; giG < groupsG.length; giG++) {
                var groupG = groupsG[giG];
                if (groupG.identityId == null || groupG.identityId < 0 || !idToTrackIdx.has(groupG.identityId)) continue;
                for (var [camNameG, instG] of groupG.instances) {
                    // Effective identity for THIS member, map-first — same
                    // precedence as step 3's remapInstance and getGroupColor.
                    // A single-view ID switch rewrites only frameIdentityMap
                    // (luc3d #201), so where the map has a usable entry for
                    // the member's raw track it outranks the group's shared
                    // `identityId`; the group fills only the gaps the map had
                    // to skip (absent / -1 collision sentinel). Claiming the
                    // group identity unconditionally here re-imposed the
                    // pre-switch identity on the still-grouped animal's store
                    // row, duplicating one ID onto both animals on that frame.
                    var effIdG = groupG.identityId;
                    var rawTrk = instG ? instG.trackIdx : null;
                    if (rawTrk != null && rawTrk >= 0) {
                        var mapIdG = this.getIdentityIdForTrack(camNameG, rawTrk, frameIdxG);
                        if (mapIdG != null && idToTrackIdx.has(mapIdG)) effIdG = mapIdG;
                    }
                    var newTrackIdxG = idToTrackIdx.get(effIdG);
                    newFrameMap.set(this._fimKey(frameIdxG, camNameG, newTrackIdxG), effIdG);
                    if (!instG) continue;
                    // Per-row: exact, and immune to a raw-trackIdx collision.
                    // `_fimKey` packs (frame, camIdx, smallInt) — the third slot
                    // holds a row offset here rather than a track index, which is
                    // why this is a SEPARATE map from the track-keyed ones.
                    if (instG._rawInstIndex != null && instG._rawInstIndex >= 0) {
                        rowClaim.set(this._fimKey(frameIdxG, camNameG, instG._rawInstIndex), newTrackIdxG);
                    }
                    // Per-track fallback for a member with no `_rawInstIndex`
                    // (a non-lazy session, where the store path does not run
                    // anyway). `instG.trackIdx` is still the RAW/store value here —
                    // step 3, which overwrites it, runs after this block.
                    if (rawTrk == null || rawTrk < 0) continue;
                    var rawKeyG = this._fimKey(frameIdxG, camNameG, rawTrk);
                    var priorClaim = rawClaim.get(rawKeyG);
                    if (priorClaim === undefined) rawClaim.set(rawKeyG, effIdG);
                    else if (priorClaim !== effIdG) rawClaim.set(rawKeyG, -1);
                }
            }
        }
        for (var [rawKeyC, claimedId] of rawClaim) {
            if (claimedId < 0) continue;   // contested: left to the per-row claim (step 4)
            // Never override what step 2 already derived from frameIdentityMap —
            // only fill the gaps it had to skip.
            if (oldKeyToNewTrackIdx.has(rawKeyC)) continue;
            oldKeyToNewTrackIdx.set(rawKeyC, idToTrackIdx.get(claimedId));
        }

        // 3. Mutate whatever IS resident right now, for instant GUI feedback
        //    on the visible window — reads the OLD frameIdentityMap (not yet
        //    replaced), so this must run before step 5 commits the new one.
        var changed = 0;
        // Per-instance identity fallback for the same raw-trackIdx-collision
        // case as 2b above: an instance that belongs to a group has an
        // unambiguous identity via `group.identityId`, independent of whatever
        // `getIdentityIdForTrack` returns for its (possibly collided) raw
        // per-camera key. Built once, before any instance is mutated below.
        var instanceToIdentity = new Map();  // Instance -> identityId
        for (var [, groupsForFallback] of this.instanceGroups) {
            for (var gfi = 0; gfi < groupsForFallback.length; gfi++) {
                var gFallback = groupsForFallback[gfi];
                if (gFallback.identityId == null || gFallback.identityId < 0) continue;
                for (var [, instFallback] of gFallback.instances) {
                    instanceToIdentity.set(instFallback, gFallback.identityId);
                }
            }
        }
        // Once per instance: a shared object reached by BOTH the frameGroups
        // walk (step 3) and the instanceGroups walk (3b) must not be remapped
        // twice — the second pass would look its ALREADY-REWRITTEN trackIdx up
        // in the old map and undo the first. (The old group-first lookup was
        // accidentally idempotent because it keyed by object; the map-first
        // lookup below keys by the mutable trackIdx, so idempotency has to be
        // explicit.)
        var remapped = new Set();
        function remapInstance(inst, camName, frameIdx) {
            if (remapped.has(inst)) return;
            remapped.add(inst);
            var ni = null;
            if (inst.trackIdx != null) {
                // Per-frame map FIRST — it is the source of truth every display
                // consumer resolves first (see getGroupColor), and the ONLY
                // structure a single-view ID switch rewrites
                // (`swapIdentitiesForwardInCamera` deliberately leaves the
                // cross-view `group.identityId` alone, luc3d #201). The group
                // fallback covers only entries the map cannot answer (absent,
                // or the -1 collision sentinel — the #183 repair case).
                // Consulting the group FIRST resurrected its stale identity on
                // the frame of a single-view switch, duplicating one ID onto
                // both animals there.
                var id = self.getIdentityIdForTrack(camName, inst.trackIdx, frameIdx);
                if (id == null && instanceToIdentity.has(inst)) {
                    id = instanceToIdentity.get(inst);
                }
                if (id != null && id >= 0 && idToTrackIdx.has(id)) ni = idToTrackIdx.get(id);
                // No identity (including explicit "no identity") → trackless
                // (null). No dedicated "No ID" track is created.
            } else if (instanceToIdentity.has(inst)) {
                // A pose with no raw track (per-camera predictions made without
                // a tracker, luc3d #623) has no frameIdentityMap key at all:
                // its group is the only place its identity is.
                var gid = instanceToIdentity.get(inst);
                if (idToTrackIdx.has(gid)) ni = idToTrackIdx.get(gid);
            }
            if (inst.trackIdx !== ni) { inst.trackIdx = ni; changed++; }
        }
        function forEachInstance(cb) {
            for (var [frameIdx, fg] of self.frameGroups) {
                for (var [camName, insts] of fg.instances) {
                    for (var ii = 0; ii < insts.length; ii++) cb(insts[ii], camName, frameIdx);
                }
                for (var [camName2, ul] of fg.unlinkedInstances) {
                    for (var uu = 0; uu < ul.length; uu++) cb(ul[uu].instance, camName2, frameIdx);
                }
            }
        }
        forEachInstance(remapInstance);

        // 3b. `session.instanceGroups` is populated PROJECT-WIDE at lazy-reopen
        //    (unlike `frameGroups`, a small resident window) with its own
        //    lightweight per-camera Instance members (see
        //    reconstructInstanceGroupsFromSessionLazy /
        //    finalizeLazyFrameGroup in import-export/slp-import.js and
        //    pose/triangulation.js) — a member becomes the SAME object as its
        //    frameGroups counterpart only once that frame is scrubbed to, and
        //    even then `finalizeLazyFrameGroup` never refreshes `trackIdx` on
        //    hydration. Step 3 above only reaches whatever's resident, so
        //    every other frame's instanceGroups members kept their OLD
        //    trackIdx after propagate — which, once `session.tracks` is
        //    replaced (step 5) with a new, usually much SHORTER list, left
        //    those members pointing at out-of-range track indices. That
        //    single staleness was the root cause of three symptoms at once:
        //    the 3D viewport (colors by `group.instances.get(cam).trackIdx`,
        //    ui/overlays.js `getGroupColor`) staying on old colors, the
        //    Instance Info panel's track `<select>` going blank (no matching
        //    option for an out-of-range value), and the Timeline showing
        //    "old tracks plus new ones overlaid" (`_buildTrackSegments`
        //    scans `instanceGroups` directly, independently of the
        //    `trackOccupancy`-derived segments that already reflect the new
        //    assignment). Re-running the SAME remap here (idempotent for any
        //    member already fixed via the shared-reference case above) fixes
        //    all three without touching `group.identityId` — identity stays
        //    the source of truth, unaffected by this direction of propagate.
        for (var [frameIdx3, groups3] of this.instanceGroups) {
            for (var gi3 = 0; gi3 < groups3.length; gi3++) {
                for (var [camName3, inst3] of groups3[gi3].instances) {
                    remapInstance(inst3, camName3, frameIdx3);
                }
            }
        }

        // 4. Lazy sessions: also rewrite the persistent columnar store (the
        //    project-wide `instancesData.track` column + `labels.tracks`) so
        //    the new track assignment survives eviction/reload and native SLP
        //    export — which reads straight from that store, not from mutated
        //    in-memory Instance objects (see slp-streaming-write.js) — picks
        //    it up too, without materializing a single extra frame.
        var lazyChanged = 0;
        var lazyErrorRows = 0;
        // Contested raw keys (two identities, one raw trackIdx) whose store row
        // no per-row claim resolved, so it stays trackless.
        var contestedLeft = new Set();
        if (this.lazyLoader && typeof this.lazyLoader.remapTracksFromIdentity === 'function') {
            // Diagnostic for the "export only has tracks on the first frame(s)"
            // report: if oldKeyToNewTrackIdx is suspiciously small relative to
            // frameIdentityMap (which the live session already shows is dense
            // across the whole project), the mismatch is in HOW this map got
            // built (step 2 above), not in the columnar remap itself. If the
            // sizes look right but rows still come up empty, check
            // lazyErrorRows below instead — that means the remap itself failed
            // partway through.
            console.log('[propagateIdentitiesToTracks] frameIdentityMap.size=' + this.frameIdentityMap.size +
                ', oldKeyToNewTrackIdx.size=' + oldKeyToNewTrackIdx.size + ', newTracks=' + newTracks.length);
            var lazyResult = this.lazyLoader.remapTracksFromIdentity(newTracks, function (camName, frameIdx, oldTrackIdx, offsetInFrame) {
                // Per-row first (luc3d #203): this row's own group knows its
                // identity unambiguously, so it is right even where the raw
                // trackIdx is shared by two animals, and it does not depend on
                // the row having a track to begin with.
                if (offsetInFrame != null) {
                    var byRow = rowClaim.get(self._fimKey(frameIdx, camName, offsetInFrame));
                    if (byRow != null) return byRow;
                }
                if (oldTrackIdx == null || oldTrackIdx < 0) return -1;
                var rawKey = self._fimKey(frameIdx, camName, oldTrackIdx);
                var newTrackIdx = oldKeyToNewTrackIdx.get(rawKey);
                if (newTrackIdx == null && rawClaim.get(rawKey) === -1) contestedLeft.add(rawKey);
                return newTrackIdx != null ? newTrackIdx : -1;
            });
            if (typeof lazyResult === 'number') {
                lazyChanged = lazyResult;   // back-compat: a mock/older lazyLoader may still return a bare count
            } else if (lazyResult) {
                lazyChanged = lazyResult.changed || 0;
                lazyErrorRows = lazyResult.errorRows || 0;
            }
        }

        // 5. Commit. Identity now lives purely per-frame under the new
        //    trackIdx keys — each instance's track IS its identity, so the
        //    per-frame map is what lookups read. (No global default map
        //    exists.) Already-grouped frames keep their group.identityId,
        //    which agrees with the new per-frame entries, so tracks and
        //    groups stay consistent. Safe to replace wholesale now that
        //    `newFrameMap` was itself derived from the complete prior map
        //    (step 2), not a residency-limited subset.
        this.tracks = newTracks;
        this.frameIdentityMap = newFrameMap;
        // `ambiguousRawKeys` counts (frame, camera, rawTrackIdx) keys that two
        // different identities genuinely share AND that left a store row
        // trackless: no per-row claim resolved it (luc3d #203). Counted only
        // where it happened, so an eager session, or a lazy one whose rows
        // all resolved, reports 0 rather than a warning about rows that kept
        // their track. Reported so the condition is visible instead of
        // presenting as an unexplained gap in the first frames.
        var ambiguousRawKeys = contestedLeft.size;
        if (ambiguousRawKeys > 0) {
            console.warn('[propagateIdentitiesToTracks] ' + ambiguousRawKeys + ' (frame,camera,trackIdx) key(s) ' +
                'are claimed by two different identities — the raw per-camera tracker gave two animals the same ' +
                'trackIdx on those frames. Their columnar store rows stay TRACKLESS because a track-keyed remap ' +
                'cannot tell the two rows apart; the in-memory instances keep the correct track.');
        }
        return {
            tracks: newTracks.length, instances: changed + lazyChanged,
            lazyErrorRows: lazyErrorRows, ambiguousRawKeys: ambiguousRawKeys,
        };
    }

    /**
     * "Propagate Tracks → IDs": make each track label an identity. For every
     * visible instance, stamp its per-frame identity to the canonical
     * "id_<trackIdx>" identity (created on demand). Grouped frames also get
     * their group.identityId aligned, so grouped and per-frame identity agree.
     * On a lazy session, also sweeps the whole project's columnar store (not
     * just the resident `frameGroups` window) so an unvisited frame's track
     * gets stamped too — see `SioLazyLoader.forEachInstanceRow`.
     *
     * NOTE (cross-camera trackIdx): maps `trackIdx` → a single identity across ALL
     * cameras, so it ASSUMES track ids correspond across cameras. Per-camera
     * prediction `.slp` files (lazy sessions) are tracked independently, so their
     * ids do NOT correspond — this would give the same identity to different animals.
     * Correct only for cross-view-tracked (trusted) tracks. See
     * `scratch/cross-camera-trackidx.md`.
     * @returns {{identities:number, instances:number}}
     */
    propagateTracksToIdentities() {
        var self = this, changed = 0;
        // `getOrCreateIdentityForTrack` resolves by a LINEAR SCAN over
        // `this.identities` (despite its doc comment's O(1) claim) — fine
        // when called once per (frame,track) as originally written, but the
        // lazy sweep below calls it once per INSTANCE ROW (up to millions on
        // a large project). With many distinct tracks that's an O(instances
        // x identities) blowup — observed as the whole tab freezing on
        // Propagate Tracks -> IDs for a heavily-tracked lazy project. Memoize
        // per distinct trackIdx so the scan runs once per track, not once
        // per row/frame it appears in.
        var identityForTrack = new Map();   // trackIdx -> Identity
        function resolveIdentity(trackIdx) {
            var cached = identityForTrack.get(trackIdx);
            if (cached) return cached;
            var ident = self.getOrCreateIdentityForTrack(trackIdx);
            identityForTrack.set(trackIdx, ident);
            return ident;
        }
        for (var [frameIdx, fg] of this.frameGroups) {
            var stamp = function (inst, cam) {
                if (inst.trackIdx == null) return;
                var ident = resolveIdentity(inst.trackIdx);
                self.setFrameIdentity(frameIdx, cam, inst.trackIdx, ident.id);
                changed++;
            };
            for (var [c1, insts] of fg.instances) for (var a = 0; a < insts.length; a++) stamp(insts[a], c1);
            for (var [c2, ul] of fg.unlinkedInstances) for (var b = 0; b < ul.length; b++) stamp(ul[b].instance, c2);
        }
        // Lazy sessions: the resident-`frameGroups` walk above only covers the
        // visited window — sweep the WHOLE project's persistent columnar
        // store too (no frame/instance materialization) so an unvisited
        // frame's track also gets stamped. Frames covered by the walk above
        // are harmlessly re-stamped with the same identity (setFrameIdentity
        // is idempotent for an unchanged value); `changed` only counts the
        // frameGroups pass to keep its meaning ("instances updated in the
        // live session") unchanged.
        if (this.lazyLoader && typeof this.lazyLoader.forEachInstanceRow === 'function') {
            this.lazyLoader.forEachInstanceRow(function (camName, lazyFrameIdx, trackIdx) {
                if (trackIdx == null || trackIdx < 0) return;
                var ident = resolveIdentity(trackIdx);
                self.setFrameIdentity(lazyFrameIdx, camName, trackIdx, ident.id);
            });
        }
        // Align grouped frames' group.identityId with their instances' track.
        // Passes the already-known frameIdx through to assignIdentityToGroup
        // (3rd arg) — without it, that method re-derives the host frame by
        // scanning ALL of `this.instanceGroups` (project-wide on a lazy
        // session, not just the resident window) per call; doing that once
        // per group while already iterating every frame here is an O(frames^2)
        // blowup (observed freezing the tab on a 180k-frame project).
        for (var [frameIdx2, groups] of this.instanceGroups) {
            for (var gi = 0; gi < groups.length; gi++) {
                var anyTrack = null;
                for (var [, gInst] of groups[gi].instances) {
                    if (gInst.trackIdx != null) { anyTrack = gInst.trackIdx; break; }
                }
                if (anyTrack != null) {
                    this.assignIdentityToGroup(groups[gi], resolveIdentity(anyTrack).id, frameIdx2);
                }
            }
        }
        if (identityForTrack.size) this.noteHandIdentityChange();
        return { identities: this.identities.length, instances: changed };
    }

    /**
     * Assign a tracklet (trackIdx) to an Identity by stamping a per-frame
     * entry on every frame where that (camera, trackIdx) instance appears.
     * Multiple trackIdx values may legitimately share an identity across
     * non-overlapping frame ranges ("tracklet stitching"). Per-frame
     * uniqueness (at most one trackIdx per camera per FRAME → one identity)
     * is enforced separately by propagateIdentity; this setter does not.
     * @param {number} trackIdx
     * @param {number} identityId
     * @param {string} [cameraName] - If omitted, assigns for ALL cameras
     */
    assignTrackToIdentity(trackIdx, identityId, cameraName) {
        var self = this;
        function applies(cam) { return cameraName ? cam === cameraName : true; }
        for (var [frameIdx, fg] of this.frameGroups) {
            var seenCams = new Set();
            var scan = function (inst, cam) {
                if (inst.trackIdx !== trackIdx || !applies(cam) || seenCams.has(cam)) return;
                seenCams.add(cam);
                self.setFrameIdentity(frameIdx, cam, trackIdx, identityId);
            };
            for (var [cam1, insts] of fg.instances) for (var a = 0; a < insts.length; a++) scan(insts[a], cam1);
            for (var [cam2, ul] of fg.unlinkedInstances) for (var b = 0; b < ul.length; b++) scan(ul[b].instance, cam2);
        }
    }

    /**
     * Clear any per-frame identity for a track ("set to none"). Removes every
     * "frameIdx:cameraName:trackIdx" entry, so the track resolves to no
     * identity on all frames. The per-frame replacement for deleting a global
     * "cameraName:trackIdx" mapping.
     * @param {number} trackIdx
     * @param {string} cameraName
     */
    clearTrackIdentity(trackIdx, cameraName) {
        // Packed keys have no parsable suffix, so match on decoded parts.
        var doomed = [];
        for (var rec of this.frameIdentityEntries()) {
            if (rec.camName === cameraName && rec.trackIdx === trackIdx) doomed.push(rec.key);
        }
        for (var d = 0; d < doomed.length; d++) this.frameIdentityMap.delete(doomed[d]);
        if (doomed.length) this.noteHandIdentityChange();
    }

    /**
     * Migrate a legacy global "cameraName:trackIdx → identityId" map (the
     * removed `trackIdentityMap`) into per-frame entries, so projects saved
     * before the per-frame-only model keep their identities. For each global
     * entry, stamps `frameIdx:cameraName:trackIdx → identityId` on every frame
     * where that instance actually exists, WITHOUT overwriting an existing
     * (more specific) per-frame entry. Call after frame groups are loaded.
     * @param {Array<[string, number]>} entries - [["cam:trackIdx", id], ...]
     * @returns {number} per-frame entries written
     */
    migrateGlobalIdentitiesToPerFrame(entries) {
        if (!entries || !entries.length) return 0;
        var byKey = {};
        for (var i = 0; i < entries.length; i++) byKey[entries[i][0]] = entries[i][1];
        var self = this, n = 0;
        function apply(inst, cam, frameIdx) {
            if (inst.trackIdx == null) return;
            var gid = byKey[cam + ':' + inst.trackIdx];
            if (gid == null) return;
            if (self.hasFrameIdentity(frameIdx, cam, inst.trackIdx)) return;   // keep specific entry
            self.setFrameIdentity(frameIdx, cam, inst.trackIdx, gid);
            n++;
        }
        for (var [frameIdx, fg] of this.frameGroups) {
            for (var [cam1, insts] of fg.instances) for (var a = 0; a < insts.length; a++) apply(insts[a], cam1, frameIdx);
            for (var [cam2, ul] of fg.unlinkedInstances) for (var b = 0; b < ul.length; b++) apply(ul[b].instance, cam2, frameIdx);
        }
        return n;
    }

    /**
     * Get the Identity for a tracklet (trackIdx) in a specific camera.
     * Checks per-frame override first (if frameIdx provided), then global.
     * @param {number} trackIdx
     * @param {string} [cameraName] - If omitted, checks first matching camera
     * @param {number} [frameIdx] - If provided, checks per-frame overrides first
     * @returns {Identity|null}
     */
    getIdentityForTrack(trackIdx, cameraName, frameIdx) {
        // Per-frame identity is the only source. A negative value is an
        // explicit "no identity" marker → null (not a stale fallback).
        if (frameIdx != null && cameraName) {
            var frameIdVal = this.getFrameIdentityValue(frameIdx, cameraName, trackIdx);
            if (frameIdVal != null) return frameIdVal < 0 ? null : this.getIdentity(frameIdVal);
            return null;
        }
        // Per-frame without cameraName: check any camera at this frame.
        if (frameIdx != null && !cameraName) {
            for (var rec of this.frameIdentityEntries()) {
                if (rec.frameIdx !== frameIdx || rec.trackIdx !== trackIdx) continue;
                if (rec.identityId < 0) continue;   // skip explicit "no identity"
                return this.getIdentity(rec.identityId);
            }
        }
        return null;
    }

    /**
     * Get identity ID for a track at a specific frame (checks per-frame first, then global).
     * @param {string} cameraName
     * @param {number} trackIdx
     * @param {number} [frameIdx]
     * @returns {number|null} identityId or null
     */
    getIdentityIdForTrack(cameraName, trackIdx, frameIdx) {
        if (frameIdx == null) return null;
        var frameIdVal = this.getFrameIdentityValue(frameIdx, cameraName, trackIdx);
        // Negative = explicit "no identity"; absent = no identity. Either way
        // null — there is no global default to fall back to.
        if (frameIdVal != null) return frameIdVal < 0 ? null : frameIdVal;
        return null;
    }

    /**
     * Identity of an UNLINKED instance (luc3d #201): the per-frame map entry
     * for a TRACKED instance (exactly `getIdentityIdForTrack`), the
     * instance-level retained identity for a TRACKLESS one — the map cannot
     * represent a null track (one shared per-camera slot), so `unlinkGroup`
     * stamps the disbanding group's identity onto the instance instead. The
     * single resolver for everything that reads an ungrouped row's identity
     * (info panel, 2D color, regroup derivation).
     * @param {string} cameraName
     * @param {Instance} instance
     * @param {number} frameIdx
     * @returns {number|null} identityId or null
     */
    getIdentityIdForUnlinkedInstance(cameraName, instance, frameIdx) {
        if (!instance) return null;
        if (instance.trackIdx != null) {
            return this.getIdentityIdForTrack(cameraName, instance.trackIdx, frameIdx);
        }
        return (instance.identityId != null && instance.identityId >= 0)
            ? instance.identityId : null;
    }

    /**
     * True iff the tracker explicitly marked this (frame, camera, track) as
     * having NO identity — the negative sentinel written by
     * matchFrameInstances' Issue #6 guard for visible-but-ungrouped instances.
     * This is distinct from "no identity assigned" (no map entry at all): only
     * the explicit negative marker counts. Used to render null-ID instances in
     * space gray and to keep them out of identity-based groups on triangulation.
     * @param {string} cameraName
     * @param {number} trackIdx
     * @param {number} frameIdx
     * @returns {boolean}
     */
    isExplicitNoIdentity(cameraName, trackIdx, frameIdx) {
        if (frameIdx == null || cameraName == null || trackIdx == null) return false;
        var v = this.getFrameIdentityValue(frameIdx, cameraName, trackIdx);
        return v != null && v < 0;
    }

    /**
     * True iff `trackIdx` is the dedicated "No ID" track created by
     * `propagateIdentitiesToTracks` for explicitly-un-identified instances.
     * Such a track is the null track: colored in `NULL_ID_COLOR` (the ID
     * panel's gray) rather than a palette color, both in the Track panel and
     * on the skeleton when coloring by track.
     * @param {number} trackIdx
     * @returns {boolean}
     */
    isNoIdTrack(trackIdx) {
        return trackIdx != null && this.tracks[trackIdx] === NO_ID_TRACK_NAME;
    }

    /**
     * Set identity for a track at a specific frame (per-frame override).
     * @param {number} frameIdx
     * @param {string} cameraName
     * @param {number} trackIdx
     * @param {number} identityId
     */
    setFrameIdentity(frameIdx, cameraName, trackIdx, identityId) {
        this.frameIdentityMap.set(this._fimKey(frameIdx, cameraName, trackIdx), identityId);
    }

    /* ---------------- frameIdentityMap key plumbing (luc3d #185 #3) ----------
     * Every read/write of `frameIdentityMap` goes through these so the packed
     * key layout lives in exactly one place. See the codec notes at the top of
     * this file for the bit budget and the on-disk compatibility contract.
     */

    /**
     * camera name -> its number in this session's keys. A name gets the next free one
     * the first time it comes up and keeps it, in `cameras` or not, so nothing done to
     * that list can hand a camera's identities to another (Load Calibration with the
     * cameras in another order did). -1 past the 64 names a key has room for: those
     * entries keep a string key.
     */
    _fimCamIdx(cameraName) {
        var number = this._fimCamNumbers.get(cameraName);
        if (number !== undefined) return number;
        if (typeof cameraName !== 'string' || this._fimCamNames.length > FIM_MAX_CAM) return -1;
        number = this._fimCamNames.push(cameraName) - 1;
        this._fimCamNumbers.set(cameraName, number);
        return number;
    }

    /**
     * Take a camera out of `cameras`, and its identities with it, so that a camera added
     * under its name later starts with none.
     * @param {string} cameraName
     */
    removeCamera(cameraName) {
        this.cameras = this.cameras.filter(function (c) { return c.name !== cameraName; });
        if (!this.frameIdentityMap) return;
        var self = this, kept = new FrameIdentityMap();
        this.frameIdentityMap.forEachKeyValue(function (key, identityId) {
            if (!self._fimPartsIn(key, cameraName)) kept.set(key, identityId);
        });
        this.frameIdentityMap = kept;
    }

    /** A key's parts (`_fimDecode`) when it is an entry of `cameraName`, else null. */
    _fimPartsIn(key, cameraName) {
        if (_fimIsPacked(key) && this._fimCamNames[_fimUnpack(key).camIdx] !== cameraName) return null;
        var parts = this._fimDecode(key);
        return parts && parts.camName === cameraName ? parts : null;
    }

    /**
     * The identities of `oldName` are `newName`'s from now on (`renameCameraInAllData`).
     * Where `newName` has an entry for the same frame and track, that one stays.
     */
    _renameFrameIdentityCamera(oldName, newName) {
        var number = this._fimCamNumbers.get(oldName);
        if (number !== undefined && !this._fimCamNumbers.has(newName)) {
            // The number takes the new name, and every packed entry with it.
            this._fimCamNames[number] = newName;
            this._fimCamNumbers.delete(oldName);
            this._fimCamNumbers.set(newName, number);
        }
        var self = this, map = this.frameIdentityMap, moved = false;
        if (!map) return;
        map.forEachKeyValue(function (key) { moved = moved || !!self._fimPartsIn(key, oldName); });
        if (!moved) return;
        var kept = new FrameIdentityMap();
        map.forEachKeyValue(function (key, identityId) {
            var parts = self._fimPartsIn(key, oldName);
            if (parts) key = self._fimKey(parts.frameIdx, newName, parts.trackIdx);
            if (!parts || !map.has(key)) kept.set(key, identityId);
        });
        this.frameIdentityMap = kept;
    }

    /**
     * Key for (frameIdx, cameraName, trackIdx): a packed Number when encodable,
     * else the legacy `"frameIdx:camName:trackIdx"` string so an out-of-range
     * project still round-trips instead of losing identities.
     * @returns {number|string}
     */
    _fimKey(frameIdx, cameraName, trackIdx) {
        var packed = _fimPack(frameIdx, this._fimCamIdx(cameraName),
            trackIdx == null ? -1 : trackIdx);
        return packed === null ? (frameIdx + ':' + cameraName + ':' + trackIdx) : packed;
    }

    /**
     * Decode either key form back to its parts.
     * @returns {{frameIdx:number, camName:string, trackIdx:number}|null}
     */
    _fimDecode(key) {
        if (!_fimIsPacked(key)) return _parseFrameIdentityKey(String(key));
        var u = _fimUnpack(key);
        var camName = this._fimCamNames[u.camIdx];
        return { frameIdx: u.frameIdx, camName: camName === undefined ? String(u.camIdx) : camName, trackIdx: u.trackIdx };
    }

    /**
     * The records of `frameIdentityEntries()`, same order and same skips, as
     * `cb(frameIdx, camName, trackIdx, identityId)`: no record object, no
     * `[k, v]` pair and no generator step per entry. For whole-map scans that
     * run in one task (the ID timeline's rebuild). `cb` must not modify the map.
     * `from` / `to` scan a stretch of positions (see `frameIdentityScan`).
     * @param {function(number, string, number, number): void} cb
     * @returns {number} where the next stretch starts
     */
    forEachFrameIdentity(cb, from, to) {
        var self = this, map = this.frameIdentityMap;
        if (!map) return 0;
        var visit = function (key, identityId) {
            if (_fimIsPacked(key)) {
                // _fimUnpack + _fimDecode, inlined
                var frameIdx = Math.floor(key / FIM_CAM_STRIDE);
                var rem = key - frameIdx * FIM_CAM_STRIDE;
                var camIdx = Math.floor(rem / FIM_TRACK_STRIDE);
                var camName = self._fimCamNames[camIdx];
                cb(frameIdx, camName === undefined ? String(camIdx) : camName, (rem - camIdx * FIM_TRACK_STRIDE) - 1, identityId);
                return;
            }
            var parts = self._fimDecode(key);
            if (parts) cb(parts.frameIdx, parts.camName, parts.trackIdx, identityId);
        };
        if (typeof map.forEachKeyValue === 'function') return map.forEachKeyValue(visit, from, to);
        for (var e of map) visit(e[0], e[1]);
        return Infinity;
    }

    /**
     * `forEachFrameIdentity`'s whole range of positions for a scan in stretches
     * (`from` / `to`), and a stamp that changes when the positions stop meaning
     * the same entries; null when the map cannot be scanned in stretches.
     * @returns {?{span: number, stamp: string}}
     */
    frameIdentityScan() {
        var map = this.frameIdentityMap;
        if (!map || typeof map.entrySpan !== 'function') return null;
        return { span: map.entrySpan(), stamp: map.layoutStamp() };
    }

    /**
     * Raw per-frame identity value (may be the negative "explicit no identity"
     * sentinel), or undefined when there is no entry.
     * @returns {number|undefined}
     */
    getFrameIdentityValue(frameIdx, cameraName, trackIdx) {
        return this.frameIdentityMap.get(this._fimKey(frameIdx, cameraName, trackIdx));
    }

    /** True iff an entry exists for (frameIdx, cameraName, trackIdx). */
    hasFrameIdentity(frameIdx, cameraName, trackIdx) {
        return this.frameIdentityMap.has(this._fimKey(frameIdx, cameraName, trackIdx));
    }

    /** Remove the entry for (frameIdx, cameraName, trackIdx). */
    deleteFrameIdentity(frameIdx, cameraName, trackIdx) {
        return this.frameIdentityMap.delete(this._fimKey(frameIdx, cameraName, trackIdx));
    }

    /**
     * Iterate the map as decoded records. For consumers that used to parse keys
     * themselves (the ID timeline, track-identity ops, the propagate remap).
     * @yields {{frameIdx:number, camName:string, trackIdx:number, identityId:number, key:(number|string)}}
     */
    *frameIdentityEntries() {
        for (var entry of this.frameIdentityMap) {
            var parts = this._fimDecode(entry[0]);
            if (!parts) continue;
            yield {
                frameIdx: parts.frameIdx, camName: parts.camName, trackIdx: parts.trackIdx,
                identityId: entry[1], key: entry[0],
            };
        }
    }

    /**
     * Replace `frameIdentityMap` from serialized `[key, identityId]` pairs,
     * normalizing to packed keys. Accepts BOTH the legacy
     * `"frameIdx:camName:trackIdx"` strings written by every prior build (and
     * present in already-saved projects) and packed numbers — so reopening an
     * existing file keeps working. Unparseable keys are preserved verbatim
     * rather than dropped, so nothing is silently lost.
     * @param {Array<[string|number, number]>} entries
     * @returns {number} entries ingested
     */
    ingestFrameIdentityEntries(entries) {
        this.frameIdentityMap = new FrameIdentityMap();
        if (!entries) return 0;
        var n = 0;
        for (var i = 0; i < entries.length; i++) {
            var k = entries[i][0], v = entries[i][1];
            if (_fimIsPacked(k)) { this.frameIdentityMap.set(k, v); n++; continue; }
            var parts = _parseFrameIdentityKey(String(k));
            if (!parts) { this.frameIdentityMap.set(k, v); n++; continue; }
            this.frameIdentityMap.set(
                this._fimKey(parts.frameIdx, parts.camName, parts.trackIdx), v);
            n++;
        }
        return n;
    }

    /**
     * Serialize `frameIdentityMap` in the ORIGINAL on-disk shape —
     * `[["frameIdx:camName:trackIdx", identityId], ...]` — so files written now
     * stay readable by older builds and by anything else parsing these strings.
     * @returns {Array<[string, number]>}
     */
    exportFrameIdentityEntries() {
        var out = [];
        for (var rec of this.frameIdentityEntries()) {
            out.push([rec.frameIdx + ':' + rec.camName + ':' + rec.trackIdx, rec.identityId]);
        }
        return out;
    }

    /**
     * The identity the instance groups imply for (frameIdx, cameraName,
     * trackIdx): the `identityId` of every group at that frame whose member on
     * that camera carries that track. This is exactly the entry
     * `stampFrameIdentitiesFromGroups` (import-export/frame-identity-metadata.js)
     * writes on load, so the two must keep the same rule: groups with an
     * identity >= 0, members with a track >= 0.
     * @returns {number|undefined|null} the identity; undefined when no group
     *   implies one; null when two groups imply DIFFERENT ones (the loader's
     *   pick would then depend on iteration order)
     */
    _derivedFrameIdentity(frameIdx, cameraName, trackIdx) {
        if (trackIdx == null || trackIdx < 0) return undefined;
        var groups = this.instanceGroups.get(frameIdx);
        if (!groups) return undefined;
        var found;
        for (var gi = 0; gi < groups.length; gi++) {
            var g = groups[gi];
            if (g.identityId == null || g.identityId < 0) continue;
            var inst = g.instances.get(cameraName);
            if (!inst || inst.trackIdx !== trackIdx) continue;
            if (found === undefined) found = g.identityId;
            else if (found !== g.identityId) return null;
        }
        return found;
    }

    /**
     * `frameIdentityMap` minus what the instance groups already say, for the
     * `.slp` writers (import-export/frame-identity-metadata.js). After Track All
     * the map holds one entry per grouped 2D detection, each equal to its
     * group's identity — 3,458,373 entries, 101 MB of JSON, on an 8-camera
     * project — and the loader can rebuild all of those from the groups.
     *
     *   entries — map entries the groups do not reproduce: no group implies the
     *             key, groups imply a different value, or groups disagree. Same
     *             `[["frameIdx:camName:trackIdx", identityId], ...]` shape as
     *             `exportFrameIdentityEntries`.
     *   dropped — keys the groups imply that the map does NOT hold (an entry
     *             removed after grouping), so the loader deletes them again.
     *
     * Rebuild = derive from the groups, delete `dropped`, set `entries`. That
     * gives back exactly this map's entries whatever order the loader walks the
     * groups in, because every key whose derived value is ambiguous is in one
     * of the two lists.
     * @returns {{entries: Array<[string, number]>, dropped: string[]}}
     */
    frameIdentityExceptions() {
        var entries = [];
        for (var rec of this.frameIdentityEntries()) {
            if (this._derivedFrameIdentity(rec.frameIdx, rec.camName, rec.trackIdx) === rec.identityId) continue;
            entries.push([rec.frameIdx + ':' + rec.camName + ':' + rec.trackIdx, rec.identityId]);
        }
        var dropped = [];
        var seen = null;
        for (var [frameIdx, groups] of this.instanceGroups) {
            for (var gi = 0; gi < groups.length; gi++) {
                var g = groups[gi];
                if (g.identityId == null || g.identityId < 0) continue;
                for (var [camName, inst] of g.instances) {
                    if (!inst || inst.trackIdx == null || inst.trackIdx < 0) continue;
                    if (this.hasFrameIdentity(frameIdx, camName, inst.trackIdx)) continue;
                    var key = frameIdx + ':' + camName + ':' + inst.trackIdx;
                    if (!seen) seen = new Set();
                    if (seen.has(key)) continue;
                    seen.add(key);
                    dropped.push(key);
                }
            }
        }
        return { entries: entries, dropped: dropped };
    }

    /**
     * Set serialized `[key, identityId]` pairs into `frameIdentityMap` WITHOUT
     * clearing it first (`ingestFrameIdentityEntries` replaces the map). Keys in
     * either form, as `ingestFrameIdentityEntries` accepts them.
     * @param {Array<[string|number, number]>} entries
     * @returns {number} entries set
     */
    applyFrameIdentityEntries(entries) {
        if (!entries) return 0;
        for (var i = 0; i < entries.length; i++) {
            this.frameIdentityMap.set(this._fimNormalizeKey(entries[i][0]), entries[i][1]);
        }
        return entries.length;
    }

    /**
     * Delete serialized keys (either form) from `frameIdentityMap`.
     * @param {Array<string|number>} keys
     * @returns {number} entries deleted
     */
    deleteFrameIdentityKeys(keys) {
        if (!keys) return 0;
        var n = 0;
        for (var i = 0; i < keys.length; i++) {
            if (this.frameIdentityMap.delete(this._fimNormalizeKey(keys[i]))) n++;
        }
        return n;
    }

    /** A serialized key -> the key `frameIdentityMap` stores (packed when encodable). */
    _fimNormalizeKey(k) {
        if (_fimIsPacked(k)) return k;
        var parts = _parseFrameIdentityKey(String(k));
        return parts ? this._fimKey(parts.frameIdx, parts.camName, parts.trackIdx) : k;
    }

    /**
     * Set identity for a track from a start frame forward through all subsequent frames.
     * Sets per-frame overrides for every frame where this camera:trackIdx appears.
     * @param {number} startFrame
     * @param {string} cameraName
     * @param {number} trackIdx
     * @param {number} identityId
     * @returns {number} Number of frames affected
     */
    propagateIdentity(startFrame, cameraName, trackIdx, identityId) {
        var self = this;
        var count = 0;
        // Frames handled by the resident pass. Resident frames WIN: they carry
        // in-memory edits and unlinked instances that the columnar store does not
        // know about yet, so the store pass must not re-derive them.
        var handled = new Set();

        for (var [frameIdx, fg] of this.frameGroups) {
            if (frameIdx < startFrame) continue;
            // Collect all distinct trackIdx values present on this camera at
            // this frame (linked + unlinked). Used to detect colliders.
            var presentTracks = new Set();
            var found = false;
            var linked = fg.getInstances(cameraName);
            if (linked) {
                for (var i = 0; i < linked.length; i++) {
                    var t1 = linked[i].trackIdx;
                    if (t1 != null) presentTracks.add(t1);
                    if (t1 === trackIdx) found = true;
                }
            }
            var unlinked = fg.getUnlinkedInstances(cameraName);
            if (unlinked) {
                for (var j = 0; j < unlinked.length; j++) {
                    var t2 = unlinked[j].instance.trackIdx;
                    if (t2 != null) presentTracks.add(t2);
                    if (t2 === trackIdx) found = true;
                }
            }
            handled.add(frameIdx);
            if (!found) continue;
            this._applyIdentityAtFrame(frameIdx, cameraName, trackIdx, identityId, presentTracks);
            count++;
        }

        // PROJECT-WIDE (luc3d #195 follow-up). The loop above sees only RESIDENT
        // frames — 31 of 180,210 on the real reopened project — so "propagate this
        // identity forward" silently stopped at the end of the current window.
        // Nothing was corrupted (`frameIdentityMap` writes are durable); the
        // operation just did almost nothing, which is the failure mode this whole
        // bug class shares.
        //
        // `forEachInstanceRow` walks the columnar store's track column directly:
        // no frame materialization, no allocation per frame. It visits each camera
        // exactly once and each (camera, frameIdx) exactly once, with that frame's
        // rows CONTIGUOUS — so a frame's track set can be accumulated in a single
        // reused Set and flushed on the frame boundary, keeping this O(1) in memory
        // rather than building a 180k-entry map of Sets.
        var loader = this.lazyLoader;
        if (loader && typeof loader.forEachInstanceRow === 'function') {
            var curFrame = -1;
            var curPresent = new Set();
            var curFound = false;
            var flush = function () {
                if (curFrame >= startFrame && curFound && !handled.has(curFrame)) {
                    self._applyIdentityAtFrame(curFrame, cameraName, trackIdx, identityId, curPresent);
                    count++;
                }
            };
            loader.forEachInstanceRow(function (cam, f, trk) {
                if (cam !== cameraName) return;
                if (f !== curFrame) {
                    flush();
                    curFrame = f;
                    curPresent.clear();
                    curFound = false;
                }
                // The store's trackless sentinel is -1; in-memory it is null.
                if (trk != null && trk >= 0) {
                    curPresent.add(trk);
                    if (trk === trackIdx) curFound = true;
                }
            });
            flush();
        }
        if (count) this.noteHandIdentityChange();
        return count;
    }

    /**
     * Exchange two identities from `startFrame` through the END of the project,
     * in EVERY view (luc3d #172).
     *
     * This is the identity-layer analogue of SLEAP's `Labels.track_swap` over
     * `(frame_idx, None)`, and it is what a MANUAL identity correction means: the
     * user is asserting "from here on, these two animals are the other way
     * round". `propagateIdentity` cannot express that, because it follows ONE
     * raw `(camera, trackIdx)` pair forward and therefore dies at the first
     * fragment boundary of that raw track — on real per-camera tracker output
     * the same animal is track 4 for a few hundred frames, then track 12, then
     * track 20, so a correction reached only the current tracklet (issue #172:
     * "only a small fragment of the ID propagates down the timeline").
     *
     * Identity, unlike a raw track, is DENSE across the whole project: that is
     * precisely why `frameIdentityMap` is keyed per (frame, camera, track)
     * rather than globally per track. So the swap is expressed over identity
     * VALUES and needs no track continuity at all — it reaches every frame,
     * every camera, and every raw track fragment in one pass.
     *
     * Two structures are rewritten, both whole-project and both durable:
     *  - `frameIdentityMap` — the per-frame source of truth every consumer reads
     *    (`getGroupColor`, the ID timeline, triangulation grouping). Saved via
     *    `exportFrameIdentityEntries`.
     *  - `instanceGroups[*].identityId` — the group-level field, saved into the
     *    columnar `instance_groups` table and used as the display FALLBACK for
     *    groups with no per-frame entry, and read directly by
     *    `propagateIdentitiesToTracks` (step 2b). Leaving it stale would make a
     *    later "Propagate IDs -> Tracks" resurrect the pre-swap assignment.
     *
     * Frames BEFORE `startFrame` are never touched — a correction fixes the
     * future, not already-correct history (issue #155). A later correction at a
     * frame G simply exchanges the pair again from G forward, which composes to
     * "until the next manual correction" without this method having to know
     * anything about correction history.
     *
     * Cost: one arithmetic pass over `frameIdentityMap` (no key decoding for
     * packed keys, no allocation) plus one pass over `instanceGroups`. No frame
     * materialization, so nothing hydrates and nothing is evicted.
     *
     * @param {number} startFrame inclusive
     * @param {number} identityA
     * @param {number} identityB
     * @returns {{entries:number, groups:number, frames:number}} per-frame
     *   identity entries changed, group-level fields changed, and frames with at
     *   least one change.
     */
    swapIdentitiesForward(startFrame, identityA, identityB) {
        return this.swapIdentitiesInRange(startFrame, Infinity, identityA, identityB);
    }

    /**
     * `swapIdentitiesForward` bounded on BOTH sides: exchange two identities on
     * frames `startFrame..endFrame` (inclusive), in every view. This is what
     * fixing a flagged ID switch means (ui/id-switch-modal.js): the detector says
     * the labels were crossed from one encounter until the pair's next one, so
     * the frames after that are already right and must not be touched.
     *
     * The same two structures as `swapIdentitiesForward`, the same single pass,
     * and the same by-VALUE semantics (no track continuity needed). It is its own
     * inverse: applying it twice with the same arguments restores both
     * structures exactly, which is how a fix is undone.
     *
     * @param {number} startFrame inclusive
     * @param {number} endFrame   inclusive (`Infinity` = end of the project)
     * @param {number} identityA
     * @param {number} identityB
     * @returns {{entries:number, groups:number, frames:number}}
     */
    swapIdentitiesInRange(startFrame, endFrame, identityA, identityB) {
        var entries = 0, groups = 0, frames = 0;
        if (identityA == null || identityB == null || identityA === identityB) {
            return { entries: 0, groups: 0, frames: 0 };
        }
        // Pass 1 — per-frame identity. Only VALUES change, so mutating during
        // iteration is safe (no key is added or removed). Packed keys carry
        // frameIdx in their top bits, so the frame filter is pure arithmetic on
        // the 2.6M-entry real project rather than a decode per entry.
        for (var entry of this.frameIdentityMap) {
            var k = entry[0], v = entry[1];
            if (v !== identityA && v !== identityB) continue;
            var f;
            if (_fimIsPacked(k)) {
                f = Math.floor(k / FIM_CAM_STRIDE);
            } else {
                var parts = _parseFrameIdentityKey(String(k));
                if (!parts) continue;
                f = parts.frameIdx;
            }
            if (f < startFrame || f > endFrame) continue;
            this.frameIdentityMap.set(k, v === identityA ? identityB : identityA);
            entries++;
        }
        // Pass 2 — group-level identity (whole-project placeholders).
        for (var [gF, gList] of this.instanceGroups) {
            if (gF < startFrame || gF > endFrame) continue;
            var touched = false;
            for (var gi = 0; gi < gList.length; gi++) {
                var g = gList[gi];
                if (g.identityId === identityA) { g.identityId = identityB; groups++; touched = true; }
                else if (g.identityId === identityB) { g.identityId = identityA; groups++; touched = true; }
            }
            if (touched) frames++;
        }
        if (entries || groups) this.noteHandIdentityChange(swapKey(startFrame, endFrame, identityA, identityB, ''));
        return { entries: entries, groups: groups, frames: frames };
    }

    /**
     * Exchange two identities from `startFrame` to the END of the project in ONE
     * camera only (luc3d #201).
     *
     * This is how you correct an ID in a single view: ungroup, then switch the
     * ID on that view's Ungrouped row. The per-camera tracker crossed two
     * animals in one camera while the other views are already right, so the
     * correction must not touch them — which is exactly what
     * `swapIdentitiesForward` (all views, by design) would do.
     *
     * Why not `propagateIdentity`, which is already per-camera: it follows one
     * raw `(camera, trackIdx)` pair forward and therefore dies at the first
     * fragment boundary of that raw track. That truncation IS issue #172 — on
     * real tracker output the same animal is track 4 for a few hundred frames,
     * then 12, then 20. Swapping identity VALUES needs no track continuity, so a
     * single-view correction reaches every frame and every raw track fragment in
     * that camera, in one pass.
     *
     * `instanceGroups[*].identityId` is deliberately NOT rewritten (the one
     * substantive difference from `swapIdentitiesForward`): it is a single
     * per-group field shared by every view, so changing it would assert the swap
     * for all cameras — the very thing this scoping exists to avoid. A group's
     * members are unlinked at the moment this runs, so there is no group-level
     * value that legitimately describes one camera.
     *
     * @param {number} startFrame inclusive
     * @param {string} cameraName the ONLY camera affected
     * @param {number} identityA
     * @param {number} identityB
     * @returns {{entries:number, groups:number, frames:number}} `groups` is
     *   always 0 — see above; kept so the result shape matches
     *   `swapIdentitiesForward` for `describeIdentitySwitch`.
     */
    swapIdentitiesForwardInCamera(startFrame, cameraName, identityA, identityB) {
        var entries = 0;
        var touchedFrames = new Set();
        if (identityA == null || identityB == null || identityA === identityB) {
            return { entries: 0, groups: 0, frames: 0 };
        }
        var camIdx = this._fimCamIdx(cameraName);
        // Only VALUES change, so mutating during iteration is safe (no key is
        // added or removed) — same argument as `swapIdentitiesForward`. The
        // frame AND camera filters are pure arithmetic on a packed key (no
        // decode, no allocation) so this stays one cheap pass over the 2.6M-entry
        // real project.
        for (var entry of this.frameIdentityMap) {
            var k = entry[0], v = entry[1];
            if (v !== identityA && v !== identityB) continue;
            var f;
            if (_fimIsPacked(k)) {
                f = Math.floor(k / FIM_CAM_STRIDE);
                if (f < startFrame) continue;
                if (Math.floor((k - f * FIM_CAM_STRIDE) / FIM_TRACK_STRIDE) !== camIdx) continue;
            } else {
                var parts = _parseFrameIdentityKey(String(k));
                if (!parts) continue;
                f = parts.frameIdx;
                if (f < startFrame) continue;
                if (parts.camName !== cameraName) continue;
            }
            this.frameIdentityMap.set(k, v === identityA ? identityB : identityA);
            entries++;
            touchedFrames.add(f);
        }
        if (entries) this.noteHandIdentityChange(swapKey(startFrame, Infinity, identityA, identityB, cameraName));
        return { entries: entries, groups: 0, frames: touchedFrames.size };
    }

    /**
     * Stamp `identityId` onto (cameraName, trackIdx) at one frame, preserving
     * per-frame uniqueness. Shared by both passes of `propagateIdentity` so the
     * resident and store-driven paths cannot drift.
     *
     * @param {Set<number>} presentTracks every trackIdx physically present on this
     *   camera at this frame — the collider candidates.
     */
    _applyIdentityAtFrame(frameIdx, cameraName, trackIdx, identityId, presentTracks) {
        // Per-frame uniqueness: at most one trackIdx on this camera at
        // this frame may resolve to identityId. If another track that
        // physically exists here currently resolves to identityId, hand
        // it the identity that (cameraName, trackIdx) currently has —
        // a per-frame swap. This stops two instances in the same view
        // from rendering as the same identity after the propagation.
        var oldIdentityId = this.getIdentityIdForTrack(cameraName, trackIdx, frameIdx);
        if (oldIdentityId !== identityId) {
            for (var ot of presentTracks) {
                if (ot === trackIdx) continue;
                if (this.getIdentityIdForTrack(cameraName, ot, frameIdx) !== identityId) continue;
                // Collider — swap.
                if (oldIdentityId != null) {
                    this.setFrameIdentity(frameIdx, cameraName, ot, oldIdentityId);
                } else {
                    // No old identity to hand off; clear the per-frame
                    // override so the collider falls back to its global
                    // mapping rather than asserting a per-frame duplicate.
                    this.deleteFrameIdentity(frameIdx, cameraName, ot);
                }
            }
        }
        this.setFrameIdentity(frameIdx, cameraName, trackIdx, identityId);
    }

    /**
     * Add a FrameGroup for a given frame index.
     * @param {FrameGroup} frameGroup
     */
    addFrameGroup(frameGroup) {
        this.frameGroups.set(frameGroup.frameIdx, frameGroup);
    }

    /**
     * Get the FrameGroup for a given frame index.
     * @param {number} frameIdx
     * @returns {FrameGroup|undefined}
     */
    getFrameGroup(frameIdx) {
        return this.frameGroups.get(frameIdx);
    }

    /**
     * The model's score for node `k` of a predicted instance — what the node
     * tooltip shows and what the save writes back as `pred_points.score`.
     *
     * Only a `'predicted'` instance has one: an edit makes an instance `'user'`
     * (its positions are then no longer what the model scored), and a
     * reprojection was never scored. An eagerly loaded prediction carries its
     * scores (`Instance.pointScore`); a lazy project's are read from the store
     * row the instance was hydrated from (`_rawInstIndex`), by node NAME, so a
     * skeleton edit made after loading can never pair a node with another
     * node's score (`SioLazyLoader.predictedPointScore`).
     *
     * @param {string} cameraName
     * @param {number} frameIdx
     * @param {Instance} inst
     * @param {number} k - node index in `this.skeleton`
     * @returns {number} NaN when there is no score
     */
    predictedNodeScore(cameraName, frameIdx, inst, k) {
        if (!inst || inst.type !== 'predicted' || !Number.isInteger(k) || k < 0 || k >= inst.numNodes) return NaN;
        if (inst.hasPointScores()) return inst.pointScore(k);
        const loader = this.lazyLoader;
        if (!loader || typeof loader.predictedPointScore !== 'function' ||
            !Number.isInteger(inst._rawInstIndex) || inst._rawInstIndex < 0) return NaN;
        const name = this.skeleton && this.skeleton.nodes ? this.skeleton.nodes[k] : undefined;
        if (name == null) return NaN;
        return loader.predictedPointScore(cameraName, frameIdx, inst._rawInstIndex, name);
    }

    /**
     * `predictedNodeScore` for every node of one instance: the function maps a
     * node index `k` to exactly what `predictedNodeScore(cameraName, frameIdx,
     * inst, k)` returns, with the instance's store row (lazy) resolved once
     * instead of per node (By Cam's per-frame pass asks for every node).
     *
     * @param {string} cameraName
     * @param {number} frameIdx
     * @param {Instance} inst
     * @returns {(k: number) => number}
     */
    predictedNodeScorer(cameraName, frameIdx, inst) {
        const none = function () { return NaN; };
        if (!inst || inst.type !== 'predicted') return none;
        const n = inst.numNodes;
        const inRange = function (k) { return Number.isInteger(k) && k >= 0 && k < n; };
        if (inst.hasPointScores()) return function (k) { return inRange(k) ? inst.pointScore(k) : NaN; };
        const loader = this.lazyLoader;
        if (!loader || !Number.isInteger(inst._rawInstIndex) || inst._rawInstIndex < 0) return none;
        if (typeof loader.predictedPointScorer !== 'function') {
            if (typeof loader.predictedPointScore !== 'function') return none;
            return (k) => this.predictedNodeScore(cameraName, frameIdx, inst, k);
        }
        const scoreOf = loader.predictedPointScorer(cameraName, frameIdx, inst._rawInstIndex);
        if (!scoreOf) return none;
        const nodes = this.skeleton && this.skeleton.nodes;
        return function (k) {
            if (!inRange(k)) return NaN;
            const name = nodes ? nodes[k] : undefined;
            return name == null ? NaN : scoreOf(name);
        };
    }

    /**
     * Sorted list of all frame indices.
     * @returns {number[]}
     */
    get frameIndices() {
        return Array.from(this.frameGroups.keys()).sort((a, b) => a - b);
    }

    /**
     * Number of frames in the session.
     *
     * On a lazy session `frameGroups` holds only the visited/resident frames (a
     * small sliding window — see `evictLazyFrames`), so its size badly understates
     * the project. Prefer the loader's true frame count. `lazyLoader` is a declared
     * constructor field (unlike the ad-hoc, post-load `totalFrames`), so it is
     * always safe to read here; non-lazy sessions fall through to `frameGroups.size`
     * unchanged.
     * @returns {number}
     */
    get numFrames() {
        return this.lazyLoader ? this.lazyLoader.nFrames : this.frameGroups.size;
    }

    /**
     * Create a new empty Instance and add it to the FrameGroup for the given frame and camera.
     * If no FrameGroup exists for the frame, one is created automatically.
     * @param {number} frameIdx
     * @param {string} cameraName
     * @param {Skeleton} skeleton - Used to determine the number of nodes
     * @param {number} trackIdx
     * @returns {Instance} The newly created instance
     */
    addNewInstance(frameIdx, cameraName, skeleton, trackIdx) {
        // Build an empty points array (all null) matching the skeleton node count
        const numNodes = skeleton && skeleton.nodes ? skeleton.nodes.length : 0;
        const points = new Array(numNodes).fill(null);

        const instance = new Instance(points, trackIdx, 'user', 0);
        instance.modified = true;

        // Ensure a FrameGroup exists for this frame
        if (!this.frameGroups.has(frameIdx)) {
            this.addFrameGroup(new FrameGroup(frameIdx));
        }
        const fg = this.frameGroups.get(frameIdx);
        fg.addInstance(cameraName, instance);

        return instance;
    }

    /**
     * Remove an instance from the FrameGroup at the given frame and camera by index.
     * @param {number} frameIdx
     * @param {string} cameraName
     * @param {number} instanceIdx - Index into the camera's instance array
     * @returns {Instance|null} The removed instance, or null if not found
     */
    removeInstance(frameIdx, cameraName, instanceIdx) {
        const fg = this.frameGroups.get(frameIdx);
        if (!fg) return null;
        const camInstances = fg.instances.get(cameraName);
        if (!camInstances || instanceIdx < 0 || instanceIdx >= camInstances.length) return null;
        const removed = camInstances.splice(instanceIdx, 1);
        return removed.length > 0 ? removed[0] : null;
    }

    /**
     * Get a flat array of all InstanceGroup objects for a given frame index,
     * across all tracks.
     * @param {number} frameIdx
     * @returns {InstanceGroup[]}
     */
    getInstanceGroupsForFrame(frameIdx) {
        return this.instanceGroups.get(frameIdx) || [];
    }

    /**
     * Convert a predicted InstanceGroup to a user-edited one.
     * Sets type='user' and modified=true on every Instance in the group.
     * @param {InstanceGroup} instanceGroup
     */
    convertPredictedToUser(instanceGroup) {
        for (const instance of instanceGroup.instances.values()) {
            instance.becomeUser();
            instance.modified = true;
        }
    }

    /**
     * Add an unlinked instance at a given frame and camera.
     * Creates a FrameGroup if needed.
     *
     * @param {number} frameIdx
     * @param {string} cameraName
     * @param {Instance} instance
     * @returns {UnlinkedInstance}
     */
    addUnlinkedInstance(frameIdx, cameraName, instance) {
        if (!this.frameGroups.has(frameIdx)) {
            this.addFrameGroup(new FrameGroup(frameIdx));
        }
        const fg = this.frameGroups.get(frameIdx);
        const unlinked = new UnlinkedInstance(instance, cameraName);
        fg.addUnlinkedInstance(cameraName, unlinked);
        return unlinked;
    }

    /**
     * Create an InstanceGroup from an array of UnlinkedInstances.
     * Removes them from their respective FrameGroup unlinked lists.
     *
     * @param {number} frameIdx
     * @param {UnlinkedInstance[]} unlinkedList - Must have at least 1 entry
     * @param {number} [identityId] - Identity ID (auto-determined if not provided)
     * @returns {InstanceGroup} The newly created group
     */
    createGroupFromUnlinked(frameIdx, unlinkedList, identityId) {
        const fg = this.frameGroups.get(frameIdx);
        if (!fg) throw new Error('No FrameGroup for frame ' + frameIdx);

        // Determine identity. An identity the members ALREADY read as wins over
        // anything derived from their raw track numbering (luc3d #201): after an
        // ungroup, deriving "id_<trackIdx>" from the first member's per-camera
        // track index renamed the animal, so the ungroup -> re-assign one row ->
        // regroup round trip could not preserve an ID even once `unlinkGroup`
        // retained it. Members are scanned in order and the first real identity
        // wins, matching how `resolveCurrentIdentityId` reads a selection.
        // TRACKLESS members count too, via their instance-level retained
        // identity (`getIdentityIdForUnlinkedInstance`) — the "a trackless
        // group gets no FABRICATED identity" rule below is untouched (a null
        // track must not mint an "id_null"), but a real identity a trackless
        // member carries is as good as a tracked one's.
        if (identityId === undefined || identityId < 0) {
            identityId = -1;
            for (let i = 0; i < unlinkedList.length; i++) {
                const ulm = unlinkedList[i];
                if (!ulm.instance) continue;
                const held = this.getIdentityIdForUnlinkedInstance(
                    ulm.cameraName, ulm.instance, frameIdx);
                if (held != null && held >= 0) { identityId = held; break; }
            }
        }
        // Otherwise derive it from the first member's track — but only when that
        // member actually HAS a track. Grouping trackless instances
        // (trackIdx == null) must yield a group with NO identity (-1) — do NOT
        // fabricate an "id_null" identity from a null track value.
        if (identityId < 0) {
            const firstTrackIdx = unlinkedList[0].instance.trackIdx;
            if (firstTrackIdx == null) {
                identityId = -1;
            } else {
                const identity = this.getOrCreateIdentityForTrack(firstTrackIdx);
                identityId = identity.id;
            }
        }

        const group = new InstanceGroup(Date.now(), identityId);

        for (let i = 0; i < unlinkedList.length; i++) {
            const ul = unlinkedList[i];
            group.addInstance(ul.cameraName, ul.instance);
            fg.addInstance(ul.cameraName, ul.instance);
            fg.removeUnlinkedById(ul.id);
            // The group owns the identity from here — drop the instance-level
            // retained copy so it cannot go stale against later group-level
            // switches (unlinkGroup re-stamps it if the group disbands again).
            ul.instance.identityId = null;
        }

        // Mixed groups (user + predicted) are treated as user. Promote
        // every predicted member to user immediately so the group is
        // uniformly user from the moment it's formed — independent of
        // unlinked insertion order. Without this, building a group from
        // {pred, user} vs {user, pred} would yield different `firstInst`
        // types and the info-panel badge would flip-flop.
        this._promoteIfMixed(group);

        // Store in instanceGroups (flat list per frame)
        if (!this.instanceGroups.has(frameIdx)) {
            this.instanceGroups.set(frameIdx, []);
        }
        this.instanceGroups.get(frameIdx).push(group);
        this.noteHandIdentityChange();

        return group;
    }

    /**
     * If a group contains both user and predicted instances, promote every
     * predicted member to user (`type='user'`, `modified=true`). No-op for
     * uniform groups. Used at group-creation and on Edit-Group-add so the
     * "mixed = user-typed" semantic is enforced eagerly rather than only
     * at separation time.
     *
     * @returns {boolean} true if the group was mixed and promotion fired
     */
    _promoteIfMixed(group) {
        let hasUser = false, hasPred = false;
        for (const [, inst] of group.instances) {
            if (inst.type === 'user') hasUser = true;
            else if (inst.type === 'predicted') hasPred = true;
        }
        if (!(hasUser && hasPred)) return false;
        for (const [, inst] of group.instances) {
            if (inst.type === 'predicted') {
                inst.becomeUser();
                inst.modified = true;
            }
        }
        return true;
    }

    /**
     * Rename a camera key in all data structures (FrameGroups, UnlinkedInstances, InstanceGroups,
     * the per-frame identities, the camera's settings). A new field kept by camera name goes here.
     * Used when calibration is loaded and camera names change (e.g., "CamA" → "A").
     *
     * @param {string} oldName - The old camera name
     * @param {string} newName - The new camera name
     */
    renameCameraInAllData(oldName, newName) {
        if (oldName === newName) return;

        if (this.fileVideos && this.fileVideos.has(oldName)) {
            this.fileVideos.set(newName, this.fileVideos.get(oldName));
            this.fileVideos.delete(oldName);
        }

        this._renameFrameIdentityCamera(oldName, newName);

        // Rename in all FrameGroups
        for (const fg of this.frameGroups.values()) {
            // Rename in fg.instances (Map<string, Instance[]>)
            if (fg.instances.has(oldName)) {
                const insts = fg.instances.get(oldName);
                fg.instances.delete(oldName);
                if (fg.instances.has(newName)) {
                    // Merge into existing
                    for (const inst of insts) fg.instances.get(newName).push(inst);
                } else {
                    fg.instances.set(newName, insts);
                }
            }

            // Rename in fg.unlinkedInstances (Map<string, UnlinkedInstance[]>)
            if (fg.unlinkedInstances.has(oldName)) {
                const uls = fg.unlinkedInstances.get(oldName);
                fg.unlinkedInstances.delete(oldName);
                for (const ul of uls) ul.cameraName = newName;
                if (fg.unlinkedInstances.has(newName)) {
                    for (const ul of uls) fg.unlinkedInstances.get(newName).push(ul);
                } else {
                    fg.unlinkedInstances.set(newName, uls);
                }
            }
        }

        // Rename in all InstanceGroups
        for (const groups of this.instanceGroups.values()) {
            for (const group of groups) {
                if (group.instances.has(oldName)) {
                    const inst = group.instances.get(oldName);
                    group.instances.delete(oldName);
                    group.instances.set(newName, inst);
                }
            }
        }

        // Poses kept aside on this camera's video stay with the camera.
        if (this.outsideFrames) {
            for (const video of this.outsideFrames.videos) {
                if (video.camera === oldName) video.camera = newName;
            }
        }
        if (this.outsideGroups) {
            for (const groups of this.outsideGroups.values()) {
                for (const group of groups) {
                    if (!group.members.has(oldName)) continue;
                    group.members.set(newName, group.members.get(oldName));
                    group.members.delete(oldName);
                }
            }
        }

        // A lazy project's other frames are under this name in its loader.
        if (this.lazyLoader && typeof this.lazyLoader.renameCamera === 'function') {
            this.lazyLoader.renameCamera(oldName, newName);
        }

        // Suggestions on this camera's video (kept, and the Suggestions panel's)
        for (const row of this.keptSuggestions || []) {
            if (row.camera === oldName) row.camera = newName;
        }
        this.suggestions = (this.suggestions || []).map(function (s) {
            return s.camera === oldName ? Object.assign({}, s, { camera: newName }) : s;
        });

        this._renameCameraSettings(oldName, newName);
    }

    /**
     * What the user set or marked for a camera, all kept by its name and saved with the
     * project: how its picture is shown, its hidden timeline rows, the planes placed in
     * it, its outlines' flags and corrections. And what LUC3D notes about it by name.
     */
    _renameCameraSettings(oldName, newName) {
        for (const field of ['videoBrightness', 'videoContrast', 'videoRotation', 'dataFileChoices']) {
            const byCamera = this[field];
            if (!byCamera || byCamera[oldName] === undefined) continue;
            byCamera[newName] = byCamera[oldName];
            delete byCamera[oldName];
        }
        if (this._hiddenCameras && this._hiddenCameras.delete(oldName)) this._hiddenCameras.add(newName);

        // The plane model holds this same Map (`attachPlacements`), so change it in place.
        const placed = this.planePlacements && this.planePlacements.get(oldName);
        if (placed) {
            this.planePlacements.delete(oldName);
            placed.viewName = newName;
            this.planePlacements.set(newName, placed);
        }

        for (const flag of this.outlineFlags || []) {
            if (flag.camera === oldName) flag.camera = newName;
        }
        for (const [key, edit] of Array.from(this.outlineEdits || [])) {
            if (edit.camera !== oldName) continue;
            this.outlineEdits.delete(key);
            edit.camera = newName;
            this.outlineEdits.set(edit.frame + '\u0000' + newName, edit);   // outlineEditKey
        }

        const image = this._idSwitch && this._idSwitch.results && this._idSwitch.results.image;
        if (image && image.cameras) image.cameras = image.cameras.map(c => (c === oldName ? newName : c));
        for (const view of this.outOfStep || []) {
            if (view.name === oldName) view.name = newName;
        }
    }

    /**
     * A delete compacts a lazy store, so a pose left in the same camera-frame moves
     * down in it. `outsideGroups` names its poses by that position, as `_rawInstIndex`
     * does for a shown one (`ui/custom-delete-ops.js` `deleteTargetsFromStore`).
     *
     * @param {Map<string, Map<number, Set<number>>>} killByCam - camera -> frame -> the
     *   deleted rows' positions before the delete
     */
    shiftOutsideGroupMembers(killByCam) {
        const loader = this.lazyLoader;
        if (!this.outsideGroups || !loader || !loader.frameRowByCam) return;
        const killsByRow = new Map();     // camera -> store frame row -> positions
        for (const [cam, perFrame] of killByCam) {
            const rowMap = loader.frameRowByCam.get(cam);
            if (!rowMap) continue;
            const rows = new Map();
            for (const [frameIdx, kills] of perFrame) {
                const row = rowMap.get(frameIdx);
                if (row !== undefined) rows.set(row, kills);
            }
            killsByRow.set(cam, rows);
        }
        for (const groups of this.outsideGroups.values()) {
            for (const group of groups) {
                for (const [cam, member] of group.members) {
                    const camRows = killsByRow.get(cam);
                    const kills = camRows ? camRows.get(member.row) : null;
                    if (!kills) continue;
                    let shift = 0;
                    for (const k of kills) if (k < member.offset) shift++;
                    member.offset -= shift;
                }
            }
        }
    }

    /**
     * Warn when a whole-project structural edit can only reach resident frames.
     *
     * Unlike the identity/track operations, these edits cannot be pushed into the
     * columnar store: the store's point layout has a FIXED node count per
     * instance, so adding or removing a skeleton node cannot be expressed there
     * at all. A non-resident frame is rebuilt from the store on next hydration
     * and comes back with the OLD node count. That is a genuine limitation, not
     * an oversight to paper over — surface it instead of applying silently.
     * @private
     */
    _warnResidentOnlyStructuralEdit(what) {
        var loader = this.lazyLoader;
        var total = loader ? (loader.nFrames || 0) : 0;
        var resident = this.frameGroups ? this.frameGroups.size : 0;
        if (total > 0 && resident < total) {
            console.warn('[session] ' + what + ' applied to ' + resident.toLocaleString() +
                ' resident frame(s) of ' + total.toLocaleString() + '. Frames not currently ' +
                'in memory are rebuilt from the lazy store, which stores a fixed node count ' +
                'per instance, so they will keep the previous skeleton. Skeleton edits are ' +
                'reliable only on a fully-loaded project.');
        }
    }

    /**
     * Propagate a skeleton node addition to all instances.
     * Appends one node slot to every Instance.
     *
     * **`opts.hidden` places the new node and switches it OFF**, rather than
     * leaving the slot empty. An empty slot draws no marker, and a node with no
     * marker can never be clicked — so on a USER instance the node the person
     * just added to the skeleton would be unreachable, and they could never
     * build a full-keypoint instance with it. That is the same failure
     * `InteractionManager`'s instance-creation path already guards against;
     * this takes the same remedy, fanning the node out from the centroid of the
     * instance's placed points and recording it in `nulledNodes` so it draws
     * grey and contributes nothing to triangulation until the user moves it.
     * `nulledNodes` round-trips through the `.slp` (finite xy + `visible:
     * false`), so the hidden state survives a save/reload.
     *
     * PREDICTED instances are deliberately left EMPTY: their points are model
     * output, and fabricating one would make a prediction say something the
     * model never did. `_convertToUserInstance` fills and flags them at the
     * moment they become editable, which is the right time.
     *
     * Default `hidden: false` keeps the raw data-model behaviour (an empty
     * slot) for callers that only want the arrays re-shaped; the skeleton
     * editor passes `true`.
     *
     * RESIDENT-ONLY by necessity — see `_warnResidentOnlyStructuralEdit`.
     * @param {{hidden?: boolean}} [opts]
     */
    propagateNodeAdded(opts) {
        this._warnResidentOnlyStructuralEdit('Skeleton node added');
        const hidden = !!(opts && opts.hidden);
        // Update all instances in FrameGroups. `insertNodeAt` grows the flat
        // coordinate/occlusion buffers AND any backup together, so a later
        // restorePoints() stays node-aligned (luc3d #189 follow-up #1).
        for (const fg of this.frameGroups.values()) {
            for (const instances of fg.instances.values()) {
                for (const inst of instances) {
                    inst.insertNodeAt(inst.numNodes);
                    if (hidden) placeHiddenNode(inst, inst.numNodes - 1);
                }
            }
            for (const unlinkedList of fg.unlinkedInstances.values()) {
                for (const ul of unlinkedList) {
                    ul.instance.insertNodeAt(ul.instance.numNodes);
                    if (hidden) placeHiddenNode(ul.instance, ul.instance.numNodes - 1);
                }
            }
        }
        // Poses on a video no session names get an empty slot: nobody can click
        // a node on a frame that is not shown, so none is placed there.
        for (const inst of this._outsideFrameInstances()) inst.insertNodeAt(inst.numNodes);
        // After an eager read those poses include the closed sessions', so their 3D goes too.
        if (this.unopenedSessions && this.unopenedSessions.eager) this.unopenedSessions.eager.addNode();
        // Keep the 3D node-aligned with the 2D. `points3d` is a flat
        // Float64Array(3N) on the SAME node index space, so a group left at the
        // old length would report the new node as triangulated-at-garbage the
        // moment the array grew for any other reason. Appending one NaN triple
        // is the lossless answer: every solved keypoint keeps its value and the
        // new node reads as absent. The cached reprojections go, because they
        // are per-node arrays built from the old length. The re-shaped array
        // goes back through `pooledPoints3d`: this walks every group in the
        // project, which is a BULK path, and leaving each one on its own
        // ArrayBuffer would undo the slab pooling for the whole project.
        for (const groups of this.instanceGroups.values()) {
            for (const group of groups) {
                if (group.points3d) {
                    group.points3d = pooledPoints3d(grow3dByOneNode(group.points3d));
                }
                clearGroupReprojections(group);
                group.markDirty();
            }
        }
    }

    /** Every pose in `outsideFrames`. */
    *_outsideFrameInstances() {
        if (!this.outsideFrames) return;
        for (const frame of this.outsideFrames.frames) yield* frame.instances;
    }

    /**
     * Propagate a skeleton node removal to all instances.
     * Removes node `nodeIdx` from every Instance.
     *
     * The 3D is SPLICED, not discarded. `points3d` is indexed by the same node
     * index as the 2D, so it has to lose exactly the one node — and dropping
     * the whole array instead (which is what this used to do) threw away every
     * triangulated keypoint in the project because one node was deleted, with
     * no way to get them back short of re-running Triangulate All. Groups are
     * still marked dirty, so a re-solve is still offered; it is just no longer
     * compulsory. Cached reprojections are cleared for the same reason as in
     * `propagateNodeAdded`.
     *
     * RESIDENT-ONLY by necessity — see `_warnResidentOnlyStructuralEdit`.
     * @param {number} nodeIdx - The index of the removed node
     */
    propagateNodeRemoved(nodeIdx) {
        this._warnResidentOnlyStructuralEdit('Skeleton node removed');
        // `removeNodeAt` shrinks the flat coordinate/occlusion buffers AND any
        // backup together (luc3d #189 follow-up #1).
        for (const fg of this.frameGroups.values()) {
            for (const instances of fg.instances.values()) {
                for (const inst of instances) {
                    inst.removeNodeAt(nodeIdx);
                    dropNulledNode(inst, nodeIdx);
                }
            }
            for (const unlinkedList of fg.unlinkedInstances.values()) {
                for (const ul of unlinkedList) {
                    ul.instance.removeNodeAt(nodeIdx);
                    dropNulledNode(ul.instance, nodeIdx);
                }
            }
        }
        for (const inst of this._outsideFrameInstances()) inst.removeNodeAt(nodeIdx);
        if (this.unopenedSessions && this.unopenedSessions.eager) this.unopenedSessions.eager.removeNode(nodeIdx);
        // Mark all instance groups as dirty (triangulation needs recomputing)
        // and splice the removed node out of their 3D, re-pooling it for the
        // same reason as in `propagateNodeAdded`.
        for (const groups of this.instanceGroups.values()) {
            for (const group of groups) {
                if (group.points3d) {
                    group.points3d = pooledPoints3d(remove3dNode(group.points3d, nodeIdx));
                }
                clearGroupReprojections(group);
                group.markDirty();
            }
        }
    }

    /**
     * Remove an InstanceGroup from a given frame.
     * Also removes its linked instances from the FrameGroup.
     *
     * @param {number} frameIdx
     * @param {InstanceGroup} group - The group to remove
     * @returns {boolean} True if the group was found and removed
     */
    removeInstanceGroup(frameIdx, group) {
        const groups = this.instanceGroups.get(frameIdx);
        let removed = false;
        if (groups) {
            const idx = groups.indexOf(group);
            if (idx >= 0) {
                groups.splice(idx, 1);
                removed = true;
            }
            if (groups.length === 0) {
                this.instanceGroups.delete(frameIdx);
            }
        }

        const fg = this.frameGroups.get(frameIdx);
        if (fg) {
            for (const [camName, instance] of group.instances) {
                const camInstances = fg.instances.get(camName);
                if (camInstances) {
                    const instIdx = camInstances.indexOf(instance);
                    if (instIdx >= 0) {
                        camInstances.splice(instIdx, 1);
                    }
                    if (camInstances.length === 0) {
                        fg.instances.delete(camName);
                    }
                }
            }
            if (fg.instances.size === 0 && fg.unlinkedInstances.size === 0) {
                this.frameGroups.delete(frameIdx);
            }
        }

        return removed;
    }

    /**
     * Unlink an InstanceGroup: remove the group but return its instances
     * to the unlinked pool instead of deleting them.
     *
     * Identity is RETAINED (luc3d #201). `group.identityId` dies with the group
     * object, and every downstream identity reader — the info panel's Ungrouped
     * row, `ui/overlays.js` `getInstanceColor`, the export paths, save/load —
     * resolves an unlinked instance's identity through `frameIdentityMap` alone,
     * with no group-level fallback available once the group is gone. So the
     * group's identity is stamped into the map for each member before it is
     * dropped. Without this, ungrouping reset every row's ID to "—" and threw
     * the assignment away, which made "swap the ID in one view" (the reported
     * workflow: ungroup both -> re-assign one row -> regroup) destructive.
     *
     * This only fills in a fact the tracker path already records —
     * `commitTrackedFrame` writes the same per-frame entries for every group
     * member — so it brings the grouping paths that set `identityId` alone
     * (`assignIdentityToGroup`, `createGroupFromUnlinked`) into line with it.
     *
     * @param {number} frameIdx
     * @param {InstanceGroup} group - The group to unlink
     * @returns {UnlinkedInstance[]} The newly created unlinked instances
     */
    unlinkGroup(frameIdx, group, forcePromoteToUser) {
        const fg = this.frameGroups.get(frameIdx);
        const newUnlinked = [];

        // Mixed groups (containing at least one UserInstance) are treated
        // as user-typed: any predicted member detached from the group is
        // promoted to user. `forcePromoteToUser` covers the case where the
        // caller knows the source was mixed before a member was removed —
        // e.g., per-view delete that drops the group to a single
        // (formerly mixed) survivor.
        let promote = !!forcePromoteToUser;
        if (!promote) {
            let hasUser = false, hasPred = false;
            for (const [, _inst] of group.instances) {
                if (_inst.type === 'user') hasUser = true;
                else if (_inst.type === 'predicted') hasPred = true;
            }
            promote = hasUser && hasPred;
        }

        const groups = this.instanceGroups.get(frameIdx);
        if (groups) {
            const idx = groups.indexOf(group);
            if (idx >= 0) {
                groups.splice(idx, 1);
            }
            if (groups.length === 0) {
                this.instanceGroups.delete(frameIdx);
            }
        }

        if (fg) {
            for (const [camName, instance] of group.instances) {
                const camInstances = fg.instances.get(camName);
                if (camInstances) {
                    const instIdx = camInstances.indexOf(instance);
                    if (instIdx >= 0) {
                        camInstances.splice(instIdx, 1);
                    }
                    if (camInstances.length === 0) {
                        fg.instances.delete(camName);
                    }
                }
                if (promote && instance.type === 'predicted') {
                    instance.becomeUser();
                    instance.modified = true;
                }
                this._retainIdentityOnUnlink(frameIdx, camName, instance, group.identityId);
                const ul = new UnlinkedInstance(instance, camName);
                fg.addUnlinkedInstance(camName, ul);
                newUnlinked.push(ul);
            }
        }

        return newUnlinked;
    }

    /**
     * Preserve a disbanding group's identity as a per-frame entry for one
     * member, so the detached instance still reads as the same animal
     * (luc3d #201). Called by `unlinkGroup` per member; deliberately
     * conservative — it only ever ADDS a fact that was implicit in
     * `group.identityId`, and never changes an identity anything already
     * resolves today:
     *
     *  - A **trackless** member keeps the identity ON THE INSTANCE
     *    (`instance.identityId`) instead of in the map: `frameIdentityMap` is
     *    keyed by raw trackIdx, and a null track keys one shared "-1" slot per
     *    camera, so two trackless instances in one view cannot be told apart
     *    there. The stamp OVERWRITES any older instance-level value — while
     *    grouped, `group.identityId` is the freshest truth for a trackless
     *    member (identity switches pin the group field; they cannot write the
     *    map for a null track), so a pre-existing instance value is stale by
     *    definition. This is the reporter's recurrence of #201: untracked
     *    predictions / manual annotations grouped and identified, then
     *    ungrouped — the map-only retention below never fired and every row
     *    read "—".
     *  - An existing **positive** map entry is left alone. It is what the
     *    grouped row and the 2D color path already prefer over
     *    `group.identityId`, so overwriting it would change the displayed
     *    identity rather than preserve it.
     *  - A key still **shared with another group in this frame** is skipped.
     *    That is the raw-trackIdx collision `commitTrackedFrame` guards with an
     *    explicit -1: the key cannot name one animal, and claiming it for the
     *    departing group would mis-color the group that is still there.
     */
    _retainIdentityOnUnlink(frameIdx, camName, instance, identityId) {
        if (identityId == null || identityId < 0) return;
        const trackIdx = instance ? instance.trackIdx : null;
        if (trackIdx == null) {
            if (instance) instance.identityId = identityId;
            return;
        }
        const existing = this.getFrameIdentityValue(frameIdx, camName, trackIdx);
        if (existing != null && existing >= 0) return;
        const siblings = this.instanceGroups.get(frameIdx);
        if (siblings) {
            for (let i = 0; i < siblings.length; i++) {
                const other = siblings[i].instances.get(camName);
                if (other && other.trackIdx === trackIdx) return;
            }
        }
        this.setFrameIdentity(frameIdx, camName, trackIdx, identityId);
    }

    /**
     * Assign an unlinked instance to an existing InstanceGroup.
     * Removes it from the unlinked list and adds to the group.
     *
     * @param {number} frameIdx
     * @param {UnlinkedInstance} unlinked
     * @param {InstanceGroup} group
     */
    assignToGroup(frameIdx, unlinked, group) {
        const fg = this.frameGroups.get(frameIdx);
        if (!fg) return;

        group.addInstance(unlinked.cameraName, unlinked.instance);
        fg.addInstance(unlinked.cameraName, unlinked.instance);
        fg.removeUnlinkedById(unlinked.id);
        // The group owns the identity from here (see createGroupFromUnlinked).
        unlinked.instance.identityId = null;
        group.markDirty();
        this.noteHandIdentityChange();
    }

    /**
     * Assign an identity to a TRACKLESS unlinked instance (luc3d #201) — the
     * one-view correction for detections `frameIdentityMap` cannot key (a null
     * track is one shared per-camera slot). Per-frame by nature: with no track
     * there is no linkage to carry the correction to other frames. Within the
     * frame it keeps the camera duplicate-free by handing the vacated identity
     * to the trackless unlinked row that already held the target, mirroring
     * the tracked swap semantics.
     *
     * @param {number} frameIdx
     * @param {string} camName the instance's own camera
     * @param {Instance} instance TRACKLESS unlinked instance to correct
     * @param {number} identityId the new identity (>= 0)
     * @returns {{oldIdentityId:(number|null), swappedWithOther:boolean}}
     */
    assignIdentityToUnlinkedTrackless(frameIdx, camName, instance, identityId) {
        var oldIdentityId = (instance.identityId != null && instance.identityId >= 0)
            ? instance.identityId : null;
        var swappedWithOther = false;
        var fg = this.frameGroups.get(frameIdx);
        var pool = fg ? fg.getUnlinkedInstances(camName) : null;
        if (pool && identityId != null && identityId >= 0) {
            for (var i = 0; i < pool.length; i++) {
                var other = pool[i].instance;
                if (!other || other === instance || other.trackIdx != null) continue;
                if (other.identityId === identityId) {
                    other.identityId = oldIdentityId;
                    swappedWithOther = true;
                    break;
                }
            }
        }
        instance.identityId = (identityId != null && identityId >= 0) ? identityId : null;
        if (instance.identityId !== oldIdentityId || swappedWithOther) this.noteHandIdentityChange();
        return { oldIdentityId: oldIdentityId, swappedWithOther: swappedWithOther };
    }
}


// --------------------------------------------------------------------------
// Points helper
// --------------------------------------------------------------------------

/**
 * Deep clone a points array. Each element is either [u, v] or null.
 * @param {(number[]|null)[]} points
 * @returns {(number[]|null)[]}
 */
export function clonePoints(points) {
    if (!points) return null;
    const cloned = new Array(points.length);
    for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        cloned[i] = pt != null ? [pt[0], pt[1]] : null;
    }
    return cloned;
}


// --------------------------------------------------------------------------
// 3D point arrays (`InstanceGroup.points3d`)
// --------------------------------------------------------------------------
//
// A triangulated pose is stored as a FLAT `Float64Array` of `3 * nNodes`
// coordinates — node k occupies [3k, 3k+1, 3k+2] — rather than as an array of
// boxed `[x,y,z]|null` triples.
//
// WHY: on the real 180,210-frame project there are 531,799 instance groups x 15
// nodes = 7,976,985 keypoints. As boxed rows that measured 808 B per group
// (410 MB) held entirely in V8's pointer-compressed heap, which a Chrome
// renderer hard-caps near 4 GB. Flat, the same data is ~116 B per group in the
// cage (59 MB) plus a backing store that lives OUTSIDE the cap. Measured, not
// estimated: see `tests/e2e/_diag-repr-sizing.mjs`.
//
// f64 (not f32) is deliberate: it costs nothing in the cage — only the external
// backing store doubles — and keeps every coordinate bit-identical to the boxed
// representation, so `tests/e2e/save-golden-digest.mjs` stays byte-for-byte
// unchanged across the conversion.
//
// A missing / un-triangulated node is an ALL-NaN triple, replacing the old
// `null` row. This collapses "null" and "NaN-valued" into one state, which the
// SLP format has always done anyway (it writes NaN for missing 3D keypoints),
// so a save/reload round-trip already erased the distinction.

/** Coordinates per node in a `points3d` array. */
export var POINT3D_STRIDE = 3;

/**
 * Allocate a `points3d` array with every node marked missing (all-NaN).
 * @param {number} nNodes
 * @returns {Float64Array}
 */
export function makePoints3d(nNodes) {
    var pts = new Float64Array(nNodes * POINT3D_STRIDE);
    pts.fill(NaN);
    return pts;
}

/** Number of nodes a `points3d` array holds. @param {Float64Array} pts */
export function points3dNodeCount(pts) {
    return pts ? (pts.length / POINT3D_STRIDE) | 0 : 0;
}

/**
 * Is node `k` triangulated? A node counts as present only when all three
 * coordinates are finite — a partially-NaN triple is meaningless in 3D.
 * @param {Float64Array} pts
 * @param {number} k
 */
export function hasPoint3d(pts, k) {
    if (!pts) return false;
    var o = k * POINT3D_STRIDE;
    return !Number.isNaN(pts[o]) && !Number.isNaN(pts[o + 1]) && !Number.isNaN(pts[o + 2]);
}

/**
 * Read node `k` as a boxed `[x,y,z]`, or null when missing. ALLOCATES — for
 * one-off reads. Use `readPoint3d` in a loop.
 * @param {Float64Array} pts
 * @param {number} k
 * @returns {number[]|null}
 */
export function getPoint3d(pts, k) {
    if (!hasPoint3d(pts, k)) return null;
    var o = k * POINT3D_STRIDE;
    return [pts[o], pts[o + 1], pts[o + 2]];
}

/**
 * Allocation-free read of node `k` into a caller-owned 3-element `out`.
 * @param {Float64Array} pts
 * @param {number} k
 * @param {number[]} out
 * @returns {number[]|null} `out` when the node is present, else null
 */
export function readPoint3d(pts, k, out) {
    if (!hasPoint3d(pts, k)) return null;
    var o = k * POINT3D_STRIDE;
    out[0] = pts[o]; out[1] = pts[o + 1]; out[2] = pts[o + 2];
    return out;
}

/**
 * Write node `k`. A null/undefined `xyz` marks the node missing.
 * @param {Float64Array} pts
 * @param {number} k
 * @param {number[]|null} xyz
 */
export function setPoint3d(pts, k, xyz) {
    var o = k * POINT3D_STRIDE;
    if (xyz == null) {
        pts[o] = NaN; pts[o + 1] = NaN; pts[o + 2] = NaN;
    } else {
        pts[o] = xyz[0]; pts[o + 1] = xyz[1]; pts[o + 2] = xyz[2];
    }
}

/** Mark node `k` missing. @param {Float64Array} pts @param {number} k */
export function clearPoint3d(pts, k) {
    var o = k * POINT3D_STRIDE;
    pts[o] = NaN; pts[o + 1] = NaN; pts[o + 2] = NaN;
}

/** Does any node have a triangulated position? @param {Float64Array} pts */
export function someValidPoint3d(pts) {
    if (!pts) return false;
    for (var k = 0, n = points3dNodeCount(pts); k < n; k++) {
        if (hasPoint3d(pts, k)) return true;
    }
    return false;
}

/** How many nodes are triangulated. @param {Float64Array} pts */
export function countPoints3d(pts) {
    var c = 0;
    for (var k = 0, n = points3dNodeCount(pts); k < n; k++) {
        if (hasPoint3d(pts, k)) c++;
    }
    return c;
}

/** Copy a `points3d` array. @param {Float64Array} pts */
export function clonePoints3d(pts) {
    return pts ? new Float64Array(pts) : null;
}

/**
 * Boxed `[[x,y,z]|null, ...]` view, for the serialization boundaries that must
 * keep emitting the legacy shape (the JSON project format, the points3d.h5
 * export). ALLOCATES the whole boxed structure — never call it on a whole
 * project's worth of groups at once.
 * @param {Float64Array} pts
 * @returns {(number[]|null)[]|null}
 */
export function toBoxedPoints3d(pts) {
    if (!pts) return null;
    var n = points3dNodeCount(pts);
    var out = new Array(n);
    for (var k = 0; k < n; k++) out[k] = getPoint3d(pts, k);
    return out;
}

/**
 * Build a `points3d` array from boxed `[[x,y,z]|null, ...]` rows.
 * @param {(number[]|null)[]} boxed
 * @returns {Float64Array|null}
 */
export function fromBoxedPoints3d(boxed) {
    if (!boxed) return null;
    var pts = new Float64Array(boxed.length * POINT3D_STRIDE);
    for (var k = 0; k < boxed.length; k++) setPoint3d(pts, k, boxed[k]);
    return pts;
}

/**
 * Normalize whatever a reader handed us into the flat representation: a
 * `Float64Array` passes through untouched (no copy), boxed rows are converted,
 * null stays null. Use this at every ingest boundary — the SLP reader emits
 * flat arrays on the columnar path but boxed rows on the legacy fallback, and
 * restored JSON projects are always boxed.
 * @param {Float64Array|(number[]|null)[]|null} v
 * @returns {Float64Array|null}
 */
export function asPoints3d(v) {
    if (v == null) return null;
    if (v instanceof Float64Array) return v;
    if (ArrayBuffer.isView(v)) return new Float64Array(v);
    return fromBoxedPoints3d(v);
}

// --------------------------------------------------------------------------
// Pooled `InstanceGroup.points3d` storage
// --------------------------------------------------------------------------

/**
 * Doubles per slab: 1 MB, ~2,900 groups at 15 nodes. Small enough that a
 * re-solved group's dead region pins little; large enough that a project's
 * 539,545 groups need ~185 ArrayBuffers instead of one each.
 */
var P3_SLAB_DOUBLES = 1 << 17;
var _p3Slab = null;
var _p3Used = 0;
/** The slabs' ArrayBuffers, so an already-pooled array is not copied again. */
var _p3SlabBuffers = new WeakSet();

/**
 * `points` (a group's flat 3D, as `asPoints3d` normalizes it) copied into the
 * shared slab pool: the returned `Float64Array` is a VIEW of exactly its own
 * 3N doubles in a 1 MB slab. Assign it as `group.points3d` on every BULK path —
 * Triangulate All, Track All, reopen, the origin re-base.
 *
 * WHY: one `Float64Array` per group meant one ArrayBuffer per group — 539,545
 * on the 8-camera, 108,000-frame project after Triangulate All — and every full
 * GC sweeps every ArrayBuffer (`_bench-playback.mjs HEAPPROBE=1 STRIP=1`).
 *
 * A view behaves like an owned array for everything `points3d` is used for:
 * indexing, in-place writes (they stay inside its own region), `length`,
 * `slice()`, `new Float64Array(view)`, `ArrayBuffer.isView`. What it must
 * never be is TRANSFERRED or re-wrapped by `.buffer` — that is the whole slab.
 * Nothing does either today; keep it that way (a `postMessage` of one would also
 * copy the whole slab). A pooled array is returned unchanged; null/empty pass
 * through; anything too large for a slab keeps its own buffer.
 * @param {Float64Array|Array|null} points
 * @returns {Float64Array|null}
 */
export function pooledPoints3d(points) {
    var src = asPoints3d(points);
    if (!src || src.length === 0) return src;
    if (_p3SlabBuffers.has(src.buffer)) return src;
    var n = src.length;
    if (n > P3_SLAB_DOUBLES >> 4) return src;
    if (!_p3Slab || _p3Used + n > _p3Slab.length) {
        _p3Slab = new Float64Array(P3_SLAB_DOUBLES);
        _p3SlabBuffers.add(_p3Slab.buffer);
        _p3Used = 0;
    }
    var view = _p3Slab.subarray(_p3Used, _p3Used + n);
    view.set(src);
    _p3Used += n;
    return view;
}

/** Is `points3d` a view into the slab pool? (diagnostics / tests) */
export function isPooledPoints3d(points3d) {
    return !!points3d && ArrayBuffer.isView(points3d) && _p3SlabBuffers.has(points3d.buffer);
}

// --------------------------------------------------------------------------
// 3D read from a file
// --------------------------------------------------------------------------

/** `points3d` arrays the loaders read from a file (see `markPoints3dFromFile`). */
var _filePoints3d = new WeakSet();

/**
 * Record that `points3d` is a group's 3D as READ FROM A FILE (an `.slp`'s
 * stored 3D, LUCID's own or another tool's), so `ui/rendering.js`'s
 * reprojection fill always reprojects it rather than re-solving — even with a
 * reprojection-error threshold set, the one case in which the fill otherwise
 * re-solves a clean group. A re-solve would show LUCID's answer instead of the
 * file's: the reprojections and errors of 3D the project does not hold.
 *
 * Keyed by the ARRAY, not the group, so it lapses by itself: every path that
 * re-solves or edits a group's 3D assigns a new array (nothing writes a
 * group's `points3d` in place), and that array is not in the set.
 * @param {Float64Array|null} points3d
 */
export function markPoints3dFromFile(points3d) {
    if (points3d) _filePoints3d.add(points3d);
}

/** Is `points3d` a group's 3D as read from a file? (`markPoints3dFromFile`) */
export function isPoints3dFromFile(points3d) {
    return !!points3d && _filePoints3d.has(points3d);
}

/** Smoothed `points3d` array -> the same group's 3D before any smoothing. */
var _smoothedPoints3d = new WeakMap();

/**
 * Record that `points3d` holds SMOOTHED 3D (`pose/temporal-smoothing.js`) and
 * what it held before the first smoothing (`source`, same layout). Two uses:
 *  - the reprojection fill reprojects smoothed 3D like 3D read from a file: a
 *    re-solve from the 2D would draw the unsmoothed answer, and the pass would
 *    look as if it did nothing;
 *  - every later pass filters `source`, not the already-smoothed values, so a
 *    second run replaces the first instead of smoothing on top of it, and
 *    turning both kernels off restores it.
 * The pass writes in place, so this keys the group's own array; like
 * `markPoints3dFromFile` it lapses when a re-solve or edit assigns a new one.
 * @param {Float64Array|null} points3d
 * @param {Float64Array} source
 */
export function markPoints3dSmoothed(points3d, source) {
    if (points3d) _smoothedPoints3d.set(points3d, source);
}

/** Does `points3d` hold smoothed 3D? (`markPoints3dSmoothed`) */
export function isPoints3dSmoothed(points3d) {
    return !!points3d && _smoothedPoints3d.has(points3d);
}

/** The 3D `points3d` held before it was first smoothed, or null. */
export function unsmoothedPoints3d(points3d) {
    return (points3d && _smoothedPoints3d.get(points3d)) || null;
}

/** Forget that `points3d` is smoothed (after its source is copied back). */
export function clearPoints3dSmoothed(points3d) {
    if (points3d) _smoothedPoints3d.delete(points3d);
}


// --------------------------------------------------------------------------
// Linear algebra helpers (module-level utility functions)
// --------------------------------------------------------------------------

/**
 * Multiply two 3x3 matrices.
 * @param {number[][]} A - 3x3
 * @param {number[][]} B - 3x3
 * @returns {number[][]} 3x3 result
 */
export function mat3x3Multiply(A, B) {
    const C = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0]
    ];
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            for (let k = 0; k < 3; k++) {
                C[i][j] += A[i][k] * B[k][j];
            }
        }
    }
    return C;
}

/**
 * Multiply a 3x3 matrix by a 3x4 matrix.
 * @param {number[][]} A - 3x3
 * @param {number[][]} B - 3x4
 * @returns {number[][]} 3x4 result
 */
export function mat3x3Multiply3x4(A, B) {
    const C = [
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0]
    ];
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 4; j++) {
            for (let k = 0; k < 3; k++) {
                C[i][j] += A[i][k] * B[k][j];
            }
        }
    }
    return C;
}
