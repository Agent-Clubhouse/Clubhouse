import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { ANNEX_FILE_LIMITS } from '../../shared/annex-files';
import { REMOTE_FILE_WATCH_HEADER, REMOTE_FILE_WATCH_LIMITS } from '../../shared/remote-file-watch';
import { createAnnexCallers } from './annex-caller';
import {
  handleAgentArtifactsRoute, handleFileWatchRoute, handleIconRoute, handleProjectFileOperationRoute,
  handleProjectFilesReadRoute, handleProjectFilesTreeRoute, handleTerminalFileDropRoute, stopFileWatches,
} from './annex-file-routes';
import * as operations from './annex-project-files';
import { reverseIncomingMessage, reverseRequestLive, ReverseResponse } from './annex-reverse-io';
import { type AnnexRouteContext, MAX_BODY_SIZE } from './annex-route';
import { RemoteFileWatches } from './remote-file-watches';
import { ICON_TEMPORARILY_UNAVAILABLE } from './icon-images';

const host = vi.hoisted(() => ({
  find: vi.fn(), cwd: vi.fn(), list: vi.fn(), caller: vi.fn(), trusted: vi.fn(), peer: vi.fn(),
  read: vi.fn(), tree: vi.fn(), icon: vi.fn(), capture: vi.fn(), projects: vi.fn(), agents: vi.fn(),
  registration: vi.fn(), witness: vi.fn(), artifact: vi.fn(), chunk: vi.fn(), begin: vi.fn(),
  identity: vi.fn(), stopping: vi.fn(), insert: vi.fn(),
}));
vi.mock('./annex-agent-lookup', () => ({
  findProjectById: host.find, routeProject: (_ctx: unknown, id: string) => host.find(id),
  answerFailure: (_ctx: unknown, _fallback: string, work: () => Promise<void>) => work(),
}));
vi.mock('./annex-peer-auth', () => ({ callerOf: host.caller, readCallerOf: host.caller }));
vi.mock('./annex-sockets', () => ({
  findPairedPeer: host.peer, privateStreamScopes: { capture: host.capture }, streamScopeOwner: (...parts: string[]) => JSON.stringify(parts),
}));
vi.mock('./annex-terminals', () => ({
  resolveShellCwd: host.cwd, terminalReadableBy: () => true,
  shells: { owners: new Map(), detached: new Set(), claimOf: () => null },
}));
vi.mock('./project-store', () => ({
  list: host.list, iconFilePath: (name: string) => name, peekProjectsChecked: host.projects, onProjectsChanged: () => vi.fn(),
}));
vi.mock('./agent-config', () => ({ peekDurableConfigsChecked: host.agents, onAgentConfigChanged: () => vi.fn() }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: host.registration, onAuthChange: () => vi.fn() } }));
vi.mock('./file-service', () => ({ readFile: host.read, readTree: host.tree }));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 30000 }));
vi.mock('./mobile-control', () => ({ MobileControlError: Error }));
vi.mock('./search-service', () => ({}));
vi.mock('./annex-staged-file-saves', () => ({ stagedFileSaves: { rememberRead: vi.fn() } }));
vi.mock('./icon-images', () => ({ readIconImage: host.icon, ICON_TEMPORARILY_UNAVAILABLE: Symbol('retry') }));
vi.mock('./annex-control', () => ({ SEEN_TTL_MS: 600000 }));
vi.mock('./annex-device-signal', () => ({ onDevicePresenceChanged: () => vi.fn() }));
vi.mock('./annex-file-watch-target', () => ({ fileWatchTarget: vi.fn() }));
vi.mock('./read-only-agent-target-witness', () => ({ captureReadOnlyProjectWitness: () => ({ current: host.witness }) }));
vi.mock('./agent-artifact/annex', () => ({ AgentArtifactAnnexHost: class { dispatch = host.artifact; } }));
vi.mock('./agent-artifact/manager', () => ({ agentArtifactManager: vi.fn() }));
vi.mock('./annex-terminal-file-drops', () => ({
  createTerminalDropHost: () => ({ operations: { chunk: host.chunk, begin: host.begin } }),
}));
vi.mock('./pty-manager', () => ({ processIdentity: host.identity, isStopping: host.stopping, write: host.insert }));
vi.mock('./mobile-dispatcher', () => ({}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: { count: vi.fn() } }));

let base: string;
let root: string;
let pairing: string;
const match: [string, string] = ['', 'proj%201'];
const peer = { pairingId: 'first', tlsCertificateFingerprint: 'cert', role: 'member', kind: 'desktop' };
const project = () => ({ path: root, id: 'proj 1', icon: 'avatar' });

function request(body: unknown = {}, url = '/files', method: 'POST' | 'GET' | 'DELETE' = 'POST') {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const live = vi.fn(() => true);
  const req = reverseIncomingMessage({ method, path: url }, bytes, {
    remoteAddress: 'host', linkOpen: live, signal: new AbortController().signal, deadline: new AbortController().signal,
  });
  const res = new ReverseResponse();
  const requireMtls = vi.fn(() => false);
  const ctx = {
    req, res, method, url, requireMtls, reauthorize: () => ({ ok: true }),
    principal: { fingerprint: 'device', pin: 'cert', role: 'member', via: 'reverse' },
  } as unknown as AnnexRouteContext;
  const json = () => JSON.parse(res.result().body.toString());
  const answer = (status: number, data: unknown) => {
    expect(res.statusCode).toBe(status);
    expect(json()).toEqual(data);
  };
  return { ctx, res, req, requireMtls, live, json, answer };
}

async function operation(body: unknown) {
  const call = request(body);
  await handleProjectFileOperationRoute(call.ctx, match);
  if (call.res.statusCode === 413 && !call.res.writableEnded) await once(call.res, 'finish');
  return call;
}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-files-')));
  root = path.join(base, 'project');
  fs.mkdirSync(root);
  pairing = 'key';
  host.find.mockImplementation(async id => id === project().id ? project() : undefined);
  host.list.mockImplementation(async () => [project()]);
  host.cwd.mockImplementation(async (p, agent) => agent ? null : p.path);
  host.peer.mockReturnValue(peer);
  host.trusted.mockReturnValue(true);
  host.caller.mockImplementation(createAnnexCallers({
    serverRun: () => 1, pairing: () => ({ key: pairing, current: host.trusted }),
    controls: () => true, requestLive: reverseRequestLive,
  }));
  host.capture.mockReturnValue({ current: vi.fn(), onRetired: vi.fn() });
});

afterEach(() => {
  stopFileWatches();
  vi.restoreAllMocks();
  removeTestTempDirSync(base);
});

describe('project file operations', () => {
  it('drains an untrusted request before lookup and checks mTLS again after the body', async () => {
    const call = request();
    const resume = vi.spyOn(call.req, 'resume');
    call.requireMtls.mockReturnValue(true);
    await handleProjectFileOperationRoute(call.ctx, match);
    expect(resume).toHaveBeenCalled();
    expect(host.find).not.toHaveBeenCalled();
    const next = request();
    next.requireMtls.mockReturnValueOnce(false).mockReturnValue(true);
    await handleProjectFileOperationRoute(next.ctx, match);
    expect(host.cwd).not.toHaveBeenCalled();
    expect(next.res.headersSent).toBe(false);
  });

  it('refuses a missing project before parsing the body', async () => {
    host.find.mockResolvedValue(undefined);
    (await operation(Buffer.from('{'))).answer(404, { error: 'project_not_found' });
    expect(host.cwd).not.toHaveBeenCalled();
  });

  it.each([
    [Buffer.from('{'), 'invalid_json'], [null, 'invalid_request'], [[], 'invalid_request'],
    [42, 'invalid_request'], [{ agentId: null }, 'invalid_target'],
  ])('refuses malformed input %# before root resolution', async (body, error) => {
    (await operation(body)).answer(400, { error });
    expect(host.cwd).not.toHaveBeenCalled();
  });

  it('accepts exactly the body cap and drains one extra byte without dispatching', async () => {
    const bytes = Buffer.from('{"op":"capabilities"}'.padEnd(MAX_BODY_SIZE));
    (await operation(bytes)).answer(200, ANNEX_FILE_LIMITS);
    const over = await operation(Buffer.concat([bytes, Buffer.from(' ')]));
    over.answer(413, { error: 'too_large', maxBytes: MAX_BODY_SIZE });
    expect(over.res.writableFinished).toBe(true);
  });

  it('does not fall back to another agent or accept a stale requested root', async () => {
    (await operation({ op: 'capabilities', agentId: 'foreign' })).answer(409, { error: 'stale_target' });
    expect(host.cwd).toHaveBeenCalledWith(project(), 'foreign');
    (await operation({ op: 'capabilities', root: base })).answer(409, { error: 'stale_target' });
  });

  it.each(['project', 'worktree', 'pairing'])('rechecks %s after asynchronous resolution', async change => {
    host.cwd.mockResolvedValueOnce(root).mockImplementation(async () => {
      if (change === 'pairing') host.trusted.mockReturnValue(false);
      return change === 'worktree' ? base : root;
    });
    if (change === 'project') host.find.mockResolvedValueOnce(project()).mockResolvedValue({ ...project(), path: base });
    const call = await operation({ op: 'capabilities', root, agentId: 'a' });
    if (change === 'pairing') call.answer(403, { error: 'authorization_revoked' });
    else call.answer(409, { error: 'stale_target' });
  });

  it('refuses revocation before any second project lookup and exposes a synchronous effect check', async () => {
    host.trusted.mockReturnValue(false);
    (await operation({ op: 'capabilities' })).answer(403, { error: 'authorization_revoked' });
    expect(host.find).toHaveBeenCalledOnce();
    host.trusted.mockReturnValue(true);
    vi.spyOn(operations, 'projectFileOperation').mockImplementation(async (_root, _body, current) => {
      host.trusted.mockReturnValue(false);
      current.check!();
      return 'private';
    });
    (await operation({ op: 'capabilities' })).answer(403, { error: 'authorization_revoked' });
  });

  it('confines real file reads and rejects an escaping directory link', async () => {
    const sibling = path.join(base, 'project-other');
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, 'secret'), 'secret');
    fs.symlinkSync(sibling, path.join(root, 'link'), 'junction');
    for (const name of ['../project-other/secret', 'link/secret']) {
      (await operation({ op: 'read', path: name })).answer(403, { error: 'path_denied' });
    }
  });

  it('aligns UTF-8 chunks, carries binary bytes, and denies session reuse across pairings and agents', async () => {
    fs.writeFileSync(path.join(root, 'data'), Buffer.concat([Buffer.from('a€'), Buffer.from([0xff, 0])]));
    host.cwd.mockResolvedValue(root);
    const read = { op: 'read', path: 'data', agentId: 'a', root };
    const first = await operation({ ...read, length: 3, align: 'utf8' });
    expect(first.json()).toMatchObject({ length: 1, total: 6, next: 1, encoding: 'base64', data: 'YQ==', eof: false });
    const next = { ...read, offset: 1, session: first.json().session };
    pairing = 'new';
    (await operation(next)).answer(409, { error: 'changed' });
    pairing = 'key';
    host.peer.mockReturnValueOnce({ ...peer, pairingId: 'second' });
    (await operation(next)).answer(409, { error: 'changed' });
    (await operation({ ...next, agentId: 'b' })).answer(409, { error: 'changed' });
    expect((await operation(next)).json()).toMatchObject({ length: 5, data: '4oKs/wA=', encoding: 'base64', eof: true });
    (await operation({ ...read, length: ANNEX_FILE_LIMITS.chunkBytes + 1 })).answer(400, { error: 'invalid_range' });
  });

  it.each([
    ['ENOENT', 404, 'ENOENT'], ['EPERM', 400, 'EPERM'], ['ENOTDIR', 400, 'ENOTDIR'],
    ['EACCES', 400, 'EACCES'], ['EISDIR', 400, 'EISDIR'], ['secret-code', 400, 'file_operation_failed'],
  ])('returns only safe file errors for %s', async (code, status, error) => {
    vi.spyOn(operations, 'projectFileOperation').mockRejectedValue(Object.assign(new Error('private path'), { code }));
    (await operation({ op: 'read' })).answer(status, { error });
  });
});

describe('project tree and text', () => {
  it.each([handleProjectFilesTreeRoute, handleProjectFilesReadRoute])('blocks a sibling with the same prefix before I/O %#', async route => {
    const call = request({}, '/files?path=..%2Fproject-other%2Fsecret', 'GET');
    await route(call.ctx, match);
    call.answer(403, { error: 'path_traversal' });
    expect(host.list).not.toHaveBeenCalled();
  });

  it.each([['', 2, false], ['?depth=-1', 0, false], ['?depth=21&includeHidden=true', 20, true]])(
    'confines and bounds a tree %s', async (query, depth, includeHidden) => {
      host.tree.mockResolvedValue([]);
      const call = request({}, '/files' + query, 'GET');
      await handleProjectFilesTreeRoute(call.ctx, match);
      expect(host.tree).toHaveBeenCalledWith(root, { depth, includeHidden });
      expect(host.list).toHaveBeenCalled();
      call.answer(200, []);
    },
  );

  it.each(['tree', 'read'])('checks direct mTLS both before and after %s access', async kind => {
    const route = kind === 'tree' ? handleProjectFilesTreeRoute : handleProjectFilesReadRoute;
    const access = kind === 'tree' ? host.tree : host.read;
    const denied = request({}, '/files?path=doc', 'GET');
    denied.ctx.principal.via = 'direct';
    denied.requireMtls.mockReturnValue(true);
    await route(denied.ctx, match);
    expect(access).not.toHaveBeenCalled();
    const retired = request({}, '/files?path=doc', 'GET');
    retired.ctx.principal.via = 'direct';
    access.mockImplementation(async () => { retired.requireMtls.mockReturnValue(true); return 'private'; });
    await route(retired.ctx, match);
    expect(access).toHaveBeenCalledOnce();
    expect(retired.res.headersSent).toBe(false);
  });

  it('uses UTF-8 byte length and the resolved in-project path', async () => {
    host.read.mockResolvedValue('é!');
    const call = request({}, '/files?path=sub%2F..%2Fdoc', 'GET');
    await handleProjectFilesReadRoute(call.ctx, match);
    expect(host.list).toHaveBeenCalled();
    expect(host.read).toHaveBeenCalledWith(path.join(root, 'doc'));
    expect(call.res.getHeader('content-length')).toBe('3');
    expect(call.res.getHeader('content-type')).toBe('text/plain; charset=utf-8');
    expect(call.res.result().body.toString()).toBe('é!');
  });

  it.each(['before', 'after'])('suppresses private text when the reverse link retires %s disk access', async phase => {
    const call = request({}, '/files?path=doc', 'GET');
    call.live.mockReturnValue(phase === 'after');
    host.read.mockImplementation(async () => { call.live.mockReturnValue(false); return 'private'; });
    await handleProjectFilesReadRoute(call.ctx, match);
    expect(host.read).toHaveBeenCalledTimes(phase === 'after' ? 1 : 0);
    expect(call.res.headersSent).toBe(false);
  });

  it('refuses missing paths and hides ENOENT details', async () => {
    const missing = request();
    await handleProjectFilesReadRoute(missing.ctx, match);
    missing.answer(400, { error: 'path_required' });
    host.read.mockRejectedValue(Object.assign(new Error('private path'), { code: 'ENOENT' }));
    const call = request({}, '/files?path=doc');
    await handleProjectFilesReadRoute(call.ctx, match);
    call.answer(404, { error: 'file_not_found' });
  });
});

describe('private icons, artifacts and stream leases', () => {
  const image = { version: 'v2', type: 'image/png', dataUrl: 'data:image/png;base64,/wA=' };
  const iconPath = '/api/v1/icons/project/proj%201';

  it.each([['', 'private, max-age=3600'], ['?v=v2', 'private, max-age=31536000, immutable'], ['?v=old', 'private, no-cache']])(
    'sends current binary icon bytes with version-dependent caching %s', async (query, cache) => {
      host.icon.mockResolvedValue(image);
      const call = request({}, iconPath + query, 'GET');
      await handleIconRoute(call.ctx);
      expect(host.icon).toHaveBeenCalledWith('avatar');
      expect(call.res.getHeader('content-length')).toBe('2');
      expect(call.res.result()).toMatchObject({
        status: 200, headers: { etag: '"v2"', 'cache-control': cache, 'content-type': 'image/png' }, body: Buffer.from([255, 0]),
      });
    },
  );

  it('checks authorization before confirming an ETag and distinguishes unavailable from absent', async () => {
    host.icon.mockResolvedValue(image);
    const get = async () => {
      const call = request({}, iconPath, 'GET');
      call.req.headers['if-none-match'] = '"v2"';
      await handleIconRoute(call.ctx);
      return call;
    };
    expect((await get()).res.result()).toMatchObject({ status: 304, body: Buffer.alloc(0) });
    host.icon.mockResolvedValueOnce(ICON_TEMPORARILY_UNAVAILABLE);
    const unavailable = await get();
    unavailable.answer(503, { error: 'icon_unavailable' });
    expect(unavailable.res.getHeader('retry-after')).toBe('30');
    host.icon.mockResolvedValueOnce(null);
    (await get()).answer(404, { error: 'icon_not_found' });
    host.icon.mockImplementation(async () => { host.trusted.mockReturnValue(false); return image; });
    const retired = await get();
    retired.answer(403, { error: 'authorization_revoked' });
    expect(retired.res.hasHeader('etag')).toBe(false);
  });

  const artifact = async (body: unknown) => {
    const call = request(body);
    await handleAgentArtifactsRoute(call.ctx, [...match, 'a%2Fb', 'list']);
    if (call.res.statusCode === 413 && !call.res.writableEnded) await once(call.res, 'finish');
    expect(call.res.getHeader('cache-control')).toBe('no-store');
    return call;
  };

  it('limits artifacts to paired desktops, strict UTF-8 and half a MiB', async () => {
    host.peer.mockReturnValueOnce({ ...peer, kind: 'phone' });
    (await artifact({})).answer(403, { error: 'agent-artifact:desktop-required' });
    const bad = Buffer.from([34, 255, 34]);
    (await artifact(bad)).answer(400, { error: 'agent-artifact:invalid' });
    (await artifact(Buffer.alloc(512 * 1024 + 1))).answer(413, { error: 'too_large', maxBytes: MAX_BODY_SIZE });
    expect(host.artifact).not.toHaveBeenCalled();
    host.artifact.mockReturnValue({ files: [] });
    (await artifact(Buffer.from('{}'.padEnd(512 * 1024)))).answer(200, { files: [] });
    expect(host.artifact).toHaveBeenCalledWith('proj 1', 'a/b', 'list', {}, expect.objectContaining({ owner: '["device","key"]' }));
  });

  it('redacts native failures and checks the artifact lease after serialization', async () => {
    host.artifact.mockImplementationOnce(() => { throw new Error('agent-artifact:private/path'); })
      .mockImplementationOnce(() => { throw new Error('agent-artifact:denied'); })
      .mockReturnValueOnce({ toJSON: () => { host.trusted.mockReturnValue(false); return 'secret'; } });
    (await artifact({})).answer(400, { error: 'agent-artifact:invalid' });
    (await artifact({})).answer(403, { error: 'agent-artifact:denied' });
    (await artifact({})).answer(403, { error: 'authorization_revoked' });
  });

  it('binds a watch to its URL, window, original registration and stream', async () => {
    const body = { version: 1, window: randomUUID(), target: { projectId: 'proj 1', agentId: 'quick' }, connection: 'link', glob: '*' };
    const start = vi.spyOn(RemoteFileWatches.prototype, 'start');
    const mismatch = request(body);
    await handleFileWatchRoute(mismatch.ctx, ['', 'other']);
    mismatch.answer(400, { error: 'watch_invalid' });
    expect(host.capture).not.toHaveBeenCalled();
    const registration = { projectPath: root, cwd: root, nonce: 'original' };
    host.registration.mockReturnValue(registration);
    host.projects.mockResolvedValue({ readable: true, projects: [project()] });
    host.witness.mockReturnValue(true);
    host.agents.mockImplementation(async () => {
      registration.nonce = 'new';
      return { readable: true, agents: [] };
    });
    const call = request(body);
    await handleFileWatchRoute(call.ctx, match);
    call.answer(403, { error: 'watch_target_retired' });
    expect(host.capture).toHaveBeenCalledWith('link', '["device","cert","reverse"]');
    expect(start).not.toHaveBeenCalled();
  });

  it('abandons a watch admitted just as authorization is lost', async () => {
    const body = { version: 1, window: randomUUID(), target: { projectId: 'proj 1' }, connection: 'link', glob: '*' };
    const ticket = { version: 1, watch: randomUUID(), generation: randomUUID(), token: 'a'.repeat(64) } as const;
    host.projects.mockResolvedValue({ readable: true, projects: [project()] });
    host.witness.mockReturnValue(true);
    vi.spyOn(RemoteFileWatches.prototype, 'start').mockImplementation(async () => {
      host.trusted.mockReturnValue(false);
      return ticket;
    });
    const stop = vi.spyOn(RemoteFileWatches.prototype, 'stop').mockImplementation(() => {});
    const call = request(body);
    await handleFileWatchRoute(call.ctx, match);
    call.answer(403, { error: 'watch_authorization_revoked' });
    call.req.emit('aborted');
    expect(stop).toHaveBeenCalledExactlyOnceWith('["device","cert","key","reverse"]', body.window, ticket);
  });

  it('rejects ambiguous poll cursors, uses the reverse timeout and detaches abort listeners', async () => {
    const credential = { version: 1, watch: randomUUID(), generation: randomUUID(), token: 'b'.repeat(64), window: randomUUID() };
    const poll = vi.spyOn(RemoteFileWatches.prototype, 'poll').mockRejectedValue(new Error('private'));
    const get = async (after: string) => {
      const call = request({}, '/watch?after=' + after, 'GET');
      call.req.headers[REMOTE_FILE_WATCH_HEADER] = JSON.stringify(credential);
      await handleFileWatchRoute(call.ctx, ['', credential.watch]);
      return call;
    };
    (await get('01')).answer(400, { error: 'watch_invalid' });
    const call = await get('0');
    call.answer(503, { error: 'watch_unavailable' });
    expect(poll).toHaveBeenCalledExactlyOnceWith('["device","cert","key","reverse"]', credential.window, credential,
      0, expect.any(AbortSignal), REMOTE_FILE_WATCH_LIMITS.reversePollMs);
    expect(call.req.listenerCount('aborted')).toBe(0);
    expect(call.res.listenerCount('close')).toBe(0);
  });

  it('rechecks terminal identity immediately before insertion', async () => {
    host.identity.mockReturnValue('process');
    host.begin.mockResolvedValue({ admission: 'secret' });
    const call = request({ version: 1, files: [], connection: 'link' }, '/api/v1/terminals/t/drops');
    await handleTerminalFileDropRoute(call.ctx, ['', 'term']);
    const target = host.begin.mock.calls[0][2];
    const final = vi.fn();
    target.insert('first', final);
    expect(host.insert).toHaveBeenCalledWith('term', 'first');
    host.identity.mockReturnValue('replacement');
    expect(() => target.insert('second', final)).toThrow('terminal_drop_target_retired');
    expect(final).toHaveBeenCalledOnce();
    expect(host.insert).toHaveBeenCalledOnce();
  });

  it('requires a 64-digit admission token and refuses unknown fields before chunk staging', async () => {
    const id = randomUUID();
    const body = { version: 1, admission: 'a'.repeat(64), index: 0, offset: 1, data: 'YQ==' };
    for (const raw of [{ ...body, admission: 'a'.repeat(63) }, { ...body, path: 'forbidden' }, body]) {
      const call = request(raw, '/drops/' + id + '/chunks');
      await handleTerminalFileDropRoute(call.ctx, ['', id]);
      if (raw === body) call.answer(200, { version: 1 });
      else call.answer(400, { error: 'terminal_drop_invalid' });
    }
    expect(host.chunk).toHaveBeenCalledExactlyOnceWith('["device","cert","key"]',
      { version: 1, operation: id, admission: body.admission }, 0, 1, 'YQ==', expect.any(Function));
  });
});

describe('cold project file operations', () => {
  const dispatch = vi.fn(async () => ({ saved: true }));
  const load = vi.fn(() => ({ projectFileOperation: dispatch }));

  beforeEach(() => {
    vi.resetModules();
    vi.doMock('./annex-project-files', load);
  });
  afterEach(() => {
    // Restore the original route's real module, including its RemoteFileError identity.
    vi.doMock('./annex-project-files', () => operations);
  });

  it('keeps body, target and pairing checks ahead of loading', async () => {
    const { handleProjectFileOperationRoute: cold } = await import('./annex-file-routes');
    for (const body of [null, { agentId: 42 }, { root: base }]) {
      const r = request(body);
      await cold(r.ctx, match);
      expect(r.res.statusCode).toBeGreaterThanOrEqual(400);
    }
    host.trusted.mockReturnValue(false);
    const r = request({ op: 'read' });
    await cold(r.ctx, match);
    r.answer(403, { error: 'authorization_revoked' });
    expect(load).not.toHaveBeenCalled();
  });

  it('checks each original pairing after a shared load, before dispatching even a write', async () => {
    const { handleProjectFileOperationRoute: cold } = await import('./annex-file-routes');
    const first = request({ op: 'write', path: 'a', content: 'one' });
    const second = request({ op: 'read', path: 'b' });
    const firstPairing = vi.fn(() => true);
    host.caller.mockImplementationOnce(createAnnexCallers({
      serverRun: () => 1, pairing: () => ({ key: 'old', current: firstPairing }),
      controls: () => true, requestLive: reverseRequestLive,
    }));
    load.mockImplementationOnce(() => { firstPairing.mockReturnValue(false); return { projectFileOperation: dispatch }; });
    await Promise.all([cold(first.ctx, match), cold(second.ctx, match)]);
    first.answer(403, { error: 'authorization_revoked' });
    second.answer(200, { saved: true });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(root, { op: 'read', path: 'b' }, expect.any(Function), expect.stringContaining('key'));
    const warm = request({ op: 'read', path: 'c' });
    await cold(warm.ctx, match);
    warm.answer(200, { saved: true });
    expect(load).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it('withholds load errors and retries without repeating a write', async () => {
    const { handleProjectFileOperationRoute: cold } = await import('./annex-file-routes');
    load.mockImplementationOnce(() => { throw Object.assign(new Error('/private/path'), { code: 'ENOENT' }); });
    const failed = request({ op: 'write', path: 'a', content: 'one' });
    await cold(failed.ctx, match);
    failed.answer(400, { error: 'file_operation_failed' });
    expect(dispatch).not.toHaveBeenCalled();
    vi.doMock('./annex-project-files', load);
    const retry = request({ op: 'stat', path: 'a' });
    await cold(retry.ctx, match);
    retry.answer(200, { saved: true });
    expect(load).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledOnce();
  });
});
