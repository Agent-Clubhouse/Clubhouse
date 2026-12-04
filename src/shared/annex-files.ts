import type { FileNode, FileSearchOptions, FileSearchResult } from './types';

export const ANNEX_FILE_LIMITS = { protocol: 1, stagedWriteBytes: 8 * 1024 * 1024, stagedSessions: 8, stagedDiskBytes: 64 * 1024 * 1024, stagedIdleMs: 30000, chunkBytes: 256 * 1024, reviewBytes: 64 * 1024 * 1024, pageEntries: 500, writeBytes: 512 * 1024, sessionTtlMs: 300000 } as const;
/**
 * What a paired phone can rely on to browse and read a project (#3718): the read half of
 * the Files route, advertised as `projectFiles` in mobile capabilities. Same route and
 * authority as any paired controller; nothing here widens a grant. Writes are not part of
 * this contract.
 */
export const MOBILE_PROJECT_FILES_CAPABILITY = {
  version: 1,
  route: { method: 'POST', path: '/api/v1/projects/{projectId}/files/operation' },
  operations: ['capabilities', 'stat', 'read', 'list'],
  /** `agentId` in the request selects that agent's worktree; without it the project root. */
  scopes: ['project', 'agentWorktree'],
  read: { chunkBytes: ANNEX_FILE_LIMITS.chunkBytes, maxFileBytes: ANNEX_FILE_LIMITS.reviewBytes, sessionTtlMs: ANNEX_FILE_LIMITS.sessionTtlMs, align: ['utf8'] },
  list: { pageEntries: ANNEX_FILE_LIMITS.pageEntries },
  errors: ['invalid_path', 'path_denied', 'invalid_range', 'unsupported', 'too_large', 'changed', 'session_budget', 'stale_target', 'authorization_revoked', 'ENOENT'],
} as const;
export interface RemoteFileRequest {
  op: 'capabilities' | 'tree' | 'read' | 'list' | 'stat' | 'write' | 'mkdir' | 'delete' | 'rename' | 'copy' | 'search' | 'saveBegin' | 'saveChunk' | 'saveCommit' | 'saveStatus' | 'saveAbort' | 'saveCheck';
  path?: string;
  /** Only a currently registered agent in this project can select another root. */
  agentId?: string;
  /** Host root identity captured when this Files API was created. */
  root?: string;
  destination?: string;
  content?: string;
  data?: string;
  total?: number;
  digest?: string;
  offset?: number;
  length?: number;
  /** `read` only: end the chunk on a UTF-8 character boundary, so a text chunk decodes alone. The chunk may then be shorter than `length`; continue at `next`. */
  align?: 'utf8';
  version?: string;
  readToken?: string;
  session?: string;
  cursor?: string;
  depth?: number;
  includeHidden?: boolean;
  query?: string;
  options?: FileSearchOptions;
}
export interface RemoteFileChunk {
  data: string; encoding: 'base64'; offset: number; length: number; total: number; eof: boolean; version: string; session: string; name: string; mime: string;
  /** More of the file follows: `!eof`. */
  truncated: boolean;
  /** Where the next chunk starts: `offset + length`. Absent at the end. */
  next?: number;
}
export interface RemoteDirectoryEntry extends FileNode {
  /** `file`, `directory`, `symlink` or `other`. Symlinks are listed as themselves. */
  kind: 'file' | 'directory' | 'symlink' | 'other';
  /** Regular files only. */
  size?: number;
}
export interface RemoteDirectoryPage { entries: RemoteDirectoryEntry[]; cursor?: string; truncated: boolean; version: string; }
export interface RemoteFileStat { size: number; isDirectory: boolean; isFile: boolean; modifiedAt: number; version: string; }
export interface RemoteSaveDisposition { session: string; state: 'receiving' | 'committing' | 'committed' | 'aborted' | 'failed' | 'unknown'; offset: number; reason?: string; version?: string; readToken?: string; }
export interface RemoteFileResults {
  saveCheck: { supported: boolean; reason?: string; maximumBytes: number };
  saveBegin: RemoteSaveDisposition; saveChunk: RemoteSaveDisposition; saveCommit: RemoteSaveDisposition; saveStatus: RemoteSaveDisposition; saveAbort: RemoteSaveDisposition;
  capabilities: typeof ANNEX_FILE_LIMITS;
  tree: FileNode[];
  read: RemoteFileChunk;
  list: RemoteDirectoryPage;
  stat: RemoteFileStat;
  write: null; mkdir: null; delete: null; rename: null; copy: null;
  search: FileSearchResult;
}

/** Only these public field names may leave the Windows metadata comparison. */
export const WINDOWS_METADATA_RESTORE_FIELDS = ['owner', 'group', 'dacl', 'sacl', 'sacl_visible', 'control', 'attributes', 'creation_time', 'access_time', 'write_time', 'fingerprint'] as const;
export type WindowsMetadataRestoreField = (typeof WINDOWS_METADATA_RESTORE_FIELDS)[number];
export const WINDOWS_METADATA_RESTORE_MISMATCH = 'unsupported_windows_metadata_restore_mismatch';
/** Public flag names only; never serialize a security descriptor in a refusal. */
export const WINDOWS_SECURITY_CONTROL_BITS = {
  SE_OWNER_DEFAULTED: 0x0001, SE_GROUP_DEFAULTED: 0x0002, SE_DACL_PRESENT: 0x0004, SE_DACL_DEFAULTED: 0x0008,
  SE_SACL_PRESENT: 0x0010, SE_SACL_DEFAULTED: 0x0020, SE_DACL_UNTRUSTED: 0x0040, SE_SERVER_SECURITY: 0x0080,
  SE_DACL_AUTO_INHERIT_REQ: 0x0100, SE_SACL_AUTO_INHERIT_REQ: 0x0200, SE_DACL_AUTO_INHERITED: 0x0400, SE_SACL_AUTO_INHERITED: 0x0800,
  SE_DACL_PROTECTED: 0x1000, SE_SACL_PROTECTED: 0x2000, SE_RM_CONTROL_VALID: 0x4000, SE_SELF_RELATIVE: 0x8000,
} as const;
export function windowsSecurityControlDiff(before: number, after: number): string {
  return Object.entries(WINDOWS_SECURITY_CONTROL_BITS)
    .filter(([, mask]) => (before & mask) !== (after & mask))
    .map(([name, mask]) => `${name}=${before & mask ? 1 : 0}>${after & mask ? 1 : 0}`).join(',');
}
/** Validate the entire bounded diagnostic before showing it, including on an older peer. */
export function windowsMetadataRestoreDiagnostic(reason: string): { field: WindowsMetadataRestoreField; controlDiff?: string } | undefined {
  const prefix = `${WINDOWS_METADATA_RESTORE_MISMATCH}_`;
  if (!reason.startsWith(prefix) || reason.length > 1024) return;
  const suffix = reason.slice(prefix.length);
  const field = WINDOWS_METADATA_RESTORE_FIELDS.find(name => suffix === name);
  if (field) return { field };
  const match = /^control\[([^\]]+)\]$/.exec(suffix);
  if (!match) return;
  const entries = match[1].split(','), names = new Set<string>();
  if (entries.length > Object.keys(WINDOWS_SECURITY_CONTROL_BITS).length) return;
  for (const entry of entries) {
    const bit = /^(SE_[A-Z_]+)=([01])>([01])$/.exec(entry);
    if (!bit || !Object.prototype.hasOwnProperty.call(WINDOWS_SECURITY_CONTROL_BITS, bit[1]) || bit[2] === bit[3] || names.has(bit[1])) return;
    names.add(bit[1]);
  }
  return { field: 'control', controlDiff: match[1] };
}
const WINDOWS_METADATA_FIELD_LABELS: Record<WindowsMetadataRestoreField, string> = {
  owner: 'the file owner', group: 'the file group', dacl: 'the access permissions', sacl: 'the visible audit permissions',
  sacl_visible: 'audit-permission visibility', control: 'the security descriptor control flags', attributes: 'the file attributes',
  creation_time: 'the creation time', access_time: 'the last-access time', write_time: 'the last-write time', fingerprint: 'the metadata fingerprint',
};

/** Bounded platform diagnostics for editor notices and save refusals. Unknown host reasons keep legacy wording. */
export function remoteLargeSaveUnavailableReason(reason: string | undefined): string {
  if (reason === 'unsupported_linux_native_save_backend') return 'This Linux host has no compatible native large-save backend';
  if (reason === 'unsupported_linux_no_follow_path') return 'A Linux file path component cannot be safely opened without following links';
  if (reason === 'unsupported_linux_inode_identity') return 'This Linux filesystem cannot provide a stable native file identity';
  if (reason === 'unsupported_linux_metadata_capture_failed') return 'The Linux host could not read all visible file permissions and attributes';
  if (reason === 'unsupported_linux_metadata_restore_failed' || reason === 'unsupported_linux_metadata_restore_mismatch') return 'The Linux host could not preserve every visible permission and attribute';
  if (reason === 'unsupported_linux_file_flags') return 'The Linux host could not verify or preserve the native flags and inode policy for this file';
  if (reason === 'unsupported_linux_native_filesystem') return 'This Linux filesystem cannot provide the required native save guarantees';
  if (reason === 'unsupported_linux_access_denied') return 'The Linux host was denied the access needed to preserve this file';
  if (reason === 'linux_staging_disk_full') return 'The Linux host has no available staging space';
  if (reason === 'linux_native_io_failed') return 'The Linux host could not safely complete native file I/O';
  if (reason === 'unsupported_linux_metadata_visibility') return 'This Linux host cannot verify all file permissions and attributes needed for a safe large save';
  if (reason === 'unsupported_windows_reparse_point') return 'A Windows file path component cannot be safely opened without following reparse points';
  if (reason === 'unsupported_windows_metadata_capture_failed') return 'The Windows host could not read all visible file permissions and attributes';
  if (reason === 'unsupported_windows_absent_dacl') return 'The Windows host cannot exactly restore an absent access-control list for this file (absent DACL). The original file was not replaced. Save it with an editor on the Windows host.';
  if (reason?.startsWith(`${WINDOWS_METADATA_RESTORE_MISMATCH}_`)) {
    const diagnostic = windowsMetadataRestoreDiagnostic(reason);
    if (diagnostic) {
      const { field, controlDiff } = diagnostic;
      return `The Windows host could not exactly preserve ${WINDOWS_METADATA_FIELD_LABELS[field]} (${field}${controlDiff ? `: ${controlDiff}` : ''}). The original file was not replaced. Save it with an editor on the Windows host.`;
    }
    // Never echo an unrecognized suffix that might contain private descriptor data.
    return 'The Windows host could not preserve every visible permission and attribute';
  }
  if (reason === 'unsupported_windows_metadata_restore_failed' || reason === 'unsupported_windows_metadata_restore_mismatch') return 'The Windows host could not preserve every visible permission and attribute';
  if (reason === 'unsupported_windows_named_streams' || reason === 'unsupported_windows_stream_enumeration') return 'The Windows host could not verify or preserve the named streams for this file';
  if (reason === 'unsupported_windows_extended_attributes') return 'The Windows host cannot preserve this file’s NTFS extended attributes';
  if (reason === 'unsupported_windows_short_name') return 'Use this file’s primary Windows name for a large save instead of its short alias';
  if (reason === 'unsupported_windows_object_id') return 'The Windows host cannot preserve this file’s NTFS object identifier';
  if (reason === 'unsupported_windows_file_attributes') return 'The Windows host cannot preserve the native attributes for this file';
  if (reason === 'unsupported_windows_security_control') return 'The Windows host cannot preserve this file’s security descriptor policy';
  if (reason === 'unsupported_windows_private_stage') return 'The Windows host could not keep the unpublished staging file private';
  if (reason === 'unsupported_windows_native_filesystem') return 'This Windows filesystem cannot provide the required native save guarantees';
  if (reason === 'unsupported_windows_access_denied') return 'The Windows host was denied the access needed to preserve this file';
  if (reason === 'windows_staging_disk_full') return 'The Windows host has no available staging space';
  if (reason === 'windows_native_io_failed') return 'The Windows host could not safely complete native file I/O';
  if (reason === 'unsupported_windows_native_save_guarantees') return 'This Windows host cannot yet verify file identity, preserve security metadata, and confirm durable large-save publication';
  return reason ?? 'host capability unavailable';
}
