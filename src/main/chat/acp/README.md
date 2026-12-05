# Provider-neutral ACP chat layer

A chat driver for any agent that speaks the Agent Client Protocol (stable v1)
over stdio (#3796). It isn't registered for any provider: a provider driver
calls `createAcpChatDriver(spec)` with its own `AcpLaunchSpec` and registers
the result. Providers keep their own integrations (Claude Agent SDK, Codex
app-server, Copilot SDK); nothing moves to ACP and nothing falls back to it.

| File | What it does |
|---|---|
| `protocol.ts` | The stable-v1 subset Clubhouse speaks, from the vendored schema (`schema/`, see `schema/PROVENANCE.md`) |
| `connection.ts` | JSON-RPC 2.0 peer over any transport, including `$/cancel_request` both ways |
| `stdio.ts` | The stdio transport: spawns the launch spec's command |
| `capabilities.ts` | `ChatCapabilities` from negotiated facts, observed session facts and the spec's static claims |
| `mapper.ts` | ACP values to chat drafts and back (prompts, MCP servers, updates, questions) |
| `driver.ts` | `createAcpChatDriver` and the session lifecycle |
| `testing/scripted-agent.ts` | An in-memory scripted agent built from the schema, not a recording |
| `testing/stdio-agent.mjs` | A minimal stdio agent for the transport test |

## Launch spec

`AcpLaunchSpec` is the only provider hook: driver id, provider id, `optIn`,
the command line (which gets the start's level, for a level set by a launch
flag), `claims`, `levels` and `loginHint`. A claim covers a fact ACP v1 can't
advertise (`questions`: the agent asks with `elicitation/create`;
`usageContext`: it sends `usage_update`; `steer`: a prompt written during a
turn joins it). It must come from the provider's public docs. A claim never
enables something `initialize` left off, and `questions` only counts when
Clubhouse advertised form elicitation.

`levels` maps permission levels to the agent's session modes (from a `mode`
config option, else the `modes` state). A level counts only when the session
offers its mode: a start at a level whose mode isn't offered is refused, never
run at another level, and `liveLevels` lists only offered modes. Levels set by
a launch flag (`processLevels`) need a restart. `loginHint` turns
`Authentication required` (-32000) during setup into a login error with the
provider's own sign-in steps. Each is off when absent, and the driver then
behaves as before (`driver-claims.test.ts` pins that).

## Lifecycle

- A turn is one `session/prompt`. It ends when the agent answers, with the
  stop reason it reported or with an error (a reported failure). ACP has no
  turn id, so no `nativeTurnId` is reported and `sendWithReceipt` isn't
  implemented.
- No steer without the `steer` claim: the stable schema has no steer method,
  so the driver advertises none, `send` during a turn throws, and the runtime
  queues (`queue: 'client'`). With the claim, a `steer` send writes another
  `session/prompt` into the running turn and returns `'steer'`. How the agent
  answers the two isn't in the schema, so the turn ends only when every
  prompt in it has been answered, with the last answer's stop reason. An
  error answer to a steered prompt before then is a non-fatal error, plus a
  `steer_not_delivered` notice quoting it (it may not have reached the turn).
  Nothing is resent. This answer order is an assumption until checked on the
  real agent (Antigravity: #3802 V13).
- `interrupt` answers open permission requests and questions as cancelled (the
  protocol asks the client to) and sends `session/cancel`. The turn ends only
  when the agent answers the prompt, which it must do with `cancelled`. If the
  agent is lost before that answer, the outcome stays unknown.
- An error answer to `session/prompt` is a reported failure: the session
  stays open, the turn ends as `error`, and the prompt isn't sent again. It
  arrives after `send` has returned, since a prompt is answered only when its
  turn ends.
- The agent withdrawing a request with `$/cancel_request` is reported as
  cancelled by the agent.
- When the transport ends, the driver reports `process_exited` and nothing
  else. An unanswered prompt and open requests stay unresolved: their outcome
  is unknown, and no completion is invented.
- A failed prompt is never retried.
- `session/load` replays history Clubhouse already has, so replayed updates
  only refresh session state. `session/resume` is preferred when advertised.
  A session the agent no longer has (`-32002`) continues fresh with a notice.

## Conformance (#3804) traits

`mergesPrompts: false`, `steersRunningTurn: false`, `interruptReport:
'provider_reports'`, `permissions: true`, `questions`: per claim,
`nativeResolution: true` (`$/cancel_request`), `disconnectClosure: 'none'`.
`acp.conformance.test.ts` runs the shared suite against the scripted agent.

## What the tests prove

- The protocol, lifecycle and conformance tests run against an in-memory
  scripted agent built from the schema. None of them is a real ACP agent.
- `stdio-connector.test.ts` drives the stdio connector with a stubbed child
  process, on every platform:
  - while stdin isn't writable, or after the transport has ended, `send`
    throws and nothing is written;
  - a stdin error after a prompt was written (the agent stopped reading)
    ends the session once: the turn stays unknown, there's no `turn_ended`,
    nothing is resent and a later send is refused;
  - an error or exit after that end changes nothing.
- `stdio.test.ts` runs a real child process (`testing/stdio-agent.mjs`). Its
  stop-reading case (EPIPE after a write) runs on POSIX only: on Windows the
  child closing its stdin didn't make the parent's write fail, so real
  stop-reading behaviour there is unproven.
- Prompts have no timeout: an agent that never answers keeps its turn
  running until the session ends.

## Before registration

A provider driver built on this layer isn't registered until these are done:

1. Done: a deterministic test of the stdio connector's direct guard and
   stdin error handling (`stdio-connector.test.ts`).
2. Open: a real-process check on Windows of an agent that stops reading
   stdin while it keeps running. `stdio-liveness.test.ts` is the check: an
   established session whose agent stops reading mid-turn and stays alive,
   with no pipe broken, on every platform. The contract it proves is bounded
   by Stop, with no prompt timeout:
   - the composer's Stop (Esc) is `interrupt()`: it writes `session/cancel`
     and settles nothing, so the turn stays open;
   - the agent's Stop (row menu or toolbar, Annex agent stop:
     `killAgent` → `ChatAgentRuntime.stop` → `session.close()`) is the only
     escape. It ends the owned process within the stop path's limits, the
     turn's outcome stays unknown, nothing is resent, and later sends are
     refused.
   A steer written to such an agent is reported `'steer'` once written,
   though it's never read. POSIX runs locally; native Windows evidence needs
   a hosted windows-latest run, and the gate stays open until it passes.
3. The effort-only caller contract is implemented: when there is no model
   choice, the composer and Annex can use `setEffort` instead of inventing a
   model id for `setModel`. Deterministic proof is listed in
   `../antigravity/GATE-effort.md`; that no-model case remains fixture evidence,
   not a claim about every real account.

### Antigravity 1.5.25: token-free model and effort check (2026-12-05)

A real signed-in `agy acp` process received `initialize` and `session/new`,
with an empty MCP list. No `session/prompt` was sent.

- The session advertised one model through `configOptions`, and four through
  the older public `models.availableModels` field. Re-selecting the advertised
  config model with `session/set_config_option` returned that current value.
- Selecting a different, actually offered legacy model with public
  `session/set_model` was acknowledged. Public `session/load` readback confirmed
  the requested `models.currentModelId`; no model id was guessed. Restoring the
  original model was acknowledged.
- `thought_level` offered `low`, `medium`, `high`, and `xhigh` for this model.
  A different offered effort was acknowledged and confirmed in the returned
  config options, then restored. The final original-effort restore was also
  acknowledged. This account did offer a model option, so it does not reproduce
  the model-option-absent case above.
- `agy --help` on the same 1.5.25 binary lists `--effort` and
  `low|medium|high|xhigh|max`. Helper terminal and headless starts pass a
  requested effort through that flag, keeping the model id unchanged and
  checking any known advertised model-specific set. ACP chat continues to use
  the session's offered config choices; a model need not offer every global value.

### Antigravity legacy model compatibility

Antigravity explicitly opts into the older public `models` state and
`session/set_model` extension. Its valid legacy catalogue and `currentModelId`
are authoritative when present. The modern config-model alias is a different
ID space on agy 1.5.25, so it is not merged into that catalogue or substituted
for the effective legacy model. A saved config alias that is not an advertised
legacy ID refuses; saved settings are not migrated or rewritten. Without legacy state the existing config-option
picker is unchanged. Thinking effort still comes from `thought_level`, including
the effort-only contract above; a same-model effort change does not reload.
The pinned stable ACP 2.12 schema and method constants remain unchanged; the
compatibility types live in `legacy-models.ts`.

A changed legacy model requires an idle session and an actually advertised ID.
It sends public `session/set_model`, then confirms by **reload readback** through
public `session/load`: only `models.currentModelId` equal to the requested ID
confirms the selection. Readback is bounded by the smaller of the configured
request and load timeouts. It requires advertised `loadSession` support. A model
change during a turn is refused rather than queued, and a racing prompt waits
on no implicit queue: it is refused while confirmation is in flight.

Conversation updates from the reload are discarded before the mapper and cannot
reach Clubhouse's transcript; the reload performs no prompt or tool operation.
Client operations requested during confirmation are refused as protocol errors,
never approved. A wrong readback reports the actual native model and fails the
selection. Missing state reports an unknown model and refuses prompts until an
explicit selection confirms it. An unfinished or timed-out setter or load keeps
the session locked and late updates suppressed until the person stops and
reopens chat. A withdrawn setter may still apply later. Further selections and
prompts are refused while its outcome is unknown; a late response cannot unlock
the session. No retry or process
restart happens automatically. If readback cannot confirm the requested access
mode, the owned session stops rather than continuing under an unverified mode.

Additional token-free observations on agy 1.5.25 (2026-12-05): three metadata-only
checks covered immediate notifications, a five-second notification bound, and
catalogue/current-ID reconciliation. The setter returned an empty success;
there were no `current_model_update` notifications, and the config updates did
not acknowledge the selected legacy ID. Public load readback confirmed both
the selected ID and restoration of the original ID. The config current ID was
outside the legacy catalogue before and after selection. Every check sent zero
prompts and observed zero conversation/tool updates; no model IDs or account
data were retained in the evidence. Fixtures cover nonempty replay, idle and
startup/resume/load selection, failure/late replies, and unchanged modern pickers.

## Not covered

Permission levels without a provider's `levels` policy, `session/list`, compaction
(no ACP request), `additionalDirectories` (no start option carries them),
client `fs/*` and `terminal/*` (not advertised), URL elicitation, subagent
sessions, `authenticate` (logins happen in the CLI), and the stable update
kinds with no chat mapping yet (plan edits, notices, compaction, session
messages). Mode changes are reported only when a `levels` policy maps the
mode back to one level.
