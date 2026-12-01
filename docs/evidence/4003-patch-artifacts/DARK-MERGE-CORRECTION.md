# Dark-merge correction (Part of #4003; Part of #4013)

This successor to reviewed `c0fcec7f3ae6666366a880935c28c8038683e37d`
implements only the assigned B2/B3 and N1/N6/N9/N10 corrections and original
CI failures. Production execution remains disabled. `delete-save-patch` stays
absent from `CONTROL_FEATURES`; the existing main release predicate stays false.

## Privacy and presentation

- Review POST requires both main readiness and actual peer agreement before
  consuming any body or constructing the host service. Spoofed viewer/executor
  headers cannot satisfy either check. Registered TLS fixtures send headers with
  an incomplete body and receive 409 immediately: zero body-reader calls, host
  service/scratch admission, file publication or native effects. Positive future
  readiness/agreement fixtures remain explicitly modeled.
- Dialog support IPC returns unsupported before any capability HTTP request
  while main readiness is false. With modeled readiness it resolves the original
  pinned host and checks actual agreement before requesting capabilities. The
  renderer emits no patch controls, support notices or patch busy state until
  support is established; stale support cannot mount controls on another view.
  Existing human intent and status-only histories remain retained.
- Dedicated reservations use a separate ledger-key namespace. A valid ordinary
  command with the same public ID behaves as a fresh ordinary intent, whether
  the dedicated entry is pending or settled, without joining or conflicting with
  it. Dedicated duplicate execution and generic map-only receipt hiding remain.
- Generic API submission of `agent.deleteWithPatch` returns `invalid_command`,
  exactly like an unknown type, before ledger access. No generic execution or
  deletion fallback was added.
- Recovery is hidden on Windows, before platform discovery and for empty or
  unavailable stores. Local list discovery does not establish a missing storage
  directory; later publication still establishes and durably flushes it. Existing
  malformed records continue to refuse rather than looking like an empty store.
- README and INTEGRATION-WIP retain their original evidence but are explicitly
  marked historical.

## Original CI evidence and bounded corrections

Run `46771276729` tested merge `445dc53` (head c0fcec7f3 into main 9709d24c8).
Original downloaded job logs are retained privately under `/tmp/files4002-4132-original-*.log`.

- Ubuntu2 `143085282996`: the A→B→A mounted fixture clicked the disabled
  original-outcome button before the new view attached. It now waits for the
  enabled control; the exact GET, newer-intent, late-reply and no-extra-POST
  assertions remain.
- Ubuntu1 `143085282908` and Windows1 `143085282923`: the exhaustive contract
  expected a completed receipt for the newly typed but disabled command, then
  aborted before rendering the remaining command fixtures. This also shifted
  UUID normalization in nine existing outputs. The dedicated type now has a
  truthful generic-invalid/dedicated-disabled contract; every pre-existing type
  retains its accepted-receipt assertion. Regeneration preserves all previously
  vendored files except the required new fields/index entries and new dark
  refusal examples. No accepted deletion result is invented.
- The same jobs' IPC audit correctly found two intentional original-window focus
  checks. Its two precise file exceptions explain native Save parent/privacy
  admission; the actual checks, main-frame guards, audit and stale-entry test
  remain. Nothing is broadcast to another window.
- Windows1 also failed before the unsupported-preparation assertion because Git
  for Windows cannot use Node's device path as a hooks directory. Its owned
  disposable fixture now uses an empty hooks directory and empty config file,
  with cleanup initialized before Git setup. Unsupported-Windows and zero
  publication assertions remain; local macOS execution is not Windows proof.
- Windows Annex2 `143089963207` failed separately at existing
  dispatcher-federation.spec.ts:245 after an approved handoff returned isError.
  Original artifact15552538540 contains both traces, error contexts and JUnit,
  but no offeredAgreement text/body/code: Node-fetch MCP traffic is not captured,
  and assertion245 prints only its boolean. The local approval IPC and actual
  inner MCP handoff/grant/source path are unchanged versus main9709; the new
  delete-specific routes cannot match network/handoffs. This does not exclude
  indirect shared-state/timing effects or identify the refusal. Attribution stays
  inconclusive and was reported before push. No speculative handoff/authority
  edit or E2E retry is included here. MBP authorized only a fixed assertion
  marker, `handoff_error_code_unavailable`, because the existing test client
  exposes no structured code. No raw reply, text, arguments or paths are printed.

## Proof and remaining release limits

Focused commands use the existing locked dependencies and one worker. The
checkpoint report identifies exact successor counts separately from c0f's 2445
passes; fixture generation passes are not added again to final verification.
The original-window Save, saved/session reopen, all-artifacts-first, independent
Git replay, original index and membership fences are preserved.

**B1 remains an activation blocker:** real stop/session-history writes can retire
the reserved pristine cache. This batch does not alter reservation semantics or
claim a real-stop-to-delete integration proof. Production activation belongs to
a separate reviewed PR after that blocker and the remaining native proof are
resolved. Other MBP follow-ups stay outside this batch. Real deletion/stops,
native Save, devices/phone, Windows/Linux execution, crash/power-loss behavior,
same-UID/external-writer races and the existing metadata/stage limits remain
unproved or constrained as previously documented.
