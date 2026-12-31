/**
 * Unit tests for running a command that must not run forever.
 *
 * Runs against the built output, with Node.js itself as the command.
 */

import assert from 'node:assert/strict';

import { runLimited, shortError } from '../build/command.js';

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

describe('the short form of an error', () => {
    const failed = (stderr, more) => Object.assign(new Error('Command failed: uv pip install'), { stderr, ...more });

    it('is the reason, not the command and not the environment it worked on', () => {
        // What uv 0.12.7 printed, on Windows and with its own line breaks.
        const stderr =
            'Using Python 3.13.7 environment at: C:\\iobroker-data\\py\\python\\venv\r\n' +
            'error: Request failed after 3 retries in 8.5s\r\n' +
            '  Caused by: Failed to fetch: `https://pypi.org/simple/humanize/`\r\n';

        assert.equal(
            shortError(failed(stderr)),
            'error: Request failed after 3 retries in 8.5s Caused by: Failed to fetch: `https://pypi.org/simple/humanize/`',
        );
    });

    it('is the message where nothing else says why', () => {
        assert.equal(shortError(failed('')), 'Command failed: uv pip install');
        assert.equal(shortError(new Error('uv is missing')), 'uv is missing');
        assert.equal(shortError('no'), 'no');
    });

    it('names the timeout rather than what had been printed until then', () => {
        assert.equal(shortError(failed('Resolved 5 packages', { killed: true })), 'Command failed: uv pip install');
    });

    it('fits into a state', () => {
        const text = shortError(failed('x'.repeat(1000)));

        assert.equal(text.length, 300);
        assert.ok(text.endsWith('...'));
    });
});
