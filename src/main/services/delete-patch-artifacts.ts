/**
 * Inert storage for a host-generated, complete patch. No Git, delete, approval,
 * transport or local Save operation is invoked here. A caller may delete only
 * after publish returns, and must independently recheck its reviewed target.
 */
import * as fs from 'node:fs/promises';
import { constants, lstatSync, type Stats } from 'node:fs';
import { EXACT_IDENTITY_PREFIX, exactStats, matchesRecordedIdentity, type ExactStats } from './exact-stats';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isDeletePatchArtifactLabel, type DeletePatchArtifactLabel, type LocalDeletePatchEntry } from '../../shared/delete-patch-recovery';

export const DELETE_PATCH_LIMITS = {
  artifactBytes: 64 * 1024 * 1024,
  diskBytes: 256 * 1024 * 1024,
  artifacts: 16,
  queuedCalls: 16,
  chunkBytes: 256 * 1024,
  ttlMs: 24 * 60 * 60 * 1000,
} as const;

/** Main-owned effective identity. Alias/lastSeen are intentionally absent. */
export interface PatchArtifactOwner { host: string; requester: string; pairing: string }
export interface PatchArtifactBinding { operationEpoch: string; intentId: string; reviewedDigest: string; worktreeVersion: string; output?: DeletePatchArtifactLabel }
export interface PatchArtifactReference { id: string; bytes: number; sha256: string; expiresAt: number }
export type PatchArtifactStatus = { state: 'available'; artifact: PatchArtifactReference }
  | { state: 'unknown' | 'expired' };
/** Synchronous final check of the ORIGINAL effective pairing and host session. */
export type PatchArtifactAuthority = () => void;

export class PatchArtifactError extends Error {
  constructor(readonly code: string) { super(code); }
}
interface RecordState extends PatchArtifactReference {
  version: 1; owner: string; binding: PatchArtifactBinding;
  state: 'reserved' | 'available'; identity?: string; directoryIdentity: string;
}
interface Options {
  /** Trusted host app-data child, never a renderer path or worktree path. */
  root: string;
  now?: () => number;
  monotonicNow?: () => number;
  /** Main-owned platform policy; default verifies POSIX ownership/mode. */
  inspectDirectory?: (directory: string) => Promise<void>;
  /** Injection for inert durability-failure fixtures. */
  syncDirectory?: (directory: string) => Promise<void>;
  /** Smaller capacity limits for fixtures; production uses DELETE_PATCH_LIMITS. */
  limits?: Partial<Pick<typeof DELETE_PATCH_LIMITS, 'artifactBytes' | 'diskBytes' | 'artifacts'>>;
}
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
// Exact, marked identities (#5017). Records without the marker were written by older
// builds and compare against their Number formatting, derived from the same stat.
const witness = ({ exact: s }: ExactStats) => `${EXACT_IDENTITY_PREFIX}${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
const legacyWitness = (s: Stats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
const directoryIdentity = ({ exact: s }: ExactStats) => `${EXACT_IDENTITY_PREFIX}${s.dev}:${s.ino}:${s.birthtimeNs}`;
const legacyDirectoryIdentity = (s: Stats) => `${s.dev}:${s.ino}:${s.birthtimeMs}`;
const sameWitness = (s: ExactStats, recorded: unknown) => matchesRecordedIdentity(recorded, witness(s), legacyWitness(s));
const sameDirectory = (s: ExactStats, recorded: unknown) => matchesRecordedIdentity(recorded, directoryIdentity(s), legacyDirectoryIdentity(s));
const lstat = async (name: string) => exactStats(await fs.lstat(name, { bigint: true }));
const lstatNow = (name: string) => exactStats(lstatSync(name, { bigint: true }));
const fstat = async (handle: fs.FileHandle) => exactStats(await handle.stat({ bigint: true }));
const instances = new Set<string>();
const fail = (code: string): never => { throw new PatchArtifactError(code); };

export class DeletePatchArtifacts {
  private readonly records = new Map<string, RecordState>();
  private readonly expired = new Map<string, { owner: string; epoch: string; intentId: string }>();
  private readonly root: string;
  private readonly limits: Pick<typeof DELETE_PATCH_LIMITS, 'artifactBytes' | 'diskBytes' | 'artifacts'>;
  private tail: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private initialized = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private cleanupError?: unknown;
  private rootIdentity?: string;
  private readonly wallStarted: number;
  private latestElapsed: number;
  private latestTime: number;

  constructor(private readonly options: Options) {
    if (!path.isAbsolute(options.root)) fail('invalid_artifact_root');
    this.root = path.resolve(options.root);
    this.limits = { artifactBytes: DELETE_PATCH_LIMITS.artifactBytes, diskBytes: DELETE_PATCH_LIMITS.diskBytes, artifacts: DELETE_PATCH_LIMITS.artifacts, ...options.limits };
    if (instances.has(this.root)) fail('artifact_store_already_open');
    this.wallStarted = options.now?.() ?? Date.now();
    this.latestElapsed = options.monotonicNow?.() ?? performance.now();
    this.latestTime = this.wallStarted;
    if (!Number.isSafeInteger(this.wallStarted) || !Number.isFinite(this.latestElapsed)) fail('invalid_artifact_clock');
    instances.add(this.root);
  }
  /** Releases only this service/timer. Published files survive process exit. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    await this.tail.catch(() => {
      // telemetry-exempt: the original caller already received this failure.
    });
    instances.delete(this.root);
  }
  private now() {
    const wall = this.options.now?.() ?? Date.now();
    const elapsed = this.options.monotonicNow?.() ?? performance.now();
    if (!Number.isSafeInteger(wall) || !Number.isFinite(elapsed)) fail('invalid_artifact_clock');
    // Carry each elapsed delta from the last sample, including after a forward
    // wall jump. Keep fractions so frequent sampling cannot discard elapsed time.
    this.latestTime = Math.max(this.latestTime + Math.max(0, elapsed - this.latestElapsed), wall);
    this.latestElapsed = Math.max(this.latestElapsed, elapsed);
    return Math.floor(this.latestTime);
  }
  private directory(id: string) { return path.join(this.root, id); }
  private file(id: string, name: string) { return path.join(this.directory(id), name); }
  private ownerKey(owner: PatchArtifactOwner): string {
    if (![owner.host, owner.requester, owner.pairing].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256)) fail('invalid_artifact_owner');
    return sha(JSON.stringify([owner.host, owner.requester, owner.pairing]));
  }
  private binding(value: PatchArtifactBinding) {
    if (!value || typeof value.intentId !== 'string' || !value.intentId || value.intentId.length > 256
      || typeof value.operationEpoch !== 'string' || !value.operationEpoch || value.operationEpoch.length > 256
      || !digestPattern.test(value.reviewedDigest) || !digestPattern.test(value.worktreeVersion)
      || value.output !== undefined && !isDeletePatchArtifactLabel(value.output)) fail('invalid_artifact_binding');
  }
  private regular(s: Stats) {
    if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1
      || process.getuid && (s.uid !== process.getuid() || (s.mode & 0o077))) fail('artifact_storage_needs_attention');
  }
  private async privateDirectory(directory: string) {
    const s = await fs.lstat(directory);
    if (!s.isDirectory() || s.isSymbolicLink()) fail('artifact_storage_needs_attention');
    if (this.options.inspectDirectory) await this.options.inspectDirectory(directory);
    else if (!process.getuid) fail('unsupported_private_artifact_storage');
    else if (s.uid !== process.getuid() || (s.mode & 0o077)) fail('artifact_storage_needs_attention');
  }
  private async syncDirectory(directory: string) {
    if (this.options.syncDirectory) return this.options.syncDirectory(directory);
    const handle = await fs.open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
  private async writeNew(file: string, bytes: Uint8Array | string) {
    const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  }
  private reference(r: RecordState): PatchArtifactReference {
    return { id: r.id, bytes: r.bytes, sha256: r.sha256, expiresAt: r.expiresAt };
  }
  private armExpiry(delay: number) {
    clearTimeout(this.timer);
    if (this.closed) return;
    this.timer = setTimeout(() => {
      this.run(async () => {}).catch(error => {
        // telemetry-exempt: retained; subsequent calls refuse with this cleanup failure.
        this.cleanupError = error;
      });
    }, Math.max(1, delay));
    this.timer.unref();
  }
  /** No await between this absolute deadline/authority check and returning data. */
  private liveAtReturn(r: RecordState, current: PatchArtifactAuthority): boolean {
    current(); this.assertStorage(r);
    if (r.expiresAt > this.now()) return true;
    this.armExpiry(1); // Cleanup stays in the service's existing serialized queue.
    return false;
  }
  private assertStorage(r?: RecordState) {
    const root = lstatNow(this.root);
    if (!root.isDirectory() || root.isSymbolicLink() || !sameDirectory(root, this.rootIdentity)
      || process.getuid && (root.uid !== process.getuid() || (root.mode & 0o077))) fail('artifact_storage_needs_attention');
    if (r) {
      const dir = lstatNow(this.directory(r.id));
      if (!dir.isDirectory() || dir.isSymbolicLink() || !sameDirectory(dir, r.directoryIdentity)
        || process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o077))) fail('artifact_storage_needs_attention');
      const content = lstatNow(this.file(r.id, 'content')); this.regular(content);
      if (!sameWitness(content, r.identity)) fail('artifact_content_changed');
    }
  }
  private async contents(r: RecordState, offset = 0, length = r.bytes): Promise<Buffer> {
    this.regular(await lstat(this.file(r.id, 'content')));
    const handle = await fs.open(this.file(r.id, 'content'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await fstat(handle); this.regular(before);
      if (!sameWitness(before, r.identity) || before.size !== r.bytes) fail('artifact_content_changed');
      const bytes = Buffer.alloc(length);
      let position = 0;
      while (position < length) {
        const read = await handle.read(bytes, position, length - position, offset + position);
        if (!read.bytesRead) fail('artifact_content_changed');
        position += read.bytesRead;
      }
      if (!sameWitness(await fstat(handle), r.identity)) fail('artifact_content_changed');
      return bytes;
    } finally { await handle.close(); }
  }
  /** Deletes only validated, app-owned artifact members; unfamiliar files block recovery. */
  private async remove(id: string, expectedDirectory: string) {
    const directory = this.directory(id);
    await this.privateDirectory(directory);
    if (!sameDirectory(await lstat(directory), expectedDirectory)) fail('artifact_storage_needs_attention');
    const names = await fs.readdir(directory);
    if (names.some(name => !['manifest.json', 'manifest.next', 'content'].includes(name))) fail('artifact_storage_needs_attention');
    for (const name of names) this.regular(await lstat(this.file(id, name)));
    for (const name of names) await fs.unlink(this.file(id, name));
    await fs.rmdir(directory);
    await this.syncDirectory(this.root);
  }
  private async initialize(establish = true) {
    if (this.initialized) return true;
    if (!establish) {
      try { await fs.lstat(this.root); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    }
    // The caller must supply an already established app-data parent. Do not
    // create an ancestor chain whose naming entries have not been flushed.
    const parent = path.dirname(this.root);
    const parentStat = await lstat(parent);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()
      || process.getuid && (parentStat.uid !== process.getuid() || (parentStat.mode & 0o022))) fail('artifact_storage_needs_attention');
    try { if (establish) await fs.mkdir(this.root, { mode: 0o700 }); } catch (error) {
      // telemetry-exempt: retrying establishment must also flush an existing root.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await this.privateDirectory(this.root);
    await this.syncDirectory(parent);
    if (directoryIdentity(lstatNow(parent)) !== directoryIdentity(parentStat)) fail('artifact_storage_needs_attention');
    this.rootIdentity = directoryIdentity(await lstat(this.root));
    this.records.clear();
    const ids = await fs.readdir(this.root);
    if (ids.length > this.limits.artifacts || ids.some(id => !idPattern.test(id))) fail('artifact_storage_needs_attention');
    // Validate bounded records before trusting their byte accounting after restart.
    for (const id of ids) {
      await this.privateDirectory(this.directory(id));
      const names = await fs.readdir(this.directory(id));
      if (names.some(name => !['manifest.json', 'manifest.next', 'content'].includes(name))) fail('artifact_storage_needs_attention');
      if (!names.length) { await this.remove(id, directoryIdentity(await lstat(this.directory(id)))); continue; }
      const manifest = await lstat(this.file(id, 'manifest.json'));
      this.regular(manifest);
      if (manifest.size > 4096) fail('artifact_storage_needs_attention');
      const handle = await fs.open(this.file(id, 'manifest.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let r: RecordState;
      try {
        const opened = await fstat(handle); this.regular(opened);
        if (opened.size > 4096 || witness(opened) !== witness(manifest)) fail('artifact_storage_needs_attention');
        const bytes = Buffer.alloc(4097);
        const read = await handle.read(bytes, 0, bytes.length, 0);
        if (read.bytesRead !== opened.size || witness(await fstat(handle)) !== witness(opened)) fail('artifact_storage_needs_attention');
        let parsed: unknown;
        try { parsed = JSON.parse(bytes.subarray(0, read.bytesRead).toString('utf8')); } catch {
          // telemetry-exempt: private malformed metadata is refused, never logged as patch data.
          fail('artifact_storage_needs_attention');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('artifact_storage_needs_attention');
        r = parsed as RecordState;
      } finally { await handle.close(); }
      if (r.version !== 1 || r.id !== id || !digestPattern.test(r.owner) || !digestPattern.test(r.sha256)
        || !Number.isSafeInteger(r.bytes) || r.bytes < 1 || r.bytes > this.limits.artifactBytes
        || !Number.isSafeInteger(r.expiresAt) || r.expiresAt > this.now() + DELETE_PATCH_LIMITS.ttlMs
        || typeof r.directoryIdentity !== 'string' || !sameDirectory(await lstat(this.directory(id)), r.directoryIdentity)
        || !['reserved', 'available'].includes(r.state)) fail('artifact_storage_needs_attention');
      this.binding(r.binding);
      this.records.set(id, r);
    }
    if ([...this.records.values()].reduce((sum, r) => sum + r.bytes, 0) > this.limits.diskBytes) fail('artifact_storage_needs_attention');
    for (const r of this.records.values()) {
      if (r.state === 'reserved') { await this.remove(r.id, r.directoryIdentity); this.records.delete(r.id); }
      else if (r.expiresAt > this.now() && sha(await this.contents(r)) !== r.sha256) fail('artifact_content_changed');
    }
    this.initialized = true;
    return true;
  }
  private async expire() {
    for (const r of this.records.values()) if (r.expiresAt <= this.now()) {
      await this.remove(r.id, r.directoryIdentity); this.records.delete(r.id);
      if (this.expired.size >= this.limits.artifacts * 2) this.expired.delete(this.expired.keys().next().value!);
      this.expired.set(r.id, { owner: r.owner, epoch: r.binding.operationEpoch, intentId: r.binding.intentId });
    }
    clearTimeout(this.timer);
    if (!this.closed && this.records.size) {
      const next = Math.min(...[...this.records.values()].map(r => r.expiresAt));
      this.armExpiry(next - this.now());
    }
  }
  private async run<T>(work: () => Promise<T>, missing?: () => T): Promise<T> {
    if (this.closed) fail('artifact_store_closed');
    if (this.queued >= DELETE_PATCH_LIMITS.queuedCalls) fail('artifact_store_busy');
    this.queued++;
    const next = this.tail.catch(() => {
      // telemetry-exempt: each operation reports its own failure; the next call still verifies storage.
    }).then(async () => {
      if (this.cleanupError) throw this.cleanupError;
      // Only an absent root is empty discovery; damaged records still refuse.
      if (!await this.initialize(!missing) && missing) return missing();
      this.assertStorage(); await this.expire(); this.assertStorage();
      return work();
    });
    this.tail = next;
    try { return await next; } finally { this.queued--; }
  }
  /** bytes must be a complete, host-built patch of the reviewed fingerprint. */
  async publish(owner: PatchArtifactOwner, binding: PatchArtifactBinding, bytes: Uint8Array, current: PatchArtifactAuthority): Promise<PatchArtifactReference> {
    current(); this.binding(binding);
    const ownerKey = this.ownerKey(owner);
    if (!bytes.byteLength || bytes.byteLength > this.limits.artifactBytes) fail('patch_too_large_or_empty');
    // Detach caller-mutable input before the first await; one bounded copy per admitted call.
    if (this.queued) fail('artifact_publication_busy');
    const copy = Buffer.from(bytes);
    const pinnedBinding = { operationEpoch: binding.operationEpoch, intentId: binding.intentId, reviewedDigest: binding.reviewedDigest, worktreeVersion: binding.worktreeVersion, ...(binding.output && { output: structuredClone(binding.output) }) };
    return this.run(async () => {
      current();
      if ([...this.expired.values()].some(r => r.owner === ownerKey && r.epoch === pinnedBinding.operationEpoch && r.intentId === pinnedBinding.intentId)) fail('artifact_expired');
      const prior = [...this.records.values()].find(r => r.owner === ownerKey && r.binding.operationEpoch === pinnedBinding.operationEpoch && r.binding.intentId === pinnedBinding.intentId);
      if (prior) {
        if (JSON.stringify(prior.binding) !== JSON.stringify(pinnedBinding) || prior.sha256 !== sha(copy)) fail('artifact_intent_conflict');
        if (sha(await this.contents(prior)) !== prior.sha256) fail('artifact_content_changed');
        if (!this.liveAtReturn(prior, current)) fail('artifact_expired');
        return this.reference(prior);
      }
      if (this.records.size >= this.limits.artifacts
        || [...this.records.values()].reduce((sum, r) => sum + r.bytes, 0) + copy.length > this.limits.diskBytes) fail('artifact_capacity');
      const r: RecordState = { version: 1, id: randomUUID(), owner: ownerKey, binding: pinnedBinding, state: 'reserved', bytes: copy.length,
        sha256: sha(copy), expiresAt: this.now() + DELETE_PATCH_LIMITS.ttlMs, directoryIdentity: '' };
      this.records.set(r.id, r);
      try {
        await fs.mkdir(this.directory(r.id), { mode: 0o700 });
        r.directoryIdentity = directoryIdentity(await lstat(this.directory(r.id)));
        await this.privateDirectory(this.directory(r.id));
        await this.writeNew(this.file(r.id, 'manifest.json'), JSON.stringify(r));
        await this.syncDirectory(this.directory(r.id)); await this.syncDirectory(this.root);
        current();
        await this.writeNew(this.file(r.id, 'content'), copy);
        const s = await lstat(this.file(r.id, 'content')); this.regular(s);
        r.identity = witness(s);
        if (sha(await this.contents(r)) !== r.sha256) fail('artifact_content_changed');
        current();
        r.state = 'available';
        await this.writeNew(this.file(r.id, 'manifest.next'), JSON.stringify(r));
        current();
        await fs.rename(this.file(r.id, 'manifest.next'), this.file(r.id, 'manifest.json'));
        await this.syncDirectory(this.directory(r.id));
        current();
        await this.expire();
        current();
        if (!this.records.has(r.id)) fail('artifact_expired');
        if (!this.liveAtReturn(r, current)) fail('artifact_expired');
        return this.reference(r);
      } catch (error) {
        // No caller has received permission to proceed to deletion. Preserve failure and refuse.
        this.records.delete(r.id);
        try {
          if (!r.directoryIdentity) throw error;
          await this.remove(r.id, r.directoryIdentity);
        } catch (cleanup) {
          // telemetry-exempt: storage uncertainty blocks subsequent admissions, including after restart.
          if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') this.cleanupError = cleanup;
        }
        throw error;
      }
    });
  }
  /** Main-only final no-await availability fence. It authorizes no delete and never extends retention. */
  assertAvailable(owner: PatchArtifactOwner, reference: PatchArtifactReference, current: PatchArtifactAuthority): void {
    current();
    if (this.closed || this.cleanupError) fail('artifact_storage_needs_attention');
    const record = this.records.get(reference.id);
    if (!record || record.state !== 'available' || record.owner !== this.ownerKey(owner)
      || record.bytes !== reference.bytes || record.sha256 !== reference.sha256 || record.expiresAt !== reference.expiresAt) fail('artifact_not_found');
    if (!this.liveAtReturn(record, current)) fail('artifact_expired');
  }
  async status(owner: PatchArtifactOwner, id: string, current: PatchArtifactAuthority): Promise<PatchArtifactStatus> {
    current(); const key = this.ownerKey(owner);
    return this.run(async () => {
      current();
      if (!idPattern.test(id)) return { state: 'unknown' };
      const r = this.records.get(id);
      if (!r || r.owner !== key) return { state: this.expired.get(id)?.owner === key ? 'expired' : 'unknown' };
      await this.privateDirectory(this.directory(id));
      await this.contents(r, 0, 0);
      if (!this.liveAtReturn(r, current)) return { state: 'expired' };
      return { state: 'available', artifact: this.reference(r) };
    });
  }
  /** Local host-human recovery is a distinct read path, never a fabricated remote owner.
   * The main-frame handler must capture and recheck its original human window.
   * This service is not yet registered on any IPC or network surface.
   */
  async listForLocalHuman(current: PatchArtifactAuthority): Promise<LocalDeletePatchEntry[]> {
    current();
    return this.run(async () => {
      current(); const visible: RecordState[] = [];
      for (const record of this.records.values()) {
        if (record.state !== 'available') continue;
        await this.privateDirectory(this.directory(record.id));
        await this.contents(record, 0, 0);
        if (this.liveAtReturn(record, current)) visible.push(record);
      }
      // A prior entry can expire while the last entry's awaited validation runs.
      current(); this.assertStorage();
      return visible.filter(record => this.liveAtReturn(record, current)).map(record => ({
        artifact: this.reference(record), ...(record.binding.output && { output: structuredClone(record.binding.output) }),
      }));
    }, (): LocalDeletePatchEntry[] => { current(); return []; });
  }
  /** Final no-await fence for a person's explicit local Save of the host-resolved bytes. */
  assertForLocalHuman(reference: PatchArtifactReference, current: PatchArtifactAuthority): void {
    current();
    if (this.closed || this.cleanupError) fail('artifact_storage_needs_attention');
    const record = this.records.get(reference.id);
    if (!record || record.state !== 'available' || record.bytes !== reference.bytes || record.sha256 !== reference.sha256 || record.expiresAt !== reference.expiresAt) fail('artifact_not_found');
    if (!this.liveAtReturn(record, current)) fail('artifact_expired');
  }
  async readForLocalHuman(id: string, offset: number, length: number, current: PatchArtifactAuthority) {
    return this.readMatching(id, offset, length, current, () => true);
  }
  async read(owner: PatchArtifactOwner, id: string, offset: number, length: number, current: PatchArtifactAuthority) {
    current(); const key = this.ownerKey(owner);
    return this.readMatching(id, offset, length, current, record => record.owner === key);
  }
  private async readMatching(id: string, offset: number, length: number, current: PatchArtifactAuthority, allowed: (record: RecordState) => boolean): Promise<{ data: Buffer; artifact: PatchArtifactReference; offset: number; eof: boolean }> {
    current();
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > DELETE_PATCH_LIMITS.chunkBytes) fail('invalid_artifact_range');
    return this.run(async () => {
      current(); const r = this.records.get(id);
      if (!idPattern.test(id) || !r || !allowed(r)) fail('artifact_not_found');
      if (offset > r.bytes) fail('invalid_artifact_range');
      await this.privateDirectory(this.directory(id));
      const data = await this.contents(r, offset, Math.min(length, r.bytes - offset));
      if (!this.liveAtReturn(r, current)) fail('artifact_expired');
      return { data, artifact: this.reference(r), offset, eof: offset + data.length === r.bytes };
    });
  }
}
