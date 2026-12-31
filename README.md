<img src="admin/py-controller.svg" alt="logo" height="128">

# ioBroker.py-controller

![Number of Installations](http://iobroker.live/badges/py-controller-installed.svg) ![Number of Installations](http://iobroker.live/badges/py-controller-stable.svg) [![NPM version](http://img.shields.io/npm/v/iobroker.py-controller.svg)](https://www.npmjs.com/package/iobroker.py-controller)
[![Downloads](https://img.shields.io/npm/dm/iobroker.py-controller.svg)](https://www.npmjs.com/package/iobroker.py-controller)

[![NPM](https://nodei.co/npm/iobroker.py-controller.png?downloads=true)](https://nodei.co/npm/iobroker.py-controller/)

Manages Python **environments** for Python adapters — provisioning interpreters,
creating and repairing a venv per adapter, installing packages, showing state.

## The split

This adapter manages **no processes**. Process ownership stays with
js-controller: it starts, supervises and stops Python adapters exactly the way
it does Node adapters. That is possible because its start path is far more
language-neutral than it looks — stopping goes through the `sigKill` state,
`alive`/`uptime` are written by the adapter itself, stdout is discarded anyway,
and the IPC channel is never used. What is genuinely Node-specific amounts to
the two `cp.fork` call sites and the main-file resolution.

A second process supervisor would reimplement restart backoff, crash counting
and status reporting — with its own bugs, and without `iobroker start`, the
instance list or multihost ever noticing those instances.

## Getting uv

`uv` creates the virtual environments and brings its own Python interpreters, which is what keeps an
outdated distribution Python from blocking an adapter. On an ordinary system it is not installed, so
this adapter obtains it:

1. the path configured in the instance settings, if there is one
2. `uv` on `PATH`
3. a copy fetched earlier, in `iobroker-data/py/.bin/`
4. otherwise it downloads a pinned version there

The download comes from the GitHub release with the checksum verified, rather than by piping the
vendor's installation script into a shell: the version is pinned, and the binary lands somewhere this
adapter can manage instead of in the user's `~/.local/bin`. Downloading is last in the order so an
installation that already has `uv` keeps using the version its owner chose, and it can be switched
off entirely in the settings.

## Working on a Python adapter

A copied installation serves the copy: editing an adapter's Python sources changes nothing until the
package is reinstalled, which turns every edit into edit → reinstall → restart.

This adapter therefore installs *linked to the sources* when the adapter's directory is a symlink or
a junction — which is exactly how a working copy is put into an installation, and what `link.bat`
creates on Windows. Node reports junctions as symbolic links, so the same detection covers both
platforms. Edits then take effect on the next restart.

It is deliberately not the default for a normal installation: an editable installation ties the
environment to a directory that may be deleted, and reinstalling is what makes a version
reproducible. The setting overrides the detection in either direction.

Switching a working copy in or out rebuilds the environment, because a copied install would keep
serving the old sources and an editable one would point at a directory that is gone.

## Extra packages (`userPackages`)

A Python adapter's instance can ask for extra packages in `native.userPackages`, for example
`["requests", "humanize==4.9.0"]`. They are installed into that adapter's environment on top of what
the adapter itself requires.

All instances of an adapter share **one** environment. The packages of all instances are therefore
installed together, in one resolution: a pin in one instance (say `humanize==4.9.0` in `python.1`)
also applies to every other instance of that adapter, and can conflict with what another one asks
for (`humanize>=4.10` in `python.0`). If the requirements cannot be met together, the environment
cannot be built and none of the instances can start from it.

A build that failed is tried again after 10 minutes, and then at growing intervals of up to 6 hours, so
that a short network outage does not need anybody to step in. `adapters.<name>.status` says why it
failed and when the next attempt is due. It is tried immediately when the adapter version, its
dependencies or the `userPackages` change, when the environment is rebuilt by hand, or when
py-controller restarts. If building environments automatically is switched off, a failed build is not
repeated on its own.

## The contract with js-controller

Exactly one direction, so the two never become entangled:

> js-controller starts a Python instance only when its venv exists under
> `iobroker-data/py/<name>/` and matches the required package version. If it is
> missing or stale, the instance is not started and an error state is set
> instead. py-controller watches that state, builds the environment and
> triggers the restart.

This way the core needs to know nothing about `pip`, `uv` or dependency
resolution — only whether a directory is there.

## What it reports

Without opening this adapter's configuration page:

| State                                    |                                                                   |
|------------------------------------------|-------------------------------------------------------------------|
| `info.uvVersion`                         | which uv is in use, or empty when there is none                   |
| `info.installing` / `info.installStatus` | an environment is being built, and what for                       |
| `adapters.<name>.ready`                  | that adapter's environment is present and current                 |
| `adapters.<name>.status`                 | `ready`, `missing`, `unstamped`, `stale (built for <version>)`, `not installed`, or why the last build failed |
| `adapters.<name>.version`                | the installed adapter version                                     |
| `adapters.<name>.sdkVersion`             | the `iobroker` SDK inside the environment                         |
| `adapters.<name>.pythonVersion`          | the Python the environment was built with                         |

An instance that will not start because its environment is missing looks in admin
exactly like an instance that is broken. These states are where the difference is
visible — and they are bindable from a visualisation or a script, which the
configuration dialog is not.

## The overview

The settings page opens with a table of every Python adapter: whether its
environment is present and current, which SDK and which Python are in it, and
its instances beside it —

| Adapter             | Environment                | SDK   | Python | Instances            |    |
|---------------------|----------------------------|-------|--------|----------------------|----|
| **python** 0.0.1    | ✅ ready                    | 0.8.0 | 3.13.7 | `python.0` (green)   | ⟳  |
| **pyexample** 0.0.2 | ⚠️ stale (built for 0.0.1) | 0.8.0 | 3.13.7 | `pyexample.0` (grey) | ⟳  |

— because from the instance list in admin the two things look identical: an
instance somebody switched off, and an instance the controller refuses to start
because its environment is missing. Here they are one row apart. An instance chip
is green when it is enabled *and* alive, orange when it is enabled and not
running, and grey when it is switched off.

Nothing is computed for this: it is the states this adapter writes anyway, read
once and then followed, so the page shows it immediately without a button.

The ⟳ button rebuilds **that one** environment. "Rebuild environments" below
rebuilds all of them, which is what a new SDK release calls for and what a single
stale adapter does not: every other adapter would be stopped, emptied and rebuilt
from the network for nothing. Either way the adapter is stopped while its
environment is replaced — a virtual environment cannot be exchanged underneath a
running interpreter — and started again afterwards. That also holds when this
adapter is stopped or crashes in the middle of it: what it had stopped is started
the next time it runs, unless somebody changed that instance in the meantime.

This is a jsonConfig custom component (`src-admin/`, built with
`npm run build:gui`), loaded by the admin over module federation.

## The diagnosis table

The two buttons on the settings page — "Check prerequisites" and "Rebuild
environments" — fill one table underneath them, with a checkbox per line and the
time the diagnosis was taken above it:

| ✓ | Level   | Checked | Result            | What to do                                                                  |
|---|---------|---------|-------------------|-----------------------------------------------------------------------------|
| ☑ | ok      | uv      | uv 0.12.7 at …    |                                                                             |
| ☐ | warning | uv      | not installed yet | It will be downloaded automatically the first time an environment is built. |

The checkbox is what the eye finds first, and the level is beside it because a
checkbox has two states while a finding has three: a warning is not a failure.
Every line that is not ok carries what to do about it, so the table is the whole
answer rather than a pointer to the log.

Sortable, but not filterable: `ConfigTable` remembers a filter as row *indices*
and only recomputes them when the filter itself changes, so a second check with
fewer rows would be displayed against the previous run's indices until the
filter is retyped. Eight rows do not need a filter enough to pay for that.

Nothing in it is a setting. Both attributes start with an underscore, which keeps
them out of the saved configuration — a diagnosis is what was true a minute ago.
The timestamp is there for the same reason: the table stays on screen after the
check that produced it, and a result whose age is invisible gets read as current
long after it stopped being so. Use the export button for a CSV to paste into a
forum post.

## Removing an adapter

Uninstalling a Python adapter leaves a few hundred megabytes of virtual
environment behind, so this adapter clears it out on the next pass, together with
the states it reported for that adapter. If one of these states has custom
settings, for example for a history adapter, the states are kept and a warning is
logged. Two things have to be true before anything is deleted: the adapter has no
installation directory left, and the directory carries either the stamp file or a
`venv`.
Anything else under `iobroker-data/py/` is left where it is and reported in the
log — an adapter that is installed but not yet configured keeps its environment,
and so does whatever else somebody put there.

## Distributing Python adapters

A Python adapter is still shipped as a npm package: `io-package.json`,
`admin/jsonConfig.json` and a `python/` directory containing `pyproject.toml`.
That keeps the repository, the repo checker, `iobroker add`, admin updates and
backups working without a single change.

The only change is `common.platform: "Python"` instead of the usual
`Javascript/Node.js`. `platform` has always been the field describing what an adapter
is written in: js-controller decides from it how to start, this adapter decides what to
build a venv for. Every other adapter keeps its existing value and behaves exactly as
before.

## Related

- [iobroker-python](https://github.com/ioBroker/iobroker-python) — the SDK used
  to write Python adapters.

## Changelog
<!--
	Placeholder for the next version (at the beginning of the line):
	### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**
* (@GermanBluefox) Requires admin 8.0.0 or newer
* (@GermanBluefox) An instance that was stopped to rebuild its environment is started again even if py-controller was stopped or crashed during the rebuild
* (@GermanBluefox) Stopping py-controller ends a build that is running
* (@GermanBluefox) Downloading uv and building an environment are limited in time, so one that hangs no longer blocks everything after it
* (@GermanBluefox) Environments are built one after the other: rebuilding one by hand no longer starts a second, automatic build of the same environment
* (@GermanBluefox) A failed environment build is no longer retried in a loop, but after 10 minutes and then at growing intervals of up to 6 hours; immediately when the adapter version, its dependencies or the userPackages change, or on manual rebuild (#45)
* (@GermanBluefox) An instance whose adapter is not installed on this host is no longer stopped for a build that can only fail
* (@GermanBluefox) Documented that userPackages apply to all instances of an adapter (#45)
* (@GermanBluefox) No more warning about the directory with the downloaded uv
* (@GermanBluefox) The states of an uninstalled adapter are kept if they have custom settings, e.g. for a history adapter
* (@GermanBluefox) The object `adapters` is created, `info.connection` has a translated name, and `adapters.<name>.ready` has the role `indicator`; existing installations are corrected as well

### 0.1.4 (2026-12-18)
* (@GermanBluefox) Environments are built without ensurepip, so python3-venv is no longer required on Debian; build errors include the command output (#46)

### 0.1.3 (2026-12-14)
* (@GermanBluefox) Requires js-controller 8.0.0, the first release that starts Python adapters. Admin 7.6.20 is declared as well.
* (@GermanBluefox) Windows: the virtual environment is created by the interpreter itself instead of uv's trampoline, so js-controller supervises the process the adapter really runs in -- CPU, memory and stopping it now refer to the right process
* (@GermanBluefox) A new instance starts enabled: without a running py-controller no Python adapter starts, and Python adapters install it as a dependency
* (@GermanBluefox) The pending-rebuild timer and the polling delay use the adapter's own timers, so nothing is left running after the instance stops
* (@GermanBluefox) The settings lay out properly on every screen size and are translated into all languages; "uv" is no longer translated as "UV radiation"
* (@GermanBluefox) Updated the dependencies; the integration tests run with js-controller 8 again

### 0.1.2 (2026-09-08)
* (@GermanBluefox) Fixed the virtual environment being built with the first Python on PATH, ignoring what the adapter's pyproject.toml requires

### 0.1.1 (2026-09-06)
* (@GermanBluefox) Added GUI widget for rebuilding the adapter's environment

### 0.1.0 (2026-09-06)
* (@GermanBluefox) First working release: builds and rebuilds the virtual environment of every Python adapter with uv, reports each environment as states, removes the environment of an uninstalled adapter, and lets extra packages be requested through native.userPackages

## License

MIT License

Copyright (c) 2026 bluefox <dogafox@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
