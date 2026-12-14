import { afterEach, describe, expect, it, vi } from 'vitest';
import './__fixtures__/annex-server-parent-mocks';
import { EventEmitter } from 'node:events';
import { BrowserWindow, ipcMain } from 'electron';
import type { WebSocket } from 'ws';
import { CHAT_CONTRACT_VERSION } from '../../shared/chat';
import { IPC } from '../../shared/ipc-channels';
import type { AnnexPeer } from '../../shared/types';
import { TEST_CONTROLLER } from './__fixtures__/annex-server-harness';

// Load both production subscribers only after restoring the real hook and window buses.
// No network binding, disk transcript or git checkpoint work in this fixture.
vi.doUnmock('./annex-event-bus');
vi.doUnmock('../util/ipc-broadcast');
vi.mock('./annex-listen', () => ({ listenPreferringPort: async () => 0 }));
vi.mock('./agent-runtime/chat-transcript', async original => ({
  ...await original<typeof import('./agent-runtime/chat-transcript')>(), appendChatEvent: vi.fn(async () => {}),
}));
vi.mock('./agent-runtime/checkpoint-tracker', async original => ({
  ...await original<typeof import('./agent-runtime/checkpoint-tracker')>(), handleChatEventForCheckpoints: vi.fn(),
}));

const agentId = 'durable_a', projectPath = '/test/project';
const marker = 'synthetic-private-canary';
const project = { id: 'project', path: projectPath, name: 'Project' };
const tool = { type: 'tool_call', data: {
  toolCallId: marker + '-id', status: 'in_progress', kind: 'other', title: marker + '-title', toolName: marker + '-name',
} } as const;
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.restoreAllMocks();
});

async function fixture() {
  const hooks = await import('./annex-event-bus');
  const server = await import('./annex-server');
  const { _testing } = server;
  const { registerChatHandlers } = await import('../ipc/chat-handlers');
  const { createMockHostEvent, installTestHostEntryUrl } = await import('../ipc/__test-utils__/mock-host-event');
  const { ChatAgentRuntime, registerChatRuntime, clearChatRuntimes } = await import('./agent-runtime');
  const { FakeChatDriver } = await import('./agent-runtime/fake-chat-driver');
  const { agentRegistry } = await import('./agent-registry');
  const bus = await import('./agent-runtime/chat-event-bus');
  const replay = await import('./annex-event-replay');
  const projects = await import('./project-store');
  const config = await import('./agent-config');
  const { freshSavedPairing } = await import('./annex-pairing-incarnation');
  const peer = freshSavedPairing({ ...TEST_CONTROLLER, kind: 'phone' as const, role: 'satellite' as const });
  const paired = new Map<string, AnnexPeer>([[peer.fingerprint, peer]]);
  vi.mocked((await import('./annex-tls')).createTlsServerOptions).mockReturnValue({});
  vi.mocked((await import('./annex-peers')).getPeer).mockImplementation(fp => paired.get(fp));
  vi.mocked((await import('./group-project-registry')).groupProjectRegistry.list).mockResolvedValue([]);
  vi.mocked((await import('./plugin-manifest-registry')).listAllManifests).mockReturnValue([]);
  vi.mocked((await import('./theme-service')).getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' });
  vi.mocked(projects.list).mockResolvedValue([project]);
  // The shared fixture uses the same synchronous rows for durable lookup and its cache.
  const rows = [{ id: agentId, name: 'example', color: 'indigo', createdAt: '2026-01-01' }];
  vi.mocked(config.listDurable).mockReturnValue(rows as unknown as ReturnType<typeof config.listDurable>);

  const driver = new FakeChatDriver();
  let owned = true;
  const runtime = new ChatAgentRuntime({
    agentId, provider: driver.provider, driverId: driver.id, cwd: projectPath, level: 'ask', idleTimeoutMs: 0,
    startSession: () => driver.start({ agentId, provider: driver.provider, cwd: projectPath, binaryPath: 'fixture', level: 'ask' }),
    installationOwnsOutput: () => owned,
  });
  agentRegistry.register(agentId, { projectPath, runtime: 'chat', orchestrator: 'claude-code', nonce: 'fixture' });
  registerChatRuntime(runtime);
  cleanup.push(async () => {
    server.stop();
    bus.removeAllChatEventListeners();
    await runtime.stop();
    clearChatRuntimes();
    agentRegistry.untrack(agentId);
  });
  await runtime.start();

  installTestHostEntryUrl();
  const event = createMockHostEvent(), send = vi.spyOn(event.sender, 'send');
  const window = { webContents: event.sender, isDestroyed: () => false } as unknown as BrowserWindow;
  vi.spyOn(BrowserWindow, 'fromWebContents').mockImplementation(sender => sender === event.sender ? window : null);
  vi.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([window]);
  const handle = vi.spyOn(ipcMain, 'handle');
  registerChatHandlers();
  handle.mock.calls.find(([channel]) => channel === IPC.CHAT.VIEW_MOUNT)![1](event, agentId, 1, true);
  cleanup.push(() => { event.sender.emit('destroyed'); });
  const ordinary = vi.fn();
  bus.onChatEvent(ordinary);
  replay.reset();
  server.start();
  expect(hooks.isActive()).toBe(true);
  const emit = vi.spyOn(hooks, 'emitHookEvent');
  const cache = [..._testing.detailedStatusCache];
  const cacheWrite = vi.spyOn(_testing.detailedStatusCache, 'set');
  const frames: string[] = [];
  function socket(fingerprint: string, pin: string) {
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, send: (frame: string) => frames.push(frame), close: vi.fn(),
    }) as unknown as WebSocket;
    _testing.registerPeerSocket(ws, fingerprint, pin);
    _testing.wss!.clients.add(ws);
    return ws;
  }
  const excluded = () => socket(peer.fingerprint, peer.tlsCertificateFingerprint);
  // Satellites cannot request replay. Pair a distinct controller only after live delivery.
  function replayController() {
    const controller = freshSavedPairing({
      ...TEST_CONTROLLER, fingerprint: 'c1:c1:c1:c1', tlsCertificateFingerprint: 'AB:CD:EF:02',
      publicKey: 'replay-controller-public-key', kind: 'phone' as const,
    });
    paired.set(controller.fingerprint, controller);
    return socket(controller.fingerprint, controller.tlsCertificateFingerprint);
  }
  excluded();
  const connect = (ws: WebSocket) => {
    const sendFrame = vi.spyOn(ws, 'send');
    _testing.wss!.emit('connection', ws);
    return () => vi.waitFor(() => {
      const snapshot = sendFrame.mock.calls.map(([data]) => JSON.parse(String(data))).find(frame => frame.type === 'snapshot');
      expect(snapshot).toBeDefined();
      return snapshot.payload;
    });
  };
  const messages = (type: string) => frames.map(frame => JSON.parse(frame)).filter(frame => frame.type === type);
  const local = (channel: string) => send.mock.calls.filter(([name]) => name === channel);
  const assertPrivate = () => {
    expect(emit).not.toHaveBeenCalled();
    expect(ordinary).not.toHaveBeenCalled();
    expect(cacheWrite).not.toHaveBeenCalled();
    expect([..._testing.detailedStatusCache]).toEqual(cache);
    for (const name of ['hook:event', 'agent:status', 'chat:event']) expect(messages(name)).toEqual([]);
    const entries = replay.getEventsSince(0);
    expect(entries).not.toBeNull();
    for (const entry of entries!) {
      expect(['hook:event', 'agent:status']).not.toContain(entry.type);
      if (entry.type === 'chat:event') expect(entry.payload).toBeNull();
    }
    expect(JSON.stringify([frames, entries, _testing.getDetailedStatus(agentId), emit.mock.calls])).not.toContain(marker);
  };
  return { driver, runtime, projects, bus, replay, emit, ordinary, excluded, replayController, connect, messages, local,
    assertPrivate, retire: () => { owned = false; }, cache: _testing.detailedStatusCache };
}

describe('production installation chat and status delivery', () => {
  it('keeps tools, failures and stop out of shared delivery, held frames, running snapshots and reconnect replay', async () => {
    const f = await fixture();
    f.driver.last.emit({ type: 'turn_started', turnId: marker, data: { trigger: 'prompt' } });
    f.driver.last.emit(tool);
    await vi.waitFor(() => expect(f.local(IPC.AGENT.HOOK_EVENT)).toContainEqual(
      [IPC.AGENT.HOOK_EVENT, agentId, expect.objectContaining({ kind: 'pre_tool', toolVerb: tool.data.title })]));
    expect(f.runtime.getState()).toBe('running');
    const snapshot = await f.connect(f.excluded())();
    expect(snapshot.agents.project).toContainEqual(expect.objectContaining({
      id: agentId, status: 'running', detailedStatus: expect.objectContaining({ state: 'working', message: 'Working' }),
    }));
    expect(snapshot.agentsMeta[agentId].detailedStatus).toMatchObject({ state: 'working', message: 'Working' });
    f.assertPrivate();

    // This viewer joins mid-tool. Hold its actual first snapshot over a failed result.
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.projects.list).mockImplementation(async () => { await wait; return [project]; });
    const joining = f.excluded();
    const snapshotReady = f.connect(joining);
    try {
      f.driver.last.emit({ type: 'tool_call_update', data: { toolCallId: tool.data.toolCallId, status: 'failed', error: marker + '-failed' } });
      await vi.waitFor(() => expect(f.local(IPC.AGENT.HOOK_EVENT)).toContainEqual(
        [IPC.AGENT.HOOK_EVENT, agentId, expect.objectContaining({ kind: 'tool_error', message: marker + '-failed' })]));
    } finally { release(); }
    await snapshotReady();
    f.assertPrivate();

    f.driver.last.emit({ type: 'error', data: { code: 'protocol_error', message: marker + '-fatal', fatal: true } });
    f.driver.last.emit({ type: 'turn_ended', turnId: marker, data: { stopReason: 'end_turn' } });
    await vi.waitFor(() => expect(f.local(IPC.AGENT.HOOK_EVENT).map(row => row[2].kind)).toEqual(['pre_tool', 'tool_error', 'tool_error', 'stop']));
    expect(f.local(IPC.AGENT.HOOK_EVENT)[2][2].message).toBe(marker + '-fatal');
    const reconnect = f.replayController();
    await f.connect(reconnect)();
    reconnect.emit('message', JSON.stringify({ type: 'replay', since: 0 }));
    await vi.waitFor(() => expect(f.messages('replay:gap')).toHaveLength(1));
    expect(f.messages('replay:start')).toEqual([]);
    f.assertPrivate();
  });

  it.each(['exception', 'cancel', 'reported error'])('keeps retirement local after %s', async reason => {
    const f = await fixture();
    const exited = new Promise<void>(resolve => f.runtime.onExit(() => resolve()));
    f.driver.last.emit(tool);
    await vi.waitFor(() => expect(f.local(IPC.AGENT.HOOK_EVENT)).toHaveLength(1));
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.projects.list).mockImplementation(async () => { await wait; return [project]; });
    const held = f.connect(f.excluded());
    if (reason === 'exception') {
      // Wake the pending iterator before failing the next read, so the pump catches a real throw.
      f.driver.last.emit({ type: 'agent_message', data: { messageId: 'm', text: 'ok' } });
      f.driver.last.queue.fail(new Error(marker + '-exception'));
    } else if (reason === 'cancel') {
      f.retire();
      f.driver.last.emit({ type: 'error', data: { code: 'protocol_error', message: marker + '-late', fatal: true } });
      f.driver.last.emit({ type: 'turn_ended', data: { stopReason: 'cancelled' } });
      f.driver.last.exit();
    } else {
      f.driver.last.emit({ type: 'session_ended', data: { reason: 'error', message: marker + '-exit' } });
      f.driver.last.exit();
    }
    await exited.finally(release);
    await held();
    const terminal = f.local(IPC.CHAT.VIEW_TERMINAL);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toEqual([IPC.CHAT.VIEW_TERMINAL, agentId, reason === 'cancel' ? 'sleeping' : 'error']);
    if (reason === 'cancel') expect(f.local(IPC.AGENT.HOOK_EVENT)).toHaveLength(1);
    if (reason === 'exception') {
      expect(f.local(IPC.CHAT.EVENT)).toContainEqual([IPC.CHAT.EVENT, expect.objectContaining({
        type: 'error', data: expect.objectContaining({ code: 'driver_stream_failed', fatal: true }),
      })]);
      expect(JSON.stringify(f.local(IPC.CHAT.EVENT))).not.toContain(marker + '-exception');
    }
    const reconnect = f.replayController();
    await f.connect(reconnect)();
    reconnect.emit('message', JSON.stringify({ type: 'replay', since: 0 }));
    await vi.waitFor(() => expect(f.messages('replay:gap')).toHaveLength(1));
    f.assertPrivate();
  });

  it('ordinary events still populate the production hook, cache, shared frames and replay', async () => {
    const f = await fixture();
    f.bus.publishChatEvent({ v: CHAT_CONTRACT_VERSION, agentId, sessionId: 'ordinary', seq: 1, ts: Date.now(), ...tool });
    expect(f.ordinary).toHaveBeenCalledOnce();
    expect(f.emit).toHaveBeenCalledWith(agentId, expect.objectContaining({ toolVerb: tool.data.title }));
    expect(f.cache.get(agentId)?.message).toContain(marker);
    expect(f.messages('hook:event')).toHaveLength(1);
    expect(f.replay.getEventsSince(0)?.some(event => event.type === 'hook:event')).toBe(true);
  });
});
