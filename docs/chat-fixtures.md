# Chat protocol fixtures

Native chat drives two CLI protocols over stdio, and one over TCP:

| Fixture folder | `protocol` | CLI and mode |
|---|---|---|
| `test/chat-fixtures/claude/` | `claude-stream-json` | `claude -p --input-format stream-json --output-format stream-json` plus the control protocol (what the Agent SDK spawns) |
| `test/chat-fixtures/codex/` | `codex-app-server` | `codex app-server` v2 JSON-RPC (no `jsonrpc` field) |
| `test/chat-fixtures/copilot-sdk/` | `copilot-sdk` | `copilot --headless --port 0`, then JSON-RPC in `Content-Length` frames over TCP (what `@microsoft/copilot-sdk` 2.0.0 speaks, protocol 4) |

The legacy Copilot ACP driver and its `acp` fixtures were removed with #2868; `chatFixturePath('copilot', …)` now reads `copilot-sdk/`.

CI never sends a real prompt (docs/structured-chat-research.md §8, decision 4). Drivers are tested by replaying fixtures through a fake CLI instead. This page covers the format, the tools, and how to record a new fixture.

## Tools

- `scripts/chat-fixtures/fake-cli.mjs` replays a fixture. It behaves like the real CLI process: drivers spawn it, write requests to its stdin and read its stdout, or connect to its port for `copilot-sdk`.
- `scripts/chat-fixtures/record.mjs` captures a session with a real CLI into a fixture.
- `scripts/chat-fixtures/fixture-format.mjs` holds the format, matching and redaction code both share.
- `src/main/orchestrators/adapters/testing/fake-cli.ts` is the vitest helper: `createFakeCli`, `writeFakeCliShims`, `EventLog` and `NdjsonPeer`.
- `src/main/services/agent-runtime/chat-fake-cli-flows.test.ts` drives each chat driver, inside the chat runtime, through the committed fixtures the E2E flows use. `src/main/chat/claude/fixture-replay.test.ts` does the same for `ClaudeStreamTransport` and its normalizer. `src/main/chat/copilot/fixture-replay.test.ts` runs `CopilotSdkChatDriver` and the real SDK through theirs. Start there for examples.
- `src/main/chat/fake-model-smoke.test.ts` runs the Dispatcher flow with a real CLI and driver against `src/main/chat/testing/fake-model-server.ts`, a model server on 127.0.0.1. It needs no login and sends no paid request. Set `CLUBHOUSE_FAKE_MODEL_SMOKE=1` and `CLUBHOUSE_FAKE_MODEL_BIN_DIR`.
- `scripts/chat-fixtures/fake-agy.mjs` is a fake Antigravity CLI (`agy`). It is scripted rather than a replay, and is built only from public docs. `src/main/orchestrators/adapters/testing/fake-agy.ts` is its vitest helper. See [Antigravity](#antigravity-fake-agy).
- `e2e/chat-fake-cli.ts` installs fake `claude`/`codex`/`copilot` executables on the app's PATH for Playwright.
- `src/main/orchestrators/adapters/testing/chat-script.ts` builds fixtures from scripted turns at run time (tool images, Markdown with paths, AskUserQuestion, approvals, held turns and steers; Copilot's in SDK shapes, checked through the real SDK driver in `chat-script.test.ts`). The rich chat E2E specs use it; see docs/testing/chat-e2e-plan.md.

## Format

A fixture is JSONL. The first line is a header:

```json
{"kind":"header","format":"clubhouse-chat-fixture","version":1,"protocol":"codex-app-server","cli":{"name":"codex","version":"0.159.3","versionOutput":"codex-cli 0.159.3"},"source":"recorded","recordedAt":"2026-10-16T20:00:00.000Z","args":["app-server"],"description":"One turn with a file change approval."}
```

Every other line is an entry, in wire order:

```json
{"from":"client","t":5,"msg":{"id":1,"method":"initialize","params":{}}}
{"from":"cli","t":125,"msg":{"id":1,"result":{"userAgent":"…"}}}
{"from":"cli","t":130,"raw":"WARN something that is not JSON"}
{"from":"cli","t":131,"stderr":"text written to stderr"}
{"from":"cli","t":900,"exit":{"code":1}}
{"from":"client","t":40,"msg":{"id":0,"result":{"decision":"accept"}},"match":{"result":{"decision":"accept"}}}
{"kind":"note","text":"Free-form comment, ignored by replay."}
```

- `from: "client"` is what the driver writes to the CLI's stdin. `from: "cli"` is what the CLI writes.
- `t` is milliseconds since the session started. It is optional in hand-made fixtures.
- A CLI entry carries exactly one of `msg` (a JSON line on stdout), `raw` (a non-JSON stdout line), `stderr`, or `exit`.
- `cli.versionOutput` is what `--version` prints, so version probes see the recorded CLI.
- `synthesized` (optional) lists the shapes in a hand-made fixture that no capture backs. A recording that covers them should replace the fixture.

## Replay rules

The fake CLI walks the entries in order:

- **CLI entries** are written immediately. With `--fake-speed 1` the recorded gaps are kept (capped by `--fake-max-delay-ms`); the default of 0 replays instantly.
- **Client entries** block until the driver sends a message, which must match:
  - The protocol-level key must be equal: the JSON-RPC method, or "response" for an answer to a CLI request; for Claude, the `type` plus the control `subtype`.
  - If the entry has `match`, that partial object must also be contained in what was sent. Use it to pin the decision in an approval (approve vs deny fixtures), not to pin prompt text.
- **Ids are remapped.** Drivers number their own requests. When a client request matches, its live id (JSON-RPC `id`, or Claude's `request_id`) replaces the recorded one in the response. Requests the CLI starts keep their recorded ids, since the driver echoes those back.
- **A mismatch** writes `fake-cli: fixture mismatch at <file>:<line>: <reason>` to stderr and exits with code 3. `--fake-lenient` skips non-matching client messages instead.
- When the fixture runs out without an `exit` entry, the fake stays up until stdin closes, like a real CLI between turns. Messages sent after that are listed in the report as `unexpected`.
- Unknown arguments (`app-server`, `--headless`, `-p …`) are accepted and listed in the report's `argv`, so a test can check how the CLI was launched.

`--fake-report <file>` (or `CLUBHOUSE_FAKE_CLI_REPORT`) gets a JSON progress report, rewritten after every step: `consumed`/`total`, `complete`, `mismatch`, `unexpected`, `argv`, `exitCode`. Tests should assert `complete` and a null `mismatch` at the end, otherwise a driver that stops early still passes.

Every option also has an environment variable (`CLUBHOUSE_FAKE_CLI_FIXTURE`, `_SPEED`, `_MAX_DELAY_MS`, `_LENIENT=1`), for launchers such as the Agent SDK's `pathToClaudeCodeExecutable` that don't let you add arguments.

### Over TCP (`copilot-sdk`)

The same rules apply, with these differences:

- **Launch.** The fake needs `--headless --port <n>`, and exits with code 2 without them. It binds 127.0.0.1 and prints `CLI server listening on port <n>` at the first entry that needs a connection. So a fixture holding only `stderr` and `exit` entries exits during launch without opening a port, and a header with `"listen": false` stays up and never opens one.
- **`raw` entries** go to stdout. They aren't on the protocol stream.
- **Session ids are remapped too.** Clients pick their own, so the id in a client entry's `params.sessionId` is replaced with the live one everywhere it appears in later CLI messages.
- **Connection token.** When `COPILOT_CONNECTION_TOKEN` is set, a `connect` with a different token gets `AUTHENTICATION_FAILED`, and the fake exits with code 3.
- **Hanging up.** A client that disconnects doesn't stop the fake, as it doesn't stop the real CLI. The driver has to kill it. The report's `stdinClosed` means the client disconnected.
- **Standing queries:** `models.list` and `session.commands.list`. The driver calls them in the background, so the recording test drops them from fixtures, except `slash-command`, where a command waits for the list. `session.detach`, which every session closes with, is answered too when a fixture doesn't record it, as scripts from `chat-script.ts` don't.

The driver only takes a binary path, so its tests use `writeFakeCliShims` with `createFakeCli`'s `reportPath`, as `src/main/chat/copilot/fixture-replay.test.ts` does.

### Copilot app E2E

Every rich-chat Copilot case runs on the SDK driver, the only one, with nothing saved to choose it. `e2e/chat-rich/harness.ts` takes a committed `copilot-sdk` fixture by name or a script from `chat-script.ts`, and `copilot-sdk-fixture.ts` writes a copy into the test's temporary directory with only its logged-out auth response changed to a synthetic authenticated one. A recording's closing `session.detach` and what follows it are dropped, so the fixture is complete once the test's turns are. The derived header is marked hand-made, with its source and a `synthesized` entry. The committed recordings stay unchanged. No real login, provider, model request or fixture recording is performed. This checks app selection and replayed transport and UI behavior, not installed-runtime or real-auth compatibility. The harness checks the fake's protocol and launch arguments and the transcript's driver.

The recordings' `session.create` entries have no explicit payload `match`, so the strict matcher checks the method, not the recorded BYOK `provider` object. Successful replay can't establish provider-payload or authentication parity.

Every provider binary remains pinned to a Node replay shim or a nonexistent path, and model probes remain disabled. Copilot state uses a test-owned `COPILOT_HOME`, and `HOME`, `USERPROFILE` and the XDG config and state homes point there too. Explicit provider/model overrides are applied in the app's launch environment (provider profiles, which used to layer them over the login shell's environment, were removed in #2749), so a runner whose login shell exports the same names would override them: an empty provider base URL disables provider mapping, provider keys/commands are empty, and the model is `fake-model`. The app's remaining environment is inherited; this is neither a general environment allowlist nor an OS network sandbox. The fake replays messages and has no model client.

Cases the ACP driver had that the SDK doesn't: tool-result images (`binaryResultsForLlm`), and a client queue that can be edited (the SDK queues in the CLI, like Claude). Those Copilot E2E cases were removed with the driver.

Fake-only selection (needs a prepared app and an authorized E2E run; not a build command): `npx playwright test e2e/chat-rich --grep copilot`.

## Using it in tests

```ts
const fake = await createFakeCli(chatFixturePath('codex', 'permission-deny'), { cliArgs: ['app-server'] });
const client = new CodexAppServerClient({ binary: fake.binary, args: fake.args, onServerRequest, onNotification });
await client.start();
// …drive the turn…
const report = await fake.waitForReport();
expect(report.mismatch).toBeNull();
expect(report.complete).toBe(true);
await fake.dispose();
```

A chat driver test can assert on what the driver emits rather than on raw protocol traffic. `EventLog.fromAsyncIterable` collects a `ChatDriverSession`'s `events` in the background:

```ts
const drafts = EventLog.fromAsyncIterable(session.events);
await session.send(/* … */);
await drafts.waitFor({ type: 'turn_ended' });
expect(drafts.types()).toContain('protocol_unknown'); // schema-drift fixtures
```

`waitFor` resumes after its previous match, and fails at once if the stream ends without a match.

`writeFakeCliShims(dir, { codex: { fixture } })` writes an executable named `codex` (`codex.cmd` on Windows) for code that finds the CLI on PATH. On Windows that also exercises the cmd.exe route real npm installs take.

## Committed fixtures

Each CLI has seven hand-made fixtures, plus two Claude-only ones, shaped on the probe captures and generated schemas from the research (Claude Code 2.1.300, Codex 0.159.3, Copilot 1.0.92):

| Name | Covers |
|---|---|
| `multi-turn` | Handshake, then two turns with streamed text and usage |
| `interrupt` | A running tool call stopped by the client (`interrupt`, `turn/interrupt`); Copilot's stops a model call with `session.abort` |
| `permission-approve-edit` | An edit approval that the client allows, with the resulting diff |
| `permission-deny` | A shell command approval that the client denies |
| `turn-error` | A failed request or turn, then recovery |
| `schema-drift` | Unknown event types and fields, an unknown CLI→client request the driver must refuse, and a stray non-JSON stdout line |
| `session-info` | Session metadata: Claude's `system/init` (after the first prompt, then again with a new model), Codex `thread/name/updated` on two turns, a model and effort change for Copilot |
| `ask-user-question` (Claude) | `AskUserQuestion` with two questions, the second `multiSelect`, answered through `can_use_tool` with `answers` in `updatedInput` |
| `subagent-task` (Claude) | A `Task` subagent: `task_started`/`task_progress`/`task_notification`, and its messages, partials and tool calls tagged with `parent_tool_use_id` |

Claude and Codex also have a recorded `model-list` fixture (2026-10-31: Claude Code 2.1.312, Codex 0.163.0). It is handshake only, with no prompt: Claude's `initialize`, and Codex's `initialize` and `model/list`. Copilot's, in `copilot-sdk/`, is `connect` then the SDK's `models.list`, hand-made because `models.list` needs a login (see below). `list_models` and `start_helper`'s model check read these lists (#2569), and `src/main/orchestrators/model-probes.test.ts` replays them. Claude's commands, agents and account are trimmed.

`copilot-sdk/` has the shared scenarios. All were recorded with the driver against a local fake model, except the hand-made ones:

| Name | Covers |
|---|---|
| `handshake` | Recorded: the probe's `connect`, `status.get` and `auth.getStatus`, logged out, with no session |
| `resume`, `resume-not-found` | Recorded: `session.resume` of a stored session, and of one the CLI doesn't have |
| `steer`, `queue`, `question`, `plan-approval`, `subagent` | Recorded: the phase 2 features, with the delivery mode, answer and session mode pinned by `match` |
| `slash-command` | Recorded: the command list, then `/session` and a refused `/compact`, with the command's name pinned by `match` |
| `elicitation-accept`, `elicitation-decline` | Recorded: a stdio server's form, with the result sent back pinned by `match` |
| `schema-drift` | Hand-made from `multi-turn`: unknown event types and fields, an unknown CLI request, a stray stdout line |
| `model-list` | Hand-made, outside the recorder: `connect` and a `models.list` result in the SDK's `ModelInfo` shape, with the ids and multipliers of the last ACP recording (1.0.103). Replace it with a real-login recording in phase 4 (docs/copilot-sdk-driver.md) |
| `protocol-mismatch`, `exit-at-launch`, `hang-at-launch`, `no-answer` | Hand-made: the triggers for opening the CLI view instead |
| `died-mid-turn` | Hand-made from `multi-turn`: the CLI exits while a turn streams |

Hand-made fixtures are approximations: field sets were taken from real captures, but they weren't recorded end to end. Replace them with recordings as each driver lands, and keep the hand-made `schema-drift` ones, since no real session produces those on purpose.

### Synthesized, not recorded

Some shapes in the hand-made fixtures have no capture behind them at all; they come from SDK types and docs. Each fixture lists them in its header's `synthesized` field. Record a real session for these first, and replace the fixture when you do:

| Fixture | Synthesized |
|---|---|
| `claude/ask-user-question` | The `updatedInput.answers` format (keyed by question text, multiSelect labels joined with `", "`), the tool_result text and the `tool_use_result` shape |
| `claude/subagent-task` | The `task_started` / `task_progress` / `task_notification` field sets and the Task `tool_use_result` shape |

If the recording disagrees, change the driver to match the recording. The fixture and the replay test that encode the old guess change with it.

## Antigravity (fake `agy`)

There is no Antigravity binary or account in CI (#3788). `scripts/chat-fixtures/fake-agy.mjs` stands in for `agy`. It is a scripted fake, not a fixture replayer, and it doesn't use the JSONL format above or `fake-cli.mjs`.

**Nothing in it is a recording.** Every shape comes from Google's public docs (the CLI reference, headless, ACP and hooks pages, read 2026-11-23) or from the vendored ACP v1 schema (`src/main/chat/acp/schema`). Reports carry `"source": "document-derived"` and a `synthesized` list of what the docs don't give, which the fake made up. A test that passes against it shows Clubhouse agrees with the docs as we read them. It doesn't validate anything against the real CLI: that needs the real-login gates in the design (V2, V3, V5, V6, V13).

### Personalities

The fake picks one from its `agy` arguments, as the real CLI would:

| Arguments | Behaviour | From |
|---|---|---|
| `--version` | Prints `version` (default `1.5.12`) or `versionOutput` | Output format synthesized |
| `models` | Padded slug column, then the display name (`gemini-4-neon-high   Gemini 4 Neon (High)`) | Headless page example |
| `agents` | One name per line | Synthesized |
| `-p`, `--print`, `--prompt`; `--input-format stream-json` | Headless `text`, `json` and `stream-json` (`init`, `step_update` ACTIVE/DONE, `result`). Scenarios: `success`, `tool`, `soft-deny` (exit 0, stderr notice), `error`, `auth-required`. An unknown `--model` exits 1 with the documented envelope. Stream input follows the documented error table (exit 1 or 2) | Headless page; exit code for auth and notice text synthesized |
| `acp` | ACP v1 agent on stdio, below | ACP guide and schema |
| `acp --help`, `acp --login` | Usage text, exit 0. `--login` exits 2: it's interactive and not simulated | |
| anything else | TUI stub for PTY tests. Prints `fake-agy tui argv=[…]` on stderr (`tui.banner`), runs hooks, echoes each line, exits on `/exit` or `/quit` | CLI reference |

Headless support exists for tests only. Nothing in the fake enables or implies headless eligibility (#3786).

### ACP

- `initialize` answers protocol 1 (`acp.protocolVersion` to test a mismatch), `agentInfo.name` `Antigravity ACP Server`, and the documented auth methods. `terminal-login` is offered only to a client that sets `clientCapabilities.auth.terminal`. `mcpCapabilities.http` is true only with `--process-per-session`. That is how agy behaved before 1.5.26; newer versions also advertise it without the flag, which the fake doesn't copy.
- `acp.auth: "required"`: `initialize` still answers, and every session request fails with `-32000` `Authentication required`. `authenticate` is refused and counted in the report (`acp.authenticate: "succeed"` flips auth on), so a test can prove Clubhouse never calls it.
- `session/new` returns `modes` (`default`, `accept-edits`, `plan`, and `auto` unless `acp.autoMode` is false) and two select options: `category: "model"` (the `models` slugs) and `category: "thought_level"` (`Low`, `Medium`, `High`, `Extra`, `Max`). Their ids are synthesized. Rename them with `acp.configOptionIds` to prove a driver selects by category. `session/set_config_option` and `session/set_mode` validate their values.
- `session/load` replays the conversation as `session/update` before answering. `session/resume` doesn't. `session/list` and `session/close` work, and a prompt on a closed session gets `-32002`. `acp.sessions` seeds stored conversations (default: `agy-session-stored`).
- A prompt whose text is `agy:<name>` runs a script: `text`, `tool` (an edit with a diff), `permission` (Allow and Deny), `question` (an elicitation form if the client advertised one, else the question in chat), `hold` (waits for a cancel or a steer), `usage`, `title`, `refusal`, `max-tokens`, `error`, `auth`, `exit:<n>`. Any other text echoes back in two chunks. `acp.scripts` adds scripts from steps (`chunk`, `update`, `permission` with `outcomes`, `question`, `hold`, `end`, `error`, `exit`).
- `--dangerously-skip-permissions` approves without asking.
- `session/cancel` (and `session/close` mid-turn) ends open tool calls as `failed`, abandons a pending permission request and answers `cancelled`. A later answer to the abandoned request is kept in the report's `late`.
- **Steer.** The docs say a prompt sent mid-turn steers the running turn. They don't say how the steering request itself is answered, so `acp.steer` offers each answer we can't yet rule out. All three are assumptions:
  - `both-end` (default): the request is held, then answered with the turn's stop reason, after the first.
  - `join-first-ends`: the request is answered with `end_turn` at once, and only the first one carries the turn's end.
  - `second-rejected`: the request gets a JSON-RPC error, and the turn continues.

### Hooks

The TUI stub reads `.agents/hooks.json` from its working directory, and nowhere else: never `HOME` or `~/.gemini`. It uses the documented shape, a map from hook name to events with optional `enabled`. `PreToolUse`/`PostToolUse` take `[{ "matcher", "hooks": [handler] }]`. `SessionStart`, `PreInvocation`, `PostInvocation` and `Stop` take `[handler]`. A handler is `{ "type": "command", "command", "timeout" }` (seconds, default 30). Each input line runs PreInvocation, then a simulated tool (`tui.tool`) through PreToolUse and PostToolUse, then PostInvocation and Stop. The camelCase payloads carry the documented fields. A PreToolUse `deny` blocks the tool. A Stop `continue` re-enters the loop, at most `tui.stopContinueLimit` times.

The docs don't define these, so the fake makes each one an option:

- `hooks.onFailure`: what a non-zero exit, timeout or non-JSON stdout means. Default `allow` (ignored).
- `hooks.env`: whether handlers inherit the launch environment. Default `inherit`. `minimal` passes only `PATH`.
- `hooks.maxTimeoutMs`: a cap on handler timeouts for tests.

`transcriptPath` and `artifactDirectoryPath` are doc-shaped strings. Nothing reads or creates them.

### Report

Pass `--fake-agy-report <file>` (or `CLUBHOUSE_FAKE_AGY_REPORT`). Session personalities (`acp`, `headless`, `tui`) rewrite it after every step, and also write `<file>.<personality>.json`, plus `<file>.agent-<sha256>.json` when `CLUBHOUSE_AGENT_ID` is set. Probes (`--version`, `models`, `agents`, `acp --help`) leave the report alone. It holds argv, cwd, `CLUBHOUSE_AGENT_ID`, `CLUBHOUSE_MCP_PORT` and `AGY_CLI_DISABLE_AUTO_UPDATE`, whether `CLUBHOUSE_HOOK_NONCE` was set (not its value), and the names of credential variables that were set (`GEMINI_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, …), never their values. ACP traffic is recorded with MCP servers reduced to names and env or header key names.

### Using it

```ts
const agy = await createFakeAgy({ acp: { steer: 'second-rejected' } });
const shim = await agy.shim(); // `agy`, or `agy.cmd` on Windows
process.env.CLUBHOUSE_TEST_CLI_BINARIES = fakeAgyTestBinaries(shim, process.env.CLUBHOUSE_TEST_CLI_BINARIES);
// …start the provider or driver…
const report = await agy.readReport('acp');
await agy.dispose();
```

`scripts/chat-fixtures/fake-agy.test.ts` covers every personality and checks each ACP message the fake writes against the vendored schema's methods, required fields, update kinds and stop reasons. `src/main/orchestrators/adapters/testing/fake-agy.test.ts` runs the neutral ACP driver against the fake through the shim.

## Recording a fixture

Recording spends real tokens on your own login. Keep sessions tiny: the cheapest model, one-word answers, one or two turns. Never record in CI.

The recorder runs in one of two modes.

**Script mode** (`--script steps.jsonl`): the recorder is the driver. Steps are:

```json
{"send": <message>}
{"await": <partial message>, "save": "name", "timeoutMs": 120000}
{"sleep": 500}
{"close": true}
```

`"{{name.path}}"` in a sent message is filled from a saved message. A string that is only a placeholder keeps the value's type, so `"{{ask.id}}"` stays a number. `last` always refers to the most recent `await`.

**Proxy mode** (no `--script`): the recorder sits between any driver and the CLI, passing traffic through and recording it. Point a client's binary at it, or wrap it for the Agent SDK:

```sh
#!/bin/sh
# record-claude.sh (use as pathToClaudeCodeExecutable)
exec node /path/to/Clubhouse/scripts/chat-fixtures/record.mjs \
  --protocol claude-stream-json --cli-version "$(claude --version)" \
  --out /tmp/claude-session.jsonl -- claude "$@"
```

### Codex

```jsonl
{"send":{"id":1,"method":"initialize","params":{"clientInfo":{"name":"clubhouse","title":"Clubhouse","version":"1.0.0"},"capabilities":{}}}}
{"await":{"id":1}}
{"send":{"method":"initialized"}}
{"send":{"id":2,"method":"thread/start","params":{"cwd":"/path/to/scratch/repo","model":"<cheapest model from model/list>","approvalPolicy":"on-request","sandbox":"workspace-write"}}}
{"await":{"id":2},"save":"thread"}
{"send":{"id":3,"method":"turn/start","params":{"threadId":"{{thread.result.thread.id}}","input":[{"type":"text","text":"Reply with the word ok.","text_elements":[]}]}}}
{"await":{"method":"turn/completed"}}
```

```sh
node scripts/chat-fixtures/record.mjs --protocol codex-app-server --cli-name codex \
  --cli-version "$(codex --version)" --description "One turn, plain reply" \
  --out test/chat-fixtures/codex/one-turn.jsonl --script steps.jsonl -- codex app-server
```

For an approval, add `{"await":{"method":"item/commandExecution/requestApproval"},"save":"ask"}` and `{"send":{"id":"{{ask.id}}","result":{"decision":"decline"}}}`.

### Copilot SDK

Don't use a real model for these. `src/main/chat/copilot/record-fixtures.test.ts` puts the recorder in proxy mode between the real driver and the runtime npm installs, with a local fake model set through `COPILOT_PROVIDER_*`, a throwaway home and invalid tokens. It writes everything in `test/chat-fixtures/copilot-sdk/`, including the hand-made fixtures. CI skips it. Re-run it when the driver's traffic changes or the SDK is bumped. On macOS, `sandbox-exec` guarantees nothing leaves the machine:

```sh
PROFILE='(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
CLUBHOUSE_RECORD_COPILOT_SDK=1 sandbox-exec -p "$PROFILE" \
  npx vitest run --config vitest.live-qa.config.ts src/main/chat/copilot/record-fixtures.test.ts
```

It removes the CLI's system prompt and built-in skills, which a driver doesn't read, and adds `match` to answers, session modes and delivery modes.

To use the recorder by hand, pass the launch after `--`. It reads the CLI's port, stops the CLI when a proxied client disconnects, leaves the port line and its own kill out of the fixture, and always redacts the connection token. In script mode it generates the token, available as `{{connectionToken}}`:

```jsonl
{"send":{"jsonrpc":"2.0","id":1,"method":"connect","params":{"token":"{{connectionToken}}"}}}
{"await":{"id":1}}
{"send":{"jsonrpc":"2.0","id":2,"method":"status.get","params":{}}}
{"await":{"id":2}}
```

```sh
node scripts/chat-fixtures/record.mjs --protocol copilot-sdk --cli-name copilot \
  --cli-version 1.0.113 --out /tmp/handshake.jsonl --script steps.jsonl -- copilot --headless --port 0
```

The test also passes `--redact` for your real home and the repo path, because skill paths from the runtime contain them and the CLI's throwaway `HOME` hides your real home from the recorder.

### Claude Code

Pass `--permission-mode default` so every ask reaches `can_use_tool`, and `--model haiku`. The handshake is an `initialize` control request.

```jsonl
{"send":{"type":"control_request","request_id":"req_1","request":{"subtype":"initialize"}}}
{"await":{"type":"control_response"}}
{"send":{"type":"user","session_id":"","message":{"role":"user","content":[{"type":"text","text":"Reply with the word ok."}]},"parent_tool_use_id":null}}
{"await":{"type":"result"}}
```

```sh
node scripts/chat-fixtures/record.mjs --protocol claude-stream-json --cli-name claude \
  --cli-version "$(claude --version)" --out test/chat-fixtures/claude/one-turn.jsonl \
  --script steps.jsonl -- claude -p --input-format stream-json --output-format stream-json \
  --verbose --permission-prompt-tool stdio --permission-mode default --model haiku
```

Approvals arrive as `{"type":"control_request","request":{"subtype":"can_use_tool",…}}`; answer with a `control_response` carrying `{"behavior":"allow","updatedInput":…}` or `{"behavior":"deny","message":"…"}` under the same `request_id`.

### Free recordings

A handshake-only script (initialize, then close) should send no model request. The credential-free handshake spike (docs/structured-chat-research.md §8) confirms this per CLI; until it has, check your usage page after the first one. Use these to refresh handshake fields after a version bump.

### Before committing

By default the recorder replaces the current directory with `/workspace/project`, your home directory with `/home/user` and the temp directory with `/tmp`, each both as given and as its resolved real path (`/private/var/…` on macOS). It also scrubs key-, token- and email-shaped strings (`SECRET_REDACTIONS` in `fixture-format.mjs`). Add `--redact <from>=<to>` or `--redact-regex <pattern>=<to>` for anything else. Pattern matching can't catch everything, so read the file. Things that come from your machine:

- Claude's `initialize` response includes your account email, organization and plan, plus your slash commands, agents, skills and MCP servers.
- Copilot's `authMethods` can include the CLI install path, and its command list includes your skills.
- Codex's `userAgent` and `codexHome`, and any MCP server names.
- Session titles and file contents from the scratch repo.

Trim long lists (commands, models) to a few entries, and add `match` to client entries where the fixture's point is a decision (approve vs deny). Run `npx vitest run --project main scripts/chat-fixtures` to check the fixture parses and passes the leak guard. The guard fails on home paths other than `/home/user`, Anthropic keys, GitHub and bearer tokens, and email addresses outside `example.com`. Then write a test that replays it.

### Refreshing after a CLI version bump

Re-record the fixtures for that CLI with the new pinned version, diff them against the old ones, and update drivers for any shape changes. New fields and event types usually show up here first; keep a `schema-drift` case for anything a driver must tolerate.
