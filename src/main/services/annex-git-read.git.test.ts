import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../../test/temp-dir';
import * as gitService from './git-service';
import { resolveCommitSha } from './git-service';
import {
  MAX_REMOTE_NUMSTAT_BYTES,
  MAX_REMOTE_NUMSTAT_ENTRIES,
  MAX_REMOTE_WORKTREES,
  MAX_REMOTE_WORKTREES_BYTES,
  readDiffSinceCommit,
  readGithubRepo,
  readHeadSha,
  readNumstat,
  readWorktrees,
} from './annex-git-read';

describe('run reads for a paired controller (#4669)', () => {
  let root: string, repo: string, start: string, head: string, tagObject: string;
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  // One repository for the file; every test only reads it.
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'annex-git-read-')));
    repo = join(root, 'repo');
    await mkdir(join(repo, 'sub'), { recursive: true });
    await mkdir(join(root, 'outside'));
    await writeFile(join(root, 'outside', 'private.txt'), 'outside\n');
    git('init', '.');
    git('remote', 'add', 'origin', 'https://user:not-a-real-secret@github.com/Org/Site.git');
    await writeFile(join(repo, 'a.txt'), 'one\n');
    await writeFile(join(repo, 'gone.txt'), 'gone\n');
    await writeFile(join(repo, 'same.txt'), 'top\n');
    await writeFile(join(repo, 'sub', 'same.txt'), 'nested\n');
    git('add', '-A');
    git('commit', '-m', 'start');
    start = git('rev-parse', 'HEAD');
    git('tag', '-a', '-m', 'tag', 'v1');
    tagObject = git('rev-parse', 'v1');
    await writeFile(join(repo, 'a.txt'), 'one\ntwo\n');
    git('rm', '-q', 'gone.txt');
    git('commit', '-am', 'during the run');
    head = git('rev-parse', 'HEAD');
    // A branch spelled like a sha that names no object.
    git('branch', 'beef', start);
    await writeFile(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
    // The same name staged differently at the root and in the subfolder; the working copies stay as committed.
    await writeFile(join(repo, 'same.txt'), 'top staged\n');
    await writeFile(join(repo, 'sub', 'same.txt'), 'nested staged\n');
    git('add', 'same.txt', 'sub/same.txt');
    await writeFile(join(repo, 'same.txt'), 'top\n');
    await writeFile(join(repo, 'sub', 'same.txt'), 'nested\n');
    await symlink(join(repo, 'a.txt'), join(repo, 'near'), 'file');
    await symlink(join(root, 'outside'), join(repo, 'linked'), 'junction');
    git('worktree', 'add', '-q', '-b', 'agent', join(root, 'agent-tree'), start);
    git('worktree', 'add', '-q', '-b', 'loose', join(root, 'loose-tree'), start);
    await symlink(join(root, 'agent-tree'), join(root, 'agent-alias'), 'junction');
  }, 60_000);
  afterAll(async () => {
    await rm(join(repo, 'linked'), { force: true, recursive: true });
    await rm(join(root, 'agent-alias'), { force: true, recursive: true });
    await removeTestTempDir(root);
  });

  it('takes a full or short sha of a commit and nothing else', async () => {
    expect(await resolveCommitSha(repo, start)).toBe(start);
    expect(await resolveCommitSha(repo, start.slice(0, 8))).toBe(start);
    expect(await resolveCommitSha(repo, start.slice(0, 8).toUpperCase())).toBe(start);
    for (const bad of ['HEAD', 'v1', `${head}^`, `${head}~1`, `${start}:a.txt`, '--all', '', 'abc', 'beef', tagObject, '0'.repeat(40)]) {
      expect(await resolveCommitSha(repo, bad), bad).toBeNull();
    }
  });

  it('diffs a file against the start commit, so commits the run made still show', async () => {
    expect(await readDiffSinceCommit(repo, 'a.txt', false, start.slice(0, 10)))
      .toEqual({ status: 200, body: { original: 'one\n', modified: 'one\ntwo\nthree\n', base: start } });
    expect(await readDiffSinceCommit(repo, 'gone.txt', false, start))
      .toEqual({ status: 200, body: { original: 'gone\n', modified: '', base: start } });
  });

  it('reads both sides from the run folder when it is below the repository root', async () => {
    expect(await readDiffSinceCommit(join(repo, 'sub'), 'same.txt', false, start))
      .toEqual({ status: 200, body: { original: 'nested\n', modified: 'nested\n', base: start } });
    expect(await readDiffSinceCommit(join(repo, 'sub'), 'same.txt', true, start))
      .toEqual({ status: 200, body: { original: 'nested\n', modified: 'nested staged\n', base: start } });
    expect(await readDiffSinceCommit(repo, 'same.txt', true, start))
      .toEqual({ status: 200, body: { original: 'top\n', modified: 'top staged\n', base: start } });
  });

  it('follows a link that stays in the run folder', async () => {
    expect(await readDiffSinceCommit(repo, 'near', false, start))
      .toEqual({ status: 200, body: { original: '', modified: 'one\ntwo\nthree\n', base: start } });
  });

  it('refuses a base that is not a commit sha here', async () => {
    for (const base of ['HEAD', `${start}~1`, '--output=x', '']) {
      expect(await readDiffSinceCommit(repo, 'a.txt', false, base), base).toEqual({ status: 400, body: { error: 'invalid_commit' } });
      expect(await readNumstat(repo, base), base).toEqual({ status: 400, body: { error: 'invalid_commit' } });
    }
    for (const base of ['beef', '0'.repeat(40), tagObject]) {
      expect(await readDiffSinceCommit(repo, 'a.txt', false, base), base).toEqual({ status: 404, body: { error: 'commit_not_found' } });
      expect(await readNumstat(repo, base), base).toEqual({ status: 404, body: { error: 'commit_not_found' } });
    }
  });

  it('refuses paths that leave the run folder, by name or through a link', async () => {
    expect(await readDiffSinceCommit(repo, join(root, 'outside', 'private.txt'), false, start)).toEqual({ status: 400, body: { error: 'invalid_path' } });
    expect(await readDiffSinceCommit(repo, 'a.txt\0', false, start)).toEqual({ status: 400, body: { error: 'invalid_path' } });
    for (const file of ['../outside/private.txt', 'sub/../../outside/private.txt', '.', 'linked/private.txt', 'linked/deleted/file.txt']) {
      expect(await readDiffSinceCommit(repo, file, false, start), file).toEqual({ status: 403, body: { error: 'path_traversal' } });
    }
  });

  it('counts lines against the start commit and reports HEAD', async () => {
    const since = await readNumstat(repo, start.slice(0, 12));
    expect(since.status).toBe(200);
    const sinceBody = since.body as { entries: Array<{ path: string; added: number; removed: number; binary: boolean }>; truncated?: boolean };
    expect(sinceBody.truncated).toBeUndefined();
    expect(sinceBody.entries).toEqual(expect.arrayContaining([
      { path: 'a.txt', added: 2, removed: 0, binary: false },
      { path: 'gone.txt', added: 0, removed: 1, binary: false },
    ]));
    const againstHead = (await readNumstat(repo, null)).body as { entries: Array<{ path: string; added: number; removed: number; binary: boolean }>; truncated?: boolean };
    expect(againstHead.truncated).toBeUndefined();
    expect(againstHead.entries).toEqual(expect.arrayContaining([{ path: 'a.txt', added: 1, removed: 0, binary: false }]));
    expect(await readHeadSha(repo)).toEqual({ status: 200, body: { sha: head } });
    expect(await readHeadSha(join(root, 'outside'))).toEqual({ status: 200, body: { sha: null } });
  });

  it('caps readNumstat by item count and UTF-8 JSON bytes and marks truncated (#4669)', async () => {
    const manyItems = Array.from({ length: MAX_REMOTE_NUMSTAT_ENTRIES + 5 }, (_, i) => ({
      path: `f${i}.ts`, added: 1, removed: 0, binary: false,
    }));
    const spy = vi.spyOn(gitService, 'getDiffNumstat').mockResolvedValueOnce(manyItems);
    try {
      const reply = await readNumstat(repo, null);
      expect(reply.status).toBe(200);
      const body = reply.body as { entries: unknown[]; truncated?: boolean };
      expect(body.entries).toHaveLength(MAX_REMOTE_NUMSTAT_ENTRIES);
      expect(body.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(body), 'utf-8')).toBeLessThanOrEqual(MAX_REMOTE_NUMSTAT_BYTES);
    } finally {
      spy.mockRestore();
    }

    const hugePaths = Array.from({ length: 120 }, (_, i) => ({
      path: `${'a'.repeat(8_000)}-${i}.ts`, added: 1, removed: 0, binary: false,
    }));
    const byteSpy = vi.spyOn(gitService, 'getDiffNumstat').mockResolvedValueOnce(hugePaths);
    try {
      const reply = await readNumstat(repo, null);
      expect(reply.status).toBe(200);
      const body = reply.body as { entries: unknown[]; truncated?: boolean };
      expect(body.entries.length).toBeGreaterThan(0);
      expect(body.entries.length).toBeLessThan(hugePaths.length);
      expect(body.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(body), 'utf-8')).toBeLessThanOrEqual(MAX_REMOTE_NUMSTAT_BYTES);
    } finally {
      byteSpy.mockRestore();
    }
  });

  it('lists worktrees confined to the repo with stable worktreeIds, redacted home paths, and agent owners (#4669)', async () => {
    const alias = join(root, 'agent-alias');
    const reply = await readWorktrees(repo, [
      { id: 'plain' }, { id: 'missing', worktreePath: join(root, 'nope') },
      { id: 'owner', worktreePath: alias }, { id: 'second', worktreePath: join(root, 'agent-tree') },
    ], { homeDir: () => root });
    const body = reply.body as {
      entries: Array<{ path: string; displayPath?: string; label: string; branch: string; isMain?: boolean; worktreeId?: string; agentId?: string; agentRoot?: string }>;
      truncated?: boolean;
    };
    expect(reply.status).toBe(200);
    expect(body.truncated).toBeUndefined();
    expect(body.entries.map((e) => [e.label, e.agentId, e.agentRoot])).toEqual(expect.arrayContaining([
      ['repo', undefined, undefined], ['agent-tree', 'owner', alias], ['loose-tree', undefined, undefined],
    ]));
    expect(body.entries).toHaveLength(3);
    for (const entry of body.entries) {
      expect(entry.worktreeId).toMatch(/^wt_[0-9a-f]{24}$/);
      expect(entry.displayPath).toBe(`~/${entry.label}`);
      expect(entry.path).toBe(`~/${entry.label}`);
      expect(entry.path).not.toContain(root);
    }
    expect(body.entries.find((e) => e.label === 'repo')?.isMain).toBe(true);
    expect(body.entries.find((e) => e.label === 'loose-tree')?.isMain).toBe(false);
    // Non-git folder refuses with 409 not_git_repo.
    expect(await readWorktrees(join(root, 'outside'), [])).toEqual({ status: 409, body: { error: 'not_git_repo' } });
  });

  it('caps readWorktrees by item count and UTF-8 JSON bytes and marks truncated (#4669)', async () => {
    const manyWorktrees = Array.from({ length: MAX_REMOTE_WORKTREES + 4 }, (_, i) => ({
      worktreeId: `wt_${i.toString(16).padStart(24, '0')}`,
      realPath: `/wt/${i}`,
      displayPath: `/wt/${i}`,
      label: `wt-${i}`,
      branch: `branch-${i}`,
      isBare: false,
      isMain: i === 0,
    }));
    const reply = await readWorktrees(repo, [], {
      listConfined: async () => ({ ok: true, commonDirReal: '/repo/.git', projectTopReal: '/repo', prefix: '', entries: manyWorktrees }),
    });
    expect(reply.status).toBe(200);
    const body = reply.body as { entries: unknown[]; truncated?: boolean };
    expect(body.entries).toHaveLength(MAX_REMOTE_WORKTREES);
    expect(body.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(body), 'utf-8')).toBeLessThanOrEqual(MAX_REMOTE_WORKTREES_BYTES);

    const hugeWorktrees = Array.from({ length: 64 }, (_, i) => ({
      worktreeId: `wt_${i.toString(16).padStart(24, '0')}`,
      realPath: `/wt/${'p'.repeat(8_000)}-${i}`,
      displayPath: `/wt/${'p'.repeat(8_000)}-${i}`,
      label: `wt-${i}`,
      branch: 'main',
      isBare: false,
      isMain: i === 0,
    }));
    const byteReply = await readWorktrees(repo, [], {
      listConfined: async () => ({ ok: true, commonDirReal: '/repo/.git', projectTopReal: '/repo', prefix: '', entries: hugeWorktrees }),
    });
    expect(byteReply.status).toBe(200);
    const byteBody = byteReply.body as { entries: unknown[]; truncated?: boolean };
    expect(byteBody.entries.length).toBeGreaterThan(0);
    expect(byteBody.entries.length).toBeLessThan(hugeWorktrees.length);
    expect(byteBody.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(byteBody), 'utf-8')).toBeLessThanOrEqual(MAX_REMOTE_WORKTREES_BYTES);
  });

  it('names the GitHub repository without the remote’s address', async () => {
    const reply = await readGithubRepo(repo);
    expect(reply).toEqual({ status: 200, body: { repo: 'Org/Site' } });
    expect(await readGithubRepo(join(root, 'outside'))).toEqual({ status: 200, body: { repo: null } });
  });
});
