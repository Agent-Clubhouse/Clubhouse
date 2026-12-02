# Local plain export correction (Part of #4072)

The original `deleteSaveAsPatchGuardedInner` staged untracked files with the live
index, reset that index, ignored failed Git reads, and allowed a placeholder or
missing-worktree result to proceed to deletion. `deleteLocked` could settle
helpers before the export. The baseline fixture commit `a7f370bca` and the
separate failing logs preserve those observations. They are not successor test
results.

## Accepted output

The single user-chosen `.patch` preserves working-file contents relative to its
recorded base. Commit history and staging are not preserved. Staged and unpushed
examples are accepted when ordinary Git can independently reconstruct the
complete represented working inventory, bytes and executable modes. The source
index is never refreshed, staged or reset by this path. A net-empty patch is
refused even when distinct staging or history exists.

The existing bounded producer proves both its original package and a separate
plain-patch replay in disposable scratch repositories. The legacy caller opts
into the working-only header before size checks, hashing and replay. The
companion-JSON header remains the byte-identical default for the retained path.
Only the verified plain bytes are saved to the chosen destination; no second
recovery output, artifact owner or remote exporter is introduced.

The chosen file is written, fsynced, read back and compared, then its parent is
fsynced before any gate closure, stop, helper settlement or removal. A failed
Save authorizes no deletion and keeps any partial chosen output. A later source
or output change refuses further effects. File identity/stamps are checked at
the final synchronous boundaries; this is not an OS-level compare-and-swap
against a hostile same-UID writer.

## Bounded slice and refusals

This slice requires an already-stopped original target and no running agent in
its worktree, already-loaded matching cache/primary membership, a canonical
registered linked worktree in the original project's repository, and no
represented or unrepresented helpers. A creation in progress, absent worktree,
helper, unsupported source, incomplete/empty export, failed Git read or failed
Save refuses before lifecycle effects. Windows refuses before export I/O.
Ordinary MCP reviewed deletion cannot enter this local picker-based path:
`hasDeleteReview()` refuses before agent/helper reads and in direct/prepared Save
entry points. Existing force/unregister and retained reviewed paths keep their
original behavior and final review assertions.

The existing producer bounds still apply: 4,096 files/directories, 8 MiB per
file/plain/index patch, 16 MiB working bytes, 24 MiB bundle, 8,192 history objects,
32 MiB expanded history and 128 MiB replay disk. Transient exact proof imposes
those bounds even though only the plain output is saved. Symlinks, submodules,
unsupported index flags/repository extensions and unrepresentable filesystem
state refuse rather than being omitted. Metadata admission is limited to 31
registered projects and 5,000 cumulative agent rows under the existing 8 MiB /
32-file protected read budget. The destination must be outside all registered
projects, the original worktree and its Git directories.

## Effect and outcome fences

The original registration/runtime, row/cache, project registry/primary files,
worktree and Git markers, parent namespaces, source inventory and saved output
are captured before preparation. The opted-in path checks them at final Git
dispatch, before recursive fallback, and after the final membership read. A
stale-export refusal escapes the legacy Git catch rather than falling through
to recursive removal. Only positively observed original absence permits
membership cleanup. The existing #2226 owned/unmoved/not-checked-out branch rule
remains in force with read-only tip lookup for this path. Receipts distinguish
pre-effect refusal, attempted/unknown removal and observed removal with pending
membership, and retain an already-known branch disposition. No-option callers
keep their previous Git and membership paths.

## Proof limits

Final exact-head results are reported separately. Fixtures use real disposable
Git repositories, original indices, independently applied chosen output and
temporary cache/primary metadata. Destructive Git/removal, helper settlement,
stops and root locks are inert; ordinary local mode and retained controls are
covered separately. No real agent deletion, native Save dialog, Windows
execution, device or phone acceptance is claimed. Concurrent external writers,
physical termination and cross-file crash atomicity remain outside the tested
guarantee. A partially saved output or observed removal is reported honestly;
the implementation does not retry an uncertain effect.
