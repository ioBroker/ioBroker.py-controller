/**
 * Unit tests for stopping the instances of an adapter and starting them again.
 *
 * Runs against the built output, so what is tested is what ships. The database is an object in
 * memory: what matters is what is left in it when this adapter dies between two writes, and that
 * cannot be brought about on purpose with a real one.
 */

import assert from 'node:assert/strict';

import { InstanceSwitch } from '../build/instances.js';

const OWN = 'system.adapter.py-controller.0';
const ADMIN = 'system.adapter.admin.0';

/** As much of the adapter class as the instances need, on top of a plain object as the database. */
function fakeAdapter(objects, states = {}) {
    const logged = [];
    const log = level => message => logged.push(`${level}: ${message}`);

    return {
        namespace: 'py-controller.0',
        objects,
        states,
        logged,
        log: { info: log('info'), warn: log('warn'), error: log('error') },
        getObjectViewAsync: async (_design, _view, { startkey, endkey }) => ({
            rows: Object.values(objects)
                .filter(obj => obj._id >= startkey && obj._id <= endkey)
                .map(value => ({ id: value._id, value })),
        }),
        getForeignObjectAsync: async id => objects[id],
        getObjectAsync: async id => objects[`py-controller.0.${id}`],
        getForeignStateAsync: async id => states[id],
        extendForeignObjectAsync: async (id, { common }) => {
            objects[id] = { ...objects[id], from: OWN, common: { ...objects[id]?.common, ...common } };
        },
        extendObjectAsync: async (id, { native }) => {
            const obj = objects[`py-controller.0.${id}`];
            obj.native.stoppedInstances = { ...obj.native.stoppedInstances, ...native.stoppedInstances };
        },
        delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
    };
}

/** A database with this adapter's own object and the given instances, `{ 'python.0': enabled }`. */
function database(instances) {
    const objects = { 'py-controller.0.info.installing': { _id: 'py-controller.0.info.installing', native: {} } };

    for (const [name, enabled] of Object.entries(instances)) {
        objects[`system.adapter.${name}`] = { _id: `system.adapter.${name}`, from: ADMIN, common: { enabled } };
    }

    return objects;
}

/** What is noted as stopped, without the entries that have been crossed out. */
const noted = objects =>
    Object.entries(objects['py-controller.0.info.installing'].native.stoppedInstances ?? {})
        .filter(([, stopped]) => stopped)
        .map(([id]) => id);

const enabled = (objects, name) => objects[`system.adapter.${name}`].common.enabled;

const instancesOf = adapter => new InstanceSwitch(adapter, new AbortController().signal);

describe('stopping and starting instances', () => {
    it('only concerns the enabled instances of that adapter', async () => {
        const adapter = fakeAdapter(database({ 'python.0': true, 'python.1': false, 'python-x.0': true }));

        assert.deepEqual(await instancesOf(adapter).enabledInstancesOf('python'), ['system.adapter.python.0']);
    });

    it('stops them, starts them again and leaves nothing noted', async () => {
        const objects = database({ 'python.0': true, 'python.1': false });
        const instances = instancesOf(fakeAdapter(objects));
        const ids = await instances.enabledInstancesOf('python');

        await instances.stop(ids);
        assert.equal(enabled(objects, 'python.0'), false);
        assert.deepEqual(noted(objects), ids);

        await instances.start(ids);
        assert.equal(enabled(objects, 'python.0'), true);
        assert.equal(enabled(objects, 'python.1'), false);
        assert.deepEqual(noted(objects), []);
    });

    it('notes an instance before it is stopped, not after', async () => {
        // Dying between the two writes must leave a note without a stopped instance, never a
        // stopped instance without a note.
        const objects = database({ 'python.0': true });
        const adapter = fakeAdapter(objects);
        adapter.extendForeignObjectAsync = () => Promise.reject(new Error('killed here'));

        await assert.rejects(instancesOf(adapter).stop(['system.adapter.python.0']), /killed here/);
        assert.deepEqual(noted(objects), ['system.adapter.python.0']);
    });

    it('waits until the process is gone', async () => {
        const adapter = fakeAdapter(database({ 'python.0': true }), {
            'system.adapter.python.0.alive': { val: true },
        });
        setTimeout(() => (adapter.states['system.adapter.python.0.alive'] = { val: false }), 300);
        const started = Date.now();

        await instancesOf(adapter).stop(['system.adapter.python.0']);
        assert.ok(Date.now() - started >= 250);
    });

    it('stops waiting when this adapter is being stopped itself', async () => {
        const adapter = fakeAdapter(database({ 'python.0': true }), {
            'system.adapter.python.0.alive': { val: true },
        });
        // js-controller does not resolve a delay once the adapter is shutting down.
        adapter.delay = () => new Promise(() => {});
        const unloading = new AbortController();
        const stopping = new InstanceSwitch(adapter, unloading.signal).stop(['system.adapter.python.0']);

        setTimeout(() => unloading.abort(), 20);
        await assert.rejects(stopping, { name: 'AbortError' });
    });

    it('does not bring back an instance that was deleted in the meantime', async () => {
        const objects = database({ 'python.0': true });
        const instances = instancesOf(fakeAdapter(objects));

        await instances.stop(['system.adapter.python.0']);
        delete objects['system.adapter.python.0'];
        await instances.start(['system.adapter.python.0']);

        assert.equal(objects['system.adapter.python.0'], undefined);
        assert.deepEqual(noted(objects), []);
    });

    it('starts the others when one cannot be written, and keeps the note for that one', async () => {
        const objects = database({ 'python.0': true, 'python.1': true });
        const adapter = fakeAdapter(objects);
        const instances = instancesOf(adapter);
        const ids = await instances.enabledInstancesOf('python');
        await instances.stop(ids);

        const write = adapter.extendForeignObjectAsync;
        adapter.extendForeignObjectAsync = (id, obj) =>
            id === ids[0] ? Promise.reject(new Error('no')) : write(id, obj);
        await instances.start(ids);

        assert.equal(enabled(objects, 'python.1'), true);
        assert.deepEqual(noted(objects), [ids[0]]);
        assert.ok(adapter.logged.some(line => line.startsWith('error: Could not start system.adapter.python.0')));
    });
});

describe('the start after a rebuild that never finished', () => {
    /** Stop `python.0`, and then nothing more: this adapter was killed. */
    async function killedDuringRebuild() {
        const objects = database({ 'python.0': true, 'python.1': false });
        const instances = instancesOf(fakeAdapter(objects));

        await instances.stop(await instances.enabledInstancesOf('python'));

        return objects;
    }

    it('enables the instance that was left stopped, and no other', async () => {
        const objects = await killedDuringRebuild();

        await instancesOf(fakeAdapter(objects)).resume();
        assert.equal(enabled(objects, 'python.0'), true);
        assert.equal(enabled(objects, 'python.1'), false);
        assert.deepEqual(noted(objects), []);
    });

    it('leaves an instance disabled that somebody else wrote since', async () => {
        // Enabled by hand after the crash and then switched off on purpose: to this adapter that
        // looks like its own doing, except for who wrote it.
        const objects = await killedDuringRebuild();
        objects['system.adapter.python.0'].from = ADMIN;
        const adapter = fakeAdapter(objects);

        await instancesOf(adapter).resume();
        assert.equal(enabled(objects, 'python.0'), false);
        assert.deepEqual(noted(objects), []);
        assert.ok(adapter.logged.some(line => line.startsWith('warn: system.adapter.python.0')));
    });

    it('has nothing to say about an instance that runs or is gone', async () => {
        for (const change of [
            objects => (objects['system.adapter.python.0'].common.enabled = true),
            objects => delete objects['system.adapter.python.0'],
        ]) {
            const objects = await killedDuringRebuild();
            change(objects);
            const adapter = fakeAdapter(objects);

            await instancesOf(adapter).resume();
            assert.deepEqual(adapter.logged, []);
            assert.deepEqual(noted(objects), []);
        }
    });

    it('does nothing after a rebuild that finished', async () => {
        const objects = database({ 'python.0': true });
        const instances = instancesOf(fakeAdapter(objects));
        await instances.stop(['system.adapter.python.0']);
        await instances.start(['system.adapter.python.0']);
        // Switched off by the user afterwards, by whatever means.
        objects['system.adapter.python.0'].common.enabled = false;

        await instancesOf(fakeAdapter(objects)).resume();
        assert.equal(enabled(objects, 'python.0'), false);
    });
});
