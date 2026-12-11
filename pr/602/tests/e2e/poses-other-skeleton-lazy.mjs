/**
 * poses-other-skeleton-lazy.mjs — poses on a skeleton their session does not show, on the
 * lazy route (large projects): sections J to M of `poses-other-skeleton.mjs`, which holds
 * the files, the checks and their list. A file of its own because all the sections
 * together take too long for one file on CI.
 *
 * Needs `uv` for Python (skipped without it).
 *
 * Run: node tests/e2e/poses-other-skeleton-lazy.mjs   (serves the app itself)
 *      SECTIONS=JK only those sections.
 */
process.env.SECTIONS = process.env.SECTIONS || 'JKLM';
await import('./poses-other-skeleton.mjs');
