import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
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
  MOVE_HANDOFF_FILENAME,
  readMoveHandoff,
  writeMoveHandoff,
} from './provider-move-handoff';
import { transcriptPath } from './agent-runtime/chat-transcript';

function handoffPath(agentId: string): string {
  return path.join(path.dirname(transcriptPath(agentId, 'placeholder')), MOVE_HANDOFF_FILENAME);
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
    expect(formatted1).toContain('…[truncated]');
  });
});
