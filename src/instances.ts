/**
 * Stopping the instances of an adapter while its environment is replaced, and starting them again.
 *
 * An instance is stopped by clearing its `common.enabled`, which is what the admin UI does as well.
 * That setting outlives this process: if this adapter is killed before it could put it back, the
 * instance would stay disabled for good. So every instance is written down before it is stopped and
 * crossed out only after it has been enabled again, and what is still written down at the next start
 * is put right then.
 *
 * Written down in an object of this adapter rather than in a file: it lies in the same database as
 * the setting it is about, so a backup or a crash cannot keep the one and lose the other.
 */

import { once } from 'node:events';

/** Prefix every adapter and instance object carries. */
const SYSTEM_ADAPTER_PREFIX = 'system.adapter.';

/** The object whose `native.stoppedInstances` holds the stopped instances: `{ [id]: true }`. */
const NOTE_OBJECT = 'info.installing';

/** How long to wait for an instance to actually be gone before rebuilding its environment. */
const STOP_TIMEOUT_MS = 15_000;

/** How often to look while waiting for that. */
const STOP_POLL_MS = 250;

export class InstanceSwitch {
    /** Resolves when this adapter is being stopped */
    private readonly unloadStarted: Promise<unknown>;

    /**
     * @param adapter this adapter
     * @param unloading aborted when this adapter is being stopped
     */
    public constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly unloading: AbortSignal,
    ) {
        this.unloadStarted = once(unloading, 'abort');
    }

    /**
     * The enabled instances of an adapter.
     *
     * Only these are stopped and started again; one that the user switched off is never touched.
     *
     * @param adapterName name of the adapter without the `iobroker.` prefix
     * @returns full object ids, `system.adapter.<name>.<n>`
     */
    public async enabledInstancesOf(adapterName: string): Promise<string[]> {
        const view = await this.adapter.getObjectViewAsync('system', 'instance', {
            startkey: `${SYSTEM_ADAPTER_PREFIX}${adapterName}.`,
            endkey: `${SYSTEM_ADAPTER_PREFIX}${adapterName}.香`,
        });

        return (view?.rows ?? []).filter((row) => row.value?.common?.enabled).map((row) => row.value._id);
    }

    /**
     * Stop instances so that their environment can be replaced.
     *
     * js-controller notices the object change and shuts the process down. Waiting for that to happen
     * is the point -- the venv cannot be deleted while an interpreter inside it is running.
     *
     * @param ids what {@link enabledInstancesOf} returned
     */
    public async stop(ids: string[]): Promise<void> {
        for (const id of ids) {
            this.unloading.throwIfAborted();
            this.adapter.log.info(`Stopping ${id} to rebuild its environment`);
            await this.note(id, true);
            await this.adapter.extendForeignObjectAsync(id, { common: { enabled: false } });
        }

        await Promise.all(ids.map((id) => this.waitUntilStopped(id)));
    }

    /**
     * Enable instances again that {@link stop} disabled.
     *
     * Never throws: one instance that cannot be written must not keep the next one stopped.
     *
     * @param ids the ids that were handed to {@link stop}
     */
    public async start(ids: string[]): Promise<void> {
        for (const id of ids) {
            try {
                // Deleted in the meantime: writing to it would leave an object with nothing but
                // `enabled` in it.
                if (await this.adapter.getForeignObjectAsync(id)) {
                    this.adapter.log.info(`Starting ${id} again`);
                    await this.adapter.extendForeignObjectAsync(id, { common: { enabled: true } });
                }
                await this.note(id, false);
            } catch (e) {
                this.adapter.log.error(
                    `Could not start ${id} again, the next start of this adapter repeats it: ${(e as Error).message}`,
                );
            }
        }
    }

    /**
     * Enable the instances again that an earlier run of this adapter stopped and never started.
     *
     * Only where this adapter was the last one to write the instance. If somebody else was, it may
     * have been enabled and switched off again on purpose since, and that is not to be undone.
     */
    public async resume(): Promise<void> {
        const noted = (await this.adapter.getObjectAsync(NOTE_OBJECT))?.native?.stoppedInstances as
            Record<string, boolean> | undefined;

        for (const [id, stopped] of Object.entries(noted ?? {})) {
            if (!stopped) {
                continue;
            }

            const instance = await this.adapter.getForeignObjectAsync(id);

            if (instance && !instance.common.enabled) {
                if (instance.from === `${SYSTEM_ADAPTER_PREFIX}${this.adapter.namespace}`) {
                    this.adapter.log.info(`${id} is still stopped for a rebuild that was interrupted`);
                    await this.start([id]);
                    continue;
                }

                this.adapter.log.warn(
                    `${id} was stopped for a rebuild that was interrupted, but has been changed since -- ` +
                        'leaving it disabled. Enable it by hand if it should run.',
                );
            }

            await this.note(id, false);
        }
    }

    /**
     * Write down that an instance is stopped, or cross it out.
     *
     * A map rather than a list, because extending an object merges arrays by index and could never
     * remove an entry from one.
     *
     * @param id full object id of the instance
     * @param stopped whether this adapter is about to stop it
     */
    private async note(id: string, stopped: boolean): Promise<void> {
        await this.adapter.extendObjectAsync(NOTE_OBJECT, { native: { stoppedInstances: { [id]: stopped } } });
    }

    /**
     * Wait for an instance's process to be gone
     *
     * @param id full object id, `system.adapter.<name>.<n>`
     */
    private async waitUntilStopped(id: string): Promise<void> {
        const deadline = Date.now() + STOP_TIMEOUT_MS;

        while (Date.now() < deadline) {
            this.unloading.throwIfAborted();

            const alive = await this.adapter.getForeignStateAsync(`${id}.alive`);

            if (!alive?.val) {
                return;
            }
            // The adapter's own delay never ends once the adapter is being stopped.
            await Promise.race([this.adapter.delay(STOP_POLL_MS), this.unloadStarted]);
        }

        // Not fatal on its own: the build may still succeed, and if it does not, the error names
        // the real obstacle. Saying so beats a bare permission error further down.
        this.adapter.log.warn(`${id} did not stop within ${STOP_TIMEOUT_MS / 1000}s -- rebuilding anyway`);
    }
}
