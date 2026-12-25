/** What a chat shows for one agent: its transcript's items, what waits for an answer, its runs and its usage. */
import type {
  AvailableCommand, ChatCapabilities, ChatDriverId, ChatEventDataMap, ChatImage, ChatMcpServer, ChatModelOption, ChatQuestion, ChatQuestionAnswers,
  ChatSessionState, ContentBlock, MessageDelivery, MessageSource, PermissionLevel, PlanEntry, RoutedMessagePart, TokenUsage, ToolCallContent,
  ToolCallLocation, ToolCallStatus, ToolKind, TurnStopReason, UsageLimit,
} from '../../shared/chat';
import type { ContextRequest } from '../../shared/chat/context-request';
import type { ChatProviderSkills } from '../../shared/chat/provider-skills';
import type { ContextLimits } from '../../shared/context-window';

export interface ChatItemBase {
  /** Stable key for rendering; unique within an agent's item list. */
  id: string;
  sessionId: string;
  turnId?: string;
  /** seq of the event that created the item. */
  seq: number;
  ts: number;
}

export interface UserMessageItem extends ChatItemBase {
  kind: 'user_message';
  messageId: string;
  content: ContentBlock[];
  /** Concatenated text blocks, for display and queue matching. */
  text: string;
  source: MessageSource;
  delivery: MessageDelivery;
  /** Who sent it and the message without routing text. */
  routed?: RoutedMessagePart[];
  /**
   * Left a queue without word that it got through: `sending` while the runtime
   * sends it, `not_delivered` once the send failed or the session ended first,
   * `delivery_unknown` when the runtime can't tell whether it reached the agent
   * (terminal: no later status changes it, #5187). Absent for every other message.
   */
  sendState?: 'sending' | 'not_delivered' | 'delivery_unknown';
  /** `false` while a `delivery_unknown` has no saved record (the runtime's save failed, timed out or is still running). */
  sendDurable?: false;
}

export interface AgentMessageItem extends ChatItemBase {
  kind: 'agent_message';
  messageId: string;
  text: string;
  /** True while chunks are still arriving (no final agent_message yet). */
  streaming: boolean;
  /** Set when the text comes from a subagent. */
  subagentId?: string;
}

export interface ThoughtItem extends ChatItemBase {
  kind: 'thought';
  messageId: string;
  text: string;
  streaming: boolean;
  durationMs?: number;
  subagentId?: string;
}

export interface ToolCallItem extends ChatItemBase {
  kind: 'tool_call';
  toolCallId: string;
  toolKind: ToolKind;
  title: string;
  status: ToolCallStatus;
  toolName?: string;
  rawInput?: unknown;
  locations?: ToolCallLocation[];
  content: ToolCallContent[];
  /** Images the call returned (rich chat content), by media reference or remote link. */
  media?: ChatImage[];
  /** The call only carries its images (a generated image). */
  mediaOnly?: boolean;
  subagentId?: string;
  rawOutput?: unknown;
  durationMs?: number;
  error?: string;
}

export interface NoticeItem extends ChatItemBase {
  kind: 'notice';
  level: 'info' | 'warn';
  code: string;
  message: string;
  actionSummary?: ChatEventDataMap['notice']['actionSummary'];
  /** A voice call's card (VOICE_CALL_CARD_CODE). */
  voiceCall?: ChatEventDataMap['notice']['voiceCall'];
  /** Still in progress (a context compaction that hasn't finished). */
  running?: boolean;
}

export interface ErrorItem extends ChatItemBase {
  kind: 'error';
  code: string;
  message: string;
  fatal: boolean;
  willRetry?: boolean;
  toolCallId?: string;
}

export interface PlanDocumentItem extends ChatItemBase {
  kind: 'plan_document';
  planId: string;
  markdown: string;
  status: 'streaming' | 'ready';
  toolCallId?: string;
  /** Set when the permission request for this plan's tool call was answered. */
  decision?: 'approved' | 'rejected';
}

/** Permission prompts remain in the transcript after their dock card clears. */
export interface PermissionItem extends ChatItemBase {
  kind: 'permission';
  request: PendingPermission;
  decision?: ChatEventDataMap['permission_resolved']['decision'];
  /** Who answered it: 'voice' is a spoken approval on a call (#5680). */
  by?: ChatEventDataMap['permission_resolved']['by'];
}

/** A question the agent asked, kept in the transcript with its answer once given. */
export interface QuestionItem extends ChatItemBase {
  kind: 'question';
  requestId: string;
  questions: ChatQuestion[];
  /** The tool call the question rides on (e.g. Claude's AskUserQuestion), shown as this row instead. */
  toolCallId?: string;
  answers?: ChatQuestionAnswers;
  cancelled?: boolean;
  /** Never answered: its turn or session ended first (e.g. the app quit while it waited). */
  expired?: boolean;
}

/** Closes a turn: drives the turn footer (duration, usage) and turn-failure states. */
export interface TurnEndItem extends ChatItemBase {
  kind: 'turn_end';
  stopReason: TurnStopReason;
  durationMs?: number;
  usage?: TokenUsage;
  costUsd?: number;
  costIsEstimate?: boolean;
}

export type ChatItem =
  | UserMessageItem
  | AgentMessageItem
  | ThoughtItem
  | ToolCallItem
  | NoticeItem
  | ErrorItem
  | PlanDocumentItem
  | QuestionItem
  | PermissionItem
  | TurnEndItem;

export type PendingPermission = ChatEventDataMap['permission_request'] & { turnId?: string; ts: number };
export type PendingQuestion = ChatEventDataMap['question'] & { turnId?: string; ts: number };
export type SubagentInfo = ChatEventDataMap['subagent'];

export interface QueuedMessage {
  messageId: string;
  content: ContentBlock[];
  text: string;
  source: MessageSource;
  sessionId: string;
  seq: number;
  ts: number;
  /** Each message's content when several MCP messages share this item (#2414); `content` is them combined. */
  parts?: ContentBlock[][];
  /** Who sent it and the message without routing text. */
  routed?: RoutedMessagePart[];
  /** A queue_state named it: the runtime holds it and says when it leaves, so turn_started says nothing about it. */
  runtimeOwned?: boolean;
}

export interface UsageSnapshot {
  tokens?: TokenUsage;
  costUsd?: number;
  costIsEstimate?: boolean;
}

export interface ChatUsage {
  /** Latest completed (or reporting) turn. */
  turn: UsageSnapshot | null;
  /** Running session total. */
  session: UsageSnapshot | null;
  /** Plan / rate-limit windows; account-wide, so kept across sessions. */
  limits: UsageLimit[];
  context: { used: number; size: number; window?: 'input' | 'total' } | null;
  /** Every completed turn's tokens summed, for drivers that send no session total. */
  turnTotal: TokenUsage | null;
}

export interface ChatViewState {
  agentId: string;
  /** Current Clubhouse chat session id (null before any event). */
  sessionId: string | null;
  sessionStartedAt: number | null;
  state: ChatSessionState | null;
  capabilities: ChatCapabilities | null;
  driver: ChatDriverId | null;
  provider: string | null;
  cliVersion: string | null;
  level: PermissionLevel | null;
  model: string | null;
  /**
   * The first model this session reported (#2790). A model that differs from
   * it was changed in the session, which isn't saved for the next start.
   */
  startModel: string | null;
  /**
   * The session said it runs the provider's default but doesn't know which
   * model that is yet (session_info `model: null`, #2293). Shown as "Default
   * model" until model_changed names it.
   */
  modelUnknown: boolean;
  effort: string | null;
  /** The effort is the provider's default rather than one chosen in the session (model_changed). */
  effortIsDefault: boolean;
  /**
   * The session has reported its model and effort (model_changed). Until then
   * `effort` is unknown, not the default, so the effort chip waits.
   */
  effortReported: boolean;
  nativeSessionId: string | null;
  /** Last applied seq, per session id. Used to drop duplicates. */
  lastSeq: Record<string, number>;
  /** Turn in progress, if any. */
  turnId: string | null;
  /** ts of the running turn's turn_started, for the elapsed timer. */
  turnStartedAt: number | null;
  items: ChatItem[];
  pendingPermissions: PendingPermission[];
  pendingQuestions: PendingQuestion[];
  plan: PlanEntry[];
  subagents: Record<string, SubagentInfo>;
  usage: ChatUsage;
  /** What the session reports beyond its usage's context: compaction point and reserve (#2660). */
  contextRequest: ContextRequest | null;
  contextLimits: ContextLimits | null;
  commands: AvailableCommand[];
  /** Model choices from session_info (empty: no model menu). */
  models: ChatModelOption[];
  /** Effort choices from session_info, in the provider's order. */
  efforts: string[];
  /** The provider's own name for each live level. */
  levelNames: Partial<Record<PermissionLevel, string>>;
  /** MCP servers the CLI reported at session start; null when it doesn't report them. */
  mcpServers: ChatMcpServer[] | null;
  /** A passive snapshot, bound to the exact chat run; not proof of execution. */
  providerSkills: (ChatProviderSkills & { sessionId: string; reportedAt: number }) | null;
  queued: QueuedMessage[];
  /** Native messages the driver didn't recognize (protocol drift), by name. */
  protocolUnknown: Record<string, number>;
  /** Bumped when the agent changes the workspace's git state (commit, push, …): views of its changes re-read. */
  workspaceRevision: number;
  /** Latest metadata/usage/subagent report, for passive Details freshness. */
  providerReportSeq?: number;
  /** Item id of the running "Compacting context…" notice, while a compaction runs. */
  compactionItemId: string | null;
  /**
   * "Newer than tested" CLI note. CLIs release faster than chat is retested,
   * so this isn't a transcript item; the view shows it only next to a real
   * problem (unrecognized messages or a fatal error).
   */
  untestedCliNote: string | null;
  /**
   * Each CLI run of this conversation, oldest first (#3242): a wake that
   * resumes it is a new run. The Dispatcher controller view draws a boundary at
   * each one and tells errors of an ended run from the active one's.
   */
  runs: ChatRun[];
}

/**
 * An agent's chat session without its transcript: what status surfaces, the
 * header, the composer and the details panel read. A streamed chunk changes
 * only `items` and `lastSeq`, so a view of this stays the same object (#4463).
 */
export type ChatSessionView = Omit<ChatViewState, 'items' | 'lastSeq'>;

/** One CLI run of a conversation: from session_started to session_ended. */
export interface ChatRun {
  startedAt: number;
  /** Null while it runs, or when it ended without saying (the app quit). */
  endedAt: number | null;
  /** It continued an earlier native conversation. */
  resumed: boolean;
  nativeSessionId: string | null;
}

/** How many runs a view keeps. */
export const MAX_CHAT_RUNS = 100;

export function createChatViewState(agentId: string): ChatViewState {
  return {
    agentId,
    sessionId: null,
    sessionStartedAt: null,
    state: null,
    capabilities: null,
    driver: null,
    provider: null,
    cliVersion: null,
    level: null,
    model: null,
    startModel: null,
    modelUnknown: false,
    effort: null,
    effortIsDefault: false,
    effortReported: false,
    nativeSessionId: null,
    lastSeq: {},
    turnId: null,
    turnStartedAt: null,
    items: [],
    pendingPermissions: [],
    pendingQuestions: [],
    plan: [],
    subagents: {},
    usage: { turn: null, session: null, limits: [], context: null, turnTotal: null },
    contextRequest: null,
    contextLimits: null,
    commands: [],
    models: [],
    efforts: [],
    levelNames: {},
    mcpServers: null,
    providerSkills: null,
    queued: [],
    protocolUnknown: {},
    workspaceRevision: 0,
    compactionItemId: null,
    untestedCliNote: null,
    runs: [],
  };
}
