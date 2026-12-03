# Explicit chat Access scope (#4259)

The composer shows current session Access alongside the confirmed saved default. Local and remote durable agents default to **Persist for this agent**, with **Just this session** selected explicitly before a temporary change. Quick agents have only the temporary choice. An unreadable default stays Unknown and cannot silently turn a persistence request into a temporary request.

Persistent changes use the existing local `agent.updateDurableConfig` or remote Settings `agent.update` command and a subsequent target-bound readback. Live changes use the existing runtime action, with an optional original-session witness on local IPC (remote commands already carry their session ID). These two operations report independently. Neither a command acknowledgement nor a successful durable write claims that the provider reports the requested level. There is no new write route, grant, provider enforcement, automatic application, or restart.

Full Settings Access and Context keep the last confirmed selection while saving. A successful writer acknowledgement needs matching durable readback before the UI says Saved. Refusals, failures and lost readbacks remain retryable and do not leak native errors. Settings and composer readers discard obsolete reads and respond to existing managed-change notifications. Existing Details rollback and remote Settings refusal/readback behavior is retained.

## Evidence

- `ChatAccessControl.test.tsx`: explicit scopes; saved/live outcomes and separate retries; pending and duplicate suppression; readback disagreement; unknown default; external refresh and obsolete-read rejection; new/resumed session ownership; reopen reading the saved default; provider lowering; remote host command/readback, host refusal, and temporary remote changes with no local writes.
- `chat-handlers.test.ts`: absent optional witness retains the previous call; matching session applies; retired session refuses before runtime mutation; invalid values still refuse.
- `useChatSession.test.ts`, `chatStore.test.ts`, `remoteChatBackend.test.ts`: original session forwarded across native and remote paths; stale action rejected without retargeting.
- `AgentSettingsView.test.tsx`: pending, failure, confirmed retry, readback mismatch and external Access/Context refresh.
- `SettingsCard.test.tsx`: existing Details Access refusal rolls back and retries.
- Existing chat view, remote Settings, capability inventory and theme-token suites guard shared UI behavior.

## Boundaries and deferred acceptance

Actual paired-computer UI, phone application, real provider behavior, process quit/reopen and sleep/wake were not exercised on a live user's agents. Fixtures prove reader/writer selection and saved-versus-reported presentation; existing native config/start paths remain responsible for disk persistence and launch. A provider's current runtime capabilities determine live application; unsupported live choices remain saved for a deliberate restart. Provider lowering is displayed separately from the stored value, and Unknown is never filled with a guessed level.

Remote persistence preserves all existing host grants and state gates. In particular, a host that refuses `agent.update` Access while running still refuses it here; a successful live change alongside that refusal is visibly partial. This change does not broaden host editability.

`/clear` retains the existing runtime spawn parameters. It is not a sleep/wake or a newly constructed runtime; its session starts with the original spawn Access. The control reads the new session and shows any difference from the saved default. This work does not change that runtime boundary or automatically reapply a saved choice after `/clear`.

## Review

Light self-review checks: no effect writes settings or applies Access; no temporary operation writes a durable value; no remote path calls local config APIs; original session and host lifetime retire stale feedback; independent outcomes do not roll back a successful other half; all native/host gates remain in the canonical services. Independent review is required before merge because this control invokes write paths.

The Settings source pin is refreshed with LF-normalized SHA-256. No IPC channel or remote command is added, so telemetry keeps the existing templates and the parity baseline has no additions.

## Independent-review B1: persisted acknowledgement

Ordinary `updateDurableConfig` previously acknowledged cache acceptance; a matching readback could precede a failed debounced disk flush. Explicit Access and Context updates now take the canonical writer's existing snapshot/flush/field-rollback path. Its promise resolves after the native flush, or rejects on failure. This applies equally to local IPC and the existing remote `agent.update` host invocation; there is no new writer or transport. A failed mutation notifies existing readers after field rollback. Other ordinary settings retain their existing batching behavior.

The review characterization is flipped in `agent-config.test.ts`: disk-full rejects the Access update, disk and cached Access remain Ask, and a held native write cannot be acknowledged before disk completion. Context flush failure similarly retains its prior choice. Composer/Settings regressions supply a failed flush with an otherwise matching cache and require failure rather than saved success; live Access remains separate. The host regression verifies that canonical flush rejection prevents a completed settings readback. Existing cache-persistence, guided provider and managed-template suites cover the shared canonical path.

## Independent-review B2: rollback ownership

Rollback now retires the canonical cache's per-field writer receipts instead of treating equal values as ownership. Ordinary eager saves register a private receipt identity; real caller preconditions remain the original objects and are never replaced. Before cache acceptance, unchanged cache identity/generation is required for restoration. The existing receipt chain preserves later same-value writers and skips already-refused ancestors when overlapping failures unwind. Guided provider saves use the same ownership path; the duplicate whole-record restore was removed. A CLI change explicitly owns Context's cleared state even when it was already absent because of an older pending write. Legacy Access writes keep their existing batched timing.

The supplied held-write/legacy-Auto regression runs for ordinary and guided saves. A Context generation case verifies that a later accepted CLI change's absent Context survives an older failed clear; overlapping failed Context generations return to the confirmed original value without resurrecting a refused ancestor. No authority, route or writer is added. Existing guards remain enforced at their original boundaries.
