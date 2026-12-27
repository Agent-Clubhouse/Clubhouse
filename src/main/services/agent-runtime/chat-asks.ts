/**
 * The approvals and questions one chat runtime waits on: what the CLI asked, who may answer,
 * and the copy in the shared permission queue that the desktop prompt and Annex answer from.
 *
 * An ask is answered once. Its answer is written by Clubhouse before the driver confirms it,
 * so a driver that also reports the answer (Claude, Codex) has that echo dropped.
 */
import { createHash } from 'crypto';
import {
  PendingChatRequestError,
  type ChatDriverSession,
  type ChatEventDataMap,
  type ChatEventDraft,
  type ChatPendingAsksSnapshot,
  type ChatQuestionAnswers,
  type ChatSessionState,
  type PermissionLevel,
  type PermissionOption,
  type PermissionResponseExtras,
} from '../../../shared/chat';
import { canonical } from '../../../shared/canonical';
import { definedFields } from '../../../shared/records';
import { IPC } from '../../../shared/ipc-channels';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { isCliOwnCheck, permissionDenialReason } from '../../chat/claude/permission-reason';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import * as permissionQueue from '../annex-permission-queue';
import { assertAgentWorkOpen } from '../launch-gate';
import { logFailure } from '../log-failure';
import { appLog } from '../log-service';
import type { TelemetryExportToolDisplay } from './telemetry-export-tool-display';

/** Chat permission requests wait for the user; the queue entry only needs to outlive them. */
const CHAT_PERMISSION_QUEUE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
type PermissionAsk = Extract<ChatEventDraft, { type: 'permission_request' }>;
/** Tools whose ask is itself a question to a person, never a safety check. */
const PERSON_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode']);
/** The same call denied this many times in a row is left for a person, so an agent can't retry it forever. */
const MAX_REPEATED_DENIALS = 3;

/** Who a routed question went to (the helper's parent). */
export type QuestionRoute = NonNullable<ChatEventDataMap['question']['routedTo']>;

interface PendingPermission {
  chatRequestId: string;
  turnId?: string;
  options: PermissionOption[];
  queueRequestId?: string;
  settled: boolean;
}

/** A pending permission request as the CLI asked it, for read-only callers (voice approvals). */
export interface PendingPermissionRequest extends Omit<ChatEventDataMap['permission_request'], 'options'> {
  /** The CLI that asked (the runtime's provider id, e.g. 'claude-code', 'codex-cli'). */
  provider: string;
  /** The runtime's working directory, for resolving relative paths. */
  cwd?: string;
  options: readonly PermissionOption[];
  /** When the runtime took the request (runtime clock, ms). */
  createdAt: number;
}

/** What a runtime is started with that decides who answers. */
export interface ChatAskOptions {
  provider: string;
  cwd: string;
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
}

/** What the approvals and questions need from their runtime, each read at the moment it is used. */
export interface AskHost {
  readonly agentId: string;
  now(): number;
  session(): ChatDriverSession | undefined;
  /** Throws when no session runs. */
  requireSession(): ChatDriverSession;
  /** Whether the runtime is still attached to this exact live session. */
  isSameLiveSession(session: ChatDriverSession | undefined): session is ChatDriverSession;
  /** The level the session runs at now, as far as is known. */
  liveLevel(): PermissionLevel | undefined;
  state(): ChatSessionState;
  setState(state: ChatSessionState): Promise<void>;
  emit(draft: ChatEventDraft): Promise<void>;
  /** The user's part is done: go back to running or idle, and on with the queue. */
  resumeAfterWait(session: ChatDriverSession | undefined): Promise<void>;
}

function decisionFor(option: PermissionOption | undefined): 'allow' | 'deny' | 'cancelled' {
  if (!option) return 'deny';
  if (option.kind === 'cancel_turn') return 'cancelled';
  return option.kind.startsWith('allow') ? 'allow' : 'deny';
}

export class ChatAsks {
  private readonly permissions = new Map<string, PendingPermission>();
  /**
   * What the CLI asked, recorded before the request is published (listeners
   * may read it at once) and dropped when it settles. Read-only copies go out
   * through listPendingPermissions.
   */
  private readonly permissionRequests = new Map<string, PendingPermissionRequest>();
  /** Questions awaiting an answer, so a late or duplicate answer is ignored. */
  private readonly questions = new Set<string>();
  private readonly questionRequests = new Map<string, ChatPendingAsksSnapshot['questions'][number]>();
  /** Turn ownership of open questions so turn_ended retires only turn-owned waits (#5261). */
  private readonly questionTurns = new Map<string, string | undefined>();
  /** Open questions that went to the parent orchestrator rather than the user, as asked. */
  private readonly routedQuestions = new Map<string, ChatEventDataMap['question']>();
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
  /** The last call denied as unattended (a digest), and how many times in a row. */
  private lastDenied: { call: string; count: number } | undefined;

  constructor(
    private readonly opts: ChatAskOptions,
    private readonly display: TelemetryExportToolDisplay,
    private readonly host: AskHost,
  ) {}

  /** A new driver session never echoes answers given in the old one, and starts its own count of denials. */
  sessionReplaced(): void {
    this.answeredHere.clear();
    this.closedInFlight.clear();
    this.lastDenied = undefined;
  }

  // ── What is waiting ────────────────────────────────────────────────────

  /** Whether any permission request on this runtime still awaits a decision. */
  hasUnsettledPermissions(): boolean {
    for (const pending of this.permissions.values()) {
      if (!pending.settled) return true;
    }
    return false;
  }

  /** Whether any open question still awaits a user answer (not routed to a parent). */
  hasUnroutedQuestions(): boolean {
    for (const id of this.questions) {
      if (!this.routedQuestions.has(id)) return true;
    }
    return false;
  }

  /** Whether any question awaits an answer, from the user or a parent. */
  hasOpenQuestions(): boolean {
    return this.questions.size > 0;
  }

  /** The unanswered approvals and questions, by the ids the CLI gave them. */
  pendingIds(): { permissions: string[]; questions: string[] } {
    return {
      permissions: [...this.permissions.values()].filter((p) => !p.settled).map((p) => p.chatRequestId),
      questions: [...this.questions],
    };
  }

  /** Whether this approval is still open where the CLI asked for it. */
  hasPermissionRequest(requestId: string): boolean {
    return this.permissionRequests.has(requestId);
  }

  /** Whether an answer to this approval was already taken. */
  isPermissionSettled(requestId: string): boolean {
    return !!this.permissions.get(requestId)?.settled;
  }

  /** Whether the user, rather than a parent, has this question to answer. */
  isQuestionForUser(requestId: string): boolean {
    return this.questions.has(requestId) && !this.routedQuestions.has(requestId);
  }

  hasPendingQuestion(requestId: string): boolean {
    return this.questions.has(requestId);
  }

  getPendingPermissionOptions(requestId: string): readonly PermissionOption[] | undefined {
    const pending = this.permissions.get(requestId);
    return pending && !pending.settled ? pending.options : undefined;
  }

  /** Unsettled permission requests, oldest first, as the CLI asked them. Read-only copies. */
  listPendingPermissions(): PendingPermissionRequest[] {
    // Only a request with a live, unsettled permission entry is pending.
    return [...this.permissionRequests.values()]
      .filter((r) => {
        const live = this.permissions.get(r.requestId);
        return !!live && !live.settled;
      })
      .map((r) => ({ ...r, options: r.options.map((o) => ({ ...o })) }));
  }

  /** The cards of what is pending. The caller copies them before they leave the runtime. */
  pendingCards(): Pick<ChatPendingAsksSnapshot, 'permissions' | 'questions'> {
    return {
      permissions: [...this.permissionRequests.values()].filter((p) => this.permissions.has(p.requestId)).map((p) => ({ requestId: p.requestId, title: p.title, description: p.description, content: p.content, contentUnavailable: p.contentUnavailable, toolKind: p.toolKind, toolCallReported: p.toolCallReported, locations: p.locations, toolName: p.toolName, rawInput: p.rawInput, options: [...p.options], reason: p.reason, toolCallId: p.toolCallId, subagentId: p.subagentId, ts: p.createdAt, turnId: this.permissions.get(p.requestId)?.turnId })),
      questions: [...this.questionRequests.values()].filter((q) => !this.routedQuestions.has(q.requestId)),
    };
  }

  // ── What the driver reports ────────────────────────────────────────────

  /**
   * A driver's own report of an answer the runtime already recorded. Any
   * decision counts, 'cancelled' included (Codex "Deny and stop the turn"):
   * the runtime wrote that answer. A driver's cancellation of a request the
   * runtime never answered (an interrupt) isn't an echo and goes through.
   */
  isEchoedAnswer(draft: ChatEventDraft): boolean {
    if (draft.type === 'permission_resolved') {
      if (!this.answeredHere.delete(`p:${draft.data.requestId}`)) return false;
      if (this.permissions.has(draft.data.requestId)) this.closedInFlight.set(draft.data.requestId, draft);
      return true;
    }
    if (draft.type === 'question_resolved') {
      const { requestId, cancelled } = draft.data;
      const answering = this.answeredHere.delete(`q:${requestId}`);
      // Expiry can race a click. A withdrawn user decision isn't the echo
      // of that click: publish the cancellation even if the answer fails.
      return answering && !(cancelled && this.questionRequests.get(requestId)?.userOnly);
    }
    return false;
  }

  recordPermission(data: ChatEventDataMap['permission_request'], turnId?: string): void {
    // IDs and option kinds survive projection, so native settlement is unchanged.
    const display = this.display.project({ type: 'permission_request', data });
    if (display.type === 'permission_request') data = display.data;
    if (!this.permissions.has(data.requestId)) {
      this.permissions.set(data.requestId, {
        chatRequestId: data.requestId,
        ...(turnId !== undefined && { turnId }),
        options: data.options,
        settled: false,
      });
    }
    const { requestId, title, description, content, contentUnavailable, toolKind, toolCallReported, locations, toolName, rawInput, subagentId, reason, toolCallId } = data;
    this.permissionRequests.set(requestId, {
      provider: this.opts.provider,
      cwd: this.opts.cwd,
      requestId,
      title,
      ...definedFields({ description, content, contentUnavailable, toolKind, toolCallReported, locations, toolName, rawInput, subagentId, reason, toolCallId }),
      options: data.options.map((o) => ({ ...o })),
      createdAt: this.host.now(),
    });
  }

  /**
   * Give a new question to routeQuestion, if any, before it is written. It is
   * marked open first, so an answer that comes back at once is taken.
   */
  async offerQuestion(question: ChatEventDataMap['question'], turnId?: string): Promise<void> {
    this.questionTurns.set(question.requestId, turnId);
    this.questions.add(question.requestId);
    let route: QuestionRoute | null = null;
    if (this.opts.routeQuestion && !question.userOnly) {
      try {
        route = await this.opts.routeQuestion(question);
      } catch (err) {
        // telemetry-exempt: logged; the question falls back to the user
        logFailure('core:chat', 'Question routing failed; asking the user', err, { agentId: this.host.agentId });
      }
    }
    // Gone while routing (answered, or the session ended or was cleared).
    if (!this.questions.has(question.requestId)) return;
    this.questionRequests.set(question.requestId, structuredClone({ ...question, ts: this.host.now(), turnId: this.questionTurns.get(question.requestId) }));
    if (!route) return;
    this.routedQuestions.set(question.requestId, { ...question });
    question.routedTo = route;
  }

  /** The CLI closed this approval itself. Returns the turn it belonged to. */
  permissionClosed(requestId: string): string | undefined {
    this.permissionRequests.delete(requestId);
    return this.permissions.get(requestId)?.turnId;
  }

  /** The CLI closed this question itself. Returns the turn it belonged to. */
  questionClosed(requestId: string): string | undefined {
    this.questionRequests.delete(requestId);
    return this.questionTurns.get(requestId);
  }

  /** Only what is proven to belong to the ended turn goes with it; every other ask stays open (#5261). */
  endTurn(turnId: string): void {
    for (const [id, pending] of [...this.permissions]) {
      if (pending.turnId === turnId) this.settlePermission(id, 'ask', 'turn ended');
    }
    for (const id of new Set([...this.questions, ...this.questionRequests.keys()])) {
      if (this.questionTurns.get(id) === turnId) this.forgetQuestion(id);
    }
  }

  /** A request the provider closed itself: nothing in Clubhouse waits on it any more. */
  async settleProviderClosure(data: ChatEventDataMap['permission_resolved'], session: ChatDriverSession | undefined = this.host.session()): Promise<void> {
    if (!this.host.isSameLiveSession(session)) return;
    const pending = this.permissions.get(data.requestId);
    if (!pending) return;
    this.settlePermission(data.requestId, data.decision === 'allow' || data.decision === 'deny' ? data.decision : 'ask', 'closed by provider');
    await this.resumeAfterPermissionCleared(session);
  }

  /** After the CLI's own end of a question was published. */
  settleQuestionClosure(requestId: string, session: ChatDriverSession | undefined): Promise<void> {
    this.forgetQuestion(requestId);
    return this.resumeAfterQuestionClosed(session);
  }

  // ── Answers ────────────────────────────────────────────────────────────

  /**
   * Answer a pending permission. Answer once: a second answer (a tap after a
   * voice approval, or the reverse) is refused with PendingChatRequestError.
   * `answeredBy` is 'voice' only from voice-approval-gate.ts, and 'mode' only from denyUnattended.
   */
  async respondPermission(requestId: string, optionId: string, extras?: PermissionResponseExtras, answeredBy: 'user' | 'voice' | 'mode' = 'user'): Promise<void> {
    assertAgentWorkOpen();
    const session = this.host.requireSession();
    const pending = this.permissions.get(requestId);
    // A competing answer must be reported as refused, never as a successful response.
    if (!pending || pending.settled) throw new PendingChatRequestError();
    const claim = pending.queueRequestId ? permissionQueue.claimPermission(pending.queueRequestId, this.host.agentId) : undefined;
    if (claim === 'busy') throw new PendingChatRequestError();
    // The queue dropped it (cleared or expired) while the provider still waits: answer from chat.
    if (claim === 'gone') this.detachMirror(pending, 'queue entry gone');
    const release = typeof claim === 'object' ? claim.release : undefined;
    pending.settled = true;
    const undo = this.answerHere('p', requestId, session);
    try {
      await session.respondPermission(requestId, optionId, extras);
    } catch (err) {
      const failure = this.display.permissionError(requestId, err);
      if (!this.host.isSameLiveSession(session)) {
        if (this.permissions.get(requestId) === pending) this.settlePermission(requestId, 'ask', 'session changed');
        throw failure;
      }
      undo();
      release?.();
      // Reopen for another answer, unless the provider closed it meanwhile or the session was retired/replaced.
      if (!(await this.settleClosedInFlight(requestId, session)) && this.host.isSameLiveSession(session)) pending.settled = false;
      throw failure;
    }
    if (!this.host.isSameLiveSession(session)) {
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
    return this.host.session()?.permissionReasonText?.(requestId);
  }

  /**
   * Deny an ask nobody is there to answer (see `unattended`), so the agent
   * reads why and goes on. Even at Full access the CLI keeps some checks
   * (#4791), and a helper would wait on one for good. False: ask as usual.
   * Decides from the `native` request; `shown` is the copy fit to publish,
   * which can lack the reason (telemetry-export-tool-display.ts).
   */
  async denyUnattended(native: PermissionAsk, shown: PermissionAsk): Promise<boolean> {
    const { requestId, toolName, rawInput, reason, options } = native.data;
    if (!providerDescriptor(this.opts.provider)?.asksAtFullAccess || this.host.liveLevel() !== 'full_access' || !this.opts.unattended?.()) return false;
    if (!isCliOwnCheck(reason) || (toolName && PERSON_TOOLS.has(toolName))) return false;
    // Only a plain refusal: "always" would save a rule, and stopping the turn would stop the work.
    const option = options.find((o) => o.kind === 'reject_once');
    if (!option) return false;
    const session = this.host.session();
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
      const failure = this.display.permissionError(requestId, err);
      logFailure('core:chat', 'Could not deny an unattended permission request', failure, { agentId: this.host.agentId, requestId });
      return !this.permissionRequests.has(requestId);
    }
    // The session ended or was replaced meanwhile: nothing more to say in it.
    if (!this.host.isSameLiveSession(session)) return true;
    this.lastDenied = { call, count };
    appLog('core:chat', 'info', 'Denied a permission request: nobody is attending this agent', {
      meta: { agentId: this.host.agentId, requestId, toolName, reasonType: shown.data.reason?.type, count },
    });
    const shownWhy = shown.data.reason ? permissionDenialReason(shown.data) : 'the CLI asks for approval';
    await this.host.emit({
      type: 'notice', ...(shown.turnId && { turnId: shown.turnId }),
      data: { level: 'info', code: 'permission_denied', message: `Denied automatically (unattended): ${shownWhy}` },
    });
    return true;
  }

  /** A person was asked, or the turn ended well: the count of repeated denials starts over. */
  resetDenials(): void {
    this.lastDenied = undefined;
  }

  async answerQuestion(requestId: string, answers: ChatQuestionAnswers): Promise<void> {
    assertAgentWorkOpen();
    const session = this.host.requireSession();
    // A competing answer must be reported as refused.
    if (!this.questions.delete(requestId)) throw new PendingChatRequestError();
    const request = this.questionRequests.get(requestId);
    const undo = this.answerHere('q', requestId, session);
    try {
      await session.answerQuestion(requestId, answers);
    } catch (err) {
      if (this.host.isSameLiveSession(session) && (request ? this.questionRequests.get(requestId) === request : this.questionTurns.has(requestId))) {
        this.questions.add(requestId);
        undo();
      }
      throw err;
    }
    if (!this.host.isSameLiveSession(session)) return;
    this.questionRequests.delete(requestId);
    const ownerTurn = this.questionTurns.get(requestId);
    this.routedQuestions.delete(requestId);
    this.questionTurns.delete(requestId);
    await this.emitAnswer({
      type: 'question_resolved',
      ...(ownerTurn && { turnId: ownerTurn }),
      data: { requestId, answers },
    });
    if (this.host.isSameLiveSession(session)) await this.resumeAfterQuestionClosed(session);
  }

  async escalateQuestion(requestId: string, notice: string): Promise<boolean> {
    const question = this.routedQuestions.get(requestId);
    if (!question || !this.questions.has(requestId)) return false;
    this.routedQuestions.delete(requestId);
    await this.host.emit({ type: 'notice', data: { level: 'info', code: 'question_escalated', message: notice } });
    // The user may have answered it in the helper's chat meanwhile.
    if (!this.questions.has(requestId)) return true;
    // Again without routedTo, preserving original explicit turn ownership so runtime and UI agree (#5261).
    const ownerTurn = this.questionTurns.get(requestId);
    this.lastDenied = undefined;
    await this.host.emit({ type: 'question', ...(ownerTurn && { turnId: ownerTurn }), data: question });
    await this.host.setState('waiting_input');
    return true;
  }

  /** Mirror into the shared queue so the desktop prompt, badges and Annex see it. */
  mirrorPermission({ requestId: chatRequestId, toolName: tool, rawInput, title, options, reason }: ChatEventDataMap['permission_request']): void {
    const toolName = tool ?? title;
    // The live entry is made as the request is recorded (before it is published); reuse it.
    const originSession = this.host.session();
    if (!originSession) return;
    const pending = this.permissions.get(chatRequestId);
    if (!pending || pending.settled || !this.permissionRequests.has(chatRequestId)) return;
    const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : undefined;
    const { requestId, decision } = permissionQueue.createPermission(
      this.host.agentId, toolName, input, title, CHAT_PERMISSION_QUEUE_TIMEOUT_MS, reason, chatRequestId,
    );
    pending.queueRequestId = requestId;
    // The desktop prompt is driven by these broadcasts, as for hook-driven requests.
    broadcastToAllWindows(IPC.AGENT.PERMISSION_PENDING, this.host.agentId, {
      requestId,
      chatRequestId,
      agentId: this.host.agentId,
      toolName,
      toolInput: input,
      message: title,
      ...(reason && { reason }),
      createdAt: this.host.now(),
      timeoutMs: CHAT_PERMISSION_QUEUE_TIMEOUT_MS,
    });
    void decision.then(async (d) => {
      if (pending.settled) return;
      // Cleared or expired without a decision: chat can still answer it.
      if (d === 'timeout') {
        this.detachMirror(pending, 'no decision from the queue');
        return;
      }
      if (!this.host.isSameLiveSession(originSession)) return;
      const option = d === 'allow'
        ? options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_session')
        : options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always') ?? options.find((o) => o.kind === 'cancel_turn');
      if (!option) {
        appLog('core:chat', 'warn', 'No permission option matches the queued decision', {
          meta: { agentId: this.host.agentId, requestId: chatRequestId, decision: d, optionKinds: options.map((o) => o.kind) },
        });
        this.detachMirror(pending, 'no option matches the decision');
        return;
      }
      pending.settled = true;
      broadcastToAllWindows(IPC.AGENT.PERMISSION_SETTLED, this.host.agentId, { requestId, agentId: this.host.agentId, decision: d });
      const undo = this.answerHere('p', chatRequestId, originSession);
      try {
        await originSession.respondPermission(chatRequestId, option.optionId);
        if (!this.host.isSameLiveSession(originSession)) return;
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
        if (this.host.isSameLiveSession(originSession)) {
          undo();
          // Reopen it for chat, unless the provider closed it meanwhile. The decision used up the queue entry.
          if (!(await this.settleClosedInFlight(chatRequestId, originSession)) && this.host.isSameLiveSession(originSession)) {
            pending.queueRequestId = undefined;
            pending.settled = false;
          }
        }
        const failure = this.display.permissionError(chatRequestId, err);
        logFailure('core:chat', 'Applying queued permission decision failed', failure, { agentId: this.host.agentId, requestId: chatRequestId });
      }
    });
  }

  settleAll(): void {
    for (const id of [...this.permissions.keys()]) this.settlePermission(id);
    this.permissionRequests.clear();
    this.questions.clear();
    this.questionRequests.clear();
    this.questionTurns.clear();
    this.routedQuestions.clear();
    // Drivers that never echo leave their keys behind; nothing can echo once the session is gone.
    this.answeredHere.clear();
    this.closedInFlight.clear();
  }

  // ── Internals ──────────────────────────────────────────────────────────

  /**
   * Note that the runtime records this answer itself, before the driver is
   * told, so the driver's echo is dropped whichever arrives first. Returns the
   * undo, for when the driver call fails and nothing was answered.
   */
  private answerHere(kind: 'p' | 'q', requestId: string, session?: ChatDriverSession): () => void {
    const key = `${kind}:${requestId}`;
    this.answeredHere.add(key);
    return () => {
      if (!session || this.host.isSameLiveSession(session)) this.answeredHere.delete(key);
    };
  }

  /**
   * The driver refused the runtime's answer after reporting that the provider
   * had already closed the request: write the provider's record, which was
   * held back as an echo, and close the request instead of reopening it.
   */
  private async settleClosedInFlight(requestId: string, session?: ChatDriverSession): Promise<boolean> {
    if (session && !this.host.isSameLiveSession(session)) return true;
    const closed = this.closedInFlight.get(requestId);
    this.closedInFlight.delete(requestId);
    if (!closed) return false;
    const ownerTurn = this.permissions.get(requestId)?.turnId;
    await this.emitAnswer(ownerTurn && !closed.turnId ? { ...closed, turnId: ownerTurn } : closed);
    await this.settleProviderClosure(closed.data, session ?? this.host.session());
    return true;
  }

  /** The runtime's own record of an answer, preserving only the request's proven turn ownership (#5261). */
  private async emitAnswer(draft: Extract<ChatEventDraft, { type: 'permission_resolved' | 'question_resolved' }>): Promise<void> {
    await this.host.emit(draft);
  }

  private forgetQuestion(id: string): void {
    this.questions.delete(id);
    this.questionRequests.delete(id);
    this.routedQuestions.delete(id);
    this.questionTurns.delete(id);
  }

  private async resumeAfterQuestionClosed(session: ChatDriverSession | undefined): Promise<void> {
    if (this.host.state() === 'waiting_input' && !this.hasUnroutedQuestions()) await this.host.resumeAfterWait(session);
  }

  /**
   * Unified post-permission resume across chat respondPermission, mirrored
   * queue/Annex resolution, and provider closure (#5261).
   */
  private async resumeAfterPermissionCleared(session: ChatDriverSession | undefined): Promise<void> {
    if (this.host.isSameLiveSession(session) && this.host.state() === 'waiting_permission' && !this.hasUnsettledPermissions()) await this.host.resumeAfterWait(session);
  }

  /**
   * The queue can no longer answer this request, though the provider still
   * waits: leave it to chat and dismiss the desktop prompt for the dead entry.
   */
  private detachMirror(pending: PendingPermission, reason: string, decision: 'allow' | 'deny' | 'ask' = 'ask'): void {
    const { queueRequestId } = pending;
    if (!queueRequestId) return;
    pending.queueRequestId = undefined;
    permissionQueue.cancelPermission(queueRequestId, reason, this.host.agentId);
    broadcastToAllWindows(IPC.AGENT.PERMISSION_SETTLED, this.host.agentId, {
      requestId: queueRequestId, agentId: this.host.agentId, decision,
    });
  }

  /** Withdraw the mirrored queue entry after the request was answered in chat (or the session ended). */
  private settlePermission(chatRequestId: string, decision: 'allow' | 'deny' | 'ask' = 'ask', reason = 'answered in chat'): void {
    this.permissionRequests.delete(chatRequestId);
    const pending = this.permissions.get(chatRequestId);
    if (!pending) return;
    pending.settled = true;
    this.permissions.delete(chatRequestId);
    this.detachMirror(pending, reason, decision);
  }
}
