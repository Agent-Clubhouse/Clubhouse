# Windows large remote saves: implementation and pending kernel acceptance

Part of #4002. Windows requires the compatible owned Node-API add-on and its complete handle interface; a missing binary keeps the pre-effect refusal before recovery, journal writes or stage allocation. Native Windows kernel acceptance is pending. The existing owned package is extended without another dependency, privilege change, job, runner or secret. Linux admission and its metadata contract are unchanged.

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

The original read token is bound to the full native volume/file-ID, creation,
change/write time, attributes, links and size witness. Stage bytes are checked
against the approved upload digest, and visible metadata fingerprints must still
match the original. The final synchronous authority check precedes one native
same-volume `NtSetInformationFile(FileRenameInformation)` operation relative to a
held directory handle. ACL errors cannot be ignored; copy/delete is not a
fallback. File and directory flushes and the resulting inode, metadata and bytes
must be observed. Every failure after admission to publication remains unknown;
there is no automatic retry or rollback. A native rename is not an OS inode
compare-and-swap against another same-user writer between its final witness and
the system call. The final destination entry is replaced rather than followed.

The same host-only metadata seam and journal flow used by Linux are present here, with their interfaces in `staged-save-metadata.ts` and `staged-file-io.ts`. Windows uses real owner/DACL checks for private journals and directories, rather than treating Node’s synthetic POSIX uid/mode fields as security evidence. Only fingerprints
enter the journal. Restore refusal fails before committing; interrupted commit
remains unknown; recovery never restores or replays. Fake-handle tests run on
macOS. Real temporary-file tests in the existing Windows package job must still prove the native journal integration; those results are pending.

Before acceptance, the native implementation must prove
allocation, upload, cleanup (including readonly files), security access without
elevation, relative-handle replacement, partial native-error handling and durable
directory publication on supported Windows filesystems. NTFS extended attributes,
short names, object IDs and other metadata must also be preserved or refused.
The stage is created with a protected owner-only DACL and retains that DACL
through receiving and upload. The final synchronous publication handoff copies
visible source metadata on the held stage handle immediately before the atomic
rename, without a JavaScript await. An exclusive handle remains held through
verification. An unpublished failure restores owner-only stage access before
releasing that handle; the original file is never rolled back or retried.

Windows has a narrow crash window between final metadata handoff and atomic
publication. An interrupted stage in that window may retain the source file's
permissions. This is a documented limit, not a claim of a transaction spanning
those operations. Journal recovery on the next staged save removes only pinned,
owned stages; ambiguous artifacts refuse recovery rather than risking another
file. Delete-on-close is not used for publication.
The full volume/file-ID witness is retained through actual journal publication. Windows creation time is mutable and is restored; it belongs to the changed-original witness, not the immutable stage identity. NTFS EAs, object IDs, named streams and unsupported attribute policies currently refuse rather than being silently discarded. A file is not refused just because it has an 8.3 alias. The requested leaf must match its actual primary name, using Windows ordinal case-insensitive comparison; alias-only requests refuse. The primary name is read from the held handle and its actual casing is kept for the relative rename. Publication verifies that the primary name and existing short alias survive the rename; the real kernel suite must prove this, including NTFS name tunneling for long names. Directory durability must succeed with the existing token; there is no volume flush or elevation fallback.
The native call uses an aligned FILE_RENAME_INFORMATION buffer with an explicit byte length, resolved through ntdll, and maps NTSTATUS through the existing refusal codes. Its caller holds only an inspection pin for the destination directory; publication opens a separate no-follow handle with an empty relative name rooted at that pin, with FILE_TRAVERSE, FILE_READ_ATTRIBUTES and SYNCHRONIZE only, without a SACL-access probe. The source still requires DELETE. It accepts the recorded source parent for journal renames, or the publication parent recorded only on exclusive content creation in an owned private stage. Other target directories refuse. See [the rename structure](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information) and [handle-based publication API](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-ntsetinformationfile).
Neither the syscall fake nor the portable macOS test fixtures provide Windows
OS-level security, atomicity or durability evidence.

## Protected-parent restore and diagnostics (#4339)

The normal Windows run of #4370 identified `control` as the differing field for
an inherited file under a protected, owner-only parent. Restoration now uses
[`SetSecurityInfo`](https://learn.microsoft.com/en-us/windows/win32/api/aclapi/nf-aclapi-setsecurityinfo)
on the already-held stage handle with `SE_FILE_OBJECT`. Microsoft recommends this
API for files instead of
[`SetKernelObjectSecurity`](https://learn.microsoft.com/en-us/windows/win32/api/securitybaseapi/nf-securitybaseapi-setkernelobjectsecurity).
The original protection state selects the corresponding `PROTECTED_` or
`UNPROTECTED_DACL_SECURITY_INFORMATION` flag, and the analogous SACL flag only
when that SACL was visible with the existing token. These
[flags](https://learn.microsoft.com/en-us/windows/win32/secauthz/security-information)
control inheritance; Windows performs its file inheritance algorithm. No
privilege is enabled, no pathname setter is used, and no invisible SACL is
submitted. Any control bit or ACL byte the API cannot restore exactly still
refuses publication. An absent DACL refuses before the setter with the specific
`unsupported_windows_absent_dacl` reason, because this API cannot distinguish it
from a present null DACL. A visible absent SACL is left untouched and the exact
readback must still match the original capture, including its visibility. A
descriptor-defaulted state that reads back differently still refuses at the
unchanged equality guard.

A restore mismatch adds the first differing field from a closed list: `owner`,
`group`, `dacl`, `sacl`, `sacl_visible`, `control`, `attributes`, `creation_time`,
`access_time`, or `write_time`. A defensive `fingerprint` suffix preserves refusal
if the aggregate guard disagrees with the field comparison. A `control` mismatch
also includes only changed, named
[control bits](https://learn.microsoft.com/en-us/windows/win32/secauthz/security-descriptor-control)
and before/after presence, for example
`control[SE_DACL_AUTO_INHERITED=1>0,SE_DACL_PROTECTED=0>1]`.
The fixed list covers all sixteen control bits; diagnostics contain no SID, ACL
contents, descriptor bytes, paths or hashes. Receivers validate names, presence
values, uniqueness and bounds before displaying them. Invisible SACL data and
associated control bits keep the existing normalization. The fingerprint format
and aggregate inequality are unchanged; no control field is normalized away to
admit a save.

The editor explains that a refused save did not replace the original and can be
saved using an editor on the Windows host. The protected-parent E2E now requires
success, verifies the uploaded bytes and unchanged visible security via a private
fingerprint comparison, and retains its size-limit and cleanup checks. If the
save refuses, both its failure message and CI log include the validated field and
named bit diff. A real Windows native unit also checks inherited DACL bytes,
protection and auto-inherited control bits before and after commit. Portable
unit tests verify the diagnostic bounds and unchanged fail-closed guard. These
portable tests do not establish kernel acceptance: the PR's own normal Windows
CI run is the evidence; no local E2E, extra rerun or dispatch is used.
