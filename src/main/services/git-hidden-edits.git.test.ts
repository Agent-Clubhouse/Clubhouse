import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Real git integration tests for #6412: tracked files marked --skip-worktree
// or --assume-unchanged with local edits must be detected before deletion,
// counted as uncommitted work, and refused (never silently committed or
// silently destroyed) by save-before-delete.

const base = vi.hoisted(() => ({ dir: '' }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => base.dir }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-settings-service', () => ({
  readProjectAgentDefaults: vi.fn(async () => ({})),
}));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./chat-idle-settings', () => ({ setAgentIdleSleep: vi.fn() }));

import {
  clearAgentConfigCache,
  deleteCommitAndPush,
  deleteWithCleanupBranch,
  disposeHelper,
  flushAllAgentConfigs,
  getDisposeChecks,
  getWorktreeStatus,
  resolveHelpersForDelete,
} from './agent-config';
import { agentScratchDir } from './agent-scratch';
import { beginClubhouseDelivery, uncommittedChanges, uncommittedPorcelain } from './clubhouse-owned-files';
import { findHiddenGitEdits } from './git-hidden-edits';
import { saveWorktreeBeforeDelete } from './save-worktree-before-delete';
import type { DurableAgentConfig } from '../../shared/types';

const ORCH_ID = 'durable_1_orch';
const HELPER_ID = 'durable_2_helper';
const IDENTITY_ENV_KEYS = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL'] as const;
const SAVED_ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'XDG_CONFIG_HOME', ...IDENTITY_ENV_KEYS] as const;

let root: string;
let project: string;
let wt: string;
let savedEnv: Record<string, string | undefined>;

function git(args: string[], cwd = project): string {
  return execFileSync('git', [
    '-c', 'user.name=Clubhouse Test',
    '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false',
    ...args,
  ], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function writeFile(dir: string, rel: string, content: string): void {
  const full = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function listObjects(dir: string): string[] {
  return git(['rev-list', '--all', '--objects'], dir).trim().split('\n').filter(Boolean).sort();
}

function revOrNull(ref: string, cwd = project): string | null {
  try {
    return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd).trim();
  } catch {
    return null;
  }
}

function agentRow(id = HELPER_ID): DurableAgentConfig | undefined {
  const rows = JSON.parse(fs.readFileSync(path.join(project, '.clubhouse', 'agents.json'), 'utf-8')) as DurableAgentConfig[];
  return rows.find((r) => r.id === id);
}

beforeEach(() => {
  clearAgentConfigCache();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-hidden-git-'));
  base.dir = path.join(root, 'base');
  const emptyConfig = path.join(root, 'empty.gitconfig');
  fs.writeFileSync(emptyConfig, '[core]\n\tautocrlf = false\n[commit]\n\tgpgsign = false\n[user]\n\tuseConfigOnly = true\n');
  savedEnv = Object.fromEntries(SAVED_ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.XDG_CONFIG_HOME = root;
  for (const key of IDENTITY_ENV_KEYS) delete process.env[key];

  project = path.join(root, 'project');
  fs.mkdirSync(project);
  git(['init', '-q']);
  git(['checkout', '-q', '-b', 'main']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'user.name', 'Clubhouse Test']);
  git(['config', 'user.email', 'test@example.com']);
  writeFile(project, '.gitignore', '.clubhouse/\n');
  writeFile(project, 'README.md', 'readme\n');
  writeFile(project, 'src/config.ts', 'export const env = "prod";\n');
  writeFile(project, 'src/other.ts', 'export const other = 1;\n');
  writeFile(project, 'sparse/only.txt', 'sparse content\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);

  const orchWt = path.join(project, '.clubhouse', 'agents', 'orch');
  wt = path.join(project, '.clubhouse', 'agents', 'helper');
  git(['worktree', 'add', '-q', '-b', 'orch/standby', orchWt, 'main']);
  git(['worktree', 'add', '-q', '-b', 'helper/standby', wt, 'main']);

  const mainSha = git(['rev-parse', 'main']).trim();
  const agents: DurableAgentConfig[] = [
    {
      id: ORCH_ID, name: 'orch', color: 'indigo', createdAt: '2026-12-25T00:00:00.000Z',
      worktreePath: orchWt, branch: 'orch/standby', branchOwned: true, branchStartSha: mainSha,
    },
    {
      id: HELPER_ID, name: 'helper', color: 'blue', createdAt: '2026-12-25T00:00:00.000Z',
      worktreePath: wt, branch: 'helper/standby', branchOwned: true, branchStartSha: mainSha,
      parentAgentId: ORCH_ID,
    },
  ];
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify(agents, null, 2));
});

afterEach(async () => {
  await flushAllAgentConfigs();
  clearAgentConfigCache();
  for (const key of SAVED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  removeTestTempDirSync(root);
});

describe('hidden Git edit detection (#6412)', () => {
  it.each(['skip-worktree', 'assume-unchanged'] as const)(
    'detects edited files marked --%s without clearing the flag or writing objects',
    async (mark) => {
      git(['update-index', `--${mark}`, 'src/config.ts'], wt);
      writeFile(wt, 'src/config.ts', 'export const env = "local-dev";\n');

      // Git status alone is blind to the edit.
      expect(git(['status', '--porcelain'], wt).trim()).toBe('');

      const objectsBefore = listObjects(project);
      const flagsBefore = git(['ls-files', '-v', '-z', '--', 'src/config.ts'], wt);

      const hidden = await findHiddenGitEdits(wt);
      expect(hidden).toEqual([
        { path: 'src/config.ts', status: 'M', hiddenByGit: mark, marks: [mark] },
      ]);

      const changes = await uncommittedChanges(wt);
      expect(changes).toEqual([
        { path: 'src/config.ts', status: 'M', staged: false, hiddenByGit: mark },
      ]);
      expect(await uncommittedPorcelain(wt)).toEqual([' M src/config.ts']);

      const status = await getWorktreeStatus(project, HELPER_ID);
      expect(status.isValid).toBe(true);
      expect(status.checkError).toBeUndefined();
      expect(status.uncommittedFiles).toEqual([
        { path: 'src/config.ts', status: 'M', staged: false, hiddenByGit: mark },
      ]);

      // Read-only guarantee: flag stays set and no objects were created.
      expect(git(['ls-files', '-v', '-z', '--', 'src/config.ts'], wt)).toBe(flagsBefore);
      expect(listObjects(project)).toEqual(objectsBefore);
    },
  );

  it('detects a file marked with both --skip-worktree and --assume-unchanged (lowercase s)', async () => {
    git(['update-index', '--skip-worktree', 'src/config.ts'], wt);
    git(['update-index', '--assume-unchanged', 'src/config.ts'], wt);
    writeFile(wt, 'src/config.ts', 'export const env = "both-marks";\n');

    expect(git(['ls-files', '-v', '--', 'src/config.ts'], wt).trim()).toBe('s src/config.ts');
    const hidden = await findHiddenGitEdits(wt);
    expect(hidden).toEqual([
      { path: 'src/config.ts', status: 'M', hiddenByGit: 'skip-worktree', marks: ['skip-worktree', 'assume-unchanged'] },
    ]);

    const status = await getWorktreeStatus(project, HELPER_ID);
    expect(status.uncommittedFiles).toEqual([
      { path: 'src/config.ts', status: 'M', staged: false, hiddenByGit: 'skip-worktree' },
    ]);
  });

  it.each(['skip-worktree', 'assume-unchanged'] as const)(
    'does not report unedited files marked --%s',
    async (mark) => {
      git(['update-index', `--${mark}`, 'src/config.ts'], wt);

      expect(await findHiddenGitEdits(wt)).toEqual([]);
      expect(await uncommittedPorcelain(wt)).toEqual([]);
      const status = await getWorktreeStatus(project, HELPER_ID);
      expect(status.uncommittedFiles).toEqual([]);
      expect((await getDisposeChecks(project, HELPER_ID)).dirty).toBe(0);
    },
  );

  it('ignores CRLF-only conversion differences under core.autocrlf=true, but catches real edits', async () => {
    git(['config', 'core.autocrlf', 'true'], wt);
    git(['update-index', '--skip-worktree', 'src/config.ts'], wt);
    writeFile(wt, 'src/config.ts', 'export const env = "prod";\r\n');

    expect(await findHiddenGitEdits(wt)).toEqual([]);

    writeFile(wt, 'src/config.ts', 'export const env = "edited";\r\n');
    expect(await findHiddenGitEdits(wt)).toEqual([
      { path: 'src/config.ts', status: 'M', hiddenByGit: 'skip-worktree', marks: ['skip-worktree'] },
    ]);
  });

  it('ignores sparse-checkout missing skip-worktree files while still catching edited checked-out files', async () => {
    git(['sparse-checkout', 'set', '--cone', 'src'], wt);
    expect(fs.existsSync(path.join(wt, 'sparse', 'only.txt'))).toBe(false);
    // Confirm git marked sparse/only.txt with S.
    expect(git(['ls-files', '-v', '--', 'sparse/only.txt'], wt).trim()).toBe('S sparse/only.txt');

    expect(await findHiddenGitEdits(wt)).toEqual([]);
    expect((await getWorktreeStatus(project, HELPER_ID)).uncommittedFiles).toEqual([]);
    expect((await getDisposeChecks(project, HELPER_ID)).dirty).toBe(0);

    // An edited assume-unchanged file inside the sparse checkout is still caught while sparse/only.txt stays ignored.
    git(['update-index', '--assume-unchanged', 'src/config.ts'], wt);
    writeFile(wt, 'src/config.ts', 'export const env = "changed";\n');
    expect(git(['status', '--porcelain'], wt).trim()).toBe('');
    expect((await getWorktreeStatus(project, HELPER_ID)).uncommittedFiles).toEqual([
      { path: 'src/config.ts', status: 'M', staged: false, hiddenByGit: 'assume-unchanged' },
    ]);
  });

  it('ignores manually marked skip-worktree (S) and both-marked (s) files missing on disk while catching edited ones', async () => {
    git(['update-index', '--skip-worktree', 'sparse/only.txt', 'src/other.ts', 'src/config.ts'], wt);
    git(['update-index', '--assume-unchanged', 'src/other.ts'], wt);
    fs.unlinkSync(path.join(wt, 'sparse', 'only.txt'));
    fs.unlinkSync(path.join(wt, 'src', 'other.ts'));
    writeFile(wt, 'src/config.ts', 'export const env = "manual-skip";\n');

    expect(git(['ls-files', '-v', '--', 'sparse/only.txt'], wt).trim()).toBe('S sparse/only.txt');
    expect(git(['ls-files', '-v', '--', 'src/other.ts'], wt).trim()).toBe('s src/other.ts');
    expect(git(['status', '--porcelain'], wt).trim()).toBe('');
    expect((await getWorktreeStatus(project, HELPER_ID)).uncommittedFiles).toEqual([
      { path: 'src/config.ts', status: 'M', staged: false, hiddenByGit: 'skip-worktree' },
    ]);
  });

  it('detects a deleted bare --assume-unchanged file as D and blocks helper disposal', async () => {
    git(['update-index', '--assume-unchanged', 'src/config.ts'], wt);
    fs.unlinkSync(path.join(wt, 'src', 'config.ts'));

    expect(git(['status', '--porcelain'], wt).trim()).toBe('');
    expect(git(['ls-files', '-v', '--', 'src/config.ts'], wt).trim()).toBe('h src/config.ts');

    expect(await findHiddenGitEdits(wt)).toEqual([
      { path: 'src/config.ts', status: 'D', hiddenByGit: 'assume-unchanged', marks: ['assume-unchanged'] },
    ]);
    expect(await uncommittedPorcelain(wt)).toEqual([' D src/config.ts']);
    expect((await getWorktreeStatus(project, HELPER_ID)).uncommittedFiles).toEqual([
      { path: 'src/config.ts', status: 'D', staged: false, hiddenByGit: 'assume-unchanged' },
    ]);

    expect((await getDisposeChecks(project, HELPER_ID)).dirty).toBe(1);
    const single = await disposeHelper(project, HELPER_ID);
    expect(single.ok).toBe(false);
    expect(fs.existsSync(wt)).toBe(true);

    const cascade = await resolveHelpersForDelete(project, ORCH_ID, 'dispose');
    expect(cascade.ok).toBe(false);
    expect(cascade.blocked?.[0]).toMatchObject({ agentId: HELPER_ID, checks: { dirty: 1 } });
  });

  it('handles spaces, quotes, Unicode, and leading dashes in filenames cleanly', async () => {
    const specialFiles = [
      'dir with spaces/file name.txt',
      'unicode/café 日本語.txt',
      '-leading-dash.txt',
      ...(process.platform === 'win32' ? [] : ['quote "name".txt']),
    ];
    for (const rel of specialFiles) writeFile(wt, rel, `initial ${rel}\n`);
    git(['add', '--', ...specialFiles], wt);
    git(['commit', '-q', '-m', 'special names'], wt);

    for (const rel of specialFiles) git(['update-index', '--skip-worktree', '--', rel], wt);
    // Unedited special files must stay clean.
    expect(await findHiddenGitEdits(wt)).toEqual([]);

    // Edit every special file and verify exact unquoted names are reported.
    for (const rel of specialFiles) writeFile(wt, rel, `edited ${rel}\n`);
    const status = await getWorktreeStatus(project, HELPER_ID);
    expect(status.uncommittedFiles.map((f) => ({ path: f.path, hiddenByGit: f.hiddenByGit })).sort((a, b) => a.path.localeCompare(b.path)))
      .toEqual(specialFiles.map((rel) => ({ path: rel, hiddenByGit: 'skip-worktree' })).sort((a, b) => a.path.localeCompare(b.path)));
  });

  it.skipIf(process.platform === 'win32')('handles symlinks, symlink replacements, directories, and mode changes safely', async () => {
    fs.symlinkSync('README.md', path.join(wt, 'doc-link'));
    git(['add', 'doc-link'], wt);
    git(['commit', '-q', '-m', 'add symlink'], wt);

    git(['update-index', '--assume-unchanged', 'doc-link'], wt);
    expect(await findHiddenGitEdits(wt)).toEqual([]);

    // Changing symlink target is detected.
    fs.unlinkSync(path.join(wt, 'doc-link'));
    fs.symlinkSync('src/config.ts', path.join(wt, 'doc-link'));
    expect(await findHiddenGitEdits(wt)).toEqual([
      { path: 'doc-link', status: 'M', hiddenByGit: 'assume-unchanged', marks: ['assume-unchanged'] },
    ]);

    // Replacing a tracked regular file with a symlink pointing outside (even with identical content) is detected without following.
    const outsideFile = path.join(root, 'outside.ts');
    fs.writeFileSync(outsideFile, 'export const env = "prod";\n');
    git(['update-index', '--skip-worktree', 'src/config.ts'], wt);
    fs.unlinkSync(path.join(wt, 'src/config.ts'));
    fs.symlinkSync(outsideFile, path.join(wt, 'src/config.ts'));

    // Replacing a tracked regular file with a directory is detected.
    git(['update-index', '--skip-worktree', 'src/other.ts'], wt);
    fs.unlinkSync(path.join(wt, 'src/other.ts'));
    fs.mkdirSync(path.join(wt, 'src/other.ts'));

    const paths = (await findHiddenGitEdits(wt)).map((e) => e.path).sort();
    expect(paths).toEqual(['doc-link', 'src/config.ts', 'src/other.ts']);

    // Mode change on a marked regular file respects core.fileMode.
    git(['update-index', '--assume-unchanged', 'README.md'], wt);
    fs.chmodSync(path.join(wt, 'README.md'), 0o755);
    expect((await findHiddenGitEdits(wt)).map((e) => e.path)).toContain('README.md');
    git(['config', 'core.fileMode', 'false'], wt);
    expect((await findHiddenGitEdits(wt)).map((e) => e.path)).not.toContain('README.md');
  });

  it('merges a staged change with a hidden disk edit on the same file without duplicating rows', async () => {
    writeFile(wt, 'src/config.ts', 'export const env = "staged";\n');
    git(['add', 'src/config.ts'], wt);
    git(['update-index', '--skip-worktree', 'src/config.ts'], wt);
    writeFile(wt, 'src/config.ts', 'export const env = "hidden-disk";\n');

    expect(git(['status', '--porcelain'], wt)).toBe('M  src/config.ts\n');
    const status = await getWorktreeStatus(project, HELPER_ID);
    expect(status.uncommittedFiles).toEqual([
      { path: 'src/config.ts', status: 'M', staged: true, hiddenByGit: 'skip-worktree' },
    ]);
  });

  it('keeps untouched Clubhouse-delivered files clean even when marked skip-worktree, and reports user edits', async () => {
    writeFile(wt, 'CLAUDE.md', 'committed\n');
    git(['add', 'CLAUDE.md'], wt);
    git(['commit', '-q', '-m', 'add CLAUDE.md'], wt);

    const delivery = await beginClubhouseDelivery(wt, ['CLAUDE.md']);
    writeFile(wt, 'CLAUDE.md', 'delivered instructions\n');
    await delivery.record('CLAUDE.md', 'delivered instructions\n');
    git(['update-index', '--skip-worktree', 'CLAUDE.md'], wt);

    expect((await getWorktreeStatus(project, HELPER_ID)).uncommittedFiles).toEqual([]);

    writeFile(wt, 'CLAUDE.md', 'user edited instructions\n');
    expect((await getWorktreeStatus(project, HELPER_ID)).uncommittedFiles).toEqual([
      { path: 'CLAUDE.md', status: 'M', staged: false, hiddenByGit: 'skip-worktree' },
    ]);
  });
});

describe('helper disposal & scratch worktree loss checks (#6412)', () => {
  it.each(['skip-worktree', 'assume-unchanged'] as const)(
    'blocks helper disposal when the helper worktree has an edited --%s file',
    async (mark) => {
      git(['update-index', `--${mark}`, 'src/config.ts'], wt);
      writeFile(wt, 'src/config.ts', 'export const env = "edited";\n');

      const checks = await getDisposeChecks(project, HELPER_ID);
      expect(checks.dirty).toBe(1);

      const single = await disposeHelper(project, HELPER_ID);
      expect(single.ok).toBe(false);
      expect(fs.existsSync(wt)).toBe(true);
      expect(fs.readFileSync(path.join(wt, 'src/config.ts'), 'utf-8')).toBe('export const env = "edited";\n');

      const cascade = await resolveHelpersForDelete(project, ORCH_ID, 'dispose');
      expect(cascade.ok).toBe(false);
      expect(cascade.blocked?.[0]).toMatchObject({ agentId: HELPER_ID, checks: { dirty: 1 } });
      expect(fs.existsSync(wt)).toBe(true);
    },
  );

  it('blocks helper disposal when a temporary scratch worktree has an edited --skip-worktree file', async () => {
    const scratchDir = path.join(agentScratchDir(HELPER_ID)!, 'tmp-wt');
    git(['worktree', 'add', '-q', '--detach', scratchDir, 'main']);
    git(['update-index', '--skip-worktree', 'src/config.ts'], scratchDir);
    writeFile(scratchDir, 'src/config.ts', 'export const env = "scratch-edit";\n');

    const checks = await getDisposeChecks(project, HELPER_ID);
    expect(checks.dirty).toBe(1);
    expect(checks.scratch).toHaveLength(1);
    expect(checks.scratch?.[0].dirty).toBe(1);

    const disposed = await disposeHelper(project, HELPER_ID);
    expect(disposed.ok).toBe(false);
    expect(fs.existsSync(scratchDir)).toBe(true);
    expect(fs.readFileSync(path.join(scratchDir, 'src/config.ts'), 'utf-8')).toBe('export const env = "scratch-edit";\n');
  });

  it('allows helper disposal when sparse-checkout leaves skip-worktree files missing on disk', async () => {
    git(['sparse-checkout', 'set', '--cone', 'src'], wt);
    expect(fs.existsSync(path.join(wt, 'sparse', 'only.txt'))).toBe(false);

    const disposed = await disposeHelper(project, HELPER_ID);
    expect(disposed).toMatchObject({ ok: true });
    expect(fs.existsSync(wt)).toBe(false);
  });
});

describe('save-before-delete refuses hidden edits without committing or deleting (#6412)', () => {
  const MODES = [
    { name: 'commit-push', run: deleteCommitAndPush, branch: 'helper/standby' },
    { name: 'cleanup-branch', run: deleteWithCleanupBranch, branch: 'helper/cleanup' },
  ] as const;

  it.each(
    MODES.flatMap((m) => (['skip-worktree', 'assume-unchanged'] as const).map((mark) => ({ ...m, mark }))),
  )('$name refuses edited --$mark file, creates no objects/commits/branches, and keeps files intact', async ({ run, branch, mark }) => {
    const remote = path.join(root, 'remote.git');
    git(['init', '-q', '--bare', remote], root);
    git(['remote', 'add', 'origin', remote]);

    git(['update-index', `--${mark}`, 'src/config.ts'], wt);
    writeFile(wt, 'src/config.ts', 'export const env = "secret-local-edit";\n');
    // Also add an ordinary uncommitted file to verify nothing is partially committed.
    writeFile(wt, 'notes.txt', 'ordinary change\n');

    const mainSha = revOrNull('main');
    const objectsBefore = listObjects(project);
    const flagsBefore = git(['ls-files', '-v', '-z', '--', 'src/config.ts'], wt);

    const result = await run(project, HELPER_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.message).toContain('"src/config.ts"');
    expect(result.message).toContain(mark);
    expect(result.message).toContain(`git update-index --no-${mark} -- src/config.ts`);
    expect(result.message).toContain('Nothing was deleted');

    // Worktree, edits, branch, flags, git objects, and remote are all untouched.
    expect(fs.existsSync(wt)).toBe(true);
    expect(fs.readFileSync(path.join(wt, 'src/config.ts'), 'utf-8')).toBe('export const env = "secret-local-edit";\n');
    expect(fs.readFileSync(path.join(wt, 'notes.txt'), 'utf-8')).toBe('ordinary change\n');
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt).trim()).toBe('helper/standby');
    expect(git(['ls-files', '-v', '-z', '--', 'src/config.ts'], wt)).toBe(flagsBefore);
    expect(agentRow()?.worktreePath).toBe(wt);
    expect(listObjects(project)).toEqual(objectsBefore);
    expect(revOrNull('helper/standby')).toBe(mainSha);
    if (branch !== 'helper/standby') expect(revOrNull(branch)).toBeNull();
    expect(git(['for-each-ref'], remote).trim()).toBe('');
  });

  it.each(MODES)('$name refuses a deleted bare --assume-unchanged file without committing or deleting', async ({ run, branch }) => {
    const remote = path.join(root, 'remote.git');
    git(['init', '-q', '--bare', remote], root);
    git(['remote', 'add', 'origin', remote]);

    git(['update-index', '--assume-unchanged', 'src/config.ts'], wt);
    fs.unlinkSync(path.join(wt, 'src', 'config.ts'));

    const mainSha = revOrNull('main');
    const objectsBefore = listObjects(project);

    const result = await run(project, HELPER_ID);
    await flushAllAgentConfigs();

    expect(result.ok).toBe(false);
    expect(result.message).toContain('"src/config.ts"');
    expect(result.message).toContain('assume-unchanged');
    expect(result.message).toContain('git update-index --no-assume-unchanged -- src/config.ts');
    expect(result.message).toContain('Nothing was deleted');
    expect(fs.existsSync(wt)).toBe(true);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt).trim()).toBe('helper/standby');
    expect(agentRow()?.worktreePath).toBe(wt);
    expect(listObjects(project)).toEqual(objectsBefore);
    expect(revOrNull('helper/standby')).toBe(mainSha);
    if (branch !== 'helper/standby') expect(revOrNull(branch)).toBeNull();
    expect(git(['for-each-ref'], remote).trim()).toBe('');
  });

  it('refuses when a file has a staged change AND a hidden disk edit under --skip-worktree', async () => {
    writeFile(wt, 'src/config.ts', 'export const env = "staged";\n');
    git(['add', 'src/config.ts'], wt);
    git(['update-index', '--skip-worktree', 'src/config.ts'], wt);
    writeFile(wt, 'src/config.ts', 'export const env = "hidden-after-stage";\n');

    const agent = agentRow()!;
    await expect(saveWorktreeBeforeDelete(wt, agent, { commitMessage: 'Save' }))
      .rejects.toThrow(/src\/config\.ts.*skip-worktree/);
    expect(fs.readFileSync(path.join(wt, 'src/config.ts'), 'utf-8')).toBe('export const env = "hidden-after-stage";\n');
  });

  it('saves and deletes normally when marked files are unedited or sparse-checkout missing', async () => {
    const remote = path.join(root, 'remote.git');
    git(['init', '-q', '--bare', remote], root);
    git(['remote', 'add', 'origin', remote]);

    git(['sparse-checkout', 'set', '--cone', 'src'], wt);
    git(['update-index', '--assume-unchanged', 'src/config.ts'], wt);
    writeFile(wt, 'src/other.ts', 'export const other = 2;\n');

    const result = await deleteCommitAndPush(project, HELPER_ID);
    await flushAllAgentConfigs();

    expect(result).toMatchObject({ ok: true });
    expect(fs.existsSync(wt)).toBe(false);
    expect(agentRow()).toBeUndefined();
    const tip = revOrNull('refs/remotes/origin/helper/standby');
    expect(tip).not.toBeNull();
    expect(git(['show', `${tip}:src/other.ts`]).trim()).toBe('export const other = 2;');
    expect(git(['show', `${tip}:sparse/only.txt`]).trim()).toBe('sparse content');
  });
});
