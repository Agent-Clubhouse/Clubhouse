/** Protected pre-effect inspection of one original registered worktree. No index refresh, filter, fetch, write or execution permit. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WorktreeStatus, GitLogEntry, GitStatusFile } from '../../shared/types';
import { readOnlyGit, ReadOnlyGitError } from './read-only-repository-changes';
import { readDeletePatchReviewSource } from './delete-patch-generator';

export interface PatchInspectionTarget {
  projectPath: string; agentId: string; root: string; base?: string; registration: string; branch?: string;
}
export interface PatchInspection {
  work: WorktreeStatus; head: string; sourceVersion: string;
  /** Private final synchronous source/ref witness, never a renderer assertion. */
  current(): void;
}
export class PatchInspectionError extends Error { constructor(readonly code: string) { super(code); } }
const fail = (code = 'patch_review_source_changed'): never => { throw new PatchInspectionError(code); };
const decode = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
/** Separate scope keeps raw source/index arrays out of the retained inspection lifetime. */
function inspectionCurrent(authority: () => void, source: () => void, refs: () => void): () => void {
  return () => { authority(); source(); refs(); authority(); };
}
type Entry = { mode: string; oid: string };
function entries(raw: string, tree: boolean): Map<string, Entry> {
  const result = new Map<string, Entry>();
  for (const value of raw.split('\0').filter(Boolean)) {
    const match = (tree ? /^(100644|100755) blob ([a-f0-9]{40})\t([\s\S]+)$/ : /^(100644|100755) ([a-f0-9]{40}) 0\t([\s\S]+)$/).exec(value);
    if (!match || result.has(match[3])) fail('patch_review_index_or_tree_unsupported');
    result.set(match[3], { mode: match[1], oid: match[2] });
  }
  return result;
}
function refsWitness(common: string): () => void {
  const stamps = new Map<string, string>();
  const stamp = (file: string) => {
    try {
      const s = fs.lstatSync(file, { bigint: true });
      if (s.isSymbolicLink() || !s.isDirectory() && !s.isFile() || s.isFile() && s.nlink !== 1n) fail('patch_review_refs_unsupported');
      return { value: `${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, directory: s.isDirectory() };
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { value: 'absent', directory: false }; throw error; }
  };
  const walk = (file: string, depth: number) => {
    if (depth > 32 || stamps.size >= 4096) fail('patch_review_refs_limit');
    const value = stamp(file); stamps.set(file, value.value);
    if (value.directory) for (const child of fs.readdirSync(file).sort()) walk(path.join(file, child), depth + 1);
  };
  walk(path.join(common, 'refs'), 0); walk(path.join(common, 'packed-refs'), 0);
  return () => { for (const [file, value] of stamps) if (stamp(file).value !== value) fail(); };
}

export async function inspectDeletePatchWorktree(input: Readonly<PatchInspectionTarget>, excluded: readonly string[], originalCurrent: () => void): Promise<PatchInspection> {
  const original = Object.freeze({ ...input }), branches = [...excluded], authority = originalCurrent;
  authority();
  if (!path.isAbsolute(original.projectPath) || !path.isAbsolute(original.root) || !original.agentId
    || original.base !== undefined && !/^[a-f0-9]{40}$/.test(original.base) || !/^[a-f0-9]{64}$/.test(original.registration)
    || branches.length > 8 || branches.some(branch => typeof branch !== 'string' || !branch || branch.includes('\0'))) fail('patch_review_original_target_invalid');
  const source = await readDeletePatchReviewSource(original.root, authority); authority();
  const refsCurrent = refsWitness(source.commonDir);
  const current = inspectionCurrent(authority, source.current, refsCurrent);
  const git = async (args: string[], bytes = 128 * 1024) => {
    current(); const value = await readOnlyGit(source.root, ['--no-replace-objects', ...args], bytes); current(); return decode(value);
  };
  const projectCommon = decode(await readOnlyGit(original.projectPath, ['--no-replace-objects', 'rev-parse', '--git-common-dir'], 16 * 1024)).trim(); current();
  if (fs.realpathSync(path.resolve(original.projectPath, projectCommon)) !== source.commonDir) fail('patch_review_wrong_registered_repository');
  if (original.base !== undefined) await git(['merge-base', '--is-ancestor', original.base, source.head]);
  let branch = '';
  try { branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], 16 * 1024)).trim(); }
  catch (error) { if (!(error instanceof ReadOnlyGitError) || error.code !== 1) throw error; current(); } // telemetry-exempt: detached HEAD is a known read outcome, never a guessed branch.
  if (original.branch !== undefined && original.branch !== branch) fail('patch_review_branch_changed');
  const tree = entries(await git(['ls-tree', '-rz', '--full-tree', source.head], 2 * 1024 ** 2), true), index = entries(source.entries, false);
  const working = new Map(source.files.map(file => [file.path, { mode: file.mode, oid: file.oid }]));
  const same = (a?: Entry, b?: Entry) => a?.mode === b?.mode && a?.oid === b?.oid;
  const dirty: GitStatusFile[] = [];
  for (const name of [...new Set([...tree.keys(), ...index.keys(), ...working.keys()])].sort()) {
    const staged = !same(tree.get(name), index.get(name));
    if (staged || !same(index.get(name), working.get(name))) dirty.push({ path: name, staged, status: !working.has(name) ? 'D' : !tree.has(name) ? 'A' : 'M' });
  }
  const remoteNames = (await git(['remote'], 32 * 1024)).trim(), hasRemote = !!remoteNames;
  const refRows = (await git(['for-each-ref', '--format=%(objectname)%00%(refname)', 'refs/heads', 'refs/remotes'], 2 * 1024 ** 2)).split('\n').filter(Boolean);
  const refs: Array<{ oid: string; name: string }> = [];
  for (const row of refRows) {
    const match = /^([a-f0-9]{40})\0(refs\/(?:heads|remotes)\/[^\0\r\n]+)$/.exec(row);
    if (!match) fail('patch_review_refs_unsupported'); refs.push({ oid: match[1], name: match[2] });
  }
  if (hasRemote && !refs.some(ref => ref.name.startsWith('refs/remotes/'))) fail('patch_review_remote_never_fetched');
  const removed = new Set([...branches, ...(original.branch ? [original.branch] : [])].map(value => `refs/heads/${value}`));
  const surviving = [...new Set(refs.filter(ref => hasRemote ? ref.name.startsWith('refs/remotes/') : !removed.has(ref.name) && ref.name.startsWith('refs/heads/')).map(ref => ref.oid))];
  const range = [source.head, ...(surviving.length ? ['--not', ...surviving] : [])];
  const count = Number((await git(['rev-list', '--count', ...range], 1024)).trim());
  if (!Number.isSafeInteger(count) || count < 0 || count > 128) fail('patch_review_commits_limit');
  const commits: GitLogEntry[] = [];
  if (count) {
    const fields = (await git(['log', '--format=%H%x00%h%x00%s%x00%an%x00%ai%x00', ...range], 32 * 1024)).split('\0');
    if (fields.pop()?.trim() || fields.length !== count * 5) fail('patch_review_commits_unsupported');
    for (let i = 0; i < fields.length; i += 5) {
      const hash = fields[i].trim(); if (!/^[a-f0-9]{40}$/.test(hash)) fail('patch_review_commits_unsupported');
      commits.push({ hash, shortHash: fields[i + 1], subject: fields[i + 2], author: fields[i + 3], date: fields[i + 4] });
    }
  }
  current();
  const work: WorktreeStatus = { isValid: true, branch, uncommittedFiles: dirty, unpushedCommits: commits, hasRemote };
  if (Buffer.byteLength(JSON.stringify(work)) > 32 * 1024) fail('patch_review_work_limit');
  return { work, head: source.head, sourceVersion: source.version, current };
}
