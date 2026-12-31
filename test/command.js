/**
 * Unit tests for running a command that must not run forever.
 *
 * Runs against the built output, with Node.js itself as the command.
 */

import assert from 'node:assert/strict';

import { runLimited } from '../build/command.js';

const HANGING = ['-e', 'setInterval(() => {}, 1000)'];

describe('a command with a limit', () => {
    const signal = new AbortController().signal;

    it('returns what the command printed', async () => {
        assert.equal(await runLimited(process.execPath, ['-e', 'console.log("hi")'], { timeout: 20_000, signal }), 'hi\n');
    });

    it('ends one that hangs, and says so', async () => {
        await assert.rejects(runLimited(process.execPath, HANGING, { timeout: 300, signal }), /^Error: Not finished after/);
    });

    it('does not call an ordinary failure a timeout', async () => {
        await assert.rejects(
            runLimited(process.execPath, ['-e', 'console.error("why"); process.exit(3)'], { timeout: 20_000, signal }),
            e => e.code === 3 && e.stderr.includes('why') && !e.message.includes('Not finished'),
        );
    });

    it('ends when it is aborted, and does not even start afterwards', async () => {
        const unloading = new AbortController();
        const running = runLimited(process.execPath, HANGING, { timeout: 20_000, signal: unloading.signal });

        setTimeout(() => unloading.abort(), 100);
        await assert.rejects(running, { name: 'AbortError' });
        await assert.rejects(runLimited(process.execPath, HANGING, { timeout: 20_000, signal: unloading.signal }), {
            name: 'AbortError',
        });
    });
});
