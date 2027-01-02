import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import {
  creationInsideGitRepo, currentCreationGit, durableCreationPrecondition, ensureCreationDirectory,
  execGitFileAsync, ownsAgentBranch, withDurableCreationGit,
} from './agent-git';
import { probeGitRepo } from './git-repo';
import { withHandoffControlAuthority } from './handoff-control-authority';
import { withRemoteManagementAuthority } from './remote-management-authority';

const { execFile } = vi.hoisted(() => ({
  execFile: vi.fn((_file: string, _args: string[], _options: unknown, done: (error: Error | null, out: string) => void) => {
    done(null, 'output\n');
  }),
}));
vi.mock('child_process', () => ({ execFile }));
vi.mock('./git-repo', () => ({ probeGitRepo: vi.fn() }));

function importGit() {
  return {
    operation: { importId: 'import', requestId: 'request', key: 'agent', state: 'creating' as const },
    preserveOnFailure: true as const,
    assertCurrent: vi.fn(async () => {}),
    assertConsent: vi.fn(),
    assertFilesystem: vi.fn(),
    run: vi.fn(async () => 'true\n'),
  };
}

describe('durable creation', () => {
  it('keeps preconditions through async work and retires the scope for later callbacks', async () => {
    const git = importGit();
    // Bind a callback inside the import so it retains the original async context.
    const later = await withDurableCreationGit(git, async () => {
      await Promise.resolve();
      const guard = durableCreationPrecondition()!;
      await guard.prepare();
      expect(git.assertCurrent).toHaveBeenCalledOnce();
      expect(git.assertConsent).not.toHaveBeenCalled();
      guard.check();
      expect(git.assertConsent).toHaveBeenCalledBefore(git.assertFilesystem);
      return AsyncLocalStorage.bind(currentCreationGit);
    });
    expect(later()).toBeUndefined();
    expect(durableCreationPrecondition()).toBeUndefined();
  });

  it('restores the enclosing import after a nested failure', async () => {
    const outer = importGit();
    await withDurableCreationGit(outer, async () => {
      const inner = importGit();
      inner.run.mockRejectedValueOnce(new Error('cancelled'));
      await expect(withDurableCreationGit(inner, () => execGitFileAsync(['add'], 'project')))
        .rejects.toThrow('cancelled');
      expect(currentCreationGit()?.run).toBe(outer.run);
      expect(execFile).not.toHaveBeenCalled();
    });
  });

  it('requires an explicit true from the import checkout probe', async () => {
    const git = importGit();
    await withDurableCreationGit(git, async () => {
      await expect(creationInsideGitRepo('project')).resolves.toBe(true);
      expect(git.run).toHaveBeenCalledWith(['rev-parse', '--is-inside-work-tree'], 'project');
      for (const reply of ['false\n', '']) {
        git.run.mockResolvedValueOnce(reply);
        await expect(creationInsideGitRepo('project')).rejects.toThrow(/verified Git checkout/);
      }
    });
    expect(probeGitRepo).not.toHaveBeenCalled();
  });

  it('delegates ordinary checkout detection to the local git service', async () => {
    const folder = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'agent-git-probe-')));
    try {
      vi.mocked(probeGitRepo).mockResolvedValue({ inside: false });
      await expect(creationInsideGitRepo(folder)).resolves.toBe(false);
      expect(probeGitRepo).toHaveBeenCalledExactlyOnceWith(folder, false, true);
    } finally {
      removeTestTempDirSync(folder);
    }
  });

  it('does not fall back to a plain folder if a repository disappears on the retry', async () => {
    const folder = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'agent-git-probe-')));
    try {
      vi.mocked(probeGitRepo)
        .mockResolvedValueOnce({ inside: false, outsideWorktree: true })
        .mockResolvedValueOnce({ inside: false });
      await expect(creationInsideGitRepo(folder)).rejects.toThrow('could not find the expected checkout');
      expect(probeGitRepo).toHaveBeenCalledTimes(2);
      expect(probeGitRepo).toHaveBeenLastCalledWith(folder, false, true);
    } finally {
      removeTestTempDirSync(folder);
    }
  });

  it('passes the command and cancellation to the import runner without spawning Git', async () => {
    const git = importGit();
    const { signal } = new AbortController();
    git.run.mockResolvedValue('branch');
    const run = () => execGitFileAsync(['branch'], 'project', undefined, signal);
    await expect(withDurableCreationGit(git, run)).resolves.toBe('branch');
    expect(git.run).toHaveBeenCalledWith(['branch'], 'project', signal);
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe('agent storage', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(join(tmpdir(), 'agent-git-')); });
  afterEach(() => removeTestTempDirSync(root));

  it('creates missing parents only for local work', async () => {
    const dir = join(root, 'agents', 'new');
    await expect(withDurableCreationGit(importGit(), () => ensureCreationDirectory(dir)))
      .rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.existsSync(join(root, 'agents'))).toBe(false);
    await ensureCreationDirectory(dir);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });

  it('checks consent and verifies the filesystem on both sides of creation', async () => {
    const git = importGit();
    const dir = join(root, 'agent');
    const observations: boolean[] = [];
    git.assertFilesystem.mockImplementation(() => observations.push(fs.existsSync(dir)));
    await withDurableCreationGit(git, async () => {
      await ensureCreationDirectory(dir);
      expect(git.assertConsent).toHaveBeenCalledBefore(git.assertFilesystem);
      expect(observations).toEqual([false, true]);
      await ensureCreationDirectory(dir);
      expect(fs.statSync(dir).isDirectory()).toBe(true);
    });
  });

  it('does not create a directory when the handoff controller has changed', async () => {
    const dir = join(root, 'agent');
    const revoked = () => { throw new Error('revoked'); };
    const create = () => withDurableCreationGit(importGit(), () => ensureCreationDirectory(dir));
    await expect(withHandoffControlAuthority(revoked, create)).rejects.toThrow('revoked');
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('preserves existing files and refuses links to directories during import', async () => {
    const file = join(root, 'file');
    const target = join(root, 'target');
    const link = join(root, 'link');
    fs.writeFileSync(file, 'saved');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, 'junction');
    for (const dir of [file, link]) {
      await expect(withDurableCreationGit(importGit(), () => ensureCreationDirectory(dir))).rejects.toThrow(/preserved/);
    }
    expect(fs.readFileSync(file, 'utf8')).toBe('saved');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });
});

describe('local Git invocation', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('sends separate arguments, C locale, non-interactive prompt, windowsHide, and cancellation through', async () => {
    vi.stubEnv('LC_ALL', 'fr_FR.UTF-8');
    vi.stubEnv('LANGUAGE', 'de');
    vi.stubEnv('GIT_TERMINAL_PROMPT', '1');
    vi.stubEnv('GIT_DIR', '/ambient/.git');
    const args = ['branch', 'a b'];
    const { signal } = new AbortController();
    await expect(execGitFileAsync(args, 'project', 1024, signal)).resolves.toBe('output\n');
    expect(execFile).toHaveBeenCalledWith('git', args, expect.objectContaining({
      cwd: 'project',
      encoding: 'utf-8',
      maxBuffer: 1024,
      windowsHide: true,
      signal,
      env: expect.objectContaining({
        LC_ALL: 'C',
        LANGUAGE: 'C',
        GIT_TERMINAL_PROMPT: '0',
      }),
    }), expect.any(Function));
    const opts = execFile.mock.calls.at(-1)![2] as { env: NodeJS.ProcessEnv };
    expect(opts.env.GIT_DIR).toBeUndefined();
  });

  it('rejects with the command error', async () => {
    const failure = new Error('git failed');
    execFile.mockImplementationOnce((_file, _args, _options, done) => done(failure, 'partial'));
    await expect(execGitFileAsync(['branch'], 'project')).rejects.toBe(failure);
  });

  it('checks remote authority before spawning Git', async () => {
    const revoked = () => { throw new Error('revoked'); };
    await expect(withRemoteManagementAuthority(revoked, () => execGitFileAsync(['branch'], 'project')))
      .rejects.toThrow('revoked');
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe('branch ownership', () => {
  const worktreePath = join('agents', 'robin');
  it('requires a branch and honors an explicit ownership decision over the naming convention', () => {
    expect(ownsAgentBranch({ branchOwned: true })).toBe(false);
    expect(ownsAgentBranch({ branch: 'feature', branchOwned: true })).toBe(true);
    expect(ownsAgentBranch({ branch: 'robin/standby', worktreePath, branchOwned: false })).toBe(false);
  });

  it('owns only the matching worktree standby branch for legacy records', () => {
    expect(ownsAgentBranch({ branch: 'robin/standby', worktreePath })).toBe(true);
    expect(ownsAgentBranch({ branch: 'robin/standby' })).toBe(false);
    expect(ownsAgentBranch({ branch: 'other/standby', worktreePath })).toBe(false);
    expect(ownsAgentBranch({ branch: 'robin/main', worktreePath })).toBe(false);
  });
});
