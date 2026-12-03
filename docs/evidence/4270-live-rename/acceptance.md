# Remote live durable-agent rename

Fixes #4270. Part of #4140. Part of #4013.

The existing agent.update command treats display name as identity metadata rather than a spawn setting. Host settings expose name as always-editable for ordinary stopped, running and starting durable agents, so the existing renderer can offer live rename. Creating agents retain their prior restriction; Dispatcher names remain never-editable. Other identity/spawn fields keep their current editability and live-state restrictions. A mixed name-plus-spawn edit is refused before any write.

Existing name trimming/validation, caller authorization, canonical updateDurable identity writer and host-confirmed readback/broadcast remain in use. No new command, grant, native writer or authority is introduced. The rename changes saved display metadata without renaming the worktree/branch, altering session/provider/model settings, or stopping/restarting a running agent. The canonical identity writer and its existing persistence/authorization boundaries are unchanged by this parity fix.

Focused tests cover all three lifecycle states, existing invalid-name and mixed-write refusals, authorization retirement during asynchronous preparation, a concurrent transition to running, and renderer editability/host readback. Existing Dispatcher, managed policy and create tests remain in the focused run. The existing server dispatch/broadcast regression is selected separately. Exact gated counts/typecheck/lint and head are reported with the PR.

The mobile-agents source pin is updated using LF-normalized bytes; the remote rename inventory entry now describes actual live support. Baseline regeneration is reductions-only. Light self-review checks the small service edit, retained authority/identity path and no unrelated writable fields. Live paired-host/phone and real running-provider acceptance remain deferred; tests use mocked runtime and native identity services.
