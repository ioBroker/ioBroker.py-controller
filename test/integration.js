/**
 * Integration tests.
 *
 * A real js-controller is installed into a temporary directory, this adapter is installed into it
 * and started. That covers what unit tests cannot: that the adapter survives its own startup
 * against a real controller and answers on the messagebox.
 *
 * The `check` command is the interesting one to exercise here, because it is the piece a user
 * reaches for when something is wrong -- if it throws, it does so exactly when it is needed most.
 *
 * Rebuilding is done with a Python adapter from `fixtures`, whose installation takes a few seconds.
 * Only the adapter under test runs here, no controller that would start or stop instances, so its
 * instance is nothing but an object -- which is all that stopping and starting it writes to.
 */

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import testing from '@iobroker/testing';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEMO = 'iobroker.slowdemo';
const DEMO_INSTANCE = 'system.adapter.slowdemo.0';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const demoDir = harness => path.join(harness.testAdapterDir, '..', DEMO);

/** Create one enabled instance of the Python adapter from `fixtures`, without installing it. */
async function addDemoInstance(harness, native = {}) {
    await harness.objects.setObjectAsync(DEMO_INSTANCE, {
        type: 'instance',
        common: { name: 'slowdemo', version: '1.0.0', platform: 'Python', enabled: true },
        native,
    });
}

/** Install the Python adapter from `fixtures` with one enabled instance. */
async function installDemo(harness, native) {
    await fs.cp(path.join(root, 'test/fixtures', DEMO), demoDir(harness), { recursive: true });
    await addDemoInstance(harness, native);
}

const demoState = async (harness, name) =>
    (await harness.states.getStateAsync(`py-controller.0.adapters.slowdemo.${name}`))?.val;

const rebuildDemo = harness =>
    new Promise(resolve => harness.sendTo('py-controller.0', 'rebuild', { name: 'slowdemo' }, resolve));

/** Remove all of it again: on a developer's machine the next run starts with the same directory. */
async function removeDemo(harness) {
    // Windows: what a killed uv had started itself runs to its end and holds on to its directory.
    const patiently = { recursive: true, force: true, maxRetries: 10, retryDelay: 500 };

    await harness.stopAdapter();
    await harness.objects.delObjectAsync(DEMO_INSTANCE);
    await fs.rm(demoDir(harness), patiently);
    await fs.rm(path.join(harness.testAdapterDir, '../../iobroker-data/py/slowdemo'), patiently);
}

const countLogs = (harness, text) => harness.getLogs().filter(({ message }) => message.includes(text)).length;

testing.tests.integration(root, {
    defineAdditionalTests({ suite }) {
        suite('the readiness check', getHarness => {
            /** Ask the running adapter for a diagnosis. */
            const check = harness =>
                new Promise(resolve => harness.sendTo('py-controller.0', 'check', null, resolve));

            it('answers with rows for the settings page', async function () {
                this.timeout(120_000);
                const harness = getHarness();

                await harness.startAdapterAndWait();

                const response = await check(harness);

                // The button writes these two straight into the form, where a text field and a
                // table are bound to them. Both start with an underscore, which is what keeps a
                // diagnosis out of the saved configuration.
                assert.ok(response, 'the check returned nothing');
                assert.ok(response.native, 'the check must answer with native values');
                assert.equal(typeof response.native._diagnosedAt, 'string');
                assert.ok(Array.isArray(response.native._diagnosis), '_diagnosis must be a list of rows');
                assert.ok(response.native._diagnosis.length, 'the diagnosis is empty');

                for (const row of response.native._diagnosis) {
                    assert.equal(typeof row.ok, 'boolean', 'every row needs its checkbox');
                    assert.ok(['ok', 'warning', 'error'].includes(row.severity), `unknown severity ${row.severity}`);
                    assert.equal(typeof row.subject, 'string');
                    assert.equal(typeof row.detail, 'string');
                    assert.equal(typeof row.hint, 'string');
                }

                // Every check the diagnosis knows about should appear, whatever its outcome.
                const subjects = response.native._diagnosis.map(row => row.subject);
                for (const subject of ['Platform', 'Environment directory', 'uv']) {
                    assert.ok(subjects.includes(subject), `the diagnosis does not mention ${subject}`);
                }
            });

            it('does not install uv as a side effect', async function () {
                this.timeout(120_000);
                const harness = getHarness();

                await harness.startAdapterAndWait();

                // Running the check twice must say the same thing about uv. If checking were to
                // fetch uv, the second run would report it as present and the check would be
                // useless for finding out what a machine actually has.
                const uvRow = response => response.native._diagnosis.find(row => row.subject === 'uv');

                const first = uvRow(await check(harness));
                const second = uvRow(await check(harness));

                assert.deepEqual(second, first, 'the check changed what it was checking');
            });
        });

        suite('rebuilding an environment', getHarness => {
            after(async function () {
                this.timeout(30_000);
                await removeDemo(getHarness());
            });

            it('builds once when asked by hand, although stopping the instance is a change it reacts to', async function () {
                this.timeout(240_000);
                const harness = getHarness();

                await installDemo(harness);
                await harness.startAdapterAndWait(true);
                // The start has gone through all environments. Next to them lies the uv it downloaded,
                // unless the machine has one of its own.
                assert.equal(countLogs(harness, 'does not look like an environment'), 0);
                harness.clearLogs();

                assert.deepEqual(await rebuildDemo(harness), { ok: true });

                // Long enough for a second build to have started, had there been a reason for one.
                await wait(5_000);

                assert.equal(countLogs(harness, 'Building environment for slowdemo'), 1);
                assert.equal(countLogs(harness, `Stopping ${DEMO_INSTANCE}`), 1);
                assert.equal(countLogs(harness, `Starting ${DEMO_INSTANCE}`), 1);
                assert.equal((await harness.objects.getObjectAsync(DEMO_INSTANCE)).common.enabled, true);
                assert.equal(await demoState(harness, 'ready'), true);
            });
        });

        suite('being stopped while it builds an environment', getHarness => {
            after(async function () {
                this.timeout(30_000);
                await removeDemo(getHarness());
            });

            it('leaves no instance disabled without a note to enable it again', async function () {
                this.timeout(120_000);
                const harness = getHarness();
                const enabled = async () => (await harness.objects.getObjectAsync(DEMO_INSTANCE)).common.enabled;

                await installDemo(harness);
                await harness.startAdapterAndWait();

                while (!countLogs(harness, 'Building environment for slowdemo')) {
                    await wait(100);
                }
                // Into the installation, which takes five seconds.
                await wait(2_000);
                assert.equal(await enabled(), false);
                await harness.stopAdapter();

                assert.equal(countLogs(harness, 'Environment for slowdemo 1.0.0 is ready'), 0);

                // js-controller gives an adapter half a second to end. Usually that is enough to enable
                // the instance; if not, the note is what the next start goes by.
                const note = await harness.objects.getObjectAsync('py-controller.0.info.installing');
                assert.ok((await enabled()) || note.native.stoppedInstances[DEMO_INSTANCE]);
            });
        });

        suite('a build that fails', getHarness => {
            after(async function () {
                this.timeout(30_000);
                await removeDemo(getHarness());
            });

            it('is not repeated right away, but as soon as the settings change', async function () {
                this.timeout(240_000);
                const harness = getHarness();

                // Nothing can satisfy both, with or without a network.
                await installDemo(harness, { userPackages: ['humanize==4.9.0', 'humanize>=4.10'] });
                await harness.startAdapterAndWait(true);
                assert.equal(countLogs(harness, 'Building environment for slowdemo'), 1);
                assert.equal(countLogs(harness, 'Could not build the environment for slowdemo'), 1);
                assert.match(await demoState(harness, 'status'), /^build failed for these settings: (?!Using).*humanize.*; next attempt at /);

                // Any change to the instance leads to a new pass, which must not lead to a new build.
                harness.clearLogs();
                await addDemoInstance(harness, { userPackages: ['humanize>=4.10', 'humanize==4.9.0'], other: 1 });
                await wait(5_000);
                assert.equal(countLogs(harness, 'Building environment for slowdemo'), 0);
                assert.equal(countLogs(harness, `Stopping ${DEMO_INSTANCE}`), 0);

                await addDemoInstance(harness, { userPackages: [] });
                while ((await demoState(harness, 'status')) !== 'ready') {
                    await wait(250);
                }
                assert.equal(countLogs(harness, 'Building environment for slowdemo'), 1);
            });
        });

        suite('an instance whose adapter is not installed here', getHarness => {
            after(async function () {
                this.timeout(30_000);
                await removeDemo(getHarness());
            });

            it('is left alone', async function () {
                this.timeout(120_000);
                const harness = getHarness();

                await addDemoInstance(harness);
                await harness.startAdapterAndWait(true);
                assert.equal(await demoState(harness, 'status'), 'not installed');
                assert.equal(await demoState(harness, 'version'), '');

                await addDemoInstance(harness, { other: 1 });
                await wait(4_000);
                assert.match((await rebuildDemo(harness)).error, /not installed on this host/);

                assert.equal(countLogs(harness, 'Building environment for slowdemo'), 0);
                assert.equal(countLogs(harness, `Stopping ${DEMO_INSTANCE}`), 0);
            });
        });
    },
});
