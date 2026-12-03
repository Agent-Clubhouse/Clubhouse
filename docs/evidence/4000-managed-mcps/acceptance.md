# Managed MCP editor (#4000, DESK-17)

This slice uses #4280's private staged payload transport for native managed MCP create, edit, agent copy and back-to-shared. It is separate from provider-owned MCP configuration. Only the original paired human window can read, review or submit; one sealed digest binds the review, one submit invokes the native operation and recovery reads only that original operation's outcome.

Skills and MCP share the same staging store and aggregate resource admission: 152 MiB per serialized transfer, 608 MiB of serialized-byte reservations, 256 KiB raw chunks, 8 sessions, 2 per original owner, 64 bounded records and a five-minute monotonic expiry. These are transfer admission limits, not MCP validation limits or a heap/RSS promise. A request exceeding available transfer capacity refuses as staging busy/unavailable; it is never truncated or classified as invalid MCP for size. Abandoned stages expire and release their payloads; an active producer/apply retains its quota until its original work returns.

MCP validation is the native validator: no new command, URL, argument, environment-name count or byte cap. Native syntax and secret checks remain intact. Closed native-depth JSON is visited before object allocation, and outgoing encoded size is counted before allocating an oversized escaped envelope. Immutable native payload hashes include saved host-only fields; the remote editor receives the same env-name-only projection as local editing. Literal env values, auth and upstream metadata never leave the host. Native updates retain host-only auth/upstream as locally; copies keep the native projection behavior.

The local and remote editors share pure controlled fields, without local PartDialog hooks in the remote flow. Untouched saved arguments retain embedded newlines when only metadata changes. Deliberately editing Arguments retains the existing one-per-line parser. The required Clubhouse MCP is read-only and cannot be copied, matching the native service. Dirty drafts and outstanding outcomes retain the original human lifetime and the existing busy locks.

Descriptions follow the uncapped native metadata writers for MCPs, skills, instruction blocks and templates. Draft, private header/view, review-summary, skill-parser and human-editor validation impose no separate 2,000-character limit. Existing staging byte/session/expiry admission, control-envelope limits and native payload limits remain in force. The review regression creates a native-valid 2,001-character description for each kind and verifies remote availability; guard and human-save tests cover the same values without truncation.

## Risk-targeted proof

- Native disposable catalog/config writers: read without cache warming or metadata writes, create/select, update without policy changes, native fork/back, partial committed catalog identity, revoke-before-agents.json-rename, retirement of only refused unpersisted selection and later local writes.
- Selection-changing operations validate both saved primary execution-policy axes and the resulting cached fields before any native effect and at commit fences. Warm-cache fixtures explicitly update and flush a local mission before externally corrupting either saved axis; refusal leaves catalog and primary unchanged. Ordinary native callers and Access checks are unchanged.
- Saved env values/auth/upstream do not appear in the published part, while native updates preserve the expected hidden auth/upstream fields.
- A native-valid 26 MiB MCP argument plus 4,096 args/env names stages and applies; there is no skill-sized MCP cap.
- Oversized native file/encoded transfer and control-frame admission return staging capacity refusal before native effects; failed reads release their reservations.
- Skill/MCP subjects cannot borrow staged bytes; shared byte, session and original-owner quotas, expiry and cleanup are exercised together.
- Main binds exact host, target, kind, transport incarnation, human document, source revision and sealed digest. Read proofs from another domain/window/target/host refuse before upload.
- Actual direct/reverse HTTP dispatch checks final publication fences, no private bulk/completed response retention, POST replay refusal, fresh GET behavior and kind-only history.
- Renderer tests cover literal controls, shared-impact human click, required built-in, normalized readback, retired document, editable native/resource refusals, and no replay of uncertain create/fork. Main IPC and preload tests preserve the four-operation human-only contract.

## Deferred acceptance

Live paired Windows/Linux runtime acceptance remains #4077. Disposable fixtures are not real host/provider activation proof. Repository imports, delivery preview and Dispatcher-role Builder targets remain separate small #4000 follow-ups. No provider probes, installation, restart, agent route or approval answer was added.

## Validation

After rebasing onto main with #4280 merged, all checks ran through the desktop gate with two workers and no file parallelism: 1,736 core tests across 15 files, 12 actual direct/reverse MCP and skills route tests (1,196 unrelated server cases intentionally filtered), and 167 Annex/load-sentinel/telemetry tests (two expected skips; six files passed and one skipped). This is 1,915 passing tests across the three batches. Typecheck passed. Lint passed for 33 changed TypeScript files (zero errors, 567 warnings).

The native writer tests use the real settings-audit scope for paired-human create/update/fork, both corrupt-policy axes for fork and back-to-shared, and Windows rename-retry revocation followed by an independent local write. Telemetry tests cover every registered route plus exact grouped MCP templates with all identities templated and the fixed offset query pattern removed. The standalone candidate skill-policy review repro is archived outside the repository and is not part of this PR.

The description-parity review fix passed 217 tests across 18 focused suites, typecheck, and lint for 18 changed TypeScript files (zero errors or warnings). This includes the exact independent-review MCP regression, one native 2,001-character regression for each other kind, private-header/review-summary checks and human save controls.

The staging baseline matches main at 376 unclassified channels; only this IPC row is classified. All settings pins match LF-normalized hashes. One light self-review checked private source/hash binding, host-only field projection, aggregate admission and expiry, native persistence/authority fences, required built-in behavior and original-ID recovery.
