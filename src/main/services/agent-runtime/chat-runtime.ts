import { deferred, settleWithin } from '../timing';
import { isChatAgentMidTurn } from './chat-busy';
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
import {
  captureFederationInputs,
  federationTurnInputs,
  federationAncestryKnown,
  prepareFederationInput,
  prepareFederationInputs,
} from '../dispatcher-federation-context';
import { ACCESS_LEVELS as FIVE_LEVELS } from '../../../shared/agent-access';
import { randomUUID } from 'crypto';
import {
  CHAT_CONTRACT_VERSION,
  coalesceUpdateContent,
  type AgentRuntime,
  type ChatRestartCustody,
  type ChatCapabilities,
  type ChatDriverId,
  type ChatMcpServer,
  type ChatPendingWorkDiagnostic,
  type ChatProviderInventory,
  type ProviderSessionReport,
  type ChatDriverSession,
  type ChatModelSwitchResult,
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
  type MessageReceipt,
  type MessageSource,
  type PermissionLevel,
  type PermissionOption,
  type RoutedMessagePart,
  type RuntimeSendOptions,
  type RuntimeSendResult,
  type TurnInput,
  ChatNonAdmissionError,
  isChatNonAdmissionError,
  type RuntimeTranscriptSlice,
  type SessionEndReason,
} from '../../../shared/chat';
import type { RuntimeTranscriptPage, RuntimeTranscriptPageOptions } from '../../../shared/chat/runtime';
import type { ChatSessionFold } from '../../../shared/chat/session-folds';
import { appendAnnexChatTail, clearAnnexChatTail, resetAnnexChatTail } from '../annex-chat-tail';
import { appendChatEvent, readChatSessionFold, readChatTranscript, readChatTranscriptEvent, readChatTranscriptPage } from './chat-transcript';
import { noteNextStartNotice } from './stale-session';
import { noteDispatcherProcessStopped } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import { readPassiveChatTranscript } from './passive-chat-transcript';
import { ChatDetailsRecorder } from './chat-details-evidence';
import { currentRequestTraceparent } from '../../telemetry/facade';
import { captureChatTrace, stampChatTrace, type ChatTraceContext } from '../../telemetry/chat-trace-context';
import { publishChatEvent } from './chat-event-bus';
import { recordManualCompactionTrigger } from '../../telemetry/context-telemetry';
import { appLog } from '../log-service';
import { errorText } from '../../../shared/error-text';
import { definedFields } from '../../../shared/records';
import { logFailure } from '../log-failure';
import { ChatAsks, type ChatAskOptions, type PendingPermissionRequest } from './chat-asks';
import { chooseDelivery } from './chat-delivery';
import { HeldQueue } from './chat-held-queue';
import { ChatMediaPolicy } from './chat-media';
import { MessageReceipts, reportReceipt } from './chat-message-receipts';
import { withSentFileAttachments } from './chat-sent-files';
import {
  newSessionRecord,
  queuedPart,
  taskIdsOf,
  type QueueDropReason,
  type QueuedMessage,
  type QueuedPart,
  type ReceiptStart,
  type SendOutcome,
  type SessionRecord,
} from './chat-session-record';
import { assertAgentTransitionAccess } from '../agent-transition';
import type { SavedChatAttempt } from './saved-chat-admission';
import { TurnInputs } from './chat-turn-inputs';
import { UncertainDispatches } from './chat-uncertain-dispatches';
import { isConcealedTool } from './concealed-tools';
import { installTelemetryExportChatDisplay, TelemetryExportToolDisplay } from './telemetry-export-tool-display';
import { agentRegistry } from '../agent-registry';
import { fiveLevelOf, launchAccessForChatLevel } from '../../../shared/orchestration-policy';
import { agentWorkOpen, launchesOpen, runAgentWork, whenAgentWorkOpen } from '../launch-gate';
import { isSlashMessage, takesVoiceTranscript, VoiceCallContextQueue, voiceCallBlocks, type VoiceCallContext } from './voice-call-transcript';

export type { PendingPermissionRequest, QuestionRoute } from './chat-asks';

installTelemetryExportChatDisplay();

export const DEFAULT_CHAT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
/** Default window (ms) to coalesce consecutive streaming text chunks before stamping (#4451). */
export const DEFAULT_CHUNK_COALESCE_MS = 30;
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

const TURN_SCOPED: ReadonlySet<ChatEvent['type']> = new Set([
  'turn_started', 'turn_ended', 'user_message', 'agent_message_chunk', 'agent_message',
  'agent_thought_chunk', 'agent_thought', 'tool_call', 'tool_call_update',
  'plan', 'plan_document', 'subagent',
]);

export interface ChatAgentRuntimeOptions extends ChatAskOptions {
  agentId: string;
  driverId: ChatDriverId;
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
  /** Clubhouse chat session to continue (keeps the transcript's sequence going). */
  sessionId?: string;
  /** Sequence number already written for `sessionId`. */
  lastSeq?: number;
  level: PermissionLevel;
  /** Launch model requested for this chat session, before the driver reports session_info or model_changed. */
  model?: string;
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
  /** Called once when the runtime ends for good (stop, idle timeout or process exit). */
  onEnded?: (reason: SessionEndReason, exitCode: number) => void;
  /** Called when an open chat turn is cut off without finishing (sleep, quit, disposal, clearContext, or crash). */
  onTurnCutOff?: () => void;
  /** Called after clearContext() opens a fresh session with a new Clubhouse session id. */
  onContextCleared?: () => void;
  /** Called whenever the CLI reports a native session id (for resume on the next wake). */
  onNativeSessionId?: (nativeSessionId: string) => void;
  /** The CLI's output folder for a native session, by name only (#2422). */
  sessionOutputDir?: (nativeSessionId: string) => string | undefined;
  /** Notices written right after the first session_started (untested CLI version, driver fallback). */
  startNotices?: Array<ChatEventDataMap['notice']>;
  /**
   * Window in ms to coalesce consecutive streaming text chunks (`agent_message_chunk` /
   * `agent_thought_chunk`) before stamping and persisting (#4451). Set to `0` to disable delay.
   * Defaults to {@link DEFAULT_CHUNK_COALESCE_MS}.
   */
  chunkCoalesceMs?: number;
  now?: () => number;
  newId?: () => string;
}

/** A start that stop() or abandon() cancelled before its session was up. */
export class ChatStartCancelledError extends Error {
  constructor() {
    super('Chat start cancelled');
    this.name = 'ChatStartCancelledError';
  }
}

/** The session retired without a transport acceptance receipt for this attempt. */
export class ChatInputOutcomeUnknownError extends Error {
  readonly code = 'chat_input_outcome_unknown' as const;
  constructor() {
    super('Delivery unknown. The earlier message may have been accepted. Check its outcome before sending it again; it was not automatically resent.');
    this.name = 'ChatInputOutcomeUnknownError';
  }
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
  private restartExitConfirmed = false;
  private restartStopAttempted = false;
  private restartWithdrawalsRecorded = false;
  private restartStopSession: ChatDriverSession | undefined;
  private restartPendingOpen: Promise<void> | undefined;
  private restartResume: { hadOriginInput: boolean } | undefined;
  private readonly directDispatches = new Map<symbol, { session: ChatDriverSession; messageId: string; taskId?: string; saved: boolean; restartUnknown: () => void }>();
  private readonly directPreparations = new Map<symbol, { session: ChatDriverSession; messageId: string; taskId?: string }>();
  private turnId: string | undefined;
  /** When the running turn started, for status timestamps (Annex). */
  private turnStartedAt: number | null = null;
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
  /** The trace of the prompt whose turn hasn't started yet; without one when two prompts claimed it. */
  private pendingTrace?: { owner: symbol | undefined; trace: ChatTraceContext | undefined };
  private turnTrace?: ChatTraceContext;
  /** Messages waiting for the next turn. */
  private readonly queue: HeldQueue;
  /** Its send has started on this session and not yet settled, so the provider may or may not have it. */
  private dispatchInFlight: { item: QueuedMessage; session: ChatDriverSession } | undefined;
  /** Queued messages the provider may or may not have (#5187). */
  private readonly uncertain: UncertainDispatches;
  /** What is kept about each driver session this runtime has used (see recordOf). */
  private readonly receipts = new MessageReceipts();
  /** The message this runtime was started with, for the sender that woke it. */
  private missionText?: string;
  private missionReceipt?: MessageReceipt;
  private missionFollower?: (receipt: MessageReceipt) => void;
  private readonly sessionRecords = new WeakMap<ChatDriverSession, SessionRecord>();
  private generation = 0;
  /** A fatal failure is ending this runtime: nothing replaces the session it let go of. */
  private failing = false;
  private readonly inFlightTools = new Map<string, string | undefined>();
  /**
   * Source-scoped `(subagentId, toolCallId) -> live turnId | null` (`null` marks unowned or colliding reuse
   * so prompts never borrow stale, unowned, or cross-turn provenance; ended-turn entries expire on turn_ended, #5261).
   */
  private readonly toolCallTurns = new Map<string, string | null>();
  private publishedQueueState = { queuedMessageIds: [] as string[], queueStateSeq: 0 };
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
    const record = this.session && this.recordOf(this.session);
    return record !== undefined && (record.sendingQueued || (record.drainClaimed && this.queue.items.length > 0));
  }
  private queueWaitingForWork = false;
  private observedTurnStarts = 0;
  private turnPublication?: { session: ChatDriverSession; owner: symbol; done: Promise<void>; release: () => void };
  /** Which turn carries which message. */
  private readonly inputs: TurnInputs;
  /** Replaced only when clearContext revokes this conversation's reservations. */
  private submissionOwner = Symbol();
  /** The approvals and questions this agent waits on. */
  private readonly asks: ChatAsks;
  /** The level the session runs at now, as far as is known; never Full access before it is confirmed. */
  private liveLevel: PermissionLevel | undefined;
  /** The active model id this session runs on, or `null` when unknown/default. */
  private liveModel: string | null;
  /** The session a setLevel took effect on: what its handshake said about the level is out of date. */
  private levelSetOn: ChatDriverSession | undefined;
  private resumingQueue = false;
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
  /** Coalescing window for consecutive streaming text chunks before stamping (#4451). 0 disables delay. */
  private readonly chunkCoalesceMs: number;
  private pendingChunk: PendingChunk | undefined;
  private chunkFlushTimer: ReturnType<typeof setTimeout> | undefined;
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
    this.liveModel = normalizeLiveModel(opts.model);
    this.asks = new ChatAsks(opts, this.telemetryExportDisplay, {
      agentId: opts.agentId,
      now: () => this.now(),
      session: () => this.session,
      requireSession: () => this.requireSession(),
      isSameLiveSession: (session): session is ChatDriverSession => this.isSameLiveSession(session),
      liveLevel: () => this.liveLevel,
      state: () => this.state,
      setState: (state) => this.setState(state),
      emit: (draft) => this.emit(draft),
      resumeAfterWait: (session) => this.resumeAfterWait(session),
    });
    this.sessionId = opts.sessionId ?? opts.newId?.() ?? randomUUID();
    this.seq = opts.lastSeq ?? 0;
    if (this.seq === 0) resetAnnexChatTail(this, this.sessionId);
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? randomUUID;
    this.chunkCoalesceMs = opts.chunkCoalesceMs !== undefined && Number.isFinite(opts.chunkCoalesceMs)
      ? Math.max(0, opts.chunkCoalesceMs)
      : DEFAULT_CHUNK_COALESCE_MS;
    this.queue = new HeldQueue({
      agentId: opts.agentId,
      now: () => this.now(),
      ended: () => this.ended,
      isFrozen: () => this.queueFreezeCount > 0,
      turnRunning: () => this.turnId !== undefined,
      turnStartedAt: () => this.turnStartedAt,
      turnContext: () => this.heldTurnContext(),
      inFlightTools: () => this.inFlightTools,
      emit: (draft) => this.emit(draft),
      returnVoiceContext: (context) => this.voiceTranscript.restore(context),
      systemPromptReturned: () => { this.systemPromptApplied = false; },
    });
    this.inputs = new TurnInputs({
      agentId: opts.agentId,
      session: () => this.session,
      sessionId: () => this.sessionId,
      turnId: () => this.turnId,
      ended: () => this.ended,
      ownsInput: (owner) => !this.ended && owner === this.submissionOwner,
      queueKind: () => (this.capabilities ?? this.session?.capabilities)?.queue,
      recordOf: (session) => this.recordOf(session),
      unresolvedUncertain: (session) => this.uncertain.unresolved(session),
    });
    this.uncertain = new UncertainDispatches({
      agentId: opts.agentId,
      now: () => this.now(),
      session: () => this.session,
      sessionId: () => this.sessionId,
      turnId: () => this.turnId,
      turnContext: () => this.heldTurnContext(),
      recordOf: (session) => this.recordOf(session),
      receiptlessOwnershipLost: () => this.inputs.receiptlessOwnershipLost(),
      emit: (draft) => this.emit(draft),
      emitQueueTransition: (transition) => this.queue.emitTransition(transition),
      resumeSubmissionQueue: (session) => this.resumeSubmissionQueue(session),
    });
    this.media = new ChatMediaPolicy({
      agentId: opts.agentId,
      enabled: () => opts.richMedia?.() === true,
      cwd: () => opts.cwd,
    });
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  async start(mission?: string | ContentBlock[], routed?: RoutedMessagePart[], saved?: SavedChatAttempt): Promise<void> {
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
    await this.openSession(this.opts.resumeNativeSessionId, undefined, resumedInputs.length > 0);
    if (mission && (typeof mission !== 'string' || mission.trim() !== '')) {
      if (saved) return this.sendSavedMission(mission, saved);
      this.missionText = typeof mission === 'string' ? mission : mission.map(block => block.type === 'text' ? block.text : '').join('\n');
      await this.sendMessage(mission, { source: 'mission', delivery: 'prompt', onReceipt: receipt => { this.missionReceipt = receipt; this.missionFollower?.(receipt); }, ...(routed && { routed }), ...(this.opts.beforeInput && { beforeInput: this.opts.beforeInput }) });
    }
  }

  followMission(content: string, onReceipt: (receipt: MessageReceipt) => void): boolean {
    if (!this.missionText?.includes(content)) return false;
    this.missionFollower = onReceipt;
    if (this.missionReceipt) onReceipt(this.missionReceipt);
    return true;
  }

  private async sendSavedMission(mission: string | ContentBlock[], saved: SavedChatAttempt): Promise<void> {
    const session = this.session;
    const current = this.captureObservationWitness();
    const turns = this.observedTurnStarts;
    const requested = this.opts.resumeNativeSessionId;
    // The driver and the event stream can each change the reported session after open.
    const matchesResume = () => !session?.resumeFallback
      && (!requested || (session?.nativeSessionId === requested && this.nativeSessionId === requested));
    // After reservation our own pending prompt is expected. TurnInputs checks its exclusive token.
    const ready = () => current?.() && matchesResume() && turns === this.observedTurnStarts && this.canRetainQueue(session)
      && this.isQuiet() && !this.queueFreezeCount && !this.draining && !this.queue.pendingDispatch
      && !this.dispatchInFlight && !this.queue.items.length && !this.unsettledCurrent();
    const untouched = () => !this.receivedInput && !this.hasPendingWork()
      && !this.directPreparations.size && !this.directDispatches.size;
    if (typeof mission !== 'string' || !ready() || !untouched()) throw new Error('Saved chat needs an idle session.');
    await saved.prepare();
    const beforeInput = () => {
      saved.check();
      this.opts.beforeInput?.();
      if (!ready()) throw new Error('Saved chat session is no longer ready.');
    };
    await withLocalCausalInput(this.agentId, undefined, mission, () => runAgentWork(this.agentId, () => {
      if (!untouched()) throw new Error('Saved chat session became busy.');
      return this.deliverMessage(mission, {
        source: 'mission', delivery: 'prompt', beforeInput, attemptId: saved.intent.attemptId,
      }, saved);
    }));
  }

  /** True once stop() has been called, even if the session never opened. */
  get wasStopped(): boolean {
    return this.stopRequested;
  }

  private async openSession(resumeNativeSessionId: string | undefined, assertAuthorized?: () => void, initialOriginInput = false): Promise<void> {
    // A fatal failure let go of the last session; the runtime ends, nothing replaces it.
    if (this.failing) throw new Error('The chat session is ending after a failure.');
    let expected = this.session;
    const check = assertAuthorized && (() => {
      assertAuthorized();
      if (this.ended || this.session !== expected) throw new Error('The original chat session changed.');
    });
    check?.();
    this.asks.sessionReplaced();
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
    this.recordOf(session).generation = ++this.generation;
    session.onTurnInputReceipt?.(receipt => { for (const inputId of receipt.inputIds ?? []) this.receipts.acknowledged(session, inputId); });
    this.inputs.sessionOpened(session, initialOriginInput || !!resumeNativeSessionId && this.restartResume?.hadOriginInput === true,
      !!resumeNativeSessionId && this.restartResume !== undefined);
    expected = session;
    agentRegistry.setUserLaunchAccess(this.agentId, undefined);
    this.recordLevel(this.opts.level, 'report');
    this.recordModel(this.opts.model);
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
        resumed: !!resumeNativeSessionId,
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
    const record = this.recordOf(session);
    record.pumping = true;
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
        if (draft.type === 'session_ended' || (draft.type === 'error' && draft.data.fatal)) record.terminalReported = true;
        if (draft.type === 'session_ended') {
          this.flushPendingChunk();
          reported = draft.data;
          continue;
        }
        if (draft.type === 'session_state') {
          await this.applyDriverState(draft.data.state);
          continue;
        }
        if (this.asks.isEchoedAnswer(draft)) continue;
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
          this.uncertain.noteTurn(session, draft);
          // Before it is published: a request nobody has to answer alerts nobody.
          if (native.type === 'permission_request' && draft.type === 'permission_request') {
            if (await this.asks.denyUnattended(native, draft)) continue;
            this.asks.resetDenials();
          }
          // A person sees it from here, however soon it is answered. One routed to the parent is not theirs.
          if (draft.type === 'question' && !draft.data.routedTo) this.asks.resetDenials();
          await this.emit(draft, session);
          if (this.closingForClear) await this.closingForClear;
          if (this.session !== session) break;
          if (draft.type === 'turn_started' && draft.data.trigger !== 'system' && this.turnId) this.inputs.applyInputReceipt(session, this.turnId);
          await this.afterEvent(draft, publication?.release);
        } finally { publication?.release(); }
      }
    } catch (err) { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */
      // No more events can arrive, even if cleanup waits on a slow close.
      record.pumping = false;
      if (this.closingForClear) await this.closingForClear;
      if (this.session === session) {
        await this.emit({ type: 'error', data: { code: 'driver_stream_failed', message: errorText(err), fatal: true } });
        // Don't leave the CLI running behind a session we're about to end.
        await session.close().catch((): void => undefined);
      }
    }
    record.pumping = false;
    if (this.pendingChunk?.origin === session) this.flushPendingChunk();
    // The stream ends when the CLI process exits. A replaced session (clearContext) is not an end.
    // A crash (the driver's 'error') ends as one, with the CLI's exit code.
    if (this.closingForClear) await this.closingForClear;
    if (record.stoppedForRestart) return;
    if (this.session === session && !this.ended) {
      this.session = undefined;
      const crashed = reported?.reason === 'error';
      this.retireSession(session, 'session_close', crashed ? 'error' : 'process_exit');
      await this.end(crashed ? 'error' : 'process_exit', crashed ? reported?.exitCode : reported?.exitCode ?? 0,
        reported?.message, session.hasExited?.() === true);
    }
  }

  private recordOf(session: ChatDriverSession): SessionRecord {
    let record = this.sessionRecords.get(session);
    if (!record) this.sessionRecords.set(session, record = newSessionRecord());
    return record;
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
    if (!session) return;
    const record = this.recordOf(session);
    if (record.retired) return;
    record.retired = true;
    record.terminal.resolve();
    this.receipts.sessionGone(session);
    // Allow a receipt already settling with close to win this turn. Never wait for
    // a retired driver to answer before reporting an unresolved saved attempt.
    for (const attempt of this.directDispatches.values()) {
      if (attempt.saved && attempt.session === session) setImmediate(attempt.restartUnknown);
    }
    const inFlight = this.dispatchInFlight;
    if (inFlight?.session !== session) return;
    this.dispatchInFlight = undefined;
    this.uncertain.mark(inFlight.item, session, reason, sessionEndReason);
  }

  /** Take a session back into use. It still dispatches nothing while it is held, as it is when nothing reads it (see isHeld). */
  private takeBackSession(session: ChatDriverSession): void {
    this.session = session;
    const record = this.recordOf(session);
    record.retired = false;
    record.terminal = deferred();
    if (!record.pumping) record.unobserved = true;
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
    return this.recordOf(session).unobserved;
  }

  /**
   * A failed close kept this session. Its pointer and display run come back
   * so a stop can be retried and the run stays visible, but liveness is not
   * assumed: it stays held for good if its pump already exited. Uncertain
   * dispatches on it were already settled and warned about; they hold
   * nothing. wasStopped stays true.
   */
  private keepAfterFailedClose(session: ChatDriverSession, recorder: { details: ChatDetailsRecorder | undefined; runId: string | undefined }): void {
    this.takeBackSession(session);
    const { pumping, uncertain } = this.recordOf(session);
    this.stopping = false;
    this.detailsRecorder = recorder.details;
    this.displayRunId = recorder.runId;
    if (!this.isHeld(session)) {
      this.resumeSubmissionQueue(session);
      return;
    }
    appLog('core:chat', 'warn', 'Chat session kept after a failed close; holding input', {
      meta: { agentId: this.agentId, pumping, uncertain: uncertain.size },
    });
  }

  /**
   * Nothing of this item reached the transport, and its session went away.
   * While a close is under way it goes back to the front of the queue, so the
   * end drops it or a session the failed close keeps sends it, once. Otherwise
   * it is dropped here, unless something already accounted for it.
   */
  private returnUnsent(item: QueuedMessage): void {
    if (this.queue.pendingDispatch === item) this.queue.pendingDispatch = undefined;
    else if (this.dispatchInFlight?.item === item) this.dispatchInFlight = undefined;
    else return;
    if (!this.ended && !this.swapping && this.session === undefined) {
      this.queue.items.unshift(item);
      this.queue.armWarning();
      this.queue.armExpiry();
      return;
    }
    this.queue.logChange('dropped', item, this.ended || this.stopping ? 'session_close' : 'replace');
    this.queue.settleParts(item.parts, 'dropped');
  }

  /** The send's outcome, or nothing once the session is retired with the send still out. */
  private sendOrTerminal(session: ChatDriverSession, sending: Promise<MessageDelivery>): Promise<SendOutcome | undefined> {
    const settled = sending.then((delivery): SendOutcome => ({ ok: true, delivery }), (error: unknown): SendOutcome => ({ ok: false, error }));
    const terminal = this.recordOf(session).terminal.promise.then((): undefined => undefined);
    return Promise.race([settled, terminal]);
  }

  /** Whether the runtime is still attached to the exact live `session`. */
  private isSameLiveSession(session: ChatDriverSession | undefined): session is ChatDriverSession {
    return !!session && !this.ended && !this.stopping && !this.swapping && this.session === session;
  }

  /** Idle, with no open turn and nobody asked anything. */
  private isQuiet(): boolean {
    return this.state === 'idle' && this.currentActivity() === 'idle';
  }

  /** Whether a prompt sent to `session` now would start the next turn. */
  private isReadyForPrompt(session: ChatDriverSession | undefined): session is ChatDriverSession {
    return this.isSameLiveSession(session)
      && !session.isClosed?.()
      && this.queueFreezeCount === 0
      && this.isQuiet()
      && !this.inputs.awaitingTurnStart(session);
  }

  /** Whether the runtime may dequeue and dispatch the next held message on `session` (#5261). */
  private canDrainQueue(session: ChatDriverSession | undefined): session is ChatDriverSession {
    return this.isReadyForPrompt(session) && !this.draining && this.queue.pendingDispatch === undefined;
  }

  /** Whether `session` is currently idle with no open turn, reservation, held queue, or pending prompt (#5261). */
  private isEligibleForIdleTimer(session: ChatDriverSession | undefined): boolean {
    return this.isSameLiveSession(session)
      && this.queueFreezeCount === 0
      && this.isQuiet()
      && !this.draining
      && this.inputs.pendingCount === 0
      && this.queue.pendingDispatch === undefined
      && this.queue.items.length === 0;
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
      if (this.queue.items.length > 0) await this.drainAfterTurn();
    } finally {
      this.resumingQueue = false;
    }
    if (this.isEligibleForIdleTimer(session)) this.armIdleTimer();
  }

  /** What the session does now, going by what still waits and whether a turn is open. */
  private currentActivity(): ChatSessionState {
    if (this.asks.hasUnsettledPermissions()) return 'waiting_permission';
    if (this.asks.hasUnroutedQuestions()) return 'waiting_input';
    return this.turnId !== undefined ? 'running' : 'idle';
  }

  private async resumeAfterWait(session: ChatDriverSession | undefined): Promise<void> {
    const next = this.currentActivity();
    await this.setState(next);
    // Refuses a session replaced meanwhile.
    if (next === 'idle' && session) await this.resumeIdleQueueOnce(session);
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
        const start = this.inputs.matchStart(draft.data);
        this.turnTrace = !this.session?.sendWithReceipt && (this.inputs.isOwnershipUnknown || draft.data.trigger === 'system')
          ? undefined : this.pendingTrace?.trace;
        this.pendingTrace = undefined;
        this.turnId = draft.turnId ?? this.newId();
        this.inputs.turnStarted(start, draft.data.trigger, this.turnId);
        if (this.session) this.receipts.turnStarted(this.session);
        this.turnStartedAt = this.now();
        this.inFlightTools.clear();
        this.queue.armWarning();
        this.clearIdleTimer();
        break;
      }
      case 'turn_ended': {
        if (draft.data.stopReason === 'end_turn') this.asks.resetDenials();
        // Match the existing turn inference before retiring its asks for publication.
        if (!draft.turnId && this.turnId) draft.turnId = this.turnId;
        if (draft.turnId !== undefined) this.asks.endTurn(draft.turnId);
        this.inputs.turnEnding(draft.turnId ?? this.turnId);
        break;
      }
      case 'tool_call': {
        const key = this.toolCallKey(draft.data.toolCallId, draft.data.subagentId);
        const toolTurn = draft.turnId ?? (draft.data.subagentId ? undefined : this.turnId);
        const existing = this.toolCallTurns.get(key);
        const proven = toolTurn !== undefined && toolTurn === this.turnId && (existing === undefined || existing === toolTurn);
        this.toolCallTurns.set(key, proven ? toolTurn : null);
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
      case 'model_changed':
        this.recordModel(draft.data.modelId);
        break;
      case 'question':
        // Preserve provable in-turn identity via explicit draft.turnId or live-turn source-scoped toolCallId; leave unrelated/out-of-turn waits untagged (#5261).
        draft.turnId ??= this.correlatedToolTurn(draft.data.toolCallId, draft.data.subagentId);
        await this.asks.offerQuestion(draft.data, draft.turnId);
        break;
      case 'permission_request':
        draft.turnId ??= this.correlatedToolTurn(draft.data.toolCallId, draft.data.subagentId);
        this.asks.recordPermission(draft.data, draft.turnId);
        break;
      case 'permission_resolved': {
        const askedIn = this.asks.permissionClosed(draft.data.requestId);
        draft.turnId ||= askedIn;
        break;
      }
      case 'question_resolved': {
        const askedIn = this.asks.questionClosed(draft.data.requestId);
        draft.turnId ||= askedIn;
        break;
      }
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
        if (draft.data.model !== undefined) this.recordModel(draft.data.model);
        if (draft.data.nativeSessionId) this.noteNativeSessionId(draft.data.nativeSessionId);
        if (draft.data.mcpServers) this.mcpHandshakes = draft.data.mcpServers;
        if (draft.data.providerInventory) this.noteProviderInventory(draft.data.providerInventory);
        break;
    }
    // Only applied provider work moves this clock. Admission, receipts,
    // usage and lifecycle telemetry do not establish turn progress.
    if (this.turnId && (!draft.turnId || draft.turnId === this.turnId)
      && draft.type !== 'user_message' && TURN_SCOPED.has(draft.type)
      && (!('text' in draft.data) || typeof draft.data.text !== 'string' || draft.data.text.length > 0)) this.lastRealProgressAt = this.now();
    if (!draft.turnId && this.turnId && TURN_SCOPED.has(draft.type)) {
      draft.turnId = this.turnId;
    }
  }

  private beginTurnPublication(session: ChatDriverSession) {
    const { promise: done, resolve } = deferred();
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
        const endedTurn = draft.turnId ?? this.turnId;
        if (session) this.inputs.turnEnded(session, endedTurn);
        if (session) this.receipts.turnEnded(session);
        if (endedTurn !== undefined) {
          for (const [key, turn] of this.toolCallTurns) {
            if (turn === endedTurn) this.toolCallTurns.delete(key);
          }
        }
        this.turnTrace = undefined;
        this.turnId = undefined;
        this.turnStartedAt = null;
        this.inFlightTools.clear();
        this.queue.armWarning();
        const nextState = this.currentActivity();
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
        if (!this.asks.hasPermissionRequest(draft.data.requestId)) break;
        await this.setState('waiting_permission');
        this.asks.mirrorPermission(draft.data);
        break;
      case 'question':
        // A routed question waits on the parent, not the user: the turn stays running.
        if (this.asks.isQuestionForUser(draft.data.requestId)) {
          await this.setState('waiting_input');
        }
        break;
      case 'question_resolved':
        await this.asks.settleQuestionClosure(draft.data.requestId, this.session);
        break;
      case 'permission_resolved':
        // Echoes of the runtime's own answers never get here: this is the provider closing it.
        if (!this.asks.isPermissionSettled(draft.data.requestId)) await this.asks.settleProviderClosure(draft.data);
        break;
    }
  }

  private retireRuntime(): void {
    this.ended = true;
    clearAnnexChatTail(this);
  }

  /**
   * End the session. `exitCode` is the CLI's, when known. A crash whose code
   * isn't known (killed by a signal) is written without one and reported to
   * listeners as 1, so it never reads as a clean exit.
   */
  private async end(reason: SessionEndReason, exitCode: number | undefined, message?: string, processExitConfirmed = false): Promise<void> {
    if (processExitConfirmed) this.recordRestartExit();
    if (this.ended) return;
    this.flushPendingChunk();
    this.retireRuntime();
    this.turnPublication?.release();
    this.stopping = false;
    this.detailsRecorder = undefined;
    this.displayRunId = undefined;
    this.returnRestoredRestartQueue();
    this.queue.discard('session_close', reason);
    // Nothing can start after the end: no reservation or open turn outlives it.
    if (this.turnId !== undefined || isChatAgentMidTurn(this.state)) this.opts.onTurnCutOff?.();
    this.forgetTurns();
    this.clearIdleTimer();
    this.asks.settleAll();
    // An uncertain item's settlement is durable, and its warning written, before the end is.
    await this.uncertain.settled();
    await this.emit({ type: 'session_ended', data: { reason, ...(processExitConfirmed && { processExitConfirmed: true as const }), ...(exitCode !== undefined && { exitCode }), ...(message ? { message } : {}) } });
    await this.setState('sleeping');
    await this.drainEmitChain();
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
  }

  getSessionId(): string {
    return this.sessionId;
  }

  /** Whether this exact live driver session is still the one running, for a reader outside the runtime. */
  captureObservationWitness(): (() => boolean) | undefined {
    const session = this.session, generation = this.generation;
    const current = (): boolean => this.isSameLiveSession(session) && this.generation === generation;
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
    return this.turnId !== undefined || this.draining || this.queue.pendingDispatch !== undefined
      || (options.heldQueue !== false && this.queue.items.length > 0) || this.inputs.pendingCount > 0 || this.unsettledCurrent();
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
    return session !== undefined && (this.isHeld(session) || this.uncertain.unresolved(session) > 0);
  }

  getPendingWorkDiagnostic(): ChatPendingWorkDiagnostic {
    return {
      state: this.state,
      hasTurnId: this.turnId !== undefined,
      draining: this.draining,
      queuedCount: this.queue.items.length,
      pendingTurnsCount: this.inputs.pendingCount,
      uncertainCount: this.session ? this.uncertain.unresolved(this.session) : 0,
      pendingDispatch: this.queue.pendingDispatch !== undefined || this.dispatchInFlight !== undefined,
      authorityHeld: !federationAncestryKnown(this.agentId),
      driverId: this.opts.driverId,
    };
  }

  hasQueuedMessage(messageId: string): boolean {
    return this.queue.pendingDispatch?.messageId === messageId || this.queue.items.some((item) => item.messageId === messageId);
  }

  getPendingSnapshot(): RuntimePendingSnapshot {
    const MAX_SNAPSHOT_BYTES = 32 * 1024;
    const items = this.queue.held();
    const queuedMessages: PreservedQueuedMessage[] = items.map((item) => ({
      messageId: item.messageId,
      source: item.source,
      queuedAt: item.queuedAt,
      text: item.parts
        .flatMap((part) => part.content.map((b) => (b.type === 'text' ? b.contextOnly ? '' : b.text : b.type === 'file' ? `[file: ${b.name || b.path}]` : '')))
        .filter(Boolean)
        .join('\n')
        .slice(0, 1000),
    }));
    // Apply the 32 KiB oldest-first byte budget instead of an arbitrary count cap (#4765).
    while (queuedMessages.length > 0
      && Buffer.byteLength(JSON.stringify({ version: 1, messages: queuedMessages }), 'utf8') > MAX_SNAPSHOT_BYTES) {
      queuedMessages.shift();
    }
    const asks = this.asks.pendingIds();
    return {
      pendingPermissionIds: asks.permissions,
      pendingQuestionIds: asks.questions,
      queuedMessages,
      hasActiveTurn: this.turnId !== undefined || this.draining || this.inputs.pendingCount > 0 || this.unsettledCurrent(),
      inFlightToolCount: this.inFlightTools.size,
      activeModel: this.liveModel,
    };
  }

  private preservingQueue = false;

  /** The display snapshot is bounded and omits ownership. Only a whole, independent
   * user text item can round-trip through the v1 queue without those omissions. */
  private preservationSnapshot(): RuntimePendingSnapshot {
    const items = this.queue.items;
    if (!this.session || this.ended || this.failing || this.stopping || this.swapping || this.closingForClear
      || this.takingRestartQueue || this.restartCustody || this.restoredRestartCustody || this.recoveryFreeze
      || this.queue.pendingDispatch || this.dispatchInFlight || this.draining || this.directPreparations.size || this.directDispatches.size) {
      throw new Error('Cannot preserve the chat queue during dispatch or another lifecycle operation.');
    }
    for (const item of items) {
      const part = item.parts[0];
      if (item.parts.length !== 1 || item.source !== 'user' || part.source !== item.source || item.messageId !== part.messageId
        || item.restartQueue || item.releaseChecks || item.actionQueue || item.expiresAt !== undefined || item.attemptId !== undefined
        || item.voiceContext?.length || item.preamble.length || part.taskId !== undefined || part.actionQueue
        || part.checks.length || part.inputs.length || !part.content.length
        || part.content.some(block => block.type !== 'text' || block.contextOnly || !block.text)) {
        throw new Error('Cannot preserve this queued input safely. Let it finish or remove it first.');
      }
    }
    const snapshot = this.getPendingSnapshot();
    if (snapshot.queuedMessages.length !== items.length || items.some((item, i) =>
      item.parts[0].content.map(block => block.type === 'text' ? block.text : '').join('\n') !== snapshot.queuedMessages[i].text)) {
      throw new Error('Cannot preserve the entire chat queue within the saved message limits.');
    }
    return snapshot;
  }

  /** Rollback may remove the durable copy only if this session can drain
   * after thaw. A turn or an unanswered prompt can delay an otherwise live
   * queue, so this deliberately does not require immediate prompt readiness. */
  private canRetainQueue(source: ChatDriverSession | undefined): boolean {
    if (!this.isSameLiveSession(source) || this.failing || !launchesOpen() || !agentWorkOpen()
      || this.state === 'sleeping' || this.state === 'error') return false;
    const record = this.recordOf(source);
    return record.pumping && !record.retired && !record.unobserved && !record.stoppedForRestart
      && !record.terminalReported && !source.isClosed?.() && !source.hasExited?.();
  }

  freezeQueueForStop({ preserve = false } = {}): QueueStopFreezeHandle {
    if (preserve) {
      if (this.queueFreezeCount) throw new Error('Another operation already holds the queue for preservation.');
      this.preservationSnapshot();
      this.preservingQueue = true;
    }
    const source = this.session;
    this.queueFreezeCount++;
    this.queue.armExpiry();
    let released = false;
    return {
      retainsQueue: () => !released && preserve && this.canRetainQueue(source),
      snapshot: () => preserve ? this.preservationSnapshot() : this.getPendingSnapshot(),
      release: (discard = false) => {
        if (released) return;
        released = true;
        if (preserve) {
          // A failed close can leave a session pointer without a live pump.
          // Only the saved copy may own transferred messages in that case.
          if (discard) { this.queue.handedOver(this.queue.held()); this.queue.empty(); }
          this.preservingQueue = false;
        }
        this.queueFreezeCount = Math.max(0, this.queueFreezeCount - 1);
        if (this.queueFreezeCount > 0 || discard || this.ended || !this.session || this.stopping) return;
        this.queue.armExpiry();
        this.resumeSubmissionQueue(this.session);
      },
    };
  }

  hasReceivedInput(): boolean {
    return this.receivedInput;
  }

  /** The open turn, its tools and every reservation. */
  private forgetTurns(): void {
    this.inputs.forgetReservations();
    this.turnId = undefined;
    this.turnStartedAt = null;
    this.inFlightTools.clear();
    this.toolCallTurns.clear();
  }

  private claimPendingTrace(pending: symbol | undefined, trace: ChatTraceContext | undefined): void {
    this.pendingTrace = { owner: pending, trace: this.pendingTrace ? undefined : trace };
  }

  /** Drop a reservation no turn start will be matched to, with what it would have carried and its trace. */
  private releasePending(pending: symbol | undefined): void {
    if (!pending) return;
    this.inputs.release(pending);
    if (this.pendingTrace?.owner === pending) this.pendingTrace = undefined;
  }

  /** The messages a turn carried; the current one when no id is given (TurnInputs.getInputs). */
  getTurnInputs(turnId?: string): readonly TurnInput[] {
    return this.inputs.getInputs(turnId);
  }

  /** The sources of the messages the running turn carries; empty between turns or when unknown. */
  getCurrentTurnSources(): ReadonlySet<MessageSource> {
    return new Set(this.getTurnInputs().map((input) => input.source));
  }

  private resumeSubmissionQueue(session: ChatDriverSession): void {
    // Native receipts retain exact pending-turn ownership. Receiptless queue
    // fences are separate from residual UNKNOWN reservations, which stay recorded.
    if (this.session !== session || this.state !== 'idle'
      || this.turnId || this.draining || this.inputs.awaitingTurnStart(session) || !this.queue.items.length || this.queueFreezeCount > 0) return;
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
    this.queue.items.push(this.queue.message(messageId, blocks, opts, captureFederationInputs()));
    await this.emit({ type: 'user_message', data: { messageId, content: blocks, source: opts.source, delivery: 'queued', ...(opts.routed && { routed: opts.routed }) } });
    await this.queue.emitState([messageId], 'queued');
    return { delivery: 'queued', messageId };
  }

  private async deliverMessage(content: string | ContentBlock[], opts: RuntimeSendOptions, saved?: SavedChatAttempt): Promise<RuntimeSendResult> {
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
      ? this.inputs.pendingCount > 0 && retainedCausalInput
      : !this.turnId && this.inputs.awaitsReceiptlessStart()
        && (retainedCausalInput || federationInputs.length > 0);
    // While the queue drains, the state still reads idle; a prompt now would race the drained one.
    const running = this.draining
      || isChatAgentMidTurn(this.state);
    const caps = this.capabilities ?? session.capabilities;
    // Keep Action messages removable even when the driver normally queues natively.
    // A session a failed close kept is not assumed live: its input waits in the client queue (#5187).
    const held = this.recordOf(session).retired || this.isHeld(session);
    const clientQueue = opts.clientQueue === true || causalPending || held || caps.queue !== 'native' || opts.actionQueue !== undefined || federationInputs.length > 0;
    // On a receiptless client-queue driver (e.g. ACP), an accepted prompt whose
    // turn_started has not drained yet or a turn-end drain in progress has no
    // active turn to steer and no native queue to absorb a second prompt. Queue
    // auto/queued/steer arrivals client-side so they do not race an overlapping
    // prompt or orphan steer and trip receiptlessOwnershipUnknown (#5940).
    const clientQueueBusyWithoutTurn = !session.sendWithReceipt
      && caps.queue === 'client'
      && !this.turnId
      && (this.inputs.awaitingTurnStart(session) || this.draining);

    let wanted = chooseDelivery({
      requested: opts.delivery ?? (opts.actionQueue ? 'queued' : 'auto'),
      canSteer: caps.steer,
      running,
      turnOpen: !!this.turnId,
      busyWithoutTurn: clientQueueBusyWithoutTurn,
      queuedHere: clientQueue,
      queueEmpty: this.queue.items.length === 0,
      waitsForStart: opts.restartQueue === true && this.inputs.awaitingTurnStart(session),
      mustWait: causalPending || held,
    });
    if (saved && wanted !== 'prompt') throw new Error('Saved chat cannot enqueue or steer.');
    // The voice call talk the agent never received goes in front of the person's message, once.
    const voiceContext = this.takeVoiceContext(opts.source, blocks);

    const traceContext = captureChatTrace(currentRequestTraceparent());
    const messageId = this.newId();
    const correlation = {
      ...(opts.clientCommandId && { clientCommandId: opts.clientCommandId }),
      ...(opts.routed && { routed: opts.routed }),
    };
    const enqueueClient = async (prebuiltPreamble?: ContentBlock[]): Promise<RuntimeSendResult> => {
      const expired = this.queue.drop((item) => item.expiresAt !== undefined && item.expiresAt <= this.now(), 'expired', true);
      const replaced = opts.actionQueue?.latestOnly
        ? this.queue.drop((item) => item.actionQueue?.actionId === opts.actionQueue!.actionId, 'latest_only', true)
        : Promise.resolve([]);
      // Helper reports and Clubhouse notices arriving mid-turn join the MCP
      // item at the tail, so a burst becomes one turn. Never a user's message.
      const tail = this.queue.items[this.queue.items.length - 1];
      if (opts.source === 'mcp' && tail?.source === 'mcp') {
        opts.beforeInput?.();
        if (prebuiltPreamble?.length) tail.preamble = [...prebuiltPreamble, ...tail.preamble];
        tail.parts.push(queuedPart(messageId, blocks, opts, federationInputs));
        if (opts.restartQueue) tail.restartQueue = true;
        this.queue.logChange('queued', tail);
        this.queue.armWarning();
        await this.emit({
          type: 'user_message',
          data: { messageId, ...correlation, content: blocks, source: opts.source, delivery: 'queued', queuedWith: tail.messageId },
        });
        return { delivery: 'queued', messageId: tail.messageId };
      }
      const preamble = prebuiltPreamble ?? this.systemPromptBlocks(caps);
      const item: QueuedMessage = {
        ...this.queue.message(messageId, blocks, opts, federationInputs),
        preamble,
        trace: traceContext,
        ...(voiceContext.length > 0 && { voiceContext }),
        attemptId: opts.actionQueue?.attemptId ?? opts.attemptId,
      };
      opts.beforeInput?.();
      this.queue.items.push(item);
      this.queue.logChange('queued', item);
      this.queue.armWarning();
      this.queue.armExpiry();
      // Written together, so no turn_started falls between the message and the event that says the runtime holds it.
      await Promise.all([
        expired,
        replaced,
        this.emit({ type: 'user_message', data: { messageId, ...correlation, content: blocks, source: opts.source, delivery: 'queued' } }),
        this.queue.emitState([messageId], 'queued'),
      ]);
      return { delivery: 'queued', messageId };
    };
    if (wanted === 'queued' && clientQueue) {
      return enqueueClient();
    }

    // The transcript reaches only the model; the chat shows and saves the person's own words.
    const preamble = this.systemPromptBlocks(caps);
    const outgoing = [...preamble, ...(voiceContext.length ? [...voiceCallBlocks(voiceContext), ...blocks] : blocks)];

    const preparation = Symbol();
    this.directPreparations.set(preparation, { session, messageId, taskId: opts.taskId });
    try {
      this.clearIdleTimer();
      if (wanted === 'prompt') await this.runBeforePrompt();
      let pending = wanted === 'prompt' || wanted === 'queued' ? this.inputs.reserveTurn(session, owner, Symbol(), wanted === 'queued') : undefined;
      // A steer belongs to the existing turn; native queued delivery has no reliable
      // dispatch boundary, so do not invent a parent for its later turn.
      if (wanted === 'prompt') {
        // Two dispatches before a driver turn boundary are ambiguous. Do not
        // attribute the first turn to whichever request happened to arrive last.
        this.claimPendingTrace(pending, traceContext);
      }
      let delivered: MessageDelivery;
      let dispatchAttempted = false;
      if (pending) {
        this.inputs.reserveInput(pending, { messageId, source: opts.source });
      }
      // Nothing was submitted: give back what was held for it.
      const release = () => {
        this.releasePending(pending);
        if (owner === this.submissionOwner && this.session === session) this.voiceTranscript.restore(voiceContext);
      };
      let rollbackAssignment = async () => {};
      const canPromoteStaleSteer = () => this.isQuiet()
        && !this.draining
        && this.queue.items.length === 0
        && !this.inputs.awaitingTurnStart(session)
        && !this.recordOf(session).retired
        && !this.isHeld(session);
      for (let reactivated = false; ; reactivated = true) {
        try {
          if (wanted !== 'queued') rollbackAssignment = await activateLocalCausalInput(this.agentId, wanted === 'steer' ? [...federationTurnInputs(this.agentId), ...federationInputs] : federationInputs);
          while ((publication = this.pendingTurnPublication(session, owner))) await publication;
          if (this.queueFreezeCount > 0) throw new Error('Agent queue is frozen while stopping for preservation.');
        } catch (error) {
          try { await rollbackAssignment(); }
          finally { release(); }
          this.resumeSubmissionQueue(session);
          throw error;
        }
        if (reactivated || wanted !== 'steer' || pending || this.turnId || !(canPromoteStaleSteer() || caps.queue === 'client')) break;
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
          release();
          this.resumeSubmissionQueue(session);
          throw error;
        }
        if (canPromoteStaleSteer()) {
          wanted = 'prompt';
          pending = this.inputs.reserveTurn(session, owner, Symbol(), false);
          this.claimPendingTrace(pending, traceContext);
          this.inputs.reserveInput(pending, { messageId, source: opts.source });
        } else if (caps.queue === 'client') {
          this.directPreparations.delete(preparation);
          try {
            const queued = await enqueueClient(preamble);
            this.resumeSubmissionQueue(session);
            return queued;
          } catch (error) {
            release();
            throw error;
          }
        }
      }
      const atGeneration = this.observedTurnStarts;
      const preparedDuringTurn = this.turnId !== undefined;
      if (!session.sendWithReceipt && ((pending && this.inputs.hasReceiptlessSubmissions()) || (!pending && !this.turnId))) {
        // Preserve old plausible ancestry before a new prompt replaces pending metadata.
        this.inputs.loseOwnership();
      }
      const federation = prepareFederationInputs(this.agentId, federationInputs, wanted, submissionSessionId);
      // Attempt ids are internal and never shown: drawn apart from newId, so they shift no session, message or turn id.
      const attemptId = opts.attemptId ?? randomUUID();
      const inputId = randomUUID();
      const directAttempt = Symbol();
      const unknown = Symbol();
      const restarted = deferred<typeof unknown>();
      const beforeInput = federation.length || saved ? () => {
        opts.beforeInput?.();
        for (const context of federation) context?.beforeDispatch();
        if (saved && dispatchAttempted && (this.directPreparations.size || this.directDispatches.size !== 1
          || !this.directDispatches.has(directAttempt))) throw new Error('Competing chat input.');
      } : opts.beforeInput;
      let federationAccepted = false;
      try {
        beforeInput?.();
        if (this.queueFreezeCount > 0) throw new Error('Agent queue is frozen while stopping for preservation.');
        if (saved && (this.directPreparations.size !== 1 || this.directDispatches.size)) throw new Error('Competing chat input.');
        const sending = this.inputs.submit(session, outgoing, wanted, owner, pending, beforeInput, () => {
          dispatchAttempted = true;
          this.directPreparations.delete(preparation);
          this.inputs.registerInputReceipt(session, inputId, pending, { messageId, source: opts.source }, federation);
          this.receipts.sending(session, inputId, [opts.onReceipt]);
          this.directDispatches.set(directAttempt, {
            session, messageId, taskId: opts.taskId, saved: !!saved, restartUnknown: () => restarted.resolve(unknown),
          });
        }, undefined, { attemptId, inputId, onAcknowledged: () => this.receipts.acknowledged(session, inputId) }, saved);
        const result = await Promise.race([sending, restarted.promise]);
        if (result === unknown) throw new ChatInputOutcomeUnknownError();
        delivered = result;
        if (delivered === 'prompt') this.receipts.startsTurn(inputId);
        if (!pending && delivered === 'prompt' && preparedDuringTurn) {
          // The targeted turn ended on the driver before the pump observed turn_ended,
          // so the driver started a new turn instead of steering (#5940).
          if (!session.sendWithReceipt && this.session === session && owner === this.submissionOwner && !this.ended) {
            if (this.observedTurnStarts === atGeneration) {
              pending = this.inputs.promoteSteer(session, owner, inputId, { messageId, source: opts.source });
            } else {
              this.inputs.loseSteer();
            }
          }
          // Move steer-prepared federation inputs onto pending before turn_ended
          // and turn_started finish publishing so context.start() binds them cleanly.
          for (const context of federation) context?.accepted(delivered);
          federationAccepted = true;
        }
        this.inputs.confirmQueuedStart(session, owner, pending, delivered);
        this.inputs.confirmReceiptDelivery(session, inputId, delivered);
        // Accepted transport results remain accepted even after replacement.
        // Wait only for this submission's still-owned lifecycle publication.
        while (this.turnPublication?.session === session && this.turnPublication.owner === owner) await this.turnPublication.done;
      }
      catch (error) {
        this.receipts.forget(inputId);
        // The exact attempt remains unknown. No rollback, refusal, receipt or
        // late transport result can make it a new input or an acknowledged send.
        if (error instanceof ChatInputOutcomeUnknownError) { reportReceipt(opts.onReceipt, 'unconfirmed'); throw error; }
        // Only a failure before invoking the driver, or the driver's proof for
        // this very attempt, proves non-submission. Any other rejected attempted
        // send can still have an unknown provider outcome.
        this.voiceTranscript.restore(voiceContext);
        const notAdmitted = !dispatchAttempted || isChatNonAdmissionError(error, attemptId);
        if (!notAdmitted) reportReceipt(opts.onReceipt, 'unconfirmed');
        if (notAdmitted) this.inputs.forgetInput(session, inputId);
        for (const context of federation) { if (notAdmitted) context?.notSubmitted(); else context?.refused(); }
        await rollbackAssignment();
        this.releasePending(pending);
        this.resumeSubmissionQueue(session);
        throw error;
      } finally { this.directDispatches.delete(directAttempt); }
      if (!federationAccepted) for (const context of federation) context?.accepted(delivered);
      if (pending && delivered !== 'prompt' && delivered !== 'queued') this.inputs.release(pending);
      // A steer joins the running turn (and a prompt the driver folded into it).
      const matchingReceiptlessTurn = this.session === session && owner === this.submissionOwner
        && (this.observedTurnStarts === atGeneration || (!preparedDuringTurn && this.observedTurnStarts === atGeneration + 1));
      if (delivered === 'steer' && this.turnId) this.inputs.joinTurn(session, this.turnId, inputId, { messageId, source: opts.source }, matchingReceiptlessTurn);
      if (wanted === 'prompt' && delivered !== 'prompt' && pending && this.pendingTrace?.owner === pending) this.pendingTrace = undefined;
      this.inputs.recordAcceptedInput(session, messageId, opts.taskId ? [opts.taskId] : [], delivered, pending);
      await this.emit({ type: 'user_message', data: { messageId, ...correlation, content: blocks, source: opts.source, delivery: delivered } });
      this.resumeSubmissionQueue(session);
      return { delivery: delivered, messageId };
    } finally { this.directPreparations.delete(preparation); }
  }

  async removeQueued(messageIds?: readonly string[]): Promise<string[]> {
    const wanted = messageIds ? new Set(messageIds) : undefined;
    return this.queue.drop((item) => !wanted || wanted.has(item.messageId), 'removed');
  }

  private refuseRestartParts(item: QueuedMessage): Promise<void> | undefined {
    if (!item.restartQueue && !item.releaseChecks) return;
    const refused: QueuedPart[] = [];
    const kept = item.parts.filter((part) => {
      try {
        if (item.restartQueue && !part.checks.length && !['user', 'system'].includes(part.source)) throw new Error('A current release check is required.');
        for (const check of part.checks) check();
        return true;
      } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */
        refused.push(part);
        return false;
      }
    });
    if (!refused.length) return;
    item.parts = kept;
    if (kept[0]) { item.messageId = kept[0].messageId; item.actionQueue = kept[0].actionQueue; }
    this.queue.settleUnsent(refused);
    return (async () => {
      try { await this.queue.emitState(refused.map(part => part.messageId), 'failed'); }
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

  getQueueState(): { queuedMessageIds: string[]; queueStateSeq: number; queueRemovalSupported: boolean } {
    return { ...this.publishedQueueState, queuedMessageIds: [...this.publishedQueueState.queuedMessageIds],
      queueRemovalSupported: this.isRunning() && (this.getCapabilities()?.queue !== 'native' || this.queue.items.length > 0) };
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

  private async runBeforePrompt(): Promise<void> {
    if (!this.opts.beforePrompt) return;
    await settleWithin(this.opts.beforePrompt().catch((): void => undefined), BEFORE_PROMPT_TIMEOUT_MS);
  }

  /** The system prompt, once, for drivers that can't pass it natively. The transcript keeps the user's own text. */
  private systemPromptBlocks(caps: ChatCapabilities): ContentBlock[] {
    const prompt = this.opts.systemPrompt?.trim();
    if (!prompt || caps.systemPrompt || this.systemPromptApplied) return [];
    this.systemPromptApplied = true;
    return [{ type: 'text', text: prompt }];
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
    const handedOff = deferred<'handed'>();
    const drain = (async () => {
      await this.drainQueue(() => handedOff.resolve('handed'));
      if (this.isEligibleForIdleTimer(session)) this.armIdleTimer();
    })();
    if (await Promise.race([drain.then(() => 'done' as const), handedOff.promise]) === 'done') return;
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
    const message = errorText(error);
    this.flushPendingChunk();
    this.session = undefined;
    this.failing = true;
    this.retireSession(session, 'session_close', 'error');
    this.turnPublication?.release();
    try {
      await this.emit({ type: 'error', data: { code: 'driver_stream_failed', message, fatal: true } });
      await session.close().catch((): void => undefined);
    } finally {
      // No exit code: the CLI did not exit on its own; listeners read 1.
      await this.end('error', undefined, message, session.hasExited?.() === true);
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
    if (!this.canDrainQueue(session) || this.recordOf(session).retired || this.isHeld(session)) return;
    // One queued dispatch per session at a time, claimed before anything awaits: runAgentWork only counts work.
    // The claimed one resumes the queue when it is done.
    const record = this.recordOf(session);
    if (record.drainClaimed) return;
    record.drainClaimed = true;
    const done = deferred();
    record.drainDone = done.promise;
    let after: 'next' | 'resume' | undefined;
    try { after = await this.dispatchNextQueued(session, onDispatched); }
    finally { record.drainClaimed = false; done.resolve(); }
    // Nothing was sent, so no turn will end to drain the rest: go on with the next one.
    if (after === 'next') await this.drainQueue(onDispatched);
    // Otherwise input that queued behind the claim goes on once nothing else holds it (resumeSubmissionQueue checks).
    else this.resumeSubmissionQueue(session);
  }

  private async dispatchNextQueued(session: ChatDriverSession, onDispatched?: () => void): Promise<'next' | 'resume' | undefined> {
    // Ending provider-owned work is not evidence that an accepted receiptless
    // prompt has started. Dispatch must not replace that prompt's provenance.
    if (!session.sendWithReceipt && this.inputs.awaitsReceiptlessStart()) return;
    const owner = this.submissionOwner;
    const submissionSessionId = this.sessionId;
    let publication: Promise<void> | undefined;
    while ((publication = this.pendingTurnPublication(session, owner))) await publication;
    if (this.queueFreezeCount > 0 || (!session.sendWithReceipt && this.inputs.awaitsReceiptlessStart())) return;
    const next = this.queue.items.shift();
    if (!next) return;
    this.queue.pendingDispatch = next;
    this.queue.armWarning();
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
    const record = this.recordOf(session);
    record.sendingQueued = true;
    try {
      this.clearIdleTimer();
      await this.queue.emitState([next.messageId], 'dispatching');
      await this.runBeforePrompt();
      if (this.session !== session) {
        // Not sent: requeued while a close may still keep the session, or dropped and settled once.
        this.returnUnsent(next);
        return;
      }
      if (!this.isReadyForPrompt(session)) {
        if (this.queue.pendingDispatch === next) {
          this.queue.items.unshift(next);
          this.queue.pendingDispatch = undefined;
        }
        return;
      }
      if (this.queue.pendingDispatch !== next || (next.expiresAt !== undefined && next.expiresAt <= this.now())) {
        if (this.queue.pendingDispatch === next) await this.queue.drop((item) => item === next, 'expired', true);
        return 'next';
      } else {
        await this.refuseRestartParts(next);
        if (!next.parts.length) { this.queue.pendingDispatch = undefined; return 'next'; }
        this.claimPendingTrace(pending, next.trace);
        this.inputs.reserveTurn(session, owner, pending);
        this.inputs.reserveInput(pending, { messageId: next.messageId, source: next.source });
        rollbackAssignment = await activateLocalCausalInput(this.agentId, next.parts.flatMap(part => part.inputs));
        while ((publication = this.pendingTurnPublication(session, owner))) await publication;
        if (this.queueFreezeCount > 0 || this.queue.pendingDispatch !== next || (next.expiresAt !== undefined && next.expiresAt <= this.now())) {
          preparationDeferred = true;
          const requeued = this.queueFreezeCount > 0 && this.queue.pendingDispatch === next;
          if (requeued) { this.queue.items.unshift(next); this.queue.pendingDispatch = undefined; }
          const rollback = rollbackAssignment;
          rollbackAssignment = undefined;
          try { await rollback(); }
          finally {
            this.releasePending(pending);
            if (requeued) await this.queue.emitState([next.messageId], 'queued');
            else if (this.queue.pendingDispatch === next) await this.queue.drop((item) => item === next, 'expired', true);
          }
          return 'resume';
        }
        if (!session.sendWithReceipt && this.inputs.hasReceiptlessSubmissions()) this.inputs.loseOwnership();
        federation = prepareFederationInputs(this.agentId, next.parts.flatMap(part => part.inputs), 'prompt', submissionSessionId);
        const voiceContext = next.voiceContext?.length ? voiceCallBlocks(next.voiceContext) : [];
        this.queue.pendingDispatch = undefined;
        this.dispatchInFlight = { item: next, session };
        this.queue.armExpiry();
        this.queue.logChange('dispatched', next);
        if (!next.attemptId) next.attemptId = randomUUID();
        attemptId = next.attemptId;
        const inputId = consumptionInputId = randomUUID();
        const beforeInput = next.restartQueue || next.releaseChecks || federation.length ? () => {
          const refused = this.refuseRestartParts(next);
          if (refused) { partRefusalPublication = refused; throw new ChatNonAdmissionError('The connection or permission changed before delivery.', { stage: 'before_write', code: 'before_input_refused', attemptId }); }
          for (const context of federation) context?.beforeDispatch();
        } : undefined;
        const sending = this.inputs.submit(session, [...next.preamble, ...voiceContext, ...coalesceUpdateContent(next.parts.map(part => part.content))], 'prompt', owner, pending, beforeInput,
          () => { dispatchAttempted = true; this.inputs.registerInputReceipt(session, inputId, pending, { messageId: next.messageId, source: next.source }, federation); this.receipts.sending(session, inputId, next.parts.map(part => part.onReceipt)); }, (seen) => { receipt = seen; }, { attemptId, inputId, onHandoffEntered: () => { handoffEntered = true; }, onAcknowledged: () => this.receipts.acknowledged(session, inputId) });
        // submit reaches the transport synchronously or refuses: unattempted, it has already failed.
        if (!dispatchAttempted) await sending;
        onDispatched?.();
        const outcome = await this.sendOrTerminal(session, sending);
        // The driver proved, for this very attempt, that the provider never admitted it: a definite failure (#3103).
        if (outcome && outcome.ok === false && !this.uncertain.has(next) && isChatNonAdmissionError(outcome.error, attemptId)) throw outcome.error;
        if (!outcome || !outcome.ok || this.uncertain.has(next)) {
          // Its session was retired with the send still out, or the transport
          // refused it with nothing to prove the provider never admitted it:
          // its outcome is unknown. Never resent, refused or acknowledged; settled
          // once as 'uncertain' and warned about, then the session goes on (#5187).
          if (this.dispatchInFlight?.item === next) {
            this.dispatchInFlight = undefined;
            this.uncertain.mark(next, session, outcome ? 'send_failed' : 'session_close', undefined, handoffEntered);
          }
          if (outcome) this.uncertain.lateOutcome(session, next, outcome, receipt);
          else void sending.then((delivery) => this.uncertain.lateOutcome(session, next, { ok: true, delivery }, receipt),
            (error: unknown) => this.uncertain.lateOutcome(session, next, { ok: false, error }));
          this.releasePending(pending);
          // The warning first; then the next item, if this session still takes input.
          await this.uncertain.settlementOf(next);
          return this.session === session && !this.recordOf(session).retired ? 'next' : undefined;
        }
        const delivered = outcome.delivery;
        if (delivered === 'prompt') this.receipts.startsTurn(inputId);
        this.inputs.confirmReceiptDelivery(session, inputId, delivered);
        this.inputs.confirmQueuedStart(session, owner, pending, delivered);
        while (this.turnPublication?.session === session && this.turnPublication.owner === owner) await this.turnPublication.done;
        for (const context of federation) context?.accepted(delivered);
        this.inputs.recordAcceptedInput(session, next.messageId, taskIdsOf(next), delivered, pending);
        this.queue.settleParts(next.parts, 'delivered');
        this.queue.recordTransition('delivered', next, this.now());
        accepted = true;
        if (this.session === session) await this.queue.emitState([next.messageId], 'delivered');
      }
    } catch (err) {
      if (preparationDeferred) {
        // telemetry-exempt: the unsent item remains preserved; a failed local rollback is logged without input content.
        appLog('core:chat', 'warn', 'Could not undo deferred queue preparation', { meta: { agentId: this.agentId } });
        return 'resume';
      }
      // Delivered: a later step failed, not the send. The caller handles it as a handler failure.
      if (accepted) throw err;
      if (dispatchAttempted && (this.uncertain.has(next) || attemptId === undefined || !isChatNonAdmissionError(err, attemptId))) {
        // Something failed after the send started, without proof for this attempt that it was never
        // admitted: its outcome is unknown, never a failure (#5187).
        // telemetry-exempt: logged as an unknown outcome, without the error text.
        if (this.dispatchInFlight?.item === next) this.dispatchInFlight = undefined;
        this.uncertain.mark(next, session, 'send_failed', undefined, handoffEntered);
        const attempt = this.recordOf(session).uncertain.get(next);
        if (attempt?.state === 'outstanding') attempt.state = 'unresolvable';
        this.releasePending(pending);
        await this.uncertain.settlementOf(next);
        return this.session === session && !this.recordOf(session).retired ? 'next' : undefined;
      }
      // Nothing reached the transport, or the driver proved this very attempt was never admitted: a definite non-delivery.
      if (partRefusalPublication && isChatNonAdmissionError(err, attemptId)) {
        if (consumptionInputId) { this.inputs.forgetInput(session, consumptionInputId); this.receipts.forget(consumptionInputId); }
        for (const context of federation) context?.notSubmitted();
        await rollbackAssignment?.();
        this.releasePending(pending);
        await partRefusalPublication;
        if (this.session === session && next.parts.length) { this.queue.items.unshift(next); await this.queue.emitState([next.messageId], 'queued'); }
        return this.session === session ? 'next' : undefined;
      }
      const unsentElsewhere = this.session !== session;
      if (unsentElsewhere) this.returnUnsent(next);
      else {
        // Like a failed plain send, this one message fails and the session stays (#3103).
        // telemetry-exempt: the user sees the notice; logged locally with the reason.
        this.queue.logChange('dropped', next, 'send_failed');
        this.queue.settleParts(next.parts, 'dropped');
      }
      if (consumptionInputId) { this.inputs.forgetInput(session, consumptionInputId); this.receipts.forget(consumptionInputId); }
      for (const context of federation) context?.notSubmitted();
      await rollbackAssignment?.();
      this.releasePending(pending);
      if (unsentElsewhere || this.session !== session) return;
      if (next.voiceContext) this.voiceTranscript.restore(next.voiceContext);
      // telemetry-exempt: shown to the user as a notice below.
      await this.queue.emitState([next.messageId], 'failed');
      const reason = errorText(err);
      await this.emit({ type: 'notice', data: { level: 'warn', code: 'queued_send_failed', message: `A queued message could not be sent: ${reason}` } });
      return 'next';
    } finally {
      if (this.queue.pendingDispatch === next) this.queue.pendingDispatch = undefined;
      if (this.dispatchInFlight?.item === next) this.dispatchInFlight = undefined;
      record.sendingQueued = false;
      this.queue.armExpiry();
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
    this.flushPendingChunk();
    this.retireRuntime();
    this.turnPublication?.release();
    this.detailsRecorder = undefined;
    this.displayRunId = undefined;
    const session = this.session;
    this.retireSession(session, 'session_close', 'fallback');
    const returned = this.returnRestoredRestartQueue() ?? this.restartCustody;
    this.queue.discard('session_close', 'fallback');
    this.inFlightTools.clear();
    this.toolCallTurns.clear();
    this.clearIdleTimer();
    this.asks.settleAll();
    this.session = undefined;
    if (session) {
      await this.uncertain.settled();
      await this.emit({ type: 'session_ended', data: { reason: 'fallback', message: 'Chat start failed; using the Terminal view' } });
      await this.drainEmitChain();
      await session.close().catch((): void => undefined);
    }
    return returned;
  }

  async stop(opts: { throwOnFailure?: boolean; beforeStop?: () => void } = {}): Promise<void> {
    if (this.preservingQueue) assertAgentTransitionAccess(this.agentId);
    // A failed Clear can return the driver to us. Wait outside the shared stop:
    // a refusal must neither retire that driver nor poison another caller's stop.
    if (opts.beforeStop) {
      while (this.closingForClear) await this.closingForClear;
      if (this.preservingQueue) assertAgentTransitionAccess(this.agentId);
      opts.beforeStop();
    }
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
    // A successful close must not report preserved input as dropped. Keep
    // the original objects available until close commits, even on refusal.
    const transferred = this.preservingQueue ? this.queue.items.splice(0) : [];
    this.stopRequested = true;
    this.stopping = true;
    this.flushPendingChunk();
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
        if (!this.ended) {
          this.queue.items.unshift(...transferred);
          this.keepAfterFailedClose(session, recorder);
        }
        throw err;
      }
    }
    this.queue.handedOver(transferred);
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
    if (this.asks.hasOpenQuestions() || this.asks.hasUnsettledPermissions()) return [];
    return this.voiceTranscript.take();
  }

  /** Hold transport admission and expiry while recovery or its caller owns request bookkeeping. */
  setRecoveryHold(held: boolean): void {
    if (held && this.preservingQueue) return;
    if (held) { this.clearIdleTimer(); if (!this.recoveryFreeze) { this.restartRefusalNotified = false; for (const item of this.queue.held()) item.releaseChecks = true; this.recoveryFreeze = this.freezeQueueForStop(); } }
    else {
      if (this.restoredRestartCustody) {
        const held = restartQueues.get(this.restoredRestartCustody);
        if (held?.target === this) held.items.splice(0, held.items.length, ...this.queue.held());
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
    if (this.preservingQueue) throw new Error('The queue is frozen for preservation.');
    if (this.restartCustody) return this.restartCustody;
    if (this.restoredRestartCustody) { const held = restartQueues.get(this.restoredRestartCustody); if (held) held.hadOriginInput ||= this.inputs.hadOriginInput; return this.restoredRestartCustody; }
    if (this.takingRestartQueue || this.swapping || this.stopping || this.ended || this.failing) throw new Error('The chat session cannot transfer its queue during another lifecycle operation.');
    const hadRecoveryHold = this.recoveryFreeze !== undefined;
    const check = (afterPublication = false) => {
      options.assertAuthorized?.();
      if (this.ended || this.swapping || this.stopping || this.failing) throw new Error('The original chat session changed.');
      if (options.automatic && (this.asks.hasUnsettledPermissions() || this.asks.hasOpenQuestions()
        || afterPublication && (this.turnId !== undefined || this.inFlightTools.size > 0
          || !options.allowStalledPending && (this.queue.pendingDispatch || this.dispatchInFlight || this.inputs.pendingCount > 0 || this.draining
            || this.session && (this.recordOf(this.session).accepted.inputs.size > 0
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
      const preparing = this.queue.pendingDispatch;
      const preparationDone = preparing && old ? this.recordOf(old).drainDone : undefined;
      const items = this.queue.held();
      const markedForRestart = new Set(items.filter(item => !item.restartQueue));
      for (const item of items) item.restartQueue = true;
      this.queue.empty();
      const unknownMessageIds = new Set<string>();
      const unknownTaskIds = new Set<string>();
      const unsent = [...this.directPreparations.values()].filter(preparation => preparation.session === old);
      if (old) for (const [messageId, accepted] of this.recordOf(old).accepted.inputs) {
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
        for (const id of taskIdsOf(inFlight.item)) unknownTaskIds.add(id);
      }
      const entry: RestartQueueEntry = { agentId: this.agentId, source: this, items, exitConfirmed: this.getRestartSourceFacts().exitProven, withdrawnApprovalCount: 0, markedForRestart, hadOriginInput: this.inputs.hadOriginInput };
      const custody = this.holdRestartQueue(entry, {
        unknownMessageIds, unknownTaskIds,
        provenUnsentMessageIds: unsent.map(preparation => preparation.messageId),
        provenUnsentTaskIds: unsent.flatMap(preparation => preparation.taskId ? [preparation.taskId] : []),
      });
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
    if (this.ended || this.session || this.receivedInput || this.queue.items.length || this.queue.pendingDispatch) throw new Error('Restore the queue before the replacement chat starts.');
    this.setRecoveryHold(true);
    held.target = this;
    this.restoredRestartCustody = custody;
    this.queue.items.push(...held.items);
    // Preserve every captured input and queue option; there is no re-send or
    // reconstructed authority from a display snapshot.
  }

  ownsRestartQueue(custody: ChatRestartCustody): boolean {
    const held = restartQueues.get(custody);
    const current = this.queue.held();
    return !this.ended && !held?.ended && !!this.recoveryFreeze && held?.target === this
      && !this.dispatchInFlight && held.items.every((item, index) => current[index] === item);
  }

  private returnRestoredRestartQueue(): ChatRestartCustody | undefined {
    const custody = this.restoredRestartCustody;
    if (!custody || !this.recoveryFreeze) return;
    const held = restartQueues.get(custody);
    const current = this.queue.held();
    if (held?.target !== this || this.dispatchInFlight || !held.items.every((item, index) => current[index] === item)) throw new Error('The held queue cannot be reclaimed after provider dispatch.');
    held.items.splice(0, held.items.length, ...current);
    held.target = undefined;
    this.queue.empty();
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
    const items = held.target ? this.queue.held() : [...held.items];
    const result = Object.freeze({ notSentMessageIds: Object.freeze(items.flatMap(item => item.parts.map(part => part.messageId))),
      notSentTaskIds: Object.freeze([...new Set(items.flatMap(taskIdsOf))]) });
    held.hadOriginInput ||= this.inputs.hadOriginInput;
    held.ended = result;
    held.endedBy = this;
    held.items.length = 0;
    if (held.target === this) { this.queue.empty(); this.restoredRestartCustody = undefined; this.returnedRestartCustody = custody; held.target = undefined; }
    for (const item of items) this.queue.settleUnsent(item.parts);
    try { await this.queue.emitState([...result.notSentMessageIds], 'failed'); }
    catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ appLog('core:chat', 'warn', 'Could not record an ended held queue'); }
    return result;
  }

  restoreTakenQueueAfterRestartDecline(custody: ChatRestartCustody): void {
    const held = restartQueues.get(custody);
    if (!held || held.source !== this || held.target || held.exitConfirmed || !this.recoveryFreeze || this.ended || !this.session) throw new Error('The held queue cannot return to this live runtime.');
    for (const item of held.items) { if (held.markedForRestart?.has(item)) delete item.restartQueue; item.releaseChecks = true; }
    this.queue.items.unshift(...held.items);
    this.restartCustody = undefined;
    restartQueues.delete(custody);
  }

  getRestartNoticeSnapshot(): { turnLive: boolean; lastRealProgressAt: number | null; toolOrHelperRunning: boolean; personVisibleRequestWaiting: boolean; messagesWaiting: number } {
    const evidence = this.detailsRecorder?.read(this.now());
    const waiting = new Set(this.queue.held().map(item => item.messageId));
    for (const id of this.restartCustody?.restoredMessageIds ?? []) waiting.add(id);
    const session = this.session;
    if (session) {
      for (const attempt of this.directDispatches.values()) if (attempt.session === session) waiting.add(attempt.messageId);
      for (const preparation of this.directPreparations.values()) if (preparation.session === session) waiting.add(preparation.messageId);
      if (this.dispatchInFlight?.session === session) waiting.add(this.dispatchInFlight.item.messageId);
      for (const [id, input] of this.recordOf(session).accepted.inputs) if (!input.waitTurnId) waiting.add(id);
      for (const id of this.inputs.waitingMessageIds()) waiting.add(id);
    }
    return {
      turnLive: this.turnId !== undefined,
      lastRealProgressAt: this.lastRealProgressAt,
      toolOrHelperRunning: this.inFlightTools.size > 0 || !!evidence?.values.subagents?.some(agent => agent.status === 'running') || (evidence?.omitted.subagents ?? 0) > 0,
      personVisibleRequestWaiting: this.asks.hasUnroutedQuestions() || this.asks.hasUnsettledPermissions(),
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

  /** Register a held queue and return its receipt. The lists are kept as they are now; the rest reads the entry as it changes. */
  private holdRestartQueue(entry: RestartQueueEntry, ids: Record<'unknownMessageIds' | 'unknownTaskIds' | 'provenUnsentMessageIds' | 'provenUnsentTaskIds', Iterable<string>>): ChatRestartCustody {
    const once = (list: Iterable<string>) => Object.freeze([...new Set(list)]);
    // Once the receipt is let go, the entry's own items speak for it, not the runtime that took them.
    const currentItems = (): QueuedMessage[] => restartQueues.get(custody)?.target?.queue.held() ?? entry.items;
    const custody: ChatRestartCustody = Object.freeze({
      get hadOriginInput() { return restartHadOriginInput(entry); },
      get restoredMessageIds() { return Object.freeze(currentItems().map(item => item.messageId)); },
      get restoredTaskIds() { return once(currentItems().flatMap(taskIdsOf)); },
      unknownMessageIds: once(ids.unknownMessageIds),
      unknownTaskIds: once(ids.unknownTaskIds),
      provenUnsentMessageIds: once(ids.provenUnsentMessageIds),
      provenUnsentTaskIds: once(ids.provenUnsentTaskIds),
      get withdrawnApprovalCount() { return restartWithdrawalCount(entry); },
    });
    restartQueues.set(custody, entry);
    return custody;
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
    const custody = this.holdRestartQueue({ agentId: this.agentId, source: this, items, exitConfirmed: false, withdrawnApprovalCount: 0, parts }, {
      unknownMessageIds: custodies.flatMap(part => [...part.unknownMessageIds]),
      unknownTaskIds: custodies.flatMap(part => [...part.unknownTaskIds]),
      provenUnsentMessageIds: custodies.flatMap(part => [...(part.provenUnsentMessageIds ?? [])]),
      provenUnsentTaskIds: custodies.flatMap(part => [...(part.provenUnsentTaskIds ?? [])]),
    });
    for (const part of parts) part.combined = true;
    return custody;
  }

  /** Restart waits until the old process has exited. No ordinary stop behavior changes. */
  async stopForRestart(): Promise<{ exitConfirmed: boolean }> {
    if (this.preservingQueue) throw new Error('The queue is frozen for preservation.');
    this.setRecoveryHold(true);
    this.flushPendingChunk();
    if (this.getRestartSourceFacts().exitProven) {
      noteDispatcherProcessStopped(this.agentId);
      if (!this.ended) this.recordRestartWithdrawals(this.pendingRestartWithdrawals());
      const session = this.session;
      this.session = undefined;
      if (session) this.recordOf(session).stoppedForRestart = true;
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
    this.recordOf(session).stoppedForRestart = true;
    this.retireSession(session, 'session_close', 'stopped');
    try {
      const result = await session.stopForRestart();
      if (!result.exitConfirmed) {
        if (wasCurrent) this.takeBackSession(session);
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
      if (wasCurrent) this.takeBackSession(session);
      throw error;
    } finally { this.stopping = false; }
  }

  private pendingRestartWithdrawals(): number {
    const { permissions, questions } = this.asks.pendingIds();
    return permissions.length + questions.length;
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
    if (this.preservingQueue) throw new Error('The queue is frozen for preservation.');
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
    this.flushPendingChunk();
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
        const closed = deferred();
        this.closingForClear = closed.promise;
        try { await old.close(); }
        catch (err) {
          // As after a failed stop: its uncertain sends stay settled, and it is held if nothing reads it.
          if (!this.ended) this.takeBackSession(old);
          appLog('core:chat', 'warn', 'Driver close failed during clear', {
            meta: { driver: this.opts.driverId, result: 'close_failed' },
          });
          throw err;
        } finally {
          this.closingForClear = undefined;
          closed.resolve();
        }
      }
      oldClosed = true;
      // The old session is gone for good: waiters on its boundary now fail as a changed session.
      this.turnPublication?.release();
      this.asks.settleAll();
      this.queue.discard('clearContext');
      // A new conversation starts without the old call's talk, including any a dropped queued message gave back.
      this.voiceTranscript.clear();
      this.pendingTrace = undefined;
      this.submissionOwner = Symbol();
      if (this.turnId !== undefined || isChatAgentMidTurn(this.state)) this.opts.onTurnCutOff?.();
      this.forgetTurns();
      this.inputs.forgetHistory();
      this.turnTrace = undefined;
      check?.();
      if (assertAuthorized && this.session !== undefined) throw new Error('The original chat session changed.');
      // Finish queued writes, and uncertain settlements, under the old id before starting its replacement.
      await this.uncertain.settled();
      await this.drainEmitChain();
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
      this.opts.onContextCleared?.();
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
        await this.end('error', 1, errorText(err));
      }
      throw err;
    } finally {
      this.swapping = false;
      if (!oldClosed && this.isEligibleForIdleTimer(this.session)) this.armIdleTimer();
    }
  }

  async compact(assertAuthorized?: () => void): Promise<void> {
    const original = assertAuthorized ? this.requireSession() : undefined;
    return runAgentWork(this.agentId, async () => {
      assertAuthorized?.();
      if (original && this.session !== original) throw new Error('The original chat session changed.');
      const session = original ?? this.requireSession();
      const release = recordManualCompactionTrigger(this.agentId, this.sessionId);
      try {
        await session.compact();
      } catch (error) {
        release?.();
        throw error;
      }
    });
  }

  // Approvals and questions: chat-asks.ts.

  /** Copies of live pending cards only, bound to the live runtime session. */
  getPendingAsks(): ChatPendingAsksSnapshot | undefined {
    if (this.ended || !this.session) return undefined;
    return structuredClone({ runId: this.requestRunId, sessionId: this.sessionId, ...this.asks.pendingCards() });
  }

  listPendingPermissions(): PendingPermissionRequest[] {
    return this.asks.listPendingPermissions();
  }

  getPendingPermissionOptions(requestId: string): readonly PermissionOption[] | undefined {
    return this.asks.getPendingPermissionOptions(requestId);
  }

  /** `answeredBy` is 'voice' only from voice-approval-gate.ts, and 'mode' only from ChatAsks.denyUnattended. */
  respondPermission(requestId: string, optionId: string, extras?: PermissionResponseExtras, answeredBy: 'user' | 'voice' | 'mode' = 'user'): Promise<void> {
    return this.asks.respondPermission(requestId, optionId, extras, answeredBy);
  }

  getPermissionReasonText(requestId: string): string | undefined {
    return this.asks.getPermissionReasonText(requestId);
  }

  answerQuestion(requestId: string, answers: ChatQuestionAnswers): Promise<void> {
    return this.asks.answerQuestion(requestId, answers);
  }

  hasPendingQuestion(requestId: string): boolean {
    return this.asks.hasPendingQuestion(requestId);
  }

  escalateQuestion(requestId: string, notice: string): Promise<boolean> {
    return this.asks.escalateQuestion(requestId, notice);
  }

  async setLevel(level: PermissionLevel): Promise<void> {
    const session = this.requireSession();
    this.flushPendingChunk();
    // Helpers' ceiling (#2228): take a lowering at once, a raise only once
    // the driver accepted it, so the record never runs above the agent.
    // setLevel is the user's choice (chat level menu, Annex), the only thing
    // allowed to lift the record above the spawn cap.
    this.recordLevel(level, 'lower');
    const inEffect = (await session.setLevel(level)) || level;
    // It was the old session's level: a new one runs at its own (/clear).
    if (this.session !== session) return;
    this.flushPendingChunk();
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

  private recordModel(model: string | null | undefined): void {
    this.liveModel = normalizeLiveModel(model);
    agentRegistry.setModel?.(this.agentId, this.liveModel);
  }

  async setModel(modelId: string, effort?: string | null): Promise<ChatModelSwitchResult> {
    return this.requireSession().setModel(modelId, effort);
  }

  /** Effort alone, for a session with no model choice; refused by drivers that change effort only with a model. */
  async setEffort(effort: string | null): Promise<void> {
    const session = this.requireSession();
    if (!session.setEffort) throw new Error('This agent changes effort only together with its model');
    await session.setEffort(effort);
  }

  async readTranscript(opts?: { tail?: number; afterSeq?: number; passive?: boolean }): Promise<RuntimeTranscriptSlice> {
    await this.drainEmitChain();
    const events = opts?.passive ? await readPassiveChatTranscript(this.agentId, this.sessionId, opts.tail ?? 2001) : await readChatTranscript(this.agentId, {
      sessionId: this.sessionId,
      afterSeq: opts?.afterSeq,
      tail: opts?.tail,
    });
    return { kind: 'chat', events, lastSeq: events.length ? events[events.length - 1].seq : undefined };
  }

  /** `readTranscript()` cut to a chat page (#4449): the same session, after the same pending writes. */
  async readTranscriptPage(opts: Omit<RuntimeTranscriptPageOptions, 'sessionId'>): Promise<RuntimeTranscriptPage> {
    await this.drainEmitChain();
    return readChatTranscriptPage(this.agentId, { ...opts, sessionId: this.sessionId });
  }

  async readSessionFold(): Promise<ChatSessionFold> {
    await this.drainEmitChain();
    return readChatSessionFold(this.agentId, this.sessionId);
  }

  /** What `findFullEvent(readTranscript().events, sessionId, seq)` finds, from only the blocks that can hold it (#4449). */
  async readTranscriptEvent(sessionId: string, seq: number): Promise<ChatEvent | undefined> {
    await this.drainEmitChain();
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
    if (state === 'idle' && (this.turnId !== undefined || this.asks.hasUnsettledPermissions() || this.asks.hasUnroutedQuestions())) return;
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

  private clearChunkFlushTimer(): void {
    if (this.chunkFlushTimer !== undefined) {
      clearTimeout(this.chunkFlushTimer);
      this.chunkFlushTimer = undefined;
    }
  }

  private canMergeChunk(
    pending: PendingChunk,
    draft: StreamingChunkDraft,
    origin: ChatDriverSession | undefined,
    sessionId: string,
    displayRecorder: ChatDetailsRecorder | undefined,
    displayRunId: string | undefined,
    traceContext: ChatTraceContext | undefined,
  ): boolean {
    return pending.type === draft.type
      && pending.turnId === draft.turnId
      && pending.messageId === draft.data.messageId
      && pending.subagentId === draft.data.subagentId
      && pending.origin === origin
      && pending.sessionId === sessionId
      && pending.displayRecorder === displayRecorder
      && pending.displayRunId === displayRunId
      && pending.traceContext === traceContext;
  }

  private flushPendingChunk(): Promise<void> {
    this.clearChunkFlushTimer();
    const pending = this.pendingChunk;
    if (!pending) return Promise.resolve();
    this.pendingChunk = undefined;
    const mergedDraft: StreamingChunkDraft = {
      type: pending.type,
      ...(pending.turnId !== undefined ? { turnId: pending.turnId } : {}),
      data: {
        messageId: pending.messageId,
        text: pending.texts.length === 1 ? pending.texts[0] : pending.texts.join(''),
        ...(pending.subagentId !== undefined ? { subagentId: pending.subagentId } : {}),
      },
    };
    return this.enqueueEmit(mergedDraft, pending.origin, pending.displayRecorder, pending.displayRunId, pending.traceContext);
  }

  private async drainEmitChain(): Promise<void> {
    this.flushPendingChunk();
    await this.emitChain;
  }

  private emit(draft: ChatEventDraft, origin?: ChatDriverSession): Promise<void> {
    draft = this.telemetryExportDisplay.project(draft);
    if (draft.type === 'user_message') {
      // Model-only transcript parts must stay out of live events, persisted
      // history and queued bubbles, even when supplied by an injection caller.
      const content = draft.data.content.filter((b) => b.type !== 'text' || !b.contextOnly);
      if (draft.data.content.length > 0 && content.length === 0) return this.emitChain;
      if (content.length !== draft.data.content.length) draft = { ...draft, data: { ...draft.data, content } };
    }
    this.noteActivity(this.now());
    // Plumbing between agents that share an identity (#3036): never in the transcript, a window or a phone.
    if (draft.type === 'tool_call' && isConcealedTool(this.agentId, draft.data.toolName)) {
      this.concealedToolCalls.add(draft.data.toolCallId);
      return this.emitChain;
    }
    if (draft.type === 'tool_call_update' && this.concealedToolCalls.has(draft.data.toolCallId)) return this.emitChain;
    const displayRecorder = this.detailsRecorder, displayRunId = this.displayRunId;
    const traceContext = draft.type === 'user_message'
      ? captureChatTrace(currentRequestTraceparent()) : this.turnTrace;
    if (this.chunkCoalesceMs > 0 && isCoalesceableChunk(draft)) {
      const sessionId = this.sessionId;
      if (this.pendingChunk && this.canMergeChunk(this.pendingChunk, draft, origin, sessionId, displayRecorder, displayRunId, traceContext)) {
        this.pendingChunk.texts.push(draft.data.text);
        return Promise.resolve();
      }
      const flushed = this.flushPendingChunk();
      this.pendingChunk = {
        type: draft.type,
        turnId: draft.turnId,
        messageId: draft.data.messageId,
        subagentId: draft.data.subagentId,
        texts: [draft.data.text],
        origin,
        sessionId,
        displayRecorder,
        displayRunId,
        traceContext,
      };
      this.chunkFlushTimer = setTimeout(() => {
        this.chunkFlushTimer = undefined;
        void this.flushPendingChunk().catch((): void => undefined);
      }, this.chunkCoalesceMs);
      this.chunkFlushTimer.unref?.();
      return flushed;
    }
    this.flushPendingChunk();
    return this.enqueueEmit(draft, origin, displayRecorder, displayRunId, traceContext);
  }

  private enqueueEmit(
    draft: ChatEventDraft,
    origin: ChatDriverSession | undefined,
    displayRecorder: ChatDetailsRecorder | undefined,
    displayRunId: string | undefined,
    traceContext: ChatTraceContext | undefined,
  ): Promise<void> {
    const next = this.emitChain.then(async () => {
      const sessionId = this.sessionId;
      const prepared = await this.media.apply(draft).catch((err: unknown) => {
        // Never lose the event: write it without its images instead.
        logFailure('core:chat', 'Chat media step failed', err, { agentId: this.agentId });
        return this.media.withoutMedia(draft);
      });
      if (!prepared) return;
      draft = prepared.type === 'user_message' && prepared.data.content.some(block => block.type === 'file')
        ? await withSentFileAttachments(this.agentId, sessionId, prepared) : prepared;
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
      this.noteActivity(event.ts);
      if (event.type === 'queue_state') this.publishedQueueState = { queuedMessageIds: [...event.data.queuedMessageIds], queueStateSeq: event.seq };
      this.noteControlEvent(event);
      try {
        await appendChatEvent(event);
      } catch (err) { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */
        logFailure('core:chat', 'Transcript append failed', err, { agentId: this.agentId }, 'error');
      }
      appendAnnexChatTail(this, event);
      stampChatTrace(event, traceContext);
      // A separate bounded allowlist observes committed normalized events; no
      // transcript load, prompts, tool arguments or provider/config probes.
      try {
        if (event.type === 'session_state' && event.data.state === 'error' || event.type === 'error' && event.data.fatal) this.detailsRecorder = undefined;
        if (this.detailsRecorder === displayRecorder && this.displayRunId === displayRunId) displayRecorder?.observe(event);
      } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ /* Passive display must never change event delivery or runtime behavior. */ this.detailsRecorder = undefined; }
      publishChatEvent(event);
      for (const listener of this.eventListeners) {
        try { listener(event); } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ /* consumers must not break the runtime */ }
      }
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
    this.flushPendingChunk();
    const session = this.session;
    this.session = undefined;
    this.retireSession(session, 'session_close', 'idle_timeout');
    this.sleptAfterMs = ms;
    await this.emit({ type: 'notice', data: { level: 'info', code: 'idle_sleep', message: `Slept after ${formatIdle(ms)} idle.` } });
    if (session) await session.close().catch((): void => undefined);
    await this.end('idle_timeout', 0, undefined, session?.hasExited?.() === true);
  }

}

/** Events that set what the composer offers: see getSessionControlEvents. */
const CONTROL_EVENT_TYPES: ReadonlySet<ChatEvent['type']> = new Set(['session_started', 'session_info', 'mode_changed', 'model_changed', 'commands_available']);

type StreamingChunkDraft = Extract<ChatEventDraft, { type: 'agent_message_chunk' | 'agent_thought_chunk' }>;

interface PendingChunk {
  type: StreamingChunkDraft['type'];
  turnId: string | undefined;
  messageId: string;
  subagentId: string | undefined;
  texts: string[];
  origin: ChatDriverSession | undefined;
  sessionId: string;
  displayRecorder: ChatDetailsRecorder | undefined;
  displayRunId: string | undefined;
  traceContext: ChatTraceContext | undefined;
}

function isCoalesceableChunk(draft: ChatEventDraft): draft is StreamingChunkDraft {
  return (draft.type === 'agent_message_chunk' || draft.type === 'agent_thought_chunk')
    && typeof draft.data.messageId === 'string'
    && draft.data.messageId.length > 0
    && typeof draft.data.text === 'string';
}

function normalizeLiveModel(model: string | null | undefined): string | null {
  if (typeof model !== 'string') return null;
  const trimmed = model.trim();
  return trimmed && trimmed.toLowerCase() !== 'default' ? trimmed : null;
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
