# Linux native large remote saves

Part of #4002. Linux uses the owned Node-API backend when a compatible binary
is loaded. Missing or incompatible binaries refuse before journal recovery or
staging. Windows retains `unsupported_windows_native_save_guarantees` until its
separate backend lands. There is no elevation, capability adjustment, new IPC or
Annex route, provider-specific exception, or automatic mutation retry.

## Filesystem and metadata boundary

The native interface opens `/`, then every component relative to a held directory
with `O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK` and `O_DIRECTORY` on ancestors. Final
symlinks, intermediate symlinks and nonregular files refuse. Namespace membership
is checked against held descriptors; no `/proc/self/fd` pathname emulation or Node
pathname mutation is used for Linux journals, stages, cleanup or publication.

`statx` supplies full device/inode identity, birth time and nanosecond witnesses.
Filesystems without a usable birth-time identity refuse instead of weakening
stage-ownership checks. The native path requires `statx`, `faccessat2` (Linux 5.8+),
inode-policy ioctls, xattrs and directory fsync. Unsupported guarantees refuse.
Hardlinked originals and stages refuse. Existing local checks for ownership,
special modes and an owned parent without group/other write remain in force.
User-controlled inode flags, nondefault project quotas/allocation policy and
unimplemented inode features also refuse rather than silently disappearing.

Every **visible** xattr is captured without a namespace allowlist: binary/empty
`user.*`, readable `security.*`, visible `trusted.*`, unknown namespaces and
`system.posix_acl_*` participate. Reads are bounded and bracketed by identity,
mode, ownership and nanosecond timestamp witnesses. Unreadable names/values,
non-lossless name encoding, changed listings or excess metadata refuse. Ownership
and group are restored when permitted, followed by mode and then attributes.
Extra inherited attributes are removed. Exact inherited security labels need no
redundant forbidden setter; cleared values are recaptured after chown/chmod.
Final metadata and stage bytes must match. An uncopyable visible attribute refuses.

Linux may hide `trusted.*` without `CAP_SYS_ADMIN`. The user accepted this OS limit
on 2026-12-02: invisible trusted attributes cannot be discovered or preserved by
this unprivileged atomic-replacement backend. An empty listing is not proof of
absence. The app does not request or enable capabilities. See
[Linux xattr(7)](https://www.man7.org/linux/man-pages/man7/xattr.7.html).

## Original read, atomic publication and recovery

The original read token additionally retains a native witness. It is never
refreshed at submit to hide drift. Original and stage witnesses include full inode
identity, size, mode, owner/group, link count and nanosecond modification/change
times. A native stage identity reaches metadata preparation and owned cleanup.
The stage is in a private 0700 sibling directory on the destination filesystem.
Its data/metadata are fsynced before approval. After the final original authority
lookup and synchronous check, the native rename rechecks both file witnesses
without a JavaScript await, then performs the atomic same-directory replacement.
When no destination exists (journal publication), `RENAME_NOREPLACE` prevents
clobbering a competing name. Publication fsyncs the destination directory and
checks final bytes/metadata before acknowledging success.

An owned parent without group/other write excludes other UIDs from replacing
names in that parent. As with ordinary atomic saves, another OS writer with file
write access (including another same-UID process) can still race the final stat/rename:
Linux rename is not an inode compare-and-swap. Neither advisory locks nor a
post-check are described as providing that missing OS primitive. No final
symlink is followed. Disagreement after a publication attempt stays unknown.

The existing reservation, receiving/committing, expiry, cleanup and recovery
state machine is shared with macOS. Journals retain only metadata fingerprints
and witnesses, never xattr values. Metadata refusal before committing fails and
cleans only pinned owned stages. Interrupted commit remains unknown; status may
reconcile already-published bytes and metadata with no replay. Foreign replaced
stages are retained and require recovery rather than being deleted.

Portable syscall-fake and temporary-byte tests run on macOS. The existing Ubuntu
package job restores the exact Electron-built binary and explicitly requires the
Linux namespace before running real-kernel integration tests, so skips in the
ordinary compiler-free unit jobs cannot masquerade as native proof. Tests cover
binary xattrs, POSIX ACLs, mode/owner/group, symlinks, hardlinks, stale writes,
metadata refusal, restart and fsync uncertainty. Windows stays refused.
