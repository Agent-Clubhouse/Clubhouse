import { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAT_FILE_MAX_BYTES, CHAT_IMAGE_SOURCE_MAX_BYTES } from '../../shared/chat';
import type { CommitFence } from '../util/open-file';
import { ANNEX_CHAT_PARITY_LIMITS } from './annex-chat-parity';
import { createUploadRoutes, type UploadRouteDeps } from './annex-upload-routes';
import { MobileUploadError } from './mobile-attachments';

const host = vi.hoisted(() => ({
  runtime: vi.fn(), registry: vi.fn(), lease: vi.fn(), dispatcher: vi.fn(), surface: vi.fn(),
}));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: host.runtime }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: host.registry }));
vi.mock('./agent-config', () => ({ readDurableRegistrationLease: host.lease }));
vi.mock('./mobile-dispatcher', () => ({
  activeDispatcher: host.dispatcher, isDispatcherProjectId: (id: string) => id === 'dispatcher',
}));
vi.mock('./settings-audit', () => ({ withSettingsSurface: host.surface }));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 60000 }));
vi.mock('./agent-runtime/chat-files', () => ({}));
vi.mock('./agent-runtime/handshake-retry', () => ({}));
vi.mock('./mobile-control', () => ({}));
vi.mock('./experimental-settings', () => ({}));

afterEach(() => { vi.restoreAllMocks(); });

const nameHeader = 'x-clubhouse-attachment-name';
const staged = { version: 1, attachmentId: 'staged' };
type Mode = 'file' | 'image';
type Context = Parameters<ReturnType<typeof createUploadRoutes>['file']>[0];

function request(mode: Mode = 'file') {
  const headers: IncomingHttpHeaders = { 'content-type': 'application/octet-stream', 'content-length': '3' };
  const req = Object.assign(new EventEmitter(), { headers, pause: vi.fn(), resume: vi.fn() });
  const res = { setHeader: vi.fn(), writeHead: vi.fn(), write: vi.fn(), end: vi.fn(), destroyed: false, writableEnded: false };
  const principal = { fingerprint: 'peer', via: 'reverse' };
  const ctx = {
    req, res, principal, requireMtls: vi.fn(() => false), url: '/upload', mobilePrincipal: 'phone' as string | undefined,
  };
  const state = {
    allowed: true, live: true, run: 1, images: true, running: true, current: true,
    generation: 1, pending: false, quick: undefined as object | undefined,
  };
  const runtime = { kind: 'chat', isRunning: () => state.running, getCapabilities: () => ({ images: state.images }) };
  host.runtime.mockReturnValue(runtime);
  host.registry.mockImplementation(() => ({ generation: state.generation, pending: state.pending }));
  const close = vi.fn(async () => {});
  host.lease.mockResolvedValue({ isCurrent: () => state.current, close });
  host.surface.mockImplementation((_surface, _actor, work) => work());

  const agent = { project: { id: 'project', path: '/project' }, config: { createdAt: 'then' } };
  const hooks = {
    streaming: () => {}, beforeWrite: () => {}, afterWrite: () => {},
  };
  const result = { ...staged };
  const attachments = {
    checkLimits: vi.fn(), discard: vi.fn(async () => {}),
    uploadFile: vi.fn(async (_peer: string, _id: string, _body: Buffer, opts: { commit: CommitFence }) => {
      hooks.beforeWrite();
      opts.commit.beforeCommit();
      opts.commit.onCommitted?.();
      hooks.afterWrite();
      return result;
    }),
    upload: vi.fn(async (_peer: string, _id: string, _body: Buffer, check: () => void) => {
      hooks.beforeWrite();
      check();
      hooks.afterWrite();
      return result;
    }),
  };
  const deps = {
    attachments, callerOf: vi.fn(() => ({ principal, waiting: () => state.allowed })),
    serverRun: () => state.run, controls: () => state.allowed, requestLive: () => state.live,
    findAgent: vi.fn(async (): Promise<typeof agent | null> => agent), quickAgent: () => state.quick,
    findPeer: vi.fn((): object | undefined => ({})), surfaceOf: () => 'annex_desktop',
  };
  const routes = createUploadRoutes(deps as unknown as UploadRouteDeps);

  // Feed the real capped reader once it subscribes. A refusal can install its own drain listener.
  const send = async (id = 'a%31', body = Buffer.from('abc')) => {
    const feed = (event: string) => {
      if (event !== 'data') return;
      req.off('newListener', feed);
      queueMicrotask(() => {
        req.emit('data', body);
        hooks.streaming();
        req.emit('end');
      });
    };
    req.on('newListener', feed);
    try {
      await routes[mode](ctx as unknown as Context, ['', id]);
    } finally {
      req.off('newListener', feed);
      req.emit('close');
    }
  };
  const reply = (status: number, body: unknown) => {
    expect(res.writeHead).toHaveBeenCalledExactlyOnceWith(status, expect.any(Object));
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(JSON.parse(res.write.mock.calls[0]?.[0] ?? res.end.mock.calls[0][0])).toEqual(body);
  };
  const refused = (status: number, error: string) => reply(status, { version: 1, error });
  return { ctx, headers, req, res, state, runtime, agent, hooks, result, attachments, deps, close, send, reply, refused };
}

describe('upload admission', () => {
  it('checks file mTLS before resolving a caller, looking up an agent or parsing input', async () => {
    const r = request();
    r.ctx.requireMtls.mockReturnValue(true);
    await r.send('%');
    expect(r.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(r.req.resume).toHaveBeenCalledOnce();
    expect(r.deps.callerOf).not.toHaveBeenCalled();
    expect(r.res.writeHead).not.toHaveBeenCalled();
  });

  it('drains an unknown peer without looking up the target', async () => {
    const r = request();
    r.deps.findPeer.mockReturnValue(undefined);
    await r.send();
    r.refused(403, 'peer_role_not_allowed');
    expect(r.req.resume).toHaveBeenCalledOnce();
    expect(r.deps.findAgent).not.toHaveBeenCalled();
  });

  it('leaves an ended response alone on refusal', async () => {
    const r = request();
    r.res.writableEnded = true;
    r.headers['content-type'] = 'text/plain';
    await r.send();
    expect(r.res.setHeader).not.toHaveBeenCalled();
    expect(r.res.writeHead).not.toHaveBeenCalled();
    expect(r.res.end).not.toHaveBeenCalled();
  });

  it('rejects images without a pinned mobile principal before checking limits', async () => {
    const r = request('image');
    r.ctx.mobilePrincipal = undefined;
    await r.send();
    r.reply(403, { error: 'client_certificate_required' });
    expect(r.attachments.checkLimits).not.toHaveBeenCalled();
  });

  it('rejects non-image MIME before quota checks and drains an unknown-length body', async () => {
    const r = request('image');
    delete r.headers['content-length'];
    r.headers['content-type'] = 'application/json';
    await r.send();
    r.refused(415, 'unsupported_media_type');
    expect(r.attachments.checkLimits).not.toHaveBeenCalled();
    expect(r.res.writeHead).toHaveBeenCalledWith(415, expect.objectContaining({ Connection: 'close' }));
  });

  it.each([
    ['query', '?path=x', 'a', 'application/octet-stream', 400, 'invalid_query'],
    ['traversal', '', '..%2Fdir', 'application/octet-stream', 400, 'invalid_id'],
    ['image MIME', '', 'a', 'image/png', 415, 'unsupported_media_type'],
  ] as const)('rejects %s before quota and agent lookup', async (_, query, id, mime, status, error) => {
    const r = request();
    r.headers['content-length'] = String(CHAT_FILE_MAX_BYTES);
    r.ctx.url += query;
    r.headers['content-type'] = mime;
    await r.send(id);
    r.refused(status, error);
    expect(r.attachments.checkLimits).not.toHaveBeenCalled();
    expect(r.deps.findAgent).not.toHaveBeenCalled();
    expect(r.req.resume).toHaveBeenCalledOnce();
    expect(r.res.write).not.toHaveBeenCalled();
  });

  it.each(['', 'bad%', 'x%00y', 'x\ny', 'x'.repeat(513), ['one', 'two']].map(raw => ({ raw })))(
    'refuses malformed or ambiguous attachment names (case %#)', async ({ raw }) => {
      const r = request();
      r.headers[nameHeader] = raw;
      await r.send();
      r.refused(400, 'invalid_header');
      expect(r.attachments.checkLimits).not.toHaveBeenCalled();
    },
  );

  it('forwards decoded metadata and bytes under the paired actor and closes the registration', async () => {
    const r = request();
    r.state.images = false;
    const encoded = 'caf%C3%A9%20notes.txt';
    const prefix = 'a'.repeat(512 - encoded.length);
    r.headers[nameHeader] = prefix + encoded;
    let closed = false;
    r.close.mockImplementation(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      closed = true;
    });
    await r.send();
    r.reply(200, staged);
    expect(r.attachments.checkLimits).toHaveBeenCalledWith('peer', 3);
    expect(host.lease).toHaveBeenCalledWith('/project', 'a1', 'then');
    expect(host.surface).toHaveBeenCalledWith('annex_desktop', 'peer', expect.any(Function));
    expect(r.attachments.uploadFile).toHaveBeenCalledWith('peer', 'a1', Buffer.from('abc'),
      expect.objectContaining({ name: prefix + 'café notes.txt' }));
    expect(closed).toBe(true);
    expect(r.close).toHaveBeenCalledOnce();
  });

  it.each([['file', CHAT_FILE_MAX_BYTES], ['image', CHAT_IMAGE_SOURCE_MAX_BYTES]] as const)(
    'sends 413 and drains an oversized %s declaration', async (mode, cap) => {
      const r = request(mode);
      r.headers['content-length'] = String(cap + 1);
      await r.send();
      r.refused(413, 'too_large');
      expect(r.res.writeHead).toHaveBeenCalledWith(413, expect.objectContaining({ Connection: 'close' }));
      expect(r.req.resume).toHaveBeenCalledOnce();
      expect(r.deps.findAgent).not.toHaveBeenCalled();
      expect(r.attachments.checkLimits).not.toHaveBeenCalled();
    },
  );

  it('accepts the exact file limit and charges the declared bytes', async () => {
    const r = request();
    r.headers['content-length'] = String(CHAT_FILE_MAX_BYTES);
    await r.send('a', Buffer.alloc(CHAT_FILE_MAX_BYTES));
    r.reply(200, staged);
    expect(r.attachments.checkLimits).toHaveBeenCalledWith('peer', CHAT_FILE_MAX_BYTES);
    expect(r.attachments.uploadFile.mock.calls[0][2].length).toBe(CHAT_FILE_MAX_BYTES);
  });

  it('accepts the exact image source limit and returns the fitted metadata', async () => {
    const r = request('image');
    const fitted = { ...staged, bytes: 300, mimeType: 'image/jpeg', width: 2048, height: 1152 };
    r.attachments.upload.mockResolvedValueOnce(fitted);
    r.headers['content-length'] = String(CHAT_IMAGE_SOURCE_MAX_BYTES);
    await r.send('a', Buffer.alloc(CHAT_IMAGE_SOURCE_MAX_BYTES));
    r.reply(200, fitted);
    expect(r.attachments.checkLimits).toHaveBeenCalledWith('phone', CHAT_IMAGE_SOURCE_MAX_BYTES);
    expect(r.attachments.upload.mock.calls[0][2].length).toBe(CHAT_IMAGE_SOURCE_MAX_BYTES);
  });

  it('pauses and drains when streamed bytes exceed the declared image length and cap', async () => {
    const r = request('image');
    await r.send('a', Buffer.alloc(CHAT_IMAGE_SOURCE_MAX_BYTES + 1));
    r.refused(413, 'too_large');
    expect(r.req.pause).toHaveBeenCalledOnce();
    expect(r.res.writeHead).toHaveBeenCalledWith(413, expect.objectContaining({ Connection: 'close' }));
    expect(r.attachments.upload).not.toHaveBeenCalled();
  });

  it.each([[1001, '2'], [0, '1']])('rounds a %i ms retry delay up to at least one second', async (ms, seconds) => {
    const r = request();
    r.attachments.checkLimits.mockImplementation(() => { throw new MobileUploadError('rate_limited', 429, ms); });
    await r.send();
    r.refused(429, 'rate_limited');
    expect(r.res.setHeader).toHaveBeenCalledWith('Retry-After', seconds);
  });
});

describe('authorization and upload lifetime', () => {
  it('stops after agent lookup if authority was revoked before lease acquisition', async () => {
    const r = request();
    r.deps.findAgent.mockImplementation(async () => {
      r.state.allowed = false;
      return r.agent;
    });
    await r.send();
    r.refused(403, 'authorization_revoked');
    expect(host.lease).not.toHaveBeenCalled();
  });

  it('releases a lease acquired after revocation without consuming the body for staging', async () => {
    const r = request();
    host.lease.mockImplementation(async () => {
      r.state.allowed = false;
      return { close: r.close, isCurrent: () => true };
    });
    await r.send();
    r.refused(403, 'authorization_revoked');
    expect(r.close).toHaveBeenCalledOnce();
    expect(r.close).toHaveBeenCalledBefore(r.res.writeHead);
    expect(r.req.resume).toHaveBeenCalledOnce();
  });

  it('refuses a missing durable lease before staging', async () => {
    const r = request();
    host.lease.mockResolvedValue(null);
    await r.send();
    r.refused(404, 'agent_not_found');
    expect(r.attachments.uploadFile).not.toHaveBeenCalled();
  });

  it('rejects a running terminal before leasing a chat target', async () => {
    const r = request();
    r.runtime.kind = 'terminal';
    await r.send();
    r.refused(409, 'not_chat');
    expect(host.lease).not.toHaveBeenCalled();
  });

  it.each(['quick', 'dispatcher'])('rejects a replacement %s with the same ID at commit', async kind => {
    const r = request();
    if (kind === 'quick') {
      r.deps.findAgent.mockResolvedValue(null);
      r.state.quick = {};
      r.hooks.beforeWrite = () => { r.state.quick = {}; };
    } else {
      r.agent.project.id = 'dispatcher';
      host.dispatcher.mockReturnValue(r.agent);
      r.hooks.beforeWrite = () => { host.dispatcher.mockReturnValue({ config: { createdAt: 'later' } }); };
    }
    await r.send();
    r.refused(404, 'agent_not_found');
    expect(r.attachments.uploadFile).toHaveBeenCalledOnce();
    expect(host.lease).not.toHaveBeenCalled();
  });

  it.each(['file', 'image'] as const)('stops a revoked %s after streaming without re-draining', async mode => {
    const r = request(mode);
    r.hooks.streaming = () => { r.state.allowed = false; };
    await r.send();
    r.refused(403, 'authorization_revoked');
    expect(r.req.resume).not.toHaveBeenCalled();
    expect(r.attachments.uploadFile).not.toHaveBeenCalled();
    expect(r.attachments.upload).not.toHaveBeenCalled();
    expect(r.close).toHaveBeenCalledOnce();
  });

  it.each([
    ['authority', 403, 'authorization_revoked'], ['current', 404, 'agent_not_found'],
    ['pending', 404, 'agent_not_found'], ['generation', 404, 'agent_not_found'],
    ['runtime', 409, 'not_chat'], ['running', 409, 'not_chat'],
  ] as const)('rechecks %s at the file commit boundary', async (change, status, error) => {
    const r = request();
    r.hooks.beforeWrite = () => {
      switch (change) {
        case 'authority': r.state.allowed = false; break;
        case 'current': r.state.current = false; break;
        case 'pending': r.state.pending = true; break;
        case 'generation': r.state.generation++; break;
        case 'runtime': host.runtime.mockReturnValue({ ...r.runtime }); break;
        case 'running': r.state.running = false; break;
      }
    };
    await r.send();
    r.refused(status, error);
    expect(r.close).toHaveBeenCalledOnce();
  });

  it.each(['authorization_revoked', 'upload_failed'])('reports committed state on %s after file rename', async error => {
    const r = request();
    r.hooks.afterWrite = () => {
      if (error === 'authorization_revoked') r.state.allowed = false;
      else throw new Error('private path');
    };
    await r.send();
    r.reply(409, { version: 1, error, committed: true });
  });

  it('bounds the serialized file reply in UTF-8 bytes and preserves the committed flag', async () => {
    const r = request();
    r.result.attachmentId = 'é'.repeat(ANNEX_CHAT_PARITY_LIMITS.maxResponseBytes / 2);
    await r.send();
    r.reply(500, { version: 1, error: 'response_too_large', committed: true });
  });

  it('rejects an image across a server restart even when the peer remains paired', async () => {
    const r = request('image');
    r.hooks.streaming = () => { r.state.run++; };
    await r.send();
    r.refused(403, 'authorization_revoked');
    expect(r.attachments.upload).not.toHaveBeenCalled();
  });

  it('rechecks control at image staging even with a live link', async () => {
    const r = request('image');
    r.hooks.beforeWrite = () => { r.state.allowed = false; };
    await r.send();
    r.refused(403, 'authorization_revoked');
    expect(r.attachments.discard).not.toHaveBeenCalled();
  });

  it('requires image capability before reading bytes', async () => {
    const r = request('image');
    r.state.images = false;
    await r.send();
    r.refused(409, 'images_not_supported');
    expect(host.lease).not.toHaveBeenCalled();
  });

  it('stages direct images for the decoded agent without requiring a reverse link', async () => {
    const r = request('image');
    r.ctx.principal.via = 'direct';
    r.state.live = false;
    r.headers['content-type'] = 'image/png';
    await r.send();
    r.reply(200, staged);
    expect(r.attachments.upload).toHaveBeenCalledWith('phone', 'a1', Buffer.from('abc'), expect.any(Function));
    expect(r.attachments.discard).not.toHaveBeenCalled();
    expect(r.close).toHaveBeenCalledOnce();
  });

  it('discards an image when the reverse connection disappears before the reply', async () => {
    const r = request('image');
    r.headers['content-type'] = 'image/png; charset=binary';
    r.hooks.afterWrite = () => { r.state.live = false; };
    const discarded = vi.fn();
    r.attachments.discard.mockImplementation(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      discarded();
    });
    await r.send();
    r.refused(403, 'authorization_revoked');
    expect(discarded).toHaveBeenCalledBefore(r.res.writeHead);
    expect(r.attachments.discard).toHaveBeenCalledWith('phone', 'a1', 'staged');
    expect(r.close).toHaveBeenCalledOnce();
  });
});
