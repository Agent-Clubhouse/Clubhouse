# Human file offers: partial #4139 / #4013

This slice adds a local human workflow in Settings → Annex Network → File offers. It does not complete the issues. Agent-initiated arbitrary-file selection/delegation and phone/device acceptance remain deferred. Existing code handoff tools, Git matching, preflight and apply are unchanged.

## Contract and boundaries

- One native-picked regular file, up to 256 MiB, outside any registered project. No directory, symlink, device/FIFO or multiply linked source; no extraction, installation or execution. The 3 MiB request/reply envelope carries existing resumable 256 KiB chunks, not the whole file.
- A main-owned opaque reference expires after 15 minutes. It belongs to the original window/main-frame document and exact frozen bytes, and is consumed before the explicit offer. Navigation, destruction, cancellation and expiry retire it. Human provenance is stamped by the app; inherited agent ALS supplies neither an actor nor a grant. Receivers authenticate the sending saved computer; this does not prove a physical human gesture on a compromised sender.
- Only saved network desktop members participate. Original pairing incarnation, certificate, host/client transport, window and request lifetimes remain checked. Private durable owner keys and references do not enter offer DTOs, transfer bodies, logs or telemetry. A session-only peer cannot borrow a saved shadow.
- Source default secret rules inspect the native source path and inspectable raw bytes. Receiver rules independently inspect the received leaf name and actual raw bytes; the receiver cannot attest to private parent directories that a malicious sender withheld. Findings refuse with rule class only. Binary, uninspectable and files over 1 MiB receive path-only checks. Both offer cards disclose coverage and explicitly say archive contents were not unpacked or scanned. No project-only exception is applied.
- The receiver first verifies the immutable manifest, chunks, full size/hash and default secret checks in owned staging. Only an explicit Save opens a native folder dialog; overwriting requires an explicit native Replace answer. A sender/renderer never supplies the destination path. Original folder/ancestor/leaf and file witnesses are checked again before publication.
- New-file publication is exclusive and refuses an appearing leaf. Existing-file replacement rechecks the reviewed identity before rename; it does **not** provide cross-process atomic compare-and-swap. A competing external process can race the final check/rename. Post-dispatch ambiguity remains unknown, with no automatic retry or claim to undo an applied save.
- The private journal is bounded to 128 rows; active source selections/caches and receiving transfers are separately bounded to eight/1 GiB and two per peer. Prepared/source offers expire and private cleanup is bounded to owned directories. The 24-hour expiry sweep runs on subsequent service use, not an always-running timer. Cleanup failure retains reservations and never follows a replaced ancestor.
- Lost offer responses reconcile only through an explicit status action. A durable save intent reopens as unknown; neither restart nor a duplicate offer replays a save. Withdrawal during/after a save intent cannot promise that the file was not published. Status reflects receiver-known state, not a claim that a separately deleted destination still exists.
- Both new POST routes are trusted-route private reads for publication/retention purposes. The original requester alone may receive the first answer, with the original pairing/request/file assertion checked immediately before the first direct body write and final reverse raw send. Completed slots retain no private body; concurrent/later same-ID requests receive replay_unavailable within the existing seen-record lifetime. A fresh explicit ID reruns status/read checks. Existing control behavior is unchanged.

## Evidence attribution

Earlier checkpoint results remain separate:

- `022b098f11da3f44ab97c4bd28afaf42f7c7e813`: 72 native/file and existing code-transfer cases; actual disposable 2 MiB ZIP, filesystem and hash checks, inert authority/dialog/transport callbacks.
- `89bc036e109c7e384d0d705f005558faae5fd4e9`: 49 native/reference cases, including expiry, consumption, copied references and retirement.
- `31d8da2d97939c6bd7d5256e228afb7d9ff632ba`: 796 checks, including the full mocked Annex client suite, actual disposable atomic journal and existing code-transfer regressions.

The final composed-head receipt is reported in the PR/author handback and private immutable log manifest. Tests distinguish actual disposable file/store operations, production provider/IPC adapters with mocked Electron decisions, and production server/control dispatch with synthetic TLS/socket inputs and modeled listeners that never bind. This is author proof, separate from the designated independent source/fixture security review.

No real transfer, native dialog, pairing, grant, OS authorization, provider configuration, archive extraction, device or installation was exercised. Physical filesystem execution is on Darwin; Windows/Linux ACL, filesystem and device matrices remain deferred. No actual 256 MiB network transfer, Electron end-to-end run or process-kill durability test is claimed.
