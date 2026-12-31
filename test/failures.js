/**
 * Unit tests for remembering failed builds and when to try them again.
 *
 * Runs against the built output, so what is tested is what ships. The time is an argument, because
 * nobody wants to wait six hours for a test.
 */

import assert from 'node:assert/strict';

import { FailedBuilds } from '../build/failures.js';

const MINUTE = 60_000;

describe('failed builds', () => {
    /** Fail `times` in a row, each time exactly when it is due, and return the waits in minutes. */
    function failRepeatedly(builds, times) {
        const waits = [];
        let now = 0;

        for (let i = 0; i < times; i++) {
            const delay = builds.add('python', 'a', 'no', now);
            waits.push(delay / MINUTE);
            now += delay;
        }

        return waits;
    }

    it('are tried again at growing intervals, but at least every six hours', () => {
        assert.deepEqual(failRepeatedly(new FailedBuilds(), 9), [10, 20, 40, 80, 160, 320, 360, 360, 360]);
    });

    it('still wait at most six hours after a very long time', () => {
        assert.equal(failRepeatedly(new FailedBuilds(), 2_000).at(-1), 360);
    });

    it('say when and why', () => {
        const builds = new FailedBuilds();

        builds.add('python', 'a', 'no network', 1_000);
        const failed = builds.get('python', 'a');

        assert.equal(failed.error, 'no network');
        assert.equal(failed.retryAt, 1_000 + 10 * MINUTE);
    });

    it('do not wait longer because somebody tried by hand in between', () => {
        const builds = new FailedBuilds();

        builds.add('python', 'a', 'no', 0);
        for (const now of [1, 2, 3]) {
            assert.equal(builds.add('python', 'a', 'no', now * MINUTE), 10 * MINUTE);
        }
        assert.equal(builds.get('python', 'a').retryAt, 13 * MINUTE);
    });

    it('mean nothing for other settings, and start from the beginning with them', () => {
        const builds = new FailedBuilds();

        failRepeatedly(builds, 5);
        assert.equal(builds.get('python', 'b'), undefined);
        assert.equal(builds.add('python', 'b', 'no', 0), 10 * MINUTE);
    });

    it('are kept apart by adapter and forgotten after a success', () => {
        const builds = new FailedBuilds();

        builds.add('python', 'a', 'no', 0);
        assert.equal(builds.get('pyexample', 'a'), undefined);

        builds.delete('python');
        assert.equal(builds.get('python', 'a'), undefined);
        assert.equal(builds.add('python', 'a', 'no', 0), 10 * MINUTE);
    });
});
