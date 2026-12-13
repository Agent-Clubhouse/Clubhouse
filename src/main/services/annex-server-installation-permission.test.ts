import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockBroadcastToAllWindows } from './__fixtures__/annex-server-parent-mocks';
import { Readable } from 'stream';
import * as queue from './annex-permission-queue';
import * as reviews from './annex-full-events';
import * as helpers from './mobile-dispatcher-helpers';
import { installationDelivery, type InstallationLaunch } from './mcp-installations/launch-plan';
import { EventEmitter } from 'events';
import type { WebSocket } from 'ws';
import type { ChatEvent } from '../../shared/chat';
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
import { onChatEvent, removeAllChatEventListeners } from './agent-runtime/chat-event-bus';
import { appendChatEvent } from './agent-runtime/chat-transcript';
import { appLog } from './log-service';

// No listeners are bound. The real server registers its bus and WebSocket handlers in process.
vi.mock('./annex-listen', () => ({ listenPreferringPort: async () => 0 }));
const history = vi.hoisted(() => [] as ChatEvent[]);
vi.mock('./agent-runtime/chat-transcript', async original => ({
  ...await original<typeof import('./agent-runtime/chat-transcript')>(),
  appendChatEvent: vi.fn(async (event: ChatEvent) => { history.push(structuredClone(event)); }),
  readChatTranscript: async () => [...history],
  readChatTranscriptPage: async (_id: string, opts: { sessionId: string }) => {
    const events = history.filter(event => event.sessionId === opts.sessionId);
    return { events, sessionId: opts.sessionId, lastSeq: events.at(-1)?.seq };
  },
}));

const agentId = 'durable_a', projectPath = '/test/project';
const durable = { id: agentId, name: 'example', color: 'indigo', createdAt: '2026-01-01' };
const marker = 'synthetic-prompt-', native = marker + 'native', secret = marker + 'nonce';
let entry: { agentIncarnation: string; installationId: string; generation: number; enabled: boolean };
const shared = vi.fn();
const paired = new Map<string, AnnexPeer>();
const bus: ChatEvent[] = [];
let driver: FakeChatDriver, runtime: ChatAgentRuntime, owned: boolean;

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function viewer(fingerprint: string, role: AnnexPeer['role'] = 'controller') {
  const peer = freshSavedPairing({ ...TEST_CONTROLLER, fingerprint, role, kind: 'phone' as const });
  paired.set(fingerprint, peer);
  const frames: string[] = [];
  const send = vi.fn((frame: string) => { frames.push(frame); });
  const ws = Object.assign(new EventEmitter(), { readyState: 1, send, close: vi.fn() }) as unknown as WebSocket;
  _testing.registerPeerSocket(ws, fingerprint, peer.tlsCertificateFingerprint);
  _testing.wss!.clients.add(ws);
  return { ws, peer, frames, send, prompts: () => frames.map(frame => JSON.parse(frame))
    .filter(frame => frame.type === 'permission:request').map(frame => frame.payload),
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

beforeEach(async () => {
  paired.clear();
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
  queue.reset();
  shared.mockClear();
  queue.onPermissionRequest(shared);
  vi.spyOn(helpers, 'dispatcherHelperIdentity').mockResolvedValue({ ids: new Set(), sessionIds: new Set() });
});

async function launch(mode: 'installation' | 'missing' | 'wrong' | 'unknown' | 'ordinary' = 'installation') {
  entry = { agentIncarnation: marker + 'agent', installationId: marker + 'installation', generation: 1, enabled: true };
  const installation = Object.freeze({
    agentId, ownsOutput: () => owned, receipt: { session: 'fixture-session', launch: marker + 'launch', plan: { entries: [entry] } },
  }) as unknown as InstallationLaunch;
  if (mode !== 'unknown' && mode !== 'ordinary') {
    vi.spyOn(installationDelivery, 'require').mockImplementation((id, candidate) => {
      if (id !== agentId || candidate !== installation || !owned) throw new Error(secret);
    });
  }
  driver = new FakeChatDriver();
  runtime = new ChatAgentRuntime({
    agentId, provider: driver.provider, driverId: driver.id, cwd: projectPath, level: 'ask', idleTimeoutMs: 0,
    startSession: () => driver.start({ agentId, provider: driver.provider, cwd: projectPath, binaryPath: 'fixture', level: 'ask' }),
    ...(mode !== 'unknown' && mode !== 'ordinary' && { installationOwnsOutput: installation.ownsOutput }),
    ...(mode !== 'missing' && mode !== 'unknown' && {
      permissionLaunch: mode === 'ordinary' ? { kind: 'ordinary' as const, agentId }
        : { kind: 'installation' as const, agentId: mode === 'wrong' ? 'other' : agentId, installation },
    }),
  });
  agentRegistry.register(agentId, { projectPath, runtime: 'chat', orchestrator: 'claude-code', nonce: secret });
  registerChatRuntime(runtime);
  await runtime.start();
  onChatEvent(event => bus.push(event));
  _testing.lastChatStatusPush.clear();
  replay.reset();
  start();
}

afterEach(async () => {
  stop();
  removeAllChatEventListeners();
  await runtime.stop();
  queue.reset();
  clearChatRuntimes();
  agentRegistry.untrack(agentId);
  vi.restoreAllMocks();
});

function emitPrompt(size = 0) {
  driver.last.emit({ type: 'permission_request', data: {
    requestId: native, toolCallId: marker + 'call', toolName: marker + 'tool', title: marker + 'title',
    rawInput: { value: marker + 'input', padding: 'x'.repeat(size) }, reason: { summary: marker + 'reason' },
    options: [
      { optionId: 'yes', label: marker + 'allow', kind: 'allow_once' },
      { optionId: 'no', label: marker + 'deny', kind: 'reject_once' },
    ],
  } });
}

async function flush() {
  await new Promise<void>(resolve => setImmediate(resolve));
  await runtime.readTranscript();
}

async function prompt(size = 0) {
  emitPrompt(size);
  await flush();
}

function clean(...values: unknown[]) {
  const content = JSON.stringify(values);
  expect(content).not.toContain(marker);
  return content;
}

function sharedContent() {
  return clean(history, bus, shared.mock.calls, mockBroadcastToAllWindows.mock.calls, vi.mocked(appLog).mock.calls,
    replay.getEventsSince(0), [..._testing.detailedStatusCache], queue.listPending(), queue.listPendingForAgent(agentId),
    runtime.listPendingPermissions(), runtime.getPendingSnapshot(), runtime.getPendingPermissionOptions(native));
}

async function request(requestId: string, options: {
  target?: string; fingerprint?: string; reverse?: boolean; decision?: 'allow' | 'deny';
  afterEnd?: () => void; onHeaders?: () => void;
} = {}) {
  const { target = agentId, fingerprint = 'reader', decision, reverse } = options;
  const method = decision ? 'POST' : 'GET';
  const url = '/api/v1/agents/' + target + (decision ? '/permission-response' : '/permissions/' + requestId);
  const route = resolveAnnexHttpRoute(method, url)!;
  const principal = { fingerprint, pin: TEST_CONTROLLER.tlsCertificateFingerprint, role: 'controller' as const,
    via: reverse ? 'reverse' as const : 'direct' as const };
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ requestId, decision, reviewedDigest: 'fixture' }))]),
    { headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  let status = 0, body = '', operation: Promise<unknown> | undefined;
  const res = {
    writeHead(code: number) { status = code; options.onHeaders?.(); },
    end(data?: string) { body = data ?? ''; options.afterEnd?.(); },
  };
  const reauthorize = vi.fn(() => authorize(principal, {
    findPeer: fp => paired.get(fp), isSessionOnly: () => false, networkEnabled: () => false,
  }));
  await route.handler({
    req: req as never, res: res as never, url, method, requireMtls: () => false, principal, mobilePrincipal: fingerprint,
    reauthorize, trackOperation: promise => { operation = promise; },
  }, url.match(route.pattern)!);
  await operation;
  return { status, body, reauthorize };
}

describe('per-agent installation permission prompts (off)', () => {
  it('projects to the original exact-agent viewers and omits prompt fields from every shared list', async () => {
    await launch();
    const first = viewer('reader'), second = viewer('second'), denied = viewer('denied', 'satellite');
    const removed = viewer('removed');
    paired.delete('removed');
    await prompt();
    expect(first.prompts()).toHaveLength(1);
    const [live] = first.prompts();
    expect(live).toMatchObject({ agentId, toolName: marker + 'tool', toolInput: { value: marker + 'input' }, message: marker + 'title' });
    expect(second.prompts()).toEqual([live]);
    for (const key of ['native', 'call', 'nonce', 'agent', 'installation', 'launch', 'allow']) {
      expect(JSON.stringify(live)).not.toContain(marker + key);
    }
    clean(denied.frames, removed.frames);
    expect(queue.getPermission(live.requestId)).toBeUndefined();
    expect(queue.listPendingForAgent('other')).toEqual([]);
    expect(queue.listPending()).toEqual([]);
    expect(runtime.listPendingPermissions()).toEqual([]);
    expect(runtime.getPendingPermissionOptions(native)).toBeUndefined();
    expect(runtime.getPendingSnapshot().pendingPermissionIds).toEqual(['']);
    const page = await chatPage('reader');
    expect(page.status).toBe(200);
    const snapshot = await _testing.buildSnapshot();
    expect(snapshot.agents.project).toContainEqual(expect.objectContaining({ id: agentId, status: 'running', executionMode: 'chat' }));
    expect(snapshot.pendingPermissions).toEqual([]);
    expect(clean(snapshot, page.body)).not.toContain(live.requestId);
    expect(sharedContent()).not.toContain(live.requestId);
    driver.last.emit({ type: 'permission_resolved', data: { requestId: native, decision: 'cancelled', by: 'mode' } });
    await flush();
    expect(sharedContent()).not.toContain(live.requestId);
    expect((await request(live.requestId)).status).toBe(404);
  });

  it.each(['unpair', 'revoke', 're-pair', 'disconnect', 'generation', 'registration', 'off', 'wrong agent'])(
    'keeps the original admission across state publication (%s)', async change => {
      await launch();
      const original = viewer('reader');
      const entered = gate(), held = gate();
      vi.mocked(appendChatEvent).mockImplementationOnce(async event => {
        history.push(event);
        entered.release();
        await held.wait;
      });
      emitPrompt();
      await entered.wait;
      const late = viewer('late');
      if (change === 'unpair') paired.clear();
      if (change === 'revoke') original.peer.role = 'satellite';
      if (change === 're-pair') paired.set('reader', freshSavedPairing(original.peer));
      if (change === 'disconnect') _testing.wss!.clients.delete(original.ws);
      if (change === 'generation') entry.generation++;
      if (change === 'registration') agentRegistry.register(agentId, { ...agentRegistry.get(agentId)! });
      if (change === 'off') owned = false;
      if (change === 'wrong agent') vi.mocked(agentConfig.listDurable).mockReturnValue([{ ...durable, id: 'other', name: agentId }] as unknown as ReturnType<typeof agentConfig.listDurable>);
      held.release();
      await flush();
      clean(original.frames, late.frames);
      sharedContent();
    });

  it('checks the next viewer after each synchronous send', async () => {
    await launch();
    const first = viewer('reader'), second = viewer('second');
    first.send.mockImplementation(frame => {
      first.frames.push(frame);
      if (JSON.parse(frame).type === 'permission:request') paired.delete('second');
    });
    await prompt();
    expect(first.prompts()).toHaveLength(1);
    clean(second.frames);
    sharedContent();
  });

  it.each(['live', 'revoke', 'replace', 'retire', 'resolve'])('checks the request when a held socket flushes (%s)', async change => {
    await launch();
    const sharedChange = vi.fn();
    queue.onChange(sharedChange);
    const held = gate();
    vi.mocked(projectStore.list).mockImplementation(async () => { await held.wait; return []; });
    const waiting = viewer('waiting');
    const cursor = replay.getLastSeq();
    _testing.wss!.emit('connection', waiting.ws);
    await prompt();
    clean(waiting.frames);
    expect(_testing.heldBytes(waiting.ws)).toBeGreaterThan(0);
    if (change === 'revoke') paired.delete('waiting');
    if (change === 'replace') entry.generation++;
    if (change === 'retire') owned = false;
    if (change === 'resolve') {
      driver.last.emit({ type: 'permission_resolved', data: { requestId: native, decision: 'cancelled', by: 'mode' } });
      await flush();
    }
    held.release();
    await vi.waitFor(() => expect(waiting.count('snapshot')).toBe(1));
    expect(sharedChange).not.toHaveBeenCalled();
    const snapshot = waiting.frames.map(frame => JSON.parse(frame)).find(frame => frame.type === 'snapshot');
    expect(snapshot.payload).toMatchObject({ lastSeq: cursor, pendingPermissions: [] });
    clean(snapshot);
    expect(waiting.prompts()).toHaveLength(change === 'live' ? 1 : 0);
    if (change !== 'live') clean(waiting.frames);
    sharedContent();
  });

  it.each(['expiry', 'agent stop', 'reset'])('retires a live prompt without changing the shared queue on %s', async change => {
    await launch();
    const reader = viewer('reader');
    const sharedChange = vi.fn();
    queue.onChange(sharedChange);
    if (change === 'expiry') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await prompt();
      const [{ requestId, timeout }] = reader.prompts();
      expect(queue.installationPrompt(agentId, requestId, 'reader')?.current()).toBe(true);
      if (change === 'expiry') vi.advanceTimersByTime(timeout);
      if (change === 'agent stop') queue.clearForAgent(agentId);
      if (change === 'reset') queue.reset();
      await flush();
      expect(queue.installationPrompt(agentId, requestId, 'reader')).toBeUndefined();
      expect(sharedChange).not.toHaveBeenCalled();
      expect(driver.last.responses).toEqual([]);
      expect(sharedContent()).not.toContain(requestId);
    } finally {
      if (change === 'expiry') vi.useRealTimers();
    }
  });

  it('keeps reconnect, replay and a new subscription independent of earlier prompts', async () => {
    await launch();
    const original = viewer('reader'), since = replay.getLastSeq();
    await prompt();
    const [{ requestId }] = original.prompts();
    _testing.wss!.clients.delete(original.ws);
    vi.mocked(projectStore.list).mockResolvedValue([]);
    const fresh = viewer('reader');
    _testing.wss!.emit('connection', fresh.ws);
    await vi.waitFor(() => expect(fresh.count('snapshot')).toBe(1));
    for (const type of ['replay', 'mobile:replay']) {
      fresh.ws.emit('message', JSON.stringify({ type, since, epoch: _testing.mobileEpoch() }));
    }
    await flush();
    const refused = await request(requestId);
    expect(refused.status).toBe(404);
    expect(clean(fresh.frames, refused.body, replay.getEventsSince(since))).not.toContain(requestId);
  });

  it('withholds requests and answers without launch metadata under the unwired policy', async () => {
    await launch('unknown');
    expect(vi.isMockFunction(installationDelivery.require)).toBe(false);
    expect(() => installationDelivery.require(agentId)).not.toThrow();
    const reader = viewer('reader');
    await prompt();
    expect(reader.prompts()).toEqual([]);
    expect(queue.listPending()).toEqual([]);
    expect(runtime.listPendingPermissions()).toEqual([]);
    await expect(runtime.respondPermission(native, 'yes')).rejects.toThrow();
    expect(driver.last.responses).toEqual([]);
    driver.last.emit({ type: 'permission_resolved', data: { requestId: native, decision: 'cancelled', by: 'mode' } });
    await flush();
    clean(reader.frames);
    sharedContent();
  });

  it.each(['missing', 'wrong', 'off'] as const)('requires a positively admitted launch (%s)', async mode => {
    await launch(mode === 'off' ? 'installation' : mode);
    if (mode === 'off') owned = false;
    const reader = viewer('reader');
    await prompt();
    clean(reader.frames);
    sharedContent();
    await expect(runtime.respondPermission(native, 'yes')).rejects.toThrow();
    expect(driver.last.responses).toEqual([]);
  });

  it('serves an exact read with no review or decision side effects and keeps incomplete allow unavailable', async () => {
    await launch();
    const reader = viewer('reader');
    const review = vi.spyOn(reviews, 'rememberReviewed');
    await prompt(70 * 1024);
    const [{ requestId, toolInputTruncated, message }] = reader.prompts();
    expect(toolInputTruncated).toBeDefined();
    expect(message).toContain('cannot be completed on this viewer');
    expect(queue.listPending()).toEqual([]);
    for (const options of [{ target: 'other' }, { reverse: true }, { fingerprint: 'unpaired' }]) {
      const refused = await request(requestId, options);
      expect(refused.status).not.toBe(200);
      clean(refused.body);
    }
    const full = await request(requestId);
    expect(full.status).toBe(200);
    expect(full.reauthorize).toHaveBeenCalled();
    expect(JSON.parse(full.body).request.toolInput.padding).toHaveLength(70 * 1024);
    expect(full.body).toContain(marker + 'reason');
    for (const key of [native, marker + 'launch', 'chatRequestId', 'digest']) expect(full.body).not.toContain(key);
    expect(review).not.toHaveBeenCalled();
    expect(driver.last.responses).toEqual([]);
    const blocked = await request(requestId, { decision: 'allow' });
    expect(blocked.status).toBe(409);
    expect(blocked.body).toContain('cannot be completed on this viewer');
    clean(blocked.body);
    expect(driver.last.responses).toEqual([]);
    expect((await request(requestId, { decision: 'deny' })).status).toBe(200);
    await flush();
    expect(driver.last.responses).toEqual([{ requestId: native, optionId: 'no' }]);
    expect(sharedContent()).not.toContain(requestId);
  });

  it.each(['revoke', 'generation', 'restart', 'supersede', 'expiration', 'last write'])(
    'requires current ownership through the final full response (%s)', async change => {
      await launch();
      const reader = viewer('reader');
      await prompt();
      const [{ requestId }] = reader.prompts();
      const entered = gate(), held = gate();
      vi.mocked(helpers.dispatcherHelperIdentity).mockImplementationOnce(async () => {
        entered.release();
        await held.wait;
        return { ids: new Set(), sessionIds: new Set() };
      });
      const response = request(requestId, { onHeaders: () => { if (change === 'last write') owned = false; } });
      await entered.wait;
      if (change === 'revoke') paired.clear();
      if (change === 'generation') entry.generation++;
      if (change === 'restart') { stop(); start(); }
      if (change === 'supersede') await prompt();
      if (change === 'expiration') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
      held.release();
      const result = await response;
      expect(result.reauthorize).toHaveBeenCalled();
      if (change !== 'last write') expect(result.status).not.toBe(200);
      clean(result.body);
      expect(driver.last.responses).toEqual([]);
      expect(sharedContent()).not.toContain(requestId);
    });

  it.each(['allow', 'deny'] as const)('checks the original viewer again when the %s decision runs', async decision => {
    await launch();
    const reader = viewer('reader');
    await prompt();
    const [{ requestId }] = reader.prompts();
    expect(queue.resolvePermission(requestId, decision, { expectedAgentId: agentId, source: 'desktop' })).toBe(false);
    const wrong = await request(requestId, { target: 'other', decision });
    expect(wrong.status).toBe(404);
    clean(wrong.body);
    const queued = await request(requestId, { decision, afterEnd: () => { paired.clear(); } });
    expect(queued.status).toBe(200);
    await flush();
    expect(driver.last.responses).toEqual([]);
    expect(sharedContent()).not.toContain(requestId);
  });

  it('binds a single human answer to the live prompt and keeps confirmation private', async () => {
    await launch();
    const reader = viewer('reader');
    await prompt();
    const [{ requestId }] = reader.prompts();
    const first = await request(requestId, { decision: 'allow' });
    expect(first.status).toBe(200);
    await flush();
    expect(driver.last.responses).toEqual([{ requestId: native, optionId: 'yes' }]);
    expect(sharedContent()).not.toContain(requestId);
    expect(reader.count('permission:response')).toBe(0);
    const stale = await request(requestId, { decision: 'deny' });
    expect(stale.status).toBe(404);
    clean(stale.body);
    expect(driver.last.responses).toHaveLength(1);
    expect(sharedContent()).not.toContain(requestId);
  });

  it.each(['generation', 'withdraw', 'registration', 'retirement'])('binds the held response through driver dispatch (%s)', async change => {
    await launch();
    const reader = viewer('reader');
    await prompt();
    const [{ requestId }] = reader.prompts();
    const result = await request(requestId, { decision: 'allow', afterEnd() {
      if (change === 'generation') entry.generation++;
      if (change === 'withdraw') queue.clearForAgent(agentId);
      if (change === 'registration') agentRegistry.register(agentId, { ...agentRegistry.get(agentId)! });
      if (change === 'retirement') owned = false;
    } });
    expect(result.status).toBe(200);
    await flush();
    expect(driver.last.responses).toEqual([]);
    expect(sharedContent()).not.toContain(requestId);
  });

  it('keeps driver diagnostics private and consumes an unsuccessful decision once', async () => {
    await launch();
    const reader = viewer('reader');
    await prompt();
    const [{ requestId }] = reader.prompts();
    const answer = vi.spyOn(driver.last, 'respondPermission').mockRejectedValue(new Error(marker + 'failure'));
    expect((await request(requestId, { decision: 'allow' })).status).toBe(200);
    await flush();
    expect((await request(requestId, { decision: 'allow' })).status).toBe(404);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(sharedContent()).not.toContain(requestId);
  });

  it('omits prompts without an admitted queue origin', async () => {
    await launch();
    const reader = viewer('reader');
    const hook = queue.createPermission(agentId, marker + 'tool');
    const chat = queue.createChatPermission({ kind: 'ordinary', agentId }, native, marker + 'tool', {}, marker + 'title', 100);
    expect([hook.requestId, chat.requestId]).toEqual(['', '']);
    clean(reader.frames);
    sharedContent();
  });

  it('keeps ordinary permission publication, review, approval and confirmation', async () => {
    await launch('ordinary');
    const reader = viewer('reader');
    const pendingCounts: number[] = [];
    queue.onChange(() => pendingCounts.push(queue.listPending().length));
    await prompt();
    const [{ requestId }] = reader.prompts();
    expect(shared).toHaveBeenCalledTimes(1);
    expect(queue.getPermission(requestId)?.chatRequestId).toBe(native);
    expect(runtime.getPendingSnapshot().pendingPermissionIds).toEqual([native]);
    expect(runtime.listPendingPermissions()[0].requestId).toBe(native);
    expect((await request(requestId)).status).toBe(200);
    expect((await request(requestId, { decision: 'allow' })).status).toBe(200);
    await flush();
    expect(reader.count('permission:response')).toBe(1);
    expect(pendingCounts).toEqual([1, 0]);
    expect(driver.last.responses).toEqual([{ requestId: native, optionId: 'yes' }]);
    expect(JSON.stringify(replay.getEventsSince(0))).toContain(requestId);
    expect(JSON.stringify(mockBroadcastToAllWindows.mock.calls)).toContain(native);
  });
});
