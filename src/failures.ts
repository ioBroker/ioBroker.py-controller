/**
 * Remembering which builds failed, and when to try them again.
 *
 * Trying again at once is what must not happen: a build stops the instances and empties the venv, and
 * starting the instances again is an object change that leads to the next pass. Never trying again is
 * no answer either, because not every failure lies in the settings -- a package index that could not be
 * reached for a minute would leave an adapter without its environment until somebody notices.
 *
 * Nothing in the error tells the two apart reliably, so both are tried again, at growing intervals.
 *
 * Only in memory: a restart of this adapter is a reason to try again, like the rebuild buttons.
 */

/** How long to wait after the first failure. Each further one doubles it. */
const FIRST_RETRY_MS = 10 * 60_000;

/** The longest wait: a permanent failure is tried four times a day, which costs next to nothing. */
const LAST_RETRY_MS = 6 * 60 * 60_000;

/** A build that failed, and what it was attempted with. */
export interface FailedBuild {
    /** What it was built from, see `buildSignature` */
    signature: string;
    /** The gist of what went wrong, short enough for a state */
    error: string;
    /** How many attempts in a row have failed, not counting those made before their time */
    attempts: number;
    /** From when on it may be tried again without being asked for, in milliseconds since 1970 */
    retryAt: number;
}

export class FailedBuilds {
    /** By adapter name */
    private readonly failed = new Map<string, FailedBuild>();

    /**
     * Remember that a build failed.
     *
     * An attempt that somebody made by hand before the time had come starts the current interval
     * again, but does not lengthen it: pressing the button a few times during an outage must not
     * put off the attempt that would succeed after it.
     *
     * @param name name of the adapter
     * @param signature what it was built from
     * @param error what went wrong
     * @param now the current time, in milliseconds since 1970
     * @returns how long to wait before the next attempt, in milliseconds
     */
    public add(name: string, signature: string, error: string, now: number): number {
        const before = this.failed.get(name);
        let attempts = 1;

        if (before?.signature === signature) {
            attempts = now >= before.retryAt ? before.attempts + 1 : before.attempts;
        }

        const delay = Math.min(FIRST_RETRY_MS * 2 ** (attempts - 1), LAST_RETRY_MS);

        this.failed.set(name, { signature, error, attempts, retryAt: now + delay });

        return delay;
    }

    /**
     * The failure that still says something about an adapter, if there is one.
     *
     * @param name name of the adapter
     * @param signature what it would be built from now; anything else than at the failed attempt is a
     * new request that may well succeed
     */
    public get(name: string, signature: string): FailedBuild | undefined {
        const failed = this.failed.get(name);

        return failed?.signature === signature ? failed : undefined;
    }

    /**
     * Forget about it, because the build has succeeded.
     *
     * @param name name of the adapter
     */
    public delete(name: string): void {
        this.failed.delete(name);
    }
}
