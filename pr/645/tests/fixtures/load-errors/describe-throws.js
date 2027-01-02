// An exception at describe time: the tests after it never register.
TestFramework.describe('load-errors fixture: describe throws', function () {
    TestFramework.it('registers', function () {});
    throw new Error('thrown at describe time');
});
