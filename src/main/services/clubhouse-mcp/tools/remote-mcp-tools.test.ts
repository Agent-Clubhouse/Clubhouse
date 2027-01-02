/**
 * The tools that manage remote MCP servers, through the real registry, grant
 * check, Ask first queue, agent lookup and remote MCP service, against a real
 * sign-in service on this computer. Only Electron and what starts agents is replaced.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrantChange } from '../../../../shared/agent-grant-changes';

const CONTROLLER = 'dispatcher-controller';
const CHAT = 'dispatcher-chat';
const app = vi.hoisted(() => ({
  folder: '', opened: [] as string[], browse: undefined as ((url: string) => Promise<unknown>) | undefined, openFails: false,
  safeStorage: {} as Record<string, unknown>, loopback: true, saved: {} as Record<string, GrantChange[]>,
  agents: {} as Record<string, Array<{ id: string; name: string; color: string; createdAt: string; parentAgentId?: string }>>,
}));

vi.mock('electron', () => ({
  get safeStorage() { return app.safeStorage; },
  app: { isPackaged: false, getPath: () => app.folder, on: () => {} },
  shell: { openExternal: async (url: string) => {
    if (app.openFails) throw new Error('no browser');
    app.opened.push(url);
    void app.browse?.(url);
  } },
  powerMonitor: { on: () => {}, removeListener: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: () => {} }));
// The app's own wiring, let through to a server on this computer unless a test says otherwise.
vi.mock('../../remote-mcp/http', async (original) => {
  const real = await original<typeof import('../../remote-mcp/http')>();
  const open = real.createRemoteHttp({ allowLoopbackHttp: true });
  const closed = real.createRemoteHttp();
  return { ...real, createRemoteHttp: () => (request: Parameters<typeof open>[0]) => (app.loopback ? open : closed)(request) };
});
vi.mock('../../remote-mcp/service', async (original) => {
  const real = await original<typeof import('../../remote-mcp/service')>();
  // Settings are checked as in the app; only http on this computer is let through.
  return { ...real, createRemoteMcpService: (deps: Parameters<typeof real.createRemoteMcpService>[0]) => real.createRemoteMcpService({ ...deps, allowLoopbackHttp: true }) };
});
vi.mock('../../dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => 'dispatcher-controller',
  getDispatcherChatAgentId: () => 'dispatcher-chat',
  isDispatcherAgentId: (id: string) => id === 'dispatcher-controller',
  isDispatcherChatAgentId: (id: string) => id === 'dispatcher-chat',
  getDispatcherState: () => ({ config: { id: 'dispatcher-controller', name: 'Rosie' }, path: '/dispatcher', chatAgentId: 'dispatcher-chat', chatPath: '/dispatcher-chat' }),
}));
vi.mock('../../project-store', () => {
  const projects = [{ id: 'p1', name: 'alpha', displayName: 'Alpha', path: '/alpha' }, { id: 'p2', name: 'beta', path: '/beta' }];
  return { peekProjects: async () => projects, peekProjectsChecked: async () => ({ readable: true, projects }) };
});
vi.mock('../../agent-config', () => ({
  peekDurableConfigs: async (folder: string) => app.agents[folder] ?? [],
  peekDurableConfigsChecked: async (folder: string) => ({ readable: true, agents: app.agents[folder] ?? [] }),
  getDurableConfig: async (folder: string, id: string) => app.agents[folder]?.find((agent) => agent.id === id) ?? null,
}));
vi.mock('../../agent-system', () => ({ resolveOrchestrator: vi.fn(), isAgentRunning: () => true }));
vi.mock('../../managed-agents', () => ({ managedAgents: vi.fn() }));
vi.mock('../../managed-agents/delivery', () => ({ instructionsFileRel: vi.fn(), renderManagedInstructions: vi.fn(), resolveManagedSetup: vi.fn() }));
vi.mock('../../orchestration-policy', () => ({ resolveOrchestrationPolicies: async () => new Map() }));
vi.mock('../../app-event-sources', () => ({
  knownAgent: (id: string) => Object.values(app.agents).flat().find((agent) => agent.id === id), peekKnownAgentName: (id: string) => id, isKnownControllerHelper: () => false,
}));
vi.mock('../../agent-grants-store', () => ({
  getAgentGrantChanges: (id: string) => (app.saved[id] ? { changes: app.saved[id] } : undefined),
  readAgentGrantChangesForDisplay: (id: string) => ({ state: 'ok', value: app.saved[id] ? { changes: app.saved[id] } : undefined }),
  getAgentGrantRevision: () => '0', listAgentsWithGrantChanges: () => Object.keys(app.saved),
}));
vi.mock('../../annex-agent-calls', () => ({ remoteMachineOf: (): null => null }));
vi.mock('../../dispatcher-federation', () => ({ remoteFederationController: (): undefined => undefined }));
vi.mock('../../dispatcher-presence', () => ({ getDispatcherPresence: () => ({ remotes: [] as unknown[] }) }));
vi.mock('../../dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => true }));
vi.mock('../../remote-mcp/wake', () => ({ wakeForRemoteActivity: vi.fn(async () => 'delivered') }));

import type { RemoteMcpServerInput } from '../../../../shared/remote-mcp';
import { defaultRemoteMcpInput } from '../../../../shared/remote-mcp';
import { asyncOnlySafeStorage, fakeKeychain } from '../../../telemetry/__test-utils__/fake-safe-storage';
import { agentRegistry } from '../../agent-registry';
import { listGrantRequests, takeGrantRequest, _resetGrantRequestsForTesting } from '../../grant-requests';
import { remoteMcpService } from '../../remote-mcp';
import { startMockService, type MockService } from '../../remote-mcp/__test-utils__/mock-service';
import { bindingManager } from '../binding-manager';
import { setDispatcherAgent, setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { setMcpCaller, setMcpCallerQuick, _resetMcpCallGateForTesting } from '../mcp-call-gate';
import * as argTargets from '../arg-targets';
import { callTool, getScopedToolList, refusalReasonOf, _resetForTesting } from '../tool-registry';
import { registerRemoteMcpTools } from './remote-mcp-tools';

const LIST = 'list_remote_mcp_servers';
const CONFIGURE = 'configure_remote_mcp_server';
const DISCONNECT = 'disconnect_remote_mcp_server';
const SIGN_IN = 'start_remote_mcp_sign_in';
const MANAGE = [CONFIGURE, DISCONNECT, SIGN_IN];
const NO_SCOPES = 'Scopes: none set, so the service’s own suggestion is used';
const URL_A = 'https://tracker.example/api/mcp/1';

let mock: MockService;
type Result = Awaited<ReturnType<typeof callTool>>;
const service = () => remoteMcpService();
const textOf = (result: Result): string => (result.content[0]?.type === 'text' ? result.content[0].text : '');
const json = (result: Result) => JSON.parse(textOf(result));
const names = (agentId: string): string[] => getScopedToolList(agentId).map(({ name }) => name);
const input = (change: Partial<RemoteMcpServerInput> = {}): RemoteMcpServerInput => ({ ...defaultRemoteMcpInput(), name: 'Tracker', url: URL_A, ...change });
const add = async (agentId: string, change: Partial<RemoteMcpServerInput> = {}): Promise<string> => (await service().save(agentId, null, input(change))).id;
/** Signed in, as the person did it in settings. */
async function connect(agentId: string, change: Partial<RemoteMcpServerInput> = {}): Promise<string> {
  const id = await add(agentId, { url: mock.url, ...change });
  app.browse = (url) => mock.browse(url);
  expect(await service().signIn(agentId, id)).toMatchObject({ status: 'connected' });
  app.browse = undefined;
  app.opened = [];
  return id;
}

/** A first call: nothing happens but a request, whose text the person reads. */
async function asked(agentId: string, tool: string, args: Record<string, unknown>): Promise<{ id: string; card: string }> {
  const result = await callTool(agentId, tool, args);
  expect(textOf(result)).toContain('needs the user\'s approval');
  expect(refusalReasonOf(result)).toBe('ask_first');
  const [request] = listGrantRequests();
  expect(request).toMatchObject({ kind: 'call', agentId, toolName: tool, actions: ['remote_mcp.manage'] });
  return { id: request.requestId, card: request.detail! };
}
/** Asked, allowed by the person, then called again. */
async function approved(agentId: string, tool: string, args: Record<string, unknown>): Promise<Result> {
  takeGrantRequest((await asked(agentId, tool, args)).id, true);
  return callTool(agentId, tool, args);
}
/** Every secret the mock service handed out, and what protects the sign-in. */
function expectNoSecrets(text: string): void {
  expect(text).not.toMatch(/access-[0-9a-f]{8}|refresh-[0-9a-f]{8}/);
  expect(text).not.toMatch(/code_challenge|code_verifier|accessToken|refreshToken|clientSecret|client_id|state=/);
}

beforeAll(() => { app.folder = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-mcp-tools-')); });
afterAll(() => { fs.rmSync(app.folder, { recursive: true, force: true }); });

beforeEach(async () => {
  Object.assign(app, { opened: [], browse: undefined, openFails: false, loopback: true, saved: {}, safeStorage: asyncOnlySafeStorage(fakeKeychain()) });
  const agent = (id: string, name: string, extra = {}) => ({ id, name, color: 'indigo', createdAt: 'now', ...extra });
  app.agents = {
    '/alpha': [agent('builder', 'Builder'), agent('twin-a', 'Twin'), agent('scribe', 'Notes', { parentAgentId: CONTROLLER })],
    '/beta': [agent('writer', 'Writer'), agent('twin-b', 'Twin')],
    '/dispatcher-chat': [agent(CHAT, 'Chat')],
  };
  _resetForTesting(); _resetGrantRequestsForTesting(); _resetMcpCallGateForTesting(); _resetDispatcherGateForTesting(); bindingManager._resetForTesting();
  registerRemoteMcpTools();
  const running = (agentId: string, projectPath: string) => agentRegistry.register(agentId, { projectPath, orchestrator: 'claude-code', runtime: 'chat', nonce: agentId });
  running('builder', '/alpha'); running('writer', '/beta'); running('scribe', '/alpha'); running('quick', '/alpha'); running(CONTROLLER, '/dispatcher'); running(CHAT, '/dispatcher-chat');
  for (const [id, folder] of [['builder', '/alpha'], ['writer', '/beta'], [CONTROLLER, '/dispatcher'], [CHAT, '/dispatcher-chat']]) setMcpCaller(id, folder, {});
  setMcpCaller('scribe', '/alpha', { parentAgentId: CONTROLLER, scribe: true });
  setMcpCallerQuick('quick', '/alpha');
  setDispatcherAgent(CONTROLLER, true);
  setDispatcherChatAgent(CHAT, true);
  mock = await startMockService();
});
afterEach(async () => {
  for (const id of [CONTROLLER, CHAT, 'builder', 'writer', 'scribe', 'quick', 'twin-a', 'twin-b']) {
    await service().forgetAgent(id);
    agentRegistry.untrack(id);
  }
  await mock.close();
});

describe('who is offered the tools', () => {
  it('offers changes to agents and the controller, and only reading to the chat and a Scribe', () => {
    for (const id of ['builder', CONTROLLER]) expect(names(id).sort()).toEqual([LIST, ...MANAGE].sort());
    for (const id of [CHAT, 'scribe']) expect(names(id)).toEqual([LIST]);
  });

  it.each([CHAT, 'scribe'])('refuses %s every change, from a stale tool list and with a saved Allow', async (caller) => {
    app.saved = { [caller]: [{ action: 'remote_mcp.manage', target: { kind: 'any' }, mode: 'allow' }] };
    const id = await connect(CONTROLLER);
    for (const tool of MANAGE) {
      const result = await callTool(caller, tool, { agent: CONTROLLER, server_id: id, name: 'Changed' });
      expect(result.isError, tool).toBe(true);
    }
    expect(listGrantRequests()).toEqual([]);
    expect(await service().list(CONTROLLER)).toMatchObject([{ id, name: 'Tracker', status: 'connected' }]);
    expect(app.opened).toEqual([]);
  });
});

describe('list_remote_mcp_servers', () => {
  it('shows an agent its own servers, with nothing secret', async () => {
    const id = await connect('builder', { toolAccess: 'read', scopes: 'read write' });
    const result = await callTool('builder', LIST, {});
    expect(json(result)).toEqual({
      agent: { id: 'builder', name: 'Builder in Alpha' },
      servers: [{
        id, name: 'Tracker', url: mock.url, status: 'connected', signedIn: true, needsReconnect: false, signingIn: false,
        readOnly: true, toolCount: 3, allowedToolCount: 2, scopes: ['read', 'write'], wake: defaultRemoteMcpInput().wake,
      }],
    });
    expectNoSecrets(textOf(result));
  });

  it('shows the controller’s servers to the controller and to its chat, by any name for it', async () => {
    const id = await connect(CONTROLLER);
    for (const [caller, args] of [[CONTROLLER, {}], [CONTROLLER, { agent: CHAT }], [CHAT, {}], [CHAT, { agent: CONTROLLER }], [CHAT, { agent: 'Rosie' }]] as const) {
      const result = await callTool(caller, LIST, args);
      expect(json(result), JSON.stringify([caller, args])).toMatchObject({ agent: { id: CONTROLLER, name: 'Dispatcher' }, servers: [{ id, status: 'connected' }] });
      expectNoSecrets(textOf(result));
    }
  });

  it('lets the Dispatcher look at any agent here, by id or by name and project', async () => {
    const id = await add('twin-b');
    for (const caller of [CONTROLLER, CHAT]) {
      expect(json(await callTool(caller, LIST, { agent: 'twin-b' })).servers).toMatchObject([{ id }]);
      expect(json(await callTool(caller, LIST, { agent: 'Twin', project: 'beta' })).servers).toMatchObject([{ id }]);
      expect(json(await callTool(caller, LIST, { agent: 'Twin', project: 'Alpha' })).servers).toEqual([]);
      const unclear = await callTool(caller, LIST, { agent: 'Twin' });
      expect(unclear.isError).toBe(true);
      expect(textOf(unclear)).toContain('Use its id');
    }
  });

  it('refuses an agent another’s servers, the Dispatcher’s included, until it may read that agent', async () => {
    await add('writer');
    await add(CONTROLLER);
    for (const agent of ['writer', 'Writer', CONTROLLER, CHAT, 'nobody']) {
      const result = await callTool('builder', LIST, { agent });
      expect(result.isError, agent).toBe(true);
      expect(textOf(result)).not.toContain('tracker.example');
    }
    bindingManager.bind('builder', { targetId: 'writer', targetKind: 'agent', label: 'Writer' });
    expect(json(await callTool('builder', LIST, { agent: 'writer' })).servers).toHaveLength(1);
  });

  it('refuses an agent on another computer in every tool, whoever asks', async () => {
    const other = Array(32).fill('bb').join(':');
    for (const caller of ['builder', CONTROLLER]) {
      for (const tool of [LIST, ...MANAGE]) {
        const result = await callTool(caller, tool, { agent: `writer@${other}`, server_id: 'any', name: 'Tracker', url: URL_A });
        expect(refusalReasonOf(result), `${caller} ${tool}`).toBe('other_machine');
        expect(textOf(result)).toContain('does not accept an agent on another machine');
      }
    }
    expect(listGrantRequests()).toEqual([]);
    expect(await service().list('writer')).toEqual([]);
  });

  it('has nothing for a quick agent', async () => {
    expect((await callTool('quick', LIST, {})).isError).toBe(true);
  });
});

describe('configure_remote_mcp_server', () => {
  const WAKE_TOOL = { enabled: true, idleMinutes: 5, burstSeconds: 20, check: { mode: 'tool', tool: 'list_unread', args: { limit: 5 }, field: 'unreadCount' } };
  const WAKE_ENDPOINT = { enabled: true, check: { mode: 'endpoint', url: 'https://tracker.example/api/unread', method: 'GET' } };

  it('asks first, says exactly what it adds, and adds it once allowed: read-only unless told otherwise', async () => {
    const args = { name: 'Tracker', url: URL_A };
    const { id, card } = await asked('builder', CONFIGURE, args);
    expect(card).toBe([
      'Add remote MCP server', 'Agent: Builder in Alpha', 'Server: Tracker', `Address: ${URL_A}`, 'Tools: Read-only tools only', NO_SCOPES, 'Wake for new activity: Off',
    ].join('\n'));
    expect(await service().list('builder')).toEqual([]);

    takeGrantRequest(id, true);
    const result = json(await callTool('builder', CONFIGURE, args));
    expect(result).toMatchObject({ saved: true, server: { name: 'Tracker', url: URL_A, readOnly: true, status: 'not_connected' } });
    expect(result.next).toContain(SIGN_IN);
    expect(await service().list('builder')).toMatchObject([{ toolAccess: 'read' }]);
    // One approval, one call.
    await asked('builder', CONFIGURE, { ...args, name: 'Second' });
    expect(await service().list('builder')).toHaveLength(1);
  });

  it('does nothing when the person declines', async () => {
    const args = { name: 'Tracker', url: URL_A };
    takeGrantRequest((await asked('builder', CONFIGURE, args)).id, false);
    await asked('builder', CONFIGURE, args);
    expect(await service().list('builder')).toEqual([]);
  });

  it('spells out all tools, scopes and both kinds of check', async () => {
    const { card } = await asked('builder', CONFIGURE, { name: 'Tracker', url: URL_A, read_only: false, scopes: ['read', 'write'], wake: WAKE_TOOL });
    expect(card).toContain('Tools: All tools (agent can send or modify without prompting)');
    expect(card).toContain('Scopes: read write');
    expect(card).toContain('On, every 5 min when quiet and 20 s after activity, by checking the tool or event "list_unread" with arguments {"limit":5}. A tool here runs on every check, even one that isn’t read-only, watching unreadCount');
    _resetGrantRequestsForTesting();
    expect((await asked('builder', CONFIGURE, { name: 'Tracker', url: URL_A, wake: WAKE_ENDPOINT })).card)
      .toContain('On, every 10 min when quiet and 30 s after activity, by checking GET https://tracker.example/api/unread');
  });

  it('saves both kinds of check, and a change keeps what it leaves out', async () => {
    const made = json(await approved('builder', CONFIGURE, { name: 'Tracker', url: URL_A, read_only: false, scopes: ['read'], wake: WAKE_TOOL }));
    expect(made.server).toMatchObject({ readOnly: false, scopes: ['read'], wake: WAKE_TOOL });
    const server_id = made.server.id as string;

    const renamed = json(await approved('builder', CONFIGURE, { server_id, name: 'Issues' }));
    expect(renamed.server).toMatchObject({ id: server_id, name: 'Issues', url: URL_A, readOnly: false, scopes: ['read'], wake: WAKE_TOOL });
    const moved = json(await approved('builder', CONFIGURE, { server_id, read_only: true, scopes: [], wake: WAKE_ENDPOINT }));
    expect(moved.server).toMatchObject({ name: 'Issues', readOnly: true, scopes: [], wake: { enabled: true, idleMinutes: 5, burstSeconds: 20, check: WAKE_ENDPOINT.check } });
    expect(await service().list('builder')).toHaveLength(1);
  });

  it('warns that a new address ends the sign-in, shows both addresses, and ends it', async () => {
    const server_id = await connect('builder');
    const args = { server_id, url: URL_A };
    const { id, card } = await asked('builder', CONFIGURE, args);
    expect(card).toContain('Update remote MCP server');
    expect(card).toContain(`Address: ${URL_A} (was: ${mock.url})`);
    expect(card).toContain('The address changed, so any sign-in to this server ends');
    takeGrantRequest(id, true);
    expect(json(await callTool('builder', CONFIGURE, args)).server).toMatchObject({ url: URL_A, status: 'not_connected' });
    expect(mock.revoked.length).toBeGreaterThan(0);
  });

  it.each([
    ['plain http', { url: 'http://tracker.example/mcp' }, 'https://'],
    ['a password in the address', { url: 'https://me:secret@tracker.example/mcp' }, 'password'],
    ['a check on another site', { wake: { enabled: true, check: { mode: 'endpoint', url: 'https://other.example/unread', method: 'GET' } } }, 'same site'],
    ['an interval out of range', { wake: { enabled: true, idleMinutes: 0 } }, 'whole number'],
    ['a misspelled setting', { readOnly: false }, 'read_only'],
    ['a misspelled wake setting', { wake: { enabled: true, idleSeconds: 5 } }, 'idleMinutes'],
    ['a misspelled check setting', { wake: { check: { mode: 'tool', event: 'x' } } }, 'mode, tool, args, field'],
    ['two scopes in one', { scopes: ['read write'] }, 'single words'],
    ['no address', { url: undefined }, 'name and a url'],
  ])('refuses %s without asking the person, and with Allow too', async (_what, change, reason) => {
    const args = JSON.parse(JSON.stringify({ name: 'Tracker', url: URL_A, ...change }));
    for (const mode of ['ask', 'allow'] as const) {
      app.saved = { builder: [{ action: 'remote_mcp.manage', target: { kind: 'self' }, mode }] };
      const result = await callTool('builder', CONFIGURE, args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(reason);
    }
    expect(listGrantRequests()).toEqual([]);
    expect(await service().list('builder')).toEqual([]);
  });

  it('follows the person’s setting: Allow runs at once, Off refuses', async () => {
    app.saved = { builder: [{ action: 'remote_mcp.manage', target: { kind: 'self' }, mode: 'allow' }] };
    expect(json(await callTool('builder', CONFIGURE, { name: 'Tracker', url: URL_A })).saved).toBe(true);
    app.saved = { builder: [{ action: 'remote_mcp.manage', target: { kind: 'self' }, mode: 'off' }] };
    expect(refusalReasonOf(await callTool('builder', CONFIGURE, { name: 'Other', url: URL_A }))).toBe('no_grant');
    expect(listGrantRequests()).toEqual([]);
    expect(await service().list('builder')).toHaveLength(1);
  });

  it('follows the person’s setting for the Dispatcher, for its own servers and for other agents’', async () => {
    const set = (own: GrantChange['mode'], any: GrantChange['mode']) => {
      app.saved = { [CONTROLLER]: [{ action: 'remote_mcp.manage', target: { kind: 'self' }, mode: own }, { action: 'remote_mcp.manage', target: { kind: 'any' }, mode: any }] };
    };
    set('allow', 'allow');
    expect(json(await callTool(CONTROLLER, CONFIGURE, { name: 'Tracker', url: URL_A })).saved).toBe(true);
    expect(json(await callTool(CONTROLLER, CONFIGURE, { agent: 'writer', name: 'Tracker', url: URL_A })).saved).toBe(true);
    set('allow', 'off');
    expect(json(await callTool(CONTROLLER, CONFIGURE, { name: 'Second', url: URL_A })).saved).toBe(true);
    expect(refusalReasonOf(await callTool(CONTROLLER, CONFIGURE, { agent: 'writer', name: 'Second', url: URL_A }))).toBe('no_grant');
    set('off', 'off');
    expect(refusalReasonOf(await callTool(CONTROLLER, CONFIGURE, { name: 'Third', url: URL_A }))).toBe('no_grant');
    expect(listGrantRequests()).toEqual([]);
    expect(await service().list(CONTROLLER)).toHaveLength(2);
    expect(await service().list('writer')).toHaveLength(1);
  });

  it('asks for the Dispatcher too, for its own servers and another agent’s, which then belong to that agent alone', async () => {
    const own = await asked(CONTROLLER, CONFIGURE, { name: 'Tracker', url: URL_A });
    expect(own.card).toContain('Agent: Dispatcher');
    _resetGrantRequestsForTesting();
    const args = { agent: 'Writer', name: 'Tracker', url: URL_A };
    const other = await asked(CONTROLLER, CONFIGURE, args);
    expect(other.card).toContain('Agent: Writer in beta');
    takeGrantRequest(other.id, true);
    expect(json(await callTool(CONTROLLER, CONFIGURE, args))).toMatchObject({ saved: true, agent: { id: 'writer' } });
    expect(await service().list('writer')).toHaveLength(1);
    for (const id of [CONTROLLER, CHAT, 'builder']) expect(await service().list(id), id).toEqual([]);
  });

  it('keeps a server set up for the chat under the controller', async () => {
    expect(json(await approved(CONTROLLER, CONFIGURE, { agent: CHAT, name: 'Tracker', url: URL_A })).agent).toEqual({ id: CONTROLLER, name: 'Dispatcher' });
    expect(await service().list(CHAT)).toEqual([]);
    expect(await service().list(CONTROLLER)).toHaveLength(1);
  });

  it('never lets an agent change another’s servers, connected or not, or reach one through its own id', async () => {
    const server_id = await add('writer');
    bindingManager.bind('builder', { targetId: 'writer', targetKind: 'agent', label: 'Writer' });
    for (const agent of ['writer', 'Writer', CONTROLLER]) {
      for (const tool of MANAGE) expect(refusalReasonOf(await callTool('builder', tool, { agent, server_id, name: 'Mine' })), tool).toBe('no_grant');
    }
    for (const tool of MANAGE) expect(textOf(await callTool('builder', tool, { server_id, name: 'Mine' }))).toContain('no remote MCP server with that id');
    expect(listGrantRequests()).toEqual([]);
    expect(await service().list('writer')).toMatchObject([{ id: server_id, name: 'Tracker' }]);
  });

  it('asks again when the server changed after the person allowed the call', async () => {
    const server_id = await add('builder');
    const args = { server_id, name: 'Issues' };
    takeGrantRequest((await asked('builder', CONFIGURE, args)).id, true);
    await service().save('builder', server_id, input({ url: 'https://elsewhere.example/mcp' }));
    const again = await asked('builder', CONFIGURE, args);
    expect(again.card).toContain('https://elsewhere.example/mcp');
    expect(await service().list('builder')).toMatchObject([{ name: 'Tracker' }]);
  });
});

describe('disconnect_remote_mcp_server', () => {
  it('ends the sign-in, stops what is open and keeps the server', async () => {
    const server_id = await connect('builder');
    const held: Array<() => void> = [];
    mock.state.held = held;
    const open = callTool('builder', 'remote__Tracker__list_unread', {});
    await vi.waitFor(() => expect(held).toHaveLength(1));

    const { id, card } = await asked('builder', DISCONNECT, { server_id });
    expect(card).toBe(['Disconnect remote MCP server', 'Agent: Builder in Alpha', 'Server: Tracker', `Address: ${mock.url}`,
      'Ends the sign-in and deletes its tokens from this computer. The server and its settings stay.'].join('\n'));
    takeGrantRequest(id, true);
    const result = await callTool('builder', DISCONNECT, { server_id });
    expect(json(result)).toMatchObject({ disconnected: true, server: { id: server_id, status: 'not_connected', signedIn: false } });
    expectNoSecrets(textOf(result));
    expect(textOf(await open)).toContain('the call was stopped');
    expect(mock.revoked.length).toBeGreaterThan(0);
    expect(names('builder').some((name) => name.startsWith('remote__'))).toBe(false);
    expect(await service().list('builder')).toHaveLength(1);
  });

  it('removes the server only when asked to, and says so', async () => {
    const server_id = await connect('builder');
    const args = { server_id, remove: true };
    const { id, card } = await asked('builder', DISCONNECT, args);
    expect(card).toContain('Remove remote MCP server');
    expect(card).toContain('Deletes this server and its settings from the agent, and ends its sign-in.');
    // An approval to remove isn't one to disconnect, and the other way round.
    takeGrantRequest(id, true);
    await asked('builder', DISCONNECT, { server_id });
    expect(json(await callTool('builder', DISCONNECT, args))).toMatchObject({ removed: true, server: { id: server_id } });
    expect(await service().list('builder')).toEqual([]);
    expect(mock.revoked.length).toBeGreaterThan(0);
  });
});

describe('a caller without the permission', () => {
  /** Calls that would each be answered differently if anything about the agent's servers were looked at. */
  async function probes(ownerId: string): Promise<Array<[string, Record<string, unknown>]>> {
    const signedIn = await connect(ownerId);
    const open = await add(ownerId, { name: 'Opening', url: mock.url });
    await service().startSignIn(ownerId, open);
    const check = (url: string) => ({ enabled: true, check: { mode: 'endpoint', url, method: 'GET' } });
    return [
      [LIST, {}],
      [CONFIGURE, { name: 'Tracker', url: URL_A }], [CONFIGURE, { name: 'Unused', url: URL_A }], [CONFIGURE, { name: 'Bad', url: 'http://plain.example' }],
      ...[signedIn, open, 'no-such-server'].flatMap((server_id): Array<[string, Record<string, unknown>]> => [
        [CONFIGURE, { server_id, name: 'Renamed' }], [CONFIGURE, { server_id, name: 'Tracker' }],
        [CONFIGURE, { server_id, wake: check(`${mock.base}/unread`) }], [CONFIGURE, { server_id, wake: check('https://other.example/unread') }],
        [DISCONNECT, { server_id }], [DISCONNECT, { server_id, remove: true }], [SIGN_IN, { server_id }],
      ]),
    ];
  }

  it.each([CONTROLLER, CHAT, 'writer'])('gets one answer about %s in an unknown project, whatever it guesses', async (agent) => {
    const calls = await probes(agent === 'writer' ? 'writer' : CONTROLLER);
    const before = [await service().list(CONTROLLER), await service().list('writer')];
    const page = app.opened.length;
    const answers = new Map<string, Set<string>>();
    for (const [tool, extra] of calls) {
      for (const target of [agent, 'nobody-at-all']) {
        const result = await callTool('builder', tool, { agent: target, project: 'nonexistent', ...extra });
        expect(refusalReasonOf(result), `${tool} ${JSON.stringify(extra)}`).toBe('no_grant');
        const permission = tool === LIST ? 'read' : 'manage';
        answers.set(permission, (answers.get(permission) ?? new Set()).add(textOf(result)));
      }
    }
    expect([...answers.values()].map((texts) => texts.size)).toEqual([1, 1]);
    expect([await service().list(CONTROLLER), await service().list('writer')]).toEqual(before);
    expect(app.opened).toHaveLength(page);
    expect(listGrantRequests()).toEqual([]);
  });

  it('gets one answer from the tools themselves, should the check before them let a call through', async () => {
    const calls = await probes(CONTROLLER);
    // As before the unknown project was refused there: no target, so nothing checked.
    const real = argTargets.resolveArgTargets;
    const open = vi.spyOn(argTargets, 'resolveArgTargets').mockImplementation(async (...given) => new Map([...await real(...given)].map(([d]) => [d, null])));
    try {
      const texts = new Set<string>();
      for (const [tool, extra] of calls) {
        const result = await callTool('builder', tool, { agent: CONTROLLER, project: 'nonexistent', ...extra });
        expect(result.isError).toBe(true);
        expect(refusalReasonOf(result)).toBeUndefined();
        texts.add(textOf(result));
      }
      expect([...texts]).toEqual(['You don’t have a Clubhouse permission for this. Ask the user if you need it.']);
    } finally { open.mockRestore(); }
  });

  it('can’t place the Dispatcher in a project, even as the Dispatcher', async () => {
    await add(CONTROLLER);
    for (const agent of [CONTROLLER, CHAT]) {
      const result = await callTool(CONTROLLER, LIST, { agent, project: 'Alpha' });
      expect(result.isError).toBe(true);
      expect(textOf(result)).not.toContain('tracker.example');
    }
    expect(textOf(await callTool(CONTROLLER, LIST, { agent: CONTROLLER, project: 'Alpha' }))).toContain('isn’t in a project');
  });
});

describe('an approval', () => {
  const WAKE = { ...defaultRemoteMcpInput().wake, enabled: true };
  const TOOLS: Array<[string, Record<string, unknown>]> = [[CONFIGURE, { name: 'Issues' }], [DISCONNECT, {}], [DISCONNECT, { remove: true }], [SIGN_IN, {}]];
  const CHANGES: Array<[string, Partial<RemoteMcpServerInput>]> = [
    ['address', { url: 'https://elsewhere.example/mcp' }], ['tool access', { toolAccess: 'read' }], ['scopes', { scopes: 'write' }], ['wake', { wake: WAKE }],
  ];
  it.each(TOOLS.flatMap(([tool, extra]) => CHANGES.map(([what, change]) => [tool, JSON.stringify(extra), what, extra, change] as const)))(
    'for %s %s ends when the %s changes', async (tool, _extra, _what, extra, change) => {
      const server_id = await add('builder');
      const args = { server_id, ...extra };
      takeGrantRequest((await asked('builder', tool, args)).id, true);
      await service().save('builder', server_id, input(change));
      const now = await service().list('builder');
      await asked('builder', tool, args);
      expect(await service().list('builder')).toEqual(now);
      expect(app.opened).toEqual([]);
    });
});

describe('start_remote_mcp_sign_in', () => {
  it('shows the scopes and the checks that start with the sign-in', async () => {
    const check = { mode: 'tool' as const, tool: 'list_unread', args: { limit: 5 }, field: 'unreadCount' };
    const wake = { enabled: true, idleMinutes: 5, burstSeconds: 20, check };
    const server_id = await add('builder', { toolAccess: 'all', scopes: 'read write', wake });
    const { card } = await asked('builder', SIGN_IN, { server_id });
    expect(card).toContain('Tools: All tools (agent can send or modify without prompting)');
    expect(card).toContain('Scopes: read write');
    expect(card).toContain('Wake for new activity: On, every 5 min when quiet and 20 s after activity, by checking the tool or event "list_unread" with arguments {"limit":5}');
    expect(card).toContain('The checks for new activity start as soon as you finish signing in.');

    _resetGrantRequestsForTesting();
    await service().save('builder', server_id, input({ wake: { ...wake, check: { mode: 'endpoint', url: 'https://tracker.example/api/unread', method: 'GET', field: '' } } }));
    expect((await asked('builder', SIGN_IN, { server_id })).card).toContain('by checking GET https://tracker.example/api/unread');
  });

  it('opens the browser, returns while the person signs in, and has the tools once they have', async () => {
    const server_id = await add('builder', { url: mock.url, toolAccess: 'read' });
    const { id, card } = await asked('builder', SIGN_IN, { server_id });
    expect(card).toBe(['Sign in to remote MCP server', 'Agent: Builder in Alpha', 'Server: Tracker', `Address: ${mock.url}`, 'Tools: Read-only tools only', NO_SCOPES, 'Wake for new activity: Off',
      'Opens your browser so you can sign in. The agent gets the server’s tools once you finish. No tokens are given to the agent.'].join('\n'));
    expect(app.opened).toEqual([]);

    takeGrantRequest(id, true);
    const result = await callTool('builder', SIGN_IN, { server_id });
    expect(json(result)).toMatchObject({ started: true, server: { signingIn: true, status: 'not_connected' }, message: expect.stringContaining('Opened browser sign-in') });
    expectNoSecrets(textOf(result));
    expect(app.opened).toHaveLength(1);
    const page = new URL(app.opened[0]).searchParams;
    expect([page.get('code_challenge_method'), page.get('resource')]).toEqual(['S256', mock.url]);

    // A second try opens nothing and leaves the first one as it is.
    const second = await callTool('builder', SIGN_IN, { server_id });
    expect(second.isError).toBe(true);
    expect(textOf(second)).toContain('already open');
    expect(app.opened).toHaveLength(1);

    expect(await mock.browse(app.opened[0])).toBe(200);
    await vi.waitFor(async () => expect(json(await callTool('builder', LIST, {})).servers[0]).toMatchObject({ status: 'connected', signingIn: false, allowedToolCount: 2 }), { timeout: 5_000 });
    expectNoSecrets(textOf(await callTool('builder', LIST, {})));
    expect(names('builder').filter((name) => name.startsWith('remote__'))).toEqual(['remote__Tracker__list_unread', 'remote__Tracker__whoami']);
  });

  it('says what went wrong when the service can’t be reached, and can be tried again', async () => {
    const server_id = await add('builder', { url: 'http://127.0.0.1:1/mcp' });
    const result = await approved('builder', SIGN_IN, { server_id });
    expect(result.isError).toBe(true);
    expect(json(result)).toMatchObject({ started: false, server: { signingIn: false, problem: expect.any(String) } });
    expect(app.opened).toEqual([]);
    await asked('builder', SIGN_IN, { server_id });
  });

  it('never reaches an address on this computer or its network', async () => {
    app.loopback = false;
    const server_id = await add('builder', { url: 'https://127.0.0.1/mcp' });
    const result = await approved('builder', SIGN_IN, { server_id });
    expect(json(result)).toMatchObject({ started: false, message: expect.stringContaining('private or local network') });
    expect(app.opened).toEqual([]);
  });

  it('ends cleanly when the browser can’t be opened', async () => {
    app.openFails = true;
    const server_id = await add('builder', { url: mock.url });
    expect(json(await approved('builder', SIGN_IN, { server_id }))).toMatchObject({ started: false, server: { signingIn: false } });
  });

  it('is stopped by a disconnect while the page is open', async () => {
    const server_id = await add('builder', { url: mock.url });
    await approved('builder', SIGN_IN, { server_id });
    await approved('builder', DISCONNECT, { server_id });
    await vi.waitFor(async () => expect(await service().list('builder')).toMatchObject([{ signingIn: false, status: 'not_connected' }]), { timeout: 5_000 });
    await expect(mock.browse(app.opened[0])).rejects.toThrow();
  });

  it('gives the chat the tools of a server the controller had signed in, and nobody else', async () => {
    const made = json(await approved(CONTROLLER, CONFIGURE, { name: 'Tracker', url: mock.url }));
    app.browse = (url) => mock.browse(url);
    const { id, card } = await asked(CONTROLLER, SIGN_IN, { server_id: made.server.id });
    expect(card).toContain('Agent: Dispatcher');
    takeGrantRequest(id, true);
    expect(json(await callTool(CONTROLLER, SIGN_IN, { server_id: made.server.id })).started).toBe(true);
    await vi.waitFor(async () => {
      expect(json(await callTool(CHAT, LIST, {})).servers[0]).toMatchObject({ status: 'connected', signingIn: false });
      expect(names(CHAT)).toContain('remote__Tracker__list_unread');
    }, { timeout: 5_000 });
    expect(textOf(await callTool(CHAT, 'remote__Tracker__list_unread', {}))).toContain('unreadCount');
    for (const other of ['builder', 'writer', 'scribe']) expect((await callTool(other, 'remote__Tracker__list_unread', {})).isError, other).toBe(true);
  });
});
