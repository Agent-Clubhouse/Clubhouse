import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const paths = vi.hoisted(() => ({ dispatcher: '', chat: '', helpers: '' }));
vi.mock('./dispatcher/dispatcher-paths', () => ({
  getDispatcherPath: () => paths.dispatcher,
  getDispatcherChatPath: () => paths.chat,
  getDispatcherHelpersPath: () => paths.helpers,
}));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: vi.fn(() => null), getDispatcherChatAgentId: vi.fn(() => null) }));
vi.mock('./project-store', () => ({
  peekProjectsChecked: vi.fn(),
  projectRegistryMutationState: vi.fn(() => ({ generation: 0, pending: false })),
}));
vi.mock('./app-event-sources', () => ({ knownAgent: vi.fn(() => undefined) }));
vi.mock('./agent-runtime', () => ({ hasChatRuntime: vi.fn(() => false) }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: vi.fn(() => undefined) } }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { hasChatRuntime } from './agent-runtime';
import { knownAgent } from './app-event-sources';
import { getDispatcherAgentId, getDispatcherChatAgentId } from './dispatcher/dispatcher-service';
import { helperArchivePath } from './disposed-helper-archive';
import * as mobileDispatcherHelpers from './mobile-dispatcher-helpers';
import * as projectStore from './project-store';
import { shellIdMayNameAgent, shellIdNamesKnownAgent } from './controller-shell-identity';

// Synthetic records only. A sleeping durable agent is a record on disk with nothing live under its id.
const agent = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `Agent ${id}`, color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', ...extra });

describe('controller shell ids against the agent inventory', () => {
  let root: string;
  let projectA: string;
  let projectB: string;
  const writeAgents = async (dir: string, body: unknown) => {
    await fsp.mkdir(path.join(dir, '.clubhouse'), { recursive: true });
    await fsp.writeFile(path.join(dir, '.clubhouse', 'agents.json'), typeof body === 'string' ? body : JSON.stringify(body));
  };
  const registered = (...dirs: string[]) => vi.mocked(projectStore.peekProjectsChecked).mockResolvedValue({
    readable: true, projects: dirs.map((dir, i) => ({ id: `p${i}`, name: `P${i}`, path: dir })) as never,
  });

  beforeEach(async () => {
    root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'shell-identity-')));
    projectA = path.join(root, 'a');
    projectB = path.join(root, 'b');
    await writeAgents(projectA, [agent('durable_a')]);
    await writeAgents(projectB, [agent('durable_b')]);
    paths.dispatcher = path.join(root, 'dispatcher');
    paths.chat = path.join(root, 'dispatcher-chat');
    paths.helpers = path.join(root, 'dispatcher-helpers');
    registered(projectA, projectB);
    mobileDispatcherHelpers._resetDispatcherHelperIdentityForTest();
  });
  afterEach(async () => {
    agentConfig.clearAgentConfigCache();
    vi.mocked(projectStore.projectRegistryMutationState).mockReset().mockReturnValue({ generation: 0, pending: false });
    vi.mocked(agentRegistry.get).mockReset().mockReturnValue(undefined);
    vi.mocked(hasChatRuntime).mockReset().mockReturnValue(false);
    vi.mocked(knownAgent).mockReset().mockReturnValue(undefined);
    vi.mocked(getDispatcherAgentId).mockReset().mockReturnValue(null);
    vi.mocked(getDispatcherChatAgentId).mockReset().mockReturnValue(null);
    mobileDispatcherHelpers._resetDispatcherHelperIdentityForTest();
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('allows an id no agent has when every store reads completely', async () => {
    await expect(shellIdMayNameAgent('s1')).resolves.toBe(false);
    expect(shellIdNamesKnownAgent('s1')).toBe(false);
  });

  it('refuses a sleeping durable agent\'s id in any registered project, with nothing loaded or live', async () => {
    await expect(shellIdMayNameAgent('durable_a')).resolves.toBe(true);
    await expect(shellIdMayNameAgent('durable_b')).resolves.toBe(true);
    // Nothing in memory knew them: the full read found them.
    expect(shellIdNamesKnownAgent('durable_a')).toBe(false);
  });

  it('refuses the Dispatcher\'s and its chat\'s ids from their stores while the Dispatcher service has none loaded', async () => {
    await writeAgents(paths.dispatcher, [agent('dispatcher_coord')]);
    await writeAgents(paths.chat, [agent('dispatcher_chat')]);
    await expect(shellIdMayNameAgent('dispatcher_coord')).resolves.toBe(true);
    await expect(shellIdMayNameAgent('dispatcher_chat')).resolves.toBe(true);
  });

  it('refuses a Dispatcher helper\'s id from the helper store', async () => {
    await writeAgents(paths.helpers, [agent('helper_1', { controllerHelper: true })]);
    await expect(shellIdMayNameAgent('helper_1')).resolves.toBe(true);
  });

  it('refuses an archived helper\'s id, of a project or of the Dispatcher, and every id while an archive can\'t be read whole', async () => {
    const archive = async (dir: string, text: string) => {
      await fsp.mkdir(path.join(dir, '.clubhouse', '.local'), { recursive: true });
      await fsp.writeFile(helperArchivePath(dir), text);
    };
    const line = (id: string) => `${JSON.stringify({ archivedAt: 'x', agent: agent(id) })}\n`;
    await archive(projectB, line('archived_b'));
    await writeAgents(paths.helpers, []);
    await archive(paths.helpers, line('archived_helper'));
    await expect(shellIdMayNameAgent('archived_b')).resolves.toBe(true);
    await expect(shellIdMayNameAgent('archived_helper')).resolves.toBe(true);
    await expect(shellIdMayNameAgent('s1')).resolves.toBe(false);
    await archive(projectB, `damaged\n${line('archived_b')}`);
    await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
  });

  it.each([
    ['a registered agent (live, quick or headless)', () => vi.mocked(agentRegistry.get).mockImplementation(((id: string) => (id === 'x' ? { runtime: 'pty' } : undefined)) as never)],
    ['a chat runtime', () => vi.mocked(hasChatRuntime).mockImplementation((id) => id === 'x')],
    ['a recent quick run', () => vi.mocked(knownAgent).mockImplementation(((id: string) => (id === 'x' ? { quick: true } : undefined)) as never)],
    ['the Dispatcher', () => vi.mocked(getDispatcherAgentId).mockReturnValue('x')],
    ['the Dispatcher chat', () => vi.mocked(getDispatcherChatAgentId).mockReturnValue('x')],
  ])('refuses %s synchronously, from memory', async (_label, setUp) => {
    setUp();
    expect(shellIdNamesKnownAgent('x')).toBe(true);
    await expect(shellIdMayNameAgent('x')).resolves.toBe(true);
  });

  it('knows a loaded project\'s agent synchronously, for the check just before a shell starts', async () => {
    expect(agentConfig.isLoadedDurableAgentId('durable_a')).toBe(false);
    // A passive read keeps nothing; a change loads the project.
    await agentConfig.listDurable(projectA);
    expect(agentConfig.isLoadedDurableAgentId('durable_a')).toBe(false);
    await agentConfig.renameDurable(projectA, 'durable_a', 'Renamed');
    expect(agentConfig.isLoadedDurableAgentId('durable_a')).toBe(true);
    expect(shellIdNamesKnownAgent('durable_a')).toBe(true);
    await agentConfig.flushAgentConfig(projectA);
  });

  describe('a registered project whose folder is missing (ENOENT on the folder itself)', () => {
    const missing = () => path.join(root, 'unmounted', 'project');

    it('has no agents: it no longer blocks an unrelated shell', async () => {
      registered(projectA, missing());
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(false);
      // Its siblings are still read: an agent of a present project is refused.
      await expect(shellIdMayNameAgent('durable_a')).resolves.toBe(true);
    });

    it('still refuses its live or last-known ids, from memory', async () => {
      registered(projectA, missing());
      vi.mocked(knownAgent).mockImplementation(((id: string) => (id === 'durable_unmounted' ? { projectPath: missing() } : undefined)) as never);
      vi.mocked(agentRegistry.get).mockImplementation(((id: string) => (id === 'durable_live_unmounted' ? { runtime: 'pty' } : undefined)) as never);
      await expect(shellIdMayNameAgent('durable_unmounted')).resolves.toBe(true);
      await expect(shellIdMayNameAgent('durable_live_unmounted')).resolves.toBe(true);
    });

    it('once remounted, its agents are refused again (a shell started meanwhile gets no delivery: pty-manager.test)', async () => {
      registered(projectA, missing());
      await expect(shellIdMayNameAgent('durable_remounted')).resolves.toBe(false);
      await writeAgents(missing(), [agent('durable_remounted')]);
      await expect(shellIdMayNameAgent('durable_remounted')).resolves.toBe(true);
    });

    it('a folder that is there but whose agents file can\'t be read still refuses', async () => {
      await writeAgents(missing(), '{ not json');
      registered(projectA, missing());
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
    });
  });

  describe('fails closed when the inventory can\'t be read completely', () => {
    it('an unreadable project list', async () => {
      vi.mocked(projectStore.peekProjectsChecked).mockResolvedValue({ readable: false, projects: [] });
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
    });

    it('a project list mid-write, or one that changed while it was read', async () => {
      vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: true });
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
      vi.mocked(projectStore.projectRegistryMutationState).mockReturnValueOnce({ generation: 1, pending: false }).mockReturnValue({ generation: 2, pending: false });
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
    });

    it('a registered project whose folder can\'t be checked (not ENOENT on the folder itself)', async () => {
      // A path through a file: ENOTDIR (ENOENT on Windows, which has no such code).
      await fsp.writeFile(path.join(root, 'a-file'), '');
      registered(projectA, path.join(root, 'a-file', 'project'));
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(process.platform !== 'win32');
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a registered project whose folder is denied (EACCES)', async () => {
      const locked = path.join(root, 'locked');
      await writeAgents(path.join(locked, 'project'), [agent('durable_locked')]);
      registered(projectA, path.join(locked, 'project'));
      await fsp.chmod(locked, 0o000);
      try {
        await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
      } finally { await fsp.chmod(locked, 0o700); }
    });

    it('a project whose agents file doesn\'t parse, or that falls back to its backup', async () => {
      await writeAgents(projectB, '{ not json');
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
      await fsp.writeFile(path.join(projectB, '.clubhouse', 'agents.json.bak'), JSON.stringify([agent('older_b')]));
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
    });

    it('a project read that dropped rows, cold or loaded, until it is saved again', async () => {
      await writeAgents(projectB, [agent('durable_b'), 42]);
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
      await agentConfig.renameDurable(projectB, 'durable_b', 'Renamed');
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
      await agentConfig.flushAgentConfig(projectB);
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(false);
    });

    it('an unreadable Dispatcher store; a missing one is no agent', async () => {
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(false);
      await writeAgents(paths.chat, '{ not json');
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
    });

    it('an unreadable helper store', async () => {
      await writeAgents(paths.helpers, '{ not json');
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
    });

    it('a retained last-known agent still refuses while its project can\'t be read', async () => {
      registered(projectA, path.join(root, 'a-file', 'project'));
      await fsp.writeFile(path.join(root, 'a-file'), '');
      vi.mocked(knownAgent).mockImplementation(((id: string) => (id === 'durable_gone' ? { projectPath: path.join(root, 'unmounted') } : undefined)) as never);
      expect(shellIdNamesKnownAgent('durable_gone')).toBe(true);
      await expect(shellIdMayNameAgent('durable_gone')).resolves.toBe(true);
    });

    it('a read that throws', async () => {
      vi.mocked(projectStore.peekProjectsChecked).mockRejectedValue(new Error('boom'));
      await expect(shellIdMayNameAgent('s1')).resolves.toBe(true);
    });
  });
});
