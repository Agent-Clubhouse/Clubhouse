# Inspectable restart status (#4260)

A managed restart failure opens a content-free status dialog in the existing agent-dialog host. A durable agent's Restart status menu entry can reopen it after app restart, including when the agent stopped. The error surface uses fixed copy; private provider or native exception text never supplies the new dialog or failure notice.

## Separate evidence

The host projects only booleans, closed enums and normalized UTC timestamps from existing activation/status observations and the latest lifecycle receipt. Saved setup, materialization, current run state, whether the recorded launch matches the desired setup, and provider-reported skill/MCP loading remain separate. Instructions stay not confirmed. Provider evidence is usable only for a matching running launch. A completed receipt does not imply provider loading; requested remains unresolved. Context stays not confirmed unless an explicit Context-changed observation exists because older launch fingerprints do not cover it (#4261).

Names of parts, providers' native session IDs, fingerprints, prompts, paths, configuration, grant data, environment/auth values, diagnostic strings and error messages are not copied into the DTO. The only user-supplied name in the dialog is the agent name already selected in the app.

The inspection uses a separate strict receipt reader. It refuses malformed JSON, malformed or oversized history, unsupported version, non-file/symlink sources, invalid UTF-8, and read-time changes. It uses the existing descriptor/ancestor-witness reader with O_NOFOLLOW and a 512 KiB limit. It does not recover, normalize or write state. Existing store methods and writers retain their previous behavior. Runtime/session identity is compared across the observation; a changed target is unavailable for recovery.

## Recovery and authority

There is no automatic retry or new lifecycle authority. Retry is offered only after a known failed receipt for a current running managed agent whose recorded launch differs from saved setup. A matching or unknown launch does not invite repeated restarts for missing provider evidence. Retry displays and preserves the receipt’s fresh/resume choice, and refuses if a fresh read changes that displayed choice. Starting an explicitly new session is offered only for a freshly confirmed stopped target with known receipt history and no unresolved request. Every recovery click obtains another read, then uses the existing managed restart (including its turn-end confirmation) or ordinary wake helper/selected-host wake action. Existing canonical native/host gates still control the mutation. A failed read, malformed history, requested receipt or replacement runtime blocks recovery. Closing inspection and reading again remain available while acknowledgement is pending.

Local and remote status use the same projector. The remote path adds an operation to the existing authenticated managed transport, with host-derived project/agent identity and pairing reauthorization after reading. No HTTP route or command/grant is added. New IPC is read-only and classified remote. Telemetry reuses the existing managed route template and IPC enum contract. The debt baseline has no additions.

## Evidence and remaining acceptance

Tests cover failures before/after stop, unavailable provider evidence, replacement-runtime observation races, failed receipt reads, malformed/oversized/symlink histories, unresolved receipts after reopen, completed lifecycle without provider confirmation, explicit fresh recovery, changed outcomes, selected-host wake without local calls, retired connections, raw-error redaction, persistent menu entry and the delayed restart-selection race. HTTP tests cover selected-host identity, pairing denial and closed errors. Existing managed UI, native restart/activation and inventory/telemetry/theme suites remain regression checks.

Actual paired-host UI, process close during a real provider restart and real native/provider fault injection are deferred. Fixtures prove the safe presentation and routing; no live user's agent was restarted for acceptance. The existing native lifecycle fences remain authoritative. Independent review is required before merge.

## Independent review: disappearing history before open

Only the receipt reader opts into the passive helper's strict-missing mode. Once the leaf has been observed, a later ENOENT is unavailable evidence; if an ancestor was observed before initial leaf absence, its identity is checked before accepting that absence. Root disappearance is likewise unavailable. Genuine initial absence remains distinct. Other callers retain the helper's existing behavior and all writer contracts are unchanged.

The supplied regression moves a valid requested state.json to retained-history.json immediately before the real open; receipt inspection rejects as unavailable and preserves the retained requested history. Helper regressions cover default compatibility, strict refusal, genuine absence without writes, and a disappearing observed ancestor. Existing unavailable-receipt UI tests continue to block recovery.
