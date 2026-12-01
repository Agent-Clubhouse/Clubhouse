import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { AGENT_HELPER_TEMPLATE_LIMITS as LIMIT, isAgentHelperTemplateTarget, type AgentHelperTemplateAdmission,
  type AgentHelperTemplateChange, type AgentHelperTemplateReceipt, type AgentHelperTemplateTarget, type AgentHelperTemplateView } from '../../shared/remote-agent-helper-template';
export class AgentHelperTemplateError extends Error { constructor(readonly code: string) { super(code); } }
const fail = (code: string): never => { throw new AgentHelperTemplateError(code); };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const value = (v: unknown): v is string | null => v === null || typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
export function parseAgentHelperTemplateChange(raw: unknown): AgentHelperTemplateChange {
  if (!object(raw) || Object.keys(raw).some(k => !['target', 'revision', 'expected', 'value'].includes(k))
    || !isAgentHelperTemplateTarget(raw.target) || typeof raw.revision !== 'string' || !/^[a-f0-9]{64}$/.test(raw.revision)
    || !value(raw.expected) || !value(raw.value)) return fail('agent_helper_template_invalid');
  return structuredClone(raw) as unknown as AgentHelperTemplateChange;
}
export interface PreparedAgentHelperTemplate {
  view: AgentHelperTemplateView;
  apply(value: string | null, current: () => void): Promise<Pick<AgentHelperTemplateReceipt, 'applied' | 'persistence' | 'error'>>;
  close(): Promise<void>;
}
export interface AgentHelperTemplateHost { prepare(target: AgentHelperTemplateTarget, current: () => void): Promise<PreparedAgentHelperTemplate> }
async function release(prepared?: PreparedAgentHelperTemplate) {
  try { await prepared?.close(); } catch { /* Lease cleanup cannot reinterpret an accepted native effect. */ }
}
interface RecordEntry { owner: string; token: string; expires: number; preparing: boolean; prepared?: PreparedAgentHelperTemplate;
  change: AgentHelperTemplateChange; receipt?: AgentHelperTemplateReceipt; work?: Promise<void> }
/** Bounded original-owner admissions; forgotten/expired IDs can never be admitted by submit. */
export class AnnexAgentHelperTemplates {
  private readonly records = new Map<string, RecordEntry>();
  private time: number; private elapsed: number; private timer?: ReturnType<typeof setTimeout>; private closed = false;
  constructor(private readonly host: AgentHelperTemplateHost, private readonly wall = Date.now, private readonly clock = () => performance.now()) { this.time = wall(); this.elapsed = clock(); }
  private now() { const wall = this.wall(), elapsed = this.clock(); if (!Number.isSafeInteger(wall) || !Number.isFinite(elapsed)) return fail('agent_helper_template_unavailable');
    this.time = Math.max(wall, this.time + Math.max(0, elapsed - this.elapsed)); this.elapsed = Math.max(this.elapsed, elapsed); return this.time; }
  private open() { if (this.closed) fail('agent_helper_template_unavailable'); }
  private prune() {
    const now = this.now();
    for (const [id, r] of this.records) if (!r.preparing && r.receipt?.state !== 'pending' && r.expires <= now) {
      this.records.delete(id); void release(r.prepared);
    }
    clearTimeout(this.timer);
    const deadlines = [...this.records.values()].filter(r => !r.preparing && r.receipt?.state !== 'pending').map(r => r.expires);
    if (deadlines.length && !this.closed) { this.timer = setTimeout(() => { try { this.prune(); } catch { this.close(); } }, Math.max(1, Math.min(...deadlines) - this.now())); this.timer.unref(); }
  }
  close() { this.closed = true; clearTimeout(this.timer); for (const r of this.records.values()) if (r.receipt?.state !== 'pending') void release(r.prepared); }
  async read(target: AgentHelperTemplateTarget, current: () => void): Promise<AgentHelperTemplateView> {
    this.open(); current(); if (!isAgentHelperTemplateTarget(target)) return fail('agent_helper_template_invalid');
    const prepared = await this.host.prepare(target, current);
    try { current(); return structuredClone(prepared.view); } finally { await release(prepared); }
  }
  async admit(owner: string, raw: unknown, current: () => void): Promise<AgentHelperTemplateAdmission> {
    this.open(); current(); this.prune(); const change = parseAgentHelperTemplateChange(raw);
    if (!owner || this.records.size >= LIMIT.records) return fail('agent_helper_template_busy');
    const operation = randomUUID(), record: RecordEntry = { owner, change, token: randomBytes(32).toString('hex'), expires: this.now() + LIMIT.admissionMs, preparing: true };
    this.records.set(operation, record); // Reserve BEFORE asynchronous host resolution.
    try {
      const prepared = record.prepared = await this.host.prepare(change.target, current); this.open(); current();
      if (this.now() >= record.expires || prepared.view.revision !== change.revision || prepared.view.value !== change.expected) return fail('agent_helper_template_stale');
      if (change.value !== null && !prepared.view.templates.some(t => t.id === change.value)) return fail('agent_helper_template_missing');
      return { operation, admission: record.token };
    } catch (error) { this.records.delete(operation); await release(record.prepared); throw error; }
    finally { record.preparing = false; this.prune(); }
  }
  async submit(owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void): Promise<AgentHelperTemplateReceipt> {
    this.open(); current(); this.prune();
    if (!object(raw) || Object.keys(raw).some(k => !['operation', 'admission'].includes(k)) || typeof raw.operation !== 'string' || typeof raw.admission !== 'string') return fail('agent_helper_template_invalid');
    const record = this.records.get(raw.operation);
    if (!record || record.owner !== owner || record.token !== raw.admission || record.preparing) return fail('agent_helper_template_admission_invalid');
    if (record.receipt) { if (record.work) track?.(record.work); return structuredClone(record.receipt); }
    if (this.now() >= record.expires || !record.prepared) return fail('agent_helper_template_expired');
    record.receipt = { operation: raw.operation, target: structuredClone(record.change.target), state: 'pending', applied: null, persistence: 'not_observed' };
    record.work = Promise.resolve().then(async () => {
      try {
        // Authority and freshness fence the native cache acceptance only. Persistence observation does not reapply it.
        const fence = () => { this.open(); current(); if (this.now() >= record.expires) fail('agent_helper_template_expired'); };
        const result = await record.prepared!.apply(record.change.value, fence);
        Object.assign(record.receipt!, result);
      } catch (error) {
        // Adapter must return uncertainty after native acceptance begins; only typed pre-effect refusals reach here.
        record.receipt!.applied = error instanceof AgentHelperTemplateError ? false : null;
        record.receipt!.persistence = 'unknown';
        record.receipt!.error = error instanceof AgentHelperTemplateError ? error.code : 'agent_helper_template_outcome_unknown';
      } finally { record.receipt!.state = 'settled'; record.expires = this.now() + LIMIT.receiptMs; await release(record.prepared); delete record.prepared; this.prune(); }
    });
    track?.(record.work);
    return structuredClone(record.receipt);
  }
  status(owner: string, operation: string, current: () => void): AgentHelperTemplateReceipt {
    this.open(); current(); this.prune(); const r = this.records.get(operation);
    if (!r || r.owner !== owner || !r.receipt) return fail('agent_helper_template_outcome_unknown');
    return structuredClone(r.receipt);
  }
}
