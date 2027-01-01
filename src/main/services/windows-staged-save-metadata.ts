/** Windows shared logic only: no native adapter, platform admission, or privilege adjustment. */
import { createHash } from 'crypto';
import { win32 as path } from 'path';
import { ANNEX_FILE_LIMITS, WINDOWS_METADATA_RESTORE_FIELDS, WINDOWS_METADATA_RESTORE_MISMATCH, windowsSecurityControlDiff, type WindowsMetadataRestoreField } from '../../shared/annex-files';
import { RemoteFileError } from './annex-file-identity';
import { closeOpened } from './staged-file-io';
import type { StagedSaveMetadataBackend } from './staged-save-metadata';

export interface WindowsSaveTimes { creation: string; access: string; write: string; change: string; }
export interface WindowsSaveStat {
  volume: string; fileId: string; kind: 'file' | 'directory' | 'other'; links: number; size: number;
  attributes: number; reparseTag: number; times: WindowsSaveTimes;
  /** Exact fields used by the existing Node read witness. Native file identity is independent. */
  nodeDev: string; nodeIno: string; mtimeMs: number; ctimeMs: number;
  identity?: string;
}
export interface WindowsSaveSecurity {
  owner: Buffer; group: Buffer; dacl: Buffer | null; sacl: Buffer | null; control: number; saclVisible: boolean;
}
/** SE_DACL_PRESENT: a descriptor without it has no DACL the native setter can write. */
export const SE_DACL_PRESENT = 0x4;
/**
 * Write security through the native setter, refusing an absent DACL first. The native
 * setter refuses the same `control` bit before it writes, but names that refusal only in
 * its error text; deciding from the requested descriptor here keeps the specific
 * `unsupported_windows_absent_dacl` refusal a typed code (#4524).
 */
export function setWindowsSecurity(sys: Pick<WindowsSaveSyscalls, 'setSecurity'>, handle: number, security: WindowsSaveSecurity): void {
  if (!(security.control & SE_DACL_PRESENT)) throw new RemoteFileError('unsupported_windows_absent_dacl');
  sys.setSecurity(handle, security);
}
export interface WindowsSaveOpen {
  openReparsePoint: true; backupSemantics: true; access: 'inspect' | 'read' | 'stage' | 'write' | 'directoryWrite' | 'writeCheck' | 'delete';
  createExclusive?: boolean; directory?: boolean; exclusive?: boolean;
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
  extras(handle: number): { eaBytes: number; shortName: string; objectId: boolean; primaryName: string; requestedPrimary: boolean };
  setSecurity(handle: number, security: WindowsSaveSecurity): void;
  setBasicInfo(handle: number, attributes: number, times: Pick<WindowsSaveTimes, 'creation' | 'access' | 'write'>): void;
  read(handle: number, offset: number, maximumBytes: number): Buffer;
  flushFile(handle: number): void;
  flushDirectory(handle: number): void;

}
interface Capture { stat: WindowsSaveStat; security: WindowsSaveSecurity; metadata: string; }
type ComparedMetadataField = Exclude<WindowsMetadataRestoreField, 'fingerprint'>;
function metadataFields({ security, stat }: Pick<Capture, 'security' | 'stat'>): Record<ComparedMetadataField, string | number | boolean | null> {
  return {
    owner: security.owner.toString('base64'), group: security.group.toString('base64'),
    dacl: security.dacl === null ? null : security.dacl.toString('base64'), sacl: security.sacl === null ? null : security.sacl.toString('base64'),
    sacl_visible: security.saclVisible, control: security.control, attributes: stat.attributes,
    creation_time: stat.times.creation, access_time: stat.times.access, write_time: stat.times.write,
  };
}
/** Compare the same normalized fields as the existing fingerprint; expose names only. */
export function windowsSaveMetadataMismatch(before: Pick<Capture, 'security' | 'stat'>, after: Pick<Capture, 'security' | 'stat'>): ComparedMetadataField | undefined {
  const expected = metadataFields(before), actual = metadataFields(after);
  return WINDOWS_METADATA_RESTORE_FIELDS.find((field): field is ComparedMetadataField => field !== 'fingerprint' && expected[field] !== actual[field]);
}
const fail = (code: string): never => { throw new RemoteFileError(code); };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const identity = (s: WindowsSaveStat) => JSON.stringify([s.volume, s.fileId, s.kind]);
const statWitness = (s: WindowsSaveStat) => JSON.stringify([identity(s), s.links, s.size, s.attributes, s.reparseTag, s.times.creation, s.times.access, s.times.write, s.times.change]);
// Match the existing Node wire read witness (Number(dev)/Number(ino)); lossless 128-bit identity and witness checks remain independent.
const nodeVersion = (s: WindowsSaveStat) => hash(`${Number(s.nodeDev)}:${Number(s.nodeIno)}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`);
const REPARSE = 0x400;
const SACL_CONTROL = 0x10 | 0x20 | 0x200 | 0x800 | 0x2000;
const PERMITTED_ATTRIBUTES = 0x1 | 0x2 | 0x4 | 0x20 | 0x80 | 0x100 | 0x2000;
function ordinary(s: WindowsSaveStat) {
  if (s.attributes & REPARSE || s.reparseTag) fail('unsupported_windows_reparse_point');
  if (!['directory', 'file'].includes(s.kind)) fail('unsupported_not_regular_file');
  if (s.kind === 'file' && s.links !== 1) fail('unsupported_hardlinked_file');
  if (s.kind === 'file' && s.attributes & ~PERMITTED_ATTRIBUTES) fail('unsupported_windows_file_attributes');
}

export class PinnedWindowsPath {
  readonly handle: number;
  readonly parent: number | undefined;
  readonly name: string;
  private readonly opened: Array<{ handle: number; parent?: number; name: string; identity: string }> = [];
  constructor(private readonly sys: WindowsSaveSyscalls, readonly target: string, access: WindowsSaveOpen['access'] = 'inspect', creation?: { createExclusive: true; directory: boolean; exclusive: boolean }) {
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
        const last = index === names.length - 1;
        remember(sys.openRelative(parent, name, { ...options(last ? access : 'inspect'), ...(last && creation) }), name, !last || !!creation?.directory, parent);
      }
      const last = this.opened[this.opened.length - 1];
      this.handle = last.handle; this.parent = last.parent;
      this.current();
    } catch (error) { this.close(); throw error; }
  }
  /** Transfer only the final owned handle to the upload lease; ancestor handles remain local. */
  detachHandle(): number {
    const final = this.opened.pop(); if (!final || final.handle !== this.handle) fail('windows_staging_descriptor_retired');
    try { this.close(); } catch (error) { this.sys.close(final.handle); throw error; }
    return final.handle;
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
  close() { closeOpened(this.opened, entry => this.sys.close(entry.handle)); }
}

export class WindowsStagedSaveMetadata implements StagedSaveMetadataBackend {
  constructor(private readonly sys: WindowsSaveSyscalls, private readonly stageIO?: {
    flush(target: string, handle: number): void;
    read(target: string, handle: number, offset: number, maximum: number): Buffer;
  }) {}
  private capture(file: PinnedWindowsPath): Capture {
    file.current(); const stat = this.sys.stat(file.handle); ordinary(stat);
    const observed = this.sys.security(file.handle, 256 * 1024);
    const security = { ...observed, owner: Buffer.from(observed.owner), group: Buffer.from(observed.group), dacl: observed.dacl === null ? null : Buffer.from(observed.dacl),
      sacl: !observed.saclVisible || observed.sacl === null ? null : Buffer.from(observed.sacl),
      control: observed.saclVisible ? observed.control : observed.control & ~SACL_CONTROL };
    // RM-control bytes and server/untrusted ACL semantics are not represented by this adapter.
    if (security.control & (0x40 | 0x80 | 0x4000)) fail('unsupported_windows_security_control');
    const parts = [security.owner, security.group, security.dacl, security.sacl];
    if (parts.reduce((n, value) => n + (value?.length ?? 0), 0) > 256 * 1024) fail('unsupported_windows_security_too_large');
    if (stat.kind === 'file') {
      const extras = this.sys.extras(file.handle);
      if (extras.eaBytes !== 0) fail('unsupported_windows_extended_attributes');
      if (typeof extras.primaryName !== 'string' || !extras.primaryName || typeof extras.requestedPrimary !== 'boolean') fail('unsupported_windows_metadata_capture_failed');
      if (!extras.requestedPrimary) fail('unsupported_windows_short_name');
      if (extras.objectId) fail('unsupported_windows_object_id');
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
      const maximum = Math.min(ANNEX_FILE_LIMITS.chunkBytes, expected.size - offset);
      const bytes = this.stageIO ? this.stageIO.read(file.target, file.handle, offset, maximum) : this.sys.read(file.handle, offset, maximum);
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
  async prepare(source: string, stage: string, expected: { metadata?: string; originalVersion: string; stage: { dev: string; ino: string; identity?: string } }): Promise<void> {
    this.prepareSync(source, stage, expected);
  }
  prepareSync(source: string, stage: string, expected: { metadata?: string; originalVersion: string; stage: { dev: string; ino: string; identity?: string } }): void {
    let original: PinnedWindowsPath | undefined, replacement: PinnedWindowsPath | undefined;
    try {
      original = new PinnedWindowsPath(this.sys, source); replacement = new PinnedWindowsPath(this.sys, stage, 'stage');
      const before = this.capture(original), staged = this.capture(replacement);
      if (before.stat.kind !== 'file' || staged.stat.kind !== 'file' || identity(before.stat) === identity(staged.stat) || before.stat.volume !== staged.stat.volume) fail('unsupported_windows_stage_identity');
      if (before.metadata !== expected.metadata || nodeVersion(before.stat) !== expected.originalVersion) fail('changed_since_read');
      if (staged.stat.nodeDev !== expected.stage.dev || staged.stat.nodeIno !== expected.stage.ino || expected.stage.identity && expected.stage.identity !== staged.stat.identity) fail('windows_staging_identity_changed');
      const digest = this.digest(replacement, staged.stat);
      setWindowsSecurity(this.sys, replacement.handle, before.security);
      this.sys.setBasicInfo(replacement.handle, before.stat.attributes, before.stat.times);
      if (this.stageIO) this.stageIO.flush(stage, replacement.handle); else this.sys.flushFile(replacement.handle);
      const after = this.capture(replacement), current = this.capture(original);
      if (current.metadata !== before.metadata || statWitness(current.stat) !== statWitness(before.stat)) fail('changed_since_read');
      if (after.metadata !== before.metadata) {
        const field = windowsSaveMetadataMismatch(before, after) ?? 'fingerprint';
        const bits = field === 'control' ? `[${windowsSecurityControlDiff(before.security.control, after.security.control)}]` : '';
        fail(`${WINDOWS_METADATA_RESTORE_MISMATCH}_${field}${bits}`);
      }
      if (this.digest(replacement, after.stat) !== digest) fail('windows_staging_content_changed');
    } catch (error) {
      if (error instanceof RemoteFileError) throw error;
      fail('unsupported_windows_metadata_restore_failed');
    }
    finally { try { replacement?.close(); } finally { original?.close(); } }
  }
}
