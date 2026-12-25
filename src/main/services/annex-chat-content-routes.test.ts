import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatFileAccessError } from './agent-runtime/chat-files';
import { MobileLinkQueryError } from './annex-chat-links';
import { createChatContentRoutes, MOBILE_RICH_READS_GLOBAL, type ChatContentRouteDeps } from './annex-chat-content-routes';
import { _forgetReviewedForTest, FULL_EVENT_MAX_BYTES, fullEventDigest, wasReviewed } from './annex-full-events';
import { createParityRoutes } from './annex-parity-routes';
import type { AnnexRouteContext } from './annex-route';
import { RunTranscriptQueryError, RunTranscriptRefusedError, RunTranscriptTooLargeError } from './annex-run-transcript';
import { ArtifactPreviewNotReadyError } from './artifact-preview-content';
import { HandoffArtifactError } from './handoff-artifact-errors';
import { ZipPreviewBusyError, ZipPreviewError } from './zip-preview';

const io = vi.hoisted(() => ({
  findAgent: vi.fn(), isQuickAgent: vi.fn(), known: vi.fn(), enabled: vi.fn(), settings: vi.fn(), network: vi.fn(),
  stat: vi.fn(), link: vi.fn(), content: vi.fn(), sent: vi.fn(), transcript: vi.fn(), runtime: vi.fn(),
  stored: vi.fn(), visible: vi.fn(), waiting: vi.fn(), controls: vi.fn(), epoch: vi.fn(), log: vi.fn(),
  load: vi.fn(), readPreview: vi.fn(), listPreviews: vi.fn(), previewPublicationCurrent: vi.fn(), inboxPublicationCurrent: vi.fn(),
  parity: vi.fn(), retryHandshake: vi.fn(), importLocalImage: vi.fn(), body: vi.fn(),
}));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: io.runtime }));
vi.mock('./agent-runtime/chat-files', () => ({ ChatFileAccessError: class extends Error { constructor(readonly code: string) { super(); } } }));
vi.mock('./agent-runtime/chat-sent-files', () => ({ readSentFile: io.sent }));
vi.mock('./agent-runtime/chat-transcript', () => ({ readChatTranscriptEvent: io.stored }));
vi.mock('./annex-chat-content', () => ({ readMobileChatContent: io.content }));
vi.mock('./annex-chat-links', () => ({ readMobileChatLink: io.link, MobileLinkQueryError: class extends Error {} }));
vi.mock('./annex-chat-stat', () => ({ readMobileChatStat: io.stat }));
vi.mock('./annex-chat-parity', () => ({
  ANNEX_CHAT_PARITY_LIMITS: { retryHandshakeMaxBodyBytes: 100, importLocalImageMaxBodyBytes: 200 },
  createDefaultAnnexChatParityHost: io.parity,
}));
// Small limits exercise both sides of the wire boundaries without allocating multi-MiB fixtures.
vi.mock('./annex-full-events', async original => ({ ...await original<typeof import('./annex-full-events')>(), FULL_EVENT_MAX_BYTES: 1024 }));
vi.mock('../../shared/received-artifact-previews', () => ({ RECEIVED_ARTIFACT_PREVIEW_LIMITS: { binaryBytes: 3 } }));
vi.mock('./annex-settings', () => ({ getSettings: io.settings, networkEnabled: io.network }));
vi.mock('./annex-run-transcript', () => ({
  readRunTranscriptBody: io.transcript, RunTranscriptQueryError: class extends Error {},
  RunTranscriptRefusedError: class extends Error {}, RunTranscriptTooLargeError: class extends Error {},
}));
vi.mock('./artifact-preview-content', () => ({ ArtifactPreviewNotReadyError: class extends Error {} }));
vi.mock('./experimental-settings', () => ({ isGraduatedFeatureOn: io.enabled }));
vi.mock('./handoff-route-registry', () => ({ loadHandoffArtifactHost: io.load }));
vi.mock('./log-service', () => ({ appLog: io.log }));
vi.mock('./mobile-attachments', () => ({ readCappedBody: io.body, MobileUploadError: class extends Error {} }));
vi.mock('./mobile-dispatcher', () => ({ phoneChatEvent: io.visible }));
vi.mock('./quick-agent-events', () => ({ knownQuickAgents: io.known }));

function request(url = '/', method = 'GET') {
  const headers: Record<string, string | number> = {};
  const res = {
    statusCode: 0, destroyed: false,
    setHeader(name: string, value: string) { headers[name] = value; },
    writeHead(status: number, values: typeof headers) { res.statusCode = status; Object.assign(headers, values); },
    write: vi.fn(), end: vi.fn(),
  };
  const req = { resume: vi.fn(), readableEnded: true, headers: {} };
  const ctx = {
    req, res, url, method, requireMtls: vi.fn(() => false),
    principal: { fingerprint: 'peer', via: 'direct' }, mobilePrincipal: 'peer',
    reauthorize: vi.fn(() => ({ ok: true })), trackOperation: vi.fn(),
  } as unknown as AnnexRouteContext;
  function reply(status: number, body: unknown) {
    expect(res.statusCode).toBe(status);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(res.write.mock.calls[0]?.[0] ?? res.end.mock.calls[0][0]))).toEqual(body);
  }
  return { ctx, res, req, headers, reply };
}

const match: RegExpMatchArray = ['', 'a%31', '1'];
const artifactId = '12345678-1234-4234-8234-123456789abc';
const artifact: RegExpMatchArray = ['', artifactId];
const durable = { project: { path: '/repo' }, config: {} };
const permission = { agentId: 'a1', type: 'permission_request', sessionId: 's', seq: 1, data: { requestId: 'r1' } };
const retired = () => { throw new Error('/secret'); };
let routes: ReturnType<typeof createChatContentRoutes>;

beforeEach(() => {
  vi.stubGlobal(MOBILE_RICH_READS_GLOBAL, undefined);
  io.waiting.mockReturnValue(true);
  io.controls.mockReturnValue(true);
  io.epoch.mockReturnValue('run');
  io.known.mockReturnValue(new Set());
  io.enabled.mockReturnValue(true);
  io.settings.mockReturnValue({ enableServer: true });
  io.network.mockReturnValue(true);
  io.findAgent.mockResolvedValue(durable);
  io.visible.mockImplementation(event => event);
  io.stored.mockResolvedValue(permission);
  io.load.mockResolvedValue({ artifactHost: () => io });
  io.previewPublicationCurrent.mockReturnValue(vi.fn());
  io.inboxPublicationCurrent.mockReturnValue(vi.fn());
  io.parity.mockReturnValue(io);
  const callerOf: ChatContentRouteDeps['callerOf'] = ctx => ({
    principal: ctx.principal, waiting: io.waiting, trusted: io.controls, owner: 'owner', pairingKey: 'pair',
    outliveAnswer: vi.fn(), whileTrusted: vi.fn(), whileWaiting: vi.fn(),
  });
  routes = createChatContentRoutes({
    callerOf, findAgent: io.findAgent, isQuickAgent: io.isQuickAgent, controls: io.controls, epoch: io.epoch,
    parityRoutes: createParityRoutes<AnnexRouteContext>({
      callerOf: ctx => ({ principal: ctx.principal, waiting: io.waiting }), asCaller: (_peer, run) => run(), failed: vi.fn(),
    }),
  });
});
afterEach(() => {
  _forgetReviewedForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['handleMobileContentRoute', 'handleRunTranscriptRoute', 'handleMobileArtifactContentRoute', 'handleMobileFullEventRoute'] as const)(
  'requires a pinned principal before %s', async name => {
    const r = request();
    r.ctx.mobilePrincipal = undefined;
    await routes[name](r.ctx, match);
    r.reply(403, { error: 'client_certificate_required' });
    expect(io.findAgent).not.toHaveBeenCalled();
    expect(io.load).not.toHaveBeenCalled();
  });

describe('private rich reads', () => {
  it.each([
    ['handleMobileContentRoute', 'content', '?path=f', 'content'], ['handleMobileContentRoute', 'content', '?mediaRef=x', 'media'],
    ['handleMobileLinkRoute', 'link', '?href=x', 'link'], ['handleMobileStatRoute', 'stat', '?path=x', 'stat'],
  ] as const)('routes %s %s %s through the live feature gate', async (name, reader, url, counter) => {
    const r = request(url);
    io[reader].mockResolvedValue({ kind: reader });
    await routes[name](r.ctx, match);
    expect(routes[name].privateRead).toBe(true);
    expect(r.headers['Cache-Control']).toBe('no-store');
    r.reply(200, { kind: reader });
    const [query, id, enabled] = io[reader].mock.calls[0];
    expect([query.toString(), id, enabled()]).toEqual([url.slice(1), 'a1', true]);
    expect(Reflect.get(globalThis, MOBILE_RICH_READS_GLOBAL)).toEqual({ stat: 0, link: 0, media: 0, content: 0, [counter]: 1 });
    io.enabled.mockReturnValue(false);
    expect(enabled()).toBe(false);
    expect(r.ctx.assertRecoveryCurrent).toThrow();
  });

  it.each([null, { config: { disposedAt: 1 } }])('requires a live or tracked quick agent for %j', async info => {
    io.findAgent.mockResolvedValue(info);
    const r = request();
    await routes.handleMobileContentRoute(r.ctx, match);
    r.reply(404, { error: 'agent_not_found' });
    expect(io.content).not.toHaveBeenCalled();
    io.isQuickAgent.mockReturnValue(true);
    io.content.mockResolvedValue({ ok: true });
    const quick = request();
    await routes.handleMobileContentRoute(quick.ctx, match);
    quick.reply(200, { ok: true });
    expect(io.isQuickAgent).toHaveBeenCalledWith('a1');
  });

  it.each([
    [new ChatFileAccessError('not_allowed'), 404, { error: 'content_unavailable' }],
    [new ChatFileAccessError('expired'), 404, { error: 'content_unavailable', code: 'expired' }],
    [new ZipPreviewError('malformed'), 422, { error: 'zip_preview_unavailable', reason: 'malformed' }],
    [new ZipPreviewBusyError(), 429, { error: 'preview_busy' }],
    [new MobileLinkQueryError(), 400, { error: 'invalid_query' }],
    [new Error('/secret'), 404, { error: 'content_unavailable' }],
  ] as const)('bounds %s without path diagnostics', async (error, status, body) => {
    io.link.mockRejectedValue(error);
    const r = request();
    await routes.handleMobileLinkRoute(r.ctx, match);
    r.reply(status, body);
    expect(io.log).not.toHaveBeenCalled();
  });

  it.each(['revoked', 'revoked-error', 'disabled-error', 'recovery'])('withholds content on %s', async reason => {
    const r = request();
    if (reason === 'recovery') r.ctx.assertRecoveryCurrent = retired;
    io.content.mockImplementation(() => {
      if (reason.startsWith('revoked')) io.waiting.mockReturnValue(false);
      if (reason === 'disabled-error') io.enabled.mockReturnValue(false);
      if (reason.endsWith('error')) throw new MobileLinkQueryError();
      return { private: true };
    });
    await routes.handleMobileContentRoute(r.ctx, match);
    if (reason === 'disabled-error') r.reply(404, { error: 'content_unavailable' });
    else r.reply(403, { error: 'authorization_revoked' });
    if (reason === 'revoked') expect(Reflect.get(globalThis, MOBILE_RICH_READS_GLOBAL)).toBeUndefined();
  });
});

describe('headless run transcripts', () => {
  it.each(['recorded', 'tracked', 'durable'])('admits a %s run and guards recovery', async kind => {
    if (kind !== 'durable') io.findAgent.mockResolvedValue(null);
    if (kind === 'recorded') io.known.mockReturnValue(new Set(['a1']));
    if (kind === 'tracked') io.isQuickAgent.mockReturnValue(true);
    const r = request('?op=info');
    io.transcript.mockResolvedValue('{"events":2}');
    await routes.handleRunTranscriptRoute(r.ctx, match);
    r.reply(200, { events: 2 });
    expect(io.transcript.mock.calls[0][0].get('op')).toBe('info');
    expect(io.transcript.mock.calls[0][1]).toBe('a1');
    io.waiting.mockReturnValue(false);
    expect(r.ctx.assertRecoveryCurrent).toThrow();
  });
  it.each(['%', 'a/b', 'gone'])('refuses %s without opening a transcript', async id => {
    io.findAgent.mockResolvedValue({ config: { disposedAt: 1 } });
    const r = request();
    await routes.handleRunTranscriptRoute(r.ctx, ['', id]);
    if (id === '%') r.reply(400, { error: 'invalid_query' });
    else r.reply(404, { error: 'agent_not_found' });
    if (id !== 'gone') expect(io.findAgent).not.toHaveBeenCalled();
    expect(io.transcript).not.toHaveBeenCalled();
  });
  it.each([
    [new RunTranscriptTooLargeError(), 413, 'transcript_too_large'], [new RunTranscriptQueryError(), 400, 'invalid_query'],
    [new RunTranscriptRefusedError(), 404, 'run_record_unavailable'], [new Error('/secret'), 500, 'transcript_read_failed'],
  ] as const)('maps %s without disclosing transcript data', async (error, status, code) => {
    io.transcript.mockRejectedValue(error);
    const r = request();
    await routes.handleRunTranscriptRoute(r.ctx, match);
    r.reply(status, { error: code });
    expect(JSON.stringify(io.log.mock.calls)).not.toContain('/secret');
    if (status === 500) expect(io.log.mock.calls[0][3]).toEqual({ meta: { errorName: 'Error' } });
  });
  it.each([true, false])('checks access after the transcript read (failed=%s)', async failed => {
    io.transcript.mockImplementation(() => {
      io.waiting.mockReturnValue(false);
      if (failed) throw new RunTranscriptQueryError();
      return '{}';
    });
    const r = request();
    await routes.handleRunTranscriptRoute(r.ctx, match);
    r.reply(403, { error: 'authorization_revoked' });
  });
});

describe('received artifact previews', () => {
  it.each(['feature', 'network', 'server', 'handoffs', 'caller'])('checks %s before loading the host', async gate => {
    if (gate === 'feature') io.enabled.mockReturnValue(false);
    if (gate === 'network') io.network.mockReturnValue(false);
    if (gate === 'server') io.settings.mockReturnValue({ enableServer: false });
    if (gate === 'handoffs') io.settings.mockReturnValue({ enableServer: true, acceptHandoffs: false });
    if (gate === 'caller') io.waiting.mockReturnValue(false);
    const r = request();
    await routes.handleMobileArtifactInboxRoute(r.ctx, ['']);
    if (gate === 'caller') r.reply(403, { error: 'authorization_revoked' });
    else r.reply(404, { error: 'artifact_unavailable' });
    expect(io.load).not.toHaveBeenCalled();
  });

  it.each([['?save=yes', artifactId], ['/', '%'], ['/', 'bad']])('refuses query or malformed artifact %s %s', async (url, id) => {
    const r = request(url);
    await routes.handleMobileArtifactContentRoute(r.ctx, ['', id]);
    r.reply(400, { error: 'invalid_query' });
    expect(io.load).not.toHaveBeenCalled();
  });

  it.each([['abc', { base64: 'YWJj' }], ['abcd', { tooLarge: true }], [undefined, {}]] as const)(
    'serves bounded preview %s without raw bytes', async (bytes, output) => {
      const r = request();
      io.readPreview.mockResolvedValue({ name: 'item', data: bytes && Buffer.from(bytes) });
      await routes.handleMobileArtifactContentRoute(r.ctx, artifact);
      r.reply(200, { name: 'item', ...output });
      expect(io.readPreview).toHaveBeenCalledWith(artifactId, expect.any(Function), 'phone');
      expect(io.previewPublicationCurrent).toHaveBeenNthCalledWith(1, artifactId, expect.any(Function), false);
      expect(io.previewPublicationCurrent).toHaveBeenNthCalledWith(2, artifactId, io.readPreview.mock.calls[0][1]);
    });

  it.each(['load', 'content', 'publication', 'inbox'])('withholds previews when %s authority retires', async stage => {
    const r = request();
    if (stage === 'load') io.load.mockImplementation(() => { io.waiting.mockReturnValue(false); return { artifactHost: () => io }; });
    if (stage === 'content') io.previewPublicationCurrent.mockReturnValueOnce(retired);
    if (stage === 'publication') io.previewPublicationCurrent.mockReturnValueOnce(vi.fn()).mockReturnValueOnce(retired);
    if (stage === 'inbox') {
      io.listPreviews.mockResolvedValue(['secret']);
      io.inboxPublicationCurrent.mockReturnValue(retired);
      await routes.handleMobileArtifactInboxRoute(r.ctx, ['']);
      expect(io.inboxPublicationCurrent).toHaveBeenCalledWith(['secret'], expect.any(Function));
    } else {
      io.readPreview.mockResolvedValue({ name: 'secret' });
      await routes.handleMobileArtifactContentRoute(r.ctx, artifact);
      if (stage === 'load') expect(io.previewPublicationCurrent).not.toHaveBeenCalled();
      if (stage !== 'publication') expect(io.readPreview).not.toHaveBeenCalled();
    }
    r.reply(403, { error: 'authorization_revoked' });
  });

  it.each([
    [new ZipPreviewError('malformed'), 422, { error: 'zip_preview_unavailable', reason: 'malformed' }],
    [new ZipPreviewBusyError(), 429, { error: 'preview_busy' }],
    [new ArtifactPreviewNotReadyError(), 409, { error: 'artifact_not_ready' }],
    [new HandoffArtifactError('refused'), 404, { error: 'artifact_unavailable' }],
    [new Error('/secret'), 503, { error: 'content_unavailable' }],
  ] as const)('redacts preview failures %s', async (error, status, body) => {
    io.readPreview.mockRejectedValue(error);
    const r = request();
    await routes.handleMobileArtifactContentRoute(r.ctx, artifact);
    r.reply(status, body);
    expect(io.log).not.toHaveBeenCalled();
  });
});

describe('sent files', () => {
  const read = async (query = 'sessionId=s') => {
    const r = request('?' + query);
    await routes.handleSentFileRoute(r.ctx, ['', 'a%31', 'ref%32']);
    expect(r.headers['Cache-Control']).toBe('no-store');
    return r;
  };

  it.each(['', 'sessionId=s&sessionId=x', 'sessionId=s&path=f', 'sessionId=s&preview=0', 'sessionId=s&preview=1&preview=1'])(
    'rejects %s before lookup', async query => {
      (await read(query)).reply(400, { version: 1, error: 'invalid_query' });
      expect(io.findAgent).not.toHaveBeenCalled();
    });

  it.each(Object.entries({ available: 200, missing: 404, expired: 410, changed: 409, unsupported: 415, too_large: 413, unreadable: 503, refused: 403, busy: 429 }))(
    'binds %s to its session and translates the status', async (status, code) => {
      const preview = status === 'available';
      io.sent.mockResolvedValue({ version: 1, status });
      (await read('sessionId=s%2F2' + (preview ? '&preview=1' : ''))).reply(code, { version: 1, status });
      expect(io.sent).toHaveBeenCalledWith('a1', 'ref2', 's/2', preview, expect.any(Function));
      io.enabled.mockReturnValue(false);
      expect(io.sent.mock.calls[0][4]()).toBe(false);
    });

  it.each(['disabled', 'lookup', 'disposed', 'read', 'revoked-error', 'error'])('stops on %s', async stage => {
    if (stage === 'disabled') io.enabled.mockReturnValue(false);
    if (stage === 'lookup') io.findAgent.mockImplementation(() => { io.waiting.mockReturnValue(false); return durable; });
    if (stage === 'disposed') io.findAgent.mockResolvedValue({ config: { disposedAt: 1 } });
    io.sent.mockImplementation(() => {
      if (stage !== 'error') io.waiting.mockReturnValue(false);
      if (stage.endsWith('error')) throw new Error('/secret');
      return { status: 'available', private: true };
    });
    const r = await read();
    if (stage === 'disabled') expect(io.findAgent).not.toHaveBeenCalled();
    if (['disabled', 'lookup', 'disposed'].includes(stage)) expect(io.sent).not.toHaveBeenCalled();
    if (stage === 'disposed') r.reply(404, { version: 1, status: 'missing' });
    else if (stage === 'error') r.reply(503, { version: 1, status: 'unreadable' });
    else r.reply(403, { version: 1, status: 'refused' });
  });
});

describe('full events', () => {
  const read = async (seq = '1', session = 's', id = 'a%31') => {
    const r = request('?sessionId=' + session);
    await routes.handleMobileFullEventRoute(r.ctx, ['', id, seq]);
    return r;
  };
  const reviewed = () => wasReviewed('peer', 'run', permission, fullEventDigest(permission));
  const live = () => ({ kind: 'chat', isRunning: () => true, getSessionId: () => 's' });
  const wire = (event: unknown) => ({ version: 1, agentId: 'a1', sessionId: 's', seq: 1, digest: fullEventDigest(event), event });

  it.each([['0', 's'], ['1e2', 's'], ['9007199254740992', 's'], ['1', ''], ['1', 'x'.repeat(257)], ['1', 's', '%']])(
    'rejects invalid event coordinates %s %s', async (seq, session, id) => {
      (await read(seq, session, id)).reply(400, { error: 'invalid_query' });
      expect(io.findAgent).not.toHaveBeenCalled();
    });

  it.each(['stopped', 'other-session', 'terminal'])('reads disk for a %s runtime', async reason => {
    const session = 's'.repeat(256);
    io.runtime.mockReturnValue({
      kind: reason === 'terminal' ? 'terminal' : 'chat', isRunning: () => reason !== 'stopped',
      getSessionId: () => reason === 'other-session' ? 'other' : session,
    });
    io.stored.mockResolvedValue(null);
    (await read('1', session)).reply(404, { error: 'event_not_found' });
    expect(io.stored).toHaveBeenCalledWith('a1', { sessionId: session, eventSessionId: session, seq: 1 });
    expect(io.visible).not.toHaveBeenCalled();
  });

  it.each(['indexed', 'fallback'])('serves only the phone projection via %s and remembers its review', async path => {
    const raw = { ...permission, secret: '/secret' };
    const indexed = vi.fn().mockResolvedValue(raw);
    io.runtime.mockReturnValue(path === 'indexed' ? { ...live(), readTranscriptEvent: indexed }
      : { ...live(), readTranscript: async () => ({ events: [{ ...raw, seq: 2 }, { ...raw, sessionId: 'x' }, raw] }) });
    io.visible.mockReturnValue(permission);
    const r = await read();
    if (path === 'indexed') expect(indexed).toHaveBeenCalledWith('s', 1);
    expect(io.stored).not.toHaveBeenCalled();
    expect(io.visible).toHaveBeenCalledWith(raw);
    r.reply(200, wire(permission));
    expect(r.headers['Cache-Control']).toBe('no-store');
    expect(reviewed()).toBe(true);
  });

  it.each(['initial', 'epoch', 'controls', 'hidden', 'wrong-agent', 'disposed', 'error'])('prevents disclosure and review on %s', async reason => {
    if (reason === 'initial') io.controls.mockReturnValue(false);
    if (reason === 'disposed') io.findAgent.mockResolvedValue({ config: { disposedAt: 1 } });
    io.stored.mockImplementation(() => {
      if (reason === 'epoch') io.epoch.mockReturnValue('new-run');
      if (reason === 'controls') io.controls.mockReturnValue(false);
      if (reason === 'error') throw new Error('/secret');
      return permission;
    });
    if (reason === 'hidden') io.visible.mockReturnValue(undefined);
    if (reason === 'wrong-agent') io.visible.mockReturnValue({ ...permission, agentId: 'other' });
    const r = await read();
    if (reason === 'initial') expect(io.findAgent).not.toHaveBeenCalled();
    if (reason === 'disposed') {
      r.reply(404, { error: 'agent_not_found' });
      expect(io.stored).not.toHaveBeenCalled();
    } else if (reason === 'error') {
      r.reply(500, { error: 'event_unavailable' });
      expect(io.log.mock.calls[0][3]).toEqual({ meta: { errorName: 'Error' } });
    } else if (reason === 'hidden' || reason === 'wrong-agent') r.reply(404, { error: 'event_not_found' });
    else r.reply(403, { error: 'authorization_revoked' });
    expect(reviewed()).toBe(false);
  });

  it.each([0, 1])('checks UTF-8 bytes at cap + %i before recording review', async extra => {
    const event = { ...permission, text: 'é' };
    const bytes = FULL_EVENT_MAX_BYTES + extra;
    event.text += 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(wire(event))));
    io.stored.mockResolvedValue(event);
    const r = await read();
    if (extra) r.reply(413, { error: 'event_too_large', bytes, maximumBytes: FULL_EVENT_MAX_BYTES });
    else r.reply(200, wire(event));
    expect(wasReviewed('peer', 'run', event, fullEventDigest(event))).toBe(!extra);
  });

  it('serves a quick agent message without marking a permission reviewed', async () => {
    io.findAgent.mockResolvedValue(null);
    io.isQuickAgent.mockReturnValue(true);
    const message = { ...permission, type: 'message' };
    io.stored.mockResolvedValue(message);
    (await read()).reply(200, wire(message));
    expect(wasReviewed('peer', 'run', message, fullEventDigest(message))).toBe(false);
  });
});

describe('paired chat writes', () => {
  it.each([['handleMobileImportLocalImageRoute', 'importLocalImage', 200], ['handleMobileRetryHandshakeRoute', 'retryHandshake', 100]] as const)(
    'forwards bounded raw bytes to %s and reports a committed revocation', async (route, call, cap) => {
      const r = request('/', 'POST');
      const bytes = Buffer.from('raw');
      io.body.mockResolvedValue(bytes);
      io[call].mockImplementation(() => { io.waiting.mockReturnValue(false); return { committed: true, status: 200, body: {} }; });
      await routes[route](r.ctx, match);
      expect(io.body).toHaveBeenCalledWith(r.req, cap);
      expect(io[call]).toHaveBeenCalledWith('a%31', bytes, io.waiting);
      r.reply(409, { error: 'authorization_revoked', committed: true });
    });

  it('looks up only live project paths for the paired write host', async () => {
    io.body.mockResolvedValue(Buffer.from('raw'));
    io.retryHandshake.mockResolvedValue({ status: 200, body: {} });
    const r = request('/', 'POST');
    await routes.handleMobileRetryHandshakeRoute(r.ctx, match);
    r.reply(200, {});
    const lookup = io.parity.mock.calls[0][0];
    expect(await lookup.findAgent('a1')).toEqual({ projectPath: '/repo' });
    io.findAgent.mockResolvedValue({ config: { disposedAt: 1 }, project: durable.project });
    expect(await lookup.findAgent('a1')).toBeNull();
    io.isQuickAgent.mockReturnValue(true);
    expect(lookup.isTrackedQuickAgent('a1')).toBe(true);
    expect(io.isQuickAgent).toHaveBeenCalledWith('a1');
  });

  it('rejects query parameters before reading or constructing a host', async () => {
    const r = request('?x=1', 'POST');
    await routes.handleMobileRetryHandshakeRoute(r.ctx, match);
    r.reply(400, { error: 'invalid_query' });
    expect(io.body).not.toHaveBeenCalled();
    expect(io.parity).not.toHaveBeenCalled();
  });
});
