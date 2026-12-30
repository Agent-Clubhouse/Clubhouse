/**
 * Queued messages whose send was still out when their session went away, or failed without proof
 * that the provider never took them (#5187). Each is settled once as 'uncertain', then warned about,
 * and never sent again. What is seen of it later only tells whether its session still has work.
 */
import {
  publishDeliveryUnknown,
  type ActionQueueSettlementMeta,
  type ChatDriverSession,
  type ChatEventDataMap,
  type ChatEventDraft,
  type SessionEndReason,
} from '../../../shared/chat';
import { errorText } from '../../../shared/error-text';
import { markFederationInputOwnershipUnknown } from '../dispatcher-federation-context';
import { appLog } from '../log-service';
import type { QueueDropReason, QueuedMessage, ReceiptStart, SendOutcome, SessionRecord } from './chat-session-record';
import { reportReceipt } from './chat-message-receipts';
import { persistDeliveryUnknown } from './delivery-unknown-ledger';

/** What uncertain dispatches need from their runtime, each read at the moment it is used. */
export interface UncertainHost {
  readonly agentId: string;
  now(): number;
  session(): ChatDriverSession | undefined;
  sessionId(): string;
  /** The running turn. */
  turnId(): string | undefined;
  /** The running turn and state, for logs. */
  turnContext(): Record<string, unknown>;
  recordOf(session: ChatDriverSession): SessionRecord;
  /** A driver without receipts can no longer say which turn carries which message. */
  receiptlessOwnershipLost(): void;
  emit(draft: ChatEventDraft): Promise<void>;
  emitQueueTransition(transition: ChatEventDataMap['queue_state']['transition']): Promise<void>;
  resumeSubmissionQueue(session: ChatDriverSession): void;
}

export class UncertainDispatches {
  /**
   * Items whose send was still out when its session went away, or failed
   * without proof, for that attempt, that the provider never admitted it
   * (#5187). The provider may have them, so they are never resent, never
   * reported as dropped and never acknowledged: each is settled once as
   * 'uncertain', durably, before its warning is shown.
   */
  private readonly items = new WeakSet<QueuedMessage>();
  /** Per uncertain item: its settlement, awaited, then its warning. */
  private readonly settlements = new WeakMap<QueuedMessage, Promise<void>>();
  /** Uncertain settlements still under way: nothing ends or replaces the session before they finish. */
  private readonly unfinished = new Set<Promise<void>>();

  constructor(private readonly host: UncertainHost) {}

  has(item: QueuedMessage): boolean {
    return this.items.has(item);
  }

  /** Its settlement, then its warning. */
  settlementOf(item: QueuedMessage): Promise<void> | undefined {
    return this.settlements.get(item);
  }

  /** Uncertain dispatches on this session whose outcome may still show up as provider work. */
  unresolved(session: ChatDriverSession): number {
    let count = 0;
    for (const attempt of this.host.recordOf(session).uncertain.values()) {
      if (attempt.state === 'outstanding' || attempt.state === 'accepted' || attempt.state === 'started') count++;
    }
    return count;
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
  mark(item: QueuedMessage, session: ChatDriverSession, reason: QueueDropReason, sessionEndReason?: SessionEndReason, handoffEntered?: boolean): void {
    if (this.items.has(item)) return;
    this.items.add(item);
    for (const part of item.parts) reportReceipt(part.onReceipt, 'unconfirmed');
    const record = this.host.recordOf(session);
    record.uncertain.set(item, { state: 'outstanding' });
    if (!session.sendWithReceipt) this.host.receiptlessOwnershipLost();
    markFederationInputOwnershipUnknown(this.host.agentId);
    appLog('core:chat', 'warn', 'Queued chat message outcome unknown', {
      meta: {
        ...this.host.turnContext(),
        messageId: item.messageId,
        source: item.source,
        messageCount: item.parts.length,
        waitedMs: Math.max(0, this.host.now() - item.queuedAt),
        reason,
        ...(sessionEndReason && { sessionEndReason }),
        ...(handoffEntered !== undefined && { handoffEntered }),
      },
    });
    const meta: ActionQueueSettlementMeta = { ...(item.attemptId && { attemptId: item.attemptId }), runtimeGeneration: record.generation };
    // The conversation it was sent in: a clear changes the id only after this settles.
    const publication = this.publish(item, meta, this.host.sessionId());
    this.settlements.set(item, publication);
    this.unfinished.add(publication);
    void publication.finally(() => this.unfinished.delete(publication));
  }

  /** Every uncertain settlement so far has finished: persisted, then warned. */
  async settled(): Promise<void> {
    while (this.unfinished.size) await Promise.all([...this.unfinished]);
  }

  /**
   * Correlates turn events with uncertain dispatches, after the event is
   * observed (so the running turn is its own) and before it is handled. An
   * attempt is resolved only by the native turn its receipt named, seen to
   * start and then end under the same turn id.
   */
  noteTurn(session: ChatDriverSession, draft: ChatEventDraft): void {
    const attempts = this.host.recordOf(session).uncertain;
    if (!attempts.size || this.host.session() !== session) return;
    if (draft.type === 'turn_started') {
      const nativeId = draft.data.nativeTurnId;
      if (!nativeId || draft.data.trigger === 'system' || !this.host.turnId()) return;
      for (const attempt of attempts.values()) {
        if (attempt.state === 'accepted' && attempt.nativeTurnId === nativeId) { attempt.state = 'started'; attempt.turnId = this.host.turnId(); }
      }
      return;
    }
    if (draft.type !== 'turn_ended') return;
    const turnId = draft.turnId ?? this.host.turnId();
    let resolved = false;
    for (const attempt of attempts.values()) {
      if (attempt.state === 'started' && turnId !== undefined && attempt.turnId === turnId) { attempt.state = 'resolved'; resolved = true; }
    }
    if (resolved) {
      appLog('core:chat', 'info', 'Uncertain queued chat dispatch matched its finished native turn', { meta: { agentId: this.host.agentId } });
    }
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
  lateOutcome(session: ChatDriverSession, item: QueuedMessage, outcome: SendOutcome, receipt?: ReceiptStart): void {
    const attempt = this.host.recordOf(session).uncertain.get(item);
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
      meta: { agentId: this.host.agentId, messageId: item.messageId, source: item.source, outcome: outcome.ok ? 'accepted' : 'failed' },
    });
    if (attempt?.state === 'resolved' && this.host.session() === session && !this.host.recordOf(session).unobserved) this.host.resumeSubmissionQueue(session);
  }

  /**
   * The uncertain item's one terminal record, in order, each once. First its
   * settlement, awaited so a consumer can persist it. Then its row:
   * delivery_unknown, published unsaved at once and saved only on the
   * ledger's commit for exactly this message (publishDeliveryUnknown). A
   * failed or slow save leaves it unsaved: never delivered, never resent.
   * Then the warning. A late outcome changes none of these.
   */
  private async publish(item: QueuedMessage, meta: ActionQueueSettlementMeta, sessionId: string): Promise<void> {
    const callback = item.actionQueue?.onSettled;
    if (item.actionQueue) delete item.actionQueue.onSettled;
    if (callback) {
      try { await callback('uncertain', meta); }
      catch (err) {
        // telemetry-exempt: logged locally; the warning still goes out, but the receipt may not be durable.
        appLog('core:chat', 'error', 'Could not record an uncertain Action queue receipt', { meta: { agentId: this.host.agentId, messageId: item.messageId, error: errorText(err) } });
      }
    }
    const messageIds = [item.messageId];
    const saved = await publishDeliveryUnknown({
      messageIds,
      persist: () => persistDeliveryUnknown({ agentId: this.host.agentId, sessionId, messageIds, ...(item.attemptId && { attemptId: item.attemptId }) }),
      publish: (durable) => this.host.emitQueueTransition({ messageIds, status: 'delivery_unknown', ...(!durable && { durable: false as const }) }),
    }).catch((error: unknown) => ({ state: 'failed' as const, error }));
    if (saved.state !== 'durable') {
      const step = saved.state === 'failed' ? (saved.error as { step?: unknown } | null)?.step : undefined;
      // telemetry-exempt: logged locally without message content; the row stays an unsaved unknown.
      appLog('core:chat', 'warn', 'Delivery-unknown record not saved', {
        meta: { agentId: this.host.agentId, messageId: item.messageId, result: saved.state, ...(typeof step === 'string' && { step }) },
      });
    }
    await this.host.emit({
      type: 'notice',
      data: {
        level: 'warn',
        code: 'queued_delivery_unknown',
        message: 'Delivery unknown: a queued message may or may not have reached the agent. It was not sent again; send it again if it is still needed.',
      },
    });
  }
}
