import { randomBytes, randomUUID } from 'node:crypto';
import { TERMINAL_FILE_DROP_LIMITS as LIMIT, hasTerminalDropControl, type TerminalDropAdmission, type TerminalDropManifest, type TerminalDropReceipt } from '../../shared/terminal-file-drop';

export class TerminalDropError extends Error { constructor(readonly code: string) { super(code); } }
const refuse = (code: string): never => { throw new TerminalDropError(code); };
const object = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === 'object' && !Array.isArray(raw);
const exact = (raw: Record<string, unknown>, keys: string[]) => Object.keys(raw).every(k => keys.includes(k));
export function parseTerminalDropManifest(raw: unknown): TerminalDropManifest {
  if (!object(raw) || !exact(raw, ['version', 'files']) || raw.version !== 1 || !Array.isArray(raw.files) || !raw.files.length || raw.files.length > LIMIT.files) return refuse('terminal_drop_invalid_manifest');
  let bytes = 0;
  const files = raw.files.map(value => {
    if (!object(value) || !exact(value, ['name', 'bytes', 'digest']) || typeof value.name !== 'string' || !value.name || value.name.length > 255
      || (hasTerminalDropControl(value.name) || /[/\\]/.test(value.name)) || ['.', '..'].includes(value.name)
      || !Number.isSafeInteger(value.bytes) || (value.bytes as number) < 0 || (value.bytes as number) > LIMIT.fileBytes
      || typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest)) return refuse('terminal_drop_invalid_manifest');
    bytes += value.bytes as number;
    return { name: value.name, bytes: value.bytes as number, digest: value.digest };
  });
  if (bytes > LIMIT.batchBytes) return refuse('terminal_drop_too_large');
  return { version: 1, files };
}
export interface TerminalDropStage {
  append(index: number, offset: number, bytes: Buffer): Promise<void>;
  /** Verify complete bytes and persist a retention deadline BEFORE any possible terminal write. */
  finish(): Promise<{ text: string; check(): void }>;
  remove(): Promise<void>;
}
export interface TerminalDropStore { create(operation: string, manifest: TerminalDropManifest): Promise<TerminalDropStage> }
/** Captured by host before its first await; never supplied by a remote caller. */
export interface TerminalDropTarget {
  current(): void;
  onRetired(listener: () => void): () => void;
  /** Synchronous final check and PTY insertion, without submit/newline, in the same event turn. */
  insert(text: string, current: () => void): void;
}
interface RecordState {
  operation: string; token: string; owner: string; manifest: TerminalDropManifest; target: TerminalDropTarget;
  expires: number; receiptExpires: number; cleanupAt: number; bytes: number; offsets: number[];
  stage?: TerminalDropStage; state: TerminalDropReceipt['state']; attempted: boolean; error?: string;
  tail: Promise<unknown>; preparing: boolean; unsubscribe?: () => void;
}
/** Process-local admissions: restart/forgotten IDs cannot authorize a fresh upload or insertion. */
export class TerminalFileDrops {
  private readonly records = new Map<string, RecordState>();
  private reserved = 0;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly store: TerminalDropStore, private readonly seenTtlMs: number, private readonly now: () => number = () => performance.now()) {}
  private schedule() {
    clearTimeout(this.timer);
    const pending = [...this.records.values()].filter(r => !r.preparing);
    if (!pending.length) return;
    this.timer = setTimeout(() => { void this.sweep().catch(() => { /* A failed cleanup retains its reservation. */ }); }, Math.max(1, Math.min(...pending.map(r => r.cleanupAt)) - this.now()));
    this.timer.unref?.();
  }
  private async sweep() {
    for (const r of this.records.values()) {
      if (r.preparing || r.cleanupAt > this.now()) continue;
      await this.serial(r, async () => {
        if (this.records.get(r.operation) !== r || r.cleanupAt > this.now()) return;
        await r.stage?.remove(); r.unsubscribe?.(); this.records.delete(r.operation); this.reserved -= r.bytes;
      });
    }
    this.schedule();
  }
  private async serial<T>(r: RecordState, action: () => Promise<T>): Promise<T> {
    const previous = r.tail; let release!: () => void;
    r.tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await action(); } finally { release(); }
  }
  private retire(r: RecordState) {
    if (!r.attempted && r.state !== 'refused') {
      r.state = 'refused'; r.error = 'terminal_drop_not_inserted'; r.cleanupAt = this.now(); this.schedule();
      if (!r.preparing) void this.sweep().catch(() => { /* Retain the reservation if native cleanup fails. */ });
    }
  }
  private current(r: RecordState, requestCurrent: () => void) {
    try { requestCurrent(); r.target.current(); } catch (error) { this.retire(r); throw error; }
  }
  private receipt(r: RecordState): TerminalDropReceipt { return { version: 1, operation: r.operation, state: r.state, files: r.manifest.files.length, ...(r.error && { error: r.error }) }; }
  private lookup(owner: string, operation: string, token?: string) {
    const r = this.records.get(operation);
    if (!r || r.owner !== owner || token !== undefined && token !== r.token || r.receiptExpires <= this.now()) return refuse('terminal_drop_outcome_unavailable');
    return r;
  }
  async begin(owner: string, raw: unknown, target: TerminalDropTarget): Promise<TerminalDropAdmission> {
    target.current(); const manifest = parseTerminalDropManifest(raw); await this.sweep(); target.current();
    const bytes = manifest.files.reduce((n, f) => n + f.bytes, 0);
    if (this.records.size >= LIMIT.records || [...this.records.values()].filter(r => r.state === 'receiving').length >= LIMIT.sessions || this.reserved + bytes > LIMIT.reservedBytes) return refuse('terminal_drop_busy');
    const r: RecordState = { operation: randomUUID(), token: randomBytes(32).toString('hex'), owner, manifest, target, bytes,
      offsets: manifest.files.map(() => 0), expires: this.now() + this.seenTtlMs, receiptExpires: this.now() + this.seenTtlMs,
      cleanupAt: this.now() + this.seenTtlMs, state: 'receiving', attempted: false, tail: Promise.resolve(), preparing: true };
    this.records.set(r.operation, r); this.reserved += bytes;
    try {
      r.unsubscribe = target.onRetired(() => this.retire(r));
      r.stage = await this.store.create(r.operation, manifest); target.current();
      if (r.expires <= this.now()) return refuse('terminal_drop_upload_expired');
      return { version: 1, operation: r.operation, admission: r.token };
    } catch (error) {
      r.state = 'refused'; r.error = 'terminal_drop_not_inserted'; r.cleanupAt = this.now();
      throw error;
    } finally { r.preparing = false; this.schedule(); }
  }
  async chunk(owner: string, admission: TerminalDropAdmission, index: number, offset: number, data: string, requestCurrent: () => void): Promise<void> {
    const r = this.lookup(owner, admission.operation, admission.admission);
    await this.serial(r, async () => {
      this.current(r, requestCurrent);
      if (r.state !== 'receiving' || r.expires <= this.now()) return refuse('terminal_drop_upload_expired');
      if (!Number.isSafeInteger(index) || index < 0 || index >= r.offsets.length || offset !== r.offsets[index] || typeof data !== 'string'
        || data.length > Math.ceil(LIMIT.chunkBytes / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) return refuse('terminal_drop_invalid_chunk');
      const bytes = Buffer.from(data, 'base64');
      if (!bytes.length || bytes.length > LIMIT.chunkBytes || offset + bytes.length > r.manifest.files[index].bytes || bytes.toString('base64') !== data) return refuse('terminal_drop_invalid_chunk');
      await r.stage!.append(index, offset, bytes); this.current(r, requestCurrent); r.offsets[index] += bytes.length;
    });
  }
  async commit(owner: string, admission: TerminalDropAdmission, requestCurrent: () => void): Promise<TerminalDropReceipt> {
    const r = this.lookup(owner, admission.operation, admission.admission);
    return this.serial(r, async () => {
      requestCurrent();
      if (r.state !== 'receiving') return this.receipt(r);
      this.current(r, requestCurrent); // No second terminal insertion, including uncertain outcomes.
      try {
        if (r.expires <= this.now() || r.offsets.some((n, i) => n !== r.manifest.files[i].bytes)) return refuse('terminal_drop_incomplete_or_expired');
        const prepared = await r.stage!.finish();
        const current = () => { this.current(r, requestCurrent); prepared.check(); if (r.expires <= this.now()) return refuse('terminal_drop_upload_expired'); };
        current();
        // Once a synchronous write may have started, exceptions cannot prove non-insertion.
        r.attempted = true; r.state = 'unknown'; r.receiptExpires = this.now() + this.seenTtlMs; r.cleanupAt = this.now() + LIMIT.retainedMs;
        r.target.insert(prepared.text, current); r.state = 'inserted';
      } catch {
        r.state = r.attempted ? 'unknown' : 'refused'; r.error = r.attempted ? 'terminal_drop_insertion_unknown' : 'terminal_drop_not_inserted';
        if (!r.attempted) r.cleanupAt = this.now();
      }
      this.schedule(); return this.receipt(r);
    });
  }
  status(owner: string, operation: string, requestCurrent: () => void): TerminalDropReceipt {
    requestCurrent(); const r = this.lookup(owner, operation); if (r.state === 'receiving') this.current(r, requestCurrent); return this.receipt(r);
  }
  /** Test/app shutdown only stops timers; inserted paths retain their promised lifetime. */
  dispose() { clearTimeout(this.timer); }
}
