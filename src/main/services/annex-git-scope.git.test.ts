import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';
import * as gitRead from './annex-git-read';
import * as gitService from './git-service';
import { buildAgentDetails } from './mobile-agents';
import { readOnlyRepositoryChanges, readOnlyRepositoryScope } from './read-only-repository-changes';

const ROOT_MARKER = 'ROOT-ONLY-FIXTURE-LINE';
const SIBLING_MARKER = 'SIBLING-SUB2-FIXTURE-LINE';
const OUTSIDE_MARKER = 'OUTSIDE-DIR-FIXTURE-LINE';

describe('git reads scoped to a project folder (#4709)', () => {
  let tmpRoot: string;
  let repo: string;
  let sub: string;
  let sub2: string;
  let subAlias: string;
  let outside: string;
  let linkedWt: string;
  let rootCommit: string;
  let mixedCommit: string;
  let branchStart: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();

  beforeAll(async () => {
    tmpRoot = await realpath(await mkdtemp(join(tmpdir(), 'annex-git-scope-')));
    repo = join(tmpRoot, 'repo');
    sub = join(repo, 'sub');
    sub2 = join(repo, 'sub2');
    subAlias = join(tmpRoot, 'sub-alias');
    outside = join(tmpRoot, 'outside');
    linkedWt = join(tmpRoot, 'linked-wt');

    await mkdir(join(sub, 'deep'), { recursive: true });
    await mkdir(sub2, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'other.txt'), `${OUTSIDE_MARKER}\n`);

    git(repo, 'init', '-b', 'main', '.');
    await writeFile(join(repo, 'root-only.txt'), `${ROOT_MARKER} v1\n`);
    await writeFile(join(repo, 'same.txt'), 'root same v1\n');
    await writeFile(join(sub, 'same.txt'), 'sub same v1\n');
    await writeFile(join(sub, 'nested.txt'), 'nested v1\n');
    await writeFile(join(sub2, 'sibling.txt'), `${SIBLING_MARKER} v1\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'initial fixture');
    branchStart = git(repo, 'rev-parse', 'HEAD');

    // Create a feature branch so branch-changes / branch-log compare against main.
    git(repo, 'checkout', '-b', 'feature/scope');

    // Commit touching ONLY root and sub2 (outside sub).
    await writeFile(join(repo, 'root-only.txt'), `${ROOT_MARKER} v2\n`);
    await writeFile(join(sub2, 'sibling.txt'), `${SIBLING_MARKER} v2\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'root and sibling only');
    rootCommit = git(repo, 'rev-parse', 'HEAD');

    // Commit touching root, sub2, and sub.
    await writeFile(join(repo, 'root-only.txt'), `${ROOT_MARKER} v3\n`);
    await writeFile(join(sub2, 'sibling.txt'), `${SIBLING_MARKER} v3\n`);
    await writeFile(join(sub, 'nested.txt'), 'nested v2\n');
    await writeFile(join(sub, 'same.txt'), 'sub same v2\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'mixed commit touching sub');
    mixedCommit = git(repo, 'rev-parse', 'HEAD');

    // Working-tree modifications across root, sub, and sub2.
    await writeFile(join(repo, 'root-only.txt'), `${ROOT_MARKER} working\n`);
    await writeFile(join(repo, 'same.txt'), 'root same working\n');
    await writeFile(join(sub, 'same.txt'), 'sub same working\n');
    await writeFile(join(sub, 'nested.txt'), 'nested working\n');
    await writeFile(join(sub, 'untracked.txt'), 'untracked inside sub\n');
    await writeFile(join(sub2, 'sibling.txt'), `${SIBLING_MARKER} working\n`);
    await writeFile(join(repo, 'root-untracked.txt'), `${ROOT_MARKER} untracked\n`);

    if (process.platform !== 'win32') {
      await symlink(sub, subAlias, 'dir');
      await symlink(join(outside, 'other.txt'), join(sub, 'link-outside.txt'), 'file');
      await symlink(join(repo, 'root-only.txt'), join(sub, 'link-root.txt'), 'file');
      await symlink(join(sub, 'nested.txt'), join(sub, 'link-inside.txt'), 'file');
    }

    // Linked worktree created from the repo (checks out the full repo tree, like agent worktrees).
    git(repo, 'worktree', 'add', '-q', '-b', 'agent/work', linkedWt, branchStart);
    await writeFile(join(linkedWt, 'root-only.txt'), `${ROOT_MARKER} wt\n`);
    await writeFile(join(linkedWt, 'sub2', 'sibling.txt'), `${SIBLING_MARKER} wt\n`);
    await writeFile(join(linkedWt, 'sub', 'nested.txt'), 'nested wt\n');
    await writeFile(join(linkedWt, 'sub', 'wt-new.txt'), 'new in wt sub\n');
    git(linkedWt, 'add', '-A');
    git(linkedWt, 'commit', '-m', 'wt changes across repo');
    await writeFile(join(linkedWt, 'sub', 'nested.txt'), 'nested wt dirty\n');
    await writeFile(join(linkedWt, 'root-only.txt'), `${ROOT_MARKER} wt dirty\n`);
  }, 60_000);

  afterAll(async () => {
    if (process.platform !== 'win32') {
      await rm(subAlias, { force: true });
      await rm(join(sub, 'link-outside.txt'), { force: true });
      await rm(join(sub, 'link-root.txt'), { force: true });
      await rm(join(sub, 'link-inside.txt'), { force: true });
    }
    await removeTestTempDir(tmpRoot);
  });

  it('normalizes paths and enforces strict prefix containment separately', async () => {
    const scope = await gitRead.resolveGitScope(sub);
    expect(scope).toEqual({ cwdReal: sub, topReal: repo, prefix: 'sub' });

    if (process.platform !== 'win32') {
      const aliasScope = await gitRead.resolveGitScope(subAlias);
      expect(aliasScope).toEqual({ cwdReal: sub, topReal: repo, prefix: 'sub' });
    }

    const rootScope = await gitRead.resolveGitScope(repo);
    expect(rootScope).toEqual({ cwdReal: repo, topReal: repo, prefix: '' });

    if (!('topReal' in scope)) throw new Error('expected scope');

    // Canonical repo-relative normalization
    expect(gitRead.normalizeRepoPath('sub/nested.txt', scope, 'repo')).toEqual({ repoRel: 'sub/nested.txt' });
    expect(gitRead.normalizeRepoPath('nested.txt', scope, 'cwd')).toEqual({ repoRel: 'sub/nested.txt' });
    expect(gitRead.normalizeRepoPath('same.txt', scope, 'cwd')).toEqual({ repoRel: 'sub/same.txt' });
    expect(gitRead.normalizeRepoPath('same.txt', scope, 'repo')).toEqual({ repoRel: 'same.txt' });

    // Rejected invalid and traversal shapes
    for (const bad of ['', '/etc/hosts', 'a\\b.txt', 'a\0b.txt', '-flag', ':0:sub/nested.txt', 'sub//nested.txt', 'sub/']) {
      expect(gitRead.normalizeRepoPath(bad, scope, 'repo'), bad).toMatchObject({ status: 400, body: { error: 'invalid_path' } });
    }
    for (const bad of ['.', '..', 'sub/./nested.txt', 'sub/../root-only.txt', '.git/config', 'sub/.git/HEAD']) {
      expect(gitRead.normalizeRepoPath(bad, scope, 'repo'), bad).toMatchObject({ status: 403, body: { error: 'path_traversal' } });
    }

    // Strict prefix boundary: sub/ passes, sub2/ and root-only.txt and bare sub fail
    expect(gitRead.assertWithinScope('sub/nested.txt', scope)).toEqual({ cwdRel: 'nested.txt' });
    for (const outsidePath of ['root-only.txt', 'same.txt', 'sub', 'sub2/sibling.txt']) {
      expect(gitRead.assertWithinScope(outsidePath, scope), outsidePath).toEqual({ status: 403, body: { error: 'path_traversal' } });
    }
  });

  it('carries the owning subfolder project prefix onto a linked agent worktree', async () => {
    const wtScope = await gitRead.resolveGitScope(linkedWt, sub);
    expect(wtScope).toEqual({ cwdReal: join(linkedWt, 'sub'), topReal: linkedWt, prefix: 'sub' });

    // A worktree of a root project remains unscoped.
    const rootWtScope = await gitRead.resolveGitScope(linkedWt, repo);
    expect(rootWtScope).toEqual({ cwdReal: linkedWt, topReal: linkedWt, prefix: '' });
  });

  it('resolves the #4709 status path (sub/nested.txt) working copy both remotely and locally', async () => {
    // Remote diff with default repo-relative pathScope
    const remoteDiff = await gitRead.readDiff(sub, 'sub/nested.txt', false);
    expect(remoteDiff).toEqual({ status: 200, body: { original: 'nested v2\n', modified: 'nested working\n' } });

    // Local diff without base (repo-relative status path)
    const localDiff = await gitService.getFileDiff(sub, 'sub/nested.txt', false);
    expect(localDiff).toEqual({ original: 'nested v2\n', modified: 'nested working\n' });

    // Local diff still allows reading root-only.txt (local reads are not narrowed)
    const localRoot = await gitService.getFileDiff(sub, 'root-only.txt', false);
    expect(localRoot).toEqual({ original: `${ROOT_MARKER} v3\n`, modified: `${ROOT_MARKER} working\n` });

    // Local diff with explicit cwd pathScope reads sub/same.txt on both sides
    const localCwdSame = await gitService.getFileDiff(sub, 'same.txt', false, undefined, undefined, 'cwd');
    expect(localCwdSame).toEqual({ original: 'sub same v2\n', modified: 'sub same working\n' });
  });

  it('keeps same.txt distinct between root and sub and refuses outside paths in annex-git-read', async () => {
    // Repo-relative same.txt is at repo root, so a sub project refuses it.
    expect(await gitRead.readDiff(sub, 'same.txt', false, 'repo')).toEqual({ status: 403, body: { error: 'path_traversal' } });
    // Repo-relative sub/same.txt reads sub/same.txt.
    expect(await gitRead.readDiff(sub, 'sub/same.txt', false, 'repo')).toEqual({
      status: 200,
      body: { original: 'sub same v2\n', modified: 'sub same working\n' },
    });
    // Cwd-relative same.txt resolves to sub/same.txt.
    expect(await gitRead.readDiff(sub, 'same.txt', false, 'cwd')).toEqual({
      status: 200,
      body: { original: 'sub same v2\n', modified: 'sub same working\n' },
    });
    // Diff with base defaults to cwd-relative.
    expect(await gitRead.readDiffSinceCommit(sub, 'same.txt', false, branchStart)).toEqual({
      status: 200,
      body: { original: 'sub same v1\n', modified: 'sub same working\n', base: branchStart },
    });

    // Root-only and sibling sub2 files are refused with no bytes.
    for (const file of ['root-only.txt', 'sub2/sibling.txt']) {
      for (const reply of [
        await gitRead.readDiff(sub, file, false, 'repo'),
        await gitRead.readCommitDiff(sub, mixedCommit, file),
        await gitRead.readBranchFilePatch(sub, file),
      ]) {
        expect(reply).toEqual({ status: 403, body: { error: 'path_traversal' } });
        const serialized = JSON.stringify(reply);
        expect(serialized).not.toContain(ROOT_MARKER);
        expect(serialized).not.toContain(SIBLING_MARKER);
      }
    }
  });

  it.skipIf(process.platform === 'win32')('refuses out-of-folder untracked symlinks in branch-file-patch without returning their target string', async () => {
    for (const linkName of ['sub/link-outside.txt', 'sub/link-root.txt']) {
      const reply = await gitRead.readBranchFilePatch(sub, linkName);
      expect(reply, linkName).toEqual({ status: 403, body: { error: 'path_traversal' } });
      const text = JSON.stringify(reply);
      expect(text).not.toContain(OUTSIDE_MARKER);
      expect(text).not.toContain(ROOT_MARKER);
      expect(text).not.toContain('outside');
      expect(text).not.toContain('root-only.txt');
    }

    // Untracked regular file inside sub is read via pinned worktree read.
    const regular = await gitRead.readBranchFilePatch(sub, 'sub/untracked.txt');
    expect(regular).toEqual({ status: 200, body: { newText: 'untracked inside sub\n' } });
  });

  it('scopes listings (info, log, show-commit, diff-numstat, branch-changes, branch-log) to sub and worktree prefix', async () => {
    const targets: Array<[string, string | undefined]> = [
      [sub, undefined],
      ...(process.platform !== 'win32' ? [[subAlias, undefined] as [string, string | undefined]] : []),
    ];

    for (const [cwd, owningProject] of targets) {
      const info = await gitRead.readInfo(cwd, owningProject);
      expect(info.status).toBe(200);
      const statusPaths = (info.body as { status: Array<{ path: string }> }).status.map((s) => s.path);
      expect(statusPaths).toEqual(expect.arrayContaining(['sub/nested.txt', 'sub/same.txt', 'sub/untracked.txt']));
      expect(statusPaths.every((p) => p.startsWith('sub/'))).toBe(true);

      const log = await gitRead.readLog(cwd, 20, 0, owningProject);
      expect(log.status).toBe(200);
      const logSubjects = (log.body as Array<{ subject: string }>).map((e) => e.subject);
      expect(logSubjects).toContain('mixed commit touching sub');
      expect(logSubjects).not.toContain('root and sibling only');

      const showMixed = await gitRead.readShowCommit(cwd, mixedCommit, owningProject);
      expect(showMixed.status).toBe(200);
      const mixedPaths = (showMixed.body as { files: Array<{ path: string }> }).files.map((f) => f.path);
      expect(mixedPaths).toEqual(expect.arrayContaining(['sub/nested.txt', 'sub/same.txt']));
      expect(mixedPaths.every((p) => p.startsWith('sub/'))).toBe(true);

      const showRootOnly = await gitRead.readShowCommit(cwd, rootCommit, owningProject);
      expect(showRootOnly).toEqual({ status: 200, body: { hash: rootCommit, files: [] } });

      const numstat = await gitRead.readNumstat(cwd, branchStart, owningProject);
      expect(numstat.status).toBe(200);
      const numstatPaths = (numstat.body as { entries: Array<{ path: string }> }).entries.map((e) => e.path);
      expect(numstatPaths).toEqual(expect.arrayContaining(['sub/nested.txt', 'sub/same.txt', 'sub/untracked.txt']));
      expect(numstatPaths.every((p) => p.startsWith('sub/'))).toBe(true);

      const branchChanges = await gitRead.readBranchChanges(cwd, 'main', true, owningProject);
      expect(branchChanges.status).toBe(200);
      const bc = branchChanges.body as { files: Array<{ path: string }>; ahead?: number; uncommitted?: number };
      expect(bc.files.every((f) => f.path.startsWith('sub/'))).toBe(true);
      expect(bc.files.map((f) => f.path)).toEqual(expect.arrayContaining(['sub/nested.txt', 'sub/same.txt']));

      const branchLog = await gitRead.readBranchLog(cwd, 'main', owningProject);
      expect(branchLog.status).toBe(200);
      expect((branchLog.body as Array<{ subject: string }>).map((e) => e.subject)).toEqual(['mixed commit touching sub']);
    }

    // Linked worktree owned by subfolder project `sub` stays confined to `sub/`.
    const wtBranch = await gitRead.readBranchChanges(linkedWt, 'main', true, sub);
    expect(wtBranch.status).toBe(200);
    const wtFiles = (wtBranch.body as { files: Array<{ path: string }> }).files.map((f) => f.path);
    expect(wtFiles).toEqual(['sub/nested.txt', 'sub/wt-new.txt']);
    expect(await gitRead.readDiff(linkedWt, 'root-only.txt', false, 'repo', sub)).toEqual({ status: 403, body: { error: 'path_traversal' } });
    expect(await gitRead.readDiff(linkedWt, 'sub2/sibling.txt', false, 'repo', sub)).toEqual({ status: 403, body: { error: 'path_traversal' } });
    expect(await gitRead.readDiff(linkedWt, 'sub/nested.txt', false, 'repo', sub)).toEqual({
      status: 200,
      body: { original: 'nested wt\n', modified: 'nested wt dirty\n' },
    });
  });

  it('scopes readOnlyRepositoryChanges and buildAgentDetails to the project prefix', async () => {
    const subScope = await readOnlyRepositoryScope(sub, sub);
    expect(subScope).toEqual({ root: repo, prefix: 'sub' });

    const wtScope = await readOnlyRepositoryScope(linkedWt, sub);
    expect(wtScope).toEqual({ root: linkedWt, prefix: 'sub' });

    const changes = await readOnlyRepositoryChanges(
      { root: repo, from: branchStart, identity: 'scope-test', prefix: 'sub' },
      { scope: 'branch' },
    );
    const paths = changes.files.map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining(['sub/nested.txt', 'sub/same.txt', 'sub/untracked.txt']));
    expect(paths.every((p) => p.startsWith('sub/'))).toBe(true);
    expect(JSON.stringify(changes)).not.toContain(ROOT_MARKER);
    expect(JSON.stringify(changes)).not.toContain(SIBLING_MARKER);

    // Agent details for a subfolder project (and its worktree) count only files inside sub/.
    const details = await buildAgentDetails(
      { id: 'p-sub', path: sub },
      { id: 'a1', name: 'agent', color: 'indigo', createdAt: '2026-01-01', worktreePath: linkedWt } as any,
    );
    expect(details.changes).toMatchObject({ available: true, files: 2 });

    // Root project details count all changed files across the repo (unchanged).
    const rootDetails = await buildAgentDetails(
      { id: 'p-root', path: repo },
      { id: 'a2', name: 'agent', color: 'indigo', createdAt: '2026-01-01', worktreePath: linkedWt } as any,
    );
    expect(rootDetails.changes).toMatchObject({ available: true, files: 4 });
  });

  it('keeps root-project remote reads unchanged', async () => {
    const info = await gitRead.readInfo(repo);
    expect(info.status).toBe(200);
    const statusPaths = (info.body as { status: Array<{ path: string }> }).status.map((s) => s.path);
    expect(statusPaths).toEqual(expect.arrayContaining(['root-only.txt', 'same.txt', 'sub/nested.txt', 'sub2/sibling.txt']));

    const rootDiff = await gitRead.readDiff(repo, 'root-only.txt', false, 'repo');
    expect(rootDiff).toEqual({ status: 200, body: { original: `${ROOT_MARKER} v3\n`, modified: `${ROOT_MARKER} working\n` } });

    const rootSame = await gitRead.readDiff(repo, 'same.txt', false, 'repo');
    expect(rootSame).toEqual({ status: 200, body: { original: 'root same v1\n', modified: 'root same working\n' } });
  });

  it('checks committed and indexed symlink modes in commit-diff, staged diff, and tracked branch patches', async () => {
    const linkTmp = await realpath(await mkdtemp(join(tmpdir(), 'annex-git-link-history-')));
    try {
      const linkRepo = join(linkTmp, 'repo');
      const linkSub = join(linkRepo, 'sub');
      await mkdir(linkSub, { recursive: true });
      git(linkRepo, 'init', '-b', 'main', '.');
      await writeFile(join(linkRepo, 'root-only.txt'), `${ROOT_MARKER}\n`);
      await writeFile(join(linkSub, 'nested.txt'), 'nested content\n');
      await writeFile(join(linkSub, 'other.txt'), 'other content\n');
      git(linkRepo, 'add', '-A');
      git(linkRepo, 'commit', '-m', 'base');

      // Stage and commit an outside-pointing link and an in-project link via update-index
      // so the test works portably across platforms without depending on filesystem symlink privileges.
      const outTarget = '../root-only.txt';
      const inTarget = 'nested.txt';
      const outOid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: linkRepo, input: outTarget, encoding: 'utf8' }).trim();
      const inOid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: linkRepo, input: inTarget, encoding: 'utf8' }).trim();
      git(linkRepo, 'update-index', '--add', '--cacheinfo', `120000,${outOid},sub/hist-out-link`);
      git(linkRepo, 'update-index', '--add', '--cacheinfo', `120000,${inOid},sub/hist-in-link`);
      git(linkRepo, 'commit', '-m', 'add tracked links on main');
      const linkCommit = git(linkRepo, 'rev-parse', 'HEAD');

      // Plain commit-diff refuses outside link even before any working-tree change, and allows in-project link.
      const plainOut = await gitRead.readCommitDiff(linkSub, linkCommit, 'sub/hist-out-link');
      expect(plainOut).toEqual({ status: 403, body: { error: 'path_traversal' } });
      expect(JSON.stringify(plainOut)).not.toContain('root-only.txt');

      const plainIn = await gitRead.readCommitDiff(linkSub, linkCommit, 'sub/hist-in-link');
      expect(plainIn).toEqual({ status: 200, body: { original: '', modified: inTarget } });

      // Branch off main, replace only the working-tree entry of sub/hist-out-link with a regular file.
      git(linkRepo, 'checkout', '-b', 'feature/replace-link');
      await rm(join(linkSub, 'hist-out-link'), { force: true });
      await writeFile(join(linkSub, 'hist-out-link'), 'regular file now\n');

      // Working diff and staged diff must both refuse because HEAD/index still hold the 120000 outside target.
      const unstaged = await gitRead.readDiff(linkSub, 'sub/hist-out-link', false, 'repo');
      expect(unstaged).toEqual({ status: 403, body: { error: 'path_traversal' } });
      expect(JSON.stringify(unstaged)).not.toContain('root-only.txt');

      const staged = await gitRead.readDiff(linkSub, 'sub/hist-out-link', true, 'repo');
      expect(staged).toEqual({ status: 403, body: { error: 'path_traversal' } });
      expect(JSON.stringify(staged)).not.toContain('root-only.txt');

      const sinceCommit = await gitRead.readDiffSinceCommit(linkSub, 'hist-out-link', false, linkCommit, 'cwd');
      expect(sinceCommit).toEqual({ status: 403, body: { error: 'path_traversal' } });
      expect(JSON.stringify(sinceCommit)).not.toContain('root-only.txt');

      // Tracked branch-file-patch against main (which holds the 120000 outside link) must refuse removed target lines.
      const branchPatch = await gitRead.readBranchFilePatch(linkSub, 'sub/hist-out-link', 'main');
      expect(branchPatch).toEqual({ status: 403, body: { error: 'path_traversal' } });
      expect(JSON.stringify(branchPatch)).not.toContain('root-only.txt');

      // Commit replacing the outside link with a regular file: commit-diff on the replacement commit also refuses
      // because its parent holds the outside link target.
      git(linkRepo, 'add', 'sub/hist-out-link');
      git(linkRepo, 'commit', '-m', 'replace outside link with regular file');
      const replaceCommit = git(linkRepo, 'rev-parse', 'HEAD');
      const replaceCommitDiff = await gitRead.readCommitDiff(linkSub, replaceCommit, 'sub/hist-out-link');
      expect(replaceCommitDiff).toEqual({ status: 403, body: { error: 'path_traversal' } });
      expect(JSON.stringify(replaceCommitDiff)).not.toContain('root-only.txt');

      const branchPatchAfterCommit = await gitRead.readBranchFilePatch(linkSub, 'sub/hist-out-link', 'main');
      expect(branchPatchAfterCommit).toEqual({ status: 403, body: { error: 'path_traversal' } });
      expect(JSON.stringify(branchPatchAfterCommit)).not.toContain('root-only.txt');

      // Index-only staged outside link (not in HEAD), with a regular working-tree file on disk, is also refused.
      git(linkRepo, 'update-index', '--add', '--cacheinfo', `120000,${outOid},sub/index-only-link`);
      await writeFile(join(linkSub, 'index-only-link'), 'regular on disk\n');
      const indexOnlyStaged = await gitRead.readDiff(linkSub, 'sub/index-only-link', true, 'repo');
      expect(indexOnlyStaged).toEqual({ status: 403, body: { error: 'path_traversal' } });
      expect(JSON.stringify(indexOnlyStaged)).not.toContain('root-only.txt');

      // Legitimate in-project tracked link continues to work in staged diff and tracked branch patch.
      const inTarget2 = 'other.txt';
      const inOid2 = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: linkRepo, input: inTarget2, encoding: 'utf8' }).trim();
      git(linkRepo, 'update-index', '--cacheinfo', `120000,${inOid2},sub/hist-in-link`);
      if (process.platform !== 'win32') {
        await rm(join(linkSub, 'hist-in-link'), { force: true });
        await symlink(inTarget2, join(linkSub, 'hist-in-link'), 'file');
      }
      const inStaged = await gitRead.readDiff(linkSub, 'sub/hist-in-link', true, 'repo');
      expect(inStaged).toEqual({ status: 200, body: { original: inTarget, modified: inTarget2 } });

      if (process.platform !== 'win32') {
        const inBranchPatch = await gitRead.readBranchFilePatch(linkSub, 'sub/hist-in-link', 'main');
        expect(inBranchPatch.status).toBe(200);
        expect((inBranchPatch.body as { patch?: string }).patch).toContain(`-${inTarget}`);
        expect((inBranchPatch.body as { patch?: string }).patch).toContain(`+${inTarget2}`);
      }
    } finally {
      await removeTestTempDir(linkTmp);
    }
  });

  it.each([
    { label: 'bracket', projectDir: 'sub[1]', siblingDir: 'sub1', winSkip: false },
    { label: 'wildcard', projectDir: 'sub*', siblingDir: 'subOUTSIDE', winSkip: true },
    { label: 'colon', projectDir: ':(top)sub', siblingDir: 'sub', winSkip: true },
  ])('treats $label project folder prefixes ($projectDir) literally in remote listings', async ({ projectDir, siblingDir, winSkip }) => {
    if (winSkip && process.platform === 'win32') return;
    const specTmp = await realpath(await mkdtemp(join(tmpdir(), 'annex-git-literal-')));
    try {
      const specRepo = join(specTmp, 'repo');
      const targetFolder = join(specRepo, projectDir);
      const siblingFolder = join(specRepo, siblingDir);
      await mkdir(targetFolder, { recursive: true });
      await mkdir(siblingFolder, { recursive: true });

      git(specRepo, 'init', '-b', 'main', '.');
      await writeFile(join(targetFolder, 'inside.txt'), 'inside v1\n');
      await writeFile(join(siblingFolder, 'outside.txt'), 'sibling v1\n');
      git(specRepo, 'add', '-A');
      git(specRepo, 'commit', '-m', 'base commit');
      const baseSha = git(specRepo, 'rev-parse', 'HEAD');

      git(specRepo, 'checkout', '-b', 'feature/literal');

      // Commit touching ONLY the sibling folder (which a glob/magic pathspec would match).
      await writeFile(join(siblingFolder, 'outside.txt'), 'sibling v2\n');
      git(specRepo, 'add', '-A');
      git(specRepo, 'commit', '-m', 'sibling-only commit');
      const siblingCommit = git(specRepo, 'rev-parse', 'HEAD');

      // Commit touching ONLY the literal project folder.
      await writeFile(join(targetFolder, 'inside.txt'), 'inside v2\n');
      git(specRepo, 'add', '-A');
      git(specRepo, 'commit', '-m', 'inside-only commit');

      // Working-tree edits in both folders.
      await writeFile(join(targetFolder, 'inside.txt'), 'inside working\n');
      await writeFile(join(siblingFolder, 'outside.txt'), 'sibling working\n');

      const info = await gitRead.readInfo(targetFolder);
      expect(info.status).toBe(200);
      const infoBody = info.body as { status: Array<{ path: string }>; log: Array<{ subject: string }> };
      expect(infoBody.status.map((s) => s.path)).toEqual([`${projectDir}/inside.txt`]);
      expect(infoBody.log.map((e) => e.subject)).toContain('inside-only commit');
      expect(infoBody.log.map((e) => e.subject)).not.toContain('sibling-only commit');

      const log = await gitRead.readLog(targetFolder, 20, 0);
      expect(log.status).toBe(200);
      const logSubjects = (log.body as Array<{ subject: string }>).map((e) => e.subject);
      expect(logSubjects).toContain('inside-only commit');
      expect(logSubjects).not.toContain('sibling-only commit');

      const branchLog = await gitRead.readBranchLog(targetFolder, 'main');
      expect(branchLog.status).toBe(200);
      expect((branchLog.body as Array<{ subject: string }>).map((e) => e.subject)).toEqual(['inside-only commit']);

      const showSibling = await gitRead.readShowCommit(targetFolder, siblingCommit);
      expect(showSibling).toEqual({ status: 200, body: { hash: siblingCommit, files: [] } });

      const numstat = await gitRead.readNumstat(targetFolder, baseSha);
      expect(numstat.status).toBe(200);
      expect((numstat.body as { entries: Array<{ path: string }> }).entries.map((e) => e.path)).toEqual([`${projectDir}/inside.txt`]);

      const branchChanges = await gitRead.readBranchChanges(targetFolder, 'main', true);
      expect(branchChanges.status).toBe(200);
      const bc = branchChanges.body as { files: Array<{ path: string }>; ahead?: number; uncommitted?: number };
      expect(bc.files.map((f) => f.path)).toEqual([`${projectDir}/inside.txt`]);
      expect(bc.ahead).toBe(1);
      expect(bc.uncommitted).toBe(1);
    } finally {
      await removeTestTempDir(specTmp);
    }
  });
});
