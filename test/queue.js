/**
 * Unit tests for doing one thing after the other.
 *
 * Runs against the built output, so what is tested is what ships.
 */

import assert from 'node:assert/strict';

import { Queue } from '../build/queue.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('a queue', () => {
    it('starts a task only after the one before it has ended', async () => {
        const queue = new Queue();
        const events = [];
        const task = (name, ms) => async () => {
            events.push(`${name} starts`);
            await wait(ms);
            events.push(`${name} ends`);
            return name;
        };

        assert.deepEqual(await Promise.all([queue.run(task('a', 30)), queue.run(task('b', 0))]), ['a', 'b']);
        assert.deepEqual(events, ['a starts', 'a ends', 'b starts', 'b ends']);
    });

    it('hands an error to whoever asked, and goes on', async () => {
        const queue = new Queue();
        const failing = queue.run(() => Promise.reject(new Error('no')));
        const next = queue.run(async () => 'done');

        await assert.rejects(failing, /^Error: no$/);
        assert.equal(await next, 'done');
    });

    it('is idle when the last task has ended, even with an error', async () => {
        const queue = new Queue();
        let ended = false;

        await queue.idle();
        const failing = queue.run(async () => {
            await wait(20);
            ended = true;
            throw new Error('no');
        });
        failing.catch(() => {});

        await queue.idle();
        assert.equal(ended, true);
    });
});
