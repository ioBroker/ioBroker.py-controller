/**
 * Doing one thing after the other.
 *
 * A rebuild can be asked for by hand while an automatic one is running, and it causes automatic
 * ones itself: stopping an instance is an object change, and a half-built environment is one that
 * needs building. Two builds at once would empty the venv underneath each other.
 */
export class Queue {
    /** Settles when everything that was handed in so far has ended; never rejects */
    private last: Promise<unknown> = Promise.resolve();

    /**
     * Run a task as soon as all tasks before it have ended, however they ended.
     *
     * @param task what to run; what it needs to know it should look up itself, because the tasks
     * before it may have changed it
     * @returns what the task returns, or its error
     */
    public run<T>(task: () => Promise<T>): Promise<T> {
        const result = this.last.then(task);

        this.last = result.catch(() => undefined);

        return result;
    }

    /** Wait until everything that was handed in so far has ended. */
    public async idle(): Promise<void> {
        await this.last;
    }
}
