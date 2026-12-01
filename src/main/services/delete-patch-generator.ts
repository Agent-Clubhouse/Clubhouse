/** Complete bounded preservation package; no live index, ref, working-file or delete mutation. */
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { readOnlyGit, readOnlyRepositoryRoot } from './read-only-repository-changes';
import { isSafeHandoffPath } from '../../shared/handoff-manifest';
import { DELETE_PATCH_LIMITS } from './delete-patch-artifacts';

export const DELETE_PATCH_SOURCE_LIMITS = { files: 4096, directories: 4096, fileBytes: 8 * 1024 ** 2,
  workingBytes: 16 * 1024 ** 2, indexPatchBytes: 8 * 1024 ** 2, bundleBytes: 24 * 1024 ** 2 } as const;
export class DeletePatchSourceError extends Error {
  constructor(readonly code: string) { super(code); }
}
const refuse = (code: string): never => { throw new DeletePatchSourceError(code); };
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const text = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const stamp = (s: Awaited<ReturnType<typeof fs.lstat>>) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
const identity = (s: Awaited<ReturnType<typeof fs.lstat>>) => `${s.dev}:${s.ino}:${s.birthtimeMs}`;
export interface DeletePatchFile { path: string; mode: '100644' | '100755'; sha256: string; content: string }
export interface DeletePatchPackage {
  format: 'clubhouse-delete-patch'; version: 1; head: string; sourceVersion: string;
  indexEntries: string; indexPatch: string; bundle: string; files: DeletePatchFile[];
}
interface Snapshot { head: string; entries: string; version: string; files: DeletePatchFile[] }

async function sourceSnapshot(root: string, current: () => void): Promise<Snapshot> {
  current();
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) refuse('patch_root_unsupported');
  const head = text(await readOnlyGit(root, ['rev-parse', '--verify', 'HEAD'])).trim(); current();
  if (!/^[0-9a-f]{40}$/.test(head)) refuse('patch_commit_format_unsupported');
  const dirs = text(await readOnlyGit(root, ['rev-parse', '--absolute-git-dir', '--git-common-dir'])).trim().split('\n');
  if (dirs.length !== 2) refuse('patch_git_identity_unsupported');
  const gitIdentity: string[] = [];
  for (const directory of dirs) {
    const canonical = await fs.realpath(path.resolve(root, directory)), stat = await fs.lstat(canonical);
    if (!stat.isDirectory() || stat.isSymbolicLink()) refuse('patch_git_identity_unsupported');
    gitIdentity.push(`${canonical}:${identity(stat)}`);
  }
  const rawEntries = await readOnlyGit(root, ['ls-files', '--stage', '-z']); current();
  const entries = text(rawEntries);
  for (const entry of entries.split('\0').filter(Boolean)) {
    const match = /^(100644|100755) ([a-f0-9]{40}) 0\t([\s\S]+)$/.exec(entry);
    if (!match || !isSafeHandoffPath(match[3])) refuse('patch_index_entry_unsupported');
  }
  const flags = text(await readOnlyGit(root, ['ls-files', '-v', '-z']));
  if (flags.split('\0').some(entry => entry && entry[0] !== 'H')) refuse('patch_index_flags_unsupported');
  // Extended intent-to-add and sparse flags do not survive an ordinary index patch.
  const debug = text(await readOnlyGit(root, ['ls-files', '--debug'])); current();
  for (const match of debug.matchAll(/flags: ([0-9a-f]+)/g)) {
    if ((BigInt(`0x${match[1]}`) & 0x60000000n) !== 0n) refuse('patch_index_flags_unsupported');
  }
  const files: DeletePatchFile[] = [], namespaces: string[] = [];
  let bytes = 0, directories = 0;
  const walk = async (directory: string, relative: string): Promise<void> => {
    current(); const before = await fs.lstat(directory);
    if (!before.isDirectory() || before.isSymbolicLink() || ++directories > DELETE_PATCH_SOURCE_LIMITS.directories) refuse('patch_directory_unsupported');
    namespaces.push(`${relative}:${identity(before)}`);
    const names = (await fs.readdir(directory)).sort();
    for (const name of names) {
      if (!relative && name === '.git') continue;
      const key = relative ? `${relative}/${name}` : name;
      if (name === '.git' || !isSafeHandoffPath(key)) refuse('patch_nested_repository_or_path_unsupported');
      const absolute = path.join(directory, name), stat = await fs.lstat(absolute); current();
      if (stat.isDirectory() && !stat.isSymbolicLink()) { await walk(absolute, key); continue; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) refuse('patch_file_type_unsupported');
      if (files.length >= DELETE_PATCH_SOURCE_LIMITS.files || stat.size > DELETE_PATCH_SOURCE_LIMITS.fileBytes
        || bytes + stat.size > DELETE_PATCH_SOURCE_LIMITS.workingBytes) refuse('patch_working_bytes_exceeded');
      const descriptor = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let content: Buffer;
      try {
        const held = await descriptor.stat();
        if (!held.isFile() || stamp(held) !== stamp(stat)) refuse('patch_source_changed');
        content = Buffer.alloc(stat.size + 1); let offset = 0;
        while (offset < content.length) { const result = await descriptor.read(content, offset, content.length - offset, offset); if (!result.bytesRead) break; offset += result.bytesRead; }
        if (offset !== stat.size || stamp(await descriptor.stat()) !== stamp(stat) || stamp(await fs.lstat(absolute)) !== stamp(stat)) refuse('patch_source_changed');
        content = content.subarray(0, offset);
      } finally { await descriptor.close(); }
      bytes += content.length;
      files.push({ path: key, mode: stat.mode & 0o111 ? '100755' : '100644', sha256: hash(content), content: content.toString('base64') });
    }
    if (identity(await fs.lstat(directory)) !== identity(before) || JSON.stringify(await fs.readdir(directory).then(v => v.sort())) !== JSON.stringify(names)) refuse('patch_source_changed');
  };
  await walk(root, ''); current();
  const version = hash(JSON.stringify([root, identity(rootStat), gitIdentity, head, entries, flags, namespaces,
    files.map(({ path: file, mode, sha256 }) => [file, mode, sha256])]));
  return { head, entries, version, files };
}

/** Includes ignored regular files too; nothing is silently dropped to make the package fit. */
export async function generateDeletePatch(worktreeRoot: string, current: () => void) {
  current(); const root = await readOnlyRepositoryRoot(worktreeRoot); current();
  if (!root || root !== await fs.realpath(worktreeRoot)) refuse('patch_registered_root_required');
  const original = await sourceSnapshot(root, current);
  const indexPatch = await readOnlyGit(root, ['diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', original.head, '--'], DELETE_PATCH_SOURCE_LIMITS.indexPatchBytes); current();
  // Git writes the bundle to stdout, never a ref/object/index or temporary source file.
  const bundle = await readOnlyGit(root, ['bundle', 'create', '-', 'HEAD'], DELETE_PATCH_SOURCE_LIMITS.bundleBytes); current();
  if (!bundle.subarray(0, 32).toString('ascii').startsWith('# v2 git bundle\n')) refuse('patch_bundle_format_unsupported');
  const payload: DeletePatchPackage = { format: 'clubhouse-delete-patch', version: 1, head: original.head, sourceVersion: original.version,
    indexEntries: original.entries, indexPatch: indexPatch.toString('base64'), bundle: bundle.toString('base64'), files: original.files };
  const encoded = Buffer.from(JSON.stringify(payload));
  if (encoded.length > DELETE_PATCH_LIMITS.artifactBytes) refuse('patch_artifact_bytes_exceeded');
  const assertCurrent = async () => { current(); if ((await sourceSnapshot(root, current)).version !== original.version) refuse('patch_source_changed'); current(); };
  await assertCurrent();
  return { bytes: encoded, version: original.version, head: original.head, assertCurrent };
}
