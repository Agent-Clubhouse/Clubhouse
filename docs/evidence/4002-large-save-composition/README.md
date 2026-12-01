# #4027 composition and authority proof

This composes the reviewed large-save integration checkpoint
`dac1c816a59d5c7658ca9ae88f9edccfabccee9e` with main
`e0003767fe2b86101288aa27cab13c69f34f3b74`, by merge, without rebasing.
All 13 conflicts preserve the normal typed operations, paged reads, errors,
small in-place writes, navigation and landed neighboring functions. The client,
IPC handler and preload file are identical to this main. A named-function
comparison retains all 286 server functions (only the file-operation route
changes), all 186 client functions and all three handler functions.

The file route captures the effective `humanPairings` lifetime and server
generation before its first asynchronous admission lookup. The same captured
key binds read/upload ownership and the same synchronous authority check is
carried through the final staged publication. No lifecycle or pairing writer
changes are introduced. Route fixtures use the real HTTP admission and actual
staged-save implementation, with an inert metadata inspector and disposable
files: persistent and session same-PIN renewal after the last async lookup
leave both original bytes and inode unchanged; cosmetic alias/lastSeen updates
still commit the approved bytes. Additional route cases retain session-shadow,
stale registered target and structured nonobject JSON rejection.

Ordinary remote text can open through 8 MiB; the local 1,000,000-byte opening
limit stays unchanged. Mounted editor proof covers an existing remote text file
larger than 1 MiB as well as an edited draft over 512 KiB, lost dispositions,
post-rename directory-fsync failure, and explicit fresh read/new intent after
unknown or expired receipts. Accepting a fresh read never sends a mutation or
overwrites the current draft. Old commit IDs are never replayed.

The two production transport cases use disposable registered project files in
the existing pinned direct/reverse integration fixtures. Each covers typed
paging, normal small writes, metadata eligibility, staged upload, commit,
duplicate/status observation without another publication, and final bytes on
macOS. Other platforms check the concrete unsupported metadata reason after
exercising the ordinary write/read paths. These are local fixture processes,
not physical paired devices or Electron acceptance.

## Exact-head proof commands

Run with existing locked dependencies, Vitest 5.1.2, one worker and no file
parallelism. Results and immutable head are reported in the PR/handback.

- All cases in `annex-staged-file-saves.test.ts`, `annex-project-files.test.ts`,
  `remote-staged-saves.test.tsx`, `remote-files.test.tsx`, `FileViewer.test.tsx`,
  `FileViewerCanvasWidget.test.ts`, `FileViewerCanvasWidget.race.test.tsx`, and
  `files-scope.ui.test.tsx`.
- `annex-server.test.ts`, filtered to `file system endpoints`.
- All cases in `annex-client.test.ts`, `annex-client-handlers.test.ts`,
  `preload/annex.test.ts`, `ipc-channel-sync.test.ts` and
  `telemetry/attributes.test.ts`.
- Integration `reverse-client.test.ts`; and `reverse-parity.test.ts` filtered
  to `R08.*file adapters|R08.*typed file paging`.
- Full TypeScript check, lint with `--quiet` on the file-only delta, and
  `git diff <main> --check`.

## Supported bounds and remaining limits

Small writes remain in-place through 512 KiB. Staged writes are bounded to
8 MiB, 256 KiB chunks, eight simultaneous reserved sessions and 64 MiB reserved
stage bytes; idle uploads expire after 30 seconds and terminal receipts after
five minutes. Host read review is bounded to 64 MiB and directory pages to 500
entries. The editor shows the 8 MiB limit and inspected unsupported reason
before upload; rejection leaves the original intact and retains the open
draft. Draft recovery is within the living renderer/model, not a promise of
durable recovery after physical termination.

Staged replacement currently supports eligible existing, single-link regular
UTF-8 text on macOS only: owned file/parent, supported ordinary mode/group,
no ACL or file flags, and no extended attributes except an exactly matching
macOS provenance marker. Linux and Windows refuse the staged path explicitly;
normal small writes retain their existing behavior. Atomic replacement changes
the inode. Portable pathname APIs cannot exclude a concurrent same-UID OS
writer between the last check and rename. A post-publication integrity mismatch
or failed destination-directory fsync remains unknown, never confirmed committed.

Journal reopening tests model recovery and pinned sibling cleanup after exit;
they do not prove physical process-kill or power-loss behavior. Ambiguous
publication is never replayed. An effective pairing lifetime retired by
re-pairing or process restart cannot access its former private receipt; the
open draft can instead use the explicit fresh-host-read/new-intent flow. Real
paired desktop/phone, visual, process-kill and unsupported-platform acceptance
remain deferred. No user project, live plugin, OS Save or settings action is
used for this proof.

## R08 fixture isolation correction

The R08 typed-save case owns `transport-save-A.txt` / `transport-save-B.txt`
in disposable registered projects. It now deletes only its own created file in
`finally`, so later R20/R21 manifests do not inherit an untracked save fixture.
The handoff assertions and fixture preparation remain unchanged.

Positive native staged publication, original-pairing retirement, and editor
reconciliation fixtures remain exercised on POSIX. They explicitly exclude
Windows, where the production staged-save policy cannot witness file ownership.
An all-platform missing-`getuid` fixture checks the concrete
`unsupported_file_ownership_or_special_mode` response, unchanged original bytes,
zero publication, no stage allocation, and the mounted editor's retained dirty
draft with no upload/commit. R08 expects that ownership reason on Windows and
the existing metadata-inspection reason on Linux, preserving ordinary small
write/paged read proof on both. These modeled policy cases do not claim native
Windows filesystem execution.

Bounded successor proof uses one worker:

- All staged-file-save and remote-staged-editor cases (24 on macOS).
- Four original persistent/session pairing retirement/cosmetic publication cases.
- `reverse-parity.test.ts` with test-name filter
  `typed file paging and staged save|R20/R21|R11: uncapped working-tree Git diff`,
  once in declaration order and once with `--sequence.shuffle.tests
  --sequence.seed=1` (six executed cases per order). Verbose execution confirms
  R08 A/B before R20/R21 A/B in the first run and after them in the second.
  The existing two R11 cases initialize the repository required by R20/R21;
  an initial over-narrow filter omitted that prerequisite and failed setup,
  without any failed test assertions. No R20/R21 assertion was weakened.
- Full TypeScript check, lint on the four changed test files, and diff check.

Counts above are successor proof, separate from the 2580 predecessor checks.
Local runs execute actual macOS staging and local direct/reverse fixture
processes; Windows/Linux native execution, physical devices and process-kill
acceptance remain unproved. No production file or authority boundary changes.
