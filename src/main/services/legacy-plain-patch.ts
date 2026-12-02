/** Main-private legacy plain export only. No lifecycle, owner, artifact store or deletion effects. */
import { constants, lstatSync, type BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { generateDeletePatch, generateLegacyNonignoredPatch, readDeletePatchSequenceMetadata, DeletePatchSourceError } from './delete-patch-generator';
import { DELETE_PATCH_SOURCE_LIMITS } from './delete-patch-package';
import { readOnlyGit, ReadOnlyGitError } from './read-only-repository-changes';
import type { captureLegacyIgnoredSource } from './legacy-ignored-source';
import { LegacyIgnoredListError } from './legacy-ignored-list';
import { LEGACY_IGNORED_LIST_REFUSAL } from '../../shared/legacy-patch-export';

export class LegacyPlainPatchError extends Error { constructor(readonly code: string) { super(code); } }
export function legacyPlainPatchRefusal(error: unknown): { code: string; message: string } {
  if (error instanceof LegacyIgnoredListError) return { code: 'legacy_patch_ignored_list_refused', message: LEGACY_IGNORED_LIST_REFUSAL };
  const code = error instanceof LegacyPlainPatchError || error instanceof DeletePatchSourceError ? error.code
    : error instanceof ReadOnlyGitError ? 'legacy_patch_git_read_failed' : 'legacy_patch_export_or_save_failed';
  const messages: Record<string, string> = {
    legacy_patch_creation_in_progress: 'Wait for agent creation to finish before exporting.',
    legacy_patch_guarded_context_unsupported: 'This reviewed deletion cannot use the local legacy plain-export path.',
    legacy_patch_finished_worktree_required: 'A finished worktree is required for a recoverable plain patch.',
    legacy_patch_loaded_cache_required: 'The original agent settings must already be loaded before exporting; reopen its project first.',
    legacy_patch_stopped_original_required: 'Stop the original agent and any running agents in its worktree before exporting.',
    legacy_patch_helpers_not_represented: 'This plain patch cannot represent the agent’s helpers; handle them separately.',
    legacy_patch_destination_inside_source: 'Choose a destination outside the registered projects, original worktree and Git metadata.',
    legacy_patch_platform_unsupported: 'This protected plain exporter is not supported on Windows.',
    patch_no_changes_to_preserve: 'There are no working-file changes to export.',
    patch_no_net_working_patch: 'There are no working-file changes to export.',
    legacy_patch_git_read_failed: 'Repository evidence could not be read; export was refused.',
  };
  return { code, message: messages[code] ?? 'The complete working-file contents could not be independently verified and saved as a plain patch.' };
}
const fail = (code: string): never => { throw new LegacyPlainPatchError(code); };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const stamp = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mode}:${stat.uid}:${stat.gid}:${stat.nlink}:${stat.mtimeNs}:${stat.ctimeNs}`;
const inside = (root: string, target: string) => { const relative = path.relative(root, target); return !relative || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); };

/** The caller supplies the original main-owned authority/registration/row fence, never a renderer function. */
export async function prepareLegacyPlainPatch(root: string, base: string, originalCurrent: () => void, protectedRoots: readonly string[] = [], ignored?: Awaited<ReturnType<typeof captureLegacyIgnoredSource>>) {
  const current = () => {
    const result = originalCurrent() as unknown;
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      void Promise.resolve(result).catch(() => {}); fail('legacy_patch_async_authority'); // telemetry-exempt: effect authority must remain synchronous.
    }
  };
  current();
  if (process.platform === 'win32') fail('legacy_patch_platform_unsupported');
  const canonicalRoot = await fs.realpath(root); current();
  if (protectedRoots.length > 31) fail('legacy_patch_target_limit'); // Same bounded local registry inventory as the producer admission.
  const protectedDirectories = [canonicalRoot];
  for (const protectedRoot of protectedRoots) { protectedDirectories.push(await fs.realpath(protectedRoot)); current(); }
  const gitDirectories = (await readOnlyGit(canonicalRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir'])).toString().trim().split('\n'); current();
  if (gitDirectories.length !== 2) fail('legacy_patch_git_identity_unsupported');
  for (const gitDirectory of gitDirectories) { protectedDirectories.push(await fs.realpath(gitDirectory)); current(); }
  const generated = ignored ? await generateLegacyNonignoredPatch(canonicalRoot, current, base, ignored) : await generateDeletePatch(canonicalRoot, current, base, 'working-only'); current();
  const original = await readDeletePatchSequenceMetadata(canonicalRoot, generated.version, current, ignored); current();
  // The producer independently applies the net plain patch to a clean base and
  // checks its complete represented file inventory/bytes/modes. Exact history
  // and index replay are transient proof inputs, never a second saved output.
  const bytes = Buffer.from(generated.plainPatch.bytes), digest = hash(bytes);
  if (!bytes.length || bytes.length > DELETE_PATCH_SOURCE_LIMITS.plainPatchBytes) fail('legacy_patch_empty_or_too_large');
  const sourceCurrent = () => { current(); generated.assertCurrentSync(); current(); };
  sourceCurrent(); let used = false;
  return {
    bytes: bytes.length, head: original.head, branch: original.branch, commonDir: original.commonDir,
    /** A failed/uncertain Save preserves its partial chosen output and never authorizes deletion. */
    async save(destination: string) {
      sourceCurrent(); if (used) fail('legacy_patch_save_already_attempted'); used = true;
      if (typeof destination !== 'string' || !path.isAbsolute(destination) || destination.includes('\0')) fail('legacy_patch_invalid_destination');
      const parent = await fs.realpath(path.dirname(destination)); sourceCurrent();
      const resolved = path.join(parent, path.basename(destination));
      if (protectedDirectories.some(directory => inside(directory, resolved))) fail('legacy_patch_destination_inside_source');
      const parentStat = await fs.lstat(parent, { bigint: true }); sourceCurrent();
      if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) fail('legacy_patch_destination_changed');
      const parentIdentity = `${parentStat.dev}:${parentStat.ino}`;
      const directoryCurrent = () => {
        const actual = lstatSync(parent, { bigint: true });
        if (!actual.isDirectory() || actual.isSymbolicLink() || `${actual.dev}:${actual.ino}` !== parentIdentity) fail('legacy_patch_destination_changed');
      };
      directoryCurrent(); sourceCurrent();
      let existing: BigIntStats | undefined;
      try { existing = await fs.lstat(resolved, { bigint: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      sourceCurrent(); directoryCurrent();
      if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1n || existing.mode & 0o7000n
        || process.getuid && existing.uid !== BigInt(process.getuid()))) fail('legacy_patch_destination_unsupported');
      const file = await fs.open(resolved, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK
        | (existing ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
      let finalStamp: string;
      try {
        const opened = await file.stat({ bigint: true }); sourceCurrent(); directoryCurrent();
        if (!opened.isFile() || opened.nlink !== 1n || opened.mode & 0o7000n
          || process.getuid && opened.uid !== BigInt(process.getuid())) fail('legacy_patch_destination_unsupported');
        if (existing && stamp(opened) !== stamp(existing)) fail('legacy_patch_destination_changed');
        if (stamp(lstatSync(resolved, { bigint: true })) !== stamp(opened)) fail('legacy_patch_destination_changed');
        await file.truncate(0); sourceCurrent(); directoryCurrent();
        await file.writeFile(bytes); sourceCurrent();
        await file.sync(); sourceCurrent(); directoryCurrent();
        const saved = await file.stat({ bigint: true }); sourceCurrent();
        if (!saved.isFile() || saved.nlink !== 1n || saved.size !== BigInt(bytes.length)) fail('legacy_patch_save_unconfirmed');
        const read = Buffer.alloc(bytes.length + 1); let offset = 0;
        while (offset < read.length) { const part = await file.read(read, offset, read.length - offset, offset); sourceCurrent(); if (!part.bytesRead) break; offset += part.bytesRead; }
        if (offset !== bytes.length || hash(read.subarray(0, offset)) !== digest || stamp(await file.stat({ bigint: true })) !== stamp(saved)) fail('legacy_patch_save_unconfirmed');
        finalStamp = stamp(saved);
      } finally { await file.close(); }
      sourceCurrent(); directoryCurrent();
      const directory = await fs.open(parent, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try { const held = await directory.stat({ bigint: true }); if (!held.isDirectory() || `${held.dev}:${held.ino}` !== parentIdentity) fail('legacy_patch_destination_changed'); await directory.sync(); }
      finally { await directory.close(); }
      const assertSavedSync = () => {
        current(); directoryCurrent();
        if (stamp(lstatSync(resolved, { bigint: true })) !== finalStamp) fail('legacy_patch_saved_output_changed');
        current();
      };
      const assertBeforeEffectSync = () => { sourceCurrent(); assertSavedSync(); sourceCurrent(); };
      assertBeforeEffectSync();
      return { assertSavedSync, assertBeforeEffectSync };
    },
  };
}
