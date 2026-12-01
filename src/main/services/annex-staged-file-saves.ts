/** File-only upload staging. No global lifecycle hook: idle expiry and lazy journal recovery own cleanup. */
import * as fs from 'fs/promises';
import { constants, type Stats } from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { randomUUID, createHash } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { ANNEX_FILE_LIMITS as LIMIT, type RemoteFileRequest, type RemoteSaveDisposition } from '../../shared/annex-files';
import { RemoteFileError, fileVersion } from './annex-file-identity';
const exec = promisify(execFile);
const identity = (s: Stats) => `${s.dev}:${s.ino}:${s.birthtimeMs}`;
const token = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

/** Fail closed: portable Node cannot inspect ACLs/xattrs. The first supported host is macOS. */
export async function inspectSaveMetadata(target: string): Promise<string> {
  if (process.platform !== 'darwin') throw new RemoteFileError('unsupported_metadata_inspection_on_this_platform');
  const [attrs, acl, flags] = await Promise.all([
    exec('/usr/bin/xattr', [target], { timeout: 3000, maxBuffer: 65536 }),
    exec('/bin/ls', ['-lde', target], { timeout: 3000, maxBuffer: 65536 }),
    exec('/usr/bin/stat', ['-f', '%f', target], { timeout: 3000, maxBuffer: 65536 }),
  ]).catch(() => { throw new RemoteFileError('unsupported_metadata_inspection_failed'); });
  if (flags.stdout.trim() !== '0') throw new RemoteFileError('unsupported_file_flags');
  const names = attrs.stdout.trim();
  if (names && names !== 'com.apple.provenance') throw new RemoteFileError('unsupported_extended_attributes');
  let metadata = 'none';
  if (names) {
    const value = await exec('/usr/bin/xattr', ['-px', 'com.apple.provenance', target], { timeout: 3000, maxBuffer: 65536 });
    // macOS automatically supplies this immutable marker to new files. Require exact matching on both original and stage.
    const hex = value.stdout.replace(/\s/g, '').toLowerCase();
    if (!hex || hex.length > 4096 || !/^(?:[a-f0-9]{2})+$/.test(hex)) throw new RemoteFileError('unsupported_provenance_metadata');
    metadata = `com.apple.provenance:${hex}`;
  }
  if (/^\s*\d+: /m.test(acl.stdout)) throw new RemoteFileError('unsupported_access_control_list');
  return metadata;
}
interface RecordState extends RemoteSaveDisposition {
  owner: string; target: string; total: number; digest: string; original: string;
  stage: string; stageIdentity?: string; parentIdentity: string; mode: number; uid: number; gid: number;
  expires: number; metadata?: string;
}
interface Options { journalRoot(): string; inspect?(target: string): Promise<string | void>; now?(): number; idleMs?: number; syncDirectory?(directory: string): Promise<void>; }
export class StagedFileSaves {
  private readonly reads = new Map<string, { owner: string; target: string; version: string }>();
  rememberRead(owner: string, target: string, version: string, id: string) {
    if (this.reads.size >= 4096) this.reads.delete(this.reads.keys().next().value!);
    this.reads.set(id, { owner, target, version });
  }
  private readonly records = new Map<string, RecordState>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private ready?: Promise<void>;
  constructor(private readonly options: Options) {}
  private now() { return this.options.now?.() ?? Date.now(); }
  async serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.locks.get(key) ?? Promise.resolve();
    const next = before.catch(() => {}).then(work);
    this.locks.set(key, next);
    try { return await next; } finally { if (this.locks.get(key) === next) this.locks.delete(key); }
  }
  private journal(id: string) { return path.join(this.options.journalRoot(), `${id}.json`); }
  private async persist(record: RecordState, create = false) {
    const name = this.journal(record.session);
    const handle = await fs.open(create ? name : `${name}.next`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
    if (!create) await fs.rename(`${name}.next`, name);
    const dir = await fs.open(this.options.journalRoot(), 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }
  private async init() {
    if (!this.ready) this.ready = this.recover();
    await this.ready;
  }
  private async recover() {
    const root = this.options.journalRoot();
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new RemoteFileError('staging_recovery_needed');
    const names = await fs.readdir(root);
    if (names.length > 32) throw new RemoteFileError('staging_recovery_needed');
    for (const name of names) {
      const id = name.replace(/\.json(?:\.next)?$/, '');
      if (!token(id)) throw new RemoteFileError('staging_recovery_needed');
      if (name.endsWith('.next')) continue; // The durable primary record bounds and pins this reservation.
      const journalStat = await fs.lstat(path.join(root, name));
      if (!journalStat.isFile() || journalStat.isSymbolicLink() || journalStat.nlink !== 1 || journalStat.uid !== process.getuid?.() || (journalStat.mode & 0o077) || journalStat.size > 16384) throw new RemoteFileError('staging_recovery_needed');
      const r = JSON.parse(await fs.readFile(path.join(root, name), 'utf8')) as RecordState;
      if (r.session !== id || !path.isAbsolute(r.target) || r.stage !== path.join(path.dirname(r.target), `.clubhouse-save-${id}`) || !Number.isSafeInteger(r.total) || r.total < 0 || r.total > LIMIT.stagedWriteBytes) throw new RemoteFileError('staging_recovery_needed');
      if (names.includes(`${name}.next`)) {
        const pending = await fs.lstat(path.join(root, `${name}.next`));
        if (!pending.isFile() || pending.isSymbolicLink() || pending.nlink !== 1 || pending.uid !== stat.uid || (pending.mode & 0o077) || pending.size > 16384) throw new RemoteFileError('staging_recovery_needed');
        await fs.unlink(path.join(root, `${name}.next`));
      }
      this.records.set(id, r);
      if (['receiving', 'committing'].includes(r.state)) {
        // A crash around rename has no proven disposition. Never infer success or replay.
        const wasCommitting = r.state === 'committing';
        await this.cleanup(r);
        r.state = wasCommitting ? 'unknown' : 'aborted'; r.reason = wasCommitting ? 'host_restarted_during_commit' : 'host_restarted';
        r.expires = this.now() + LIMIT.sessionTtlMs; await this.persist(r);
      }
      this.schedule(r);
    }
    if (names.some(name => name.endsWith('.next') && !this.records.has(name.slice(0, -10)))) throw new RemoteFileError('staging_recovery_needed');
  }
  private schedule(r: RecordState) {
    clearTimeout(this.timers.get(r.session));
    const timer = setTimeout(() => { void this.expire(r.session).catch(() => {}); }, Math.max(1, r.expires - this.now()));
    timer.unref?.(); this.timers.set(r.session, timer);
  }
  private async cleanup(r: RecordState) {
    let s: Stats;
    try { s = await fs.lstat(r.stage); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (!r.stageIdentity || identity(s) !== r.stageIdentity || !s.isFile() || s.nlink !== 1 || identity(await fs.lstat(path.dirname(r.target))) !== r.parentIdentity) throw new RemoteFileError('staging_recovery_needed');
    await fs.unlink(r.stage);
  }
  /** Also callable by temp-fixture tests; only pinned, journaled staging is eligible. */
  async expire(id: string) {
    const r = this.records.get(id); if (!r) return;
    await this.serialize(r.target, async () => {
      if (r.expires > this.now()) { this.schedule(r); return; }
      await this.cleanup(r);
      if (r.state === 'receiving') { r.state = 'aborted'; r.reason = 'upload_expired'; r.expires = this.now() + LIMIT.sessionTtlMs; await this.persist(r); this.schedule(r); }
      else { await fs.unlink(this.journal(id)); this.records.delete(id); clearTimeout(this.timers.get(id)); this.timers.delete(id); }
    });
  }
  private async syncDestination(directory: string) {
    if (this.options.syncDirectory) return this.options.syncDirectory(directory);
    const parent = await fs.open(directory, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  }
  private async reconcile(r: RecordState, current: () => Promise<void>) {
    const stat = await fs.lstat(r.target);
    if (!stat.isFile() || identity(stat) !== r.stageIdentity || stat.nlink !== 1 || stat.size !== r.total || (stat.mode & 0o777) !== r.mode || stat.uid !== r.uid || stat.gid !== r.gid) return;
    if ((await this.supported(r.target)).saveMetadata !== r.metadata) return;
    const h = await fs.open(r.target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let observed: Stats;
    try {
      const before = await h.stat(); if (identity(before) !== r.stageIdentity) return;
      const hash = createHash('sha256'); const buffer = Buffer.alloc(LIMIT.chunkBytes); let offset = 0;
      while (offset < r.total) { const { bytesRead } = await h.read(buffer, 0, Math.min(buffer.length, r.total - offset), offset); if (!bytesRead) return; hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead; }
      observed = await h.stat();
      if (fileVersion(before) !== fileVersion(observed) || hash.digest('hex') !== r.digest || fileVersion(await fs.stat(r.target)) !== fileVersion(observed)) return;
    } finally { await h.close(); }
    await current(); await this.syncDestination(path.dirname(r.target)); await current();
    if (fileVersion(await fs.stat(r.target)) !== fileVersion(observed!)) return;
    r.state = 'committed'; r.reason = 'committed_reconciled_without_replay'; r.version = fileVersion(observed!); r.readToken = randomUUID();
    this.rememberRead(r.owner, r.target, r.version, r.readToken);
    await this.persist(r); this.schedule(r);
  }
  private disposition(r: RecordState): RemoteSaveDisposition { return { session: r.session, state: r.state, offset: r.offset, reason: r.reason, version: r.version, readToken: r.readToken }; }
  private async supported(target: string) {
    const s = await fs.lstat(target);
    if (!s.isFile() || s.isSymbolicLink()) throw new RemoteFileError('unsupported_not_regular_file');
    if (s.nlink !== 1) throw new RemoteFileError('unsupported_hardlinked_file');
    await fs.access(target, constants.W_OK);
    if (s.uid !== process.getuid?.() || (s.mode & 0o7000)) throw new RemoteFileError('unsupported_file_ownership_or_special_mode');
    const metadata = await (this.options.inspect ?? inspectSaveMetadata)(target);
    return Object.assign(s, { saveMetadata: metadata || undefined });
  }
  async operation(target: string, req: RemoteFileRequest, owner: string, current: () => Promise<void>): Promise<unknown> {
    if (req.op === 'saveCheck') {
      try { await this.supported(target); await current(); return { supported: true, maximumBytes: LIMIT.stagedWriteBytes }; }
      catch (error) { if (!(error instanceof RemoteFileError) || !error.code.startsWith('unsupported_')) throw error; return { supported: false, reason: error.code, maximumBytes: LIMIT.stagedWriteBytes }; }
    }
    await this.init();
    if (!token(req.session)) throw new RemoteFileError('invalid_save_session');
    return this.serialize(req.op === 'saveBegin' ? '@admission' : target, async () => {
      await current();
      let r = this.records.get(req.session!);
      if (req.op === 'saveBegin') {
        if (r) throw new RemoteFileError('save_session_exists_query_status');
        if (!Number.isSafeInteger(req.total) || req.total! < 0 || req.total! > LIMIT.stagedWriteBytes || typeof req.digest !== 'string' || !/^[a-f0-9]{64}$/.test(req.digest) || typeof req.version !== 'string') throw new RemoteFileError('invalid_save_manifest');
        const all = [...this.records.values()];
        if (all.length >= 32 || all.filter(x => x.state === 'receiving' || x.state === 'committing').length >= LIMIT.stagedSessions || all.filter(x => x.state === 'receiving' || x.state === 'committing').reduce((n, x) => n + x.total, 0) + req.total! > LIMIT.stagedDiskBytes) throw new RemoteFileError('save_budget');
        const read = req.readToken && this.reads.get(req.readToken);
        if (!read || read.owner !== owner || read.target !== target || read.version !== req.version) throw new RemoteFileError('original_read_expired_or_target_changed_reread');
        const original = await this.supported(target);
        if (fileVersion(original) !== req.version) throw new RemoteFileError('changed_since_read');
        const parentIdentity = identity(await fs.lstat(path.dirname(target)));
        r = { session: req.session!, state: 'receiving', offset: 0, owner, target, total: req.total!, digest: req.digest!, original: req.version!, stage: path.join(path.dirname(target), `.clubhouse-save-${req.session}`), parentIdentity, mode: original.mode & 0o777, uid: original.uid, gid: original.gid, metadata: original.saveMetadata, expires: this.now() + (this.options.idleMs ?? LIMIT.stagedIdleMs) };
        // Reserve durable disk budget BEFORE creating a sibling. Unpinned interrupted allocation fails closed.
        await this.persist(r, true); this.records.set(r.session, r);
        try {
          await current();
          const h = await fs.open(r.stage, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          try { const stage = await h.stat(); r.stageIdentity = identity(stage); if (stage.gid !== r.gid) throw new RemoteFileError('unsupported_file_group'); } finally { await h.close(); }
          if ((await this.supported(r.stage)).saveMetadata !== r.metadata) throw new RemoteFileError('unsupported_inherited_stage_metadata');
          await this.persist(r); this.schedule(r);
        } catch (error) { await this.cleanup(r); r.state = 'failed'; r.reason = error instanceof RemoteFileError ? error.code : 'staging_failed'; r.expires = this.now() + LIMIT.sessionTtlMs; await this.persist(r); this.schedule(r); throw error; }
        return this.disposition(r);
      }
      if (!r || r.owner !== owner || r.target !== target) throw new RemoteFileError('save_session_not_owned');
      if (req.op === 'saveStatus') {
        if (r.state === 'unknown') {
          try { await this.reconcile(r, current); } catch { /* telemetry-exempt: status remains explicitly uncertain when durability or authority cannot be proven. */ }
        }
        return this.disposition(r);
      }
      if (req.op === 'saveAbort') {
        if (r.state === 'receiving') { await this.cleanup(r); r.state = 'aborted'; r.reason = 'upload_cancelled'; r.expires = this.now() + LIMIT.sessionTtlMs; await this.persist(r); this.schedule(r); }
        return this.disposition(r);
      }
      if (r.state !== 'receiving') return this.disposition(r); // No mutation replay.
      try {
        if (r.expires <= this.now()) throw new RemoteFileError('upload_expired');
        let prepared: Stats | undefined;
        const stage = await fs.lstat(r.stage);
        if (!stage.isFile() || stage.nlink !== 1 || identity(stage) !== r.stageIdentity || identity(await fs.lstat(path.dirname(target))) !== r.parentIdentity) throw new RemoteFileError('staging_recovery_needed');
        const h = await fs.open(r.stage, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (identity(await h.stat()) !== r.stageIdentity) throw new RemoteFileError('staging_recovery_needed');
          if (req.op === 'saveChunk') {
            if (typeof req.data !== 'string' || req.data.length > Math.ceil(LIMIT.chunkBytes / 3) * 4 || req.offset !== r.offset) throw new RemoteFileError('invalid_save_chunk');
            const bytes = Buffer.from(req.data, 'base64');
            if (!bytes.length || bytes.toString('base64') !== req.data || bytes.length > LIMIT.chunkBytes || r.offset + bytes.length > r.total) throw new RemoteFileError('invalid_save_chunk');
            await current();
            let n = 0;
            while (n < bytes.length) { const { bytesWritten } = await h.write(bytes, n, bytes.length - n, r.offset + n); if (!bytesWritten) throw new RemoteFileError('staging_write_failed'); n += bytesWritten; }
            r.offset += n; r.expires = this.now() + (this.options.idleMs ?? LIMIT.stagedIdleMs); this.schedule(r);
            return this.disposition(r);
          }
          if (req.op !== 'saveCommit') throw new RemoteFileError('not_supported');
          if (r.offset !== r.total || (await h.stat()).size !== r.total) throw new RemoteFileError('incomplete_save');
          const hash = createHash('sha256'); const utf8 = new TextDecoder('utf-8', { fatal: true });
          const buffer = Buffer.alloc(LIMIT.chunkBytes); let offset = 0;
          while (offset < r.total) { const { bytesRead } = await h.read(buffer, 0, Math.min(buffer.length, r.total - offset), offset); if (!bytesRead) throw new RemoteFileError('incomplete_save'); const part = buffer.subarray(0, bytesRead); hash.update(part); utf8.decode(part, { stream: true }); offset += bytesRead; }
          utf8.decode();
          if (hash.digest('hex') !== r.digest) throw new RemoteFileError('save_digest_mismatch');
          await h.chmod(r.mode); await h.sync();
          if ((await this.supported(r.stage)).saveMetadata !== r.metadata) throw new RemoteFileError('unsupported_inherited_stage_metadata');
          prepared = await h.stat();
        } finally { await h.close(); }
        const original = await this.supported(target);
        if (fileVersion(original) !== r.original || original.uid !== r.uid || original.gid !== r.gid || (original.mode & 0o777) !== r.mode || original.saveMetadata !== r.metadata) throw new RemoteFileError('changed_since_read');
        r.state = 'committing'; r.expires = this.now() + LIMIT.sessionTtlMs; await this.persist(r);
        // Final async target lookup is followed by its synchronous pairing/socket fence.
        await current();
        if (fileVersion(await fs.lstat(target)) !== r.original) throw new RemoteFileError('changed_since_read');
        await current();
        // Atomic replacement, NOT an external-writer compare-and-swap. Cooperating saves hold this target lock.
        await fs.rename(r.stage, target);
        await this.syncDestination(path.dirname(target));
        r.state = 'committed';
        const committed = await fs.stat(target); r.version = fileVersion(committed);
        if (prepared && identity(committed) === identity(prepared) && committed.size === prepared.size && committed.mtimeMs === prepared.mtimeMs) {
          r.readToken = randomUUID(); this.rememberRead(owner, target, r.version, r.readToken);
        } else r.reason = 'external_change_after_commit_reopen_before_saving';
        await this.persist(r); this.schedule(r);
        return this.disposition(r);
      } catch (error) {
        if (r.state === 'committed') { r.reason = 'commit_record_failed_query_status'; this.schedule(r); return this.disposition(r); }
        if (r.state === 'committing') {
          // rename may have happened: preserve uncertainty rather than trying the mutation again.
          r.state = 'unknown'; r.reason = 'commit_outcome_uncertain';
        } else { r.state = 'failed'; r.reason = error instanceof RemoteFileError ? error.code : 'save_failed'; }
        await this.cleanup(r); r.expires = this.now() + LIMIT.sessionTtlMs; await this.persist(r); this.schedule(r);
        if (r.state === 'unknown') return this.disposition(r);
        throw error;
      }
    });
  }
}
export const stagedFileSaves = new StagedFileSaves({ journalRoot: () => path.join(app.getPath('userData'), 'annex-file-save-journal') });
