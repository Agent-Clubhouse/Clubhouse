import { spyOnAtomicFileWrites } from '../../../test/atomic-fs-mock';

/** Actual receiver -> tool registry -> appearance handler -> native project writer.
 * Network identity and granted local authority are controlled fixtures; no CLI,
 * socket, approval response or runtime is started. */
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '', controller: 'sender', paused: false, grantsOff: false }));
vi.mock('fs', async (original) => ({ ...await original<typeof import('fs')>(), promises: await import('fs/promises') }));
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename) };
});
vi.mock('electron', async original => ({ ...await original<typeof import('electron')>(), app: { getPath: () => state.dir, isPackaged: false } }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => state.dir }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => 'controller', getDispatcherChatAgentId: () => 'controller-chat', isDispatcherEnabled: () => true, onDispatcherChanged: () => () => {},
  getDispatcherPath: () => state.dir, getDispatcherChatPath: () => state.dir,
  isDispatcherChatAgentId: () => false, isDispatcherPath: (value: string) => value === state.dir, isDispatcherAgentId: (id: string) => id === 'controller',
}));
vi.mock('./clubhouse-mcp/dispatcher-gate', async original => ({
  ...await original<typeof import('./clubhouse-mcp/dispatcher-gate')>(), isDispatcherAgent: (id: string) => id === 'controller',
}));
vi.mock('./clubhouse-mcp/mcp-call-gate', async original => ({
  ...await original<typeof import('./clubhouse-mcp/mcp-call-gate')>(), mcpCallAccess: () => 'open',
}));
vi.mock('./clubhouse-mcp/grant-check', async original => ({
  ...await original<typeof import('./clubhouse-mcp/grant-check')>(), checkToolGrant: () => state.grantsOff ? ({ ok: false, reason: 'no_grant', message: 'Fixture authority retired' }) : ({ ok: true }),
}));
vi.mock('./annex-agent-calls', () => ({ isNetworkComputer: () => true, captureControllerPublication: () => ({ current: () => true }) }));
vi.mock('./dispatcher-federation', () => ({ onFederationControllersChanged: () => () => {}, remoteFederationController: () => ({ agentId: state.controller }) }));
vi.mock('./dispatcher-federation-policy', async original => ({
  ...await original<typeof import('./dispatcher-federation-policy')>(), federationDirection: () => ({}), federationMessageDirection: () => undefined,
}));
const router = vi.hoisted(() => ({ allowed: () => !state.paused }));
vi.mock('./dispatcher-federation-runtime', () => ({
  countFederatedDuplicate: vi.fn(), federatedRequests: () => router,
  receiveFederatedNewsCause: vi.fn(), receiveFederatedRequest: vi.fn(),
}));

const contextRuntime = vi.hoisted(() => ({ spawn: vi.fn(), kill: vi.fn() }));
vi.mock('./agent-system', () => ({
  isAgentRunning: () => false, spawnAgent: contextRuntime.spawn, killAgent: contextRuntime.kill,
  resolveOrchestrator: async () => ({ id: 'copilot-cli', getContextWindowOptions: async () => ({ configurable: true, kind: 'tier', label: 'Context', description: 'Tier', defaultLabel: 'CLI default', choices: [{ id: 'long_context', label: 'Long context' }], defaultTokens: null, maxTokens: null, costNote: '', applies: ['launch', 'resume'] }) }),
}));

import { federationReceiver } from './dispatcher-federation-receiver';
import * as agentConfig from './agent-config';
import * as projectStore from './project-store';
import { agentRegistry } from './agent-registry';
import { _resetForTesting, callTool } from './clubhouse-mcp/tool-registry';
import { registerAgentContextTools } from './clubhouse-mcp/tools/agent-context-tools';
import { registerAppearanceTools } from './clubhouse-mcp/tools/appearance-tools';
import { registerProjectAddTools } from './clubhouse-mcp/tools/project-add-tools';
import { registerProjectCloseTools } from './clubhouse-mcp/tools/project-close-tools';
const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
let store: string;
beforeEach(async () => {
  state.dir = await actual.mkdtemp(path.join(os.tmpdir(), 'remote-commit-'));
  state.controller = 'sender'; state.paused = false; state.grantsOff = false;
  store = path.join(state.dir, 'projects.json');
  await actual.writeFile(store, JSON.stringify({ version: 1, projects: [{ id: 'p', name: 'Original', path: path.join(state.dir, 'project') }] }));
  vi.mocked(fsp.writeFile).mockImplementation(actual.writeFile); vi.mocked(fsp.rename).mockImplementation(actual.rename);
  vi.clearAllMocks(); _resetForTesting(); registerAgentContextTools(); registerAppearanceTools(); registerProjectAddTools(); registerProjectCloseTools();
  agentRegistry.register('controller', { projectPath: state.dir, runtime: 'chat', orchestrator: 'claude-code', nonce: 'original' });
});
afterEach(async () => { agentConfig.clearAgentConfigCache(); agentRegistry.untrack('controller'); await actual.rm(state.dir, { recursive: true, force: true }); });
it.each(['controller', 'pause'] as const)('refuses a %s change after the real handler staged projects.json', async change => {
  const before = await actual.readFile(store, 'utf8');
  let staged = false;
  spyOnAtomicFileWrites(fsp).mockImplementation(async (...args) => {
    if (path.basename(String(args[0])).startsWith('.projects.json.tmp-')) {
      staged = true;
      if (change === 'controller') state.controller = 'replacement'; else state.paused = true;
    }
  });
  const result = await federationReceiver.receive({
    origin: { machineId: 'peer', machineName: 'Peer', agentId: 'sender', agentName: 'Sender' }, targetId: 'controller', deliveryId: 'call',
    cause: { rootId: 'root', depth: 0 }, tool: 'update_project', args: { project: 'p', display_name: 'Remote' },
  });
  expect(staged).toBe(true);
  expect(result.isError).toBe(true);
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining('No further management effect') });
  const renameTargets = vi.mocked(fsp.rename).mock.calls.map(([, to]) => String(to));
  expect(renameTargets.filter(to => to === store)).toEqual([]);
  expect(renameTargets).toEqual([`${store}.bak`]);
  expect(await actual.readFile(`${store}.bak`, 'utf8')).toBe(before);
  expect(await actual.readFile(store, 'utf8')).toBe(before);
  // The same local handler still works: a revoked remote scope never becomes a local cap.
  expect((await callTool('controller', 'update_project', { project: 'p', display_name: 'Local' })).isError).not.toBe(true);
  expect(JSON.parse(await actual.readFile(store, 'utf8')).projects[0].displayName).toBe('Local');
});


it.each(['controller', 'pause'] as const)('independent review: remote close_project refuses a %s change before native registry rename', async change => {
  const before = await actual.readFile(store, 'utf8');
  let staged = false;
  spyOnAtomicFileWrites(fsp).mockImplementation(async (...args) => {
    if (path.basename(String(args[0])).startsWith('.projects.json.tmp-')) {
      staged = true; if (change === 'controller') state.controller = 'replacement'; else state.paused = true;
    }
  });
  const result = await federationReceiver.receive({ origin: { machineId: 'peer', machineName: 'Peer', agentId: 'sender', agentName: 'Sender' }, targetId: 'controller', deliveryId: 'close-call', cause: { rootId: 'root', depth: 0 }, tool: 'close_project', args: { projectId: 'p' } });
  expect(staged).toBe(true);
  expect.soft(result.isError).toBe(true);
  const renameTargets = vi.mocked(fsp.rename).mock.calls.map(([, to]) => String(to));
  expect.soft(renameTargets.filter(to => to === store)).toEqual([]);
  expect.soft(renameTargets).toEqual([`${store}.bak`]);
  expect(await actual.readFile(`${store}.bak`, 'utf8')).toBe(before);
  expect(await actual.readFile(store, 'utf8')).toBe(before);
});


it('independent review: a refused appearance registry commit preserves its still-referenced original icon bytes', async () => {
  const icons = path.join(state.dir, 'project-icons');
  await actual.mkdir(icons, { recursive: true });
  const originalIcon = path.join(icons, 'p.original.png');
  const originalBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lJkAAAAASUVORK5CYII=', 'base64');
  await actual.writeFile(originalIcon, originalBytes);
  const primary = JSON.parse(await actual.readFile(store, 'utf8'));
  primary.projects[0].icon = path.basename(originalIcon);
  await actual.writeFile(store, JSON.stringify(primary));
  const before = await actual.readFile(store, 'utf8');
  const image = path.join(state.dir, 'replacement.png');
  await actual.writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lJkAAAAASUVORK5CYII=', 'base64'));
  let staged = false;
  spyOnAtomicFileWrites(fsp).mockImplementation(async (...args) => {
    if (path.basename(String(args[0])).startsWith('.projects.json.tmp-')) { staged = true; state.controller = 'replacement'; }
  });
  const result = await federationReceiver.receive({ origin: { machineId: 'peer', machineName: 'Peer', agentId: 'sender', agentName: 'Sender' }, targetId: 'controller', deliveryId: 'icon-call', cause: { rootId: 'root', depth: 0 }, tool: 'update_project', args: { project: 'p', image_path: image } });
  expect(staged, JSON.stringify(result)).toBe(true); expect(result.isError).toBe(true);
  expect(await actual.readFile(store, 'utf8')).toBe(before);
  expect(await actual.readFile(originalIcon)).toEqual(originalBytes);
});


it('independent review: remote add_project refuses controller replacement before native registry rename', async () => {
  const before = await actual.readFile(store, 'utf8');
  const candidate = await actual.mkdtemp(path.join(os.tmpdir(), 'review-add-project-'));
  let staged = false;
  spyOnAtomicFileWrites(fsp).mockImplementation(async (...args) => {
    if (path.basename(String(args[0])).startsWith('.projects.json.tmp-')) { staged = true; state.controller = 'replacement'; }
  });
  try {
    const result = await federationReceiver.receive({ origin: { machineId: 'peer', machineName: 'Peer', agentId: 'sender', agentName: 'Sender' }, targetId: 'controller', deliveryId: 'add-call', cause: { rootId: 'root', depth: 0 }, tool: 'add_project', args: { path: candidate } });
    expect(staged).toBe(true);
    expect.soft(result.isError).toBe(true);
    expect(await actual.readFile(store, 'utf8')).toBe(before);
  } finally { await actual.rm(candidate, { recursive: true, force: true }); }
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lJkAAAAASUVORK5CYII=', 'base64');
it.each(['replace', 'clear', 'emoji'] as const)('a refused agent image %s keeps its primary and original bytes', async action => {
  const project = path.join(state.dir, 'project');
  const agentsFile = path.join(project, '.clubhouse', 'agents.json');
  const icons = path.join(state.dir, '.clubhouse-dev', 'agent-icons');
  await actual.mkdir(path.dirname(agentsFile), { recursive: true }); await actual.mkdir(icons, { recursive: true });
  const original = path.join(icons, 'a.original.png');
  await actual.writeFile(original, png);
  await actual.writeFile(agentsFile, JSON.stringify([{ id: 'a', name: 'Agent', color: 'blue', icon: path.basename(original) }]));
  const before = await actual.readFile(agentsFile, 'utf8');
  const image = path.join(state.dir, 'new.png'); await actual.writeFile(image, png);
  let staged = false;
  spyOnAtomicFileWrites(fsp).mockImplementation(async (...args) => {
    if (path.basename(String(args[0])).startsWith('.agents.json.tmp-')) { staged = true; state.controller = 'replacement'; }
  });
  const result = await federationReceiver.receive({ origin: { machineId: 'peer', machineName: 'Peer', agentId: 'sender', agentName: 'Sender' }, targetId: 'controller', deliveryId: 'agent-icon-call', cause: { rootId: 'root', depth: 0 }, tool: 'update_agent', args: { agent_id: 'a', ...(action === 'emoji' ? { emoji: '🌲' } : { image_path: action === 'clear' ? '' : image }) } });
  expect(staged, JSON.stringify(result)).toBe(true); expect(result.isError).toBe(true);
  expect(await actual.readFile(agentsFile, 'utf8')).toBe(before);
  expect(await actual.readFile(original)).toEqual(png);
});

it('committed image replacements keep both primary and backup images without deleting another staged upload', async () => {
  const icons = path.join(state.dir, 'project-icons'); await actual.mkdir(icons);
  const original = path.join(icons, 'p.original.png'); await actual.writeFile(original, png);
  const primary = JSON.parse(await actual.readFile(store, 'utf8')); primary.projects[0].icon = path.basename(original);
  await actual.writeFile(store, JSON.stringify(primary));
  const independent = await projectStore.writeIconFile('p', Buffer.from('independent upload'), 'png');
  const first = await projectStore.writeIconFile('p', png, 'png'); await projectStore.update('p', { icon: first });
  expect(await actual.readFile(original)).toEqual(png);
  const second = await projectStore.writeIconFile('p', png, 'png'); await projectStore.update('p', { icon: second });
  expect(JSON.parse(await actual.readFile(store, 'utf8')).projects[0].icon).toBe(second);
  expect(JSON.parse(await actual.readFile(`${store}.bak`, 'utf8')).projects[0].icon).toBe(first);
  expect(await actual.readFile(path.join(icons, first))).toEqual(png);
  expect(await actual.readFile(path.join(icons, second))).toEqual(png);
  expect(await actual.readFile(path.join(icons, independent), 'utf8')).toBe('independent upload');
});

it('a refused close keeps the original icon and a refused reopen keeps the exact preserved copy', async () => {
  const icons = path.join(state.dir, 'project-icons'); await actual.mkdir(icons);
  const original = path.join(icons, 'p.original.png'); await actual.writeFile(original, png);
  const primary = JSON.parse(await actual.readFile(store, 'utf8')); primary.projects[0].icon = path.basename(original);
  await actual.writeFile(store, JSON.stringify(primary));
  const before = await actual.readFile(store, 'utf8');
  const revokeOnRegistryStage = async (file: string) => {
    if (path.basename(file).startsWith('.projects.json.tmp-')) state.controller = 'replacement';
  };
  const atomicWrite = spyOnAtomicFileWrites(fsp).mockImplementation(revokeOnRegistryStage);
  const request = { origin: { machineId: 'peer', machineName: 'Peer', agentId: 'sender', agentName: 'Sender' }, targetId: 'controller', deliveryId: 'lifecycle-icon-call', cause: { rootId: 'root', depth: 0 } };
  expect((await federationReceiver.receive({ ...request, tool: 'close_project', args: { projectId: 'p' } })).isError).toBe(true);
  expect(await actual.readFile(store, 'utf8')).toBe(before); expect(await actual.readFile(original)).toEqual(png);
  atomicWrite.mockReset(); state.controller = 'sender';
  await projectStore.remove('p');
  const sidecar = (await actual.readdir(state.dir)).find(name => name.startsWith('_preserved_') && name.endsWith('.json'))!;
  const settings = await actual.readFile(path.join(state.dir, sidecar), 'utf8');
  const saved = JSON.parse(settings)._icon;
  expect(await actual.readFile(path.join(icons, saved))).toEqual(png);
  const closed = await actual.readFile(store, 'utf8');
  atomicWrite.mockImplementation(revokeOnRegistryStage);
  expect((await federationReceiver.receive({ ...request, tool: 'add_project', args: { path: primary.projects[0].path } })).isError).toBe(true);
  expect(await actual.readFile(store, 'utf8')).toBe(closed);
  expect(await actual.readFile(path.join(state.dir, sidecar), 'utf8')).toBe(settings);
  expect(await actual.readFile(path.join(icons, saved))).toEqual(png);
});

it.each([false, true])('MCP Context save uses the same persisted no-wake writer on local/host calls (remote=%s) (#4297)', async remote => {
  const project = path.join(state.dir, 'project'), primary = path.join(project, '.clubhouse', 'agents.json');
  await actual.mkdir(path.dirname(primary), { recursive: true });
  await actual.writeFile(primary, JSON.stringify([{ id: 'sleeper', name: 'Sleeper', color: 'indigo', createdAt: '2026-12-03', orchestrator: 'copilot-cli', model: 'exact' }]));
  const args = { agent: 'sleeper', context_window: 'long_context' };
  const result = remote ? await federationReceiver.receive({ origin: { machineId: 'peer', machineName: 'Peer', agentId: 'sender', agentName: 'Sender' }, targetId: 'controller', deliveryId: 'context-call', cause: { rootId: 'root', depth: 0 }, tool: 'set_agent_context_window', args }) : await callTool('controller', 'set_agent_context_window', args);
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const saved = JSON.parse(await actual.readFile(primary, 'utf8'))[0];
  expect(saved.contextWindow).toBe('long_context');
  expect(contextRuntime.spawn).not.toHaveBeenCalled(); expect(contextRuntime.kill).not.toHaveBeenCalled();
  const { contextWindowForLaunch } = await import('./context-window');
  expect(await contextWindowForLaunch(project, saved.orchestrator, saved.id, saved.model, saved.contextWindow)).toEqual({ value: 'long_context' });
});

it.each([[false, false], [true, false], [false, true], [true, true]] as const)('verifies a persisted Context save after clean cache eviction (remote=%s, retired=%s)', async (remote, retired) => {
  const project = path.join(state.dir, 'project'), primary = path.join(project, '.clubhouse', 'agents.json');
  await actual.mkdir(path.dirname(primary), { recursive: true });
  await actual.writeFile(primary, JSON.stringify([{ id: 'sleeper', name: 'Sleeper', color: 'indigo', createdAt: '2026-12-03', orchestrator: 'copilot-cli', model: 'exact' }]));
  const write = agentConfig.updateDurableConfig;
  let evicted = false;
  const writer = vi.spyOn(agentConfig, 'updateDurableConfig').mockImplementation(async (...args) => {
    await write(...args);
    agentConfig.clearAgentConfigCache(project);
    evicted = true;
    if (retired) agentRegistry.register('controller', { ...agentRegistry.get('controller')!, nonce: 'replacement' });
  });
  try {
    const args = { agent: 'sleeper', context_window: 'long_context' };
    const result = remote ? await federationReceiver.receive({ origin: { machineId: 'peer', machineName: 'Peer', agentId: 'sender', agentName: 'Sender' }, targetId: 'controller', deliveryId: 'evicted-context-call', cause: { rootId: 'root', depth: 0 }, tool: 'set_agent_context_window', args }) : await callTool('controller', 'set_agent_context_window', args);
    expect(evicted).toBe(true);
    if (retired) expect(result.isError).toBe(true);
    else expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(JSON.parse(await actual.readFile(primary, 'utf8'))[0].contextWindow).toBe('long_context');
    expect(agentConfig.peekCachedDurableConfigs(project).state).toBe('unloaded');
    expect(contextRuntime.spawn).not.toHaveBeenCalled(); expect(contextRuntime.kill).not.toHaveBeenCalled();
  } finally { writer.mockRestore(); }
});

it.each(['controller', 'grant'] as const)('MCP Context save refuses a %s retirement after staging the real primary (#4297)', async change => {
  const project = path.join(state.dir, 'project'), primary = path.join(project, '.clubhouse', 'agents.json');
  await actual.mkdir(path.dirname(primary), { recursive: true });
  await actual.writeFile(primary, JSON.stringify([{ id: 'sleeper', name: 'Sleeper', color: 'indigo', createdAt: '2026-12-03', orchestrator: 'copilot-cli', model: 'exact' }]));
  const before = await actual.readFile(primary, 'utf8'); let staged = false;
  spyOnAtomicFileWrites(fsp).mockImplementation(async (...args) => {
    if (String(args[0]).includes('.agents.json.tmp-')) {
      staged = true;
      if (change === 'controller') state.controller = 'replacement'; else state.grantsOff = true;
    }
  });
  const result = await federationReceiver.receive({ origin: { machineId: 'peer', machineName: 'Peer', agentId: 'sender', agentName: 'Sender' }, targetId: 'controller', deliveryId: 'retired-context', cause: { rootId: 'root', depth: 0 }, tool: 'set_agent_context_window', args: { agent: 'sleeper', context_window: 'long_context' } });
  expect(staged).toBe(true); expect(result.isError).toBe(true);
  expect(await actual.readFile(primary, 'utf8')).toBe(before);
  expect(contextRuntime.spawn).not.toHaveBeenCalled(); expect(contextRuntime.kill).not.toHaveBeenCalled();
});

it('MCP Context save refuses an unoffered tier before changing the sleeping target primary (#4297)', async () => {
  const project = path.join(state.dir, 'project'), primary = path.join(project, '.clubhouse', 'agents.json');
  await actual.mkdir(path.dirname(primary), { recursive: true });
  await actual.writeFile(primary, JSON.stringify([{ id: 'sleeper', name: 'Sleeper', color: 'indigo', createdAt: '2026-12-03', orchestrator: 'copilot-cli', model: 'exact' }]));
  const before = await actual.readFile(primary, 'utf8');
  const result = await callTool('controller', 'set_agent_context_window', { agent: 'sleeper', context_window: 'guessed-tier' });
  expect(result.isError).toBe(true);
  expect(await actual.readFile(primary, 'utf8')).toBe(before);
  expect(contextRuntime.spawn).not.toHaveBeenCalled();
});
