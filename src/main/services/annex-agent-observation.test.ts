import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { CHAT_CONTRACT_VERSION, type ChatEvent } from '../../shared/chat/events';
import { chatSessionFold, chatSessionFoldOf, type ChatSessionFold } from '../../shared/chat/session-folds';
import type { DurableAgentConfig } from '../../shared/types';
import type { AgentRegistration } from './agent-registry';
import * as summaries from './agent-runtime/pending-interaction-summary';
import {
  captureAgentObservation, noteObservationPushed, observationDurablePath, observationEpoch,
  observationProjectPaths, observationRevisions, ptyObservationListeners,
} from './annex-agent-observation';

const deps = vi.hoisted(() => ({
  registration: vi.fn<(id: string) => AgentRegistration | undefined>(),
  config: vi.fn<(path: string, id: string) => DurableAgentConfig | undefined>(),
  runtime: vi.fn(), processIdentity: vi.fn(), projects: vi.fn(), log: vi.fn(),
  quick: new Set<string>(), hasAudience: vi.fn(), canObserve: vi.fn(), captureSocket: vi.fn(),
  wss: undefined as { clients: Set<WebSocket> } | undefined,
  tlsServer: true, serverGeneration: 1, mobileCommands: { epoch: 1 },
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: deps.registration } }));
vi.mock('./agent-config', () => ({ peekCachedDurableConfig: deps.config }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: deps.runtime }));
vi.mock('./pty-manager', () => ({ processIdentity: deps.processIdentity }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: deps.projects }));
vi.mock('./annex-quick-agents', () => ({ trackedQuickAgents: deps.quick }));
vi.mock('./annex-live-frames', () => ({ hasObservationAudience: deps.hasAudience, canObserveAgentState: deps.canObserve }));
vi.mock('./annex-sockets', () => deps);
vi.mock('./log-service', () => ({ appLog: deps.log }));

const id = 'durable-a';
const projectPath = path.resolve('current');
const savedPath = path.resolve('saved');
// Socket identity is all this module needs. No transport is opened.
const viewer = { protocol: 'viewer' } as WebSocket;
const other = { protocol: 'other' } as WebSocket;
const durable: DurableAgentConfig = { id, name: 'Ada', color: 'blue', createdAt: '2026-01-01' };

function chatRuntime() {
  return {
    kind: 'chat',
    getSessionId: vi.fn(() => 'session'),
    getNativeSessionId: vi.fn(() => 'native'),
    getDisplayRunId: vi.fn(() => 'display'),
    witness: vi.fn(() => true),
    captureObservationWitness() { return this.witness; },
    isRunning: vi.fn(() => true),
    getState: vi.fn(() => 'running'),
    getTurnState: vi.fn(() => 'waiting_input'),
    readSessionFold: vi.fn(async () => chatSessionFold()),
  };
}

function requests(label: string, agentId = id, sessionId = 'session'): ChatEvent[] {
  const base = { v: CHAT_CONTRACT_VERSION, agentId, sessionId, ts: 1 };
  return [
    { ...base, seq: 1, type: 'question', data: {
      requestId: 'q-' + label, questions: [{ id: 'q', prompt: label, allowFreeText: true }],
    } },
    { ...base, seq: 2, type: 'permission_request', data: { requestId: 'p-' + label, title: label, options: [] } },
  ];
}

function deferredFold() {
  let resolve!: (fold: ChatSessionFold) => void;
  const promise = new Promise<ChatSessionFold>(done => { resolve = done; });
  return { promise, resolve };
}

let registration: AgentRegistration;
let chat: ReturnType<typeof chatRuntime>;

beforeEach(() => {
  vi.useFakeTimers();
  deps.wss = { clients: new Set([viewer]) };
  deps.tlsServer = true;
  deps.serverGeneration = 1;
  deps.mobileCommands.epoch = 1;
  deps.hasAudience.mockReturnValue(true);
  deps.canObserve.mockReturnValue(true);
  deps.captureSocket.mockReturnValue({ same: () => true });
  deps.projects.mockReturnValue({ generation: 1, pending: false });
  deps.config.mockReturnValue(durable);
  registration = { projectPath, nonce: 'nonce', orchestrator: 'claude-code', runtime: 'chat' };
  deps.registration.mockReturnValue(registration);
  chat = chatRuntime();
  deps.runtime.mockReturnValue(chat);
});

afterEach(() => {
  observationProjectPaths.clear();
  observationRevisions.clear();
  ptyObservationListeners.clear();
  deps.quick.clear();
  deps.wss = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('observation state', () => {
  it('advances the global epoch on each push without changing individual revisions', () => {
    observationRevisions.set(id, 7);
    const before = observationEpoch;
    noteObservationPushed();
    noteObservationPushed();
    expect(observationEpoch).toBe(before + 2);
    expect(observationRevisions.get(id)).toBe(7);
  });

  it('prefers the live registration and falls back to the saved path when unregistered', () => {
    observationProjectPaths.set(id, savedPath);
    expect(observationDurablePath(id)).toBe(projectPath);
    expect(deps.config).toHaveBeenCalledWith(projectPath, id);
    deps.registration.mockReturnValue(undefined);
    expect(observationDurablePath(id)).toBe(savedPath);
    expect(deps.config).toHaveBeenCalledWith(savedPath, id);
  });

  it.each<[string, () => void]>([
    ['a tracked quick agent', () => deps.quick.add(id)],
    ['an agent with no known project', () => deps.registration.mockReturnValue(undefined)],
  ])('never queries the durable cache for %s', async (_, setup) => {
    setup();
    expect(observationDurablePath(id)).toBeUndefined();
    expect(await captureAgentObservation(id)).toBeNull();
    expect(deps.config).not.toHaveBeenCalled();
  });

  it.each<[string, DurableAgentConfig | undefined]>([
    ['missing', undefined],
    ['disposed', { ...durable, disposedAt: '2026-01-02' }],
    ['controller-owned', { ...durable, controllerHelper: true }],
  ])('excludes %s configs before taking socket witnesses', async (_, config) => {
    deps.config.mockReturnValue(config);
    expect(observationDurablePath(id)).toBeUndefined();
    expect(await captureAgentObservation(id)).toBeNull();
    expect(deps.captureSocket).not.toHaveBeenCalled();
  });
});

describe('capture admission and state', () => {
  it.each<[string, () => void]>([
    ['no server', () => { deps.wss = undefined; }],
    ['no TLS', () => { deps.tlsServer = false; }],
    ['no audience', () => deps.hasAudience.mockReturnValue(false)],
  ])('avoids runtime lookups with %s', async (_, setup) => {
    setup();
    expect(await captureAgentObservation(id)).toBeNull();
    expect(deps.runtime).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['a pending registry mutation', () => deps.projects.mockReturnValue({ generation: 2, pending: true })],
    ['no nonce', () => { registration.nonce = undefined; }],
    ['an expired witness', () => chat.witness.mockReturnValue(false)],
    ['a stopped chat', () => chat.isRunning.mockReturnValue(false)],
  ])('stops before socket capture with %s', async (_, setup) => {
    setup();
    expect(await captureAgentObservation(id)).toBeNull();
    expect(deps.captureSocket).not.toHaveBeenCalled();
  });

  it.each([
    { lastSleep: { reason: 'exited' as const, exitCode: 0, at: '2026-01-02' }, sleepReason: 'exited', exitCode: 0 },
    { lastSleep: undefined, sleepReason: null, exitCode: null },
  ])('reports an unregistered durable as idle with sleep reason $sleepReason', async ({ lastSleep, sleepReason, exitCode }) => {
    deps.registration.mockReturnValue(undefined);
    deps.runtime.mockReturnValue(undefined);
    observationProjectPaths.set(id, savedPath);
    deps.config.mockReturnValue({ ...durable, lastSleep });
    expect((await captureAgentObservation(id))?.state).toEqual({
      running: false, runtime: null, turnState: 'idle', sleepReason, exitCode,
      pendingQuestions: [], pendingPermissions: [],
    });
  });

  it('reports an unknown turn for a headless registration with no runtime', async () => {
    registration.runtime = 'headless';
    deps.runtime.mockReturnValue(undefined);
    expect((await captureAgentObservation(id))?.state).toMatchObject({
      running: true, runtime: 'headless', turnState: 'unknown',
    });
  });

  it('honors a supplied turn without reading the waiting runtime and tracks revisions per agent', async () => {
    observationProjectPaths.set(id, savedPath);
    deps.config.mockImplementation((root, key) => root === projectPath && key === id ? durable : undefined);
    const captured = await captureAgentObservation(id, undefined, 'starting');
    expect(captured?.state).toEqual({
      running: true, runtime: 'chat', turnState: 'starting', pendingQuestions: [], pendingPermissions: [],
    });
    expect(chat.readSessionFold).not.toHaveBeenCalled();
    observationRevisions.set('unrelated', 1);
    expect(captured.current()).toBe(true);
    observationRevisions.set(id, 1);
    expect(captured.current()).toBe(false);
    expect(captured.audience.get(viewer)()).toBe(false);
  });

  it('ties a PTY capture to its process and keeps listeners independent of revisions', async () => {
    const off = vi.fn();
    ptyObservationListeners.set(id, off);
    registration.runtime = 'pty';
    deps.runtime.mockReturnValue({ kind: 'pty', getState: () => 'waiting_input' });
    deps.processIdentity.mockReturnValue('pty:1:500');
    const captured = await captureAgentObservation(id);
    expect(captured?.state).toMatchObject({ runtime: 'pty', running: true, turnState: 'waiting_input' });
    deps.processIdentity.mockReturnValue('pty:2:500');
    expect(captured.current()).toBe(false);
    observationRevisions.set(id, 2);
    expect(ptyObservationListeners.get(id)).toBe(off);
    expect(off).not.toHaveBeenCalled();
  });

  it('maps a sleeping process to unknown and rejects a state outside the display schema', async () => {
    registration.runtime = 'pty';
    deps.runtime.mockReturnValue({ kind: 'pty', getState: () => 'sleeping' });
    expect((await captureAgentObservation(id))?.state.turnState).toBe('unknown');
    deps.runtime.mockReturnValue({ kind: 'pty', getState: () => 'invalid' });
    expect(await captureAgentObservation(id)).toBeNull();
  });
});

describe('observation freshness', () => {
  it.each<[string, () => void]>([
    ['server replacement', () => { deps.wss = { clients: new Set([viewer]) }; }],
    ['TLS shutdown', () => { deps.tlsServer = false; }],
    ['server restart', () => { deps.serverGeneration++; }],
    ['command epoch change', () => { deps.mobileCommands.epoch++; }],
    ['registry write', () => deps.projects.mockReturnValue({ generation: 1, pending: true })],
    ['registry change', () => deps.projects.mockReturnValue({ generation: 2, pending: false })],
    ['durable removal', () => deps.config.mockReturnValue(undefined)],
    ['controller takeover', () => deps.config.mockReturnValue({ ...durable, controllerHelper: true })],
    ['durable replacement', () => deps.config.mockReturnValue({ ...durable, createdAt: '2026-01-02' })],
    ['re-registration', () => deps.registration.mockReturnValue({ ...registration })],
    ['nonce rotation', () => { registration.nonce = 'next'; }],
    ['runtime kind change', () => { registration.runtime = 'pty'; }],
    ['project move', () => { registration.projectPath = savedPath; }],
    ['witness expiry', () => chat.witness.mockReturnValue(false)],
    ['native session change', () => chat.getNativeSessionId.mockReturnValue('new')],
    ['display run change', () => chat.getDisplayRunId.mockReturnValue('new')],
    ['chat stop', () => chat.isRunning.mockReturnValue(false)],
    ['chat error', () => chat.getState.mockReturnValue('error')],
    ['chat sleep', () => chat.getState.mockReturnValue('sleeping')],
  ])('invalidates an existing capture after %s', async (_, change) => {
    const captured = await captureAgentObservation(id, undefined, 'running');
    change();
    expect(captured?.current()).toBe(false);
  });

  it('rechecks freshness even if the turn changed synchronously during capture', async () => {
    chat.getTurnState.mockImplementation(() => {
      observationRevisions.set(id, 1);
      return 'running';
    });
    expect(await captureAgentObservation(id)).toBeNull();
  });

  it('takes socket witnesses only for authorized, supplied viewers', async () => {
    const denied = { protocol: 'denied' } as WebSocket;
    deps.wss.clients.add(other);
    deps.wss.clients.add(denied);
    deps.canObserve.mockImplementation((ws: WebSocket) => ws !== denied);
    const allowed = vi.fn(() => true);
    const supplied = new Map([[viewer, allowed], [denied, allowed]]);
    const captured = await captureAgentObservation(id, supplied);
    expect(deps.hasAudience).toHaveBeenCalledWith(supplied);
    expect(deps.captureSocket.mock.calls.map(([, ws]) => ws)).toEqual([viewer]);
    expect(captured.audience.size).toBe(1);
    expect(captured.audience.get(viewer)()).toBe(true);
    allowed.mockReturnValue(false);
    expect(captured.audience.get(viewer)()).toBe(false);
  });

  it('does not read if all socket witnesses are missing or already expired', async () => {
    deps.wss.clients.add(other);
    deps.captureSocket.mockReturnValueOnce(undefined).mockReturnValue({ same: () => false });
    expect(await captureAgentObservation(id)).toBeNull();
    expect(chat.readSessionFold).not.toHaveBeenCalled();
  });

  it('rechecks both socket identity and permission for each viewer on delivery', async () => {
    deps.wss.clients.add(other);
    const same = vi.fn(() => true);
    deps.captureSocket.mockReturnValueOnce({ same });
    const captured = await captureAgentObservation(id);
    same.mockReturnValue(false);
    deps.canObserve.mockImplementation((ws: WebSocket) => ws === viewer);
    expect(captured.audience.get(viewer)()).toBe(false);
    expect(captured.audience.get(other)()).toBe(false);
  });
});

describe('pending requests', () => {
  it.each(['waiting_input', 'waiting_permission'])('filters requests by agent and session in %s', async state => {
    chat.getTurnState.mockReturnValue(state);
    chat.readSessionFold.mockResolvedValue(chatSessionFoldOf([
      ...requests('mine'), ...requests('another agent', 'b'), ...requests('previous run', id, 'old'),
    ]));
    expect((await captureAgentObservation(id))?.state).toEqual({
      running: true, runtime: 'chat', turnState: state,
      pendingQuestions: [{ questions: [{ prompt: 'mine', multiSelect: false, allowFreeText: true }] }],
      pendingPermissions: [{ title: 'mine' }],
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('discards a pending read after its session changes', async () => {
    const pending = captureAgentObservation(id);
    chat.getSessionId.mockReturnValue('replacement');
    expect(await pending).toBeNull();
  });

  it('requires at least one original viewer to remain authorized after the read', async () => {
    deps.wss.clients.add(other);
    const partial = captureAgentObservation(id);
    deps.canObserve.mockImplementation((ws: WebSocket) => ws === other);
    expect((await partial)?.audience.get(other)()).toBe(true);
    const lost = captureAgentObservation(id);
    deps.canObserve.mockReturnValue(false);
    expect(await lost).toBeNull();
  });

  it('does not publish partial results or log private content if summarization fails', async () => {
    chat.readSessionFold.mockResolvedValue(chatSessionFoldOf(requests('private')));
    vi.spyOn(summaries, 'summarizePendingPermissions').mockImplementationOnce(() => {
      throw new Error('private details');
    });
    expect(await captureAgentObservation(id)).toBeNull();
    expect(deps.log.mock.calls).toEqual([['core:annex', 'warn', 'Remote observation summary unavailable']]);
  });

  it('logs a generic warning and allows retry after a transcript failure', async () => {
    chat.readSessionFold.mockRejectedValueOnce(new Error('private transcript'));
    expect(await captureAgentObservation(id)).toBeNull();
    expect(deps.log.mock.calls).toEqual([['core:annex', 'warn', 'Remote observation transcript unavailable']]);
    expect((await captureAgentObservation(id))?.current()).toBe(true);
  });

  it('serializes overlapping reads but obtains a fresh fold for the next capture', async () => {
    const disk = deferredFold();
    chat.readSessionFold.mockReturnValueOnce(disk.promise).mockResolvedValue(chatSessionFoldOf(requests('second')));
    const first = captureAgentObservation(id);
    const second = captureAgentObservation(id);
    expect(chat.readSessionFold).toHaveBeenCalledTimes(1);
    disk.resolve(chatSessionFoldOf(requests('first')));
    expect((await first)?.state.pendingPermissions).toEqual([{ title: 'first' }]);
    expect((await second)?.state.pendingPermissions).toEqual([{ title: 'second' }]);
  });

  it('drops a superseded queued capture without starting another disk read', async () => {
    const disk = deferredFold();
    chat.readSessionFold.mockReturnValueOnce(disk.promise);
    const first = captureAgentObservation(id);
    const queued = captureAgentObservation(id);
    observationRevisions.set(id, 1);
    disk.resolve(chatSessionFold());
    expect(await Promise.all([first, queued])).toEqual([null, null]);
    expect(chat.readSessionFold).toHaveBeenCalledTimes(1);
  });

  it('lets a replacement runtime read immediately and discards the old runtime’s result', async () => {
    const disk = deferredFold();
    chat.readSessionFold.mockReturnValueOnce(disk.promise);
    const old = captureAgentObservation(id);
    const replacement = chatRuntime();
    deps.runtime.mockReturnValue(replacement);
    const next = captureAgentObservation(id);
    expect(replacement.readSessionFold).toHaveBeenCalledTimes(1);
    disk.resolve(chatSessionFoldOf(requests('stale')));
    expect(await old).toBeNull();
    expect((await next)?.state.pendingQuestions).toEqual([]);
  });

  it('times out at five seconds and prevents new reads until the disk operation settles', async () => {
    const disk = deferredFold();
    chat.readSessionFold.mockReturnValueOnce(disk.promise);
    const complete = vi.fn();
    void captureAgentObservation(id).then(complete);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(complete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(complete).toHaveBeenCalledWith(null);
    expect(await captureAgentObservation(id)).toBeNull();
    expect(chat.readSessionFold).toHaveBeenCalledTimes(1);
    disk.resolve(chatSessionFold());
    await vi.advanceTimersByTimeAsync(0);
    expect((await captureAgentObservation(id))?.current()).toBe(true);
  });
});
