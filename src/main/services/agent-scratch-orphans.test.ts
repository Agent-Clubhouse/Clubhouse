import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const m = vi.hoisted(() => ({ root: '', creating: '', afterUnlink: undefined as (() => void) | undefined }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => path.join(m.root, 'base') }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-durable-creation', async original => ({
  ...await original<typeof import('./agent-durable-creation')>(),
  isDurableCreationActive: (id: string) => id === m.creating,
}));
vi.mock('./finished-quick-agents-store', async original => ({
  ...await original<typeof import('./finished-quick-agents-store')>(),
  wholeFinishedQuickAgentIds: vi.fn(),
}));
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, unlink: async (file: fs.PathLike) => {
    await actual.unlink(file);
    m.afterUnlink?.();
  } };
});

import { agentRegistry } from './agent-registry';
import { agentScratchDir, existingScratchDirectory, scratchRoot, setAgentScratchEnv } from './agent-scratch';
import { cleanAgentScratch } from './agent-scratch-cleanup';
import { scheduleOrphanScratchSweep, sweepOrphanScratch } from './agent-scratch-orphans';
import { getBaseDirPath } from './base-dir';
import { setDispatcherChatAgent } from './clubhouse-mcp/dispatcher-gate';
import { setOrchestrationEnabled } from './clubhouse-mcp/orchestration-gate';
import { getDispatcherFolders, getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { wholeFinishedQuickAgentIds } from './finished-quick-agents-store';
import { appLog } from './log-service';

const now = Date.UTC(2026, 11, 26);
const day = 24 * 60 * 60_000;
const old = now - 2 * day;
const orphan = 'durable_1750000000000_0123456789abcdef';
const running = 'quick_1_running';
const orchestrator = 'durable_2_orch';
const dispatcher = 'durable_3_chat';
const project = () => path.join(m.root, 'project');
const projectsFile = () => path.join(getBaseDirPath(), 'projects.json');
const agentsFile = (dir: string) => path.join(dir, '.clubhouse', 'agents.json');

function writeAgents(dir: string, ids: string[]): void {
  fs.mkdirSync(path.dirname(agentsFile(dir)), { recursive: true });
  fs.writeFileSync(agentsFile(dir), JSON.stringify(ids.map(id => ({ id, name: id, color: 'indigo', createdAt: '2026-01-01T00:00:00Z' }))));
}

function modified(file: string, ms: number): void {
  fs.utimesSync(file, new Date(ms), new Date(ms));
}

/** Files and all their ancestors have old mtimes unless the test explicitly changes them. */
function seed(id = orphan): string {
  const dir = path.join(scratchRoot(), id);
  const cache = path.join(dir, 'DerivedData');
  const file = path.join(cache, 'trace');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(file, '1234');
  for (const entry of [file, cache, dir]) modified(entry, old);
  return dir;
}

beforeEach(() => {
  m.root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-sweep-')));
  vi.stubEnv('HOME', m.root);
  vi.stubEnv('USERPROFILE', m.root);
  fs.mkdirSync(getBaseDirPath());
  writeAgents(project(), ['durable_10_live']);
  const second = path.join(m.root, 'second');
  writeAgents(second, ['durable_11_sleeping']);
  fs.writeFileSync(projectsFile(), JSON.stringify({ version: 1, projects: [project(), second].map((folder, i) => ({
    id: `p${i}`, name: `project-${i}`, path: folder,
  })) }));
  vi.mocked(wholeFinishedQuickAgentIds).mockResolvedValue(new Set(['quick_4_finished']));
});

afterEach(() => {
  m.afterUnlink = undefined;
  m.creating = '';
  agentRegistry.untrack(running);
  agentRegistry.untrack(orphan);
  setOrchestrationEnabled(orchestrator, false);
  setDispatcherChatAgent(dispatcher, false);
  vi.unstubAllEnvs();
  removeTestTempDirSync(m.root);
});

describe('agent scratch ownership', () => {
  it('assigns a lazy path and replaces inherited and wrapper values case-insensitively', () => {
    const env = { CLUBHOUSE_SCRATCH_DIR: '/parent', clubhouse_scratch_dir: '/wrapper', OTHER: 'yes' };
    setAgentScratchEnv(env, orphan);
    expect(env).toEqual({ CLUBHOUSE_SCRATCH_DIR: path.join(getBaseDirPath(), 'scratch', orphan), OTHER: 'yes' });
    expect(fs.existsSync(scratchRoot())).toBe(false);
    for (const id of ['', '.', '..', '../x', '/tmp', 'a/b', 'a\\b', 'a.b', 'a:b', 'a$b', 'a b', 'a\n']) {
      expect(agentScratchDir(id)).toBeNull();
      setAgentScratchEnv(env, id);
      expect(env).toEqual({ OTHER: 'yes' });
    }
  });

  it('keeps a replacement directory and a newly registered owner', async () => {
    const dir = seed();
    const original = (await existingScratchDirectory(orphan))!;
    fs.renameSync(dir, path.join(m.root, 'old'));
    seed();
    await cleanAgentScratch(original);
    expect(fs.existsSync(dir)).toBe(true);
    agentRegistry.register(orphan, { projectPath: project(), runtime: 'chat', orchestrator: 'claude-code' });
    await cleanAgentScratch((await existingScratchDirectory(orphan))!);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('does not redirect the next unlink when a subdirectory is replaced by a junction', async () => {
    const dir = seed();
    const nested = path.join(dir, 'DerivedData');
    fs.writeFileSync(path.join(nested, 'log'), 'log');
    const outside = path.join(m.root, 'outside');
    fs.mkdirSync(outside);
    for (const name of ['log', 'trace']) fs.writeFileSync(path.join(outside, name), 'safe');
    m.afterUnlink = () => {
      m.afterUnlink = undefined;
      fs.renameSync(nested, path.join(m.root, 'moved'));
      fs.symlinkSync(outside, nested, 'junction');
    };
    await cleanAgentScratch((await existingScratchDirectory(orphan))!);
    expect(fs.lstatSync(nested).isSymbolicLink()).toBe(true);
    for (const name of ['log', 'trace']) expect(fs.readFileSync(path.join(outside, name), 'utf8')).toBe('safe');
  });
});

describe('orphan scratch cleanup', () => {
  it('removes only stale orphans and accounts for the files actually removed', async () => {
    const stores = [...getDispatcherFolders(), getDispatcherHelpersPath()];
    const dispatchIds = stores.map((dir, i) => {
      const id = `durable_2${i}_dispatcher`;
      writeAgents(dir, [id]);
      return id;
    });
    agentRegistry.register(running, { projectPath: project(), runtime: 'chat', orchestrator: 'claude-code' });
    m.creating = 'durable_6_creating';
    setOrchestrationEnabled(orchestrator, true);
    setDispatcherChatAgent(dispatcher, true);
    const kept = ['durable_10_live', 'durable_11_sleeping', running, orchestrator, dispatcher, ...dispatchIds,
      m.creating, 'quick_4_finished', 'notes', 'durable_invalid', 'quick_8_a.b', 'durable_9_foo_bar'].map(seed);
    const gone = [seed(), seed('quick_1750000000000_01234567')];

    await sweepOrphanScratch({ now });

    for (const dir of kept) expect(fs.existsSync(dir), dir).toBe(true);
    for (const dir of gone) expect(fs.existsSync(dir), dir).toBe(false);
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'info', expect.stringContaining('scratch'),
      { meta: { agentId: orphan, reason: 'orphan', reclaimedBytes: 4 } });
  });

  it('protects a folder in use as a different agent’s working directory', async () => {
    const dir = seed();
    agentRegistry.register(running, { projectPath: project(), cwd: path.join(dir, 'DerivedData'), runtime: 'pty', orchestrator: 'claude-code' });
    await sweepOrphanScratch({ now });
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('keeps recent directories, files, and activity exactly at the grace boundary', async () => {
    const dir = seed();
    const nested = seed('quick_2_nested');
    const newer = seed('durable_3_new');
    const gone = seed('durable_4_gone');
    modified(dir, now - 1000);
    modified(path.join(nested, 'DerivedData'), now - 200);
    modified(path.join(newer, 'DerivedData', 'trace'), now - 100);
    modified(gone, now - 2000);
    await sweepOrphanScratch({ now, graceMs: 1000 });
    for (const entry of [dir, nested, newer]) expect(fs.existsSync(entry)).toBe(true);
    expect(fs.existsSync(gone)).toBe(false);
  });

  it.each(['file', 'directory'])('preserves nested .git %s and everything beside it', async kind => {
    const dir = seed();
    const nested = path.join(dir, 'DerivedData');
    const git = path.join(nested, '.git');
    if (kind === 'file') fs.writeFileSync(git, 'gitdir: /elsewhere');
    else fs.mkdirSync(git);
    modified(git, old);
    modified(nested, old);
    await sweepOrphanScratch({ now });
    expect(fs.existsSync(git)).toBe(true);
    expect(fs.existsSync(path.join(nested, 'trace'))).toBe(true);
  });

  it('skips links and junctions at the root, agent and descendant levels', async () => {
    const outside = path.join(m.root, 'outside');
    const dir = seed();
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'safe'), 'safe');
    const link = path.join(scratchRoot(), 'quick_4_link');
    fs.symlinkSync(outside, link, 'junction');
    fs.symlinkSync(outside, path.join(dir, 'link'), 'junction');
    modified(dir, old);
    await sweepOrphanScratch({ now });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(dir)).toBe(true);
    const another = seed('durable_5_other');
    const moved = path.join(m.root, 'moved');
    fs.renameSync(scratchRoot(), moved);
    fs.symlinkSync(moved, scratchRoot(), 'junction');
    await sweepOrphanScratch({ now });
    expect(fs.existsSync(another)).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'safe'), 'utf8')).toBe('safe');
  });

  it.each(['projects', 'missing projects', 'project agents', 'linked project store', 'dispatcher', 'unmounted project'])('fails closed for unreadable %s', async what => {
    const dir = seed();
    if (what === 'projects') fs.writeFileSync(projectsFile(), '{');
    if (what === 'missing projects') fs.renameSync(projectsFile(), projectsFile() + '.corrupt');
    if (what === 'project agents') fs.writeFileSync(agentsFile(project()), '[{"id":"missing-name"}]');
    if (what === 'linked project store') {
      const settings = path.dirname(agentsFile(project()));
      const moved = path.join(m.root, 'moved');
      fs.renameSync(settings, moved);
      fs.symlinkSync(moved, settings, 'junction');
    }
    if (what === 'dispatcher') {
      writeAgents(getDispatcherHelpersPath(), []);
      fs.writeFileSync(agentsFile(getDispatcherHelpersPath()), 'broken');
    }
    if (what === 'unmounted project') fs.renameSync(project(), path.join(m.root, 'unmounted'));
    await sweepOrphanScratch({ now });
    expect(fs.existsSync(dir)).toBe(true);
    expect(appLog).toHaveBeenCalledWith('core:agent-config', 'warn', expect.stringContaining('incomplete'));
  });

  it('stops deleting files as soon as the candidate becomes a protected orchestrator', async () => {
    const dir = seed();
    const cache = path.join(dir, 'DerivedData');
    const extra = path.join(cache, 'log');
    fs.writeFileSync(extra, 'log');
    modified(extra, old);
    modified(cache, old);
    m.afterUnlink = () => setOrchestrationEnabled(orphan, true);
    try {
      await sweepOrphanScratch({ now });
      expect(fs.readdirSync(cache)).toHaveLength(1);
    } finally {
      setOrchestrationEnabled(orphan, false);
    }
  });

  it('keeps quick scratch when the finished quick lists are incomplete', async () => {
    const dir = seed('quick_1_unconfirmed');
    vi.mocked(wholeFinishedQuickAgentIds).mockResolvedValue(undefined);
    await sweepOrphanScratch({ now });
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('defers the pass and catches registry errors at the timer boundary', async () => {
    const dir = seed('quick_1_error');
    vi.mocked(wholeFinishedQuickAgentIds).mockRejectedValue(new Error('unavailable'));
    scheduleOrphanScratchSweep(1);
    expect(wholeFinishedQuickAgentIds).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(appLog).toHaveBeenCalledWith('core:agent-config', 'warn', 'Orphan scratch cleanup failed',
      { meta: { error: 'unavailable' } }));
    expect(fs.existsSync(dir)).toBe(true);
  });
});
