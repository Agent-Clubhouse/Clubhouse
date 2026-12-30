import { removeTestTempDir } from '../../../test/temp-dir';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const lstatOverride = vi.hoisted(() => ({ fn: null as null | ((...args: unknown[]) => Promise<unknown>) }));

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: (...args: Parameters<typeof actual.lstat>) =>
      lstatOverride.fn ? lstatOverride.fn(...args) : actual.lstat(...args),
  };
});

import * as fs from 'node:fs/promises';
import type { DurableAgentConfig, WorktreeStatus } from '../../shared/types';
import { FolderInspectionRefusal } from './agent-errors';
import {
  CLUBHOUSE_BRIDGE_ENV_VARS,
  CLUBHOUSE_FALLBACK_AGENT_ID_ENV,
  CLUBHOUSE_FALLBACK_PORT_ENV,
  getBridgeScriptPath,
} from './clubhouse-mcp/injection';
import { deleteReviewFingerprint } from './delete-review-state';

const posixIt = it.skipIf(process.platform === 'win32');
const refusal = 'The agent worktree could not be verified. Check its folder and Git state, then review it again.';

let dir: string;
let config: DurableAgentConfig;
const work: WorktreeStatus = { isValid: true, branch: 'main', uncommittedFiles: [], unpushedCommits: [], hasRemote: false };
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });

function addLinkedCheckout(folder = path.join(dir, '.clubhouse', 'agents', 'linked')) {
  const branch = 'linked/standby';
  git('worktree', 'add', '-b', branch, '--', folder);
  const admin = path.resolve(git('-C', folder, 'rev-parse', '--absolute-git-dir').trim());
  return { folder, admin, agent: { ...config, branch, worktreePath: folder }, status: { ...work, branch } };
}

async function replaceWithCopy(source: string) {
  // Keep the original alive so the filesystem cannot reuse its inode.
  const saved = path.join(dir, 'original-location');
  await fs.rename(source, saved);
  await fs.cp(saved, source, { recursive: true });
}

/** The override lasts for the check alone, so the fixture's own Git commands never see it. */
async function fingerprintWith(name: string, value: string): Promise<string> {
  vi.stubEnv(name, value);
  try {
    return await deleteReviewFingerprint(config, work);
  } finally {
    vi.unstubAllEnvs();
  }
}

/** The refusal is exact: no file name, native error or private path comes with it. */
async function expectRefused(pending: Promise<string>) {
  const error = await pending.then(() => undefined, (reason: Error) => reason);
  expect(error).toBeInstanceOf(FolderInspectionRefusal);
  expect(error?.message).toBe(refusal);
  expect(error?.cause).toBeUndefined();
}

beforeEach(async () => {
  dir = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'delete-review-')));
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(dir, 'file'), 'original');
  git('add', '.');
  git('commit', '-m', 'initial');
  config = { id: 'one', name: 'One', createdAt: 'original', color: 'blue', branch: 'main', worktreePath: dir };
});

afterEach(async () => {
  lstatOverride.fn = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await removeTestTempDir(dir);
});

describe('deleteReviewFingerprint', () => {
  it.each(['checkout', '.git marker', 'registration', 'backlink', 'commondir'] as const)('binds the physical %s even when path and Git content are unchanged', async location => {
    const { folder, admin, agent, status } = addLinkedCheckout();
    const source = {
      checkout: folder, '.git marker': path.join(folder, '.git'), registration: admin,
      backlink: path.join(admin, 'gitdir'), commondir: path.join(admin, 'commondir'),
    }[location];
    const fingerprint = () => deleteReviewFingerprint(agent, status, dir);
    const head = git('-C', folder, 'rev-parse', 'HEAD');
    const original = await fingerprint();
    expect(await fingerprint()).toBe(original);

    await replaceWithCopy(source);

    expect(git('-C', folder, 'rev-parse', 'HEAD')).toBe(head);
    expect(git('-C', folder, 'status', '--porcelain')).toBe('');
    const replacement = await fingerprint();
    expect(replacement).not.toBe(original);
    expect(await fingerprint()).toBe(replacement);
  });

  it('can inspect a matching linked checkout outside managed storage', async () => {
    const { agent, status } = addLinkedCheckout(path.join(dir, 'outside-agent-storage'));
    await expect(deleteReviewFingerprint(agent, status, dir)).resolves.toMatch(/^[a-f0-9]{64}$/);
  });

  it('refuses a commondir replacement while Git evidence is being collected', async () => {
    const { folder, admin, agent, status } = addLinkedCheckout();
    const changed = path.join(folder, 'file');
    await fs.writeFile(changed, 'edited');
    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const swap = vi.fn(() => replaceWithCopy(path.join(admin, 'commondir')));
    lstatOverride.fn = async (...args: unknown[]) => {
      if (args[0] === changed) await swap();
      return actualFs.lstat(...(args as Parameters<typeof actualFs.lstat>));
    };

    await expectRefused(deleteReviewFingerprint(agent, status, dir));

    expect(swap).toHaveBeenCalledOnce();
  });

  it('detects new work and further equal-length edits to an already dirty file even when mtime is unchanged', async () => {
    const target = path.join(dir, 'file');
    const clean = await deleteReviewFingerprint(config, work);
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await fs.writeFile(target, 'edit-1');
    await fs.utimes(target, fixedTime, fixedTime);
    const first = await deleteReviewFingerprint(config, work);
    await fs.writeFile(target, 'edit-2');
    await fs.utimes(target, fixedTime, fixedTime);
    const second = await deleteReviewFingerprint(config, work);
    expect(first).not.toBe(clean);
    expect(second).not.toBe(first);
    expect(second).toMatch(/^[a-f0-9]{64}$/);
  });

  it('detects further equal-length untracked edits in folders, filenames with spaces, multiple files, untracked renames, and unchanged mtime', async () => {
    await fs.mkdir(path.join(dir, 'new folder'));
    const firstFile = path.join(dir, 'new folder', 'a file');
    const secondFile = path.join(dir, 'new folder', 'z file');
    const renamedFile = path.join(dir, 'new folder', 'z renamed');
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await fs.writeFile(firstFile, 'alpha');
    await fs.writeFile(secondFile, 'byte-1');
    await fs.utimes(secondFile, fixedTime, fixedTime);
    const first = await deleteReviewFingerprint(config, work);

    // Edit the second untracked file with equal byte length and identical mtime (git diff HEAD is empty for untracked files).
    await fs.writeFile(secondFile, 'byte-2');
    await fs.utimes(secondFile, fixedTime, fixedTime);
    const second = await deleteReviewFingerprint(config, work);
    expect(second).not.toBe(first);

    // Rename the untracked file while keeping identical contents, mode, and mtime.
    await fs.rename(secondFile, renamedFile);
    await fs.utimes(renamedFile, fixedTime, fixedTime);
    expect(await deleteReviewFingerprint(config, work)).not.toBe(second);
  });

  it('detects index changes while working file contents stay unchanged', async () => {
    await fs.writeFile(path.join(dir, 'file'), 'staged one');
    git('add', 'file');
    await fs.writeFile(path.join(dir, 'file'), 'working contents');
    const first = await deleteReviewFingerprint(config, work);
    await fs.writeFile(path.join(dir, 'file'), 'staged two');
    git('add', 'file');
    await fs.writeFile(path.join(dir, 'file'), 'working contents');
    expect(await deleteReviewFingerprint(config, work)).not.toBe(first);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['diff.external command', async () => git('config', 'diff.external', 'true')],
    ['GIT_EXTERNAL_DIFF command', async () => vi.stubEnv('GIT_EXTERNAL_DIFF', 'true')],
    ['textconv filter', async () => {
      await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true });
      await fs.writeFile(path.join(dir, '.git', 'info', 'attributes'), 'file diff=blank\n');
      git('config', 'diff.blank.textconv', 'true');
    }],
  ])('detects differing staged bytes behind an identical worktree and status despite a %s', async (_label, configure) => {
    await configure();
    const stage = async (staged: string) => {
      await fs.writeFile(path.join(dir, 'file'), staged);
      git('add', 'file');
      await fs.writeFile(path.join(dir, 'file'), 'working contents');
      // The override is in force: Git's default diff shows nothing of what is staged.
      expect(git('diff', '--cached', '--binary', '--', 'file')).toBe('');
      expect(git('status', '--porcelain')).toBe('MM file\n');
      return deleteReviewFingerprint(config, work);
    };
    const first = await stage('staged one');
    expect(await stage('staged two')).not.toBe(first);
  });

  it('detects new commits and renames', async () => {
    const original = await deleteReviewFingerprint(config, work);
    git('commit', '--allow-empty', '-m', 'next');
    const next = await deleteReviewFingerprint(config, work);
    expect(next).not.toBe(original);
    git('mv', 'file', 'renamed');
    expect(await deleteReviewFingerprint(config, work)).not.toBe(next);
  });

  posixIt('detects symbolic link target changes even when symlink mtime is preserved', async () => {
    const linkPath = path.join(dir, 'link');
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await fs.symlink('target-a', linkPath);
    await fs.lutimes(linkPath, fixedTime, fixedTime);
    const first = await deleteReviewFingerprint(config, work);

    await fs.unlink(linkPath);
    await fs.symlink('target-b', linkPath);
    await fs.lutimes(linkPath, fixedTime, fixedTime);
    const second = await deleteReviewFingerprint(config, work);
    expect(second).not.toBe(first);
  });

  posixIt('detects file mode changes on untracked files when contents and mtime stay identical', async () => {
    const target = path.join(dir, 'script.sh');
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await fs.writeFile(target, '#!/bin/sh\necho hi\n');
    await fs.chmod(target, 0o644);
    await fs.utimes(target, fixedTime, fixedTime);
    const nonExec = await deleteReviewFingerprint(config, work);

    await fs.chmod(target, 0o755);
    await fs.utimes(target, fixedTime, fixedTime);
    const exec = await deleteReviewFingerprint(config, work);
    expect(exec).not.toBe(nonExec);
  });

  it('ignores untracked Clubhouse-owned MCP config via full porcelain status parsing', async () => {
    const clean = await deleteReviewFingerprint(config, work);
    const clubhouseMcp = {
      mcpServers: {
        clubhouse: {
          type: 'stdio',
          command: 'node',
          args: [getBridgeScriptPath()],
          env: {
            [CLUBHOUSE_FALLBACK_PORT_ENV]: '12345',
            [CLUBHOUSE_FALLBACK_AGENT_ID_ENV]: 'one',
          },
          env_vars: [...CLUBHOUSE_BRIDGE_ENV_VARS],
        },
      },
    };
    await fs.writeFile(path.join(dir, '.mcp.json'), JSON.stringify(clubhouseMcp));
    expect(await deleteReviewFingerprint(config, work)).toBe(clean);
  });

  it.each(['--skip-worktree', '--assume-unchanged'])('pins %s flags and equal-length same-mtime file edits hidden from Git status even alongside other dirty files', async (flag) => {
    // Another dirty file ensures deduplication checks exact path equality rather than non-empty changed list.
    const target = path.join(dir, 'file');
    const fixedTime = new Date('2026-01-01T00:00:00.000Z');
    await fs.writeFile(path.join(dir, 'other.txt'), 'untracked');
    const original = await deleteReviewFingerprint(config, work);
    git('update-index', flag, 'file');
    const flagged = await deleteReviewFingerprint(config, work);
    expect(flagged).not.toBe(original);
    await fs.writeFile(target, 'hidden-edit-1');
    await fs.utimes(target, fixedTime, fixedTime);
    expect(git('status', '--porcelain')).not.toContain('file');
    const edited = await deleteReviewFingerprint(config, work);
    expect(edited).not.toBe(flagged);
    // Equal byte length and identical mtime prove actual contents (not size/mtime) are hashed.
    await fs.writeFile(target, 'hidden-edit-2');
    await fs.utimes(target, fixedTime, fixedTime);
    expect(await deleteReviewFingerprint(config, work)).not.toBe(edited);
  });

  it('pins index flag changes even when the file is already staged in git status', async () => {
    await fs.writeFile(path.join(dir, 'file'), 'staged');
    git('add', 'file');
    const beforeFlag = await deleteReviewFingerprint(config, work);
    git('update-index', '--skip-worktree', 'file');
    const afterFlag = await deleteReviewFingerprint(config, work);
    expect(afterFlag).not.toBe(beforeFlag);
  });

  it('handles tracked files deleted from disk (ENOENT) and refuses non-ENOENT lstat failures without repeating them', async () => {
    const clean = await deleteReviewFingerprint(config, work);
    await fs.unlink(path.join(dir, 'file'));
    const deleted = await deleteReviewFingerprint(config, work);
    expect(deleted).not.toBe(clean);

    // Non-ENOENT errors (e.g. EACCES) must fail closed rather than hashing as 'missing'.
    const targetPath = path.join(dir, 'file');
    const eacces = Object.assign(new Error(`EACCES: permission denied, lstat '${targetPath}'`), { code: 'EACCES', path: targetPath });
    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    lstatOverride.fn = (...args: unknown[]) =>
      args[0] === targetPath ? Promise.reject(eacces) : actualFs.lstat(...(args as Parameters<typeof actualFs.lstat>));
    await expectRefused(deleteReviewFingerprint(config, work));
  });

  it('hashes non-file directory entries (e.g. modified gitlink/submodule) via mtime without throwing EISDIR', async () => {
    // Stage a gitlink (mode 160000) and create a directory at its path so git status lists it as modified.
    const subDir = path.join(dir, 'sub');
    await fs.mkdir(subDir);
    execFileSync('git', ['init', '-b', 'main'], { cwd: subDir, encoding: 'utf8' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: subDir, encoding: 'utf8' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: subDir, encoding: 'utf8' });
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: subDir, encoding: 'utf8' });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: subDir, encoding: 'utf8' });
    await fs.writeFile(path.join(subDir, 'a.txt'), 'a');
    execFileSync('git', ['add', '.'], { cwd: subDir, encoding: 'utf8' });
    execFileSync('git', ['commit', '-m', 'sub init'], { cwd: subDir, encoding: 'utf8' });
    const subSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: subDir, encoding: 'utf8' }).trim();
    git('update-index', '--add', '--cacheinfo', `160000,${subSha},sub`);
    git('commit', '-m', 'add gitlink');

    // Make the gitlink dirty so git status reports ` M sub` while `sub` is a directory on disk.
    await fs.writeFile(path.join(subDir, 'b.txt'), 'b');
    const t1 = new Date('2026-01-01T00:00:01.000Z');
    await fs.utimes(subDir, t1, t1);
    const first = await deleteReviewFingerprint(config, work);

    const t2 = new Date('2026-01-01T00:00:05.000Z');
    await fs.utimes(subDir, t2, t2);
    const second = await deleteReviewFingerprint(config, work);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(second).not.toBe(first);

    // Advancing the submodule commit with preserved directory mtime must still change the fingerprint via `git diff HEAD`.
    execFileSync('git', ['add', '.'], { cwd: subDir, encoding: 'utf8' });
    execFileSync('git', ['commit', '-m', 'sub second'], { cwd: subDir, encoding: 'utf8' });
    await fs.utimes(subDir, t2, t2);
    const third = await deleteReviewFingerprint(config, work);
    expect(third).not.toBe(second);
  });

  // Each override points Git at state where the change made below would not show.
  it.each<[string, (outside: string) => Promise<string>, () => Promise<unknown>]>([
    ['GIT_DIR', async (outside) => {
      await fs.cp(path.join(dir, '.git'), outside, { recursive: true });
      await fs.mkdir(path.join(outside, 'info'), { recursive: true });
      await fs.writeFile(path.join(outside, 'info', 'exclude'), 'new-work\n');
      return outside;
    }, () => fs.writeFile(path.join(dir, 'new-work'), 'draft')],
    ['GIT_WORK_TREE', async (outside) => {
      await fs.writeFile(path.join(outside, 'file'), 'original');
      return outside;
    }, () => fs.writeFile(path.join(dir, 'file'), 'edited')],
    ['GIT_INDEX_FILE', async (outside) => {
      const index = path.join(outside, 'index');
      await fs.copyFile(path.join(dir, '.git', 'index'), index);
      return index;
    }, async () => {
      await fs.writeFile(path.join(dir, 'file'), 'staged');
      git('add', 'file');
      await fs.writeFile(path.join(dir, 'file'), 'original');
    }],
  ])('does not let an inherited %s mask a real worktree change', async (name, decoy, change) => {
    const outside = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'delete-review-decoy-')));
    try {
      const override = await decoy(outside);
      const clean = await deleteReviewFingerprint(config, work);
      expect(await deleteReviewFingerprint(config, work)).toBe(clean);
      expect(await fingerprintWith(name, override)).toBe(clean);
      await change();
      const changed = await fingerprintWith(name, override);
      expect(changed).not.toBe(clean);
      expect(changed).toBe(await deleteReviewFingerprint(config, work));
    } finally {
      await removeTestTempDir(outside);
    }
  });

  it('does not claim to inventory ignored files', async () => {
    await fs.writeFile(path.join(dir, '.gitignore'), 'ignored/\n');
    git('add', '.gitignore');
    git('commit', '-m', 'ignore generated folder');
    const original = await deleteReviewFingerprint(config, work);
    await fs.mkdir(path.join(dir, 'ignored'));
    await fs.writeFile(path.join(dir, 'ignored', 'draft'), 'not inventoried');
    expect(await deleteReviewFingerprint(config, work)).toBe(original);
  });

  it('hashes every review-relevant config and work field and ignores unrelated display fields', async () => {
    const baseConfig: DurableAgentConfig = {
      id: 'id-1',
      name: 'Agent 1',
      createdAt: '2026-01-01T00:00:00Z',
      color: 'blue',
      worktreePath: undefined,
      branch: 'agent/standby',
      branchOwned: true,
      branchStartSha: 'a'.repeat(40),
      disposedAt: undefined,
      parentAgentId: 'parent-1',
      parentProjectPath: '/projects/parent',
      creation: { state: 'failed', startedAt: '2026-01-01T00:00:00Z' },
    };
    const invalidWork: WorktreeStatus = { isValid: false, branch: 'agent/standby', uncommittedFiles: [], unpushedCommits: [], hasRemote: false };
    const baseline = await deleteReviewFingerprint(baseConfig, invalidWork);

    // Unrelated display field does not alter fingerprint.
    expect(await deleteReviewFingerprint({ ...baseConfig, color: 'red' }, invalidWork)).toBe(baseline);

    const mutations: Array<[string, DurableAgentConfig, WorktreeStatus | undefined]> = [
      ['id', { ...baseConfig, id: 'id-2' }, invalidWork],
      ['name', { ...baseConfig, name: 'Agent 2' }, invalidWork],
      ['createdAt', { ...baseConfig, createdAt: '2026-01-02T00:00:00Z' }, invalidWork],
      ['worktreePath', { ...baseConfig, worktreePath: '/nonexistent/path' }, invalidWork],
      ['branch', { ...baseConfig, branch: 'other/standby' }, invalidWork],
      ['branchOwned', { ...baseConfig, branchOwned: false }, invalidWork],
      ['branchStartSha', { ...baseConfig, branchStartSha: 'b'.repeat(40) }, invalidWork],
      ['disposedAt', { ...baseConfig, disposedAt: '2026-01-03T00:00:00Z' }, invalidWork],
      ['parentAgentId', { ...baseConfig, parentAgentId: 'parent-2' }, invalidWork],
      ['parentProjectPath', { ...baseConfig, parentProjectPath: '/projects/other' }, invalidWork],
      ['creation', { ...baseConfig, creation: { state: 'creating' } as DurableAgentConfig['creation'] }, invalidWork],
      ['work', baseConfig, { ...invalidWork, hasRemote: true }],
    ];

    for (const [label, mutatedConfig, mutatedWork] of mutations) {
      const fp = await deleteReviewFingerprint(mutatedConfig, mutatedWork);
      expect(fp, `changing ${label} must alter fingerprint`).not.toBe(baseline);
    }
  });

  it('short-circuits without invoking git when worktreePath is absent or work status indicates missing/invalid/errored worktree', async () => {
    const missingDir = path.join(dir, 'does-not-exist');
    const cases: Array<[DurableAgentConfig, WorktreeStatus | undefined]> = [
      [{ ...config, worktreePath: undefined }, work],
      [{ ...config, worktreePath: missingDir }, undefined],
      [{ ...config, worktreePath: missingDir }, { ...work, isValid: false }],
      [{ ...config, worktreePath: missingDir }, { ...work, worktreeMissing: true }],
      [{ ...config, worktreePath: missingDir }, { ...work, checkError: 'git failed' }],
    ];
    for (const [cfg, st] of cases) {
      const fingerprint = await deleteReviewFingerprint(cfg, st);
      expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
      await expect(deleteReviewFingerprint(cfg, st, dir)).resolves.toBe(fingerprint);
    }
  });

  it('refuses when git fails for an apparently valid worktree without repeating the Git error', async () => {
    const notGitDir = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'delete-review-nogit-')));
    try {
      await expectRefused(deleteReviewFingerprint({ ...config, worktreePath: notGitDir }, work));
    } finally {
      await removeTestTempDir(notGitDir);
    }
  });
});
