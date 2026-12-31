/**
 * ioBroker.py-controller
 *
 * Manages Python *environments* -- not Python *processes*.
 *
 * Process ownership stays with js-controller: it starts, supervises and stops
 * Python adapters exactly the way it does Node adapters. The stop path through
 * the `sigKill` state, the `alive`/`uptime` telemetry and the restart logic are
 * already language-neutral; all that is missing there is the branch that spawns
 * an interpreter from the venv instead of `node`.
 *
 * This adapter takes on what has no business being in the core: provisioning
 * interpreters, creating and repairing a venv per adapter, installing packages,
 * showing state in the admin UI.
 *
 * The contract between the two runs in exactly one direction:
 *
 *   js-controller starts a Python instance only when its venv exists and
 *   matches the required package version. If it is missing or stale, the
 *   instance is not started and an error state is set instead. This adapter
 *   watches that state, builds the environment and triggers the restart.
 *
 * That way the core needs to know nothing about pip, uv or dependency
 * resolution -- only whether a directory is there.
 */

import * as utils from '@iobroker/adapter-core';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { runCheck, type CheckOutcome, type Finding } from './check.js';
import { runLimited, shortError } from './command.js';
import {
    ADAPTERS_FOLDER,
    adapterObjectId,
    buildSignature,
    hasCustomSettings,
    interpreterFindCommand,
    pruneDecision,
    systemVenvCommand,
    venvCommand,
} from './environments.js';
import { FailedBuilds, type FailedBuild } from './failures.js';
import { InstanceSwitch } from './instances.js';
import { readPackages } from './packages.js';
import { Queue } from './queue.js';
import { downloadUv, managedUvPath, UV_DIR } from './uv.js';

const run = promisify(execFile);

/** How much of a failed command's output goes into an error message. */
const MAX_COMMAND_OUTPUT = 2000;

/**
 * The text of a failed `run` call: the message plus what the command printed.
 *
 * `execFile`'s message is only "Command failed: <command line>" and whatever was on stderr, and
 * `python -m venv` explains itself on stdout -- so on its own the message says nothing about why.
 *
 * @param e what `run` threw
 */
function describeFailure(e: unknown): string {
    if (!(e instanceof Error)) {
        return String(e);
    }

    const { stdout, stderr } = e as Error & { stdout?: unknown; stderr?: unknown };
    const parts = [e.message.trim()];

    for (const output of [stdout, stderr]) {
        const text = typeof output === 'string' ? output.trim() : '';

        // execFile puts stderr into the message already; no need to say it twice.
        if (text && !parts[0].includes(text)) {
            parts.push(text.length > MAX_COMMAND_OUTPUT ? `${text.slice(0, MAX_COMMAND_OUTPUT)} ...` : text);
        }
    }

    let text = parts.join('\n');

    if (text.includes('ensurepip')) {
        text += '\nOn Debian/Ubuntu/Raspberry Pi OS install python3-venv (apt install python3-venv).';
    }

    return text;
}

/**
 * Value of `common.platform` that identifies a Python adapter.
 *
 * `platform` has always been the field describing what an adapter is written in; until now its only
 * value was `Javascript/Node.js`.
 */
const PYTHON_PLATFORM = 'python';

/** Prefix every adapter and instance object carries. */
const SYSTEM_ADAPTER_PREFIX = 'system.adapter.';

/**
 * File written next to a virtual environment recording what it was built for.
 *
 * Without it an environment that has fallen behind its adapter is indistinguishable from a current
 * one, and the adapter would run against dependencies resolved for an older version of itself --
 * failing far away from the cause. js-controller reads the same file and refuses to start on a
 * mismatch, which is how the "exists and matches" half of the contract is kept without the core
 * having to understand Python packaging.
 */
const STAMP_FILE = 'environment.json';

/**
 * How long creating a venv may take.
 *
 * Usually seconds, but `uv venv` downloads an interpreter first when the host has none that fits.
 */
const VENV_TIMEOUT_MS = 30 * 60_000;

/**
 * How long one `uv pip install` may take.
 *
 * Only there so that a command that hangs ends at all. Where no wheel fits the platform, packages
 * are compiled, and on a small ARM board that takes hours without anything being wrong.
 */
const INSTALL_TIMEOUT_MS = 3 * 60 * 60_000;

interface EnvironmentStamp {
    /** `common.version` of the adapter the environment was built for */
    adapterVersion: string;
    /** Whether the package was installed editable, i.e. linked to its sources */
    editable?: boolean;
    /** Hash over pyproject.toml, so edits without a version bump are noticed too */
    dependencyHash?: string;
    /** Extra packages that were installed on top, sorted; absent on environments built before this */
    userPackages?: string[];
    /** When the environment was built, ISO 8601 */
    builtAt?: string;
    /** Version of the interpreter in the environment */
    pythonVersion?: string;
    /**
     * Set while this environment is being replaced, cleared when the build succeeds.
     *
     * `uv venv --clear` empties the venv and puts the interpreter back in the first moment, so for
     * the seconds that the install takes there is an environment that looks complete and holds
     * nothing. js-controller checks the interpreter and this stamp before starting an instance;
     * without the flag both say yes, and the adapter dies on an import of a package that was there
     * a second earlier.
     *
     * Left set when a build is interrupted -- an environment nobody finished is one nothing should
     * start from until it has been rebuilt, and this is what makes the next reconcile do that.
     */
    building?: boolean;
}

/**
 * Extensions Windows can actually launch as a process.
 *
 * Deliberately not all of PATHEXT: `.JS`, `.VBS` and friends are run by the Windows Script Host,
 * which `spawn` does not do -- it needs a real executable image and fails with `EFTYPE` otherwise.
 */
const WINDOWS_EXECUTABLE_EXTENSIONS = ['.exe', '.com', '.bat', '.cmd'];

/**
 * Can this file be spawned as a process?
 *
 * @param file path to check; on POSIX every path passes, because `which` only ever reports files
 * that carry the execute bit
 * @returns true when spawning the file has a chance of working
 */
function isExecutableImage(file: string): boolean {
    if (process.platform !== 'win32') {
        return true;
    }

    return WINDOWS_EXECUTABLE_EXTENSIONS.includes(path.extname(file).toLowerCase());
}

/** Name of the Python SDK package every Python adapter talks to the databases through. */
const SDK_PACKAGE = 'iobroker';

/** PyPI's metadata endpoint for the SDK; `info.version` is the newest non-yanked release. */
const SDK_PYPI_JSON = `https://pypi.org/pypi/${SDK_PACKAGE}/json`;

/**
 * Look up the newest published SDK release.
 *
 * Failure is not an error: an installation may be deliberately offline, and the check must still
 * produce a report. A null answer simply means the report says nothing about updates.
 *
 * @returns the version, or null when it could not be determined
 */
async function latestSdkOnPypi(): Promise<string | null> {
    try {
        const response = await fetch(SDK_PYPI_JSON, { signal: AbortSignal.timeout(4000) });

        if (!response.ok) {
            return null;
        }
        const body = (await response.json()) as { info?: { version?: string } };

        return body.info?.version ?? null;
    } catch {
        return null;
    }
}

/**
 * Read the `iobroker` SDK version out of a built environment.
 *
 * By reading the `.dist-info` directory name rather than running the interpreter: the check must
 * stay read-only and fast, and a venv whose interpreter refuses to start is exactly the situation
 * where knowing the installed version matters most.
 *
 * @param venvDir the environment to look in
 * @returns the version, or null when the package is not installed or the layout is unexpected
 */
async function readSdkVersion(venvDir: string): Promise<string | null> {
    // Windows puts packages in Lib/site-packages, POSIX in lib/python3.x/site-packages -- the
    // minor version is not known here, so the directory is discovered rather than assembled.
    const roots =
        process.platform === 'win32'
            ? [path.join(venvDir, 'Lib', 'site-packages')]
            : await (async () => {
                  const lib = path.join(venvDir, 'lib');

                  try {
                      const entries = await fs.readdir(lib);
                      return entries.map((entry) => path.join(lib, entry, 'site-packages'));
                  } catch {
                      return [];
                  }
              })();

    for (const root of roots) {
        try {
            for (const entry of await fs.readdir(root)) {
                // "iobroker-0.6.0.dist-info"; the name is normalised by the installer, so an exact
                // prefix match is enough and avoids matching "iobroker_something".
                const match = new RegExp(`^${SDK_PACKAGE}-(.+)\\.dist-info$`, 'i').exec(entry);

                if (match) {
                    return match[1];
                }
            }
        } catch {
            // no such directory -- try the next candidate
        }
    }

    return null;
}

interface PythonAdapterInfo {
    /** Adapter name without the "ioBroker." prefix */
    name: string;
    /**
     * The npm package is there, not only an instance object.
     *
     * An instance without it belongs to another host, or to a restored backup whose adapters are
     * still to be installed. There is nothing to build an environment from then.
     */
    installed: boolean;
    /** Version of the installed adapter; empty when the package is not there */
    version: string;
    /** Directory of the npm package; empty when it is not there */
    dir: string;
    /** Directory holding pyproject.toml */
    pythonDir: string;
    /** Root of this adapter's environment */
    envDir: string;
    /** Target directory of the venv */
    venvDir: string;
    /** Interpreter inside the venv */
    interpreter: string;
    /** Is the venv present and current? */
    ready: boolean;
    /** The venv exists but was built for another adapter version or other dependencies */
    stale: boolean;
    /** Version of the `iobroker` SDK installed in the venv; null when there is none to read */
    sdkVersion: string | null;
    /**
     * Extra packages the user asked for, from `native.userPackages`.
     *
     * The union over every instance of this adapter, because the environment is per adapter: two
     * instances share one venv, so they share what is installed in it.
     */
    userPackages: string[];
    /** What the environment was built for; null when there is no stamp */
    stamp: EnvironmentStamp | null;
    /** Install the package linked to its sources rather than copied */
    editable: boolean;
    /** Hash over pyproject.toml as it is now; undefined when there is none to read */
    dependencyHash?: string;
}

/**
 * One line of the diagnosis table in the settings page.
 *
 * The same shape whichever button produced it, so both write into the same table: a check reports
 * what it found, a rebuild reports what each environment ended up with, and a user reading the
 * result does not have to learn two layouts.
 *
 * `ok` exists next to `severity` because a checkbox is what the eye finds first, and a checkbox has
 * two states while a finding has three. The word stays in its own column, so a warning is not
 * mistaken for a failure.
 */
interface DiagnosisRow {
    /** Checked in the table: nothing to do about this line. */
    ok: boolean;
    /** `ok`, `warning` or `error` -- what the checkbox alone cannot say. */
    severity: string;
    /** What was looked at: `uv`, `Platform`, an adapter name. */
    subject: string;
    /** What was found. */
    detail: string;
    /** What to do about it; empty when there is nothing to do. */
    hint: string;
}

/**
 * Turn findings into table rows.
 *
 * @param findings what the check or the rebuild produced
 */
function toRows(findings: Finding[]): DiagnosisRow[] {
    return findings.map((finding) => ({
        ok: finding.severity === 'ok',
        severity: finding.severity,
        subject: finding.subject,
        detail: finding.detail,
        hint: finding.hint ?? '',
    }));
}

/**
 * The five states reported per adapter, minus the two flags every one of them shares.
 *
 * In one place so the object definitions cannot drift from the writes below them, and so adding a
 * sixth is one line rather than three.
 */
const ADAPTER_STATE_OBJECTS: Record<string, ioBroker.StateCommon> = {
    ready: {
        name: 'Environment is present and current',
        type: 'boolean',
        role: 'indicator',
        read: true,
        write: false,
    },
    status: {
        name: 'Why it is not ready, when it is not',
        type: 'string',
        role: 'text',
        read: true,
        write: false,
    },
    version: {
        name: 'Version of the installed adapter',
        type: 'string',
        role: 'text',
        read: true,
        write: false,
    },
    sdkVersion: {
        name: 'Version of the iobroker SDK in the environment',
        type: 'string',
        role: 'text',
        read: true,
        write: false,
    },
    pythonVersion: {
        name: 'Python the environment was built with',
        type: 'string',
        role: 'text',
        read: true,
        write: false,
    },
};

/**
 * One word for the state of an environment, in the vocabulary the log already uses.
 *
 * Shared between the startup log and the `status` state on purpose: a user comparing the two
 * should not have to work out that "missing" and "not built" are the same thing.
 *
 * @param adapter the adapter whose environment is being described
 * @returns `ready`, `missing`, `unstamped`, `stale (built for <version>)`, or `not installed`
 */
function environmentState(adapter: PythonAdapterInfo): string {
    if (!adapter.installed) {
        return 'not installed';
    }
    if (adapter.ready) {
        return 'ready';
    }
    if (!adapter.stale) {
        return 'missing';
    }
    return adapter.stamp === null ? 'unstamped' : `stale (built for ${adapter.stamp.adapterVersion})`;
}

/**
 * Whether a path exists, as a question rather than as an exception.
 *
 * @param target the path to look for
 */
async function exists(target: string): Promise<boolean> {
    try {
        await fs.stat(target);
        return true;
    } catch {
        return false;
    }
}

class PyController extends utils.Adapter {
    /** Root of all managed environments: iobroker-data/py/<adapter>/ */
    private envRoot = '';
    /** Path to uv, if found or self-installed */
    private uvPath: string | null = null;
    /** Collects a burst of object changes into a single pass */
    private reconcileTimer: ioBroker.Timeout | undefined = undefined;
    /** Guards against a second pass starting while one is still running */
    private reconciling = false;
    /** The builds that failed, and when each may be tried again */
    private readonly failedBuilds = new FailedBuilds();
    /** Aborted when this adapter is being stopped; ends a build that is still running */
    private readonly unloading = new AbortController();
    /** Every build goes through here, whoever asked for it, so that there is only one at a time */
    private readonly builds = new Queue();
    /** Stops and starts the instances whose environment is replaced */
    private readonly instances = new InstanceSwitch(this, this.unloading.signal);

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'py-controller' });
        this.on('ready', this.onReady.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('objectChange', this.onObjectChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private async onReady(): Promise<void> {
        this.envRoot = path.join(utils.getAbsoluteInstanceDataDir(this), '..', 'py');
        await fs.mkdir(this.envRoot, { recursive: true });

        await this.ensureProgressObjects();
        await this.updateObjects();
        // First of all, and not after the builds below: whatever comes next can take long or fail.
        await this.instances.resume();

        this.uvPath = await this.findUv();
        await this.publishUvVersion();
        if (this.uvPath) {
            this.log.info(`Found uv: ${this.uvPath}`);

            const venvSupport = await this.probeVenvSupport(this.uvPath);

            if (venvSupport && !venvSupport.ok) {
                this.log.warn(
                    `${venvSupport.detail}. Environments are built with uv instead; to avoid that, install ` +
                        'python3-venv (Debian/Ubuntu/Raspberry Pi OS: apt install python3-venv).',
                );
            }
        } else {
            this.log.warn(
                'uv is unavailable, so environments cannot be built. Either allow this adapter to ' +
                    'download it, install it yourself, or configure the path to an existing copy.',
            );
        }

        let adapters = await this.discoverPythonAdapters();
        this.log.info(`Found ${adapters.length} Python adapter(s)`);
        for (const adapter of adapters) {
            this.log.info(
                adapter.installed
                    ? `  ${adapter.name} ${adapter.version}: venv ${environmentState(adapter)}`
                    : `  ${adapter.name}: not installed on this host, so there is no environment to build`,
            );
        }

        if (this.buildsAutomatically) {
            await this.reconcileEnvironments(adapters);

            if (this.unloading.signal.aborted) {
                return;
            }
            // Re-read: what matters in the states below is what the build produced, not what was
            // there before it ran.
            adapters = await this.discoverPythonAdapters();
        }

        await this.publishAdapterStates(adapters);
        await this.pruneEnvironments();

        // Without this, installing a Python adapter did nothing until py-controller happened to be
        // restarted: js-controller refused to start the instance for a missing environment, and
        // nobody was listening for the adapter that had just appeared. A silent dead end.
        await this.subscribeForeignObjectsAsync(`${SYSTEM_ADAPTER_PREFIX}*`);

        await this.setState('info.connection', true, true);
    }

    /**
     * React to an adapter appearing, changing version or becoming a Python adapter
     *
     * @param id the object that changed
     * @param obj its new content, or null when it was deleted
     */
    private onObjectChange(id: string, obj: ioBroker.Object | null | undefined): void {
        if (!id.startsWith(SYSTEM_ADAPTER_PREFIX)) {
            return;
        }

        // A deletion carries no object, so there is nothing left to read the platform from -- the
        // very thing that made an uninstalled adapter's environment sit on disk forever. Every
        // deletion under system.adapter therefore schedules a pass; the debounce collapses the
        // burst that removing an adapter produces, and the pass itself only acts on directories
        // whose adapter is genuinely gone.
        if (!obj) {
            this.scheduleReconcile();
            return;
        }

        const common = obj.common as (ioBroker.AdapterCommon & { platform?: string }) | undefined;

        if (common?.platform?.toLowerCase() !== PYTHON_PLATFORM) {
            return;
        }

        this.scheduleReconcile();
    }

    /**
     * Run a reconcile pass shortly, collapsing a burst of changes into one
     *
     * `iobroker add` writes the adapter object and every instance object in quick succession, and
     * restarting an instance writes it twice more. Reacting to each one would rebuild the same
     * environment repeatedly.
     */
    private scheduleReconcile(): void {
        if (this.reconcileTimer) {
            this.clearTimeout(this.reconcileTimer);
        }

        // The adapter's own timer: js-controller clears it when the instance stops, so a burst that
        // arrives during shutdown cannot start a pass against a closed database connection.
        this.reconcileTimer = this.setTimeout(() => {
            this.reconcileTimer = undefined;
            void this.reconcileNow();
        }, 2_000);
    }

    /** Discover adapters and bring their environments up to date. */
    private async reconcileNow(): Promise<void> {
        if (this.reconciling) {
            // Building an environment takes seconds, during which more changes arrive. Letting a
            // second pass in would run uv against the same directory twice.
            this.scheduleReconcile();
            return;
        }

        this.reconciling = true;

        try {
            let adapters = await this.discoverPythonAdapters();

            // Everything already current is the normal case here, and saying so on every object
            // change would drown the log.
            if (adapters.some((adapter) => adapter.installed && !adapter.ready)) {
                await this.reconcileEnvironments(adapters);

                if (this.unloading.signal.aborted) {
                    return;
                }
                adapters = await this.discoverPythonAdapters();
            }

            await this.publishAdapterStates(adapters);
            await this.pruneEnvironments();
        } catch (e) {
            this.log.error(`Reconcile failed: ${(e as Error).message}`);
        } finally {
            this.reconciling = false;
        }
    }

    /**
     * Finds installed adapters whose io-package.json carries
     * `common.platform: "Python"`.
     *
     * Python adapters are still shipped as npm packages, which keeps the
     * repository, the repo checker, `iobroker add`, admin updates and backups
     * working unchanged. Only the start path differs.
     */
    private async discoverPythonAdapters(): Promise<PythonAdapterInfo[]> {
        const found: PythonAdapterInfo[] = [];
        const view = await this.getObjectViewAsync('system', 'instance', {
            startkey: SYSTEM_ADAPTER_PREFIX,
            endkey: `${SYSTEM_ADAPTER_PREFIX}香`,
        });

        const seen = new Set<string>();
        for (const row of view?.rows ?? []) {
            const common = row.value?.common;
            // Case-insensitive: platform is hand-written and already wrong in the wild -- adapters
            // shipping 'javascript/Node.js' instead of 'Javascript/Node.js' exist today.
            if (common?.platform?.toLowerCase() !== PYTHON_PLATFORM) {
                continue;
            }
            if (seen.has(common.name)) {
                continue;
            }
            seen.add(common.name);
            found.push(await this.describeAdapter(common.name));
        }
        return found;
    }

    /**
     * Where an adapter's package is installed on this host.
     *
     * @param name name of the adapter without the `iobroker.` prefix
     * @returns its directory, or null when the package is not there
     */
    private async findAdapterDir(name: string): Promise<string | null> {
        const dir = utils.commonTools.getAdapterDir(name);

        return dir && (await exists(path.join(dir, 'io-package.json'))) ? dir : null;
    }

    private async describeAdapter(name: string): Promise<PythonAdapterInfo> {
        // js-controller already knows where an adapter is installed and copes
        // with the layout differences between installation types. Guessing the
        // path here would only reproduce that logic badly.
        const dir = (await this.findAdapterDir(name)) ?? '';
        const pythonDir = path.join(dir, 'python');
        const envDir = path.join(this.envRoot, name);
        const venvDir = path.join(envDir, 'venv');
        const interpreter = path.join(venvDir, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

        // Not without a directory: relative to nothing means relative to where this process runs, and
        // the io-package.json there is this adapter's own.
        const version = dir ? await this.readAdapterVersion(dir) : '';
        const stamp = await this.readStamp(envDir);
        const dependencyHash = dir ? await this.hashDependencies(pythonDir) : undefined;
        const editable = await this.wantsEditable(dir);
        const userPackages = await this.readUserPackages(name);

        let exists = false;
        try {
            await fs.access(interpreter);
            exists = true;
        } catch {
            exists = false;
        }

        // An environment without a stamp was built before stamping existed or by hand. It is
        // rebuilt once so that every environment ends up stamped -- otherwise it would stay
        // unstamped forever and no later version change would ever be noticed. The rebuild costs
        // seconds and happens once per adapter; js-controller meanwhile still starts unstamped
        // environments, so nothing goes down while this catches up.
        const stale =
            exists &&
            // A stamp still marked `building` belongs to a rebuild that never finished -- this
            // process killed, the machine restarted. The venv looks complete because the
            // interpreter is back, so nothing else here would notice.
            (stamp?.building === true ||
                stamp === null ||
                stamp.adapterVersion !== version ||
                // Switching a working copy in or out has to rebuild: a copied install keeps
                // serving the old sources, an editable one points at a directory that may be gone.
                Boolean(stamp.editable) !== editable ||
                (stamp.dependencyHash !== undefined &&
                    dependencyHash !== undefined &&
                    stamp.dependencyHash !== dependencyHash) ||
                // What the user asked for is part of what the environment is: adding a package has
                // to reach the venv, and removing one has to leave it, or the list in the settings
                // stops describing what a script can import. Both lists are sorted, so this
                // compares content and not the order somebody typed them in.
                (stamp.userPackages ?? []).join('\n') !== userPackages.join('\n'));

        return {
            name,
            installed: !!dir,
            version,
            dir,
            pythonDir,
            envDir,
            venvDir,
            interpreter,
            ready: !!dir && exists && !stale,
            stale,
            stamp,
            editable,
            sdkVersion: exists ? await readSdkVersion(venvDir) : null,
            userPackages,
            dependencyHash,
        };
    }

    /**
     * The extra packages every instance of an adapter has asked for, together.
     *
     * One venv serves all instances of an adapter, so the answer has to be the union: two instances
     * with different lists both get everything, because they both import from the same environment.
     * Anything that is not a package specification is dropped and named -- a config field goes
     * straight to a package installer, and quietly passing an unrecognised entry along would let a
     * typo become an installer option.
     *
     * @param adapterName name of the adapter without the `iobroker.` prefix
     * @returns the accepted specifications, sorted and de-duplicated
     */
    private async readUserPackages(adapterName: string): Promise<string[]> {
        const view = await this.getObjectViewAsync('system', 'instance', {
            startkey: `${SYSTEM_ADAPTER_PREFIX}${adapterName}.`,
            endkey: `${SYSTEM_ADAPTER_PREFIX}${adapterName}.香`,
        });
        const all = new Set<string>();

        for (const row of view?.rows ?? []) {
            const native = row.value?.native as { userPackages?: unknown } | undefined;
            const { packages, refused } = readPackages(native?.userPackages);

            packages.forEach((spec) => all.add(spec));

            if (refused.length) {
                this.log.warn(
                    `${row.value?._id}: ignoring ${refused.map((spec) => `"${spec}"`).join(', ')} -- ` +
                        `a package is a name with optional extras and version, like "httpx[http2]>=0.27"`,
                );
            }
        }

        return [...all].sort();
    }

    /**
     * Decide whether an adapter should be installed linked to its sources
     *
     * A copied install serves the copy: editing the adapter's Python sources changes nothing until
     * the package is reinstalled, which turns every edit into a three step cycle. An editable
     * install removes that.
     *
     * It is not the right default for a production installation though -- it ties the environment
     * to a directory that may be deleted, and reinstalling is what makes a version reproducible.
     * So it is decided by how the adapter got there: a symlinked directory is a working copy, the
     * pattern every ioBroker developer already uses. Windows junctions count, which Node reports
     * as symbolic links (verified) -- and those are exactly what `link.bat` creates.
     *
     * The setting overrides the detection in both directions.
     *
     * @param adapterDir directory the adapter is installed in
     */
    private async wantsEditable(adapterDir: string): Promise<boolean> {
        const configured = (this.config as { editableInstall?: string }).editableInstall;

        if (configured === 'always') {
            return true;
        }
        if (configured === 'never') {
            return false;
        }

        try {
            return (await fs.lstat(adapterDir)).isSymbolicLink();
        } catch {
            return false;
        }
    }

    /**
     * Read the installed adapter's version from its io-package.json
     *
     * @param adapterDir directory the adapter is installed in
     */
    private async readAdapterVersion(adapterDir: string): Promise<string> {
        try {
            const ioPack = JSON.parse(await fs.readFile(path.join(adapterDir, 'io-package.json'), 'utf8'));
            return ioPack?.common?.version ?? '';
        } catch {
            return '';
        }
    }

    /**
     * Read the stamp of an already built environment
     *
     * @param envDir root of the adapter's environment
     * @returns the stamp, or null when there is none or it cannot be read
     */
    private async readStamp(envDir: string): Promise<EnvironmentStamp | null> {
        try {
            const stamp: EnvironmentStamp = JSON.parse(await fs.readFile(path.join(envDir, STAMP_FILE), 'utf8'));
            return typeof stamp?.adapterVersion === 'string' ? stamp : null;
        } catch {
            return null;
        }
    }

    /**
     * Hash the adapter's dependency declaration
     *
     * Catches what the version alone misses: someone edits pyproject.toml without bumping the
     * adapter version, which happens constantly while developing.
     *
     * @param pythonDir directory holding pyproject.toml
     */
    private async hashDependencies(pythonDir: string): Promise<string | undefined> {
        try {
            const content = await fs.readFile(path.join(pythonDir, 'pyproject.toml'));
            return createHash('sha256').update(content).digest('hex').slice(0, 16);
        } catch {
            return undefined;
        }
    }

    /**
     * Record what an environment was built for, so it can later be told apart from a stale one
     *
     * @param info the adapter whose environment was just built
     */
    private async writeStamp(info: PythonAdapterInfo): Promise<void> {
        let pythonVersion: string | undefined;

        try {
            const { stdout } = await run(info.interpreter, ['-c', 'import platform;print(platform.python_version())']);
            pythonVersion = stdout.trim();
        } catch {
            pythonVersion = undefined;
        }

        const stamp: EnvironmentStamp = {
            adapterVersion: info.version,
            editable: info.editable,
            dependencyHash: await this.hashDependencies(info.pythonDir),
            userPackages: info.userPackages,
            builtAt: new Date().toISOString(),
            pythonVersion,
        };

        await fs.writeFile(path.join(info.envDir, STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`);
    }

    /**
     * Resolves uv: configured path, then PATH, then a copy this adapter fetched earlier, and
     * failing all of those it downloads one.
     *
     * The configured path matters more than it looks. `pip install uv` drops the executable into
     * the user scripts directory, which is frequently not on PATH -- so searching PATH alone finds
     * nothing even though uv is installed.
     *
     * Downloading last rather than first means an installation that already has uv keeps using it,
     * including the version the user chose.
     *
     * @param allowDownload whether uv may be fetched when it is missing; the readiness check passes
     * false, because a check that installs something cannot report what was already there
     */
    private async findUv(allowDownload = true): Promise<string | null> {
        const configured = (this.config as { uvPath?: string }).uvPath?.trim();

        if (configured) {
            try {
                await fs.access(configured);

                if (isExecutableImage(configured)) {
                    return configured;
                }
                this.log.warn(`Configured uv path is not an executable: ${configured}`);
            } catch {
                this.log.warn(`Configured uv path does not exist: ${configured}`);
            }
        }

        const probe = process.platform === 'win32' ? 'where' : 'which';

        try {
            const { stdout } = await run(probe, ['uv']);

            // Every line, and only the ones that are actually an executable image. `where` looks in
            // the *current directory* before PATH and honours PATHEXT, which on Windows contains
            // `.JS` -- so it answered with this adapter's own compiled `build/uv.js`, and spawning
            // that failed with the entirely unhelpful `spawn EFTYPE`.
            for (const line of stdout.split(/\r?\n/)) {
                const candidate = line.trim();

                if (candidate && isExecutableImage(candidate)) {
                    return candidate;
                }
            }
        } catch {
            // not on PATH, which is the normal case on a fresh system
        }

        const managed = managedUvPath(this.envRoot);

        try {
            await fs.access(managed);
            return managed;
        } catch {
            // not fetched yet
        }

        if (!allowDownload || (this.config as { downloadUv?: boolean }).downloadUv === false) {
            return null;
        }

        try {
            return await downloadUv(this.envRoot, (message) => this.log.info(message));
        } catch (e) {
            this.log.error(`Could not obtain uv: ${(e as Error).message}`);
            return null;
        }
    }

    /**
     * Build an adapter's environment, whether or not it looks current.
     *
     * Asked for by hand, so it is a deliberate retry as well when the same build failed before.
     *
     * @param name name of the adapter without the `iobroker.` prefix
     */
    private async buildEnvironment(name: string): Promise<void> {
        // Described when it is this build's turn: the one before it may have been for this adapter.
        await this.builds.run(async () => this.replaceEnvironment(await this.describeAdapter(name)));
    }

    /**
     * Creates an adapter's venv and installs its dependencies.
     *
     * One venv per adapter, not per instance: the isolation is meant to guard
     * against version conflicts between adapters, not between instances of the
     * same adapter.
     *
     * Only to be called from within {@link builds}.
     *
     * @param info the adapter whose environment to build
     */
    private async replaceEnvironment(info: PythonAdapterInfo): Promise<void> {
        const uvPath = this.uvPath;
        const signal = this.unloading.signal;

        if (!uvPath) {
            throw new Error('uv is missing -- cannot build the environment');
        }
        if (!info.installed) {
            throw new Error(`"${info.name}" is not installed on this host -- there is nothing to build`);
        }
        signal.throwIfAborted();

        const instances = await this.instances.enabledInstancesOf(info.name);

        // Nothing may be running out of the venv while it is replaced. On Windows an interpreter
        // that is executing holds its own image open, so `uv venv --clear` cannot delete
        // `Scripts\\python.exe` and the whole rebuild fails with "Zugriff verweigert (os error 5)".
        // Elsewhere the removal succeeds and the running process is left with a half-deleted
        // environment, which is worse: it fails later and somewhere else.
        try {
            await this.instances.stop(instances);
            // Before anything is touched, not after: from here until the stamp is rewritten the
            // environment is not something to start an adapter from, and saying so is the only way
            // js-controller can know. It also survives this process being killed mid-build, which is
            // exactly when a half-filled venv would otherwise look finished.
            await this.markBuilding(info);
            await this.progress(`Creating the environment for ${info.name} ${info.version}`);
            this.log.info(
                `Building environment for ${info.name} ${info.version}${info.editable ? ' (editable, linked to its sources)' : ''} ...`,
            );
            await fs.mkdir(info.envDir, { recursive: true });
            // Ask uv which interpreter fits, where `requires-python` is readable -- see
            // interpreterFindCommand. With an answer the environment is built by that interpreter
            // itself, which is what keeps uv's trampoline out of it; see systemVenvCommand for what
            // the trampoline costs.
            const find = interpreterFindCommand(info);
            let interpreter = '';

            try {
                interpreter = (
                    await runLimited(uvPath, find.args, { ...find.options, timeout: VENV_TIMEOUT_MS, signal })
                ).trim();
            } catch (e) {
                this.log.debug(
                    `uv could not name an interpreter for ${info.name}: ${e instanceof Error ? e.message : String(e)}`,
                );
            }

            let built = false;

            if (interpreter) {
                const venv = systemVenvCommand(interpreter, info);

                try {
                    await runLimited(venv.command, venv.args, { ...venv.options, timeout: VENV_TIMEOUT_MS, signal });
                    built = true;
                } catch (e) {
                    signal.throwIfAborted();
                    // An interpreter without a working venv module -- Debian without python3-venv,
                    // for one -- is no reason to leave the adapter without an environment.
                    this.log.warn(
                        `${interpreter} -m venv failed for ${info.name}, building with uv instead: ${describeFailure(e)}`,
                    );
                }
            }

            if (!built) {
                // Nothing to build from on this host yet, or the interpreter could not do it.
                // `uv venv` fetches an interpreter itself if needed, which is worth a trampoline:
                // an environment that exists beats one that could not be created. Both halves of
                // this matter, and the working directory is the one that is easy to leave out --
                // see venvCommand.
                const venv = venvCommand(info);

                await runLimited(uvPath, venv.args, { ...venv.options, timeout: VENV_TIMEOUT_MS, signal });
            }
            // --refresh, because uv caches the package index: a version published minutes ago is
            // otherwise reported as non-existent.
            const install = ['pip', 'install', '--refresh', '--python', info.interpreter];

            if (info.editable) {
                install.push('-e');
            }

            install.push('.');

            await this.progress(`Installing ${info.name} and its dependencies`);
            await runLimited(uvPath, install, { cwd: info.pythonDir, timeout: INSTALL_TIMEOUT_MS, signal });

            // The user's own packages go in afterwards, in one call: a single resolution sees all
            // of them together with what the adapter already requires, so a conflict is reported
            // instead of being silently won by whichever was installed last.
            if (info.userPackages.length) {
                await this.progress(`Installing ${info.userPackages.join(', ')} for ${info.name}`);
                this.log.info(`Installing user packages for ${info.name}: ${info.userPackages.join(', ')}`);
                await runLimited(
                    uvPath,
                    ['pip', 'install', '--refresh', '--python', info.interpreter, ...info.userPackages],
                    { timeout: INSTALL_TIMEOUT_MS, signal },
                );
            }

            // Only after the install succeeded -- a stamp written earlier would mark a half-built
            // environment as current.
            await this.writeStamp(info);
            this.failedBuilds.delete(info.name);
            this.log.info(`Environment for ${info.name} ${info.version} is ready`);
        } catch (e) {
            // The original error, the one thrown below has no stderr.
            this.rememberFailure(info, shortError(e));
            // Every caller reports the message, and without the command's output it only names
            // the command that failed, not why.
            throw new Error(describeFailure(e));
        } finally {
            // Also after a failed or interrupted build. Leaving an instance disabled would be this
            // adapter silently changing the user's configuration; js-controller declines to start it
            // while the environment is broken anyway, and says so.
            await this.instances.start(instances);
            await this.progress(null);
        }
    }

    /**
     * Make sure the two progress states exist before anything writes to them.
     *
     * `instanceObjects` in io-package.json only creates them when the adapter is installed or
     * upgraded, so an installation that was already running when this feature arrived has none --
     * and writing a state without an object works but is deprecated, and shows nothing useful in
     * admin. Creating them here costs two lookups per start and covers both cases.
     */
    private async ensureProgressObjects(): Promise<void> {
        await this.setObjectNotExistsAsync('info.installing', {
            type: 'state',
            common: {
                name: 'An environment is being built',
                type: 'boolean',
                role: 'indicator.working',
                read: true,
                write: false,
                def: false,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync('info.installStatus', {
            type: 'state',
            common: {
                name: 'What is being installed',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
        // Admin's host tab reports the Node.js and npm versions of a host. The two versions that
        // decide whether a Python adapter can run at all had no such place: they were in the
        // prerequisite report, which has to be asked for.
        await this.setObjectNotExistsAsync('info.uvVersion', {
            type: 'state',
            common: {
                name: 'Version of uv, which builds the environments',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
                def: '',
            },
            native: {},
        });
    }

    /**
     * Bring the objects of an installation that is older than this version up to date.
     *
     * js-controller never changes the name of an object that exists already, and the states below
     * `adapters` are only created when they are missing -- so what was wrong in an earlier version
     * stays wrong until somebody corrects it. Only the exact old values are replaced: a name the
     * user chose is theirs.
     */
    private async updateObjects(): Promise<void> {
        await this.setObjectNotExistsAsync(ADAPTERS_FOLDER, {
            type: 'folder',
            common: { name: 'Python adapters' },
            native: {},
        });

        const connection = this.ioPack.instanceObjects?.find((obj) => obj._id === 'info.connection');

        for (const [id, obj] of Object.entries(await this.getAdapterObjectsAsync())) {
            if (id === `${this.namespace}.info.connection` && obj.common.name === 'Bereit' && connection) {
                await this.extendForeignObjectAsync(id, { common: { name: connection.common.name } });
            } else if (obj.type === 'state' && obj.common.role === 'indicator.state') {
                await this.extendForeignObjectAsync(id, { common: { role: 'indicator' } });
            }
        }
    }

    /**
     * Report which uv is in use, or that there is none.
     *
     * Written once at startup. uv is either found on the system or downloaded by this adapter, and
     * which of the two happened is exactly the thing a user asks about when an environment will
     * not build.
     */
    private async publishUvVersion(): Promise<void> {
        let version = '';

        if (this.uvPath) {
            try {
                const { stdout } = await run(this.uvPath, ['--version']);
                version = stdout.trim();
            } catch (e) {
                this.log.warn(`uv found at ${this.uvPath} but not runnable: ${(e as Error).message}`);
            }
        }

        await this.setState('info.uvVersion', { val: version, ack: true });
    }

    /**
     * Report every adapter's environment as states, so it can be seen without opening a dialog.
     *
     * Until now the only place that knew whether an environment was there was this adapter's
     * configuration page, and only while somebody had it open. An instance that will not start
     * because its environment is missing looks in admin exactly like an instance that is broken,
     * and the answer sat behind two clicks in a different adapter.
     *
     * One channel per adapter rather than one state listing them all: this way a visualisation can
     * bind to a single adapter, a script can react to one becoming ready, and the object tree
     * groups it the way ioBroker groups everything else.
     *
     * @param adapters the adapters found on this host
     */
    private async publishAdapterStates(adapters: PythonAdapterInfo[]): Promise<void> {
        for (const adapter of adapters) {
            const base = adapterObjectId(adapter.name);

            await this.setObjectNotExistsAsync(base, {
                type: 'channel',
                common: { name: `Python environment of ${adapter.name}` },
                native: {},
            });

            for (const [name, common] of Object.entries(ADAPTER_STATE_OBJECTS)) {
                await this.setObjectNotExistsAsync(`${base}.${name}`, {
                    type: 'state',
                    common: { ...common, read: true, write: false },
                    native: {},
                });
            }

            const failed = adapter.ready ? undefined : this.failedBuildOf(adapter);

            await this.setState(`${base}.ready`, { val: adapter.ready, ack: true });
            await this.setState(`${base}.status`, {
                val: failed
                    ? `build failed for these settings: ${failed.error}; ${
                          this.buildsAutomatically
                              ? `next attempt at ${new Date(failed.retryAt).toLocaleString()} or when the settings change`
                              : 'change the settings or rebuild manually'
                      }`
                    : environmentState(adapter),
                ack: true,
            });
            await this.setState(`${base}.version`, { val: adapter.version, ack: true });
            // Empty rather than null for the three that may be unknown: a string state that is
            // sometimes null reads in admin as an error, and "not built yet" is not one.
            await this.setState(`${base}.sdkVersion`, { val: adapter.sdkVersion ?? '', ack: true });
            await this.setState(`${base}.pythonVersion`, {
                val: adapter.stamp?.pythonVersion ?? '',
                ack: true,
            });
        }
    }

    /**
     * Remove the environments of adapters that are no longer installed.
     *
     * A venv is a few hundred megabytes. Nothing used to remove them: the object change that says
     * an adapter is gone carries no object, so the handler that decides whether something is a
     * Python adapter returned early and the directory stayed for good.
     *
     * Deliberately careful, because this deletes. A directory is only removed when the adapter it
     * belongs to has no installation directory left *and* the directory looks like one this
     * adapter built. Anything else is left alone -- an adapter that is installed but has no
     * instance keeps its environment, which is the state between installing and configuring.
     */
    private async pruneEnvironments(): Promise<void> {
        let entries;

        try {
            entries = await fs.readdir(this.envRoot, { withFileTypes: true });
        } catch {
            // No environments have been built yet; there is nothing to prune.
            return;
        }

        for (const entry of entries) {
            // The uv this adapter downloaded lies here as well and belongs to no adapter.
            if (!entry.isDirectory() || entry.name === UV_DIR) {
                continue;
            }

            const envDir = path.join(this.envRoot, entry.name);

            const decision = pruneDecision({
                // The adapter's directory, not an instance object: an adapter that has been added
                // but not yet configured has no instance, and its freshly built environment has to
                // survive that window.
                installed: (await this.findAdapterDir(entry.name)) !== null,
                stamped: await exists(path.join(envDir, STAMP_FILE)),
                venv: await exists(path.join(envDir, 'venv')),
            });

            if (decision === 'keep') {
                continue;
            }

            if (decision === 'foreign') {
                this.log.warn(`${envDir} does not look like an environment this adapter built, leaving it`);
                continue;
            }

            try {
                await fs.rm(envDir, { recursive: true, force: true });
                await this.removeAdapterObjects(entry.name);
                this.log.info(`Removed the environment of "${entry.name}", which is no longer installed`);
            } catch (e) {
                this.log.warn(`Could not remove the environment of "${entry.name}": ${(e as Error).message}`);
            }
        }
    }

    /**
     * Remove what was reported about an adapter that is no longer installed.
     *
     * Unless the user attached something to it. Settings like the ones for a history adapter are
     * deleted together with the object and cannot be brought back, so then everything stays and only
     * the values are corrected -- nothing else would, now that the environment is gone.
     *
     * @param name name of the adapter whose environment was removed
     */
    private async removeAdapterObjects(name: string): Promise<void> {
        const base = adapterObjectId(name);
        const states = await this.getForeignObjectsAsync(`${this.namespace}.${base}.*`, 'state');

        if (!Object.values(states).some(hasCustomSettings)) {
            await this.delObjectAsync(base, { recursive: true });
            return;
        }

        this.log.warn(
            `Keeping the objects below ${this.namespace}.${base}, although "${name}" is no longer installed: ` +
                'they have custom settings, e.g. for a history adapter. Delete them by hand when they are no longer needed.',
        );

        for (const state of Object.keys(ADAPTER_STATE_OBJECTS)) {
            await this.setState(`${base}.${state}`, {
                val: state === 'ready' ? false : state === 'status' ? 'missing' : '',
                ack: true,
            });
        }
    }

    /**
     * Record that this environment is mid-rebuild, before the venv is emptied.
     *
     * Keeps whatever the previous stamp said and only adds the flag, so a failed build still shows
     * what the environment used to be rather than losing that too.
     *
     * @param info the adapter whose environment is about to be replaced
     */
    private async markBuilding(info: PythonAdapterInfo): Promise<void> {
        const stamp: EnvironmentStamp = { ...(info.stamp ?? { adapterVersion: info.version }), building: true };

        await fs.mkdir(info.envDir, { recursive: true });
        await fs.writeFile(
            path.join(info.envDir, STAMP_FILE),
            `${JSON.stringify(stamp, null, 2)}
`,
        );
    }

    /**
     * Say what is being installed, for someone watching admin rather than the log.
     *
     * Building an environment takes seconds to minutes, and the adapter it belongs to is stopped
     * for all of it. Without this the only visible sign is an instance that has gone red, which
     * looks like a fault rather than like work in progress. Two states rather than one: a boolean
     * is what a visualisation or a script can react to, the text is what a person reads.
     *
     * @param what a short description, or null when nothing is running any more
     */
    private async progress(what: string | null): Promise<void> {
        await this.setState('info.installing', { val: what !== null, ack: true });
        await this.setState('info.installStatus', { val: what ?? '', ack: true });
    }

    /**
     * Bring environments that are missing or out of date up to date
     *
     * @param adapters the adapters found on this host
     */
    private async reconcileEnvironments(adapters: PythonAdapterInfo[]): Promise<void> {
        for (const { name, installed, ready } of adapters) {
            // Without the package a build can only fail, and it would stop the instances for that --
            // on another host even, where they may be running perfectly well.
            if (ready || !installed) {
                continue;
            }

            try {
                await this.builds.run(() => this.buildIfNeeded(name));
            } catch (e) {
                if (this.unloading.signal.aborted) {
                    this.log.info(`Building ${name} was interrupted, the next start of this adapter repeats it`);
                    return;
                }
                this.log.error(`Could not build the environment for ${name}: ${(e as Error).message}`);
            }
        }
    }

    /** Whether environments are built without somebody asking for it. */
    private get buildsAutomatically(): boolean {
        return (this.config as { autoBuildEnvironments?: boolean }).autoBuildEnvironments !== false;
    }

    /**
     * Remember that a build failed, and see to it that it is tried again later.
     *
     * @param info the adapter whose environment could not be built
     * @param error the gist of what went wrong
     */
    private rememberFailure(info: PythonAdapterInfo, error: string): void {
        // Not a failure of the build: this adapter is being stopped, and its next start repeats it.
        if (this.unloading.signal.aborted) {
            return;
        }

        const delay = this.failedBuilds.add(info.name, buildSignature(info), error, Date.now());

        if (this.buildsAutomatically) {
            this.log.info(`Trying to build ${info.name} again in ${delay / 60_000} minutes`);
            // Only a pass like any other: it finds out by itself whether there is still something to do.
            this.setTimeout(() => this.scheduleReconcile(), delay);
        }
    }

    /**
     * The failed build because of which this adapter's environment is not built now, if there is one.
     *
     * Applies only while the adapter's version, editable flag, pyproject.toml and user packages
     * are what they were when the build failed. Any change there is a new request and is built.
     *
     * @param adapter the adapter as it is now
     */
    private failedBuildOf(adapter: PythonAdapterInfo): FailedBuild | undefined {
        return this.failedBuilds.get(adapter.name, buildSignature(adapter));
    }

    /**
     * Build an adapter's environment unless it is current or has just failed to build like this.
     *
     * Looked at again although the caller already did: an environment that is being rebuilt by hand
     * looks unfinished, and by the time that rebuild is over and it is this one's turn, there is
     * usually nothing left to do.
     *
     * Only to be called from within {@link builds}.
     *
     * @param name name of the adapter without the `iobroker.` prefix
     */
    private async buildIfNeeded(name: string): Promise<void> {
        const adapter = await this.describeAdapter(name);

        if (adapter.ready || !adapter.installed) {
            return;
        }

        const why = !adapter.stale
            ? 'missing'
            : adapter.stamp === null
              ? 'unstamped'
              : `built for ${adapter.stamp.adapterVersion}, installed is ${adapter.version}`;

        if (!this.uvPath) {
            this.log.warn(`Environment for ${name} is ${why}, but uv is unavailable`);
            return;
        }

        // Trying again right away would stop the instances and empty the venv for nothing, and starting
        // the instances again is an object change that brings the next pass right back here. The error
        // was logged when it happened.
        const failed = this.failedBuildOf(adapter);

        if (failed && !(this.buildsAutomatically && Date.now() >= failed.retryAt)) {
            this.log.debug(`Environment for ${name} is ${why}, not rebuilding: the build has just failed`);
            return;
        }

        this.log.info(`Environment for ${name} is ${why} -- rebuilding`);
        await this.replaceEnvironment(adapter);
    }

    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj?.command) {
            return;
        }
        switch (obj.command) {
            case 'list': {
                const adapters = await this.discoverPythonAdapters();
                this.reply(obj, adapters);
                break;
            }
            case 'rebuild': {
                const name = (obj.message as { name?: string })?.name;
                if (!name) {
                    this.reply(obj, { error: 'No adapter name given' });
                    return;
                }

                // Checked against what is actually installed, not taken on trust. `describeAdapter`
                // builds paths from the name it is given, and a name that belongs to no Python
                // adapter would send it looking for an environment directory that has nothing to do
                // with this adapter -- and, with the wrong name, somebody else's instances would be
                // stopped on the way.
                const known = await this.discoverPythonAdapters();
                const adapter = known.find((candidate) => candidate.name === name);

                if (!adapter) {
                    this.reply(obj, { error: `"${name}" is not an installed Python adapter` });
                    return;
                }

                try {
                    await this.buildEnvironment(adapter.name);
                    this.reply(obj, { ok: true });
                } catch (e) {
                    this.log.error(`Rebuilding the environment for ${name} failed: ${(e as Error).message}`);
                    this.reply(obj, { error: (e as Error).message });
                } finally {
                    // The states are what the settings page and anything else watch, and after a
                    // rebuild -- successful or not -- they describe the environment as it was
                    // before it. Re-read rather than patch: what the build produced is only known
                    // by looking.
                    if (!this.unloading.signal.aborted) {
                        await this.publishAdapterStates(await this.discoverPythonAdapters());
                    }
                }
                break;
            }
            case 'rebuildAll': {
                this.replyWithDiagnosis(obj, await this.rebuildAll());
                break;
            }
            case 'check': {
                this.replyWithDiagnosis(obj, (await this.check()).findings);
                break;
            }
            default:
                this.log.warn(`Unknown command: ${obj.command}`);
        }
    }

    /**
     * Rebuild every Python adapter's environment, whether or not it looks current.
     *
     * The one thing an automatic rebuild never does. Environments are replaced only when the
     * adapter itself changes, so a new SDK release reaches nothing on its own -- deliberately,
     * because an installation should not change because a release happened somewhere in the night.
     * This is the other half of that decision: a way to ask for it, at a moment the user chose.
     *
     * Forced, not "only what is stale": an environment that looks current is exactly the one
     * holding an old SDK, and skipping it would make the button do nothing in the case it exists
     * for.
     *
     * @returns one finding per adapter, naming what its environment ended up with
     */
    private async rebuildAll(): Promise<Finding[]> {
        const adapters = (await this.discoverPythonAdapters()).filter((adapter) => adapter.installed);

        if (!adapters.length) {
            return [
                {
                    subject: 'Python adapters',
                    severity: 'ok',
                    detail: 'none installed -- nothing to rebuild',
                },
            ];
        }

        const findings: Finding[] = [];

        for (const adapter of adapters) {
            try {
                await this.buildEnvironment(adapter.name);
                // Re-read rather than trust the pre-build value: the whole point is which SDK the
                // environment ended up with, and that is only known afterwards.
                const sdk = await readSdkVersion(adapter.venvDir);

                findings.push({
                    subject: adapter.name,
                    severity: 'ok',
                    detail: `${adapter.version} rebuilt${sdk ? `, SDK ${sdk}` : ''}`,
                });
            } catch (e) {
                findings.push({
                    subject: adapter.name,
                    severity: 'error',
                    detail: `${adapter.version}: ${(e as Error).message}`,
                    hint: 'Check the log of this adapter for what uv reported, and that the environment directory is writable.',
                });
            }
        }

        return findings;
    }

    /**
     * Collect everything the readiness check needs, without changing anything.
     *
     * `findUv(false)` on purpose: the check may look for uv but must not fetch it. Otherwise
     * pressing "check" would install something, and the answer to "is uv present?" would always be
     * yes the second time.
     */
    private async check(): Promise<CheckOutcome> {
        const uvPath = await this.findUv(false);
        let uvVersion: string | null = null;

        if (uvPath) {
            try {
                const { stdout } = await run(uvPath, ['--version']);
                uvVersion = stdout.trim();
            } catch (e) {
                this.log.warn(`uv found at ${uvPath} but not runnable: ${(e as Error).message}`);
            }
        }

        const adapters = await this.discoverPythonAdapters();
        // Only worth asking when there is something to compare against. An installation with no
        // built environment learns nothing from the answer and should not pay for the request.
        const latestSdkVersion = adapters.some((adapter) => adapter.sdkVersion) ? await latestSdkOnPypi() : null;

        const outcome = await runCheck({
            envRoot: this.envRoot,
            uvPath,
            uvVersion,
            mayDownloadUv: (this.config as { downloadUv?: boolean }).downloadUv !== false,
            adapters,
            latestSdkVersion,
            venvSupport: uvPath ? await this.probeVenvSupport(uvPath) : null,
        });

        this.log[outcome.ok ? 'info' : 'warn'](`Prerequisite check: ${outcome.ok ? 'ok' : 'problems found'}`);

        return outcome;
    }

    /**
     * Can the interpreter uv would pick build an environment with its own `venv` module?
     *
     * Read-only: it only imports the two modules `python -m venv` relies on. `ensurepip` is the one
     * Debian, Ubuntu and Raspberry Pi OS leave out unless python3-venv is installed.
     *
     * @param uvPath the uv to ask for the interpreter
     * @returns what was found, or null when uv names no interpreter -- then `uv venv` fetches one
     */
    private async probeVenvSupport(uvPath: string): Promise<{ ok: boolean; detail: string } | null> {
        let interpreter = '';

        try {
            interpreter = (await run(uvPath, ['python', 'find'])).stdout.trim();
        } catch {
            // no interpreter on this host yet
        }

        if (!interpreter) {
            return null;
        }

        try {
            await run(interpreter, ['-c', 'import venv, ensurepip']);
            return { ok: true, detail: `${interpreter} can build environments` };
        } catch (e) {
            // The last line of the traceback, e.g. "ModuleNotFoundError: No module named 'ensurepip'"
            const stderr = (e as { stderr?: unknown }).stderr;
            const cause = (typeof stderr === 'string' && stderr.trim().split('\n').pop()) || (e as Error).message;

            return { ok: false, detail: `${interpreter} cannot run -m venv (${cause.trim()})` };
        }
    }

    /**
     * Answer a settings-page button with the table rather than with a dialog.
     *
     * `native` is how a sendTo hands values back to the form, and the two attributes are read by
     * the table and the line above it. Both start with an underscore, which is what keeps them out
     * of the saved configuration -- a diagnosis is what was true a minute ago, not a setting.
     *
     * The timestamp is not decoration. The table stays on screen after the check that produced it,
     * and a result whose age is invisible is one a user will read as current long after it stopped
     * being so.
     *
     * @param obj the message to answer
     * @param findings what to show
     */
    private replyWithDiagnosis(obj: ioBroker.Message, findings: Finding[]): void {
        this.reply(obj, {
            native: {
                _diagnosedAt: new Date().toLocaleString(),
                _diagnosis: toRows(findings),
            },
        });
    }

    private reply(obj: ioBroker.Message, payload: unknown): void {
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, payload, obj.callback);
        }
    }

    private onUnload(callback: () => void): void {
        try {
            if (this.reconcileTimer) {
                this.clearTimeout(this.reconcileTimer);
                this.reconcileTimer = undefined;
            }
            // Kills the command a build is waiting for. The build then enables the instances again it
            // had stopped, which is what is waited for. js-controller does not wait long; whatever is
            // not finished by then is made up for by the next start.
            this.unloading.abort();
            void this.builds.idle().then(() => callback());
        } catch {
            callback();
        }
    }
}

// This package is ESM ("type": "module"), so the usual CommonJS dance --
// `if (require.main !== module) module.exports = ...` -- is not available.
// It exists only to support compact mode, where the controller loads an
// adapter into its own process. Compact mode is off for this adapter
// (io-package.json: compact=false), because it shells out to uv and should
// not share a process with anything else.
(() => new PyController())();
