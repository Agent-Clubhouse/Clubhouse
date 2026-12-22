import type { ExecutionPolicy } from '../execution-policy';
/**
 * Runtime seam (docs/structured-chat-research.md §7.2).
 *
 * `AgentRuntime` is what the rest of Clubhouse talks to for a live agent,
 * whether it runs in a terminal (PTY) or in chat. Every feature that today
 * writes keystrokes into a PTY, reads its buffer or derives status from hooks
 * (MCP send_message/send_file, shoulder taps, group-project inject and polling
 * nudges, /clear and /compact, read_output, update-restart, Annex) moves onto
 * this interface, so chat agents get the same features without
 * `if (runtime === ...)` branches.
 *
 * `ChatDriver` / `ChatDriverSession` are what a protocol transport implements
 * (Claude Agent SDK or stream-json, Codex app-server, Copilot SDK). The
 * chat runtime owns the session lifecycle, stamps envelopes, writes the
 * transcript and publishes events; drivers only translate protocol traffic.
 *
 * Definitions are shared by main and renderer; implementations and issued
 * handoff authority live in main. Brand symbols do not carry wire authority.
 */

import type { ChatCapabilities, ChatDriverId, PermissionLevel } from './capabilities';
import type { ProviderSessionReport } from './provider-inventory';
import type { ChatSessionFold } from './session-folds';
import type {
  AvailableCommand,
  ChatModelOption,
  PermissionOption,
  ChatEvent,
  ChatEventDataMap,
  ChatEventDraft,
  ChatQuestionAnswers,
  ChatSessionState,
  ContentBlock,
  MessageDelivery,
  MessageSource,
  RoutedMessagePart,
  SessionEndReason,
} from './events';

// ── AgentRuntime ────────────────────────────────────────────────────────────

export type AgentRuntimeKind = 'pty' | 'chat';

export const runtimeHandoffBrand: unique symbol = Symbol('runtime-handoff');
export const runtimeAdmissionBrand: unique symbol = Symbol('runtime-admission');
export const runtimeDispatchIdBrand: unique symbol = Symbol('runtime-dispatch-id');
export const runtimeResourceIdBrand: unique symbol = Symbol('runtime-resource-id');
export const runtimeProviderRequestIdBrand: unique symbol = Symbol('runtime-provider-request-id');

export interface RuntimeDispatchId { readonly [runtimeDispatchIdBrand]: true }
export interface RuntimeResourceId { readonly [runtimeResourceIdBrand]: true }
export interface RuntimeProviderRequestId { readonly [runtimeProviderRequestIdBrand]: true }

export type RuntimeLoss = 'unsubmitted' | 'unknown';
export type RuntimeJournalEntryDecision = 'entered' | 'journal_owned';
export type RuntimeEntryDecision =
  | { kind: 'entered' }
  | { kind: 'rejected' }
  | { kind: 'journal_owned' };

export interface RuntimeLossCommit {
  committedOutcome: 'unsubmitted' | 'uncertain';
}

export type RuntimeLossClaim =
  | { kind: 'journal_owned' }
  | { kind: 'claimed'; committed: Promise<RuntimeLossCommit> };

export interface RuntimeRetirementInfo {
  candidateDisposition: RuntimeLoss | 'journal_owned';
  firstRetirement: boolean;
}

export type RuntimeHandoffReceipt =
  | {
      kind: 'local_handoff';
      dispatchId: RuntimeDispatchId;
      resource: RuntimeResourceId;
      boundary: 'pty_input' | 'stream_stdin' | 'sdk_input_consumed';
    }
  | {
      kind: 'native_response';
      dispatchId: RuntimeDispatchId;
      resource: RuntimeResourceId;
      request: RuntimeProviderRequestId;
      provenance: 'codex_rpc' | 'verified_provider_adapter';
    }
  | {
      kind: 'approved_handoff_ack';
      dispatchId: RuntimeDispatchId;
      resource: RuntimeResourceId;
      request: RuntimeProviderRequestId;
      provenance: 'codex_rpc' | 'verified_provider_adapter';
    };

export interface RuntimeAttemptHooks {
  markEntered(): RuntimeJournalEntryDecision;
  onLoss(outcome: RuntimeLoss): RuntimeLossClaim;
  onReceipt(receipt: RuntimeHandoffReceipt): Promise<void>;
}

/** These brands are authoritative only for objects registered by main's coordinator. */
export interface RuntimeHandoff {
  readonly [runtimeHandoffBrand]: true;
  readonly dispatchId: RuntimeDispatchId;
  tryEnter(): RuntimeEntryDecision;
  observe(receipt: RuntimeHandoffReceipt): Promise<void>;
}

export interface RuntimeTransportAdmission {
  readonly [runtimeAdmissionBrand]: true;
  readonly dispatchId: RuntimeDispatchId;
  readonly resource: RuntimeResourceId;
  allowed(): boolean;
}

export interface RuntimeDriverSendResult {
  delivery: MessageDelivery;
  receipt?: RuntimeHandoffReceipt;
  pendingReceipt?: Promise<RuntimeHandoffReceipt>;
}

export type ActionQueueSettlement = 'delivered' | 'expired' | 'replaced' | 'dropped' | 'uncertain';

/**
 * Attempt-bound correlation metadata passed to `RuntimeActionQueue.onSettled`.
 * `runtimeGeneration` is strictly for rejecting stale callbacks from prior
 * sessions and MUST NOT be part of logical automatic deduplication keys.
 */
export interface ActionQueueSettlementMeta {
  /** Caller-supplied or runtime-assigned attempt identifier bound to this settlement. */
  attemptId?: string;
  /** Session generation at settlement time. */
  runtimeGeneration: number;
}

export interface RuntimeActionQueue {
  actionId: string;
  latestOnly?: boolean;
  maxWaitMs?: number;
  /** Optional attempt identifier bound to this queued dispatch and echoed on settlement. */
  attemptId?: string;
  /**
   * Called once when the queued item reaches a terminal settlement.
   * May return a Promise: for terminal `'uncertain'` settlement, the runtime
   * awaits persistence before resolving waiters.
   */
  onSettled?: (delivery: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => void | Promise<void>;
}

export interface RuntimeSendOptions {
  source: MessageSource;
  /** Main-only scoped wake fence, checked before input/queue acceptance; never retained by an accepted queue item. */
  beforeInput?: () => void;
  /** Optional remote command correlation, echoed in the authoritative user_message event. */
  clientCommandId?: string;
  /** Optional attempt identifier bound to this send for pre-write refusal and settlement correlation. */
  attemptId?: string;
  /**
   * 'auto' steers when a turn is running and the runtime can steer, queues
   * when it can't, and prompts when idle. Default 'auto'.
   */
  delivery?: 'auto' | MessageDelivery;
  /** Keep queued input in the runtime so removeQueued can retract it, even
   * when the driver supports a native queue. Main-owned setup requests only. */
  clientQueue?: true;
  /** Main-only held Restart admission: preserve its place behind input awaiting a turn start. */
  restartQueue?: true;
  /** Recheck the original sender only when Restart releases held input. */
  stillAllowed?: () => void;
  /** For agent-to-agent messages; PTY runtimes ignore it. */
  taskId?: string;
  /** Who sent the message and its text without routing, for chat to show. Never reaches the agent. */
  routed?: RoutedMessagePart[];
  /** Action-owned client queue controls and a receipt for its eventual delivery or loss. */
  actionQueue?: RuntimeActionQueue;
  /**
   * PTY only: false types the text without pressing Enter (MCP send_message
   * force_submit=false). Chat runtimes always send.
   */
  submit?: boolean;
}

/** A message a turn carried: what started it, or a steer that joined it. */
export interface TurnInput {
  messageId: string;
  source: MessageSource;
}

export interface RuntimeSendResult {
  /** How the message was actually delivered. PTY runtimes always report 'prompt'. */
  delivery: MessageDelivery;
  messageId?: string;
}

/**
 * Extra data for a permission answer. Claude can attach a message to a denial
 * (what to do instead) and an edited input to an approval (e.g. a revised plan
 * for ExitPlanMode). Drivers that can't carry them ignore them.
 */
export interface PermissionResponseExtras {
  message?: string;
  updatedInput?: unknown;
}

export interface RuntimeExitInfo {
  reason: SessionEndReason;
  exitCode: number;
}

/** Transcript slice for MCP read_output, Annex replay and the renderer's initial load. */
export interface RuntimeTranscriptSlice {
  kind: AgentRuntimeKind;
  /** Chat runtimes return events (`tail` counts events); PTY runtimes return the terminal buffer tail (`tail` counts lines). */
  events?: ChatEvent[];
  text?: string;
  /** Sequence number of the last event returned (chat only), for incremental reads. */
  lastSeq?: number;
}

/** A ranged read for a chat page (#4449); see `readChatTranscriptPage`. */
export interface RuntimeTranscriptPageOptions {
  /** Omitted means the most recently started or resumed session. */
  sessionId?: string;
  /** Only events with a smaller seq (after `shown`). Omitted means the newest. */
  beforeSeq?: number;
  /** The newest `limit + 1` eligible events are returned, so a caller can tell there are more. */
  limit: number;
  /** An event as the page shows it, or null when it isn't shown. Must depend on that event alone. */
  shown?: (event: ChatEvent) => ChatEvent | null;
  /** A live session's page: also fold the whole session, and return every older row sent as queued. */
  whole?: boolean;
}

export interface RuntimeTranscriptPage {
  /** The session read, or null when there is none. */
  sessionId: string | null;
  /** The seq of the session's last event, before `shown`; undefined when it has none. */
  lastSeq: number | undefined;
  /**
   * In file order. With `whole`, every eligible row sent as queued that is
   * older than the rest comes first; then the newest `limit + 1` eligible events.
   */
  events: ChatEvent[];
  /** With `whole`: the whole session's pending requests, controls and slash commands. */
  fold?: ChatSessionFold;
}

/** Bounded snapshot explaining why a chat runtime counts as having pending work (#4727). */
export interface ChatPendingWorkDiagnostic {
  state: ChatSessionState;
  hasTurnId: boolean;
  draining: boolean;
  queuedCount: number;
  pendingTurnsCount: number;
  /** Unresolved/uncertain dispatches keeping the session non-idle (#5187). */
  uncertainCount?: number;
  /** True when a queued item is currently being dispatched (#5187). */
  pendingDispatch?: boolean;
  /** True when authority-dependent causal work is held after an ambiguous send (#5187). */
  authorityHeld?: boolean;
  driverId: string;
}

/** A bounded, undispatched message captured from a chat runtime queue before sleep (#4765). */
export interface PreservedQueuedMessage {
  messageId: string;
  source: MessageSource;
  queuedAt: number;
  text: string;
}

/** Read-only snapshot of unsettled approvals, questions, and queued messages in a live runtime (#4765). */
/** Local, read-only pending cards for one live session; no transcript history. */
export interface ChatPendingAsksSnapshot {
  runId: string;
  sessionId: string;
  permissions: (ChatEventDataMap['permission_request'] & { ts: number; turnId?: string })[];
  questions: (ChatEventDataMap['question'] & { ts: number; turnId?: string })[];
}

export interface RuntimePendingSnapshot {
  pendingPermissionIds: string[];
  pendingQuestionIds: string[];
  queuedMessages: PreservedQueuedMessage[];
  hasActiveTurn: boolean;
  /** Number of currently running/in-flight tool calls (#4766). */
  inFlightToolCount?: number;
}

/** Freeze handle that serializes client-queue mutations across stop preservation (#4765). */
export interface QueueStopFreezeHandle {
  snapshot(): RuntimePendingSnapshot;
  /** Release the freeze. When `discard` is false, restores live queue draining if still running. */
  release(discard?: boolean): void;
}

/** Main-only handle for queued input and its metadata, transferred without reconstruction. */
export interface ChatRestartCustody {
  readonly hadOriginInput?: boolean;
  readonly restoredMessageIds: readonly string[];
  readonly restoredTaskIds: readonly string[];
  /** Preparing input proven not submitted; the sender retains it for an explicit retry. */
  readonly provenUnsentMessageIds?: readonly string[];
  readonly provenUnsentTaskIds?: readonly string[];
  readonly unknownMessageIds: readonly string[];
  readonly unknownTaskIds: readonly string[];
  readonly withdrawnApprovalCount: number;
}

/** Facts for this exact source process, retained through runtime retirement. */
export interface RestartSourceFacts {
  exitProven: boolean;
  stopHandleAvailable: boolean;
  noHandleLeft: boolean;
}

/** Live evidence used by the Dispatcher's quiet-progress notice. */
export interface RestartNoticeSnapshot {
  turnLive: boolean;
  lastRealProgressAt: number | null;
  toolOrHelperRunning: boolean;
  personVisibleRequestWaiting: boolean;
  messagesWaiting: number;
}

export interface AgentRuntime {
  readonly kind: AgentRuntimeKind;
  readonly agentId: string;

  /** True while a live process backs this runtime. */
  isRunning(): boolean;
  /** Main-only read witness for this exact session and installation ownership. Absence denies observation. */
  captureObservationWitness?(): (() => boolean) | undefined;
  /**
   * True while the runtime is replacing its session (chat clearContext): no
   * process backs it for a moment, but it still runs the agent. Chat only.
   */
  isSwappingSession?(): boolean;
  /** Coarse state for status badges; chat runtimes derive it from events. */
  getState(): ChatSessionState;
  /**
   * The state for deciding whether the turn finished, where it can be unknown.
   * Runtimes that always know leave it out. Terminal only.
   */
  getTurnState?(): ChatSessionState | 'unknown';
  /**
   * Work not yet reflected by the coarse state, including accepted messages and queued turns.
   * `heldQueue: false` leaves out messages the runtime still holds unsent (#4703).
   */
  hasPendingWork?(options?: { heldQueue?: boolean }): boolean;
  /** Bounded pending-work counters for update-gate diagnostics; no agent ids or text (#4727). */
  getPendingWorkDiagnostic?(): ChatPendingWorkDiagnostic;
  /** Read-only snapshot of pending approvals, questions, and queued messages for safe sleep/move (#4765). */
  getPendingSnapshot?(): RuntimePendingSnapshot;
  /** Complete identifier-only membership, independent of the bounded display snapshot. */
  hasQueuedMessage?(messageId: string): boolean;
  getPendingAsks?(): ChatPendingAsksSnapshot | undefined;
  getRequestRunId?(): string;
  /**
   * The messages a turn carried (what started it, and steers that joined it), the
   * current turn when no id is given. Read-only; chat runtimes keep the last few turns.
   */
  getTurnInputs?(turnId?: string): readonly TurnInput[];
  /** The sources of the messages the running turn carries; empty between turns or when unknown. */
  getCurrentTurnSources?(): ReadonlySet<MessageSource>;
  /** Freeze client-queue enqueues and drains across stop preservation so queued work is neither lost nor double-replayed (#4765). */
  freezeQueueForStop?(): QueueStopFreezeHandle;
  /** Whether this runtime has accepted input or started a turn since launch, including direct MCP/Annex input. */
  hasReceivedInput?(): boolean;
  /** Clubhouse chat session identity, used to reject stale remote commands. */
  getSessionId?(): string;
  /** When the running turn started (ms), or null between turns. Chat runtimes only. */
  getTurnStartedAt?(): number | null;
  /** Latest live activity timestamp (epoch ms) for this runtime, or null if none recorded. */
  getLastActivity?(): number | null;
  /** What the provider reported the current session offers the model (#2855). Chat runtimes only. */
  getProviderReport?(): ProviderSessionReport;
  /** Passive bounded display facts; no transcript read or provider probe. */
  getDetailsEvidence?(): import('./details-evidence').ChatDetailsEvidence | undefined;
  /** Opaque display-only driver-open identity, independent of grants/nonces. */
  getDisplayRunId?(): string | undefined;

  /** Deliver user, mission, MCP, shoulder-tap, group-project or Annex text. */
  sendMessage(content: string | ContentBlock[], opts: RuntimeSendOptions): Promise<RuntimeSendResult>;
  /** Cancel the running turn. Chat keeps the session; PTY sends the provider's interrupt key. */
  interrupt(): Promise<void>;
  /** End the process. Chat sessions remain resumable by native session id. */
  stop(opts?: { graceful?: boolean; throwOnFailure?: boolean }): Promise<void>;
  /** Start a fresh context (Claude /clear, a new Codex thread, a new ACP session). */
  clearContext(assertAuthorized?: () => void): Promise<void>;
  /** Detach only proven-unsent input under a persistent runtime hold. */
  takeQueueForRestart?(options: {
    assertAuthorized?: () => void;
    /** Never withdraw a person's pending permission or question. */
    automatic?: boolean;
    /** Proven work-stall recovery may settle unacknowledged pending dispatch/input with no live turn. */
    allowStalledPending?: boolean;
  }): Promise<ChatRestartCustody>;
  /** Install custody and its ownership fence before a new provider can emit events; transfer exactly once. */
  restoreQueueAfterRestart?(custody: ChatRestartCustody): Promise<void>;
  ownsRestartQueue?(custody: ChatRestartCustody): boolean;
  /** Retain the resumed session input guard even when its held queue has ended. */
  prepareRestartResume?(hadOriginInput: boolean): void;
  endHeldQueueForRestart?(custody: ChatRestartCustody): Promise<{ notSentMessageIds: readonly string[]; notSentTaskIds: readonly string[] }>;
  getRestartSourceFacts?(): RestartSourceFacts;
  authorizeRestartQueueWithoutExit?(custody: ChatRestartCustody, assertAuthorized: () => void): void;
  combineRestartQueues?(custodies: readonly ChatRestartCustody[]): ChatRestartCustody;
  reclaimQueueAfterRestart?(custody: ChatRestartCustody): Promise<void>;
  restoreTakenQueueAfterRestartDecline?(custody: ChatRestartCustody): void;
  getRestartNoticeSnapshot?(): RestartNoticeSnapshot;
  /** Failed candidate cleanup returns held queued input before another driver is tried. */
  abandon?(): Promise<ChatRestartCustody | undefined>;
  /** Strict restart-only stop: false means the old process must still be treated as live. */
  stopForRestart?(): Promise<{ exitConfirmed: boolean }>;
  /** Hold unsent work for explicit recovery; does not interrupt or settle input in flight. */
  setRecoveryHold?(held: boolean): void;
  /** Write a Clubhouse notice into the conversation (#3240). Chat runtimes only. */
  addNotice?(notice: ChatEventDataMap['notice']): Promise<void>;
  /**
   * Queue or update a bounded call-end summary, redacted full transcript,
   * open Controller request IDs, unspoken updates, and saved transcript pointer.
   * Sends nothing; context accompanies the next eligible person's message.
   */
  addVoiceCallContext?(
    call: {
      callId: string;
      summary?: string;
      page?: string;
      transcript?: string;
      openRequestIds?: string[];
      unspokenUpdates?: string[];
    },
    updateOnly?: boolean,
  ): void;
  /** Submit compaction; optional main-process authority check is never supplied by wire input. ACP chat remains unsupported. */
  compact(assertAuthorized?: () => void): Promise<void>;

  /**
   * Answer a pending permission request with one of its option ids. PTY
   * runtimes resolve the hook-driven permission queue, whose only options are
   * 'allow' and 'deny'; any other id is treated as 'deny'.
   */
  respondPermission(requestId: string, optionId: string, extras?: PermissionResponseExtras): Promise<void>;
  /** Answer a pending question, keyed by question id. */
  answerQuestion(requestId: string, answers: ChatQuestionAnswers): Promise<void>;
  /**
   * Close a pending question without answering it, for a run with nobody to ask.
   * Written as `question_resolved` with `cancelled: true`; with a driver that
   * can't decline, it is answered with no answers instead. Chat runtimes only.
   */
  declineQuestion?(requestId: string, reason?: string): Promise<void>;
  /** True while a question is waiting for an answer. Chat runtimes only. */
  hasPendingQuestion?(requestId: string): boolean;
  /** Current unsettled approval options; excludes responses already in flight. */
  getPendingPermissionOptions?(requestId: string): readonly PermissionOption[] | undefined;
  /**
   * Hand a question that went to the parent orchestrator to the user instead
   * (#2366), with `notice` saying why. False when it isn't a routed question
   * that is still open. Chat runtimes only.
   */
  escalateQuestion?(requestId: string, notice: string): Promise<boolean>;
  /**
   * Drop messages from the runtime's own queue by message id, or all of them
   * when `messageIds` is omitted, so they're never delivered. Returns the ids
   * it removed: one already sent, or held by a CLI that queues natively,
   * isn't. Chat runtimes only.
   */
  removeQueued?(messageIds?: readonly string[]): Promise<string[]>;
  /** Last published queue state and its session-local event sequence. */
  getQueueState?(): { queuedMessageIds: string[]; queueStateSeq: number; queueRemovalSupported: boolean };

  /** Read the transcript; `afterSeq` returns only newer chat events of the current session. */
  readTranscript(opts?: { tail?: number; afterSeq?: number; passive?: boolean }): Promise<RuntimeTranscriptSlice>;
  /** Part of the current session for a chat page, without reading all of it (#4449). Chat runtimes only. */
  readTranscriptPage?(opts: Omit<RuntimeTranscriptPageOptions, 'sessionId'>): Promise<RuntimeTranscriptPage>;
  /** The current session's pending requests, controls and slash commands, without reading all of it. Chat runtimes only. */
  readSessionFold?(): Promise<ChatSessionFold>;
  /** The first event with this seq, when `sessionId` is the current session's (#4449). Chat runtimes only. */
  readTranscriptEvent?(sessionId: string, seq: number): Promise<ChatEvent | undefined>;

  /** The CLI's own session id, for resume (PTY runtimes read it from the terminal when the provider prints one). */
  getNativeSessionId(): string | undefined;
  /**
   * The CLI's own output folder for the current session (Copilot's
   * session-state dir), by name only, when the provider has one (#2422).
   * Chat runtimes only.
   */
  getSessionOutputDir?(): string | undefined;

  /**
   * Push notifications, each returning an unsubscribe function. PTY runtimes
   * report only liveness changes ('sleeping' on exit); terminal status detail
   * still arrives through hooks.
   */
  onStateChange(listener: (state: ChatSessionState) => void): () => void;
  onExit(listener: (info: RuntimeExitInfo) => void): () => void;
  /** Every stamped event for this agent (chat runtimes only; the global bus carries all agents). */
  onEvent?(listener: (event: ChatEvent) => void): () => void;

  /** Chat-only controls; undefined on PTY runtimes. */
  setLevel?(level: PermissionLevel): Promise<void>;
  setModel?(modelId: string, effort?: string | null): Promise<void>;
  /** Effort only, for a session with no model choice (ChatDriverSession.setEffort). */
  setEffort?(effort: string | null): Promise<void>;
  /** Capability record of the active chat driver; undefined on PTY runtimes. */
  getCapabilities?(): ChatCapabilities | undefined;
  /**
   * The current session's events that set its capabilities, level, model
   * pickers and slash commands, in order: what a cut history page may leave
   * out. Bounded; empty before a session opens.
   */
  getSessionControlEvents?(): ChatEvent[];
}

// ── ChatDriver ──────────────────────────────────────────────────────────────

/** An MCP server's HTTP endpoint; see ChatDriverStartOptions.mcpHttpEndpoints. */
export interface McpHttpEndpoint {
  url: string;
  /** Header name → name of the env var (in ChatDriverStartOptions.env) holding its value. */
  headersFromEnv?: Record<string, string>;
}

export interface ChatDriverStartOptions extends ExecutionPolicy {
  agentId: string;
  /** Orchestrator id, e.g. 'claude-code'. */
  provider: string;
  cwd: string;
  /** The user's own installed CLI. Drivers never use a bundled binary. */
  binaryPath: string;
  env?: Record<string, string>;
  /** Shell command prefix from project settings, applied the same way as for PTY agents. */
  commandPrefix?: string;
  model?: string;
  effort?: string;
  /** The agent's context choice (#2660), already checked against this model. Read at start and at resume. */
  contextWindow?: string;
  level: PermissionLevel;
  systemPrompt?: string;
  /**
   * Continue this native session instead of starting a new one. Clubhouse's
   * transcript already holds the history, so a driver whose resume replays it
   * must swallow the replayed updates rather than re-emit them as new events.
   */
  resumeNativeSessionId?: string;
  /**
   * Continue the most recent native session in `cwd`, when no id is known (a
   * headless run's `--continue`). Never with `resumeNativeSessionId`. Only a
   * driver with `supportsContinueLatest` honours it; the others ignore it.
   */
  continueLatest?: boolean;
  /** MCP servers to attach, keyed by name (the Clubhouse bridge plus project servers). */
  mcpServers?: Record<string, unknown>;
  /**
   * HTTP endpoints serving the same server as a stdio entry in `mcpServers`,
   * keyed by that entry's name. A driver whose agent takes HTTP MCP servers
   * (Copilot) sends the endpoint
   * instead of the stdio command. Header values are named by env var and
   * resolved from `env`, so secrets such as the agent's nonce stay out of
   * this object (#2240).
   */
  mcpHttpEndpoints?: Record<string, McpHttpEndpoint>;
  /**
   * Clubhouse MCP tools, by bare name (`start_work`), the CLI runs without its
   * own permission check. Only the Dispatcher chat gets any (#3578); Clubhouse's
   * grant check still runs on every call. Drivers whose CLI has no such rule ignore it.
   */
  preapprovedClubhouseTools?: readonly string[];
  /**
   * Tool rules in the CLI's own syntax, as a headless run's `allowedTools` and
   * `disallowedTools` (#5455). Only Claude's chat drivers forward them so
   * far; the others ignore them. That is not always what headless does:
   * Antigravity's headless command turns its full no-tools list into deny rules
   * and refuses any other `disallowedTools` (providers/headless-to-chat-gaps.ts).
   */
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
  /**
   * False: the CLI saves no session for this run, so it can't be resumed later.
   * Unset or true: saved as usual. Only a driver with
   * `supportsNoSessionPersistence` honours it; the others ignore it.
   */
  persistSession?: boolean;
  /**
   * Offer the model every tool on every request instead of behind the CLI's
   * tool search, up to the driver's ceiling (Copilot: 120 tools in all; above
   * it the driver hides Clubhouse tools outside the Dispatcher's core set until
   * the session fits, #3641). Only the Dispatcher's two agents get it (#3615).
   * Drivers whose CLI has no tool search ignore it.
   */
  loadAllTools?: boolean;
  /**
   * Provider-specific extra CLI args (e.g. Copilot --agent / --source).
   * Best-effort: drivers whose transport can't pass CLI args (the Claude Agent
   * SDK) ignore them and should log that they did.
   */
  extraArgs?: string[];
  /**
   * Aborted when the start is cancelled (the agent was killed or a newer
   * start replaced this one). Drivers should close their CLI right away; the
   * runtime stops waiting either way and closes a session that arrives late.
   */
  signal?: AbortSignal;
}

/** Timings of one native session load, whether it resumed, failed or stalled. No ids, no content. */
export interface ChatResumeTiming {
  /** Load request to its answer, or to giving up. */
  loadMs: number;
  /** Load request to the first replayed update; absent when the answer came first, or nothing came. */
  firstReplyMs?: number;
}

/** Bytes for an image asset a driver referenced, or why there are none. */
export type ChatMediaAssetResult = { ok: true; bytes: Uint8Array; reason?: undefined } | { ok: false; bytes?: undefined; reason: string };

/**
 * Stage at which a provider or driver proved a send attempt was NOT admitted:
 * - `'before_write'`: adapter-local validation, media prep, closed/unwritable
 *   transport, or fence failure before any bytes left the process.
 * - `'rpc_pre_admission'`: a request-ID-correlated protocol error with a
 *   guaranteed pre-admission contract (Codex JSON-RPC -32700..-32602 and
 *   stale `expectedTurnId` steer rejections).
 */
export type ChatNonAdmissionStage = 'before_write' | 'rpc_pre_admission';

export type ChatNonAdmissionCode =
  | 'before_input_refused'
  | 'session_not_open'
  | 'transport_not_writable'
  | 'invalid_image'
  | 'invalid_prompt'
  | 'invalid_command'
  | 'command_busy'
  | 'command_hidden'
  | 'model_not_ready'
  | 'turn_not_steerable'
  | 'no_active_turn'
  | 'request_aborted'
  | 'rpc_parse_error'
  | 'rpc_invalid_request'
  | 'rpc_method_not_found'
  | 'rpc_invalid_params'
  | 'stale_expected_turn';

export interface ChatNonAdmissionOptions {
  stage: ChatNonAdmissionStage;
  code: ChatNonAdmissionCode;
  attemptId?: string;
  rpcCode?: number;
  cause?: unknown;
}

/**
 * Attempt-scoped controls passed by the chat runtime to a driver send call.
 * `onHandoffEntered` MUST be invoked synchronously immediately before the native
 * write/push line — never before adapter-local validation, media prep, or
 * closed-transport checks.
 */
export interface ChatDriverSendOptions {
  /** Private input identity for stream consumption receipts; never a display message id. */
  inputId?: string;
  /** Attempt identifier bound onto any typed ChatNonAdmissionError. */
  attemptId?: string;
  /**
   * Invoked synchronously immediately before bytes leave the process (native
   * stdin write, SDK queue push, or RPC send). Never called on pre-write refusal.
   */
  onHandoffEntered?: () => void;
  /**
   * Invoked when the driver handled the input purely locally without writing
   * anything to the provider (e.g. Copilot hidden/busy slash commands).
   */
  onLocalOnly?: (code: 'command_hidden' | 'command_busy') => void;
}

/**
 * Typed, attempt-bound proof that a send attempt was definitely NOT admitted
 * by the provider (safe to report as "not sent" and continue the session).
 * Unclassified errors, timeouts, disconnects, and post-write failures MUST NOT
 * use this error and remain ambiguous ("Delivery unknown").
 */
export class ChatNonAdmissionError extends Error {
  readonly stage: ChatNonAdmissionStage;
  readonly code: ChatNonAdmissionCode;
  readonly attemptId?: string;
  readonly rpcCode?: number;
  readonly cause?: unknown;

  constructor(message: string, opts: ChatNonAdmissionOptions) {
    super(message);
    this.name = 'ChatNonAdmissionError';
    this.stage = opts.stage;
    this.code = opts.code;
    if (opts.attemptId !== undefined) this.attemptId = opts.attemptId;
    if (opts.rpcCode !== undefined) this.rpcCode = opts.rpcCode;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

/**
 * True when `err` is a typed ChatNonAdmissionError. When `attemptId` is given,
 * requires an exact attemptId match so foreign or untagged errors never satisfy
 * an attempt-bound refusal check.
 */
export function isChatNonAdmissionError(err: unknown, attemptId?: string): err is ChatNonAdmissionError {
  if (!(err instanceof ChatNonAdmissionError)) return false;
  return attemptId === undefined ? true : err.attemptId === attemptId;
}

/** Main-process submission ownership; never serialized as a delivery result. */
export interface ChatSendReceipt {
  delivery: MessageDelivery;
  /** Absent for an operation (steer/compact) which does not start a turn. */
  nativeTurn?: { id: string; completed: boolean };
}

/** Main-only evidence of the complete inputs consumed by one provider turn. */
export interface ChatTurnInputReceipt {
  turnId: string;
  /** Undefined means the provider supplied incomplete or invalid evidence. */
  inputIds?: readonly string[];
  /** Explicit contradictory or unusable evidence, distinct from no receipt yet. */
  invalid?: boolean;
  /** The evidence conflicts with input identity already established for this session. */
  contradiction?: boolean;
}

export interface ChatDriverSession {
  /**
   * Values known at start. Either may change later: the driver then emits a
   * `session_info` event (e.g. Claude stream-json sends system/init only after
   * the first prompt), and the runtime treats that event as authoritative.
   */
  readonly nativeSessionId: string | undefined;
  readonly capabilities: ChatCapabilities;
  /** How long loading the requested native session took, when the driver times it. */
  readonly resumeTiming?: ChatResumeTiming;
  /**
   * Set when a resume was asked for and the driver started a fresh session
   * instead: the session was gone, or it didn't reopen in time. For telemetry
   * (#2305); a driver that never falls back leaves it unset.
   */
  readonly resumeFallback?: 'not_found' | 'stalled';
  /**
   * Native protocol translated into contract events, in order. The chat
   * runtime stamps envelopes (agentId, sessionId, seq, ts) and may synthesize
   * lifecycle events (session_state, turn_started/turn_ended) when a driver
   * doesn't report them. The iterable ends when the process exits.
   */
  readonly events: AsyncIterable<ChatEventDraft>;
  /**
   * Why the provider asked, exactly as it said, while the request is open.
   * The event carries a shortened copy for display. Never written anywhere.
   */
  permissionReasonText?(requestId: string): string | undefined;

  /**
   * Send content. Returns how it was delivered (a driver without steer reports 'queued' or 'prompt').
   * The optional main-owned fence runs after preparation awaits, immediately before native input acceptance.
   * It is scoped to this submission and is never retained after acceptance.
   */
  send(content: ContentBlock[], delivery: MessageDelivery, beforeInput?: () => void, options?: ChatDriverSendOptions): Promise<MessageDelivery>;
  /**
   * When available, identifies the native operation instead of assuming one
   * new turn per prompt. Notifications may precede this receipt, and multiple
   * submissions may share a turn. A resolved receipt still reports delivery
   * even if this session was replaced while the provider was answering.
   */
  sendWithReceipt?(content: ContentBlock[], delivery: MessageDelivery, beforeInput?: () => void, options?: ChatDriverSendOptions): Promise<ChatSendReceipt>;
  /** Consumption receipts arrive in stream order; registration replays retained receipts. */
  onTurnInputReceipt?(listener: (receipt: ChatTurnInputReceipt) => void): () => void;
  /**
   * True once the transport has ended or is ending (the process exited, the
   * stream closed), so nothing more can reach the provider. In-process only,
   * never written anywhere. The runtime then holds its own queue for the
   * session's end instead of dispatching into it. Absent: assumed open.
   */
  isClosed?(): boolean;
  interrupt(): Promise<void>;
  respondPermission(requestId: string, optionId: string, extras?: PermissionResponseExtras): Promise<void>;
  answerQuestion(requestId: string, answers: ChatQuestionAnswers): Promise<void>;
  /**
   * Tell the provider nobody will answer this question. `reason` reaches the
   * model where the provider has a place for it. Absent: the driver can't.
   */
  declineQuestion?(requestId: string, reason?: string): Promise<void>;
  /** A driver resolves with a level when its provider reports another one is in effect than was asked for. */
  setLevel(level: PermissionLevel): Promise<PermissionLevel | void>;
  /**
   * Effort is applied according to `capabilities.effortSwitch`; with 'restart' it takes effect on the next start.
   * Omitted keeps the current effort; null returns it to the provider's default (`capabilities.effortDefault`).
   */
  setModel(modelId: string, effort?: string | null): Promise<void>;
  /**
   * Change only the effort, for a session that offers effort but no model
   * choice (`model` null, no models), where setModel has no model id to take.
   * Absent: the driver changes effort only with setModel. null returns it to
   * the provider's default where `capabilities.effortDefault` says it can.
   */
  setEffort?(effort: string | null): Promise<void>;
  compact(): Promise<void>;
  /**
   * Bytes for a ChatImage `assetId` from this session's own native store
   * (Copilot binary tool results, #2421). Absent when the driver has none.
   */
  resolveMediaAsset?(assetId: string): Promise<ChatMediaAssetResult>;
  /** Stop the CLI process. Resolves when it has exited. */
  close(): Promise<void>;
  /** Positive child-exit observation; stream closure alone is insufficient. */
  hasExited?(): boolean;
  /** Restart-only proof. Absent support is never evidence of process exit. */
  stopForRestart?(): Promise<{ exitConfirmed: boolean }>;
}

export interface ChatDriverProbe {
  cliVersion?: string;
  /** True when the CLI completed its handshake without a login and sent no model request. */
  handshakeOk: boolean;
  capabilities: ChatCapabilities;
  error?: string;
  /** Bounded probe failure category; safe to export without the error text. */
  errorCode?: 'spawn_failed' | 'process_exited' | 'rpc_timeout' | 'protocol_error' | 'unknown';
  /**
   * True when the CLI reports no usable login (Claude initialize account,
   * Codex account/read, ACP auth methods). The handshake itself can still
   * succeed. Clubhouse then opens the agent in the terminal so the user can
   * log in with the CLI's own flow.
   */
  needsLogin?: boolean;
  /** How to log in, in the CLI's words, e.g. "Run copilot login". */
  loginHint?: string;
  /**
   * True when the version lookup failed in a way that may pass (a timeout,
   * a slow first launch): the probe isn't cached, so the next start retries
   * it rather than skipping the version policy until the binary changes.
   */
  versionTransient?: boolean;
}

export interface ChatDriver {
  readonly id: ChatDriverId;
  readonly provider: string;
  /**
   * Only used when chosen for its provider (ProviderRuntimeSetting.driver):
   * never the provider's default, and never a fallback from another driver.
   */
  readonly optIn?: boolean;
  /**
   * Its sessions apply `allowedTools` and `disallowedTools`. Unset: they are
   * ignored, so a caller that depends on them must not use this driver.
   */
  readonly supportsToolRules?: boolean;
  /**
   * Its sessions honour `persistSession: false`. Unset: they are saved anyway,
   * so a caller that depends on it must not use this driver.
   */
  readonly supportsNoSessionPersistence?: boolean;
  /**
   * Its sessions honour `continueLatest`. Unset: they start a new session, so a
   * caller that depends on it must not use this driver.
   */
  readonly supportsContinueLatest?: boolean;
  /**
   * Zero-token handshake used for availability checks, fallback decisions and
   * the nightly smoke test. `commandPrefix` launches the CLI the same way
   * start() will.
   */
  probe(binaryPath: string, env?: Record<string, string>, opts?: { commandPrefix?: string }): Promise<ChatDriverProbe>;
  start(opts: ChatDriverStartOptions): Promise<ChatDriverSession>;
}

// ── Settings ────────────────────────────────────────────────────────────────

/** What the renderer needs to choose an agent's view. */
export interface ChatAgentRuntimeInfo {
  /**
   * The agent uses the chat runtime: chat runs it now, a chat start is in
   * progress, or (when asked with `starting`) it is waking into chat (#2206).
   */
  chat: boolean;
  /**
   * A chat runtime is running the agent right now. Absent from older answers,
   * where `chat` meant the same thing.
   */
  live?: boolean;
  /** A chat driver is registered for the agent's provider, so it can switch to chat. */
  chatAvailable: boolean;
  /**
   * The running session as main knows it, when `live`: what a history page
   * cut after the session's start leaves out (capabilities, level, pickers,
   * slash commands). Only for the session it names.
   */
  session?: ChatRuntimeSessionMeta;
}

/** A live local session's facts from main, for a history page that doesn't reach its start. */
export interface ChatRuntimeSessionMeta {
  sessionId: string;
  capabilities: ChatCapabilities | null;
  level: PermissionLevel | null;
  levelNames: Partial<Record<PermissionLevel, string>>;
  model: string | null;
  models: ChatModelOption[];
  efforts: string[];
  commands: AvailableCommand[];
}

export type AgentRuntimeMode = 'chat' | 'terminal';

export interface ProviderRuntimeSetting {
  mode: AgentRuntimeMode;
  /** Chat transport when a provider has more than one (Claude: agent SDK or stream-json). */
  driver?: ChatDriverId;
}

/**
 * Per-provider runtime preference, keyed by orchestrator id. Only consulted
 * when the experimental Chat flag is on; a missing entry means the provider's
 * default. Durable agents can override `mode` individually.
 */
export type ChatRuntimeSettings = Record<string, ProviderRuntimeSetting>;

/** A point-in-time handshake check; never session/auth/model readiness. */
export interface ChatHandshakeRetryResult {
  status: 'passed' | 'failed' | 'login_required' | 'policy_blocked' | 'cannot_probe' | 'stale';
  message: string;
  driver?: ChatDriverId;
  cliVersion?: string;
  /** Opaque identity for this check only. It confers no authority or readiness. */
  contextId?: string;
}

/** A stale/competing answer must never be acknowledged as applied. */
export class PendingChatRequestError extends Error {
  constructor() { super('This request was already answered or has ended.'); this.name = 'PendingChatRequestError'; }
}
