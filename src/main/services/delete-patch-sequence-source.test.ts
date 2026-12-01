/** Actual source/index/ref reads in disposable Git repositories. No worktree removal or native lifecycle call. */
import * as fs from 'node:fs/promises';
import * as syncFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readDeletePatchReviewSource } from './delete-patch-generator';
import { inspectDeletePatchWorktree } from './delete-patch-worktree-read';
import { captureOriginalPatchSourceSequence, type OriginalSequenceSource } from './delete-patch-sequence-source';
import type { PatchRemovalProgressReceipt } from './delete-patch-removal';
import { captureOriginalSequenceRefs } from './delete-patch-sequence-refs';
vi.mock('node:fs', async original => { const actual = await original<typeof import('node:fs')>(); return { ...actual, lstatSync: vi.fn(actual.lstatSync), readSync: vi.fn(actual.readSync) }; });
const nativeIt = process.platform === 'win32' ? it.skip : it;
const execute = promisify(execFile);
async function git(root: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|DYLD_|LD_)/i.test(key)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: os.devNull, GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' });
  return (await execute('git', ['-c', `core.hooksPath=${os.devNull}`, ...args], { cwd: root, env })).stdout.trim();
}
let root: string, project: string, helper: string, parent: string, base: string, allowed: boolean;
let handles: Array<Awaited<ReturnType<typeof captureOriginalPatchSourceSequence>>>;
const current = () => { if (!allowed) throw new Error('original_authority_retired'); };
const original = (id: string, worktree: string) => ({ projectPath: project, agentId: id, createdAt: `original-${id}`, path: worktree,
  branch: id, head: base, registration: (id === 'parent' ? 'a' : 'b').repeat(64) });
async function sources(helperBranch = 'helper'): Promise<OriginalSequenceSource[]> {
  const result: OriginalSequenceSource[] = [];
  for (const [id, worktree] of [['parent', parent], ['helper', helper]]) {
    const target = { ...original(id, worktree), branch: id === 'helper' ? helperBranch : id }, review = await inspectDeletePatchWorktree({ projectPath: project, agentId: id, root: worktree, registration: target.registration, base, branch: target.branch }, ['parent', helperBranch], current);
    result.push({ original: target, sourceVersion: review.sourceVersion, assertReviewCurrent: review.current });
  }
  return result;
}
const receipt = (target: OriginalSequenceSource, branch: 'removed' | 'kept' = 'removed'): PatchRemovalProgressReceipt => ({ original: structuredClone(target.original),
  removal: { state: 'observed', gone: true, effects: ['git'] }, membership: 'pending', acknowledged: [], branch: { status: branch } });
async function capture(input?: OriginalSequenceSource[]) {
  const values = input ?? await sources(); let frame: readonly PatchRemovalProgressReceipt[] = [];
  const retained = await captureOriginalPatchSourceSequence(values, current, () => frame); handles.push(retained);
  // This fixture owns one private observation feed. The production source guard never accepts receipt bodies on an effect call.
  const handle = { dispose: retained.dispose,
    assertBeforeEffect: (next: Readonly<OriginalSequenceSource['original']>, reports: readonly PatchRemovalProgressReceipt[] = []) => { frame = structuredClone(reports); retained.assertBeforeEffect(next); },
    assertRemaining: (reports: readonly PatchRemovalProgressReceipt[] = []) => { frame = structuredClone(reports); retained.assertRemaining(); } };
  return { handle, values };
}
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-original-sequence-')); project = path.join(root, 'repo'); parent = path.join(root, 'parent'); helper = path.join(root, 'helper');
  await fs.mkdir(project); await git(project, 'init', '-b', 'main'); await fs.writeFile(path.join(project, 'tracked.txt'), 'original\n');
  await git(project, 'add', 'tracked.txt'); await git(project, 'commit', '-m', 'original'); base = await git(project, 'rev-parse', 'HEAD');
  await git(project, 'worktree', 'add', '-b', 'parent', parent, base); await git(project, 'worktree', 'add', '-b', 'helper', helper, base);
  await fs.writeFile(path.join(parent, 'tracked.txt'), 'parent draft\n'); await fs.writeFile(path.join(helper, 'tracked.txt'), 'helper draft\n');
  allowed = true; handles = [];
});
afterEach(async () => { for (const handle of handles) handle.dispose(); await fs.rm(root, { recursive: true, force: true }); });

nativeIt.each(['loose', 'packed', 'mixed'] as const)('allows only the observed helper ref removal while retaining original parent source/index (%s)', async kind => {
  if (kind !== 'loose') await git(project, 'pack-refs', '--all');
  if (kind === 'mixed') {
    await fs.writeFile(path.join(project, 'tracked.txt'), 'new unrelated main state\n'); await git(project, 'add', 'tracked.txt'); await git(project, 'commit', '-m', 'main advanced');
    const main = await git(project, 'rev-parse', 'HEAD'); await git(project, 'update-ref', 'refs/heads/helper', main); await git(project, 'update-ref', 'refs/heads/helper', base);
  }
  const { handle, values } = await capture(), index = path.resolve(parent, await git(parent, 'rev-parse', '--git-path', 'index')), bytes = await fs.readFile(index);
  handle.assertBeforeEffect(values[1].original, []);
  // Fixture mutation only: emulate the ref part of an observed removal. The helper worktree itself stays on disk.
  await git(project, 'update-ref', '-d', 'refs/heads/helper');
  const reports = [receipt(values[1])]; handle.assertRemaining(reports); handle.assertBeforeEffect(values[0].original, reports);
  expect(await fs.readFile(index)).toEqual(bytes); expect(await fs.readFile(path.join(parent, 'tracked.txt'), 'utf8')).toBe('parent draft\n');
  expect(() => handle.assertBeforeEffect(values[1].original, reports)).toThrow('patch_sequence_original_source_changed');
});
nativeIt('keeps the ordinary pre-effect source version strict after an explained common Git change', async () => {
  await git(project, 'pack-refs', '--all'); const before = await readDeletePatchReviewSource(parent, current), { handle, values } = await capture();
  await git(project, 'update-ref', '-d', 'refs/heads/helper');
  expect(() => before.current()).toThrow(); handle.assertBeforeEffect(values[0].original, [receipt(values[1])]);
});
nativeIt('accepts an observed helper with a kept branch without dropping its original ref', async () => {
  const { handle, values } = await capture(); await fs.utimes(path.join(project, '.git'), new Date(), new Date());
  handle.assertBeforeEffect(values[0].original, [receipt(values[1], 'kept')]);
});
nativeIt.each(['unreported', 'kept', 'wrong-original', 'partial'] as const)('refuses %s ref removal evidence before the next target effect', async kind => {
  const { handle, values } = await capture(); await git(project, 'update-ref', '-d', 'refs/heads/helper');
  const report = receipt(values[1], kind === 'kept' ? 'kept' : 'removed');
  if (kind === 'wrong-original') report.original.createdAt = 'replacement';
  if (kind === 'partial') report.removal = { state: 'partial', gone: null, effects: ['git'] };
  expect(() => handle.assertBeforeEffect(values[0].original, kind === 'unreported' ? [] : [report])).toThrow();
});
nativeIt.each(['working', 'index', 'head', 'new-ref', 'rewritten-ref', 'namespace', 'authority'] as const)('refuses original %s drift even after a legitimate owned transition', async kind => {
  await git(project, 'pack-refs', '--all'); const { handle, values } = await capture(); await git(project, 'update-ref', '-d', 'refs/heads/helper');
  const reports = [receipt(values[1])]; handle.assertBeforeEffect(values[0].original, reports);
  if (kind === 'working') await fs.writeFile(path.join(parent, 'tracked.txt'), 'changed after review\n');
  if (kind === 'index') await git(parent, 'add', 'tracked.txt');
  if (kind === 'head') { await git(parent, 'add', 'tracked.txt'); await git(parent, 'commit', '-m', 'changed after review'); }
  if (kind === 'new-ref') await git(project, 'branch', 'unreviewed', base);
  if (kind === 'rewritten-ref') await fs.writeFile(path.join(project, '.git/packed-refs'), (await fs.readFile(path.join(project, '.git/packed-refs'), 'utf8')).replace(base + ' refs/heads/main', '0'.repeat(40) + ' refs/heads/main'));
  if (kind === 'namespace') { await fs.rename(parent, parent + '-retired'); await fs.mkdir(parent); }
  if (kind === 'authority') allowed = false;
  expect(() => handle.assertBeforeEffect(values[0].original, reports)).toThrow();
  allowed = true; expect(() => handle.assertBeforeEffect(values[0].original, reports)).toThrow();
});
nativeIt('refuses restoration of a deleted original branch instead of adopting a fresh ref with the same value', async () => {
  const { handle, values } = await capture(); await git(project, 'update-ref', '-d', 'refs/heads/helper'); const reports = [receipt(values[1])];
  handle.assertBeforeEffect(values[0].original, reports); await git(project, 'update-ref', 'refs/heads/helper', base);
  expect(() => handle.assertBeforeEffect(values[0].original, reports)).toThrow();
});
nativeIt('cannot drop prior observations or replay a target after any terminal native outcome', async () => {
  const { handle, values } = await capture(); const reported = receipt(values[1], 'kept');
  handle.assertBeforeEffect(values[0].original, [reported]); expect(() => handle.assertBeforeEffect(values[0].original, [])).toThrow();
  const fresh = await capture(), refused = receipt(fresh.values[1]); refused.removal = { state: 'refused', gone: false, effects: [] }; delete refused.branch;
  expect(() => fresh.handle.assertBeforeEffect(fresh.values[0].original, [refused])).toThrow();
});
nativeIt.each(['lock', 'linked'] as const)('refuses %s ref controls before capture without touching source bytes', async kind => {
  const values = await sources();
  if (kind === 'lock') await fs.writeFile(path.join(project, '.git/packed-refs.lock'), 'fixture');
  else { await fs.unlink(path.join(project, '.git/refs/heads/main')); await fs.symlink(path.join(project, '.git/refs/heads/helper'), path.join(project, '.git/refs/heads/main')); }
  await expect(captureOriginalPatchSourceSequence(values, current, () => [])).rejects.toThrow();
  expect(await fs.readFile(path.join(parent, 'tracked.txt'), 'utf8')).toBe('parent draft\n');
});
nativeIt('refuses a source version changed before sequence capture and disposes completed guards', async () => {
  const values = await sources(); await fs.writeFile(path.join(parent, 'tracked.txt'), 'new draft\n');
  await expect(captureOriginalPatchSourceSequence(values, current, () => [])).rejects.toThrow();
  const fresh = await capture(); fresh.handle.dispose(); expect(() => fresh.handle.assertRemaining([])).toThrow();
});
nativeIt.each(['loose', 'packed'] as const)('permits only the reviewed nested helper ref and pruned empty namespace (%s)', async kind => {
  await git(project, 'branch', '-m', 'helper', 'helpers/leaf'); if (kind === 'packed') await git(project, 'pack-refs', '--all');
  const { handle, values } = await capture(await sources('helpers/leaf'));
  await git(project, 'update-ref', '-d', 'refs/heads/helpers/leaf');
  handle.assertBeforeEffect(values[0].original, [receipt(values[1])]);
});
nativeIt('does not adopt a global ref change that leaves the raw source version unchanged', async () => {
  const values = await sources(); await git(project, 'tag', 'after-original-review', base);
  expect((await readDeletePatchReviewSource(parent, current)).version).toBe(values[0].sourceVersion);
  await expect(captureOriginalPatchSourceSequence(values, current, () => [])).rejects.toThrow();
});
nativeIt.each(['branch', 'registered-repository', 'async-review-guard'] as const)('refuses a mismatched original %s at capture', async kind => {
  const values = await sources();
  if (kind === 'branch') Object.assign(values[0].original, { branch: 'another-branch-with-the-same-head' });
  if (kind === 'registered-repository') {
    const wrong = path.join(root, 'wrong-registered-root'); await fs.mkdir(wrong); await git(wrong, 'init', '-b', 'main'); Object.assign(values[0].original, { projectPath: wrong });
  }
  if (kind === 'async-review-guard') values[0].assertReviewCurrent = async () => {};
  await expect(captureOriginalPatchSourceSequence(values, current, () => [])).rejects.toThrow();
});
nativeIt('captures original values before await and cannot adopt a caller-mutated target later', async () => {
  const values = await sources(), retained = structuredClone(values[0].original), pending = captureOriginalPatchSourceSequence(values, current, () => []);
  Object.assign(values[0].original, { path: helper, createdAt: 'replacement' });
  const handle = await pending; handles.push(handle); handle.assertBeforeEffect(retained);
  expect(() => handle.assertBeforeEffect(values[0].original)).toThrow();
});
nativeIt('pins an accepted ancestor alias to its original canonical root and permanently rejects redirection', async () => {
  const alias = path.join(root, 'ancestor-alias'); await fs.symlink(root, alias, 'dir');
  const values = await sources(); Object.assign(values[0].original, { path: path.join(alias, 'parent') });
  const { handle } = await capture(values); handle.assertBeforeEffect(values[0].original, []);
  const other = path.join(root, 'new-namespace'); await fs.mkdir(other); await fs.unlink(alias); await fs.symlink(other, alias, 'dir');
  expect(() => handle.assertBeforeEffect(values[0].original, [])).toThrow();
  await fs.unlink(alias); await fs.symlink(root, alias, 'dir'); expect(() => handle.assertBeforeEffect(values[0].original, [])).toThrow();
});
nativeIt('refuses two different original names for the same canonical worktree before effects', async () => {
  const alias = path.join(root, 'ancestor-alias'); await fs.symlink(root, alias, 'dir');
  const first = (await sources())[0], duplicate = { original: { ...first.original, agentId: 'different-agent', createdAt: 'different-row', path: path.join(alias, 'parent'), registration: 'c'.repeat(64) },
    sourceVersion: first.sourceVersion, assertReviewCurrent: first.assertReviewCurrent };
  await expect(captureOriginalPatchSourceSequence([first, duplicate], current, () => [])).rejects.toThrow('patch_sequence_original_source_changed');
});
nativeIt('does not use another repository’s observed removal to relax the original parent Git namespace', async () => {
  const other = path.join(root, 'other-repo'), otherWorktree = path.join(root, 'other-worktree'); await fs.mkdir(other);
  await git(other, 'init', '-b', 'main'); await fs.writeFile(path.join(other, 'tracked.txt'), 'other original\n'); await git(other, 'add', 'tracked.txt'); await git(other, 'commit', '-m', 'other original');
  const head = await git(other, 'rev-parse', 'HEAD'); await git(other, 'worktree', 'add', '-b', 'other-helper', otherWorktree, head);
  const originalHelper = { ...original('other-helper', otherWorktree), projectPath: other, head };
  const review = await inspectDeletePatchWorktree({ projectPath: other, agentId: 'other-helper', root: otherWorktree, registration: originalHelper.registration, base: head, branch: 'other-helper' }, ['other-helper'], current);
  const values = [(await sources())[0], { original: originalHelper, sourceVersion: review.sourceVersion, assertReviewCurrent: review.current }];
  const { handle } = await capture(values); await git(other, 'update-ref', '-d', 'refs/heads/other-helper');
  const reports = [receipt(values[1])]; handle.assertBeforeEffect(values[0].original, reports);
  await fs.utimes(path.join(project, '.git'), new Date(), new Date()); expect(() => handle.assertBeforeEffect(values[0].original, reports)).toThrow();
});
nativeIt('checks the retained whole-review guard at capture boundaries without rescanning it for every file', async () => {
  const count = 64; await Promise.all(Array.from({ length: count }, (_, index) => fs.writeFile(path.join(parent, `fixture-${index}.txt`), 'fixture\n')));
  const values = await sources(), originalGuard = values[0].assertReviewCurrent, guarded = vi.fn(originalGuard); values[0].assertReviewCurrent = guarded;
  const { handle } = await capture(values); handle.assertBeforeEffect(values[0].original, []);
  expect(guarded).toHaveBeenCalled(); expect(guarded.mock.calls.length).toBeLessThan(count);
});
nativeIt('refuses to create a fresh source sequence after any observation on the original intent', async () => {
  const values = await sources();
  await expect(captureOriginalPatchSourceSequence(values, current, () => [receipt(values[1], 'kept')])).rejects.toThrow('patch_sequence_original_source_changed');
  expect(await fs.readFile(path.join(parent, 'tracked.txt'), 'utf8')).toBe('parent draft\n');
});
nativeIt('refuses a packed-ref lookup failure after descriptor read instead of treating it as known absence', async () => {
  const common = path.join(project, '.git'), packed = path.join(common, 'packed-refs'), real = await vi.importActual<typeof import('node:fs')>('node:fs');
  await fs.writeFile(packed, `# pack-refs with: sorted \n${base} refs/heads/helper\n`, { mode: 0o600 });
  await fs.unlink(path.join(common, 'refs/heads/helper'));
  const refs = captureOriginalSequenceRefs(common);
  await fs.writeFile(packed, '# pack-refs with: sorted \n'); // Inert fixture projection of the one permitted deletion.
  const inode = (await fs.stat(packed)).ino; let readPacked = false;
  vi.mocked(syncFs.readSync).mockImplementation((...args: Parameters<typeof syncFs.readSync>) => {
    const count = Reflect.apply(real.readSync, undefined, args) as number;
    if (count && real.fstatSync(args[0]).ino === inode) readPacked = true;
    return count;
  });
  vi.mocked(syncFs.lstatSync).mockImplementation((...args: Parameters<typeof syncFs.lstatSync>) => {
    if (String(args[0]) === packed && readPacked) throw Object.assign(new Error('inert transient lookup failure'), { code: 'ENOENT' });
    return Reflect.apply(real.lstatSync, undefined, args);
  });
  try { expect(() => refs.current(new Set(['refs/heads/helper']))).toThrow(); expect(readPacked).toBe(true); }
  finally { vi.mocked(syncFs.readSync).mockImplementation(real.readSync); vi.mocked(syncFs.lstatSync).mockImplementation(real.lstatSync); refs.clear(); }
});
