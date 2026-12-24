import { MAX_HELPER_LIMIT } from '../../shared/orchestration-policy';
import type { HelperSettingsIntent, HelperSettingsReceipt, HelperSettingsChange, RemoteHelperSettings } from '../../shared/remote-helper-settings';
import { isRecord } from '../../shared/records';
import { AnnexIntentLedger, IntentError } from './annex-intent-ledger';
export class HelperSettingsError extends IntentError {}
export interface HelperSettingsHost {
  read(): Promise<RemoteHelperSettings>;
  change(change: HelperSettingsChange, current: () => void): Promise<void>;
}
const cap = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_HELPER_LIMIT;
export function parseHelperSettingsIntent(raw: unknown): HelperSettingsIntent {
  if (!isRecord(raw) || Object.keys(raw).some(k => !['operation', 'admission', 'change'].includes(k)) || typeof raw.operation !== 'string' || !/^[a-f0-9-]{36}$/.test(raw.operation)
    || typeof raw.admission !== 'string' || !raw.admission || raw.admission.length > 2048 || !isRecord(raw.change)) throw new HelperSettingsError('invalid_helper_settings_intent');
  const c = raw.change;
  if (Object.keys(c).some(k => !['key', 'value', 'expected'].includes(k)) || !['defaultTemplate', 'templateChoice', 'globalHelperCap'].includes(c.key as string)
    || c.key === 'defaultTemplate' && [c.value, c.expected].some(v => typeof v !== 'string' || !v || v.length > 200)
    || c.key === 'templateChoice' && [c.value, c.expected].some(v => typeof v !== 'boolean')
    || c.key === 'globalHelperCap' && (!cap(c.value) || !cap(c.expected))) throw new HelperSettingsError('invalid_helper_settings_intent');
  return structuredClone(raw) as unknown as HelperSettingsIntent;
}
export class AnnexHelperSettings extends AnnexIntentLedger<HelperSettingsIntent, HelperSettingsReceipt> {
  constructor(private readonly host: HelperSettingsHost, now = Date.now) {
    super({ prefix: 'helper_settings', Refusal: HelperSettingsError, maxReceipts: 512, parse: parseHelperSettingsIntent, change: (change, current) => host.change(change, current) }, now);
  }
  async read(current: () => void) { current(); const result = await this.host.read(); current(); return result; }
}
