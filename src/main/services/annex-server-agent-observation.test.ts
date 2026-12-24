import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './__fixtures__/annex-server-parent-mocks';
import { EventEmitter } from 'events';
import type { WebSocket } from 'ws';
import { CHAT_CONTRACT_VERSION, type ChatEvent, type ChatEventDraft } from '../../shared/chat';
import { chatSessionFoldOf } from '../../shared/chat/session-folds';
import type { AnnexPeer } from '../../shared/types';
import { TEST_CONTROLLER } from './__fixtures__/annex-server-harness';
import { _testing, start, stop } from './annex-server';
import * as tls from './annex-tls';
import * as peers from './annex-peers';
import * as replay from './annex-event-replay';
import { freshSavedPairing } from './annex-pairing-incarnation';
import * as agentConfig from './agent-config';
import * as projectStore from './project-store';
import { groupProjectRegistry } from './group-project-registry';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as themeService from './theme-service';
import { agentRegistry } from './agent-registry';
import { ChatAgentRuntime, registerChatRuntime, clearChatRuntimes } from './agent-runtime';
import { FakeChatDriver } from './agent-runtime/fake-chat-driver';
import { publishChatEvent, removeAllChatEventListeners } from './agent-runtime/chat-event-bus';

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
const paired = new Map<string, AnnexPeer>();
let driver: FakeChatDriver, runtime: ChatAgentRuntime;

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
  return { ws, frames, count: (type: string) => frames.filter(frame => JSON.parse(frame).type === type).length };
}

function status(): ChatEvent {
  return { v: CHAT_CONTRACT_VERSION, agentId, sessionId: runtime.getSessionId(), seq: 9, ts: 10,
    type: 'session_state', data: { state: 'running' } };
}

beforeEach(async () => {
  paired.clear();
  vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 0, pending: false });
  history.length = 0;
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
  });
  agentRegistry.register(agentId, { projectPath, runtime: 'chat', orchestrator: 'claude-code', nonce: 'fixture' });
  registerChatRuntime(runtime);
  await runtime.start();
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

const desktopViewer = (fingerprint: string, role: AnnexPeer['role'] = 'controller'): ReturnType<typeof viewer> => viewer(fingerprint, role, 'desktop');

describe('chat status for a limited audience', () => {
  it('records only a gap when the last viewer is lost at broadcast', () => {
    const client = viewer('original');
    _testing.pushChatStatus(status(), new Map([[client.ws, () => false]]));
    expect(client.frames).toEqual([]);
    expect(replay.getEventsSince(0)).toEqual([expect.objectContaining({ type: 'chat:event', payload: null })]);
  });

  it('broadcasts the same status to everyone after a limited push, then deduplicates full broadcasts', () => {
    const first = viewer('first'), second = viewer('second');
    _testing.pushChatStatus(status(), new Map([[first.ws, () => true]]));
    expect([first, second].map(client => client.count('agent:status'))).toEqual([1, 0]);
    publishChatEvent(status());
    publishChatEvent(status());
    expect([first, second].map(client => client.count('agent:status'))).toEqual([2, 1]);
  });
});

describe('complete remote observation contract', () => {
  const emitter = () => runtime as unknown as { emit(draft: ChatEventDraft): Promise<void> };
  /** Takes the driver session away from the runtime, which keeps everything else. Returns how to put it back. */
  const detachDriverSession = () => {
    const held = runtime as unknown as { session: unknown };
    const { session } = held;
    held.session = undefined;
    return () => { held.session = session; };
  };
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

  it.each([false, true])('uses a direct runtime witness when Annex starts after the pending question (session lost=%s)', async lost => {
    stop(); // No Annex listener exists while this runtime produces its pending question.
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
    let restore: (() => void) | undefined;
    try {
      await entered.wait;
      if (lost) restore = detachDriverSession();
      held.release(); await pending;
      expect(agentRegistry.get(agentId)).toBe(registration);
      expect(runtime.getSessionId()).toBe(session);
      expect(runtime.getState()).toBe('waiting_input');
      const frame = _testing.snapshotFrame(built, 'connect', 'inline', undefined, 2, [], client.ws);
      if (lost) {
        expect(JSON.parse(frame).payload).not.toHaveProperty('agentObservation');
        expect(frame).not.toContain('Private question predating Annex');
        expect(await _testing.captureAgentObservation(agentId)).toBeNull();
        expect(read).toHaveBeenCalledTimes(1); // A lost session cannot start another read.
      } else {
        expect(JSON.parse(frame).payload.agentObservation.states[agentId].pendingQuestions).toHaveLength(1);
        expect(frame).toContain('Private question predating Annex');
      }
    } finally { restore?.(); held.release(); await pending; read.mockRestore(); }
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
    expect(JSON.stringify(replay.getEventsSince(0))).not.toContain('pendingQuestions');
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

  it.each(['pairing', 'runtime', 'nonce', 'session', 'driver session', 'socket', 'project'] as const)('rechecks %s after an asynchronous summary read, with no late-audience delivery', async change => {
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
    const restore = change === 'driver session' ? detachDriverSession() : undefined;
    if (change === 'socket') _testing.wss!.clients.delete(original.ws);
    if (change === 'project') vi.mocked(projectStore.projectRegistryMutationState).mockReturnValue({ generation: 1, pending: false });
    held.release();
    const captured = await pending;
    expect(captured === null || !captured.current() || !captured.audience.get(original.ws)?.()).toBe(true);
    expect(captured?.audience.has(late.ws) ?? false).toBe(false);
    expect([...original.frames, ...late.frames].join('')).not.toContain('Private held question');
    restore?.();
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
