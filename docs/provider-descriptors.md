# Provider descriptors

Issues: #3787 (descriptor), #3803 (Auto policy). Epic #3785.

Clubhouse keeps each provider's own integration: the Claude Agent SDK, the Codex app-server, the Copilot SDK, and each CLI in a
terminal. They are not moved onto one protocol. What is shared is the
app-facing contract.

## Layers

| Layer | Where | Decides |
|---|---|---|
| Static policy | `src/shared/providers/descriptors.ts` | Names, glyph, badge, install link, telemetry code, Access levels per runtime, helper presets, Auto policy and quota kind, capacity tracking, state folder, session history |
| Negotiated session | each driver's `ChatCapabilities` in `session_started` | What a running chat session offers |

What a running chat session offers comes from its negotiated capabilities alone.

## Existing providers

Chat features, as each driver publishes them. Behaviour still lives in each driver, and this table claims no parity beyond what it lists.

| Feature | Claude Code (Agent SDK) | Codex (app-server) | Copilot (SDK) |
|---|---|---|---|
| Steering | supported | supported | supported |
| Cancellation | supported | supported | supported |
| Images | supported | supported | supported |
| Questions | supported | unsupported | supported |
| Session resume | supported | supported | supported |
| Usage | cost and tokens | tokens | tokens |
| Model switch | live | from the next message | live |
| Effort switch | live | from the next message | live |

Every descriptor says whether Clubhouse reads the provider's session history for remote Details.

| Policy | Claude Code | Codex | Copilot |
|---|---|---|---|
| Access, chat | all five levels | all five levels | Plan, Ask first, Auto-accept edits, Full access |
| Access, terminal | all five levels | Ask first, Auto, Full access | Ask first, Full access |
| Helper presets | yes | yes | yes |
| Auto | candidate | candidate | candidate, allowed unless `copilotAuto` is off |
| Quota | reader | reader | unknown (ranked last) |
| Auto budget reserve | yes | yes | no |
| Handoff capacity | yes | yes | yes |

## Helper Auto policy (#3803)

- `candidate`: Auto may pick the provider. A provider allow setting can still turn it off.
- `opt_in`: Auto skips it unless the person turns its allow setting on.
- `excluded`: Auto never picks it. Asking for it by name still works.

Providers whose quota Clubhouse can read are ranked by how much remains. A
provider whose quota is unreadable right now ranks as `unmeasured`. A provider
declared `quota: 'unknown'` has no reader at all and ranks `last_resort`,
behind every other eligible tier. Today that is Copilot. Settings explains the
ranking: "Its quota is unknown."

Antigravity is a candidate only when enabled, available and its weekly usage is readable. Its shipped mappings use the CLI default model, without a retiring model slug. Unknown Antigravity usage is ineligible, including when rechecked under the start lock. Its weekly reset and reserve use the same policy as the other quota readers. Existing saved presets, provider rules and reserve settings are preserved; older reserve policies omit Antigravity and use its shipped reserve in memory. The Dispatcher still excludes Antigravity.

## Adding a provider

Add a descriptor. Its telemetry code also needs a reviewed addition to
`PROVIDER_TELEMETRY_CODES`; until then the provider reports `other`. Some sets
are persisted or sent to peers: Auto budget reserves, handoff capacity keys and
helper presets. Changing one of them is a schema change and needs its own
review. Provider-specific behaviour stays in the provider and its driver.
