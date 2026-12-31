/**
 * Deciding what to do with a directory under the environment root.
 *
 * On its own, and tested on its own, because this is the one place in this adapter that deletes
 * something a user cannot get back cheaply. A virtual environment is a few hundred megabytes and
 * minutes of downloading; removing one that is still in use turns a working installation into an
 * adapter that will not start until it is rebuilt.
 *
 * The decision is kept apart from the filesystem work so that the rule can be stated and checked
 * without a directory tree to set up: what the caller supplies is three answers, and what comes
 * back is which of the three things to do.
 */

/** What to do with one directory under the environment root. */
export type PruneDecision =
    /** The adapter is still installed. Leave it alone. */
    | 'keep'
    /** The adapter is gone and this is an environment we built. Remove it. */
    | 'remove'
    /** The adapter is gone but this is not one of ours. Leave it, and say so. */
    | 'foreign';

/** What is known about one directory under the environment root. */
export interface EnvironmentFacts {
    /**
     * The adapter this directory is named after is installed on this host.
     *
     * Installed, not "has an instance". An adapter that has been added but not yet configured has
     * no instance object and would otherwise lose the environment that was just built for it.
     */
    installed: boolean;
    /** The directory carries the stamp file this adapter writes. */
    stamped: boolean;
    /** The directory carries a `venv` directory. */
    venv: boolean;
}

/**
 * Decide what to do with one directory under the environment root.
 *
 * Two conditions have to hold before anything is deleted, and they answer different questions.
 * "Is the adapter gone" is the reason to delete; "does this look like ours" is the check that the
 * directory is the thing that reason applies to. A user who put something else under the
 * environment root -- a backup, a hand-built venv, a directory left by an older layout -- keeps it.
 *
 * @param facts what is known about the directory
 * @returns which of the three things to do with it
 */
export function pruneDecision(facts: EnvironmentFacts): PruneDecision {
    if (facts.installed) {
        return 'keep';
    }

    if (!facts.stamped && !facts.venv) {
        return 'foreign';
    }

    return 'remove';
}

/** What an environment is built from, as far as deciding whether a build can turn out differently. */
export interface BuildInputs {
    /** `common.version` of the adapter */
    version: string;
    /** Whether the package is installed linked to its sources */
    editable: boolean;
    /** Hash over pyproject.toml; undefined when there is none to read */
    dependencyHash?: string;
    /** Extra packages the instances asked for */
    userPackages: string[];
}

/**
 * Condense what a build depends on into one comparable string.
 *
 * A build that failed fails the same way again as long as none of this changes -- uv answers an
 * unsatisfiable set of requirements identically every time. Comparing against the signature of the
 * failed attempt is what tells "try again" from "this is still the same impossible request".
 *
 * The packages are sorted here as well, so the order somebody typed them in is not a change.
 *
 * @param inputs what the environment is built from
 */
export function buildSignature(inputs: BuildInputs): string {
    return JSON.stringify([
        inputs.version,
        inputs.editable,
        inputs.dependencyHash ?? null,
        [...inputs.userPackages].sort(),
    ]);
}

/** Where an adapter's environment is built and what it is built from. */
export interface VenvTarget {
    /** The venv directory to create, `<envRoot>/<adapter>/venv` */
    venvDir: string;
    /** The adapter's `python/` directory, which holds its `pyproject.toml` */
    pythonDir: string;
}

/**
 * The `uv venv` invocation that creates an adapter's environment.
 *
 * Small enough to look pointless, and it is here for the one thing that is not obvious: the
 * working directory. uv reads `requires-python` from a `pyproject.toml` in the directory it runs
 * in, and nowhere else -- so running it anywhere but the adapter's `python/` directory silently
 * drops the adapter's own Python requirement. Measured with a project requiring `>=3.10,<3.11`
 * on a host that has 3.10 and 3.13:
 *
 *     cwd = the project      ->  Using CPython 3.10.0
 *     cwd = anywhere else    ->  Using CPython 3.13.7
 *
 * The consequence is not a wrong version but a confusing failure: on a host whose first Python is
 * older than the adapter needs, the venv is built around that one and the install afterwards ends
 * in a resolution error naming `requires-python`, instead of uv fetching an interpreter that fits
 * -- which it does by default when it cannot find one.
 *
 * `--clear` is here because uv refuses to touch an existing environment, and a rebuild is meant
 * to replace it: reusing one resolved for different dependencies is what the stamping mechanism
 * exists to prevent.
 *
 * @param target the environment to build and the sources it belongs to
 */
export function venvCommand(target: VenvTarget): { args: string[]; options: { cwd: string } } {
    return { args: ['venv', '--clear', target.venvDir], options: { cwd: target.pythonDir } };
}

/**
 * The `uv python find` invocation that names the interpreter an environment should be built from.
 *
 * The working directory matters for the same reason it matters to `uv venv`: `requires-python` is
 * read from the `pyproject.toml` uv runs in, so asking anywhere else can name an interpreter the
 * adapter cannot use.
 *
 * @param target the environment to build and the sources it belongs to
 */
export function interpreterFindCommand(target: VenvTarget): { args: string[]; options: { cwd: string } } {
    return { args: ['python', 'find'], options: { cwd: target.pythonDir } };
}

/**
 * Creating the environment with the interpreter's own `venv` module, rather than with `uv venv`.
 *
 * Preferred because of what the two produce on Windows. `uv venv` puts a trampoline at
 * `Scripts\python.exe`: a small launcher that starts the real interpreter as a child process and
 * waits for it. js-controller spawns that trampoline, so the process it supervises is not the
 * process the adapter runs in -- it reads CPU and memory off a 4 MB stub, and the PID it writes to
 * `sigKill` is the parent of the process that has to recognise itself in it. `python -m venv`
 * copies the real interpreter instead, so the process the controller starts is the process that
 * runs the adapter.
 *
 * `--clear` for the same reason `uv venv` gets it: a rebuild replaces the environment.
 *
 * `--without-pip`, because packages are installed with uv and the environment never needs a pip of
 * its own. It also skips `ensurepip`, which Debian, Ubuntu and Raspberry Pi OS only ship with the
 * `python3-venv` package -- without it, `python -m venv` fails outright on a stock install.
 *
 * @param interpreter the interpreter to build from, as {@link interpreterFindCommand} named it
 * @param target the environment to build and the sources it belongs to
 */
export function systemVenvCommand(
    interpreter: string,
    target: VenvTarget,
): { command: string; args: string[]; options: { cwd: string } } {
    return {
        command: interpreter,
        args: ['-m', 'venv', '--clear', '--without-pip', target.venvDir],
        options: { cwd: target.pythonDir },
    };
}

/**
 * Folder under which each adapter's environment is reported.
 *
 * One place to look for "is this adapter's environment there, and what is in it", without opening
 * a configuration dialog: `py-controller.0.adapters.<name>.*`.
 */
export const ADAPTERS_FOLDER = 'adapters';

/**
 * Id of the channel an adapter's environment is reported under, without the namespace.
 *
 * The only place where a name becomes part of an id. js-controller handles only instance objects
 * whose name consists of the characters let through here, so those names are kept as they are.
 * Anything else, such as a dot or a space in the name of a directory, would end up as a different
 * level or an invalid id.
 *
 * @param name name of the adapter without the `iobroker.` prefix
 */
export function adapterObjectId(name: string): string {
    return `${ADAPTERS_FOLDER}.${name.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

/**
 * Whether other adapters keep settings in an object, e.g. a history adapter.
 *
 * @param obj the object to look at
 */
export function hasCustomSettings(obj: ioBroker.StateObject): boolean {
    return Object.values(obj.common?.custom ?? {}).some(Boolean);
}
