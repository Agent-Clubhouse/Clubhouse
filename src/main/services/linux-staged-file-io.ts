import { constants, Stats } from 'fs';
import { posix as path } from 'path';
import { RemoteFileError, fileVersion } from './annex-file-identity';
import { loadNativeFileSaveBinding } from './native-file-save-binding';
import { LinuxStagedSaveMetadata, type LinuxMetadataSyscalls, type LinuxOpenOptions, type LinuxSaveStat } from './linux-staged-save-metadata';
import type { StagedAsyncFiles, StagedSyncFiles, StagedStat, StagedHandle } from './staged-file-io';

export interface NativeLinuxStat extends LinuxSaveStat {
  identity: string; witness: string; hasBirthtime: boolean; birthtimeMs: number; atimeMs: number;
  rdev: string; blksize: number; blocks: number; symlink?: boolean;
}
export interface NativeLinuxSyscalls extends LinuxMetadataSyscalls {
  openAt(parent: number | null, name: string, options: LinuxOpenOptions & { write?: boolean; createExclusive?: boolean }): number;
  stat(fd: number): NativeLinuxStat;
  statAt(parent: number, name: string, options: { noFollow: true }): NativeLinuxStat;
  fileFlags(fd: number): number;
  access(fd: number): void;
  read(fd: number, position: number, maximumBytes: number): Buffer;
  write(fd: number, position: number, bytes: Buffer): number;
  mkdirAt(parent: number, name: string): void;
  unlinkAt(parent: number, name: string, expectedIdentity: string, directory: boolean): void;
  renameAt(fromParent: number, from: string, toParent: number, to: string, expectedSource: string, expectedTarget: string | null): void;
  readDirectory(fd: number, maximum: number): string[];
}
const fail = (code: string): never => { throw new RemoteFileError(code); };
const openOptions = (directory: boolean, write = false, createExclusive = false) => ({ noFollow: true as const, closeOnExec: true as const, nonBlock: true as const, directory, write, createExclusive });
export function linuxSaveError(error: unknown): RemoteFileError {
  if (error instanceof RemoteFileError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ELOOP' || code === 'ENOTDIR') return new RemoteFileError('unsupported_linux_no_follow_path');
  if (code === 'ENOSYS' || code === 'ENOTSUP') return new RemoteFileError('unsupported_linux_native_filesystem');
  if (code === 'EACCES' || code === 'EPERM') return new RemoteFileError('unsupported_linux_access_denied');
  if (code === 'ENOSPC' || code === 'EDQUOT') return new RemoteFileError('linux_staging_disk_full');
  if (code === 'EEXIST') return new RemoteFileError('linux_staging_name_collision');
  return new RemoteFileError('linux_native_io_failed');
}
/** Device and inode stay strings in the native interface. Numeric Stats retain wire compatibility;
 * native identity/witness strings are used independently for ownership and final publication. */
function nodeStat(s: NativeLinuxStat): StagedStat {
  if (!s.hasBirthtime && (s.kind === 'file' || s.kind === 'directory')) fail('unsupported_linux_inode_identity');
  const result = Object.assign(Object.create(Stats.prototype), {
    dev: Number(s.dev), ino: Number(s.ino), rdev: Number(s.rdev), size: s.size, uid: s.uid, gid: s.gid,
    mode: s.mode, nlink: s.nlink, blksize: s.blksize, blocks: s.blocks,
    atimeMs: s.atimeMs, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, birthtimeMs: s.birthtimeMs,
    atime: new Date(s.atimeMs), mtime: new Date(s.mtimeMs), ctime: new Date(s.ctimeMs), birthtime: new Date(s.birthtimeMs),
    nativeIdentity: s.identity, nativeWitness: s.witness,
  }) as StagedStat;
  return result;
}
class LinuxPath {
  readonly fd: number;
  private opened: Array<{ fd: number; parent?: number; name: string; identity: string }> = [];
  constructor(private readonly sys: NativeLinuxSyscalls, target: string, flags: number | 'r' = 'r') {
    if (!path.isAbsolute(target) || target !== path.normalize(target) || target.includes('\0') || target !== '/' && target.endsWith('/')) fail('unsupported_linux_noncanonical_path');
    const numeric = flags === 'r' ? constants.O_RDONLY : flags;
    const create = !!(numeric & constants.O_CREAT);
    const permitted = constants.O_RDWR | constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    if (numeric & ~permitted || create !== !!(numeric & constants.O_EXCL)) fail('unsupported_linux_open_flags');
    try {
      const root = sys.openAt(null, '/', openOptions(true)); this.remember(root, '/');
      const names = target === '/' ? [] : target.slice(1).split('/');
      for (const [index, name] of names.entries()) {
        const parent = this.opened[this.opened.length - 1].fd, last = index === names.length - 1;
        this.remember(sys.openAt(parent, name, openOptions(!last, last && !!(numeric & (constants.O_WRONLY | constants.O_RDWR)), last && create)), name, parent);
      }
      this.fd = this.opened[this.opened.length - 1].fd;
      this.current();
    } catch (error) { this.close(); throw error; }
  }
  private remember(fd: number, name: string, parent?: number) {
    this.opened.push({ fd, parent, name, identity: '' });
    const stat = this.sys.stat(fd); nodeStat(stat);
    if (stat.kind !== 'file' && stat.kind !== 'directory') fail('unsupported_not_regular_file');
    this.opened[this.opened.length - 1].identity = stat.identity;
  }
  current() {
    for (const entry of this.opened) {
      if (this.sys.stat(entry.fd).identity !== entry.identity || entry.parent !== undefined && this.sys.statAt(entry.parent, entry.name, { noFollow: true }).identity !== entry.identity) fail('linux_file_path_changed');
    }
  }
  close() {
    let failure: unknown;
    for (const entry of this.opened.splice(0).reverse()) {
      try { this.sys.close(entry.fd); } catch (error) {
        // telemetry-exempt: rethrow the first failure after attempting every owned descriptor.
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }
}

/** Every journal, stage and destination operation walks from '/' using held no-follow descriptors.
 * No /proc/self/fd pathname emulation or Node pathname mutation is used on the Linux path. */
export class LinuxStagedFileIO {
  readonly metadata: LinuxStagedSaveMetadata;
  private readonly handles = new Map<number, LinuxPath>();
  constructor(readonly sys: NativeLinuxSyscalls) { this.metadata = new LinuxStagedSaveMetadata(sys); }
  private withPath<T>(name: string, work: (file: LinuxPath) => T): T {
    const file = new LinuxPath(this.sys, name); try { return work(file); } finally { file.close(); }
  }
  private parent<T>(name: string, work: (parent: LinuxPath, leaf: string) => T): T {
    if (name !== path.normalize(name) || name === '/' || !path.isAbsolute(name) || name.includes('\0')) fail('unsupported_linux_noncanonical_path');
    return this.withPath(path.dirname(name), parent => work(parent, path.basename(name)));
  }
  rawStat(name: string): NativeLinuxStat { return this.parent(name, (parent, leaf) => { parent.current(); return this.sys.statAt(parent.fd, leaf, { noFollow: true }); }); }
  private stat(name: string): StagedStat {
    return name === '/' ? this.withPath(name, p => nodeStat(this.sys.stat(p.fd))) : nodeStat(this.rawStat(name));
  }
  readWitness(name: string, expectedVersion: string): string | undefined {
    try { const stat = this.stat(name); return fileVersion(stat) === expectedVersion ? stat.nativeWitness : undefined; }
    catch {
      // telemetry-exempt: ordinary reads remain available when safe native saves cannot be admitted.
      return undefined;
    }
  }
  private held(fd: number) { const handle = this.handles.get(fd); if (!handle) fail('linux_staging_descriptor_retired'); handle.current(); return handle; }
  private open(name: string, flags: number | 'r'): number {
    const handle = new LinuxPath(this.sys, name, flags); this.handles.set(handle.fd, handle); return handle.fd;
  }
  private close(fd: number) { const handle = this.handles.get(fd); this.handles.delete(fd); if (!handle) fail('linux_staging_descriptor_retired'); handle.close(); }
  private read(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
    this.held(fd); const bytes = this.sys.read(fd, position, length);
    if (!Buffer.isBuffer(bytes) || bytes.length > length) fail('linux_native_read_failed');
    bytes.copy(buffer, offset); this.held(fd); return bytes.length;
  }
  private write(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
    this.held(fd); const size = this.sys.write(fd, position, buffer.subarray(offset, offset + length));
    if (!Number.isSafeInteger(size) || size <= 0 || size > length) fail('linux_native_write_failed');
    this.held(fd); return size;
  }
  private asyncHandle(fd: number): StagedHandle {
    return {
      stat: async () => { this.held(fd); return nodeStat(this.sys.stat(fd)); }, close: async () => this.close(fd),
      chmod: async mode => { this.held(fd); this.sys.chmod(fd, mode); }, sync: async () => { this.held(fd); this.sys.fsync(fd); },
      read: async (buffer, offset, length, position) => ({ bytesRead: this.read(fd, buffer, offset, length, position) }),
      write: async (buffer, offset, length, position) => ({ bytesWritten: this.write(fd, buffer, offset, length, position) }),
      writeFile: async value => {
        const bytes = Buffer.from(value, 'utf8'); if (bytes.length > 16384) fail('staging_recovery_needed');
        for (let offset = 0; offset < bytes.length;) offset += this.write(fd, bytes, offset, bytes.length - offset, offset);
      },
    };
  }
  private mkdir(name: string, recursive = false) {
    if (name !== path.normalize(name) || !path.isAbsolute(name) || name.includes('\0')) fail('unsupported_linux_noncanonical_path');
    if (recursive) {
      let current = '/';
      for (const component of name.slice(1).split('/').filter(Boolean)) {
        current = path.join(current, component);
        try { this.parent(current, (parent, leaf) => { parent.current(); this.sys.mkdirAt(parent.fd, leaf); }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        this.withPath(current, directory => { if (this.sys.stat(directory.fd).kind !== 'directory') fail('unsupported_linux_no_follow_path'); });
      }
    } else this.parent(name, (parent, leaf) => { parent.current(); this.sys.mkdirAt(parent.fd, leaf); });
  }
  unlinkOwned(name: string, expectedIdentity: string, directory = false) {
    this.parent(name, (parent, leaf) => { parent.current(); this.sys.unlinkAt(parent.fd, leaf, expectedIdentity, directory); });
  }
  private unlink(name: string, directory = false) { this.unlinkOwned(name, this.rawStat(name).identity, directory); }
  renameChecked(from: string, to: string, sourceWitness?: string, targetWitness?: string) {
    this.parent(from, (source, sourceName) => this.parent(to, (target, targetName) => {
      source.current(); target.current();
      const before = this.sys.statAt(source.fd, sourceName, { noFollow: true });
      let destination: NativeLinuxStat | undefined;
      try { destination = this.sys.statAt(target.fd, targetName, { noFollow: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (sourceWitness && sourceWitness !== before.witness || targetWitness && targetWitness !== destination?.witness) fail('changed_since_read');
      this.sys.renameAt(source.fd, sourceName, target.fd, targetName, sourceWitness ?? before.witness, targetWitness ?? destination?.witness ?? null);
    }));
  }
  checkDirectorySync(name: string) { this.withPath(name, directory => { directory.current(); this.sys.fsync(directory.fd); }); }
  readonly sync: StagedSyncFiles = {
    openSync: (name, flags) => this.open(name, flags), closeSync: fd => this.close(fd),
    fstatSync: fd => { this.held(fd); return nodeStat(this.sys.stat(fd)); }, lstatSync: name => this.stat(name),
    readSync: (fd, buffer, offset, length, position) => this.read(fd, buffer, offset, length, position),
    renameSync: (from, to) => this.renameChecked(from, to),
  };
  readonly async: StagedAsyncFiles = {
    open: async (name, flags) => this.asyncHandle(this.open(name, flags)),
    lstat: async name => this.stat(name), stat: async name => this.stat(name),
    mkdir: async (name, options) => this.mkdir(name, options.recursive),
    access: async name => this.withPath(name, file => { file.current(); this.sys.access(file.fd); }),
    readdir: async name => this.withPath(name, file => { file.current(); return this.sys.readDirectory(file.fd, 33); }),
    readFile: async name => this.withPath(name, file => {
      const before = this.sys.stat(file.fd); if (before.kind !== 'file' || before.size > 16384) fail('staging_recovery_needed');
      const bytes = this.sys.read(file.fd, 0, before.size); file.current();
      if (bytes.length !== before.size || this.sys.stat(file.fd).witness !== before.witness) fail('staging_recovery_needed'); return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }),
    rename: async (from, to) => this.renameChecked(from, to), unlink: async name => this.unlink(name), rmdir: async name => this.unlink(name, true),
  };
}

/** Raw statAt has two native arguments; its main-only facade retains the explicit no-follow seam. */
export function nativeLinuxSyscalls(): NativeLinuxSyscalls | undefined {
  if (process.platform !== 'linux') return undefined;
  const binding = loadNativeFileSaveBinding() as ReturnType<typeof loadNativeFileSaveBinding> & { linux?: Record<string, unknown> };
  if (!binding?.backendReady || !binding.linux) return undefined;
  const names = ['openAt', 'close', 'stat', 'statAt', 'fileFlags', 'access', 'read', 'write', 'mkdirAt', 'unlinkAt', 'renameAt', 'readDirectory', 'listXattrs', 'getXattr', 'setXattr', 'removeXattr', 'chown', 'chmod', 'fsync'];
  if (!names.every(name => typeof binding.linux![name] === 'function')) return undefined;
  const raw = binding.linux as unknown as NativeLinuxSyscalls;
  const statAt = binding.linux.statAt as (parent: number, name: string) => NativeLinuxStat;
  const convert = (value: NativeLinuxStat): NativeLinuxStat => ({ ...value, ...((value.kind as string) === 'symlink' && { kind: 'other', symlink: true }) });
  return { ...raw, stat: fd => convert(raw.stat(fd)), statAt: (parent, name) => convert(statAt(parent, name)) };
}
