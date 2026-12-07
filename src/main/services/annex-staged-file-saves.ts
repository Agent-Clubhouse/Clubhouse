/** File-only upload staging. No global lifecycle hook: idle expiry and lazy journal recovery own cleanup. */
import * as fs from 'fs/promises';
import * as syncFs from 'fs';
import { constants, type Stats } from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { randomUUID, createHash } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { ANNEX_FILE_LIMITS as LIMIT, type RemoteFileRequest, type RemoteSaveDisposition } from '../../shared/annex-files';
import { RemoteFileError, fileVersion, type FileAuthority } from './annex-file-identity';
import type { StagedSaveMetadataBackend } from './staged-save-metadata';
import type { StagedAsyncFiles, StagedHandle, StagedSyncFiles, StagedStat } from './staged-file-io';
import { EXACT_IDENTITY_PREFIX, exactStats, isExactStats, matchesRecordedIdentity } from './exact-stats';
import { LinuxStagedFileIO, nativeLinuxSyscalls, linuxSaveError } from './linux-staged-file-io';
import { WindowsStagedFileIO, nativeWindowsSyscalls, windowsSaveError } from './windows-staged-file-io';
const exec = promisify(execFile);
const legacyIdentity = (s: StagedStat) => `${s.dev}:${s.ino}:${s.birthtimeMs}`;
/** Native backends own their identity. The portable fallback records an exact, marked identity (#5017). */
const identity = (s: StagedStat) => s.nativeIdentity
  ?? (isExactStats(s) ? `${EXACT_IDENTITY_PREFIX}${s.exact.dev}:${s.exact.ino}:${s.exact.birthtimeNs}` : legacyIdentity(s));
/** Unmarked fallback records were written by older builds and compare against their Number formatting. */
const sameIdentity = (s: StagedStat, recorded: string | undefined) => s.nativeIdentity !== undefined || !isExactStats(s)
  ? identity(s) === recorded
  : matchesRecordedIdentity(recorded, identity(s), legacyIdentity(s));
/** Portable fallback: each stat is one bigint call, returned as Node's Number Stats plus its exact values. */
const exactHandle = (h: fs.FileHandle): StagedHandle => ({
  stat: async () => exactStats(await h.stat({ bigint: true })),
  close: () => h.close(), chmod: mode => h.chmod(mode), sync: () => h.sync(), writeFile: value => h.writeFile(value),
  read: (buffer, offset, length, position) => h.read(buffer, offset, length, position),
  write: (buffer, offset, length, position) => h.write(buffer, offset, length, position),
});
const exactAsyncFiles: StagedAsyncFiles = {
  open: async (name, flags, mode) => exactHandle(await fs.open(name, flags, mode)),
  lstat: async name => exactStats(await fs.lstat(name, { bigint: true })),
  stat: async name => exactStats(await fs.stat(name, { bigint: true })),
  mkdir: (name, options) => fs.mkdir(name, options), access: (name, mode) => fs.access(name, mode),
  readdir: name => fs.readdir(name), readFile: (name, encoding) => fs.readFile(name, encoding),
  rename: (from, to) => fs.rename(from, to), unlink: name => fs.unlink(name), rmdir: name => fs.rmdir(name),
};
const exactSyncFiles: StagedSyncFiles = {
  openSync: (name, flags) => syncFs.openSync(name, flags), closeSync: fd => syncFs.closeSync(fd),
  fstatSync: fd => exactStats(syncFs.fstatSync(fd, { bigint: true })),
  lstatSync: name => exactStats(syncFs.lstatSync(name, { bigint: true })),
  renameSync: (from, to) => syncFs.renameSync(from, to),
  readSync: (fd, buffer, offset, length, position) => syncFs.readSync(fd, buffer, offset, length, position),
};
const token = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

/** Linux and Windows require their owned native backends.
 * Linux preserves the visible xattr set. Hidden trusted.* metadata is the documented OS limit. */
function assertSavePlatform(): void {
  if (process.platform === 'linux') throw new RemoteFileError('unsupported_linux_native_save_backend');
  if (process.platform === 'win32') throw new RemoteFileError('unsupported_windows_native_save_guarantees');
  if (process.platform !== 'darwin') throw new RemoteFileError('unsupported_metadata_inspection_on_this_platform');
}

/** macOS metadata witness; unsupported platforms never reach the tool invocations. */
export async function inspectSaveMetadata(target: string): Promise<string> {
  assertSavePlatform();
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
  stageDirectory?: string; directoryIdentity?: string;
  stage: string; stageIdentity?: string; parentIdentity: string; mode: number; uid: number; gid: number;
  expires: number; metadata?: string; publicationParentVersion?: string; approvedStageVersion?: string; reserved?: boolean;
  nativeOriginalVersion?: string; approvedNativeStageVersion?: string; publicationNativeParentVersion?: string;
}
interface Options { journalRoot(): string; inspect?(target: string): Promise<string | void>; metadataBackend?: StagedSaveMetadataBackend; linuxBackend?: LinuxStagedFileIO | null; windowsBackend?: WindowsStagedFileIO | null; now?(): number; idleMs?: number; syncDirectory?(directory: string): Promise<void>; }
export class StagedFileSaves {
  private readonly windows?: WindowsStagedFileIO;
  private readonly native?: LinuxStagedFileIO | WindowsStagedFileIO;
  private readonly paths: typeof path | typeof path.win32;
  private readonly io: StagedAsyncFiles;
  private readonly sync: StagedSyncFiles;
  private readonly reads = new Map<string, { owner: string; target: string; version: string; nativeVersion?: string }>();
  rememberRead(owner: string, target: string, version: string, id: string) {
    if (this.reads.size >= 4096) this.reads.delete(this.reads.keys().next().value!);
    this.reads.set(id, { owner, target, version, nativeVersion: this.native?.readWitness(target, version) });
  }
  private readonly records = new Map<string, RecordState>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private ready?: Promise<void>;
  constructor(private readonly options: Options) {
    const sys = !options.inspect && options.linuxBackend === undefined ? nativeLinuxSyscalls() : undefined;
    const windows = !options.inspect && options.windowsBackend === undefined ? nativeWindowsSyscalls() : undefined;
    this.windows = options.windowsBackend ?? (windows ? new WindowsStagedFileIO(windows) : undefined);
    this.native = this.windows ?? options.linuxBackend ?? (sys ? new LinuxStagedFileIO(sys) : undefined);
    this.paths = this.windows ? path.win32 : path;
    this.io = this.native?.async ?? exactAsyncFiles; this.sync = this.native?.sync ?? exactSyncFiles;
  }
  private nativeError(error: unknown) { return this.windows ? windowsSaveError(error) : this.native ? linuxSaveError(error) : error; }
  private owned(stat: StagedStat, uid = process.getuid?.()) { return this.windows ? this.windows.owned(stat) : stat.uid === uid; }
  private privatePermissions(stat: StagedStat) { return this.windows ? this.windows.privateAccess(stat) : !(stat.mode & 0o077); }
  private safeParentPermissions(stat: StagedStat) { return this.windows ? this.windows.safeParent(stat) : !(stat.mode & 0o022); }
  private assertPlatform() { if (!this.options.inspect && !this.native) assertSavePlatform(); }
  private metadataBackend() { return this.options.metadataBackend ?? this.native?.metadata; }
  private inspectMetadata(target: string) {
    const backend = this.metadataBackend();
    if (backend) return backend.inspect(target);
    return (this.options.inspect ?? inspectSaveMetadata)(target);
  }
  private async prepareMetadata(r: RecordState) {
    if (this.windows) return; // Windows keeps its owner-only stage DACL until the synchronous publication handoff.
    const backend = this.metadataBackend(); if (!backend) return;
    const stage = await this.io.lstat(r.stage);
    if (!sameIdentity(stage, r.stageIdentity)) throw new RemoteFileError('staging_recovery_needed');
    const exact = this.native ? this.native.rawStat(r.stage) : await fs.lstat(r.stage, { bigint: true });
    await backend.prepare(r.target, r.stage, { metadata: r.metadata, originalVersion: r.original, stage: { dev: exact.dev.toString(), ino: exact.ino.toString(), ...(this.native && { identity: r.stageIdentity }) } });
  }
  private now() { return this.options.now?.() ?? Date.now(); }
  async serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.locks.get(key) ?? Promise.resolve();
    const next = before.catch(() => {}).then(work);
    this.locks.set(key, next);
    try { return await next; } finally { if (this.locks.get(key) === next) this.locks.delete(key); }
  }
  private journal(id: string) { return this.paths.join(this.options.journalRoot(), `${id}.json`); }
  private async persist(record: RecordState, create = false) {
    const name = this.journal(record.session);
    const handle = await this.io.open(create ? name : `${name}.next`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); } finally { await handle.close(); }
    if (!create) await this.io.rename(`${name}.next`, name);
    const dir = await this.io.open(this.options.journalRoot(), 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }
  private async init() {
    if (!this.ready) this.ready = this.recover();
    await this.ready;
  }
  private async recover() {
    const root = this.options.journalRoot();
    await this.io.mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await this.io.lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !this.owned(stat) || !this.privatePermissions(stat)) throw new RemoteFileError('staging_recovery_needed');
    const names = await this.io.readdir(root);
    if (names.length > 32) throw new RemoteFileError('staging_recovery_needed');
    for (const name of names) {
      const id = name.replace(/\.json(?:\.next)?$/, '');
      if (!token(id)) throw new RemoteFileError('staging_recovery_needed');
      if (name.endsWith('.next')) continue; // The durable primary record bounds and pins this reservation.
      const journalStat = await this.io.lstat(this.paths.join(root, name));
      if (!journalStat.isFile() || journalStat.isSymbolicLink() || journalStat.nlink !== 1 || !this.owned(journalStat) || !this.privatePermissions(journalStat) || journalStat.size > 16384) throw new RemoteFileError('staging_recovery_needed');
      const r = JSON.parse(await this.io.readFile(this.paths.join(root, name), 'utf8')) as RecordState;
      if (r.session !== id || !this.paths.isAbsolute(r.target) || !(r.stage === this.paths.join(this.paths.dirname(r.target), `.clubhouse-save-${id}`) || r.stageDirectory === this.paths.join(this.paths.dirname(r.target), `.clubhouse-save-${id}`) && r.stage === this.paths.join(r.stageDirectory, 'content')) || !Number.isSafeInteger(r.total) || r.total < 0 || r.total > LIMIT.stagedWriteBytes) throw new RemoteFileError('staging_recovery_needed');
      if (names.includes(`${name}.next`)) {
        const pending = await this.io.lstat(this.paths.join(root, `${name}.next`));
        if (!pending.isFile() || pending.isSymbolicLink() || pending.nlink !== 1 || !this.owned(pending, stat.uid) || !this.privatePermissions(pending) || pending.size > 16384) throw new RemoteFileError('staging_recovery_needed');
        await this.io.unlink(this.paths.join(root, `${name}.next`));
      }
      this.records.set(id, r);
      if (!['receiving', 'committing'].includes(r.state)) await this.cleanup(r);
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
    if (r.stageDirectory) {
      let directory: Stats;
      try { directory = await this.io.lstat(r.stageDirectory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { r.reserved = false; return; } throw error; }
      if (!sameIdentity(directory, r.directoryIdentity) || !directory.isDirectory() || directory.isSymbolicLink() || !this.owned(directory, r.uid) || !this.privatePermissions(directory)) throw new RemoteFileError('staging_recovery_needed');
    }
    let s: Stats;
    try { s = await this.io.lstat(r.stage); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (r.stageDirectory) {
          if (this.native) this.native.unlinkOwned(r.stageDirectory, r.directoryIdentity!, true); else await this.io.rmdir(r.stageDirectory);
        }
        r.reserved = false; return;
      }
      throw error;
    }
    if (!r.stageIdentity || !sameIdentity(s, r.stageIdentity) || !s.isFile() || s.nlink !== 1 || !sameIdentity(await this.io.lstat(this.paths.dirname(r.target)), r.parentIdentity)) throw new RemoteFileError('staging_recovery_needed');
    if (this.native) this.native.unlinkOwned(r.stage, r.stageIdentity); else await this.io.unlink(r.stage);
    if (r.stageDirectory) {
      if (this.native) this.native.unlinkOwned(r.stageDirectory, r.directoryIdentity!, true); else await this.io.rmdir(r.stageDirectory);
    }
    r.reserved = false;
  }
  /** Also callable by temp-fixture tests; only pinned, journaled staging is eligible. */
  async expire(id: string) {
    const r = this.records.get(id); if (!r) return;
    await this.serialize(r.target, async () => {
      if (r.expires > this.now()) { this.schedule(r); return; }
      await this.cleanup(r);
      if (r.state === 'receiving') { r.state = 'aborted'; r.reason = 'upload_expired'; r.expires = this.now() + LIMIT.sessionTtlMs; await this.persist(r); this.schedule(r); }
      else { await this.io.unlink(this.journal(id)); this.records.delete(id); clearTimeout(this.timers.get(id)); this.timers.delete(id); }
    });
  }
  private async syncDestination(directory: string) {
    if (this.options.syncDirectory) return this.options.syncDirectory(directory);
    const parent = await this.io.open(directory, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  }
  private async reconcile(r: RecordState, current: FileAuthority) {
    const stat = await this.io.lstat(r.target);
    if (!stat.isFile() || !sameIdentity(stat, r.stageIdentity) || stat.nlink !== 1 || stat.size !== r.total || (stat.mode & 0o777) !== r.mode || stat.uid !== r.uid || stat.gid !== r.gid) return;
    if ((await this.supported(r.target)).saveMetadata !== r.metadata) return;
    const h = await this.io.open(r.target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let observed: StagedStat;
    try {
      const before = await h.stat(); if (!sameIdentity(before, r.stageIdentity)) return;
      const hash = createHash('sha256'); const buffer = Buffer.alloc(LIMIT.chunkBytes); let offset = 0;
      while (offset < r.total) { const { bytesRead } = await h.read(buffer, 0, Math.min(buffer.length, r.total - offset), offset); if (!bytesRead) return; hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead; }
      observed = await h.stat();
      if (fileVersion(before) !== fileVersion(observed) || this.native && before.nativeWitness !== observed.nativeWitness || hash.digest('hex') !== r.digest || fileVersion(await this.io.stat(r.target)) !== fileVersion(observed)) return;
    } finally { await h.close(); }
    await current(); await this.syncDestination(this.paths.dirname(r.target)); await current();
    const reconciled = await this.io.stat(r.target);
    if (fileVersion(reconciled) !== fileVersion(observed!) || this.native && reconciled.nativeWitness !== observed!.nativeWitness) return;
    if (this.native) {
      const published = await this.supported(r.target);
      if (published.saveMetadata !== r.metadata || published.nativeWitness !== observed!.nativeWitness) return;
    }
    r.state = 'committed'; r.reason = 'committed_reconciled_without_replay'; r.version = fileVersion(observed!); r.readToken = randomUUID();
    this.rememberRead(r.owner, r.target, r.version, r.readToken);
    try {
      await this.persist(r); this.schedule(r);
      const final = this.verifyBytesSync(r, r.target);
      if (this.native && final.nativeWitness !== observed!.nativeWitness) throw new RemoteFileError('status_integrity_unconfirmed');
      current.check?.();
    } catch (error) {
      r.state = 'unknown'; r.reason = 'status_integrity_unconfirmed'; r.readToken = undefined;
      await this.persist(r); throw error;
    }
  }
  private verifyBytesSync(r: RecordState, name: string): StagedStat {
    const descriptor = this.sync.openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = this.sync.fstatSync(descriptor);
      if (name === r.stage && (!r.approvedStageVersion || fileVersion(before) !== r.approvedStageVersion)) throw new RemoteFileError('publication_stage_changed_after_approval');
      if (name === r.stage && this.native && before.nativeWitness !== r.approvedNativeStageVersion) throw new RemoteFileError('publication_stage_changed_after_approval');
      if (!before.isFile() || before.nlink !== 1 || !sameIdentity(before, r.stageIdentity) || before.size !== r.total || before.uid !== r.uid || before.gid !== r.gid || (before.mode & 0o777) !== r.mode) throw new RemoteFileError('publication_identity_changed');
      const hash = createHash('sha256'); const buffer = Buffer.alloc(LIMIT.chunkBytes); let offset = 0;
      while (offset < r.total) { const size = this.sync.readSync(descriptor, buffer, 0, Math.min(buffer.length, r.total - offset), offset); if (!size) throw new RemoteFileError('publication_bytes_changed'); hash.update(buffer.subarray(0, size)); offset += size; }
      const after = this.sync.fstatSync(descriptor);
      if (name === r.target) {
        const parent = this.sync.lstatSync(this.paths.dirname(r.target));
        if (!parent.isDirectory() || parent.isSymbolicLink() || !sameIdentity(parent, r.parentIdentity) || !this.owned(parent, r.uid) || !this.safeParentPermissions(parent)) throw new RemoteFileError('publication_parent_changed');
      }
      if (fileVersion(before) !== fileVersion(after) || fileVersion(this.sync.lstatSync(name)) !== fileVersion(after) || hash.digest('hex') !== r.digest) throw new RemoteFileError('publication_bytes_changed');
      return after;
    } finally { this.sync.closeSync(descriptor); }
  }
  private publish(r: RecordState, current: FileAuthority, admitted?: () => void) {
    if (!r.stageDirectory || !r.directoryIdentity) throw new RemoteFileError('unsupported_unprotected_staging');
    const directory = this.sync.lstatSync(r.stageDirectory);
    const parent = this.sync.lstatSync(this.paths.dirname(r.target));
    if (!directory.isDirectory() || directory.isSymbolicLink() || !sameIdentity(directory, r.directoryIdentity) || !this.owned(directory, r.uid) || !this.privatePermissions(directory) || !parent.isDirectory() || parent.isSymbolicLink() || !sameIdentity(parent, r.parentIdentity) || r.publicationParentVersion && fileVersion(parent) !== r.publicationParentVersion || !this.owned(parent, r.uid) || !this.safeParentPermissions(parent)) throw new RemoteFileError('publication_parent_changed');
    if (this.native && parent.nativeWitness !== r.publicationNativeParentVersion) throw new RemoteFileError('publication_parent_changed');
    this.verifyBytesSync(r, r.stage);
    if (fileVersion(this.sync.lstatSync(r.target)) !== r.original) throw new RemoteFileError('changed_since_read');
    if (fileVersion(this.sync.lstatSync(this.paths.dirname(r.target))) !== fileVersion(parent) || fileVersion(this.sync.lstatSync(r.stageDirectory)) !== fileVersion(directory)) throw new RemoteFileError('publication_parent_changed');
    current.check?.();
    // No JavaScript await/event boundary between the final checks and publication.
    // Other same-uid OS processes can still race portable pathname APIs; post-check never confirms a mismatch.
    if (this.native) {
      if (!r.nativeOriginalVersion || !r.approvedNativeStageVersion) throw new RemoteFileError(this.windows ? 'windows_native_witness_missing' : 'linux_native_witness_missing');
      if (this.windows) {
        const approved = this.windows.preparePublication(r.target, r.stage, { metadata: r.metadata, originalVersion: r.original, nativeOriginalVersion: r.nativeOriginalVersion, stageIdentity: r.stageIdentity! });
        r.approvedStageVersion = approved.version; r.approvedNativeStageVersion = approved.nativeVersion;
        this.verifyBytesSync(r, r.stage); current.check?.();
      }
      admitted?.(); this.native.renameChecked(r.stage, r.target, r.approvedNativeStageVersion, r.nativeOriginalVersion);
    } else this.sync.renameSync(r.stage, r.target);
    this.verifyBytesSync(r, r.target);
  }
  private disposition(r: RecordState): RemoteSaveDisposition { return { session: r.session, state: r.state, offset: r.offset, reason: r.reason, version: r.version, readToken: r.readToken }; }
  private async supported(target: string) {
    this.assertPlatform();
    let s: StagedStat;
    try { s = await this.io.lstat(target); } catch (error) { throw this.nativeError(error); }
    if (!s.isFile() || s.isSymbolicLink()) throw new RemoteFileError('unsupported_not_regular_file');
    if (s.nlink !== 1) throw new RemoteFileError('unsupported_hardlinked_file');
    await this.io.access(target, constants.W_OK);
    if (!this.owned(s) || (s.mode & 0o7000)) throw new RemoteFileError('unsupported_file_ownership_or_special_mode');
    const parent = await this.io.lstat(this.paths.dirname(target));
    if (!parent.isDirectory() || parent.isSymbolicLink() || !this.owned(parent) || !this.safeParentPermissions(parent)) throw new RemoteFileError('unsupported_writable_or_unowned_parent');
    await this.inspectMetadata(this.paths.dirname(target));
    const metadata = await this.inspectMetadata(target);
    if (this.native) this.native.checkDirectorySync(this.paths.dirname(target));
    const checkedParent = await this.io.lstat(this.paths.dirname(target));
    if (fileVersion(checkedParent) !== fileVersion(parent) || this.native && checkedParent.nativeWitness !== parent.nativeWitness) throw new RemoteFileError('file_parent_changed_during_metadata_check');
    const checked = await this.io.lstat(target);
    if (fileVersion(checked) !== fileVersion(s) || this.native && checked.nativeWitness !== s.nativeWitness) throw new RemoteFileError('file_changed_during_metadata_check');
    return Object.assign(s, { saveMetadata: metadata || undefined, saveParentVersion: fileVersion(parent), saveNativeParentVersion: parent.nativeWitness });
  }
  private async ownedOperation(r: RecordState, current: FileAuthority, work: (r: RecordState, authority: FileAuthority) => Promise<unknown>) {
    let authorityFailed = false;
    const authority: FileAuthority = async () => { try { await current(); } catch (error) { authorityFailed = true; throw error; } };
    if (current.check) authority.check = () => { try { current.check!(); } catch (error) { authorityFailed = true; throw error; } };
    try { return await work(r, authority); }
    finally { if (authorityFailed || r.state !== 'receiving' && r.state !== 'committing') this.windows?.releaseStage(r.stage); }
  }
  async operation(target: string, req: RemoteFileRequest, owner: string, current: FileAuthority): Promise<unknown> {
    if (req.op === 'saveCheck') {
      try { await this.supported(target); await current(); return { supported: true, maximumBytes: LIMIT.stagedWriteBytes }; }
      catch (cause) { const error = this.nativeError(cause); if (!(error instanceof RemoteFileError) || !error.code.startsWith('unsupported_')) throw error; return { supported: false, reason: error.code, maximumBytes: LIMIT.stagedWriteBytes }; }
    }
    // Refuse before recovery can mkdir/write/clean a journal or reserve a stage.
    // The inspector override is an existing main-only test seam, never wire input.
    this.assertPlatform();
    await this.init();
    if (!token(req.session)) throw new RemoteFileError('invalid_save_session');
    return this.serialize(req.op === 'saveBegin' ? '@admission' : target, async () => {
      let r = this.records.get(req.session!);
      if (req.op === 'saveBegin') {
        if (r) throw new RemoteFileError('save_session_exists_query_status');
        await current();
        if (!Number.isSafeInteger(req.total) || req.total! < 0 || req.total! > LIMIT.stagedWriteBytes || typeof req.digest !== 'string' || !/^[a-f0-9]{64}$/.test(req.digest) || typeof req.version !== 'string') throw new RemoteFileError('invalid_save_manifest');
        const all = [...this.records.values()];
        if (all.length >= 32 || all.filter(x => x.reserved !== false).length >= LIMIT.stagedSessions || all.filter(x => x.reserved !== false).reduce((n, x) => n + x.total, 0) + req.total! > LIMIT.stagedDiskBytes) throw new RemoteFileError('save_budget');
        const read = req.readToken && this.reads.get(req.readToken);
        if (!read || read.owner !== owner || read.target !== target || read.version !== req.version) throw new RemoteFileError('original_read_expired_or_target_changed_reread');
        const original = await this.supported(target);
        if (fileVersion(original) !== req.version) throw new RemoteFileError('changed_since_read');
        if (this.native && (!read.nativeVersion || read.nativeVersion !== original.nativeWitness)) throw new RemoteFileError('changed_since_read');
        const parentIdentity = identity(await this.io.lstat(this.paths.dirname(target)));
        r = { session: req.session!, state: 'receiving', offset: 0, reserved: true, owner, target, total: req.total!, digest: req.digest!, original: req.version!, stageDirectory: this.paths.join(this.paths.dirname(target), `.clubhouse-save-${req.session}`), stage: this.paths.join(this.paths.dirname(target), `.clubhouse-save-${req.session}`, 'content'), parentIdentity, mode: original.mode & 0o777, uid: original.uid, gid: original.gid, metadata: original.saveMetadata, expires: this.now() + (this.options.idleMs ?? LIMIT.stagedIdleMs) };
        r.nativeOriginalVersion = original.nativeWitness;
        // Reserve durable disk budget BEFORE creating a sibling. Unpinned interrupted allocation fails closed.
        await this.persist(r, true); this.records.set(r.session, r);
        return this.ownedOperation(r, current, async (r, current) => {
        try {
          await current();
          await this.io.mkdir(r.stageDirectory!, { mode: 0o700 });
          const directory = await this.io.lstat(r.stageDirectory!); r.directoryIdentity = identity(directory);
          if (!directory.isDirectory() || !this.owned(directory, r.uid) || !this.privatePermissions(directory)) throw new RemoteFileError('unsupported_staging_directory_permissions');
          await this.inspectMetadata(r.stageDirectory!);
          await this.persist(r);
          const h = await this.io.open(r.stage, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          try { const stage = await h.stat(); r.stageIdentity = identity(stage); this.windows?.pinStage(r.stage); if (!this.metadataBackend() && stage.gid !== r.gid) throw new RemoteFileError('unsupported_file_group'); } finally { await h.close(); }
          if (this.metadataBackend()) await this.prepareMetadata(r);
          const initialStage = await this.supported(r.stage);
          if (this.windows ? !this.windows.privateAccess(initialStage) : initialStage.saveMetadata !== r.metadata) throw new RemoteFileError('unsupported_inherited_stage_metadata');
          await this.persist(r); this.schedule(r);
        } catch (cause) {
          const error = this.nativeError(cause);
          r.state = 'failed'; r.reason = error instanceof RemoteFileError ? error.code : 'staging_failed'; r.expires = this.now() + LIMIT.sessionTtlMs;
          try {
            await this.cleanup(r);
            await this.persist(r); this.schedule(r);
          } catch {
            // telemetry-exempt: preserve the admission failure; a secondary cleanup/journal failure leaves durable recovery in control.
          }
          throw error;
        }
        return this.disposition(r);
        });
      }
      if (!r || r.owner !== owner || r.target !== target) throw new RemoteFileError('save_session_not_owned');
      return this.ownedOperation(r, current, async (r, current) => {
      await current();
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
      let publicationAdmitted = false;
      try {
        if (r.expires <= this.now()) throw new RemoteFileError('upload_expired');
        const stage = await this.io.lstat(r.stage);
        if (!stage.isFile() || stage.nlink !== 1 || !sameIdentity(stage, r.stageIdentity) || !sameIdentity(await this.io.lstat(this.paths.dirname(target)), r.parentIdentity)) throw new RemoteFileError('staging_recovery_needed');
        const h = await this.io.open(r.stage, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if (!sameIdentity(await h.stat(), r.stageIdentity)) throw new RemoteFileError('staging_recovery_needed');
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
          await h.chmod(r.mode);
          if (this.metadataBackend()) await this.prepareMetadata(r);
          await h.sync();
          const approved = await this.supported(r.stage);
          if (this.windows ? !this.windows.privateAccess(approved) : approved.saveMetadata !== r.metadata) throw new RemoteFileError('unsupported_inherited_stage_metadata');
          if (fileVersion(await h.stat()) !== fileVersion(approved)) throw new RemoteFileError('publication_stage_changed_after_approval');
          r.approvedStageVersion = fileVersion(approved);
          r.approvedNativeStageVersion = approved.nativeWitness;
        } finally { await h.close(); }
        const original = await this.supported(target);
        if (fileVersion(original) !== r.original || original.uid !== r.uid || original.gid !== r.gid || (original.mode & 0o777) !== r.mode || original.saveMetadata !== r.metadata) throw new RemoteFileError('changed_since_read');
        if (this.native && original.nativeWitness !== r.nativeOriginalVersion) throw new RemoteFileError('changed_since_read');
        r.publicationParentVersion = original.saveParentVersion;
        r.publicationNativeParentVersion = original.saveNativeParentVersion;
        r.state = 'committing'; r.expires = this.now() + LIMIT.sessionTtlMs; await this.persist(r);
        // Final async target lookup is followed by its synchronous pairing/socket fence.
        await current();
        if (fileVersion(await this.io.lstat(target)) !== r.original) throw new RemoteFileError('changed_since_read');
        await current();
        // The source lives in a private directory; all final pathname/byte checks occur after the last async lookup.
        this.publish(r, current, () => { publicationAdmitted = true; });
        await this.syncDestination(this.paths.dirname(target));
        const committed = this.verifyBytesSync(r, target);
        if (this.native) {
          const published = await this.supported(target);
          if (published.saveMetadata !== r.metadata || published.nativeWitness !== committed.nativeWitness) throw new RemoteFileError('publication_metadata_changed');
          await current();
        }
        current.check?.();
        r.state = 'committed'; r.version = fileVersion(committed);
        r.readToken = randomUUID(); this.rememberRead(owner, target, r.version, r.readToken);
        await this.persist(r); this.schedule(r);
        await this.cleanup(r);
        const final = this.verifyBytesSync(r, target);
        if (this.native && final.nativeWitness !== committed.nativeWitness) throw new RemoteFileError('publication_metadata_changed');
        current.check?.();
        return this.disposition(r);
      } catch (cause) {
        const error = this.nativeError(cause);
        // Windows finalizes only the owned stage after journaling committing. A metadata refusal
        // before admission to original publication is still a failed save with an explicit reason.
        if (this.windows && !publicationAdmitted && r.state === 'committing' && error instanceof RemoteFileError
          && (error.code.startsWith('unsupported_windows_metadata_') || error.code === 'unsupported_windows_absent_dacl')) r.state = 'failed';
        if (r.state === 'committed') { r.state = 'unknown'; r.reason = 'publication_integrity_or_record_unconfirmed'; r.readToken = undefined; }
        if (r.state === 'committing' || r.state === 'unknown') {
          // rename may have happened: preserve uncertainty rather than trying the mutation again.
          r.state = 'unknown'; r.reason = 'commit_outcome_uncertain';
        } else { r.state = 'failed'; r.reason = error instanceof RemoteFileError ? error.code : 'save_failed'; }
        await this.cleanup(r); r.expires = this.now() + LIMIT.sessionTtlMs; await this.persist(r); this.schedule(r);
        if (r.state === 'unknown') return this.disposition(r);
        throw error;
      }
      });
    });
  }
}
export const stagedFileSaves = new StagedFileSaves({ journalRoot: () => path.join(app.getPath('userData'), 'annex-file-save-journal') });
