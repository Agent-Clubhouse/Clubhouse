import { randomBytes, randomUUID } from 'node:crypto';
import { TERMINAL_FILE_DROP_LIMITS as LIMIT, hasTerminalDropControl, type TerminalDropAdmission, type TerminalDropManifest, type TerminalDropReceipt } from '../../shared/terminal-file-drop';
import { isRecord, onlyKeys } from '../../shared/records';

export class TerminalDropError extends Error { constructor(readonly code: string) { super(code); } }
const refuse = (code: string): never => { throw new TerminalDropError(code); };
export function parseTerminalDropManifest(raw: unknown): TerminalDropManifest {
  if (!isRecord(raw) || !onlyKeys(raw, ['version', 'files']) || raw.version !== 1 || !Array.isArray(raw.files) || !raw.files.length || raw.files.length > LIMIT.files) return refuse('terminal_drop_invalid_manifest');
  let bytes = 0;
  const files = raw.files.map(value => {
    if (!isRecord(value) || !onlyKeys(value, ['name', 'bytes', 'digest']) || typeof value.name !== 'string' || !value.name || value.name.length > 255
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
/** How often a receiving admission's original target is asked whether it is still current, with no request arriving (#4107). */
export const TERMINAL_DROP_REVALIDATE_MS = 5_000;
/** Process-local admissions: restart/forgotten IDs cannot authorize a fresh upload or insertion. */
export class TerminalFileDrops {
  private readonly records = new Map<string, RecordState>();
  private reserved = 0;
  private timer?: ReturnType<typeof setTimeout>;
  /** The absolute time of the next look. Fixed while receiving records exist, so request traffic that reschedules cannot push it back. */
  private nextLook?: number;
  constructor(private readonly store: TerminalDropStore, private readonly seenTtlMs: number, private readonly now: () => number = () => performance.now(),
    private readonly revalidateMs: number = TERMINAL_DROP_REVALIDATE_MS) {}
  /** Not yet inserted or refused: only these can still be retired by their target going stale. */
  private receiving(r: RecordState) { return !r.preparing && r.state === 'receiving' && !r.attempted; }
  private schedule() {
    clearTimeout(this.timer);
    const pending = [...this.records.values()].filter(r => !r.preparing);
    if (!pending.length) return;
    // The next deadline, or the next bounded look at a receiving target, whichever is first. The look is an absolute time, set once and
    // cleared only by a look (or by the last receiving record ending), so a refused begin, commit, status or retire never defers it.
    const look = pending.some(r => this.receiving(r)) ? (this.nextLook ??= this.now() + this.revalidateMs) : (this.nextLook = undefined);
    const due = Math.min(...pending.map(r => r.cleanupAt), ...(look === undefined ? [] : [look]));
    this.timer = setTimeout(() => { void this.sweep(true).catch(() => { /* A failed cleanup retains its reservation. */ }); }, Math.max(1, due - this.now()));
    this.timer.unref?.();
  }
  /** `look` is the timer's bounded check of receiving targets; a request's own sweep never waits on another record's queue for it. */
  private async sweep(look = false) {
    if (look) this.nextLook = undefined;
    // One record's failed cleanup must not stop the others or the next look: it keeps its reservation, is retried a look later, and the first error still reaches the caller.
    let failure: unknown, failed = false;
    try {
      for (const r of this.records.values()) {
        if (r.preparing) continue;
        try {
          if (r.cleanupAt > this.now()) {
            // No deadline yet: a receiving admission whose original PTY, registration or permission has gone is retired here, without waiting for a request.
            if (look && this.receiving(r)) await this.revalidate(r);
            continue;
          }
          await this.serial(r, async () => {
            if (this.records.get(r.operation) !== r || r.cleanupAt > this.now()) return;
            await this.removeStage(r);
            if (r.state === 'refused' && r.receiptExpires > this.now()) r.cleanupAt = r.receiptExpires;
            else this.records.delete(r.operation);
          });
        } catch (error) {
          // telemetry-exempt: rethrown to the caller after the other records are served; the reservation stays until a later removal succeeds
          if (r.cleanupAt <= this.now()) r.cleanupAt = this.now() + this.revalidateMs;
          if (!failed) { failed = true; failure = error; }
        }
      }
    } finally { this.schedule(); }
    if (failed) throw failure;
  }
  /** Through the record's serial queue, so it never overlaps a request's own check, write or cleanup. Releases the stage and reservation once; nothing was inserted. */
  private async revalidate(r: RecordState) {
    await this.serial(r, async () => {
      if (this.records.get(r.operation) !== r || !this.receiving(r)) return;
      try { r.target.current(); return; } catch { /* telemetry-exempt: a stale target is the expected outcome; the refusal receipt carries the closed code */ }
      r.state = 'refused'; r.error = 'terminal_drop_not_inserted'; r.cleanupAt = this.now();
      await this.cleanRefused(r);
    });
  }
  /** Called under the record's serial queue; a refused receipt retains no file bytes or live target subscription. */
  private async removeStage(r: RecordState) {
    await r.stage?.remove(); r.stage = undefined;
    r.unsubscribe?.(); r.unsubscribe = undefined; this.reserved -= r.bytes; r.bytes = 0;
  }
  private async cleanRefused(r: RecordState) {
    await this.removeStage(r); r.cleanupAt = r.receiptExpires;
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
      if (r.state !== 'receiving' || r.expires <= this.now()) return refuse('terminal_drop_upload_expired');
      return { version: 1, operation: r.operation, admission: r.token };
    } catch (error) {
      this.retire(r);
      await this.cleanRefused(r);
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
      if (r.state === 'refused') { await this.cleanRefused(r); this.schedule(); return this.receipt(r); }
      if (r.state !== 'receiving') { requestCurrent(); return this.receipt(r); }
      try {
        this.current(r, requestCurrent); // Retirement before any possible write returns a retained refusal, never an ambiguous throw.
        if (r.expires <= this.now() || r.offsets.some((n, i) => n !== r.manifest.files[i].bytes)) return refuse('terminal_drop_incomplete_or_expired');
        const prepared = await r.stage!.finish();
        const current = () => { this.current(r, requestCurrent); prepared.check(); if (r.expires <= this.now()) return refuse('terminal_drop_upload_expired'); };
        current();
        // The host calls this final fence immediately before its synchronous native write.
        // Retirement in the fence is still proven non-insertion; only after it passes can a write be uncertain.
        r.target.insert(prepared.text, () => {
          current();
          r.attempted = true; r.state = 'unknown'; r.receiptExpires = this.now() + this.seenTtlMs; r.cleanupAt = this.now() + LIMIT.retainedMs;
        });
        if (!r.attempted) return refuse('terminal_drop_not_inserted');
        r.state = 'inserted';
      } catch {
        // telemetry-exempt: the failure is the drop's recorded receipt state (unknown or refused).
        r.state = r.attempted ? 'unknown' : 'refused'; r.error = r.attempted ? 'terminal_drop_insertion_unknown' : 'terminal_drop_not_inserted';
        if (!r.attempted) { r.cleanupAt = this.now(); await this.cleanRefused(r); }
      }
      this.schedule(); return this.receipt(r);
    });
  }
  async status(owner: string, operation: string, requestCurrent: () => void): Promise<TerminalDropReceipt> {
    const r = this.lookup(owner, operation);
    return this.serial(r, async () => {
      if (r.state === 'refused') { await this.cleanRefused(r); this.schedule(); return this.receipt(r); }
      if (r.state === 'receiving') {
        try { this.current(r, requestCurrent); }
        catch { /* telemetry-exempt: a request or target that is no longer current retires the batch; its receipt is the answer. */ await this.cleanRefused(r); this.schedule(); return this.receipt(r); }
      } else requestCurrent();
      return this.receipt(r);
    });
  }
  /** Host-only: a begin admission that cannot be delivered must not leave an actionable receiving batch. */
  async abandon(owner: string, admission: TerminalDropAdmission): Promise<void> {
    const r = this.records.get(admission.operation);
    if (!r || r.owner !== owner || r.token !== admission.admission || r.attempted) return;
    this.retire(r);
    await this.serial(r, async () => { if (!r.attempted) await this.cleanRefused(r); }); this.schedule();
  }
  /** Test/app shutdown only stops timers; inserted paths retain their promised lifetime. */
  dispose() { clearTimeout(this.timer); }
}
