/**
 * The Dispatcher is two agents: the controller, which has the remote servers,
 * and the chat, which may use their tools. Real service, tool registry and
 * bridge; only what starts or messages an agent is replaced.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { setTimeout as realDelay } from 'timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMcpServerInput } from '../../../shared/remote-mcp';

const CONTROLLER = 'dispatcher-controller';
const CHAT = 'dispatcher-chat';
const app = vi.hoisted(() => ({
  folder: '', browse: (async () => {}) as (url: string) => Promise<unknown>, safeStorage: {} as Record<string, unknown>,
  controllerId: 'dispatcher-controller' as string | null, chatId: 'dispatcher-chat' as string | null,
  known: new Set<string>(), controllerState: 'idle', broadcasts: [] as unknown[][],
}));
const deliverToDispatcher = vi.hoisted(() => vi.fn());
const deliverToAgent = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({
  get safeStorage() { return app.safeStorage; },
  app: { isPackaged: false, getPath: () => app.folder, on: () => {} },
  // Signing in doesn't wait for the browser.
  shell: { openExternal: async (url: string) => { void app.browse(url); } },
  powerMonitor: { on: () => {}, removeListener: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: (...args: unknown[]) => { app.broadcasts.push(args); } }));
// The app's own wiring, let through to a server on this computer.
vi.mock('./http', async (original) => {
  const real = await original<typeof import('./http')>();
  return { ...real, createRemoteHttp: () => real.createRemoteHttp({ allowLoopbackHttp: true }) };
});
vi.mock('./service', async (original) => {
  const real = await original<typeof import('./service')>();
  return { ...real, createRemoteMcpService: (deps: Parameters<typeof real.createRemoteMcpService>[0]) => real.createRemoteMcpService({ ...deps, allowLoopbackHttp: true }) };
});
vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => app.controllerId,
  getDispatcherChatAgentId: () => app.chatId,
  isDispatcherAgentId: (id: string) => !!id && id === app.controllerId,
  isDispatcherChatAgentId: (id: string) => !!id && id === app.chatId,
  dispatcherDisplayName: () => 'Dispatcher',
}));
vi.mock('../app-event-sources', () => ({
  knownAgent: (id: string) => (app.known.has(id) ? { name: id } : undefined), peekKnownAgentName: (id: string) => id, isKnownControllerHelper: () => false,
}));
vi.mock('../agent-grants-store', () => ({
  getAgentGrantChanges: (): undefined => undefined, getAgentGrantRevision: () => '0', listAgentsWithGrantChanges: (): string[] => [],
}));
vi.mock('../annex-agent-calls', () => ({ remoteMachineOf: (): null => null }));
vi.mock('../dispatcher-federation', () => ({ remoteFederationController: (): undefined => undefined }));
vi.mock('../dispatcher-presence', () => ({ getDispatcherPresence: () => ({ remotes: [] as unknown[] }) }));
// What wake.ts reaches an agent through.
vi.mock('../agent-system', () => ({ isAgentRunning: () => true }));
vi.mock('../agent-runtime', () => ({ getAgentRuntime: () => ({ kind: 'chat', isRunning: () => true, getState: () => app.controllerState }) }));
vi.mock('../annex-permission-queue', () => ({ listPendingForAgent: (): unknown[] => [] }));
vi.mock('../helper-ownership/owner-inbox', () => ({ listRoutedQuestions: (): unknown[] => [] }));
vi.mock('../clubhouse-mcp/tools/agent-lifecycle', () => ({ wakeWiredAgent: vi.fn(), agentInputReadiness: () => 'running' }));
vi.mock('../clubhouse-mcp/tools/dispatcher-delivery', () => ({ deliverToDispatcher }));
vi.mock('../deliver-to-agent', () => ({ deliverToAgent }));

import { IPC } from '../../../shared/ipc-channels';
import { defaultRemoteMcpInput } from '../../../shared/remote-mcp';
import { asyncOnlySafeStorage, fakeKeychain } from '../../telemetry/__test-utils__/fake-safe-storage';
import { agentRegistry } from '../agent-registry';
import * as bridge from '../clubhouse-mcp/bridge-server';
import { setMcpCaller } from '../clubhouse-mcp/mcp-call-gate';
import { callTool, getScopedToolList, refusalReasonOf } from '../clubhouse-mcp/tool-registry';
import { getDispatcherChatPath, getDispatcherPath } from '../dispatcher/dispatcher-paths';
import { startMockService, type MockService } from './__test-utils__/mock-service';
import { isRemoteMcpAgent, remoteMcpService } from './index';
import { onRemoteToolsChange } from './tool-source';

const READ = 'remote__Tracker__list_unread';
const SEND = 'remote__Tracker__send';
const ECHO = 'remote__Tracker__whoami';
const ALL = [READ, SEND, ECHO];
const NOT_YOURS = 'That tool isn’t available to you.';
/** None of these may see the Dispatcher's tools, whatever they are to it. */
const OUTSIDERS = ['agent-a', 'agent-b', 'controller-helper', 'chat-helper', 'scribe'];

let mock: MockService;
const service = () => remoteMcpService();
const input = (change: Partial<RemoteMcpServerInput> = {}): RemoteMcpServerInput => ({ ...defaultRemoteMcpInput(), name: 'Tracker', url: mock.url, ...change });
const remoteTools = (agentId: string): string[] => getScopedToolList(agentId).map(({ name }) => name).filter((name) => name.startsWith('remote__'));
const textOf = (result: Awaited<ReturnType<typeof callTool>>): string => (result.content[0]?.type === 'text' ? result.content[0].text : '');
const callsSent = (): number => mock.rpc('tools/call').length;

async function connect(agentId: string, change: Partial<RemoteMcpServerInput> = {}): Promise<string> {
  const { id } = await service().save(agentId, null, input(change));
  expect(await service().signIn(agentId, id)).toMatchObject({ status: 'connected' });
  return id;
}

beforeAll(() => { app.folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-remote-')); });
afterAll(() => { fs.rmSync(app.folder, { recursive: true, force: true }); });

beforeEach(async () => {
  Object.assign(app, { controllerId: CONTROLLER, chatId: CHAT, controllerState: 'idle', broadcasts: [], safeStorage: asyncOnlySafeStorage(fakeKeychain()) });
  app.known = new Set(['agent-a', 'agent-b', 'controller-helper', 'chat-helper', 'scribe']);
  deliverToDispatcher.mockResolvedValue({ delivered: true, woke: false });
  const running = (agentId: string, projectPath: string) => agentRegistry.register(agentId, { projectPath, orchestrator: 'claude-code', runtime: 'chat', nonce: `nonce-${agentId}` });
  running(CONTROLLER, getDispatcherPath());
  running(CHAT, getDispatcherChatPath());
  for (const agentId of OUTSIDERS) running(agentId, app.folder);
  setMcpCaller('agent-a', app.folder, {});
  setMcpCaller('agent-b', app.folder, {});
  setMcpCaller('controller-helper', app.folder, { parentAgentId: CONTROLLER });
  setMcpCaller('chat-helper', app.folder, { parentAgentId: CHAT });
  setMcpCaller('scribe', app.folder, { parentAgentId: CONTROLLER, scribe: true });
  mock = await startMockService();
  app.browse = (url) => mock.browse(url);
});
afterEach(async () => {
  for (const agentId of [CONTROLLER, CHAT, ...OUTSIDERS]) {
    await service().forgetAgent(agentId);
    agentRegistry.untrack(agentId);
  }
  vi.useRealTimers();
  await mock.close();
});

describe('the Dispatcher’s chat', () => {
  it('lists and calls the tools of a server the controller is signed in to', async () => {
    await connect(CONTROLLER);
    expect(remoteTools(CONTROLLER)).toEqual(ALL);
    expect(remoteTools(CHAT)).toEqual(ALL);
    expect(service().toolSource.list(CHAT)).toEqual(service().toolSource.list(CONTROLLER));

    for (const agentId of [CHAT, CONTROLLER]) {
      const before = callsSent();
      const answer = await callTool(agentId, READ, { limit: 2 });
      expect(answer.isError, agentId).toBeUndefined();
      expect(textOf(answer)).toContain('"unreadCount":1');
      expect(callsSent()).toBe(before + 1);
    }
    expect((await service().toolSource.call(CHAT, READ, {})).isError).toBeUndefined();
  });

  it('never sees the controller’s token in an answer', async () => {
    await connect(CONTROLLER);
    expect(textOf(await callTool(CHAT, ECHO, {}))).toBe('you sent [hidden]');
    // Renewed on the way: the new token is hidden too.
    mock.state.expireAccess();
    expect(textOf(await callTool(CHAT, ECHO, {}))).toBe('you sent [hidden]');
  });

  it('gets only the read-only tools when the person allows only those', async () => {
    await connect(CONTROLLER, { toolAccess: 'read' });
    expect(remoteTools(CHAT)).toEqual([READ, ECHO]);
    const before = callsSent();
    const refused = await callTool(CHAT, SEND, {});
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain(NOT_YOURS);
    expect(callsSent()).toBe(before);
    expect((await callTool(CHAT, READ, {})).isError).toBeUndefined();
  });

  it('loses the tools on Disconnect, has an open call stopped, and has them again after reconnecting', async () => {
    const id = await connect(CONTROLLER);
    expect(remoteTools(CHAT)).toEqual(ALL);
    const held: Array<() => void> = [];
    mock.state.held = held;
    const open = callTool(CHAT, READ, {});
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await service().disconnect(CONTROLLER, id);
    expect(textOf(await open)).toContain('the call was stopped');
    mock.state.held = undefined;

    expect(remoteTools(CHAT)).toEqual([]);
    const before = callsSent();
    const refused = await callTool(CHAT, READ, {});
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain(NOT_YOURS);
    expect(callsSent()).toBe(before);

    await service().signIn(CONTROLLER, id);
    expect(remoteTools(CHAT)).toEqual(ALL);
    expect((await callTool(CHAT, READ, {})).isError).toBeUndefined();
  });

  it('has no servers of its own, and takes none with it when it is deleted', async () => {
    app.known.add(CHAT);
    expect(isRemoteMcpAgent(CHAT)).toBe(false);
    expect(isRemoteMcpAgent(CONTROLLER)).toBe(true);
    await connect(CONTROLLER);
    expect(await service().list(CHAT)).toEqual([]);
    await service().forgetAgent(CHAT);
    expect(await service().list(CONTROLLER)).toHaveLength(1);
    expect(remoteTools(CONTROLLER)).toEqual(ALL);
  });
});

describe('when the controller’s servers change', () => {
  /** An agent's open notification stream, as its CLI has it. */
  async function listen(port: number, agentId: string): Promise<{ count(): number; close(): void }> {
    let text = '';
    const request = http.request({ hostname: '127.0.0.1', port, path: `/mcp/${agentId}/events`, headers: { 'X-Clubhouse-Nonce': `nonce-${agentId}` } });
    request.on('error', () => {});
    await new Promise<void>((resolve, reject) => {
      request.on('response', (res) => {
        res.on('data', (chunk: Buffer) => { text += chunk.toString(); });
        res.on('error', () => {});
        if (res.statusCode === 200) resolve(); else reject(new Error(`events answered ${res.statusCode}`));
      });
      request.end();
    });
    return { count: () => text.split('notifications/tools/list_changed').length - 1, close: () => request.destroy() };
  }

  it('tells the controller and the chat, and nobody else, and drops both saved lists', async () => {
    const id = await connect(CONTROLLER);
    // Lists now kept by the registry.
    expect([remoteTools(CONTROLLER), remoteTools(CHAT)]).toEqual([ALL, ALL]);
    const told: string[] = [];
    const off = onRemoteToolsChange((agentId) => { told.push(agentId); });
    const port = await bridge.start();
    const streams = { controller: await listen(port, CONTROLLER), chat: await listen(port, CHAT), other: await listen(port, 'agent-a') };
    try {
      app.broadcasts = [];
      await service().save(CONTROLLER, id, input({ toolAccess: 'read' }));
      await vi.waitFor(() => expect([streams.controller.count(), streams.chat.count()]).toEqual([1, 1]));
      expect([remoteTools(CONTROLLER), remoteTools(CHAT)]).toEqual([[READ, ECHO], [READ, ECHO]]);

      await service().disconnect(CONTROLLER, id);
      await vi.waitFor(() => expect([streams.controller.count(), streams.chat.count()]).toEqual([2, 2]));
      expect([remoteTools(CONTROLLER), remoteTools(CHAT)]).toEqual([[], []]);

      expect(told).toEqual([CONTROLLER, CHAT, CONTROLLER, CHAT]);
      // Settings windows follow the id the servers are kept under.
      expect(app.broadcasts.filter(([channel]) => channel === IPC.REMOTE_MCP.CHANGED)).toEqual([[IPC.REMOTE_MCP.CHANGED, CONTROLLER], [IPC.REMOTE_MCP.CHANGED, CONTROLLER]]);

      // Another agent's change is its own.
      await service().save('agent-a', null, input());
      await vi.waitFor(() => expect(streams.other.count()).toBe(1));
      expect([streams.controller.count(), streams.chat.count()]).toEqual([2, 2]);
      expect(told.slice(4)).toEqual(['agent-a']);
    } finally {
      off();
      for (const stream of Object.values(streams)) stream.close();
      bridge.stop();
    }
  });
});

describe('everyone else', () => {
  it.each(OUTSIDERS)('%s can neither list nor call the Dispatcher’s tools', async (agentId) => {
    await connect(CONTROLLER);
    expect(remoteTools(agentId)).toEqual([]);
    expect(service().toolSource.list(agentId)).toEqual([]);
    const before = callsSent();
    for (const tool of ALL) expect((await callTool(agentId, tool, {})).isError, tool).toBe(true);
    expect((await service().toolSource.call(agentId, READ, {})).isError).toBe(true);
    expect(callsSent()).toBe(before);
  });

  it('refuses a Scribe for what it is, even with a server of its own', async () => {
    await connect('scribe');
    expect(remoteTools('scribe')).toEqual([]);
    const before = callsSent();
    expect(refusalReasonOf(await callTool('scribe', READ, {}))).toBe('tool_denied');
    expect(callsSent()).toBe(before);
  });

  it('refuses a former chat once another one has taken its place', async () => {
    await connect(CONTROLLER);
    app.chatId = 'next-chat';
    const before = callsSent();
    expect((await callTool(CHAT, READ, {})).isError).toBe(true);
    expect(service().toolSource.list(CHAT)).toEqual([]);
    expect(callsSent()).toBe(before);
  });

  it('keeps two agents’ tools apart, and the Dispatcher’s chat out of both', async () => {
    await connect('agent-a');
    await connect('agent-b', { name: 'Chat' });
    expect(remoteTools('agent-a')).toEqual(ALL);
    expect(remoteTools('agent-b')).toEqual(ALL.map((name) => name.replace('Tracker', 'Chat')));
    const before = callsSent();
    for (const [agentId, tool] of [['agent-a', 'remote__Chat__list_unread'], ['agent-b', READ], [CHAT, READ], [CONTROLLER, READ]]) {
      expect((await callTool(agentId, tool, {})).isError, agentId).toBe(true);
    }
    expect([remoteTools(CHAT), remoteTools(CONTROLLER)]).toEqual([[], []]);
    expect(callsSent()).toBe(before);
    expect((await callTool('agent-a', READ, {})).isError).toBeUndefined();
  });
});

describe('news for the Dispatcher', () => {
  const IDLE_MS = 10 * 60_000;
  const BURST_MS = 30_000;
  const settled = () => new Promise<void>((resolve) => { setImmediate(resolve); });

  it('goes to the controller as itself, waits while it has a question open, and leaves both with the tools', async () => {
    const id = await connect(CONTROLLER);
    // Only timers are faked: the requests are real.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const nextCheck = async (afterMs: number) => {
      const before = callsSent();
      await vi.advanceTimersByTimeAsync(afterMs);
      await vi.waitFor(() => expect(callsSent()).toBe(before + 1), { interval: 5 });
    };
    await service().save(CONTROLLER, id, input({
      wake: { enabled: true, idleMinutes: 10, burstSeconds: 30, check: { mode: 'tool', tool: 'list_unread', args: {}, field: 'unreadCount' } },
    }));
    await nextCheck(0);
    await vi.waitFor(async () => expect((await service().list(CONTROLLER))[0].lastCheckedAt).toBeDefined(), { interval: 5 });
    await settled();
    expect(deliverToDispatcher).not.toHaveBeenCalled();

    app.controllerState = 'waiting_input';
    mock.state.unread = { unreadCount: 4 };
    const { appLog } = await import('../log-service');
    vi.mocked(appLog).mockClear();
    await nextCheck(IDLE_MS);
    await vi.waitFor(() => expect(appLog).toHaveBeenCalledWith('core:mcp', 'info', 'New activity in a remote service', { meta: { agentId: CONTROLLER, outcome: 'held' } }), { interval: 5 });
    await settled();
    expect(deliverToDispatcher).not.toHaveBeenCalled();

    app.controllerState = 'idle';
    await nextCheck(BURST_MS);
    await vi.waitFor(() => expect(deliverToDispatcher).toHaveBeenCalledTimes(1), { interval: 5 });
    const request = deliverToDispatcher.mock.calls[0][0];
    expect(request).toMatchObject({ senderId: CONTROLLER, targetId: CONTROLLER, toolName: 'remote_activity', wakeBeforeSend: true, messageOptions: { source: 'system', delivery: 'queued' } });
    expect(request.text).toContain('"value":4');
    expect(request.admission()).toBe(true);
    expect(deliverToAgent).not.toHaveBeenCalled();

    expect([remoteTools(CONTROLLER), remoteTools(CHAT)]).toEqual([ALL, ALL]);
    expect((await callTool(CONTROLLER, READ, {})).isError).toBeUndefined();
  });

  it('is checked for sooner after the chat calls a tool', async () => {
    const id = await connect(CONTROLLER);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const checks = (): number => mock.rpc('tools/call').filter((request) => (request.json?.params as { name?: string }).name === 'list_unread').length;
    const checkedAt = async () => (await service().list(CONTROLLER))[0].lastCheckedAt;
    const nextCheck = async (afterMs: number) => {
      const before = { count: checks(), at: await checkedAt() };
      // A millisecond apart at least, so each check's time differs from the last.
      await realDelay(2);
      // A second short: waiting for a check moves the faked time on a few milliseconds.
      await vi.advanceTimersByTimeAsync(afterMs - 1000);
      await realDelay(20);
      expect(checks(), `before ${afterMs}`).toBe(before.count);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(async () => expect(await checkedAt()).not.toBe(before.at), { interval: 5 });
      await settled();
    };
    await service().save(CONTROLLER, id, input({
      wake: { enabled: true, idleMinutes: 10, burstSeconds: 30, check: { mode: 'tool', tool: 'list_unread', args: {}, field: 'unreadCount' } },
    }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(async () => expect(await checkedAt()).toBeDefined(), { interval: 5 });
    await settled();

    expect((await callTool(CHAT, SEND, {})).isError).toBeUndefined();
    for (const gap of [BURST_MS, 45_000, 67_500, 101_250, 151_875, 227_813, 341_720, 512_580, IDLE_MS]) await nextCheck(gap);
  });
});
