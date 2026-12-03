# Context scope and request evidence

The chat Context control edits the saved choice through the canonical durable writer. It does not apply Context to an existing session or restart an agent. The writer must confirm persistence before success is displayed (dependency: #4285). Remote edits use the existing host agent.update command and the host's returned editability and choices; there is no new route or lifecycle authority.

Copilot emits a bounded Context request only after SDK create/resume succeeds. The request records the final SDK configuration's model and tier, the configured model scope, and whether create or resume succeeded (including a not-found resume falling back to create). It neither changes SDK options nor derives a tier from tokenLimit. Provider-reported numeric limits remain separate. Matching named requests remain Not confirmed; a known differing request in the same model/provider scope can establish Waiting. Unknown or changed scope cannot establish activation. Old runs without this metadata remain unknown.

Managed launch receipts include captured Context. Named or numeric Context changes alter the setup fingerprint and pending status. Default-context hashes remain compatible with older records. No restart is automatic and a delivery fingerprint is not SDK/provider activation evidence.

Fixtures cover SDK create/resume/fallback, persistence success/failure, existing remote command reuse, fresh-run evidence retirement, model-scope comparison, bounded passive snapshots, and Context-only managed status. Existing catalog/creation tests continue to cover unsupported choices. No real provider, token-bearing prompt or entitlement probe is used.

Deferred acceptance: real Gemini login, advertised capacity, entitlement, pricing, SDK/CLI effective-limit verification and actual paired-host/app-reopen interaction remain unverified here. #2633 owns that provider proof. No numeric limit proves standard versus long tier.
