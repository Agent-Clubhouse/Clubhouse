import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { isRecord } from '../../shared/records';

/** A refusal the controller may read: a stable code and, for some, a detail. */
export class IntentError extends Error { constructor(readonly code: string, readonly detail?: string) { super(code); } }

interface Intent { operation: string; admission: string; change: unknown }
interface IntentReceipt { operation: string; state: 'pending' | 'completed' | 'rejected'; error?: string; detail?: string }
interface Stored<Receipt> { owner: string; fingerprint: string; receipt: Receipt; expires: number; work: Promise<Receipt> }

interface LedgerKind<I extends Intent, Receipt> {
  /** Starts every code this ledger refuses with. */
  prefix: string;
  Refusal: new (code: string) => IntentError;
  maxReceipts: number;
  parse(raw: unknown): I;
  change(change: I['change'], current: () => void): Promise<Omit<Receipt, 'operation' | 'state'> | void>;
}

const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : isRecord(value)
  ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value) ?? 'null';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Human management only. A duplicate operation observes its original outcome, never runs again. */
export class AnnexIntentLedger<I extends Intent, Receipt extends IntentReceipt> {
  private readonly receipts = new Map<string, Stored<Receipt>>();
  private readonly secret = randomBytes(32);
  private lastTime = -Infinity;
  constructor(private readonly kind: LedgerKind<I, Receipt>, private readonly now: () => number) {}
  private refusal(reason: string) { return new this.kind.Refusal(`${this.kind.prefix}_${reason}`); }
  private time() { return this.lastTime = Math.max(this.lastTime, this.now()); }
  private prune() {
    for (const [id, r] of this.receipts) if (r.receipt.state !== 'pending' && r.expires < this.time()) this.receipts.delete(id);
  }
  private sign(payload: string) { return createHmac('sha256', this.secret).update(payload).digest(); }
  /** Stateless, process-bound admission. The host chooses every ID; no caller can remint a forgotten ID. */
  admission(owner: string, current: () => void): { operation: string; admission: string } {
    current();
    const operation = randomUUID();
    // Five minutes to submit; every consumed receipt lives at least fifteen minutes after completion.
    const payload = Buffer.from(JSON.stringify({ operation, owner: sha256(owner), expires: this.time() + 5 * 60000 })).toString('base64url');
    return { operation, admission: `${payload}.${this.sign(payload).toString('hex')}` };
  }
  private checkAdmission(owner: string, intent: I): void {
    const [payload, signature, extra] = intent.admission.split('.');
    if (!payload || !signature || extra !== undefined || !/^[a-f0-9]{64}$/.test(signature)
      || !timingSafeEqual(this.sign(payload), Buffer.from(signature, 'hex'))) throw this.refusal('admission_invalid');
    let value: unknown;
    try { value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
    catch { throw this.refusal('admission_invalid'); }
    if (!isRecord(value) || value.operation !== intent.operation || value.owner !== sha256(owner)
      || typeof value.expires !== 'number' || !Number.isSafeInteger(value.expires)) throw this.refusal('admission_invalid');
    if (this.time() >= value.expires) throw this.refusal('admission_expired');
  }
  status(owner: string, operation: string, current: () => void): Receipt {
    this.prune(); current(); const r = this.receipts.get(operation);
    if (!r || r.owner !== owner) throw this.refusal('outcome_unknown');
    return structuredClone(r.receipt);
  }
  async submit(owner: string, raw: unknown, current: () => void): Promise<Receipt> {
    this.prune(); current(); const intent = this.kind.parse(raw);
    const fingerprint = sha256(canonical([intent.admission, intent.change]));
    const existing = this.receipts.get(intent.operation);
    if (existing) {
      if (existing.owner !== owner || existing.fingerprint !== fingerprint) throw this.refusal('intent_conflict');
      return structuredClone(await existing.work);
    }
    this.checkAdmission(owner, intent);
    if (this.receipts.size >= this.kind.maxReceipts) throw this.refusal('receipt_budget');
    const receipt = { operation: intent.operation, state: 'pending' } as Receipt;
    const stored: Stored<Receipt> = { owner, fingerprint, receipt, expires: this.time() + 15 * 60_000, work: Promise.resolve(receipt) };
    // Reserve before the first await, including while a group-project host lock is held.
    this.receipts.set(intent.operation, stored);
    stored.work = Promise.resolve().then(async () => {
      try { current(); Object.assign(receipt, await this.kind.change(intent.change, current), { state: 'completed' }); }
      catch (err) {
        const refused = err instanceof this.kind.Refusal ? err : null;
        receipt.state = 'rejected'; receipt.error = refused?.code ?? `${this.kind.prefix}_change_failed`;
        if (refused?.detail) receipt.detail = refused.detail.slice(0, 2000);
      }
      stored.expires = this.time() + 15 * 60_000;
      return receipt;
    });
    return structuredClone(await stored.work);
  }
}
