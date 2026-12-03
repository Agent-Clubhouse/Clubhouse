# Windows large remote saves: shared model, not admitted

Part of #4002. Windows still returns
`unsupported_windows_native_save_guarantees` before recovery, journal writes,
stage allocation or publication. Linux retains its visibility refusal. This
branch adds no native dependency, privilege changes, packaging or CI wiring.

`WindowsSaveSyscalls` requires native relative-handle traversal. Every component,
including the root and final component, is opened with reparse-point semantics
and checked for any reparse attribute/tag. A held handle is checked against its
directory entry; it is insufficient to check only the old, possibly unlinked
file. Concatenating names for ordinary `CreateFileW` does not implement this
contract. Ambiguous paths and explicit stream paths refuse. Volume and full
128-bit file IDs remain lossless strings, independent of Node's wire witness.

Owner/group SIDs, DACL bytes, and visible descriptor control/inheritance bits are
captured and compared. A SACL readable with the existing token is also preserved;
failure to copy or verify any visible metadata refuses. NULL ACLs and absent
ACLs remain distinct through control bits. As with Linux's invisible `trusted.*`
attributes, an ordinary Windows token's unreadable SACL is an accepted OS limit:
it cannot be compared or copied and may differ on the replacement inode. An
unavailable SACL is explicitly marked unknown, distinct from a visible null ACL;
neither its bytes nor SACL control bits are passed to the metadata setter. No
SACL write is requested for an unreadable SACL. Nothing enables
`SeSecurityPrivilege` or requests elevation. See
[Microsoft's SACL access documentation](https://learn.microsoft.com/en-us/windows/win32/secauthz/sacl-access-right).
Complete alternate-stream enumeration is mandatory for both original and stage;
any named stream refuses before metadata writes. Hardlinks also refuse.
Unimplemented sparse, compression, encryption, integrity, offline, reparse and
unknown attribute bits refuse. Ordinary attributes are copied. Creation,
last-access and last-write timestamps are restored after security changes;
change time participates in the changed-original witness and may advance with
the new inode/publication. Stage bytes are hashed before and after restoration,
so restored timestamps cannot conceal a content change. Only the stage is modified.

The unwired replacement model checks native identity, size, attributes, times,
security and byte digests against the approved original/stage witnesses. It
rechecks after the final synchronous authority callback and requests one native
same-volume, atomic ReplaceFile-equivalent operation. ACL/merge errors cannot be
ignored, and copy/delete is not a fallback. File and directory durability and
the resulting inode, metadata and bytes must be observed. Every failure after
the replacement attempt reports unknown; there is no automatic retry or rollback.
This model does not turn a pathname replacement into an OS compare-and-swap.

The same host-only metadata seam and journal flow used by the Linux WIP are
present here, with its interface in `staged-save-metadata.ts`. Only fingerprints
enter the journal. Restore refusal fails before committing; interrupted commit
remains unknown; recovery never restores or replays. Fake-handle tests run on
macOS, and temporary real-file manager tests cover this journal integration.

Native implementation remains deferred. Before Windows admission it must prove
allocation, upload, cleanup (including readonly files), security access without
elevation, relative-handle replacement, partial native-error handling and durable
directory publication on supported Windows filesystems. NTFS extended attributes,
short names, object IDs and other metadata must also be preserved or refused.
Restoring the original DACL can grant other users access to the stage. A private
directory alone is insufficient when Windows bypass-traverse privilege applies;
the native implementation must retain a stage handle denying competing write
and delete access throughout staging and metadata restoration, releasing it only
after publication verification or owned cleanup. Real-kernel tests must prove
this exclusion rather than relying on the stage name being hard to guess.
The strong native witness must be retained through actual journal publication.
See [ReplaceFileW's preservation and error semantics](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew).
Neither the syscall fake nor the portable macOS test fixtures provide Windows
OS-level security, atomicity or durability evidence.
