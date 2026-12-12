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
import { captureFederationInputs, federationTurnInputs, federationAncestryKnown, markFederationInputOwnershipUnknown, prepareFederationInput, prepareFederationInputs } from '../dispatcher-federation-context';
import type { FederatedRequest } from '../../../shared/dispatcher-federation-requests';
import { ACCESS_LEVELS as FIVE_LEVELS } from '../../../shared/agent-access';
import { randomUUID } from 'crypto';
import {
  CHAT_CONTRACT_VERSION,
  coalesceUpdateContent,
  type AgentRuntime,
  type ChatCapabilities,
  type ChatDriverId,
  type ChatMcpServer,
  type ChatPendingWorkDiagnostic,
  type ChatProviderInventory,
  type ProviderSessionReport,
  type ChatDriverSession,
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
  type RuntimeTranscriptSlice,
  type SessionEndReason,
} from '../../../shared/chat';
import type { RuntimeTranscriptPage, RuntimeTranscriptPageOptions } from '../../../shared/chat/runtime';
import { appendChatEvent, readChatTranscript, readChatTranscriptEvent, readChatTranscriptPage } from './chat-transcript';
import { emitLocalQueueTransition } from '../scribe/queue-telemetry';
import { readPassiveChatTranscript } from './passive-chat-transcript';
import { ChatDetailsRecorder } from './chat-details-evidence';
import { currentRequestTraceparent } from '../../telemetry/facade';
import { captureChatTrace, stampChatTrace, type ChatTraceContext } from '../../telemetry/chat-trace-context';
import { publishChatEvent } from './chat-event-bus';
import * as permissionQueue from '../annex-permission-queue';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { IPC } from '../../../shared/ipc-channels';
import { appLog } from '../log-service';
import { ChatMediaPolicy } from './chat-media';
import { withSentFileAttachments } from './chat-sent-files';
import { isConcealedTool } from './concealed-tools';
import { agentRegistry } from '../agent-registry';
import { fiveLevelOf, launchAccessForChatLevel } from '../../../shared/orchestration-policy';
import { agentWorkOpen, assertAgentWorkOpen, runAgentWork, whenAgentWorkOpen } from '../launch-gate';
import { isSlashMessage, takesVoiceTranscript, VoiceCallContextQueue, voiceCallBlocks, type VoiceCallContext } from './voice-call-transcript';

export const DEFAULT_CHAT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/** "30 min", "1 h", "4 h", "90 min" for an idle timeout. */
export function formatIdle(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} h`;
  return `${Math.max(1, minutes)} min`;
}
/** Longest a pre-prompt hook (checkpoint) may delay a prompt. */
const BEFORE_PROMPT_TIMEOUT_MS = 5000;
/** Chat permission requests wait for the user; the queue entry only needs to outlive them. */
const CHAT_PERMISSION_QUEUE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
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

/**
 * A message held for the next turn (client-side queue). Consecutive MCP
 * messages share one item (#2414): `messageId` is the first one's, and
 * `parts` holds each message's content, in order.
 */
interface QueuedMessage {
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
  readonly agentId: string;

  private session: ChatDriverSession | undefined;
  private sessionId: string;
  private seq: number;
  private state: ChatSessionState = 'starting';
  private receivedInput = false;
  /** Non-zero while stop preservation holds a freeze over client-queue mutations (#4765). */
  private queueFreezeCount = 0;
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
  /** Queued item whose submit() call is currently in flight (transferred out of pendingDispatch). */
  private inFlightDispatch: QueuedMessage | undefined;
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
  /** drainQueue is sending the next queued item: the turn it starts hasn't begun yet. */
  private draining = false;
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
    observed: Set<string>;
    pending: Map<symbol, string>;
  }>();
  private readonly permissions = new Map<string, PendingPermission>();
  /**
   * What the CLI asked, recorded before the request is published (listeners
   * may read it at once) and dropped when it settles. Read-only copies go out
   * through listPendingPermissions.
   */
  private readonly permissionRequests = new Map<string, PendingPermissionRequest>();
  private resumingQueue = false;
  /** Questions awaiting an answer, so a late or duplicate answer is ignored. */
  private readonly questions = new Set<string>();
  /** Turn ownership of open questions so turn_ended retires only turn-owned waits (#5261). */
  private readonly questionTurns = new Map<string, string | undefined>();
  /** Open questions that went to the parent orchestrator rather than the user, as asked. */
  private readonly routedQuestions = new Map<string, ChatEventDataMap['question']>();
  /** Voice call talk the agent never received, for the next person's message. In memory only. */
  private readonly voiceTranscript = new VoiceCallContextQueue();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastActivityAt: number | null = null;
  private sleptAfterMs: number | undefined;
  private ended = false;
  /** Latched once stop() has been requested so callers never fall back to PTY after explicit stop. */
  private stopRequested = false;
  /** Active stop in flight; cleared if strict close fails and the live session remains attached. */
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
    await this.openSession(this.opts.resumeNativeSessionId);
    if (mission && (typeof mission !== 'string' || mission.trim() !== '')) {
      await this.sendMessage(mission, { source: 'mission', delivery: 'prompt', ...(routed && { routed }), ...(this.opts.beforeInput && { beforeInput: this.opts.beforeInput }) });
    }
  }

  /** True once stop() has been called, even if the session never opened. */
  get wasStopped(): boolean {
    return this.stopRequested;
  }

  private async openSession(resumeNativeSessionId: string | undefined, assertAuthorized?: () => void): Promise<void> {
    let expected = this.session;
    const check = assertAuthorized && (() => {
      assertAuthorized();
      if (this.ended || this.session !== expected) throw new Error('The original chat session changed.');
    });
    check?.();
    // A new driver session never echoes answers given in the old one.
    this.answeredHere.clear();
    this.closedInFlight.clear();
    await this.setState('starting');
    check?.();
    // A new session (start, /clear) runs at the spawn level, whatever the
    // old one was set to: record it for the helper ceiling (#2228), and drop
    // the user's level from the old session.
    this.recordLevel(this.opts.level, 'lower');
    // The old session's report never speaks for the new one. Cleared before the start: a provider can report during it.
    this.providerInventory = undefined;
    this.mcpHandshakes = undefined;
    this.displayRunId = randomUUID();
    this.detailsRecorder = new ChatDetailsRecorder(this.displayRunId);
    const session = await this.startDriverSession(resumeNativeSessionId, check);
    try { check?.(); }
    catch (error) {
      void session.close().catch((): void => undefined);
      throw error;
    }
    this.session = session;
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
    const pending = this.opts.startSession(resumeNativeSessionId, opening.signal, assertAuthorized);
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
            catch (error) {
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
    try {
      for await (const incoming of session.events) {
        if (this.closingForClear) await this.closingForClear;
        if (this.session !== session) break;
        // The runtime wrote this run's session_started; a driver's own start
        // carries facts learned at its handshake, written as session_info.
        const draft = incoming.type === 'session_started' ? startFacts(incoming.data) : incoming;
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
          if (this.closingForClear) await this.closingForClear;
          if (this.session !== session) break;
          await this.emit(draft);
          if (this.closingForClear) await this.closingForClear;
          if (this.session !== session) break;
          await this.afterEvent(draft, publication?.release);
        } finally { publication?.release(); }
      }
    } catch (err) {
      if (this.closingForClear) await this.closingForClear;
      if (this.session === session) {
        await this.emit({
          type: 'error',
          data: { code: 'driver_stream_failed', message: err instanceof Error ? err.message : String(err), fatal: true },
        });
        // Don't leave the CLI running behind a session we're about to end.
        await session.close().catch((): void => undefined);
      }
    }
    // The stream ends when the CLI process exits. A replaced session (clearContext) is not an end.
    // A crash (the driver's 'error') ends as one, with the CLI's exit code.
    if (this.closingForClear) await this.closingForClear;
    if (this.session === session && !this.ended) {
      this.session = undefined;
      const crashed = reported?.reason === 'error';
      await this.end(crashed ? 'error' : 'process_exit', crashed ? reported?.exitCode : reported?.exitCode ?? 0, reported?.message);
    }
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
      if (this.queued.length > 0) await this.drainQueue();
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
    await this.emit(draft);
  }

  private toolCallKey(toolCallId: string, subagentId?: string): string {
    return JSON.stringify([subagentId ?? null, toolCallId]);
  }

  private correlatedToolTurn(toolCallId?: string, subagentId?: string): string | undefined {
    if (!toolCallId || !this.turnId) return undefined;
    const turn = this.toolCallTurns.get(this.toolCallKey(toolCallId, subagentId));
    return turn && turn === this.turnId ? turn : undefined;
  }

  private async observe(draft: ChatEventDraft): Promise<void> {
    switch (draft.type) {
      case 'turn_started': {
        this.observedTurnStarts++;
        this.receivedInput = true;
        const started: symbol[] = [];
        if (this.session?.sendWithReceipt) {
          const submissions = this.submissionsFor(this.session);
          const nativeId = draft.data.nativeTurnId;
          submissions.active = nativeId;
          if (nativeId) {
            if (submissions.inFlight) submissions.observed.add(nativeId);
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
          const queued = draft.data.trigger === 'queued' && (this.capabilities ?? this.session?.capabilities)?.queue === 'native'
            ? submitted.find((token) => this.receiptlessQueuedStarts.has(token)) : undefined;
          // These slots account for observed progress and release admission
          // holds. Queue order/freshness do not identify a message's owner.
          const fresh = submitted.find((token) => this.receiptlessStarts.has(token));
          const pending = queued ?? fresh ?? submitted[0];
          this.receiptlessStarts.clear();
          if (pending) {
            this.pendingTurns.delete(pending);
            this.receiptlessSubmissions.delete(pending);
            this.receiptlessQueuedStarts.delete(pending);
            if (!this.receiptlessOwnershipUnknown && submitted.length === 1) started.push(pending);
            else this.reservedInputs.delete(pending);
          }
        }
        this.turnTrace = !this.session?.sendWithReceipt && (this.receiptlessOwnershipUnknown || draft.data.trigger === 'system')
          ? undefined : this.pendingTrace;
        this.pendingTrace = undefined;
        this.pendingTraceAssigned = false;
        this.pendingTraceOwner = undefined;
        this.turnId = draft.turnId ?? this.newId();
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
        break;
      }
      case 'permission_request': {
        const ownerTurn = draft.turnId ?? this.correlatedToolTurn(draft.data.toolCallId, draft.data.subagentId);
        if (ownerTurn && !draft.turnId) draft.turnId = ownerTurn;
        this.recordPermissionRequest(draft.data, ownerTurn);
        break;
      }
      case 'permission_resolved':
        if (!draft.turnId) {
          const ownerTurn = this.permissions.get(draft.data.requestId)?.turnId;
          if (ownerTurn) draft.turnId = ownerTurn;
        }
        break;
      case 'question_resolved':
        if (!draft.turnId) {
          const ownerTurn = this.questionTurns.get(draft.data.requestId);
          if (ownerTurn) draft.turnId = ownerTurn;
        }
        break;
      case 'session_info':
        if (draft.data.capabilities && this.capabilities) {
          this.capabilities = { ...this.capabilities, ...draft.data.capabilities };
        }
        if (draft.data.nativeSessionId) this.noteNativeSessionId(draft.data.nativeSessionId);
        if (draft.data.mcpServers) this.mcpHandshakes = draft.data.mcpServers;
        if (draft.data.providerInventory) this.noteProviderInventory(draft.data.providerInventory);
        break;
    }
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
          if (!submissions.inFlight) submissions.observed.clear();
        }
        // Only retire permissions and questions explicitly proven to belong to this ended turn; preserve all other active prompts (#5261).
        if (draft.turnId !== undefined) {
          for (const [id, pending] of [...this.permissions.entries()]) {
            if (!pending.settled && pending.turnId !== undefined && pending.turnId === draft.turnId) {
              this.settlePermission(id, 'ask', 'turn ended');
            }
          }
          for (const id of [...this.questions]) {
            const qTurn = this.questionTurns.get(id);
            if (qTurn !== undefined && qTurn === draft.turnId) {
              this.questions.delete(id);
              this.routedQuestions.delete(id);
              this.questionTurns.delete(id);
            }
          }
        }
        const endedTurn = draft.turnId ?? this.turnId;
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
        if (nextState === 'idle') {
          await this.drainQueue();
          if (this.isEligibleForIdleTimer(session)) this.armIdleTimer();
        }
        break;
      }
      case 'permission_request':
        // Answered (or the session reset) between being published and here: nothing waits any more.
        if (!this.permissionRequests.has(draft.data.requestId)) break;
        await this.setState('waiting_permission');
        this.mirrorPermission(draft.data.requestId, draft.data.toolName ?? draft.data.title, draft.data.rawInput, draft.data.title, draft.data.options, draft.data.reason);
        break;
      case 'question':
        // With a router, offerQuestion already opened it, and an answer may
        // have closed it again while the event was written.
        if (!this.opts.routeQuestion) {
          this.questions.add(draft.data.requestId);
          if (!this.questionTurns.has(draft.data.requestId)) {
            this.questionTurns.set(draft.data.requestId, draft.turnId);
          }
        }
        // A routed question waits on the parent, not the user: the turn stays running.
        if (this.questions.has(draft.data.requestId) && !this.routedQuestions.has(draft.data.requestId)) {
          await this.setState('waiting_input');
        }
        break;
      case 'question_resolved': {
        const session = this.session;
        this.questions.delete(draft.data.requestId);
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
    if (!route || !this.questions.has(question.requestId)) return;
    this.routedQuestions.set(question.requestId, { ...question });
    question.routedTo = route;
  }

  /**
   * End the session. `exitCode` is the CLI's, when known. A crash whose code
   * isn't known (killed by a signal) is written without one and reported to
   * listeners as 1, so it never reads as a clean exit.
   */
  private async end(reason: SessionEndReason, exitCode: number | undefined, message?: string): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.stopping = false;
    this.turnPublication?.release();
    this.detailsRecorder = undefined;
    this.displayRunId = undefined;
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
    await this.emit({ type: 'session_ended', data: { reason, ...(exitCode !== undefined && { exitCode }), ...(message ? { message } : {}) } });
    await this.setState('sleeping');
    await this.emitChain;
    const code = exitCode ?? (reason === 'error' ? 1 : 0);
    for (const listener of this.exitListeners) listener({ reason, exitCode: code });
    this.opts.onEnded?.(reason, code);
  }

  // ── AgentRuntime ───────────────────────────────────────────────────────

  isRunning(): boolean {
    return (!!this.session || !!this.stopInFlight) && !this.ended;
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
    return this.turnId !== undefined || this.draining || (options.heldQueue !== false && this.queued.length > 0) || this.pendingTurns.size > 0;
  }

  getPendingWorkDiagnostic(): ChatPendingWorkDiagnostic {
    return {
      state: this.state,
      hasTurnId: this.turnId !== undefined,
      draining: this.draining,
      queuedCount: this.queued.length,
      pendingTurnsCount: this.pendingTurns.size,
      driverId: this.opts.driverId,
    };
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
      .map((p) => p.chatRequestId);
    return {
      pendingPermissionIds,
      pendingQuestionIds: [...this.questions],
      queuedMessages,
      hasActiveTurn: this.turnId !== undefined || this.draining || this.pendingTurns.size > 0,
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
      submissions = { inFlight: 0, observed: new Set<string>(), pending: new Map<symbol, string>() };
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

  private async submit(session: ChatDriverSession, content: ContentBlock[], delivery: MessageDelivery, owner: symbol, pending?: symbol, beforeInput?: () => void, onDispatch?: () => void): Promise<MessageDelivery> {
    if (this.ended || this.session !== session || owner !== this.submissionOwner) throw new Error('The original chat session changed before input dispatch.');
    if (!session.sendWithReceipt) {
      if (pending) {
        if (this.receiptlessSubmissions.size > 0) this.receiptlessOwnershipUnknown = true;
        this.receiptlessSubmissions.add(pending);
      }
      if (this.receiptlessOwnershipUnknown) markFederationInputOwnershipUnknown(this.agentId);
      onDispatch?.();
      return beforeInput ? session.send(content, delivery, beforeInput) : session.send(content, delivery);
    }
    // Supplied tokens were registered by the caller before activation. Never
    // re-grant a removed token; fallback steer creates one under the same owner.
    const token = pending ?? this.reserveTurn(session, owner);
    const submissions = this.submissionsFor(session);
    submissions.inFlight++;
    try {
      onDispatch?.();
      const receipt = await (beforeInput ? session.sendWithReceipt(content, delivery, beforeInput) : session.sendWithReceipt(content, delivery));
      const turn = receipt.nativeTurn;
      // Strict close temporarily detaches this pointer and may restore the
      // same live session. Clear revokes ownership even if registration or
      // receipt handling resumes while the captured old close is still held.
      if (this.ended || owner !== this.submissionOwner || !this.pendingTurns.has(token) || !turn || turn.completed
        || submissions.active === turn.id || submissions.observed.has(turn.id)) {
        this.pendingTurns.delete(token);
        // Its turn already started (the provider reported it before the receipt): it carries this message.
        if (turn && !turn.completed && submissions.active === turn.id && this.turnId && owner === this.submissionOwner && !this.ended) this.bindReserved(token, this.turnId);
        else this.forgetReserved(token);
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
      if (!submissions.inFlight) submissions.observed.clear();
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

  private async deliverMessage(content: string | ContentBlock[], opts: RuntimeSendOptions): Promise<RuntimeSendResult> {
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
      || this.state === 'running' || this.state === 'waiting_permission' || this.state === 'waiting_input';
    const caps = this.capabilities ?? session.capabilities;
    // Keep Action messages removable even when the driver normally queues natively.
    const clientQueue = opts.clientQueue === true || causalPending || caps.queue !== 'native' || opts.actionQueue !== undefined || federationInputs.length > 0;

    let wanted: MessageDelivery;
    const requested = opts.delivery ?? (opts.actionQueue ? 'queued' : 'auto');
    if (requested === 'auto') {
      wanted = !running ? 'prompt' : caps.steer ? 'steer' : 'queued';
    } else if (requested === 'steer' && !caps.steer) {
      wanted = running ? 'queued' : 'prompt';
    } else if (requested === 'prompt' && running) {
      wanted = caps.steer ? 'steer' : 'queued';
    } else if (requested === 'queued' && !running && clientQueue && this.queued.length === 0) {
      // Nothing is running to end and drain the queue (the turn ended first): send it now (#3102).
      // With items still queued, a drain is coming (the turn just ended), so it waits its turn.
      wanted = 'prompt';
    } else {
      wanted = requested;
    }
    if (causalPending) wanted = 'queued';
    // The voice call talk the agent never received goes in front of the person's message, once.
    const voiceContext = this.takeVoiceContext(opts.source, blocks);

    const traceContext = captureChatTrace(currentRequestTraceparent());
    const messageId = this.newId();
    const correlation = {
      ...(opts.clientCommandId && { clientCommandId: opts.clientCommandId }),
      ...(opts.routed && { routed: opts.routed }),
    };
    if (wanted === 'queued' && clientQueue) {
      const expired = this.dropQueued((item) => item.expiresAt !== undefined && item.expiresAt <= this.now(), 'expired', true);
      const replaced = opts.actionQueue?.latestOnly
        ? this.dropQueued((item) => item.actionQueue?.actionId === opts.actionQueue!.actionId, 'latest_only', true)
        : Promise.resolve([]);
      // Helper reports and Clubhouse notices arriving mid-turn join the MCP
      // item at the tail, so a burst becomes one turn. Never a user's message.
      const tail = this.queued[this.queued.length - 1];
      if (opts.source === 'mcp' && tail?.source === 'mcp') {
        opts.beforeInput?.();
        tail.parts.push(blocks);
        if (federationInputs.length) (tail.federationInputs ??= []).push(...federationInputs);
        this.logQueueChange('queued', tail);
        this.armHeldWarning();
        await this.emit({
          type: 'user_message',
          data: { messageId, ...correlation, content: blocks, source: opts.source, delivery: 'queued', queuedWith: tail.messageId },
        });
        return { delivery: 'queued', messageId: tail.messageId };
      }
      const preamble = this.withSystemPrompt([], caps);
      const item: QueuedMessage = {
        ...(federationInputs.length && { federationInputs: [...federationInputs] }),
        messageId, source: opts.source, queuedAt: this.now(), parts: [blocks], preamble, trace: traceContext,
        ...(voiceContext.length > 0 && { voiceContext }),
        ...(opts.actionQueue && { actionQueue: { ...opts.actionQueue } }),
        ...(opts.actionQueue?.maxWaitMs !== undefined && { expiresAt: this.now() + opts.actionQueue.maxWaitMs }),
      };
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
    }

    // The transcript reaches only the model; the chat shows and saves the person's own words.
    const outgoing = this.withSystemPrompt(voiceContext.length ? [...voiceCallBlocks(voiceContext), ...blocks] : blocks, caps);

    this.clearIdleTimer();
    if (wanted === 'prompt') await this.runBeforePrompt();
    const pending = wanted === 'prompt' || wanted === 'queued' ? this.reserveTurn(session, owner, Symbol(), wanted === 'queued') : undefined;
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
    if (pending) this.reservedInputs.set(pending, [{ messageId, source: opts.source }]);
    let rollbackAssignment: () => Promise<void>;
    try {
      rollbackAssignment = wanted === 'queued' ? async () => {} : await activateLocalCausalInput(this.agentId, wanted === 'steer' ? [...federationTurnInputs(this.agentId), ...federationInputs] : federationInputs);
    } catch (error) {
      this.voiceTranscript.restore(voiceContext);
      if (pending) this.pendingTurns.delete(pending);
      this.forgetReserved(pending);
      if (pending && this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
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
      throw error;
    }
    const atGeneration = this.observedTurnStarts;
    const preparedDuringTurn = this.turnId !== undefined;
    if (!session.sendWithReceipt && ((pending && this.receiptlessSubmissions.size > 0) || (!pending && !this.turnId))) {
      this.receiptlessOwnershipUnknown = true;
      // Preserve old plausible ancestry before a new prompt replaces pending metadata.
      markFederationInputOwnershipUnknown(this.agentId);
    }
    const federation = prepareFederationInputs(this.agentId, federationInputs, wanted, submissionSessionId);
    try {
      opts.beforeInput?.();
      if (this.queueFreezeCount > 0) throw new Error('Agent queue is frozen while stopping for preservation.');
      delivered = await this.submit(session, outgoing, wanted, owner, pending, opts.beforeInput, () => { dispatchAttempted = true; });
      this.confirmQueuedStart(session, owner, pending, delivered);
      // Accepted transport results remain accepted even after replacement.
      // Wait only for this submission's still-owned lifecycle publication.
      while (this.turnPublication?.session === session && this.turnPublication.owner === owner) await this.turnPublication.done;
    }
    catch (error) {
      // Only a failure before invoking the driver proves non-submission.
      // A rejected attempted send can still have an unknown provider outcome.
      this.voiceTranscript.restore(voiceContext);
      for (const context of federation) { if (dispatchAttempted) context?.refused(); else context?.notSubmitted(); }
      await rollbackAssignment();
      if (pending) this.pendingTurns.delete(pending);
      this.forgetReserved(pending);
      if (pending && this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
      this.resumeSubmissionQueue(session);
      throw error;
    }
    for (const context of federation) context?.accepted(delivered);
    if (pending && delivered !== 'prompt' && delivered !== 'queued') { this.pendingTurns.delete(pending); this.forgetReserved(pending); }
    // A steer joins the running turn (and a prompt the driver folded into it).
    const matchingReceiptlessTurn = this.session === session && owner === this.submissionOwner
      && (this.observedTurnStarts === atGeneration || (!preparedDuringTurn && this.observedTurnStarts === atGeneration + 1));
    if (delivered === 'steer' && this.turnId && (session.sendWithReceipt || (matchingReceiptlessTurn && !this.unknownInputTurns.has(this.turnId)))) this.recordTurnInputs(this.turnId, [{ messageId, source: opts.source }]);
    if (wanted === 'prompt' && delivered !== 'prompt' && pending && this.pendingTraceOwner === pending) {
      this.pendingTrace = undefined;
      this.pendingTraceAssigned = false;
      this.pendingTraceOwner = undefined;
    }
    await this.emit({ type: 'user_message', data: { messageId, ...correlation, content: blocks, source: opts.source, delivery: delivered } });
    this.resumeSubmissionQueue(session);
    return { delivery: delivered, messageId };
  }

  async removeQueued(messageIds?: readonly string[]): Promise<string[]> {
    const wanted = messageIds ? new Set(messageIds) : undefined;
    return this.dropQueued((item) => !wanted || wanted.has(item.messageId), 'removed');
  }

  private settleQueued(item: QueuedMessage, delivery: ActionQueueSettlement): void {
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
    return this.emit({ type: 'queue_state', data: { queuedMessageIds: this.queued.map((item) => item.messageId), transition: { messageIds, status } } });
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
    const inFlight = this.inFlightDispatch;
    this.inFlightDispatch = undefined;
    if (inFlight) this.settleQueued(inFlight, 'uncertain');
    for (const item of items) {
      this.logQueueChange('dropped', item, reason);
      this.settleQueued(item, 'dropped');
    }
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, BEFORE_PROMPT_TIMEOUT_MS); });
    try {
      await Promise.race([this.opts.beforePrompt().catch((): void => undefined), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Prepend the system prompt once, for drivers that can't pass it natively. The transcript keeps the user's own text. */
  private withSystemPrompt(blocks: ContentBlock[], caps: ChatCapabilities): ContentBlock[] {
    const prompt = this.opts.systemPrompt?.trim();
    if (!prompt || caps.systemPrompt || this.systemPromptApplied) return blocks;
    this.systemPromptApplied = true;
    return [{ type: 'text', text: prompt }, ...blocks];
  }

  private async drainQueue(): Promise<void> {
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
    await runAgentWork(this.agentId, () => this.deliverQueuedMessage());
  }

  private async deliverQueuedMessage(): Promise<void> {
    const session = this.session;
    // Recheck drain eligibility inside runAgentWork before dequeue so concurrent drains
    // or an accepted send awaiting turn_started cannot dispatch a second item (#5261).
    if (!this.canDrainQueue(session)) return;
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
    let failed = false;
    let accepted = false;
    let preparationDeferred = false;
    let dispatchAttempted = false;
    const pending = Symbol();
    let federation: ReturnType<typeof prepareFederationInput>[] = [];
    let rollbackAssignment: (() => Promise<void>) | undefined;
    this.draining = true;
    try {
      this.clearIdleTimer();
      await this.emitQueueState([next.messageId], 'dispatching');
      await this.runBeforePrompt();
      if (this.session !== session) {
        if (this.pendingDispatch === next) this.logQueueChange('dropped', next, this.stopping || this.ended ? 'session_close' : 'replace');
        this.settleQueued(next, 'dropped');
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
        failed = true;
      } else {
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
          return;
        }
        if (!session.sendWithReceipt && this.receiptlessSubmissions.size > 0) {
          this.receiptlessOwnershipUnknown = true;
          markFederationInputOwnershipUnknown(this.agentId);
        }
        federation = prepareFederationInputs(this.agentId, next.federationInputs ?? [], 'prompt', submissionSessionId);
        const voiceContext = next.voiceContext?.length ? voiceCallBlocks(next.voiceContext) : [];
        this.pendingDispatch = undefined;
        this.inFlightDispatch = next;
        this.armQueueExpiry();
        this.logQueueChange('dispatched', next);
        const delivered = await this.submit(session, [...next.preamble, ...voiceContext, ...coalesceUpdateContent(next.parts)], 'prompt', owner, pending, undefined, () => { dispatchAttempted = true; });
        this.confirmQueuedStart(session, owner, pending, delivered);
        while (this.turnPublication?.session === session && this.turnPublication.owner === owner) await this.turnPublication.done;
        for (const context of federation) context?.accepted(delivered);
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
        return;
      }
      for (const context of federation) { if (dispatchAttempted) context?.refused(); else context?.notSubmitted(); }
      await rollbackAssignment?.();
      this.pendingTurns.delete(pending);
      this.forgetReserved(pending);
      if (this.pendingTraceOwner === pending) { this.pendingTrace = undefined; this.pendingTraceAssigned = false; this.pendingTraceOwner = undefined; }
      if (this.session !== session) {
        this.settleQueued(next, 'uncertain');
        return;
      }
      // Like a failed plain send, this one message fails and the session stays (#3103).
      // telemetry-exempt: the user sees the notice; logged locally with the reason.
      this.logQueueChange('dropped', next, 'send_failed');
      this.settleQueued(next, 'dropped');
      if (next.voiceContext) this.voiceTranscript.restore(next.voiceContext);
      // telemetry-exempt: shown to the user as a notice below.
      await this.emitQueueState([next.messageId], 'failed');
      const reason = err instanceof Error ? err.message : String(err);
      await this.emit({ type: 'notice', data: { level: 'warn', code: 'queued_send_failed', message: `A queued message could not be sent: ${reason}` } });
      failed = true;
    } finally {
      if (this.pendingDispatch === next) this.pendingDispatch = undefined;
      if (this.inFlightDispatch === next) this.inFlightDispatch = undefined;
      this.draining = false;
      this.armQueueExpiry();
      if (accepted || preparationDeferred) this.resumeSubmissionQueue(session);
    }
    // Nothing was sent, so no turn will end to drain the rest: go on with the next one.
    if (failed) await this.drainQueue();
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
  async abandon(): Promise<void> {
    this.cancelOpening();
    if (this.ended) return;
    appLog('core:chat', 'info', 'Abandoning chat start', { meta: { agentId: this.agentId, driver: this.opts.driverId, sessionOpen: !!this.session } });
    this.ended = true;
    this.turnPublication?.release();
    this.detailsRecorder = undefined;
    this.displayRunId = undefined;
    this.discardQueue('session_close', 'fallback');
    this.inFlightTools.clear();
    this.toolCallTurns.clear();
    this.clearIdleTimer();
    this.settleAllPermissions();
    this.answeredHere.clear();
    this.closedInFlight.clear();
    const session = this.session;
    this.session = undefined;
    if (session) {
      await this.emit({ type: 'session_ended', data: { reason: 'fallback', message: 'Chat start failed; using the Terminal view' } });
      await this.emitChain;
      await session.close().catch((): void => undefined);
    }
  }

  async stop(opts: { throwOnFailure?: boolean } = {}): Promise<void> {
    const operation = this.stopInFlight ??= this.stopSession();
    try {
      await operation;
    } catch (err) {
      if (opts.throwOnFailure) throw err;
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
    const detailsRecorder = this.detailsRecorder;
    const displayRunId = this.displayRunId;
    appLog('core:chat', 'info', 'Stopping chat session', {
      meta: { agentId: this.agentId, driver: this.opts.driverId, nativeSessionId: this.nativeSessionId ?? null, sessionOpen: !!session },
    });
    this.stopRequested = true;
    this.stopping = true;
    this.detailsRecorder = undefined; this.displayRunId = undefined;
    this.session = undefined;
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
        // Keep stopRequested latched so wasStopped reflects explicit stop history, while clearing active stopping
        // and restoring live session custody if strict close fails (#5261).
        if (!this.ended) {
          this.session = session;
          this.detailsRecorder = detailsRecorder;
          this.displayRunId = displayRunId;
        }
        this.stopping = false;
        throw err;
      }
    }
    await this.end('stopped', 0);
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
    // The old boundary's publication hold stays until the close commits: if the close
    // is refused the old session returns, and its half-observed boundary must still
    // hold back provider handoff until afterEvent settles it.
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
          if (!this.ended) this.session = old;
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
      // Finish queued writes under the old id before starting its replacement.
      await this.emitChain;
      check?.();
      if (this.ended || this.stopping) throw new ChatStartCancelledError();
      if (assertAuthorized && this.session !== undefined) throw new Error('The original chat session changed.');
      // What is read from here on belongs to the new conversation (the Dispatcher inspector's session start).
      agentRegistry.markConversationStart(this.agentId);
      this.sessionId = this.newId();
      expectedId = this.sessionId;
      this.seq = 0;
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
        await unread?.close().catch((): void => undefined);
        appLog('core:chat', 'warn', 'Chat clear failed after closing the previous session', {
          meta: { result: 'clear_failed' },
        });
        if (!this.nativeSessionId) {
          await this.addNotice({ level: 'warn', code: 'context_clear_failed', message: 'Could not start a new session. Waking this agent may resume the previous conversation.' });
        }
        await this.end('error', 1, err instanceof Error ? err.message : String(err));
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

  /** Unsettled permission requests, oldest first, as the CLI asked them. Read-only copies. */
  listPendingPermissions(): PendingPermissionRequest[] {
    // Only a request with a live, unsettled permission entry is pending.
    return [...this.permissionRequests.values()]
      .filter((r) => { const live = this.permissions.get(r.requestId); return !!live && !live.settled; })
      .map((r) => ({ ...r, options: r.options.map((o) => ({ ...o })) }));
  }

  private recordPermissionRequest(data: ChatEventDataMap['permission_request'], turnId?: string): void {
    if (!this.permissions.has(data.requestId)) {
      this.permissions.set(data.requestId, {
        chatRequestId: data.requestId,
        ...(turnId !== undefined && { turnId }),
        options: data.options,
        settled: false,
      });
    }
    this.permissionRequests.set(data.requestId, {
      provider: this.opts.provider,
      cwd: this.opts.cwd,
      requestId: data.requestId,
      title: data.title,
      ...(data.description !== undefined && { description: data.description }),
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
    return pending && !pending.settled ? pending.options : undefined;
  }

  /**
   * Answer a pending permission. Answer once: a second answer (a tap after a
   * voice approval, or the reverse) is refused with PendingChatRequestError.
   * `answeredBy` is 'voice' only from voice-approval-gate.ts.
   */
  async respondPermission(requestId: string, optionId: string, extras?: PermissionResponseExtras, answeredBy: 'user' | 'voice' = 'user'): Promise<void> {
    assertAgentWorkOpen();
    const session = this.requireSession();
    const pending = this.permissions.get(requestId);
    // A competing answer must be reported as refused, never as a successful response.
    if (!pending || pending.settled) throw new PendingChatRequestError();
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
      if (!this.isSameLiveSession(session)) {
        if (this.permissions.get(requestId) === pending) this.settlePermission(requestId, 'ask', 'session changed');
        throw err;
      }
      undo();
      release?.();
      // Reopen for another answer, unless the provider closed it meanwhile or the session was retired/replaced.
      if (!(await this.settleClosedInFlight(requestId, session)) && this.isSameLiveSession(session)) pending.settled = false;
      throw err;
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
      data: { requestId, optionId, decision, by: answeredBy },
    });
    await this.resumeAfterPermissionCleared(session);
  }

  async answerQuestion(requestId: string, answers: ChatQuestionAnswers): Promise<void> {
    assertAgentWorkOpen();
    const session = this.requireSession();
    // A competing answer must be reported as refused.
    if (!this.questions.delete(requestId)) throw new PendingChatRequestError();
    const undo = this.answerHere('q', requestId, session);
    try {
      await session.answerQuestion(requestId, answers);
    } catch (err) {
      if (this.isSameLiveSession(session)) {
        this.questions.add(requestId);
        undo();
      }
      throw err;
    }
    if (!this.isSameLiveSession(session)) return;
    const ownerTurn = this.questionTurns.get(requestId);
    this.routedQuestions.delete(requestId);
    this.questionTurns.delete(requestId);
    await this.emitAnswer({
      type: 'question_resolved',
      ...(ownerTurn && { turnId: ownerTurn }),
      data: { requestId, answers },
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
    // A level the provider didn't apply isn't remembered as the user's ceiling (#3885).
    const rank = (l: PermissionLevel) => FIVE_LEVELS.indexOf(fiveLevelOf(launchAccessForChatLevel(l)));
    this.recordLevel(rank(inEffect) < rank(level) ? inEffect : level, 'user');
    if (inEffect !== level && this.session === session) this.recordLevel(inEffect, 'report');
  }

  /**
   * Record the agent's live level on its registry entry, the ceiling for its
   * helpers (#2228):
   * - `lower`: only if it lowers the record (before a change takes effect);
   * - `user`: a level the user chose, recorded as is;
   * - `report`: a level the driver reports (mode_changed, a session
   *   opening), clamped to max(spawn cap, the user's last level). So a
   *   change the agent makes itself (ExitPlanMode, a native mode switch)
   *   never lifts it above what the user allowed.
   */
  private recordLevel(level: PermissionLevel, how: 'lower' | 'user' | 'report'): void {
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

  private emit(draft: ChatEventDraft): Promise<void> {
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
    const next = this.emitChain.then(async () => {
      const sessionId = this.sessionId;
      const prepared = await this.media.apply(draft).catch((err: unknown) => {
        // Never lose the event: write it without its images instead.
        appLog('core:chat', 'warn', 'Chat media step failed', { meta: { agentId: this.agentId, error: err instanceof Error ? err.message : String(err) } });
        return this.media.withoutMedia(draft);
      });
      if (!prepared) return;
      draft = prepared.type === 'user_message' && prepared.data.content.some(block => block.type === 'file')
        ? await withSentFileAttachments(this.agentId, sessionId, prepared) : prepared;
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
      } catch (err) {
        appLog('core:chat', 'error', 'Transcript append failed', {
          meta: { agentId: this.agentId, error: err instanceof Error ? err.message : String(err) },
        });
      }
      stampChatTrace(event, traceContext);
      // A separate bounded allowlist observes committed normalized events; no
      // transcript load, prompts, tool arguments or provider/config probes.
      try {
        if (event.type === 'session_state' && event.data.state === 'error' || event.type === 'error' && event.data.fatal) this.detailsRecorder = undefined;
        if (this.detailsRecorder === displayRecorder && this.displayRunId === displayRunId) displayRecorder?.observe(event);
      } catch { /* Passive display must never change event delivery or runtime behavior. */ this.detailsRecorder = undefined; }
      publishChatEvent(event);
      for (const listener of this.eventListeners) {
        try { listener(event); } catch { /* consumers must not break the runtime */ }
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
    const session = this.session;
    this.session = undefined;
    this.sleptAfterMs = ms;
    await this.emit({ type: 'notice', data: { level: 'info', code: 'idle_sleep', message: `Slept after ${formatIdle(ms)} idle.` } });
    if (session) await session.close().catch((): void => undefined);
    await this.end('idle_timeout', 0);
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
    const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : undefined;
    const { requestId, decision } = permissionQueue.createPermission(
      this.agentId, toolName, input, title, CHAT_PERMISSION_QUEUE_TIMEOUT_MS, reason, chatRequestId,
    );
    pending.queueRequestId = requestId;
    // The desktop prompt is driven by these broadcasts, as for hook-driven requests.
    broadcastToAllWindows(IPC.AGENT.PERMISSION_PENDING, this.agentId, {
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
      if (pending.settled) return;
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
        appLog('core:chat', 'warn', 'No permission option matches the queued decision', {
          meta: { agentId: this.agentId, requestId: chatRequestId, decision: d, optionKinds: options.map((o) => o.kind) },
        });
        this.detachMirror(pending, 'no option matches the decision');
        return;
      }
      pending.settled = true;
      broadcastToAllWindows(IPC.AGENT.PERMISSION_SETTLED, this.agentId, { requestId, agentId: this.agentId, decision: d });
      const undo = this.answerHere('p', chatRequestId, originSession);
      try {
        await originSession.respondPermission(chatRequestId, option.optionId);
        if (!this.isSameLiveSession(originSession)) return;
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
      } catch (err) {
        if (this.isSameLiveSession(originSession)) {
          undo();
          // Reopen it for chat, unless the provider closed it meanwhile. The decision used up the queue entry.
          if (!(await this.settleClosedInFlight(chatRequestId, originSession)) && this.isSameLiveSession(originSession)) {
            pending.queueRequestId = undefined;
            pending.settled = false;
          }
        }
        appLog('core:chat', 'warn', 'Applying queued permission decision failed', {
          meta: { agentId: this.agentId, requestId: chatRequestId, error: err instanceof Error ? err.message : String(err) },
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
    broadcastToAllWindows(IPC.AGENT.PERMISSION_SETTLED, this.agentId, {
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
      broadcastToAllWindows(IPC.AGENT.PERMISSION_SETTLED, this.agentId, {
        requestId: pending.queueRequestId, agentId: this.agentId, decision,
      });
    }
  }

  private settleAllPermissions(): void {
    for (const id of [...this.permissions.keys()]) this.settlePermission(id);
    this.permissionRequests.clear();
    this.questions.clear();
    this.questionTurns.clear();
    this.routedQuestions.clear();
  }
}

/** Events that set what the composer offers: see getSessionControlEvents. */
const CONTROL_EVENT_TYPES: ReadonlySet<ChatEvent['type']> = new Set(['session_started', 'session_info', 'mode_changed', 'model_changed', 'commands_available']);
export const MAX_CONTROL_EVENTS = 8;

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

function decisionFor(option: PermissionOption | undefined): 'allow' | 'deny' | 'cancelled' {
  if (!option) return 'deny';
  if (option.kind === 'cancel_turn') return 'cancelled';
  return option.kind.startsWith('allow') ? 'allow' : 'deny';
}
