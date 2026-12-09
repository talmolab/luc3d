/**
 * folder-keeps-other-sessions.mjs — the single-`.slp` folder loader opens only a file's
 * first session, eagerly, and a save keeps the others whole: sections I to R of
 * `lazy-keeps-other-sessions.mjs`, which holds the files, the checks and their list.
 * A file of its own because the two routes together take too long for one file on CI.
 *
 * Needs `uv` for Python (skipped without it).
 *
 * Run: node tests/e2e/folder-keeps-other-sessions.mjs   (serves the app with the e2e harness, on a free port)
 *      SECTIONS=JK only those sections; FILES=rich,legacy only those files in section I.
 */
process.env.ROUTE = 'folder';
await import('./lazy-keeps-other-sessions.mjs');
