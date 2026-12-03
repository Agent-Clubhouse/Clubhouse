/** Ephemeral, bounded private payloads. No filesystem paths, catalog writes or native retries. */
import { createHash, randomBytes, randomUUID, type Hash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { HostOperationError } from './annex-host-operations';
import { isOperationId, isRevision } from '../../shared/remote-host-operation';
import { MANAGED_SKILLS_PREFIX as PREFIX, MANAGED_PAYLOAD_LIMITS, type ManagedPayloadLimits, type ManagedPayloadDescriptor, type ManagedPayloadChunk, type ManagedPayloadState } from '../../shared/remote-managed-payloads';
const fail = (reason: string): never => { throw new HostOperationError(PREFIX + '_' + reason); };
const terminal = (state: ManagedPayloadState) => state === 'consumed' || state === 'aborted';
interface RecordState {
  id: string; owner: string; subject: string; mode: 'read' | 'write'; state: ManagedPayloadState;
  total: number; offset: number; digest: string; expires: number; reserved: number; revoked: boolean;
  chunks: Buffer[]; body?: Buffer; hash?: Hash; witness?: () => void; hold?: string; operation?: string;
  reason?: ManagedPayloadDescriptor['reason'];
}
export class ManagedPayloadStaging {
  readonly limits: Readonly<ManagedPayloadLimits>;
  private readonly records = new Map<string, RecordState>();
  private allocated = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private last = 0;
  constructor(private readonly options: { limits?: Partial<ManagedPayloadLimits>; clock?(): number } = {}) {
    this.limits = Object.freeze({ ...MANAGED_PAYLOAD_LIMITS, ...options.limits });
    if (Object.values(this.limits).some(n => !Number.isSafeInteger(n) || n < 1)) throw new Error('Invalid native staging limits');
  }
  private now() {
    const next = (this.options.clock ?? (() => performance.now()))();
    if (!Number.isFinite(next)) return fail('unavailable');
    this.last = Math.max(this.last, next); return this.last;
  }
  usage() { return { reservedBytes: this.allocated, sessions: [...this.records.values()].filter(r => !terminal(r.state)).length }; }
  private descriptor(r: RecordState): ManagedPayloadDescriptor {
    return { session: r.id, mode: r.mode, state: r.state, bytes: r.total, offset: r.offset, digest: r.digest,
      expiresInMs: Math.max(0, Math.ceil(r.expires - this.now())), ...(r.operation && { operation: r.operation }), ...(r.reason && { reason: r.reason }) };
  }
  private schedule() {
    clearTimeout(this.timer);
    if (this.closed) return;
    const rows = [...this.records.values()].filter(r => !r.revoked || terminal(r.state));
    if (!rows.length) return;
    this.timer = setTimeout(() => { this.sweep(); }, Math.max(1, Math.min(...rows.map(r => r.expires)) - this.now()));
    this.timer.unref?.();
  }
  private release(r: RecordState, state: 'consumed' | 'aborted', reason?: ManagedPayloadDescriptor['reason']) {
    this.allocated -= r.reserved; r.reserved = 0; r.body = undefined; r.chunks.length = 0; r.hash = undefined; r.witness = undefined;
    r.state = state; r.reason = reason; r.expires = this.now() + this.limits.ttlMs;
    if (state === 'aborted') r.revoked = true;
    if (this.closed) this.records.delete(r.id);
    this.schedule();
  }
  /** Expiry never applies or retries anything. An active native/producer lease keeps its quota until it returns. */
  sweep() {
    const now = this.now();
    for (const [id, r] of this.records) if (r.expires <= now) {
      if (terminal(r.state)) { r.revoked = true; this.records.delete(id); }
      else if (r.state === 'applying' || r.state === 'preparing') { r.revoked = true; r.reason = 'expired'; }
      else this.release(r, 'aborted', 'expired');
    }
    this.schedule();
  }
  private reserve(owner: string, subject: string, mode: 'read' | 'write', total: number, digest: string, current: () => void): RecordState {
    current(); if (this.closed) return fail('unavailable'); this.sweep();
    if (!owner || !subject || !Number.isSafeInteger(total) || total < 0 || total > this.limits.payloadBytes || !isRevision(digest)) return fail('invalid_stage');
    // Two byte reservations cover the retained chunks plus one seal/review copy.
    // Neither reserve nor append preallocates a peer-declared whole body.
    const reserved = 2 * total, live = [...this.records.values()].filter(r => !terminal(r.state));
    if (live.length >= this.limits.sessions || live.filter(r => r.owner === owner).length >= this.limits.perOwner
      || this.allocated + reserved > this.limits.reservedBytes) return fail('staging_busy');
    if (this.records.size >= this.limits.records) {
      const old = [...this.records.values()].find(r => terminal(r.state));
      if (!old) return fail('staging_busy'); old.revoked = true; this.records.delete(old.id);
    }
    const r: RecordState = { id: randomUUID(), owner, subject, mode, state: mode === 'read' ? 'preparing' : 'receiving', total, offset: 0, digest,
      expires: this.now() + this.limits.ttlMs, reserved, revoked: false, chunks: [], ...(mode === 'write' && { hash: createHash('sha256') }) };
    this.records.set(r.id, r); this.allocated += reserved; this.schedule(); return r;
  }
  private lookup(owner: string, subject: string, id: string, current: () => void): RecordState {
    current(); if (this.closed) return fail('unavailable'); this.sweep();
    const r = this.records.get(id);
    if (!r || r.owner !== owner || r.subject !== subject) return fail('stage_unavailable'); return r;
  }
  private live(r: RecordState, current: () => void, witness = true) {
    current(); if (this.closed || r.revoked || r.expires <= this.now()) return fail('stage_expired');
    if (witness) r.witness?.();
  }
  /** Admission precedes the producer, so busy readers cannot first allocate a full native bundle. */
  async offerRead<T>(owner: string, subject: string, produce: () => Promise<{ bytes: Buffer; data: T; assertCurrent(): void }>, current: () => void) {
    const r = this.reserve(owner, subject, 'read', this.limits.payloadBytes, '0'.repeat(64), current);
    try {
      const source = await produce(); this.live(r, current, false); source.assertCurrent();
      if (source.bytes.length > this.limits.payloadBytes) return fail('too_large');
      r.total = source.bytes.length; this.allocated -= r.reserved - 2 * r.total; r.reserved = 2 * r.total;
      r.body = Buffer.from(source.bytes); r.offset = r.total; r.digest = createHash('sha256').update(r.body).digest('hex');
      r.witness = source.assertCurrent; r.state = 'sealed'; r.expires = this.now() + this.limits.ttlMs; this.schedule();
      const witness = source.assertCurrent;
      const assertRecoveryCurrent = () => { this.live(r, current, false); witness(); };
      assertRecoveryCurrent(); return { data: source.data, payload: this.descriptor(r), assertRecoveryCurrent };
    } catch (error) { this.release(r, 'aborted', r.reason ?? 'discarded'); throw error; }
  }
  readChunk(owner: string, subject: string, id: string, offset: number, current: () => void) {
    const r = this.lookup(owner, subject, id, current); this.live(r, current);
    if (r.mode !== 'read' || r.state !== 'sealed' || !r.body || !Number.isSafeInteger(offset) || offset < 0 || offset > r.total) return fail('invalid_stage');
    const next = Math.min(r.total, offset + this.limits.chunkBytes), witness = r.witness;
    const data: ManagedPayloadChunk = { offset, next, total: r.total, data: r.body.subarray(offset, next).toString('base64'), digest: r.digest };
    r.expires = this.now() + this.limits.ttlMs;
    const assertRecoveryCurrent = () => { this.live(r, current, false); witness?.(); };
    // Only the last private response retains its small chunk/witness; completed reads release the full body.
    if (next === r.total) this.release(r, 'consumed'); else this.schedule();
    assertRecoveryCurrent(); return { data, assertRecoveryCurrent };
  }
  begin(owner: string, subject: string, bytes: number, digest: string, witness: () => void, current: () => void) {
    current(); witness(); const r = this.reserve(owner, subject, 'write', bytes, digest, current); r.witness = witness;
    try { this.live(r, current); return this.descriptor(r); }
    catch (error) { this.release(r, 'aborted', 'discarded'); throw error; }
  }
  /** Host source resolution is charged at the full native limit before it can allocate a read payload. */
  async beginFrom(owner: string, subject: string, bytes: number, digest: string, prepare: () => Promise<() => void>, current: () => void) {
    current();
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.limits.payloadBytes) return fail('invalid_stage');
    const r = this.reserve(owner, subject, 'write', this.limits.payloadBytes, digest, current); r.state = 'preparing';
    try {
      const witness = await prepare(); this.live(r, current, false); witness();
      r.total = bytes; this.allocated -= r.reserved - 2 * bytes; r.reserved = 2 * bytes;
      r.witness = witness; r.state = 'receiving'; r.expires = this.now() + this.limits.ttlMs; this.schedule(); return this.descriptor(r);
    } catch (error) { this.release(r, 'aborted', r.reason ?? 'discarded'); throw error; }
  }
  append(owner: string, subject: string, id: string, offset: number, encoded: string, current: () => void) {
    const r = this.lookup(owner, subject, id, current); this.live(r, current);
    if (r.mode !== 'write' || r.state !== 'receiving' || offset !== r.offset || typeof encoded !== 'string'
      || encoded.length > 4 * Math.ceil(this.limits.chunkBytes / 3)) return fail('invalid_chunk');
    const bytes = Buffer.from(encoded, 'base64');
    if (!bytes.length || bytes.length > this.limits.chunkBytes || bytes.toString('base64') !== encoded || r.offset + bytes.length > r.total) return fail('invalid_chunk');
    r.chunks.push(bytes); r.hash!.update(bytes); r.offset += bytes.length; r.expires = this.now() + this.limits.ttlMs; this.schedule(); return this.descriptor(r);
  }
  seal(owner: string, subject: string, id: string, current: () => void) {
    const r = this.lookup(owner, subject, id, current); this.live(r, current);
    if (r.mode !== 'write' || r.state !== 'receiving' || r.offset !== r.total) return fail('invalid_stage');
    if (r.hash!.digest('hex') !== r.digest) { this.release(r, 'aborted', 'digest_mismatch'); return fail('invalid_digest'); }
    r.hash = undefined; r.body = Buffer.concat(r.chunks, r.total); r.chunks.length = 0; r.state = 'sealed';
    r.expires = this.now() + this.limits.ttlMs; this.schedule(); return this.descriptor(r);
  }
  /** Exactly one host admission may retain a sealed stage. The private hold never crosses the wire. */
  review(owner: string, subject: string, id: string, digest: string, current: () => void) {
    const r = this.lookup(owner, subject, id, current); this.live(r, current);
    if (r.mode !== 'write' || r.state !== 'sealed' || r.digest !== digest || !r.body) return fail('stage_not_sealed');
    r.state = 'reviewed'; r.hold = randomBytes(32).toString('hex'); r.expires = this.now() + this.limits.ttlMs; this.schedule();
    return { hold: r.hold, bytes: Buffer.from(r.body), digest: r.digest };
  }
  bindOperation(owner: string, subject: string, id: string, hold: string, operation: string, current: () => void) {
    const r = this.lookup(owner, subject, id, current); this.live(r, current);
    if (r.state !== 'reviewed' || r.hold !== hold || !isOperationId(operation) || r.operation) return fail('invalid_stage'); r.operation = operation;
  }
  claim(owner: string, subject: string, id: string, hold: string, digest: string, current: () => void) {
    const r = this.lookup(owner, subject, id, current); this.live(r, current);
    if (r.state !== 'reviewed' || r.hold !== hold || r.digest !== digest || !r.operation || !r.body) return fail('stage_already_used');
    r.state = 'applying'; const bytes = Buffer.from(r.body);
    // Native sources evolve after their own commits; only the fresh apply source owns those witnesses.
    const assertCurrent = () => { this.live(r, current, false); if (r.state !== 'applying' || r.hold !== hold) return fail('stage_already_used'); };
    return { bytes, digest: r.digest, assertCurrent };
  }
  /** Cleanup is not authority and never replays an effect; engine.finally calls it even after retirement. */
  finish(owner: string, subject: string, id: string, hold: string) {
    const r = this.records.get(id);
    if (!r || r.owner !== owner || r.subject !== subject || r.hold !== hold) return;
    this.release(r, r.state === 'applying' ? 'consumed' : 'aborted', r.reason);
  }
  discard(owner: string, subject: string, id: string, current: () => void) {
    const r = this.lookup(owner, subject, id, current);
    if (r.state === 'applying' || r.state === 'preparing') return fail('stage_busy');
    if (!terminal(r.state)) this.release(r, 'aborted', 'discarded'); return this.descriptor(r);
  }
  status(owner: string, subject: string, id: string, current: () => void) { return this.descriptor(this.lookup(owner, subject, id, current)); }
  assertPublicationCurrent(owner: string, subject: string, id: string, current: () => void) { this.live(this.lookup(owner, subject, id, current), current); }
  close() {
    this.closed = true; clearTimeout(this.timer);
    for (const r of this.records.values()) {
      r.revoked = true;
      if (r.state !== 'applying' && r.state !== 'preparing') this.release(r, 'aborted', 'discarded');
      else { r.body = undefined; r.chunks.length = 0; r.witness = undefined; }
    }
  }
}
