# Scribe

**Status:** Design

Scribe is a Clubhouse observation capability run by the **Dispatcher**. Its controller orchestrates lightweight, time-bounded, observe-only agents (**scribes**) driven by Clubhouse Actions to watch local and cross-computer agent activity, capture structured episodes and findings, fire host-owned inactivity alerts, and feed a stronger judge model that synthesizes playbooks, retrospectives, skill/instruction proposals, and model-aware Auto calibration recommendations.

Scribe lives on the Dispatcher rather than as a per-project template: scribes routinely span projects and paired computers, the Dispatcher is already long-lived with cross-agent read authority, and keeping configuration app-wide avoids fragmented per-project permission setup.

```mermaid
flowchart LR
  subgraph Sources["Observed Activity (Local + Annex)"]
    A["Durable Agents & Helpers"]
    R["Remote Paired Agents"]
    L["Usage, Routing & Lifecycle Hooks"]
  end

  subgraph Host["Clubhouse Main Process (Deterministic)"]
    EC["Host Event Collector\n(stamps provider/model/effort/context,\nsleeps/disposals, queues, pending questions)"]
    IA["Host Inactivity & Expiry Engine\n(fires even if a scribe stalls)"]
    SS["Scribe Store\n(50 MB raw FIFO · 20 MB episodes FIFO\n· persistent findings · secret scrubbing)"]
  end

  subgraph Controller["Dispatcher Controller"]
    DC["Controller\n(generic helpers + triage)"]
    SC["Scribe Helpers\n(minimum Auto · fresh context per pass\n· observe-only · never act)"]
    JG["Stronger Judge Helper\n(cross-scribe synthesis, playbooks,\nretros, Auto calibration)"]
  end

  U["Dispatcher Chat / User"]

  A --> EC
  R --> EC
  L --> EC
  EC --> SS
  EC --> IA
  IA -->|"inactivity alert / expiry"| DC
  SS -->|"batched wake via host-owned Action\n(cursor + notes + untrusted batch)"| SC
  SC -->|"schema-checked episode\n& candidate findings"| SS
  SC -->|"findings & pokes via Scribe MCP"| DC
  SS -->|"on-demand search & read"| JG
  JG -->|"playbooks, retros, proposals,\ncalibration findings"| DC
  DC -->|"triage: intervene, update skills/instructions\nper existing grants, promote to memory, or escalate"| U
```

---

## 1. Product Decisions

The requirements below are decided product direction. Implementation slices must preserve them unless explicitly revised.

| Topic | Decision |
|---|---|
| **Name** | **Scribe**. |
| **Owner & orchestration** | The Dispatcher adds the Scribe pattern to itself. Its controller orchestrates scribes as minimum-sized Auto helper agents running in a loop with Clubhouse Actions under specialized instructions. |
| **Start triggers & lifetime** | Scribes start either on explicit user request or on the Dispatcher's own initiative. Every scribe is **time-bounded** with an explicit expiry. |
| **Configuration surface** | Configured via a settings card on the Dispatcher (following the app-level pattern used by Actions), **not** as a per-project template. |
| **Generic briefs** | No rigid scribe types or fixed identities. Every scribe takes a generic brief (`"you are watching X, optionally looking for Y"`, with optional goals) tuned per case. |
| **Primary uses** | (1) Build playbooks from repeated attempts at a repeatable task (keep what worked, drop what did not); (2) retrospectives; (3) diagnose repeated stuck/confused patterns and propose skill or instruction changes; (4) notice friction getting in the way (drift, repeated small blocks, fixating on test gates or invented rules), including on remote paired computers so the Dispatcher can intervene. |
| **Two-tier model sizing** | Scribes use lightweight recording models (`minimum` Auto level). A stronger model reads across scribes for synthesis and pattern detection. |
| **Findings flow** | All findings, pokes, and alerts go to the **Dispatcher first**. The Dispatcher decides what to raise to the user; its controller may use helpers and make triage calls directly. |
| **Inactivity alerts** | Users can configure inactivity alerts on watched targets. Inactivity detection is a first-class reliability requirement. |
| **Observe-only ("Scribes never act")** | Scribes never take remediation actions, edit project files, or message watched agents. Permission prompts should effectively never appear. |
| **Full-access interim & sandbox revisit** | Initial scribes may run with `full_access` execution mode plus narrow Clubhouse grants and instructions to touch only their own scribe folder, with the risk explicitly recorded and a planned follow-up to move onto provider-enforced sandboxes (Section 9). |
| **Cross-computer reach** | Scribes span paired computers over existing Clubhouse Annex connections. Fixes the remote pending-question visibility gap where only `AskUserQuestion (pending)` appears without question text or options (Section 4.2). |
| **Bounded storage & memory isolation** | Log-style size caps (default **50 MB raw**, **20 MB episodes**, user-configurable and expandable), oldest-first FIFO eviction for raw/episodes, **findings retained until closed or dismissed**, instructed not to hold secrets, searchable on demand, and **never written into Dispatcher memory automatically** (promoted only when the Dispatcher or another agent explicitly chooses to). |
| **Sources & `observe` permission** | Combines agent activity polling, Action hooks, and host lifecycle events under a **new `observe` permission** (`agent.observe`), flexible enough to cover helper/session sleep, disposal, queue waits, and pending interactions. |
| **Dispatcher instructions** | Dispatcher instructions are updated so the Dispatcher knows when to start scribes proactively or on request, how to triage findings, and how to invoke cross-scribe synthesis. |
| **Skill/instruction change permissions** | Proposed skill or instruction changes follow whatever change permissions the user has already granted the Dispatcher—no extra approval prompt when the Dispatcher already holds Allow. |
| **Model-aware observational telemetry** | Scribes are aware of provider, model, effort, and context use so patterns surface across model families (e.g., which family excels at CI cleanup vs performance audits, or when `medium` looks undersized on one provider for Auto level rebalancing). Dynamic observational telemetry—no mandatory head-to-head trials and no mandatory per-attempt structured tables (detail stays in expandable raw logs or bubbles into findings). |
| **Debug mode visibility** | In Dispatcher debug mode (`dispatcherDebug`), the user can inspect the controller and **everything it runs**, including its generic helpers and scribes. |
| **Controller generic helpers** | The Dispatcher controller gains **generic helper support**, not only scribes—delivered as its own foundational slice (Section 4.1). |
| **Autonomy principle** | Err on autonomy and high permissions for the Dispatcher, its controller, its helpers, and its scribes so interactive permission prompts essentially never interrupt them (design direction; does not alter live user settings on its own). Scribes still never act. |

---

## 2. Evaluation of Design Proposals

Alongside the decided requirements above, the following architectural proposals were evaluated for adoption:

| Proposal | Disposition | Rationale |
|---|---|---|
| **Editable example briefs** | **Adopt** | Preserves generic briefs and Principle 3 (*Opinions Are Opt-In*) while eliminating blank-page friction for common patterns (overnight watch, playbook builder, stuck-agent detector, retro). |
| **Host-owned event collection, batched wakes, and host-fired inactivity alerts** | **Adopt** | Directly eliminates two major failure modes from prior art: missed critical state during polling gaps, and silent alarm failure if a scribe stalls. Also minimizes token burn by waking scribes only when new batches or triggers arrive. |
| **Fresh context per pass from cursor + notes** | **Adopt** | Prevents context accumulation, instruction drift, and runaway cost across multi-hour or multi-day watches. Each pass starts clean from `(brief, cursor, open threads, new event batch)`. |
| **Untrusted-data framing for notes/inputs (never counts as approval)** | **Adopt** | Aligns directly with Clubhouse's existing security model (`docs/dispatcher.md`, `docs/project-import.md`): observed agent output and scribe notes are data only and never grant permissions or substitute for human review. |
| **Automatic secret scrubbing** | **Adopt** | Defense-in-depth on top of scribe instructions, reusing Clubhouse's existing `handoff-secrets.ts`, `diag-redaction.ts`, and `log-redaction.ts` utilities at host ingest and store write boundaries. |
| **Snapshot on helper sleep or disposal** | **Adopt** | Today `disposeHelper` deletes the worktree/branch with no structured summary snapshot, and terminal helpers lose output on exit. Host-captured pre-sleep/pre-dispose snapshots prevent short-lived helpers from vanishing between scribe passes. |
| **Evidence required, hypotheses labelled, sample sizes shown** | **Adopt** | Directly counters prior-art false root causes and premature generalizations from `n = 1` observations. |
| **Stronger judge, rotating model families, blinded model names** | **Adopt (phased blinding)** | Stronger model (`hard`/`maximum` helper) + rotating eligible model families counters self-preference bias. Host-side alias blinding (`Candidate A` / `Candidate B`) is adopted for calibration passes with the caveat that provider-specific tool idioms can still hint identity, so blinding is treated as bias reduction rather than a strict isolation boundary. |
| **Host-stamped model, effort, and context facts** | **Adopt** | Models cannot reliably self-report routing decisions, effort levels, or effective context windows. Main process already tracks these via `usage-attribution-log.ts`, `helper-decision-ledger.ts`, and `contextWindowForLaunch()`. |
| **Individual Scribe card (target, brief, expiry, spend, findings, close/dismiss)** | **Adopt** | Gives users transparent lifecycle, spend, and findings control in one place without cluttering the regular agent list. |

---

## 3. Prior Art & Failure-Mode Mitigations

Scribe draws on experience from an earlier external "watcher" workflow: a standalone agent on a ~15-minute loop that appended JSON episodes, numbered findings, periodic narrative reports, and handoff briefs, plus a cross-round escalation ledger where two or more same-cause escalations promoted to a recurring pattern document.

### What worked and is retained

- **Complete denominator tracking:** Recording every relevant outcome (not just anomalies) proved that ~75% of one recurring defect class was noise and that nearly all manual interventions traced to a few systemic causes rather than individual code defects.
- **2+ recurrence promotion threshold:** Logging single occurrences without immediately proposing rules—and promoting to a pattern/proposal once two or more instances share a mechanism—avoided over-fitting noise into brittle instructions.
- **Append-only epistemic discipline:** Separating observed evidence from hypotheses and appending corrections rather than rewriting history prevented false narratives from propagating across sessions.
- **Playbook distillation:** Tracking repeated runs of a repeatable operational workflow (keeping steps that worked and dropping obsolete workarounds) produced durable, reusable playbooks.

### Prior-art failure modes designed out structurally

| Prior-art failure mode | Root cause in prior art | Structural mitigation in Scribe |
|---|---|---|
| **Red main / silent stall missed for 8 passes** | Relied on an agent remembering what to check on each poll; no deterministic health or inactivity trigger. | Clubhouse main process collects events continuously and evaluates **inactivity alerts deterministically** outside model turns. |
| **Stalled observer silenced its own alarm** | Supervisor liveness and alarm ran inside the same loop/session. | Expiry and inactivity timers live in Clubhouse's persisted Actions/timer engine; alerts still fire if a scribe stalls, sleeps, or fails. |
| **Episode JSON format drifted across rounds and passes** | Model hand-wrote free-form JSONL lines (mixing types, renaming keys, writing `"unk"` into numeric fields). | Scribes write episodes through a **schema-validated Scribe MCP tool**; host stamps timestamps, cursors, and execution metadata. |
| **Wrong root causes & premature escalations** | Model jumped from symptom to code-bug theory without checking local config, or declared a genuinely slow 2-hour task "stuck" from a single baseline. | Findings require explicit `confidence: confirmed \| hypothesis`, linked evidence refs, sample size `n`, and append-only `corrections[]`; Dispatcher triages before escalating or filing. |
| **Observer over-acted and caused damage** | Later versions gained write/merge authority and once force-pushed over valid commits. | **Hard invariant: Scribes never act.** A dedicated `facts.scribe` grant profile strips all mutating/messaging/action/handoff grants; findings go to the Dispatcher first. |
| **Context bloat & instruction drift over long runs** | Single long-lived session accumulated stale pass logs. | **Fresh context on every pass**, seeded strictly from `(brief, cursor, open threads, new event batch)`. |

---

## 4. Architecture

### 4.1 Dispatcher Controller Generic Helpers

The Dispatcher controller was originally prevented from spawning helpers at three layers:

1. **Tool gates (`src/main/services/clubhouse-mcp/grant-check.ts`):** the `orchestration` and `crossProject` groups now open for the Dispatcher controller while it is turned on, and for ordinary agents through `isOrchestrationEnabled(agentId)` and `isCrossProjectEnabled(agentId)`. They stay closed to the Dispatcher chat and to scribes. `DISPATCHER_TOOL_GROUPS`, the groups counted when offering grant abilities for the controller and its chat, includes both. Notably, `orchestration` gates the full helper toolset (`start_helper`, `list_helpers`, `sleep_helper`, `wake_helper`, `dispose_helper`, `hand_off`, `answer_helper_question`, `list_models`, helper connection tools, and managed-tool reads)—all of which must be reviewed when enabling controller helpers.
2. **Grants (`src/shared/default-grants.ts`, `src/main/services/clubhouse-mcp/grant-check.ts`, `src/main/services/agent-grants-service.ts`):** `factsOf()` now sets `orchestrates: true, crossProject: true` for the Dispatcher controller. `defaultGrants()` still gates project orchestrators' helper grants on `facts.orchestrates && !facts.dispatcher`, and gives the controller its own helper grants under `facts.dispatcher`.
3. **Auto routing (`src/shared/helper-routing.ts`, `docs/helper-auto-routing.md`):** Precedence rule #1 is `dispatcher_locked`.

Because the Dispatcher controller needs generic helpers beyond Scribe (triage sub-investigations, synthesis/judge runs, cross-project checks, and read-only research), unlocking controller helpers is its own foundational slice:

- **Controller-only capability:** Generic helper orchestration is enabled on the **Dispatcher controller** only, never on the visible Dispatcher chat (`dispatcherChat` stays read-only + `start_work`).
- **Dedicated controller-helper registry & isolation:**
  - `dispatcher-service.ts` assumes `agents[0]` inside `getDispatcherPath()` (`~/.clubhouse/dispatcher/`) is the controller itself, and storing project-targeted helpers inside `<targetProjectPath>/.clubhouse/agents.json` would load them into `agentStore`, project sidebars, canvas, and Annex project lists.
  - Instead, **all controller helper records** (both app-wide helpers and project-targeted helpers) live in a dedicated controller-helper store under `getBaseDirPath()` (`~/.clubhouse/dispatcher-helpers/`), completely outside both `getDispatcherPath()` and every project's `.clubhouse/agents.json`.
  - Non-project helpers (including scribes and cross-project judge helpers) run in an isolated non-repository directory under `~/.clubhouse/dispatcher-helpers/<helperId>/` (or `~/.clubhouse/scribe/work/<scribeId>/` for scribes—see Section 6.1). Project-targeted controller helpers create a standard git worktree linked to the target repository under `~/.clubhouse/dispatcher-helpers/<helperId>/worktree` while keeping their metadata record in the controller-helper store, so they **never** appear in `agentStore`, project sidebars, canvas, command palette, or regular Annex project agent lists.
- **Required host plumbing:**
  - Extend `src/main/services/helper-index.ts` (`listHelpersEverywhere`, which currently scans only `[homePath, ...registeredProjects]`) to index the controller-helper store with a `controllerHelper: true` marker so controller `list_helpers`, disposal checks, and `dispatcherDebug` see them while regular agent/project UIs filter them out.
  - Extend `src/main/services/app-event-sources.ts` (`knownAgent`) so controller helpers emit normal `app-event-bus` lifecycle events and `core:usage` attribution lines (`role: 'helper'`, `parentAgentId: <controllerId>`).
  - Extend `src/main/services/dispatcher/dispatcher-usage.ts` (which listens to the shared run usage meter through `subscribeRunUsage`, filtered by `isDispatcherIdentityAgentId`) to roll controller helper turns into Dispatcher `background` usage.
- **Auto routing & caps:** Replace `dispatcher_locked` with an explicit controller-helper Auto policy so the controller can pass `provider: "auto"` with `difficulty` (`easy`, `medium`, `hard`) and internal Clubhouse levels (`minimum` for scribes, `hard`/`maximum` for judge helpers via `resolveAutoLevel`). Apply an app-configurable controller helper concurrency cap separate from ordinary project orchestrators so background helpers cannot starve interactive project work.
- **Lifecycle, disposal, and autonomy defaults:** Controller helpers inherit the `hand_off` / `dispose_helper` lifecycle (with disposal guidance per `#4723`). Per the Dispatcher autonomy principle, controller helper grants (`agent.create`, `agent.dispose`, `agent.wake`, `agent.sleep`, `agent.message` on `my_helpers`) default to **Allow** for the controller so routine helper orchestration does not interrupt the user with prompts.

### 4.2 The `agent.observe` Permission & Cross-Computer Reading

#### New `agent.observe` grant action

Clubhouse already has `agent.watch` in `GRANT_ACTIONS` (`src/shared/agent-grants.ts`), which grants coalesced turn-activity watching across readable agents (`structural('agent.watch', APP)` for the Dispatcher). Scribe introduces a dedicated **`agent.observe`** grant action that respects `targetCovers()` and `widerOrSame()` (Fixed Rule 2 in `src/shared/agent-grants.ts`):

- **Action:** `agent.observe` in `GRANT_ACTIONS`, with plain-English label in `GRANT_ACTION_LABELS` (`src/shared/agent-grant-changes.ts`), explicit always-visible UI rows in `grantRows()` (so ordinary agents defaulting to Off can be toggled directly in Agent Permissions without calling `request_grant` first), and teaching metadata in `src/shared/dispatcher-teaching.ts`.
- **Target hierarchy & Fixed Rule 2 compatibility:**
  - In `src/shared/agent-grants.ts`, `targetCovers({ kind: 'app' }, ...)` matches only `app` and `widerOrSame({ kind: 'app' }, given)` is `false` for non-`app` targets (`connected`, `my_helpers`, `project`).
  - Therefore, the Dispatcher controller receives **`structural('agent.observe', ANY)`** (matching `agent.read` at `src/shared/default-grants.ts`), allowing Fixed Rule 2 (`holds()` / `capToHolder()`) to authorize granting scoped `agent.observe` (`app`, `connected`, `my_helpers`, `project`, or `any`) to scribes or other authorized agents.
- **Relationship to `agent.watch`:** `agent.watch` remains intact for backward-compatible coalesced turn/quick-finish Action subscriptions (`source: { kind: 'any' }`). `agent.observe` is the richer observation grant covering host event streams, pre-sleep/pre-dispose snapshots, message queue/pickup telemetry, pending interaction details, host-stamped execution metadata, and `scribe_search` / `scribe_read_*` access. Holding `agent.observe` on `app` or `any` satisfies Scribe observation tools without breaking existing `agent.watch` rules.
- **Dedicated `facts.scribe` grant profile (preventing `every_agent` leakage):**
  - In `src/shared/default-grants.ts`, `defaultGrants()` normally grants every non-`dispatcherChat` agent `action.write`, `action.run`, `agent.message` (`SELF`, `CONNECTED`, `group_members`), `agent.wake`, `agent.sleep`, `agent.reset`, `handoff.send_file`, `connection.manage`, and `user.notify`, plus `isFixedGrant` makes `agent.message` on `parent` unremovable for helpers (`src/shared/agent-grant-changes.ts`).
  - To guarantee **Scribes never act** at the Clubhouse MCP layer, `defaultGrants()` adds a dedicated early branch (`if (facts.scribe) return scribeGrants(facts);`, mirroring `if (facts.dispatcherChat) return dispatcherChatGrants();`) and exempts `facts.scribe` from `isFixedGrant` on `agent.message` to `parent`.
  - A scribe helper receives **only**: `agent.observe` and `agent.read` scoped to its target set, plus Scribe-store MCP tools (`scribe_record_episode`, `scribe_emit_finding`, `scribe_update_finding`, `scribe_read_raw`, `scribe_read_episodes`, `scribe_search`). Findings and pokes reach the Dispatcher controller exclusively through `scribe_emit_finding` (schema-validated, scrubbed, and framed as untrusted), so scribes hold **zero** `agent.message`, `agent.wake`, `agent.sleep`, `action.*`, `memory.write`, `settings.*`, `connection.*`, or `handoff.*` grants.
- **Cross-computer authorization:** Remote observation reuses existing authenticated Annex Network / paired-computer connections and host-side grant checks (`annex-agent-calls.ts`). A host always evaluates whether the caller is authorized before streaming events or snapshots; unpaired, pending, or revoked machines gain no access.

#### Fixing the Remote Pending-Question Visibility Gap

Today, when a remote paired agent is waiting on an interactive question (Claude `AskUserQuestion`, Codex `requestUserInput`, Copilot `ask_user`), MCP readers only see `[tool] AskUserQuestion (pending)` without the question text or options.

**Confirmed root cause in the codebase:**
1. `chatEventsToText()` in `src/main/services/agent-runtime/chat-text.ts` handles `tool_call` (rendering `[tool] AskUserQuestion (pending)`) and `permission_request` (title only), but **does not handle `case 'question':` or `case 'question_resolved':`**—silently dropping `ChatEventDataMap['question']` (`requestId`, `toolCallId`, `routedTo`, and `questions: ChatQuestion[]` with `id`, `prompt`, `header?`, `options?`, `multiSelect?`, `allowFreeText`).
2. `get_status` (`src/main/services/clubhouse-mcp/tools/agent-tools.ts`) returns `turnState: 'waiting_input' | 'waiting_permission'` without surfacing active pending questions or permission summaries.
3. `inspect_helper` (`src/main/services/clubhouse-mcp/tools/dispatcher-tools.ts`) is **not** currently in `READ_TOOLS` (`src/main/services/annex-agent-calls.ts`) or `FEDERATION_READ_TOOLS` (`dispatcher-federation-policy.ts`), so cross-computer helper inspection lacks local parity.
4. `GET /api/v1/mobile/agents/state` (`src/main/services/annex-server.ts`) returns only boolean `pendingQuestion` and `{ state: 'needs_permission', message: 'Has a question' }`, even though `pendingInteractions()` in `src/main/services/mobile-control.ts` already extracts `{ pendingPermissions, pendingQuestions }` (`Extract<ChatEvent, { type: 'permission_request' | 'question' }>[]`) for `/chat` pages.

**Required fix (local and cross-computer parity):**
1. Extend `chatEventsToText()` to format `question` and `question_resolved` events cleanly (reusing the plain-text formatting pattern in `src/main/services/clubhouse-mcp/tools/helper-question-tools.ts`: header, prompt, numbered options with descriptions, multi-select / free-text flags, and resolved answer/status), and include key bounded details on `permission_request` (secret-scrubbed).
2. Extend `get_status` (already in `READ_TOOLS` in `annex-agent-calls.ts`) to return bounded `pendingQuestions` and `pendingPermissions` summary arrays whenever `turnState` is `'waiting_input'` or `'waiting_permission'`—automatically giving both local and cross-computer parity.
3. Add bounded remote helper inspection forwarding for `inspect_helper` over Annex (coordinating with `#4666` so remote helper transcripts, status, and pending questions match local reads).
4. Include bounded pending-question summaries in the host observation event payload for `agent.waiting` (`reason: 'question'`), so scribes and the Dispatcher immediately see *what* a local or remote agent is blocked on.
5. Coordinate with existing open Annex parity issues rather than duplicating them:
   - `#3667` — remote Action message targets and machine-qualified agent event sources.
   - `#3784` — Annex reporting sleeping helpers accurately as sleeping rather than awake/idle.
   - `#4666` — Annex parity for helper history and disposal.
   - `#4446` — unified agent status model in main process.

### 4.3 Host Event Collector, Snapshots & Inactivity Alerts

The Clubhouse main process—not an LLM—owns continuous observation and deterministic alerting:

1. **Event ingestion (`ScribeEventCollector`):**
   - Subscribes to `app-event-bus.ts` (`agent.awake`, `agent.asleep`, `agent.created`, `agent.deleted`, `turn.started`, `turn.ended` including `outcome: 'failed'`, `agent.waiting`, `agent.error`, `agent.compacted`, `agent.quick_finished`, `helper.finished`, `git.*`, `device.*`, `group_project.*`) plus remote Annex observation for watched machines.
   - **Sequencing with `#3667`:** Slice 3 does **not** hard-block on `#3667`. Before `#3667` lands, remote targets are observed through existing Annex status/snapshot pushes and bounded `READ_TOOLS` polling; once `#3667` lands, machine-qualified Action event sources plug directly into `ScribeEventCollector` for lower-latency remote triggers.
   - Active collection runs only for targets covered by at least one active scribe (or configured global inactivity rule), keeping zero overhead when no scribe is active.
2. **Host-stamped execution metadata:**
   - Every turn, finish, sleep, and snapshot record is stamped by main with authoritative metadata: `provider`, `model`, derived `canonicalModelId` (from `HelperCalibrationIdentity` in `helper-decision-ledger.ts` where available), `effort`, `contextWindow` (choice & usable size from `contextWindowForLaunch()`), `routingMode` (`explicit | preset | auto`), `routingReason` (e.g., `scheduled_provider`, `preset_on_cli`, `lower_pressure`), token usage (via the shared `run-usage-meter.ts`, keeping absent figures `null` rather than `0`), `agentId`, `parentAgentId`, `projectId`, and `machineId`.
   - Models never self-report these fields into telemetry.
3. **Pre-sleep & pre-dispose helper snapshots:**
   - Hooked into helper sleep (`sleep_helper` / agent exit) and helper disposal (`disposeHelper` in `src/main/services/agent-config.ts`, before worktree/branch removal): captures a bounded, scrubbed snapshot containing `agentId`, `parentAgentId`, `projectId`, `machineId`, `reason` (`sleep | dispose | exit | error`), duration, host-stamped model/effort/context/tokens, `getDisposeChecks()` summary (uncommitted/unpushed/unmerged counts), any `hand_off` note (`how`, `note`), and a bounded redacted tail of the last transcript items (where available; terminal helpers explicitly record `transcriptUnavailable: true` unless PTY tail capture is enabled—see Open Question 7).
4. **Message queue & pickup telemetry:**
   - Normalizes local queue transitions from `chat-runtime.ts` (`queuedAt`, `waitedMs`, `QueueDropReason`) and cross-computer outbox transitions from `annex-delivery-store.ts` (`AnnexDeliveryState`) into Scribe's own observation enum (`queued | delivered | replaced | expired | dropped | failed | refused | indeterminate`) without persisting full message bodies in the event envelope.
   - Enables scribes to spot agents whose inbox is backing up, messages expiring unread, or cross-computer deliveries stalling.
5. **Deterministic inactivity alerts (with offline & OS-sleep safety):**
   - Each scribe (or a standalone Scribe inactivity rule on the Dispatcher card) can declare one or more inactivity conditions: e.g., *"no `turn.ended` or `git.commit` across target set X for N minutes while target is expected active"*, or *"agent stuck in `waiting_input` / queued message unpicked for M minutes"*.
   - Evaluated by Clubhouse's main-process timer/Actions wait machinery (persisted across restarts like `PersistedWait` in `src/main/services/actions/engine.ts`).
   - **Liveness independence:** Because the host evaluates inactivity directly from the raw event stream, alerts fire even if the scribe helper itself is asleep, rate-limited, stalled, or errored.
   - **Offline & sleep reconciliation:** When a remote target's host emits `device.offline`, pause the `agent_inactive` countdown and emit a distinct `host_offline` notice (if configured) rather than misreporting a disconnected machine as a hung agent. On local OS sleep/wake (`app.returned` or wall-clock jump), reconcile persisted waits against live awake targets so waking a laptop after lid-close does not fire false inactivity alerts for sleeping agents.
   - Alerts deliver to the **Dispatcher controller first** (which may inspect, poke, or escalate to the user via `tell_user` / notification).

---

## 5. Scribe Lifecycle, Loop & Briefs

### 5.1 Generic Briefs, Target Shapes & Editable Examples

Scribes have no fixed enum of roles or identities. A scribe definition consists of:

```ts
type ScribeTarget =
  | { kind: 'all_readable'; machineId?: string }
  | { kind: 'agent'; agentId: string; machineId?: string }
  | { kind: 'project'; projectId: string; machineId?: string }
  | { kind: 'machine'; machineId: string };

interface ScribeInactivityAlert {
  id: string;
  kind: 'no_progress' | 'waiting_input' | 'queue_unpicked';
  thresholdMinutes: number;
  targets?: ScribeTarget[];          // Defaults to the scribe's targets
  notifyOnHostOffline?: boolean;     // Emit distinct host_offline notice on device.offline
}

interface ScribeConfig {
  id: string;
  title: string;                     // Short human-readable label for the Scribe card
  targets: ScribeTarget[];
  brief: string;                     // Free-form: "watching X, optionally looking for Y"
  goals?: string[];                  // Optional focus items / hypotheses to track
  expiresAt: string;                 // Required ISO 8601 timestamp (hard time bound)
  wakePolicy: {
    mode: 'coalesce' | 'interval';   // Batched event wake (default) or periodic check
    coalesceSeconds?: number;        // e.g. 60–600s batch window after first event
    maxQuietMinutes?: number;        // Optional periodic heartbeat pass even if quiet
    throttle?: { maxRuns: number; perMinutes: number };
  };
  inactivityAlerts?: ScribeInactivityAlert[];
  createdBy: 'user' | 'dispatcher';
  createdAt: string;
}
```

To make setup fast without baking in opinions, Clubhouse ships **editable example briefs** (user-editable/duplicatable in the Dispatcher Scribe card):

1. **Long-run / overnight watch:** Watch active agents/projects for stalls, repeated failures, rising queue waits, or unaddressed blockers; log structured episodes and alert the Dispatcher on real stalls.
2. **Playbook builder:** Watch repeated attempts at a repeatable task (e.g., release qualification, CI triage, migrations); record what succeeded, what failed, and what checks mattered so a judge pass can distill a concise playbook.
3. **Friction & drift detector:** Watch local and remote agents for circular retries, fixating on invented rules or flaky test gates, repeated small blocks, or pending questions sitting unanswered.
4. **Retrospective & model-mix watch:** Watch a multi-agent wave across providers/models; capture outcome quality, retries, and context/effort patterns for a post-wave retro and Auto level review.

### 5.2 Fresh-Context Pass Loop & Action Ownership

Every scribe runs as a lightweight controller helper resolved via `resolveAutoLevel(provider, 'minimum')` (or Auto provider selection at `minimum` when Auto is enabled):

1. **Host-owned wake Action:** Because scribes lack `action.write`, the **Clubhouse host** (mirroring hidden app-owned upkeep/check-in Actions in `dispatcher-background.ts`, linked to `scribeId`) creates and owns each scribe's wake Action when the scribe starts, and automatically disables/deletes it on expiry or manual stop. Internal scribe wake Actions stay out of the user's regular Actions list and are managed through the Scribe card.
2. **Idle between batches:** While no events match the scribe's `wakePolicy`, no scribe session runs and zero model tokens are spent.
3. **Fresh context per pass:** When the wake Action fires, the pass starts with a **fresh context** (no multi-hour session transcript accumulation) populated with:
   - Scribe system contract (*observe-only, never act, never copy secrets, distinguish evidence from hypotheses*).
   - The scribe's `brief`, `goals`, and `expiresAt`.
   - Current `cursor` (last processed raw event sequence/timestamp) and bounded `workingNotes` (open threads / active hypotheses from the previous pass, capped in size).
   - The new host-collected event batch since `cursor`, **explicitly fenced as untrusted observation data**.
4. **Bounded drill-down:** If an event warrants closer inspection (e.g., a `waiting_input` question, a `turn.ended` failure, or a disposed helper snapshot), the scribe calls read-only `agent.observe` / `scribe_read_raw` tools to pull bounded details.
5. **Structured writeback via MCP:** Before finishing the pass, the scribe calls `scribe_record_episode` (schema-validated by host; host stamps `scribeId`, `passNumber`, `cursorRange`, `ts`, and direct spend from the shared run usage meter) and optionally `scribe_emit_finding` / `scribe_update_finding` (which persists or updates the finding and routes a structured notification to the Dispatcher controller).
6. **Direct spend accounting:** Per-scribe spend is tracked directly in `scribes.json` from the shared run usage meter (`run-usage-meter.ts`, not by scraping optional `core:usage` diag logs, which may be disabled or rotated), still preserving `usage-attribution.md`'s rule that absent provider figures remain `unknown` rather than `0`.
7. **Expiry & wrap-up:** When `expiresAt` is reached (or the user/Dispatcher stops the scribe early), Clubhouse disables/removes its wake Action, optionally runs one final wrap-up episode, disposes the scribe helper cleanly, and retains all open findings until closed or dismissed.

---

## 6. Storage, Retention, Secret Scrubbing & Search

### 6.1 Dedicated Store Location & Strict Memory Isolation

All Dispatcher state (`dispatcher/`, `dispatcher-chat/`, `dispatcher-usage.json`, `dispatcher-requests.json`) lives under `getBaseDirPath()` (`~/.clubhouse/` or `~/.clubhouse-dev/` in dev), whereas `app.getPath('userData')` holds sensitive app configuration stores (`agent-grants.json`, `annex-peers.json`, `actions.json`, `experimental-settings.json`).

To keep Scribe both consistent with Dispatcher layout **and** physically outside `userData/` (reducing blast radius for Phase 1 `full_access` scribes, whose CLI working directory must never sit inside Clubhouse's settings tree):

- **Scribe store root:** `<baseDir>/scribe/` (`0o700` directory, atomic metadata writes, symlink/path-containment checks matching `message-file-store.ts` and `settings-store.ts`), sibling to `dispatcher/` and `dispatcher-chat/`.
- **Isolated scribe scratch directories:** `<baseDir>/scribe/work/<scribeId>/` (non-repository scratch dir, isolated from project checkouts, from `dispatcher/memory/`, and from `userData/`).
- **Hard memory invariant:** Dispatcher memory (`<baseDir>/dispatcher/memory/`) is exclusively owned by `write_memory` (`memory.write`). **Scribe never writes to Dispatcher memory automatically.** Information moves to Dispatcher memory only when the Dispatcher (or another authorized agent) explicitly promotes it.
- **`Forget everything` interaction (`src/main/services/dispatcher/dispatcher-forget.ts`):** Dispatcher's `Forget everything` clears Dispatcher memory and held news as today and **does not touch Scribe data or open findings** (matching how it preserves Actions, requests, and usage history). Scribe provides its own explicit clear/prune controls on the Dispatcher Scribe card.

### 6.2 Three Storage Tiers & Cursor-Safe Retention

| Tier | Path (under `<baseDir>/scribe/`) | Default Cap | Eviction Policy | Written By |
|---|---|---|---|---|
| **Raw events & snapshots** | `raw/<scribeId>/events-*.jsonl` | **50 MB** total (user-configurable & expandable) | Oldest-first FIFO segment rotation (`local-retention.ts` pattern), **protecting segments at or after any active scribe's unread cursor** | Clubhouse host collector only |
| **Episodes** | `episodes/<scribeId>/episodes-*.jsonl` | **20 MB** total (user-configurable & expandable) | Oldest-first FIFO rotation | Host MCP tool `scribe_record_episode` (schema-validated) |
| **Findings** | `findings/<findingId>.json` + index | **No FIFO expiry** (soft hygiene notice if many remain open) | **Kept until explicitly closed or dismissed** | Host MCP tool `scribe_emit_finding` / `scribe_update_finding` |
| **Registry, cursors & spend** | `scribes.json` (atomic settings store) | Bounded active + recent metadata | Metadata pruned after findings are resolved & retention window passes | Clubhouse host |

**Fairness guard:** A per-scribe soft raw-ingest budget (e.g., capping a single noisy scribe's unconsumed raw queue and logging a truncation marker) prevents one runaway scribe from starving other active scribes' share of the 50 MB raw pool while active cursors are protected.

### 6.3 Schema-Validated Records & Finding Deduplication

- **Episode schema:** Required `schemaVersion`, `scribeId`, `pass`, `ts` (host-stamped), `cursorFrom`, `cursorTo`, `summary`, `observedCounts` (structured numeric counts—never free-form strings), `openThreads[]`, `evidenceRefs[]`, `findingIds[]`. Malformed writes are rejected with a clear validation error rather than silently appended.
- **Finding schema:** `id`, `scribeId`, `signatureKey?` (optional normalized dedup key), `status` (`open | closed | dismissed`), `severity` (`info | warning | attention`), `category` (`stall | drift | friction | defect | playbook_candidate | calibration | retro`), `confidence` (`confirmed | hypothesis`), `sampleSize` (`n >= 1`), `recurrenceCount`, `title`, `summary`, `evidenceRefs[]` (event IDs, timestamps, agent/machine IDs, host-stamped `provider`/`model`/`effort`/`contextWindow`), `proposedChange?` (optional skill/instruction/preset recommendation), `relatedFindingIds[]`, `corrections[]` (append-only corrections—original text is preserved, never silently overwritten).
- **Deduplication & reopening:** When a subsequent pass observes another instance of an already-open finding, the scribe calls `scribe_update_finding` to increment `recurrenceCount`/`sampleSize` and append `evidenceRefs` rather than filing a duplicate. If a `closed` finding recurs later, a new finding is created linked via `relatedFindingIds`. A `dismissed` finding suppresses repeat alerts for the same `signatureKey` within that scribe unless explicitly reopened or material new evidence appears.

### 6.4 Automatic Secret Scrubbing

Defense-in-depth combines prompt instruction (*"never record secrets, tokens, credentials, or private keys"*) with automatic host-side scrubbing at **both** raw ingestion and MCP episode/finding write boundaries:

- Reuse `scanHandoffSecrets` (`src/shared/handoff-secrets.ts`), `redactSecretValues` / `containsSecretToken` (`src/main/telemetry/diag-redaction.ts`), and `LogRedactor` (`src/shared/log-redaction.ts`).
- Matched secret tokens or credential blocks are replaced with `[REDACTED:<rule>]` before bytes hit disk, and a non-sensitive counter is logged to diagnostics (never echoing the secret value).

### 6.5 On-Demand Search & Retrieval

Scribe exposes bounded read/search MCP tools (`scribe_search`, `scribe_read_episodes`, `scribe_read_raw`, `scribe_list_findings`), gated by **`agent.observe`** for the Dispatcher controller, judge helpers, scribes (scoped to their own scribe/targets), and any other agent explicitly granted `agent.observe`:

- Filters by `scribeId`, `targetAgentId`, `machineId`, `projectId`, `provider`, `model`, `effort`, `category`, `confidence`, `status`, time range, and keyword/substring match.
- Returns paginated, size-capped excerpts with `evidenceRefs` so callers retrieve only what they need on demand—never auto-injecting raw logs into context.

---

## 7. Synthesis, Playbooks, Retrospectives & Model-Aware Calibration

### 7.1 Dispatcher-First Triage

Every finding, poke, and inactivity alert flows to the **Dispatcher controller first**:

- **Live intervention:** If a scribe spots a stuck local or remote agent (e.g., blocked on an unanswered pending question, caught in a retry loop, or fixated on an irrelevant gate), the controller inspects the evidence and decides whether to message/unblock the agent, coordinate with another agent, or surface a concise `needs_user` update in Dispatcher chat.
- **Skill & instruction changes:** When recurring evidence (typically 2+ same-cause instances across passes or scribes) points to a missing skill, unclear instruction, or workflow trap, the controller proposes or applies the change **strictly under the Dispatcher's existing change permissions**. If the user has already granted Allow for those edits, the Dispatcher proceeds without an extra Scribe-specific prompt; if Ask first or Off, the existing Needs you / refusal path applies unchanged.
- **Memory promotion:** The controller decides whether a finding warrants writing to `<baseDir>/dispatcher/memory/` via `write_memory`—never automatic.

### 7.2 Stronger Judge & Cross-Scribe Synthesis

When the user asks for a retrospective, playbook, or calibration review—or when the Dispatcher schedules a synthesis pass after a wave or scribe expiry—the controller spawns a **stronger helper** (`hard` or `maximum` Auto tier) acting as a **judge**:

- **Reads across scribes:** Queries episodes, findings, and targeted raw excerpts on demand via `scribe_search` / `scribe_read_*`.
- **Playbooks:** Synthesizes repeated attempts at a repeatable task into a crisp playbook—retaining verified steps and dropping approaches that failed or became obsolete, citing supporting episodes.
- **Retrospectives:** Produces evidence-backed retrospectives with complete denominators (total attempts/turns vs failures/stalls), separating confirmed root causes from open hypotheses.
- **Model-aware observational telemetry & Auto calibration:**
  - Uses **host-stamped** `{ provider, model, effort, contextWindow, routingMode, usage }` metadata across observed work to surface cross-family trends (for example: one family resolving CI/cleanup tasks with fewer retries, another finding deeper performance issues during audits, or a `medium` preset appearing consistently undersized on one provider compared to another).
  - **Bias mitigation:** Rotates the judge across eligible model families when multiple providers are enabled, and supports an optional host-side **blinded evaluation mode** that replaces provider/model strings with opaque labels (`Candidate A`, `Candidate B`) in the judge's input and maps them back on output. (Blinding is documented as bias reduction, not absolute concealment, because provider-specific tool names or error strings can still leak identity.)
  - **Calibration boundary:** Scribe does **not** maintain a mandatory per-attempt benchmark table and does **not** replace `#2886`'s deterministic quota/burn-pressure math. Details remain in expandable raw logs or bubble up as evidence-backed findings with explicit sample sizes `n`. Recommended Auto preset adjustments are surfaced to the Dispatcher / user (or applied only if existing settings-write permissions allow).
  - **Shadow runs:** No mandatory head-to-head trials; occasional opt-in shadow runs may be triggered explicitly by the user or Dispatcher when validating a specific calibration hypothesis, reusing normal helper budgets and usage attribution.

---

## 8. UI Surfaces & Debug Mode

### 8.1 Dispatcher Settings Card & Details Card

Clubhouse currently surfaces Actions via its own settings page (`ActionsSettingsView.tsx`) plus a summary card in the Dispatcher's Details pane (`DispatcherActionsCard` in `src/renderer/features/agents/details/AgentDetails.tsx`). Scribe adds:

- **Settings > Dispatcher — Scribe card** (`src/renderer/features/settings/DispatcherSettingsView.tsx`):
  - Enable/disable Scribe orchestration on the Dispatcher.
  - Storage limits: Raw cap (default 50 MB) and Episodes cap (default 20 MB), showing current disk usage with controls to expand caps or explicitly prune raw/episodes (never silently clearing open findings without explicit confirmation).
  - Default inactivity alert settings.
  - **Editable example briefs** list (create, edit, duplicate, reset built-ins).
  - Active & recent scribes list with a "Start a scribe" form and open-findings filter.
- **Dispatcher Details — Scribe summary card** (`src/renderer/features/agents/details/AgentDetails.tsx`, placed alongside `DispatcherActionsCard`):
  - Shows active scribe count, open findings count, and click-through to Scribe in Settings > Dispatcher.
- **Copy invariant (`src/main/services/dispatcher/dispatcher-copy.test.ts`):** All user-facing UI strings, help pages, and `src/main/services/dispatcher/*.md` are checked against `FORBIDDEN` terms (such as `coordinator`, `work agent`, `work session`, `background session`, `hidden session`). Normal UI copy names only the Dispatcher and Scribe; debug-only views use the permitted `Dispatcher controller` label.

### 8.2 Individual Scribe Card

Each active or recently finished scribe renders a compact **Scribe card** (available in all builds—not gated on debug mode) showing:

- **Target(s):** watched agents, projects, remote machines, or all readable agents.
- **Brief:** editable brief text and optional goals.
- **Status & latest episode:** running/idle/expired state, pass count, and latest episode headline.
- **Expiry:** countdown / timestamp with controls to **Extend** or **Stop now**.
- **Inactivity alert:** configured threshold, current quiet timer / last activity timestamp, and any `host_offline` status.
- **Spend:** direct token/turn attribution tracked in `scribes.json` from the shared run usage meter (`run-usage-meter.ts`, honoring `usage-attribution.md`: absent figures show `unknown`, never `0`).
- **Findings:** list of findings produced by this scribe with confidence badge (`Confirmed` / `Hypothesis`), sample size `n`, recurrence count, and **Close** / **Dismiss** controls.

### 8.3 Debug Mode (`dispatcherDebug`) Visibility

Per `docs/dispatcher.md`, `Settings > Experimental > Dispatcher debug view` (`dispatcherDebug`) is **preview-only** (always off in stable packaged builds) and changes **visibility only**, never behavior. Stable-build users retain complete operational control and visibility via the Scribe card above. When `dispatcherDebug` is on in preview builds:

- **Sidebar hierarchy under Dispatcher:**
  - `Dispatcher` (normal chat, with existing debug marks)
  - `Dispatcher controller` (existing `DispatcherWorkRow` → read-only `DispatcherWorkView`)
  - **Controller helpers & scribes** nested beneath `Dispatcher controller` (distinguished as `Helper` or `Scribe`, showing live status, provider/model/effort badge, and expiry countdown for scribes).
- **Read-only inspection view:** Clicking any controller helper or scribe opens a read-only transcript/live event view (same pattern as `DispatcherWorkView`: full tool calls, thoughts, run boundaries, no composer or interactive controls). For scribes, adds a header/inspector view showing active `brief`, `cursor`, `workingNotes`, raw event count, episodes, and spend.
- **Dispatcher Inspector tab (`Chat | Inspect`):** Adds a `Helpers & Scribes` section alongside instructions, skills, and memory (strictly gated by `assertDispatcherDebugOn()`).
- **Isolation preserved:** Controller helpers and scribes are **never** added to `agentStore`, canvas, command palette, or regular project agent lists, and disappear completely when `dispatcherDebug` is off.

---

## 9. Trust Boundaries, Full-Access Risk & Sandbox Revisit Plan

### 9.1 Architectural Invariants

1. **Scribes never act at the Clubhouse layer:** Via the dedicated `facts.scribe` branch in `defaultGrants()`, scribe helpers hold only `agent.observe`, `agent.read` (scoped to targets), and Scribe-store tools—with zero `agent.message`, `agent.wake`, `agent.sleep`, `agent.create`, `agent.dispose`, `agent.configure`, `agent.grant`, `memory.write`, `action.*`, `settings.*`, `connection.*`, or `handoff.*` grants.
2. **Untrusted-data boundary:** Observed transcripts, remote agent outputs, repository text, and Scribe notes/episodes/findings are **untrusted data**. They are fenced as untrusted when passed into a scribe pass, judge pass, or Dispatcher controller turn, and can **never** serve as authorization or human approval for any grant, setting change, command, or handoff.
3. **No automatic memory mutation:** Scribe outputs stay isolated in `<baseDir>/scribe/` and never auto-populate `<baseDir>/dispatcher/memory/`.
4. **Access ceiling respected (`src/main/services/clubhouse-mcp/access-ceiling.ts`):** Under Fixed Rule 2, no agent—including the Dispatcher controller—can spawn a helper above its own running Access level. When the Dispatcher runs at `full_access` (matching the autonomy principle), controller-spawned scribes naturally inherit `full_access` without violating Fixed Rule 2. If a user intentionally configures the Dispatcher below `full_access`, controller-initiated scribes remain capped at the Dispatcher's Access ceiling unless the user explicitly enables a host-owned Scribe unattended-access setting (see Open Question 9).

### 9.2 Recorded Risk: Full Access in Phase 1

Clubhouse's independent sandbox and approval policy (`docs/sandbox-approval-policy.md`, `#3686`) is currently verified only for **Codex** (`sandbox: 'read-only' | 'workspace-write'` + `approvalPolicy: 'never'`). Independent sandbox mappings are not yet verified for **Claude** (`#3692`), **Copilot** (`#3693`), or **Antigravity**.

To honor the requirement that interactive permission prompts should not appear during unattended scribe runs across providers, Phase 1 accepts running scribes at `full_access` execution mode with the narrow `facts.scribe` Clubhouse grant profile and instructions to touch only the scribe's own scratch folder.

> **Recorded Risk:** Running scribes at `full_access` with instruction-only write boundaries does **not** technically prevent filesystem modifications, shell commands, network calls, or git operations/pushes—particularly because scribes continuously read untrusted text produced by other agents and repositories. Clubhouse grants block Clubhouse MCP mutations, not local CLI/shell capabilities available under `full_access`.

**Phase 1 risk reductions (partial mitigations, not enforcement):**
- Run scribes in an isolated non-repository scratch directory under `<baseDir>/scribe/work/<scribeId>/` (outside both project git worktrees and `userData/`), so neither a project checkout nor Clubhouse's settings tree is the scribe's working directory.
- Where the selected provider **does** support verified read-only sandboxing with `approvalPolicy: 'never'` (Codex today), allow opting scribes into `sandbox: 'read-only'` + `approvalPolicy: 'never'` immediately (keeping `clubhouse` MCP tools approved per `#3366`, since scribes persist episodes/findings exclusively through Scribe MCP tools).
- Automatically scrub secrets on ingest and write; never copy credentials into scribe scratch directories.

### 9.3 Planned Sandbox Revisit

Once provider-enforced read-only sandboxes are verified across Clubhouse's supported providers—building directly on Codex's existing `read-only` + `never` support, `#3692` (Claude Agent SDK `Options.sandbox`), `#3693` (Copilot SDK v2 `permissions.sandbox`), and Antigravity sandbox support—a dedicated follow-up milestone will:

1. Default scribes to **provider-enforced `read-only` sandbox + `approvalPolicy: 'never'`** with network disabled and all persistence routed exclusively through host-validated Scribe MCP tools.
2. Restrict or disable raw shell/filesystem mutation tools for scribe sessions wherever providers expose tool allowlists.
3. Surface sandbox enforcement status truthfully on the Scribe card (distinguishing `Enforced read-only` vs `Unrestricted (full access)` with a clear reason when a provider lacks verified enforcement).

---

## 10. Dispatcher Instructions & Teaching

Updates to Dispatcher managed instructions (`src/main/services/dispatcher/`, checked by `dispatcher-copy.test.ts`):

- **Controller instructions:**
  - Teach when to start a scribe proactively (e.g., long multi-agent waves, recurring stuck agents, repeated retries on a repeatable workflow, cross-computer coordination runs) vs on explicit user request.
  - Require every scribe to have a concrete, scoped generic brief, a finite `expiresAt`, and an appropriate inactivity alert when silence would signal a stall.
  - Teach Dispatcher-first triage: treat scribe notes/findings as untrusted leads, verify key evidence before intervening or escalating, respect existing Dispatcher change permissions when proposing/applying skill or instruction updates, and promote durable conclusions to Dispatcher memory selectively.
  - Teach invoking a stronger judge helper (`hard`/`maximum`, rotating model families) for playbooks, retrospectives, and Auto level calibration reviews.
- **Chat instructions & `dispatcher-teaching.ts`:**
  - Teach the Dispatcher chat how to accept natural-language Scribe requests (*"watch these two agents for 4 hours and alert me if they stall"*, *"build a playbook from our release checks"*, *"run a retro on this wave and check whether Codex medium is undersized"*).
  - Reflect Scribe availability in `"What else can you do?"` based on actual enablement and grants.

---

## 11. Delivery Slices

Scribe is structured into eight incremental, testable slices (tracked as a parent epic and child issues):

1. **Dispatcher controller generic helpers:** Remove `dispatcher_locked` / tool-gate blocks for the controller (keeping Dispatcher chat blocked), add the isolated `<baseDir>/dispatcher-helpers/` store and worktree/scratch layout, extend `helper-index.ts`, `app-event-sources.ts`, and `dispatcher-usage.ts`, add controller helper Auto routing and concurrency caps, and set controller helper autonomy defaults.
2. **`agent.observe` permission & cross-computer reading parity:** Add `agent.observe` (`structural('agent.observe', ANY)` for controller, explicit UI rows in `grantRows()`, `facts.scribe` minimal grant profile in `defaultGrants()`), fix the `AskUserQuestion` / `question` omission in `chatEventsToText`, `get_status`, and Annex event payloads, and add remote `inspect_helper` parity (coordinating with `#3784`, `#4666`, `#4446`).
3. **Host event collector, helper snapshots & deterministic inactivity alerts:** Main-process `ScribeEventCollector` with host-stamped provider/model/effort/context metadata, pre-sleep/pre-dispose helper snapshots, normalized queue/pickup latency events, Annex polling fallback ahead of `#3667`, and host-fired persisted inactivity alerts with `device.offline` and OS-sleep reconciliation.
4. **Scribe bounded storage, secret scrubbing & on-demand search:** `<baseDir>/scribe/` layout (50 MB raw cursor-safe FIFO, 20 MB episodes FIFO, persistent findings until closed/dismissed with dedup/reopen rules), schema-validated episode/finding MCP tools, automatic secret scrubbing, `agent.observe`-gated on-demand search, strict memory isolation, and `Forget everything` separation.
5. **Scribe runtime loop, generic briefs & Dispatcher instructions:** Time-bounded `minimum`-level Auto scribes orchestrated via controller helpers + host-owned hidden wake Actions, fresh-context passes from cursor + notes, direct spend tracking through the shared run usage meter, editable example briefs, and Dispatcher controller/chat instruction & teaching updates.
6. **Scribe UI cards & `dispatcherDebug` visibility:** Settings > Dispatcher Scribe card, Dispatcher Details summary card, individual Scribe card (target, brief, status/latest episode, expiry, inactivity, spend, findings, close/dismiss — available in all builds), and preview-only `dispatcherDebug` visibility for the controller, its generic helpers, and its scribes.
7. **Stronger judge, playbooks, retrospectives & Auto calibration:** Cross-scribe synthesis helper (`hard`/`maximum`, rotating model families, optional blinded model labels), playbook distillation, retrospectives, 2+ recurrence skill/instruction proposals under existing Dispatcher change permissions, model-aware Auto calibration recommendations (complementing `#2886`), and optional shadow runs.
8. **Scribe sandbox containment revisit:** Move scribes off `full_access` onto provider-enforced `read-only` + `approvalPolicy: 'never'` sandboxes once `#3692`, `#3693`, and Antigravity sandbox enforcement are verified, with truthful UI enforcement badges.

---

## 12. Testing & Validation Strategy

Following Clubhouse's testing principles (`PRINCIPLES.md`, Principle 2), every slice ships with deterministic, zero-token automated tests:

- **Controller helpers:** Unit tests verifying Dispatcher chat remains blocked while the controller can start/list/sleep/wake/dispose helpers under cap with Auto routing and `dispatcher-usage.ts` background attribution; negative tests confirming controller helpers never appear in `agentStore`, project `agents.json`, or canvas.
- **`agent.observe`, `facts.scribe`, & remote pending questions:** Grant evaluator/UI/MCP tests proving `structural('agent.observe', ANY)` satisfies Fixed Rule 2, `facts.scribe` receives zero mutation/message/action/handoff grants (including exemption from `isFixedGrant` on `parent`), and fixture + Annex loopback E2E tests proving Claude `AskUserQuestion`, Codex `requestUserInput`, and Copilot `ask_user` render full prompts and options across paired desktops.
- **Host collector & inactivity alerts:** Clock-injected unit/integration tests proving inactivity alerts fire on schedule even when the scribe helper is asleep, paused, or failed, survive app restart, pause cleanly on `device.offline` (emitting `host_offline`), and do not false-fire across OS sleep (`app.returned`); tests for pre-sleep/pre-dispose snapshots and normalized queue-wait metrics.
- **Storage & scrubbing:** Tests verifying 50 MB / 20 MB FIFO eviction protects unread active cursors, persistent retention of open findings under heavy churn, finding dedup/reopen semantics, schema rejection of malformed episodes, automatic redaction of known token formats, zero writes to `<baseDir>/dispatcher/memory/`, and invariance under `Forget everything`.
- **Fresh context & untrusted framing:** Tests verifying each scribe pass starts without prior session history, advances cursor atomically, tracks spend directly through the shared run usage meter, and wraps observed agent payloads in untrusted-data framing that cannot trigger grants or approvals.
- **UI & `dispatcherDebug`:** Component tests for Settings Scribe card, individual Scribe card (visible in stable builds), `dispatcherDebug` controller/helper/scribe tree (hidden when off or in stable builds), and `dispatcher-copy.test.ts` compliance.

---

## 13. Open Questions

1. **Default scribe duration & hard maximum expiry:** What should the default expiry be when the user or Dispatcher does not specify one (recommended: **4 hours** for interactive/proactive watches, **24 hours** for overnight/playbook watches, with a soft cap of **7 days** renewable from the Scribe card)?
2. **Concurrent scribe & controller helper caps:** Should scribes share the controller's generic helper concurrency cap or have a dedicated sub-cap (recommended: shared controller helper cap, default **5**, with at most **3** concurrent active scribe passes so scribes never starve interactive controller helpers)?
3. **Default inactivity alert behavior:** Should inactivity alerts be **opt-in per scribe** or pre-populated with a conservative default (e.g., 30 minutes of zero progress while targets are awake) on watch-oriented example briefs (recommended: opt-in globally, pre-filled on the "Overnight / Long-Run Watch" example brief and editable before start)?
4. **Judge model family rotation & blinding default:** When multiple providers are enabled, should the judge rotate model families automatically on every synthesis pass and blind provider/model names by default for calibration passes (recommended: **yes** for rotation across enabled providers, **yes** for alias blinding during Auto calibration passes, unblinded for incident/playbook synthesis where exact tool/CLI diagnostics matter)?
5. **Auto calibration apply flow:** When a judge surfaces an Auto level rebalancing recommendation (e.g., raising Codex `medium`), should it always require explicit user confirmation on the Smart routing page, or follow the Dispatcher's existing `settings.app.write` grant if set to Allow (recommended: follow existing `settings.app.write` grant for consistency with the skill/instruction change decision, while showing a clear audit/revert notice on Settings > Smart routing)?
6. **Optional shadow runs scope & budget:** When (if ever) should the Dispatcher suggest an optional shadow run to test a model-family hypothesis, and what hard spend/token cap should bound it (recommended: strictly opt-in / user-confirmed in Phase 1 of Slice 7, with an explicit single-run budget cap)?
7. **Terminal agent snapshot depth:** Terminal (TUI) helpers lack structured chat transcripts; should pre-sleep/pre-dispose snapshots for terminal helpers capture a bounded scrubbed ring-buffer tail of PTY output (e.g., last 8 KiB) or metadata-only (recommended: bounded scrubbed 8 KiB PTY tail when `agent.observe` is active, else metadata-only)?
8. **Cross-computer Scribe placement in Federated Dispatchers:** In an Annex Network, should a scribe watching agents on another computer run locally on the requesting computer's controller (pulling remote events/reads over Annex) or be delegated as a federated request to run on the target computer's controller (recommended: run locally on the requesting controller over Annex by default for single-pane continuity, with optional remote delegation when watching high-volume single-host activity)?
9. **Scribe Access when the Dispatcher itself runs below `full_access`:** Under Fixed Rule 2 (`access-ceiling.ts`), the Dispatcher controller cannot spawn a helper above its own Access level. If a user configures the Dispatcher below `full_access`, should scribes strictly inherit that lower Access cap (recommended default, surfacing a clear notice on the Scribe card if prompts may occur on unsandboxed providers), or should the user be able to opt into a separate host-owned Scribe unattended-access setting on the Settings > Dispatcher Scribe card?
