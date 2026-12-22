import { settleWithin } from '../timing';
import { isChatAgentMidTurn } from './chat-busy';
import { PendingChatRequestError } from '../../../shared/chat';
import { activateLocalCausalInput, withLocalCausalInput } from '../dispatcher-federation-local-work';
/**
 * AgentRuntime over a chat driver session.
 *
 * Owns everything protocol-independent so drivers stay thin:
 * - envelope stamping (agentId, sessionId, turnId, seq, ts), transcript
 *   append and bus publish, in order;
 * - session lifecycle: a turn ending does NOT end the session; the process
 *   lives until stop(), the idle timeout, or the CLI exits;
 * - message delivery: steer when the driver can, otherwise a client-side queue
 *   drained at turn end;
 * - permission requests mirrored into the shared permission queue, so the
 *   existing desktop prompt and Annex approve chat agents too.
 *
 * Driver contract: drivers emit turn_started / turn_ended for every turn they
 * run. The runtime emits user_message, session_started, session_state,
 * session_ended, permission_resolved and question_resolved itself. A driver
 * that also reports an answer the runtime gave (Claude, Codex) has that echo
 * dropped, whatever its decision; a driver's own cancellation of a request
 * the runtime never answered still goes through.
 */
import { captureFederationInputs, federationTurnInputs, federationAncestryKnown, markFederationInputOwnershipUnknown, prepareFederationInput, prepareFederationInputs, markFederationTurnOwnershipUnknown, confirmFederationTurnInputReceipt, rejectFederationTurnInputReceipt, settleFederationInputOwnership } from '../dispatcher-federation-context';
import type { FederatedRequest } from '../../../shared/dispatcher-federation-requests';
import { ACCESS_LEVELS as FIVE_LEVELS } from '../../../shared/agent-access';
import { createHash, randomUUID } from 'crypto';
import {
  CHAT_CONTRACT_VERSION,
  coalesceUpdateContent,
  type AgentRuntime,
  type ChatRestartCustody,
  type ChatTurnInputReceipt,
  type ChatCapabilities,
  type ChatDriverId,
  type ChatMcpServer,
  type ChatPendingWorkDiagnostic,
  type ChatProviderInventory,
  type ProviderSessionReport,
  type ChatDriverSession,
  type ChatSendReceipt,
  type ChatResumeTiming,
  type ChatEvent,
  type ChatEventDraft,
  type ChatEventDataMap,
  type ChatQuestionAnswers,
  type ChatSessionState,
  type PermissionResponseExtras,
  type PreservedQueuedMessage,
  type QueueStopFreezeHandle,
  type RuntimeExitInfo,
  type RuntimePendingSnapshot,
  type ChatPendingAsksSnapshot,
  type ContentBlock,
  type MessageDelivery,
  type MessageSource,
  type PermissionLevel,
  type PermissionOption,
  type PermissionReason,
  type RoutedMessagePart,
  type RuntimeSendOptions,
  type RuntimeSendResult,
  type TurnInput,
  type RuntimeActionQueue,
  type ActionQueueSettlement,
  type ActionQueueSettlementMeta,
  type ChatDriverSendOptions,
  ChatNonAdmissionError,
  isChatNonAdmissionError,
  publishDeliveryUnknown,
  type RuntimeTranscriptSlice,
  type SessionEndReason,
} from '../../../shared/chat';
import type { RuntimeTranscriptPage, RuntimeTranscriptPageOptions } from '../../../shared/chat/runtime';
import type { ChatSessionFold } from '../../../shared/chat/session-folds';
import { appendAnnexChatTail, clearAnnexChatTail, resetAnnexChatTail } from '../annex-chat-tail';
import { appendChatEvent, readChatSessionFold, readChatTranscript, readChatTranscriptEvent, readChatTranscriptPage } from './chat-transcript';
import { persistDeliveryUnknown } from './delivery-unknown-ledger';
import { noteNextStartNotice } from './stale-session';
import { noteDispatcherProcessStopped } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import { emitLocalQueueTransition } from '../scribe/queue-telemetry';
import { readPassiveChatTranscript } from './passive-chat-transcript';
import { ChatDetailsRecorder } from './chat-details-evidence';
import { currentRequestTraceparent } from '../../telemetry/facade';
import { captureChatTrace, stampChatTrace, type ChatTraceContext } from '../../telemetry/chat-trace-context';
import { captureInstallationOutput, publishChatEvent, publishInstallationTerminal } from './chat-event-bus';
import { getAgentRuntime } from './index';
import { installationDelivery } from '../mcp-installations/launch-plan';
import * as permissionQueue from '../annex-permission-queue';
import { isCliOwnCheck, permissionDenialReason } from '../../chat/claude/permission-reason';
import { canonical } from '../../../shared/canonical';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { IPC } from '../../../shared/ipc-channels';
import { appLog } from '../log-service';
import { ChatMediaPolicy } from './chat-media';
import { withSentFileAttachments } from './chat-sent-files';
import { isConcealedTool } from './concealed-tools';
import { installTelemetryExportChatDisplay, TelemetryExportToolDisplay } from './telemetry-export-tool-display';
import { agentRegistry } from '../agent-registry';
import { fiveLevelOf, launchAccessForChatLevel } from '../../../shared/orchestration-policy';
import { agentWorkOpen, assertAgentWorkOpen, runAgentWork, whenAgentWorkOpen } from '../launch-gate';
import { isSlashMessage, takesVoiceTranscript, VoiceCallContextQueue, voiceCallBlocks, type VoiceCallContext } from './voice-call-transcript';

installTelemetryExportChatDisplay();

export const DEFAULT_CHAT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
/** A late opening may return its stop handle; elapsed time never proves exit. */
export const RESTART_OPEN_EXIT_WAIT_MS = 5000;

/** "30 min", "1 h", "4 h", "90 min" for an idle timeout. */
export function formatIdle(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} h`;
  return `${Math.max(1, minutes)} min`;
}
/** Longest a pre-prompt hook (checkpoint) may delay a prompt. */
const BEFORE_PROMPT_TIMEOUT_MS = 5000;
const INSTALLATION_STREAM_FAILURE = 'The chat driver stream ended unexpectedly.';
/** Chat permission requests wait for the user; the queue entry only needs to outlive them. */
const CHAT_PERMISSION_QUEUE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
type PermissionAsk = Extract<ChatEventDraft, { type: 'permission_request' }>;
/** Tools whose ask is itself a question to a person, never a safety check. */
const PERSON_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode']);
/** The same call denied this many times in a row is left for a person, so an agent can't retry it forever. */
const MAX_REPEATED_DENIALS = 3;
const HELD_MESSAGE_WARNING_MS = 10 * 60 * 1000;
const HELD_TURN_WARNING_MS = 30 * 60 * 1000;
const HELD_WARNING_INTERVAL_MS = 10 * 60 * 1000;

/** How many turns' inputs are kept, so an answer can be matched to its message after the turn ends. */
const TURN_INPUT_HISTORY = 16;

const TURN_SCOPED: ReadonlySet<ChatEvent['type']> = new Set([
  'turn_started', 'turn_ended', 'user_message', 'agent_message_chunk', 'agent_message',
  'agent_thought_chunk', 'agent_thought', 'tool_call', 'tool_call_update',
  'plan', 'plan_document', 'subagent',
]);

export interface ChatAgentRuntimeOptions {
  agentId: string;
  provider: string;
  driverId: ChatDriverId;
  cwd: string;
  /** Synchronous ownership and lease check for the original installation channel. */
  installationOwnsOutput?: () => boolean;
  /** Main-only admission for this launch. Never part of a driver event. */
  permissionLaunch?: permissionQueue.PermissionLaunch;
  /** Whether rich chat content (inline images) is on; read per event. Off when absent. */
  richMedia?: () => boolean;
  /**
   * Starts (or resumes) a driver session. Called once at start and again after
   * clearContext(). `signal` aborts when stop() or abandon() cancels the start.
   */
  startSession: (resumeNativeSessionId?: string, signal?: AbortSignal, assertAuthorized?: () => void) => Promise<ChatDriverSession>;
  /** Main-only scoped wake admission for the initial mission, not later user sends. */
  beforeInput?: () => void;
  /** Continue this native session on start. */
  resumeNativeSessionId?: string;
  /**
   * The first `startSession` continues the latest native session without an id,
   * so that session counts as resumed. One opened by clearContext() is fresh.
   */
  continueLatest?: boolean;
  /** Clubhouse chat session to continue (keeps the transcript's sequence going). */
  sessionId?: string;
  /** Sequence number already written for `sessionId`. */
  lastSeq?: number;
  level: PermissionLevel;
  /**
   * Agent system prompt. Drivers that can pass it natively receive it in their
   * start options; for drivers whose capabilities say `systemPrompt: false`,
   * the runtime prepends it to the first message sent.
   */
  systemPrompt?: string;
  /**
   * Awaited (up to a few seconds) before each new prompt is sent, e.g. to
   * checkpoint the working tree. Never blocks steering into a running turn.
   */
  beforePrompt?: () => Promise<void>;
  /**
   * Idle time before the runtime sleeps, read each time the timer arms so a
   * settings change applies from the next idle period. 0 or less: never.
   */
  idleTimeoutMs?: number | (() => number);
  /**
   * Asked when the idle timer fires; false keeps the agent awake and re-arms
   * (e.g. it waits on a group project that is polling).
   */
  shouldIdleSleep?: () => boolean;
  /**
   * Offered each question before the user sees it (#2366): a helper under a
   * hands-off orchestrator sends it to the orchestrator. Returns who it was
   * delivered to, or null to ask the user. Never throws past the runtime.
   */
  routeQuestion?: (question: ChatEventDataMap['question']) => Promise<QuestionRoute | null>;
  /**
   * Whether nobody watches this agent's prompts, asked at each one: another
   * agent started this run and still runs it. At Full access, the CLI's own checks (`asksAtFullAccess`)
   * are then denied at once, with its reason. Never allows anything.
   */
  unattended?: () => boolean;
  /** Called once when the runtime ends for good (stop, idle timeout or process exit). */
  onEnded?: (reason: SessionEndReason, exitCode: number) => void;
  /** Called whenever the CLI reports a native session id (for resume on the next wake). */
  onNativeSessionId?: (nativeSessionId: string) => void;
  /** The CLI's output folder for a native session, by name only (#2422). */
  sessionOutputDir?: (nativeSessionId: string) => string | undefined;
  /** Notices written right after the first session_started (untested CLI version, driver fallback). */
  startNotices?: Array<ChatEventDataMap['notice']>;
  now?: () => number;
  newId?: () => string;
}

/** Who a routed question went to (the helper's parent). */
export type QuestionRoute = NonNullable<ChatEventDataMap['question']['routedTo']>;

/** A start that stop() or abandon() cancelled before its session was up. */
export class ChatStartCancelledError extends Error {
  constructor() {
    super('Chat start cancelled');
    this.name = 'ChatStartCancelledError';
  }
}

/** A Restart ended an exact provider attempt without a transport acceptance receipt. */
export class ChatInputOutcomeUnknownError extends Error {
  readonly code = 'chat_input_outcome_unknown' as const;
  constructor() {
    super('Delivery unknown. The earlier message may have been accepted. Check its outcome before sending it again; it was not automatically resent.');
    this.name = 'ChatInputOutcomeUnknownError';
  }
}

/**
 * A message held for the next turn (client-side queue). Consecutive MCP
 * messages share one item (#2414): `messageId` is the first one's, and
 * `parts` holds each message's content, in order.
 */
interface QueuedMessage {
  restartQueue?: true;
  releaseChecks?: true;
  admissionChecks?: Array<() => void>;
  partAdmissions?: Array<{ messageId: string; source: MessageSource; checks: Array<() => void>; inputs: FederatedRequest[]; taskId?: string; actionQueue?: RuntimeActionQueue }>;
  taskIds?: string[];
  federationInputs?: FederatedRequest[];
  trace?: ChatTraceContext;
  messageId: string;
  source: MessageSource;
  queuedAt: number;
  parts: ContentBlock[][];
  /** The system prompt, for a driver that can't pass it natively, sent ahead of the first message. */
  preamble: ContentBlock[];
  /** Voice call transcript lines sent as context ahead of this message (voice-call-transcript.ts). Never displayed. */
  voiceContext?: VoiceCallContext[];
  actionQueue?: RuntimeActionQueue;
  expiresAt?: number;
  /** The attempt it is dispatched as: the caller's, or one the runtime assigns at dispatch. */
  attemptId?: string;
}

type QueueDropReason = 'removed' | 'clearContext' | 'session_close' | 'replace' | 'send_failed' | 'expired' | 'latest_only';

interface PendingPermission {
  chatRequestId: string;
  turnId?: string;
  options: PermissionOption[];
  queueRequestId?: string;
  settled: boolean;
}

/** A pending permission request as the CLI asked it, for read-only callers (voice approvals). */
export interface PendingPermissionRequest {
  /** The CLI that asked (the runtime's provider id, e.g. 'claude-code', 'codex-cli'). */
  provider: string;
  /** The runtime's working directory, for resolving relative paths. */
  cwd?: string;
  requestId: string;
  title: string;
  description?: string;
  content?: ChatEventDataMap['permission_request']['content'];
  contentUnavailable?: boolean;
  toolKind?: ChatEventDataMap['permission_request']['toolKind'];
  toolCallReported?: boolean | 'update';
  locations?: ChatEventDataMap['permission_request']['locations'];
  toolName?: string;
  rawInput?: unknown;
  options: readonly PermissionOption[];
  subagentId?: string;
  reason?: PermissionReason;
  /** The tool call the request is for, when the CLI says (to see whether it then ran). */
  toolCallId?: string;
  /** When the runtime took the request (runtime clock, ms). */
  createdAt: number;
}

export class ChatAgentRuntime implements AgentRuntime {
  readonly kind = 'chat' as const;
  private readonly requestRunId = randomUUID();

  getRequestRunId(): string { return this.requestRunId; }
  readonly agentId: string;

  private session: ChatDriverSession | undefined;
  private sessionId: string;
  private seq: number;
  private state: ChatSessionState = 'starting';
  private receivedInput = false;
  /** Non-zero while stop preservation holds a freeze over client-queue mutations (#4765). */
  private queueFreezeCount = 0;
  private recoveryFreeze: QueueStopFreezeHandle | undefined;
  private restartRefusalNotified = false;
  private takingRestartQueue = false;
  private restartCustody: ChatRestartCustody | undefined;
  private restoredRestartCustody: ChatRestartCustody | undefined;
  private returnedRestartCustody: ChatRestartCustody | undefined;
  private readonly restartStoppedSessions = new WeakSet<ChatDriverSession>();
  private restartExitConfirmed = false;
  private restartStopAttempted = false;
  private restartWithdrawalsRecorded = false;
  private restartStopSession: ChatDriverSession | undefined;
  private restartPendingOpen: Promise<void> | undefined;
  private guardUnmatchedResumedTurns = false;
  private sessionHadOriginInput = false;
  private restartResume: { hadOriginInput: boolean } | undefined;
  private readonly consumption = new WeakMap<ChatDriverSession, {
    inputs: Map<string, { pending?: symbol; input: TurnInput; federation: NonNullable<ReturnType<typeof prepareFederationInput>>['receipt'][]; turnId?: string; provisionalTurnId?: string; futureQueued?: boolean; possibleTurnId?: string; possibleTurnEnded?: true }>;
    receipts: Map<string, ChatTurnInputReceipt>;
    lostUnresolved: boolean;
    contradictions: Set<string>;
  }>();
  private readonly acceptedInputs = new WeakMap<ChatDriverSession, { inputs: Map<string, { taskIds: string[]; turnId?: string; pending?: symbol; waitTurnId?: string }>; ended: Set<string>; progress: Map<symbol, string> }>();
  private readonly directDispatches = new Map<symbol, { session: ChatDriverSession; messageId: string; taskId?: string; restartUnknown: () => void }>();
  private readonly directPreparations = new Map<symbol, { session: ChatDriverSession; messageId: string; taskId?: string }>();
  private readonly drainCompletions = new WeakMap<ChatDriverSession, Promise<void>>();
  private turnId: string | undefined;
  /** When the running turn started, for status timestamps (Annex). */
  private turnStartedAt: number | null = null;
  /**
   * Requests whose answer the runtime itself wrote to the transcript. A driver
   * that also reports its own answer (Claude, Codex) would otherwise write a
   * second permission_resolved or question_resolved for one click.
   */
  private readonly answeredHere = new Set<string>();
  /**
   * A permission resolution the driver reported while the runtime's own answer
   * to it was in flight, kept until that answer settles: if the driver then
   * refuses the answer, this is what the provider decided.
   */
  private readonly closedInFlight = new Map<string, Extract<ChatEventDraft, { type: 'permission_resolved' }>>();
  private nativeSessionId: string | undefined;
  /** How the last session open went with a requested resume, for chat start telemetry (#2304). */
  private resumeOpen: { honored: boolean; timing?: ChatResumeTiming } | undefined;
  private capabilities: ChatCapabilities | undefined;
  /** The current session's capability, level, picker and command events (getSessionControlEvents). */
  private controlEvents: ChatEvent[] = [];
  /** What the provider itself reported this session offers the model (#2855), and its MCP handshakes. */
  private providerInventory: ChatProviderInventory | undefined;
  private mcpHandshakes: ChatMcpServer[] | undefined;
  private displayRunId: string | undefined;
  private detailsRecorder: ChatDetailsRecorder | undefined;
  private pendingTrace?: ChatTraceContext;
  private pendingTraceAssigned = false;
  private turnTrace?: ChatTraceContext;
  private readonly queued: QueuedMessage[] = [];
  /** Shifted out of the queue, but still waiting for the pre-prompt hook. */
  private pendingDispatch: QueuedMessage | undefined;
  /** Its send has started on this session and not yet settled, so the provider may or may not have it. */
  private dispatchInFlight: { item: QueuedMessage; session: ChatDriverSession } | undefined;
  /**
   * Items whose send was still out when its session went away, or failed
   * without proof, for that attempt, that the provider never admitted it
   * (#5187). The provider may have them, so they are never resent, never
   * reported as dropped and never acknowledged: each is settled once as
   * 'uncertain', durably, before its warning is shown.
   */
  private readonly uncertainDispatches = new WeakSet<QueuedMessage>();
  /**
   * Per session: its uncertain dispatches and what is known of each since.
   * Only a native turn the provider named for that attempt, seen to start and
   * end, resolves one; nothing else (a generic, system or other turn, an
   * expiry, a late failure) does. One that may still show up as provider
   * work keeps the session from reading as idle; none holds input (option A).
   */
  private readonly uncertainBySession = new WeakMap<ChatDriverSession, Map<QueuedMessage, UncertainAttempt>>();
  /** Sessions this runtime let go of: no queued item is dispatched to one, and input to it is held. */
  private readonly retiredSessions = new WeakSet<ChatDriverSession>();
  /** Resolves once a session is retired, so a drain stops waiting on its send. */
  private readonly sessionTerminals = new WeakMap<ChatDriverSession, { done: Promise<void>; resolve: () => void }>();
  /** Sessions whose events a pump is still reading. */
  private readonly pumping = new WeakSet<ChatDriverSession>();
  /** Sessions a failed close kept after their pump had exited: nothing can show they are live. */
  private readonly unobservedSessions = new WeakSet<ChatDriverSession>();
  /** Per uncertain item: its settlement, awaited, then its warning. */
  private readonly uncertainPublications = new WeakMap<QueuedMessage, Promise<void>>();
  /** Uncertain settlements still under way: nothing ends or replaces the session before they finish. */
  private readonly unfinishedSettlements = new Set<Promise<void>>();
  /** Which open of this runtime a session is. Settlement correlation only, never a deduplication key. */
  private readonly sessionGenerations = new WeakMap<ChatDriverSession, number>();
  private generation = 0;
  /**
   * Held by a session's queued dispatch in progress, from its first step until
   * it returns (runAgentWork only counts work). Per session: an old session's
   * dispatch still winding down never holds back its replacement's queue.
   */
  private readonly drainClaims = new WeakMap<ChatDriverSession, symbol>();
  /** A fatal failure is ending this runtime: nothing replaces the session it let go of. */
  private failing = false;
  private heldWarningTimer: ReturnType<typeof setTimeout> | undefined;
  private queueExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  private lastHeldWarningAt: number | undefined;
  private readonly inFlightTools = new Map<string, string | undefined>();
  /**
   * Source-scoped `(subagentId, toolCallId) -> live turnId | null` (`null` marks unowned or colliding reuse
   * so prompts never borrow stale, unowned, or cross-turn provenance; ended-turn entries expire on turn_ended, #5261).
   */
  private readonly toolCallTurns = new Map<string, string | null>();
  private publishedQueueState = { queuedMessageIds: [] as string[], queueStateSeq: 0 };
  /** The session whose drainQueue is sending the next queued item: the turn it starts hasn't begun yet. */
  private drainingSession: ChatDriverSession | undefined;
  /**
   * Only a drain on the current session counts. An old session's send that
   * never settles cannot hold later input, or come back as pending work when
   * a later session goes away too (#5187). A session a failed close keeps
   * is current again, so its drain counts again until it finishes. It counts
   * from the claim, before anything awaits, so a direct send cannot overtake
   * a queued item while the dispatch waits to begin. A claim with nothing
   * queued has nothing to protect and does not count, as before the claim
   * existed: a send waiting on the turn end that took the claim routes as
   * the turn's end leaves it (#5195).
   */
  private get draining(): boolean {
    const session = this.session;
    return session !== undefined
      && (this.drainingSession === session || (this.drainClaims.has(session) && this.queued.length > 0));
  }
  private queueWaitingForWork = false;
  private pendingTurns = new Set<symbol>();
  private pendingTraceOwner: symbol | undefined;
  private observedTurnStarts = 0;
  private turnPublication?: { session: ChatDriverSession; owner: symbol; done: Promise<void>; release: () => void };
  /**
   * Receiptless idle prompts awaiting an observed start. A generic start
   * releases this admission hold, but cannot prove every accepted prompt
   * joined it: pendingTurns accounts for progress independently of identity.
   */
  private readonly receiptlessStarts = new Set<symbol>();
  /** Native queued admission holds; these slots are not an ownership map. */
  private readonly receiptlessQueuedStarts = new Set<symbol>();
  /** Generic progress never resolves the identity of overlapping accepted inputs. */
  private receiptlessOwnershipUnknown = false;
  private readonly receiptlessSubmissions = new Set<symbol>();
  private readonly unknownInputTurns = new Set<string>();
  /** The messages each reserved turn carries, until its turn starts. */
  private readonly reservedInputs = new Map<symbol, TurnInput[]>();
  /** The messages the current turn and the last few carried, by turn id. */
  private readonly turnInputs = new Map<string, TurnInput[]>();
  /** Replaced only when clearContext revokes this conversation's reservations. */
  private submissionOwner = Symbol();
  /** Native receipts can share a turn. Ownership is local to one driver session. */
  private readonly nativeSubmissions = new WeakMap<ChatDriverSession, {
    inFlight: number;
    active?: string;
    /** The latest native start, while its turn runs. */
    current?: NativeStart;
    /** Starts seen while a receipt was out, the latest few: what a receipt can name. */
    observed: Map<string, NativeStart>;
    /** An older start was forgotten: a receipt naming no remembered start may name it. */
    overflowed: boolean;
    pending: Map<symbol, string>;
  }>();
  private readonly permissions = new Map<string, PendingPermission>();
  /**
   * What the CLI asked, recorded before the request is published (listeners
   * may read it at once) and dropped when it settles. Read-only copies go out
   * through listPendingPermissions.
   */
  private readonly permissionRequests = new Map<string, PendingPermissionRequest>();
  /** The level the session runs at now, as far as is known; never Full access before it is confirmed. */
  private liveLevel: PermissionLevel | undefined;
  /** The session a setLevel took effect on: what its handshake said about the level is out of date. */
  private levelSetOn: ChatDriverSession | undefined;
  /** The last call denied as unattended (a digest), and how many times in a row. */
  private lastDenied: { call: string; count: number } | undefined;
  private resumingQueue = false;
  /** Questions awaiting an answer, so a late or duplicate answer is ignored. */
  private readonly questions = new Set<string>();
  private readonly questionRequests = new Map<string, ChatPendingAsksSnapshot['questions'][number]>();
  /** Turn ownership of open questions so turn_ended retires only turn-owned waits (#5261). */
  private readonly questionTurns = new Map<string, string | undefined>();
  /** Open questions that went to the parent orchestrator rather than the user, as asked. */
  private readonly routedQuestions = new Map<string, ChatEventDataMap['question']>();
  /** Voice call talk the agent never received, for the next person's message. In memory only. */
  private readonly voiceTranscript = new VoiceCallContextQueue();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastActivityAt: number | null = null;
  private lastRealProgressAt: number | null = null;
  private sleptAfterMs: number | undefined;
  private ended = false;
  /** Latched once stop() has been requested so callers never fall back to PTY after explicit stop. */
  private stopRequested = false;
  /** A stop is under way or done. Unlike stopRequested (wasStopped), a failed close that keeps the session clears it. */
  private stopping = false;
  private stopInFlight: Promise<void> | undefined;
  /** clearContext() is replacing the driver session: no session is open, but chat still runs the agent. */
  private swapping = false;
  /** The old driver can still produce events until its close succeeds. */
  private closingForClear: Promise<void> | undefined;
  /** Identifies the one clear that owns a context replacement across awaits. */
  private contextReplacement: symbol | undefined;
  /** Aborts the driver start in progress, if any. */
  private opening: AbortController | undefined;
  private systemPromptApplied = false;
  private startNoticesEmitted = false;
  /** Serializes stamping so seq order matches transcript and bus order. */
  private emitChain: Promise<void> = Promise.resolve();
  /** Tool calls this agent never shows (concealed-tools), so their updates are dropped too. */
  private readonly concealedToolCalls = new Set<string>();
  private readonly telemetryExportDisplay = new TelemetryExportToolDisplay();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly stateListeners = new Set<(state: ChatSessionState) => void>();
  private readonly exitListeners = new Set<(info: RuntimeExitInfo) => void>();
  private readonly eventListeners = new Set<(event: ChatEvent) => void>();

  /** Stores images out of events, or drops them while rich chat content is off. */
  private readonly media: ChatMediaPolicy;

  constructor(private readonly opts: ChatAgentRuntimeOptions) {
    this.agentId = opts.agentId;
    this.sessionId = opts.sessionId ?? opts.newId?.() ?? randomUUID();
    this.seq = opts.lastSeq ?? 0;
    if (this.seq === 0) resetAnnexChatTail(this, this.sessionId);
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? randomUUID;
    this.media = new ChatMediaPolicy({
      agentId: opts.agentId,
      enabled: () => opts.richMedia?.() === true,
      cwd: () => opts.cwd,
      resolveAsset: async (assetId) => this.session?.resolveMediaAsset?.(assetId),
    });
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  async start(mission?: string | ContentBlock[], routed?: RoutedMessagePart[]): Promise<void> {
    const resumedInputs = !mission ? captureFederationInputs() : [];
    if (resumedInputs.length) {
      await activateLocalCausalInput(this.agentId, resumedInputs);
      prepareFederationInputs(this.agentId, resumedInputs, 'prompt', this.sessionId);
    }
    if (this.seq > 0) {
      const sessionId = this.sessionId;
      // This is startup hydration for a continued transcript. A failed read leaves
      // the tail unavailable so Annex uses the authoritative transcript fallback.
      try {
        const fold = await readChatSessionFold(this.agentId, sessionId);
        if (!this.stopRequested && !this.ended && this.sessionId === sessionId) resetAnnexChatTail(this, sessionId, this.seq, fold);
      } catch { /* telemetry-exempt: Annex falls back to the transcript. */ }
    }
    await this.openSession(this.opts.resumeNativeSessionId, undefined, resumedInputs.length > 0, this.opts.continueLatest);
    if (mission && (typeof mission !== 'string' || mission.trim() !== '')) {
      await this.sendMessage(mission, { source: 'mission', delivery: 'prompt', ...(routed && { routed }), ...(this.opts.beforeInput && { beforeInput: this.opts.beforeInput }) });
    }
  }

  /** True once stop() has been called, even if the session never opened. */
  get wasStopped(): boolean {
    return this.stopRequested;
  }

  private async openSession(resumeNativeSessionId: string | undefined, assertAuthorized?: () => void, initialOriginInput = false, continueLatest = false): Promise<void> {
    // A fatal failure let go of the last session; the runtime ends, nothing replaces it.
    if (this.failing) throw new Error('The chat session is ending after a failure.');
    let expected = this.session;
    const check = assertAuthorized && (() => {
      assertAuthorized();
      if (this.ended || this.session !== expected) throw new Error('The original chat session changed.');
    });
    check?.();
    // A new driver session never echoes answers given in the old one.
    this.answeredHere.clear();
    this.closedInFlight.clear();
    this.lastDenied = undefined;
    await this.setState('starting');
    check?.();
    // A new session (start, /clear) runs at the spawn level, whatever the
    // old one was set to: record it for the helper ceiling (#2228), and drop
    // the user's level from the old session.
    this.recordLevel(this.opts.level, 'lower');
    // The old session's report never speaks for the new one. Cleared before the start: a provider can report during it.
    this.providerInventory = undefined;
    this.mcpHandshakes = undefined;
    this.lastRealProgressAt = null;
    this.displayRunId = randomUUID();
    this.detailsRecorder = new ChatDetailsRecorder(this.displayRunId);
    const session = await this.startDriverSession(resumeNativeSessionId, check);
    try { check?.(); }
    catch (error) {
      void session.close().catch((): void => undefined);
      throw error;
    }
    this.session = session;
    this.sessionHadOriginInput = initialOriginInput || !!resumeNativeSessionId && this.restartResume?.hadOriginInput === true;
    this.guardUnmatchedResumedTurns = !!resumeNativeSessionId && this.restartResume !== undefined;
    this.sessionGenerations.set(session, ++this.generation);
    if (session.onTurnInputReceipt) {
      const consumption = { inputs: new Map(), receipts: new Map(), lostUnresolved: false, contradictions: new Set<string>() };
      this.consumption.set(session, consumption);
      session.onTurnInputReceipt(receipt => {
        if (this.session !== session || this.ended) return;
        if (!receipt.inputIds && !receipt.invalid) return;
        consumption.receipts.set(receipt.turnId, receipt);
        while (consumption.receipts.size > TURN_INPUT_HISTORY) {
          const oldest = consumption.receipts.keys().next().value!;
          consumption.receipts.delete(oldest);
          if (oldest !== this.turnId) consumption.contradictions.delete(oldest);
        }
        if (this.turnId === receipt.turnId) this.applyInputReceipt(session, receipt.turnId);
      });
    }
    expected = session;
    agentRegistry.setUserLaunchAccess(this.agentId, undefined);
    this.recordLevel(this.opts.level, 'report');
    this.capabilities = session.capabilities;
    this.noteNativeSessionId(session.nativeSessionId ?? resumeNativeSessionId);
    this.resumeOpen = resumeNativeSessionId
      ? { honored: this.nativeSessionId === resumeNativeSessionId, ...(session.resumeTiming && { timing: session.resumeTiming }) }
      : undefined;
    appLog('core:chat', 'info', 'Chat session open', {
      meta: {
        agentId: this.agentId,
        driver: this.opts.driverId,
        nativeSessionId: this.nativeSessionId ?? null,
        requestedResumeId: resumeNativeSessionId ?? null,
        // False when the CLI started fresh instead of resuming (e.g. the old session was gone).
        resumeHonored: this.resumeOpen?.honored ?? null,
      },
    });
    await this.emit({
      type: 'session_started',
      data: {
        driver: this.opts.driverId,
        provider: this.opts.provider,
        cwd: this.opts.cwd,
        resumed: !!resumeNativeSessionId || continueLatest,
        nativeSessionId: this.nativeSessionId,
        level: this.opts.level,
        capabilities: session.capabilities,
      },
    });
    check?.();
    if (!this.startNoticesEmitted) {
      this.startNoticesEmitted = true;
      for (const notice of this.opts.startNotices ?? []) {
        await this.emit({ type: 'notice', data: notice });
        check?.();
      }
    }
    await this.setState('idle');
    check?.();
    this.armIdleTimer();
    void this.pump(session);
  }

  /**
   * The driver start, cancellable: stop() or abandon() rejects it at once
   * instead of waiting for the driver to give up, and a session that still
   * arrives afterwards is closed, not adopted.
   */
  private async startDriverSession(resumeNativeSessionId: string | undefined, assertAuthorized?: () => void): Promise<ChatDriverSession> {
    assertAuthorized?.();
    if (this.ended) throw new ChatStartCancelledError();
    const opening = new AbortController();
    this.opening = opening;
    this.restartExitConfirmed = false;
    this.restartWithdrawalsRecorded = false;
    this.restartStopSession = undefined;
    const pending = this.opts.startSession(resumeNativeSessionId, opening.signal, assertAuthorized);
    const physicalOpen = pending.then(session => { this.restartStopSession = session; }, () => {});
    this.restartPendingOpen = physicalOpen;
    void physicalOpen.then(() => { if (this.restartPendingOpen === physicalOpen) this.restartPendingOpen = undefined; });
    try {
      return await new Promise<ChatDriverSession>((resolve, reject) => {
        const onAbort = () => reject(new ChatStartCancelledError());
        opening.signal.addEventListener('abort', onAbort, { once: true });
        pending.then(
          (session) => {
            opening.signal.removeEventListener('abort', onAbort);
            if (opening.signal.aborted) {
              void session.close().catch((): void => undefined);
              return;
            }
            try { assertAuthorized?.(); }
            catch (error) { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */
              void session.close().catch((): void => undefined);
              reject(error);
              return;
            }
            resolve(session);
          },
          (err) => {
            opening.signal.removeEventListener('abort', onAbort);
            reject(opening.signal.aborted ? new ChatStartCancelledError() : err);
          },
        );
      });
    } finally {
      if (this.opening === opening) this.opening = undefined;
    }
  }

  private cancelOpening(): void {
    const opening = this.opening;
    this.opening = undefined;
    opening?.abort();
  }

  private async pump(session: ChatDriverSession): Promise<void> {
    // How the driver says its CLI ended. The runtime writes the one
    // session_ended itself, from this, when the stream finishes (#4357).
    let reported: ChatEventDataMap['session_ended'] | undefined;
    let streamFailed = false;
    this.pumping.add(session);
    try {
      for await (const incoming of session.events) {
        if (this.closingForClear) await this.closingForClear;
        if (this.session !== session) break;
        // The runtime wrote this run's session_started; a driver's own start
        // carries facts learned at its handshake, written as session_info.
        let draft = incoming.type === 'session_started' ? startFacts(incoming.data) : incoming;
        // observe() applies the level in this same tick, so no setLevel can finish between the two. emit() checks again.
        draft = draft && this.withoutStaleLevel(session, draft);
        if (!draft) continue;
        if (draft.type === 'session_ended') {
          reported = draft.data;
          continue;
        }
        if (draft.type === 'session_state') {
          await this.applyDriverState(draft.data.state);
          continue;
        }
        if (this.isEchoedAnswer(draft)) continue;
        const publication = draft.type === 'turn_started' || draft.type === 'turn_ended'
          ? this.beginTurnPublication(session) : undefined;
        try {
          await this.observe(draft);
          // Observation retains native settlement identities. Only the display
          // copy reaches transcript, listeners and the mirrored prompt below.
          const native = draft;
          draft = this.telemetryExportDisplay.project(draft);
          if (this.closingForClear) await this.closingForClear;
          if (this.session !== session) break;
          this.noteUncertainTurn(session, draft);
          // Before it is published: a request nobody has to answer alerts nobody.
          if (native.type === 'permission_request' && draft.type === 'permission_request') {
            if (await this.denyUnattended(native, draft)) continue;
            this.lastDenied = undefined;
          }
          // A person sees it from here, however soon it is answered. One routed to the parent is not theirs.
          if (draft.type === 'question' && !draft.data.routedTo) this.lastDenied = undefined;
          // Installation prompts have a dedicated live projection and no chat history row.
          if ((draft.type !== 'permission_request' && draft.type !== 'permission_resolved') || this.ordinaryPermissions()) {
            await this.emit(draft, session);
          }
          if (this.closingForClear) await this.closingForClear;
          if (this.session !== session) break;
          if (draft.type === 'turn_started' && draft.data.trigger !== 'system' && this.turnId) this.applyInputReceipt(session, this.turnId);
          await this.afterEvent(draft, publication?.release);
        } finally { publication?.release(); }
      }
    } catch (err) { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */
      if (this.closingForClear) await this.closingForClear;
      if (this.session === session) {
        streamFailed = true;
        const owns = this.opts.installationOwnsOutput;
        const message = owns ? INSTALLATION_STREAM_FAILURE : err instanceof Error ? err.message : String(err);
        await this.emit({ type: 'error', data: { code: 'driver_stream_failed', message, fatal: true } },
          owns ? session : undefined);
        // Don't leave the CLI running behind a session we're about to end.
        await session.close().catch((): void => undefined);
      }
    }
    this.pumping.delete(session);
    // The stream ends when the CLI process exits. A replaced session (clearContext) is not an end.
    // A crash (the driver's 'error') ends as one, with the CLI's exit code.
    if (this.closingForClear) await this.closingForClear;
    if (this.restartStoppedSessions.has(session)) return;
    if (this.session === session && !this.ended) {
      this.session = undefined;
      const crashed = reported?.reason === 'error' || (!!this.opts.installationOwnsOutput && streamFailed);
      const exitCode = this.opts.installationOwnsOutput && !Number.isSafeInteger(reported?.exitCode) ? undefined : reported?.exitCode;
      this.retireSession(session, 'session_close', crashed ? 'error' : 'process_exit');
      await this.end(crashed ? 'error' : 'process_exit', crashed ? exitCode : exitCode ?? 0,
        this.opts.installationOwnsOutput ? undefined : reported?.message, session.hasExited?.() === true);
    }
  }

  private terminalOf(session: ChatDriverSession): { done: Promise<void>; resolve: () => void } {
    let terminal = this.sessionTerminals.get(session);
    if (!terminal) {
      let resolve!: () => void;
      const done = new Promise<void>((finish) => { resolve = finish; });
      terminal = { done, resolve };
      if (this.retiredSessions.has(session)) resolve();
      this.sessionTerminals.set(session, terminal);
    }
    return terminal;
  }

  /**
   * This runtime lets go of the session: nothing more is dispatched to it, a
   * drain waiting on its send stops waiting, and a queued item whose send is
   * still out on it becomes uncertain, once (#5187). Called where the session
   * is detached or its end is observed, before anything awaits: a send outcome
   * that arrives after this point, including a failure the close causes, can
   * never make the item definite or retryable.
   */
  private retireSession(session: ChatDriverSession | undefined, reason: QueueDropReason, sessionEndReason?: SessionEndReason): void {
    if (!session || this.retiredSessions.has(session)) return;
    this.retiredSessions.add(session);
    this.terminalOf(session).resolve();
    const inFlight = this.dispatchInFlight;
    if (inFlight?.session !== session) return;
    this.dispatchInFlight = undefined;
    this.markUncertain(inFlight.item, session, reason, sessionEndReason);
  }

  /** Taken back into use; it still dispatches nothing while it is held (see isHeld). */
  private reviveSession(session: ChatDriverSession): void {
    this.retiredSessions.delete(session);
    this.sessionTerminals.delete(session);
  }

  /**
   * Current, but not trusted with input (#5187): nothing reads its events, so
   * nothing could show what input to it does. Queued items stay queued and new
   * input joins them until the session ends or is replaced. An uncertain
   * dispatch does not hold input (option A): later input goes on after its
   * warning, and only work that depends on its authority waits, through the
   * federation ownership fence it raised.
   */
  private isHeld(session: ChatDriverSession): boolean {
    return this.unobservedSessions.has(session);
  }

  /** Uncertain dispatches on this session whose outcome may still show up as provider work. */
  private unresolvedUncertain(session: ChatDriverSession): number {
    let count = 0;
    for (const attempt of this.uncertainBySession.get(session)?.values() ?? []) {
      if (attempt.state === 'outstanding' || attempt.state === 'accepted' || attempt.state === 'started') count++;
    }
    return count;
  }

  /**
   * A failed close kept this session. Its pointer and display run come back
   * so a stop can be retried and the run stays visible, but liveness is not
   * assumed: it stays held for good if its pump already exited. Uncertain
   * dispatches on it were already settled and warned about; they hold
   * nothing. wasStopped stays true.
   */
  private keepAfterFailedClose(session: ChatDriverSession, recorder: { details: ChatDetailsRecorder | undefined; runId: string | undefined }): void {
    this.session = session;
    this.stopping = false;
    this.detailsRecorder = recorder.details;
    this.displayRunId = recorder.runId;
    this.reviveSession(session);
    if (!this.pumping.has(session)) this.unobservedSessions.add(session);
    if (!this.isHeld(session)) {
      this.resumeSubmissionQueue(session);
      return;
    }
    appLog('core:chat', 'warn', 'Chat session kept after a failed close; holding input', {
      meta: { agentId: this.agentId, pumping: this.pumping.has(session), uncertain: this.uncertainBySession.get(session)?.size ?? 0 },
    });
  }

  /**
   * Correlates turn events with uncertain dispatches, after the event is
   * observed (so this.turnId names its turn) and before it is handled. An
   * attempt is resolved only by the native turn its receipt named, seen to
   * start and then end under the same turn id.
   */
  private noteUncertainTurn(session: ChatDriverSession, draft: ChatEventDraft): void {
    const attempts = this.uncertainBySession.get(session);
    if (!attempts?.size || this.session !== session) return;
    if (draft.type === 'turn_started') {
      const nativeId = draft.data.nativeTurnId;
      if (!nativeId || draft.data.trigger === 'system' || !this.turnId) return;
      for (const attempt of attempts.values()) {
        if (attempt.state === 'accepted' && attempt.nativeTurnId === nativeId) { attempt.state = 'started'; attempt.turnId = this.turnId; }
      }
      return;
    }
    if (draft.type !== 'turn_ended') return;
    const turnId = draft.turnId ?? this.turnId;
    let resolved = false;
    for (const attempt of attempts.values()) {
      if (attempt.state === 'started' && turnId !== undefined && attempt.turnId === turnId) { attempt.state = 'resolved'; resolved = true; }
    }
    if (resolved) {
      appLog('core:chat', 'info', 'Uncertain queued chat dispatch matched its finished native turn', { meta: { agentId: this.agentId } });
    }
  }

  /**
   * The provider may or may not have this item. It is neither resent nor
   * settled as dropped: an Action or group-project consumer would read
   * 'dropped' as safe to deliver again. It is settled once as 'uncertain',
   * with its attempt and session generation, and the consumer's persistence
   * is awaited before the warning goes out (#5195). Causal ownership of input
   * becomes unknown, so authority-dependent work stays fenced; other input
   * goes on (option A).
   */
  private markUncertain(item: QueuedMessage, session: ChatDriverSession, reason: QueueDropReason, sessionEndReason?: SessionEndReason, handoffEntered?: boolean): void {
    if (this.uncertainDispatches.has(item)) return;
    this.uncertainDispatches.add(item);
    let attempts = this.uncertainBySession.get(session);
    if (!attempts) { attempts = new Map(); this.uncertainBySession.set(session, attempts); }
    attempts.set(item, { state: 'outstanding' });
    if (!session.sendWithReceipt) this.receiptlessOwnershipUnknown = true;
    markFederationInputOwnershipUnknown(this.agentId);
    appLog('core:chat', 'warn', 'Queued chat message outcome unknown', {
      meta: {
        ...this.heldTurnContext(),
        messageId: item.messageId,
        source: item.source,
        messageCount: item.parts.length,
        waitedMs: Math.max(0, this.now() - item.queuedAt),
        reason,
        ...(sessionEndReason && { sessionEndReason }),
        ...(handoffEntered !== undefined && { handoffEntered }),
      },
    });
    const meta: ActionQueueSettlementMeta = { ...(item.attemptId && { attemptId: item.attemptId }), runtimeGeneration: this.sessionGenerations.get(session) ?? 0 };
    // The conversation it was sent in: a clear changes the id only after this settles.
    const publication = this.publishUncertain(item, meta, this.sessionId);
    this.uncertainPublications.set(item, publication);
    this.unfinishedSettlements.add(publication);
    void publication.finally(() => this.unfinishedSettlements.delete(publication));
  }

  /**
   * The uncertain item's one terminal record, in order, each once. First its
   * settlement, awaited so a consumer can persist it. Then its row:
   * delivery_unknown, published unsaved at once and saved only on the
   * ledger's commit for exactly this message (publishDeliveryUnknown). A
   * failed or slow save leaves it unsaved: never delivered, never resent.
   * Then the warning. A late outcome changes none of these.
   */
  private async publishUncertain(item: QueuedMessage, meta: ActionQueueSettlementMeta, sessionId: string): Promise<void> {
    const callback = item.actionQueue?.onSettled;
    if (item.actionQueue) delete item.actionQueue.onSettled;
    if (callback) {
      try { await callback('uncertain', meta); }
      catch (err) {
        // telemetry-exempt: logged locally; the warning still goes out, but the receipt may not be durable.
        appLog('core:chat', 'error', 'Could not record an uncertain Action queue receipt', { meta: { agentId: this.agentId, messageId: item.messageId, error: err instanceof Error ? err.message : String(err) } });
      }
    }
    const messageIds = [item.messageId];
    const saved = await publishDeliveryUnknown({
      messageIds,
      persist: () => persistDeliveryUnknown({ agentId: this.agentId, sessionId, messageIds, ...(item.attemptId && { attemptId: item.attemptId }) }),
      publish: (durable) => this.emitQueueTransition({ messageIds, status: 'delivery_unknown', ...(!durable && { durable: false as const }) }),
    }).catch((error: unknown) => ({ state: 'failed' as const, error }));
    if (saved.state !== 'durable') {
      const step = saved.state === 'failed' ? (saved.error as { step?: unknown } | null)?.step : undefined;
      // telemetry-exempt: logged locally without message content; the row stays an unsaved unknown.
      appLog('core:chat', 'warn', 'Delivery-unknown record not saved', {
        meta: { agentId: this.agentId, messageId: item.messageId, result: saved.state, ...(typeof step === 'string' && { step }) },
      });
    }
    await this.emit({
      type: 'notice',
      data: {
        level: 'warn',
        code: 'queued_delivery_unknown',
        message: 'Delivery unknown: a queued message may or may not have reached the agent. It was not sent again; send it again if it is still needed.',
      },
    });
  }

  /** Every uncertain settlement so far has finished: persisted, then warned. */
  private async uncertainSettled(): Promise<void> {
    while (this.unfinishedSettlements.size) await Promise.all([...this.unfinishedSettlements]);
  }

  /**
   * Nothing of this item reached the transport, and its session went away.
   * While a close is under way it goes back to the front of the queue, so the
   * end drops it or a session the failed close keeps sends it, once. Otherwise
   * it is dropped here, unless something already accounted for it.
   */
  private returnUnsent(item: QueuedMessage): void {
    if (this.pendingDispatch === item) this.pendingDispatch = undefined;
    else if (this.dispatchInFlight?.item === item) this.dispatchInFlight = undefined;
    else return;
    if (!this.ended && !this.swapping && this.session === undefined) {
      this.queued.unshift(item);
      this.armHeldWarning();
      this.armQueueExpiry();
      return;
    }
    this.logQueueChange('dropped', item, this.ended || this.stopping ? 'session_close' : 'replace');
    this.settleQueued(item, 'dropped');
  }

  /** The send's outcome, or nothing once the session is retired with the send still out. */
  private sendOrTerminal(session: ChatDriverSession, sending: Promise<MessageDelivery>): Promise<SendOutcome | undefined> {
    const settled = sending.then((delivery): SendOutcome => ({ ok: true, delivery }), (error: unknown): SendOutcome => ({ ok: false, error }));
    const terminal = this.terminalOf(session).done.then((): undefined => undefined);
    return Promise.race([settled, terminal]);
  }

  /**
   * An uncertain item's send settled. Diagnostic only: no settlement, no
   * federation acknowledgement and no delivery transition, so a late outcome
   * never changes the item's receipt or acknowledges its notice (#5195). An
   * acceptance that names a native turn lets that turn resolve the attempt;
   * one already completed resolves it now. A failure resolves nothing.
   *
   * What the receipt names is read from the start recorded when it arrived,
   * also when it arrives while the session is let go of: only a non-system
   * start seen to end resolves it; one still running resolves it when its own
   * turn ends; a system start, or a start that may have been forgotten, never.
   */
  private lateOutcome(session: ChatDriverSession, item: QueuedMessage, outcome: SendOutcome, receipt?: ReceiptStart): void {
    const attempt = this.uncertainBySession.get(session)?.get(item);
    if (attempt?.state === 'outstanding') {
      const turn = receipt?.turn;
      const start = receipt?.start;
      if (!outcome.ok || !turn || receipt?.forgotten) attempt.state = 'unresolvable';
      else if (turn.completed) attempt.state = 'resolved';
      // A provider's own turn carries none of the input.
      else if (start?.system) attempt.state = 'unresolvable';
      else if (start?.ended) attempt.state = 'resolved';
      else if (start) { attempt.state = 'started'; attempt.turnId = start.turnId; }
      else { attempt.state = 'accepted'; attempt.nativeTurnId = turn.id; }
    }
    appLog('core:chat', 'info', 'Queued chat message late outcome', {
      meta: { agentId: this.agentId, messageId: item.messageId, source: item.source, outcome: outcome.ok ? 'accepted' : 'failed' },
    });
    if (attempt?.state === 'resolved' && this.session === session && !this.isHeld(session)) this.resumeSubmissionQueue(session);
  }

  /**
   * A driver's own report of an answer the runtime already recorded. Any
   * decision counts, 'cancelled' included (Codex "Deny and stop the turn"):
   * the runtime wrote that answer. A driver's cancellation of a request the
   * runtime never answered (an interrupt) isn't an echo and goes through.
   */
  private isEchoedAnswer(draft: ChatEventDraft): boolean {
    if (draft.type === 'permission_resolved') {
      if (!this.answeredHere.delete(`p:${draft.data.requestId}`)) return false;
      if (this.permissions.has(draft.data.requestId)) this.closedInFlight.set(draft.data.requestId, draft);
      return true;
    }
    if (draft.type === 'question_resolved') return this.answeredHere.delete(`q:${draft.data.requestId}`);
    return false;
  }

  /**
   * Note that the runtime records this answer itself, before the driver is
   * told, so the driver's echo is dropped whichever arrives first. Returns the
   * undo, for when the driver call fails and nothing was answered.
   */
  private answerHere(kind: 'p' | 'q', requestId: string, session?: ChatDriverSession): () => void {
    const key = `${kind}:${requestId}`;
    this.answeredHere.add(key);
    return () => {
      if (!session || this.isSameLiveSession(session)) this.answeredHere.delete(key);
    };
  }

  /**
   * The driver refused the runtime's answer after reporting that the provider
   * had already closed the request: write the provider's record, which was
   * held back as an echo, and close the request instead of reopening it.
   */
  private async settleClosedInFlight(requestId: string, session?: ChatDriverSession): Promise<boolean> {
    if (session && !this.isSameLiveSession(session)) return true;
    const closed = this.closedInFlight.get(requestId);
    this.closedInFlight.delete(requestId);
    if (!closed) return false;
    const ownerTurn = this.permissions.get(requestId)?.turnId;
    await this.emitAnswer(ownerTurn && !closed.turnId ? { ...closed, turnId: ownerTurn } : closed);
    await this.settleProviderClosure(closed.data, session ?? this.session);
    return true;
  }

  /** Whether any permission request on this runtime still awaits a decision. */
  private hasUnsettledPermissions(): boolean {
    for (const pending of this.permissions.values()) {
      if (!pending.settled) return true;
    }
    return false;
  }

  /** Whether any open question still awaits a user answer (not routed to a parent). */
  private hasUnroutedQuestions(): boolean {
    for (const id of this.questions) {
      if (!this.routedQuestions.has(id)) return true;
    }
    return false;
  }

  /** Whether the runtime is still attached to the exact live `session`. */
  private isSameLiveSession(session: ChatDriverSession | undefined): session is ChatDriverSession {
    return !!session && !this.ended && !this.stopping && !this.swapping && this.session === session;
  }

  /**
   * Whether an accepted submission still awaits its turn start. Native receipts
   * retain exact pending-turn ownership. Receiptless queue fences are separate
   * from residual UNKNOWN reservations, which stay recorded without blocking
   * the queue (#5187).
   */
  private awaitingTurnStart(session: ChatDriverSession): boolean {
    return session.sendWithReceipt
      ? this.pendingTurns.size > 0
      : this.receiptlessStarts.size + this.receiptlessQueuedStarts.size > 0;
  }

  /** Whether the runtime may dequeue and dispatch the next held message on `session` (#5261). */
  private canDrainQueue(session: ChatDriverSession | undefined = this.session): session is ChatDriverSession {
    return this.isSameLiveSession(session)
      && !session.isClosed?.()
      && this.state === 'idle'
      && this.queueFreezeCount === 0
      && !this.draining
      && this.turnId === undefined
      && !this.awaitingTurnStart(session)
      && this.pendingDispatch === undefined
      && !this.hasUnsettledPermissions()
      && !this.hasUnroutedQuestions();
  }

  /** Whether `session` is currently idle with no open turn, reservation, held queue, or pending prompt (#5261). */
  private isEligibleForIdleTimer(session: ChatDriverSession | undefined = this.session): boolean {
    return this.isSameLiveSession(session)
      && this.state === 'idle'
      && this.queueFreezeCount === 0
      && this.turnId === undefined
      && !this.draining
      && this.pendingTurns.size === 0
      && this.pendingDispatch === undefined
      && this.queued.length === 0
      && !this.hasUnsettledPermissions()
      && !this.hasUnroutedQuestions();
  }

  /**
   * Serialize idle queue resumption so concurrent clearances dispatch at most
   * one queued message and arm the idle timer only when still idle and eligible (#5261).
   */
  private async resumeIdleQueueOnce(session: ChatDriverSession): Promise<void> {
    if (this.resumingQueue || !this.canDrainQueue(session)) return;
    this.resumingQueue = true;
    try {
      // The pump calls this (a question or permission the provider closed): like the turn-end
      // drain, wait only for the hand-off, never on the send itself (#5187).
      if (this.queued.length > 0) await this.drainAfterTurn();
    } finally {
      this.resumingQueue = false;
    }
    if (this.isEligibleForIdleTimer(session)) this.armIdleTimer();
  }

  /**
   * Unified post-permission resume across chat respondPermission, mirrored
   * queue/Annex resolution, and provider closure (#5261).
   */
  private async resumeAfterPermissionCleared(session: ChatDriverSession | undefined): Promise<void> {
    if (!this.isSameLiveSession(session)) return;
    if (this.state !== 'waiting_permission' || this.hasUnsettledPermissions()) return;
    if (this.hasUnroutedQuestions()) {
      await this.setState('waiting_input');
      return;
    }
    if (this.turnId !== undefined) {
      await this.setState('running');
      return;
    }
    await this.setState('idle');
    await this.resumeIdleQueueOnce(session);
  }

  /** A request the provider closed itself: nothing in Clubhouse waits on it any more. */
  private async settleProviderClosure(data: ChatEventDataMap['permission_resolved'], session: ChatDriverSession | undefined = this.session): Promise<void> {
    if (!this.isSameLiveSession(session)) return;
    const pending = this.permissions.get(data.requestId);
    if (!pending) return;
    this.settlePermission(data.requestId, data.decision === 'allow' || data.decision === 'deny' ? data.decision : 'ask', 'closed by provider');
    await this.resumeAfterPermissionCleared(session);
  }

  /** The runtime's own record of an answer, preserving only the request's proven turn ownership (#5261). */
  private async emitAnswer(draft: Extract<ChatEventDraft, { type: 'permission_resolved' | 'question_resolved' }>): Promise<void> {
    if (draft.type !== 'permission_resolved' || this.ordinaryPermissions()) await this.emit(draft);
  }

  private toolCallKey(toolCallId: string, subagentId?: string): string {
    return JSON.stringify([subagentId ?? null, toolCallId]);
  }

  private correlatedToolTurn(toolCallId?: string, subagentId?: string): string | undefined {
    if (!toolCallId || !this.turnId) return undefined;
    const turn = this.toolCallTurns.get(this.toolCallKey(toolCallId, subagentId));
    return turn && turn === this.turnId ? turn : undefined;
  }

  /** The draft without a handshake level older than a setLevel on this session; undefined when nothing is left of it. */
  private withoutStaleLevel(session: ChatDriverSession, draft: ChatEventDraft): ChatEventDraft | undefined {
    return draft.type === 'session_info' && this.levelSetOn === session ? withoutLevel(draft) : draft;
  }

  private async observe(draft: ChatEventDraft): Promise<void> {
    switch (draft.type) {
      case 'turn_started': {
        this.observedTurnStarts++;
        this.receivedInput = true;
        const started: symbol[] = [];
        let progressSlot: symbol | undefined;
        let nativeStart: NativeStart | undefined;
        if (this.session?.sendWithReceipt) {
          const submissions = this.submissionsFor(this.session);
          const nativeId = draft.data.nativeTurnId;
          submissions.active = nativeId;
          // Its turn id is filled in below, once this start names it.
          nativeStart = nativeId ? { nativeId, turnId: '', system: draft.data.trigger === 'system', ended: false } : undefined;
          submissions.current = nativeStart;
          if (nativeId) {
            if (submissions.inFlight) {
              // A receipt that never settles keeps inFlight up: remember only the latest few starts,
              // and that some were forgotten, so a receipt naming one is not taken for a future turn.
              submissions.observed.delete(nativeId);
              submissions.observed.set(nativeId, nativeStart!);
              while (submissions.observed.size > OBSERVED_NATIVE_TURNS) {
                submissions.observed.delete(submissions.observed.keys().next().value!);
                submissions.overflowed = true;
              }
            }
            for (const [token, id] of submissions.pending) {
              if (id !== nativeId) continue;
              this.pendingTurns.delete(token);
              submissions.pending.delete(token);
              started.push(token);
            }
          }
        } else if (draft.data.trigger !== 'system') {
          // One generic input turn may carry several prompts. Do not keep holding
          // later idle input merely because their exact ownership is unknown.
          // Retain unresolved reservations for genuinely separate turns. A
          // provider's own system turn carries none of the accepted input.
          const submitted = [...this.receiptlessSubmissions].filter((token) => this.pendingTurns.has(token));
          if (this.guardUnmatchedResumedTurns && submitted.length === 0) {
            markFederationTurnOwnershipUnknown(this.agentId);
          }
          const queued = draft.data.trigger === 'queued' && (this.capabilities ?? this.session?.capabilities)?.queue === 'native'
            ? submitted.find((token) => this.receiptlessQueuedStarts.has(token)) : undefined;
          // These slots account for observed progress and release admission
          // holds. Queue order/freshness do not identify a message's owner.
          const fresh = submitted.find((token) => this.receiptlessStarts.has(token));
          const pending = queued ?? fresh ?? submitted[0];
          this.receiptlessStarts.clear();
          if (pending) {
            progressSlot = pending;
            this.pendingTurns.delete(pending);
            this.receiptlessSubmissions.delete(pending);
            this.receiptlessQueuedStarts.delete(pending);
            if (!this.receiptlessOwnershipUnknown && submitted.length === 1) started.push(pending);
            else this.reservedInputs.delete(pending);
          }
        }
        if (this.guardUnmatchedResumedTurns && this.session?.sendWithReceipt && draft.data.trigger !== 'system' && started.length === 0 && this.submissionsFor(this.session).inFlight === 0) markFederationTurnOwnershipUnknown(this.agentId);
        this.turnTrace = !this.session?.sendWithReceipt && (this.receiptlessOwnershipUnknown || draft.data.trigger === 'system')
          ? undefined : this.pendingTrace;
        this.pendingTrace = undefined;
        this.pendingTraceAssigned = false;
        this.pendingTraceOwner = undefined;
        this.turnId = draft.turnId ?? this.newId();
        if (progressSlot && this.session) {
          let accepted = this.acceptedInputs.get(this.session);
          if (!accepted) { accepted = { inputs: new Map(), ended: new Set(), progress: new Map() }; this.acceptedInputs.set(this.session, accepted); }
          accepted.progress.set(progressSlot, this.turnId);
          while (accepted.progress.size > 4096) accepted.progress.delete(accepted.progress.keys().next().value!);
          for (const input of accepted.inputs.values()) if (input.pending === progressSlot) input.waitTurnId = this.turnId;
        }
        if (draft.data.trigger !== 'system' && this.session) for (const input of this.consumption.get(this.session)?.inputs.values() ?? []) {
          if (!input.turnId && !input.futureQueued && !input.possibleTurnId) input.possibleTurnId = this.turnId;
        }
        if (nativeStart) nativeStart.turnId = this.turnId;
        if (!this.session?.sendWithReceipt && draft.data.trigger !== 'system' && this.receiptlessOwnershipUnknown) {
          this.turnInputs.delete(this.turnId);
          this.unknownInputTurns.add(this.turnId);
          while (this.unknownInputTurns.size > TURN_INPUT_HISTORY) this.unknownInputTurns.delete(this.unknownInputTurns.values().next().value!);
        } else this.unknownInputTurns.delete(this.turnId);
        this.turnStartedAt = this.now();
        this.inFlightTools.clear();
        this.armHeldWarning();
        this.clearIdleTimer();
        for (const token of started) this.bindReserved(token, this.turnId);
        break;
      }
      case 'turn_ended': {
        if (draft.data.stopReason === 'end_turn') this.lastDenied = undefined;
        // Match the existing turn inference before retiring its asks for publication.
        if (!draft.turnId && this.turnId) draft.turnId = this.turnId;
        // Only retire permissions and questions explicitly proven to belong to this ended turn; preserve all other active prompts (#5261).
        if (draft.turnId !== undefined) {
          for (const [id, pending] of [...this.permissions.entries()]) {
            if (pending.turnId !== undefined && pending.turnId === draft.turnId) {
              this.settlePermission(id, 'ask', 'turn ended');
            }
          }
          for (const id of new Set([...this.questions, ...this.questionRequests.keys()])) {
            const qTurn = this.questionTurns.get(id);
            if (qTurn !== undefined && qTurn === draft.turnId) {
              this.questions.delete(id);
              this.questionRequests.delete(id);
              this.routedQuestions.delete(id);
              this.questionTurns.delete(id);
            }
          }
        }
        // A native start ends only with its own turn: an end naming another turn ends none.
        const submissions = this.session?.sendWithReceipt ? this.nativeSubmissions.get(this.session) : undefined;
        const ending = draft.turnId ?? this.turnId;
        if (submissions && ending !== undefined) {
          if (submissions.current?.turnId === ending) submissions.current.ended = true;
          for (const start of submissions.observed.values()) if (start.turnId === ending) start.ended = true;
        }
        break;
      }
      case 'tool_call': {
        const key = this.toolCallKey(draft.data.toolCallId, draft.data.subagentId);
        const liveTurn = this.turnId;
        const toolTurn = draft.turnId !== undefined
          ? (draft.turnId === liveTurn ? liveTurn : undefined)
          : (!draft.data.subagentId ? liveTurn : undefined);
        const existing = this.toolCallTurns.get(key);
        if (toolTurn !== undefined) {
          this.toolCallTurns.set(key, existing === undefined || existing === toolTurn ? toolTurn : null);
        } else {
          this.toolCallTurns.set(key, null);
        }
        if (draft.data.status === 'pending' || draft.data.status === 'in_progress') {
          this.inFlightTools.set(draft.data.toolCallId, draft.data.toolName);
        } else {
          this.inFlightTools.delete(draft.data.toolCallId);
        }
        break;
      }
      case 'tool_call_update':
        if (draft.data.status === 'completed' || draft.data.status === 'failed' || draft.data.status === 'cancelled') {
          this.inFlightTools.delete(draft.data.toolCallId);
        }
        break;
      case 'mode_changed':
        // The ceiling for this agent's helpers follows its live level (#2228).
        this.recordLevel(draft.data.level, 'report');
        break;
      case 'question': {
        // Preserve provable in-turn identity via explicit draft.turnId or live-turn source-scoped toolCallId; leave unrelated/out-of-turn waits untagged (#5261).
        const ownerTurn = draft.turnId ?? this.correlatedToolTurn(draft.data.toolCallId, draft.data.subagentId);
        if (ownerTurn && !draft.turnId) draft.turnId = ownerTurn;
        this.questionTurns.set(draft.data.requestId, ownerTurn);
        await this.offerQuestion(draft.data);
        if (!this.opts.routeQuestion) {
          this.questions.add(draft.data.requestId);
          this.questionRequests.set(draft.data.requestId, structuredClone({ ...draft.data, ts: this.now(), turnId: ownerTurn }));
        }
        break;
      }
      case 'permission_request': {
        const ownerTurn = draft.turnId ?? this.correlatedToolTurn(draft.data.toolCallId, draft.data.subagentId);
        if (ownerTurn && !draft.turnId) draft.turnId = ownerTurn;
        this.recordPermissionRequest(draft.data, ownerTurn);
        break;
      }
      case 'permission_resolved':
        this.permissionRequests.delete(draft.data.requestId);
        if (!draft.turnId) {
          const ownerTurn = this.permissions.get(draft.data.requestId)?.turnId;
          if (ownerTurn) draft.turnId = ownerTurn;
        }
        break;
      case 'question_resolved':
        this.questionRequests.delete(draft.data.requestId);
        if (!draft.turnId) {
          const ownerTurn = this.questionTurns.get(draft.data.requestId);
          if (ownerTurn) draft.turnId = ownerTurn;
        }
        break;
      case 'session_info':
        if (draft.data.capabilities && this.capabilities) {
          this.capabilities = { ...this.capabilities, ...draft.data.capabilities };
        }
        // The level its CLI reports at the handshake (none once the user set one: see the pump). It only lowers
        // what is known, and the registry record with it, so helpers can't start above this agent (#2228).
        // A higher one is still published: it is what the CLI runs at, and hiding it would hide the need to lower it.
        if (draft.data.level && (!this.liveLevel || FIVE_LEVELS.indexOf(draft.data.level) < FIVE_LEVELS.indexOf(this.liveLevel))) {
          this.recordLevel(draft.data.level, 'lower');
        }
        if (draft.data.nativeSessionId) this.noteNativeSessionId(draft.data.nativeSessionId);
        if (draft.data.mcpServers) this.mcpHandshakes = draft.data.mcpServers;
        if (draft.data.providerInventory) this.noteProviderInventory(draft.data.providerInventory);
        break;
    }
    // Only applied provider work moves this clock. Admission, receipts,
    // usage and lifecycle telemetry do not establish turn progress.
    if (this.turnId && (!draft.turnId || draft.turnId === this.turnId)
      && ['turn_started', 'turn_ended', 'agent_message_chunk', 'agent_message', 'agent_thought_chunk', 'agent_thought', 'tool_call', 'tool_call_update', 'plan', 'plan_document', 'subagent'].includes(draft.type)
      && (!('text' in draft.data) || typeof draft.data.text !== 'string' || draft.data.text.length > 0)) this.lastRealProgressAt = this.now();
    if (!draft.turnId && this.turnId && TURN_SCOPED.has(draft.type)) {
      draft.turnId = this.turnId;
    }
  }

  private beginTurnPublication(session: ChatDriverSession) {
    let resolve!: () => void;
    const done = new Promise<void>((finish) => { resolve = finish; });
    const publication = { session, owner: this.submissionOwner, done, release: () => {
      resolve();
      if (this.turnPublication === publication) this.turnPublication = undefined;
    } };
    this.turnPublication = publication;
    return publication;
  }

  /** Checked synchronously after each wait, so a new boundary cannot slip between the check and dispatch. */
  private pendingTurnPublication(session: ChatDriverSession, owner: symbol): Promise<void> | undefined {
    if (this.ended || this.session !== session || owner !== this.submissionOwner) throw new Error('The original chat session changed before input dispatch.');
    const publication = this.turnPublication;
    return publication?.session === session && publication.owner === owner ? publication.done : undefined;
  }

  private async afterEvent(draft: ChatEventDraft, published?: () => void): Promise<void> {
    switch (draft.type) {
      case 'turn_started':
        await this.setState('running');
        published?.();
        break;
      case 'turn_ended': {
        const session = this.session;
        if (session?.sendWithReceipt) {
          const submissions = this.submissionsFor(session);
          submissions.active = undefined;
          submissions.current = undefined;
          if (!submissions.inFlight) { submissions.observed.clear(); submissions.overflowed = false; }
        }
        const endedTurn = draft.turnId ?? this.turnId;
        if (session && endedTurn !== undefined) this.finishAcceptedTurn(session, endedTurn);
        if (endedTurn !== undefined) {
          for (const [key, turn] of this.toolCallTurns) {
            if (turn === endedTurn) this.toolCallTurns.delete(key);
          }
        }
        this.turnTrace = undefined;
        this.turnId = undefined;
        this.turnStartedAt = null;
        this.inFlightTools.clear();
        this.armHeldWarning();
        const nextState: ChatSessionState = this.hasUnsettledPermissions()
          ? 'waiting_permission'
          : this.hasUnroutedQuestions()
            ? 'waiting_input'
            : 'idle';
        await this.setState(nextState);
        // Lifecycle publication is complete. Drain may reenter sendMessage;
        // it must never wait for the drain operation that invoked it.
        published?.();
        // A prompt still waiting on the user keeps the queue held until it clears (#5261).
        if (nextState === 'idle') await this.drainAfterTurn();
        break;
      }
      case 'permission_request':
        // Answered (or the session reset) between being published and here: nothing waits any more.
        if (!this.permissionRequests.has(draft.data.requestId)) break;
        await this.setState('waiting_permission');
        this.mirrorPermission(draft.data.requestId, draft.data.toolName ?? draft.data.title, draft.data.rawInput, draft.data.title, draft.data.options, draft.data.reason);
        break;
      case 'question':
        // A routed question waits on the parent, not the user: the turn stays running.
        if (this.questions.has(draft.data.requestId) && !this.routedQuestions.has(draft.data.requestId)) {
          await this.setState('waiting_input');
        }
        break;
      case 'question_resolved': {
        const session = this.session;
        this.questions.delete(draft.data.requestId);
        this.questionRequests.delete(draft.data.requestId);
        this.routedQuestions.delete(draft.data.requestId);
        this.questionTurns.delete(draft.data.requestId);
        if (this.state === 'waiting_input' && !this.hasUnroutedQuestions()) {
          if (this.hasUnsettledPermissions()) {
            await this.setState('waiting_permission');
          } else if (this.turnId !== undefined) {
            await this.setState('running');
          } else {
            await this.setState('idle');
            if (this.isSameLiveSession(session)) await this.resumeIdleQueueOnce(session);
          }
        }
        break;
      }
      case 'permission_resolved':
        // Echoes of the runtime's own answers never get here: this is the provider closing it.
        if (!this.permissions.get(draft.data.requestId)?.settled) await this.settleProviderClosure(draft.data);
        break;
    }
  }

  /**
   * Give a new question to routeQuestion before it is written. It is marked
   * open first, so an answer that comes back at once is taken.
   */
  private async offerQuestion(question: ChatEventDataMap['question']): Promise<void> {
    if (!this.opts.routeQuestion) return;
    this.questions.add(question.requestId);
    let route: QuestionRoute | null = null;
    try {
      route = await this.opts.routeQuestion(question);
    } catch (err) {
      // telemetry-exempt: logged; the question falls back to the user
      appLog('core:chat', 'warn', 'Question routing failed; asking the user', {
        meta: { agentId: this.agentId, error: err instanceof Error ? err.message : String(err) },
      });
    }
    // Gone while routing (answered, or the session ended or was cleared).
    if (!this.questions.has(question.requestId)) return;
    this.questionRequests.set(question.requestId, structuredClone({ ...question, ts: this.now(), turnId: this.questionTurns.get(question.requestId) }));
    if (!route) return;
    this.routedQuestions.set(question.requestId, { ...question });
    question.routedTo = route;
  }

  /** Only the final runtime transition closes local installation viewers. */
  private retireRuntime(state: 'ended' | 'sleeping' | 'error'): void {
    this.ended = true;
    clearAnnexChatTail(this);
    if (!this.opts.installationOwnsOutput || getAgentRuntime(this.agentId) !== this) return;
    publishInstallationTerminal(Object.freeze({
      agentId: this.agentId, sessionId: this.sessionId, generation: this.generation,
      isRuntime: (candidate: unknown) => candidate === this,
    }), state);
  }

  /**
   * End the session. `exitCode` is the CLI's, when known. A crash whose code
   * isn't known (killed by a signal) is written without one and reported to
   * listeners as 1, so it never reads as a clean exit.
   */
  private async end(reason: SessionEndReason, exitCode: number | undefined, message?: string, processExitConfirmed = false): Promise<void> {
    if (processExitConfirmed) this.recordRestartExit();
    if (this.ended) return;
    this.retireRuntime(reason === 'error' || exitCode ? 'error' : 'sleeping');
    this.turnPublication?.release();
    this.stopping = false;
    this.turnPublication?.release();
    this.detailsRecorder = undefined;
    this.displayRunId = undefined;
    this.returnRestoredRestartQueue();
    this.discardQueue('session_close', reason);
    // Nothing can start after the end: no reservation or open turn outlives it.
    this.pendingTurns.clear();
    this.receiptlessStarts.clear();
    this.receiptlessQueuedStarts.clear();
    this.receiptlessSubmissions.clear();
    this.receiptlessOwnershipUnknown = false;
    this.unknownInputTurns.clear();
    this.reservedInputs.clear();
    this.turnId = undefined;
    this.turnStartedAt = null;
    this.inFlightTools.clear();
    this.toolCallTurns.clear();
    this.clearIdleTimer();
    this.settleAllPermissions();
    // Drivers that never echo leave their keys behind; nothing can echo after the end.
    this.answeredHere.clear();
    this.closedInFlight.clear();
    // An uncertain item's settlement is durable, and its warning written, before the end is.
    await this.uncertainSettled();
    await this.emit({ type: 'session_ended', data: { reason, ...(processExitConfirmed && { processExitConfirmed: true as const }), ...(exitCode !== undefined && { exitCode }), ...(message ? { message } : {}) } });
    await this.setState('sleeping');
    await this.emitChain;
    const code = exitCode ?? (reason === 'error' ? 1 : 0);
    for (const listener of this.exitListeners) listener({ reason, exitCode: code });
    this.opts.onEnded?.(reason, code);
  }

  // ── AgentRuntime ───────────────────────────────────────────────────────

  isRunning(): boolean {
    return (!!this.session || !!this.stopInFlight) && !this.ended
      || this.restartStopAttempted && !this.getRestartSourceFacts().exitProven && (!!this.restartStopSession || !!this.restartPendingOpen);
  }

  isSwappingSession(): boolean {
    return this.swapping && !this.ended;
  }

  getState(): ChatSessionState {
    return this.state;
  }

  getTurnStartedAt(): number | null {
    return this.turnStartedAt;
  }

  getLastActivity(): number | null {
    return this.lastActivityAt;
  }

  getCapabilities(): ChatCapabilities | undefined {
    return this.capabilities;
  }

  getSessionControlEvents(): ChatEvent[] {
    return this.controlEvents.filter((e) => e.sessionId === this.sessionId);
  }

  /**
   * Keep what a history page cut after the session's start would leave out:
   * the start, one session_info with every late fact merged (later fields
   * win; a CLI may write one per turn), the last level and model change, the
   * last command list. A new session starts again. In the order a fold reads
   * them, the merged session_info drops a level or model a later change
   * replaced, so the last report wins as it does in the transcript.
   */
  private noteControlEvent(event: ChatEvent): void {
    if (!CONTROL_EVENT_TYPES.has(event.type)) return;
    if (event.type === 'session_started' || this.controlEvents[0]?.sessionId !== event.sessionId) this.controlEvents = [];
    const info = this.controlEvents.find((e): e is Extract<ChatEvent, { type: 'session_info' }> => e.type === 'session_info');
    let next: ChatEvent = event;
    if (event.type === 'session_info' && info) {
      // An undefined field is "not reported", as the folds read it: it never erases an earlier value.
      const data = { ...info.data, ...definedFields(event.data) };
      if (info.data.capabilities || event.data.capabilities) data.capabilities = { ...info.data.capabilities, ...definedFields(event.data.capabilities ?? {}) };
      next = { ...event, data };
    } else if (info && (event.type === 'mode_changed' || event.type === 'model_changed')) {
      // A later change speaks for the level (or model and effort) over an earlier report.
      const data = { ...info.data };
      if (event.type === 'mode_changed') delete data.level;
      else { delete data.model; delete data.effort; }
      this.controlEvents = this.controlEvents.map((e) => (e === info ? { ...info, data } : e));
    }
    // One of each but the start; the newest goes last.
    if (event.type !== 'session_started') this.controlEvents = this.controlEvents.filter((e) => e.type !== event.type);
    this.controlEvents.push(next);
    // Bounded: at most one of each type now, so this never drops anything; if it did, never the start.
    if (this.controlEvents.length > MAX_CONTROL_EVENTS) {
      const start = this.controlEvents[0]?.type === 'session_started' ? [this.controlEvents[0]] : [];
      this.controlEvents = [...start, ...this.controlEvents.slice(start.length).slice(-(MAX_CONTROL_EVENTS - start.length))];
    }
  }

  getSessionId(): string {
    return this.sessionId;
  }

  /** Capture live output authority directly, even before an Annex listener exists. */
  captureObservationWitness(): (() => boolean) | undefined {
    const session = this.session, generation = this.generation, owns = this.opts.installationOwnsOutput;
    if (this.opts.permissionLaunch?.kind === 'installation' && !owns) return undefined;
    const current = (): boolean => {
      try {
        return this.isSameLiveSession(session) && this.generation === generation
          && this.opts.installationOwnsOutput === owns && (!owns || owns() === true);
      } catch {
        appLog('core:chat', 'warn', 'Chat observation ownership unavailable');
        return false;
      }
    };
    return current() ? current : undefined;
  }

  /** Set when the last session open was asked to resume: whether it did, and the load's timings. */
  getResumeOpen(): { honored: boolean; timing?: ChatResumeTiming } | undefined {
    return this.resumeOpen;
  }

  getNativeSessionId(): string | undefined {
    return this.nativeSessionId;
  }

  /**
   * The provider's own report for the current native session (#2855). A report
   * for another session, or none yet, leaves `inventory` out.
   */
  getProviderReport(): ProviderSessionReport {
    const inventory = this.providerInventory;
    return {
      driver: this.opts.driverId,
      nativeSessionId: this.nativeSessionId,
      ...(inventory && inventory.nativeSessionId === this.nativeSessionId && { inventory }),
      ...(this.mcpHandshakes && { mcpHandshakes: this.mcpHandshakes }),
    };
  }

  /**
   * The generation of the session last opened (0 before the first). Group
   * project delivery reads it as it reserves an attempt, so its stale-callback
   * check compares it with the generation an uncertain settlement carries
   * (#5308); without it, that check counts runtime objects, not sessions, and
   * would reject an uncertain settlement after a clear. Correlation only,
   * never a deduplication key.
   */
  getRuntimeGeneration(): number {
    return this.generation;
  }

  getDisplayRunId(): string | undefined {
    return !this.stopping && this.isRunning() && this.state !== 'error' && this.state !== 'sleeping' ? this.displayRunId : undefined;
  }

  getDetailsEvidence() {
    if (!this.getDisplayRunId()) return undefined;
    const evidence = this.detailsRecorder?.read(this.now());
    return evidence && evidence.runId === this.displayRunId && evidence.sessionId === this.sessionId && evidence.nativeSessionId === (this.nativeSessionId ?? null)
      && evidence.providerId === this.opts.provider && evidence.driver === this.opts.driverId ? evidence : undefined;
  }

  /** A report covers what it names: a skills-only report keeps the same session's tool list. */
  private noteProviderInventory(report: ChatProviderInventory): void {
    const same = this.providerInventory?.nativeSessionId === report.nativeSessionId ? this.providerInventory : undefined;
    this.providerInventory = {
      ...report,
      ...(report.skills === undefined && same?.skills !== undefined && { skills: same.skills }),
      ...(report.mcpTools === undefined && same?.mcpTools !== undefined && { mcpTools: same.mcpTools }),
    };
  }

  getSessionOutputDir(): string | undefined {
    return this.nativeSessionId ? this.opts.sessionOutputDir?.(this.nativeSessionId) : undefined;
  }

  onStateChange(listener: (state: ChatSessionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  onExit(listener: (info: RuntimeExitInfo) => void): () => void {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }

  onEvent(listener: (event: ChatEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  async sendMessage(content: string | ContentBlock[], opts: RuntimeSendOptions): Promise<RuntimeSendResult> {
    // Only the runtime may attach hidden context. A caller's text always
    // remains visible, even if it supplied the internal contextOnly marker.
    const submitted = typeof content === 'string' ? content : content.map((block) => {
      if (block.type !== 'text') return block;
      const { contextOnly: _contextOnly, ...text } = block;
      return text;
    });
    return withLocalCausalInput(this.agentId, opts.taskId, submitted, () => runAgentWork(this.agentId, () => this.deliverMessage(submitted, opts)));
  }

  hasPendingWork(options: { heldQueue?: boolean } = {}): boolean {
    // pendingDispatch: taken for dispatch and not yet sent, also while a closing session is detached.
    // An unsettled dispatch is work under way whatever the queue holds, so heldQueue does not hide it.
    return this.turnId !== undefined || this.draining || this.pendingDispatch !== undefined
      || (options.heldQueue !== false && this.queued.length > 0) || this.pendingTurns.size > 0 || this.unsettledCurrent();
  }

  /**
   * The current session has an uncertain dispatch that may still show up as
   * provider work, or nothing reads its events (#5187): a turn may be running
   * that nothing has shown. Liveness and preservation see it as active work;
   * the item itself is never queued again, so a snapshot never offers it for
   * replay.
   */
  private unsettledCurrent(): boolean {
    const session = this.session;
    return session !== undefined && (this.isHeld(session) || this.unresolvedUncertain(session) > 0);
  }

  getPendingWorkDiagnostic(): ChatPendingWorkDiagnostic {
    return {
      state: this.state,
      hasTurnId: this.turnId !== undefined,
      draining: this.draining,
      queuedCount: this.queued.length,
      pendingTurnsCount: this.pendingTurns.size,
      uncertainCount: this.session ? this.unresolvedUncertain(this.session) : 0,
      pendingDispatch: this.pendingDispatch !== undefined || this.dispatchInFlight !== undefined,
      authorityHeld: !federationAncestryKnown(this.agentId),
      driverId: this.opts.driverId,
    };
  }

  hasQueuedMessage(messageId: string): boolean {
    return this.pendingDispatch?.messageId === messageId || this.queued.some((item) => item.messageId === messageId);
  }

  getPendingSnapshot(): RuntimePendingSnapshot {
    const MAX_SNAPSHOT_BYTES = 32 * 1024;
    const items = this.pendingDispatch ? [this.pendingDispatch, ...this.queued] : this.queued;
    const queuedMessages: PreservedQueuedMessage[] = items.map((item) => ({
      messageId: item.messageId,
      source: item.source,
      queuedAt: item.queuedAt,
      text: item.parts
        .flatMap((blocks) => blocks.map((b) => (b.type === 'text' ? b.contextOnly ? '' : b.text : b.type === 'file' ? `[file: ${b.name || b.path}]` : '')))
        .filter(Boolean)
        .join('\n')
        .slice(0, 1000),
    }));
    // Apply the 32 KiB oldest-first byte budget instead of an arbitrary count cap (#4765).
    while (queuedMessages.length > 0
      && Buffer.byteLength(JSON.stringify({ version: 1, messages: queuedMessages }), 'utf8') > MAX_SNAPSHOT_BYTES) {
      queuedMessages.shift();
    }
    const pendingPermissionIds = [...this.permissions.values()]
      .filter((p) => !p.settled)
      .map((p) => this.permissionOrigins.get(p)?.kind === 'ordinary' ? p.chatRequestId : '');
    return {
      pendingPermissionIds,
      pendingQuestionIds: [...this.questions],
      queuedMessages,
      hasActiveTurn: this.turnId !== undefined || this.draining || this.pendingTurns.size > 0 || this.unsettledCurrent(),
      inFlightToolCount: this.inFlightTools.size,
    };
  }

  freezeQueueForStop(): QueueStopFreezeHandle {
    this.queueFreezeCount++;
    this.armQueueExpiry();
    let released = false;
    return {
      snapshot: () => this.getPendingSnapshot(),
      release: (discard = false) => {
        if (released) return;
        released = true;
        this.queueFreezeCount = Math.max(0, this.queueFreezeCount - 1);
        if (this.queueFreezeCount > 0 || discard || this.ended || !this.session || this.stopping) return;
        this.armQueueExpiry();
        this.resumeSubmissionQueue(this.session);
      },
    };
  }

  hasReceivedInput(): boolean {
    return this.receivedInput;
  }

  private submissionsFor(session: ChatDriverSession) {
    let submissions = this.nativeSubmissions.get(session);
    if (!submissions) {
      submissions = { inFlight: 0, observed: new Map<string, NativeStart>(), overflowed: false, pending: new Map<symbol, string>() };
      this.nativeSubmissions.set(session, submissions);
    }
    return submissions;
  }

  private reserveTurn(session: ChatDriverSession, owner: symbol, token = Symbol(), nativeQueued = false): symbol {
    // Generic drivers retain their existing registration behavior. Native
    // ownership cannot be granted after an await crossed real replacement.
    if (!session.sendWithReceipt || (!this.ended && owner === this.submissionOwner)) this.pendingTurns.add(token);
    if (!session.sendWithReceipt && !this.turnId && !this.ended && owner === this.submissionOwner) this.receiptlessStarts.add(token);
    if (!session.sendWithReceipt && nativeQueued && !this.ended && owner === this.submissionOwner) this.receiptlessQueuedStarts.add(token);
    return token;
  }

  private confirmQueuedStart(session: ChatDriverSession, owner: symbol, token: symbol | undefined, delivery: MessageDelivery): void {
    // A start can precede this result. Never recreate the fence after that
    // progress slot has already retired. That is not proof of message completion.
    if (!session.sendWithReceipt && delivery === 'queued' && token && !this.ended
      && this.session === session && owner === this.submissionOwner && this.pendingTurns.has(token)) this.receiptlessQueuedStarts.add(token);
  }

  /** The turn a reservation started carries these messages. */
  private bindReserved(token: symbol, turnId: string): void {
    this.receiptlessQueuedStarts.delete(token);
    const inputs = this.reservedInputs.get(token);
    if (this.session) for (const input of this.consumption.get(this.session)?.inputs.values() ?? []) {
      if (input.pending === token) input.turnId = turnId;
    }
    if (this.session && inputs) for (const input of inputs) {
      const accepted = this.acceptedInputs.get(this.session)?.inputs.get(input.messageId);
      if (accepted) { accepted.turnId = turnId; accepted.waitTurnId = turnId; }
    }
    this.reservedInputs.delete(token);
    if (inputs) this.recordTurnInputs(turnId, inputs);
  }

  private recordTurnInputs(turnId: string, inputs: readonly TurnInput[]): void {
    const list = this.turnInputs.get(turnId) ?? [];
    list.push(...inputs);
    this.turnInputs.delete(turnId);
    this.turnInputs.set(turnId, list);
    while (this.turnInputs.size > TURN_INPUT_HISTORY) this.turnInputs.delete(this.turnInputs.keys().next().value as string);
  }

  /** Drop what a reservation would have carried when it starts no turn. */
  private forgetReserved(token: symbol | undefined): void {
    if (token) { this.reservedInputs.delete(token); this.receiptlessStarts.delete(token); this.receiptlessQueuedStarts.delete(token); this.receiptlessSubmissions.delete(token); }
  }

  /**
   * The messages a turn carried: what started it and steers that joined it.
   * The current turn when no id is given. Empty when identity is unknown;
   * retiring a generic progress slot never establishes message membership.
   * Read-only; the last few turns are kept.
   */
  getTurnInputs(turnId?: string): readonly TurnInput[] {
    const id = turnId ?? this.turnId;
    return id && !this.unknownInputTurns.has(id) ? (this.turnInputs.get(id) ?? []).map((input) => ({ ...input })) : [];
  }

  /** The sources of the messages the running turn carries; empty between turns or when unknown. */
  getCurrentTurnSources(): ReadonlySet<MessageSource> {
    return new Set(this.getTurnInputs().map((input) => input.source));
  }

  /** Register before the native handoff so a synchronous consumption receipt can be checked. */
  private registerInputReceipt(session: ChatDriverSession, inputId: string, pending: symbol | undefined, input: TurnInput, federation: ReturnType<typeof prepareFederationInput>[]): void {
    if (federation.some(Boolean)) this.sessionHadOriginInput = true;
    const consumption = this.consumption.get(session);
    if (!consumption) return;
    consumption.inputs.set(inputId, { pending, input, federation: federation.flatMap(handle => handle ? [handle.receipt] : []) });
    while (consumption.inputs.size > 4096) {
      const oldest = consumption.inputs.keys().next().value!;
      if (!consumption.inputs.get(oldest)?.turnId) consumption.lostUnresolved = true;
      consumption.inputs.delete(oldest);
    }
  }

  private recordAcceptedInput(session: ChatDriverSession, messageId: string, taskIds: string[], delivery: MessageDelivery, pending?: symbol): void {
    let accepted = this.acceptedInputs.get(session);
    if (!accepted) { accepted = { inputs: new Map(), ended: new Set(), progress: new Map() }; this.acceptedInputs.set(session, accepted); }
    const receipt = [...(this.consumption.get(session)?.inputs.values() ?? [])].find(input => input.input.messageId === messageId);
    const ordinaryTurn = delivery === 'steer' && session.onTurnInputReceipt ? undefined
      : [...this.turnInputs].find(([, inputs]) => inputs.some(input => input.messageId === messageId))?.[0];
    const turnId = receipt?.turnId ?? ordinaryTurn;
    const waitTurnId = turnId ?? (delivery === 'steer' ? this.turnId : pending && accepted.progress.get(pending));
    if (!waitTurnId || !accepted.ended.has(waitTurnId)) accepted.inputs.set(messageId, { taskIds: [...taskIds], turnId, pending, waitTurnId });
    // This bounded display/recovery ledger never grants causal authority.
    while (accepted.inputs.size > 4096) accepted.inputs.delete(accepted.inputs.keys().next().value!);
  }

  private finishAcceptedTurn(session: ChatDriverSession, turnId: string): void {
    // This records a candidate boundary, never ownership or completion of an
    // unmatched input. Its reservation and uncertainty remain until proof.
    for (const input of this.consumption.get(session)?.inputs.values() ?? []) if (input.possibleTurnId === turnId) input.possibleTurnEnded = true;
    let accepted = this.acceptedInputs.get(session);
    if (!accepted) { accepted = { inputs: new Map(), ended: new Set(), progress: new Map() }; this.acceptedInputs.set(session, accepted); }
    accepted.ended.add(turnId);
    while (accepted.ended.size > TURN_INPUT_HISTORY) accepted.ended.delete(accepted.ended.values().next().value!);
    for (const [messageId, input] of accepted.inputs) if (input.waitTurnId === turnId || input.turnId === turnId) accepted.inputs.delete(messageId);
  }

  private confirmReceiptDelivery(session: ChatDriverSession, inputId: string, delivery: MessageDelivery): void {
    const input = this.consumption.get(session)?.inputs.get(inputId);
    // The driver's confirmed native queue operation proves this input cannot
    // fold into the running turn. It still needs its own consumption receipt.
    if (input && delivery === 'queued') {
      input.futureQueued = true;
      if (this.turnId) this.applyInputReceipt(session, this.turnId);
    }
  }

  private applyInputReceipt(session: ChatDriverSession, turnId: string): void {
    if (this.session !== session || this.turnId !== turnId || this.ended) return;
    const consumption = this.consumption.get(session);
    if (!consumption) return;
    const reject = () => {
      consumption.contradictions.add(turnId);
      this.unknownInputTurns.add(turnId);
      if (this.sessionHadOriginInput) rejectFederationTurnInputReceipt(this.agentId, this.sessionId, turnId);
    };
    const receipt = consumption.receipts.get(turnId);
    if (!receipt || receipt.invalid && !receipt.contradiction) return; // Unusable evidence cannot change ordinary attribution.
    if (receipt.contradiction || consumption.contradictions.has(turnId)) {
      return reject();
    }
    const ids = receipt.inputIds;
    const inputs = Array.isArray(ids) ? ids.map(id => consumption.inputs.get(id)) : undefined;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length >= 64 || new Set(ids).size !== ids.length
      || !inputs || inputs.some(input => !input || input.turnId !== undefined && input.turnId !== turnId)) {
      return reject();
    }
    const proven = inputs.map(input => input!);
    if ([...consumption.inputs.values()].some(input => input.turnId === turnId && !proven.includes(input))) {
      return reject();
    }
    const unresolved = [...consumption.inputs.values()].filter(input => input.turnId === undefined && input.provisionalTurnId === undefined && !input.futureQueued && !proven.includes(input));
    // A receipt can prove a later turn's own inputs without resolving older
    // unmatched input. An incomplete list within the original ambiguous turn
    // still fences that turn, as before. No candidate boundary retires input.
    const outstanding = consumption.lostUnresolved || unresolved.some(input => input.federation.length > 0 || !input.possibleTurnEnded || input.possibleTurnId === turnId);
    const knownLocalRoot = !this.sessionHadOriginInput && federationAncestryKnown(this.agentId) && federationTurnInputs(this.agentId).length === 0;
    if (!confirmFederationTurnInputReceipt(this.agentId, this.sessionId, turnId, proven.flatMap(input => input.federation), !outstanding || knownLocalRoot)) return;
    for (const input of proven) {
      input.turnId = turnId;
      input.provisionalTurnId = undefined;
      const accepted = this.acceptedInputs.get(session)?.inputs.get(input.input.messageId);
      if (accepted) { accepted.turnId = turnId; accepted.waitTurnId = turnId; }
      if (input.pending) {
        this.pendingTurns.delete(input.pending);
        this.forgetReserved(input.pending);
      }
    }
    if (outstanding) {
      // A complete list describes consumption so far, not the fate of other
      // accepted sends that may still join at a later tool boundary.
      this.unknownInputTurns.add(turnId);
      return;
    }
    if (!this.sessionHadOriginInput && !consumption.lostUnresolved && unresolved.length === 0 && this.unresolvedUncertain(session) === 0
      && settleFederationInputOwnership(this.agentId, this.sessionId, turnId)) this.receiptlessOwnershipUnknown = false;
    this.unknownInputTurns.delete(turnId);
    const provisional = [...consumption.inputs.values()].filter(input => !input.turnId && input.provisionalTurnId === turnId && !proven.includes(input));
    this.turnInputs.set(turnId, [...proven, ...provisional].map(input => ({ ...input.input })));
    while (this.turnInputs.size > TURN_INPUT_HISTORY) this.turnInputs.delete(this.turnInputs.keys().next().value!);
  }

  private async submit(
    session: ChatDriverSession, content: ContentBlock[], delivery: MessageDelivery, owner: symbol, pending?: symbol,
    beforeInput?: () => void, onDispatch?: () => void, onReceipt?: (receipt: ReceiptStart) => void, sendOptions?: ChatDriverSendOptions,
  ): Promise<MessageDelivery> {
    if (this.ended || this.session !== session || owner !== this.submissionOwner) throw new Error('The original chat session changed before input dispatch.');
    if (!session.sendWithReceipt) {
      if (pending) {
        if (this.receiptlessSubmissions.size > 0) this.receiptlessOwnershipUnknown = true;
        this.receiptlessSubmissions.add(pending);
      }
      if (this.receiptlessOwnershipUnknown) markFederationInputOwnershipUnknown(this.agentId);
      onDispatch?.();
      if (sendOptions) return session.send(content, delivery, beforeInput, sendOptions);
      return beforeInput ? session.send(content, delivery, beforeInput) : session.send(content, delivery);
    }
    // Supplied tokens were registered by the caller before activation. Never
    // re-grant a removed token; fallback steer creates one under the same owner.
    const token = pending ?? this.reserveTurn(session, owner);
    const submissions = this.submissionsFor(session);
    submissions.inFlight++;
    try {
      onDispatch?.();
      const receipt = await (sendOptions ? session.sendWithReceipt(content, delivery, beforeInput, sendOptions)
        : beforeInput ? session.sendWithReceipt(content, delivery, beforeInput) : session.sendWithReceipt(content, delivery));
      const turn = receipt.nativeTurn;
      // Read before the finally below forgets the starts: what the receipt names, as seen so far.
      const start = turn && (submissions.observed.get(turn.id) ?? (submissions.current?.nativeId === turn.id ? submissions.current : undefined));
      // Unseen while older starts were forgotten: it may have started already, or may be yet to start.
      const forgotten = !!turn && !turn.completed && !start && submissions.overflowed;
      onReceipt?.({ turn, start: start || undefined, forgotten });
      // Strict close temporarily detaches this pointer and may restore the
      // same live session. Clear revokes ownership even if registration or
      // receipt handling resumes while the captured old close is still held.
      if (this.ended || owner !== this.submissionOwner || !this.pendingTurns.has(token) || !turn || turn.completed
        || submissions.active === turn.id || submissions.observed.has(turn.id) || forgotten) {
        const ambiguous = forgotten && !this.ended && owner === this.submissionOwner && this.pendingTurns.has(token);
        this.pendingTurns.delete(token);
        // Its turn already started (the provider reported it before the receipt): it carries this message.
        if (turn && !turn.completed && submissions.active === turn.id && this.turnId && owner === this.submissionOwner && !this.ended) this.bindReserved(token, this.turnId);
        else this.forgetReserved(token);
        if (ambiguous) {
          // Neither bound to a turn nor awaited as a future one: no correlation is invented, and none is waited on.
          markFederationInputOwnershipUnknown(this.agentId);
          appLog('core:chat', 'warn', 'Chat input receipt names a turn that may have been forgotten; ownership unknown', { meta: { agentId: this.agentId } });
        }
      } else {
        submissions.pending.set(token, turn.id);
      }
      return receipt.delivery;
    } catch (err) {
      // Only this submission failed. Another accepted operation may still
      // await its own start, even when the renderer currently reads idle.
      this.pendingTurns.delete(token);
      this.forgetReserved(token);
      throw err;
    } finally {
      submissions.inFlight--;
      // Remember early notifications only while a receipt can still name
      // them; long-lived controllers must not retain every historical turn.
      if (!submissions.inFlight) { submissions.observed.clear(); submissions.overflowed = false; }
    }
  }

  private resumeSubmissionQueue(session: ChatDriverSession): void {
    // Native receipts retain exact pending-turn ownership. Receiptless queue
    // fences are separate from residual UNKNOWN reservations, which stay recorded.
    if (this.session !== session || this.state !== 'idle'
      || this.turnId || this.draining || this.awaitingTurnStart(session) || !this.queued.length || this.queueFreezeCount > 0) return;
    void this.drainQueue().catch(() => {
      // telemetry-exempt: locally records a failed wake; no payload or provider error text.
      appLog('core:chat', 'warn', 'Could not resume chat queue after a submission', { meta: { agentId: this.agentId } });
    });
  }

  private async holdRestoredArrival(content: string | ContentBlock[], opts: RuntimeSendOptions): Promise<RuntimeSendResult> {
    opts.beforeInput?.();
    this.receivedInput = true;
    const blocks: ContentBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    const messageId = this.newId();
    const queuedAt = this.now();
    const item: QueuedMessage = { messageId, source: opts.source, queuedAt, parts: [blocks], preamble: [], restartQueue: true,
      ...((opts.beforeInput || opts.stillAllowed) && { admissionChecks: [...(opts.beforeInput ? [opts.beforeInput] : []), ...(opts.stillAllowed ? [opts.stillAllowed] : [])] }),
      ...(opts.taskId && { taskIds: [opts.taskId] }),
      federationInputs: [...structuredClone(captureFederationInputs())],
      ...(opts.actionQueue && { actionQueue: { ...opts.actionQueue } }),
      ...(opts.actionQueue?.maxWaitMs !== undefined && { expiresAt: queuedAt + opts.actionQueue.maxWaitMs }),
      ...(opts.attemptId && { attemptId: opts.attemptId }),
    };
    item.partAdmissions = [this.queuedPart(messageId, opts, item.federationInputs ?? [], item.actionQueue)];
    this.queued.push(item);
    await this.emit({ type: 'user_message', data: { messageId, content: blocks, source: opts.source, delivery: 'queued', ...(opts.routed && { routed: opts.routed }) } });
    await this.emitQueueState([messageId], 'queued');
    return { delivery: 'queued', messageId };
  }

  private async deliverMessage(content: string | ContentBlock[], opts: RuntimeSendOptions): Promise<RuntimeSendResult> {
    if (this.restoredRestartCustody && this.recoveryFreeze && opts.restartQueue) return this.holdRestoredArrival(content, opts);
    if (this.queueFreezeCount > 0) throw new Error('Agent queue is frozen while stopping for preservation.');
    opts.beforeInput?.();
    const session = this.requireSession();
    const owner = this.submissionOwner;
    const submissionSessionId = this.sessionId;
    let publication: Promise<void> | undefined;
    let waitedForPublication = false;
    while ((publication = this.pendingTurnPublication(session, owner))) { waitedForPublication = true; await publication; }
    if (this.queueFreezeCount > 0) throw new Error('Agent queue is frozen while stopping for preservation.');
    if (waitedForPublication) opts.beforeInput?.();
    const federationInputs = captureFederationInputs();
    this.receivedInput = true;
    const blocks: ContentBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    // Until the first provider turn starts, a second prompt cannot be
    // associated safely when either input carries federation provenance. The
    // receiptless fence also covers a local prompt whose start is still unseen.
    const retainedCausalInput = !federationAncestryKnown(this.agentId) || federationTurnInputs(this.agentId).length > 0;
    const causalPending = session.sendWithReceipt
      ? this.pendingTurns.size > 0 && retainedCausalInput
      : !this.turnId && (this.receiptlessStarts.size > 0 || this.receiptlessQueuedStarts.size > 0)
        && (retainedCausalInput || federationInputs.length > 0);
    // While the queue drains, the state still reads idle; a prompt now would race the drained one.
    const running = this.draining
      || isChatAgentMidTurn(this.state);
    const caps = this.capabilities ?? session.capabilities;
    // Keep Action messages removable even when the driver normally queues natively.
    // A session a failed close kept is not assumed live: its input waits in the client queue (#5187).
    const held = this.retiredSessions.has(session) || this.isHeld(session);
    const clientQueue = opts.clientQueue === true || causalPending || held || caps.queue !== 'native' || opts.actionQueue !== undefined || federationInputs.length > 0;
    // On a receiptless client-queue driver (e.g. ACP), an accepted prompt whose
    // turn_started has not drained yet or a turn-end drain in progress has no
    // active turn to steer and no native queue to absorb a second prompt. Queue
    // auto/queued/steer arrivals client-side so they do not race an overlapping
    // prompt or orphan steer and trip receiptlessOwnershipUnknown (#5940).
    const clientQueueBusyWithoutTurn = !session.sendWithReceipt
      && caps.queue === 'client'
      && !this.turnId
      && (this.awaitingTurnStart(session) || this.draining);

    let wanted: MessageDelivery;
    const requested = opts.delivery ?? (opts.actionQueue ? 'queued' : 'auto');
    if (requested === 'auto') {
      wanted = clientQueueBusyWithoutTurn ? 'queued' : !running ? 'prompt' : caps.steer ? 'steer' : 'queued';
    } else if (requested === 'steer' && !caps.steer) {
      wanted = running || clientQueueBusyWithoutTurn ? 'queued' : 'prompt';
    } else if (requested === 'steer' && clientQueueBusyWithoutTurn) {
      wanted = 'queued';
    } else if (requested === 'steer' && !running && !this.turnId) {
      wanted = this.queued.length === 0 ? 'prompt' : 'queued';
    } else if (requested === 'prompt' && running) {
      wanted = clientQueueBusyWithoutTurn ? 'queued' : caps.steer ? 'steer' : 'queued';
    } else if (requested === 'queued' && !running && clientQueue && this.queued.length === 0
      && !clientQueueBusyWithoutTurn
      && !(opts.restartQueue === true && this.awaitingTurnStart(session))) {
      // Nothing is running to end and drain the queue (the turn ended first): send it now (#3102).
      // With items still queued, a drain is coming (the turn just ended), so it waits its turn.
      wanted = 'prompt';
    } else {
      wanted = requested;
    }
    if (causalPending || held) wanted = 'queued';
    // The voice call talk the agent never received goes in front of the person's message, once.
    const voiceContext = this.takeVoiceContext(opts.source, blocks);

    const traceContext = captureChatTrace(currentRequestTraceparent());
    const messageId = this.newId();
    const correlation = {
      ...(opts.clientCommandId && { clientCommandId: opts.clientCommandId }),
      ...(opts.routed && { routed: opts.routed }),
    };
    const enqueueClient = async (prebuiltPreamble?: ContentBlock[]): Promise<RuntimeSendResult> => {
      const expired = this.dropQueued((item) => item.expiresAt !== undefined && item.expiresAt <= this.now(), 'expired', true);
      const replaced = opts.actionQueue?.latestOnly
        ? this.dropQueued((item) => item.actionQueue?.actionId === opts.actionQueue!.actionId, 'latest_only', true)
        : Promise.resolve([]);
      // Helper reports and Clubhouse notices arriving mid-turn join the MCP
      // item at the tail, so a burst becomes one turn. Never a user's message.
      const tail = this.queued[this.queued.length - 1];
      if (opts.source === 'mcp' && tail?.source === 'mcp') {
        opts.beforeInput?.();
        if (prebuiltPreamble?.length) tail.preamble = [...prebuiltPreamble, ...tail.preamble];
        tail.parts.push(blocks);
        tail.partAdmissions?.push(this.queuedPart(messageId, opts, federationInputs, opts.actionQueue && { ...opts.actionQueue }));
        if (opts.restartQueue) tail.restartQueue = true;
        if (opts.beforeInput) (tail.admissionChecks ??= []).push(opts.beforeInput);
        if (opts.stillAllowed) (tail.admissionChecks ??= []).push(opts.stillAllowed);
        if (opts.taskId) (tail.taskIds ??= []).push(opts.taskId);
        if (federationInputs.length) (tail.federationInputs ??= []).push(...structuredClone(federationInputs));
        this.logQueueChange('queued', tail);
        this.armHeldWarning();
        await this.emit({
          type: 'user_message',
          data: { messageId, ...correlation, content: blocks, source: opts.source, delivery: 'queued', queuedWith: tail.messageId },
        });
        return { delivery: 'queued', messageId: tail.messageId };
      }
      const preamble = prebuiltPreamble ?? this.withSystemPrompt([], caps);
      const item: QueuedMessage = {
        ...(federationInputs.length && { federationInputs: [...structuredClone(federationInputs)] }),
        ...(opts.taskId && { taskIds: [opts.taskId] }),
        ...(opts.restartQueue && { restartQueue: true as const }),
        ...((opts.beforeInput || opts.stillAllowed) && { admissionChecks: [...(opts.beforeInput ? [opts.beforeInput] : []), ...(opts.stillAllowed ? [opts.stillAllowed] : [])] }),
        messageId, source: opts.source, queuedAt: this.now(), parts: [blocks], preamble, trace: traceContext,
        ...(voiceContext.length > 0 && { voiceContext }),
        ...(opts.actionQueue && { actionQueue: { ...opts.actionQueue } }),
        ...(opts.actionQueue?.maxWaitMs !== undefined && { expiresAt: this.now() + opts.actionQueue.maxWaitMs }),
        ...((opts.actionQueue?.attemptId ?? opts.attemptId) !== undefined && { attemptId: opts.actionQueue?.attemptId ?? opts.attemptId }),
      };
      item.partAdmissions = [this.queuedPart(messageId, opts, federationInputs, item.actionQueue)];
      opts.beforeInput?.();
      this.queued.push(item);
      this.logQueueChange('queued', item);
      this.armHeldWarning();
      this.armQueueExpiry();
      // Written together, so no turn_started falls between the message and the event that says the runtime holds it.
      await Promise.all([
        expired,
        replaced,
        this.emit({ type: 'user_message', data: { messageId, ...correlation, content: blocks, source: opts.source, delivery: 'queued' } }),
        this.emitQueueState([messageId], 'queued'),
      ]);
      return { delivery: 'queued', messageId };
    };
    if (wanted === 'queued' && clientQueue) {
      return enqueueClient();
    }

    // The transcript reaches only the model; the chat shows and saves the person's own words.
    const preamble = this.withSystemPrompt([], caps);
    const outgoing = [...preamble, ...(voiceContext.length ? [...voiceCallBlocks(voiceContext), ...blocks] : blocks)];

    const preparation = Symbol();
    this.directPreparations.set(preparation, { session, messageId, taskId: opts.taskId });
    try {
      this.clearIdleTimer();
      if (wanted === 'prompt') await this.runBeforePrompt();
      let pending = wanted === 'prompt' || wanted === 'queued' ? this.reserveTurn(session, owner, Symbol(), wanted === 'queued') : undefined;
      // A steer belongs to the existing turn; native queued delivery has no reliable
      // dispatch boundary, so do not invent a parent for its later turn.
      if (wanted === 'prompt') {
        // Two dispatches before a driver turn boundary are ambiguous. Do not
        // attribute the first turn to whichever request happened to arrive last.
        this.pendingTrace = this.pendingTraceAssigned ? undefined : traceContext;
        this.pendingTraceAssigned = true;
        this.pendingTraceOwner = pending;
      }
      let delivered: MessageDelivery;
      let dispatchAttempted = false;
      if (pending) {
        this.reservedInputs.set(pending, [{ messageId, source: opts.source }]);
      }
      let rollbackAssignment: () => Promise<void>;
      try {
        rollbackAssignment = wanted === 'queued' ? async () => {} : await activateLocalCausalInput(this.agentId, wanted === 'steer' ? [...federationTurnInputs(this.agentId), ...federationInputs] : federationInputs);
      } catch (error) {
        if (owner === this.submissionOwner && this.session === session) this.voiceTranscript.restore(voiceContext);
        if (pending) this.pendingTurns.delete(pending);
        this.forgetReserved(pending);
        if (pending && this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
        this.resumeSubmissionQueue(session);
        throw error;
      }
      try {
        while ((publication = this.pendingTurnPublication(session, owner))) await publication;
        if (this.queueFreezeCount > 0) throw new Error('Agent queue is frozen while stopping for preservation.');
      } catch (error) {
        try { await rollbackAssignment(); }
        finally {
          if (pending) this.pendingTurns.delete(pending);
          this.forgetReserved(pending);
          if (owner === this.submissionOwner && this.session === session) this.voiceTranscript.restore(voiceContext);
          if (pending && this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
        }
        this.resumeSubmissionQueue(session);
        throw error;
      }
      const canPromoteStaleSteer = () => !this.turnId
        && this.state === 'idle'
        && !this.draining
        && this.queued.length === 0
        && !this.awaitingTurnStart(session)
        && !this.retiredSessions.has(session)
        && !this.isHeld(session)
        && !this.hasUnsettledPermissions()
        && !this.hasUnroutedQuestions();
      if (wanted === 'steer' && !pending && !this.turnId && (canPromoteStaleSteer() || caps.queue === 'client')) {
        // The turn this steer targeted ended during preparation awaits (#5940).
        // Roll back the steer-mode activation before either promoting cleanly to
        // a reserved prompt (when idle) or queueing client-side behind newer work.
        const rollback = rollbackAssignment;
        rollbackAssignment = async () => {};
        try {
          await rollback();
          if (canPromoteStaleSteer()) await this.runBeforePrompt();
          while ((publication = this.pendingTurnPublication(session, owner))) await publication;
          if (this.queueFreezeCount > 0) throw new Error('Agent queue is frozen while stopping for preservation.');
        } catch (error) {
          if (owner === this.submissionOwner && this.session === session) this.voiceTranscript.restore(voiceContext);
          this.resumeSubmissionQueue(session);
          throw error;
        }
        if (canPromoteStaleSteer()) {
          wanted = 'prompt';
          pending = this.reserveTurn(session, owner, Symbol(), false);
          this.pendingTrace = this.pendingTraceAssigned ? undefined : traceContext;
          this.pendingTraceAssigned = true;
          this.pendingTraceOwner = pending;
          this.reservedInputs.set(pending, [{ messageId, source: opts.source }]);
          try {
            rollbackAssignment = await activateLocalCausalInput(this.agentId, federationInputs);
          } catch (error) {
            if (owner === this.submissionOwner && this.session === session) this.voiceTranscript.restore(voiceContext);
            this.pendingTurns.delete(pending);
            this.forgetReserved(pending);
            if (this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
            this.resumeSubmissionQueue(session);
            throw error;
          }
          try {
            while ((publication = this.pendingTurnPublication(session, owner))) await publication;
            if (this.queueFreezeCount > 0) throw new Error('Agent queue is frozen while stopping for preservation.');
          } catch (error) {
            try { await rollbackAssignment(); }
            finally {
              this.pendingTurns.delete(pending);
              this.forgetReserved(pending);
              if (owner === this.submissionOwner && this.session === session) this.voiceTranscript.restore(voiceContext);
              if (this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
            }
            this.resumeSubmissionQueue(session);
            throw error;
          }
        } else if (caps.queue === 'client') {
          this.directPreparations.delete(preparation);
          try {
            const queued = await enqueueClient(preamble);
            this.resumeSubmissionQueue(session);
            return queued;
          } catch (error) {
            if (owner === this.submissionOwner && this.session === session) this.voiceTranscript.restore(voiceContext);
            throw error;
          }
        } else {
          try {
            rollbackAssignment = await activateLocalCausalInput(this.agentId, [...federationTurnInputs(this.agentId), ...federationInputs]);
          } catch (error) {
            if (owner === this.submissionOwner && this.session === session) this.voiceTranscript.restore(voiceContext);
            this.resumeSubmissionQueue(session);
            throw error;
          }
          try {
            while ((publication = this.pendingTurnPublication(session, owner))) await publication;
            if (this.queueFreezeCount > 0) throw new Error('Agent queue is frozen while stopping for preservation.');
          } catch (error) {
            try { await rollbackAssignment(); }
            finally {
              if (owner === this.submissionOwner && this.session === session) this.voiceTranscript.restore(voiceContext);
            }
            this.resumeSubmissionQueue(session);
            throw error;
          }
        }
      }
      const atGeneration = this.observedTurnStarts;
      const preparedDuringTurn = this.turnId !== undefined;
      if (!session.sendWithReceipt && ((pending && this.receiptlessSubmissions.size > 0) || (!pending && !this.turnId))) {
        this.receiptlessOwnershipUnknown = true;
        // Preserve old plausible ancestry before a new prompt replaces pending metadata.
        markFederationInputOwnershipUnknown(this.agentId);
      }
      const federation = prepareFederationInputs(this.agentId, federationInputs, wanted, submissionSessionId);
      // Attempt ids are internal and never shown: drawn apart from newId, so they shift no session, message or turn id.
      const attemptId = opts.attemptId ?? randomUUID();
      const inputId = randomUUID();
      const directAttempt = Symbol();
      const unknown = Symbol();
      let restartUnknown!: () => void;
      const restarted = new Promise<typeof unknown>(resolve => { restartUnknown = () => resolve(unknown); });
      const beforeInput = federation.length ? () => { opts.beforeInput?.(); for (const context of federation) context?.beforeDispatch(); } : opts.beforeInput;
      let federationAccepted = false;
      try {
        beforeInput?.();
        if (this.queueFreezeCount > 0) throw new Error('Agent queue is frozen while stopping for preservation.');
        const sending = this.submit(session, outgoing, wanted, owner, pending, beforeInput, () => { dispatchAttempted = true; this.directPreparations.delete(preparation); this.registerInputReceipt(session, inputId, pending, { messageId, source: opts.source }, federation); this.directDispatches.set(directAttempt, { session, messageId, taskId: opts.taskId, restartUnknown }); }, undefined, { attemptId, inputId });
        const result = await Promise.race([sending, restarted]);
        if (result === unknown) throw new ChatInputOutcomeUnknownError();
        delivered = result;
        if (!pending && delivered === 'prompt' && preparedDuringTurn) {
          // The targeted turn ended on the driver before the pump observed turn_ended,
          // so the driver started a new turn instead of steering (#5940).
          if (!session.sendWithReceipt && this.session === session && owner === this.submissionOwner && !this.ended) {
            if (this.observedTurnStarts === atGeneration) {
              const promoted = this.reserveTurn(session, owner);
              // Fence the new turn's start even while the ending turn still holds
              // this.turnId so turn-end drain cannot overtake it before turn_started.
              this.receiptlessStarts.add(promoted);
              if (this.receiptlessSubmissions.size > 0) {
                this.receiptlessOwnershipUnknown = true;
                markFederationInputOwnershipUnknown(this.agentId);
              }
              this.receiptlessSubmissions.add(promoted);
              this.reservedInputs.set(promoted, [{ messageId, source: opts.source }]);
              const consumptionInput = this.consumption.get(session)?.inputs.get(inputId);
              if (consumptionInput) consumptionInput.pending = promoted;
              pending = promoted;
            } else {
              this.receiptlessOwnershipUnknown = true;
              markFederationInputOwnershipUnknown(this.agentId);
              if (this.turnId) {
                this.turnInputs.delete(this.turnId);
                this.unknownInputTurns.add(this.turnId);
                while (this.unknownInputTurns.size > TURN_INPUT_HISTORY) this.unknownInputTurns.delete(this.unknownInputTurns.values().next().value!);
                rejectFederationTurnInputReceipt(this.agentId, this.sessionId, this.turnId);
              }
            }
          }
          // Move steer-prepared federation inputs onto pending before turn_ended
          // and turn_started finish publishing so context.start() binds them cleanly.
          for (const context of federation) context?.accepted(delivered);
          federationAccepted = true;
        }
        this.confirmQueuedStart(session, owner, pending, delivered);
        this.confirmReceiptDelivery(session, inputId, delivered);
        // Accepted transport results remain accepted even after replacement.
        // Wait only for this submission's still-owned lifecycle publication.
        while (this.turnPublication?.session === session && this.turnPublication.owner === owner) await this.turnPublication.done;
      }
      catch (error) {
        // The exact attempt remains unknown. No rollback, refusal, receipt or
        // late transport result can make it a new input or an acknowledged send.
        if (error instanceof ChatInputOutcomeUnknownError) throw error;
        // Only a failure before invoking the driver, or the driver's proof for
        // this very attempt, proves non-submission. Any other rejected attempted
        // send can still have an unknown provider outcome.
        this.voiceTranscript.restore(voiceContext);
        const notAdmitted = !dispatchAttempted || isChatNonAdmissionError(error, attemptId);
        if (notAdmitted) this.consumption.get(session)?.inputs.delete(inputId);
        for (const context of federation) { if (notAdmitted) context?.notSubmitted(); else context?.refused(); }
        await rollbackAssignment();
        if (pending) this.pendingTurns.delete(pending);
        this.forgetReserved(pending);
        if (pending && this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
        this.resumeSubmissionQueue(session);
        throw error;
      } finally { this.directDispatches.delete(directAttempt); }
      if (!federationAccepted) for (const context of federation) context?.accepted(delivered);
      if (pending && delivered !== 'prompt' && delivered !== 'queued') { this.pendingTurns.delete(pending); this.forgetReserved(pending); }
      // A steer joins the running turn (and a prompt the driver folded into it).
      const matchingReceiptlessTurn = this.session === session && owner === this.submissionOwner
        && (this.observedTurnStarts === atGeneration || (!preparedDuringTurn && this.observedTurnStarts === atGeneration + 1));
      if (delivered === 'steer' && this.turnId && (session.sendWithReceipt || (matchingReceiptlessTurn && !this.unknownInputTurns.has(this.turnId)))) {
        if (!this.turnInputs.get(this.turnId)?.some(input => input.messageId === messageId)) this.recordTurnInputs(this.turnId, [{ messageId, source: opts.source }]);
        const input = this.consumption.get(session)?.inputs.get(inputId);
        if (input) input.provisionalTurnId = this.turnId;
      }
      if (wanted === 'prompt' && delivered !== 'prompt' && pending && this.pendingTraceOwner === pending) {
        this.pendingTrace = undefined;
        this.pendingTraceAssigned = false;
        this.pendingTraceOwner = undefined;
      }
      this.recordAcceptedInput(session, messageId, opts.taskId ? [opts.taskId] : [], delivered, pending);
      await this.emit({ type: 'user_message', data: { messageId, ...correlation, content: blocks, source: opts.source, delivery: delivered } });
      this.resumeSubmissionQueue(session);
      return { delivery: delivered, messageId };
    } finally { this.directPreparations.delete(preparation); }
  }

  async removeQueued(messageIds?: readonly string[]): Promise<string[]> {
    const wanted = messageIds ? new Set(messageIds) : undefined;
    return this.dropQueued((item) => !wanted || wanted.has(item.messageId), 'removed');
  }

  private queuedPart(messageId: string, opts: RuntimeSendOptions, inputs: readonly FederatedRequest[], actionQueue?: RuntimeActionQueue): NonNullable<QueuedMessage['partAdmissions']>[number] {
    return { messageId, source: opts.source, checks: [...(opts.beforeInput ? [opts.beforeInput] : []), ...(opts.stillAllowed ? [opts.stillAllowed] : [])], inputs: [...structuredClone(inputs)], taskId: opts.taskId, actionQueue };
  }

  private refuseRestartParts(item: QueuedMessage): Promise<void> | undefined {
    if ((!item.restartQueue && !item.releaseChecks) || !item.partAdmissions) return;
    const refused: NonNullable<QueuedMessage['partAdmissions']> = [];
    const kept: NonNullable<QueuedMessage['partAdmissions']> = []; const content: ContentBlock[][] = [];
    item.partAdmissions.forEach((part, index) => {
      try {
        if (item.restartQueue && !part.checks.length && !['user', 'system'].includes(part.source)) throw new Error('A current release check is required.');
        for (const check of part.checks) check(); kept.push(part); content.push(item.parts[index]);
      }
      catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ refused.push(part); }
    });
    if (!refused.length) return;
    item.parts = content; item.partAdmissions = kept;
    item.taskIds = kept.flatMap(part => part.taskId ? [part.taskId] : []);
    item.federationInputs = kept.flatMap(part => part.inputs);
    item.admissionChecks = kept.flatMap(part => part.checks);
    if (kept[0]) { item.messageId = kept[0].messageId; item.actionQueue = kept[0].actionQueue; }
    for (const part of refused) this.settleQueued({ ...item, actionQueue: part.actionQueue, partAdmissions: [part] }, part.source === 'group_project' ? 'expired' : 'dropped');
    return (async () => {
      try { await this.emitQueueState(refused.map(part => part.messageId), 'failed'); }
      catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ appLog('core:chat', 'warn', 'Could not record a held input refusal'); }
      await this.reportRestartRefusal();
    })();
  }

  private async reportRestartRefusal(): Promise<void> {
    if (this.restartRefusalNotified) return;
    this.restartRefusalNotified = true;
    const notice = { level: 'warn' as const, code: 'restart_input_not_sent', message: 'Some waiting messages were not sent. Send them again if needed.' };
    try { await this.emit({ type: 'notice', data: notice }); }
    catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ appLog('core:chat', 'warn', 'Could not record a held input notice'); }
    try {
      const { getDispatcherAgentId, getDispatcherChatAgentId } = await import('../dispatcher/dispatcher-service');
      if (getDispatcherAgentId() !== this.agentId) return;
      const id = getDispatcherChatAgentId();
      if (!id || id === this.agentId) return;
      const { getAgentRuntime } = await import('./index');
      const chat = getAgentRuntime(id);
      if (chat?.isRunning() && chat.addNotice) {
        try { await chat.addNotice(notice); }
        catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ noteNextStartNotice(id, notice); appLog('core:chat', 'warn', 'Could not record a held input notice in the chat'); }
      } else noteNextStartNotice(id, notice);
    } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ appLog('core:chat', 'warn', 'Could not route a held input notice'); }
  }

  private settleQueued(item: QueuedMessage, delivery: ActionQueueSettlement): void {
    if (item.partAdmissions) {
      for (const part of item.partAdmissions) {
        const callback = part.actionQueue?.onSettled;
        if (part.actionQueue) delete part.actionQueue.onSettled;
        try { callback?.(delivery); } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ appLog('core:chat', 'warn', 'Could not settle a queued message part'); }
      }
      if (item.actionQueue) delete item.actionQueue.onSettled;
      return;
    }
    const callback = item.actionQueue?.onSettled;
    if (item.actionQueue) delete item.actionQueue.onSettled;
    if (!callback) return;
    try { callback(delivery); }
    catch (err) {
      // telemetry-exempt: receipt failures are logged locally and must not interrupt delivery
      appLog('core:chat', 'error', 'Could not record an Action queue receipt', { meta: { agentId: this.agentId, messageId: item.messageId, error: err instanceof Error ? err.message : String(err) } });
    }
  }

  private async dropQueued(wanted: (item: QueuedMessage) => boolean, reason: QueueDropReason, includePending = false): Promise<string[]> {
    if (this.queueFreezeCount > 0) return [];
    const removed: string[] = [];
    const dropped: QueuedMessage[] = [];
    if (includePending && this.pendingDispatch && wanted(this.pendingDispatch)) {
      dropped.push(this.pendingDispatch);
      this.pendingDispatch = undefined;
    }
    for (let i = this.queued.length - 1; i >= 0; i--) {
      const item = this.queued[i];
      const { messageId } = item;
      if (!wanted(item)) continue;
      this.queued.splice(i, 1);
      dropped.push(item);
      removed.unshift(messageId);
    }
    for (const item of dropped) {
      if (!removed.includes(item.messageId)) removed.unshift(item.messageId);
      this.logQueueChange('dropped', item, reason);
      this.settleQueued(item, reason === 'expired' ? 'expired' : reason === 'latest_only' ? 'replaced' : 'dropped');
    }
    // A message taken out never sent its voice call transcript: it waits for the next one, oldest first.
    for (const item of [...dropped].sort((a, b) => b.queuedAt - a.queuedAt)) {
      if (item.voiceContext) this.voiceTranscript.restore(item.voiceContext);
    }
    const preamble = dropped.flatMap((item) => item.preamble);
    if (preamble.length) {
      const next = this.pendingDispatch ?? this.queued[0];
      if (next) next.preamble.unshift(...preamble);
      else this.systemPromptApplied = false;
    }
    if (removed.length) {
      this.armHeldWarning();
      this.armQueueExpiry();
      await this.emit({ type: 'queue_removed', data: { messageIds: removed } });
      await this.emitQueueState(removed, 'removed');
    }
    return removed;
  }

  private armQueueExpiry(): void {
    if (this.queueExpiryTimer) clearTimeout(this.queueExpiryTimer);
    this.queueExpiryTimer = undefined;
    const items = this.pendingDispatch ? [this.pendingDispatch, ...this.queued] : this.queued;
    const due = items.reduce((earliest, item) => Math.min(earliest, item.expiresAt ?? Infinity), Infinity);
    if (!Number.isFinite(due) || this.ended || this.queueFreezeCount > 0) return;
    this.queueExpiryTimer = setTimeout(() => {
      this.queueExpiryTimer = undefined;
      void this.dropQueued((item) => item.expiresAt !== undefined && item.expiresAt <= this.now(), 'expired', true).catch((err) => {
        appLog('core:chat', 'error', 'Could not publish expired Action messages', { meta: { agentId: this.agentId, error: err instanceof Error ? err.message : String(err) } });
      }).finally(() => this.armQueueExpiry());
    }, Math.max(0, due - this.now()));
    this.queueExpiryTimer.unref?.();
  }

  getQueueState(): { queuedMessageIds: string[]; queueStateSeq: number; queueRemovalSupported: boolean } {
    return { ...this.publishedQueueState, queuedMessageIds: [...this.publishedQueueState.queuedMessageIds],
      queueRemovalSupported: this.isRunning() && (this.getCapabilities()?.queue !== 'native' || this.queued.length > 0) };
  }

  private emitQueueState(messageIds: string[], status: ChatEventDataMap['queue_state']['transition']['status']): Promise<void> {
    return this.emitQueueTransition({ messageIds, status });
  }

  private emitQueueTransition(transition: ChatEventDataMap['queue_state']['transition']): Promise<void> {
    return this.emit({ type: 'queue_state', data: { queuedMessageIds: this.queued.map((item) => item.messageId), transition } });
  }

  private heldTurnContext() {
    return {
      agentId: this.agentId,
      sessionId: this.sessionId,
      turnId: this.turnId ?? null,
      turnRunning: this.turnId !== undefined,
      turnAgeMs: this.turnStartedAt === null ? null : Math.max(0, this.now() - this.turnStartedAt),
      state: this.state,
    };
  }

  private logQueueChange(status: 'queued' | 'dispatched' | 'dropped', item: QueuedMessage, reason?: QueueDropReason): void {
    const now = this.now();
    const waitedMs = Math.max(0, now - item.queuedAt);
    const messages = {
      queued: 'Chat message queued',
      dispatched: 'Queued chat message dispatched',
      dropped: 'Queued chat message dropped',
    };
    appLog('core:chat', status === 'dropped' ? 'warn' : 'info', messages[status], {
      meta: {
        ...this.heldTurnContext(),
        messageId: item.messageId,
        source: item.source,
        queueDepth: this.queued.length,
        messageCount: item.parts.length,
        waitedMs,
        ...(reason && { reason }),
      },
    });
    if (status === 'queued' || status === 'dropped') {
      emitLocalQueueTransition({
        agentId: this.agentId,
        messageId: item.messageId,
        status,
        source: item.source,
        queuedAt: item.queuedAt,
        at: now,
        waitedMs,
        queueDepth: this.queued.length,
        messageCount: item.parts.length,
        ...(reason && { reason }),
      });
    }
  }

  private heldQueueSummary(items: readonly QueuedMessage[] = this.queued) {
    return {
      ...this.heldTurnContext(),
      queueDepth: items.length,
      messageCount: items.reduce((count, item) => count + item.parts.length, 0),
      sources: [...new Set(items.map((item) => item.source))],
      oldestAgeMs: Math.max(0, this.now() - items.reduce((oldest, item) => Math.min(oldest, item.queuedAt), this.now())),
      inFlightTools: [...this.inFlightTools].map(([toolCallId, toolName]) => ({ toolCallId, ...(toolName && { toolName }) })),
    };
  }

  private discardQueue(reason: QueueDropReason, sessionEndReason?: SessionEndReason): void {
    const items = this.pendingDispatch ? [this.pendingDispatch, ...this.queued] : [...this.queued];
    if (reason === 'session_close' && this.turnId !== undefined && items.length) {
      appLog('core:chat', 'warn', 'Chat session closed with held messages', {
        meta: { ...this.heldQueueSummary(items), reason: sessionEndReason },
      });
    }
    this.queued.length = 0;
    this.pendingDispatch = undefined;
    for (const item of items) {
      this.logQueueChange('dropped', item, reason);
      this.settleQueued(item, 'dropped');
    }
    // A send still out was already made uncertain when its session was retired.
    this.armHeldWarning();
    this.armQueueExpiry();
  }

  private armHeldWarning(): void {
    if (this.heldWarningTimer) clearTimeout(this.heldWarningTimer);
    this.heldWarningTimer = undefined;
    const oldest = this.queued[0];
    if (!oldest || this.ended) return;
    const dueAt = Math.min(
      oldest.queuedAt + HELD_MESSAGE_WARNING_MS,
      this.turnStartedAt === null ? Infinity : this.turnStartedAt + HELD_TURN_WARNING_MS,
    );
    const rateLimitUntil = this.lastHeldWarningAt === undefined ? 0 : this.lastHeldWarningAt + HELD_WARNING_INTERVAL_MS;
    this.heldWarningTimer = setTimeout(() => {
      this.heldWarningTimer = undefined;
      this.lastHeldWarningAt = this.now();
      appLog('core:chat', 'warn', 'Chat messages still held', { meta: this.heldQueueSummary() });
      this.armHeldWarning();
    }, Math.max(0, dueAt - this.now(), rateLimitUntil - this.now()));
    this.heldWarningTimer.unref?.();
  }

  private async runBeforePrompt(): Promise<void> {
    if (!this.opts.beforePrompt) return;
    await settleWithin(this.opts.beforePrompt().catch((): void => undefined), BEFORE_PROMPT_TIMEOUT_MS);
  }

  /** Prepend the system prompt once, for drivers that can't pass it natively. The transcript keeps the user's own text. */
  private withSystemPrompt(blocks: ContentBlock[], caps: ChatCapabilities): ContentBlock[] {
    const prompt = this.opts.systemPrompt?.trim();
    if (!prompt || caps.systemPrompt || this.systemPromptApplied) return blocks;
    this.systemPromptApplied = true;
    return [{ type: 'text', text: prompt }, ...blocks];
  }

  /**
   * The turn-end drain. The pump waits until the next item is handed to the
   * transport (or nothing is sent), so events after this turn end are handled
   * after the dispatch, as before, but never waits on the send itself: the
   * pump keeps reading and sees the stream end while a send is still out
   * (#5187). Only one drain sends at a time: while one still waits on its
   * send, it resumes the queue itself once that send is accepted. A failure
   * before the hand-off reaches the pump as before; one after it is handled
   * the same way.
   */
  private async drainAfterTurn(): Promise<void> {
    const session = this.session;
    if (!session || this.draining) return;
    let handOff!: () => void;
    const handedOff = new Promise<'handed'>((resolve) => { handOff = () => resolve('handed'); });
    const drain = (async () => {
      await this.drainQueue(handOff);
      if (this.isEligibleForIdleTimer(session)) this.armIdleTimer();
    })();
    if (await Promise.race([drain.then(() => 'done' as const), handedOff]) === 'done') return;
    void drain.catch((error: unknown) => this.failAfterHandOff(session, error)).catch(() => {
      appLog('core:chat', 'warn', 'Could not end a chat session after a failed queue drain', { meta: { agentId: this.agentId } });
    });
  }

  /**
   * For a turn-end drain that failed after its hand-off: let go of the
   * session before anything awaits (nothing more is dispatched to it, a send
   * still out on it stays uncertain, and the pump stops at its next event),
   * fence any replacement, report the failure, close the CLI, and end the
   * session as an error. The end does not wait on the pump, which a failing
   * close may never stop; a close that rejects still ends it.
   */
  private async failAfterHandOff(session: ChatDriverSession, error: unknown): Promise<void> {
    if (this.session !== session || this.ended) return;
    const message = this.opts.installationOwnsOutput ? INSTALLATION_STREAM_FAILURE : error instanceof Error ? error.message : String(error);
    this.session = undefined;
    this.failing = true;
    this.retireSession(session, 'session_close', 'error');
    this.turnPublication?.release();
    try {
      await this.emit({ type: 'error', data: { code: 'driver_stream_failed', message, fatal: true } });
      await session.close().catch((): void => undefined);
    } finally {
      // No exit code: the CLI did not exit on its own; listeners read 1.
      await this.end('error', undefined, this.opts.installationOwnsOutput ? undefined : message, session.hasExited?.() === true);
    }
  }

  private async drainQueue(onDispatched?: () => void): Promise<void> {
    if (!agentWorkOpen()) {
      if (!this.queueWaitingForWork) {
        this.queueWaitingForWork = true;
        const session = this.session;
        void whenAgentWorkOpen().then(async () => {
          this.queueWaitingForWork = false;
          if (this.session === session) await this.drainQueue();
        }).catch(() => {
          // telemetry-exempt: the queued item remains visible and can be retried.
          appLog('core:chat', 'warn', 'Could not resume a queued message after cancelling restart', { meta: { agentId: this.agentId } });
        });
      }
      return;
    }
    // A transport that is ending (a driver closing its turn on exit) takes nothing more;
    // the session's end drops what is still held, never sent.
    if (!this.canDrainQueue(this.session)) return;
    await runAgentWork(this.agentId, () => this.deliverQueuedMessage(onDispatched));
  }

  private async deliverQueuedMessage(onDispatched?: () => void): Promise<void> {
    const session = this.session;
    // Recheck drain eligibility inside runAgentWork before dequeue so concurrent drains
    // or an accepted send awaiting turn_started cannot dispatch a second item (#5261).
    if (!this.canDrainQueue(session) || this.retiredSessions.has(session) || this.isHeld(session)) return;
    // One queued dispatch per session at a time, claimed before anything awaits: runAgentWork only counts work.
    // The claimed one resumes the queue when it is done.
    if (this.drainClaims.has(session)) return;
    const claim = Symbol();
    this.drainClaims.set(session, claim);
    let finish!: () => void;
    this.drainCompletions.set(session, new Promise<void>((resolve) => { finish = resolve; }));
    let after: 'next' | 'resume' | undefined;
    try { after = await this.dispatchNextQueued(session, onDispatched); }
    finally { if (this.drainClaims.get(session) === claim) this.drainClaims.delete(session); finish(); }
    // Nothing was sent, so no turn will end to drain the rest: go on with the next one.
    if (after === 'next') await this.drainQueue(onDispatched);
    // Otherwise input that queued behind the claim goes on once nothing else holds it (resumeSubmissionQueue checks).
    else this.resumeSubmissionQueue(session);
  }

  private async dispatchNextQueued(session: ChatDriverSession, onDispatched?: () => void): Promise<'next' | 'resume' | undefined> {
    // Ending provider-owned work is not evidence that an accepted receiptless
    // prompt has started. Dispatch must not replace that prompt's provenance.
    if (!session.sendWithReceipt && (this.receiptlessStarts.size > 0 || this.receiptlessQueuedStarts.size > 0)) return;
    const owner = this.submissionOwner;
    const submissionSessionId = this.sessionId;
    let publication: Promise<void> | undefined;
    while ((publication = this.pendingTurnPublication(session, owner))) await publication;
    if (this.queueFreezeCount > 0 || (!session.sendWithReceipt && (this.receiptlessStarts.size > 0 || this.receiptlessQueuedStarts.size > 0))) return;
    const next = this.queued.shift();
    if (!next) return;
    this.pendingDispatch = next;
    this.armHeldWarning();
    let receipt: ReceiptStart | undefined;
    let attemptId: string | undefined;
    let handoffEntered = false;
    let accepted = false;
    let preparationDeferred = false;
    let dispatchAttempted = false;
    let consumptionInputId: string | undefined;
    let partRefusalPublication: Promise<void> | undefined;
    const pending = Symbol();
    let federation: ReturnType<typeof prepareFederationInput>[] = [];
    let rollbackAssignment: (() => Promise<void>) | undefined;
    this.drainingSession = session;
    try {
      this.clearIdleTimer();
      await this.emitQueueState([next.messageId], 'dispatching');
      await this.runBeforePrompt();
      if (this.session !== session) {
        // Not sent: requeued while a close may still keep the session, or dropped and settled once.
        this.returnUnsent(next);
        return;
      }
      if (
        this.queueFreezeCount > 0
        || this.ended
        || this.stopping
        || this.swapping
        || session.isClosed?.()
        || this.state !== 'idle'
        || this.turnId !== undefined
        || this.awaitingTurnStart(session)
        || this.hasUnsettledPermissions()
        || this.hasUnroutedQuestions()
      ) {
        if (this.pendingDispatch === next) {
          this.queued.unshift(next);
          this.pendingDispatch = undefined;
        }
        return;
      }
      if (this.pendingDispatch !== next || (next.expiresAt !== undefined && next.expiresAt <= this.now())) {
        if (this.pendingDispatch === next) await this.dropQueued((item) => item === next, 'expired', true);
        return 'next';
      } else {
        await this.refuseRestartParts(next);
        if (!next.parts.length) { this.pendingDispatch = undefined; return 'next'; }
        this.pendingTrace = this.pendingTraceAssigned ? undefined : next.trace;
        this.pendingTraceAssigned = true;
        this.pendingTraceOwner = pending;
        this.reserveTurn(session, owner, pending);
        this.reservedInputs.set(pending, [{ messageId: next.messageId, source: next.source }]);
        rollbackAssignment = await activateLocalCausalInput(this.agentId, next.federationInputs ?? []);
        while ((publication = this.pendingTurnPublication(session, owner))) await publication;
        if (this.queueFreezeCount > 0 || this.pendingDispatch !== next || (next.expiresAt !== undefined && next.expiresAt <= this.now())) {
          preparationDeferred = true;
          const requeued = this.queueFreezeCount > 0 && this.pendingDispatch === next;
          if (requeued) { this.queued.unshift(next); this.pendingDispatch = undefined; }
          const rollback = rollbackAssignment;
          rollbackAssignment = undefined;
          try { await rollback(); }
          finally {
            this.pendingTurns.delete(pending);
            this.forgetReserved(pending);
            if (this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
            if (requeued) await this.emitQueueState([next.messageId], 'queued');
            else if (this.pendingDispatch === next) await this.dropQueued((item) => item === next, 'expired', true);
          }
          return 'resume';
        }
        if (!session.sendWithReceipt && this.receiptlessSubmissions.size > 0) {
          this.receiptlessOwnershipUnknown = true;
          markFederationInputOwnershipUnknown(this.agentId);
        }
        federation = prepareFederationInputs(this.agentId, next.federationInputs ?? [], 'prompt', submissionSessionId);
        const voiceContext = next.voiceContext?.length ? voiceCallBlocks(next.voiceContext) : [];
        this.pendingDispatch = undefined;
        this.dispatchInFlight = { item: next, session };
        this.armQueueExpiry();
        this.logQueueChange('dispatched', next);
        if (!next.attemptId) next.attemptId = randomUUID();
        attemptId = next.attemptId;
        const inputId = consumptionInputId = randomUUID();
        const beforeInput = next.restartQueue || next.releaseChecks || federation.length ? () => {
          const refused = this.refuseRestartParts(next);
          if (refused) { partRefusalPublication = refused; throw new ChatNonAdmissionError('The connection or permission changed before delivery.', { stage: 'before_write', code: 'before_input_refused', attemptId }); }
          for (const context of federation) context?.beforeDispatch();
        } : undefined;
        const sending = this.submit(session, [...next.preamble, ...voiceContext, ...coalesceUpdateContent(next.parts)], 'prompt', owner, pending, beforeInput,
          () => { dispatchAttempted = true; this.registerInputReceipt(session, inputId, pending, { messageId: next.messageId, source: next.source }, federation); }, (seen) => { receipt = seen; }, { attemptId, inputId, onHandoffEntered: () => { handoffEntered = true; } });
        // submit reaches the transport synchronously or refuses: unattempted, it has already failed.
        if (!dispatchAttempted) await sending;
        onDispatched?.();
        const outcome = await this.sendOrTerminal(session, sending);
        // The driver proved, for this very attempt, that the provider never admitted it: a definite failure (#3103).
        if (outcome && outcome.ok === false && !this.uncertainDispatches.has(next) && isChatNonAdmissionError(outcome.error, attemptId)) throw outcome.error;
        if (!outcome || !outcome.ok || this.uncertainDispatches.has(next)) {
          // Its session was retired with the send still out, or the transport
          // refused it with nothing to prove the provider never admitted it:
          // its outcome is unknown. Never resent, refused or acknowledged; settled
          // once as 'uncertain' and warned about, then the session goes on (#5187).
          if (this.dispatchInFlight?.item === next) {
            this.dispatchInFlight = undefined;
            this.markUncertain(next, session, outcome ? 'send_failed' : 'session_close', undefined, handoffEntered);
          }
          if (outcome) this.lateOutcome(session, next, outcome, receipt);
          else void sending.then((delivery) => this.lateOutcome(session, next, { ok: true, delivery }, receipt),
            (error: unknown) => this.lateOutcome(session, next, { ok: false, error }));
          this.pendingTurns.delete(pending);
          this.forgetReserved(pending);
          if (this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
          // The warning first; then the next item, if this session still takes input.
          await this.uncertainPublications.get(next);
          return this.session === session && !this.retiredSessions.has(session) ? 'next' : undefined;
        }
        const delivered = outcome.delivery;
        this.confirmReceiptDelivery(session, inputId, delivered);
        this.confirmQueuedStart(session, owner, pending, delivered);
        while (this.turnPublication?.session === session && this.turnPublication.owner === owner) await this.turnPublication.done;
        for (const context of federation) context?.accepted(delivered);
        this.recordAcceptedInput(session, next.messageId, next.taskIds ?? [], delivered, pending);
        this.settleQueued(next, 'delivered');
        const deliveredAt = this.now();
        emitLocalQueueTransition({
          agentId: this.agentId,
          messageId: next.messageId,
          status: 'delivered',
          source: next.source,
          queuedAt: next.queuedAt,
          at: deliveredAt,
          waitedMs: Math.max(0, deliveredAt - next.queuedAt),
          queueDepth: this.queued.length,
          messageCount: next.parts.length,
        });
        accepted = true;
        if (this.session === session) await this.emitQueueState([next.messageId], 'delivered');
      }
    } catch (err) {
      if (preparationDeferred) {
        // telemetry-exempt: the unsent item remains preserved; a failed local rollback is logged without input content.
        appLog('core:chat', 'warn', 'Could not undo deferred queue preparation', { meta: { agentId: this.agentId } });
        return 'resume';
      }
      // Delivered: a later step failed, not the send. The caller handles it as a handler failure.
      if (accepted) throw err;
      if (dispatchAttempted && (this.uncertainDispatches.has(next) || attemptId === undefined || !isChatNonAdmissionError(err, attemptId))) {
        // Something failed after the send started, without proof for this attempt that it was never
        // admitted: its outcome is unknown, never a failure (#5187).
        // telemetry-exempt: logged as an unknown outcome, without the error text.
        if (this.dispatchInFlight?.item === next) this.dispatchInFlight = undefined;
        this.markUncertain(next, session, 'send_failed', undefined, handoffEntered);
        const attempt = this.uncertainBySession.get(session)?.get(next);
        if (attempt?.state === 'outstanding') attempt.state = 'unresolvable';
        this.pendingTurns.delete(pending);
        this.forgetReserved(pending);
        if (this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
        await this.uncertainPublications.get(next);
        return this.session === session && !this.retiredSessions.has(session) ? 'next' : undefined;
      }
      // Nothing reached the transport, or the driver proved this very attempt was never admitted: a definite non-delivery.
      if (partRefusalPublication && isChatNonAdmissionError(err, attemptId)) {
        if (consumptionInputId) this.consumption.get(session)?.inputs.delete(consumptionInputId);
        for (const context of federation) context?.notSubmitted();
        await rollbackAssignment?.(); this.pendingTurns.delete(pending); this.forgetReserved(pending);
        if (this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
        await partRefusalPublication;
        if (this.session === session && next.parts.length) { this.queued.unshift(next); await this.emitQueueState([next.messageId], 'queued'); }
        return this.session === session ? 'next' : undefined;
      }
      const unsentElsewhere = this.session !== session;
      if (unsentElsewhere) this.returnUnsent(next);
      else {
        // Like a failed plain send, this one message fails and the session stays (#3103).
        // telemetry-exempt: the user sees the notice; logged locally with the reason.
        this.logQueueChange('dropped', next, 'send_failed');
        this.settleQueued(next, 'dropped');
      }
      if (consumptionInputId) this.consumption.get(session)?.inputs.delete(consumptionInputId);
      for (const context of federation) context?.notSubmitted();
      await rollbackAssignment?.();
      this.pendingTurns.delete(pending);
      this.forgetReserved(pending);
      if (this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
      if (unsentElsewhere || this.session !== session) return;
      if (next.voiceContext) this.voiceTranscript.restore(next.voiceContext);
      // telemetry-exempt: shown to the user as a notice below.
      await this.emitQueueState([next.messageId], 'failed');
      const reason = this.opts.installationOwnsOutput ? 'delivery failed' : err instanceof Error ? err.message : String(err);
      await this.emit({ type: 'notice', data: { level: 'warn', code: 'queued_send_failed', message: `A queued message could not be sent: ${reason}` } });
      return 'next';
    } finally {
      if (this.pendingDispatch === next) this.pendingDispatch = undefined;
      if (this.dispatchInFlight?.item === next) this.dispatchInFlight = undefined;
      if (this.drainingSession === session) this.drainingSession = undefined;
      this.armQueueExpiry();
    }
    return accepted ? 'resume' : undefined;
  }

  async interrupt(): Promise<void> {
    const session = this.requireSession();
    if ((this.capabilities ?? session.capabilities).interrupt) {
      await session.interrupt();
    } else {
      await this.stop();
    }
  }

  /**
   * Tear down after a failed start: close the CLI and cancel timers and
   * mirrored permissions. It never calls onEnded (no untrack, no exit
   * broadcast), so the caller can fall back to the terminal on the same agent
   * id. If a session had started, it ends with reason 'fallback', so
   * consumers (the renderer, telemetry) don't keep it open.
   */
  async abandon(): Promise<ChatRestartCustody | undefined> {
    this.cancelOpening();
    if (this.ended) return this.returnedRestartCustody ?? this.restartCustody;
    appLog('core:chat', 'info', 'Abandoning chat start', { meta: { agentId: this.agentId, driver: this.opts.driverId, sessionOpen: !!this.session } });
    this.retireRuntime('ended');
    this.turnPublication?.release();
    this.detailsRecorder = undefined;
    this.displayRunId = undefined;
    const session = this.session;
    this.retireSession(session, 'session_close', 'fallback');
    const returned = this.returnRestoredRestartQueue() ?? this.restartCustody;
    this.discardQueue('session_close', 'fallback');
    this.inFlightTools.clear();
    this.toolCallTurns.clear();
    this.clearIdleTimer();
    this.settleAllPermissions();
    this.answeredHere.clear();
    this.closedInFlight.clear();
    this.session = undefined;
    if (session) {
      await this.uncertainSettled();
      await this.emit({ type: 'session_ended', data: { reason: 'fallback', ...(!this.opts.installationOwnsOutput && { message: 'Chat start failed; using the Terminal view' }) } });
      await this.emitChain;
      await session.close().catch((): void => undefined);
    }
    return returned;
  }

  async stop(opts: { throwOnFailure?: boolean } = {}): Promise<void> {
    const operation = this.stopInFlight ??= this.stopSession();
    try {
      await operation;
    } catch (err) {
      if (opts.throwOnFailure) throw err;
      this.retireSession(this.session, 'session_close', 'stopped');
      this.session = undefined;
      await this.end('stopped', 0);
    } finally {
      if (this.stopInFlight === operation) this.stopInFlight = undefined;
    }
  }

  private async stopSession(): Promise<void> {
    // If the clear loses its close, Stop must take custody of the restored driver.
    if (this.closingForClear) await this.closingForClear;
    const session = this.session;
    appLog('core:chat', 'info', 'Stopping chat session', {
      meta: { agentId: this.agentId, driver: this.opts.driverId, nativeSessionId: this.nativeSessionId ?? null, sessionOpen: !!session },
    });
    this.stopRequested = true;
    this.stopping = true;
    clearAnnexChatTail(this);
    const recorder = { details: this.detailsRecorder, runId: this.displayRunId };
    this.detailsRecorder = undefined; this.displayRunId = undefined;
    this.session = undefined;
    // Before the close: a send failure the close causes is not a definite one.
    this.retireSession(session, 'session_close', 'stopped');
    this.turnPublication?.release();
    // Stopped mid-start: cancel the driver start so it can't open a session
    // (or time out and fall back) after this runtime has ended.
    this.cancelOpening();
    if (session) {
      try {
        await session.close();
      } catch (err) {
        appLog('core:chat', 'warn', 'Driver close failed', {
          meta: { agentId: this.agentId, driver: this.opts.driverId, result: 'close_failed' },
        });
        // Keep the session reachable for a retry; it takes input again only with evidence it is live.
        if (!this.ended) this.keepAfterFailedClose(session, recorder);
        throw err;
      }
    }
    await this.end('stopped', 0, undefined, session?.hasExited?.() === true);
  }

  /** Write a Clubhouse notice into the current conversation, such as a recovery (#3240). */
  async addNotice(notice: ChatEventDataMap['notice']): Promise<void> {
    if (this.ended) return;
    await this.emit({ type: 'notice', data: notice });
  }

  /**
   * Keep a call-end summary and transcript pointer for
   * the next message from a person (voice-call-transcript.ts). Sends nothing
   * and starts no turn. In memory only.
   */
  addVoiceCallContext(call: VoiceCallContext, updateOnly = false): void {
    if (!this.ended) this.voiceTranscript.add(call, updateOnly);
  }

  /**
   * The pending voice call references for this message, now taken, or nothing:
   * only a person's message carries it, never a slash command (the driver
   * reads the command from the start of the text), and never while the agent
   * waits on a permission or question, so it can't be read as their answer.
   */
  private takeVoiceContext(messageSource: MessageSource, blocks: readonly ContentBlock[]): VoiceCallContext[] {
    if (!this.voiceTranscript.size || !takesVoiceTranscript(messageSource) || isSlashMessage(blocks)) return [];
    if (this.questions.size > 0 || [...this.permissions.values()].some((p) => !p.settled)) return [];
    return this.voiceTranscript.take();
  }

  /** Hold transport admission and expiry while recovery or its caller owns request bookkeeping. */
  setRecoveryHold(held: boolean): void {
    if (held) { this.clearIdleTimer(); if (!this.recoveryFreeze) { this.restartRefusalNotified = false; for (const item of this.restartHeldItems()) item.releaseChecks = true; this.recoveryFreeze = this.freezeQueueForStop(); } }
    else {
      if (this.restoredRestartCustody) {
        const held = restartQueues.get(this.restoredRestartCustody);
        if (held?.target === this) held.items.splice(0, held.items.length, ...this.restartHeldItems());
        restartQueues.delete(this.restoredRestartCustody);
        this.restoredRestartCustody = undefined;
      }
      const freeze = this.recoveryFreeze;
      this.recoveryFreeze = undefined;
      freeze?.release();
    }
  }

  prepareRestartResume(hadOriginInput: boolean): void {
    if (this.session || this.opening || this.ended || this.receivedInput) throw new Error('Prepare a Restart resume before starting the chat.');
    this.restartResume = { hadOriginInput };
  }

  /** Transfer only input that has never reached a provider. The host retains custody on failure. */
  async takeQueueForRestart(options: { automatic?: boolean; allowStalledPending?: boolean; assertAuthorized?: () => void } = {}): Promise<ChatRestartCustody> {
    options.assertAuthorized?.();
    if (this.restartCustody) return this.restartCustody;
    if (this.restoredRestartCustody) { const held = restartQueues.get(this.restoredRestartCustody); if (held) held.hadOriginInput ||= this.sessionHadOriginInput; return this.restoredRestartCustody; }
    if (this.takingRestartQueue || this.swapping || this.stopping || this.ended || this.failing) throw new Error('The chat session cannot transfer its queue during another lifecycle operation.');
    const hadRecoveryHold = this.recoveryFreeze !== undefined;
    const check = (afterPublication = false) => {
      options.assertAuthorized?.();
      if (this.ended || this.swapping || this.stopping || this.failing) throw new Error('The original chat session changed.');
      if (options.automatic && (this.hasUnsettledPermissions() || this.questions.size > 0
        || afterPublication && (this.turnId !== undefined || this.inFlightTools.size > 0
          || !options.allowStalledPending && (this.pendingDispatch || this.dispatchInFlight || this.pendingTurns.size > 0 || this.draining
            || this.session && ((this.acceptedInputs.get(this.session)?.inputs.size ?? 0) > 0
              || [...this.directPreparations.values()].some(preparation => preparation.session === this.session)))))) throw new Error('The chat is waiting for an answer. Restart it manually to withdraw that request.');
    };
    check();
    this.takingRestartQueue = true;
    this.setRecoveryHold(true);
    this.clearIdleTimer();
    try {
      const old = this.session;
      if (this.turnPublication && this.turnPublication.session === old) await this.turnPublication.done;
      check(true);
      if (this.session !== old) throw new Error('The original chat session changed.');
      const preparing = this.pendingDispatch;
      const preparationDone = preparing && old ? this.drainCompletions.get(old) : undefined;
      const items = preparing ? [preparing, ...this.queued] : [...this.queued];
      const markedForRestart = new Set(items.filter(item => !item.restartQueue));
      for (const item of items) item.restartQueue = true;
      this.pendingDispatch = undefined;
      this.queued.length = 0;
      const unknownMessageIds = new Set<string>();
      const unknownTaskIds = new Set<string>();
      const unsent = [...this.directPreparations.values()].filter(preparation => preparation.session === old);
      if (old) for (const [messageId, accepted] of this.acceptedInputs.get(old)?.inputs ?? []) {
        unknownMessageIds.add(messageId);
        for (const id of accepted.taskIds) unknownTaskIds.add(id);
      }
      for (const attempt of this.directDispatches.values()) if (attempt.session === old) {
        unknownMessageIds.add(attempt.messageId);
        if (attempt.taskId) unknownTaskIds.add(attempt.taskId);
      }
      const inFlight = this.dispatchInFlight;
      if (inFlight && inFlight.session === old) {
        unknownMessageIds.add(inFlight.item.messageId);
        for (const id of inFlight.item.taskIds ?? []) unknownTaskIds.add(id);
      }
      let custody: ChatRestartCustody;
      let entry: RestartQueueEntry;
      const currentItems = () => restartQueues.get(custody)?.target?.restartHeldItems() ?? items;
      custody = Object.freeze({
        get hadOriginInput() { return restartHadOriginInput(entry); },
        get restoredMessageIds() { return Object.freeze(currentItems().map(item => item.messageId)); },
        get restoredTaskIds() { return Object.freeze([...new Set(currentItems().flatMap(item => item.taskIds ?? []))]); },
        unknownMessageIds: Object.freeze([...unknownMessageIds]),
        unknownTaskIds: Object.freeze([...unknownTaskIds]),
        provenUnsentMessageIds: Object.freeze(unsent.map(preparation => preparation.messageId)),
        provenUnsentTaskIds: Object.freeze([...new Set(unsent.flatMap(preparation => preparation.taskId ? [preparation.taskId] : []))]),
        get withdrawnApprovalCount() { return restartWithdrawalCount(entry); },
      });
      entry = { agentId: this.agentId, source: this, items, exitConfirmed: this.getRestartSourceFacts().exitProven, withdrawnApprovalCount: 0, markedForRestart, hadOriginInput: this.sessionHadOriginInput };
      restartQueues.set(custody, entry);
      this.restartCustody = custody;
      // An already-entered preparation has no provider input; wait for its
      // rollback before a different runtime can activate the restored item.
      await preparationDone;
      check(true);
      return custody;
    } catch (error) {
      if (this.restartCustody && !this.ended && this.session && !this.stopping && !this.swapping) this.restoreTakenQueueAfterRestartDecline(this.restartCustody);
      // Retirement during preparation keeps detached custody recoverable by
      // abandon() or a later take. It cannot resume delivery on this source.
      if (!hadRecoveryHold && !this.restartCustody) this.setRecoveryHold(false);
      throw error;
    } finally { this.takingRestartQueue = false; }
  }

  /** Install private queue ownership synchronously, before a host starts its replacement driver. */
  async restoreQueueAfterRestart(custody: ChatRestartCustody): Promise<void> {
    const held = restartQueues.get(custody);
    if (held?.ended) throw new Error('The held queue has ended. Send new messages instead.');
    if (!held || held.agentId !== this.agentId || held.combined || !restartQueueReady(held)) throw new Error('The queued messages cannot be restored before the original process has exited.');
    if (held.target && held.target !== this) throw new Error('The queued messages have already been restored.');
    if (held.target === this) return;
    if (this.ended || this.session || this.receivedInput || this.queued.length || this.pendingDispatch) throw new Error('Restore the queue before the replacement chat starts.');
    this.setRecoveryHold(true);
    held.target = this;
    this.restoredRestartCustody = custody;
    this.queued.push(...held.items);
    // Preserve every captured input and queue option; there is no re-send or
    // reconstructed authority from a display snapshot.
  }

  private restartHeldItems(): QueuedMessage[] { return this.pendingDispatch ? [this.pendingDispatch, ...this.queued] : [...this.queued]; }

  ownsRestartQueue(custody: ChatRestartCustody): boolean {
    const held = restartQueues.get(custody);
    const current = this.restartHeldItems();
    return !this.ended && !held?.ended && !!this.recoveryFreeze && held?.target === this
      && !this.dispatchInFlight && held.items.every((item, index) => current[index] === item);
  }

  private returnRestoredRestartQueue(): ChatRestartCustody | undefined {
    const custody = this.restoredRestartCustody;
    if (!custody || !this.recoveryFreeze) return;
    const held = restartQueues.get(custody);
    const current = this.restartHeldItems();
    if (held?.target !== this || this.dispatchInFlight || !held.items.every((item, index) => current[index] === item)) throw new Error('The held queue cannot be reclaimed after provider dispatch.');
    held.items.splice(0, held.items.length, ...current);
    held.target = undefined;
    this.pendingDispatch = undefined;
    this.queued.length = 0;
    this.restoredRestartCustody = undefined;
    this.returnedRestartCustody = custody;
    return custody;
  }

  async reclaimQueueAfterRestart(custody: ChatRestartCustody): Promise<void> {
    if (this.returnedRestartCustody === custody && !restartQueues.get(custody)?.target) return;
    if (this.restoredRestartCustody !== custody || !this.returnRestoredRestartQueue()) throw new Error('This runtime does not hold that restart queue.');
  }

  async endHeldQueueForRestart(custody: ChatRestartCustody): Promise<{ notSentMessageIds: readonly string[]; notSentTaskIds: readonly string[] }> {
    const held = restartQueues.get(custody);
    if (!held || held.agentId !== this.agentId || held.source !== this && held.target !== this && held.endedBy !== this) throw new Error('This runtime does not own that held queue.');
    if (held.ended) return held.ended;
    if (held.target && held.target !== this) return held.target.endHeldQueueForRestart(custody);
    if (held.target === this && !this.ownsRestartQueue(custody)) throw new Error('Only never-dispatched held input can be ended.');
    const items = held.target ? this.restartHeldItems() : [...held.items];
    const result = Object.freeze({ notSentMessageIds: Object.freeze(items.flatMap(item => item.partAdmissions?.map(part => part.messageId) ?? [item.messageId])),
      notSentTaskIds: Object.freeze([...new Set(items.flatMap(item => item.taskIds ?? []))]) });
    held.hadOriginInput ||= this.sessionHadOriginInput;
    held.ended = result;
    held.endedBy = this;
    held.items.length = 0;
    if (held.target === this) { this.pendingDispatch = undefined; this.queued.length = 0; this.restoredRestartCustody = undefined; this.returnedRestartCustody = custody; held.target = undefined; }
    for (const item of items) {
      if (item.partAdmissions) for (const part of item.partAdmissions) this.settleQueued({ ...item, actionQueue: part.actionQueue, partAdmissions: [part] }, part.source === 'group_project' ? 'expired' : 'dropped');
      else this.settleQueued(item, item.source === 'group_project' ? 'expired' : 'dropped');
    }
    try { await this.emitQueueState([...result.notSentMessageIds], 'failed'); }
    catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ appLog('core:chat', 'warn', 'Could not record an ended held queue'); }
    return result;
  }

  restoreTakenQueueAfterRestartDecline(custody: ChatRestartCustody): void {
    const held = restartQueues.get(custody);
    if (!held || held.source !== this || held.target || held.exitConfirmed || !this.recoveryFreeze || this.ended || !this.session) throw new Error('The held queue cannot return to this live runtime.');
    for (const item of held.items) { if (held.markedForRestart?.has(item)) delete item.restartQueue; item.releaseChecks = true; }
    this.queued.unshift(...held.items);
    this.restartCustody = undefined;
    restartQueues.delete(custody);
  }

  getRestartNoticeSnapshot(): { turnLive: boolean; lastRealProgressAt: number | null; toolOrHelperRunning: boolean; personVisibleRequestWaiting: boolean; messagesWaiting: number } {
    const evidence = this.detailsRecorder?.read(this.now());
    const waiting = new Set(this.restartHeldItems().map(item => item.messageId));
    for (const id of this.restartCustody?.restoredMessageIds ?? []) waiting.add(id);
    const session = this.session;
    if (session) {
      for (const attempt of this.directDispatches.values()) if (attempt.session === session) waiting.add(attempt.messageId);
      for (const preparation of this.directPreparations.values()) if (preparation.session === session) waiting.add(preparation.messageId);
      if (this.dispatchInFlight?.session === session) waiting.add(this.dispatchInFlight.item.messageId);
      for (const [id, input] of this.acceptedInputs.get(session)?.inputs ?? []) if (!input.waitTurnId) waiting.add(id);
      for (const [token, inputs] of this.reservedInputs) if (this.pendingTurns.has(token)) for (const input of inputs) waiting.add(input.messageId);
    }
    return {
      turnLive: this.turnId !== undefined,
      lastRealProgressAt: this.lastRealProgressAt,
      toolOrHelperRunning: this.inFlightTools.size > 0 || !!evidence?.values.subagents?.some(agent => agent.status === 'running') || (evidence?.omitted.subagents ?? 0) > 0,
      personVisibleRequestWaiting: this.hasUnroutedQuestions() || this.ordinaryPermissions() && [...this.permissions.values()].some(permission => !permission.settled && this.permissionOrigins.get(permission)?.kind === 'ordinary'),
      messagesWaiting: waiting.size,
    };
  }

  private recordRestartExit(): void {
    this.restartExitConfirmed = true;
    const held = this.restartCustody && restartQueues.get(this.restartCustody);
    if (held) held.exitConfirmed = true;
  }

  getRestartSourceFacts(): { exitProven: boolean; stopHandleAvailable: boolean; noHandleLeft: boolean } {
    if (this.restartStopSession?.hasExited?.() === true) this.recordRestartExit();
    return {
      exitProven: this.restartExitConfirmed,
      stopHandleAvailable: !!this.restartStopSession,
      noHandleLeft: !this.restartStopSession && !this.restartPendingOpen,
    };
  }

  authorizeRestartQueueWithoutExit(custody: ChatRestartCustody, assertAuthorized: () => void): void {
    const held = restartQueues.get(custody);
    if (!held || held.source !== this || held.parts || held.target || held.restoreAuthorized || this.restartStopAttempted || !this.getRestartSourceFacts().noHandleLeft) throw new Error('This queue needs confirmation that its original process exited.');
    assertAuthorized();
    // This is permission to transfer this queue, never evidence of process exit.
    held.restoreAuthorized = true;
    for (const attempt of this.directDispatches.values()) if (custody.unknownMessageIds.includes(attempt.messageId)) attempt.restartUnknown();
  }

  combineRestartQueues(custodies: readonly ChatRestartCustody[]): ChatRestartCustody {
    if (!custodies.length || new Set(custodies).size !== custodies.length) throw new Error('Choose distinct held restart queues.');
    const parts = custodies.map(custody => {
      const held = restartQueues.get(custody);
      if (!held || held.agentId !== this.agentId || held.target || held.combined || held.ended) throw new Error('The restart queue is not available to combine.');
      return held;
    });
    const items = parts.flatMap(part => part.items);
    if (new Set(items.map(item => item.messageId)).size !== items.length) throw new Error('The restart queues contain the same message.');
    let custody: ChatRestartCustody;
    let entry: RestartQueueEntry;
    const currentItems = () => restartQueues.get(custody)?.target?.restartHeldItems() ?? items;
    custody = Object.freeze({
      get hadOriginInput() { return restartHadOriginInput(entry); },
      get restoredMessageIds() { return Object.freeze(currentItems().map(item => item.messageId)); },
      get restoredTaskIds() { return Object.freeze([...new Set(currentItems().flatMap(item => item.taskIds ?? []))]); },
      unknownMessageIds: Object.freeze([...new Set(custodies.flatMap(part => [...part.unknownMessageIds]))]),
      unknownTaskIds: Object.freeze([...new Set(custodies.flatMap(part => [...part.unknownTaskIds]))]),
      provenUnsentMessageIds: Object.freeze([...new Set(custodies.flatMap(part => [...(part.provenUnsentMessageIds ?? [])]))]),
      provenUnsentTaskIds: Object.freeze([...new Set(custodies.flatMap(part => [...(part.provenUnsentTaskIds ?? [])]))]),
      get withdrawnApprovalCount() { return restartWithdrawalCount(entry); },
    });
    entry = { agentId: this.agentId, source: this, items, exitConfirmed: false, withdrawnApprovalCount: 0, parts };
    restartQueues.set(custody, entry);
    for (const part of parts) part.combined = true;
    return custody;
  }

  /** Restart waits until the old process has exited. No ordinary stop behavior changes. */
  async stopForRestart(): Promise<{ exitConfirmed: boolean }> {
    this.setRecoveryHold(true);
    if (this.getRestartSourceFacts().exitProven) {
      noteDispatcherProcessStopped(this.agentId);
      if (!this.ended) this.recordRestartWithdrawals(this.pendingRestartWithdrawals());
      const session = this.session;
      this.session = undefined;
      if (session) this.restartStoppedSessions.add(session);
      this.retireSession(session, 'session_close', 'stopped');
      this.stopRequested = true;
      this.releaseDirectRestartWaiters(this.restartStopSession);
      await this.end('stopped', 0, undefined, true);
      return { exitConfirmed: true };
    }
    this.restartStopAttempted = true;
    this.cancelOpening();
    if (this.restartPendingOpen) {
      await settleWithin(this.restartPendingOpen, RESTART_OPEN_EXIT_WAIT_MS);
    }
    const session = this.session ?? this.restartStopSession;
    if (!session?.stopForRestart || this.stopping || this.swapping || this.restartPendingOpen) return { exitConfirmed: false };
    const wasCurrent = this.session === session && !this.ended;
    const withdrawals = this.pendingRestartWithdrawals();
    this.stopping = true;
    this.session = undefined;
    this.restartStoppedSessions.add(session);
    this.retireSession(session, 'session_close', 'stopped');
    try {
      const result = await session.stopForRestart();
      if (!result.exitConfirmed) {
        if (wasCurrent) {
          this.session = session;
          this.reviveSession(session);
          if (!this.pumping.has(session)) this.unobservedSessions.add(session);
        }
        return { exitConfirmed: false };
      }
      this.recordRestartExit();
      noteDispatcherProcessStopped(this.agentId);
      this.recordRestartWithdrawals(withdrawals);
      this.releaseDirectRestartWaiters(session);
      this.stopRequested = true;
      this.turnPublication?.release();
      await this.end('stopped', 0, undefined, true);
      return { exitConfirmed: true };
    } catch (error) {
      if (wasCurrent) {
        this.session = session;
        this.reviveSession(session);
        if (!this.pumping.has(session)) this.unobservedSessions.add(session);
      }
      throw error;
    } finally { this.stopping = false; }
  }

  private pendingRestartWithdrawals(): number {
    return [...this.permissions.values()].filter(permission => !permission.settled).length + this.questions.size;
  }

  private releaseDirectRestartWaiters(session: ChatDriverSession | undefined): void {
    if (session) for (const attempt of this.directDispatches.values()) if (attempt.session === session) attempt.restartUnknown();
  }

  private recordRestartWithdrawals(count: number): void {
    if (this.restartWithdrawalsRecorded) return;
    this.restartWithdrawalsRecorded = true;
    const custody = this.restartCustody ?? this.restoredRestartCustody;
    const held = custody && restartQueues.get(custody);
    if (held) held.withdrawnApprovalCount += count;
  }

  /** Starts a new conversation: new Clubhouse session id, fresh native session. */
  async clearContext(assertAuthorized?: () => void): Promise<void> {
    if (!assertAuthorized) return runAgentWork(this.agentId, () => this.replaceContext());
    const session = this.session, sessionId = this.sessionId;
    return runAgentWork(this.agentId, () => {
      assertAuthorized();
      if (this.ended || this.swapping || this.session !== session || this.sessionId !== sessionId) throw new Error('The original chat session changed.');
      return this.replaceContext(assertAuthorized);
    });
  }

  private async replaceContext(assertAuthorized?: () => void): Promise<void> {
    if (this.recoveryFreeze || this.restartCustody || this.restoredRestartCustody) throw new Error('Finish Restart before starting a new chat.');
    if (this.failing) throw new Error('The chat session is ending after a failure.');
    let expectedId = this.sessionId;
    let replacement = this.contextReplacement;
    const check = assertAuthorized && (() => {
      assertAuthorized();
      if (this.ended || this.sessionId !== expectedId || this.contextReplacement !== replacement) throw new Error('The original chat session changed.');
    });
    check?.();
    if (this.swapping || this.stopping || this.ended) throw new Error('The original chat session changed.');
    this.contextReplacement = replacement = Symbol();
    const old = this.session;
    this.session = undefined;
    // Before the close: a send the close makes fail is not a definite failure (#5187). The old
    // boundary's publication hold stays until the close commits: if the close is refused the old
    // session returns, and its half-observed boundary must still hold back provider handoff until
    // afterEvent settles it.
    this.retireSession(old, 'clearContext');
    // Between closing the old session and opening the new one, isRunning() is
    // false; isSwappingSession() keeps the agent counted as a chat agent, so a
    // view asking "which runtime?" mid-clear doesn't get "terminal" (#2218).
    this.swapping = true;
    let oldClosed = false;
    try {
      if (old) {
        // Keep the reader and turn state intact until the close commits.
        let release!: () => void;
        this.closingForClear = new Promise<void>((resolve) => { release = resolve; });
        try { await old.close(); }
        catch (err) {
          if (!this.ended) {
            this.session = old;
            // Taken back, as after a failed stop: its uncertain sends stay settled, and it is held if nothing reads it.
            this.reviveSession(old);
            if (!this.pumping.has(old)) this.unobservedSessions.add(old);
          }
          appLog('core:chat', 'warn', 'Driver close failed during clear', {
            meta: { driver: this.opts.driverId, result: 'close_failed' },
          });
          throw err;
        } finally {
          this.closingForClear = undefined;
          release();
        }
      }
      oldClosed = true;
      // The old session is gone for good: waiters on its boundary now fail as a changed session.
      this.turnPublication?.release();
      this.settleAllPermissions();
      this.answeredHere.clear();
      this.closedInFlight.clear();
      this.discardQueue('clearContext');
      // A new conversation starts without the old call's talk, including any a dropped queued message gave back.
      this.voiceTranscript.clear();
      this.pendingTrace = undefined;
      this.pendingTraceAssigned = false;
      this.pendingTraceOwner = undefined;
      this.submissionOwner = Symbol();
      this.pendingTurns.clear();
      this.receiptlessStarts.clear();
      this.receiptlessQueuedStarts.clear();
      this.receiptlessSubmissions.clear();
      this.receiptlessOwnershipUnknown = false;
      this.unknownInputTurns.clear();
      this.reservedInputs.clear();
      this.turnInputs.clear();
      this.turnTrace = undefined;
      this.turnId = undefined;
      this.turnStartedAt = null;
      this.inFlightTools.clear();
      this.toolCallTurns.clear();
      check?.();
      if (assertAuthorized && this.session !== undefined) throw new Error('The original chat session changed.');
      // Finish queued writes, and uncertain settlements, under the old id before starting its replacement.
      await this.uncertainSettled();
      await this.emitChain;
      check?.();
      if (this.ended || this.stopping) throw new ChatStartCancelledError();
      if (assertAuthorized && this.session !== undefined) throw new Error('The original chat session changed.');
      // What is read from here on belongs to the new conversation (the Dispatcher inspector's session start).
      agentRegistry.markConversationStart(this.agentId);
      this.sessionId = this.newId();
      expectedId = this.sessionId;
      this.seq = 0;
      resetAnnexChatTail(this, this.sessionId);
      this.publishedQueueState = { queuedMessageIds: [], queueStateSeq: 0 };
      this.systemPromptApplied = false;
      this.nativeSessionId = undefined;
      await this.emit({ type: 'notice', data: { level: 'info', code: 'context_cleared', message: 'Starting a new session.' } });
      check?.();
      if (assertAuthorized && this.session !== undefined) throw new Error('The original chat session changed.');
      await this.openSession(undefined, check);
    } catch (err) {
      // The old session is closed and the clear failed: end, so the agent sleeps with a reason (#4414).
      // A stop in flight ends the runtime itself, and a later clear owns its own replacement.
      if (oldClosed && !this.ended && !this.stopping && this.contextReplacement === replacement) {
        const unread = this.session; // opened, but failed before the runtime read it
        this.session = undefined;
        this.retireSession(unread, 'session_close', 'error');
        await unread?.close().catch((): void => undefined);
        appLog('core:chat', 'warn', 'Chat clear failed after closing the previous session', {
          meta: { result: 'clear_failed' },
        });
        if (!this.nativeSessionId) {
          await this.addNotice({ level: 'warn', code: 'context_clear_failed', message: 'Could not start a new session. Waking this agent may resume the previous conversation.' });
        }
        await this.end('error', 1, this.opts.installationOwnsOutput ? undefined : err instanceof Error ? err.message : String(err));
      }
      throw err;
    } finally {
      this.swapping = false;
      if (!oldClosed && this.isEligibleForIdleTimer()) this.armIdleTimer();
    }
  }

  async compact(assertAuthorized?: () => void): Promise<void> {
    if (!assertAuthorized) return runAgentWork(this.agentId, () => this.requireSession().compact());
    const session = this.requireSession();
    return runAgentWork(this.agentId, () => {
      assertAuthorized?.();
      if (assertAuthorized && this.session !== session) throw new Error('The original chat session changed.');
      return session.compact();
    });
  }

  private readonly permissionOrigins = new WeakMap<PendingPermission, permissionQueue.ChatPermissionOrigin>();
  private readonly seenInstallationRequests = new Set<string>();

  private ordinaryRefused = false;

  /** Both the launch tag and current host admission must name an ordinary runtime. */
  private ordinaryPermissions(): boolean {
    const launch = this.opts.permissionLaunch;
    if (this.ordinaryRefused) return false;
    if (!this.opts.installationOwnsOutput && launch?.kind === 'ordinary' && launch.agentId === this.agentId) {
      try { installationDelivery.require(this.agentId); return true; }
      catch { /* telemetry-exempt: admission unavailable for this runtime. */ }
    }
    this.ordinaryRefused = true;
    return false;
  }

  private capturePermission(pending: PendingPermission): permissionQueue.ChatPermissionOrigin | undefined {
    const agentId = this.agentId;
    if (this.ordinaryPermissions()) {
      const admitted = permissionQueue.capturePermission({ kind: 'ordinary', agentId });
      if (!admitted) this.ordinaryRefused = true;
      return admitted;
    }
    const launch = this.opts.permissionLaunch, owns = this.opts.installationOwnsOutput;
    const registration = agentRegistry.get(agentId), session = this.session;
    if (!owns || launch?.kind !== 'installation' || launch.agentId !== agentId || !session
      || !registration?.nonce || registration.runtime !== 'chat') return;
    const installation = launch.installation;
    const { nonce, projectPath } = registration;
    const { generation, sessionId, nativeSessionId, displayRunId } = this;
    const id = pending.chatRequestId;
    try {
      installationDelivery.require(agentId, installation);
      if (!installation || installation.agentId !== agentId || installation.ownsOutput !== owns) return;
      const receipt = installation.receipt;
      const [entry] = receipt.plan.entries;
      if (receipt.plan.entries.length !== 1 || !receipt.launch || !receipt.session || !entry.agentIncarnation || !entry.installationId
        || !Number.isSafeInteger(entry.generation) || entry.generation < 1 || !entry.enabled) return;
      const { agentIncarnation, installationId, generation: installationGeneration } = entry;
      const { launch: launchId, session: receiptSession } = receipt;
      const current = () => {
        try {
          return this.opts.permissionLaunch === launch && launch.installation === installation && installation.receipt === receipt
            && receipt.launch === launchId && receipt.session === receiptSession
            && receipt.plan.entries.length === 1 && receipt.plan.entries[0] === entry
            && entry.generation === installationGeneration && entry.installationId === installationId
            && entry.agentIncarnation === agentIncarnation && entry.enabled === true
            && this.opts.installationOwnsOutput === owns && owns() === true
            && this.isSameLiveSession(session) && this.generation === generation && this.sessionId === sessionId
            && this.nativeSessionId === nativeSessionId && this.displayRunId === displayRunId
            && agentRegistry.get(agentId) === registration && registration.runtime === 'chat'
            && registration.nonce === nonce && registration.projectPath === projectPath
            && this.permissions.get(id) === pending && !pending.settled;
        } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ return false; } // telemetry-exempt: unavailable prompt authority.
      };
      return permissionQueue.capturePermission(Object.freeze({
        kind: 'installation', agentId, sessionId, generation, current, requestGeneration: Symbol(),
        agentIncarnation, installationId, installationGeneration, launch: launchId, isRuntime: (candidate: unknown) => candidate === this,
      }));
    } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ return undefined; } // telemetry-exempt: unavailable launch.
  }

  /** Copies of live pending cards only, bound to the live runtime session. */
  getPendingAsks(): ChatPendingAsksSnapshot | undefined {
    if (this.ended || !this.session) return undefined;
    return structuredClone({
      runId: this.requestRunId,
      sessionId: this.sessionId,
      permissions: [...this.permissionRequests.values()].filter((p) => {
        const live = this.permissions.get(p.requestId);
        return live && this.permissionOrigins.get(live)?.kind === 'ordinary';
      }).map((p) => ({ requestId: p.requestId, title: p.title, description: p.description, content: p.content, contentUnavailable: p.contentUnavailable, toolKind: p.toolKind, toolCallReported: p.toolCallReported, locations: p.locations, toolName: p.toolName, rawInput: p.rawInput, options: [...p.options], reason: p.reason, toolCallId: p.toolCallId, subagentId: p.subagentId, ts: p.createdAt, turnId: this.permissions.get(p.requestId)?.turnId })),
      questions: [...this.questionRequests.values()].filter((q) => !this.routedQuestions.has(q.requestId)),
    });
  }

  /** Unsettled permission requests, oldest first, as the CLI asked them. Read-only copies. */
  listPendingPermissions(): PendingPermissionRequest[] {
    // Only a request with a live, unsettled permission entry is pending.
    return [...this.permissionRequests.values()]
      .filter((r) => {
        const live = this.permissions.get(r.requestId);
        return !!live && !live.settled && this.permissionOrigins.get(live)?.kind === 'ordinary';
      })
      .map((r) => ({ ...r, options: r.options.map((o) => ({ ...o })) }));
  }

  private recordPermissionRequest(data: ChatEventDataMap['permission_request'], turnId?: string): void {
    // IDs and option kinds survive projection, so native settlement is unchanged.
    const display = this.telemetryExportDisplay.project({ type: 'permission_request', data });
    if (display.type === 'permission_request') data = display.data;
    if (!this.ordinaryPermissions()) {
      const previous = this.permissions.get(data.requestId);
      if (previous) this.settlePermission(data.requestId, 'ask');
      if (!data.requestId || this.seenInstallationRequests.has(data.requestId)) return;
      this.seenInstallationRequests.add(data.requestId);
      try {
        data = structuredClone(data);
        JSON.stringify(data);
        if (typeof data.title !== 'string' || (data.toolName !== undefined && typeof data.toolName !== 'string')
          || (data.rawInput != null && typeof data.rawInput !== 'object')
          || !Array.isArray(data.options) || !data.options.length
          || data.options.some(option => !option.optionId)
          || new Set(data.options.map(option => option.optionId)).size !== data.options.length) return;
      } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ return; } // telemetry-exempt: no serializable prompt.
    }
    if (!this.permissions.has(data.requestId)) {
      this.permissions.set(data.requestId, {
        chatRequestId: data.requestId,
        ...(turnId !== undefined && { turnId }),
        options: data.options,
        settled: false,
      });
    }
    const pending = this.permissions.get(data.requestId)!;
    const origin = this.capturePermission(pending);
    if (origin) this.permissionOrigins.set(pending, origin);
    this.permissionRequests.set(data.requestId, {
      provider: this.opts.provider,
      cwd: this.opts.cwd,
      requestId: data.requestId,
      title: data.title,
      ...(data.description !== undefined && { description: data.description }),
      ...(data.content !== undefined && { content: data.content }),
      ...(data.contentUnavailable !== undefined && { contentUnavailable: data.contentUnavailable }),
      ...(data.toolKind !== undefined && { toolKind: data.toolKind }),
      ...(data.toolCallReported !== undefined && { toolCallReported: data.toolCallReported }),
      ...(data.locations !== undefined && { locations: data.locations }),
      ...(data.toolName !== undefined && { toolName: data.toolName }),
      ...(data.rawInput !== undefined && { rawInput: data.rawInput }),
      options: data.options.map((o) => ({ ...o })),
      ...(data.subagentId !== undefined && { subagentId: data.subagentId }),
      ...(data.reason !== undefined && { reason: data.reason }),
      ...(data.toolCallId !== undefined && { toolCallId: data.toolCallId }),
      createdAt: this.now(),
    });
  }

  getPendingPermissionOptions(requestId: string): readonly PermissionOption[] | undefined {
    const pending = this.permissions.get(requestId);
    return pending && !pending.settled && this.permissionOrigins.get(pending)?.kind === 'ordinary' ? pending.options : undefined;
  }

  /**
   * Answer a pending permission. Answer once: a second answer (a tap after a
   * voice approval, or the reverse) is refused with PendingChatRequestError.
   * `answeredBy` is 'voice' only from voice-approval-gate.ts, and 'mode' only from denyUnattended.
   */
  async respondPermission(requestId: string, optionId: string, extras?: PermissionResponseExtras, answeredBy: 'user' | 'voice' | 'mode' = 'user'): Promise<void> {
    assertAgentWorkOpen();
    const session = this.requireSession();
    const pending = this.permissions.get(requestId);
    // A competing answer must be reported as refused, never as a successful response.
    if (!pending || pending.settled) throw new PendingChatRequestError();
    const origin = this.permissionOrigins.get(pending);
    // A native id alone carries no launch or queue generation.
    if (origin?.kind !== 'ordinary' || !this.ordinaryPermissions()) throw new PendingChatRequestError();
    const claim = pending.queueRequestId ? permissionQueue.claimPermission(pending.queueRequestId, this.agentId) : undefined;
    if (claim === 'busy') throw new PendingChatRequestError();
    // The queue dropped it (cleared or expired) while the provider still waits: answer from chat.
    if (claim === 'gone') this.detachMirror(pending, 'queue entry gone');
    const release = typeof claim === 'object' ? claim.release : undefined;
    pending.settled = true;
    const undo = this.answerHere('p', requestId, session);
    try {
      await session.respondPermission(requestId, optionId, extras);
    } catch (err) {
      const failure = this.telemetryExportDisplay.permissionError(requestId, err);
      if (!this.isSameLiveSession(session)) {
        if (this.permissions.get(requestId) === pending) this.settlePermission(requestId, 'ask', 'session changed');
        throw failure;
      }
      undo();
      release?.();
      // Reopen for another answer, unless the provider closed it meanwhile or the session was retired/replaced.
      if (!(await this.settleClosedInFlight(requestId, session)) && this.isSameLiveSession(session)) pending.settled = false;
      throw failure;
    }
    if (!this.isSameLiveSession(session)) {
      if (this.permissions.get(requestId) === pending) this.settlePermission(requestId, 'ask', 'session changed');
      return;
    }
    this.closedInFlight.delete(requestId);
    const ownerTurn = pending?.turnId;
    const option = pending?.options.find((o) => o.optionId === optionId);
    const decision = decisionFor(option);
    this.settlePermission(requestId, decision === 'allow' ? 'allow' : 'deny');
    await this.emitAnswer({
      type: 'permission_resolved',
      ...(ownerTurn && { turnId: ownerTurn }),
      data: { requestId, optionId, decision, by: answeredBy, ...(answeredBy === 'mode' && { unattendedAutoDeny: true as const }) },
    });
    await this.resumeAfterPermissionCleared(session);
  }

  /** Why the CLI asked, uncut, while the request is open. For the answer to the CLI only: never published or logged. */
  getPermissionReasonText(requestId: string): string | undefined {
    return this.session?.permissionReasonText?.(requestId);
  }

  /**
   * Deny an ask nobody is there to answer (see `unattended`), so the agent
   * reads why and goes on. Even at Full access the CLI keeps some checks
   * (#4791), and a helper would wait on one for good. False: ask as usual.
   * Decides from the `native` request; `shown` is the copy fit to publish,
   * which can lack the reason (telemetry-export-tool-display.ts).
   */
  private async denyUnattended(native: PermissionAsk, shown: PermissionAsk): Promise<boolean> {
    const { requestId, toolName, rawInput, reason, options } = native.data;
    if (!providerDescriptor(this.opts.provider)?.asksAtFullAccess || this.liveLevel !== 'full_access' || !this.opts.unattended?.()) return false;
    if (!this.ordinaryPermissions() || !isCliOwnCheck(reason) || (toolName && PERSON_TOOLS.has(toolName))) return false;
    // Only a plain refusal: "always" would save a rule, and stopping the turn would stop the work.
    const option = options.find((o) => o.kind === 'reject_once');
    if (!option) return false;
    const session = this.session;
    // Hashed: the input can hold secrets, and only sameness matters.
    const call = createHash('sha256').update(canonical([toolName ?? null, rawInput ?? null])).digest('hex');
    const count = this.lastDenied?.call === call ? this.lastDenied.count + 1 : 1;
    if (count > MAX_REPEATED_DENIALS) return false;
    const why = this.getPermissionReasonText(requestId) ?? permissionDenialReason(native.data);
    try {
      await this.respondPermission(requestId, option.optionId, {
        message: `Denied automatically (unattended): ${why}\nRewrite the command safely and retry.`,
      }, 'mode');
    } catch (err) {
      // telemetry-exempt: logged; a request still open is asked as usual, a closed one needs no answer
      const failure = this.telemetryExportDisplay.permissionError(requestId, err);
      appLog('core:chat', 'warn', 'Could not deny an unattended permission request', {
        meta: { agentId: this.agentId, requestId, error: failure instanceof Error ? failure.message : String(failure) },
      });
      return !this.permissionRequests.has(requestId);
    }
    // The session ended or was replaced meanwhile: nothing more to say in it.
    if (!this.isSameLiveSession(session)) return true;
    this.lastDenied = { call, count };
    appLog('core:chat', 'info', 'Denied a permission request: nobody is attending this agent', {
      meta: { agentId: this.agentId, requestId, toolName, reasonType: shown.data.reason?.type, count },
    });
    const shownWhy = shown.data.reason ? permissionDenialReason(shown.data) : 'the CLI asks for approval';
    await this.emit({
      type: 'notice', ...(shown.turnId && { turnId: shown.turnId }),
      data: { level: 'info', code: 'permission_denied', message: `Denied automatically (unattended): ${shownWhy}` },
    });
    return true;
  }

  async answerQuestion(requestId: string, answers: ChatQuestionAnswers): Promise<void> {
    assertAgentWorkOpen();
    const session = this.requireSession();
    await this.closeQuestion(session, { requestId, answers }, () => session.answerQuestion(requestId, answers));
  }

  async declineQuestion(requestId: string, reason?: string): Promise<void> {
    assertAgentWorkOpen();
    const session = this.requireSession();
    const decline = session.declineQuestion?.bind(session);
    // A driver that can't decline is told there are no answers.
    if (!decline) return this.answerQuestion(requestId, {});
    await this.closeQuestion(session, { requestId, answers: {}, cancelled: true }, () => decline(requestId, reason));
  }

  /** Close a pending question: `send` tells the driver, `resolution` is what the transcript records. */
  private async closeQuestion(
    session: ChatDriverSession, resolution: ChatEventDataMap['question_resolved'], send: () => Promise<void>,
  ): Promise<void> {
    const { requestId } = resolution;
    // A competing answer must be reported as refused.
    if (!this.questions.delete(requestId)) throw new PendingChatRequestError();
    const request = this.questionRequests.get(requestId);
    const undo = this.answerHere('q', requestId, session);
    try {
      await send();
    } catch (err) {
      if (this.isSameLiveSession(session) && (request ? this.questionRequests.get(requestId) === request : this.questionTurns.has(requestId))) {
        this.questions.add(requestId);
        undo();
      }
      throw err;
    }
    if (!this.isSameLiveSession(session)) return;
    this.questionRequests.delete(requestId);
    const ownerTurn = this.questionTurns.get(requestId);
    this.routedQuestions.delete(requestId);
    this.questionTurns.delete(requestId);
    await this.emitAnswer({
      type: 'question_resolved',
      ...(ownerTurn && { turnId: ownerTurn }),
      data: resolution,
    });
    if (!this.isSameLiveSession(session)) return;
    if (this.state === 'waiting_input' && !this.hasUnroutedQuestions()) {
      if (this.hasUnsettledPermissions()) {
        await this.setState('waiting_permission');
      } else if (this.turnId !== undefined) {
        await this.setState('running');
      } else {
        await this.setState('idle');
        await this.resumeIdleQueueOnce(session);
      }
    }
  }

  hasPendingQuestion(requestId: string): boolean {
    return this.questions.has(requestId);
  }

  async escalateQuestion(requestId: string, notice: string): Promise<boolean> {
    const question = this.routedQuestions.get(requestId);
    if (!question || !this.questions.has(requestId)) return false;
    this.routedQuestions.delete(requestId);
    await this.emit({ type: 'notice', data: { level: 'info', code: 'question_escalated', message: notice } });
    // The user may have answered it in the helper's chat meanwhile.
    if (!this.questions.has(requestId)) return true;
    // Again without routedTo, preserving original explicit turn ownership so runtime and UI agree (#5261).
    const ownerTurn = this.questionTurns.get(requestId);
    this.lastDenied = undefined;
    await this.emit({ type: 'question', ...(ownerTurn && { turnId: ownerTurn }), data: question });
    await this.setState('waiting_input');
    return true;
  }

  async setLevel(level: PermissionLevel): Promise<void> {
    const session = this.requireSession();
    // Helpers' ceiling (#2228): take a lowering at once, a raise only once
    // the driver accepted it, so the record never runs above the agent.
    // setLevel is the user's choice (chat level menu, Annex), the only thing
    // allowed to lift the record above the spawn cap.
    this.recordLevel(level, 'lower');
    const inEffect = (await session.setLevel(level)) || level;
    // It was the old session's level: a new one runs at its own (/clear).
    if (this.session !== session) return;
    this.levelSetOn = session;
    // A level the provider didn't apply isn't remembered as the user's ceiling (#3885).
    const rank = (l: PermissionLevel) => FIVE_LEVELS.indexOf(fiveLevelOf(launchAccessForChatLevel(l)));
    this.recordLevel(rank(inEffect) < rank(level) ? inEffect : level, 'user');
    if (inEffect !== level) this.recordLevel(inEffect, 'report');
  }

  /**
   * Record the agent's live level on its registry entry, the ceiling for its
   * helpers (#2228):
   * - `lower`: only if it lowers the record (before a change takes effect, or
   *   a level the CLI reports at its handshake);
   * - `user`: a level the user chose, recorded as is;
   * - `report`: a level the driver reports (mode_changed, a session
   *   opening), clamped to max(spawn cap, the user's last level). So a
   *   change the agent makes itself (ExitPlanMode, a native mode switch)
   *   never lifts it above what the user allowed.
   */
  private recordLevel(level: PermissionLevel, how: 'lower' | 'user' | 'report'): void {
    // 'lower' comes before the driver accepted the change.
    if (how !== 'lower' || level !== 'full_access') this.liveLevel = level;
    const next = launchAccessForChatLevel(level);
    if (how === 'user') {
      agentRegistry.setUserLaunchAccess(this.agentId, next);
      return;
    }
    if (how === 'lower') {
      const before = agentRegistry.get(this.agentId)?.launchAccess;
      // On the five-level ladder (#3000): Auto-accept edits to Plan is a lowering too.
      if (FIVE_LEVELS.indexOf(fiveLevelOf(next)) >= FIVE_LEVELS.indexOf(fiveLevelOf(before))) return;
    }
    agentRegistry.reportLaunchAccess(this.agentId, next);
  }

  async setModel(modelId: string, effort?: string | null): Promise<void> {
    await this.requireSession().setModel(modelId, effort);
  }

  /** Effort alone, for a session with no model choice; refused by drivers that change effort only with a model. */
  async setEffort(effort: string | null): Promise<void> {
    const session = this.requireSession();
    if (!session.setEffort) throw new Error('This agent changes effort only together with its model');
    await session.setEffort(effort);
  }

  async readTranscript(opts?: { tail?: number; afterSeq?: number; passive?: boolean }): Promise<RuntimeTranscriptSlice> {
    await this.emitChain;
    const events = opts?.passive ? await readPassiveChatTranscript(this.agentId, this.sessionId, opts.tail ?? 2001) : await readChatTranscript(this.agentId, {
      sessionId: this.sessionId,
      afterSeq: opts?.afterSeq,
      tail: opts?.tail,
    });
    return { kind: 'chat', events, lastSeq: events.length ? events[events.length - 1].seq : undefined };
  }

  /** `readTranscript()` cut to a chat page (#4449): the same session, after the same pending writes. */
  async readTranscriptPage(opts: Omit<RuntimeTranscriptPageOptions, 'sessionId'>): Promise<RuntimeTranscriptPage> {
    await this.emitChain;
    return readChatTranscriptPage(this.agentId, { ...opts, sessionId: this.sessionId });
  }

  async readSessionFold(): Promise<ChatSessionFold> {
    await this.emitChain;
    return readChatSessionFold(this.agentId, this.sessionId);
  }

  /** What `findFullEvent(readTranscript().events, sessionId, seq)` finds, from only the blocks that can hold it (#4449). */
  async readTranscriptEvent(sessionId: string, seq: number): Promise<ChatEvent | undefined> {
    await this.emitChain;
    return readChatTranscriptEvent(this.agentId, { sessionId: this.sessionId, eventSessionId: sessionId, seq });
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private requireSession(): ChatDriverSession {
    if (!this.session || this.ended) throw new Error(`Chat session for ${this.agentId} is not running`);
    return this.session;
  }

  private noteNativeSessionId(id: string | undefined): void {
    if (!id || id === this.nativeSessionId) return;
    this.displayRunId = randomUUID();
    this.detailsRecorder?.replaceNativeSession(id, this.displayRunId);
    this.nativeSessionId = id;
    this.opts.onNativeSessionId?.(id);
  }

  /**
   * A driver's own report of the session state (Codex thread status). It goes
   * through setState, so listeners hear it and the runtime writes the one
   * session_state (#4357). An 'idle' while a turn is open is early: Codex
   * reports the thread idle before turn/completed, and the turn's end is what
   * sets idle, drains the queue and arms the idle timer. Until then the state
   * stays as it is, so input still queues behind the turn.
   */
  private async applyDriverState(state: ChatSessionState): Promise<void> {
    const session = this.session;
    if (state === 'idle' && (this.turnId !== undefined || this.hasUnsettledPermissions() || this.hasUnroutedQuestions())) return;
    const changed = this.state !== state;
    await this.setState(state);
    // Idle outside a turn (recovered from an error, say): count from now.
    if (changed && this.isEligibleForIdleTimer(session)) this.armIdleTimer();
  }

  private async setState(state: ChatSessionState): Promise<void> {
    if (this.state === state) return;
    this.state = state;
    for (const listener of this.stateListeners) listener(state);
    await this.emit({ type: 'session_state', data: { state } });
  }

  private noteActivity(at: number): void {
    if (Number.isFinite(at) && (this.lastActivityAt === null || at > this.lastActivityAt)) {
      this.lastActivityAt = at;
    }
  }

  private emit(draft: ChatEventDraft, origin?: ChatDriverSession): Promise<void> {
    // Runtime echoes, diagnostics and transitions can carry driver content too.
    // Bind every installation publication before queueing, even without a driver origin.
    const owns = this.opts.installationOwnsOutput;
    const session = origin ?? this.session;
    const generation = this.generation;
    const publicationStale = owns && (() => !this.isSameLiveSession(session) || generation !== this.generation || owns() !== true);
    // Only driver output is discarded locally on retirement. The runtime must still
    // record lifecycle and queue changes (including session_ended after detachment).
    const stale = origin && publicationStale;
    draft = this.telemetryExportDisplay.project(draft);
    if (draft.type === 'user_message') {
      // Model-only transcript parts must stay out of live events, persisted
      // history and queued bubbles, even when supplied by an injection caller.
      const content = draft.data.content.filter((b) => b.type !== 'text' || !b.contextOnly);
      if (draft.data.content.length > 0 && content.length === 0) return this.emitChain;
      if (content.length !== draft.data.content.length) draft = { ...draft, data: { ...draft.data, content } };
    }
    if (!stale) this.noteActivity(this.now());
    // Plumbing between agents that share an identity (#3036): never in the transcript, a window or a phone.
    if (draft.type === 'tool_call' && isConcealedTool(this.agentId, draft.data.toolName)) {
      this.concealedToolCalls.add(draft.data.toolCallId);
      return this.emitChain;
    }
    if (draft.type === 'tool_call_update' && this.concealedToolCalls.has(draft.data.toolCallId)) return this.emitChain;
    const deliveries = publicationStale && !publicationStale() ? captureInstallationOutput(Object.freeze({
      agentId: this.agentId, sessionId: this.sessionId, generation, stale: publicationStale,
      isRuntime: (candidate: unknown) => candidate === this,
    })) : undefined;
    const displayRecorder = this.detailsRecorder, displayRunId = this.displayRunId;
    const traceContext = draft.type === 'user_message'
      ? captureChatTrace(currentRequestTraceparent()) : this.turnTrace;
    const next = this.emitChain.then(async () => {
      if (stale?.()) return;
      const sessionId = this.sessionId;
      const prepared = await this.media.apply(draft).catch((err: unknown) => {
        // Never lose the event: write it without its images instead.
        appLog('core:chat', 'warn', 'Chat media step failed', { meta: { agentId: this.agentId, error: err instanceof Error ? err.message : String(err) } });
        return this.media.withoutMedia(draft);
      });
      if (!prepared) return;
      draft = prepared.type === 'user_message' && prepared.data.content.some(block => block.type === 'file')
        ? await withSentFileAttachments(this.agentId, sessionId, prepared) : prepared;
      if (stale?.()) return;
      // A setLevel may have finished while this waited. From here to the append nothing else runs.
      const current = origin ? this.withoutStaleLevel(origin, draft) : draft;
      if (!current) return;
      draft = current;
      const event = {
        v: CHAT_CONTRACT_VERSION,
        agentId: this.agentId,
        sessionId,
        ...(draft.turnId ? { turnId: draft.turnId } : {}),
        seq: ++this.seq,
        ts: this.now(),
        type: draft.type,
        data: draft.data,
      } as ChatEvent;
      if (!stale) this.noteActivity(event.ts);
      if (event.type === 'queue_state') this.publishedQueueState = { queuedMessageIds: [...event.data.queuedMessageIds], queueStateSeq: event.seq };
      if (!stale) this.noteControlEvent(event);
      // History commits to the append at this synchronous handoff. Retirement before it drops
      // the event. Retirement later fences live publication but cannot undo a persisted append.
      if (stale?.()) return;
      try {
        await appendChatEvent(event);
      } catch (err) { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */
        appLog('core:chat', 'error', 'Transcript append failed', {
          meta: { agentId: this.agentId, error: err instanceof Error ? err.message : String(err) },
        });
      }
      if (stale?.()) return;
      if (stale) {
        this.noteActivity(this.now());
        this.noteControlEvent(event);
      }
      appendAnnexChatTail(this, event);
      stampChatTrace(event, traceContext);
      // A separate bounded allowlist observes committed normalized events; no
      // transcript load, prompts, tool arguments or provider/config probes.
      try {
        if (event.type === 'session_state' && event.data.state === 'error' || event.type === 'error' && event.data.fatal) this.detailsRecorder = undefined;
        if (this.detailsRecorder === displayRecorder && this.displayRunId === displayRunId) displayRecorder?.observe(event);
      } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ /* Passive display must never change event delivery or runtime behavior. */ this.detailsRecorder = undefined; }
      if (!publicationStale) publishChatEvent(event);
      for (const listener of this.eventListeners) {
        if (stale?.()) return;
        try { listener(event); } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ /* consumers must not break the runtime */ }
      }
      if (publicationStale && !publicationStale()) publishChatEvent(event, publicationStale, deliveries);
    });
    this.emitChain = next.catch((): void => undefined);
    return next;
  }

  private idleTimeout(): number {
    const configured = this.opts.idleTimeoutMs;
    return typeof configured === 'function' ? configured() : configured ?? DEFAULT_CHAT_IDLE_TIMEOUT_MS;
  }

  /** Arm for the configured timeout, less `idleSoFar` ms already spent idle in this period. */
  private armIdleTimer(idleSoFar = 0): void {
    this.clearIdleTimer();
    const ms = this.idleTimeout();
    if (!(ms > 0)) return;
    const wait = Math.max(0, ms - idleSoFar);
    this.idleTimer = setTimeout(() => { void this.sleepForIdle(idleSoFar + wait); }, wait);
    this.idleTimer.unref?.();
  }

  /**
   * The idle timeout changed (#2143): an idle session re-arms so the new value
   * applies now, counting from the change rather than sleeping at once.
   */
  idleTimeoutChanged(): void {
    if (!this.isEligibleForIdleTimer(this.session)) return;
    this.armIdleTimer();
  }

  /** The idle timeout the runtime slept after, once it has (for the sleep reason). */
  get idleSleptAfterMs(): number | undefined {
    return this.sleptAfterMs;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private async sleepForIdle(idleFor: number): Promise<void> {
    if (!this.isEligibleForIdleTimer(this.session)) return;
    // Read the setting again: Never, or a longer timeout, chosen since the
    // timer armed applies to this idle period too.
    const ms = this.idleTimeout();
    if (!(ms > 0)) return;
    if (idleFor < ms) {
      this.armIdleTimer(idleFor);
      return;
    }
    if (this.opts.shouldIdleSleep && !this.opts.shouldIdleSleep()) {
      appLog('core:chat', 'info', 'Idle timeout reached; staying awake', { meta: { agentId: this.agentId } });
      this.armIdleTimer();
      return;
    }
    // Take the session before anything awaits, so a prompt arriving now finds
    // the agent asleep rather than starting a turn that is then closed.
    const session = this.session;
    this.session = undefined;
    this.retireSession(session, 'session_close', 'idle_timeout');
    this.sleptAfterMs = ms;
    await this.emit({ type: 'notice', data: { level: 'info', code: 'idle_sleep', message: `Slept after ${formatIdle(ms)} idle.` } });
    if (session) await session.close().catch((): void => undefined);
    await this.end('idle_timeout', 0, undefined, session?.hasExited?.() === true);
  }

  /** Mirror into the shared queue so the desktop prompt, badges and Annex see it. */
  private mirrorPermission(
    chatRequestId: string,
    toolName: string,
    rawInput: unknown,
    title: string,
    options: PermissionOption[],
    reason?: PermissionReason,
  ): void {
    // The live entry is made as the request is recorded (before it is published); reuse it.
    const originSession = this.session;
    if (!originSession) return;
    const pending: PendingPermission = this.permissions.get(chatRequestId) ?? { chatRequestId, options, settled: false };
    if (pending.settled || !this.permissionRequests.has(chatRequestId)) return;
    this.permissions.set(chatRequestId, pending);
    const origin = this.permissionOrigins.get(pending);
    if (!origin || (origin.kind === 'ordinary' && !this.ordinaryPermissions())) return;
    const scoped = origin.kind === 'installation';
    if (scoped) {
      if (!origin.current()) return;
      const recorded = this.permissionRequests.get(chatRequestId)!;
      toolName = recorded.toolName ?? recorded.title;
      rawInput = recorded.rawInput;
      title = recorded.title;
      reason = recorded.reason;
      options = pending.options;
    }
    const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : undefined;
    const { requestId, decision, decisionCurrent } = permissionQueue.createChatPermission(
      origin, chatRequestId, toolName, input, title, CHAT_PERMISSION_QUEUE_TIMEOUT_MS, reason,
    );
    if (!requestId) return;
    pending.queueRequestId = requestId;
    // The desktop prompt is driven by these broadcasts, as for hook-driven requests.
    if (!scoped) broadcastToAllWindows(IPC.AGENT.PERMISSION_PENDING, this.agentId, {
      requestId,
      chatRequestId,
      agentId: this.agentId,
      toolName,
      toolInput: input,
      message: title,
      ...(reason && { reason }),
      createdAt: this.now(),
      timeoutMs: CHAT_PERMISSION_QUEUE_TIMEOUT_MS,
    });
    void decision.then(async (d) => {
      if (pending.settled || (scoped && (this.permissions.get(chatRequestId) !== pending || pending.queueRequestId !== requestId))) return;
      // Cleared or expired without a decision: chat can still answer it.
      if (d === 'timeout') {
        this.detachMirror(pending, 'no decision from the queue');
        return;
      }
      if (!this.isSameLiveSession(originSession)) return;
      const option = d === 'allow'
        ? options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_session')
        : options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always') ?? options.find((o) => o.kind === 'cancel_turn');
      if (!option) {
        if (!scoped) appLog('core:chat', 'warn', 'No permission option matches the queued decision', {
          meta: { agentId: this.agentId, requestId: chatRequestId, decision: d, optionKinds: options.map((o) => o.kind) },
        });
        this.detachMirror(pending, 'no option matches the decision');
        return;
      }
      if (scoped && (!decisionCurrent?.() || !origin.current())) return;
      pending.settled = true;
      if (!scoped) broadcastToAllWindows(IPC.AGENT.PERMISSION_SETTLED, this.agentId, { requestId, agentId: this.agentId, decision: d });
      const undo = this.answerHere('p', chatRequestId, originSession);
      try {
        await originSession.respondPermission(chatRequestId, option.optionId);
        if (!this.isSameLiveSession(originSession) || (scoped && this.permissions.get(chatRequestId) !== pending)) return;
        this.closedInFlight.delete(chatRequestId);
        const ownerTurn = pending.turnId;
        if (this.permissions.get(chatRequestId) === pending) {
          this.permissions.delete(chatRequestId);
          this.permissionRequests.delete(chatRequestId);
        }
        await this.emitAnswer({
          type: 'permission_resolved',
          ...(ownerTurn && { turnId: ownerTurn }),
          data: { requestId: chatRequestId, optionId: option.optionId, decision: d, by: 'annex' },
        });
        await this.resumeAfterPermissionCleared(originSession);
      } catch (err) { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */
        if (this.isSameLiveSession(originSession)) {
          undo();
          // Reopen it for chat, unless the provider closed it meanwhile. The decision used up the queue entry.
          if (!(await this.settleClosedInFlight(chatRequestId, originSession)) && this.isSameLiveSession(originSession)) {
            pending.queueRequestId = undefined;
            pending.settled = false;
          }
        }
        if (scoped) return;
        const failure = this.telemetryExportDisplay.permissionError(chatRequestId, err);
        appLog('core:chat', 'warn', 'Applying queued permission decision failed', {
          meta: { agentId: this.agentId, requestId: chatRequestId, error: failure instanceof Error ? failure.message : String(failure) },
        });
      }
    });
  }

  /**
   * The queue can no longer answer this request, though the provider still
   * waits: leave it to chat and dismiss the desktop prompt for the dead entry.
   */
  private detachMirror(pending: PendingPermission, reason: string): void {
    const { queueRequestId } = pending;
    if (!queueRequestId) return;
    pending.queueRequestId = undefined;
    permissionQueue.cancelPermission(queueRequestId, reason, this.agentId);
    if (this.permissionOrigins.get(pending)?.kind === 'ordinary') broadcastToAllWindows(IPC.AGENT.PERMISSION_SETTLED, this.agentId, {
      requestId: queueRequestId, agentId: this.agentId, decision: 'ask',
    });
  }

  /** Withdraw the mirrored queue entry after the request was answered in chat (or the session ended). */
  private settlePermission(chatRequestId: string, decision: 'allow' | 'deny' | 'ask' = 'ask', reason = 'answered in chat'): void {
    this.permissionRequests.delete(chatRequestId);
    const pending = this.permissions.get(chatRequestId);
    if (!pending) return;
    pending.settled = true;
    this.permissions.delete(chatRequestId);
    if (pending.queueRequestId) {
      permissionQueue.cancelPermission(pending.queueRequestId, reason, this.agentId);
      if (this.permissionOrigins.get(pending)?.kind === 'ordinary') broadcastToAllWindows(IPC.AGENT.PERMISSION_SETTLED, this.agentId, {
        requestId: pending.queueRequestId, agentId: this.agentId, decision,
      });
    }
  }

  private settleAllPermissions(): void {
    for (const id of [...this.permissions.keys()]) this.settlePermission(id);
    this.permissionRequests.clear();
    this.questions.clear();
    this.questionRequests.clear();
    this.questionTurns.clear();
    this.routedQuestions.clear();
  }
}

/** Events that set what the composer offers: see getSessionControlEvents. */
const CONTROL_EVENT_TYPES: ReadonlySet<ChatEvent['type']> = new Set(['session_started', 'session_info', 'mode_changed', 'model_changed', 'commands_available']);
export const MAX_CONTROL_EVENTS = 8;

/** Native turn starts remembered for receipts still out; bounded when one never settles. */
const OBSERVED_NATIVE_TURNS = 64;

type SendOutcome = { ok: true; delivery: MessageDelivery } | { ok: false; error: unknown };

/** A native turn start a session reported: its Clubhouse turn, whether the provider started it itself, and whether it ended. */
interface NativeStart { nativeId: string; turnId: string; system: boolean; ended: boolean }

/** What a send receipt named, read when it arrived: the start seen for it, if any, and whether it may have been forgotten. */
interface ReceiptStart { turn: ChatSendReceipt['nativeTurn']; start?: NativeStart; forgotten: boolean }

/** What is known of an uncertain dispatch since its session went away or its send failed (#5187). */
interface UncertainAttempt {
  state: 'outstanding' | 'unresolvable' | 'accepted' | 'started' | 'resolved';
  nativeTurnId?: string;
  turnId?: string;
}

/** `obj` without its undefined-valued keys. */
function definedFields<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * A driver's session_started, as the session_info the runtime writes for it
 * (#4357): one session_started per run, and the driver's handshake facts
 * (native id, CLI version, model, the level the CLI reports, capabilities)
 * as late facts. Nothing to say is nothing written.
 */
function startFacts(data: ChatEventDataMap['session_started']): ChatEventDraft | undefined {
  const info: ChatEventDataMap['session_info'] = {
    ...(data.nativeSessionId && { nativeSessionId: data.nativeSessionId }),
    ...(data.cliVersion && { cliVersion: data.cliVersion }),
    ...(data.model && { model: data.model }),
    ...(data.level && { level: data.level }),
    ...(data.capabilities && { capabilities: data.capabilities }),
  };
  return Object.keys(info).length ? { type: 'session_info', data: info } : undefined;
}

/** The report without its level, or undefined when it says nothing else. */
function withoutLevel(draft: Extract<ChatEventDraft, { type: 'session_info' }>): ChatEventDraft | undefined {
  if (draft.data.level === undefined) return draft;
  const { level: _stale, ...data } = draft.data;
  return Object.values(data).some((v) => v !== undefined) ? { ...draft, data } : undefined;
}

function decisionFor(option: PermissionOption | undefined): 'allow' | 'deny' | 'cancelled' {
  if (!option) return 'deny';
  if (option.kind === 'cancel_turn') return 'cancelled';
  return option.kind.startsWith('allow') ? 'allow' : 'deny';
}

/** Process-local opaque custody; no prompts or provenance are serialized for host recovery. */
interface RestartQueueEntry {
  agentId: string; source: ChatAgentRuntime; items: QueuedMessage[]; exitConfirmed: boolean; target?: ChatAgentRuntime;
  withdrawnApprovalCount: number;
  markedForRestart?: Set<QueuedMessage>;
  hadOriginInput?: boolean;
  ended?: { notSentMessageIds: readonly string[]; notSentTaskIds: readonly string[] };
  endedBy?: ChatAgentRuntime;
  restoreAuthorized?: boolean; parts?: RestartQueueEntry[]; combined?: boolean;
}
const restartQueues = new WeakMap<ChatRestartCustody, RestartQueueEntry>();
function restartQueueReady(held: RestartQueueEntry): boolean {
  return held.parts ? held.parts.every(restartQueueReady) : held.exitConfirmed || held.restoreAuthorized === true;
}
function restartWithdrawalCount(held: RestartQueueEntry | undefined): number {
  return held ? held.withdrawnApprovalCount + (held.parts?.reduce((count, part) => count + restartWithdrawalCount(part), 0) ?? 0) : 0;
}
function restartHadOriginInput(held: RestartQueueEntry): boolean {
  return held.hadOriginInput === true || held.parts?.some(restartHadOriginInput) === true;
}
