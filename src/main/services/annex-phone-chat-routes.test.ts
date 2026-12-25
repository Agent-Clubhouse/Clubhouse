import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatSessionFold } from '../../shared/chat/session-folds';
import type { AnnexRouteContext } from './annex-route';
import { buildChatPage } from './annex-chat-pages';
import {
  handleControllerChatRoute, handleMobileAgentStateRoute, handleMobileCanvasRoute,
  handleMobileChatRoute, handleMobileChatSessionsRoute,
} from './annex-phone-chat-routes';

const access = vi.hoisted(() => ({
  waiting: vi.fn(), desktopDetailsAuthorized: vi.fn(), stillAuthorized: vi.fn(), isDesktopNetworkMember: vi.fn(),
  getPeer: vi.fn(), requireMtls: vi.fn(), mobileCommands: { epoch: 'epoch' }, authorizerDeps: {},
}));
const catalog = vi.hoisted(() => ({
  findMobileAgent: vi.fn(), routeProject: vi.fn(), listDurable: vi.fn(), list: vi.fn(), activeDispatcher: vi.fn(),
  isAgentRunning: vi.fn(), getDetailedStatus: vi.fn(), lastActivityAt: vi.fn(), listPendingForAgent: vi.fn(),
  agentRegistry: { get: vi.fn() }, projectRegistryMutationState: vi.fn(), peekListedProject: vi.fn(), peekCachedDurableConfig: vi.fn(),
  readLocalQuickProjects: vi.fn(), reconcileLocalQuickAgents: vi.fn(), trackedQuickAgents: new Map(),
  knownQuickAgents: vi.fn(), resolveReadOnlyQuickChatTarget: vi.fn(), isDispatcherOffForStart: vi.fn(), mobileStarts: { isStarting: vi.fn() },
  DISPATCHER_PROJECT_ID: 'dispatcher', dispatcherRecord: vi.fn(), runningDispatcherHelpers: vi.fn(),
  oldestPermissionEvent: vi.fn(), oldestPermissionRequest: vi.fn(), dispatcherHelperLabel: vi.fn(),
}));
const chat = vi.hoisted(() => ({
  getAgentRuntime: vi.fn(), annexChatTail: vi.fn(), readCanvasState: vi.fn(), readControllerChat: vi.fn(),
  phoneChatEvents: vi.fn(), readChatTranscriptPage: vi.fn(), listChatSessions: vi.fn(), captureRemoteSessionHistoryBinding: vi.fn(),
  isGraduatedFeatureOn: vi.fn(), agentFolders: vi.fn(), agentMediaDir: vi.fn(), recordChatPageOverflow: vi.fn(), appLog: vi.fn(),
}));
const http = vi.hoisted(() => ({ sendJson: vi.fn(), sendEncodedJson: vi.fn() }));

vi.mock('./annex-peer-auth', () => ({ readCallerOf: () => access }));
vi.mock('./annex-sockets', () => access);
vi.mock('./annex-details-routes', () => access);
vi.mock('./annex-authorizer', () => access);
vi.mock('./annex-peers', () => access);
vi.mock('./annex-agent-lookup', () => catalog);
vi.mock('./annex-agent-status', () => catalog);
vi.mock('./annex-quick-agents', () => catalog);
vi.mock('./annex-route-sets', () => catalog);
vi.mock('./annex-permission-queue', () => catalog);
vi.mock('./agent-registry', () => catalog);
vi.mock('./agent-config', () => catalog);
vi.mock('./project-store', () => catalog);
vi.mock('./quick-agent-events', () => catalog);
vi.mock('./read-only-quick-target', () => catalog);
vi.mock('./mobile-dispatcher', () => ({ ...catalog, phoneChatEvents: chat.phoneChatEvents }));
vi.mock('./mobile-dispatcher-helpers', () => catalog);
vi.mock('./agent-runtime', () => chat);
vi.mock('./agent-runtime/chat-files', () => chat);
vi.mock('./agent-runtime/chat-transcript', () => chat);
vi.mock('./annex-chat-tail', () => chat);
vi.mock('./annex-controller-chat', () => chat);
vi.mock('./annex-snapshot-sources', () => chat);
vi.mock('./remote-session-history-binding', () => chat);
vi.mock('./experimental-settings', () => chat);
vi.mock('./log-service', () => chat);
vi.mock('../telemetry/annex-telemetry', () => chat);
vi.mock('./annex-http', () => http);
vi.mock('./annex-phone-sync', () => ({ parseCursor: (raw: string | null) => raw === null ? undefined : Number(raw) }));
vi.mock('./annex-chat-pages', async importOriginal => {
  const pages = await importOriginal<typeof import('./annex-chat-pages')>();
  return { buildChatPage: vi.fn(pages.buildChatPage) };
});
vi.mock('./mobile-attachments', () => ({}));
vi.mock('./deliver-to-agent', () => ({}));
vi.mock('./settings-audit', () => ({}));
vi.mock('./voice/voice-busy', () => ({}));

const project = { id: 'p', path: path.resolve('project') };
const durable = { project, config: { id: 'a b', createdAt: 10, lastSessionId: 'last' } };
const match = ['', 'a%20b'] as RegExpMatchArray;
const revoked = { error: 'authorization_revoked' };
const event = (seq: number, sessionId = 'live') => ({ type: 'notice', sessionId, seq, data: { text: 'row' } });
const question = { type: 'question', sessionId: 'live', seq: 5, data: { requestId: 'q' } };
const runtime = {
  kind: 'chat', isRunning: vi.fn(), getSessionId: vi.fn(), getNativeSessionId: vi.fn(), getDisplayRunId: vi.fn(),
  getState: vi.fn(), readTranscript: vi.fn(), getQueueState: vi.fn(), getCapabilities: vi.fn(),
};
const tail = {
  sessionId: 'live', lastSeq: 5, evictedThrough: 2, hasEvents: vi.fn(), eventsAfter: vi.fn(), recentEvents: vi.fn(),
  fold: chatSessionFold(), queue: { queueStateSeq: 3, queuedMessageIds: ['new'] },
};
const registration = { nonce: 1, runtime: 'chat', projectPath: project.path, cwd: path.resolve('work') };
const res = { setHeader: vi.fn(), getHeader: vi.fn() };
function context(url = '/', tag?: string) {
  return { url, req: { headers: { 'if-none-match': tag } }, res, requireMtls: access.requireMtls,
    principal: { fingerprint: 'desktop' } } as unknown as AnnexRouteContext;
}
const read = (query = '', tag?: string) => handleMobileChatRoute(context('/?' + query, tag), match);
function page() {
  expect(http.sendEncodedJson.mock.lastCall?.[2]).toBe(200);
  return JSON.parse(http.sendEncodedJson.mock.lastCall![3]);
}
const etag = () => http.sendEncodedJson.mock.lastCall![4].ETag;

beforeEach(() => {
  access.waiting.mockReturnValue(true);
  access.stillAuthorized.mockReturnValue(true);
  access.isDesktopNetworkMember.mockReturnValue(true);
  catalog.findMobileAgent.mockResolvedValue(durable);
  catalog.agentRegistry.get.mockReturnValue(registration);
  catalog.projectRegistryMutationState.mockReturnValue({ pending: false });
  catalog.peekListedProject.mockReturnValue(project);
  catalog.peekCachedDurableConfig.mockReturnValue(durable.config);
  catalog.knownQuickAgents.mockReturnValue(new Set());
  catalog.list.mockResolvedValue([project]);
  catalog.listDurable.mockResolvedValue([durable.config]);
  catalog.runningDispatcherHelpers.mockResolvedValue([]);
  catalog.listPendingForAgent.mockReturnValue([]);
  catalog.lastActivityAt.mockImplementation((_, at) => at);
  catalog.isAgentRunning.mockReturnValue(true);
  chat.getAgentRuntime.mockReturnValue(runtime);
  chat.isGraduatedFeatureOn.mockReturnValue(false);
  chat.phoneChatEvents.mockImplementation((_, events) => events);
  chat.agentFolders.mockResolvedValue([project.path]);
  chat.agentMediaDir.mockReturnValue(path.resolve('media'));
  runtime.isRunning.mockReturnValue(true);
  runtime.getState.mockReturnValue('idle');
  runtime.getSessionId.mockReturnValue('live');
  runtime.getNativeSessionId.mockReturnValue('native');
  runtime.getDisplayRunId.mockReturnValue('display');
  runtime.getQueueState.mockReturnValue({ queueStateSeq: 2, queuedMessageIds: ['old'], queueRemovalSupported: true });
  runtime.readTranscript.mockResolvedValue({ events: [event(1), event(2)] });
  tail.hasEvents.mockReturnValue(true);
  tail.eventsAfter.mockReturnValue([event(3), event(4), event(5)]);
  tail.recentEvents.mockReturnValue([event(4), event(5)]);
});

afterEach(() => {
  registration.nonce = 1;
  access.mobileCommands.epoch = 'epoch';
  catalog.trackedQuickAgents.clear();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('chat selection and paging', () => {
  it.each(['limit=0', 'limit=1.5', 'limit=2001', 'beforeSeq=0', 'beforeSeq=2.5', 'beforeSeq=1&afterSeq=0',
    'afterSeq=bad', 'afterSeq=9007199254740992', 'sessionId=', 'sessionId=' + 's'.repeat(257)])(
    'rejects invalid query %# before agent lookup', async query => {
      await read(query);
      expect(http.sendJson).toHaveBeenCalledExactlyOnceWith(res, 400, { error: 'invalid_query' });
      expect(catalog.findMobileAgent).not.toHaveBeenCalled();
      expect(runtime.readTranscript).not.toHaveBeenCalled();
    });

  it('accepts the maximum limits and keeps archived pages read-only and free of live controls', async () => {
    const sessionId = 's'.repeat(256);
    chat.readChatTranscriptPage.mockResolvedValue({ sessionId, lastSeq: 9, events: [] });
    await read('sessionId=' + sessionId + '&beforeSeq=1&limit=2000');
    expect(chat.readChatTranscriptPage).toHaveBeenCalledWith('a b', {
      sessionId, beforeSeq: 1, limit: 2000, shown: expect.any(Function),
    });
    expect(runtime.readTranscript).not.toHaveBeenCalled();
    expect(page()).toMatchObject({
      version: 1, epoch: 'epoch', agentId: 'a b', currentSessionId: 'live', readOnly: true, state: 'sleeping',
      sessionId, lastSeq: 9, queuedMessageIds: [], queueStateSeq: 0, queueRemovalSupported: false, pendingPermissions: [],
      pendingQuestions: [], chatControls: null, slashCommands: null, capabilities: null, displayRunId: null,
    });
    expect(page()).not.toHaveProperty('delta');
  });

  it('filters by session and cursor while folding pending requests and commands across the live session', async () => {
    const image = { type: 'image', mimeType: 'image/png', path: '/private/file.png', base64: 'private-data' };
    const message = { ...event(1), type: 'user_message', data: { content: [image] } };
    runtime.readTranscript.mockResolvedValue({ events: [
      event(1, 'old'), message, event(2), { ...event(3), type: 'commands_available', data: { commands: [{ name: 'help' }] } }, question,
    ] });
    await read('beforeSeq=2');
    expect(page()).toMatchObject({
      sessionId: 'live', readOnly: false, lastSeq: 5, state: 'idle', pendingQuestions: [question],
      slashCommands: [{ name: 'help' }], displayRunId: null, contentRoots: [], contentAnyPath: false,
      events: [{ ...message, data: { content: [{ type: 'image', mimeType: 'image/png', path: 'file.png' }] } }],
    });
    expect(http.sendEncodedJson.mock.calls[0][3]).not.toContain('private-data');
    expect(chat.phoneChatEvents.mock.calls[0][1]).toHaveLength(4);
    expect(chat.agentFolders).not.toHaveBeenCalled();
  });

  it('asks a paged runtime for the whole fold, delegates visibility, and discards a different session', async () => {
    const readTranscriptPage = vi.fn().mockResolvedValue({ sessionId: 'stale', lastSeq: 7, events: [event(7, 'stale')] });
    chat.getAgentRuntime.mockReturnValue({ ...runtime, readTranscriptPage });
    await read();
    const [opts] = readTranscriptPage.mock.calls[0];
    expect(opts).toMatchObject({ limit: 2000, whole: true });
    chat.phoneChatEvents.mockReturnValueOnce([]);
    expect(opts.shown(event(1))).toBeNull();
    expect(chat.phoneChatEvents).toHaveBeenCalledWith('a b', [event(1)]);
    expect(page()).toMatchObject({ sessionId: 'live', lastSeq: 0, events: [] });
    expect(runtime.readTranscript).not.toHaveBeenCalled();
  });

  it.each(['ready', 'running', 'starting', 'off', 'quick'])('reports start eligibility for sleeping history (%s)', async mode => {
    chat.getAgentRuntime.mockReturnValue(undefined);
    chat.readChatTranscriptPage.mockResolvedValue({ sessionId: 'old', lastSeq: 3, events: [event(3, 'old')] });
    catalog.isAgentRunning.mockReturnValue(mode === 'running');
    catalog.mobileStarts.isStarting.mockReturnValue(mode === 'starting');
    catalog.isDispatcherOffForStart.mockReturnValue(mode === 'off');
    if (mode === 'quick') {
      catalog.findMobileAgent.mockResolvedValue(null);
      catalog.trackedQuickAgents.set('a b', {});
    }
    await read();
    expect(page()).toMatchObject({ canStart: mode === 'ready', currentSessionId: null, sessionId: 'old', readOnly: true });
  });

  it('uses a cached live delta with a lookahead row, queue overlay and absolute roots', async () => {
    chat.annexChatTail.mockReturnValue(tail);
    chat.isGraduatedFeatureOn.mockReturnValue(true);
    await read('afterSeq=2&limit=1');
    expect(catalog.findMobileAgent).not.toHaveBeenCalled();
    expect(runtime.readTranscript).not.toHaveBeenCalled();
    expect(tail.eventsAfter).toHaveBeenCalledWith(2, 2);
    expect(page()).toMatchObject({
      delta: true, gap: false, afterSeq: 2, hasMore: true, lastSeq: 5, truncated: false, events: [event(3)],
      contentRoots: [registration.cwd, project.path, path.resolve('media')], contentAnyPath: true,
      queueStateSeq: 3, queuedMessageIds: ['new'], queueRemovalSupported: true,
    });
    expect(page()).not.toHaveProperty('gapReason');
    await read('afterSeq=5');
    expect(tail.eventsAfter).toHaveBeenLastCalledWith(5, 501);
  });

  it.each([['afterSeq=1', 'evicted'], ['afterSeq=6', 'out_of_range'], ['afterSeq=1&sessionId=old', 'session_changed']])(
    'returns a bounded recent page for %s (%s)', async (query, gapReason) => {
      chat.annexChatTail.mockReturnValue(tail);
      await read(query);
      expect(tail.recentEvents).toHaveBeenCalledWith(101);
      expect(tail.eventsAfter).not.toHaveBeenCalled();
      expect(page()).toMatchObject({ delta: false, gap: true, gapReason, sessionId: 'live',
        truncated: true, hasMore: true, nextBeforeSeq: 4, events: [event(4), event(5)] });
    });

  it.each(['different', 'empty'])('falls back from a %s tail without selecting archived history', async mode => {
    chat.annexChatTail.mockReturnValue({ ...tail, sessionId: mode === 'different' ? 'old' : 'live', hasEvents: () => false });
    await read('afterSeq=0');
    expect(page()).toMatchObject({ delta: false, gapReason: mode === 'different' ? 'not_running' : 'evicted', events: [event(1), event(2)] });
    expect(runtime.readTranscript).toHaveBeenCalledOnce();
    expect(chat.readChatTranscriptPage).not.toHaveBeenCalled();
  });

  it.each(['pending', 'terminal', 'unlisted', 'uncached'])('revalidates the durable when the live registration is %s', async mode => {
    catalog.projectRegistryMutationState.mockReturnValue({ pending: mode === 'pending' });
    if (mode === 'terminal') catalog.agentRegistry.get.mockReturnValue({ ...registration, runtime: 'terminal' });
    if (mode === 'unlisted') catalog.peekListedProject.mockReturnValue(undefined);
    if (mode === 'uncached') catalog.peekCachedDurableConfig.mockReturnValue(undefined);
    catalog.findMobileAgent.mockResolvedValue({ project, config: { disposedAt: 1 } });
    await read('afterSeq=0');
    expect(catalog.findMobileAgent).toHaveBeenCalledWith('a b');
    expect(http.sendJson).toHaveBeenCalledWith(res, 404, { error: 'agent_not_found' });
    expect(runtime.readTranscript).not.toHaveBeenCalled();
  });

  it('does not resolve relative link roots or fail the page when folder discovery fails', async () => {
    chat.isGraduatedFeatureOn.mockReturnValue(true);
    chat.annexChatTail.mockReturnValue(tail);
    catalog.agentRegistry.get.mockReturnValue({ ...registration, cwd: 'relative' });
    await read('afterSeq=3');
    expect(page().contentRoots).toEqual([project.path, path.resolve('media')]);
    catalog.agentRegistry.get.mockReturnValue({ ...registration, projectPath: 'relative' });
    await read('afterSeq=3');
    expect(page().contentRoots).toEqual([]);
    chat.agentFolders.mockRejectedValue(Error('unavailable'));
    await read();
    expect(page().contentRoots).toEqual([]);
  });
});

describe('chat read authority and caching', () => {
  it('requires a current caller before lookup and after the epoch changes', async () => {
    access.waiting.mockReturnValueOnce(false);
    await read();
    expect(catalog.findMobileAgent).not.toHaveBeenCalled();
    catalog.findMobileAgent.mockImplementation(async () => {
      access.mobileCommands.epoch = 'other';
      return durable;
    });
    await read();
    expect(http.sendJson.mock.calls).toEqual([[res, 403, revoked], [res, 403, revoked]]);
    expect(chat.getAgentRuntime).not.toHaveBeenCalled();
  });

  it.each(['runtime', 'end', 'sleeping', 'error', 'session', 'native', 'display', 'registration', 'nonce'])(
    'rejects a changed %s during transcript I/O before discovering paths', async change => {
      chat.isGraduatedFeatureOn.mockReturnValue(true);
      runtime.readTranscript.mockImplementation(async () => {
        if (change === 'runtime') chat.getAgentRuntime.mockReturnValue({ ...runtime });
        if (change === 'end') runtime.isRunning.mockReturnValue(false);
        if (change === 'sleeping' || change === 'error') runtime.getState.mockReturnValue(change);
        if (change === 'session') runtime.getSessionId.mockReturnValue('other');
        if (change === 'native') runtime.getNativeSessionId.mockReturnValue('other');
        if (change === 'display') runtime.getDisplayRunId.mockReturnValue('other');
        if (change === 'registration') catalog.agentRegistry.get.mockReturnValue({ ...registration });
        if (change === 'nonce') registration.nonce++;
        return { events: [event(1)] };
      });
      await read();
      expect(http.sendJson).toHaveBeenCalledExactlyOnceWith(res, 409, { error: 'chat_read_changed' });
      expect(chat.agentFolders).not.toHaveBeenCalled();
      expect(http.sendEncodedJson).not.toHaveBeenCalled();
    });

  it('only issues history bindings for live desktop history reads and checks them before returning', async () => {
    access.desktopDetailsAuthorized.mockReturnValue(true);
    const current = vi.fn().mockReturnValue(true);
    chat.captureRemoteSessionHistoryBinding.mockReturnValue({ value: 'receipt', current });
    await read();
    expect(page()).toMatchObject({ historyBinding: 'receipt', displayRunId: 'display' });
    await read('afterSeq=0');
    expect(page()).not.toHaveProperty('historyBinding');
    expect(chat.captureRemoteSessionHistoryBinding).toHaveBeenCalledOnce();
    current.mockReturnValue(false);
    await read();
    expect(http.sendJson).toHaveBeenCalledWith(res, 409, { error: 'chat_read_changed' });
    current.mockImplementation(() => { access.desktopDetailsAuthorized.mockReturnValue(false); return false; });
    await read();
    expect(http.sendJson).toHaveBeenLastCalledWith(res, 403, revoked);
    expect(runtime.readTranscript).toHaveBeenCalledTimes(2);
  });

  it('keeps desktop quick reads passive, scoped to the current session and free of filesystem roots', async () => {
    access.desktopDetailsAuthorized.mockReturnValue(true);
    catalog.knownQuickAgents.mockReturnValue(new Set(['a b']));
    const current = vi.fn().mockReturnValue(true);
    catalog.resolveReadOnlyQuickChatTarget.mockResolvedValue({ runtime, sessionId: 'live', current });
    chat.isGraduatedFeatureOn.mockReturnValue(true);
    await read('beforeSeq=1');
    await read('sessionId=other');
    expect(http.sendJson.mock.calls).toEqual(Array(2).fill([res, 404, { error: 'quick_session_unavailable' }]));
    expect(runtime.readTranscript).not.toHaveBeenCalled();
    await read('sessionId=live');
    expect(runtime.readTranscript).toHaveBeenCalledWith({ passive: true, tail: 2001 });
    expect(page()).toMatchObject({ contentRoots: [], contentAnyPath: false, canStart: false });
    expect(chat.agentFolders).not.toHaveBeenCalled();
    expect(chat.captureRemoteSessionHistoryBinding).not.toHaveBeenCalled();
    chat.annexChatTail.mockReturnValue(tail);
    await read('afterSeq=0&sessionId=old');
    expect(page()).toMatchObject({ gapReason: 'session_changed', contentRoots: [], contentAnyPath: false });
    expect(catalog.findMobileAgent).not.toHaveBeenCalled();
    current.mockReturnValue(false);
    await read();
    expect(http.sendJson).toHaveBeenLastCalledWith(res, 409, { error: 'chat_read_changed' });
    access.desktopDetailsAuthorized.mockReturnValue(false);
    expect(catalog.resolveReadOnlyQuickChatTarget.mock.calls[0][1]()).toBe(false);
  });

  it('does not use desktop quick access for an unknown phone target', async () => {
    catalog.knownQuickAgents.mockReturnValue(new Set(['a b']));
    catalog.findMobileAgent.mockResolvedValue(null);
    await read();
    expect(catalog.resolveReadOnlyQuickChatTarget).not.toHaveBeenCalled();
    expect(http.sendJson).toHaveBeenCalledWith(res, 404, { error: 'agent_not_found' });
  });

  it('returns 304 without fetching tail rows and rechecks access even for a matching validator', async () => {
    chat.annexChatTail.mockReturnValue(tail);
    res.getHeader.mockReturnValue('Origin');
    await read('afterSeq=2');
    const tag = etag();
    expect(http.sendEncodedJson.mock.calls[0][4]).toEqual({ ETag: tag, 'Cache-Control': 'private, no-cache' });
    await read('afterSeq=2', tag);
    expect(http.sendEncodedJson).toHaveBeenLastCalledWith(expect.anything(), res, 304, '', {
      ETag: tag, 'Cache-Control': 'private, no-cache', Vary: 'Origin, Accept-Encoding',
    });
    expect(tail.eventsAfter).toHaveBeenCalledOnce();
    runtime.getQueueState.mockImplementation(() => { access.waiting.mockReturnValue(false); return {}; });
    await read('afterSeq=2', tag);
    expect(http.sendJson).toHaveBeenCalledWith(res, 403, revoked);
    expect(http.sendEncodedJson).toHaveBeenCalledTimes(2);
  });

  it.each(['epoch', 'session', 'seq', 'pending', 'queue', 'state'])('invalidates the page validator on %s change', async change => {
    await read();
    const tag = etag();
    if (change === 'epoch') access.mobileCommands.epoch = 'new';
    if (change === 'session') {
      runtime.getSessionId.mockReturnValue('new');
      runtime.readTranscript.mockResolvedValue({ events: [event(2, 'new')] });
    }
    if (change === 'seq') runtime.readTranscript.mockResolvedValue({ events: [event(3)] });
    if (change === 'pending') runtime.readTranscript.mockResolvedValue({ events: [{ ...question, seq: 2 }] });
    if (change === 'queue') runtime.getQueueState.mockReturnValue({ queueStateSeq: 3 });
    if (change === 'state') runtime.getState.mockReturnValue('waiting_input');
    await read('', tag);
    expect(http.sendEncodedJson.mock.lastCall![2]).toBe(200);
    expect(etag()).not.toBe(tag);
  });

  it('rechecks after folder discovery and page construction before sending private data', async () => {
    chat.isGraduatedFeatureOn.mockReturnValue(true);
    chat.agentFolders.mockImplementationOnce(async () => { access.waiting.mockReturnValue(false); return []; });
    await read();
    expect(runtime.getQueueState).not.toHaveBeenCalled();
    access.waiting.mockReturnValue(true);
    vi.mocked(buildChatPage).mockImplementationOnce(() => {
      access.waiting.mockReturnValue(false);
      return { ok: true, body: 'private', stage: 'whole' };
    });
    await read();
    expect(http.sendJson.mock.calls).toEqual([[res, 403, revoked], [res, 403, revoked]]);
    expect(http.sendEncodedJson).not.toHaveBeenCalled();
  });

  it('reports overflow and returns the retryable failure without a partial page', async () => {
    const failure = { error: 'pending_overflow', pendingCount: 1, message: 'too large' } as const;
    vi.mocked(buildChatPage).mockReturnValueOnce({ ok: false, stage: 'error', failure });
    await read();
    expect(chat.recordChatPageOverflow).toHaveBeenCalledWith('error');
    expect(http.sendJson).toHaveBeenCalledExactlyOnceWith(res, 503, failure);
    expect(http.sendEncodedJson).not.toHaveBeenCalled();
  });

  it('bounds transcript errors and gives revocation precedence over a failed read', async () => {
    runtime.readTranscript.mockRejectedValueOnce(Error('secret text')).mockImplementationOnce(async () => {
      access.waiting.mockReturnValue(false);
      throw Error('secret path');
    });
    await read();
    await read();
    expect(http.sendJson.mock.calls).toEqual([[res, 500, { error: 'chat_snapshot_failed' }], [res, 403, revoked]]);
    expect(chat.appLog).toHaveBeenCalledOnce();
    expect(chat.appLog.mock.calls[0][3]).toEqual({ meta: { errorName: 'Error' } });
  });
});

describe('controller, canvas and reconnect reads', () => {
  it('binds controller history to current desktop membership and forwards retry headers', async () => {
    const ctx = context('/?agentId=a%20b');
    chat.readControllerChat.mockResolvedValue({ status: 429, body: { error: 'busy' } });
    access.requireMtls.mockReturnValueOnce(true);
    await handleControllerChatRoute(ctx);
    expect(chat.readControllerChat).not.toHaveBeenCalled();
    await handleControllerChatRoute(ctx, true);
    const [machine, query, sessions, authorized] = chat.readControllerChat.mock.calls[0];
    expect([machine, query.get('agentId'), sessions]).toEqual(['desktop', 'a b', true]);
    expect(authorized()).toBe(true);
    access.stillAuthorized.mockReturnValueOnce(false);
    expect(authorized()).toBe(false);
    access.isDesktopNetworkMember.mockReturnValueOnce(false);
    expect(authorized()).toBe(false);
    access.getPeer.mockReturnValue({ networkPending: true });
    expect(authorized()).toBe(false);
    expect(res.setHeader.mock.calls).toEqual([['Cache-Control', 'no-store'], ['Retry-After', '1']]);
    expect(http.sendJson).toHaveBeenCalledWith(res, 429, { error: 'busy' });
  });

  it('scopes canvas reads to the routed project or app and stops on a failed project lookup', async () => {
    const ctx = context();
    chat.readCanvasState.mockResolvedValue({ nodes: [] });
    await handleMobileCanvasRoute(ctx, match);
    expect(chat.readCanvasState).not.toHaveBeenCalled();
    expect(catalog.routeProject).toHaveBeenCalledWith(ctx, 'a b');
    catalog.routeProject.mockResolvedValue(project);
    await handleMobileCanvasRoute(ctx, match);
    await handleMobileCanvasRoute(ctx, [''] as RegExpMatchArray);
    expect(chat.readCanvasState.mock.calls).toEqual([[project.path], [undefined]]);
    expect(http.sendJson.mock.calls).toEqual([
      [res, 200, { projectId: 'a b', state: { nodes: [] } }, ctx.req], [res, 200, { state: { nodes: [] } }, ctx.req],
    ]);
  });

  it('lists only visible durable and quick agents and represents helper approvals without helper sessions', async () => {
    const ctx = context();
    catalog.readLocalQuickProjects.mockResolvedValue([project, { id: 'p', path: 'other' }, { id: 'other', path: project.path }]);
    catalog.listDurable.mockResolvedValue([durable.config, { id: 'gone', disposedAt: 1 }, { id: 'private', controllerHelper: true }]);
    catalog.activeDispatcher.mockReturnValue({ config: { id: 'd', createdAt: 2 } });
    catalog.dispatcherRecord.mockReturnValue({ name: 'D' });
    catalog.runningDispatcherHelpers.mockResolvedValue([{ id: 'h', name: 'helper' }]);
    catalog.trackedQuickAgents.set('q', { id: 'q', projectId: 'p', status: 'running', spawnedAt: 12 });
    catalog.getDetailedStatus.mockReturnValue('busy');
    catalog.isAgentRunning.mockImplementation(id => id !== 'd');
    catalog.listPendingForAgent.mockImplementation(id => id === 'h' ? ['request'] : []);
    catalog.oldestPermissionEvent.mockReturnValue({ id: 'request' });
    catalog.dispatcherHelperLabel.mockReturnValue('D / helper');
    chat.getAgentRuntime.mockImplementation(id => id === 'd' ? undefined : {
      ...runtime, getSessionId: () => id + '-session', getState: () => id === 'q' ? 'waiting_permission' : 'waiting_input',
    });
    await handleMobileAgentStateRoute(ctx);
    expect(catalog.reconcileLocalQuickAgents).toHaveBeenCalledWith([project]);
    expect(catalog.oldestPermissionEvent).toHaveBeenCalledWith('h', null, ['request'], 'helper');
    expect(http.sendJson).toHaveBeenCalledWith(res, 200, { version: 1, epoch: 'epoch', agents: [
      { agentId: 'a b', projectId: 'p', kind: 'durable', status: 'running', hasSession: true, lastActivityAt: 10,
        sessionId: 'a b-session', sessionState: 'waiting_input', detailedStatus: 'busy', pendingPermission: false, pendingQuestion: true },
      { agentId: 'd', projectId: 'dispatcher', kind: 'durable', isDispatcher: true, status: 'sleeping', hasSession: false, lastActivityAt: 2,
        sessionId: null, sessionState: null, detailedStatus: null, pendingPermission: false, pendingQuestion: false },
      { agentId: 'h', projectId: 'dispatcher', kind: 'durable', controllerHelper: true, agentLabel: 'D / helper', status: 'running',
        detailedStatus: 'busy', pendingPermission: true, pendingQuestion: false, lastActivityAt: undefined, pendingPermissionEvent: { id: 'request' } },
      { agentId: 'q', projectId: 'p', kind: 'quick', status: 'running', hasSession: false, lastActivityAt: 12,
        sessionId: 'q-session', sessionState: 'waiting_permission', detailedStatus: 'busy', pendingPermission: true, pendingQuestion: false },
    ] }, ctx.req);
    expect(runtime.readTranscript).not.toHaveBeenCalled();
  });

  it('allows tracked quick history and refuses unknown agents before listing sessions', async () => {
    const ctx = context();
    catalog.findMobileAgent.mockResolvedValue(null);
    await handleMobileChatSessionsRoute(ctx, match);
    expect(http.sendJson).toHaveBeenCalledWith(res, 404, { error: 'agent_not_found' });
    expect(chat.listChatSessions).not.toHaveBeenCalled();
    catalog.trackedQuickAgents.set('a b', {});
    chat.listChatSessions.mockResolvedValue(['s']);
    await handleMobileChatSessionsRoute(ctx, match);
    expect(chat.listChatSessions).toHaveBeenCalledWith('a b');
    expect(http.sendJson).toHaveBeenCalledWith(res, 200, { version: 1, epoch: 'epoch', agentId: 'a b', sessions: ['s'] }, ctx.req);
  });

  it('withholds canvas, state and sessions after asynchronous revocation', async () => {
    const ctx = context();
    access.waiting.mockReturnValue(false);
    await handleMobileCanvasRoute(ctx, [''] as RegExpMatchArray);
    await handleMobileAgentStateRoute(ctx);
    await handleMobileChatSessionsRoute(ctx, match);
    expect(http.sendJson.mock.calls).toEqual(Array(3).fill([res, 403, revoked]));
  });

  it('bounds catalog and session storage failures', async () => {
    catalog.list.mockRejectedValue(Error('private'));
    chat.listChatSessions.mockRejectedValue(Error('private'));
    await handleMobileAgentStateRoute(context());
    await handleMobileChatSessionsRoute(context(), match);
    expect(http.sendJson.mock.calls).toEqual([[res, 500, { error: 'agent_state_failed' }], [res, 500, { error: 'chat_sessions_failed' }]]);
    expect(JSON.stringify(chat.appLog.mock.calls)).not.toContain('private');
  });
});
