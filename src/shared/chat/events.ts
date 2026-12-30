/**
 * Chat event contract: the normalized event model every chat driver emits.
 *
 * Drivers (Claude Agent SDK, Codex app-server, Copilot SDK)
 * translate their native protocol into these events in the main process. The
 * main process stamps the envelope, appends it to the agent's transcript and
 * publishes it on the chat event bus; the renderer, Annex and telemetry are
 * consumers. Event names follow the Agent Client Protocol's `session/update`
 * vocabulary where one exists.
 *
 * Contract rules:
 * - Additive changes only within a major `v`. Consumers must ignore unknown
 *   event types and unknown fields.
 * - `seq` is strictly increasing per chat session, starting at 1, and is the
 *   only ordering consumers should rely on.
 * - Turn-scoped events carry `turnId`; session-scoped events don't. `turnId`
 *   and `sessionId` are Clubhouse's ids. A driver that needs the provider's own
 *   turn id (e.g. Codex `turn/steer` takes `expectedTurnId`) keeps it itself and
 *   may report it as `turn_started.data.nativeTurnId`.
 *
 * See docs/structured-chat-research.md §7 for the design.
 */

import type { SentArtifactComment } from '../agent-artifact-types';
import type { ChatCapabilities, ChatDriverId, PermissionLevel } from './capabilities';
import type { ActionChatSummary } from '../actions/types';

/** Contract major version, carried on every envelope. Structured mode's model was v1. */
export const CHAT_CONTRACT_VERSION = 2 as const;

/** Every event type in the contract. Keep in sync with {@link ChatEventDataMap}. */
export const CHAT_EVENT_TYPES = [
  // Session lifecycle
  'session_started',
  'session_info',
  'session_state',
  'session_ended',
  // Turn lifecycle
  'turn_started',
  'turn_ended',
  // Messages
  'user_message',
  'queue_removed',
  'queue_state',
  'agent_message_chunk',
  'agent_message',
  'agent_thought_chunk',
  'agent_thought',
  // Tools
  'tool_call',
  'tool_call_update',
  // Human in the loop
  'permission_request',
  'permission_resolved',
  'question',
  'question_resolved',
  // Planning and delegation
  'plan',
  'plan_document',
  'subagent',
  // Accounting and configuration
  'usage',
  'mode_changed',
  'model_changed',
  'commands_available',
  // Workspace
  'workspace_changed',
  // Diagnostics
  'notice',
  'error',
  'protocol_unknown',
] as const;

export type ChatEventType = (typeof CHAT_EVENT_TYPES)[number];

// ── Shared value types ──────────────────────────────────────────────────────

/**
 * Where a user message came from. Chat renders all of them; telemetry tags them.
 *
 * - user: typed in the composer
 * - mission: the agent's initial mission
 * - mcp: Clubhouse MCP send_message / send_file from another agent
 * - shoulder_tap: legacy transcript source (no longer emitted)
 * - group_project: group-project notice / inject
 * - annex: a remote Annex client
 * - system: Clubhouse itself (e.g. "continued from terminal" context)
 * - action: an Action step (#2918)
 * - voice: spoken to the Dispatcher in experimental voice chat. Shown as the
 *   person's own words, but never 'user': nothing that checks for a typed
 *   message, and no approval, accepts it.
 */
export const MESSAGE_SOURCES = ['user', 'mission', 'mcp', 'shoulder_tap', 'group_project', 'annex', 'system', 'action', 'voice'] as const;
export type MessageSource = (typeof MESSAGE_SOURCES)[number];

/** The agent that sent a message. The name is its name at the time, for when the agent is gone. */
export interface MessageSender {
  agentId?: string;
  name: string;
}

/** Host-supplied display metadata for one routed message. */
export interface RoutedMessagePart {
  artifactComment?: SentArtifactComment;
  sender?: MessageSender;
  /** Clubhouse wrote it itself (a helper notice). */
  fromClubhouse?: boolean;
  text: string;
}

/** How a message reached the agent. */
export type MessageDelivery =
  | 'prompt'  // started a new turn
  | 'steer'   // joined the running turn
  | 'queued'; // held until the running turn ends

/** A runtime queue transition's status. `delivery_unknown` is terminal: nothing later moves the message back. */
export const QUEUE_TRANSITION_STATUSES = ['queued', 'dispatching', 'delivered', 'failed', 'removed', 'delivery_unknown'] as const;
export type QueueTransitionStatus = (typeof QUEUE_TRANSITION_STATUSES)[number];
/** The statuses peers before #5187 accept. Anything sent over Annex is one of these. */
export const LEGACY_QUEUE_TRANSITION_STATUSES = ['queued', 'dispatching', 'delivered', 'failed', 'removed'] as const;
/** Why a transition has its status. Additive; `delivery_unknown` marks a `failed` that is really a terminal unknown. */
export type QueueTransitionReason = 'delivery_unknown';

export type ContentBlock =
  | {
      type: 'text';
      text: string;
      /** Model context only: never persisted or published as a chat bubble. */
      contextOnly?: true;
    }
  /**
   * `mediaRef`, `width` and `height` are added when a user's image is
   * echoed: the runtime stores a copy in the agent's media folder so remote
   * clients can read it by reference (Annex never sends them `path` or `data`).
   * `name` on an attached image or file is the name the user attached it
   * under (a pasted image's file is saved under a random one); older
   * transcripts don't have it.
   */
  | { type: 'image'; mimeType: string; data?: string; path?: string; uri?: string; mediaRef?: string; width?: number; height?: number; name?: string }
  | { type: 'resource'; uri: string; mimeType?: string; text?: string }
  | { type: 'file'; path: string; name?: string; attachment?: import('./file-attachments').ChatFileAttachment };

/** ACP tool kinds. Drivers map native tool names onto these for icons and grouping. */
export type ToolKind =
  | 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute'
  | 'think' | 'fetch' | 'switch_mode' | 'other';

export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled';

export interface ToolCallLocation {
  path: string;
  line?: number;
}

export type ToolCallContent =
  | { type: 'text'; text: string }
  | {
      type: 'diff';
      path: string;
      /** Absent for a new file. */
      oldText?: string;
      /** Absent for a deleted file. */
      newText?: string;
      /** Unified diff when the provider sends one (Codex, Copilot); renderers may prefer it. */
      unifiedDiff?: string;
    }
  | {
      type: 'terminal';
      command?: string;
      cwd?: string;
      output: string;
      exitCode?: number;
    };

/**
 * An image a tool returned or produced (experimental rich chat content):
 * Claude tool-result image blocks, Codex imageGeneration / imageView / MCP
 * images, ACP image content. Drivers send base64 `data` or a `sourcePath`;
 * the runtime stores the bytes as a file under the agent's media folder and
 * replaces them with `mediaRef` before the event is written or published, so
 * transcripts never hold image bytes. With the flag off the runtime drops
 * `media` altogether.
 */
export interface ChatImage {
  type: 'image';
  mimeType: string;
  /** `<sha256>.<ext>` in the agent's media folder; read it back over IPC. */
  mediaRef?: string;
  width?: number;
  height?: number;
  /** The file the image came from, when it came from disk (Codex imageView). */
  sourcePath?: string;
  /** A remote image: never fetched until the user asks. */
  uri?: string;
  /** Base64 bytes from the driver. Never written or published. */
  data?: string;
  /**
   * Only in transcripts written before the Copilot SDK driver: the
   * content-addressed asset (`sha256:<hex>`) the image came from (#2421).
   */
  assetId?: string;
  /** The image couldn't be resolved or stored: chat says so instead of dropping it. */
  unavailable?: boolean;
}

/** Normalized permission option kinds. `label` keeps the provider's own wording. */
export type PermissionOptionKind =
  | 'allow_once'
  | 'allow_session'   // Codex acceptForSession
  | 'allow_always'    // persists a rule (Claude localSettings, Codex exec-policy, ACP allow_always)
  | 'reject_once'
  | 'reject_always'
  | 'cancel_turn'     // Codex cancel
  | 'other';

export interface PermissionOption {
  /** Opaque, provider-native id passed back in `AgentRuntime.respondPermission`. */
  optionId: string;
  kind: PermissionOptionKind;
  label: string;
  /** What an "always" option covers when the provider says (e.g. "npm install:*"). */
  scope?: string;
}

/**
 * Why a provider asked for permission (#4791). `summary` is a short line in
 * Clubhouse's words; `detail` is the provider's own text; `type` and `code`
 * are the provider's raw values, kept for logs.
 */
export interface PermissionReason {
  summary: string;
  detail?: string;
  type?: string;
  code?: string;
  /** The provider asks even when the agent runs with full access (a check its bypass mode keeps). */
  keptInFullAccess?: boolean;
}

/**
 * Token counts with one convention for every driver: `input` is the total
 * input, cache reads and cache writes included; `cachedInput` is the part of
 * it served from cache and `cacheWrite` the part written to it. (Anthropic
 * reports input excluding both, so the Claude driver adds them in.)
 *
 * The usage contract every adapter follows (docs/usage-attribution.md):
 * - Units are tokens as the provider counts them. Never derive a token figure
 *   from cost, context fill or a limit's utilization.
 * - `reasoning` is the part of `output` spent reasoning, not added to it.
 *   `total` is the provider's own total, when it reports one.
 * - A figure the provider did not report, or can't, is absent. Zero is only a
 *   reported zero.
 * - A turn's own figures go on `turn_ended.usage` (or a `usage` event with
 *   `scope: 'turn'`), with `turn_ended.usageSource` saying who computed them.
 *   Running totals go on `usage` events with `scope: 'session'`, per thread,
 *   and are never also reported as a turn's figure.
 * - On resume, a running total carries the earlier runs' use; a turn figure
 *   never does. A running total that goes down was reset or compacted.
 */
export interface TokenUsage {
  input?: number;
  cachedInput?: number;
  cacheWrite?: number;
  output?: number;
  reasoning?: number;
  total?: number;
}

/**
 * How a turn's token figures were obtained: the provider's own figure for the
 * turn, our sum of its per-call figures, or our difference of its running totals.
 */
export const TURN_USAGE_SOURCES = ['provider_turn', 'summed_calls', 'cumulative_delta'] as const;
export type TurnUsageSource = (typeof TURN_USAGE_SOURCES)[number];

export interface UsageLimit {
  /** Public model membership for this quota group, when the provider reports it. */
  models?: readonly string[];
  /** e.g. '5h', 'week', 'week_opus', 'week:<model>' (Claude's per-model weekly), 'overage', or a provider-specific name. */
  window: string;
  /** 0..1, when the provider reports a fraction. */
  utilization?: number;
  /** When the provider reports a status instead of (or as well as) a fraction (Claude rate_limit_event). */
  status?: 'ok' | 'warning' | 'exceeded';
  /** Epoch milliseconds. Drivers convert from the provider's unit (Codex sends seconds). */
  resetsAt?: number;
}

export interface PlanEntry {
  id?: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: 'low' | 'medium' | 'high';
}

/** One question in a `question` event. Claude AskUserQuestion sends 1–4; Codex requestUserInput sends an array. */
export interface ChatQuestion {
  id: string;
  prompt: string;
  /** Short label for the question, when the provider sends one. */
  header?: string;
  options?: Array<{ id: string; label: string; description?: string }>;
  /** Escape on a single-choice card can select this explicit safe option. */
  cancelOptionId?: string;
  multiSelect?: boolean;
  allowFreeText: boolean;
}

/** Answers keyed by question id: a single choice or text, or several choices for multiSelect. */
export type ChatQuestionAnswers = Record<string, string | string[]>;

/**
 * Closed set of error codes (also the telemetry `error.type` values for chat).
 * Add a code here rather than inventing free-form strings in drivers.
 */
export const CHAT_ERROR_CODES = [
  'max_tokens',
  'refusal',
  'rpc_timeout',
  'process_exited',
  'spawn_failed',
  'unhandled_server_request',
  'protocol_error',
  'driver_stream_failed',
  'auth_required',
  /** A billing or account problem (account on hold, payment): logging in again won't fix it. */
  'account_issue',
  'rate_limited',
  /** A hook the user or their organization configured declined the request: a setting, nothing about the session itself. */
  'hook_denied',
  /** The provider is down, overloaded or unreachable (a 5xx, a dropped connection): nothing about the session itself. */
  'service_unavailable',
  /** The chosen model isn't offered: a setting to change, nothing about the session itself. */
  'model_not_found',
  'context_overflow',
  /** The provider completed without an answer. Drivers report this as a neutral notice. */
  'empty_response',
  'tool_failed',
  'unknown',
] as const;

export type ChatErrorCode = (typeof CHAT_ERROR_CODES)[number];

/** A model the user can pick, from the provider's live list. */
export interface ChatModelOption {
  id: string;
  label: string;
  description?: string;
  /** The provider's own cost hint, shown as-is (e.g. Copilot's "0.33x" / "1x" multipliers). */
  costHint?: string;
}

/**
 * An MCP server as the CLI reports it at session start (Claude's init
 * `mcp_servers`). `needs_auth` is waiting for a sign-in; `pending` was still
 * connecting when the session started.
 */
export type ChatMcpServerStatus = 'connected' | 'pending' | 'needs_auth' | 'failed' | 'disabled' | 'unknown';

export interface ChatMcpServer {
  name: string;
  status: ChatMcpServerStatus;
  /** Why it failed, when the CLI says: its first error line (an exit code, the first stderr line), never env values (D95). */
  error?: string;
}

export interface AvailableCommand {
  name: string;
  description?: string;
  inputHint?: string;
  /**
   * Runs only when the message starts with it: the CLI's own commands
   * (`/compact`, `/effort`, …). Mid-message the text goes to the model as is,
   * so the composer doesn't offer these there (#2135). Absent when the
   * provider doesn't say (skills and custom commands can work anywhere).
   */
  startOnly?: boolean;
}

// ── Event payloads ──────────────────────────────────────────────────────────

export type ChatSessionState =
  | 'starting'
  | 'idle'                 // alive between turns
  | 'running'              // a turn is in progress
  | 'waiting_permission'
  | 'waiting_input'        // a question is pending
  | 'sleeping'             // process stopped (idle timeout or stop); resumable
  | 'error';

export type TurnStopReason =
  | 'end_turn' | 'cancelled' | 'max_tokens' | 'max_turns' | 'refusal' | 'timeout' | 'error';

export type SessionEndReason =
  | 'stopped'        // user or app stopped the agent
  | 'idle_timeout'   // slept after inactivity; resumable
  | 'process_exit'   // the CLI exited on its own
  | 'fallback'       // runtime dropped to a lower mode (see notice)
  | 'error';

export interface ChatEventDataMap {
  session_started: {
    driver: ChatDriverId;
    /** Orchestrator id, e.g. 'claude-code'. */
    provider: string;
    cwd: string;
    /** True when this session continues an earlier native session. */
    resumed: boolean;
    nativeSessionId?: string;
    cliVersion?: string;
    model?: string;
    level?: PermissionLevel;
    capabilities: ChatCapabilities;
  };
  /**
   * Facts learned after start: e.g. Claude stream-json reports its session id
   * and capabilities in system/init only after the first prompt. Fields present
   * replace the earlier values; `capabilities` is merged into the record from
   * `session_started`.
   */
  session_info: {
    nativeSessionId?: string;
    /** Conversation title from the provider (ACP session_info_update, Codex thread name, Claude summary). */
    title?: string;
    capabilities?: Partial<ChatCapabilities>;
    cliVersion?: string;
    /**
     * The session's model. `null`: it runs the provider's default and the
     * exact model isn't known yet (a new Copilot session before its first
     * turn, #2293); a later model_changed names it.
     */
    model?: string | null;
    /**
     * Models the session can switch to (deduped). Replaces any earlier list;
     * an empty array clears it (no model choice), absent leaves it unchanged.
     */
    models?: ChatModelOption[];
    /**
     * Reasoning-effort values the session accepts, in the provider's order
     * (they can change with the model). Replaces any earlier list; an empty
     * array clears it, absent leaves it unchanged.
     */
    efforts?: string[];
    /**
     * The session's current effort, reported here when no model id goes with
     * it (an agent that offers effort but no model choice; model_changed
     * needs a model id). Absent leaves it unchanged.
     */
    effort?: string | null;
    /**
     * The level the CLI reports at its handshake (Claude init's permission
     * mode), which replaces `session_started.level`. Absent leaves it
     * unchanged. Transcripts written before #4357 carry it on a second,
     * driver-written `session_started` instead; readers accept both.
     */
    level?: PermissionLevel;
    /** The provider's own name for each live level, shown under Clubhouse's level name. */
    levelNames?: Partial<Record<PermissionLevel, string>>;
    /** MCP servers the CLI loaded, with their status. Replaces any earlier list; absent leaves it unchanged. */
    mcpServers?: ChatMcpServer[];
    /** Passive provider report for this session; names are not proof of skill execution. */
    providerSkills?: import('./provider-skills').ChatProviderSkills;
    /** What the provider reported this session offers the model, for verified activation (#2855). Sent when it changes. */
    providerInventory?: import('./provider-inventory').ChatProviderInventory;
    /** The context this session works within, for a CLI that reports more than its usage's `context` (#2660). */
    contextRequest?: import('./context-request').ContextRequest;
    contextLimits?: import('../context-window').ContextLimits;
  };
  session_state: { state: ChatSessionState };
  session_ended: { reason: SessionEndReason; exitCode?: number; message?: string; /** Runtime-owned physical child exit observation. */ processExitConfirmed?: true };

  turn_started: {
    /** 'system': the agent's own work, which delivers no queued message. */
    trigger: MessageDelivery | 'system';
    /** The provider's own turn id, when it has one. */
    nativeTurnId?: string;
  };
  turn_ended: {
    stopReason: TurnStopReason;
    durationMs?: number;
    usage?: TokenUsage;
    costUsd?: number;
    /**
     * Who computed this turn's token figures (here or on its `scope: 'turn'`
     * usage event). New adapters set it; absent, a known driver's own method
     * is assumed and any other driver's is `unknown`.
     */
    usageSource?: TurnUsageSource;
  };

  user_message: {
    messageId: string;
    /** Mobile optimistic-send correlation. Absent for local/legacy sends. */
    clientCommandId?: string;
    /** What the agent received, routing text included. */
    content: ContentBlock[];
    source: MessageSource;
    delivery: MessageDelivery;
    /**
     * Who sent it and the message without routing text, for display (#2599).
     * More than one part when a burst of updates went as one message. Absent
     * from the user's own messages and from older transcripts.
     */
    routed?: RoutedMessagePart[];
    /**
     * A queued MCP message that joined the queued item with this messageId
     * (#2414) instead of starting its own: one row, one turn for both.
     */
    queuedWith?: string;
  };
  /** Queued user messages taken out of the queue before delivery (removed or cleared). */
  queue_removed: { messageIds: string[] };
  /**
   * Authoritative runtime-owned queue; native provider queues are not represented.
   * `delivery_unknown` is terminal (#5187): see queue-state.ts. Over Annex it travels
   * as `failed` with `reason: 'delivery_unknown'` so older peers never see the new status.
   */
  queue_state: {
    queuedMessageIds: string[];
    transition: {
      messageIds: string[];
      status: QueueTransitionStatus;
      reason?: QueueTransitionReason;
      /**
       * `false` on a `delivery_unknown` (or its wire form) no durable store holds:
       * published before the record's commit, or after it failed or timed out.
       * Absent means durable. A durable unknown may replace a non-durable one, never the reverse.
       */
      durable?: false;
    };
  };
  /** `subagentId` is set when the text comes from a subagent (Claude parent_tool_use_id, Codex child thread). */
  agent_message_chunk: { messageId: string; text: string; subagentId?: string };
  /** Final text of a message; replaces the accumulated chunks. */
  agent_message: { messageId: string; text: string; subagentId?: string };
  agent_thought_chunk: { messageId: string; text: string; subagentId?: string };
  agent_thought: { messageId: string; text: string; durationMs?: number; subagentId?: string };

  tool_call: {
    toolCallId: string;
    kind: ToolKind;
    title: string;
    status: ToolCallStatus;
    /** Native tool name, e.g. 'Bash', 'commandExecution', 'mcp__server__tool'. */
    toolName?: string;
    rawInput?: unknown;
    locations?: ToolCallLocation[];
    content?: ToolCallContent[];
    contentUnavailable?: boolean;
    /** Images the call returned or produced (rich chat content). */
    media?: ChatImage[];
    /**
     * The call exists only to carry its images (a Codex generated image, an
     * image in an ACP agent's reply). With rich chat content off the runtime
     * drops it and its updates.
     */
    mediaOnly?: boolean;
    /** Set when the call belongs to a subagent. */
    subagentId?: string;
  };
  tool_call_update: {
    toolCallId: string;
    status?: ToolCallStatus;
    title?: string;
    content?: ToolCallContent[];
    contentUnavailable?: boolean;
    /** 'append' adds to existing content (streamed output); 'replace' swaps it. Default 'replace'. */
    contentMode?: 'append' | 'replace';
    /** More images; always added to the call's earlier ones. */
    media?: ChatImage[];
    rawOutput?: unknown;
    durationMs?: number;
    error?: string;
  };

  permission_request: {
    requestId: string;
    title: string;
    /** What the request is about when the title is generic, e.g. the file path. */
    description?: string;
    /** A preview of the change being asked for (a diff or text), when the provider sends one. */
    content?: ToolCallContent[];
    /** Some provider content could not be represented by this card. */
    contentUnavailable?: boolean;
    locations?: ToolCallLocation[];
    toolCallId?: string;
    toolKind?: ToolKind;
    /** ACP reports whether its session has supplied a matching call or update. */
    toolCallReported?: boolean | 'update';
    toolName?: string;
    rawInput?: unknown;
    options: PermissionOption[];
    subagentId?: string;
    /** Why the CLI asked, when it says so (#4791). */
    reason?: PermissionReason;
  };
  permission_resolved: {
    requestId: string;
    optionId?: string;
    decision: 'allow' | 'deny' | 'cancelled';
    by: 'user' | 'mode' | 'annex' | 'timeout' | 'agent' | 'voice';
    /** Clubhouse denied it on an unattended agent, without ever publishing the request. */
    unattendedAutoDeny?: true;
  };
  question: {
    requestId: string;
    questions: ChatQuestion[];
    /** A user decision about the session itself, never delegated to another agent. */
    userOnly?: true;
    toolCallId?: string;
    subagentId?: string;
    /**
     * Set by the runtime when a helper's question went to its parent
     * orchestrator instead of the user (hands-off control, #2366). The user
     * can still answer it. Re-sent without it when the parent escalates.
     */
    routedTo?: { agentId: string; name: string };
  };
  question_resolved: { requestId: string; answers: ChatQuestionAnswers; cancelled?: boolean };

  /** The current task list; each event replaces the previous one. */
  plan: { entries: PlanEntry[] };
  /** A plan written as a document (Claude ExitPlanMode, Codex plan item). Approval rides on permission_request. */
  plan_document: { planId: string; markdown: string; status: 'streaming' | 'ready'; toolCallId?: string };
  subagent: {
    subagentId: string;
    name: string;
    description?: string;
    status: 'running' | 'completed' | 'failed' | 'cancelled';
    parentToolCallId?: string;
    nativeSessionId?: string;
    toolCount?: number;
    usage?: TokenUsage;
  };

  usage: {
    scope: 'turn' | 'session';
    /**
     * What the token figures cover, when the driver can say: `main` is the main
     * agent alone, `inclusive` also counts its subagents and background calls.
     * Absent: not established. Never add figures of different coverage.
     */
    coverage?: 'main' | 'inclusive';
    /** The provider's thread these cumulative figures belong to (Codex runs a thread per subagent). */
    threadId?: string;
    /** Set when the figures are one subagent's own, so they are not the session's. */
    subagentId?: string;
    tokens?: TokenUsage;
    costUsd?: number;
    /** True when the cost is an API-price estimate (e.g. Claude on a subscription). */
    costIsEstimate?: boolean;
    /**
     * Context fill. `window` says what `size` measures: the whole context
     * window ('total', the default) or only the part left for input after
     * the output reserve ('input'; Copilot reports this, e.g. 272k of 400k).
     */
    context?: { used: number; size: number; window?: 'input' | 'total' };
    limits?: UsageLimit[];
    /** Prompts a full quota read after an explicit limit report; does not mark a plan window. */
    planLimitReached?: true;
  };
  mode_changed: { level: PermissionLevel; nativeMode?: string };
  model_changed: {
    modelId: string;
    effort?: string;
    /**
     * `effort` is the level the provider picked by default, not one chosen in
     * the session: the effort menu checks Default, and choosing that level pins it.
     */
    effortIsDefault?: boolean;
  };
  commands_available: { commands: AvailableCommand[] };

  /**
   * The agent changed the workspace's git state (a commit, push, merge or
   * rebase), so views of its branch and changes should re-read it. A hint
   * only: consumers may coalesce several.
   */
  workspace_changed: { reason: 'vcs'; vcsKind?: string; branch?: string };

  notice: {
    level: 'info' | 'warn';
    /** Stable code for UI and telemetry, e.g. 'continued_from_terminal', 'untested_cli_version', 'fallback'. */
    code: string;
    message: string;
    /** Clubhouse-generated receipt for the Dispatcher's Action tools only. */
    actionSummary?: ActionChatSummary;
    /** With code `event_omitted`: this stands in for an event too large for an Annex chat page. */
    omitted?: { type: string; originalBytes: number };
    /** With code {@link VOICE_CALL_CARD_CODE}: a voice call's card. A later card for the same call replaces it. */
    voiceCall?: VoiceCallCard;
  };
  error: { code: ChatErrorCode; message: string; fatal: boolean; willRetry?: boolean; toolCallId?: string };
  /**
   * Something native the driver didn't recognize: an unknown request or
   * notification method, or an unknown field / item / event type (`field`).
   * Feeds the c.chat.protocol.unknown signal; `name` is the method or type.
   */
  protocol_unknown: { driver: ChatDriverId; kind: 'request' | 'notification' | 'field'; name: string };
}

/**
 * A voice call's card in the Dispatcher chat (a notice, display only: the
 * agent never receives it). Posted once the call's log is stored, with the
 * summary still pending, and again, replacing it, when the summary is in.
 */
export const VOICE_CALL_CARD_CODE = 'voice_call_summary';

export interface VoiceCallCard {
  callId: string;
  /** The stored log, relative to memory: `calls/<call>.md`. */
  page: string;
  title: string;
  state: 'pending' | 'written' | 'unavailable';
  /** The summary, once written. */
  summary?: string;
}

/** A stored voice call log, read for the person (View transcript). */
export interface CallLogRead {
  page: string;
  text: string;
  truncated?: boolean;
}

/**
 * Context compaction rides on `notice` events. A driver that learns that
 * compaction has started sends a notice with {@link COMPACTION_STARTED}; a
 * later notice with one of {@link COMPACTION_SETTLED} (or the turn or session
 * ending) settles it. Consumers show one in-progress row between the two. The
 * codes follow ACP's `compaction_update` statuses; `context_compacted` (Codex)
 * and `compacted` (Claude) are kept because transcripts already hold them.
 */
export const COMPACTION_STARTED = 'compaction_in_progress';
export const COMPACTION_SETTLED: readonly string[] = [
  'context_compacted',
  'compacted',
  'compaction_completed',
  'compaction_failed',
  'compaction_cancelled',
];

type AssertTrue<T extends true> = T;
/** Compile-time check that CHAT_EVENT_TYPES and ChatEventDataMap list the same event types. */
export type ChatEventTypesInSync = AssertTrue<
  [Exclude<keyof ChatEventDataMap, ChatEventType>, Exclude<ChatEventType, keyof ChatEventDataMap>] extends [never, never] ? true : false
>;

// ── Envelope ────────────────────────────────────────────────────────────────

interface ChatEnvelopeBase<T extends ChatEventType> {
  v: typeof CHAT_CONTRACT_VERSION;
  agentId: string;
  /** Clubhouse's chat session id. Stable across process restarts that resume the same conversation. */
  sessionId: string;
  /** Set on turn-scoped events. */
  turnId?: string;
  /** Strictly increasing per session, from 1. */
  seq: number;
  /** Epoch milliseconds, stamped by the main process. */
  ts: number;
  type: T;
  data: ChatEventDataMap[T];
}

/** Discriminated union of every chat event. Narrow on `type`. */
export type ChatEvent = { [T in ChatEventType]: ChatEnvelopeBase<T> }[ChatEventType];

/** What a driver produces before the main process stamps the envelope. */
export type ChatEventDraft = {
  [T in ChatEventType]: { type: T; data: ChatEventDataMap[T]; turnId?: string };
}[ChatEventType];

/**
 * Clubhouse's own denial on an unattended agent. Its request was never
 * published, so it settles nothing anyone saw waiting.
 */
export function isUnattendedDenial(event: ChatEvent): boolean {
  return event.type === 'permission_resolved' && event.data?.unattendedAutoDeny === true;
}

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(CHAT_EVENT_TYPES);

/** Runtime check for envelopes crossing a process or file boundary. Unknown types return false. */
export function isChatEvent(value: unknown): value is ChatEvent {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Record<string, unknown>;
  return e.v === CHAT_CONTRACT_VERSION
    && typeof e.agentId === 'string'
    && typeof e.sessionId === 'string'
    && typeof e.seq === 'number'
    && typeof e.ts === 'number'
    && typeof e.type === 'string'
    && EVENT_TYPE_SET.has(e.type)
    && typeof e.data === 'object' && e.data !== null;
}
