/** Main-only Windows handle IO. Metadata restoration never releases the private stage lease. */
import { constants, Stats } from 'fs';
import { win32 as path } from 'path';
import { RemoteFileError, fileVersion } from './annex-file-identity';
import { loadNativeFileSaveBinding } from './native-file-save-binding';
import { PinnedWindowsPath, WindowsStagedSaveMetadata, windowsAbsentDaclError, type WindowsSaveStat, type WindowsSaveSyscalls, type WindowsSaveOpen, type WindowsSaveSecurity } from './windows-staged-save-metadata';
import type { StagedAsyncFiles, StagedSyncFiles, StagedStat, StagedHandle } from './staged-file-io';

export interface NativeWindowsStat extends WindowsSaveStat {
  identity: string; witness: string; atimeMs: number; birthtimeMs: number;
  owned: boolean; privateAccess: boolean; safeParent: boolean;
}
export interface NativeWindowsSyscalls extends WindowsSaveSyscalls {
  stat(handle: number): NativeWindowsStat;
  statRelative(parent: number, name: string): NativeWindowsStat;
  write(handle: number, offset: number, bytes: Buffer): number;
  readDirectory(handle: number, maximum: number): string[];
  rename(handle: number, directory: number, name: string, expectedSource: string, expectedTarget: string | null): void;
  unlink(handle: number, expectedIdentity: string, directory: boolean): void;
}
type WindowsStat = StagedStat & { windowsOwned: boolean; windowsPrivate: boolean; windowsSafeParent: boolean };
interface OpenFile { name: string; path?: PinnedWindowsPath; identity: string; retained: boolean; references: number; leaseName?: string; privateSecurity?: WindowsSaveSecurity; finalized?: boolean; }
const fail = (code: string): never => { throw new RemoteFileError(code); };
export function windowsSaveError(error: unknown): RemoteFileError {
  if (error instanceof RemoteFileError) return error;
  if (windowsAbsentDaclError(error)) return new RemoteFileError('unsupported_windows_absent_dacl');
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ELOOP' || code === 'ENOTDIR') return new RemoteFileError('unsupported_windows_reparse_point');
  if (code === 'ENOTSUP' || code === 'ENOSYS') return new RemoteFileError('unsupported_windows_native_filesystem');
  if (code === 'EACCES' || code === 'EPERM') return new RemoteFileError('unsupported_windows_access_denied');
  if (code === 'ENOSPC') return new RemoteFileError('windows_staging_disk_full');
  if (code === 'EEXIST') return new RemoteFileError('windows_staging_name_collision');
  return new RemoteFileError('windows_native_io_failed');
}
function nodeStat(s: NativeWindowsStat): WindowsStat {
  return Object.assign(Object.create(Stats.prototype), {
    dev: Number(s.nodeDev), ino: Number(s.nodeIno), rdev: 0, size: s.size, uid: 0, gid: 0,
    mode: (s.kind === 'directory' ? 0o040000 : s.kind === 'file' ? 0o100000 : 0) | 0o444 | (s.attributes & 1 ? 0 : 0o222) | (s.kind === 'directory' ? 0o111 : 0),
    nlink: s.links, blksize: 4096, blocks: Math.ceil(s.size / 512),
    atimeMs: s.atimeMs, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, birthtimeMs: s.birthtimeMs,
    atime: new Date(s.atimeMs), mtime: new Date(s.mtimeMs), ctime: new Date(s.ctimeMs), birthtime: new Date(s.birthtimeMs),
    nativeIdentity: s.identity, nativeWitness: s.witness,
    windowsOwned: s.owned, windowsPrivate: s.privateAccess, windowsSafeParent: s.safeParent,
  });
}
export class WindowsStagedFileIO {
  readonly metadata: WindowsStagedSaveMetadata;
  private readonly handles = new Map<number, OpenFile>();
  constructor(readonly sys: NativeWindowsSyscalls) {
    this.metadata = new WindowsStagedSaveMetadata(sys, {
      flush: (name, handle) => {
        const entry = this.pin(name); if (!entry || this.sys.stat(handle).identity !== entry.file.identity) fail('windows_staging_lease_missing');
        this.held(entry.fd); this.sys.flushFile(entry.fd);
      },
      read: (name, handle, offset, maximum) => {
        const entry = this.pin(name);
        if (!entry) return this.sys.read(handle, offset, maximum);
        if (this.sys.stat(handle).identity !== entry.file.identity) fail('windows_staging_lease_missing');
        this.held(entry.fd); return this.sys.read(entry.fd, offset, maximum);
      },
    });
  }
  owned(stat: StagedStat) { return (stat as WindowsStat).windowsOwned === true; }
  privateAccess(stat: StagedStat) { return this.owned(stat) && (stat as WindowsStat).windowsPrivate === true; }
  safeParent(stat: StagedStat) { return this.owned(stat) && (stat as WindowsStat).windowsSafeParent === true; }
  private withPath<T>(name: string, work: (file: PinnedWindowsPath) => T, access: WindowsSaveOpen['access'] = 'inspect'): T {
    const file = new PinnedWindowsPath(this.sys, name, access); try { return work(file); } finally { file.close(); }
  }
  rawStat(name: string): NativeWindowsStat & { dev: string; ino: string } {
    return this.withPath(name, file => { file.current(); const stat = this.sys.stat(file.handle); return { ...stat, dev: stat.nodeDev, ino: stat.nodeIno }; });
  }
  private stat(name: string) { return nodeStat(this.rawStat(name)); }
  readWitness(name: string, expected: string): string | undefined {
    try { const stat = this.stat(name); return fileVersion(stat) === expected ? stat.nativeWitness : undefined; }
    catch { /* telemetry-exempt: ordinary reads remain available when native save admission is unavailable. */ return undefined; }
  }
  private pin(name: string) {
    for (const [fd, file] of this.handles) if (file.retained && file.name === name) return { fd, file };
  }
  /** Called while the exclusive creation handle is still open, before copying the source DACL. */
  pinStage(name: string) {
    const found = [...this.handles].find(([, value]) => value.name === name);
    if (!found || !found[1].path || found[1].retained) fail('windows_staging_lease_missing');
    const [fd, file] = found; file.path.current();
    try { if (file.path.detachHandle() !== fd) fail('windows_staging_lease_missing'); }
    catch (error) { this.handles.delete(fd); throw error; }
    file.path = undefined; file.retained = true; file.leaseName = name;
    const security = this.sys.security(fd, 256 * 1024);
    file.privateSecurity = { ...security, owner: Buffer.from(security.owner), group: Buffer.from(security.group), dacl: security.dacl && Buffer.from(security.dacl), sacl: null, saclVisible: false, control: security.control & ~(0x10 | 0x20 | 0x200 | 0x800 | 0x2000) };
    if (!this.sys.stat(fd).privateAccess) fail('unsupported_windows_private_stage');
  }
  releaseStage(name: string) {
    const found = [...this.handles].find(([, file]) => file.retained && (file.name === name || file.leaseName === name)); if (!found) return;
    const entry = { fd: found[0], file: found[1] }; this.quarantine(entry.fd, entry.file); entry.file.retained = false;
    if (!entry.file.references) { this.handles.delete(entry.fd); this.sys.close(entry.fd); }
  }
  /** Only an unpublished owned stage may have its private DACL restored during cleanup. */
  private quarantine(fd: number, file: OpenFile) {
    if (!file.finalized || file.name !== file.leaseName) return;
    let named: NativeWindowsStat;
    try { named = this.rawStat(file.name); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (named.identity !== file.identity) return;
    if (!named.privateAccess) {
      if (!file.privateSecurity) fail('unsupported_windows_private_stage');
      this.sys.setSecurity(fd, file.privateSecurity);
      if (!this.sys.stat(fd).privateAccess) fail('unsupported_windows_private_stage');
    }
    file.finalized = false;
  }
  /** Final synchronous handoff: keep the stage owner-only until publication has been authorized. */
  preparePublication(source: string, stage: string, expected: { metadata?: string; originalVersion: string; nativeOriginalVersion: string; stageIdentity: string }) {
    const entry = this.pin(stage); if (!entry || entry.file.identity !== expected.stageIdentity) fail('windows_staging_lease_missing');
    this.held(entry.fd);
    if (this.rawStat(source).witness !== expected.nativeOriginalVersion) fail('changed_since_read');
    const before = this.rawStat(stage); entry.file.finalized = true;
    this.metadata.prepareSync(source, stage, { metadata: expected.metadata, originalVersion: expected.originalVersion, stage: { dev: before.nodeDev, ino: before.nodeIno, identity: expected.stageIdentity } });
    if (this.rawStat(source).witness !== expected.nativeOriginalVersion) fail('changed_since_read');
    const approved = this.stat(stage); if (approved.nativeIdentity !== expected.stageIdentity) fail('windows_staging_identity_changed');
    return { version: fileVersion(approved), nativeVersion: approved.nativeWitness! };
  }
  private held(fd: number) {
    const file = this.handles.get(fd); if (!file) fail('windows_staging_descriptor_retired');
    if (file.path) file.path.current();
    else if (this.rawStat(file.name).identity !== file.identity || this.sys.stat(fd).identity !== file.identity) fail('windows_file_path_changed');
    return file;
  }
  private open(name: string, flags: number | 'r'): number {
    const numeric = flags === 'r' ? constants.O_RDONLY : flags;
    const create = !!(numeric & constants.O_CREAT), write = !!(numeric & (constants.O_RDWR | constants.O_WRONLY));
    const allowed = constants.O_RDWR | constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    if (numeric & ~allowed || create !== !!(numeric & constants.O_EXCL)) fail('unsupported_windows_open_flags');
    const lease = this.pin(name);
    if (lease) { if (create) fail('windows_staging_name_collision'); this.held(lease.fd); lease.file.references++; return lease.fd; }
    if (!create && /\\\.clubhouse-save-[0-9a-f-]+\\content$/i.test(name)) fail('windows_staging_lease_missing');
    let access: WindowsSaveOpen['access'] = write ? 'write' : 'read';
    if (!create && this.rawStat(name).kind === 'directory') access = 'directoryWrite';
    const file = new PinnedWindowsPath(this.sys, name, access, create ? { createExclusive: true, directory: false, exclusive: true } : undefined);
    try { const stat = this.sys.stat(file.handle); this.handles.set(file.handle, { name, path: file, identity: stat.identity, retained: false, references: 1 }); return file.handle; }
    catch (error) { file.close(); throw error; }
  }
  private close(fd: number) {
    const file = this.handles.get(fd); if (!file || file.references < 1) fail('windows_staging_descriptor_retired');
    file.references--; if (file.references || file.retained) return;
    this.handles.delete(fd); if (file.path) file.path.close(); else this.sys.close(fd);
  }
  private read(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
    this.held(fd); const bytes = this.sys.read(fd, position, length);
    if (!Buffer.isBuffer(bytes) || bytes.length > length) fail('windows_native_read_failed'); bytes.copy(buffer, offset); this.held(fd); return bytes.length;
  }
  private write(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
    this.held(fd); const count = this.sys.write(fd, position, buffer.subarray(offset, offset + length));
    if (!Number.isSafeInteger(count) || count <= 0 || count > length) fail('windows_native_write_failed'); this.held(fd); return count;
  }
  private asyncHandle(fd: number): StagedHandle {
    return {
      stat: async () => { this.held(fd); return nodeStat(this.sys.stat(fd)); }, close: async () => this.close(fd),
      // Windows permissions and readonly attributes are restored by the metadata backend; never synthesize a POSIX ACL.
      chmod: async mode => { this.held(fd); if (![0o444, 0o666].includes(mode)) fail('unsupported_windows_mode'); },
      sync: async () => { this.held(fd); if (this.sys.stat(fd).kind === 'directory') this.sys.flushDirectory(fd); else this.sys.flushFile(fd); },
      read: async (buffer, offset, length, position) => ({ bytesRead: this.read(fd, buffer, offset, length, position) }),
      write: async (buffer, offset, length, position) => ({ bytesWritten: this.write(fd, buffer, offset, length, position) }),
      writeFile: async text => {
        const bytes = Buffer.from(text, 'utf8'); if (bytes.length > 16384) fail('staging_recovery_needed');
        for (let offset = 0; offset < bytes.length;) offset += this.write(fd, bytes, offset, bytes.length - offset, offset);
      },
    };
  }
  private mkdir(name: string, recursive = false) {
    if (!path.isAbsolute(name) || name !== path.normalize(name) || name.includes('\0')) fail('unsupported_windows_noncanonical_path');
    const create = (target: string) => { const file = new PinnedWindowsPath(this.sys, target, 'directoryWrite', { createExclusive: true, directory: true, exclusive: false }); file.close(); };
    if (!recursive) return create(name);
    const root = path.parse(name).root; let current = root;
    for (const part of name.slice(root.length).split('\\').filter(Boolean)) {
      current = path.join(current, part);
      try { create(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      if (this.rawStat(current).kind !== 'directory') fail('unsupported_windows_reparse_point');
    }
  }
  unlinkOwned(name: string, expected: string, directory = false) {
    const lease = this.pin(name);
    if (lease) {
      this.held(lease.fd); if (lease.file.references) fail('windows_staging_handle_busy');
      this.quarantine(lease.fd, lease.file); this.sys.unlink(lease.fd, expected, directory); this.releaseStage(name); return;
    }
    this.withPath(name, file => { file.current(); if (this.sys.stat(file.handle).identity !== expected) fail('windows_file_path_changed'); this.sys.unlink(file.handle, expected, directory); }, directory ? 'directoryWrite' : 'delete');
  }
  private unlink(name: string, directory = false) { this.unlinkOwned(name, this.rawStat(name).identity, directory); }
  renameChecked(from: string, to: string, sourceWitness?: string, targetWitness?: string) {
    const fd = this.open(from, constants.O_RDWR);
    try {
      const file = this.held(fd), source = this.sys.stat(fd);
      if (sourceWitness && source.witness !== sourceWitness) fail('changed_since_read');
      this.withPath(path.dirname(to), parent => {
        parent.current(); let target: NativeWindowsStat | undefined;
        try { target = this.sys.statRelative(parent.handle, path.basename(to)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        if (targetWitness && target?.witness !== targetWitness) fail('changed_since_read');
        this.sys.rename(fd, parent.handle, path.basename(to), sourceWitness ?? source.witness, targetWitness ?? target?.witness ?? null);
        if (file.retained) file.name = to;
      }, 'inspect');
    } finally { this.close(fd); }
  }
  checkDirectorySync(name: string) { this.withPath(name, file => { file.current(); this.sys.flushDirectory(file.handle); }, 'directoryWrite'); }
  readonly sync: StagedSyncFiles = {
    openSync: (name, flags) => this.open(name, flags), closeSync: fd => this.close(fd),
    fstatSync: fd => { this.held(fd); return nodeStat(this.sys.stat(fd)); }, lstatSync: name => this.stat(name),
    readSync: (fd, buffer, offset, length, position) => this.read(fd, buffer, offset, length, position), renameSync: (from, to) => this.renameChecked(from, to),
  };
  readonly async: StagedAsyncFiles = {
    open: async (name, flags) => this.asyncHandle(this.open(name, flags)), lstat: async name => this.stat(name), stat: async name => this.stat(name),
    mkdir: async (name, options) => this.mkdir(name, options.recursive),
    access: async name => { const lease = this.pin(name); if (lease) this.held(lease.fd); else this.withPath(name, file => file.current(), 'writeCheck'); },
    readdir: async name => this.withPath(name, file => { file.current(); return this.sys.readDirectory(file.handle, 33); }, 'read'),
    readFile: async name => this.withPath(name, file => {
      const before = this.sys.stat(file.handle); if (before.kind !== 'file' || before.size > 16384) fail('staging_recovery_needed');
      const bytes = this.sys.read(file.handle, 0, before.size); file.current(); if (bytes.length !== before.size || this.sys.stat(file.handle).witness !== before.witness) fail('staging_recovery_needed');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }, 'read'),
    rename: async (from, to) => this.renameChecked(from, to), unlink: async name => this.unlink(name), rmdir: async name => this.unlink(name, true),
  };
}
export function nativeWindowsSyscalls(): NativeWindowsSyscalls | undefined {
  if (process.platform !== 'win32') return undefined;
  const binding = loadNativeFileSaveBinding() as ReturnType<typeof loadNativeFileSaveBinding> & { windows?: Record<string, unknown> };
  const names = ['openRoot', 'openRelative', 'close', 'stat', 'statRelative', 'security', 'streams', 'extras', 'setSecurity', 'setBasicInfo', 'read', 'write', 'flushFile', 'flushDirectory', 'readDirectory', 'rename', 'unlink'];
  if (!binding?.backendReady || !binding.windows || !names.every(name => typeof binding.windows![name] === 'function')) return undefined;
  const raw = binding.windows as unknown as NativeWindowsSyscalls;
  return raw;
}
