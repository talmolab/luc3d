/**
 * triangulation-core.js — the pure triangulation math, split out of
 * `pose/triangulation.js` so a Web Worker can load it.
 *
 * Everything here depends only on `./pose-data.js` (which has no imports), so
 * `pose/triangulation-worker.js` can run the SAME `triangulateAndReproject` the
 * main thread runs — DLT, the "Refined" point stage, reprojection and errors —
 * and produce bit-identical results. `pose/triangulation.js` re-exports every
 * public name here, so no other module's imports change.
 *
 * The only app state the pipeline reads is two settings — whether a camera is
 * included in tracking (Tracking Wizard ▸ Camera Views) and the reprojection
 * error threshold. They are reached through `setTriangulationSettingsHooks`,
 * which `pose/triangulation.js` installs on the main thread. A worker installs
 * none and always receives the resolved values as `options.includedCameras` /
 * `options.reprojErrorThreshold` instead.
 */

import { makePoints3d, points3dNodeCount, hasPoint3d, getPoint3d, readPoint3d, setPoint3d, clearPoint3d, mat3x3Multiply } from './pose-data.js?v=5f7b733bc740';
import { jacobiEigen } from './plane-fit.js?v=5f7b733bc740';
import { matchVolumeAnimal, gateObservations, fuseWithVolume, VOLUME_DEFAULTS } from './volume-fusion.js?v=5f7b733bc740';
import { checkChains, SKELETON_CHECK_DEFAULTS } from './skeleton-check.js?v=5f7b733bc740';
export { jacobiEigen };

// Settings readers for `triangulateAndReproject` (see the header). Unset means
// "every camera included, no threshold" — the same defaults as before the split.
const _settingsHooks = { isCameraTracked: null, getTrackingThreshold: null };
export function setTriangulationSettingsHooks(hooks) {
    _settingsHooks.isCameraTracked = (hooks && hooks.isCameraTracked) || null;
    _settingsHooks.getTrackingThreshold = (hooks && hooks.getTrackingThreshold) || null;
}

/**
 * Whether camera `name` may contribute observations to a solve (Camera Views),
 * as `triangulateAndReproject` decides it without `options.includedCameras`.
 * For a reader that needs the solve's views (Temporal Smoothing's adaptive
 * method, `pose/temporal-smoothing.js`).
 */
export function cameraIncludedInSolves(name) {
    return _settingsHooks.isCameraTracked ? !!_settingsHooks.isCameraTracked(name) : true;
}

/** The reprojection error threshold (px) a solve uses without the option; 0 = off. */
export function solveReprojErrorThreshold() {
    var v = _settingsHooks.getTrackingThreshold ? _settingsHooks.getTrackingThreshold('reprojErrorThreshold') : 0;
    return v > 0 ? v : 0;
}

// ============================================
// Matrix utilities (minimal linear algebra)
// ============================================

/**
 * Matrix multiplication for arbitrary sized matrices.
 * A is m x n, B is n x p, result is m x p.
 * Matrices are stored as arrays of rows: A[i][j].
 *
 * @param {number[][]} A - m x n matrix
 * @param {number[][]} B - n x p matrix
 * @returns {number[][]} m x p result
 */
export function matMul(A, B) {
    const m = A.length;
    const n = A[0].length;
    const p = B[0].length;
    const C = [];
    for (let i = 0; i < m; i++) {
        C[i] = new Array(p).fill(0);
        for (let j = 0; j < p; j++) {
            let sum = 0;
            for (let k = 0; k < n; k++) {
                sum += A[i][k] * B[k][j];
            }
            C[i][j] = sum;
        }
    }
    return C;
}

/**
 * Transpose a matrix.
 * @param {number[][]} A - m x n matrix
 * @returns {number[][]} n x m transposed matrix
 */
export function matTranspose(A) {
    const m = A.length;
    const n = A[0].length;
    const T = [];
    for (let j = 0; j < n; j++) {
        T[j] = new Array(m);
        for (let i = 0; i < m; i++) {
            T[j][i] = A[i][j];
        }
    }
    return T;
}

// `jacobiEigen` lives in ./plane-fit.js, not here: `pose/plane-data.js` needs
// the least-squares plane fit built on it and must not import this module.
// That file depends only on ./pose-data.js, so a worker can still load it.
// Re-exported because every existing caller reads it from this module.

/**
 * For a 4x4 symmetric matrix M, find the eigenvector corresponding to the
 * smallest eigenvalue.
 *
 * @param {number[][]} M - 4x4 symmetric matrix
 * @returns {number[]} 4-element eigenvector (unit length)
 */
export function solveSmallestEigenvector4x4(M) {
    const result = jacobiEigen(M);
    const evals = result.eigenvalues;
    const evecs = result.eigenvectors;

    // Find index of smallest eigenvalue (by absolute value for numerical safety,
    // but since M = A^T A is positive semi-definite, eigenvalues are >= 0,
    // so smallest absolute value == smallest value)
    let minIdx = 0;
    let minVal = Math.abs(evals[0]);
    for (let i = 1; i < evals.length; i++) {
        if (Math.abs(evals[i]) < minVal) {
            minVal = Math.abs(evals[i]);
            minIdx = i;
        }
    }

    return evecs[minIdx];
}

/**
 * SVD-based null-space solver for the DLT system.
 *
 * Given a (2N x 4) matrix A, computes M = A^T * A (4x4 symmetric) and finds
 * the eigenvector of M corresponding to the smallest eigenvalue. This is
 * equivalent to the right singular vector of A for its smallest singular value.
 *
 * @param {number[][]} A - (2N x 4) matrix
 * @returns {number[]} 4-element vector in the null space of A
 */
export function svd3x4(A) {
    const AT = matTranspose(A);     // 4 x 2N
    const M = matMul(AT, A);       // 4 x 4
    return solveSmallestEigenvector4x4(M);
}

// ---------------------------------------------------------------------------
// Allocation-free DLT kernel (hot path: Track All, Triangulate All).
//
// `triangulatePointDLT` used to build A as an array of row arrays, then
// `matTranspose` + `matMul` (fresh arrays) and the generic `jacobiEigen`, which
// allocates four arrays per Givens rotation. Profiled on HardFight_1kModels that
// was ~5 s of an 8.6 s DLT Triangulate All and ~5 s of Track All, mostly
// allocation and GC. The kernel below builds the same A entries and the same
// k-ordered sums for M = AᵀA (starting from 0, as matMul does), so M is
// bit-identical to the one `svd3x4(A)` builds (`dltNormalMatrixFlat`).
//
// The null vector of M is then found by INVERSE ITERATION
// (`smallestEigvec4Inverse`), not by the Jacobi sweeps `svd3x4` uses. Jacobi
// was 23% of a whole Track All (15.1 s of 65 s on the 5-mouse, 8-camera,
// 108,000-frame recording, ~9M solves at ~1.7 µs — atan2/cos/sin for each of
// ~30 rotations); inverse iteration is ~0.35 µs. It is NOT bit-identical to
// Jacobi: on seven real recordings (228,956 frames) the two agree to under
// 1e-9 mm and Track All groups every frame identically, and inverse iteration
// is the MORE rotation-invariant of the two (see "Triangulation must not depend
// on where the origin is" in CLAUDE.md). Anything it cannot settle falls back
// to the Jacobi kernel, `smallestEigvec4Flat`, which is still bit-identical to
// `solveSmallestEigenvector4x4`. Pinned by tests/test-triangulation-kernels.mjs.
// ---------------------------------------------------------------------------
let _dltA = new Float64Array(8 * 4);
const _dltM = new Float64Array(16);
const _dltJA = new Float64Array(16);
const _dltJV = new Float64Array(16);
const _dltRowP = new Float64Array(4);
const _dltRowQ = new Float64Array(4);

/**
 * Smallest-eigenvalue eigenvector of the 4x4 symmetric `M` (flat, row-major),
 * written into `out[0..3]`. Bit-identical to
 * `solveSmallestEigenvector4x4(rows(M))` — the same Jacobi sweeps
 * (maxIter 100, tol 1e-12) as `jacobiEigen`. The DLT's fallback when
 * `smallestEigvec4Inverse` cannot settle.
 */
function smallestEigvec4Flat(M, out) {
    const maxIter = 100, tol = 1e-12, n = 4;
    const A = _dltJA, V = _dltJV, rowP = _dltRowP, rowQ = _dltRowQ;
    for (let i = 0; i < 16; i++) { A[i] = M[i]; V[i] = 0; }
    V[0] = 1; V[5] = 1; V[10] = 1; V[15] = 1;
    for (let iter = 0; iter < maxIter; iter++) {
        let offDiagNorm = 0;
        for (let i = 0; i < n; i++) {
            for (let j = i + 1; j < n; j++) {
                offDiagNorm += A[i * 4 + j] * A[i * 4 + j];
            }
        }
        offDiagNorm = Math.sqrt(2 * offDiagNorm);
        if (offDiagNorm < tol) break;
        for (let p = 0; p < n; p++) {
            for (let q = p + 1; q < n; q++) {
                if (Math.abs(A[p * 4 + q]) < tol * 1e-2) continue;
                const app = A[p * 4 + p];
                const aqq = A[q * 4 + q];
                const apq = A[p * 4 + q];
                let theta;
                if (Math.abs(app - aqq) < 1e-15) {
                    theta = Math.PI / 4;
                } else {
                    theta = 0.5 * Math.atan2(2 * apq, app - aqq);
                }
                const c = Math.cos(theta);
                const s = Math.sin(theta);
                for (let j = 0; j < n; j++) {
                    rowP[j] = c * A[p * 4 + j] + s * A[q * 4 + j];
                    rowQ[j] = -s * A[p * 4 + j] + c * A[q * 4 + j];
                }
                for (let j = 0; j < n; j++) {
                    A[p * 4 + j] = rowP[j];
                    A[q * 4 + j] = rowQ[j];
                }
                for (let i = 0; i < n; i++) {
                    rowP[i] = c * A[i * 4 + p] + s * A[i * 4 + q];
                    rowQ[i] = -s * A[i * 4 + p] + c * A[i * 4 + q];
                }
                for (let i = 0; i < n; i++) {
                    A[i * 4 + p] = rowP[i];
                    A[i * 4 + q] = rowQ[i];
                }
                for (let i = 0; i < n; i++) {
                    const vip = V[i * 4 + p];
                    const viq = V[i * 4 + q];
                    V[i * 4 + p] = c * vip + s * viq;
                    V[i * 4 + q] = -s * vip + c * viq;
                }
            }
        }
    }
    let minIdx = 0;
    let minVal = Math.abs(A[0]);
    for (let i = 1; i < n; i++) {
        if (Math.abs(A[i * 4 + i]) < minVal) {
            minVal = Math.abs(A[i * 4 + i]);
            minIdx = i;
        }
    }
    for (let j = 0; j < n; j++) out[j] = V[j * 4 + minIdx];
    return out;
}

/** Most inverse-iteration steps before `smallestEigvec4Inverse` hands over to Jacobi. */
const INVERSE_MAX_ITER = 50;
/**
 * Converged when no entry of the unit vector moves by more than this in one
 * step: ~4 roundings of a unit-length entry. Measured on realistic DLT systems
 * (8 cameras, 2 px noise): 4–5 steps; one view ~50 px off: 5–9; a 300 px
 * outlier or all-wild views converge slowly (their two smallest eigenvalues are
 * close, so the null vector is barely determined) and some reach
 * INVERSE_MAX_ITER, which is what the Jacobi fallback is for.
 */
const INVERSE_TOL = 1e-15;

/**
 * Smallest-eigenvalue eigenvector of the 4x4 symmetric positive semi-definite
 * `M` (flat, row-major, e.g. a DLT system's AᵀA), written into `out[0..3]` as a
 * unit vector, by inverse iteration: Cholesky-factor `M + δI` once, then solve
 * `(M + δI)·w = v` and normalize until `v` stops moving. The shift
 * `δ = 1e-15·trace(M)` lets an exactly singular M (noise-free observations)
 * factor, and changes no eigenvector — each step shrinks every other direction
 * by `(λmin + δ) / (λ + δ)`. `M + δI` is positive definite, so every step keeps
 * the sign of `v` and the convergence test needs no sign alignment.
 *
 * Falls back to the Jacobi kernel `smallestEigvec4Flat` — exactly today's
 * answer for those inputs — when M is not finite / not positive semi-definite
 * enough to factor, or the iteration has not settled after INVERSE_MAX_ITER
 * steps. The start vector is fixed, so the result is deterministic.
 */
function smallestEigvec4Inverse(M, out) {
    const tr = M[0] + M[5] + M[10] + M[15];
    if (!(tr > 0) || tr === Infinity) return smallestEigvec4Flat(M, out);
    const shift = tr * 1e-15;
    // Cholesky M + δI = L·Lᵀ, unrolled into locals: the same operations in the
    // same order as the row-by-row loop (lij is L[i][j]; each `−=` term in turn),
    // so the same bits, without a store and reload per entry. A non-positive
    // pivot anywhere means the Jacobi fallback, whichever pivot it is.
    let sum = M[0] + shift;
    if (!(sum > 0)) return smallestEigvec4Flat(M, out);       // also catches NaN
    const l00 = Math.sqrt(sum);
    const l10 = M[4] / l00;
    sum = M[5] + shift; sum -= l10 * l10;
    if (!(sum > 0)) return smallestEigvec4Flat(M, out);
    const l11 = Math.sqrt(sum);
    const l20 = M[8] / l00;
    sum = M[9]; sum -= l20 * l10;
    const l21 = sum / l11;
    sum = M[10] + shift; sum -= l20 * l20; sum -= l21 * l21;
    if (!(sum > 0)) return smallestEigvec4Flat(M, out);
    const l22 = Math.sqrt(sum);
    const l30 = M[12] / l00;
    sum = M[13]; sum -= l30 * l10;
    const l31 = sum / l11;
    sum = M[14]; sum -= l30 * l20; sum -= l31 * l21;
    const l32 = sum / l22;
    sum = M[15] + shift; sum -= l30 * l30; sum -= l31 * l31; sum -= l32 * l32;
    if (!(sum > 0)) return smallestEigvec4Flat(M, out);
    const l33 = Math.sqrt(sum);
    let v0 = 0.5, v1 = 0.5, v2 = 0.5, v3 = 0.5;
    for (let it = 0; it < INVERSE_MAX_ITER; it++) {
        // L·y = v (forward), then Lᵀ·w = y (back)
        const y0 = v0 / l00;
        const y1 = (v1 - l10 * y0) / l11;
        const y2 = (v2 - l20 * y0 - l21 * y1) / l22;
        const y3 = (v3 - l30 * y0 - l31 * y1 - l32 * y2) / l33;
        const w3 = y3 / l33;
        const w2 = (y2 - l32 * w3) / l22;
        const w1 = (y1 - l21 * w2 - l31 * w3) / l11;
        const w0 = (y0 - l10 * w1 - l20 * w2 - l30 * w3) / l00;
        const norm = Math.sqrt(w0 * w0 + w1 * w1 + w2 * w2 + w3 * w3);
        if (!(norm > 0) || norm === Infinity) return smallestEigvec4Flat(M, out);
        const a = w0 / norm, b = w1 / norm, c = w2 / norm, d = w3 / norm;
        const moved = Math.max(Math.abs(a - v0), Math.abs(b - v1), Math.abs(c - v2), Math.abs(d - v3));
        v0 = a; v1 = b; v2 = c; v3 = d;
        if (moved <= INVERSE_TOL) {
            out[0] = v0; out[1] = v1; out[2] = v2; out[3] = v3;
            return out;
        }
    }
    return smallestEigvec4Flat(M, out);
}

/**
 * One observation's two DLT rows, `x·(P·T)[2] − (P·T)[0]` at `A[o1..o1+3]` and
 * `y·(P·T)[2] − (P·T)[1]` at `A[o2..o2+3]`, with T the normalizing frame
 * `X = s·X' + c`. The one place these expressions are written, shared by
 * `dltNormalMatrixFlat` and `DltViewSystem` so the two cannot drift apart.
 */
function dltRowsInto(x, y, P, s, cx, cy, cz, A, o1, o2) {
    // Column 4 is row r of P·T's last entry:
    //   P[r][0]*cx + P[r][1]*cy + P[r][2]*cz + P[r][3]
    const p0w = P[0][0] * cx + P[0][1] * cy + P[0][2] * cz + P[0][3];
    const p1w = P[1][0] * cx + P[1][1] * cy + P[1][2] * cz + P[1][3];
    const p2w = P[2][0] * cx + P[2][1] * cy + P[2][2] * cz + P[2][3];
    A[o1] = s * (x * P[2][0] - P[0][0]);
    A[o1 + 1] = s * (x * P[2][1] - P[0][1]);
    A[o1 + 2] = s * (x * P[2][2] - P[0][2]);
    A[o1 + 3] = x * p2w - p0w;
    A[o2] = s * (y * P[2][0] - P[1][0]);
    A[o2 + 1] = s * (y * P[2][1] - P[1][1]);
    A[o2 + 2] = s * (y * P[2][2] - P[1][2]);
    A[o2 + 3] = y * p2w - p1w;
}

/**
 * M = AᵀA of the DLT system, into `_dltM`: the same A entries and the same
 * k-ordered sums as `matMul(matTranspose(A), A)`, so bit-identical to the M
 * `svd3x4(A)` builds. Only the upper triangle is summed; the lower one is a
 * copy, which is exact — each product is the same two factors, and IEEE 754
 * multiplication commutes. Arguments as for `dltHomogeneousFlat`.
 */
function dltNormalMatrixFlat(xs, ys, Ps, nObs, s, cx, cy, cz) {
    if (s === undefined) { s = 1; cx = 0; cy = 0; cz = 0; }
    const rows = nObs * 2;
    if (_dltA.length < rows * 4) _dltA = new Float64Array(rows * 4 * 2);
    const A = _dltA;
    for (let idx = 0; idx < nObs; idx++) {
        dltRowsInto(xs[idx], ys[idx], Ps[idx], s, cx, cy, cz, A, (2 * idx) * 4, (2 * idx + 1) * 4);
    }
    const M = _dltM;
    for (let i = 0; i < 4; i++) {
        for (let j = i; j < 4; j++) {
            let sum = 0;
            for (let k = 0; k < rows; k++) {
                sum += A[k * 4 + i] * A[k * 4 + j];
            }
            M[i * 4 + j] = sum;
            M[j * 4 + i] = sum;
        }
    }
    return M;
}

/**
 * DLT null vector for observations already gathered as rows: `xs[r], ys[r]`
 * with projection matrix `Ps[r]`, r < nObs. Writes the homogeneous 4-vector
 * into `out`. M = AᵀA is bit-identical to the one `svd3x4` builds
 * (`dltNormalMatrixFlat`); its null vector comes from `smallestEigvec4Inverse`.
 *
 * The unknown is a point in the NORMALIZED world frame `X = s·X' + c` (see the
 * note on `triangulatePointDLT`), so the rows are formed from `P·T` rather than
 * `P`. Omitting `s`/`cx`/`cy`/`cz` is the identity frame, which reproduces the
 * raw rows exactly — multiplying by 1 and adding 0 are exact in IEEE 754 — so
 * `__triangulationKernelsForTest`'s bit-identity of M against `svd3x4(A)`'s is
 * unaffected.
 */
function dltHomogeneousFlat(xs, ys, Ps, nObs, out, s, cx, cy, cz) {
    return smallestEigvec4Inverse(dltNormalMatrixFlat(xs, ys, Ps, nObs, s, cx, cy, cz), out);
}
const _dltXs = [], _dltYs = [], _dltPs = [];
const _dltOut = new Float64Array(4);


// ============================================
// Core triangulation
// ============================================

/**
 * The camera centre of a 3x4 projection matrix, or null if it is degenerate.
 *
 * `P = [M | p4]` and the centre is the null vector, `C = -M^-1 p4`. Used only
 * to build the normalizing frame below — nothing else reads it.
 * @private
 */
function cameraCentreFromP(P) {
    const a = P[0][0], b = P[0][1], c = P[0][2];
    const d = P[1][0], e = P[1][1], f = P[1][2];
    const g = P[2][0], h = P[2][1], i = P[2][2];
    const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if (!isFinite(det) || Math.abs(det) < 1e-12) return null;
    const x = P[0][3], y = P[1][3], z = P[2][3];
    const C = [
        -(((e * i - f * h) * x) + (-(b * i - c * h) * y) + ((b * f - c * e) * z)) / det,
        -((-(d * i - f * g) * x) + ((a * i - c * g) * y) + (-(a * f - c * d) * z)) / det,
        -(((d * h - e * g) * x) + (-(a * h - b * g) * y) + ((a * e - b * d) * z)) / det,
    ];
    return (isFinite(C[0]) && isFinite(C[1]) && isFinite(C[2])) ? C : null;
}

/**
 * Cache of normalizing frames, keyed on the caller's `projectionMatrices`
 * ARRAY. `triangulatePoints` passes the same array for every keypoint of a
 * group, so this computes one 3x3 inverse per camera per group rather than per
 * point. Weak, so a released camera set is collectable.
 * @private
 */
const _dltFrameCache = new WeakMap();

/**
 * The similarity that `triangulatePointDLT` solves in: centre on the camera
 * centroid, scale by their mean distance from it.
 *
 * Derived from the CAMERAS ONLY — never from the observations or the answer —
 * which is precisely what makes it transform covariantly with the world frame
 * and so makes the solve frame-invariant (see the note on the DLT itself).
 * @private
 */
function dltNormalizingFrame(projectionMatrices) {
    if (_dltFrameCache.has(projectionMatrices)) {
        return _dltFrameCache.get(projectionMatrices);
    }
    const centres = [];
    for (let i = 0; i < projectionMatrices.length; i++) {
        const P = projectionMatrices[i];
        if (!P) continue;
        const C = cameraCentreFromP(P);
        if (C) centres.push(C);
    }
    let frame = null;
    if (centres.length > 0) {
        let cx = 0, cy = 0, cz = 0;
        for (let i = 0; i < centres.length; i++) {
            cx += centres[i][0]; cy += centres[i][1]; cz += centres[i][2];
        }
        cx /= centres.length; cy /= centres.length; cz /= centres.length;
        let s = 0;
        for (let i = 0; i < centres.length; i++) {
            s += Math.hypot(centres[i][0] - cx, centres[i][1] - cy, centres[i][2] - cz);
        }
        s /= centres.length;
        if (!isFinite(s) || s < 1e-9) s = 1;          // coincident centres
        if (isFinite(cx) && isFinite(cy) && isFinite(cz)) frame = { cx, cy, cz, s };
    }
    _dltFrameCache.set(projectionMatrices, frame);
    return frame;
}

/**
 * Triangulate a single 3D point from 2+ 2D observations using DLT.
 *
 * DLT formulation: for each observation (x_i, y_i) and projection matrix P_i,
 * we form two equations:
 *   x_i * P_i[2] - P_i[0] = 0   (row of A)
 *   y_i * P_i[2] - P_i[1] = 0   (row of A)
 *
 * The system Ax = 0 is solved via SVD (smallest right singular vector).
 * The solution x is a homogeneous 4-vector; we convert to 3D by dividing
 * by the last component.
 *
 * ## IT IS SOLVED IN A NORMALIZED WORLD FRAME, AND THAT IS LOAD-BEARING
 *
 * DLT minimizes an ALGEBRAIC error, and `‖x‖ = 1` on a HOMOGENEOUS 4-vector is
 * not a geometric constraint: it weights the direction part `(X,Y,Z)` against
 * the scale part `W`, so moving the world origin re-weights the cost and moves
 * the minimizer. Solving in the raw calibration frame therefore made this
 * function depend on WHERE THE ORIGIN HAPPENS TO BE — and
 * `Set as New Calibration`, whose whole contract is that it re-expresses the
 * world and changes no geometry, moved it by ~1.2 m. Measured on a real
 * 6-camera session: identical 2D triangulated 0.26 mm apart at the median but
 * 17 mm at p99 and metres in the tail, and because `CrossViewTracker` scores
 * its cross-view association against exactly these points (`_retriangulate`),
 * 21% of frames came out grouped DIFFERENTLY — three times worse by
 * reprojection — purely from swapping the calibration file.
 *
 * So the system is built in a frame derived from the CAMERAS: origin at their
 * centroid, unit = their mean distance from it (`dltNormalizingFrame`). Under
 * a rigid change of world frame `X' = R(X - o)` the camera centres move with
 * everything else, so that frame moves with them, and the normalized `A`
 * differs only by `diag(Rᵀ, 1)` on its columns — an ORTHOGONAL factor, which
 * leaves `‖x‖ = 1` alone. The null vector therefore maps exactly, and the
 * answer is exactly the rigidly-transformed answer. Scaling is the same
 * argument plus ordinary conditioning (Hartley).
 *
 * The frame must depend on the cameras ALONE. Deriving it from the
 * observations, or from a first-pass answer, would make it depend on the very
 * thing being solved for and the invariance argument collapses.
 *
 * If no camera centre can be recovered (degenerate projection matrices) this
 * falls back to solving in the raw frame, which is the old behaviour — a worse
 * answer is better than no answer.
 *
 * @param {(number[]|null)[]} observations - 2D points [[x1,y1], [x2,y2], ...]
 *   null entries mean the point is not visible in that camera.
 * @param {number[][][]} projectionMatrices - 3x4 projection matrices [P1, P2, ...]
 *   One per camera, same ordering as observations.
 * @returns {number[]|null} [X, Y, Z] triangulated point, or null if < 2 valid observations
 */
export function triangulatePointDLT(observations, projectionMatrices) {
    // Collect valid observation indices
    const validIndices = [];
    for (let i = 0; i < observations.length; i++) {
        if (observations[i] != null && projectionMatrices[i] != null) {
            validIndices.push(i);
        }
    }

    if (validIndices.length < 2) {
        return null;
    }

    // The camera-derived similarity this is solved in (see the note above).
    // Null only when no projection matrix yields a centre, in which case the
    // frame is the identity and this is the original raw-frame solve.
    const nf = dltNormalizingFrame(projectionMatrices);
    const s = nf ? nf.s : 1;
    const cx = nf ? nf.cx : 0, cy = nf ? nf.cy : 0, cz = nf ? nf.cz : 0;

    // Rows of A (2 per observation: x·P[2] − P[0], y·P[2] − P[1], taken through
    // the normalizing frame) and its null vector, via the allocation-free
    // kernel — the same M = AᵀA as `svd3x4(A)`, solved by inverse iteration
    // (see `dltHomogeneousFlat`).
    for (let idx = 0; idx < validIndices.length; idx++) {
        const i = validIndices[idx];
        _dltXs[idx] = observations[i][0];
        _dltYs[idx] = observations[i][1];
        _dltPs[idx] = projectionMatrices[i];
    }
    const xHomog = dltHomogeneousFlat(
        _dltXs, _dltYs, _dltPs, validIndices.length, _dltOut, s, cx, cy, cz);
    _dltPs.length = 0;   // don't pin projection matrices between calls

    // Convert from homogeneous coordinates
    const w = xHomog[3];
    if (Math.abs(w) < 1e-10) {
        // Point at infinity or degenerate case
        return null;
    }

    // Back out of the normalized frame: X = s·X' + c
    return [
        s * (xHomog[0] / w) + cx,
        s * (xHomog[1] / w) + cy,
        s * (xHomog[2] / w) + cz,
    ];
}

/**
 * Triangulate multiple keypoints from multi-view observations.
 *
 * Returns the flat `points3d` representation (see `pose-data.js`): a
 * `Float64Array(3 * nKeypoints)` where an un-triangulable keypoint is an
 * all-NaN triple rather than a `null` row.
 *
 * @param {(number[]|null)[][]} allObservations - Array of arrays, one per keypoint.
 *   allObservations[k] = [[x1,y1], [x2,y2], ...] or [null, [x2,y2], ...]
 *   (null means the keypoint is not visible in that camera)
 * @param {number[][][]} projectionMatrices - [P1, P2, ...] one per camera
 * @returns {Float64Array} Flat [X,Y,Z] per keypoint; all-NaN where untriangulable
 */
export function triangulatePoints(allObservations, projectionMatrices) {
    const results = makePoints3d(allObservations.length);
    for (let k = 0; k < allObservations.length; k++) {
        setPoint3d(results, k, triangulatePointDLT(allObservations[k], projectionMatrices));
    }
    return results;
}

/**
 * Clear (to all-NaN) each keypoint of `points3d` that is behind EVERY camera
 * whose observation solved it, and return `points3d`.
 *
 * DLT is linear in homogeneous coordinates, so it cannot tell a point in front
 * of a camera from its mirror image behind it: both satisfy x ≅ P·X. When two
 * rays diverge (one view on the wrong animal or the wrong tail), their
 * "intersection" is behind both cameras — metres to kilometres from the
 * animal — and it reprojects onto the detections, so it can even pass the
 * reprojection-error threshold. No real point is there. A point behind only
 * SOME of its cameras is kept: on the 5 held-out SLAP sessions of 2022-10-07
 * that rule refused everyday keypoints too, while this one refused only
 * keypoints more than 1 m off (8 cameras with the 12 px threshold: RMSE 75.5 →
 * 29.9 mm, worst 18.5 → 3.2 m; 4 cameras, no threshold: worst 920 → 39 m),
 * and none of the 79,970 within 1 m changed.
 *
 * Depth in a view is sign(det M)·(P[2]·X), M = P's left 3×3, so it holds for
 * any scaling of P. A camera whose P is degenerate (det M = 0 or not finite)
 * cannot say, and counts as "in front".
 *
 * @param {Float64Array} points3d - Flat [X,Y,Z] per keypoint (all-NaN = none); edited in place
 * @param {(number[]|null)[][]} allObservations - per keypoint, per camera; null = not used
 * @param {number[][][]} projectionMatrices - one 3x4 P per camera
 * @returns {Float64Array} `points3d`
 */
export function clearPointsBehindEveryView(points3d, allObservations, projectionMatrices) {
    const signs = new Float64Array(projectionMatrices.length);
    for (let c = 0; c < projectionMatrices.length; c++) {
        const P = projectionMatrices[c];
        if (!P) continue;
        const det = P[0][0] * (P[1][1] * P[2][2] - P[1][2] * P[2][1])
            - P[0][1] * (P[1][0] * P[2][2] - P[1][2] * P[2][0])
            + P[0][2] * (P[1][0] * P[2][1] - P[1][1] * P[2][0]);
        signs[c] = (det !== 0 && isFinite(det)) ? Math.sign(det) : 0;
    }
    const X = [0, 0, 0];
    for (let k = 0; k < allObservations.length; k++) {
        if (!readPoint3d(points3d, k, X)) continue;
        const obs = allObservations[k];
        let used = 0, inFront = false;
        for (let c = 0; c < obs.length && !inFront; c++) {
            const P = projectionMatrices[c];
            if (obs[c] == null || !P) continue;
            used++;
            if (signs[c] === 0) { inFront = true; break; }
            const w = P[2][0] * X[0] + P[2][1] * X[1] + P[2][2] * X[2] + P[2][3];
            if (!(w * signs[c] <= 0)) inFront = true;
        }
        if (used >= 2 && !inFront) clearPoint3d(points3d, k);
    }
    return points3d;
}

/**
 * One keypoint's DLT system, kept so it can be solved again on many SUBSETS of
 * its views — the tracker's reprojection check (`checkedPoints3d` in
 * `pose/cross-view-tracker.js`) leaves one view out at a time, up to V solves
 * per round. `dltNormalMatrixFlat` forms each M entry as the products
 * A[k][i]·A[k][j] summed over the rows k in order, and a subset's M is the same
 * products over fewer rows. So `prepare` forms each view's two rows (the same
 * expressions, in the same frame — `dltNormalizingFrame` of the SAME
 * `projectionMatrices` array, so of every camera, left out or not) and their
 * ten upper-triangle products ONCE, and `solve` only adds them up.
 *
 * `solve(use, out)` is therefore BIT-IDENTICAL to `triangulatePointDLT` on the
 * observations with every view `!use[v]` nulled — not merely close: the same
 * doubles added in the same order are the same sum, and the null vector and
 * the dehomogenization are the same code. Subtracting a view's products from
 * the full M would be cheaper and is NOT identical (the rounding differs).
 * Pinned by tests/test-triangulation-kernels.mjs.
 */
export class DltViewSystem {
    constructor() {
        this.nViews = 0;
        this.prods = new Float64Array(20 * 8);   // per view: row 2v's 10 products, then row 2v+1's
        this.valid = new Uint8Array(8);          // observation AND projection matrix present
        this.s = 1; this.cx = 0; this.cy = 0; this.cz = 0;
    }

    /** Form the rows of `observations[v]` through `projectionMatrices[v]` for every view. */
    prepare(observations, projectionMatrices) {
        const V = observations.length;
        if (this.valid.length < V) {
            this.valid = new Uint8Array(2 * V);
            this.prods = new Float64Array(40 * V);
        }
        this.nViews = V;
        const nf = dltNormalizingFrame(projectionMatrices);
        const s = nf ? nf.s : 1;
        const cx = nf ? nf.cx : 0, cy = nf ? nf.cy : 0, cz = nf ? nf.cz : 0;
        this.s = s; this.cx = cx; this.cy = cy; this.cz = cz;
        const A = _dltA, p = this.prods;
        for (let v = 0; v < V; v++) {
            const o = observations[v], P = projectionMatrices[v];
            this.valid[v] = (o != null && P != null) ? 1 : 0;
            if (!this.valid[v]) continue;
            dltRowsInto(o[0], o[1], P, s, cx, cy, cz, A, 0, 4);
            for (let r = 0; r < 2; r++) {
                const a = r * 4, q = 20 * v + 10 * r;
                p[q] = A[a] * A[a];         p[q + 1] = A[a] * A[a + 1];
                p[q + 2] = A[a] * A[a + 2]; p[q + 3] = A[a] * A[a + 3];
                p[q + 4] = A[a + 1] * A[a + 1]; p[q + 5] = A[a + 1] * A[a + 2];
                p[q + 6] = A[a + 1] * A[a + 3]; p[q + 7] = A[a + 2] * A[a + 2];
                p[q + 8] = A[a + 2] * A[a + 3]; p[q + 9] = A[a + 3] * A[a + 3];
            }
        }
        return this;
    }

    /**
     * Triangulate from the views with `use[v]` set (and an observation), into
     * `out[0..2]`. Returns false where `triangulatePointDLT` returns null:
     * fewer than two such views, or a point at infinity.
     */
    solve(use, out) {
        const p = this.prods, valid = this.valid;
        let m00 = 0, m01 = 0, m02 = 0, m03 = 0, m11 = 0, m12 = 0, m13 = 0, m22 = 0, m23 = 0, m33 = 0;
        let n = 0;
        for (let v = 0; v < this.nViews; v++) {
            if (!valid[v] || !use[v]) continue;
            n++;
            // row 2v, then row 2v+1 — the k order `dltNormalMatrixFlat` sums in
            for (let q = 20 * v, end = q + 20; q < end; q += 10) {
                m00 += p[q]; m01 += p[q + 1]; m02 += p[q + 2]; m03 += p[q + 3];
                m11 += p[q + 4]; m12 += p[q + 5]; m13 += p[q + 6];
                m22 += p[q + 7]; m23 += p[q + 8]; m33 += p[q + 9];
            }
        }
        if (n < 2) return false;
        const M = _dltM;
        M[0] = m00; M[1] = m01; M[2] = m02; M[3] = m03;
        M[4] = m01; M[5] = m11; M[6] = m12; M[7] = m13;
        M[8] = m02; M[9] = m12; M[10] = m22; M[11] = m23;
        M[12] = m03; M[13] = m13; M[14] = m23; M[15] = m33;
        const xHomog = smallestEigvec4Inverse(M, _dltOut);
        // From here on exactly `triangulatePointDLT`'s tail.
        const w = xHomog[3];
        if (Math.abs(w) < 1e-10) return false;
        const s = this.s;
        out[0] = s * (xHomog[0] / w) + this.cx;
        out[1] = s * (xHomog[1] / w) + this.cy;
        out[2] = s * (xHomog[2] / w) + this.cz;
        return true;
    }
}


// ============================================
// Point refinement ("bundle adjustment", cameras fixed)
// ============================================
//
// This is the *point* stage, and it deliberately mirrors aniposelib's
// `CameraGroup.optim_points` — which is what sleap-anipose actually runs for
// pose triangulation (`sleap_anipose.triangulate` → `triangulate_optim` →
// `optim_points`). There, as here, the cameras are held FIXED and only the 3D
// structure moves, so each keypoint is independent and the solve is a
// 3-parameter non-linear least squares per point, initialized from DLT.
//
// ## LUCID DOES NON-LINEAR TRIANGULATION ONLY. CAMERAS ARE NEVER REFINED.
//
// This is a scope decision, not a missing feature — do not "complete" it by
// re-adding joint camera+structure bundle adjustment. aniposelib's true joint
// solve is `bundle_adjust_iter`, and that is its *calibration* path: it belongs
// where calibration is produced (sleap-anipose / `slap-calibrate`, on a
// checkerboard), not in an annotation GUI. LUCID CONSUMES a calibration; it is
// not a calibration tool. Reasons this stays out:
//
//   * The calibration is an INPUT the user is entitled to trust. Silently
//     mutating extrinsics under an annotation session means the 3D a user
//     labelled against yesterday is not the 3D they get today, and every
//     already-triangulated frame in the project becomes inconsistent with the
//     new rig unless the whole project is re-solved.
//   * Metric SCALE is unobservable from images alone — a uniform similarity
//     transform of cameras plus structure reprojects identically. aniposelib only
//     escapes this because it bundle-adjusts on a rigid board and carries an
//     `errors_obj` term (weighted 2/board_square_length) that supplies the
//     reference. Animal keypoints have no such model, so a joint solve here can
//     drive reprojection error down while the geometry drifts, and it cannot fix
//     a scale error no matter how good it looks. A previous implementation had to
//     pin camera 0 and renormalize the camera-0-to-camera-1 baseline after every
//     step purely to keep the normal equations from being rank-deficient by 7.
//   * Reprojection error would then stop being a diagnostic. It is currently the
//     signal a user reads to spot a bad label or a bad calibration; if the solver
//     is free to move the cameras, low error no longer distinguishes "good
//     labels" from "cameras bent to fit bad labels".
//
// The label "Refined" ("Ref") in the UI (and `triangulationMethodLabel`) refers
// to THIS point stage, cameras fixed. It was previously called "Bundle
// Adjustment" after anipose/SLEAP's term for `optim_points`, but that name
// wrongly implied camera refinement; only the display name changed, the method
// key is still `'ba'` everywhere in code and in the saved `.slp`.
//
// DLT minimizes an *algebraic* error; this minimizes the true pixel error.
// Three properties matter, and all three were wrong before issue #113:
//
//   1. RESIDUAL SPACE. Residuals are formed in the camera's **native
//      (distorted) pixel space** — the space the detections live in, the space
//      the noise is i.i.d. in, and the space `triangulateAndReproject` reports
//      `meanError` in. aniposelib does the same: its `_error_fun_triangulation`
//      compares raw 2D against `cam.project(p3d)`, and `Camera.project` applies
//      distortion. Previously the objective was formed against *undistorted*
//      observations with an ideal pinhole projection, so BA minimized one thing
//      and the UI displayed another; with realistic radial distortion the
//      displayed error rose on 40% of instance groups.
//
//   2. ROBUST LOSS. A plain squared loss is dominated by the single worst view,
//      so one bad detection drags the 3D point toward itself. We use the same
//      soft-L1 (pseudo-Huber) loss aniposelib uses, with the same default
//      scale (`reproj_error_threshold = 15` px), applied via IRLS inside the
//      Levenberg–Marquardt normal equations.
//
//   3. MONOTONICITY ON THE REPORTED METRIC. A refinement seeded from DLT must
//      never look worse than DLT. That cannot be guaranteed by the optimizer
//      alone: the robust loss and the reported mean-of-Euclidean-distances are
//      different functions, and a step that lowers either one can raise the
//      other. So the accepted step is verified against the *reported* metric
//      and backtracked toward the DLT seed until it is non-worsening. If no
//      fraction of the step passes, the DLT point is returned unchanged. This
//      makes "BA is never worse than DLT" true by construction rather than by
//      hope.
//
// NOT changed by #113: the Levenberg–Marquardt ladder itself. It was measured
// strictly monotone in its own objective (0/3000 sum-of-squares increases) and
// converged to the local optimum (0/4000 trials left a >1e-6 relative cost gap
// versus a 500-iteration/tol=1e-16 solve). It was never the bug.

/**
 * Default soft-L1 scale, in pixels. Residuals below this are treated as inliers
 * (quadratic); beyond it the loss grows linearly. Matches aniposelib's
 * `reproj_error_threshold=15` default for `optim_points` (which sleap-anipose's
 * `slap-triangulate` re-exposes as `--reproj_error_threshold 15.0`).
 */
export const BA_ROBUST_SCALE_PX = 15;

/**
 * How many times deeper than its DLT seed Refined may put a point, in each
 * camera that sees the seed (see "Where Refined may go" in
 * {@link triangulatePointBA}).
 */
export const BA_MAX_DEPTH_GROWTH = 4;

/**
 * Cache of each camera's distortion fold, keyed on the Camera object and
 * re-derived whenever its `dist` values change.
 * @private
 */
const _foldCache = new WeakMap();

/**
 * The squared normalized radius r² at which a camera's radial distortion
 * folds back: the first positive root of d(r·radial)/dr = 1 + 3k1 r² +
 * 5k2 r⁴ + 7k3 r⁶ (tangential terms ignored; they are tiny next to it).
 * Beyond it a ray further off-axis lands CLOSER to the image centre, so a
 * point far outside the field of view can project onto any detection.
 * Infinity when the radial term never folds (no or pincushion distortion).
 * @private
 */
function _distortionFoldR2(camera) {
    const d = camera && camera.dist;
    if (!d) return Infinity;
    const k1 = d[0] || 0, k2 = d[1] || 0, k3 = d.length > 4 ? (d[4] || 0) : 0;
    const hit = _foldCache.get(camera);
    if (hit && hit.k1 === k1 && hit.k2 === k2 && hit.k3 === k3) return hit.u;
    const f = function (u) { return 1 + 3 * k1 * u + 5 * k2 * u * u + 7 * k3 * u * u * u; };
    let u = Infinity;
    if (k1 < 0 || k2 < 0 || k3 < 0) {
        // Bracket the first sign change on a geometric grid, then bisect.
        let lo = 0, hi = 1e-4;
        while (hi < 1e8 && f(hi) > 0) { lo = hi; hi *= 1.5; }
        if (hi < 1e8) {
            for (let it = 0; it < 80; it++) {
                const mid = 0.5 * (lo + hi);
                if (f(mid) > 0) lo = mid; else hi = mid;
            }
            u = lo;
        }
    }
    _foldCache.set(camera, { k1: k1, k2: k2, k3: k3, u: u });
    return u;
}

/**
 * Jacobian of the Brown–Conrady distortion map with respect to the ideal
 * (pinhole) pixel coordinates — i.e. d(distorted u, v) / d(ideal u, v).
 *
 * `Camera.distortPoint` computes, with x = (u - cx)/fx and y = (v - cy)/fy:
 *   radial = 1 + k1 r² + k2 r⁴ + k3 r⁶
 *   xd = x·radial + 2 p1 x y + p2 (r² + 2x²)
 *   yd = y·radial + p1 (r² + 2y²) + 2 p2 x y
 *   ud = xd·fx + cx,  vd = yd·fy + cy
 * The fx/fy cancel on the diagonal and cross over on the off-diagonal.
 *
 * @param {Camera} camera
 * @param {number[]} ideal - [u, v] ideal (undistorted) pixel coordinates
 * @returns {number[][]|null} 2x2 [[du'/du, du'/dv], [dv'/du, dv'/dv]],
 *   or null when the camera has no distortion (caller should use identity).
 */
function distortJacobian(camera, ideal) {
    const d = camera && camera.dist;
    if (!d || (d[0] === 0 && d[1] === 0 && d[2] === 0 && d[3] === 0 &&
               (d.length < 5 || d[4] === 0))) {
        return null;
    }
    const K = camera.matrix;
    const fx = K[0][0], fy = K[1][1], cx = K[0][2], cy = K[1][2];
    const k1 = d[0], k2 = d[1], p1 = d[2], p2 = d[3], k3 = d.length > 4 ? d[4] : 0;

    const x = (ideal[0] - cx) / fx;
    const y = (ideal[1] - cy) / fy;
    const r2 = x * x + y * y;
    const radial = 1 + k1 * r2 + k2 * r2 * r2 + k3 * r2 * r2 * r2;
    // g = d(radial)/d(r²); d(radial)/dx = 2gx, d(radial)/dy = 2gy.
    const g = k1 + 2 * k2 * r2 + 3 * k3 * r2 * r2;

    const dxd_dx = radial + 2 * g * x * x + 2 * p1 * y + 6 * p2 * x;
    const dxd_dy = 2 * g * x * y + 2 * p1 * x + 2 * p2 * y;
    const dyd_dx = dxd_dy;   // symmetric for this model
    const dyd_dy = radial + 2 * g * y * y + 6 * p1 * y + 2 * p2 * x;

    return [
        [dxd_dx, (fx / fy) * dxd_dy],
        [(fy / fx) * dyd_dx, dyd_dy]
    ];
}

/**
 * Project a 3D point into a camera's **native (distorted)** pixel space and
 * return the Jacobian with respect to the 3D point. This is the residual model
 * the point refinement uses, so that it optimizes the same quantity
 * `triangulateAndReproject` reports.
 *
 * @param {number[]} point - [X, Y, Z]
 * @param {Camera} camera - needs .projectionMatrix, and .dist/.matrix for distortion
 * @returns {{u:number, v:number, Ju:number[], Jv:number[]}|null}
 */
function projectAndJacobianCamera(point, camera) {
    const pr = projectAndJacobian(point, camera.projectionMatrix);
    if (pr == null) return null;
    const D = distortJacobian(camera, [pr.u, pr.v]);
    if (D == null) return pr;   // distortion-free: ideal projection is native
    const dp = camera.distortPoint([pr.u, pr.v]);
    // Chain rule: J_native = D (2x2) · J_ideal (2x3)
    return {
        u: dp[0],
        v: dp[1],
        Ju: [
            D[0][0] * pr.Ju[0] + D[0][1] * pr.Jv[0],
            D[0][0] * pr.Ju[1] + D[0][1] * pr.Jv[1],
            D[0][0] * pr.Ju[2] + D[0][1] * pr.Jv[2]
        ],
        Jv: [
            D[1][0] * pr.Ju[0] + D[1][1] * pr.Jv[0],
            D[1][0] * pr.Ju[1] + D[1][1] * pr.Jv[1],
            D[1][0] * pr.Ju[2] + D[1][1] * pr.Jv[2]
        ]
    };
}

/**
 * Project a 3D point through a 3x4 projection matrix and compute the Jacobian
 * of the projected (u, v) with respect to the 3D point (X, Y, Z).
 *
 * @param {number[]} point - [X, Y, Z]
 * @param {number[][]} P - 3x4 projection matrix
 * @returns {{u:number, v:number, Ju:number[], Jv:number[]}|null}
 *   u, v: projected pixel coordinates.
 *   Ju: [du/dX, du/dY, du/dZ], Jv: [dv/dX, dv/dY, dv/dZ].
 *   null if the point is on/behind the principal plane (degenerate).
 */
function projectAndJacobian(point, P) {
    const X = point[0], Y = point[1], Z = point[2];
    const nu = P[0][0] * X + P[0][1] * Y + P[0][2] * Z + P[0][3];
    const nv = P[1][0] * X + P[1][1] * Y + P[1][2] * Z + P[1][3];
    const den = P[2][0] * X + P[2][1] * Y + P[2][2] * Z + P[2][3];
    if (Math.abs(den) < 1e-12) return null;

    const u = nu / den;
    const v = nv / den;

    // d(u)/d(Xj) = (P0j - u*P2j) / den ; d(v)/d(Xj) = (P1j - v*P2j) / den
    const Ju = [
        (P[0][0] - u * P[2][0]) / den,
        (P[0][1] - u * P[2][1]) / den,
        (P[0][2] - u * P[2][2]) / den
    ];
    const Jv = [
        (P[1][0] - v * P[2][0]) / den,
        (P[1][1] - v * P[2][1]) / den,
        (P[1][2] - v * P[2][2]) / den
    ];
    return { u: u, v: v, Ju: Ju, Jv: Jv };
}

// ---------------------------------------------------------------------------
// Allocation-free projection for the refinement inner loop.
//
// `triangulatePointBA` projects every view on every cost evaluation and LM
// step. Through `projectAndJacobianCamera` each projection allocated a result
// object, Ju/Jv arrays (twice), the 2x2 distortion Jacobian, an [u, v] pair for
// `distortJacobian` and another from `Camera.distortPoint` — ~11.6 s of GC in an
// 80 s Refined Triangulate All on HardFight_1kModels. These write into a
// caller-owned scratch `out = {u, v, Ju: Float64Array(3), Jv: Float64Array(3)}`
// instead, with the SAME expressions as `projectAndJacobian`,
// `distortJacobian` and `Camera.distortPoint` (including their differing
// association of r²·r² vs r⁴), so results are bit-identical. The originals
// stay for the other callers.
// ---------------------------------------------------------------------------
function _projectAndJacobianInto(point, P, out) {
    const X = point[0], Y = point[1], Z = point[2];
    const nu = P[0][0] * X + P[0][1] * Y + P[0][2] * Z + P[0][3];
    const nv = P[1][0] * X + P[1][1] * Y + P[1][2] * Z + P[1][3];
    const den = P[2][0] * X + P[2][1] * Y + P[2][2] * Z + P[2][3];
    if (Math.abs(den) < 1e-12) return null;
    const u = nu / den;
    const v = nv / den;
    out.u = u;
    out.v = v;
    out.Ju[0] = (P[0][0] - u * P[2][0]) / den;
    out.Ju[1] = (P[0][1] - u * P[2][1]) / den;
    out.Ju[2] = (P[0][2] - u * P[2][2]) / den;
    out.Jv[0] = (P[1][0] - v * P[2][0]) / den;
    out.Jv[1] = (P[1][1] - v * P[2][1]) / den;
    out.Jv[2] = (P[1][2] - v * P[2][2]) / den;
    return out;
}

function _projectAndJacobianCameraInto(point, camera, out) {
    if (_projectAndJacobianInto(point, camera.projectionMatrix, out) == null) return null;
    const d = camera && camera.dist;
    if (!d || (d[0] === 0 && d[1] === 0 && d[2] === 0 && d[3] === 0 &&
               (d.length < 5 || d[4] === 0))) {
        return out;   // distortion-free: ideal projection is native
    }
    const K = camera.matrix;
    const fx = K[0][0], fy = K[1][1], cx = K[0][2], cy = K[1][2];
    const k1 = d[0], k2 = d[1], p1 = d[2], p2 = d[3], k3 = d.length > 4 ? d[4] : 0;
    const iu = out.u, iv = out.v;

    // distortJacobian(camera, [iu, iv])
    const x = (iu - cx) / fx;
    const y = (iv - cy) / fy;
    const r2 = x * x + y * y;
    const radialJ = 1 + k1 * r2 + k2 * r2 * r2 + k3 * r2 * r2 * r2;
    const g = k1 + 2 * k2 * r2 + 3 * k3 * r2 * r2;
    const dxd_dx = radialJ + 2 * g * x * x + 2 * p1 * y + 6 * p2 * x;
    const dxd_dy = 2 * g * x * y + 2 * p1 * x + 2 * p2 * y;
    const dyd_dx = dxd_dy;
    const dyd_dy = radialJ + 2 * g * y * y + 6 * p1 * y + 2 * p2 * x;
    const D00 = dxd_dx, D01 = (fx / fy) * dxd_dy;
    const D10 = (fy / fx) * dyd_dx, D11 = dyd_dy;

    // camera.distortPoint([iu, iv]) — note r4 / r6 here, as in Camera.
    const r4 = r2 * r2;
    const r6 = r4 * r2;
    const radial = 1 + k1 * r2 + k2 * r4 + k3 * r6;
    const xd = x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x);
    const yd = y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y;

    const Ju0 = out.Ju[0], Ju1 = out.Ju[1], Ju2 = out.Ju[2];
    const Jv0 = out.Jv[0], Jv1 = out.Jv[1], Jv2 = out.Jv[2];
    out.u = xd * fx + cx;
    out.v = yd * fy + cy;
    out.Ju[0] = D00 * Ju0 + D01 * Jv0;
    out.Ju[1] = D00 * Ju1 + D01 * Jv1;
    out.Ju[2] = D00 * Ju2 + D01 * Jv2;
    out.Jv[0] = D10 * Ju0 + D11 * Jv0;
    out.Jv[1] = D10 * Ju1 + D11 * Jv1;
    out.Jv[2] = D10 * Ju2 + D11 * Jv2;
    return out;
}

/**
 * Project `point` into `camera`'s native (distorted) pixels and write the
 * Jacobian with respect to the point into caller-owned
 * `out = {u, v, Ju: Float64Array(3), Jv: Float64Array(3)}`, allocation-free
 * (the refinement's kernel). For the adaptive smoothing's point covariance
 * (`pose/adaptive-temporal-averaging.js`).
 * @returns {Object|null} `out`, or null when the point is on the camera's
 *   principal plane
 */
export function projectAndJacobianCameraInto(point, camera, out) {
    return _projectAndJacobianCameraInto(point, camera, out);
}

/**
 * Refine a single 3D point across all views via Levenberg–Marquardt with a
 * soft-L1 robust loss, guaranteed never to worsen the reported reprojection
 * error relative to its initialization (issue #113).
 *
 * ### Residual space
 * When `options.cameras` is supplied, `observations` are the **raw, native
 * (still-distorted)** 2D detections and residuals are formed against
 * `distort(P·X)` — the same space `triangulateAndReproject` reports errors in,
 * and the same convention aniposelib uses. Without `options.cameras` the legacy
 * behavior applies: `observations` are assumed already undistorted and
 * residuals are formed against the ideal pinhole projection `P·X`.
 *
 * ### Robust loss
 * Soft-L1 (pseudo-Huber) on each view's squared residual norm s:
 *   ρ(s) = 2 f² (√(1 + s/f²) − 1),  IRLS weight w = ρ'(s) = 1/√(1 + s/f²)
 * with f = `options.robustScale` (default {@link BA_ROBUST_SCALE_PX} = 15 px,
 * aniposelib's `reproj_error_threshold`). Pass `robustScale: Infinity` for a
 * plain squared loss.
 *
 * ### Two phases, then a guard
 * Phase 1 minimizes the robust loss above. Phase 2 ("polish", on by default)
 * then minimizes Σ‖rᵢ‖ — which *is* the reported mean reprojection error up to
 * a constant factor — seeded from whichever of {DLT init, phase-1 result} scores
 * better on it. Since each LM run is monotone in its own loss, phase 2 makes
 * "never worse than DLT" structural. A final backtracking guard covers the
 * residual cases (polish disabled, degenerate views), falling back to the
 * initialization if no fraction of the step is non-worsening. Only the
 * native-space metric is guarded; see the guard's own comment for why.
 *
 * ### Where Refined may go
 * Every step stays where the camera model means something, and near the seed.
 * The first two hold in each used view where the seed itself satisfies them:
 * - **in front of the camera.** Behind a camera, P·X still yields a
 *   pixel — the mirror image — so the pixel error alone can pull a point
 *   there;
 * - **inside the camera's distortion fold** ({@link _distortionFoldR2}).
 *   With barrel distortion (k1 < 0) a ray far enough off-axis projects back
 *   into the image, so a point tens of metres away can fit a stray detection;
 * - **at most {@link BA_MAX_DEPTH_GROWTH} × the seed's depth.** When the
 *   views disagree — one on the wrong animal or the wrong tail — two nearly
 *   parallel rays can "meet" tens of metres away, and the pixel error there
 *   really is lower, so no pixel test can refuse it. Refined is a local
 *   refinement of DLT; a point four times deeper is a different answer.
 *   (A cap on the step instead clipped real rescues: a DLT seed dragged
 *   toward a camera by one stray view, pulled back by more than its depth.)
 * A view the seed is behind (or folded in) is left free: it is usually the
 * stray view that dragged DLT there, and Refined is what pulls the point
 * back. A seed with no such view (DLT behind both cameras of two diverging
 * rays) is refined freely and kept only if it ends in front of and unfolded
 * in every used view; otherwise DLT's answer is returned — or null when the
 * seed is behind every camera that sees it, since no real point is there.
 * Each is a half-space or a cone per view, so the region is convex and holds
 * the seed. On the 5 held-out SLAP sessions of 2022-10-07 (8 cameras, 79,970
 * keypoints) Refined used to move one keypoint from 8.6 m to 351 m off (behind
 * a camera, past six folds) and another from 2.2 m to 36 m; with these rules
 * only 3 of the keypoints it had put within 50 mm of the truth change
 * (tests/test-refined-far-points.mjs has both real cases).
 *
 * @param {(number[]|null)[]} observations - 2D points [[x1,y1], ...],
 *   null where the point is not visible in that camera. Raw/native when
 *   `options.cameras` is given, otherwise undistorted.
 * @param {number[][][]} projectionMatrices - 3x4 projection matrices, one per camera.
 * @param {number[]|null} [initial] - Initial [X,Y,Z] guess. If null, DLT is used.
 * @param {{maxIterations?:number, tol?:number, robustScale?:number,
 *          cameras?:Camera[], guard?:boolean, polish?:boolean,
 *          maxDepthGrowth?:number}} [options]
 *   `maxDepthGrowth` (default {@link BA_MAX_DEPTH_GROWTH}; `Infinity` = no
 *   bound) caps the depth growth; the in-front / fold region always holds.
 *   `robustScale: Infinity` + `polish: false` + `guard: false` reproduces the
 *   pre-#113 plain-least-squares behavior, which the tests use as a baseline.
 * @returns {number[]|null} Refined [X, Y, Z], or null if < 2 valid observations
 *   or the seed is behind every used camera and refinement cannot bring it out.
 */
export function triangulatePointBA(observations, projectionMatrices, initial, options) {
    options = options || {};
    const maxIter = options.maxIterations || 20;
    const tol = options.tol || 1e-8;
    const cameras = options.cameras || null;
    const guard = options.guard !== false;
    const fScale = options.robustScale != null ? options.robustScale : BA_ROBUST_SCALE_PX;
    const f2 = fScale * fScale;

    // Collect valid observation indices
    const validIndices = [];
    for (let i = 0; i < observations.length; i++) {
        if (observations[i] != null && projectionMatrices[i] != null) {
            validIndices.push(i);
        }
    }
    if (validIndices.length < 2) return null;

    // Project into the residual space: native (distorted) when cameras are known.
    // Writes into one scratch object (see `_projectAndJacobianInto`) — every
    // caller below consumes the result before the next projection.
    const _pv = { u: 0, v: 0, Ju: new Float64Array(3), Jv: new Float64Array(3) };
    function projectView(pt, idx) {
        return cameras && cameras[idx]
            ? _projectAndJacobianCameraInto(pt, cameras[idx], _pv)
            : _projectAndJacobianInto(pt, projectionMatrices[idx], _pv);
    }

    // Initialize from the provided guess or fall back to DLT. NOTE: when the
    // caller supplies `cameras`, `observations` are distorted, so a DLT fallback
    // here would be biased — callers on that path (triangulatePointsBA via
    // triangulateAndReproject) always pass an undistorted-space DLT seed.
    let init;
    if (initial && initial.length === 3 &&
        isFinite(initial[0]) && isFinite(initial[1]) && isFinite(initial[2])) {
        init = [initial[0], initial[1], initial[2]];
    } else {
        init = triangulatePointDLT(observations, projectionMatrices);
    }
    if (init == null) return null;
    let p = [init[0], init[1], init[2]];

    // ---- Where Refined may go (header, "Where Refined may go") -------------
    // Per used view: its P (the one `projectView` uses), the factor turning
    // P[2]·X into metric depth (sign(det M) / ‖m3‖, so any scaling of P
    // works), and its distortion fold in ideal normalized coordinates.
    const nViews = validIndices.length;
    const regP = new Array(nViews);
    const regDepthScale = new Float64Array(nViews);
    const regFold = new Float64Array(nViews);
    const regK = new Float64Array(4 * nViews);
    for (let k = 0; k < nViews; k++) {
        const idx = validIndices[k];
        const cam = cameras && cameras[idx];
        const P = cam ? cam.projectionMatrix : projectionMatrices[idx];
        regP[k] = P;
        const det = P[0][0] * (P[1][1] * P[2][2] - P[1][2] * P[2][1])
            - P[0][1] * (P[1][0] * P[2][2] - P[1][2] * P[2][0])
            + P[0][2] * (P[1][0] * P[2][1] - P[1][1] * P[2][0]);
        const m3 = Math.hypot(P[2][0], P[2][1], P[2][2]);
        regDepthScale[k] = (det !== 0 && m3 > 0 && isFinite(det) && isFinite(m3)) ? Math.sign(det) / m3 : NaN;
        regFold[k] = Infinity;
        if (cam && cam.matrix) {
            regFold[k] = _distortionFoldR2(cam);
            regK[4 * k] = cam.matrix[0][0]; regK[4 * k + 1] = cam.matrix[1][1];
            regK[4 * k + 2] = cam.matrix[0][2]; regK[4 * k + 3] = cam.matrix[1][2];
        }
    }
    /** Metric depth of `pt` in used view k (NaN if P is degenerate). */
    function depthIn(pt, k) {
        const P = regP[k];
        return (P[2][0] * pt[0] + P[2][1] * pt[1] + P[2][2] * pt[2] + P[2][3]) * regDepthScale[k];
    }
    /**
     * `pt` is in front of used view k, inside its distortion fold, and no
     * deeper than `maxDepth`.
     */
    function viewHolds(pt, k, maxDepth) {
        const P = regP[k];
        const den = P[2][0] * pt[0] + P[2][1] * pt[1] + P[2][2] * pt[2] + P[2][3];
        const d = den * regDepthScale[k];
        if (!(d > 0) || d > maxDepth) return false;
        const fold = regFold[k];
        if (fold === Infinity) return true;
        const x = ((P[0][0] * pt[0] + P[0][1] * pt[1] + P[0][2] * pt[2] + P[0][3]) / den
            - regK[4 * k + 2]) / regK[4 * k];
        const y = ((P[1][0] * pt[0] + P[1][1] * pt[1] + P[1][2] * pt[2] + P[1][3]) / den
            - regK[4 * k + 3]) / regK[4 * k + 1];
        return x * x + y * y < fold;
    }
    // The region is held only in the views where the SEED already satisfies
    // it. A view the seed is behind is usually the stray one that dragged DLT
    // there, and Refined is what pulls the point back; holding the seed would
    // undo that rescue. A seed that satisfies it in no view (DLT behind both
    // cameras of two diverging rays) has nothing to anchor a region: it is
    // refined freely, and the answer is kept only if it ends in front of and
    // unfolded in every used view (see `finish`).
    const growth = options.maxDepthGrowth != null ? options.maxDepthGrowth : BA_MAX_DEPTH_GROWTH;
    const regOn = new Uint8Array(nViews);
    const regMaxDepth = new Float64Array(nViews);
    let nOn = 0;
    for (let k = 0; k < nViews; k++) {
        if (regDepthScale[k] !== regDepthScale[k]) continue;   // degenerate P: no test
        if (!viewHolds(init, k, Infinity)) continue;
        regOn[k] = 1;
        nOn++;
        regMaxDepth[k] = growth * depthIn(init, k);              // Infinity: no bound
    }
    const free = nOn === 0;
    /** The region every phase and the guard stay in (convex, holds the seed). */
    function inRegion(pt) {
        if (free) return true;
        for (let k = 0; k < nViews; k++) {
            if (regOn[k] && !viewHolds(pt, k, regMaxDepth[k])) return false;
        }
        return true;
    }
    /**
     * The answer. A freely refined one that ends anywhere invalid gives way to
     * the seed — or to no answer, when the seed is behind every camera that
     * sees it: no real point is there, and its mirror image can still pass
     * the reprojection-error threshold.
     */
    function finish(pt) {
        if (!free) return pt;
        let valid = true, seedInFront = false;
        for (let k = 0; k < nViews; k++) {
            if (regDepthScale[k] !== regDepthScale[k]) continue;
            if (!viewHolds(pt, k, Infinity)) valid = false;
            if (depthIn(init, k) > 0) seedInFront = true;
        }
        if (valid) return pt;
        return seedInFront ? init : null;
    }

    // ---- Loss models -------------------------------------------------------
    // Each is expressed on s = ‖r‖² (per view), as {rho, weight}. `weight` is
    // 2·ρ'(s), the IRLS weight that turns Gauss–Newton on Σρ(sᵢ) into a
    // weighted linear least squares — the standard first-order (Triggs/Ceres)
    // form. Both phases below share the LM driver, differing only in the loss.

    // Phase 1: soft-L1 / pseudo-Huber, aniposelib's `optim_points` loss.
    // Quadratic within `fScale` px, linear beyond, so a gross outlier cannot
    // drag the point toward itself. `Infinity` degenerates to plain squares.
    const LOSS_SOFT_L1 = {
        rho: function (s) { return isFinite(f2) ? 2 * f2 * (Math.sqrt(1 + s / f2) - 1) : s; },
        weight: function (s) { return isFinite(f2) ? 1 / Math.sqrt(1 + s / f2) : 1; }
    };
    // Phase 2: plain Euclidean norm, ρ(s) = √s. Σρ(sᵢ) IS the (unnormalized)
    // reported reprojection error, so descending it descends the number the UI
    // shows — which is the whole point of issue #113. The IRLS weight 1/‖r‖ is
    // the Weiszfeld iteration for the geometric median.
    const L1_EPS = 1e-6;
    const LOSS_L1 = {
        rho: function (s) { return Math.sqrt(s); },
        weight: function (s) { return 1 / Math.max(Math.sqrt(s), L1_EPS); }
    };

    /**
     * Total loss at `pt` under `loss`; Infinity if any view degenerates or
     * `pt` is outside the region above — so no LM step, polish start or guard
     * candidate can leave it (the region is convex and holds the seed).
     */
    function costUnder(pt, loss) {
        if (!inRegion(pt)) return Infinity;
        let sum = 0;
        for (let k = 0; k < validIndices.length; k++) {
            const idx = validIndices[k];
            const pr = projectView(pt, idx);
            if (pr == null) return Infinity;
            const du = observations[idx][0] - pr.u;
            const dv = observations[idx][1] - pr.v;
            sum += loss.rho(du * du + dv * dv);
        }
        return sum;
    }

    // The *reported* metric: mean Euclidean pixel error over this point's views,
    // in the residual space. Monotonicity in this is what issue #113 is about.
    // Identical to costUnder(pt, LOSS_L1) up to the 1/nViews normalization.
    function reportedError(pt) {
        return costUnder(pt, LOSS_L1) / validIndices.length;
    }

    /**
     * Levenberg–Marquardt on the 3 point parameters under an IRLS loss, started
     * at `start`. Strictly monotone in `loss` — a step is accepted only when the
     * loss drops — so the returned point is never worse than `start` under it.
     */
    function runLM(start, loss) {
        let p = [start[0], start[1], start[2]];
        let lambda = 1e-3;
        let cost = costUnder(p, loss);
        if (!isFinite(cost)) return p;

        for (let iter = 0; iter < maxIter; iter++) {
            // Accumulate IRLS-weighted normal equations: JtJ (3x3) and Jtr (3).
            const JtJ = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
            const Jtr = [0, 0, 0];
            let ok = true;
            for (let k = 0; k < validIndices.length; k++) {
                const idx = validIndices[k];
                const pr = projectView(p, idx);
                if (pr == null) { ok = false; break; }
                const ru = observations[idx][0] - pr.u;
                const rv = observations[idx][1] - pr.v;
                const w = loss.weight(ru * ru + rv * rv);
                for (let a = 0; a < 3; a++) {
                    Jtr[a] += w * (pr.Ju[a] * ru + pr.Jv[a] * rv);
                    for (let b = 0; b < 3; b++) {
                        JtJ[a][b] += w * (pr.Ju[a] * pr.Ju[b] + pr.Jv[a] * pr.Jv[b]);
                    }
                }
            }
            if (!ok) break;

            // Levenberg–Marquardt damped step; grow lambda until the cost drops.
            let improved = false;
            let converged = false;
            for (let attempt = 0; attempt < 8; attempt++) {
                const A = [
                    [JtJ[0][0] * (1 + lambda), JtJ[0][1], JtJ[0][2]],
                    [JtJ[1][0], JtJ[1][1] * (1 + lambda), JtJ[1][2]],
                    [JtJ[2][0], JtJ[2][1], JtJ[2][2] * (1 + lambda)]
                ];
                const Ainv = invert3x3(A);
                if (Ainv == null) { lambda *= 10; continue; }

                const delta = [
                    Ainv[0][0] * Jtr[0] + Ainv[0][1] * Jtr[1] + Ainv[0][2] * Jtr[2],
                    Ainv[1][0] * Jtr[0] + Ainv[1][1] * Jtr[1] + Ainv[1][2] * Jtr[2],
                    Ainv[2][0] * Jtr[0] + Ainv[2][1] * Jtr[1] + Ainv[2][2] * Jtr[2]
                ];
                const pNew = [p[0] + delta[0], p[1] + delta[1], p[2] + delta[2]];
                const newCost = costUnder(pNew, loss);

                if (newCost < cost) {
                    const stepMag = Math.abs(delta[0]) + Math.abs(delta[1]) + Math.abs(delta[2]);
                    const rel = (cost - newCost) / (cost + 1e-12);
                    p = pNew;
                    cost = newCost;
                    lambda = Math.max(lambda * 0.3, 1e-12);
                    improved = true;
                    if (stepMag < tol || rel < tol) converged = true;
                    break;
                }
                lambda *= 10;
                if (lambda > 1e12) { converged = true; break; }
            }
            if (converged || !improved) break;
        }
        return p;
    }

    // Phase 1 — robust solve. Resists outliers, but its objective is not the
    // reported metric, so it can land somewhere with a worse displayed error.
    const robust = runLM(init, LOSS_SOFT_L1);
    p = robust;

    // Phase 2 — polish on the reported metric itself, started from whichever of
    // {DLT seed, robust solve} already scores better on it. Because runLM is
    // monotone in its loss and LOSS_L1 *is* the reported metric (up to the
    // 1/nViews factor), the result is guaranteed no worse than that starting
    // point — hence no worse than DLT. This is what makes issue #113's
    // invariant structural rather than a post-hoc veto.
    if (options.polish !== false) {
        const seed = reportedError(robust) <= reportedError(init) ? robust : init;
        p = runLM(seed, LOSS_L1);
    }

    if (!guard) return finish(p);

    // Monotone guard: a cheap belt-and-braces check on the reported metric, for
    // the cases phase 2 cannot cover (polish disabled, or an LM that stalled on
    // a degenerate view). Backtrack toward the initialization by halving; fall
    // back to `init` outright if nothing passes.
    //
    // Deliberately guards ONLY the native-space metric — the headline
    // `meanError` and the per-view/per-node breakdowns. It does NOT guard
    // `meanErrorUndistorted`: that diagnostic is measured in a space nobody
    // labels in, and DLT is inherently favored there (DLT minimizes an
    // algebraic error in exactly those ideal-pinhole coordinates), so requiring
    // both to improve was measured to veto genuine improvements — on a 2-camera
    // rig with k1=-0.3 it discarded a 37% reduction in the reported error
    // (1.78px -> 1.12px available, 1.77px kept).
    const e0 = reportedError(init);
    const eps = 1e-9;
    let t = 1;
    for (let attempt = 0; attempt < 8; attempt++) {
        const cand = t === 1 ? p : [
            init[0] + t * (p[0] - init[0]),
            init[1] + t * (p[1] - init[1]),
            init[2] + t * (p[2] - init[2])
        ];
        if (reportedError(cand) <= e0 + eps) return finish(cand);
        t *= 0.5;
    }
    return init;
}

/**
 * Refine an array of keypoints. Each keypoint is refined independently
 * (the cameras are fixed, so the keypoints do not couple), initialized from a
 * DLT estimate or the supplied initial points.
 *
 * @param {(number[]|null)[][]} allObservations - one observation array per keypoint,
 *   in the residual space implied by `options` (see {@link triangulatePointBA}).
 * @param {number[][][]} projectionMatrices - [P1, P2, ...] one per camera.
 * @param {Float64Array|(number[]|null)[]} [initialPoints] - per-keypoint [X,Y,Z]
 *   initial guesses, flat or boxed.
 * @param {object} [options] - forwarded verbatim to {@link triangulatePointBA}.
 * @returns {Float64Array} Flat refined [X,Y,Z] per keypoint; all-NaN where unrefinable.
 */
export function triangulatePointsBA(allObservations, projectionMatrices, initialPoints, options) {
    const results = makePoints3d(allObservations.length);
    const flatInit = initialPoints instanceof Float64Array ? initialPoints : null;
    for (let k = 0; k < allObservations.length; k++) {
        let init = null;
        if (flatInit) init = getPoint3d(flatInit, k);
        else if (initialPoints) init = initialPoints[k];
        setPoint3d(results, k,
            triangulatePointBA(allObservations[k], projectionMatrices, init, options));
    }
    return results;
}


// ============================================
// Reprojection
// ============================================

/**
 * Project a 3D point through a 3x4 projection matrix.
 *   p = P * [X, Y, Z, 1]^T
 *   x = p[0] / p[2],  y = p[1] / p[2]
 *
 * @param {number[]} point3d - [X, Y, Z]
 * @param {number[][]} projectionMatrix - 3x4 projection matrix
 * @returns {number[]} [x, y] projected 2D point
 */
export function reprojectPoint(point3d, projectionMatrix) {
    const P = projectionMatrix;
    const X = point3d[0];
    const Y = point3d[1];
    const Z = point3d[2];

    const u = P[0][0] * X + P[0][1] * Y + P[0][2] * Z + P[0][3];
    const v = P[1][0] * X + P[1][1] * Y + P[1][2] * Z + P[1][3];
    const w = P[2][0] * X + P[2][1] * Y + P[2][2] * Z + P[2][3];

    return [u / w, v / w];
}

/**
 * Reproject an array of 3D points through a 3x4 projection matrix.
 *
 * @param {Float64Array} points3d - Flat [X,Y,Z] per keypoint (all-NaN = missing)
 * @param {number[][]} projectionMatrix - 3x4 projection matrix
 * @returns {(number[]|null)[]} Array of [x,y] or null (if the 3D point is missing)
 */
export function reprojectPoints(points3d, projectionMatrix) {
    const n = points3dNodeCount(points3d);
    const results = new Array(n);
    const p = [0, 0, 0];
    for (let i = 0; i < n; i++) {
        results[i] = readPoint3d(points3d, i, p)
            ? reprojectPoint(p, projectionMatrix)
            : null;
    }
    return results;
}

/**
 * Reproject a 3D point into a camera's native (lens-distorted) pixel space:
 * project through the ideal pinhole matrix, then apply the camera's distortion
 * model. The result lands where the real camera observes the point, so it lines
 * up with the raw 2D keypoints (which are never undistorted on disk).
 *
 * Triangulation itself works in undistorted space (observations are undistorted
 * first), but reprojections used for display/error must be re-distorted — else
 * markers and reprojection error blow up near the frame edges where distortion
 * is largest.
 *
 * @param {number[]} point3d - [X, Y, Z]
 * @param {Camera} camera - camera with .projectionMatrix and .distortPoint
 * @returns {number[]} [x, y] distorted pixel point
 */
export function reprojectPointCamera(point3d, camera) {
    const ideal = reprojectPoint(point3d, camera.projectionMatrix);
    return camera.distortPoint ? camera.distortPoint(ideal) : ideal;
}

/**
 * The homogeneous depth `w` of a 3D point in a camera's projective frame:
 * POSITIVE in front of the camera, negative behind it, ~0 on the plane through
 * the centre of projection.
 *
 * `reprojectPoint` divides by `w` without checking its sign, so a point BEHIND
 * the camera comes back as a mirrored pixel coordinate that is finite,
 * plausible, and geometrically meaningless. Any caller reprojecting into a
 * camera it did not choose — one the user never annotated in, e.g. filling in
 * the views a plane was not placed on — has to gate on this. Callers
 * reprojecting into the camera an observation CAME from do not: the point is
 * in front by construction there.
 *
 * @param {number[]} point3d - [X, Y, Z]
 * @param {Camera} camera - Needs `.projectionMatrix`.
 * @returns {number} `w`, or NaN if the camera has no projection matrix.
 */
export function cameraDepth(point3d, camera) {
    const P = camera && camera.projectionMatrix;
    if (!P || !P[2]) return NaN;
    return P[2][0] * point3d[0] + P[2][1] * point3d[1] + P[2][2] * point3d[2] + P[2][3];
}

/**
 * Reproject an array of 3D points into a camera's native (distorted) pixel space.
 *
 * @param {Float64Array} points3d - Flat [X,Y,Z] per keypoint (all-NaN = missing)
 * @param {Camera} camera - camera with .projectionMatrix and .distortPoint
 * @returns {(number[]|null)[]} Array of [x,y] or null (if the 3D point is missing)
 */
export function reprojectPointsCamera(points3d, camera) {
    const n = points3dNodeCount(points3d);
    const results = new Array(n);
    const p = [0, 0, 0];
    for (let i = 0; i < n; i++) {
        results[i] = readPoint3d(points3d, i, p)
            ? reprojectPointCamera(p, camera)
            : null;
    }
    return results;
}

/**
 * Euclidean distance between an observed 2D point and a reprojected 2D point.
 *
 * @param {number[]|null} observed2d - [x, y] observed point, or null
 * @param {number[]|null} reprojected2d - [x, y] reprojected point, or null
 * @returns {number|null} Pixel error (float), or null if either input is null
 */
export function computeReprojectionError(observed2d, reprojected2d) {
    if (observed2d == null || reprojected2d == null) {
        return null;
    }
    const dx = observed2d[0] - reprojected2d[0];
    const dy = observed2d[1] - reprojected2d[1];
    return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Compute per-point reprojection errors between two arrays of 2D points.
 *
 * @param {(number[]|null)[]} observed2d - Array of [x,y] or null
 * @param {(number[]|null)[]} reprojected2d - Array of [x,y] or null
 * @returns {(number|null)[]} Array of errors (float or null)
 */
export function computeReprojectionErrors(observed2d, reprojected2d) {
    const errors = [];
    const len = Math.max(observed2d.length, reprojected2d.length);
    for (let i = 0; i < len; i++) {
        const obs = i < observed2d.length ? observed2d[i] : null;
        const rep = i < reprojected2d.length ? reprojected2d[i] : null;
        errors.push(computeReprojectionError(obs, rep));
    }
    return errors;
}

/**
 * Mean reprojection error across all valid (non-null) point pairs.
 *
 * @param {(number[]|null)[]} observed2d - Array of [x,y] or null
 * @param {(number[]|null)[]} reprojected2d - Array of [x,y] or null
 * @returns {number|null} Mean error in pixels, or null if no valid point pairs
 */
export function computeMeanReprojectionError(observed2d, reprojected2d) {
    const errors = computeReprojectionErrors(observed2d, reprojected2d);
    let sum = 0;
    let count = 0;
    for (let i = 0; i < errors.length; i++) {
        if (errors[i] != null) {
            sum += errors[i];
            count++;
        }
    }
    return count > 0 ? sum / count : null;
}



/**
 * Invert a 3x3 matrix using cofactors and determinant.
 *
 * @param {number[][]} M - 3x3 matrix
 * @returns {number[][]} 3x3 inverse matrix
 */
export function invert3x3(M) {
    var a = M[0][0], b = M[0][1], c = M[0][2];
    var d = M[1][0], e = M[1][1], f = M[1][2];
    var g = M[2][0], h = M[2][1], k = M[2][2];

    var det = a * (e * k - f * h) - b * (d * k - f * g) + c * (d * h - e * g);
    if (Math.abs(det) < 1e-15) {
        return null; // Singular matrix
    }
    var invDet = 1.0 / det;

    return [
        [(e * k - f * h) * invDet, (c * h - b * k) * invDet, (b * f - c * e) * invDet],
        [(f * g - d * k) * invDet, (a * k - c * g) * invDet, (c * d - a * f) * invDet],
        [(d * h - e * g) * invDet, (b * g - a * h) * invDet, (a * e - b * d) * invDet]
    ];
}

// ============================================
// Triangulation + Reprojection pipeline
// ============================================

/**
 * Full triangulation and reprojection pipeline for an InstanceGroup.
 *
 * Given an InstanceGroup (containing one Instance per camera) and Camera objects:
 *   1. Collect 2D observations from each camera's Instance
 *   2. Get projection matrices from cameras
 *   3. Triangulate each keypoint to 3D via DLT
 *   4. Reproject 3D points back to each camera
 *   5. Compute reprojection errors
 *
 * @param {InstanceGroup} instanceGroup
 *   - has .instances Map<cameraName, Instance>
 *   - each Instance stores flat coords; read via inst.hasPoint(k)/getPoint(k)
 * @param {Camera[]} cameras
 *   - each Camera has .name and .projectionMatrix (3x4)
 *
 * @returns {{
 *   points3d: Float64Array,
 *   reprojections: Object.<string, (number[]|null)[]>,
 *   errors: Object.<string, (number|null)[]>,
 *   meanError: number|null
 * }}
 *   points3d: flat [X,Y,Z] per keypoint, all-NaN triple where untriangulable
 *   reprojections: { cameraName: [[x,y], ...] } reprojected 2D points per camera
 *   errors: { cameraName: [error, ...] } per-keypoint reprojection errors per camera
 *   meanError: scalar mean error across all cameras and keypoints
 */
export function triangulateAndReproject(instanceGroup, cameras, options) {
    const cameraNames = [];
    const projMatrices = [];
    const cameraMap = {};
    _indexCameras(cameras, cameraNames, projMatrices, cameraMap);

    // Feature: views excluded in the Tracking Wizard's Camera Views panel never
    // CONTRIBUTE to the 3D solve — but we still reproject INTO them below, so an
    // excluded view shows the reprojected skeleton (from the trusted views) and its
    // own error without ever influencing the geometry. `included[c]` gates only the
    // observation collection; reprojection/error steps still cover every camera.
    // Source: `options.includedCameras` (explicit list, for tests) else the live
    // Camera Views setting, reached through a hook — unset in a worker, where
    // every view is included (the pool passes `includedCameras` explicitly).
    const included = _includedCameras(cameraNames, options);

    // Determine number of keypoints from the first available instance
    const numKeypoints = _groupNumKeypoints(instanceGroup, cameraNames);

    if (numKeypoints === 0) {
        return {
            points3d: makePoints3d(0),
            reprojections: {},
            errors: {},
            meanError: null
        };
    }

    // Step 1: Collect observations per keypoint across cameras
    // Undistort 2D points before triangulation for accuracy
    // Occluded keypoints are excluded (position may be imprecise)
    // allObservations[k][c] = [x,y] (undistorted) or null
    // allObservationsRaw[k][c] = the same detection in the camera's NATIVE
    //   (still-distorted) pixel space, kept index-parallel so the two stay in
    //   lockstep as the outlier-rejection loop below nulls entries. DLT needs
    //   the undistorted form (it is a linear method in ideal pinhole
    //   coordinates); the 'ba' refinement needs the raw form, because it
    //   minimizes in the space the reported error is measured in (issue #113).
    const obs = _collectObservations(instanceGroup, cameraNames, cameraMap, included, numKeypoints);
    const allObservations = obs.allObservations;
    const allObservationsRaw = obs.allObservationsRaw;

    // Step 2: Triangulate.
    //   'dlt' (default) — fast linear DLT.
    //   'ba'            — DLT to initialize, then robust non-linear refinement
    //                     of each keypoint against the native-space detections
    //                     (aniposelib `optim_points` paradigm; cameras fixed).
    //
    // CAUTION — this default is SILENT. Omitting `options.method` does not mean
    // "keep whatever method this group already used"; it means DLT. Any caller
    // that re-solves an ALREADY-TRIANGULATED group must pass
    // `{ method: group.triangulationMethod === 'ba' ? 'ba' : 'dlt' }` — see
    // `reTriangulateGroup` and `ui/rendering.js`'s lazy reprojection fill.
    // Otherwise it silently downgrades a BA solve to DLT while
    // `group.triangulationMethod` still claims 'ba', so the Info Panel labels
    // the number "Bundle Adjustment" and shows DLT's value. That was exactly
    // the "Triangulate All ▸ Bundle Adjustment appears to change nothing" bug
    // (guarded by `tests/e2e/triangulate-all-ba-display.mjs`). Callers that are
    // deliberately fast/DLT-only (the grouping sweeps in `ui/export-modals.js`,
    // the identity-assignment cost matrices) say so at the call site.
    const method = (options && options.method === 'ba') ? 'ba' : 'dlt';
    const baCameras = cameraNames.map(function (n) { return cameraMap[n]; });
    const baOptions = {
        cameras: baCameras,
        robustScale: (options && options.robustScale != null)
            ? options.robustScale : BA_ROBUST_SCALE_PX
    };
    function triangulateFrom(obs) {
        if (method === 'ba') {
            const dltPoints = triangulatePoints(obs, projMatrices);
            // Mask the raw observations to exactly the views `obs` still keeps,
            // so a view dropped by the outlier loop is dropped from BA too.
            const rawMasked = obs.map(function (perKeypoint, k) {
                return perKeypoint.map(function (o, c) {
                    return o == null ? null : allObservationsRaw[k][c];
                });
            });
            return triangulatePointsBA(rawMasked, projMatrices, dltPoints, baOptions);
        }
        // DLT's own answer: no point behind every camera that saw it (see
        // `clearPointsBehindEveryView`). Only here, the 3D a group keeps — not
        // the seed handed to Refined above (Refined starts from wherever DLT
        // lands and decides about its own answer), nor the tracker's internal
        // DLT solves.
        return clearPointsBehindEveryView(triangulatePoints(obs, projMatrices), obs, projMatrices);
    }
    let points3d = triangulateFrom(allObservations);

    // The skeleton check (opt-in: `options.skeleton` from pose/skeleton-check-run.js) checks the session skeleton's
    // measured chains, or a matched volume's own chains. Its candidates are re-solves from groups of cameras that
    // agree, plus, with a volume, the volume's point and the PLAIN solve's: it needs every detection and the plain
    // solve, before the gate and the threshold rule below drop any.
    const skeletonOpt = options && options.skeleton ? options.skeleton : null;
    const volume = options && options.volume;
    const wantCheck = !!skeletonOpt && ((skeletonOpt.chains && skeletonOpt.chains.length > 0) ||
        !!(volume && volume.n > 0 && volume.chains && volume.chains.length));
    const skObs = wantCheck ? allObservations.map(function (row) { return row.slice(); }) : null;
    const plain3d = wantCheck ? Float64Array.from(points3d) : null;

    // Volume-gated triangulation (opt-in: `options.volume`, one frame of a volumetric model's output, see
    // pose/volume-fusion.js and pose/volume3d.js). The group is matched to one of the frame's volume animals
    // by the plain solve above; then each view's detection of a node enters only if it lies near the volume's
    // node projected into that view, and the group is solved again from what passed. Gating BEFORE the
    // solve: the reprojection-threshold rule below still runs on the survivors, unchanged.
    const volCams = volume ? cameraNames.map(function (n) { return cameraMap[n]; }) : null;
    let volAnimal = -1, volGated = 0;
    if (volume && volume.n > 0) {
        volAnimal = matchVolumeAnimal(points3d, volume);
        if (volAnimal >= 0) {
            volGated = gateObservations(volume, volAnimal, allObservations, allObservationsRaw, volCams, included,
                reprojectPointCamera, numKeypoints);
            if (volGated > 0) points3d = triangulateFrom(allObservations);
        }
    }

    // Robust triangulation (opt-in via the Tracking Wizard's "Reprojection error
    // threshold (px)"): iteratively drop any 2D node whose reprojection error in a
    // view exceeds the threshold, then re-triangulate that node from the remaining
    // reliable views. A node left with <2 views triangulates to null (DLT returns
    // null) — i.e. it is dropped from 3D rather than trusted to a bad fit.
    const reprojThresh = (options && options.reprojErrorThreshold != null)
        ? options.reprojErrorThreshold
        : (_settingsHooks.getTrackingThreshold ? _settingsHooks.getTrackingThreshold('reprojErrorThreshold') : 0);
    // `applyReprojThreshold(obs, pts)` runs it on any (observations, solve) pair: below on the solve, and in the
    // skeleton check on the plain one. It nulls entries of `obs`; it returns the final points (possibly a new
    // array; nodes it drops are cleared in it).
    function applyReprojThreshold(obs, pts) {
        if (!(reprojThresh > 0)) return pts;
        // Don't include a node-in-a-view (a single 2D keypoint) whose reprojection
        // error exceeds the threshold — re-triangulate that node from the views that
        // remain. This works PER NODE within a view; it never drops a whole view
        // (that is the Tracking Wizard's job). A node left with <2 views is null.
        const _nodeErrBuf = [0, 0, 0];
        function nodeError(k, c) {
            if (obs[k][c] == null) return -1;
            if (!readPoint3d(pts, k, _nodeErrBuf)) return -1;
            const inst = instanceGroup.getInstance(cameraNames[c]);
            const raw = inst ? inst.getPoint(k) : null;
            if (raw == null) return -1;
            const rep = reprojectPointCamera(_nodeErrBuf, cameraMap[cameraNames[c]]);
            if (rep == null) return -1;
            const dx = raw[0] - rep[0], dy = raw[1] - rep[1];
            return Math.sqrt(dx * dx + dy * dy);
        }
        // Exclude the single worst over-threshold observation per node per pass and
        // re-triangulate between passes (never below 2 views). Removing one at a
        // time and re-checking is necessary because each exclusion re-triangulates
        // the node, which shifts every remaining view's error.
        const maxPasses = Math.max(1, cameraNames.length);
        for (let iter = 0; iter < maxPasses; iter++) {
            let excludedAny = false;
            for (let k = 0; k < numKeypoints; k++) {
                if (!hasPoint3d(pts, k)) continue;
                let worstC = -1, worstErr = reprojThresh, kept = 0;
                for (let c = 0; c < cameraNames.length; c++) {
                    if (!included[c] || obs[k][c] == null) continue;
                    kept++;
                    const e = nodeError(k, c);
                    if (e > worstErr) { worstErr = e; worstC = c; }
                }
                if (worstC >= 0 && kept > 2) { obs[k][worstC] = null; excludedAny = true; }
            }
            if (!excludedAny) break;
            pts = triangulateFrom(obs);
        }
        // If a node's remaining views still exceed the threshold, it has <2 views
        // under the threshold → drop it from 3D (null).
        for (let k = 0; k < numKeypoints; k++) {
            if (!hasPoint3d(pts, k)) continue;
            for (let c = 0; c < cameraNames.length; c++) {
                if (!included[c] || obs[k][c] == null) continue;
                if (nodeError(k, c) > reprojThresh) { clearPoint3d(pts, k); break; }
            }
        }
        return pts;
    }
    points3d = applyReprojThreshold(allObservations, points3d);

    // Fusion with the volume (after the gate and the threshold rule): each solved node becomes the product of
    // Gaussians of its solve and the volume's; a node left without a solve takes the volume's mean.
    let volumeInfo = null;
    if (volume && volAnimal >= 0) {
        const fz = fuseWithVolume(points3d, volume, volAnimal, allObservations, allObservationsRaw, volCams, included,
            reprojectPointCamera, numKeypoints);
        volumeInfo = { animal: volAnimal, gated: volGated, fused: fz.fused, filled: fz.filled };
    }

    // Skeleton check (pose/skeleton-check.js): a chain whose bones break their usual lengths gets the fewest point
    // changes that make it plausible. Each point may take a re-solve from a group of cameras that agree; with a
    // matched volume also the volume's point or the plain solve's (ungated, through the same threshold rule: what an
    // unfused Triangulate gives); and, only with a volume, be dropped (without one nothing independent says a point
    // is wrong: a pile-up's frame 105,413 lost a right nose). A point that never changes: without a volume, one every
    // camera agrees on; with one, one the plain solve and the volume put within `chainAgreeMm` of each other. With a
    // volume its own chains (by name, from its file) are checked instead of the skeleton's.
    let skeletonInfo = null;
    if (wantCheck) {
        const useVol = !!(volume && volAnimal >= 0);
        const chains = useVol && volume.chains && volume.chains.length ? volume.chains : (skeletonOpt.chains || []);
        if (chains.length) {
            const px = skeletonOpt.subsetPx != null ? skeletonOpt.subsetPx : SKELETON_CHECK_DEFAULTS.subsetPx;
            const maxC = skeletonOpt.maxCandidates != null ? skeletonOpt.maxCandidates : SKELETON_CHECK_DEFAULTS.maxCandidates;
            const agreeMm = useVol ? (volume.chainAgreeMm != null ? volume.chainAgreeMm : VOLUME_DEFAULTS.chainAgreeMm) : 0;
            const camsArr = cameraNames.map(function (n) { return cameraMap[n]; });
            const V = useVol ? volume.means : null, voff = useVol ? volAnimal * volume.nNodes * 3 : 0;
            let plain = null;
            const getPlain = function () {
                if (!plain) plain = applyReprojThreshold(skObs.map(function (row) { return row.slice(); }), Float64Array.from(plain3d));
                return plain;
            };
            const fin = function (P, q) { return Number.isFinite(P[q]) && Number.isFinite(P[q + 1]) && Number.isFinite(P[q + 2]); };
            const sk = checkChains(points3d, chains, function (k) {
                const c = subsetCandidates(k, points3d, skObs, allObservationsRaw, included, projMatrices, camsArr, px, maxC);
                if (!useVol) return c;
                const P = getPlain(), q = 3 * k, qv = voff + q;
                const pOk = fin(P, q), vOk = fin(V, qv);
                // with a volume, a point is locked only where the plain solve and the volume agree (the volumetric
                // study's rule): cameras that all agree may share one 2D mistake, which the volume can overrule
                if (pOk && vOk && Math.hypot(P[q] - V[qv], P[q + 1] - V[qv + 1], P[q + 2] - V[qv + 2]) <= agreeMm) {
                    return { locked: true, cands: [] };
                }
                const cands = c.cands.slice();
                if (pOk) { const X = [P[q], P[q + 1], P[q + 2]]; cands.push({ X: X, kind: 'plain', support: c.supportOf(X) }); }
                if (vOk) { const X = [V[qv], V[qv + 1], V[qv + 2]]; cands.push({ X: X, kind: 'volume', support: c.supportOf(X) }); }
                return { locked: false, cands: cands };
            }, { allowDrop: useVol });   // without a volume a point is re-solved or kept, never dropped
            skeletonInfo = { chainsRepaired: sk.chains, chainsPartial: sk.partial, nodesResolved: sk.changed.subset || 0,
                nodesFromSolve: sk.changed.plain || 0, nodesFromVolume: sk.changed.volume || 0, nodesDropped: sk.dropped };
        }
    }

    // Fast path: skip reprojections/errors when only 3D points are needed (bulk ops)
    if (options && options.triangulateOnly) {
        const fast = { points3d: points3d, reprojections: {}, errors: {}, meanError: null, method: method };
        if (volumeInfo) fast.volume = volumeInfo;
        if (skeletonInfo) fast.skeleton = skeletonInfo;
        return fast;
    }

    // Steps 3-5: reproject into every camera and score (`_reprojectAndScore`,
    // shared with `reprojectStoredPoints3d`, which runs them on a group's
    // already-solved 3D).
    const scored = _reprojectAndScore(instanceGroup, cameraNames, cameraMap, projMatrices,
        points3d, allObservations, numKeypoints);
    const out = {
        points3d: points3d,
        reprojections: scored.reprojections,
        errors: scored.errors,
        errorsUndistorted: scored.errorsUndistorted,
        meanError: scored.meanError,
        meanErrorUndistorted: scored.meanErrorUndistorted,
        method: method
    };
    if (volumeInfo) out.volume = volumeInfo;   // only when the volume was used: plain results stay as they were
    if (skeletonInfo) out.skeleton = skeletonInfo;   // only when asked: plain results stay as they were
    return out;
}

/**
 * The skeleton check's candidates for node k (pose/skeleton-check.js `checkChains`): re-solves from GROUPS OF
 * CAMERAS THAT AGREE. Every pair of the cameras that see the node is triangulated (DLT); the cameras whose detection
 * lies within `px` of that point's reprojection form its group; each group of 2+ cameras is re-solved from its own
 * detections. The `maxC` largest groups are offered (`support` = their size; `supportOf(X)` counts the cameras that
 * agree with any point). `locked`: the current point (`P`) is seen by 3+ cameras and every one agrees with it, so
 * nothing in the 2D disputes it (the check honours it without a volume; with one, the volume can).
 * `obs`: undistorted detections per node and camera (all of them, before the threshold rule); `obsRaw`: the same in
 * native pixels; `cams`: camera objects index-parallel to `projMatrices`.
 */
function subsetCandidates(k, P, obs, obsRaw, included, projMatrices, cams, px, maxC) {
    const views = [];
    for (let c = 0; c < cams.length; c++) if (included[c] && obs[k][c] != null && obsRaw[k][c] != null) views.push(c);
    const agree = function (X, c) {
        const r = reprojectPointCamera(X, cams[c]);
        if (!r) return false;
        const e = Math.hypot(r[0] - obsRaw[k][c][0], r[1] - obsRaw[k][c][1]);
        return e <= px;
    };
    // how many cameras agree with any point: how other sources' candidates (a volume's) are weighed the same way
    const supportOf = function (X) { return views.filter(function (c) { return agree(X, c); }).length; };
    if (views.length < 2) return { locked: false, cands: [], supportOf: supportOf };
    const cur = readPoint3d(P, k, [0, 0, 0]);
    const locked = !!cur && views.length >= 3 && views.every(function (c) { return agree(cur, c); });
    const solveFrom = function (cs) {
        const row = obs[k].map(function (o, c) { return cs.indexOf(c) >= 0 ? o : null; });
        const X = triangulatePointDLT(row, projMatrices);
        return X && Number.isFinite(X[0]) && Number.isFinite(X[1]) && Number.isFinite(X[2]) ? X : null;
    };
    const groups = new Map();
    for (let i = 0; i < views.length; i++) {
        for (let j = i + 1; j < views.length; j++) {
            const X = solveFrom([views[i], views[j]]);
            if (!X) continue;
            const S = views.filter(function (c) { return agree(X, c); });
            if (S.length < 2) continue;
            const key = S.join(',');
            if (!groups.has(key)) groups.set(key, S);
        }
    }
    const cands = [];
    for (const S of groups.values()) {
        const X = solveFrom(S);
        if (X) cands.push({ X: X, kind: 'subset', support: S.length });
    }
    cands.sort(function (a, b) { return b.support - a.support; });
    return { locked: locked, cands: cands.slice(0, maxC), supportOf: supportOf };
}

/**
 * The reprojection half of `triangulateAndReproject` (its steps 3-5), run on
 * the 3D a group ALREADY has (`instanceGroup.points3d`) instead of a fresh
 * solve: reprojections into every camera, per-camera errors in native and
 * undistorted pixels, and their means — the same result object, with
 * `method` = the group's `triangulationMethod`.
 *
 * Errors are measured in the cameras the group has an instance in — the
 * cameras the bulk solves use (`prep.groupCameras` in pose/triangulation.js)
 * — and the reprojections cover every camera, as `reprojectIntoEveryCamera`
 * does after such a solve; a camera with no instance has nothing to measure.
 *
 * It is `triangulateAndReproject`'s own code (`_collectObservations` +
 * `_reprojectAndScore`), so for a group whose stored 3D IS that solve's output
 * the two return the same numbers — except for one input the stored 3D does
 * not record: with a reprojection-error threshold set, the solve drops
 * over-threshold observations, and its UNDISTORTED errors leave those out.
 * Callers that need that figure exactly re-solve instead (see
 * `ui/rendering.js`'s reprojection fill).
 *
 * Why it exists: re-solving to get numbers the stored 3D already determines is
 * what the display used to do for every frame Triangulate All had not kept
 * results for — 2.4 ms per frame with one animal Refined on 17 cameras, 5.0 ms
 * with three, against 0.1-0.2 ms for this.
 *
 * @param {InstanceGroup} instanceGroup - with `points3d` (flat [X,Y,Z] per node)
 * @param {Camera[]} cameras - every camera to reproject into
 * @param {{includedCameras?: string[]}} [options] - as `triangulateAndReproject`
 * @returns {Object} the `triangulateAndReproject` result shape
 */
export function reprojectStoredPoints3d(instanceGroup, cameras, options) {
    const members = cameras.filter(function (c) { return !!instanceGroup.getInstance(c.name); });
    const cameraNames = [];
    const projMatrices = [];
    const cameraMap = {};
    _indexCameras(members, cameraNames, projMatrices, cameraMap);
    const included = _includedCameras(cameraNames, options);
    const numKeypoints = _groupNumKeypoints(instanceGroup, cameraNames);
    const method = instanceGroup.triangulationMethod === 'ba' ? 'ba' : 'dlt';
    const points3d = instanceGroup.points3d;
    if (numKeypoints === 0 || !points3d) {
        return { points3d: points3d || makePoints3d(0), reprojections: {}, errors: {}, meanError: null, method: method };
    }
    const obs = _collectObservations(instanceGroup, cameraNames, cameraMap, included, numKeypoints);
    const scored = _reprojectAndScore(instanceGroup, cameraNames, cameraMap, projMatrices,
        points3d, obs.allObservations, numKeypoints);
    const reprojections = {};
    for (let c = 0; c < cameras.length; c++) {
        const name = cameras[c].name;
        reprojections[name] = scored.reprojections[name] || reprojectPointsCamera(points3d, cameras[c]);
    }
    return {
        points3d: points3d,
        reprojections: reprojections,
        errors: scored.errors,
        errorsUndistorted: scored.errorsUndistorted,
        meanError: scored.meanError,
        meanErrorUndistorted: scored.meanErrorUndistorted,
        method: method
    };
}

/**
 * The keep-only-the-summary form of a solve's result, for the bulk sweeps
 * (`createGroupSolver`'s `summaryOnly`): the 3D and the mean errors, without
 * the per-camera reprojections and errors. Those are ~52 KB of small arrays per
 * group at 17 cameras x 34 nodes, and a worker's reply would otherwise clone
 * them all onto the main thread only for the sweep to drop them.
 */
export function triangulationSummary(result) {
    const out = {
        points3d: result.points3d,
        meanError: result.meanError,
        meanErrorUndistorted: result.meanErrorUndistorted,
        method: result.method,
    };
    if (result.volume) out.volume = result.volume;
    return out;
}

/** Fill `cameraNames` / `projMatrices` / `cameraMap` from `cameras`, in order. */
function _indexCameras(cameras, cameraNames, projMatrices, cameraMap) {
    for (let c = 0; c < cameras.length; c++) {
        cameraNames.push(cameras[c].name);
        projMatrices.push(cameras[c].projectionMatrix);
        cameraMap[cameras[c].name] = cameras[c];
    }
}

/** `included[c]`: whether camera c may CONTRIBUTE observations (see `triangulateAndReproject`). */
function _includedCameras(cameraNames, options) {
    return cameraNames.map(function (n) {
        if (options && options.includedCameras) return options.includedCameras.indexOf(n) >= 0;
        return _settingsHooks.isCameraTracked ? _settingsHooks.isCameraTracked(n) : true;
    });
}

/** Node count of the group's first camera instance that has nodes, else 0. */
function _groupNumKeypoints(instanceGroup, cameraNames) {
    for (let c = 0; c < cameraNames.length; c++) {
        const inst = instanceGroup.getInstance(cameraNames[c]);
        if (inst && inst.numNodes > 0) return inst.numNodes;
    }
    return 0;
}

/**
 * Step 1 of `triangulateAndReproject`: per keypoint, per camera, the
 * undistorted observation and the raw one (or null) — see the comment there.
 * @returns {{allObservations: Array, allObservationsRaw: Array}}
 */
function _collectObservations(instanceGroup, cameraNames, cameraMap, included, numKeypoints) {
    const allObservations = [];
    const allObservationsRaw = [];
    for (let k = 0; k < numKeypoints; k++) {
        const obsForKeypoint = [];
        const rawForKeypoint = [];
        for (let c = 0; c < cameraNames.length; c++) {
            const inst = instanceGroup.getInstance(cameraNames[c]);
            // Skip nulled nodes — they are excluded from triangulation
            const isNulled = inst && inst.nulledNodes && inst.nulledNodes.has(k);
            if (included[c] && inst && inst.hasPoint(k) && !isNulled) {
                const cam = cameraMap[cameraNames[c]];
                const raw2d = inst.getPoint(k);
                rawForKeypoint.push(raw2d);
                if (cam && cam.undistortPoint) {
                    obsForKeypoint.push(cam.undistortPoint(raw2d));
                } else {
                    obsForKeypoint.push(raw2d);
                }
            } else {
                obsForKeypoint.push(null);
                rawForKeypoint.push(null);
            }
        }
        allObservations.push(obsForKeypoint);
        allObservationsRaw.push(rawForKeypoint);
    }

    return { allObservations: allObservations, allObservationsRaw: allObservationsRaw };
}

/**
 * Steps 3-5 of `triangulateAndReproject`: reproject `points3d` into every
 * camera and score it against the group's 2D. `allObservations` is the
 * undistorted observations Step 1 collected (after any outlier rejection) —
 * what the undistorted error is measured against.
 */
function _reprojectAndScore(instanceGroup, cameraNames, cameraMap, projMatrices, points3d, allObservations, numKeypoints) {
    // Step 3: Reproject to each camera, in the camera's native (distorted) pixel
    // space so reprojections align with the raw observed keypoints (the error in
    // Step 4 compares against the raw, still-distorted observations).
    const reprojections = {};
    for (let c = 0; c < cameraNames.length; c++) {
        reprojections[cameraNames[c]] = reprojectPointsCamera(points3d, cameraMap[cameraNames[c]]);
    }

    // Step 4: Compute per-camera reprojection errors
    const errorsPerCamera = {};
    let totalError = 0;
    let totalCount = 0;

    for (let c = 0; c < cameraNames.length; c++) {
        const camName = cameraNames[c];
        const inst = instanceGroup.getInstance(camName);
        const observed = [];
        for (let k = 0; k < numKeypoints; k++) {
            const isNulled = inst && inst.nulledNodes && inst.nulledNodes.has(k);
            if (inst && inst.hasPoint(k) && !isNulled) {
                observed.push(inst.getPoint(k));
            } else {
                observed.push(null);
            }
        }

        const cameraErrors = computeReprojectionErrors(observed, reprojections[camName]);
        errorsPerCamera[camName] = cameraErrors;

        for (let k = 0; k < cameraErrors.length; k++) {
            if (cameraErrors[k] != null) {
                totalError += cameraErrors[k];
                totalCount++;
            }
        }
    }

    const meanError = totalCount > 0 ? totalError / totalCount : null;

    // Step 5: Undistorted-space reprojection error. This is the space BA actually
    // optimizes in: compare the ideal (pinhole, un-distorted) reprojection against
    // the already-undistorted observations collected in Step 1. Reported alongside
    // the distorted-space error so the headline can show both; the per-view and
    // per-node breakdowns continue to use the distorted-space errors above.
    const errorsPerCameraUndistorted = {};
    let totalErrorUndist = 0;
    let totalCountUndist = 0;
    for (let c = 0; c < cameraNames.length; c++) {
        const camName = cameraNames[c];
        // Ideal reprojection (no re-distortion) for this camera.
        const idealReproj = reprojectPoints(points3d, projMatrices[c]);
        // Undistorted observations for this camera, per keypoint (from Step 1).
        const observedUndist = [];
        for (let k = 0; k < numKeypoints; k++) {
            observedUndist.push(allObservations[k][c]);
        }
        const camErrs = computeReprojectionErrors(observedUndist, idealReproj);
        errorsPerCameraUndistorted[camName] = camErrs;
        for (let k = 0; k < camErrs.length; k++) {
            if (camErrs[k] != null) {
                totalErrorUndist += camErrs[k];
                totalCountUndist++;
            }
        }
    }
    const meanErrorUndistorted = totalCountUndist > 0 ? totalErrorUndist / totalCountUndist : null;

    return {
        reprojections: reprojections,
        errors: errorsPerCamera,
        errorsUndistorted: errorsPerCameraUndistorted,
        meanError: meanError,
        meanErrorUndistorted: meanErrorUndistorted,
    };
}

/**
 * TEST-ONLY: the original allocation-heavy helpers next to their fast
 * replacements, so tests/test-triangulation-kernels.mjs can require the two to
 * agree bit for bit. Not part of the app's API.
 */
export const __triangulationKernelsForTest = {
    svd3x4, dltHomogeneousFlat, dltNormalMatrixFlat, smallestEigvec4Flat, smallestEigvec4Inverse,
    DltViewSystem, triangulatePointDLT,
    solveSmallestEigenvector4x4, matMul, matTranspose,
    projectAndJacobianCamera, projectAndJacobian,
    _projectAndJacobianCameraInto, _projectAndJacobianInto,
    _distortionFoldR2,
};


// ============================================
// Cross-view tracker geometry — moved here from ./triangulation.js (2026-10-12)
// so the tracker can run in a worker (pose/tracker-worker.js): Hungarian
// assignment, back-projection to rays, point-to-ray distance, and the
// fundamental matrix / epipolar error. ./triangulation.js re-exports them, so
// every existing import keeps working. Moved verbatim (bit-identical).
// ============================================

/**
 * Solve the assignment problem using the Hungarian algorithm.
 * Given an n x m cost matrix, returns the optimal assignment
 * that minimizes total cost.
 *
 * @param {number[][]} costMatrix - n x m cost matrix (n <= m)
 * @returns {number[]} assignment - assignment[i] = column assigned to row i (-1 if unassigned)
 */
export function hungarianAlgorithm(costMatrix) {
    var n = costMatrix.length;
    if (n === 0) return [];
    var m = costMatrix[0].length;
    if (m === 0) return new Array(n).fill(-1);

    // Clamp non-finite (Infinity / NaN) entries to a large finite sentinel.
    // An all-Infinity cost matrix would otherwise leave delta/j1 unchanged
    // inside the augmenting-path search (Infinity < Infinity === false),
    // sending j0 to -1 and dereferencing cost[NaN] on the next iteration.
    // Callers gate matches by a threshold (e.g., cost < 100) so spurious
    // assignments at the sentinel value are naturally filtered out.
    var SENTINEL = 1e15;
    var hasFinite = false;
    for (var ri = 0; ri < n; ri++) {
        for (var ci = 0; ci < m; ci++) {
            if (Number.isFinite(costMatrix[ri][ci])) { hasFinite = true; break; }
        }
        if (hasFinite) break;
    }
    if (!hasFinite) return new Array(n).fill(-1);

    // Ensure n <= m (more columns than rows)
    var transposed = false;
    var C;
    if (n > m) {
        transposed = true;
        C = [];
        for (var j = 0; j < m; j++) {
            C[j] = [];
            for (var i = 0; i < n; i++) {
                var v0 = costMatrix[i][j];
                C[j][i] = Number.isFinite(v0) ? v0 : SENTINEL;
            }
        }
        var tmp = n; n = m; m = tmp;
    } else {
        C = [];
        for (var i2 = 0; i2 < n; i2++) {
            C[i2] = new Array(m);
            for (var c2 = 0; c2 < m; c2++) {
                var v1 = costMatrix[i2][c2];
                C[i2][c2] = Number.isFinite(v1) ? v1 : SENTINEL;
            }
        }
    }

    // Pad to square if needed
    var sz = Math.max(n, m);
    var cost = [];
    for (var r = 0; r < sz; r++) {
        cost[r] = [];
        for (var c = 0; c < sz; c++) {
            cost[r][c] = (r < n && c < m) ? C[r][c] : 0;
        }
    }

    // u[i] and v[j] are potentials
    var u = new Array(sz + 1).fill(0);
    var v = new Array(sz + 1).fill(0);
    var p = new Array(sz + 1).fill(0);   // p[j] = row assigned to col j
    var way = new Array(sz + 1).fill(0); // way[j] = previous col in path

    for (var i1 = 1; i1 <= sz; i1++) {
        p[0] = i1;
        var j0 = 0;
        var minv = new Array(sz + 1).fill(Infinity);
        var used = new Array(sz + 1).fill(false);

        do {
            used[j0] = true;
            var i0 = p[j0];
            var delta = Infinity;
            var j1 = -1;

            for (var j = 1; j <= sz; j++) {
                if (used[j]) continue;
                var cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
                if (cur < minv[j]) {
                    minv[j] = cur;
                    way[j] = j0;
                }
                if (minv[j] < delta) {
                    delta = minv[j];
                    j1 = j;
                }
            }

            for (var j2 = 0; j2 <= sz; j2++) {
                if (used[j2]) {
                    u[p[j2]] += delta;
                    v[j2] -= delta;
                } else {
                    minv[j2] -= delta;
                }
            }

            j0 = j1;
        } while (p[j0] !== 0);

        do {
            var j3 = way[j0];
            p[j0] = p[j3];
            j0 = j3;
        } while (j0);
    }

    // Extract assignment
    var result;
    if (!transposed) {
        result = new Array(n).fill(-1);
        for (var j4 = 1; j4 <= sz; j4++) {
            if (p[j4] > 0 && p[j4] <= n && j4 <= m) {
                result[p[j4] - 1] = j4 - 1;
            }
        }
    } else {
        result = new Array(costMatrix.length).fill(-1);
        for (var j5 = 1; j5 <= sz; j5++) {
            if (p[j5] > 0 && p[j5] <= n && j5 <= m) {
                // transposed: row in C = col in original, col in C = row in original
                var origRow = j5 - 1;
                var origCol = p[j5] - 1;
                if (origRow < costMatrix.length && origCol < costMatrix[0].length) {
                    result[origRow] = origCol;
                }
            }
        }
    }

    return result;
}

/**
 * Compute camera center from a 3x4 projection matrix P.
 * The camera center is the null space of P: P * C = 0.
 * We find it via the smallest eigenvector of P^T * P.
 *
 * @param {number[][]} P - 3x4 projection matrix
 * @returns {number[]} [X, Y, Z] camera center in world coordinates
 */
export function cameraCenter(P) {
    var hit = _pGeometry(P);
    if (hit.center) return hit.center.slice();
    var PT = matTranspose(P);      // 4x3
    var PTP = matMul(PT, P);       // 4x4 symmetric
    var v = solveSmallestEigenvector4x4(PTP);
    var w = v[3];
    hit.center = [v[0] / w, v[1] / w, v[2] / w];
    return hit.center.slice();
}

// Per-projection-matrix memo for the geometry `cameraCenter` and
// `backProjectToRay(s)` derive from P alone (its null vector, and M⁻¹ with the
// centre −M⁻¹·p4). Track All asks for the rays once per detection per frame,
// and recomputing their geometry — then a 4x4 Jacobi eigen-solve plus four
// matMuls — was ~6.8 s of a 17 s run on HardFight_1kModels. Keyed by the P
// array itself (`Camera.projectionMatrix` is cached per camera) and VALIDATED
// on every hit against a snapshot of its 12 entries, so a P mutated in place
// recomputes rather than returning stale geometry. A hit returns exactly what
// a fresh computation would.
var _pGeomCache = new WeakMap();
function _pGeometry(P) {
    var e = _pGeomCache.get(P);
    if (e) {
        var snap = e.snap, same = true;
        for (var r = 0, k = 0; r < 3 && same; r++) {
            for (var c = 0; c < 4; c++, k++) {
                if (!Object.is(P[r][c], snap[k])) { same = false; break; }
            }
        }
        if (same) return e;
    }
    var snapNew = new Float64Array(12);
    for (var r2 = 0, k2 = 0; r2 < 3; r2++) for (var c2 = 0; c2 < 4; c2++, k2++) snapNew[k2] = P[r2][c2];
    e = { snap: snapNew, center: null, ray: undefined };
    _pGeomCache.set(P, e);
    return e;
}

// The rays through P = [M | p4]: M⁻¹ and the centre −M⁻¹·p4, memoized per P
// (see `_pGeometry`); null when M is singular (a camera with no finite centre).
// Read-only.
//
// NOT the line from the centre to the pseudo-inverse point P⁺·(u, v, 1), as
// these functions used to cast it: that point lies at infinity when the camera
// sits at the world origin (P = [M | 0] makes P⁺'s 4th row zero), so every
// direction came out NaN and Track All's 3D term silently dropped that camera.
function _rayBasis(P) {
    var e = _pGeometry(P);
    if (e.ray !== undefined) return e.ray;
    var Mi = invert3x3([
        [P[0][0], P[0][1], P[0][2]],
        [P[1][0], P[1][1], P[1][2]],
        [P[2][0], P[2][1], P[2][2]]
    ]);
    if (!Mi) return (e.ray = null);
    var tx = P[0][3], ty = P[1][3], tz = P[2][3];
    e.ray = {
        Mi: Mi,
        origin: [
            -(Mi[0][0] * tx + Mi[0][1] * ty + Mi[0][2] * tz),
            -(Mi[1][0] * tx + Mi[1][1] * ty + Mi[1][2] * tz),
            -(Mi[2][0] * tx + Mi[2][1] * ty + Mi[2][2] * tz)
        ]
    };
    return e.ray;
}

// Unit M⁻¹·(u, v, 1): the direction the camera sees (u, v) in, pointing in
// front of it for a P = K·[R | t]. Never zero, since M⁻¹ is invertible.
function _rayDirection(Mi, u, v) {
    var dx = Mi[0][0] * u + Mi[0][1] * v + Mi[0][2];
    var dy = Mi[1][0] * u + Mi[1][1] * v + Mi[1][2];
    var dz = Mi[2][0] * u + Mi[2][1] * v + Mi[2][2];
    var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    return [dx / len, dy / len, dz / len];
}

/**
 * Back-project a 2D point to a 3D ray using a 3x4 projection matrix.
 *
 * @param {number[]} point2d - [u, v] pixel coordinates
 * @param {number[][]} P - 3x4 projection matrix
 * @returns {{origin: number[], direction: (number[]|null)}} Ray origin (the
 *   camera centre) and unit direction; NaN origin and null direction when P
 *   has no finite centre (singular left 3x3)
 */
export function backProjectToRay(point2d, P) {
    var b = _rayBasis(P);
    if (!b) return { origin: [NaN, NaN, NaN], direction: null };
    return { origin: b.origin.slice(), direction: _rayDirection(b.Mi, point2d[0], point2d[1]) };
}

/**
 * Batch back-project multiple 2D points to 3D rays.
 * Computes the ray geometry once per P (memoized).
 *
 * @param {(number[]|null)[]} points2d - Array of [u,v] or null
 * @param {number[][]} P - 3x4 projection matrix
 * @returns {{origin: number[], directions: (number[]|null)[]}} Ray origin and
 *   directions; every direction null when P has no finite centre
 */
export function backProjectToRays(points2d, P) {
    var b = _rayBasis(P);
    var directions = [];
    for (var i = 0; i < points2d.length; i++) {
        var p = points2d[i];
        directions.push(p == null || !b ? null : _rayDirection(b.Mi, p[0], p[1]));
    }
    return { origin: b ? b.origin.slice() : [NaN, NaN, NaN], directions: directions };
}

/**
 * Compute perpendicular distance from a 3D point to a ray.
 *
 * @param {number[]} point - [x, y, z]
 * @param {number[]} rayOrigin - [x, y, z]
 * @param {number[]} rayDir - [dx, dy, dz] unit direction
 * @returns {number} perpendicular distance
 */
export function pointToRayDistance(point, rayOrigin, rayDir) {
    // Vector from ray origin to point
    var vx = point[0] - rayOrigin[0];
    var vy = point[1] - rayOrigin[1];
    var vz = point[2] - rayOrigin[2];

    // Project onto ray direction
    var proj = vx * rayDir[0] + vy * rayDir[1] + vz * rayDir[2];

    // Closest point on ray
    var cx = rayOrigin[0] + proj * rayDir[0];
    var cy = rayOrigin[1] + proj * rayDir[1];
    var cz = rayOrigin[2] + proj * rayDir[2];

    // Distance
    var dx = point[0] - cx;
    var dy = point[1] - cy;
    var dz = point[2] - cz;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Batch compute point-to-ray distances for arrays of points and directions.
 * Handles null entries in either array.
 *
 * @param {Float64Array} points - Flat [x,y,z] per node (all-NaN = missing)
 * @param {number[]} rayOrigin - [x, y, z]
 * @param {(number[]|null)[]} rayDirs - Array of [dx,dy,dz] or null
 * @returns {(number|null)[]} distances, null where either input is missing
 */
export function pointsToRayDistances(points, rayOrigin, rayDirs) {
    var results = [];
    var len = Math.min(points3dNodeCount(points), rayDirs.length);
    var p = [0, 0, 0];
    for (var i = 0; i < len; i++) {
        if (rayDirs[i] == null || !readPoint3d(points, i, p)) {
            results.push(null);
        } else {
            results.push(pointToRayDistance(p, rayOrigin, rayDirs[i]));
        }
    }
    return results;
}

/**
 * Compute the fundamental matrix from cam1 to cam2.
 * F = K2^{-T} * [t_rel]_x * R_rel * K1^{-1}
 *
 * This matches sleap-3d's compute_fundamental_matrix with normalized_points=False.
 *
 * @param {Camera} cam1 - First camera
 * @param {Camera} cam2 - Second camera
 * @returns {number[][]} 3x3 fundamental matrix
 */
export function computeFundamentalMatrix(cam1, cam2) {
    var R1 = cam1.rotationMatrix;
    var R2 = cam2.rotationMatrix;
    var t1 = cam1.tvec;
    var t2 = cam2.tvec;

    // Relative rotation: R_rel = R2 * R1^T
    var R1T = matTranspose(R1);  // 3x3
    var R_rel = mat3x3Multiply(R2, R1T);

    // Relative translation: t_rel = t2 - R_rel * t1
    var Rt1 = [
        R_rel[0][0] * t1[0] + R_rel[0][1] * t1[1] + R_rel[0][2] * t1[2],
        R_rel[1][0] * t1[0] + R_rel[1][1] * t1[1] + R_rel[1][2] * t1[2],
        R_rel[2][0] * t1[0] + R_rel[2][1] * t1[1] + R_rel[2][2] * t1[2]
    ];
    var t_rel = [t2[0] - Rt1[0], t2[1] - Rt1[1], t2[2] - Rt1[2]];

    // Skew-symmetric matrix [t_rel]_x
    var tx = [
        [0, -t_rel[2], t_rel[1]],
        [t_rel[2], 0, -t_rel[0]],
        [-t_rel[1], t_rel[0], 0]
    ];

    // Essential matrix: E = [t_rel]_x * R_rel
    var E = mat3x3Multiply(tx, R_rel);

    // Fundamental matrix: F = K2^{-T} * E * K1^{-1}
    var K1inv = invert3x3(cam1.matrix);
    var K2inv = invert3x3(cam2.matrix);
    var K2invT = matTranspose(K2inv);

    var temp = mat3x3Multiply(E, K1inv);
    var F = mat3x3Multiply(K2invT, temp);

    return F;
}

/**
 * Compute mean epipolar distance for a pair of keypoint arrays.
 * For each valid keypoint pair, computes the epiline from point1 using F,
 * then measures the distance of point2 to that epiline.
 *
 * @param {(number[]|null)[]} points1 - Keypoints in camera 1 (array of [x,y] or null)
 * @param {(number[]|null)[]} points2 - Keypoints in camera 2 (array of [x,y] or null)
 * @param {number[][]} F - 3x3 fundamental matrix (cam1 -> cam2)
 * @returns {number} Mean epipolar distance, or Infinity if no valid pairs
 */
export function epipolarError(points1, points2, F) {
    var totalError = 0;
    var count = 0;
    var len = Math.min(points1.length, points2.length);

    for (var i = 0; i < len; i++) {
        if (points1[i] == null || points2[i] == null) continue;

        var x1 = points1[i][0], y1 = points1[i][1];
        var x2 = points2[i][0], y2 = points2[i][1];

        // Epiline in camera 2: l = F * [x1, y1, 1]^T
        var la = F[0][0] * x1 + F[0][1] * y1 + F[0][2];
        var lb = F[1][0] * x1 + F[1][1] * y1 + F[1][2];
        var lc = F[2][0] * x1 + F[2][1] * y1 + F[2][2];

        // Distance of point2 to epiline: |x2^T * l| / ||l[:2]||
        var num = Math.abs(x2 * la + y2 * lb + lc);
        var den = Math.sqrt(la * la + lb * lb);
        if (den > 1e-15) {
            totalError += num / den;
            count++;
        }
    }

    return count > 0 ? totalError / count : Infinity;
}

/**
 * Compute an n x m cost matrix of epipolar errors between two arrays of
 * keypoint arrays (detections).
 *
 * @param {(number[]|null)[][]} detections1 - Array of n keypoint arrays from camera 1
 * @param {(number[]|null)[][]} detections2 - Array of m keypoint arrays from camera 2
 * @param {number[][]} F - 3x3 fundamental matrix (cam1 -> cam2)
 * @returns {number[][]} n x m cost matrix
 */
export function epipolarErrorMatrix(detections1, detections2, F) {
    var n = detections1.length;
    var m = detections2.length;
    var matrix = [];
    for (var i = 0; i < n; i++) {
        matrix[i] = [];
        for (var j = 0; j < m; j++) {
            matrix[i][j] = epipolarError(detections1[i], detections2[j], F);
        }
    }
    return matrix;
}
