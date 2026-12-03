# HTML Source/Preview acceptance (#3634)

Policy: [html-preview-policy.md](../../html-preview-policy.md). Shared, synthetic fixture manifest: [manifest.json](../../../test/html-preview/manifest.json).

## Local evidence

Focused tests cover all three viewer integrations, case-insensitive HTML detection, original source/line targets, saved snapshots, unavailable isolation, consent/reset/remembering/revocation, closed IPC caller/scope validation, attachment ownership, native session request/proxy/permission/navigation rules, CPU/RSS/hang accounting, bounded broker redirects/decompression/timeouts, and private full-view ownership/expiry.

Session tests prove a slot is never shared by open views; every clearing operation and guest termination must finish before reuse; a second file cannot observe the first file's seeded state; and any clearing failure or missing termination permanently retires the slot. Main rebinds deny handlers on every admission. A slot shortage retains Source with an explanation.

Validation uses `~/.clubhouse/orch/desktop-test-gate.sh mbp-4139-speed 6`, Vitest `--maxWorkers=4`, `tsc --noEmit`, and full errors-only ESLint. The PR records the exact final results; no local E2E was run.

## CI evidence, pending until produced

`e2e/html-preview.spec.ts` reuses one disposable app per healthy worker and is assigned to existing E2E shard 1. It attaches eight real-world default/remote page and app screenshots, expected-versus-actual JSON, preview-session native cancellation and protocol observations, scoped broker counters with a permitted-resource positive control, synthetic-fixture Chromium DNS counters, origin/process/permission-state evidence, and app-responsive resource-fixture screenshots. Existing `playwright-traces-<OS>-1` artifacts already upload `test-results/`; no extra job is added. A failure/retry uses a fresh worker and app.

Whole-browser network logs include other contexts and are retained as diagnostics. Unattributed `DNS_TRANSACTION` sources and fixture socket mentions are diagnostic only. The acceptance oracle uses observations associated with the actual registered preview sessions, executed fixture DNS probes, and mandatory native/broker positive controls. An empty session/log, a missing control, or incomplete fixture matrix fails; a shared anonymization key is never treated as a session identity.

Runtime acceptance is **deferred** until Linux/Windows CI produces and passes this evidence. DOM/unit tests do not establish Chromium process isolation, network denial, native cache clearing, responsiveness, remote CDN availability or visual quality. Independent security review is required before merge.

## CI scheduling baseline

Recent successful main test-step times (seconds, excluding job setup):

| Main run | Platform | Shard 1 | Shard 2 | Shard 3 |
|---|---|---:|---:|---:|
| 47048460513 | Linux | 176 | 201 | 184 |
| 47048460513 | Windows | 162 | 158 | 191 |
| 47045189816 | Linux | 161 | 235 | 185 |
| 47045189816 | Windows | 174 | 180 | 149 |

Shard 2 is already the longest Linux shard. The new spec was moved to shard 1, with one app launch rather than three and no redundant per-fixture reload. Confirm actual duration on this PR and rebalance if it would increase the longest shard; these historical measurements are not a claim about the unrun new spec.

## Full-view fallback

Only an explicit click on “Open in browser / full view (leaves sandbox)” writes/opens a copy. Source is UTF-8, stored in an exclusive UUID directory with a hash/ownership marker, and opened with `pathToFileURL`. POSIX directories/files are 0700/0600. Windows uses the existing protected owner-only DACL/ancestor verifier under userData. Startup and new-open sweeps remove only expired (24-hour), unchanged, owned regular copies; edited, extra, unknown, linked or changed entries remain. Partial snapshots are labelled. The Browser file-access setting and grants are untouched.
