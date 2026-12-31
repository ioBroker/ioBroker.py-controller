/**
 * Unit tests for the one decision in this adapter that deletes something.
 *
 * Runs against the built output, so what is tested is what ships. A virtual environment is a few
 * hundred megabytes and minutes of downloading; the cost of the wrong answer here is not symmetric,
 * which is why the rule is pinned rather than left to reading.
 */

import assert from 'node:assert/strict';

import {
    adapterObjectId,
    buildSignature,
    hasCustomSettings,
    interpreterFindCommand,
    pruneDecision,
    systemVenvCommand,
    venvCommand,
} from '../build/environments.js';

describe('pruning environments', () => {
    it('keeps the environment of an installed adapter', () => {
        assert.equal(pruneDecision({ installed: true, stamped: true, venv: true }), 'keep');
    });

    it('keeps it even when the adapter has no instance yet', () => {
        // "Installed" is decided by the adapter's directory, not by an instance object. Between
        // `iobroker add` and configuring it there is a window with an environment and no instance,
        // and deleting there would undo the build that had just finished.
        assert.equal(pruneDecision({ installed: true, stamped: false, venv: true }), 'keep');
    });

    it('keeps a half-built environment while the adapter is there', () => {
        // A build interrupted by a restart leaves a directory with neither stamp nor venv. It is
        // rebuilt on the next pass; it is not rubbish to clear away.
        assert.equal(pruneDecision({ installed: true, stamped: false, venv: false }), 'keep');
    });

    it('removes what an uninstalled adapter left behind', () => {
        assert.equal(pruneDecision({ installed: false, stamped: true, venv: true }), 'remove');
    });

    it('removes it on either sign of ours, not only on both', () => {
        // A build that failed after the stamp but before the venv, or a stamp lost to a crash. One
        // is enough: both are directories this adapter created and nothing else will clean up.
        assert.equal(pruneDecision({ installed: false, stamped: true, venv: false }), 'remove');
        assert.equal(pruneDecision({ installed: false, stamped: false, venv: true }), 'remove');
    });

    it('leaves a directory that is not ours', () => {
        // Somebody's backup, a hand-built venv, a leftover from an older layout. The adapter being
        // gone is the reason to delete; this is the check that the directory is what that reason
        // applies to.
        assert.equal(pruneDecision({ installed: false, stamped: false, venv: false }), 'foreign');
    });
});

describe('buildSignature', () => {
    const inputs = {
        version: '1.2.3',
        editable: false,
        dependencyHash: 'abcdef0123456789',
        userPackages: ['humanize==4.9.0', 'requests'],
    };

    it('is the same for the same inputs', () => {
        assert.equal(buildSignature(inputs), buildSignature({ ...inputs, userPackages: [...inputs.userPackages] }));
    });

    it('does not depend on the order of the packages', () => {
        // A failed build must stay blocked when somebody merely reorders the list: uv would fail
        // the same way.
        assert.equal(buildSignature(inputs), buildSignature({ ...inputs, userPackages: ['requests', 'humanize==4.9.0'] }));
    });

    it('changes with the version, the dependencies or a package', () => {
        const base = buildSignature(inputs);

        assert.notEqual(buildSignature({ ...inputs, version: '1.2.4' }), base);
        assert.notEqual(buildSignature({ ...inputs, dependencyHash: '0000000000000000' }), base);
        assert.notEqual(buildSignature({ ...inputs, editable: true }), base);
        assert.notEqual(buildSignature({ ...inputs, userPackages: ['humanize>=4.10', 'requests'] }), base);
        assert.notEqual(buildSignature({ ...inputs, userPackages: ['requests'] }), base);
    });
});

describe('venvCommand', () => {
    const target = { venvDir: '/data/py/pyexample/venv', pythonDir: '/opt/adapters/pyexample/python' };

    it('creates the environment where it belongs, replacing what is there', () => {
        assert.deepEqual(venvCommand(target).args, ['venv', '--clear', '/data/py/pyexample/venv']);
    });

    it('runs in the adapter sources, so uv sees requires-python', () => {
        // The whole reason this function exists. uv reads `requires-python` only from a
        // pyproject.toml in its working directory; run anywhere else it takes the first
        // interpreter on PATH, and on a host whose first Python is too old the install afterwards
        // fails on a version conflict rather than uv fetching a suitable one.
        assert.equal(venvCommand(target).options.cwd, '/opt/adapters/pyexample/python');
    });
});

describe('building without uv\'s trampoline', () => {
    const target = { venvDir: '/data/py/pyexample/venv', pythonDir: '/opt/adapters/pyexample/python' };

    it('asks uv for the interpreter where requires-python is readable', () => {
        const find = interpreterFindCommand(target);

        assert.deepEqual(find.args, ['python', 'find']);
        // Same reason as for venvCommand: asked anywhere else, uv can name an interpreter the
        // adapter cannot use.
        assert.equal(find.options.cwd, '/opt/adapters/pyexample/python');
    });

    it('builds the environment with that interpreter, not with uv', () => {
        // The point of the whole detour. `uv venv` leaves a trampoline at Scripts\\python.exe on
        // Windows, which starts the real interpreter as a child: js-controller then supervises a
        // stub instead of the process its adapter runs in. `python -m venv` copies the interpreter.
        const venv = systemVenvCommand('/usr/bin/python3.13', target);

        assert.equal(venv.command, '/usr/bin/python3.13');
        assert.deepEqual(venv.args, ['-m', 'venv', '--clear', '--without-pip', '/data/py/pyexample/venv']);
        assert.equal(venv.options.cwd, '/opt/adapters/pyexample/python');
    });

    it('does not ask for pip, so ensurepip is not needed', () => {
        // Debian and Raspberry Pi OS ship the venv module without ensurepip unless python3-venv is
        // installed. uv installs the packages, so the environment has no use for pip anyway.
        assert.ok(systemVenvCommand('/usr/bin/python3', target).args.includes('--without-pip'));
    });
});

describe('the id an adapter is reported under', () => {
    it('keeps every name js-controller handles', () => {
        // instanceManager.js reacts to `system.adapter.[a-zA-Z0-9-_]+.<n>` and to nothing else.
        // An installation that already has these channels must find them again after an update.
        for (const name of ['python', 'pyexample', 'vis-2', 'my_adapter', 'Energy-3']) {
            assert.equal(adapterObjectId(name), `adapters.${name}`);
        }
    });

    it('lets nothing through that changes the level or is no valid id', () => {
        assert.equal(adapterObjectId('a.b'), 'adapters.a_b');
        assert.equal(adapterObjectId('my backup'), 'adapters.my_backup');
        assert.equal(adapterObjectId('x*?[]"\'ä'), 'adapters.x_______');
    });
});

describe('custom settings of an object', () => {
    const state = custom => ({ type: 'state', common: { name: 'x', custom } });

    it('are found, whichever adapter they belong to', () => {
        assert.equal(hasCustomSettings(state({ 'history.0': { enabled: true } })), true);
        // Switched off is still a setting somebody made.
        assert.equal(hasCustomSettings(state({ 'sql.0': { enabled: false } })), true);
    });

    it('are not found where there are none', () => {
        assert.equal(hasCustomSettings(state(undefined)), false);
        assert.equal(hasCustomSettings(state(null)), false);
        assert.equal(hasCustomSettings(state({})), false);
        // How a removed setting looks until js-controller has cleaned it up.
        assert.equal(hasCustomSettings(state({ 'history.0': null })), false);
    });
});
