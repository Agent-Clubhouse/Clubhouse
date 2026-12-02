# Local Codex MCP value editing — planner/native writer foundation

Part of #3993. Part of #4013.

This first PR provides no IPC, UI, remote endpoint or activation. The main-only
editor reads an existing regular `.codex/config.toml` and retains an original-read
token bound to an owner object and selected root/agent/provider witness. The next
stacked PR must resolve that selection in main, bind the owner to the physical
window/document, revalidate provider/agent/folder/running state through `current`
and `prepare`, and retire the owner when its document leaves. A caller-supplied
path or scalar key alone is not an authorization witness.

The shared planner exposes existing command/url, args, enabled/required and existing
string values in env/http_headers/env_http_headers. It locates exact value spans
using toml-eslint-parser, validates common native MCP shapes with smol-toml, and
splices only those spans. It never serializes the document. Every untouched span,
including non-MCP settings, comments, unknown native MCP fields, key spelling and
line endings, is copied byte-for-byte. Arrays containing comments are read-only;
string contents resembling comments/table headers are correctly treated as values.
Existing inline-table values, quoted keys and dotted assignments are supported
when both parsers prove their exact path. Each changed replacement must have the
same meaning in the isolated value probe and the finished full document under both
parsers. The finished document must also preserve every non-edited semantic path
within each parser (without JSON coercion of native dates/bigints). Changed value
text containing a raw CR is refused; escaped CR/LF strings and agreeing LF multiline
values remain supported. Byte-identical existing CRLF array tokens can remain no-ops. Non-global/profile-scoped MCP fields,
unknown fields, missing fields/servers, table deletion, additions, malformed input,
ambiguous/dialect-disagreeing syntax and comments inside replacement values refuse.
An unchanged patch preserves the entire original file and performs no temp write.

The format-aware read/write foundation uses toml-eslint-parser pinned exactly to
1.0.3 (MIT), with its one runtime dependency eslint-visitor-keys resolved to 5.0.1
(Apache-2.0) in the lockfile. Both installed license files were checked. The syntax
range parser runs in explicit TOML 1.0 mode; smol-toml remains the native semantic
validator. Unsupported 1.1-only layouts refuse. This is common MCP shape validation,
not a complete version-specific Codex schema or proof of delivery/connectivity.

A save consumes its original owner token once and serializes with other saves to
the same captured path. Namespace/file dev+inode, metadata, complete expected bytes,
UTF-8 and selected-owner authority are checked across awaits and synchronously
before replacement. Sources over 2 MiB, links, hardlinks, nonregular files, missing
files/parents and stale reads refuse. Ephemeral reads are bounded to 32 entries and
expire after five minutes; retirement/close also invalidates queued saves and reads.

Writes request an exclusive same-directory 0600 temporary, fsync and verify its bytes,
restore the original permission mode immediately before synchronous atomic rename,
and verify the resulting primary. Cleanup only removes the original owned temporary
under the unchanged namespace. Withheld uncommitted temporaries remain private;
cleanup failure is returned explicitly. Any error/authority loss after the rename
attempt is reported as unknown rather than retried or represented as a safe failure.
No rollback or automatic replay is performed.

Limits: atomic rename is not cross-process compare-and-swap. A same-user process can
still race pathname checks and the native rename syscall, losing a concurrent
same-length edit between the final content check and rename; no fd-relative atomic
source/ancestor guarantee or power-loss/directory-fsync durability claim is made.
Preserving mode does not claim preservation of every platform-specific ACL/xattr;
Windows chmod bits do not establish POSIX owner-only privacy. The private-mode
assertion is POSIX-only, while withholding/uncertain-result tests run on all hosts.
Real Windows/device/platform acceptance remains deferred to CI and integration.

Proof uses disposable real-world-shaped configs with model/security/profile tables,
interleaved MCP sections, comments, inline tables, dotted/quoted keys, Unicode,
multiline arrays/strings, unknown nested/date/bigint values, LF/CRLF and no final
newline. Full-string expected results prove untouched bytes round-trip exactly.
Native cases cover no-op identity/mtime, same-length content drift, inode/root/parent
and selected-authority drift, links, malformed/missing sources, competing/duplicate
saves, pending read/owner retirement, private staging, fsync/rename faults, temporary
swap/tampering, cleanup withholding and after-rename uncertainty. Test counts and
exact validated head are recorded in the PR. No real user config is touched.

The existing JSON editor/writes and launch/chat preparation remain unchanged. Local
IPC/UI and reviewed remote editing are separate follow-ups. The independent review
of this write foundation is arranged by the orchestrator before acceptance.
