import type { HumanActionChange, RemoteActionIntent, RemoteActionReceipt, RemoteActionsCatalog, RemoteActionHistory } from '../../shared/remote-actions';
import { isRecord } from '../../shared/records';
import { AnnexIntentLedger, IntentError } from './annex-intent-ledger';

export class AnnexActionsError extends IntentError {}
export interface HumanActionsHost {
  catalog(): Promise<RemoteActionsCatalog>;
  history(id: string): RemoteActionHistory;
  change(change: HumanActionChange, current: () => void): Promise<Omit<RemoteActionReceipt, 'operation' | 'state'>>;
}
const text = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 200;
export function parseActionIntent(raw: unknown): RemoteActionIntent {
  if (!isRecord(raw) || Object.keys(raw).some(k => !['operation', 'admission', 'change'].includes(k)) || typeof raw.operation !== 'string'
    || !/^[a-f0-9-]{36}$/.test(raw.operation) || typeof raw.admission !== 'string' || raw.admission.length > 2048 || !raw.admission || !isRecord(raw.change)) throw new AnnexActionsError('invalid_action_intent');
  const c = raw.change;
  const keys = c.type === 'create' ? ['type', 'input', 'groupProjectId'] : c.type === 'update' ? ['type', 'id', 'input', 'expected']
    : c.type === 'enable' ? ['type', 'id', 'enabled', 'expected'] : ['type', 'id', 'expected'];
  if (!['create', 'update', 'enable', 'delete', 'run'].includes(c.type as string) || Object.keys(c).some(k => !keys.includes(k))
    || (c.type === 'create' || c.type === 'update') && !isRecord(c.input)
    || c.type === 'create' && c.groupProjectId !== undefined && !text(c.groupProjectId)
    || c.type !== 'create' && (!text(c.id) || typeof c.expected !== 'string' || !/^[a-f0-9]{64}$/.test(c.expected))
    || c.type === 'enable' && typeof c.enabled !== 'boolean') throw new AnnexActionsError('invalid_action_intent');
  return structuredClone(raw) as unknown as RemoteActionIntent;
}
export class AnnexActions extends AnnexIntentLedger<RemoteActionIntent, RemoteActionReceipt> {
  constructor(private readonly host: HumanActionsHost, now = Date.now) {
    super({ prefix: 'action', Refusal: AnnexActionsError, maxReceipts: 1024, parse: parseActionIntent, change: (change, current) => host.change(change, current) }, now);
  }
  async catalog(current: () => void) { current(); const result = await this.host.catalog(); current(); return result; }
  history(id: string, current: () => void) {
    current(); if (!text(id)) throw new AnnexActionsError('invalid_action_id');
    const result = this.host.history(id); current(); return result;
  }
}
