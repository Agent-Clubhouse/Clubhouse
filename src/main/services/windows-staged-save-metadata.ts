/** Windows shared logic only: no native adapter, platform admission, or privilege adjustment. */
import { createHash } from 'crypto';
import { win32 as path } from 'path';
import { ANNEX_FILE_LIMITS } from '../../shared/annex-files';
import { RemoteFileError } from './annex-file-identity';
import type { StagedSaveMetadataBackend } from './staged-save-metadata';

export interface WindowsSaveTimes { creation: string; access: string; write: string; change: string; }
export interface WindowsSaveStat {
  volume: string; fileId: string; kind: 'file' | 'directory' | 'other'; links: number; size: number;
  attributes: number; reparseTag: number; times: WindowsSaveTimes;
  /** Exact fields used by the existing Node read witness. Native file identity is independent. */
  nodeDev: string; nodeIno: string; mtimeMs: number; ctimeMs: number;
}
export interface WindowsSaveSecurity {
  owner: Buffer; group: Buffer; dacl: Buffer | null; sacl: Buffer | null; control: number; saclVisible: boolean;
}
export interface WindowsSaveOpen {
  openReparsePoint: true; backupSemantics: true; access: 'inspect' | 'stage';
}
/** Each child is one component relative to an already-open directory HANDLE. The adapter must
 * implement this natively; concatenating paths for CreateFileW cannot satisfy this contract.
 * Security reads include owner, group, DACL and visible descriptor control/inheritance bits.
 * SACL is copied only when readable with the existing token; an invisible SACL is a documented
 * OS limit. No implementation may enable SeSecurityPrivilege or fall back to copy/delete. */
export interface WindowsSaveSyscalls {
  openRoot(root: string, options: WindowsSaveOpen): number;
  openRelative(directory: number, name: string, options: WindowsSaveOpen): number;
  close(handle: number): void;
  stat(handle: number): WindowsSaveStat;
  statRelative(directory: number, name: string): WindowsSaveStat; // no reparse following
  security(handle: number, maximumBytes: number): WindowsSaveSecurity;
  streams(handle: number, maximumCount: number): { complete: boolean; names: string[] };
  setSecurity(handle: number, security: WindowsSaveSecurity): void;
  setBasicInfo(handle: number, attributes: number, times: Pick<WindowsSaveTimes, 'creation' | 'access' | 'write'>): void;
  read(handle: number, offset: number, maximumBytes: number): Buffer;
  flushFile(handle: number): void;
  flushDirectory(handle: number): void;
  /** Atomic same-volume ReplaceFile-equivalent operation with no ignored merge/security failures.
   * Expected original is a held handle, not authority to replace whichever file now occupies a name.
   * Partial/error outcomes must throw; callers treat every error after admission as unknown. */
  replaceFile(original: number, replacement: number, directory: number, name: string): void;
}
export interface WindowsSaveWitness { version: string; metadata: string; digest: string; }
interface Capture { stat: WindowsSaveStat; security: WindowsSaveSecurity; metadata: string; }
const fail = (code: string): never => { throw new RemoteFileError(code); };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const identity = (s: WindowsSaveStat) => JSON.stringify([s.volume, s.fileId, s.kind]);
const statWitness = (s: WindowsSaveStat) => JSON.stringify([identity(s), s.links, s.size, s.attributes, s.reparseTag, s.times.creation, s.times.access, s.times.write, s.times.change]);
const nodeVersion = (s: WindowsSaveStat) => hash(`${s.nodeDev}:${s.nodeIno}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`);
const REPARSE = 0x400;
const SACL_CONTROL = 0x10 | 0x20 | 0x200 | 0x800 | 0x2000;
const PERMITTED_ATTRIBUTES = 0x1 | 0x2 | 0x4 | 0x20 | 0x80 | 0x100 | 0x2000;
function ordinary(s: WindowsSaveStat) {
  if (s.attributes & REPARSE || s.reparseTag) fail('unsupported_windows_reparse_point');
  if (!['directory', 'file'].includes(s.kind)) fail('unsupported_not_regular_file');
  if (s.kind === 'file' && s.links !== 1) fail('unsupported_hardlinked_file');
  if (s.kind === 'file' && s.attributes & ~PERMITTED_ATTRIBUTES) fail('unsupported_windows_file_attributes');
}

class PinnedWindowsPath {
  readonly handle: number;
  readonly parent: number | undefined;
  readonly name: string;
  private readonly opened: Array<{ handle: number; parent?: number; name: string; identity: string }> = [];
  constructor(private readonly sys: WindowsSaveSyscalls, target: string, access: WindowsSaveOpen['access'] = 'inspect') {
    if (!path.isAbsolute(target) || target !== path.normalize(target) || target.includes('\0') || /^\\\\[?.]\\/.test(target)) fail('unsupported_windows_noncanonical_path');
    const root = path.parse(target).root;
    if (!/^[a-z]:\\$/i.test(root) && !/^\\\\[^\\]+\\[^\\]+\\$/.test(root)) fail('unsupported_windows_noncanonical_path');
    const names = target.slice(root.length).split('\\').filter(Boolean);
    if (names.some(name => /[:/]/.test(name) || /[. ]$/.test(name))) fail('unsupported_windows_noncanonical_path');
    this.name = names[names.length - 1] ?? '';
    const options = (kind: WindowsSaveOpen['access']): WindowsSaveOpen => ({ openReparsePoint: true, backupSemantics: true, access: kind });
    const remember = (handle: number, name: string, mustBeDirectory: boolean, parent?: number) => {
      this.opened.push({ handle, parent, name, identity: '' });
      const stat = sys.stat(handle); ordinary(stat);
      if (mustBeDirectory && stat.kind !== 'directory') fail('unsupported_windows_path_identity');
      this.opened[this.opened.length - 1].identity = identity(stat);
    };
    try {
      remember(sys.openRoot(root, options('inspect')), root, true);
      for (const [index, name] of names.entries()) {
        const parent = this.opened[this.opened.length - 1].handle;
        remember(sys.openRelative(parent, name, options(index === names.length - 1 ? access : 'inspect')), name, index < names.length - 1, parent);
      }
      const last = this.opened[this.opened.length - 1];
      this.handle = last.handle; this.parent = last.parent;
      this.current();
    } catch (error) { this.close(); throw error; }
  }
  current() {
    for (const entry of this.opened) {
      const held = this.sys.stat(entry.handle); ordinary(held);
      if (identity(held) !== entry.identity) fail('windows_file_path_changed');
      if (entry.parent !== undefined) {
        const named = this.sys.statRelative(entry.parent, entry.name); ordinary(named);
        if (identity(named) !== entry.identity) fail('windows_file_path_changed');
      }
    }
  }
  close() {
    let failure: unknown;
    for (const entry of this.opened.splice(0).reverse()) {
      try { this.sys.close(entry.handle); } catch (error) {
        // telemetry-exempt: retain the first close failure and rethrow after attempting every owned handle.
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }
}

export class WindowsStagedSaveMetadata implements StagedSaveMetadataBackend {
  constructor(private readonly sys: WindowsSaveSyscalls) {}
  private capture(file: PinnedWindowsPath): Capture {
    file.current(); const stat = this.sys.stat(file.handle); ordinary(stat);
    const observed = this.sys.security(file.handle, 256 * 1024);
    const security = { ...observed, owner: Buffer.from(observed.owner), group: Buffer.from(observed.group), dacl: observed.dacl === null ? null : Buffer.from(observed.dacl),
      sacl: !observed.saclVisible || observed.sacl === null ? null : Buffer.from(observed.sacl),
      control: observed.saclVisible ? observed.control : observed.control & ~SACL_CONTROL };
    const parts = [security.owner, security.group, security.dacl, security.sacl];
    if (parts.reduce((n, value) => n + (value?.length ?? 0), 0) > 256 * 1024) fail('unsupported_windows_security_too_large');
    if (stat.kind === 'file') {
      const streams = this.sys.streams(file.handle, 256);
      if (!streams.complete || streams.names.length > 256 || new Set(streams.names).size !== streams.names.length) fail('unsupported_windows_stream_enumeration');
      if (streams.names.some(name => name !== '::$DATA')) fail('unsupported_windows_named_streams');
    }
    file.current();
    if (statWitness(stat) !== statWitness(this.sys.stat(file.handle))) fail('windows_metadata_changed_during_capture');
    const metadata = `windows-security-v1:${hash(JSON.stringify([parts.map(value => value === null ? null : value.toString('base64')), security.saclVisible, security.control, stat.attributes, stat.times.creation, stat.times.access, stat.times.write]))}`;
    return { stat, security, metadata };
  }
  private digest(file: PinnedWindowsPath, expected: WindowsSaveStat) {
    if (!Number.isSafeInteger(expected.size) || expected.size < 0 || expected.size > ANNEX_FILE_LIMITS.stagedWriteBytes) fail('unsupported_windows_file_size');
    const digest = createHash('sha256');
    for (let offset = 0; offset < expected.size;) {
      const maximum = Math.min(ANNEX_FILE_LIMITS.chunkBytes, expected.size - offset), bytes = this.sys.read(file.handle, offset, maximum);
      if (!bytes.length || bytes.length > maximum) fail('windows_file_bytes_changed');
      digest.update(bytes); offset += bytes.length;
    }
    file.current();
    if (statWitness(expected) !== statWitness(this.sys.stat(file.handle))) fail('windows_file_bytes_changed');
    return digest.digest('hex');
  }
  async inspect(target: string): Promise<string> {
    let file: PinnedWindowsPath | undefined;
    try { file = new PinnedWindowsPath(this.sys, target); return this.capture(file).metadata; }
    catch (error) { if (error instanceof RemoteFileError) throw error; fail('unsupported_windows_metadata_capture_failed'); }
    finally { file?.close(); }
  }
  async prepare(source: string, stage: string, expected: { metadata?: string; originalVersion: string; stage: { dev: string; ino: string } }): Promise<void> {
    let original: PinnedWindowsPath | undefined, replacement: PinnedWindowsPath | undefined;
    try {
      original = new PinnedWindowsPath(this.sys, source); replacement = new PinnedWindowsPath(this.sys, stage, 'stage');
      const before = this.capture(original), staged = this.capture(replacement);
      if (before.stat.kind !== 'file' || staged.stat.kind !== 'file' || identity(before.stat) === identity(staged.stat) || before.stat.volume !== staged.stat.volume) fail('unsupported_windows_stage_identity');
      if (before.metadata !== expected.metadata || nodeVersion(before.stat) !== expected.originalVersion) fail('changed_since_read');
      if (staged.stat.nodeDev !== expected.stage.dev || staged.stat.nodeIno !== expected.stage.ino) fail('windows_staging_identity_changed');
      const digest = this.digest(replacement, staged.stat);
      this.sys.setSecurity(replacement.handle, before.security);
      this.sys.setBasicInfo(replacement.handle, before.stat.attributes, before.stat.times);
      this.sys.flushFile(replacement.handle);
      const after = this.capture(replacement), current = this.capture(original);
      if (current.metadata !== before.metadata || statWitness(current.stat) !== statWitness(before.stat)) fail('changed_since_read');
      if (after.metadata !== before.metadata) fail('unsupported_windows_metadata_restore_mismatch');
      if (this.digest(replacement, after.stat) !== digest) fail('windows_staging_content_changed');
    } catch (error) { if (error instanceof RemoteFileError) throw error; fail('unsupported_windows_metadata_restore_failed'); }
    finally { try { replacement?.close(); } finally { original?.close(); } }
  }
  witness(target: string): WindowsSaveWitness {
    const file = new PinnedWindowsPath(this.sys, target);
    try { const captured = this.capture(file); return { version: hash(statWitness(captured.stat)), metadata: captured.metadata, digest: this.digest(file, captured.stat) }; }
    finally { file.close(); }
  }
  /** Unwired publication model. Native adapter and journal publication integration remain deferred. */
  replace(target: string, stage: string, expected: { original: WindowsSaveWitness; stage: WindowsSaveWitness }, current: () => void): { state: 'committed' | 'unknown'; reason?: string } {
    let original: PinnedWindowsPath | undefined, replacement: PinnedWindowsPath | undefined, published: PinnedWindowsPath | undefined, attempted = false;
    try {
      original = new PinnedWindowsPath(this.sys, target); replacement = new PinnedWindowsPath(this.sys, stage, 'stage');
      const before = this.capture(original), staged = this.capture(replacement);
      if (before.stat.kind !== 'file' || staged.stat.kind !== 'file' || original.parent === undefined || before.stat.volume !== staged.stat.volume || identity(before.stat) === identity(staged.stat)) fail('unsupported_windows_stage_identity');
      const agrees = (file: PinnedWindowsPath, captured: Capture, wanted: WindowsSaveWitness) => hash(statWitness(captured.stat)) === wanted.version && captured.metadata === wanted.metadata && this.digest(file, captured.stat) === wanted.digest;
      if (!agrees(original, before, expected.original) || !agrees(replacement, staged, expected.stage) || before.metadata !== staged.metadata) fail('changed_since_read');
      current();
      if (!agrees(original, this.capture(original), expected.original) || !agrees(replacement, this.capture(replacement), expected.stage)) fail('changed_since_read');
      attempted = true;
      this.sys.replaceFile(original.handle, replacement.handle, original.parent, original.name);
      this.sys.flushFile(replacement.handle); this.sys.flushDirectory(original.parent);
      published = new PinnedWindowsPath(this.sys, target);
      const after = this.capture(published);
      if (identity(after.stat) !== identity(staged.stat) || after.metadata !== expected.stage.metadata || this.digest(published, after.stat) !== expected.stage.digest) fail('windows_publication_unconfirmed');
      current();
      if (!agrees(published, this.capture(published), { ...expected.stage, version: hash(statWitness(after.stat)) })) fail('windows_publication_unconfirmed');
      return { state: 'committed' };
    } catch (error) {
      if (attempted) return { state: 'unknown', reason: 'commit_outcome_uncertain' };
      if (error instanceof RemoteFileError) throw error; fail('unsupported_windows_publication_failed');
    } finally { try { published?.close(); } finally { try { replacement?.close(); } finally { original?.close(); } } }
  }
}
