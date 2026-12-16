// A SyntaxError: the stray `});` that once dropped every test of
// tests/test-slp-merge.js while the run still read "N/N passed".
TestFramework.describe('load-errors fixture: syntax error', function () {
    TestFramework.it('never registers', function () {});
});
});
