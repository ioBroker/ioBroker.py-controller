/**
 * Running a command that must not run forever.
 *
 * Building an environment is a chain of external programs, and this adapter waits for each of them.
 * One that never comes back would leave the adapter it belongs to stopped and every later rebuild
 * waiting, so each gets a limit, and each ends when this adapter is stopped.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface CommandLimits {
    /** Working directory of the command */
    cwd?: string;
    /** After how many milliseconds the command is killed */
    timeout: number;
    /** Kills the command as soon as it is aborted */
    signal: AbortSignal;
}

/**
 * Run a command to its end, or until it is out of time or aborted.
 *
 * Killed with SIGKILL, not asked to stop: the caller goes on as soon as this returns, and nothing
 * may still be writing to an environment that is about to be built again.
 *
 * @param command the program to run
 * @param args its arguments
 * @param limits where it runs and what ends it early
 * @returns what it printed on stdout
 */
export async function runLimited(command: string, args: string[], limits: CommandLimits): Promise<string> {
    try {
        const { stdout } = await run(command, args, { ...limits, killSignal: 'SIGKILL' });

        return stdout;
    } catch (e) {
        const error = e as Error & { killed?: boolean };

        // Only the timeout sets this; without it the message would be a bare "Command failed".
        if (error.killed) {
            error.message = `Not finished after ${limits.timeout / 60_000} minutes, stopped. ${error.message}`;
        }

        throw error;
    }
}

/** How much of an error fits into a state that somebody reads in a table. */
const SHORT_ERROR_LENGTH = 300;

/**
 * The part of a failed command's error worth showing in a state.
 *
 * The message of a failed command starts with the whole command line, which says what was run but
 * not why it failed. uv puts the reason on stderr, below a line that only names the environment it
 * works on.
 *
 * @param e what the command threw
 */
export function shortError(e: unknown): string {
    const { stderr, killed } = (e ?? {}) as { stderr?: unknown; killed?: boolean };
    // What was printed before the time was up is progress, not the reason.
    const reason = typeof stderr === 'string' && !killed ? toLine(stderr) : '';
    const text = reason || toLine(e instanceof Error ? e.message : String(e));

    return text.length > SHORT_ERROR_LENGTH ? `${text.slice(0, SHORT_ERROR_LENGTH - 3)}...` : text;
}

/**
 * Put an output into one line, without what uv says about the environment it uses.
 *
 * @param output what a command printed
 */
function toLine(output: string): string {
    return output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !/^Using (?:C?Python|PyPy) .* environment at: /.test(line))
        .join(' ');
}
