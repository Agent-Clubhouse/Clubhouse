import { randomUUID } from 'node:crypto';
import { parseTerminalDropManifest } from './terminal-file-drop';
import { TERMINAL_FILE_DROP_LIMITS as LIMIT, type TerminalDropAdmission, type LocalTerminalDropOperation, type TerminalDropManifest, type TerminalDropReceipt, type LocalTerminalDropIntent } from '../../shared/terminal-file-drop';
export type { LocalTerminalDropIntent } from '../../shared/terminal-file-drop';
export interface TerminalDropClientPort {
  capture(host: string): { token: string; current(): boolean };
  request(host: string, method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<unknown>;
}
interface WindowLife { active: boolean; controller: AbortController }
interface Intent { host: string; terminal: string; window: number; life: WindowLife; scope: ReturnType<TerminalDropClientPort['capture']>; expires: number }
interface Operation extends Intent { token: string; used: boolean }
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const fail = (code: string): never => { throw new Error(code); };
const admission = (raw: unknown): raw is TerminalDropAdmission => {
  const value = raw as TerminalDropAdmission | null;
  return !!value && value.version === 1 && typeof value.operation === 'string' && UUID.test(value.operation) && typeof value.admission === 'string' && /^[a-f0-9]{64}$/.test(value.admission);
};
function receipt(raw: unknown, operation: string): TerminalDropReceipt {
  const value = raw as TerminalDropReceipt | null;
  if (!value || value.version !== 1 || value.operation !== operation || !['receiving', 'inserted', 'refused', 'unknown'].includes(value.state)
    || !Number.isInteger(value.files) || value.files < 1 || value.files > LIMIT.files) return fail('terminal_drop_invalid_response');
  return { version: 1, operation, state: value.state, files: value.files,
    ...(typeof value.error === 'string' && /^terminal_drop_[a-z_]{1,80}$/.test(value.error) && { error: value.error }) };
}
/** Physical-window intents capture the original peer stream before browser hashing starts. */
export class TerminalDropClient {
  private readonly windows = new Map<number, WindowLife>();
  private readonly intents = new Map<string, Intent>();
  private readonly operations = new Map<string, Operation>();
  private pending = 0;
  constructor(private readonly port: TerminalDropClientPort, private readonly seenTtlMs: number, private readonly now: () => number = () => performance.now()) {}
  private prune() { for (const map of [this.intents, this.operations]) for (const [key, record] of map) if (!record.life.active || record.expires <= this.now()) map.delete(key); }
  private current(record: Intent) { if (!record.life.active || record.expires <= this.now() || !record.scope.current()) return fail('terminal_drop_transport_retired'); }
  capture(window: number, host: string, terminal: string): LocalTerminalDropIntent {
    this.prune();
    if (this.intents.size + this.operations.size + this.pending >= LIMIT.records) return fail('terminal_drop_busy');
    if (!host || !terminal || terminal.length > 256 || terminal.includes('\0')) return fail('terminal_drop_invalid');
    let life = this.windows.get(window); if (!life) { life = { active: true, controller: new AbortController() }; this.windows.set(window, life); }
    const scope = this.port.capture(host), key = randomUUID();
    this.intents.set(key, { host: host.toLowerCase(), terminal, window, life, scope, expires: this.now() + this.seenTtlMs });
    return { version: 1, intent: key }; // This is NOT the host stream capability.
  }
  retireWindow(window: number) {
    const life = this.windows.get(window); if (life) { life.active = false; life.controller.abort(); }
    this.windows.delete(window); this.prune();
  }
  async begin(window: number, host: string, terminal: string, local: LocalTerminalDropIntent, raw: TerminalDropManifest): Promise<LocalTerminalDropOperation> {
    this.prune(); const record = this.intents.get(local?.intent);
    if (local?.version !== 1 || !record || record.window !== window || record.host !== host.toLowerCase() || record.terminal !== terminal) return fail('terminal_drop_intent_retired');
    this.current(record); const manifest = parseTerminalDropManifest(raw);
    // Consume synchronously before the first remote await. No duplicate begin, including a lost reply.
    this.intents.delete(local.intent); this.pending++;
    try {
      const result = await this.port.request(host, 'POST', `/api/v1/terminals/${encodeURIComponent(terminal)}/file-drops`, { ...manifest, connection: record.scope.token }, record.life.controller.signal);
      this.current(record);
      if (!admission(result) || this.operations.has(result.operation)) return fail('terminal_drop_invalid_response');
      this.operations.set(result.operation, { ...record, token: result.admission, used: false });
      return { operation: result.operation };
    } finally { this.pending--; }
  }
  private operation(window: number, host: string, value: LocalTerminalDropOperation) {
    this.prune(); const record = this.operations.get(value?.operation);
    if (!value || typeof value.operation !== 'string' || !UUID.test(value.operation) || !record || record.window !== window || record.host !== host.toLowerCase()) return fail('terminal_drop_intent_retired');
    this.current(record); if (record.used) return fail('terminal_drop_already_submitted'); return record;
  }
  async chunk(window: number, host: string, value: LocalTerminalDropOperation, index: number, offset: number, data: string): Promise<void> {
    const record = this.operation(window, host, value);
    if (!Number.isSafeInteger(index) || index < 0 || index >= LIMIT.files || !Number.isSafeInteger(offset) || offset < 0 || offset > LIMIT.fileBytes
      || typeof data !== 'string' || data.length > Math.ceil(LIMIT.chunkBytes / 3) * 4) return fail('terminal_drop_invalid_chunk');
    await this.port.request(host, 'POST', `/api/v1/terminal-file-drops/${value.operation}/chunks`, { version: 1, admission: record.token, index, offset, data }, record.life.controller.signal); this.current(record);
  }
  async commit(window: number, host: string, value: LocalTerminalDropOperation): Promise<TerminalDropReceipt> {
    const record = this.operation(window, host, value); record.used = true;
    // Retain only read-only recovery for a full receipt lifetime after the one attempted commit.
    record.expires = this.now() + this.seenTtlMs;
    return receipt(await this.port.request(host, 'POST', `/api/v1/terminal-file-drops/${value.operation}/commit`, { version: 1, admission: record.token }, record.life.controller.signal), value.operation);
  }
  async status(window: number, host: string, operation: string): Promise<TerminalDropReceipt> {
    this.prune(); const record = this.operations.get(operation);
    if (!UUID.test(operation) || !record || record.window !== window || record.host !== host.toLowerCase() || !record.life.active) return fail('terminal_drop_outcome_unavailable');
    // A fresh pinned GET may observe an old outcome. Never reuse its old stream to submit input.
    return receipt(await this.port.request(host, 'GET', `/api/v1/terminal-file-drops/${operation}/status`, undefined, record.life.controller.signal), operation);
  }
}
