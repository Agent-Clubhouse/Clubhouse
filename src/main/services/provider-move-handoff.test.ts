import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { canonical } from '../../shared/canonical';
import type { DurableAgentConfig, GitInfo, Project } from '../../shared/types';

const state = vi.hoisted(() => ({
  userData: '',
  durable: null as DurableAgentConfig | null,
  registry: new Map<string, { projectPath: string; orchestrator?: string; runtime?: string }>(),
  helpers: [] as Array<{ projectPath: string; config: DurableAgentConfig; controllerHelper?: true }>,
  projects: [] as Project[],
  gitByPath: new Map<string, GitInfo>(),
  runningIds: new Set<string>(),
  stoppingIds: new Set<string>(),
  spawningIds: new Set<string>(),
  chatStates: new Map<string, string>(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => state.userData },
}));

vi.mock('./agent-config', () => ({
  getDurableConfig: vi.fn(async () => state.durable),
  isSameProject: vi.fn(async (a: string, b: string) => path.resolve(a) === path.resolve(b)),
}));

vi.mock('./agent-registry', () => ({
  agentRegistry: {
    get: (id: string) => state.registry.get(id),
  },
}));

vi.mock('./agent-system', () => ({
  isAgentRunning: (id: string) => state.runningIds.has(id),
  isAgentStopping: (id: string) => state.stoppingIds.has(id),
}));

vi.mock('./agent-runtime', () => ({
  getAgentRuntime: (id: string) => {
    const s = state.chatStates.get(id);
    return s ? { kind: 'chat', getState: () => s } : undefined;
  },
}));

vi.mock('./helper-activity', () => ({
  isHelperSpawning: (id: string) => state.spawningIds.has(id),
}));

vi.mock('./helper-index', () => ({
  listHelpersEverywhere: vi.fn(async () => state.helpers),
}));

vi.mock('./project-store', () => ({
  list: vi.fn(async () => state.projects),
}));

vi.mock('./git-service', () => ({
  getGitInfo: vi.fn(async (dir: string) => state.gitByPath.get(dir) ?? {
    branch: '',
    branches: [],
    status: [],
    log: [],
    hasGit: false,
    ahead: 0,
    behind: 0,
    remote: '',
    stashCount: 0,
    hasConflicts: false,
  }),
}));

vi.mock('./clubhouse-owned-files', () => ({
  withoutClubhouseOwnedChanges: vi.fn(async (_dir: string, status: unknown[]) => status),
}));

import {
  clearMoveHandoff,
  formatMoveHandoffForWake,
  MAX_MOVE_HANDOFF_FILE_BYTES,
  MAX_MOVE_HANDOFF_SUMMARY_CHARS,
  MOVE_HANDOFF_FILENAME,
  readMoveHandoff,
  sanitizeText,
  writeMoveHandoff,
  type ProviderMoveHandoff,
} from './provider-move-handoff';
import { transcriptPath } from './agent-runtime/chat-transcript';
import * as agentConfig from './agent-config';
import * as gitService from './git-service';
import * as projectStore from './project-store';

function handoffPath(agentId: string): string {
  return path.join(path.dirname(transcriptPath(agentId, 'placeholder')), MOVE_HANDOFF_FILENAME);
}

function makeSignedHandoff(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    version: 1,
    handoffId: 'handoff-1',
    agentId: 'agent-1',
    projectPath: '/proj/main',
    writtenAt: '2026-12-16T00:00:00.000Z',
    fromProvider: 'claude-code',
    summary: 'In flight work',
    helpers: [],
    ...overrides,
  };
  const digest = crypto.createHash('sha256').update(canonical(body)).digest('hex');
  return { ...body, digest };
}

describe('provider-move-handoff (#5886)', () => {
  let worktreeDir: string;

  beforeEach(async () => {
    state.userData = await fsp.mkdtemp(path.join(os.tmpdir(), 'provider-move-handoff-'));
    worktreeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'provider-move-wt-'));
    state.durable = {
      id: 'agent-1',
      name: 'lead',
      color: 'blue',
      createdAt: '2026-12-16T00:00:00.000Z',
      orchestrator: 'claude-code',
      branch: 'feat/work',
      worktreePath: worktreeDir,
    };
    state.registry.clear();
    state.registry.set('agent-1', { projectPath: '/proj/main', orchestrator: 'claude-code', runtime: 'chat' });
    state.helpers = [];
    state.projects = [{ id: 'p1', name: 'main-app', displayName: 'Main App', path: '/proj/main' } as Project];
    state.gitByPath.clear();
    state.runningIds.clear();
    state.stoppingIds.clear();
    state.spawningIds.clear();
    state.chatStates.clear();
  });

  afterEach(async () => {
    await fsp.rm(state.userData, { recursive: true, force: true });
    await fsp.rm(worktreeDir, { recursive: true, force: true });
  });

  it('writes a verified handoff with live helper inventory and worktree dirty count without modifying uncommitted worktree files', async () => {
    const wipFile = path.join(worktreeDir, 'wip.ts');
    await fsp.writeFile(wipFile, 'export const inFlight = 42;\n', 'utf8');

    state.gitByPath.set(worktreeDir, {
      branch: 'feat/work',
      branches: ['feat/work'],
      status: [{ path: 'wip.ts', status: 'M', staged: false }, { path: 'notes.md', status: '?', staged: false }],
      log: [{ hash: 'abcdef1234567890', shortHash: 'abcdef1', subject: 'WIP', author: 'dev', date: '2026-12-16' }],
      hasGit: true,
      ahead: 1,
      behind: 0,
      remote: 'origin',
      stashCount: 0,
      hasConflicts: false,
    });

    const helperWt = path.join(worktreeDir, 'helper-wt');
    state.helpers = [
      {
        projectPath: '/proj/main',
        config: {
          id: 'helper-1',
          name: 'impl-helper',
          color: 'teal',
          createdAt: '2026-12-16T00:00:00.000Z',
          parentAgentId: 'agent-1',
          orchestrator: 'codex-cli',
          model: 'gpt-5.4',
          branch: 'helper/part-a',
          worktreePath: helperWt,
        },
      },
      {
        projectPath: '/proj/main',
        config: {
          id: 'helper-2',
          name: 'review-helper',
          color: 'orange',
          createdAt: '2026-12-16T00:00:00.000Z',
          parentAgentId: 'agent-1',
          orchestrator: 'claude-code',
          branch: 'helper/review',
        },
      },
    ];
    state.runningIds.add('helper-1');
    state.chatStates.set('helper-1', 'idle');
    state.gitByPath.set(helperWt, {
      branch: 'helper/part-a',
      branches: ['helper/part-a'],
      status: [{ path: 'src/a.ts', status: 'M', staged: false }],
      log: [],
      hasGit: true,
      ahead: 2,
      behind: 1,
      remote: 'origin',
      stashCount: 0,
      hasConflicts: false,
    });

    const written = await writeMoveHandoff('agent-1', '/proj/main', 'In flight: implementing Part 2.\nNext: run verification.');
    expect(written.helperCount).toBe(2);
    expect(written.dirtyFiles).toBe(2);
    expect(written.bytes).toBeGreaterThan(0);
    expect(written.bytes).toBeLessThanOrEqual(MAX_MOVE_HANDOFF_FILE_BYTES);
    expect(written.handoff.version).toBe(1);
    expect(written.handoff.fromProvider).toBe('claude-code');
    expect(written.handoff.worktree).toEqual({ branch: 'feat/work', head: 'abcdef1', dirtyFiles: 2 });
    expect(written.handoff.helpers).toEqual([
      {
        helperId: 'helper-1',
        name: 'impl-helper',
        project: 'Main App',
        status: 'idle',
        branch: 'helper/part-a',
        provider: 'codex-cli',
        model: 'gpt-5.4',
        dirty: 1,
        ahead: 2,
        behind: 1,
      },
      {
        helperId: 'helper-2',
        name: 'review-helper',
        project: 'Main App',
        status: 'sleeping',
        branch: 'helper/review',
        provider: 'claude-code',
        model: null,
        dirty: 0,
        ahead: 0,
        behind: 0,
      },
    ]);

    // Verify worktree was never polluted or modified.
    expect(await fsp.readdir(worktreeDir)).toEqual(['wip.ts']);
    expect(await fsp.readFile(wipFile, 'utf8')).toBe('export const inFlight = 42;\n');

    // Verify 0600 permissions on POSIX.
    const file = handoffPath('agent-1');
    if (process.platform !== 'win32') {
      expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
    }

    // Verify readMoveHandoff returns exact verified record.
    const loaded = await readMoveHandoff('agent-1');
    expect(loaded).toEqual(written.handoff);
  });

  it('redacts secrets and strips ANSI/control characters before persisting', async () => {
    const fakeKey = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const fakePat = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';
    const written = await writeMoveHandoff(
      'agent-1',
      '/proj/main',
      `Continue with \x1b[31mred\x1b[0m\x07 using ${fakeKey} and ${fakePat}`,
    );

    expect(written.handoff.summary).not.toContain(fakeKey);
    expect(written.handoff.summary).not.toContain(fakePat);
    expect(written.handoff.summary).not.toContain('\x1b');
    expect(written.handoff.summary).not.toContain('\x07');
    expect(written.handoff.summary).toContain('Continue with red');

    const rawOnDisk = await fsp.readFile(handoffPath('agent-1'), 'utf8');
    expect(rawOnDisk).not.toContain(fakeKey);
    expect(rawOnDisk).not.toContain(fakePat);
  });

  it('distinguishes absence from an unverified handoff for a strict move check', async () => {
    const strict = () => readMoveHandoff('agent-1', { strict: true });
    await expect(strict()).resolves.toBeNull();
    const { handoff } = await writeMoveHandoff('agent-1', '/proj/main', 'Initial handoff');
    await expect(strict()).resolves.toEqual(handoff);
    const file = handoffPath('agent-1');
    for (const bytes of ['{invalid', JSON.stringify({ ...handoff, summary: 'Changed' }), 'x'.repeat(MAX_MOVE_HANDOFF_FILE_BYTES + 1)]) {
      await fsp.writeFile(file, bytes);
      await expect(strict()).rejects.toThrow();
      await expect(readMoveHandoff('agent-1')).resolves.toBeNull();
      expect(await fsp.readFile(file, 'utf8')).toBe(bytes);
    }
  });

  it('fails closed on corrupt JSON, tampered digest, wrong agentId, oversized file, symlinks, and hard links', async () => {
    const written = await writeMoveHandoff('agent-1', '/proj/main', 'Initial handoff');
    const file = handoffPath('agent-1');

    // Tampered summary -> digest mismatch -> null.
    const tampered = { ...written.handoff, summary: 'Tampered summary' };
    await fsp.writeFile(file, JSON.stringify(tampered), 'utf8');
    expect(await readMoveHandoff('agent-1')).toBeNull();

    // Corrupt JSON -> null.
    await fsp.writeFile(file, '{not-json', 'utf8');
    expect(await readMoveHandoff('agent-1')).toBeNull();

    // Oversized file -> null.
    await fsp.writeFile(file, 'x'.repeat(MAX_MOVE_HANDOFF_FILE_BYTES + 100), 'utf8');
    expect(await readMoveHandoff('agent-1')).toBeNull();

    // Wrong agentId inside file -> null.
    const other = await writeMoveHandoff('agent-2', '/proj/main', 'Other agent handoff');
    await fsp.writeFile(file, JSON.stringify(other.handoff), 'utf8');
    expect(await readMoveHandoff('agent-1')).toBeNull();

    // Hard-linked file -> refused on read, write, and clear.
    await fsp.unlink(file);
    const victim = path.join(state.userData, 'outside-handoff.json');
    await fsp.writeFile(victim, JSON.stringify(written.handoff), 'utf8');
    await fsp.link(victim, file);
    expect(await readMoveHandoff('agent-1')).toBeNull();
    await expect(writeMoveHandoff('agent-1', '/proj/main', 'Overwrite attempt')).rejects.toThrow(/unsafe/i);
    await clearMoveHandoff('agent-1');
    expect(await fsp.readFile(victim, 'utf8')).toBe(JSON.stringify(written.handoff));
    await fsp.unlink(file);

    // Symlinked file -> refused on read, write, and clear.
    await fsp.symlink(victim, file);
    expect(await readMoveHandoff('agent-1')).toBeNull();
    await expect(writeMoveHandoff('agent-1', '/proj/main', 'Symlink overwrite')).rejects.toThrow(/unsafe/i);
    await clearMoveHandoff('agent-1');
    expect(await fsp.readFile(victim, 'utf8')).toBe(JSON.stringify(written.handoff));
    await fsp.unlink(file);

    // Symlinked agent directory -> refused on read, write, and clear.
    const agentDir = path.dirname(file);
    const outsideDir = path.join(state.userData, 'outside-dir');
    await fsp.mkdir(outsideDir, { recursive: true });
    await fsp.writeFile(path.join(outsideDir, MOVE_HANDOFF_FILENAME), JSON.stringify(written.handoff), 'utf8');
    await fsp.rm(agentDir, { recursive: true, force: true });
    await fsp.symlink(outsideDir, agentDir, 'dir');
    expect(await readMoveHandoff('agent-1')).toBeNull();
    await expect(writeMoveHandoff('agent-1', '/proj/main', 'Dir symlink write')).rejects.toThrow(/symlinked|unsafe/i);
    await clearMoveHandoff('agent-1');
    expect(await fsp.stat(path.join(outsideDir, MOVE_HANDOFF_FILENAME)).then(() => true, () => false)).toBe(true);
  });

  it('clears only the matching handoff when expectedHandoffId is provided', async () => {
    const first = await writeMoveHandoff('agent-1', '/proj/main', 'First handoff');
    const second = await writeMoveHandoff('agent-1', '/proj/main', 'Second handoff');

    // Attempting to clear the superseded first ID must not delete the newer handoff.
    await clearMoveHandoff('agent-1', first.handoff.handoffId);
    expect((await readMoveHandoff('agent-1'))?.handoffId).toBe(second.handoff.handoffId);

    // Clearing with the matching ID removes it.
    await clearMoveHandoff('agent-1', second.handoff.handoffId);
    expect(await readMoveHandoff('agent-1')).toBeNull();
  });

  it('formats a deterministic, strictly bounded wake block preserving helper inventory', async () => {
    state.helpers = [
      {
        projectPath: '/proj/main',
        config: {
          id: 'h-1',
          name: 'qa-helper',
          color: 'green',
          createdAt: '2026-12-16T00:00:00.000Z',
          parentAgentId: 'agent-1',
          orchestrator: 'codex-cli',
          model: 'gpt-5.4',
          branch: 'qa/check',
        },
      },
    ];
    const written = await writeMoveHandoff('agent-1', '/proj/main', `Long plan: ${'step '.repeat(600)}`);
    const formatted1 = formatMoveHandoffForWake(written.handoff, 900);
    const formatted2 = formatMoveHandoffForWake(written.handoff, 900);

    expect(formatted1).toBe(formatted2);
    expect(formatted1.length).toBeLessThanOrEqual(900);
    expect(formatted1).toContain(written.handoff.handoffId);
    expect(formatted1).toContain('Owned Helpers (1)');
    expect(formatted1).toContain('qa-helper (h-1)');
    expect(formatted1).toContain('provider: codex-cli, model: gpt-5.4, branch: qa/check');
    expect(formatted1).toContain('…[truncated]');
    // Summary is truncated inside its section while keeping the full helpers block intact at the end.
    expect(formatted1.endsWith('dirty: 0, ahead: 0, behind: 0')).toBe(true);
  });

  it('enforces sanitizeText exact maxChars boundaries without off-by-one truncation', () => {
    expect(sanitizeText('a'.repeat(20), 20)).toEqual({ text: 'a'.repeat(20), truncated: false });
    const over = sanitizeText('a'.repeat(21), 20);
    expect(over).toEqual({ text: `${'a'.repeat(8)}…[truncated]`, truncated: true });
    expect(over.text.length).toBe(20);
  });

  it('resolves helper project labels across exact, canonical, basename, and root fallbacks plus inline clamping', async () => {
    const longName = 'P'.repeat(140);
    state.projects = [
      { id: 'p1', name: 'main-name', displayName: '', path: '/proj/no-display' } as Project,
      { id: 'p2', name: '', displayName: '', path: '/proj/empty-names' } as Project,
      { id: 'p3', name: 'alias-name', displayName: 'Alias Display', path: '/proj/real-target' } as Project,
      { id: 'p4', name: 'alias-only-name', displayName: '', path: '/proj/real-name' } as Project,
      { id: 'p5', name: '', displayName: '', path: '/proj/real-bare' } as Project,
      { id: 'p6', name: longName, displayName: '', path: '/proj/long-name' } as Project,
    ];
    vi.mocked(agentConfig.isSameProject).mockImplementation(async (a: string, b: string) => {
      if (a === '/proj/real-target' && b === '/link/target') return true;
      if (a === '/proj/real-name' && b === '/link/name') return true;
      if (a === '/proj/real-bare' && b === '/link/bare') return true;
      return false;
    });

    const mkHelper = (id: string, projectPath: string, extra: Partial<DurableAgentConfig> = {}) => ({
      projectPath,
      config: { id, name: id, color: 'blue', createdAt: '2026-12-16T00:00:00.000Z', parentAgentId: 'agent-1', ...extra },
    });
    state.helpers = [
      mkHelper('h1', '/proj/no-display'),
      mkHelper('h2', '/proj/empty-names'),
      mkHelper('h3', '/link/target'),
      mkHelper('h4', '/link/name'),
      mkHelper('h5', '/link/bare'),
      mkHelper('h6', '/unmatched/folder-name'),
      mkHelper('h7', '/'),
      mkHelper('h8', '/proj/long-name'),
      mkHelper('h9', '/proj/main', { name: 'n'.repeat(128) }),
    ];

    const written = await writeMoveHandoff('agent-1', '/proj/main', 'Checking project labels');
    expect(written.handoff.helpers.map((h) => h.project)).toEqual([
      'main-name',
      'empty-names',
      'Alias Display',
      'alias-only-name',
      'bare',
      'folder-name',
      '/',
      `${'P'.repeat(127)}…`,
      'main',
    ]);
    expect(written.handoff.helpers[8].name).toBe('n'.repeat(128));
  });

  it('captures every live helper status state, controller helper rules, and git/fallback behavior', async () => {
    const wtCreated = path.join(worktreeDir, 'wt-created');
    const wtControllerNoTarget = path.join(worktreeDir, 'wt-ctrl-no-target');
    const wtControllerWithTarget = path.join(worktreeDir, 'wt-ctrl-target');
    const wtErr = path.join(worktreeDir, 'wt-err');
    const wtNoGit = path.join(worktreeDir, 'wt-nogit');
    const wtEmptyBranch = path.join(worktreeDir, 'wt-empty-branch');

    state.gitByPath.set(wtControllerWithTarget, {
      branch: 'live/branch', branches: [], status: [], log: [], hasGit: true,
      ahead: 3.9, behind: -4, remote: '', stashCount: 0, hasConflicts: false,
    });
    state.gitByPath.set(wtErr, {
      branch: 'err/branch', branches: [], status: [{ path: 'x', status: 'M', staged: false }], log: [],
      hasGit: true, statusError: 'failed', ahead: 5, behind: 5, remote: '', stashCount: 0, hasConflicts: false,
    });
    state.gitByPath.set(wtNoGit, {
      branch: 'nogit/branch', branches: [], status: [{ path: 'x', status: 'M', staged: false }], log: [],
      hasGit: false, ahead: 5, behind: 5, remote: '', stashCount: 0, hasConflicts: false,
    });
    state.gitByPath.set(wtEmptyBranch, {
      branch: '', branches: [], status: [], log: [], hasGit: true,
      ahead: Number.POSITIVE_INFINITY, behind: 0, remote: '', stashCount: 0, hasConflicts: false,
    });

    const mk = (id: string, extra: Partial<DurableAgentConfig> = {}) => ({
      projectPath: '/proj/main',
      config: { id, name: id, color: 'blue', createdAt: '2026-12-16T00:00:00.000Z', parentAgentId: 'agent-1', ...extra },
    });
    state.helpers = [
      mk('h-creating', { creation: { state: 'creating', startedAt: '2026-12-16T00:00:00.000Z' }, worktreePath: wtCreated }),
      mk('h-failed', { creation: { state: 'failed', startedAt: '2026-12-16T00:00:00.000Z' } }),
      mk('h-starting'),
      mk('h-stopping'),
      mk('h-run-no-runtime', { model: 'default', orchestrator: '\x07' as DurableAgentConfig['orchestrator'] }),
      mk('h-run-sleeping-chat', { branch: '\x1b[31m', model: '\x07' }),
      mk('h-ctrl-disp', { controllerHelper: true, worktreePath: wtControllerNoTarget }),
      mk('h-ctrl-proj', { controllerHelper: true, targetProjectPath: '/proj/main', worktreePath: wtControllerWithTarget, branch: 'config/branch' }),
      mk('h-git-err', { worktreePath: wtErr, branch: 'keep/err' }),
      mk('h-git-none', { worktreePath: wtNoGit, branch: 'keep/nogit' }),
      mk('h-git-empty-br', { worktreePath: wtEmptyBranch, branch: 'keep/empty' }),
    ];
    state.spawningIds.add('h-starting');
    state.stoppingIds.add('h-stopping');
    state.runningIds.add('h-run-no-runtime');
    state.runningIds.add('h-run-sleeping-chat');
    state.chatStates.set('h-run-sleeping-chat', 'sleeping');

    vi.mocked(gitService.getGitInfo).mockClear();
    const written = await writeMoveHandoff('agent-1', '/proj/main', 'Full helper states');
    const byId = Object.fromEntries(written.handoff.helpers.map((h) => [h.helperId, h]));

    expect(byId['h-creating'].status).toBe('creating');
    expect(byId['h-failed'].status).toBe('failed');
    expect(byId['h-starting'].status).toBe('starting');
    expect(byId['h-stopping'].status).toBe('stopping');
    expect(byId['h-run-no-runtime']).toMatchObject({ status: 'running', model: null, provider: null });
    expect(byId['h-run-sleeping-chat']).toMatchObject({ status: 'running', branch: null, model: null });
    expect(byId['h-ctrl-disp']).toMatchObject({ project: 'Dispatcher', dirty: 0, ahead: 0, behind: 0 });
    expect(byId['h-ctrl-proj']).toMatchObject({ project: 'Main App', branch: 'live/branch', ahead: 3, behind: 0 });
    expect(byId['h-git-err']).toMatchObject({ branch: 'keep/err', dirty: 0, ahead: 0, behind: 0 });
    expect(byId['h-git-none']).toMatchObject({ branch: 'keep/nogit', dirty: 0, ahead: 0, behind: 0 });
    expect(byId['h-git-empty-br']).toMatchObject({ branch: 'keep/empty', ahead: 0, behind: 0 });

    const queriedPaths = vi.mocked(gitService.getGitInfo).mock.calls.map(([p]) => p);
    expect(queriedPaths).not.toContain(wtCreated);
    expect(queriedPaths).not.toContain(wtControllerNoTarget);
    expect(queriedPaths).not.toContain(undefined);
    expect(queriedPaths).toContain(wtControllerWithTarget);
  });

  it('handles worktree snapshot fallbacks, missing durable/registry fields, empty helper short-circuit, and unconditional clear', async () => {
    // statusError -> worktree undefined, dirtyFiles 0; empty helpers skips projectStore.list.
    state.gitByPath.set(worktreeDir, {
      branch: 'feat/work', branches: [], status: [{ path: 'a', status: 'M', staged: false }], log: [],
      hasGit: true, statusError: 'failed', ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false,
    });
    vi.mocked(projectStore.list).mockClear();
    const errRes = await writeMoveHandoff('agent-1', '/proj/main', 'With git statusError');
    expect(errRes.handoff.worktree).toBeUndefined();
    expect(errRes.dirtyFiles).toBe(0);
    expect(projectStore.list).not.toHaveBeenCalled();

    // hasGit: false (without statusError) -> worktree undefined even if branch/status are populated.
    state.gitByPath.set(worktreeDir, {
      branch: 'phantom', branches: [], status: [{ path: 'a', status: 'M', staged: false }], log: [],
      hasGit: false, ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false,
    });
    const noGitRes = await writeMoveHandoff('agent-1', '/proj/main', 'S'.repeat(100));
    expect(noGitRes.handoff.worktree).toBeUndefined();
    expect(noGitRes.truncated).toBe(false);
    expect(noGitRes.handoff.summary).toBe('S'.repeat(100));

    // Registry provider takes precedence over durable provider, and live git.branch takes precedence over durable.branch.
    state.registry.set('agent-1', { projectPath: '/proj/main', orchestrator: 'codex-cli', runtime: 'chat' });
    state.gitByPath.set(worktreeDir, {
      branch: 'live/git-branch', branches: [], status: [], log: [],
      hasGit: true, ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false,
    });
    const regWins = await writeMoveHandoff('agent-1', '/proj/main', 'Registry beats durable');
    expect(regWins.handoff.fromProvider).toBe('codex-cli');
    expect(regWins.handoff.worktree).toEqual({ branch: 'live/git-branch', head: null, dirtyFiles: 0 });

    // Missing branch (both git and durable) keeps head intact as { branch: null, head: 'abc' }.
    state.durable = { ...state.durable!, branch: undefined };
    state.gitByPath.set(worktreeDir, {
      branch: '', branches: [], status: [],
      log: [{ hash: 'full', shortHash: 'abc1234', subject: 'c', author: 'a', date: 'd' }],
      hasGit: true, ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false,
    });
    const nullBranch = await writeMoveHandoff('agent-1', '/proj/main', 'Detached head');
    expect(nullBranch.handoff.worktree).toEqual({ branch: null, head: 'abc1234', dirtyFiles: 0 });

    // Registry missing -> falls back to durable.orchestrator; git.branch empty -> falls back to durable.branch; hash fallback when shortHash absent.
    state.durable = { ...state.durable!, branch: 'feat/work' };
    state.registry.clear();
    state.gitByPath.set(worktreeDir, {
      branch: '', branches: [], status: [],
      log: [{ hash: 'fullhash1234', shortHash: '', subject: 'c', author: 'a', date: 'd' }],
      hasGit: true, ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false,
    });
    const fbRes = await writeMoveHandoff('agent-1', '/proj/main', 'Fallback provider and head');
    expect(fbRes.handoff.fromProvider).toBe('claude-code');
    expect(fbRes.handoff.worktree).toEqual({ branch: 'feat/work', head: 'fullhash1234', dirtyFiles: 0 });

    // Neither registry nor durable -> fromProvider is null without throwing, cwd falls back to projectPath.
    state.durable = null;
    state.registry.clear();
    state.gitByPath.set('/proj/main', {
      branch: '\x07', branches: [], status: [],
      log: [{ hash: '\x07', shortHash: '', subject: 'c', author: 'a', date: 'd' }],
      hasGit: true, ahead: 0, behind: 0, remote: '', stashCount: 0, hasConflicts: false,
    });
    const nullRes = await writeMoveHandoff('agent-1', '/proj/main', 'Null metadata');
    expect(nullRes.handoff.fromProvider).toBeNull();
    expect(nullRes.handoff.worktree).toEqual({ branch: null, head: null, dirtyFiles: 0 });

    // Unconditional clearMoveHandoff (without expectedHandoffId) removes the stored handoff.
    expect(await readMoveHandoff('agent-1')).not.toBeNull();
    await clearMoveHandoff('agent-1');
    expect(await readMoveHandoff('agent-1')).toBeNull();
  });

  it('rejects invalid writeMoveHandoff arguments and enforces 32 KiB file size via summary shrink, helper drop, and hard fail', async () => {
    await expect(writeMoveHandoff('../escape', '/proj/main', 'ok')).rejects.toThrow(/Invalid agent ID/);
    await expect(writeMoveHandoff('agent-1', '', 'ok')).rejects.toThrow(/Invalid project path/);
    await expect(writeMoveHandoff('agent-1', '/proj/\0bad', 'ok')).rejects.toThrow(/Invalid project path/);
    await expect(writeMoveHandoff('agent-1', '/proj/main', 123 as unknown as string)).rejects.toThrow(/must be a string/);
    await expect(writeMoveHandoff('agent-1', '/proj/main', '  \x1b[31m  ')).rejects.toThrow(/must not be empty/);

    // Case A: summary + helpers exceed 32 KiB -> shrinks summary first while keeping all helpers.
    const makeVerboseHelper = (i: number) => ({
      projectPath: '/proj/main',
      config: {
        id: `helper-${String(i).padStart(3, '0')}-${'h'.repeat(40)}`,
        name: `helper-name-${i}-${'n'.repeat(60)}`,
        color: 'blue',
        createdAt: '2026-12-16T00:00:00.000Z',
        parentAgentId: 'agent-1',
        orchestrator: 'codex-cli' as const,
        model: 'm'.repeat(60),
        branch: 'b'.repeat(60),
      },
    });
    state.helpers = Array.from({ length: 45 }, (_, i) => makeVerboseHelper(i));
    const shrunkSummary = await writeMoveHandoff('agent-1', '/proj/main', 's'.repeat(16_000));
    expect(shrunkSummary.truncated).toBe(true);
    expect(shrunkSummary.bytes).toBeLessThanOrEqual(MAX_MOVE_HANDOFF_FILE_BYTES);
    expect(shrunkSummary.helperCount).toBe(45);
    expect(shrunkSummary.handoff.summary.length).toBeLessThan(16_000);
    // Shrink step must be proportional to actual overflow rather than collapsing the summary to 64 chars.
    expect(shrunkSummary.handoff.summary.length).toBeGreaterThan(5_000);

    // Exact MAX_MOVE_HANDOFF_FILE_BYTES payload must succeed without truncation or dropping helpers.
    const probeRes = await writeMoveHandoff('agent-1', '/proj/main', 's'.repeat(100));
    const exactSummaryLen = 100 + (MAX_MOVE_HANDOFF_FILE_BYTES - probeRes.bytes);
    expect(exactSummaryLen).toBeLessThanOrEqual(MAX_MOVE_HANDOFF_SUMMARY_CHARS);
    const exactBytesRes = await writeMoveHandoff('agent-1', '/proj/main', 's'.repeat(exactSummaryLen));
    expect(exactBytesRes.bytes).toBe(MAX_MOVE_HANDOFF_FILE_BYTES);
    expect(exactBytesRes.truncated).toBe(false);
    expect(exactBytesRes.helperCount).toBe(45);

    // Case B: 100 verbose helpers alone exceed 32 KiB even after summary shrinks -> drops trailing helpers.
    state.helpers = Array.from({ length: 100 }, (_, i) => makeVerboseHelper(i));
    const shrunkHelpers = await writeMoveHandoff('agent-1', '/proj/main', 'x'.repeat(200));
    expect(shrunkHelpers.truncated).toBe(true);
    expect(shrunkHelpers.bytes).toBeLessThanOrEqual(MAX_MOVE_HANDOFF_FILE_BYTES);
    expect(shrunkHelpers.helperCount).toBeGreaterThan(0);
    expect(shrunkHelpers.helperCount).toBeLessThan(100);
    expect(await readMoveHandoff('agent-1')).toEqual(shrunkHelpers.handoff);

    // Case C: impossible base payload (>32 KiB even with 0 helpers) throws.
    state.helpers = [];
    await expect(writeMoveHandoff('agent-1', `/${'p'.repeat(MAX_MOVE_HANDOFF_FILE_BYTES)}`, 'short')).rejects.toThrow(/exceeds maximum allowed size/);
  });

  it('fails closed in parseVerifiedHandoff on every schema violation even when the SHA-256 digest matches', async () => {
    // Seed agent directory first.
    await writeMoveHandoff('agent-1', '/proj/main', 'seed');
    const file = handoffPath('agent-1');
    const writeRaw = async (obj: unknown) => {
      await fsp.writeFile(file, JSON.stringify(obj), 'utf8');
      return readMoveHandoff('agent-1');
    };

    // Valid exact boundary lengths must be accepted.
    const maxValidHelper = {
      helperId: 'a'.repeat(128),
      name: 'b'.repeat(128),
      project: 'c'.repeat(128),
      status: 'd'.repeat(64),
      branch: 'e'.repeat(128),
      provider: 'f'.repeat(64),
      model: 'g'.repeat(128),
      dirty: 0,
      ahead: 0,
      behind: 0,
    };
    expect(await writeRaw(makeSignedHandoff({
      handoffId: 'h'.repeat(128),
      projectPath: `/${'p'.repeat(2047)}`,
      fromProvider: 'p'.repeat(128),
      summary: 's'.repeat(MAX_MOVE_HANDOFF_SUMMARY_CHARS),
      worktree: { branch: 'b'.repeat(128), head: 'c'.repeat(64), dirtyFiles: 0 },
      helpers: [maxValidHelper],
    }))).not.toBeNull();
    expect(await writeRaw(makeSignedHandoff({
      fromProvider: null,
      worktree: { branch: null, head: null, dirtyFiles: 0 },
      helpers: Array.from({ length: 100 }, (_, i) => ({
        helperId: `h${i}`, name: 'n', project: 'p', status: 's',
        branch: null, provider: null, model: null, dirty: 0, ahead: 0, behind: 0,
      })),
    }))).not.toBeNull();

    const validHelper = {
      helperId: 'h1', name: 'helper', project: 'Main', status: 'running',
      branch: 'feat/a', provider: 'codex-cli', model: 'gpt-5', dirty: 0, ahead: 0, behind: 0,
    };
    const invalidPayloads: Array<[string, unknown]> = [
      ['null top-level', null],
      ['primitive top-level', 42],
      ['array top-level', []],
      ['version 2 (with v1 digest)', { ...makeSignedHandoff(), version: 2 }],
      ['empty handoffId', makeSignedHandoff({ handoffId: '' })],
      ['non-string handoffId', makeSignedHandoff({ handoffId: 123 })],
      ['too-long handoffId', makeSignedHandoff({ handoffId: 'a'.repeat(129) })],
      ['control handoffId', makeSignedHandoff({ handoffId: 'id\x07' })],
      ['empty projectPath', makeSignedHandoff({ projectPath: '' })],
      ['non-string projectPath', makeSignedHandoff({ projectPath: 123 })],
      ['too-long projectPath', makeSignedHandoff({ projectPath: `/${'p'.repeat(2048)}` })],
      ['NUL projectPath', makeSignedHandoff({ projectPath: '/proj\0bad' })],
      ['empty writtenAt', makeSignedHandoff({ writtenAt: '' })],
      ['non-string writtenAt', makeSignedHandoff({ writtenAt: 123 })],
      ['too-long writtenAt', makeSignedHandoff({ writtenAt: '2026-12-16T00:00:00.000Z'.padEnd(65, '0') })],
      ['control writtenAt', makeSignedHandoff({ writtenAt: '2026-12-16T00:00:00Z\x07' })],
      ['non-ISO writtenAt', makeSignedHandoff({ writtenAt: '2026-12-16' })],
      ['invalid-date writtenAt', makeSignedHandoff({ writtenAt: '2026-99-99T00:00:00.000Z' })],
      ['empty fromProvider', makeSignedHandoff({ fromProvider: '' })],
      ['non-string fromProvider', makeSignedHandoff({ fromProvider: 123 })],
      ['too-long fromProvider', makeSignedHandoff({ fromProvider: 'p'.repeat(129) })],
      ['control fromProvider', makeSignedHandoff({ fromProvider: 'claude\x07' })],
      ['non-string summary', makeSignedHandoff({ summary: 123 })],
      ['whitespace summary', makeSignedHandoff({ summary: '   ' })],
      ['too-long summary', makeSignedHandoff({ summary: 's'.repeat(MAX_MOVE_HANDOFF_SUMMARY_CHARS + 1) })],
      ['non-string digest', { ...makeSignedHandoff(), digest: 123 }],
      ['non-hex digest', { ...makeSignedHandoff(), digest: 'z'.repeat(64) }],
      ['uppercase hex digest', (() => { const m = makeSignedHandoff(); return { ...m, digest: String(m.digest).toUpperCase() }; })()],
      ['null worktree', makeSignedHandoff({ worktree: null })],
      ['primitive worktree', makeSignedHandoff({ worktree: 'bad' })],
      ['array worktree', makeSignedHandoff({ worktree: [] })],
      ['bad worktree branch', makeSignedHandoff({ worktree: { branch: '', head: null, dirtyFiles: 0 } })],
      ['too-long worktree head', makeSignedHandoff({ worktree: { branch: null, head: 'h'.repeat(65), dirtyFiles: 0 } })],
      ['negative dirtyFiles', makeSignedHandoff({ worktree: { branch: null, head: null, dirtyFiles: -1 } })],
      ['float dirtyFiles', makeSignedHandoff({ worktree: { branch: null, head: null, dirtyFiles: 1.5 } })],
      ['string dirtyFiles', makeSignedHandoff({ worktree: { branch: null, head: null, dirtyFiles: '1' } })],
      ['non-array helpers', makeSignedHandoff({ helpers: {} })],
      ['>100 helpers', makeSignedHandoff({ helpers: Array.from({ length: 101 }, (_, i) => ({ ...validHelper, helperId: `h${i}`, name: 'n', project: 'p', status: 's', branch: null, provider: null, model: null })) })],
      ['null helper item', makeSignedHandoff({ helpers: [null] })],
      ['primitive helper item', makeSignedHandoff({ helpers: ['bad'] })],
      ['array helper item', makeSignedHandoff({ helpers: [[]] })],
      ['bad helperId', makeSignedHandoff({ helpers: [{ ...validHelper, helperId: '' }] })],
      ['bad helper name', makeSignedHandoff({ helpers: [{ ...validHelper, name: '' }] })],
      ['bad helper project', makeSignedHandoff({ helpers: [{ ...validHelper, project: '' }] })],
      ['bad helper status', makeSignedHandoff({ helpers: [{ ...validHelper, status: 's'.repeat(65) }] })],
      ['bad helper branch', makeSignedHandoff({ helpers: [{ ...validHelper, branch: '' }] })],
      ['bad helper provider', makeSignedHandoff({ helpers: [{ ...validHelper, provider: 'p'.repeat(65) }] })],
      ['bad helper model', makeSignedHandoff({ helpers: [{ ...validHelper, model: 'm\x07' }] })],
      ['bad helper dirty', makeSignedHandoff({ helpers: [{ ...validHelper, dirty: -1 }] })],
      ['bad helper ahead', makeSignedHandoff({ helpers: [{ ...validHelper, ahead: 1.5 }] })],
      ['bad helper behind', makeSignedHandoff({ helpers: [{ ...validHelper, behind: '0' }] })],
    ];
    for (const [label, payload] of invalidPayloads) {
      expect(await writeRaw(payload), label).toBeNull();
    }
  });

  it('formats nullable fields, pluralization, helper omissions, exact budget fits, and hard truncation in formatMoveHandoffForWake', () => {
    const base: ProviderMoveHandoff = {
      version: 1,
      handoffId: 'h-id',
      agentId: 'agent-1',
      projectPath: '/proj/main',
      writtenAt: '2026-12-16T00:00:00.000Z',
      fromProvider: null,
      summary: 'Short summary',
      worktree: { branch: null, head: null, dirtyFiles: 1 },
      helpers: [],
      digest: '0'.repeat(64),
    };

    const singleDirty = formatMoveHandoffForWake(base, 2000);
    expect(singleDirty).toContain('- Previous provider: unknown');
    expect(singleDirty).toContain('- Worktree: branch detached/unknown, head unknown, 1 uncommitted file (preserved untouched)');
    expect(singleDirty).toContain('### Owned Helpers (0)\n- (none)');

    const multiDirty = formatMoveHandoffForWake({
      ...base,
      fromProvider: 'claude-code',
      worktree: { branch: 'feat/x', head: 'abc1234', dirtyFiles: 2 },
      helpers: [{
        helperId: 'h1', name: 'worker', project: 'Main', status: 'running',
        branch: null, provider: null, model: null, dirty: 0, ahead: 0, behind: 0,
      }],
    }, 2000);
    expect(multiDirty).toContain('- Previous provider: claude-code');
    expect(multiDirty).toContain('- Worktree: branch feat/x, head abc1234, 2 uncommitted files (preserved untouched)');
    expect(multiDirty).toContain('provider: default, model: default, branch: none');

    // Exact budget fit must not add …[truncated].
    const exactBudget = Math.max(512, singleDirty.length);
    const padded = formatMoveHandoffForWake({ ...base, summary: 's'.repeat(exactBudget - singleDirty.length + base.summary.length) }, exactBudget);
    expect(padded.length).toBe(exactBudget);
    expect(padded).not.toContain('…[truncated]');

    // Helper omission: singular (1 omitted) and plural (2 omitted), while always keeping the first helper.
    const mkH = (i: number) => ({
      helperId: `helper-${i}`,
      name: `agent-${i}-${'n'.repeat(20)}`,
      project: 'Main App',
      status: 'running',
      branch: 'feat/work',
      provider: 'codex-cli',
      model: 'gpt-5.4',
      dirty: 1,
      ahead: 0,
      behind: 0,
    });

    // Two short helpers fitting comfortably within budget must both be included without omission.
    const twoFit = formatMoveHandoffForWake({ ...base, worktree: undefined, helpers: [mkH(1), mkH(2)] }, 2000);
    expect(twoFit).toContain('agent-1-');
    expect(twoFit).toContain('agent-2-');
    expect(twoFit).not.toContain('omitted for size');

    // Exact helperBudget boundary: `used + 1 + line2.length + 48 === helperBudget` includes both; `<` omits the 2nd.
    const h1LineLen = `- ${mkH(1).name} (${mkH(1).helperId}) — status: ${mkH(1).status}, project: ${mkH(1).project}, provider: ${mkH(1).provider}, model: ${mkH(1).model}, branch: ${mkH(1).branch}, dirty: ${mkH(1).dirty}, ahead: ${mkH(1).ahead}, behind: ${mkH(1).behind}`.length;
    const h2LineLen = `- ${mkH(2).name} (${mkH(2).helperId}) — status: ${mkH(2).status}, project: ${mkH(2).project}, provider: ${mkH(2).provider}, model: ${mkH(2).model}, branch: ${mkH(2).branch}, dirty: ${mkH(2).dirty}, ahead: ${mkH(2).ahead}, behind: ${mkH(2).behind}`.length;
    const helperHeaderLen = '### Owned Helpers (2)'.length;
    const exactHelperUsed = helperHeaderLen + (1 + h1LineLen) + 1 + h2LineLen + 48;
    let exactHelperBudget = Math.ceil(exactHelperUsed / 0.45);
    while (Math.floor(exactHelperBudget * 0.45) > exactHelperUsed) exactHelperBudget--;
    while (Math.floor(exactHelperBudget * 0.45) < exactHelperUsed) exactHelperBudget++;
    expect(Math.floor(exactHelperBudget * 0.45)).toBe(exactHelperUsed);
    const atHelperEdge = formatMoveHandoffForWake({ ...base, worktree: undefined, helpers: [mkH(1), mkH(2)] }, exactHelperBudget);
    expect(atHelperEdge).toContain('agent-2-');
    expect(atHelperEdge).not.toContain('omitted for size');
    const justUnderHelperEdge = formatMoveHandoffForWake({ ...base, worktree: undefined, helpers: [mkH(1), mkH(2)] }, exactHelperBudget - 3);
    expect(Math.floor((exactHelperBudget - 3) * 0.45)).toBeLessThan(exactHelperUsed);
    expect(justUnderHelperEdge).not.toContain('agent-2-');
    expect(justUnderHelperEdge).toContain('- (1 additional helper omitted for size)');

    const twoHelpers = formatMoveHandoffForWake({ ...base, worktree: undefined, helpers: [mkH(1), mkH(2)] }, 600);
    expect(twoHelpers).toContain('agent-1-');
    expect(twoHelpers).toContain('- (1 additional helper omitted for size)');

    const threeHelpers = formatMoveHandoffForWake({ ...base, worktree: undefined, helpers: [mkH(1), mkH(2), mkH(3)] }, 600);
    expect(threeHelpers).toContain('- (2 additional helpers omitted for size)');

    // Hard clamp when header + long single helper + min summary exceeds tight 512 budget.
    const hugeFirstHelper = { ...mkH(1), name: 'N'.repeat(120), helperId: 'H'.repeat(120), project: 'P'.repeat(120) };
    const hardClamped = formatMoveHandoffForWake({ ...base, helpers: [hugeFirstHelper] }, 512);
    expect(hardClamped.length).toBe(512);
    expect(hardClamped.endsWith('…[truncated]')).toBe(true);
  });
});
