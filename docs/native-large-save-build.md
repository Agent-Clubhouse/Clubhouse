# Owned native large-save module

Part of #4002. `clubhouse-file-save-native` is a private local Node-API package,
built from repository source with the already-installed `@electron/node-gyp`.
There are no downloaded prebuilt binaries, additional native-tool dependencies,
privilege changes, IPC routes or file operations in this foundation. It reports
`backendReady: false`; Linux and Windows retain their existing pre-effect refusals.

## Installation and packaging

`npm ci`, including `--ignore-scripts`, does not build this package. Its
`gypfile: false` disables npm's implicit install-time node-gyp invocation, and it
has no install script. A developer can explicitly run
`node scripts/build-large-save-native.js`. Missing tools or compiler failure are
nonfatal by default and leave large saves unavailable; `--required` makes an
explicit build strict. macOS always skips, without invoking the compiler.

The optional loader catches missing packages, absent/incompatible binaries and
initialization failures. Only bounded module/version/readiness metadata escapes;
loader diagnostics, paths and configuration values do not. Unrelated app startup
and tests continue to work when the module was never built.

Forge's existing rebuild hook explicitly selects only this owned module and
forces a build against the packaged Electron version/architecture. macOS selects
no modules. The module uses Node-API rather than V8 bindings, and also exports
its compile-time `NODE_MODULE_VERSION` so a Node-built binary cannot accidentally
satisfy the packaged-runtime proof. The local dependency is copied as regular
files with a small source/runtime allowlist; compiler caches and configuration
are excluded. Its `.node` is unpacked from ASAR. Packaging intentionally fails
if its required build fails; this never turns into an npm installation requirement.

## Existing CI budget and runtime proof

No jobs, matrix entries, runner types or secrets are added. There is no native
build added to npm installation or every unit/E2E shard. Compilation runs once
inside each existing Linux/Windows package job; the existing Electron cache also
keeps public Electron headers. The exact Electron-built binary is staged into the existing `.webpack/` artifact with a source/Electron/platform/architecture/hash manifest. E2E jobs validate and restore it after download, without a per-shard build or a product loader fallback. The Windows packaged-runtime launch already ran.
The Linux package job gains the same bounded startup probe (including its
existing two-second liveness observation). Its owned sandbox helper is set up as
the installer would set it up; Chromium's sandbox and hardened fuses remain on.

Expected incremental work is one tiny C++ translation unit per package job and
about three seconds for the Linux probe, rather than a new runner or suite.
These are estimates, not measured CI results. Actual build/critical-path timing
and both packaged runtime artifacts must be checked on the PR; no long-pole
improvement or packaged runtime success is inferred from macOS unit tests.

`packaged-runtime-evidence/runtime.json` records the source commit, executable
hash, hardened fuse wire, Electron runtime and native module metadata. The
existing smoke command now checks Linux and Windows: the actual packaged app
must load the module and its compiled ABI must equal that Electron runtime's
module ABI. The Linux packaging glibc-floor check includes the owned module.
macOS neither builds nor loads it. Backend syscall/security/data-loss tests and
each backend's independent review belong to the subsequent platform PRs.
