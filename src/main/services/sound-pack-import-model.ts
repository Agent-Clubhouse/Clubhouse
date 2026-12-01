import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ALL_SOUND_EVENTS, SUPPORTED_SOUND_EXTENSIONS } from '../../shared/types';
import { SOUND_PACK_IMPORT_LIMITS as LIMIT, type SoundPackImportAdmission, type SoundPackImportCommit,
  type SoundPackImportInput, type SoundPackImportReceipt, type SoundPackImportSummary } from '../../shared/remote-sound-pack-import';

export class SoundPackImportError extends Error { constructor(readonly code: string) { super(code); } }
/** Storage adapter may use this ONLY when the original library is proven unchanged. */
export class SoundPackNotPublishedError extends SoundPackImportError {}
function fail(code: string): never { throw new SoundPackImportError(code); }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, fields: string[]) => Object.keys(value).every(key => fields.includes(key));
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function isSoundPackImportId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 80 && value.trim() === value
    && ![...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    && !/[\\/:*?"<>|]/.test(value) && !/[. ]$/.test(value)
    && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(value) && value !== '.' && value !== '..';
}

/** Extension semantics match local pack discovery. No decoder or playback is invoked. */
export function parseSoundPackImport(raw: unknown): { input: SoundPackImportInput; summary: SoundPackImportSummary } {
  if (!object(raw) || !only(raw, ['packId', 'metadata', 'files', 'mode', 'expectedRevision']) || !isSoundPackImportId(raw.packId)
    || !object(raw.metadata) || !only(raw.metadata, ['name', 'author', 'description'])
    || !Array.isArray(raw.files) || raw.files.length < 1 || raw.files.length > ALL_SOUND_EVENTS.length
    || !['create', 'replace'].includes(String(raw.mode))
    || (raw.mode === 'create' ? raw.expectedRevision !== null : !revision(raw.expectedRevision))) fail('invalid_sound_pack_import');
  const metadata: SoundPackImportInput['metadata'] = {};
  for (const key of ['name', 'author', 'description'] as const) {
    const value = raw.metadata[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > (key === 'description' ? 2000 : 200)
      || [...value].some(character => { const code = character.charCodeAt(0); return code === 127 || code < 32 && ![9, 10, 13].includes(code); })) fail('invalid_sound_pack_metadata');
    metadata[key] = value;
  }
  const seen = new Set<string>();
  let total = 0;
  const sizes: Record<string, number> = {};
  const files = raw.files.map(file => {
    if (!object(file) || !only(file, ['event', 'extension', 'data']) || typeof file.event !== 'string'
      || !(ALL_SOUND_EVENTS as readonly string[]).includes(file.event) || seen.has(file.event)
      || !(SUPPORTED_SOUND_EXTENSIONS as readonly unknown[]).includes(file.extension) || typeof file.data !== 'string'
      || !file.data || file.data.length > Math.ceil(LIMIT.fileBytes / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)) fail('invalid_sound_pack_file');
    const bytes = Buffer.from(file.data, 'base64');
    if (!bytes.length || bytes.length > LIMIT.fileBytes || bytes.toString('base64') !== file.data) fail('invalid_sound_pack_file');
    total += bytes.length;
    if (total > LIMIT.totalBytes) fail('sound_pack_too_large');
    seen.add(file.event); sizes[file.event] = bytes.length;
    return { event: file.event, extension: file.extension, data: file.data } as SoundPackImportInput['files'][number];
  }).sort((a, b) => ALL_SOUND_EVENTS.indexOf(a.event) - ALL_SOUND_EVENTS.indexOf(b.event));
  const input: SoundPackImportInput = { packId: raw.packId, metadata, files, mode: raw.mode as SoundPackImportInput['mode'], expectedRevision: raw.expectedRevision as string | null };
  return { input, summary: { packId: input.packId, metadata: { ...metadata }, files: files.map(file => ({ event: file.event, extension: file.extension, bytes: sizes[file.event] })),
    bytes: total, digest: digest(input), mode: input.mode, expectedRevision: input.expectedRevision } };
}

/** Main-owned identity, including effective pairing and selected host/process lifetime. */
export interface SoundPackImportOwner { host: string; requester: string; pairing: string; generation: string }
/** Host inspection must bind all members/content and directory incarnation, not just the pack name. */
export interface SoundPackImportTarget { packId: string; revision: string | null; replaceable: boolean }
export interface SoundPackImportPublication { operation: string; owner: string }
export interface SoundPackImportHost {
  inspect(packId: string): Promise<SoundPackImportTarget>;
  /** Must recheck current() and expected target at its own final publication boundary. */
  publish(input: SoundPackImportInput, current: () => void, publication: SoundPackImportPublication): Promise<void>;
}
const ownerKey = (owner: SoundPackImportOwner) => {
  if (!owner || ![owner.host, owner.requester, owner.pairing, owner.generation].every(value => typeof value === 'string' && value.length > 0 && value.length <= 256)) fail('invalid_sound_pack_owner');
  return digest([owner.host, owner.requester, owner.pairing, owner.generation]);
};
function targetMatches(input: SoundPackImportInput, target: SoundPackImportTarget) {
  if (target.packId !== input.packId || !target.replaceable || target.revision !== input.expectedRevision) fail('sound_pack_target_changed');
}
interface Review {
  owner: string; token: string; expiresAt: number; summary: SoundPackImportSummary; input?: SoundPackImportInput;
  inspecting?: boolean; receipt?: SoundPackImportReceipt; receiptExpires?: number; work?: Promise<void>;
}

/** Bounded admission model: no filesystem, dialog, playback, settings or transport implementation. */
export class SoundPackImports {
  private readonly reviews = new Map<string, Review>();
  private heldReviews = 0;
  private heldBytes = 0;
  private latestTime: number;
  private latestElapsed: number;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  constructor(private readonly host: SoundPackImportHost, private readonly wall = Date.now, private readonly monotonic = () => performance.now()) {
    this.latestTime = wall(); this.latestElapsed = monotonic();
  }
  close(): void {
    this.closed = true; clearTimeout(this.timer);
    for (const record of this.reviews.values()) if (record.receipt?.state !== 'pending') this.release(record);
  }
  private open() { if (this.closed) fail('sound_pack_import_unavailable'); }
  private now() {
    const wall = this.wall(), elapsed = this.monotonic();
    if (!Number.isSafeInteger(wall) || !Number.isFinite(elapsed)) fail('invalid_sound_pack_clock');
    this.latestTime = Math.max(this.latestTime + Math.max(0, elapsed - this.latestElapsed), wall);
    this.latestElapsed = Math.max(this.latestElapsed, elapsed);
    return Math.floor(this.latestTime);
  }
  private release(record: Review) {
    if (record.input) { this.heldBytes -= record.summary.bytes; this.heldReviews--; delete record.input; }
  }
  private prune() {
    const now = this.now();
    for (const [id, record] of this.reviews) {
      if (!record.inspecting && (!record.receipt && record.expiresAt <= now || record.receipt && record.receipt.state !== 'pending' && record.receiptExpires! <= now)) {
        this.release(record); this.reviews.delete(id);
      }
    }
    this.schedule();
  }
  private schedule() {
    clearTimeout(this.timer);
    if (this.closed) return;
    const deadlines = [...this.reviews.values()].filter(record => !record.inspecting && record.receipt?.state !== 'pending')
      .map(record => record.receipt ? record.receiptExpires! : record.expiresAt);
    if (!deadlines.length) return;
    this.timer = setTimeout(() => {
      try { this.prune(); } catch { this.close(); }
    }, Math.max(1, Math.min(...deadlines) - this.now()));
    this.timer.unref();
  }
  async review(owner: SoundPackImportOwner, raw: unknown, current: () => void): Promise<SoundPackImportAdmission> {
    this.open(); current(); this.prune(); const key = ownerKey(owner);
    if (this.heldReviews >= LIMIT.reviews || this.reviews.size >= LIMIT.receipts) fail('sound_pack_import_busy');
    const parsed = parseSoundPackImport(raw);
    if (this.heldBytes + parsed.summary.bytes > LIMIT.stagedBytes) fail('sound_pack_import_busy');
    // Reserve bytes/call BEFORE the first await, including concurrent host inspections.
    this.heldReviews++; this.heldBytes += parsed.summary.bytes;
    const record: Review = { owner: key, token: randomBytes(32).toString('hex'), expiresAt: this.now() + LIMIT.reviewMs, inspecting: true, ...parsed };
    const operation = randomUUID(); this.reviews.set(operation, record);
    try {
      targetMatches(record.input!, await this.host.inspect(record.input!.packId)); this.open(); current();
      if (this.now() >= record.expiresAt || !record.input) fail('sound_pack_review_expired');
      return { operation, admission: record.token, expiresAt: record.expiresAt, summary: structuredClone(record.summary) };
    } catch (error) { this.release(record); this.reviews.delete(operation); throw error; }
    finally { record.inspecting = false; this.schedule(); }
  }
  status(owner: SoundPackImportOwner, operation: string, current: () => void): SoundPackImportReceipt {
    this.open(); current(); this.prune(); const record = this.reviews.get(operation);
    if (!record || record.owner !== ownerKey(owner) || !record.receipt) fail('sound_pack_outcome_unknown');
    return structuredClone(record.receipt);
  }
  async commit(owner: SoundPackImportOwner, raw: SoundPackImportCommit, current: () => void, track?: (work: Promise<void>) => void): Promise<SoundPackImportReceipt> {
    this.open(); current(); this.prune();
    if (!object(raw) || !only(raw, ['operation', 'admission']) || typeof raw.operation !== 'string' || typeof raw.admission !== 'string') fail('invalid_sound_pack_admission');
    const record = this.reviews.get(raw.operation);
    if (!record || record.owner !== ownerKey(owner) || record.token !== raw.admission) fail('invalid_sound_pack_admission');
    if (record.receipt) { if (record.work) track?.(record.work); return structuredClone(record.receipt); }
    if (!record.input || this.now() >= record.expiresAt) fail('sound_pack_review_expired');
    record.receipt = { operation: raw.operation, packId: record.input.packId, state: 'pending' };
    record.work = Promise.resolve().then(async () => {
      const live = () => { this.open(); current(); if (this.now() >= record.expiresAt) fail('sound_pack_review_expired'); };
      let publicationStarted = false;
      try {
        live(); targetMatches(record.input!, await this.host.inspect(record.input!.packId)); live();
        publicationStarted = true;
        await this.host.publish(record.input!, live, { operation: raw.operation, owner: record.owner });
        record.receipt!.state = 'completed';
      } catch (error) {
        const refused = error instanceof SoundPackImportError && (!publicationStarted || error instanceof SoundPackNotPublishedError);
        record.receipt!.state = refused ? 'refused' : 'unknown';
        record.receipt!.error = refused ? error.code : 'sound_pack_publication_unconfirmed';
      } finally { this.release(record); record.receiptExpires = this.now() + LIMIT.receiptMs; this.schedule(); }
    });
    track?.(record.work);
    // Return a receipt immediately; status never invokes publish, even after a lost result.
    return structuredClone(record.receipt);
  }
}
