/** Receiver-owned held messages. Grants are rechecked, never answered here. */
import type { AnnexDeliveryStore, DurableAgentCall, ReceiverDelivery } from './annex-delivery-store';
import { agentCallPayloadHash, boundedDeliveryResult } from './annex-delivery-store';
import type { AgentToolRunResult } from './annex-agent-call-state';
import type { SettingsCommitPrecondition } from './settings-store';

export const HELD_MESSAGE_TTL_MS = 24 * 60 * 60_000;
export const HELD_MESSAGE_PER_AGENT = 20;
export const HELD_MESSAGE_PER_HOST = 200;
type Held = NonNullable<ReceiverDelivery['heldMessage']>;
/** A held message refused because its recipient (20) or this host (200) already holds the most allowed. */
export class HeldMessageCapacityError extends Error {
  readonly code = 'held_message_capacity' as const;
  constructor() { super('held_message_capacity'); this.name = 'HeldMessageCapacityError'; }
}
export interface HeldMessageHooks {
  runtimeQueueSession?: string;
  /** Captures this attempt's original pairing, connection, saved target and service lifetime. */
  capture(record: Readonly<ReceiverDelivery> & { heldMessage: Held }): () => void;
  ready(targetId: string): boolean;
  /** Passive connectivity evidence only; an offline sender keeps its unclaimed hold. */
  available?(record: Readonly<ReceiverDelivery> & { heldMessage: Held }): boolean;
  /** Only rechecks the original sender's current Allow. No Ask/approval API. */
  authorize(record: Readonly<ReceiverDelivery> & { heldMessage: Held }): Promise<'allow' | 'refused' | 'unavailable'>;
  run(record: Readonly<ReceiverDelivery> & { heldMessage: Held }, beforeInput: () => void): Promise<AgentToolRunResult>;
}
const answer = (status: string, callId: string, reason: string, error = false) => ({ content: [{ type: 'text' as const,
  text: JSON.stringify({ status, deliveryId: callId, reason }) }], ...(error && { isError: true }) });
const active = (record: ReceiverDelivery): record is ReceiverDelivery & { heldMessage: Held } => !!record.heldMessage && record.state === 'retry_later';
const precondition = (check: () => void): SettingsCommitPrecondition => ({ prepare: async () => { check(); }, check });

export class HeldAgentDeliveryQueue {
  private draining?: Promise<void>;
  private drainAgain = false;
  private closed = false;
  private readonly inFlight = new Set<string>();
  /** `perHost` is a fixture seam for a smaller host cap; production uses HELD_MESSAGE_PER_HOST. */
  constructor(private readonly store: AnnexDeliveryStore, private readonly hooks: HeldMessageHooks, private readonly now = Date.now,
    private readonly perHost = HELD_MESSAGE_PER_HOST) {}
  dispose(): void { this.closed = true; }
  isInFlight(key: string): boolean { return !this.closed && this.inFlight.has(key); }

  /** The store takes its shared queue synchronously; caps, identity and snapshot commit together. */
  async enqueue(key: string, body: DurableAgentCall, held: Held, current: () => void): Promise<ReceiverDelivery> {
    current();
    const hash = agentCallPayloadHash(body), at = new Date(this.now()).toISOString();
    await this.store.update(file => {
      const existing = file.inbox.find(record => record.key === key);
      if (existing) {
        if (existing.payloadHash !== hash) throw new Error('idempotency_conflict');
        return;
      }
      const waiting = file.inbox.filter(record => !!record.heldMessage && (record.state === 'retry_later' || record.state === 'claimed'));
      if (waiting.length >= this.perHost || waiting.filter(record => record.heldMessage!.body.to === body.to).length >= HELD_MESSAGE_PER_AGENT) {
        throw new HeldMessageCapacityError();
      }
      if (held.version !== 1 || body.tool !== 'send_message' || !body.heldMessage || body.group || body.wake
        || Buffer.byteLength(JSON.stringify(body)) > 512 * 1024
        || body.args.hold_if_sleeping !== true || typeof body.args.message !== 'string' || !body.args.message
        || !Number.isFinite(Date.parse(held.expiresAt)) || Date.parse(held.expiresAt) <= this.now()
        || Date.parse(held.expiresAt) > this.now() + HELD_MESSAGE_TTL_MS) throw new Error('invalid_held_message');
      file.inbox.push({ key, payloadHash: hash, heldCall: { callerId: body.from.agentId, targetId: body.to, expiresAt: held.expiresAt }, createdAt: at, updatedAt: at, state: 'retry_later', reason: 'sleeping_held',
        result: answer('held', body.callId, 'Waiting for the recipient’s next ordinary wake. This message never wakes it.'), heldMessage: structuredClone(held) });
    }, this.now(), precondition(current));
    current();
    return this.store.get().inbox.find(record => record.key === key)!;
  }

  /** Only the authenticated original peer and exact message may reduce this admission. */
  async cancel(machine: string, key: string, hash: string, current: () => void): Promise<'cancelled' | 'too_late' | 'unknown'> {
    let result: 'cancelled' | 'too_late' | 'unknown' = 'unknown';
    await this.store.update(file => {
      const record = file.inbox.find(record => record.key === key);
      if (!record || record.payloadHash !== hash) return;
      if (record.state === 'refused' && record.reason === 'sender_cancelled') { result = 'cancelled'; return; }
      if (!active(record) || record.heldMessage.machine !== machine) { result = 'too_late'; return; }
      result = 'cancelled';
      Object.assign(record, { state: 'refused', reason: 'sender_cancelled', updatedAt: new Date(this.now()).toISOString(),
        result: answer('cancelled', record.heldMessage.body.callId, 'Cancelled by the sender before delivery.') });
      delete record.heldMessage;
    }, this.now(), precondition(current));
    current(); return result;
  }

  drain(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.draining) { this.drainAgain = true; return this.draining; }
    const pending = Promise.resolve().then(async () => {
      do { this.drainAgain = false; await this.drainPass(); } while (this.drainAgain);
    }).finally(() => {
      if (this.draining !== pending) return;
      this.draining = undefined;
      if (this.drainAgain && !this.closed) return this.drain();
    });
    this.draining = pending;
    return pending;
  }

  private async settle(key: string, state: 'refused' | 'indeterminate' | 'delivered', reason: string, result: AgentToolRunResult): Promise<void> {
    await this.store.update(file => {
      const record = file.inbox.find(record => record.key === key);
      if (!record?.heldMessage) return;
      Object.assign(record, { state, reason, result: boundedDeliveryResult(result), updatedAt: new Date(this.now()).toISOString() });
      if (state === 'delivered' && reason === 'runtime_queued') record.runtimeQueueSession = this.hooks.runtimeQueueSession;
      delete record.heldMessage;
    }, this.now());
  }

  private async drainPass(): Promise<void> {
    if (this.store.get().inbox.some(record => record.heldCall && Date.parse(record.heldCall.expiresAt) <= this.now())) {
      await this.store.update(file => {
        for (const record of file.inbox) if (record.heldCall && Date.parse(record.heldCall.expiresAt) <= this.now()) delete record.heldCall;
      }, this.now());
    }
    const blocked = new Set<string>();
    for (const record of this.store.get().inbox) {
      if (this.closed) return;
      if (record.heldMessage && record.state === 'claimed') {
        await this.settle(record.key, 'indeterminate', 'held_delivery_unconfirmed', answer('unknown', record.heldMessage.body.callId, 'The receiver restarted during input acceptance; this message will not be retried.', true));
        continue;
      }
      if (!active(record)) continue;
      const held = record.heldMessage, id = held.body.callId;
      const lane = JSON.stringify([held.machine, held.body.from.agentId, held.body.to]);
      if (Date.parse(held.expiresAt) <= this.now()) {
        await this.settle(record.key, 'refused', 'held_message_expired', answer('not_delivered', id, 'Not delivered: expired.', true)); continue;
      }
      let check: () => void;
      try { check = this.hooks.capture(record); check(); }
      catch { /* telemetry-exempt: record an explicit refusal when authority retires. */ await this.settle(record.key, 'refused', 'authorization_revoked', answer('not_delivered', id, 'Not delivered: authorization revoked.', true)); continue; }
      if (blocked.has(lane) || !this.hooks.ready(held.body.to) || this.hooks.available?.(record) === false) { blocked.add(lane); continue; }
      let claimed = false, started = false;
      const current = () => {
        if (this.closed) throw new Error('held_delivery_service_retired');
        check();
        if (Date.parse(held.expiresAt) <= this.now()) throw new Error('held_message_expired');
      };
      try {
        this.inFlight.add(record.key);
        await this.store.update(file => {
          const saved = file.inbox.find(value => value.key === record.key);
          if (!saved || !active(saved) || saved.payloadHash !== record.payloadHash) return;
          current();
          if (!this.hooks.ready(held.body.to) || this.hooks.available?.(record) === false) return;
          saved.state = 'claimed'; saved.updatedAt = new Date(this.now()).toISOString(); claimed = true;
        }, this.now(), precondition(current));
        if (!claimed) { blocked.add(lane); continue; }
        current();
        // The sole source check follows the native claim. A failed/uncertain
        // check closes this attempt without input, rather than replaying it.
        const authorized = await this.hooks.authorize(record);
        current();
        if (authorized !== 'allow') {
          await this.settle(record.key, 'refused', authorized === 'refused' ? 'authorization_revoked' : 'held_source_unavailable',
            answer('not_delivered', id, authorized === 'refused' ? 'Not delivered: sender permission revoked.' : 'Not delivered: current sender authorization could not be confirmed.', true));
          continue;
        }
        started = true;
        const result = await this.hooks.run(record, current);
        const classification = result.annexDelivery?.state ?? (result.isError ? 'indeterminate' : 'delivered');
        if (classification === 'retry_later') {
          // Only the ordinary receiving tool's explicit no-input readiness refusal may release a claim.
          if (result.annexDelivery?.reason !== 'target_not_ready') throw new Error('held_delivery_unconfirmed');
          await this.store.update(file => {
            const saved = file.inbox.find(value => value.key === record.key)!;
            saved.state = 'retry_later'; saved.reason = 'sleeping_held'; saved.updatedAt = new Date(this.now()).toISOString();
          }, this.now());
          blocked.add(lane); continue;
        }
        await this.settle(record.key, classification === 'delivered' && !result.isError ? 'delivered' : classification === 'refused' ? 'refused' : 'indeterminate',
          result.annexDelivery?.reason ?? (result.isError ? 'held_delivery_unconfirmed' : 'held_message_delivered'), result);
      } catch {
        // telemetry-exempt: persist the known refusal or uncertain outcome; never replay uncertain input.
        const expired = Date.parse(held.expiresAt) <= this.now();
        if (claimed) await this.settle(record.key, started ? 'indeterminate' : 'refused', started ? 'held_delivery_unconfirmed' : expired ? 'held_message_expired' : 'authorization_revoked',
          answer(started ? 'unknown' : 'not_delivered', id, started ? 'Input acceptance is unknown; this message will not be retried.' : expired ? 'Not delivered: expired.' : 'Not delivered: authorization revoked.', true));
        blocked.add(lane);
      } finally { this.inFlight.delete(record.key); }
    }
  }
}
