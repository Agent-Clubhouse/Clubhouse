import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import type { HumanActionChange, RemoteActionAdmission, RemoteActionIntent, RemoteActionReceipt, RemoteActionsCatalog, RemoteActionHistory } from '../../shared/remote-actions';

export class AnnexActionsError extends Error { constructor(readonly code: string, readonly detail?: string) { super(code); } }
export interface HumanActionsHost {
  catalog(): Promise<RemoteActionsCatalog>;
  history(id: string): RemoteActionHistory;
  change(change: HumanActionChange, current: () => void): Promise<Omit<RemoteActionReceipt, 'operation' | 'state'>>;
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 200;
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : record(value)
  ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value) ?? 'null';
export function parseActionIntent(raw: unknown): RemoteActionIntent {
  if (!record(raw) || Object.keys(raw).some(k => !['operation', 'admission', 'change'].includes(k)) || typeof raw.operation !== 'string'
    || !/^[a-f0-9-]{36}$/.test(raw.operation) || typeof raw.admission !== 'string' || raw.admission.length > 2048 || !raw.admission || !record(raw.change)) throw new AnnexActionsError('invalid_action_intent');
  const c = raw.change;
  const keys = c.type === 'create' ? ['type', 'input', 'groupProjectId'] : c.type === 'update' ? ['type', 'id', 'input', 'expected']
    : c.type === 'enable' ? ['type', 'id', 'enabled', 'expected'] : ['type', 'id', 'expected'];
  if (!['create', 'update', 'enable', 'delete', 'run'].includes(c.type as string) || Object.keys(c).some(k => !keys.includes(k))
    || (c.type === 'create' || c.type === 'update') && !record(c.input)
    || c.type === 'create' && c.groupProjectId !== undefined && !text(c.groupProjectId)
    || c.type !== 'create' && (!text(c.id) || typeof c.expected !== 'string' || !/^[a-f0-9]{64}$/.test(c.expected))
    || c.type === 'enable' && typeof c.enabled !== 'boolean') throw new AnnexActionsError('invalid_action_intent');
  return structuredClone(raw) as unknown as RemoteActionIntent;
}
interface Stored { owner: string; fingerprint: string; receipt: RemoteActionReceipt; expires: number; work: Promise<RemoteActionReceipt> }
/** Human management only. A duplicate operation observes its original outcome, never runs again. */
export class AnnexActions {
  private readonly receipts = new Map<string, Stored>();
  private readonly secret = randomBytes(32);
  private lastTime = -Infinity;
  constructor(private readonly host: HumanActionsHost, private readonly now = Date.now) {}
  private time() { return this.lastTime = Math.max(this.lastTime, this.now()); }
  private prune() {
    for (const [id, r] of this.receipts) if (r.receipt.state !== 'pending' && r.expires < this.time()) this.receipts.delete(id);
  }
  /** Stateless, process-bound admission. The host chooses every ID; no caller can remint a forgotten ID. */
  admission(owner: string, current: () => void): RemoteActionAdmission {
    current();
    const operation = randomUUID();
    // Five minutes to submit; every consumed receipt lives at least fifteen minutes after completion.
    const payload = Buffer.from(JSON.stringify({ operation, owner: createHash('sha256').update(owner).digest('hex'), expires: this.time() + 5 * 60000 })).toString('base64url');
    return { operation, admission: `${payload}.${createHmac('sha256', this.secret).update(payload).digest('hex')}` };
  }
  private checkAdmission(owner: string, intent: RemoteActionIntent): void {
    const [payload, signature, extra] = intent.admission.split('.');
    if (!payload || !signature || extra !== undefined || !/^[a-f0-9]{64}$/.test(signature)) throw new AnnexActionsError('action_admission_invalid');
    const expected = createHmac('sha256', this.secret).update(payload).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw new AnnexActionsError('action_admission_invalid');
    let value: unknown;
    try { value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
    catch { throw new AnnexActionsError('action_admission_invalid'); }
    if (!record(value) || value.operation !== intent.operation || value.owner !== createHash('sha256').update(owner).digest('hex')
      || typeof value.expires !== 'number' || !Number.isSafeInteger(value.expires)) throw new AnnexActionsError('action_admission_invalid');
    if (this.time() >= value.expires) throw new AnnexActionsError('action_admission_expired');
  }
  async catalog(current: () => void) { current(); const result = await this.host.catalog(); current(); return result; }
  history(id: string, current: () => void) {
    current(); if (!text(id)) throw new AnnexActionsError('invalid_action_id');
    const result = this.host.history(id); current(); return result;
  }
  status(owner: string, operation: string, current: () => void): RemoteActionReceipt {
    this.prune(); current(); const r = this.receipts.get(operation);
    if (!r || r.owner !== owner) throw new AnnexActionsError('action_outcome_unknown');
    return structuredClone(r.receipt);
  }
  async submit(owner: string, raw: unknown, current: () => void): Promise<RemoteActionReceipt> {
    this.prune(); current(); const intent = parseActionIntent(raw);
    const fingerprint = createHash('sha256').update(canonical([intent.admission, intent.change])).digest('hex');
    const existing = this.receipts.get(intent.operation);
    if (existing) {
      if (existing.owner !== owner || existing.fingerprint !== fingerprint) throw new AnnexActionsError('action_intent_conflict');
      return structuredClone(await existing.work);
    }
    this.checkAdmission(owner, intent);
    if (this.receipts.size >= 1024) throw new AnnexActionsError('action_receipt_budget');
    const receipt: RemoteActionReceipt = { operation: intent.operation, state: 'pending' };
    const stored: Stored = { owner, fingerprint, receipt, expires: this.time() + 15 * 60_000, work: Promise.resolve(receipt) };
    // Reserve before the first await, including while a group-project host lock is held.
    this.receipts.set(intent.operation, stored);
    stored.work = Promise.resolve().then(async () => {
      try { current(); Object.assign(receipt, await this.host.change(intent.change, current), { state: 'completed' }); }
      catch (err) {
        receipt.state = 'rejected'; receipt.error = err instanceof AnnexActionsError ? err.code : 'action_change_failed';
        if (err instanceof AnnexActionsError && err.detail) receipt.detail = err.detail.slice(0, 2000);
      }
      stored.expires = this.time() + 15 * 60_000;
      return receipt;
    });
    return structuredClone(await stored.work);
  }
}
