# Remote launch catalog: read-only slice

Part of #3993. Part of #4013.

The selected registered durable agent's Settings view can read its host project's
saved launch MCP catalog, argument descriptions/required flags, project defaults,
explicit agent selection (including empty), and inherited selection for next start.
Managed saved agents are included. A configured-wrapper boolean is shown; wrapper
commands, environment and configured argument values are excluded. Text is inert.
This does not attest provider loading, connectivity, availability or runtime state.

The optional strict catalog reader leaves existing local/default reads unchanged.
The new host GET uses strict reads only: corrupt/unreadable settings, invalid
catalog/default shapes and a missing primary with a backup fail explicitly. No
recovery, backup mutation, provider resolution, probe, command, install, activation
or launch-input write is performed. The whole response has a 256 KiB encoded cap;
the native reader admits a primary of at most 4 MiB by its observed size. No
truncation or empty-success fallback is used.

Original registered-project/agent, source/backup namespace and metadata witnesses,
controller pairing/server/request, pinned transport and physical controller document
remain checked through final publication. The main-only publication assertion is
retained after closing the registration read lease. Metadata witnesses cannot close
a same-user adversarial replace-and-restore race around pathname reads; no fd-relative
atomic snapshot or cross-process CAS is claimed. Linked sources are refused by the
existing display witness rather than followed as a new trusted source.

Tests use disposable real settings/registry files and synthetic pinned transport,
IPC/document and direct router publication fixtures. They cover strict/no-recovery
behavior, explicit-empty selection, metadata exclusion, stale source/target/pairing/
window decisions, invalid/oversized DTOs and inert rendering. No real user launch
configuration, provider execution or paired-device action is used. Test counts and
exact validated head are recorded in the PR.

Deferred acceptance: live paired desktop/phone (including disconnection and host
failure) and platform acceptance remain unverified. Reviewed edits of launch catalog,
wrapper configuration, configured arguments and MCP selections are outside this
read-only slice; existing project maintenance paths are not redesigned here.

Rebase follow-up: rebased after #4204/#4205 and subsequent Settings/CI changes onto main 028d5f7a, keeping
managed setup/parts, permission rules, provider skills and the reviewed read-only catalog
side by side. Shared route/IPC/preload/test wiring retains both main additions and
the catalog additions. Refreshed the LF-normalized agent-settings-service source pin
and pinned RemoteAgentSettingsView/RemoteAgentLaunchCatalog. The bounded catalog GET
telemetry route remains registered. Regenerating the parity baseline from the rebased
inventory leaves 375 unclassified entries, with no additions or ratchet changes.

Latest rebase retained the newly landed phone handoff import/mock alongside the catalog imports and retained HelperAutoRules inventory evidence. Catalog host/wire/view implementation files remain byte-identical to the prior reviewed head.
