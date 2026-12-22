import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './__fixtures__/annex-server-parent-mocks';
import { EventEmitter } from 'events';
import type { WebSocket } from 'ws';
import { CHAT_CONTRACT_VERSION, type ChatEvent, type ChatEventDraft } from '../../shared/chat';
import { chatSessionFoldOf } from '../../shared/chat/session-folds';
import type { AnnexPeer } from '../../shared/types';
import { TEST_CONTROLLER } from './__fixtures__/annex-server-harness';
import { _testing, resolveAnnexHttpRoute, start, stop } from './annex-server';
import * as tls from './annex-tls';
import * as peers from './annex-peers';
import * as replay from './annex-event-replay';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { authorize } from './annex-authorizer';
import * as agentConfig from './agent-config';
import * as projectStore from './project-store';
import { groupProjectRegistry } from './group-project-registry';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as themeService from './theme-service';
import { agentRegistry } from './agent-registry';
import { ChatAgentRuntime, registerChatRuntime, clearChatRuntimes } from './agent-runtime';
import { FakeChatDriver } from './agent-runtime/fake-chat-driver';
import { captureInstallationOutput, onChatEvent, publishChatEvent, removeAllChatEventListeners } from './agent-runtime/chat-event-bus';
import { appendChatEvent } from './agent-runtime/chat-transcript';
import * as chatBus from './agent-runtime/chat-event-bus';
import { createStatusBridge } from './agent-runtime/chat-status-bridge';
import * as annexEvents from './annex-event-bus';
import { appLog } from './log-service';

// No listeners are bound. The real server registers its bus and WebSocket handlers in process.
vi.mock('./annex-listen', () => ({ listenPreferringPort: async () => 0 }));
const history = vi.hoisted(() => [] as ChatEvent[]);
vi.mock('./agent-runtime/chat-transcript', async original => ({
  ...await original<typeof import('./agent-runtime/chat-transcript')>(),
  appendChatEvent: vi.fn(async (event: ChatEvent) => { history.push(structuredClone(event)); }),
  readChatTranscript: async () => [...history],
  readChatSessionFold: async (_id: string, sessionId: string) => chatSessionFoldOf(history.filter(event => event.sessionId === sessionId)),
  readChatTranscriptPage: async (_id: string, opts: { sessionId: string }) => {
    const events = history.filter(event => event.sessionId === opts.sessionId);
    return { events, sessionId: opts.sessionId, lastSeq: events.at(-1)?.seq };
  },
}));

const agentId = 'durable_a', projectPath = '/test/project';
const durable = { id: agentId, name: 'example', color: 'indigo', createdAt: '2026-01-01' };
const text = 'There are 7 open items.';
const secret = 'synthetic-secret-marker', proof = 'synthetic-proof-marker';
const paired = new Map<string, AnnexPeer>();
const bus: ChatEvent[] = [];
let driver: FakeChatDriver, runtime: ChatAgentRuntime, owned: boolean;

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function viewer(fingerprint: string, role: AnnexPeer['role'] = 'controller', kind: 'desktop' | 'phone' = 'phone') {
  const peer = freshSavedPairing({ ...TEST_CONTROLLER, fingerprint, role, kind });
  paired.set(fingerprint, peer);
  const frames: string[] = [];
  const send = vi.fn((frame: string) => { frames.push(frame); });
  const ws = Object.assign(new EventEmitter(), { readyState: 1, send, close: vi.fn() }) as unknown as WebSocket;
  _testing.registerPeerSocket(ws, fingerprint, peer.tlsCertificateFingerprint);
  _testing.wss!.clients.add(ws);
  return { ws, peer, frames, send, results: () => frames.filter(frame => frame.includes(text)),
    count: (type: string) => frames.filter(frame => JSON.parse(frame).type === type).length };
}

// Exercise the route's live read checks with an in-memory response and the same peer table.
async function chatPage(fingerprint: string) {
  const url = '/api/v1/mobile/agents/' + agentId + '/chat';
  const route = resolveAnnexHttpRoute('GET', url)!;
  const principal = { fingerprint, pin: TEST_CONTROLLER.tlsCertificateFingerprint, role: 'controller' as const, via: 'direct' as const };
  let status = 0, body = '';
  const res = { writeHead: (code: number) => { status = code; }, end: (data: string) => { body = data; } };
  await route.handler({
    req: {} as never, res: res as never, url, method: 'GET', requireMtls: () => false, principal,
    reauthorize: () => authorize(principal, { findPeer: fp => paired.get(fp), isSessionOnly: () => false, networkEnabled: () => false }),
  }, url.match(route.pattern)!);
  return { status, body };
}

// Start at the projected tool-result boundary. The transport's private fields stay on the host.
function emitResult() {
  driver.last.emit({ type: 'tool_call_update', data: {
    toolCallId: 'call', status: 'completed', content: [{ type: 'text', text }],
  } });
}

async function result() {
  emitResult();
  await new Promise<void>(resolve => setImmediate(resolve));
  await runtime.readTranscript();
  expect(bus.filter(event => event.type === 'tool_call_update')).toHaveLength(1);
}

function capture() {
  const stale = () => !owned;
  const deliveries = captureInstallationOutput({ agentId, sessionId: runtime.getSessionId(),
    generation: runtime.getRuntimeGeneration(), stale, isRuntime: candidate => candidate === runtime });
  return (event: ChatEvent) => publishChatEvent(event, stale, deliveries);
}

function status(): ChatEvent {
  return { v: CHAT_CONTRACT_VERSION, agentId, sessionId: runtime.getSessionId(), seq: 9, ts: 10,
    type: 'session_state', data: { state: 'running' } };
}

beforeEach(async () => {
  paired.clear();
  vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: false });
  history.length = bus.length = 0;
  owned = true;
  vi.mocked(tls.createTlsServerOptions).mockReturnValue({});
  vi.mocked(peers.getPeer).mockImplementation(fp => paired.get(fp));
  // mockReset clears these shared fixture defaults before every first snapshot.
  vi.mocked(groupProjectRegistry.list).mockResolvedValue([]);
  vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
  vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' });
  vi.mocked(projectStore.list).mockResolvedValue([{ id: 'project', path: projectPath, name: 'Project' }]);
  // The shared fixture uses this synchronous backing list for its lifecycle cache too.
  vi.mocked(agentConfig.listDurable).mockReturnValue([durable] as unknown as ReturnType<typeof agentConfig.listDurable>);
  driver = new FakeChatDriver();
  runtime = new ChatAgentRuntime({
    agentId, provider: driver.provider, driverId: driver.id, cwd: projectPath, level: 'ask', idleTimeoutMs: 0,
    startSession: () => driver.start({ agentId, provider: driver.provider, cwd: projectPath, binaryPath: 'fixture', level: 'ask' }),
    installationOwnsOutput: () => owned,
  });
  agentRegistry.register(agentId, { projectPath, runtime: 'chat', orchestrator: 'claude-code', nonce: secret });
  registerChatRuntime(runtime);
  await runtime.start();
  const observe = (event: ChatEvent) => bus.push(event);
  onChatEvent(observe, () => observe);
  _testing.lastChatStatusPush.clear();
  replay.reset();
  start();
});

afterEach(async () => {
  stop();
  removeAllChatEventListeners();
  await runtime.stop();
  clearChatRuntimes();
  agentRegistry.untrack(agentId);
  vi.restoreAllMocks();
});

describe('runtime-generated installation events', () => {
  it('scopes state, cached status text, queued echoes and queue changes together', async () => {
    const allowed = viewer('reader'), denied = viewer('excluded', 'satellite');
    _testing.detailedStatusCache.set(agentId, { state: 'working', message: text, timestamp: Date.now() });
    driver.last.emit({ type: 'session_state', data: { state: 'running' } });
    await vi.waitFor(() => expect(allowed.count('agent:status')).toBe(1));
    await runtime.sendMessage(text, { source: 'mcp', delivery: 'queued', clientQueue: true });
    await runtime.removeQueued();
    const frames = allowed.frames.map(frame => JSON.parse(frame)).filter(frame => frame.type !== 'agent:observation');
    expect(frames.map(frame => frame.payload.event?.type ?? frame.type)).toEqual([
      'session_state', 'agent:status', 'user_message', 'queue_state', 'queue_removed', 'queue_state',
    ]);
    expect(allowed.results()).toHaveLength(2);
    expect(denied.frames).toEqual([]);
    expect(replay.getEventsSince(0)?.every(event => event.payload === null)).toBe(true);
  });

  it('scopes runtime start facts, reissued questions and answers without a driver origin', async () => {
    const allowed = viewer('reader'), denied = viewer('excluded', 'satellite');
    const drafts: ChatEventDraft[] = [
      { type: 'session_started', data: { driver: driver.id, provider: driver.provider, cwd: projectPath,
        resumed: false, nativeSessionId: text, capabilities: driver.capabilities } },
      { type: 'question', data: { requestId: 'q', questions: [{ id: 'one', prompt: text, allowFreeText: true }] } },
      { type: 'question_resolved', data: { requestId: 'q', answers: { one: text } } },
      { type: 'permission_resolved', data: { requestId: text, decision: 'deny', by: 'user' } },
    ];
    const emitter = runtime as unknown as { emit(draft: ChatEventDraft): Promise<void> };
    for (const draft of drafts) await emitter.emit(draft);
    expect(allowed.results().map(frame => JSON.parse(frame).payload.event.type)).toEqual(drafts.map(draft => draft.type));
    expect(denied.frames).toEqual([]);
    expect(replay.getEventsSince(0)?.every(event => event.payload === null)).toBe(true);
  });

  it.each(['live', 'retired'])('captures notice viewers before append and rechecks ownership (%s)', async phase => {
    const original = viewer('original'), revoked = viewer('revoked');
    const entered = gate(), held = gate();
    vi.mocked(appendChatEvent).mockImplementationOnce(async event => { history.push(event); entered.release(); await held.wait; });
    const pending = runtime.addNotice({ level: 'warn', code: 'queued_send_failed', message: text });
    await entered.wait;
    const late = viewer('late');
    paired.delete('revoked');
    owned = phase === 'live';
    held.release();
    await pending;
    expect(original.results()).toHaveLength(owned ? 1 : 0);
    expect([...late.frames, ...revoked.frames]).toEqual([]);
    expect(JSON.stringify(replay.getEventsSince(0))).not.toContain(text);
  });

  function observeLifecycle() {
    const plain: ChatEvent[] = [];
    const terminal = vi.spyOn(chatBus, 'publishInstallationTerminal');
    const bridge = createStatusBridge(vi.mocked(annexEvents.onHookEvent).mock.lastCall![0]);
    onChatEvent(event => { plain.push(event); bridge(event); });
    const allowed = viewer('reader'), denied = viewer('excluded', 'satellite');
    const exited = new Promise<void>(resolve => runtime.onExit(() => resolve()));
    const shared = async () => {
      vi.mocked(projectStore.list).mockResolvedValue([]);
      return JSON.stringify([plain, denied.frames, replay.getEventsSince(0), [..._testing.detailedStatusCache],
        await _testing.buildSnapshot(), vi.mocked(appLog).mock.calls]);
    };
    return { plain, terminal, allowed, exited, shared };
  }

  it.each(['stream', 'reported', 'handoff', 'clear'])('keeps installation diagnostics content-free (%s)', async source => {
    const { plain, terminal, allowed, exited, shared } = observeLifecycle();
    if (source === 'stream') {
      // Fulfill the pending iterator read first so the next read rejects.
      driver.last.emit({ type: 'session_state', data: { state: 'idle' } });
      driver.last.queue.fail(new Error(text));
    } else if (source === 'reported') {
      owned = false;
      driver.last.emit({ type: 'session_ended', data: { reason: 'error', message: text } });
      driver.last.exit();
    } else if (source === 'handoff') {
      await (runtime as unknown as { failAfterHandOff(session: unknown, error: unknown): Promise<void> })
        .failAfterHandOff(driver.last, new Error(text));
    } else {
      vi.spyOn(driver, 'start').mockRejectedValueOnce(new Error(text));
      await expect(runtime.clearContext()).rejects.toThrow(text);
    }
    await exited;
    await runtime.stop();
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(terminal).toHaveBeenCalledWith(expect.objectContaining({ agentId, sessionId: runtime.getSessionId(),
      generation: runtime.getRuntimeGeneration() }), 'error');
    expect(terminal.mock.calls[0][0]?.isRuntime(runtime)).toBe(true);
    expect(terminal.mock.calls[0][0]?.isRuntime({})).toBe(false);
    expect(plain).toEqual([]);
    expect(history.at(-2)).toMatchObject({ type: 'session_ended', data: { reason: 'error' } });
    expect(history.at(-1)).toMatchObject({ type: 'session_state', data: { state: 'sleeping' } });
    expect(JSON.stringify([bus, history, allowed.frames, await runtime.readTranscript(), terminal.mock.calls])).not.toContain(text);
    expect(await shared()).not.toContain(text);
    if (source === 'stream') {
      expect(allowed.frames.map(frame => JSON.parse(frame).payload.event.type)).toEqual(['error']);
      expect(bus).toMatchObject([{ type: 'error', data: { code: 'driver_stream_failed', fatal: true } }]);
    }
  });

  it('scopes live turns and tool status and reports retirement locally once', async () => {
    const { plain, terminal, allowed, exited, shared } = observeLifecycle();
    driver.last.emit({ type: 'turn_started', turnId: 'turn', data: { trigger: 'prompt', nativeTurnId: text } });
    driver.last.emit({ type: 'tool_call', data: { toolCallId: text, title: text, toolName: text, kind: 'other', status: 'in_progress' } });
    driver.last.emit({ type: 'tool_call_update', data: { toolCallId: text, status: 'failed', error: text } });
    driver.last.emit({ type: 'turn_ended', turnId: 'turn', data: { stopReason: 'end_turn' } });
    driver.last.exit();
    await exited;
    expect(allowed.results().length).toBeGreaterThan(0);
    const states = allowed.frames.map(frame => JSON.parse(frame).payload.event)
      .filter(event => event?.type === 'session_state').map(event => event.data.state);
    expect(states).toEqual(['running', 'idle']);
    expect(plain).toEqual([]);
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(terminal.mock.calls[0][1]).toBe('sleeping');
    expect(await shared()).not.toContain(text);
  });

  it.each(['revoke', 'generation', 'replace', 'stop'])('retires a captured failure before delivery (%s)', async change => {
    const { plain, allowed, shared, exited } = observeLifecycle();
    const entered = gate(), held = gate();
    vi.mocked(appendChatEvent).mockImplementationOnce(async event => { history.push(event); entered.release(); await held.wait; });
    driver.last.emit({ type: 'session_state', data: { state: 'idle' } });
    driver.last.queue.fail(new Error(text));
    await entered.wait;
    if (change === 'revoke') owned = false;
    if (change === 'generation') (runtime as unknown as { generation: number }).generation++;
    const operation = change === 'replace' ? runtime.clearContext() : change === 'stop' ? runtime.stop() : exited;
    held.release();
    await operation;
    await runtime.readTranscript();
    expect(allowed.frames.some(frame => JSON.parse(frame).payload.event?.type === 'error')).toBe(false);
    expect(plain).toEqual([]);
    expect(await shared()).not.toContain(text);
  });

  it('keeps late driver output quiet after abandonment', async () => {
    const { terminal, plain, shared } = observeLifecycle();
    const session = driver.last;
    vi.spyOn(session, 'close').mockResolvedValue(undefined);
    await runtime.abandon();
    session.emit({ type: 'session_ended', data: { reason: 'error', message: text } });
    session.queue.fail(new Error(text));
    await runtime.stop();
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(terminal.mock.calls[0][1]).toBe('ended');
    expect(plain).toEqual([]);
    expect(await shared()).not.toContain(text);
  });

  it.each(['stream', 'reported'])('preserves ordinary failure details (%s)', async source => {
    const { terminal, plain, allowed } = observeLifecycle();
    const ordinary = new ChatAgentRuntime({
      agentId: 'ordinary', provider: driver.provider, driverId: driver.id, cwd: projectPath, level: 'ask', idleTimeoutMs: 0,
      startSession: () => driver.start({ agentId: 'ordinary', provider: driver.provider, cwd: projectPath, binaryPath: 'fixture', level: 'ask' }),
    });
    await ordinary.start();
    const exited = new Promise<void>(resolve => ordinary.onExit(() => resolve()));
    if (source === 'stream') {
      driver.last.emit({ type: 'session_state', data: { state: 'idle' } });
      driver.last.queue.fail(new Error(text));
    } else {
      driver.last.emit({ type: 'session_ended', data: { reason: 'error', message: text } });
      driver.last.exit();
    }
    await exited;
    expect(terminal).not.toHaveBeenCalled();
    expect(plain).toContainEqual(expect.objectContaining({ type: source === 'stream' ? 'error' : 'session_ended',
      data: expect.objectContaining({ message: text }) }));
    expect(plain.at(-1)).toMatchObject({ type: 'session_state', data: { state: 'sleeping' } });
    expect(JSON.stringify(history)).toContain(text);
    expect(allowed.results().length).toBeGreaterThan(0);
  });
});

describe('consecutive installation gaps', () => {
  it.each(['allowed', 'excluded', 'offline'])('keeps one slot but advances every cursor (%s)', async access => {
    const client = access === 'offline' ? undefined : viewer('original', access === 'allowed' ? 'controller' : 'satellite');
    const cursors = Array.from({ length: 32 }, (_, index) => index + 1);
    for (const seq of cursors) {
      await runtime.addNotice({ level: 'info', code: 'update', message: text });
      expect(replay.getLastSeq()).toBe(seq);
    }
    expect(client?.results().map(frame => JSON.parse(frame).seq) ?? []).toEqual(access === 'allowed' ? cursors : []);
    expect(replay.getEventsSince(0)).toEqual([expect.objectContaining({ type: 'chat:event', payload: null, seq: cursors.length })]);
    expect(replay.sizeInBytes()).toBe(Buffer.byteLength('null'));
    expect(replay.getEventsSince(cursors.length)).toEqual([]);
  });

  it('keeps ordinary chat history between distinct gaps', async () => {
    const notice = () => runtime.addNotice({ level: 'info', code: 'update', message: text });
    await notice();
    await notice();
    const event: ChatEvent = { ...status(), agentId: 'ordinary', type: 'agent_message', data: { messageId: 'm', text: 'hello' } };
    publishChatEvent(event);
    await notice();
    await notice();
    expect(replay.getEventsSince(0)?.map(({ seq, payload }) => [seq, payload])).toEqual([
      [2, null], [3, { agentId: 'ordinary', event }], [5, null],
    ]);
  });

  it('signals both replay protocols inside a burst and rechecks access on transcript catch-up', async () => {
    await runtime.addNotice({ level: 'info', code: 'update', message: 'first' });
    const since = replay.getLastSeq();
    await result();
    await runtime.addNotice({ level: 'info', code: 'update', message: 'last' });
    const cursor = replay.getLastSeq();
    expect(replay.getEventsSince(since)).toEqual([expect.objectContaining({ seq: cursor, payload: null })]);
    const fresh = viewer('returning');
    vi.mocked(projectStore.list).mockResolvedValue([]);
    _testing.wss!.emit('connection', fresh.ws);
    await vi.waitFor(() => expect(fresh.count('snapshot')).toBe(1));
    for (const type of ['replay', 'mobile:replay']) {
      fresh.ws.emit('message', JSON.stringify({ type, since, epoch: _testing.mobileEpoch() }));
    }
    await vi.waitFor(() => expect(fresh.count('replay:gap')).toBe(2));
    expect(fresh.count('replay:start')).toBe(0);
    expect(fresh.results()).toHaveLength(0);
    vi.mocked(projectStore.list).mockResolvedValue([{ id: 'project', path: projectPath, name: 'Project' }]);
    expect((await chatPage('returning')).body).toContain(text);
    paired.clear();
    const refused = await chatPage('returning');
    expect(refused.status).toBe(403);
    expect(refused.body).not.toContain(text);
  });
});

describe('installation chat output at the Annex boundary', () => {
  it('delivers the projected text only to authorized viewers and contains transport failures', async () => {
    const bad = viewer('failed'), good = viewer('allowed'), denied = viewer('denied', 'satellite');
    bad.send.mockImplementation(() => { throw new Error(secret + proof); });
    await result();
    expect(bad.send).toHaveBeenCalledTimes(1);
    expect(good.results()).toHaveLength(1);
    expect(JSON.parse(good.results()[0])).toMatchObject({ type: 'chat:event', payload: { agentId, event: {
      sessionId: runtime.getSessionId(), type: 'tool_call_update', data: { content: [{ type: 'text', text }] },
    } } });
    expect(denied.frames).toEqual([]);
    const sinks = JSON.stringify([history, bus, good.frames, denied.frames, replay.getEventsSince(0), vi.mocked(appLog).mock.calls]);
    for (const marker of [secret, proof]) expect(sinks).not.toContain(marker);
  });

  it.each(['unpair', 'revoke', 'replace pairing', 'replace socket', 'dispose', 'same name'])(
    'rechecks the original audience when the subscriber resumes after %s', async change => {
      const original = viewer('first');
      const entered = gate(), held = gate();
      vi.mocked(appendChatEvent).mockImplementationOnce(async event => {
        history.push(event);
        entered.release();
        await held.wait;
      });
      emitResult();
      await entered.wait;
      const late = viewer('late');
      if (change === 'unpair') paired.delete('first');
      if (change === 'revoke') paired.get('first')!.role = 'satellite';
      if (change === 'replace pairing') paired.set('first', freshSavedPairing(original.peer));
      if (change === 'replace socket') _testing.wss!.clients.delete(original.ws);
      if (change === 'dispose' || change === 'same name') {
        const changed = change === 'dispose' ? { ...durable, disposedAt: '2026-01-02' } : { ...durable, id: 'other', name: agentId };
        vi.mocked(agentConfig.listDurable).mockReturnValue([changed] as unknown as ReturnType<typeof agentConfig.listDurable>);
      }
      held.release();
      await runtime.readTranscript();
      expect(bus.some(event => event.type === 'tool_call_update')).toBe(true);
      expect(original.frames).toEqual([]);
      expect(late.frames).toEqual([]);
      expect(replay.getEventsSince(0)).toEqual([expect.objectContaining({ type: 'chat:event', payload: null })]);
    });

  it('cannot redirect a captured delivery to a different agent or session', () => {
    const client = viewer('reader');
    capture()({ ...status(), agentId: 'other' });
    capture()({ ...status(), sessionId: 'other' });
    expect(client.frames).toEqual([]);
  });

  it('excludes a viewer that gains read access after capture', () => {
    const original = viewer('original'), late = viewer('late', 'satellite');
    const pending = capture();
    paired.get('late')!.role = 'controller';
    pending(status());
    expect([original, late].map(client => client.count('chat:event'))).toEqual([1, 0]);
    capture()(status());
    expect(late.count('chat:event')).toBe(1);
  });

  it('never transfers pending output to a replacement reverse subscription for the same member', async () => {
    vi.mocked(projectStore.list).mockResolvedValue([]);
    const member = freshSavedPairing({ ...TEST_CONTROLLER, role: 'member' as const, kind: 'desktop' as const });
    paired.set(member.fingerprint, member);
    const subscribe = async () => {
      const frames: string[] = [];
      const handle = _testing.subscribeReverse({
        fingerprint: member.fingerprint, role: 'member', pin: member.tlsCertificateFingerprint, via: 'reverse',
      }, { send: frame => { frames.push(frame); return true; }, end: vi.fn() });
      expect(handle).not.toBeNull();
      await vi.waitFor(() => expect(frames.some(frame => JSON.parse(frame).type === 'snapshot')).toBe(true));
      return { handle: handle!, results: () => frames.filter(frame => frame.includes(text)) };
    };
    const first = await subscribe();
    const entered = gate(), held = gate();
    vi.mocked(appendChatEvent).mockImplementationOnce(async event => { history.push(event); entered.release(); await held.wait; });
    emitResult();
    await entered.wait;
    first.handle.close();
    const replacement = await subscribe().finally(held.release);
    await runtime.readTranscript();
    expect(first.results()).toHaveLength(0);
    expect(replacement.results()).toHaveLength(0);
    bus.length = 0;
    await result();
    expect(replacement.results()).toHaveLength(1);
  });

  it('checks each socket again when the first send revokes another viewer', async () => {
    const first = viewer('first'), revoked = viewer('revoked'), third = viewer('third');
    first.send.mockImplementation(frame => { first.frames.push(frame); paired.delete('revoked'); });
    await result();
    expect([first, revoked, third].map(client => client.results().length)).toEqual([1, 0, 1]);
  });

  it.each(['live', 'retire', 'session', 'unpair', 'revoke'])('checks frames held behind the first snapshot at flush (%s)', async change => {
    const held = gate();
    vi.mocked(projectStore.list).mockImplementation(async () => { await held.wait; return []; });
    const client = viewer('waiting');
    _testing.wss!.emit('connection', client.ws);
    await result();
    expect(client.results()).toHaveLength(0);
    expect(_testing.heldBytes(client.ws)).toBeGreaterThan(0);
    if (change === 'retire') owned = false;
    if (change === 'session') await runtime.clearContext();
    if (change === 'unpair') paired.clear();
    if (change === 'revoke') paired.get('waiting')!.role = 'satellite';
    held.release();
    await vi.waitFor(() => expect(client.count('snapshot')).toBe(1));
    expect(_testing.heldBytes(client.ws)).toBeUndefined();
    expect(client.results()).toHaveLength(change === 'live' ? 1 : 0);
  });

  it.each(['before', 'after'])('retires %s the append handoff and checks authorized history independently', async when => {
    const client = viewer('reader');
    const entered = gate(), held = gate();
    if (when === 'before') {
      const { media } = runtime as unknown as { media: import('./agent-runtime/chat-media').ChatMediaPolicy };
      vi.spyOn(media, 'apply').mockImplementationOnce(async draft => { entered.release(); await held.wait; return draft; });
    } else {
      vi.mocked(appendChatEvent).mockImplementationOnce(async event => { history.push(event); entered.release(); await held.wait; });
    }
    emitResult();
    await entered.wait;
    owned = false;
    held.release();
    await runtime.readTranscript();
    expect(bus).toEqual([]);
    expect(client.frames).toEqual([]);
    const page = await chatPage('reader');
    expect(page.status).toBe(200);
    expect(page.body.includes(text)).toBe(when === 'after');
    expect(JSON.stringify(history).includes(text)).toBe(when === 'after');
    paired.clear();
    const refused = await chatPage('reader');
    expect(refused.status).toBe(403);
    expect(refused.body).not.toContain(text);
  });

  it('records only a gap when the last viewer is lost at broadcast', () => {
    const client = viewer('original');
    _testing.pushChatStatus(status(), new Map([[client.ws, () => false]]));
    expect(client.frames).toEqual([]);
    expect(replay.getEventsSince(0)).toEqual([expect.objectContaining({ type: 'chat:event', payload: null })]);
  });

  it.each(['allowed', 'excluded', 'offline'])('forces a gap and a fresh cursor for both replay protocols (%s)', async access => {
    const client = access === 'offline' ? undefined : viewer('original', access === 'allowed' ? 'controller' : 'satellite');
    const since = replay.getLastSeq();
    await result();
    expect(client?.results() ?? []).toHaveLength(access === 'allowed' ? 1 : 0);
    if (client) _testing.wss!.clients.delete(client.ws);
    const cursor = replay.getLastSeq();
    expect(cursor).toBe(since + 1);
    expect(replay.getEventsSince(since)).toEqual([expect.objectContaining({ type: 'chat:event', payload: null, seq: cursor })]);
    vi.mocked(projectStore.list).mockResolvedValue([]);
    const fresh = viewer('original');
    _testing.wss!.emit('connection', fresh.ws);
    await vi.waitFor(() => expect(fresh.count('snapshot')).toBe(1));
    const snapshot = fresh.frames.map(frame => JSON.parse(frame)).find(frame => frame.type === 'snapshot');
    expect(snapshot.payload.lastSeq).toBe(cursor);
    for (const type of ['replay', 'mobile:replay']) {
      fresh.ws.emit('message', JSON.stringify({ type, since, epoch: _testing.mobileEpoch() }));
    }
    await vi.waitFor(() => expect(fresh.count('replay:gap')).toBe(2));
    expect(fresh.count('replay:start')).toBe(0);
    expect(fresh.results()).toHaveLength(0);
  });

  it('fails closed for absent delivery and isolates a re-subscription of exactly the same callback', () => {
    const listener = vi.fn(), deliver = vi.fn();
    const off = onChatEvent(listener, () => undefined);
    capture()(status());
    expect(listener).not.toHaveBeenCalled();
    off();
    const unsubscribe = onChatEvent(listener, () => deliver);
    const pending = capture();
    unsubscribe();
    onChatEvent(listener, () => deliver);
    pending(status());
    expect(deliver).not.toHaveBeenCalled();
    capture()(status());
    expect(deliver).toHaveBeenCalledTimes(1);
    publishChatEvent(status());
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('broadcasts the same ordinary status after a scoped push, then deduplicates full broadcasts', () => {
    const first = viewer('first');
    const pending = capture();
    const second = viewer('second');
    pending(status());
    expect([first, second].map(client => client.count('agent:status'))).toEqual([1, 0]);
    publishChatEvent(status());
    publishChatEvent(status());
    expect([first, second].map(client => client.count('agent:status'))).toEqual([2, 1]);
  });

  it('limits identical scoped statuses to one per eligible transition, never per streamed chunk', () => {
    const client = viewer('reader');
    for (let i = 0; i < 3; i++) {
      capture()(status());
      for (let j = 0; j < 10; j++) {
        capture()({ ...status(), type: 'agent_message_chunk', data: { messageId: 'm', text: 'x' } });
      }
    }
    expect(client.count('chat:event')).toBe(33);
    expect(client.count('agent:status')).toBe(3);
  });
});


const desktopViewer = (fingerprint: string, role: AnnexPeer['role'] = 'controller'): ReturnType<typeof viewer> => viewer(fingerprint, role, 'desktop');

describe('complete remote observation contract', () => {
  const emitter = () => runtime as unknown as { emit(draft: ChatEventDraft): Promise<void> };
  const observations = (frames: string[]) => frames.map(frame => JSON.parse(frame) as { type: string; payload: { state?: { turnState: string; pendingQuestions: unknown[]; pendingPermissions: unknown[] } } })
    .filter(frame => frame.type === 'agent:observation').map(frame => frame.payload.state!);

  it('leaves phone snapshots and replay cursors unchanged without touching observation-only stores', async () => {
    const phone = viewer('phone-reader');
    const read = vi.spyOn(runtime, 'readSessionFold');
    const witness = vi.spyOn(runtime, 'captureObservationWitness');
    const before = replay.getLastSeq();
    const built: Parameters<typeof _testing.prepareSnapshotObservations>[0] = {
      payload: { protocolVersion: 2, projects: [], agents: { project: [{ id: agentId, status: 'running' }] } },
      icons: { iconCount: 0, iconBytes: 0, iconsLeftOut: 0 }, iconRefs: { agents: {}, projects: {} },
    };
    try {
      await _testing.prepareSnapshotObservations(built);
      _testing.pushAgentObservation(agentId);
      await Promise.resolve();
      const frame = _testing.snapshotFrame(built, 'connect', 'inline', undefined, 2, [], phone.ws);
      expect(JSON.parse(frame).payload).not.toHaveProperty('agentObservation');
      expect(phone.count('agent:observation')).toBe(0);
      expect(replay.getLastSeq()).toBe(before);
      expect(read).not.toHaveBeenCalled();
      expect(witness).not.toHaveBeenCalled();
    } finally { witness.mockRestore(); read.mockRestore(); }
  });

  it('gives a phone the seq of an observation and nothing else, live and on replay, so its cursor has no hole', async () => {
    const desktop = desktopViewer('desktop-reader'), phone = viewer('phone-reader');
    // It says nothing about itself, as a Clubhouse Go from before `client=mobile`: its pairing says it's a phone.
    _testing.wss!.emit('connection', phone.ws);
    await vi.waitFor(() => expect(phone.count('snapshot')).toBe(1));
    const before = replay.getLastSeq();
    _testing.pushAgentObservation(agentId);
    await vi.waitFor(() => expect(desktop.count('agent:observation')).toBe(1));
    expect(desktop.count('seq:skipped')).toBe(0);
    expect(phone.count('agent:observation')).toBe(0);
    const skipped = () => phone.frames.map(frame => JSON.parse(frame)).filter(frame => frame.type === 'seq:skipped');
    expect(skipped()).toEqual([{ type: 'seq:skipped', seq: before + 1 }]);
    phone.ws.emit('message', JSON.stringify({ type: 'mobile:replay', since: before, epoch: _testing.mobileEpoch() }));
    await vi.waitFor(() => expect(phone.count('replay:end')).toBe(1));
    expect(phone.count('replay:gap')).toBe(0);
    expect(skipped()).toEqual([{ type: 'seq:skipped', seq: before + 1 }, { type: 'seq:skipped', seq: before + 1, replayed: true }]);
    phone.ws.emit('close', 1000);
  });

  it('sends observation state only to authorized desktops in a mixed desktop/phone audience', async () => {
    const desktop = desktopViewer('desktop-reader'), phone = viewer('phone-reader');
    const before = replay.getLastSeq();
    _testing.pushAgentObservation(agentId);
    await vi.waitFor(() => expect(desktop.count('agent:observation')).toBe(1));
    expect(phone.count('agent:observation')).toBe(0);
    expect(replay.getLastSeq()).toBe(before + 1);
    const built: Parameters<typeof _testing.prepareSnapshotObservations>[0] = {
      payload: { protocolVersion: 2, projects: [], agents: { project: [{ id: agentId, status: 'running' }] } },
      icons: { iconCount: 0, iconBytes: 0, iconsLeftOut: 0 }, iconRefs: { agents: {}, projects: {} },
    };
    await _testing.prepareSnapshotObservations(built);
    const encode = (ws: WebSocket): Record<string, unknown> => JSON.parse(_testing.snapshotFrame(built, 'connect', 'inline', undefined, 2, [], ws)).payload;
    expect(encode(desktop.ws)).toHaveProperty('agentObservation');
    expect(encode(phone.ws)).not.toHaveProperty('agentObservation');
    paired.get('desktop-reader')!.kind = 'phone';
    const retired = replay.getLastSeq();
    _testing.pushAgentObservation(agentId);
    await Promise.resolve();
    expect(replay.getLastSeq()).toBe(retired);
    expect(encode(desktop.ws)).not.toHaveProperty('agentObservation');
  });

  it.each([false, true])('uses a direct runtime witness when Annex starts after the pending installation question (revoke=%s)', async revoke => {
    stop(); // No Annex capture listener exists while this runtime produces its pending question.
    driver.last.emit({ type: 'session_state', data: { state: 'waiting_input' } });
    await vi.waitFor(() => expect(runtime.getState()).toBe('waiting_input'));
    await emitter().emit({ type: 'question', data: { requestId: 'before-annex', questions: [{
      id: 'one', prompt: 'Private question predating Annex', allowFreeText: true,
    }] } });
    const fold = await runtime.readSessionFold();
    start();
    const client = desktopViewer('reader');
    const registration = agentRegistry.get(agentId), session = runtime.getSessionId();
    const held = gate(), entered = gate();
    const read = vi.spyOn(runtime, 'readSessionFold').mockImplementationOnce(async () => {
      entered.release(); await held.wait; return fold;
    });
    const built: Parameters<typeof _testing.prepareSnapshotObservations>[0] = {
      payload: { protocolVersion: 2, projects: [], agents: { project: [{ id: agentId, status: 'running' }] } },
      icons: { iconCount: 0, iconBytes: 0, iconsLeftOut: 0 }, iconRefs: { agents: {}, projects: {} },
    };
    const pending = _testing.prepareSnapshotObservations(built);
    try {
      await entered.wait;
      if (revoke) owned = false;
      held.release(); await pending;
      expect(agentRegistry.get(agentId)).toBe(registration);
      expect(runtime.getSessionId()).toBe(session);
      expect(runtime.getState()).toBe('waiting_input');
      const frame = _testing.snapshotFrame(built, 'connect', 'inline', undefined, 2, [], client.ws);
      if (revoke) {
        expect(JSON.parse(frame).payload).not.toHaveProperty('agentObservation');
        expect(frame).not.toContain('Private question predating Annex');
        expect(await _testing.captureAgentObservation(agentId)).toBeNull();
        expect(read).toHaveBeenCalledTimes(1); // Lost ownership cannot start another read.
      } else {
        expect(JSON.parse(frame).payload.agentObservation.states[agentId].pendingQuestions).toHaveLength(1);
        expect(frame).toContain('Private question predating Annex');
      }
    } finally { held.release(); await pending; read.mockRestore(); }
  });

  it('withholds completeness when the runtime cannot supply an observation witness', async () => {
    desktopViewer('reader');
    const witness = vi.spyOn(runtime, 'captureObservationWitness').mockReturnValue(undefined);
    const read = vi.spyOn(runtime, 'readSessionFold');
    try {
      expect(await _testing.captureAgentObservation(agentId)).toBeNull();
      expect(read).not.toHaveBeenCalled();
    } finally { read.mockRestore(); witness.mockRestore(); }
  });

  it('publishes pending-question changes despite identical chat detailed status, only to the captured live audience', async () => {
    const allowed = desktopViewer('reader'), denied = desktopViewer('excluded', 'satellite');
    driver.last.emit({ type: 'session_state', data: { state: 'waiting_input' } });
    await vi.waitFor(() => expect(runtime.getState()).toBe('waiting_input'));
    await runtime.readTranscript();
    await emitter().emit({ type: 'question', data: { requestId: 'first', questions: [{ id: 'one', prompt: 'First question password=syntheticQuestionSecret', allowFreeText: true }] } });
    await vi.waitFor(() => expect(observations(allowed.frames).some(state => state.pendingQuestions.length === 1)).toBe(true));
    const statusCount = allowed.count('agent:status');
    await emitter().emit({ type: 'question_resolved', data: { requestId: 'first', answers: {} } });
    await emitter().emit({ type: 'question', data: { requestId: 'second', questions: [{ id: 'two', prompt: 'Second question', allowFreeText: true }] } });
    await vi.waitFor(() => expect(JSON.stringify(observations(allowed.frames))).toContain('Second question'));
    expect(allowed.count('agent:status')).toBe(statusCount);
    expect(denied.count('agent:observation')).toBe(0);
    expect(JSON.stringify(observations(allowed.frames))).not.toMatch(/syntheticQuestionSecret|requestId|optionId/);
    expect(JSON.stringify(replay.getEventsSince(0))).not.toContain('Second question');
  });

  it('publishes changed permission summaries without raw approval inputs or detailed-status changes', async () => {
    const allowed = desktopViewer('reader'), denied = desktopViewer('excluded', 'satellite');
    driver.last.emit({ type: 'session_state', data: { state: 'waiting_permission' } });
    await vi.waitFor(() => expect(runtime.getState()).toBe('waiting_permission'));
    await runtime.readTranscript();
    await emitter().emit({ type: 'permission_request', data: { requestId: 'first', title: 'Read repository',
      rawInput: { password: 'syntheticPermissionSecret' }, options: [{ optionId: 'private-approval-id', kind: 'allow_once', label: 'Allow' }] } });
    await vi.waitFor(() => expect(JSON.stringify(observations(allowed.frames))).toContain('Read repository'));
    const statusCount = allowed.count('agent:status');
    await emitter().emit({ type: 'permission_resolved', data: { requestId: 'first', decision: 'deny', by: 'user' } });
    await emitter().emit({ type: 'permission_request', data: { requestId: 'second', title: 'Write repository',
      options: [{ optionId: 'private-approval-id', kind: 'allow_once', label: 'Allow' }] } });
    await vi.waitFor(() => expect(JSON.stringify(observations(allowed.frames))).toContain('Write repository'));
    expect(allowed.count('agent:status')).toBe(statusCount);
    expect(denied.count('agent:observation')).toBe(0);
    expect(JSON.stringify(observations(allowed.frames))).not.toMatch(/syntheticPermissionSecret|private-approval-id|rawInput|requestId/);
  });

  it.each(['pairing', 'runtime', 'nonce', 'session', 'installation', 'socket', 'project'] as const)('rechecks %s after an asynchronous summary read, with no late-audience delivery', async change => {
    const original = desktopViewer('original');
    driver.last.emit({ type: 'session_state', data: { state: 'waiting_input' } });
    await vi.waitFor(() => expect(runtime.getState()).toBe('waiting_input'));
    await runtime.readTranscript();
    await new Promise<void>(resolve => setImmediate(resolve));
    const held = gate();
    const read = vi.spyOn(runtime, 'readSessionFold').mockImplementationOnce(async () => {
      await held.wait;
      return chatSessionFoldOf([{ ...status(), type: 'question', data: { requestId: 'pending', questions: [{ id: 'one', prompt: 'Private held question', allowFreeText: true }] } }]);
    });
    const pending = _testing.captureAgentObservation(agentId);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(read).toHaveBeenCalledTimes(1);
    const late = desktopViewer('late');
    if (change === 'pairing') paired.delete('original');
    if (change === 'runtime') clearChatRuntimes();
    if (change === 'nonce') agentRegistry.get(agentId)!.nonce = 'replacement';
    if (change === 'session') (runtime as unknown as { sessionId: string }).sessionId = 'replacement';
    if (change === 'installation') owned = false;
    if (change === 'socket') _testing.wss!.clients.delete(original.ws);
    if (change === 'project') vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 1, pending: false });
    held.release();
    const captured = await pending;
    expect(captured === null || !captured.current() || !captured.audience.get(original.ws)?.()).toBe(true);
    expect(captured?.audience.has(late.ws) ?? false).toBe(false);
    expect([...original.frames, ...late.frames].join('')).not.toContain('Private held question');
    read.mockRestore();
  });

  it('orders newer pending summaries after earlier reads and discards the superseded result', async () => {
    const allowed = desktopViewer('reader');
    driver.last.emit({ type: 'session_state', data: { state: 'waiting_input' } });
    await vi.waitFor(() => expect(runtime.getState()).toBe('waiting_input'));
    await runtime.readTranscript();
    await new Promise<void>(resolve => setImmediate(resolve));
    const question = (prompt: string): ChatEvent => ({ ...status(), type: 'question', data: {
      requestId: prompt, questions: [{ id: 'one', prompt, allowFreeText: true }],
    } });
    const held = gate();
    const read = vi.spyOn(runtime, 'readSessionFold').mockResolvedValue(chatSessionFoldOf([question('New pending summary')]))
      .mockImplementationOnce(async () => { await held.wait; return chatSessionFoldOf([question('Superseded pending summary')]); });
    _testing.pushAgentObservation(agentId);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(read).toHaveBeenCalledTimes(1);
    _testing.pushAgentObservation(agentId);
    expect(read).toHaveBeenCalledTimes(1);
    held.release();
    await vi.waitFor(() => expect(JSON.stringify(observations(allowed.frames))).toContain('New pending summary'));
    expect(JSON.stringify(observations(allowed.frames))).not.toContain('Superseded pending summary');
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(2);
    read.mockRestore();
  });

  it('includes complete state only in the authorized socket snapshot; old snapshot encoding remains valid', async () => {
    const allowed = desktopViewer('reader'), denied = desktopViewer('excluded', 'satellite');
    const built: Parameters<typeof _testing.prepareSnapshotObservations>[0] = {
      payload: { protocolVersion: 2, projects: [], agents: { project: [{ id: agentId, status: 'running' }] } },
      icons: { iconCount: 0, iconBytes: 0, iconsLeftOut: 0 }, iconRefs: { agents: {}, projects: {} },
    };
    await _testing.prepareSnapshotObservations(built);
    const encode = (ws?: WebSocket) => JSON.parse(_testing.snapshotFrame(built, 'connect', 'inline', undefined, 2, [], ws)).payload;
    expect(encode(allowed.ws)).toMatchObject({ protocolVersion: 2, agentObservation: { version: 1, states: { [agentId]: { running: true, runtime: 'chat', pendingQuestions: [], pendingPermissions: [] } } } });
    expect(encode(denied.ws)).not.toHaveProperty('agentObservation');
    expect(encode()).not.toHaveProperty('agentObservation');
    paired.delete('reader');
    expect(encode(allowed.ws)).not.toHaveProperty('agentObservation');
  });
});
