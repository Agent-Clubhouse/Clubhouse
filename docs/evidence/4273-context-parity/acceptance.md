# Managed Context parity (#4273)

Managed creation accepts the exact CLI/model's advertised Context choice id. Preparation refuses unsupported or unreadable catalogs. Native creation checks again with a fresh catalog before any creation filesystem write, stores the choice in the first durable agent record, and managed creation flushes and reads the primary durable record before returning success. No Context selection means no extra catalog query or changed creation arguments.

The desktop builder, Customize and Copy another agent carry the saved desired choice. Changing CLI/model clears the draft's choice; selecting the CLI default explicitly overrides an inherited template model/Context rather than silently inheriting it again. Templates retain, copy, diff and push Context with model/CLI scoping. A model change revalidates retained durable Context through the existing native settings path; a CLI change uses its existing reset behavior. Managed desired-state previews show the saved choice, never an activation claim.

`list_models` returns typed exact-model Context capabilities: offered ids/labels and optional reported token maximum, or unsupported/pick-model/unavailable with a reason. These are catalog-only and potentially stale. Mobile/paired-desktop creation options carry the same catalog choices, and the managed creation command accepts a choice or null reset. A mobile creation receipt identifies saved desired state separately from an unrequested launch, unknown runtime size and unconfirmed provider activation.

## Focused acceptance

- Native creation rejects refused/unknown evidence before mkdir, write or git; a supported choice is included in the primary durable record.
- Managed creation refuses guessed Copilot numeric ids, unsupported/unavailable catalogs, and a requested value missing from primary readback.
- Warm catalog refresh refuses after the authenticated catalog becomes unreadable.
- Templates retain and copy Context, send explicit null resets, scope edits to the resulting CLI/model and carry a saved choice alongside a pushed model.
- Desktop Create/Preview/Copy and remote managed creation preserve the selected id, with explicit default resets.
- Controller discovery separates catalog choices from activation; controller creation and mobile parsing preserve declared Context and refuse unavailable evidence.
- Existing native save/model-change/launch checks remain the authority for applying a saved choice on wake/resume.

## Deferred evidence

Real-login Copilot tier availability, pricing and effective numeric window verification remain #2633. Current/pending labels, managed launch fingerprints, restart receipts and provider activation evidence remain #4261; this change feeds the existing saved Context path and does not duplicate that work. Live paired Windows/Linux acceptance remains #4077. Disposable fixtures are not real-account or paired-host proof.

## Validation

On the rebased implementation: 1,586 tests passed across 21 focused files through the desktop test gate (2 workers, no file parallelism). Typecheck passed. Lint passed for 37 changed TypeScript files: 0 errors, 388 warnings. The mobile producer regenerated only the expected creation-options and command-field fixtures. A separate normal-mode golden/telemetry check passed 109 tests across 3 files. Existing first-start/resume forwarding checks are included in the focused batch.

LF-normalized settings source pins were refreshed. Regenerating the remote parity baseline left main's 376 remaining unclassified channels unchanged. Native creation/settings, template authority checks and the reviewed operation flow were manually checked in the light self-review. No real account or paired desktop was exercised.
