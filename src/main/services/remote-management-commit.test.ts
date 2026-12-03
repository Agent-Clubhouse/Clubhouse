/** Actual receiver -> tool registry -> appearance handler -> native project writer.
 * Network identity and granted local authority are controlled fixtures; no CLI,
 * socket, approval response or runtime is started. */
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '', controller: 'sender', paused: false }));
vi.mock('fs/promises', async original => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename) };
});
vi.mock('./base-dir', () => ({ getBaseDirPath: () => state.dir }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => 'controller', isDispatcherEnabled: () => true, onDispatcherChanged: () => () => {},
  getDispatcherPath: () => state.dir, getDispatcherChatPath: () => state.dir,
  isDispatcherPath: (value: string) => value === state.dir, isDispatcherAgentId: (id: string) => id === 'controller',
}));
vi.mock('./clubhouse-mcp/dispatcher-gate', async original => ({
  ...await original<typeof import('./clubhouse-mcp/dispatcher-gate')>(), isDispatcherAgent: (id: string) => id === 'controller',
}));
vi.mock('./clubhouse-mcp/mcp-call-gate', async original => ({
  ...await original<typeof import('./clubhouse-mcp/mcp-call-gate')>(), mcpCallAccess: () => 'open',
}));
vi.mock('./clubhouse-mcp/grant-check', async original => ({
  ...await original<typeof import('./clubhouse-mcp/grant-check')>(), checkToolGrant: () => ({ ok: true }),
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
import { federationReceiver } from './dispatcher-federation-receiver';
import { agentRegistry } from './agent-registry';
import { _resetForTesting, callTool } from './clubhouse-mcp/tool-registry';
import { registerAppearanceTools } from './clubhouse-mcp/tools/appearance-tools';
const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
let store: string;
beforeEach(async () => {
  state.dir = await actual.mkdtemp(path.join(os.tmpdir(), 'remote-commit-'));
  state.controller = 'sender'; state.paused = false;
  store = path.join(state.dir, 'projects.json');
  await actual.writeFile(store, JSON.stringify({ version: 1, projects: [{ id: 'p', name: 'Original', path: path.join(state.dir, 'project') }] }));
  vi.mocked(fsp.writeFile).mockImplementation(actual.writeFile); vi.mocked(fsp.rename).mockImplementation(actual.rename);
  vi.clearAllMocks(); _resetForTesting(); registerAppearanceTools();
  agentRegistry.register('controller', { projectPath: state.dir, runtime: 'chat', orchestrator: 'claude-code', nonce: 'original' });
});
afterEach(async () => { agentRegistry.untrack('controller'); await actual.rm(state.dir, { recursive: true, force: true }); });
it.each(['controller', 'pause'] as const)('refuses a %s change after the real handler staged projects.json', async change => {
  const before = await actual.readFile(store, 'utf8');
  let staged = false;
  vi.mocked(fsp.writeFile).mockImplementation(async (...args) => {
    await actual.writeFile(...args);
    if (path.basename(String(args[0])).startsWith('projects.json.tmp.')) {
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
  expect(fsp.rename).not.toHaveBeenCalled();
  expect(await actual.readFile(store, 'utf8')).toBe(before);
  // The same local handler still works: a revoked remote scope never becomes a local cap.
  expect((await callTool('controller', 'update_project', { project: 'p', display_name: 'Local' })).isError).not.toBe(true);
  expect(JSON.parse(await actual.readFile(store, 'utf8')).projects[0].displayName).toBe('Local');
});
