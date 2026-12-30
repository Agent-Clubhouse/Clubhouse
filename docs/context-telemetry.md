# Context, turn and compaction telemetry

Clubhouse records context-window readings for active chat sessions when logging is enabled. It covers the Dispatcher chat, Controller, orchestrators, durable agents, helpers, and quick chats. It records a reading every five minutes and when the session starts, finishes a turn, returns to idle without a turn, clears, completes compaction, or ends. A runtime fallback retires the session without a sleeping record.

## Local JSONL

The current file is `~/.clubhouse/logs/context-telemetry.jsonl`. Rotation keeps up to four archives, with `context-telemetry-1.jsonl` the newest and `context-telemetry-4.jsonl` the oldest. Each file is capped at 2 MiB, for a total cap of 10 MiB. Startup and rotation prune archives older than 14 days. Clubhouse uses mode `0700` for the log directory and `0600` for files on POSIX systems. It refuses symbolic and hard links to the record files.

The file records independently of telemetry-export consent and the separate telemetry recording level. Turning off logging stops new records. To view the last 20 records as formatted JSON or copy the intact local records to a file you choose, run:

```sh
tail -n 20 ~/.clubhouse/logs/context-telemetry.jsonl | jq -R 'fromjson?'
jq -Rc 'fromjson?' ~/.clubhouse/logs/context-telemetry.jsonl > context-telemetry-export.jsonl
```

For longer captures, read the archives from oldest to newest before the current file. `fromjson?` skips a partial line if the app was interrupted during a write.

## Fields and OpenTelemetry mapping

Every JSONL record contains all the fields below. A `null` means the value is unknown, unavailable, or inapplicable to the event. Zero is a distinct reported count. Null attributes are omitted from the exported event.

| JSONL field | Meaning | OTel field |
| --- | --- | --- |
| `schemaVersion` | Local record format, currently `1`. | Uses the telemetry stream's schema version. |
| `timestamp` | Event time in UTC, as an ISO-8601 string. | Uses the OTel log's emission time. |
| `eventKind` | `snapshot`, `turn`, `compaction`, `clear`, or `fresh_start`. A resumed session begins with a `snapshot`. | `clubhouse.context.event_kind` |
| `role` | `dispatcher`, `controller`, `orchestrator`, `durable`, `helper`, `quick`, or `unknown`. | `clubhouse.context.agent_role` |
| `agentIdHash` | Salted, 16-hex HMAC-SHA256 of the opaque Clubhouse agent ID. | `clubhouse.agent.id_hash` |
| `projectIdHash` | The same hash of the registered project ID, or `null`. | `clubhouse.context.project.id_hash` |
| `sessionIdHash` | The same hash of the Clubhouse chat session ID, or `null`. | `clubhouse.context.session.id_hash` |
| `provider` | A built-in provider ID such as `codex-cli`, or `null`. | `clubhouse.orchestrator` |
| `model` | A validated model token up to 128 characters, or `null`. Export uses the existing closed model catalog and family. | `clubhouse.model.exact`, `clubhouse.model.family` |
| `sessionAgeMs` | Non-negative elapsed milliseconds since the observed start or most recent clear, or `null`. For a resumed conversation, age starts when Clubhouse observes the resumed session. | `clubhouse.context.session_age_ms` |
| `state` | `running`, `idle`, or `sleeping`. Permission and input waits count as `running`. | `clubhouse.context.agent_state` |
| `contextWindowTokens` | Latest positive reported context capacity, or `null`. Depending on the provider, capacity can be for input alone or the full window. | `clubhouse.context.window_tokens` |
| `usedTokens` | Latest reported main-session context usage, or `null`. Compaction and clear discard the old reading. | `clubhouse.context.used_tokens` |
| `fillRatio` | Reported context usage divided by capacity, clamped to 0–1 and rounded to four decimal places, or `null`. OTel uses 0–10,000 basis points. | `clubhouse.context.fill_ratio_bp` |
| `inputTokens` | Measured input tokens for the completed turn, or `null`. | `clubhouse.context.input_tokens` |
| `cachedInputTokens` | Measured cached input tokens for the completed turn, or `null`. | `clubhouse.context.cached_input_tokens` |
| `outputTokens` | Measured output tokens for the completed turn, or `null`. | `clubhouse.context.output_tokens` |
| `cacheWriteTokens` | Measured cache write tokens for the completed turn, or `null`. | `clubhouse.context.cache_write_tokens` |
| `compactAtTokens` | Positive reported compaction threshold, or `null`. | `clubhouse.context.compact_at_tokens` |
| `compactionTrigger` | `manual` for an explicitly observed `/compact` command or Compact action, `auto` only for a provider-confirmed automatic compaction, or `null`. Current provider notices do not identify automatic triggers. | `clubhouse.context.compaction_trigger` |
| `compactionBeforeTokens` | Last known context usage before observed compaction, or `null`. | `clubhouse.context.compaction_before_tokens` |
| `compactionAfterTokens` | Provider-confirmed post-compaction usage, or `null`. The current normalized completion notices carry no such reading. | `clubhouse.context.compaction_after_tokens` |

Clubhouse takes the readings from live chat lifecycle and usage events. The files and export contain no prompts, messages, tool inputs or outputs, file contents, file paths, repository URLs, agent or project names, native session identifiers, or credentials. Detecting a manual slash command checks only for the literal `/compact` and retains the resulting classification. Resetting the telemetry identity or deleting local telemetry data rotates the salt used for subsequent readings.

The standard-level event `clubhouse.agent.context_snapshot` is captured in the local telemetry stream according to the local signal recording level, independently of export configuration. Export applies consent, destination enablement and confirmation, levels, filter presets, and attribute redaction. No context event is sent outbound without an enabled and configured exporter with consent. Configure export under **Settings → Logging → Telemetry export**. The standalone context file remains on the device unless you copy it yourself. [Telemetry export spec](telemetry-otel-spec.md)
