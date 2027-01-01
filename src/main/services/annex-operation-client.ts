import { randomUUID } from 'crypto';
import { OPERATION_CAPABILITIES_PATH, OPERATION_RECEIPT_FIELD, OPERATION_RECEIPT_PATH, isOperationReceipt, operationRefusalProof,
  type OperationOutcome, type OperationReceiptClaim, type OperationReply } from '../../shared/operation-receipt';
import { operationIntentHash } from './operation-receipts';

interface Attempt {
  id: string; host: string; trust: string; hash: string; key: string; createdAt: number;
  claim?: OperationReceiptClaim; legacy: boolean; sent: boolean; uncertain: boolean;
  state: 'not-sent' | 'pending' | 'unknown';
  resolved?: boolean;
  message?: string;
  sending?: Promise<unknown>;
}
interface Dependencies {
  trust(host: string): string | undefined;
  request(host: string, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<OperationReply>;
}
class TerminalHttpError extends Error {}
const MAX_ATTEMPTS = 2048;
const RETENTION_MS = 30 * 60_000;

/** One dispatch per retained intent. Lookup never calls the write transport. */
export class AnnexOperationClient {
  private attempts = new Map<string, Attempt>();
  private intents = new Map<string, Attempt>();
  constructor(private deps: Dependencies, private now = Date.now, private uuid: () => string = randomUUID) {}
  private current(attempt: Attempt): boolean { return this.deps.trust(attempt.host) === attempt.trust; }
  private outcome(attempt: Attempt, reason?: string): OperationOutcome {
    const state = attempt.state;
    const lookup = attempt.claim && this.current(attempt) ? 'available' : 'unavailable';
    return { ok: false, message: reason ?? attempt.message ?? (state === 'not-sent' ? 'Not sent. The computer could not confirm its operation protocol.'
      : state === 'pending' ? 'The original operation is still pending. Check its outcome before trying again.'
      : 'The original operation outcome is unknown. It may have taken effect. Do not submit it again.'),
    operationReceipt: { id: attempt.id, host: attempt.host, state, lookup } };
  }
  private terminal(attempt: Attempt, response: OperationReply): unknown {
    if (response.status >= 200 && response.status < 300) {
      if (response.status === 202 || !response.body || typeof response.body !== 'object'
        || typeof (response.body as { ok?: unknown }).ok !== 'boolean') throw new Error('Invalid terminal operation result');
    }
    this.intents.delete(attempt.key);
    attempt.resolved = true;
    if (response.status >= 200 && response.status < 300) return response.body;
    throw new TerminalHttpError(`HTTP ${response.status}: ${JSON.stringify(response.body).slice(0, 200)}`);
  }
  async send(host: string, path: string, body: Record<string, unknown>): Promise<unknown> {
    // A detached JSON body keeps late caller changes out of both the intent hash and the dispatch.
    const intent = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
    const hash = operationIntentHash(path, intent), key = JSON.stringify([host, hash]);
    const previous = this.intents.get(key);
    if (previous) {
      // A new pairing cannot turn an unresolved original intent into a fresh dispatch.
      if (!this.current(previous)) previous.state = 'unknown';
      return previous.sending ?? this.outcome(previous);
    }
    const trust = this.deps.trust(host);
    if (!trust) throw new Error('Not sent. The original computer is no longer paired.');
    for (const [id, attempt] of this.attempts) {
      if ((!attempt.uncertain || attempt.resolved) && !attempt.sending && this.now() - attempt.createdAt >= RETENTION_MS) this.attempts.delete(id);
    }
    if (this.attempts.size >= MAX_ATTEMPTS) throw new Error('Not sent. Operation receipt capacity is full.');
    // Allocate the handle under the selected host/intent before the first network request.
    const attempt: Attempt = { id: this.uuid(), host, trust, hash, key, createdAt: this.now(), legacy: false, sent: false, uncertain: false, state: 'not-sent' };
    this.attempts.set(attempt.id, attempt);
    this.intents.set(key, attempt);
    attempt.sending = this.dispatch(attempt, path, intent);
    try { return await attempt.sending; }
    finally { attempt.sending = undefined; }
  }
  private async dispatch(attempt: Attempt, path: string, body: Record<string, unknown>): Promise<unknown> {
    try {
      const capability = await this.deps.request(attempt.host, 'GET', OPERATION_CAPABILITIES_PATH);
      if (!this.current(attempt)) throw new Error('Pairing changed before dispatch');
      const advertised = capability.body as { version?: unknown; epoch?: unknown } | null;
      if (capability.status === 200 && advertised?.version === 1 && typeof advertised.epoch === 'string'
        && /^[0-9a-f-]{36}$/i.test(advertised.epoch)) {
        attempt.claim = { version: 1, epoch: advertised.epoch, intentId: attempt.id };
      } else if (capability.status === 404 && (capability.body as { error?: unknown } | null)?.error === 'not_found') {
        // Only an authenticated, explicit unsupported route confirms a legacy host.
        attempt.legacy = true;
      } else throw new Error('Operation capability was not confirmed');
      if (!this.current(attempt)) throw new Error('Pairing changed before dispatch');
      attempt.sent = true; // From here any transport failure may be after the effect.
      const response = await this.deps.request(attempt.host, 'POST', path,
        attempt.claim ? { ...body, [OPERATION_RECEIPT_FIELD]: attempt.claim } : body);
      if (!this.current(attempt)) throw new Error('Original pairing changed');
      if (response.status === 202) {
        if (!attempt.claim || !isOperationReceipt(response.body, attempt.claim, attempt.hash)) throw new Error('Invalid operation receipt');
        if (response.body.state === 'completed') return this.terminal(attempt, response.body.response!);
        attempt.state = response.body.state;
        attempt.uncertain = true;
        return this.outcome(attempt);
      }
      if (response.status >= 400 && (!attempt.claim || !operationRefusalProof(response.refusalProof, attempt.claim, attempt.hash))) {
        attempt.state = 'unknown';
        attempt.uncertain = true;
        attempt.message = `Outcome unknown. The original request returned HTTP ${response.status}: ${JSON.stringify(response.body).slice(0, 200)}. This does not prove whether it took effect. Check its original receipt; do not submit it again.`;
        return this.outcome(attempt);
      }
      return this.terminal(attempt, response);
    } catch (error) {
      if (error instanceof TerminalHttpError) throw error;
      attempt.state = attempt.sent ? 'unknown' : 'not-sent';
      attempt.uncertain = attempt.sent;
      if (!attempt.sent) this.intents.delete(attempt.key);
      return this.outcome(attempt);
    }
  }
  async lookup(host: string, id: string): Promise<unknown> {
    const attempt = this.attempts.get(id);
    if (!attempt || attempt.host !== host || !attempt.uncertain) throw new Error('No uncertain operation for this computer and handle.');
    if (!this.current(attempt)) {
      attempt.state = 'unknown';
      return this.outcome(attempt, 'Outcome unknown. The original pairing is no longer authorized for lookup.');
    }
    if (!attempt.claim) return this.outcome(attempt, 'Outcome unknown. This older computer does not support receipt lookup. Do not submit again.');
    try {
      const query = new URLSearchParams({ epoch: attempt.claim.epoch, intentId: attempt.id, intentHash: attempt.hash });
      const response = await this.deps.request(attempt.host, 'GET', `${OPERATION_RECEIPT_PATH}?${query}`);
      if (!this.current(attempt) || response.status !== 200 || !isOperationReceipt(response.body, attempt.claim, attempt.hash)) {
        attempt.state = 'unknown';
        return this.outcome(attempt, 'Outcome unknown. The original receipt is missing, expired, or no longer authorized. Do not submit again.');
      }
      if (response.body.state === 'completed') return this.terminal(attempt, response.body.response!);
      attempt.state = response.body.state;
      attempt.message = undefined;
      return this.outcome(attempt);
    } catch (error) {
      // telemetry-exempt: returned as an error or unknown outcome; the caller is told not to submit again.
      if (error instanceof TerminalHttpError) return { ok: false, message: `The original operation returned an error. Earlier effects may remain. ${error.message}` };
      attempt.state = 'unknown';
      return this.outcome(attempt);
    }
  }
}
