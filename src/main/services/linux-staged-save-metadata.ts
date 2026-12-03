/** Host-only Linux metadata machinery. No production syscall adapter or platform admission yet. */
import { createHash } from 'crypto';
import { posix as path } from 'path';
import { RemoteFileError } from './annex-file-identity';
import type { StagedSaveMetadataBackend } from './staged-save-metadata';

export interface LinuxSaveStat {
  dev: string; ino: string; size: number; uid: number; gid: number; mode: number; nlink: number;
  mtimeMs: number; ctimeMs: number; mtimeNs: string; ctimeNs: string;
  kind: 'file' | 'directory' | 'other';
  identity?: string;
}
export interface LinuxOpenOptions {
  noFollow: true; closeOnExec: true; nonBlock: true; directory: boolean;
}
/** Every name except the initial root is one component relative to a held descriptor.
 * The future native adapter must implement these flags, not emulate them with lstat/open.
 * Attribute names must round-trip native bytes losslessly; refuse names that cannot be represented. */
export interface LinuxMetadataSyscalls {
  openAt(parent: number | null, name: string, options: LinuxOpenOptions): number;
  close(fd: number): void;
  stat(fd: number): LinuxSaveStat;
  statAt(parent: number, name: string, options: { noFollow: true }): LinuxSaveStat;
  listXattrs(fd: number, maximumBytes: number): string[];
  getXattr(fd: number, name: string, maximumBytes: number): Buffer;
  setXattr(fd: number, name: string, value: Buffer): void;
  removeXattr(fd: number, name: string): void;
  chown(fd: number, uid: number, gid: number): void;
  chmod(fd: number, mode: number): void;
  fsync(fd: number): void;
  fileFlags(fd: number): number;
}
type Attribute = readonly [name: string, value: Buffer];
interface Capture { stat: LinuxSaveStat; attributes: Attribute[]; fingerprint: string; }
const fail = (code: string): never => { throw new RemoteFileError(code); };
const sameInode = (a: LinuxSaveStat, b: LinuxSaveStat) => a.dev === b.dev && a.ino === b.ino && a.kind === b.kind;
const witness = (s: LinuxSaveStat) => JSON.stringify([s.dev, s.ino, s.kind, s.size, s.nlink, s.uid, s.gid, s.mode, s.mtimeNs, s.ctimeNs]);
// This is the existing wire read witness, not a new renderer-supplied path or authority.
const readVersion = (s: LinuxSaveStat) => createHash('sha256').update(`${Number(s.dev)}:${Number(s.ino)}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`).digest('hex');
const MAX_METADATA_BYTES = 1024 * 1024;

/** Pins every ancestor and refuses a symlink in any component, including the final component.
 * current() checks namespace membership as well as the held inode; an unlinked fd alone is insufficient. */
class PinnedPath {
  readonly fd: number;
  private readonly opened: Array<{ fd: number; parent?: number; name: string; stat: LinuxSaveStat }> = [];
  constructor(private readonly sys: LinuxMetadataSyscalls, target: string) {
    if (!path.isAbsolute(target) || target.includes('\0') || target !== path.normalize(target) || target !== '/' && target.endsWith('/')) fail('unsupported_linux_noncanonical_path');
    try {
      const names = target === '/' ? [] : target.slice(1).split('/');
      const root = sys.openAt(null, '/', { noFollow: true, closeOnExec: true, nonBlock: true, directory: true });
      let rootStat: LinuxSaveStat;
      try { rootStat = sys.stat(root); } catch (error) { sys.close(root); throw error; }
      this.opened.push({ fd: root, name: '/', stat: rootStat });
      if (this.opened[0].stat.kind !== 'directory') fail('unsupported_linux_path_identity');
      for (const [index, name] of names.entries()) {
        const parent = this.opened[this.opened.length - 1].fd;
        const fd = sys.openAt(parent, name, { noFollow: true, closeOnExec: true, nonBlock: true, directory: index < names.length - 1 });
        let stat: LinuxSaveStat;
        try { stat = sys.stat(fd); } catch (error) { sys.close(fd); throw error; }
        const entry = { fd, parent, name, stat };
        this.opened.push(entry);
        if (index < names.length - 1 && entry.stat.kind !== 'directory') fail('unsupported_linux_path_identity');
      }
      this.fd = this.opened[this.opened.length - 1].fd;
      this.current();
    } catch (error) { this.close(); throw error; }
  }
  current() {
    for (const entry of this.opened) {
      if (!sameInode(entry.stat, this.sys.stat(entry.fd)) || entry.parent !== undefined && !sameInode(entry.stat, this.sys.statAt(entry.parent, entry.name, { noFollow: true }))) fail('linux_file_path_changed');
    }
  }
  close() {
    let failure: unknown;
    for (const entry of this.opened.splice(0).reverse()) {
      try { this.sys.close(entry.fd); } catch (error) {
        // telemetry-exempt: retain and rethrow the first close failure after attempting every owned fd.
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }
}

/** Captures the VISIBLE set only. The trusted.* visibility/product decision is deliberately outside
 * this class. It does not establish that hidden attributes are absent, and cannot admit Linux saves. */
export class LinuxStagedSaveMetadata implements StagedSaveMetadataBackend {
  constructor(private readonly sys: LinuxMetadataSyscalls) {}
  private capture(file: PinnedPath): Capture {
    file.current();
    const stat = this.sys.stat(file.fd);
    if (stat.kind !== 'file' && stat.kind !== 'directory') fail('unsupported_not_regular_file');
    if (stat.kind === 'file' && stat.nlink !== 1) fail('unsupported_hardlinked_file');
    // Extents describe the new inode's storage format. Every user-controlled inode flag refuses.
    if (stat.kind === 'file') {
      let flags: number;
      try { flags = this.sys.fileFlags(file.fd); }
      catch { throw new RemoteFileError('unsupported_linux_file_flags'); }
      if (flags & ~0x80000) fail('unsupported_linux_file_flags');
    }
    const names = this.sys.listXattrs(file.fd, MAX_METADATA_BYTES).sort();
    let bytes = 0;
    const attributes = names.map((name, index): Attribute => {
      // No namespace allowlist: security.*, trusted.*, POSIX ACLs and unknown namespaces all participate.
      if (!name || name.includes('\0') || index > 0 && name === names[index - 1]) fail('unsupported_linux_attribute_names');
      bytes += Buffer.byteLength(name) + 1;
      if (bytes > MAX_METADATA_BYTES) fail('unsupported_linux_metadata_too_large');
      const value = Buffer.from(this.sys.getXattr(file.fd, name, MAX_METADATA_BYTES - bytes));
      bytes += value.length;
      if (bytes > MAX_METADATA_BYTES) fail('unsupported_linux_metadata_too_large');
      return [name, value];
    });
    file.current();
    if (witness(this.sys.stat(file.fd)) !== witness(stat)) fail('linux_metadata_changed_during_capture');
    const fingerprint = createHash('sha256').update(JSON.stringify(attributes.map(([name, value]) => [name, value.toString('base64')]))).digest('hex');
    return { stat, attributes, fingerprint: `linux-visible-xattrs-v1:${fingerprint}` };
  }
  async inspect(target: string): Promise<string> {
    let file: PinnedPath | undefined;
    try { file = new PinnedPath(this.sys, target); return this.capture(file).fingerprint; }
    catch (error) { if (error instanceof RemoteFileError) throw error; fail('unsupported_linux_metadata_capture_failed'); }
    finally { file?.close(); }
  }
  async prepare(source: string, stage: string, expected: { metadata?: string; originalVersion: string; stage: { dev: string; ino: string; identity?: string } }): Promise<void> {
    let original: PinnedPath | undefined, replacement: PinnedPath | undefined;
    try {
      original = new PinnedPath(this.sys, source); replacement = new PinnedPath(this.sys, stage);
      const before = this.capture(original), staged = this.capture(replacement);
      if (before.stat.kind !== 'file' || staged.stat.kind !== 'file' || sameInode(before.stat, staged.stat)) fail('unsupported_linux_stage_identity');
      if (before.stat.dev !== staged.stat.dev) fail('unsupported_linux_stage_filesystem');
      if (before.fingerprint !== expected.metadata || readVersion(before.stat) !== expected.originalVersion) fail('changed_since_read');
      if (staged.stat.dev !== expected.stage.dev || staged.stat.ino !== expected.stage.ino) fail('linux_staging_identity_changed');
      if (expected.stage.identity && staged.stat.identity !== expected.stage.identity) fail('linux_staging_identity_changed');
      if (before.stat.mode & 0o7000) fail('unsupported_file_ownership_or_special_mode');
      // All writes are to the private, pinned stage. chown/chmod can clear security.capability or
      // alter an ACL, so restore attributes LAST, after upload and ownership/mode changes.
      if (staged.stat.uid !== before.stat.uid || staged.stat.gid !== before.stat.gid) this.sys.chown(replacement.fd, before.stat.uid, before.stat.gid);
      this.sys.chmod(replacement.fd, before.stat.mode & 0o777);
      const inherited = this.capture(replacement).attributes;
      for (const [name] of inherited) if (!before.attributes.some(([wanted]) => name === wanted)) this.sys.removeXattr(replacement.fd, name);
      for (const [name, value] of [...before.attributes].sort(([a], [b]) => Number(a.startsWith('security.')) - Number(b.startsWith('security.')))) {
        // Inherited security labels may be readable but not writable. Preserve an already exact
        // value without a redundant forbidden set; chown/chmod-cleared values are recaptured above.
        if (!inherited.some(([actual, bytes]) => actual === name && bytes.equals(value))) this.sys.setXattr(replacement.fd, name, value);
      }
      this.sys.fsync(replacement.fd);
      const after = this.capture(replacement), current = this.capture(original);
      if (current.fingerprint !== before.fingerprint || witness(current.stat) !== witness(before.stat)) fail('changed_since_read');
      if (after.fingerprint !== before.fingerprint || after.stat.uid !== before.stat.uid || after.stat.gid !== before.stat.gid || (after.stat.mode & 0o7777) !== (before.stat.mode & 0o7777)) fail('unsupported_linux_metadata_restore_mismatch');
      if (!sameInode(after.stat, staged.stat) || after.stat.size !== staged.stat.size || after.stat.mtimeNs !== staged.stat.mtimeNs) fail('linux_staging_content_changed');
    } catch (error) { if (error instanceof RemoteFileError) throw error; fail('unsupported_linux_metadata_restore_failed'); }
    finally { try { replacement?.close(); } finally { original?.close(); } }
  }
}
