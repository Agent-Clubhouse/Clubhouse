/**
 * The messages a chat agent holds until its next turn: what waits, in order, how long, and what
 * becomes of a message that is taken out. Sending them is the runtime's part (dispatchNextQueued).
 */
import type {
  ActionQueueSettlement,
  ChatEventDataMap,
  ChatEventDraft,
  ContentBlock,
  RuntimeSendOptions,
  SessionEndReason,
} from '../../../shared/chat';
import type { FederatedRequest } from '../../../shared/dispatcher-federation-requests';
import { errorText } from '../../../shared/error-text';
import { appLog } from '../log-service';
import { emitLocalQueueTransition } from '../message-queue-events';
import { reportReceipt } from './chat-message-receipts';
import { queuedPart, type QueueDropReason, type QueuedMessage, type QueuedPart } from './chat-session-record';
import type { VoiceCallContext } from './voice-call-transcript';

const HELD_MESSAGE_WARNING_MS = 10 * 60 * 1000;
const HELD_TURN_WARNING_MS = 30 * 60 * 1000;
const HELD_WARNING_INTERVAL_MS = 10 * 60 * 1000;

/** What the queue needs from its runtime, each read at the moment it is used. */
export interface HeldQueueHost {
  readonly agentId: string;
  now(): number;
  ended(): boolean;
  /** The runtime is stopping and keeps its messages: nothing is dropped and nothing expires. */
  isFrozen(): boolean;
  turnRunning(): boolean;
  turnStartedAt(): number | null;
  /** The running turn and state, for logs. */
  turnContext(): Record<string, unknown>;
  /** Tool names by call id. */
  inFlightTools(): ReadonlyMap<string, string | undefined>;
  emit(draft: ChatEventDraft): Promise<void>;
  /** Voice call talk a dropped message carried waits for the next one. */
  returnVoiceContext(context: VoiceCallContext[]): void;
  /** The system prompt went out with no message: the next one carries it again. */
  systemPromptReturned(): void;
}

export class HeldQueue {
  /** In the order they go out. */
  readonly items: QueuedMessage[] = [];
  /** Shifted out of the queue, but still waiting for the pre-prompt hook. */
  pendingDispatch: QueuedMessage | undefined;
  private warningTimer: ReturnType<typeof setTimeout> | undefined;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private lastWarningAt: number | undefined;

  constructor(private readonly host: HeldQueueHost) {}

  /** Everything not yet handed to the driver, the one being prepared first. */
  held(): QueuedMessage[] {
    return this.pendingDispatch ? [this.pendingDispatch, ...this.items] : [...this.items];
  }

  empty(): void {
    this.items.length = 0;
    this.pendingDispatch = undefined;
  }

  /** The item a message waits in, with that message as its first part. */
  message(messageId: string, content: ContentBlock[], opts: RuntimeSendOptions, inputs: readonly FederatedRequest[]): QueuedMessage {
    const part = queuedPart(messageId, content, opts, inputs);
    const { source, actionQueue } = part;
    const queuedAt = this.host.now();
    return {
      messageId, source, queuedAt, parts: [part], preamble: [],
      ...(opts.restartQueue && { restartQueue: true as const }),
      ...(actionQueue && { actionQueue }),
      ...(actionQueue?.maxWaitMs !== undefined && { expiresAt: queuedAt + actionQueue.maxWaitMs }),
      ...(opts.attemptId && { attemptId: opts.attemptId }),
    };
  }

  /** Take out what is wanted, settle it, and say so. Returns the message ids taken out, oldest first. */
  async drop(wanted: (item: QueuedMessage) => boolean, reason: QueueDropReason, includePending = false): Promise<string[]> {
    if (this.host.isFrozen()) return [];
    const removed: string[] = [];
    const dropped: QueuedMessage[] = [];
    if (includePending && this.pendingDispatch && wanted(this.pendingDispatch)) {
      dropped.push(this.pendingDispatch);
      this.pendingDispatch = undefined;
    }
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      const { messageId } = item;
      if (!wanted(item)) continue;
      this.items.splice(i, 1);
      dropped.push(item);
      removed.unshift(messageId);
    }
    for (const item of dropped) {
      if (!removed.includes(item.messageId)) removed.unshift(item.messageId);
      this.logChange('dropped', item, reason);
      this.settleParts(item.parts, reason === 'expired' ? 'expired' : reason === 'latest_only' ? 'replaced' : 'dropped');
    }
    // A message taken out never sent its voice call transcript: it waits for the next one, oldest first.
    for (const item of [...dropped].sort((a, b) => b.queuedAt - a.queuedAt)) {
      if (item.voiceContext) this.host.returnVoiceContext(item.voiceContext);
    }
    const preamble = dropped.flatMap((item) => item.preamble);
    if (preamble.length) {
      const next = this.pendingDispatch ?? this.items[0];
      if (next) next.preamble.unshift(...preamble);
      else this.host.systemPromptReturned();
    }
    if (removed.length) {
      this.armWarning();
      this.armExpiry();
      await this.host.emit({ type: 'queue_removed', data: { messageIds: removed } });
      await this.emitState(removed, 'removed');
    }
    return removed;
  }

  /** The session is going away: everything held is dropped. */
  discard(reason: QueueDropReason, sessionEndReason?: SessionEndReason): void {
    const items = this.held();
    if (reason === 'session_close' && this.host.turnRunning() && items.length) {
      appLog('core:chat', 'warn', 'Chat session closed with held messages', {
        meta: { ...this.summary(items), reason: sessionEndReason },
      });
    }
    this.empty();
    for (const item of items) {
      this.logChange('dropped', item, reason);
      this.settleParts(item.parts, 'dropped');
    }
    // A send still out was already made uncertain when its session was retired.
    this.armWarning();
    this.armExpiry();
  }

  settleParts(parts: readonly QueuedPart[], delivery: ActionQueueSettlement): void {
    for (const part of parts) {
      if (delivery !== 'delivered') reportReceipt(part.onReceipt, delivery === 'uncertain' ? 'unconfirmed' : 'not_sent');
      const callback = part.actionQueue?.onSettled;
      if (part.actionQueue) delete part.actionQueue.onSettled;
      try { callback?.(delivery); } catch { /* telemetry-exempt: preserve the existing runtime failure fallback and caller-visible state; no new suppression in this timing refactor */ appLog('core:chat', 'warn', 'Could not settle a queued message part'); }
    }
  }

  /** A saved copy of these has them now and may still send them, which this queue won't hear about. */
  handedOver(items: readonly QueuedMessage[]): void {
    for (const item of items) for (const part of item.parts) reportReceipt(part.onReceipt, 'unconfirmed');
  }

  /** Settle messages that were held and will not be sent. */
  settleUnsent(parts: readonly QueuedPart[]): void {
    for (const part of parts) this.settleParts([part], part.source === 'group_project' ? 'expired' : 'dropped');
  }

  emitState(messageIds: string[], status: ChatEventDataMap['queue_state']['transition']['status']): Promise<void> {
    return this.emitTransition({ messageIds, status });
  }

  emitTransition(transition: ChatEventDataMap['queue_state']['transition']): Promise<void> {
    return this.host.emit({ type: 'queue_state', data: { queuedMessageIds: this.items.map((item) => item.messageId), transition } });
  }

  logChange(status: 'queued' | 'dispatched' | 'dropped', item: QueuedMessage, reason?: QueueDropReason): void {
    const now = this.host.now();
    const waitedMs = Math.max(0, now - item.queuedAt);
    const messages = {
      queued: 'Chat message queued',
      dispatched: 'Queued chat message dispatched',
      dropped: 'Queued chat message dropped',
    };
    appLog('core:chat', status === 'dropped' ? 'warn' : 'info', messages[status], {
      meta: {
        ...this.host.turnContext(),
        messageId: item.messageId,
        source: item.source,
        queueDepth: this.items.length,
        messageCount: item.parts.length,
        waitedMs,
        ...(reason && { reason }),
      },
    });
    if (status !== 'dispatched') this.recordTransition(status, item, now, reason);
  }

  recordTransition(status: 'queued' | 'dropped' | 'delivered', item: QueuedMessage, at: number, reason?: QueueDropReason): void {
    emitLocalQueueTransition({
      agentId: this.host.agentId,
      messageId: item.messageId,
      status,
      source: item.source,
      queuedAt: item.queuedAt,
      at,
      waitedMs: Math.max(0, at - item.queuedAt),
      queueDepth: this.items.length,
      messageCount: item.parts.length,
      ...(reason && { reason }),
    });
  }

  /** Wake when the first message that may only wait so long runs out of time. */
  armExpiry(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    const items = this.held();
    const due = items.reduce((earliest, item) => Math.min(earliest, item.expiresAt ?? Infinity), Infinity);
    if (!Number.isFinite(due) || this.host.ended() || this.host.isFrozen()) return;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      void this.drop((item) => item.expiresAt !== undefined && item.expiresAt <= this.host.now(), 'expired', true).catch((err) => {
        appLog('core:chat', 'error', 'Could not publish expired Action messages', { meta: { agentId: this.host.agentId, error: errorText(err) } });
      }).finally(() => this.armExpiry());
    }, Math.max(0, due - this.host.now()));
    this.expiryTimer.unref?.();
  }

  /** Log now and then while messages wait unusually long. */
  armWarning(): void {
    if (this.warningTimer) clearTimeout(this.warningTimer);
    this.warningTimer = undefined;
    const oldest = this.items[0];
    if (!oldest || this.host.ended()) return;
    const dueAt = Math.min(
      oldest.queuedAt + HELD_MESSAGE_WARNING_MS,
      this.host.turnStartedAt() === null ? Infinity : this.host.turnStartedAt() + HELD_TURN_WARNING_MS,
    );
    const rateLimitUntil = this.lastWarningAt === undefined ? 0 : this.lastWarningAt + HELD_WARNING_INTERVAL_MS;
    this.warningTimer = setTimeout(() => {
      this.warningTimer = undefined;
      this.lastWarningAt = this.host.now();
      appLog('core:chat', 'warn', 'Chat messages still held', { meta: this.summary() });
      this.armWarning();
    }, Math.max(0, dueAt - this.host.now(), rateLimitUntil - this.host.now()));
    this.warningTimer.unref?.();
  }

  private summary(items: readonly QueuedMessage[] = this.items) {
    return {
      ...this.host.turnContext(),
      queueDepth: items.length,
      messageCount: items.reduce((count, item) => count + item.parts.length, 0),
      sources: [...new Set(items.map((item) => item.source))],
      oldestAgeMs: Math.max(0, this.host.now() - items.reduce((oldest, item) => Math.min(oldest, item.queuedAt), this.host.now())),
      inFlightTools: [...this.host.inFlightTools()].map(([toolCallId, toolName]) => ({ toolCallId, ...(toolName && { toolName }) })),
    };
  }
}
