import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { DurableAgentConfig } from '../../../shared/types';
import { IPC } from '../../../shared/ipc-channels';
import { getAllProviders } from '../../orchestrators/registry';
import type { OrchestratorProvider } from '../../orchestrators/types';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { peekDurableConfigs } from '../agent-config';
import { resolveOrchestrator } from '../agent-registry';
import { listExclusions } from '../git-exclude-manager';
import { appLog } from '../log-service';
import { trackedFiles } from './worktree-paths';
import {
  managedRootExcludesInEffect, queueManagedExcludes, refreshManagedExcludes, watchManagedExcludes, type ManagedExcludeDeps,
} from './git-excludes';

const listeners = vi.hoisted(() => new Set<(project: string) => void>());
vi.mock('../agent-config', () => ({
  peekDurableConfigs: vi.fn(),
  onAgentConfigChanged: (fn: (project: string) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
}));
vi.mock('../agent-registry', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('../../orchestrators/registry', () => ({ getAllProviders: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('./worktree-paths', () => ({ trackedFiles: vi.fn() }));
vi.mock('./delivery', async () => ({
  ...await import('./delivery-files'),
  ...await import('./deliver-skills'),
  ...await import('./claude-excludes'),
}));

const claude = {
  id: 'claude-code', conventions: {
    configDir: '.claude', skillsDir: 'skills', mcpConfigFile: '.mcp.json', legacyInstructionsFile: 'CLAUDE.md',
    localSettingsFile: 'settings.local.json', settingsFormat: 'json',
  },
} as OrchestratorProvider;
const codex = {
  id: 'codex-cli', conventions: {
    configDir: '.codex', skillsDir: 'skills', skillsRoot: '.agents/skills', legacyInstructionsFile: 'AGENTS.md', settingsFormat: 'toml',
  },
} as OrchestratorProvider;
let project: string;
let exclude: string;
let agents: DurableAgentConfig[];
const agent = (id: string, orchestrator = claude.id): DurableAgentConfig => ({
  id, name: id, color: 'indigo', createdAt: '', orchestrator, worktreePath: path.join(project, id),
  managed: { version: 1, blocks: [], skills: [], mcps: [] },
});
const deps: ManagedExcludeDeps = {
  listAgents: async () => agents, cliOf: async (_, a) => a.orchestrator ?? null, providers: () => [claude, codex],
};

beforeEach(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-excludes-unit-'));
  exclude = path.join(project, '.git', 'info', 'exclude');
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  agents = [];
  vi.mocked(trackedFiles).mockResolvedValue({ ok: true, files: [] });
});
afterEach(() => {
  listeners.clear();
  removeTestTempDirSync(project);
});

describe('managed blocks', () => {
  it('does not consult agents or write patterns outside a checkout', async () => {
    const listAgents = vi.fn(deps.listAgents);
    await refreshManagedExcludes(path.join(project, 'plain'), { ...deps, listAgents });
    expect(listAgents).not.toHaveBeenCalled();
  });

  it('unions roots from that CLI alone and skills from every managed worktree', async () => {
    const first = agent('one');
    const second = agent('two');
    const other = agent('other', codex.id);
    agents = [first, second, other, { ...agent('plain'), managed: undefined }, { ...agent('local'), worktreePath: undefined }];
    const skills = path.join(other.worktreePath!, '.claude', 'skills');
    fs.mkdirSync(skills, { recursive: true });
    fs.writeFileSync(path.join(skills, '.clubhouse-managed-skills.json'), JSON.stringify({ skills: ['ship', 'mine*'] }));
    fs.writeFileSync(exclude, '# mine\n*.log\na # clubhouse-mode\nb # clubhouse-managed-backup\n');
    vi.mocked(trackedFiles).mockImplementation(async (worktree) => ({
      ok: true, files: worktree === first.worktreePath ? ['.mcp.json'] : ['CLAUDE.md'],
    }));
    const cliOf = vi.fn(deps.cliOf);
    await refreshManagedExcludes(project, { ...deps, cliOf });
    expect(cliOf.mock.calls.map(([, a]) => a.id)).toEqual(['one', 'two', 'other']);
    expect(vi.mocked(trackedFiles).mock.calls.map(([dir]) => dir)).toEqual([first.worktreePath, second.worktreePath, other.worktreePath]);
    expect(await listExclusions(project, 'clubhouse-managed-claude-code')).toEqual([
      '/.claude/skills/.clubhouse-managed-skills.json', '/.claude/skills/ship/',
      '/.clubhouse-managed-excludes.json', '/.clubhouse-before-managed/',
      '/.claude/settings.local.json', '/.mcp.json', '/CLAUDE.md',
    ]);
    const content = fs.readFileSync(exclude, 'utf8');
    expect(content).toMatch(/^# mine\n\*\.log\n/);
    expect(content).not.toContain(' # clubhouse-');
    expect(await managedRootExcludesInEffect(project, [claude, codex])).toEqual([
      '/.claude/settings.local.json', '/.mcp.json', '/AGENTS.md', '/CLAUDE.md',
    ]);
  });

  it('removes only anchored root candidates when no managed agents remain', async () => {
    const keep = ['CLAUDE.md', '/.claude/skills/old/', '/.clubhouse-before-managed/'];
    fs.writeFileSync(exclude, [
      'old # clubhouse-mode', '# >>> clubhouse-managed-claude-code', ...keep, '/CLAUDE.md', '/.mcp.json',
      '/.claude/settings.local.json', '# <<< clubhouse-managed-claude-code', '',
    ].join('\n'));
    await refreshManagedExcludes(project, deps);
    expect(await listExclusions(project, 'clubhouse-managed-claude-code')).toEqual(keep);
    expect(fs.readFileSync(exclude, 'utf8')).toContain('old # clubhouse-mode');
    expect(await managedRootExcludesInEffect(project, [claude])).toEqual([]);
  });

  it('uses resolved defaults, tolerates an unavailable CLI and broadcasts the completed change', async () => {
    vi.mocked(peekDurableConfigs).mockResolvedValue([agent('one', codex.id), agent('two')]);
    vi.mocked(getAllProviders).mockReturnValue([claude, codex]);
    vi.mocked(resolveOrchestrator).mockResolvedValueOnce(codex).mockRejectedValueOnce(new Error('unavailable'));
    await queueManagedExcludes(project);
    await vi.dynamicImportSettled();
    expect(peekDurableConfigs).toHaveBeenCalledWith(project);
    expect(resolveOrchestrator).toHaveBeenCalledWith(project, codex.id);
    expect(await managedRootExcludesInEffect(project)).toEqual(['/AGENTS.md']);
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.MANAGED.CHANGED);
    expect(appLog).not.toHaveBeenCalled();
  });
});

describe('refresh scheduling', () => {
  it('serializes reads per project and recovers after a failed refresh', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const listAgents = vi.fn(deps.listAgents)
      .mockRejectedValueOnce(new Error('read-only'))
      .mockImplementationOnce(async () => { await blocked; return []; });
    const onRefreshed = vi.fn();
    const refresh = () => queueManagedExcludes(project, { ...deps, listAgents, onRefreshed });
    const first = refresh();
    const second = refresh();
    await first;
    // Completing the failed refresh must not evict its still-running successor.
    const third = refresh();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = listAgents.mock.calls.length;
    release();
    await second;
    await third;
    expect(started).toBe(2);
    expect(listAgents).toHaveBeenCalledTimes(3);
    expect(appLog).toHaveBeenCalledWith('core:managed', 'warn', expect.any(String), { meta: { error: 'read-only' } });
    expect(onRefreshed.mock.calls).toEqual([[project], [project]]);
  });

  it('watches managed identity and CLI changes, ignoring order and unrelated edits', async () => {
    const listAgents = vi.fn(deps.listAgents);
    const onRefreshed = vi.fn();
    const stop = watchManagedExcludes({ ...deps, listAgents, providers: () => [], onRefreshed });
    // Drain refreshes enqueued by the listener after its read, with no timers.
    const change = async () => {
      for (const listener of listeners) listener(project);
      await listAgents.mock.results.at(-1)!.value;
      await queueManagedExcludes(project, { ...deps, listAgents: async () => [], providers: () => [] });
    };
    try {
      agents = [agent('one'), agent('two')];
      await change();
      agents.reverse();
      agents.push({ ...agent('plain'), managed: undefined }, { ...agent('local'), worktreePath: undefined });
      await change();
      expect(onRefreshed).toHaveBeenCalledTimes(1);
      agents[0].orchestrator = codex.id;
      await change();
      agents[1] = agent('third');
      await change();
      expect(onRefreshed).toHaveBeenCalledTimes(3);
    } finally { stop(); }
    expect(listeners.size).toBe(0);
  });

  it('logs rejected watcher reads without publishing a change', async () => {
    const onRefreshed = vi.fn();
    const stop = watchManagedExcludes({ ...deps, listAgents: async () => { throw 'offline'; }, onRefreshed });
    try {
      for (const listener of listeners) listener(project);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(appLog).toHaveBeenCalledWith('core:managed', 'warn', expect.any(String), { meta: { error: 'offline' } });
      expect(onRefreshed).not.toHaveBeenCalled();
    } finally { stop(); }
  });
});
