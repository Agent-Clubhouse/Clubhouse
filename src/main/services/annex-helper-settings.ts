import { MAX_HELPER_LIMIT } from '../../shared/orchestration-policy';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import type { HelperSettingsIntent, HelperSettingsReceipt, HelperSettingsChange, RemoteHelperSettings } from '../../shared/remote-helper-settings';
export class HelperSettingsError extends Error { constructor(readonly code: string) { super(code); } }
export interface HelperSettingsHost {
  read(): Promise<RemoteHelperSettings>;
  change(change: HelperSettingsChange, current: () => void): Promise<void>;
}
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const cap = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_HELPER_LIMIT;
export function parseHelperSettingsIntent(raw: unknown): HelperSettingsIntent {
  if (!obj(raw) || Object.keys(raw).some(k => !['operation', 'admission', 'change'].includes(k)) || typeof raw.operation !== 'string' || !/^[a-f0-9-]{36}$/.test(raw.operation)
    || typeof raw.admission !== 'string' || !raw.admission || raw.admission.length > 2048 || !obj(raw.change)) throw new HelperSettingsError('invalid_helper_settings_intent');
  const c = raw.change;
  if (Object.keys(c).some(k => !['key', 'value', 'expected'].includes(k)) || !['defaultTemplate', 'templateChoice', 'globalHelperCap'].includes(c.key as string)
    || c.key === 'defaultTemplate' && [c.value, c.expected].some(v => typeof v !== 'string' || !v || v.length > 200)
    || c.key === 'templateChoice' && [c.value, c.expected].some(v => typeof v !== 'boolean')
    || c.key === 'globalHelperCap' && (!cap(c.value) || !cap(c.expected))) throw new HelperSettingsError('invalid_helper_settings_intent');
  return structuredClone(raw) as unknown as HelperSettingsIntent;
}
export class AnnexHelperSettings {
  private readonly secret = randomBytes(32);
  private lastTime = -Infinity;
  private readonly receipts = new Map<string, { owner: string; key: string; receipt: HelperSettingsReceipt; work: Promise<HelperSettingsReceipt>; expires: number }>();
  constructor(private readonly host: HelperSettingsHost, private readonly now = Date.now) {}
  private time() { return this.lastTime = Math.max(this.lastTime, this.now()); }
  private prune() { for (const [id, r] of this.receipts) if (r.receipt.state !== 'pending' && r.expires < this.time()) this.receipts.delete(id); }
  admission(owner: string, current: () => void) {
    current(); const operation = randomUUID();
    const payload = Buffer.from(JSON.stringify({ operation, owner: createHash('sha256').update(owner).digest('hex'), expires: this.time() + 5 * 60000 })).toString('base64url');
    return { operation, admission: `${payload}.${createHmac('sha256', this.secret).update(payload).digest('hex')}` };
  }
  private checkAdmission(owner: string, intent: HelperSettingsIntent) {
    const [payload, signature, extra] = intent.admission.split('.');
    if (!payload || !signature || extra !== undefined || !/^[a-f0-9]{64}$/.test(signature)
      || !timingSafeEqual(createHmac('sha256', this.secret).update(payload).digest(), Buffer.from(signature, 'hex'))) throw new HelperSettingsError('helper_settings_admission_invalid');
    let raw: unknown;
    try { raw = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { throw new HelperSettingsError('helper_settings_admission_invalid'); }
    if (!obj(raw) || raw.operation !== intent.operation || raw.owner !== createHash('sha256').update(owner).digest('hex') || typeof raw.expires !== 'number' || !Number.isSafeInteger(raw.expires)) throw new HelperSettingsError('helper_settings_admission_invalid');
    if (this.time() >= raw.expires) throw new HelperSettingsError('helper_settings_admission_expired');
  }
  async read(current: () => void) { current(); const result = await this.host.read(); current(); return result; }
  status(owner: string, operation: string, current: () => void) {
    this.prune(); current(); const r = this.receipts.get(operation);
    if (!r || r.owner !== owner) throw new HelperSettingsError('helper_settings_outcome_unknown');
    return structuredClone(r.receipt);
  }
  async submit(owner: string, raw: unknown, current: () => void) {
    this.prune(); current(); const intent = parseHelperSettingsIntent(raw), c = intent.change;
    const key = JSON.stringify([intent.admission, c.key, c.value, c.expected]);
    const old = this.receipts.get(intent.operation);
    if (old) {
      if (old.owner !== owner || old.key !== key) throw new HelperSettingsError('helper_settings_intent_conflict');
      return structuredClone(await old.work);
    }
    this.checkAdmission(owner, intent);
    if (this.receipts.size >= 512) throw new HelperSettingsError('helper_settings_receipt_budget');
    const receipt: HelperSettingsReceipt = { operation: intent.operation, state: 'pending' };
    const record = { owner, key, receipt, work: Promise.resolve(receipt), expires: this.time() + 15 * 60000 };
    this.receipts.set(intent.operation, record);
    record.work = Promise.resolve().then(async () => {
      try { current(); await this.host.change(c, current); receipt.state = 'completed'; }
      catch (err) { receipt.state = 'rejected'; receipt.error = err instanceof HelperSettingsError ? err.code : 'helper_settings_change_failed'; }
      record.expires = this.time() + 15 * 60000; return receipt;
    });
    return structuredClone(await record.work);
  }
}
