# Linux large remote saves: metadata preparation in progress

Part of #4002. This branch does **not** enable Linux large saves. Linux still
returns `unsupported_linux_metadata_visibility` before recovery, journal writes,
stage allocation, or publication. Windows retains its native-guarantees refusal.
There is no new native dependency, capability grant, elevation, packaging step,
CI build step, or remote operation.

## Shared preparation

`LinuxStagedSaveMetadata` accepts a host-only synchronous syscall interface.
Its future adapter must use real descriptor operations: `openat` with
`O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK`, `O_DIRECTORY` for ancestors, `fstat`,
`fstatat(AT_SYMLINK_NOFOLLOW)`, and descriptor xattr/chown/chmod/fsync operations.
Every path component is opened relative to a held ancestor; neither an initial
`realpath` nor an `lstat` followed by a pathname open meets this contract. Held
descriptors are also checked against their directory entries. A final-component
symlink, changed ancestor, hardlinked file, special file, or stage/source identity
mismatch refuses.

The visible xattr set is captured without a namespace allowlist. Binary and empty
values, `user.*`, readable `security.*`, visible `trusted.*`, unknown namespaces,
and `system.posix_acl_*` all participate. Capture is bounded to 1 MiB and brackets
enumeration/reads with inode, size, owner/group, mode and nanosecond timestamp
witnesses. A listed attribute that cannot be read refuses. This is a fingerprint
of **visible** attributes; it makes no assertion about undiscoverable attributes.

Only the private stage is modified. Ownership/group are restored when permitted;
an unsuccessful change refuses. Mode is restored before attributes, because
chown/chmod and content writes can clear capabilities or alter ACLs. Extra
inherited stage attributes are removed. Every original visible attribute is
copied, including ACLs, and the final metadata, mode and ownership are compared
exactly. An uncopyable trusted/security/ACL attribute or silent omission refuses.
The original file receives no metadata or content writes from this preparation.

The staged-save manager has a host-only metadata backend seam. It prepares at
stage creation and after the final uploaded bytes, before stage approval. The
existing journal stores only a compact fingerprint, never attribute values.
Reservations, receiving/committing states, cleanup, expiry, uncertainty and
GET-only reconciliation retain the macOS flow. A restoration refusal before
`committing` fails and cleans the owned stage; restart during `committing`
remains unknown and never restores or replays the save.

## Decisions and native work still required

Linux hides `trusted.*` without `CAP_SYS_ADMIN`; a successful empty `flistxattr`
does not prove absence. The user is deciding whether incomplete visibility means
refusal or an explicitly accepted boundary. No privilege escalation is proposed.
See [Linux xattr(7)](https://www.man7.org/linux/man-pages/man7/xattr.7.html).

The owned N-API module and its packaging/CI cost also await that decision. Before
admission, the adapter must cover descriptor-based stage allocation, upload,
verification, cleanup, same-directory atomic rename, and directory fsync, with
Linux-only native integration tests. Inode flags and other filesystem/security
features outside the visible xattr set must be preserved or explicitly refused.
The final original witness must reach native publication intact. A held inode
alone does not prove that the destination name still denotes that inode, and
ordinary rename is not an OS-level compare-and-swap against another process.
No atomicity or metadata-preservation claim for a production Linux writer is
made by the syscall fake.

## Cross-platform proof

The in-memory syscall fake checks no-follow descriptor traversal, binary metadata
round trips, permission failures, hardlinks, inode/name swaps, same-millisecond
nanosecond drift, silent attribute loss and stage changes. Temporary real-file
manager tests exercise metadata preparation, journaled refusal, restart during
commit, and no replay. Existing platform-refusal tests verify neither a supplied
backend nor any save verb bypasses Linux/Windows admission.
