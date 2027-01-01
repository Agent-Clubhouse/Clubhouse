/**
 * End to end, as Mason asked for it: the Dispatcher adds a remote MCP server,
 * configures it, has the person sign in, restarts itself, and then both of its
 * conversations can use the server's tools while no other agent can.
 *
 * Real: the sign-in service and MCP server on 127.0.0.1 (OAuth 2.1, PKCE, dynamic
 * registration, Streamable HTTP), the remote MCP service and secret store, the
 * tool registry with its grant check and Ask first queue, the remote MCP tools,
 * restart_dispatcher, startDispatcherFresh, ChatAgentRuntime and tryStartChatAgent.
 * Made up: Electron, the provider CLI (a fake chat driver) and what launches it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatDriverSession, ChatDriverStartOptions } from '../../../shared/chat';
import type { GrantChange } from '../../../shared/agent-grant-changes';
import type { DurableAgentConfig } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators';
import type { SpawnAgentParams } from '../agent-system';

const CONTROLLER = 'dispatcher-controller';
const CHAT = 'dispatcher-chat';
const h = vi.hoisted(() => ({
  base: '', opened: [] as string[], browse: undefined as ((url: string) => Promise<unknown>) | undefined,
  safeStorage: {} as Record<string, unknown>, saved: {} as Record<string, GrantChange[]>, dispatcherSetUp: true,
  configs: {} as Record<string, Record<string, unknown>>,
  agents: {} as Record<string, Array<{ id: string; name: string; color: string; createdAt: string; parentAgentId?: string }>>,
  bumps: [] as string[],
}));

vi.mock('electron', () => ({
  get safeStorage() { return h.safeStorage; },
  app: { isPackaged: false, getPath: () => h.base, on: () => {} },
  shell: { openExternal: async (url: string) => { h.opened.push(url); void h.browse?.(url); } },
  powerMonitor: { on: () => {}, removeListener: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: () => {} }));
vi.mock('../../util/shell', async (importActual) => ({
  ...await importActual<typeof import('../../util/shell')>(),
  getShellEnvironment: vi.fn(() => ({ PATH: '/made-up/bin', HOME: '/made-up/home' })),
}));
// The app's own wiring, let through to the service on this computer.
vi.mock('./http', async (original) => {
  const real = await original<typeof import('./http')>();
  return { ...real, createRemoteHttp: () => real.createRemoteHttp({ allowLoopbackHttp: true }) };
});
vi.mock('./service', async (original) => {
  const real = await original<typeof import('./service')>();
  return { ...real, createRemoteMcpService: (deps: Parameters<typeof real.createRemoteMcpService>[0]) => real.createRemoteMcpService({ ...deps, allowLoopbackHttp: true }) };
});
// The real scheduler, with each busy-interval bump written down.
vi.mock('./poll-scheduler', async (original) => {
  const real = await original<typeof import('./poll-scheduler')>();
  return {
    ...real,
    createPollScheduler: (...args: Parameters<typeof real.createPollScheduler>) => {
      const scheduler = real.createPollScheduler(...args);
      return { ...scheduler, bump: (key: string) => { h.bumps.push(key); scheduler.bump(key); } };
    },
  };
});
vi.mock('./wake', () => ({ wakeForRemoteActivity: vi.fn(async () => 'delivered') }));
vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => (h.dispatcherSetUp ? 'dispatcher-controller' : null),
  getDispatcherChatAgentId: () => (h.dispatcherSetUp ? 'dispatcher-chat' : null),
  isDispatcherAgentId: (id: string) => id === 'dispatcher-controller',
  isDispatcherChatAgentId: (id: string) => id === 'dispatcher-chat',
  getDispatcherState: () => ({ config: { id: 'dispatcher-controller', name: 'Rosie' }, path: '/dispatcher', chatAgentId: 'dispatcher-chat', chatPath: '/dispatcher-chat' }),
  isDispatcherEnabled: () => true,
  prepareDispatcherSessionStart: vi.fn(async () => {}), defaultDispatcherOrchestrator: () => 'claude-code',
  wakeDispatcherController: vi.fn(async () => {}), dispatcherDisplayName: () => 'Dispatcher',
}));
vi.mock('../dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => true }));
vi.mock('../project-store', () => {
  const projects = [{ id: 'p1', name: 'alpha', displayName: 'Alpha', path: '/alpha' }];
  return { peekProjects: async () => projects, peekProjectsChecked: async () => ({ readable: true, projects }) };
});
vi.mock('../agent-config', () => ({
  peekDurableConfigs: async (folder: string) => h.agents[folder] ?? [],
  peekDurableConfigsChecked: async (folder: string) => ({ readable: true, agents: h.agents[folder] ?? [] }),
  getDurableConfig: vi.fn(async (folder: string, id: string) => h.configs[id] ?? h.agents[folder]?.find((agent) => agent.id === id) ?? null),
  touchSessionEntry: vi.fn(async () => {}), updateDurableConfig: vi.fn(async () => {}),
  updateSessionId: vi.fn(async () => {}), quarantineSession: vi.fn(async () => true),
}));
vi.mock('../agent-system', () => ({ spawnAgent: vi.fn(), killAgent: vi.fn(), isAgentRunning: vi.fn(), isAgentStarting: () => false, resolveOrchestrator: vi.fn() }));
vi.mock('../managed-agents', () => ({ managedAgents: vi.fn() }));
vi.mock('../managed-agents/delivery', () => ({ instructionsFileRel: vi.fn(), renderManagedInstructions: vi.fn(), resolveManagedSetup: vi.fn() }));
vi.mock('../orchestration-policy', () => ({ resolveOrchestrationPolicies: async () => new Map() }));
vi.mock('../app-event-sources', () => ({
  knownAgent: (id: string) => Object.values(h.agents).flat().find((agent) => agent.id === id), peekKnownAgentName: (id: string) => id, isKnownControllerHelper: () => false,
}));
vi.mock('../agent-grants-store', () => ({
  getAgentGrantChanges: (id: string) => (h.saved[id] ? { changes: h.saved[id] } : undefined),
  readAgentGrantChangesForDisplay: (id: string) => ({ state: 'ok', value: h.saved[id] ? { changes: h.saved[id] } : undefined }),
  getAgentGrantRevision: () => '0', listAgentsWithGrantChanges: () => Object.keys(h.saved),
}));
vi.mock('../annex-agent-calls', () => ({ remoteMachineOf: (): null => null }));
vi.mock('../dispatcher-federation', () => ({ remoteFederationController: (): undefined => undefined }));
vi.mock('../dispatcher-presence', () => ({ getDispatcherPresence: () => ({ remotes: [] as unknown[] }) }));
// What a chat start needs around it.
vi.mock('../chat-runtime-settings', () => ({ isChatEnabled: () => true, getSettings: () => ({}) }));
vi.mock('../agent-runtime/chat-transcript', () => ({
  appendChatEvent: vi.fn(async () => {}), readChatTranscript: vi.fn(async () => []), listChatSessions: vi.fn(async () => []),
}));
vi.mock('../config-pipeline', () => ({ snapshotFile: vi.fn(), restoreForAgent: vi.fn() }));
vi.mock('../clubhouse-mcp/bridge-server', () => ({
  waitReady: vi.fn(async () => 4321), NONCE_HEADER: 'X-Clubhouse-Nonce',
  agentEndpointUrl: (port: number, agentId: string) => `http://127.0.0.1:${port}/mcp/${agentId}`,
  getCurrentAgentConnection: vi.fn(() => null),
}));
vi.mock('../clubhouse-mcp/injection', () => ({
  injectClubhouseMcp: vi.fn(async () => {}), buildClubhouseMcpDef: vi.fn(() => ({ command: 'made-up' })),
  CLUBHOUSE_NONCE_ENV: 'CLUBHOUSE_HOOK_NONCE', isInjectedClubhouseBridge: vi.fn(() => false), isClubhouseMcpEntry: vi.fn(() => false),
}));
vi.mock('../agent-mcp-servers', () => ({ resolveAgentMcpServers: vi.fn(async () => ({})) }));
vi.mock('../agent-exit-broadcast', () => ({ broadcastAgentExit: vi.fn() }));
vi.mock('../pty-manager', () => ({ isRunning: () => false }));
vi.mock('../annex-permission-queue', () => ({ createPermission: vi.fn(), resolvePermission: vi.fn() }));
vi.mock('../clubhouse-mcp/tools/dispatcher-delivery', () => ({ holdDispatcherDeliveries: async (_id: string, fn: () => Promise<unknown>) => fn() }));

import { asyncOnlySafeStorage, fakeKeychain } from '../../telemetry/__test-utils__/fake-safe-storage';
import * as agentSystem from '../agent-system';
import { agentRegistry } from '../agent-registry';
import { clearChatRuntimes, getAgentRuntime } from '../agent-runtime';
import { clearChatDrivers, registerChatDriver } from '../agent-runtime/chat-drivers';
import { clearDriverHealth } from '../agent-runtime/chat-driver-health';
import { tryStartChatAgent } from '../agent-runtime/chat-spawn';
import { FakeChatDriver, type FakeChatDriverSession } from '../agent-runtime/fake-chat-driver';
import { isChatAgent } from '../agent-runtime/registry';
import { bindingManager } from '../clubhouse-mcp/binding-manager';
import { setDispatcherAgent, setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../clubhouse-mcp/dispatcher-gate';
import { setMcpCaller, _resetMcpCallGateForTesting } from '../clubhouse-mcp/mcp-call-gate';
import { callTool, getScopedToolList, refusalReasonOf, _resetForTesting } from '../clubhouse-mcp/tool-registry';
import { _resetDispatcherDeliveryHoldForTesting } from '../clubhouse-mcp/tools/dispatcher-delivery-hold';
import { registerDispatcherRestartTools, whenScheduledDispatcherRestartSettles, _resetDispatcherRestartToolForTesting } from '../clubhouse-mcp/tools/dispatcher-restart-tools';
import { registerRemoteMcpTools } from '../clubhouse-mcp/tools/remote-mcp-tools';
import { getDispatcherMemoryPath } from '../dispatcher/dispatcher-paths';
import { _resetDispatcherRequestsForTesting } from '../dispatcher/dispatcher-requests';
import { _resetDurableRestartForTesting } from '../dispatcher/dispatcher-restart-agent';
import { listGrantRequests, takeGrantRequest, _resetGrantRequestsForTesting } from '../grant-requests';
import { whenSessionCapturesSettled } from '../session-capture-barrier';
import { remoteMcpService } from './index';
import { startMockService, type MockService } from './__test-utils__/mock-service';
import { createSecretStore } from './secrets';

const LIST = 'list_remote_mcp_servers';
const CONFIGURE = 'configure_remote_mcp_server';
const SIGN_IN = 'start_remote_mcp_sign_in';
const RESTART = 'restart_dispatcher';
const READ_TOOL = 'remote__Tracker__list_unread';
const SEND_TOOL = 'remote__Tracker__send';
const WAKE = { enabled: true, idleMinutes: 5, burstSeconds: 20, check: { mode: 'tool', tool: 'list_unread', args: { limit: 5 }, field: 'unreadCount' } };

type Result = Awaited<ReturnType<typeof callTool>>;
const textOf = (result: Result): string => (result.content[0]?.type === 'text' ? result.content[0].text : '');
const json = (result: Result) => JSON.parse(textOf(result));
const names = (agentId: string): string[] => getScopedToolList(agentId).map(({ name }) => name);
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
const provider = { id: 'claude-code', conventions: { mcpConfigFile: '.mcp.json' }, getBinaryPath: () => '/made-up/claude' } as unknown as OrchestratorProvider;

function expectNoSecrets(text: string): void {
  expect(text).not.toMatch(/access-[0-9a-f]{8}|refresh-[0-9a-f]{8}/);
  expect(text).not.toMatch(/code_challenge|code_verifier|accessToken|refreshToken|access_token|refresh_token|clientSecret|client_id|state=|code=/);
}

/** The provider CLI: sessions confirm their exit, as the shipped drivers do. */
class RestartDriver extends FakeChatDriver {
  override async start(opts: ChatDriverStartOptions): Promise<ChatDriverSession> {
    const session = await super.start(opts) as FakeChatDriverSession;
    return Object.assign(session, {
      stopForRestart: async () => { await session.close(); return { exitConfirmed: true }; },
      hasExited: () => session.closed,
    });
  }
  sessionsOf(agentId: string): FakeChatDriverSession[] { return this.sessions.filter((session) => session.startOptions?.agentId === agentId); }
}

let driver: RestartDriver;
let mock: MockService;
const FOLDERS: Record<string, string> = { builder: '/alpha', scribe: '/alpha', [CONTROLLER]: '/dispatcher', [CHAT]: '/dispatcher-chat' };

/** What AgentLaunch does with a chat start. */
async function launch(params: SpawnAgentParams): Promise<void> {
  const { agentId, projectPath, cwd, resume, strictResume, sessionId, beforeCreate, prepareRestartCandidate } = params;
  // AgentLaunch tracks the agent before its process starts.
  if (!agentRegistry.get(agentId)) agentRegistry.register(agentId, { projectPath: FOLDERS[agentId], orchestrator: 'claude-code', runtime: 'chat', nonce: agentId });
  const result = await tryStartChatAgent({
    agentId, projectPath, cwd, kind: 'durable', permissionMode: 'auto', resume, strictResume, sessionId, beforeCreate, prepareRestartCandidate,
  }, provider, undefined, h.configs[agentId] as unknown as DurableAgentConfig);
  if (result !== 'chat') throw new Error(`Chat start ended as ${result}`);
}

/** As the bridge does when an agent's process connects. */
function connectCallers(): void {
  for (const id of ['builder', CONTROLLER, CHAT]) setMcpCaller(id, FOLDERS[id], {});
  setMcpCaller('scribe', FOLDERS.scribe, { parentAgentId: CONTROLLER, scribe: true });
  setDispatcherAgent(CONTROLLER, true);
  setDispatcherChatAgent(CHAT, true);
}

/** A first call: nothing happens but a request, whose text the person reads. */
async function asked(agentId: string, tool: string, args: Record<string, unknown>, action: string): Promise<{ id: string; card: string }> {
  const result = await callTool(agentId, tool, args);
  expect(refusalReasonOf(result), textOf(result)).toBe('ask_first');
  expect(textOf(result)).toContain('needs the user\'s approval');
  const requests = listGrantRequests();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ kind: 'call', agentId, toolName: tool, actions: [action] });
  return { id: requests[0].requestId, card: requests[0].detail! };
}

beforeAll(() => { h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-mcp-e2e-restart-')); });
afterAll(async () => { await _resetDispatcherRequestsForTesting(); fs.rmSync(h.base, { recursive: true, force: true }); });

beforeEach(async () => {
  Object.assign(h, { opened: [], browse: undefined, saved: {}, dispatcherSetUp: true, bumps: [], safeStorage: asyncOnlySafeStorage(fakeKeychain()) });
  const agent = (id: string, name: string, extra = {}) => ({ id, name, color: 'indigo', createdAt: 'now', ...extra });
  h.agents = { '/alpha': [agent('builder', 'Builder'), agent('scribe', 'Notes', { parentAgentId: CONTROLLER })], '/dispatcher-chat': [agent(CHAT, 'Chat')] };
  h.configs = Object.fromEntries([CONTROLLER, CHAT, 'builder'].map((id) => [id, { id, name: id, color: 'blue', createdAt: '', orchestrator: 'claude-code', lastSessionId: `saved-${id}` }]));

  _resetForTesting(); _resetGrantRequestsForTesting(); _resetMcpCallGateForTesting(); _resetDispatcherGateForTesting(); bindingManager._resetForTesting();
  clearChatDrivers(); clearChatRuntimes(); clearDriverHealth();
  _resetDurableRestartForTesting(); _resetDispatcherDeliveryHoldForTesting(); _resetDispatcherRestartToolForTesting();
  await _resetDispatcherRequestsForTesting();
  registerRemoteMcpTools();
  registerDispatcherRestartTools();

  driver = new RestartDriver();
  registerChatDriver(driver);
  vi.mocked(agentSystem.isAgentRunning).mockImplementation(isChatAgent);
  vi.mocked(agentSystem.spawnAgent).mockImplementation(launch);
  vi.mocked(agentSystem.killAgent).mockImplementation(async (agentId, _dir, _provider, _trigger, opts) => {
    opts?.beforeStop?.();
    if (!(await getAgentRuntime(agentId)?.stopForRestart?.())?.exitConfirmed) throw new Error('Exit not confirmed');
  });

  agentRegistry.register('scribe', { projectPath: FOLDERS.scribe, orchestrator: 'claude-code', runtime: 'chat', nonce: 'scribe' });
  connectCallers();
  // The Dispatcher's two conversations, and work it handed to another agent, all running.
  for (const agentId of [CONTROLLER, CHAT, 'builder']) await launch({ agentId, projectPath: h.base, cwd: h.base, kind: 'durable' } as SpawnAgentParams);
  mock = await startMockService();
});

afterEach(async () => {
  await whenScheduledDispatcherRestartSettles();
  for (const id of [CONTROLLER, CHAT, 'builder']) await getAgentRuntime(id)?.stop();
  await whenSessionCapturesSettled();
  for (const id of [CONTROLLER, CHAT, 'builder', 'scribe']) {
    await remoteMcpService().forgetAgent(id);
    agentRegistry.untrack(id);
  }
  _resetDurableRestartForTesting();
  _resetDispatcherRestartToolForTesting();
  await mock.close();
});

describe('who may restart the Dispatcher', () => {
  it('offers restart_dispatcher to the controller alone, and refuses everyone else even with a saved Allow', async () => {
    expect(names(CONTROLLER)).toContain(RESTART);
    for (const other of [CHAT, 'builder', 'scribe']) {
      expect(names(other), other).not.toContain(RESTART);
      h.saved = { [other]: [{ action: 'dispatcher.restart', target: { kind: 'app' }, mode: 'allow' }] };
      const result = await callTool(other, RESTART, {});
      expect(result.isError, other).toBe(true);
      expect(textOf(result)).not.toContain('scheduled');
    }
    await flush();
    expect(listGrantRequests()).toEqual([]);
    expect(driver.sessionsOf(CONTROLLER)).toHaveLength(1);
  });

  it('refuses before asking when the Dispatcher is not set up, and follows the person’s Off', async () => {
    h.dispatcherSetUp = false;
    const unset = await callTool(CONTROLLER, RESTART, {});
    expect(unset.isError).toBe(true);
    expect(textOf(unset)).toContain('not set up');
    expect(listGrantRequests()).toEqual([]);
    h.dispatcherSetUp = true;
    h.saved = { [CONTROLLER]: [{ action: 'dispatcher.restart', target: { kind: 'app' }, mode: 'off' }] };
    expect(refusalReasonOf(await callTool(CONTROLLER, RESTART, {}))).toBe('no_grant');
    expect(listGrantRequests()).toEqual([]);
    await flush();
    expect(driver.sessionsOf(CONTROLLER)).toHaveLength(1);
  });
});

describe('add, configure, sign in, restart, use', () => {
  it('runs all five steps end to end', async () => {
    const memory = getDispatcherMemoryPath();
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(memory, 'Mason prefers short answers.\n');

    // 1. Add: asked first, then saved on the controller.
    const addArgs = { name: 'Tracker', url: mock.url };
    const add = await asked(CONTROLLER, CONFIGURE, addArgs, 'remote_mcp.manage');
    expect(add.card).toContain('Add remote MCP server');
    expect(add.card).toContain('Agent: Dispatcher');
    expect(add.card).toContain(`Address: ${mock.url}`);
    expect(await remoteMcpService().list(CONTROLLER)).toEqual([]);
    takeGrantRequest(add.id, true);
    const added = json(await callTool(CONTROLLER, CONFIGURE, addArgs));
    expect(added).toMatchObject({ saved: true, agent: { id: CONTROLLER, name: 'Dispatcher' }, server: { name: 'Tracker', readOnly: true, signedIn: false } });
    const server_id = added.server.id as string;
    expect(await remoteMcpService().list(CHAT)).toEqual([]);

    // 2. Configure: all tools, wake polling on in tool mode, scopes, all on the card.
    const configureArgs = { server_id, read_only: false, scopes: ['read'], wake: WAKE };
    const configure = await asked(CONTROLLER, CONFIGURE, configureArgs, 'remote_mcp.manage');
    expect(configure.card).toContain('Update remote MCP server');
    expect(configure.card).toContain('Tools: All tools (agent can send or modify without prompting) (was: Read-only tools only)');
    expect(configure.card).toContain('Scopes: read (was: none set');
    expect(configure.card).toContain('Wake for new activity: On, every 5 min when quiet and 20 s after activity, by checking the tool or event "list_unread" with arguments {"limit":5}');
    takeGrantRequest(configure.id, true);
    expect(json(await callTool(CONTROLLER, CONFIGURE, configureArgs)).server).toMatchObject({ id: server_id, readOnly: false, scopes: ['read'], wake: WAKE, signedIn: false });

    // 3. Sign in: asked first, the browser opens the real page, the person finishes it.
    const signIn = await asked(CONTROLLER, SIGN_IN, { server_id }, 'remote_mcp.manage');
    expect(signIn.card).toContain('Scopes: read');
    expect(signIn.card).toContain('Wake for new activity: On, every 5 min');
    expect(signIn.card).toContain('The checks for new activity start as soon as you finish signing in.');
    expect(signIn.card).toContain('No tokens are given to the agent.');
    expect(h.opened).toEqual([]);
    takeGrantRequest(signIn.id, true);
    const started = await callTool(CONTROLLER, SIGN_IN, { server_id });
    expect(json(started)).toMatchObject({ started: true, server: { signingIn: true } });
    expectNoSecrets(textOf(started));
    expect(h.opened).toHaveLength(1);
    const page = new URL(h.opened[0]);
    expect(page.origin + page.pathname).toBe(`${mock.base}/oauth/authorize`);
    expect([page.searchParams.get('code_challenge_method'), page.searchParams.get('resource'), page.searchParams.get('scope')]).toEqual(['S256', mock.url, 'read']);
    // The browser follows the page back to the loopback listener over real HTTP.
    expect(await mock.browse(h.opened[0])).toBe(200);
    await vi.waitFor(async () => expect(json(await callTool(CONTROLLER, LIST, {})).servers[0]).toMatchObject({ signedIn: true, signingIn: false }), { timeout: 5_000 });
    const listed = await callTool(CONTROLLER, LIST, {});
    expect(json(listed).servers[0]).toMatchObject({ id: server_id, status: 'connected', signedIn: true, readOnly: false, toolCount: 3, allowedToolCount: 3 });
    expectNoSecrets(textOf(listed));
    const secret = await createSecretStore(() => path.join(h.base, 'remote-mcp', 'sign-ins')).read(CONTROLLER, server_id);
    expect(secret?.tokens).toMatchObject({ accessToken: expect.stringMatching(/^access-/), refreshToken: expect.stringMatching(/^refresh-/) });
    expect(mock.to('/oauth/register')).toHaveLength(1);
    // Wake polling started with the sign-in: its check called the tool.
    await vi.waitFor(() => expect(mock.rpc('tools/call').some((r) => (r.json?.params as { name?: string })?.name === 'list_unread')).toBe(true), { timeout: 5_000 });

    // 4. Restart: asked first with all three guarantees, answered before the process stops.
    const restart = await asked(CONTROLLER, RESTART, { reason: 'Load the Tracker tools' }, 'dispatcher.restart');
    expect(restart.card).toBe(['Restart the Dispatcher', 'Saved chat and memory stay.', 'Active work handed to other agents keeps running.',
      'Queued messages continue if the restart finishes within 30 minutes.',
      'Work already under way may have an unknown outcome and will not be repeated automatically. Pending approvals are withdrawn.'].join('\n'));
    // The reason is shown once, as the call's reason.
    expect(listGrantRequests()[0]).toMatchObject({ reason: 'Load the Tracker tools' });
    expect(restart.card.match(/Load the Tracker tools/g) ?? []).toHaveLength(0);
    const [oldController, oldChat] = [getAgentRuntime(CONTROLLER), getAgentRuntime(CHAT)];
    const builderRuntime = getAgentRuntime('builder');
    takeGrantRequest(restart.id, true);
    const answer = await callTool(CONTROLLER, RESTART, { reason: 'Load the Tracker tools' });
    expect(answer.isError).toBeFalsy();
    expect(json(answer)).toMatchObject({ status: 'scheduled' });
    // The calling process is still there to send its answer.
    expect(driver.sessionsOf(CONTROLLER)).toHaveLength(1);
    expect(driver.sessionsOf(CONTROLLER)[0].closed).toBe(false);
    expect(getAgentRuntime(CONTROLLER)).toBe(oldController);
    // A repeat while it is under way is refused, without asking.
    const again = await callTool(CONTROLLER, RESTART, {});
    expect(again.isError).toBe(true);
    expect(listGrantRequests()).toEqual([]);

    await whenScheduledDispatcherRestartSettles();
    expect(driver.sessionsOf(CONTROLLER)).toHaveLength(2);
    expect(driver.sessionsOf(CONTROLLER)[0].closed).toBe(true);
    expect(driver.sessionsOf(CHAT)).toHaveLength(2);
    expect(getAgentRuntime(CONTROLLER)).not.toBe(oldController);
    expect(getAgentRuntime(CHAT)).not.toBe(oldChat);
    // Saved chat resumed, memory untouched, handed-off work never stopped.
    expect(driver.sessionsOf(CHAT)[1].startOptions?.resumeNativeSessionId).toBe('saved-dispatcher-chat');
    expect(fs.readFileSync(memory, 'utf8')).toBe('Mason prefers short answers.\n');
    expect(getAgentRuntime('builder')).toBe(builderRuntime);
    expect(driver.sessionsOf('builder')).toHaveLength(1);
    expect(driver.sessionsOf('builder')[0].closed).toBe(false);
    // The new processes connect to the bridge, as the app's do on start.
    connectCallers();
    // The Dispatcher came back and repeated its call: refused, nothing restarts.
    expect(textOf(await callTool(CONTROLLER, RESTART, {}))).toContain('restarted moments ago');
    await flush();
    expect(driver.sessionsOf(CONTROLLER)).toHaveLength(2);

    // 5. After the restart: both conversations list and call the tool; nobody else can.
    for (const caller of [CONTROLLER, CHAT]) {
      expect(names(caller).filter((name) => name.startsWith('remote__')).sort(), caller).toEqual([READ_TOOL, SEND_TOOL, 'remote__Tracker__whoami'].sort());
      const result = await callTool(caller, READ_TOOL, { limit: 5 });
      expect(result.isError, caller).toBeFalsy();
      expect(textOf(result)).toContain('unreadCount');
      expectNoSecrets(textOf(result));
      expect(json(await callTool(caller, LIST, {})).servers[0]).toMatchObject({ id: server_id, signedIn: true });
    }
    const bumpsBefore = h.bumps.length;
    const sent = await callTool(CHAT, SEND_TOOL, {});
    expect(sent.isError).toBeFalsy();
    expectNoSecrets(textOf(sent));
    expect(h.bumps.slice(bumpsBefore).some((key) => key.includes(CONTROLLER) && key.includes(server_id))).toBe(true);

    for (const other of ['builder', 'scribe']) {
      expect(names(other).filter((name) => name.startsWith('remote__')), other).toEqual([]);
      expect(names(other)).not.toContain(RESTART);
      for (const tool of [READ_TOOL, SEND_TOOL, RESTART]) {
        const result = await callTool(other, tool, {});
        expect(result.isError, `${other} ${tool}`).toBe(true);
        expect(textOf(result)).not.toContain('unreadCount');
      }
      expect((await callTool(other, LIST, { agent: CONTROLLER })).isError, other).toBe(true);
    }
    expect(listGrantRequests()).toEqual([]);
    await flush();
    expect(driver.sessionsOf(CONTROLLER)).toHaveLength(2);
  });
});
