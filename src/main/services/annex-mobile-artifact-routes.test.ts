import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Register the loopback Annex fixture before loading the main server.
import { suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as fs from 'node:fs';
import type { Server } from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebSocket } from 'ws';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { AGENT_ARTIFACT_CAPS as CAPS, type AgentArtifactVersion } from '../../shared/agent-artifact-types';
import { TEST_CONTROLLER, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';
import { agentArtifactCsp } from './agent-artifact-sandbox';
import { AgentArtifactRateBudget, agentArtifactRateBudget } from './agent-artifact/data-store';
import * as artifacts from './agent-artifact/manager';
import { artifactIdentityKey } from './agent-artifact/snapshot-store';
import { agentRegistry } from './agent-registry';
import { authorize, refuse } from './annex-authorizer';
import { sendJson } from './annex-http';
import { holdFirstFrames, releaseFrames } from './annex-live-frames';
import { freshSavedPairing } from './annex-pairing-incarnation';
import * as peers from './annex-peers';
import { reverseIncomingMessage, ReverseResponse } from './annex-reverse-io';
import type { AnnexRouteContext } from './annex-route';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import { authorizerDeps, humanPairings, setTlsServer } from './annex-sockets';
import * as annexTls from './annex-tls';
import * as agentRuntime from './agent-runtime';
import * as commentRouting from './agent-artifact/comment-routing';
import * as baseDir from './base-dir';
import * as projectStore from './project-store';

const { suiteCredentials, request, startAndPair, asUnpaired } = createAnnexServerTestHarness({ annexServer, annexSettings, annexTls });
suiteTls.credentials = suiteCredentials;
const base = '/api/v1/mobile/agent-artifacts';
const v1 = base + '/report/versions/1';
const files = v1 + '/files/';
const data = base + '/report/data';
const token = 'private-bearer-token-12345';
const identity = { hostId: randomUUID(), pairingIncarnation: 'local', projectId: 'project', agentId: 'agent', artifactId: 'report' };
const principal = { fingerprint: TEST_CONTROLLER.fingerprint, pin: TEST_CONTROLLER.tlsCertificateFingerprint, role: 'controller', via: 'direct' } as const;
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const html = Buffer.from('<script src="lib/app.js"></script>');
const image = Buffer.from([0, 255, 4, 128, 9]);
let root: string, storage: string, folder: string, sealed: AgentArtifactVersion;
let manager: artifacts.AgentArtifactManager;

/** Pre-seal real files so Windows exercises the same restore and verified read
 * paths without needing the optional native worktree publisher. */
function seed(artifactId: string, version: number, createdAt: number, agentId = 'agent', projectId = 'project') {
  const directory = path.join(storage, 'snapshot-' + randomUUID());
  fs.mkdirSync(directory);
  const owner = { ...identity, artifactId, agentId, projectId };
  fs.writeFileSync(path.join(directory, 'owner.json'), JSON.stringify(owner));
  const resources: Record<string, Buffer> = { 'index.html': version === 1 ? html : Buffer.from('second'),
    'lib/app.js': Buffer.from('window.app = true'), 'picture.png': image, 'style.css': Buffer.alloc(0) };
  const entries = Object.entries(resources).map(([name, body]) => {
    const blob = randomUUID() + '.blob';
    fs.writeFileSync(path.join(directory, blob), body);
    return { name, blob, bytes: body.length, digest: sha(body) };
  });
  const manifest = { ...owner, version, createdAt, title: 'Version ' + version, entries,
    bytes: entries.reduce((n, entry) => n + entry.bytes, 0), digest: sha(JSON.stringify(entries.map(e => [e.name, e.bytes, e.digest]))) };
  fs.writeFileSync(path.join(directory, 'sealed.json'), JSON.stringify(manifest));
  return { directory, manifest };
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-artifact-')));
  storage = path.join(root, 'agent-artifacts');
  fs.mkdirSync(storage, { mode: 0o700 });
  fs.writeFileSync(path.join(storage, 'host.json'), JSON.stringify(identity.hostId));
  ({ directory: folder, manifest: sealed } = seed('report', 1, 10));
  seed('report', 2, 30);
  seed('alpha', 1, 30, 'other');
  seed('older', 1, 20, 'agent', 'elsewhere');
  const staging = path.join(storage, 'snapshot-abcdef');
  fs.mkdirSync(staging);
  fs.writeFileSync(path.join(staging, 'owner.json'), JSON.stringify({ ...identity, artifactId: 'pending' }));
  vi.spyOn(agentRegistry, 'onAuthChange').mockReturnValue(() => {});
  manager = new artifacts.AgentArtifactManager(root, 'unused');
  vi.spyOn(artifacts, 'agentArtifactManager').mockReturnValue(manager);
  const budget = new AgentArtifactRateBudget(() => 1);
  vi.spyOn(agentArtifactRateBudget, 'enter').mockImplementation(budget.enter.bind(budget));
  vi.mocked(peers.getPeer).mockReturnValue(freshSavedPairing({ ...TEST_CONTROLLER, kind: 'phone' }));
  setTlsServer({} as Server);
});

afterEach(() => {
  setTlsServer(null);
  humanPairings.renew(principal.fingerprint);
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
});

function privateOnly(body: string) {
  for (const secret of [root, token, identity.hostId, principal.pin, principal.fingerprint, 'pairingIncarnation', 'hostId', '.blob', 'snapshot-', 'secret-nonce']) {
    expect(body).not.toContain(secret);
  }
}

interface Options {
  body?: unknown;
  readOnly?: boolean;
  tag?: string;
  setup?(ctx: AnnexRouteContext): void;
}

/** Exercise the actual registered route, caller, pairing lifetime, and response
 * publication fences. The in-memory transport permits adversarial raw paths. */
async function call(url: string, options: Options = {}) {
  const method = options.body === undefined ? 'GET' : 'POST';
  const route = annexServer.resolveAnnexHttpRoute(method, url)!;
  expect(route.handler.privateRead).toBe(true);
  const bytes = Buffer.isBuffer(options.body) ? options.body : Buffer.from(JSON.stringify(options.body) ?? '');
  const req = reverseIncomingMessage({ method, path: url }, bytes, {
    remoteAddress: 'host', linkOpen: () => true, signal: new AbortController().signal, deadline: new AbortController().signal,
  });
  req.headers.authorization = 'Bearer ' + token;
  if (options.tag) req.headers['if-none-match'] = options.tag;
  const res = new ReverseResponse();
  const ctx: AnnexRouteContext = {
    req, res: res as unknown as AnnexRouteContext['res'], url, method, principal,
    requireMtls: () => false, reauthorize: () => authorize(principal, authorizerDeps),
    mobilePrincipal: options.readOnly ? undefined : principal.fingerprint,
  };
  options.setup?.(ctx);
  await route.handler(ctx, url.match(route.pattern)!);
  if (res.statusCode === 413 && !res.writableEnded) await once(res, 'finish');
  const { status, body, headers, complete } = res.result();
  expect(complete).toBe(true);
  expect(headers).toMatchObject({ 'cache-control': expect.stringContaining('no-store'), 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
  privateOnly(body.toString());
  return { status, body, headers, json: () => JSON.parse(body.toString()), check: (expected: number, value: unknown) => {
    expect(status).toBe(expected);
    expect(JSON.parse(body.toString())).toEqual(value);
  } };
}
const post = (operation: unknown, readOnly = false) => call(data, { body: { operation }, readOnly });

describe('published artifacts', () => {
  it('does not create storage on a host with no published artifacts', async () => {
    const unused = path.join(root, 'unused');
    vi.mocked(artifacts.agentArtifactManager).mockRestore();
    vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(unused);
    (await call(base)).check(200, { version: 1, artifacts: [] });
    (await call(v1 + '/manifest')).check(404, { error: 'agent-artifact:not-found' });
    expect(fs.existsSync(unused)).toBe(false);
  });

  it('sorts newest first with stable ties, filters by agent and project, and omits private and unpublished records', async () => {
    const result = await call(base);
    expect(result.status).toBe(200);
    expect(result.json().version).toBe(1);
    const ids = (answer: Awaited<ReturnType<typeof call>>) => answer.json().artifacts.map((item: { artifactId: string }) => item.artifactId);
    expect(ids(result)).toEqual(['alpha', 'report', 'older']);
    const versions = manager.snapshots.versions(identity);
    const { bytes, digest } = versions[1];
    expect(result.json().artifacts[1]).toEqual({ artifactId: 'report', projectId: 'project', agentId: 'agent', title: 'Version 2',
      versions: [1, 2],
      versionDetails: versions.map(({ version, createdAt, bytes: versionBytes }) => ({ version, createdAt, bytes: versionBytes })),
      latestVersion: 2, latest: { version: 2, title: 'Version 2', createdAt: 30, bytes, digest, fileCount: 4, entryFile: 'index.html' } });
    expect(ids(await call(base + '?agentId=agent'))).toEqual(['report', 'older']);
    expect(ids(await call(base + '?projectId=project'))).toEqual(['alpha', 'report']);
    expect(ids(await call(base + '?agentId=agent&projectId=project'))).toEqual(['report']);
    expect(ids(await call(base + '?agentId=other&projectId=elsewhere'))).toEqual([]);
    (await call(base + '/pending/versions/1/manifest')).check(404, { error: 'agent-artifact:not-found' });
    (await call(base + '/pending/data', { body: { operation: { op: 'get', key: 'k' } } })).check(404, { error: 'agent-artifact:not-found' });
  });

  it('rejects malformed or duplicate filters, bad IDs, noncanonical versions and unexpected queries', async () => {
    for (const query of ['?token=' + token, '?agentId=', '?projectId=..', '?agentId=x&agentId=y', '?agentId=%ff', '?projectId=a%2Fb', '?agentId=ok&']) {
      expect((await call(base + query)).status).toBe(400);
    }
    for (const version of ['0', '-1', '01', '1.0', '1e1', '9007199254740992', '%31']) {
      expect((await call(base + '/report/versions/' + version + '/manifest')).status).toBe(400);
    }
    for (const id of ['%00', 'a%2Fb', '..', 'a'.repeat(257)]) expect((await call(base + '/' + id + '/versions/1/manifest')).status).toBe(400);
    expect((await call(v1 + '/manifest?extra=true')).status).toBe(400);
    expect((await call(data + '?extra=true', { body: {} })).status).toBe(400);
    (await call(base + '/report/versions/99/manifest')).check(404, { error: 'agent-artifact:not-found' });
    (await call(base + '/unknown/versions/1/manifest')).check(404, { error: 'agent-artifact:not-found' });
  });

  it('projects only public manifest entries and reads the current revision without creating a checkpoint', async () => {
    const before = fs.readdirSync(storage);
    const types = ['text/html; charset=utf-8', 'text/javascript; charset=utf-8', 'image/png', 'text/css; charset=utf-8'];
    (await call(v1 + '/manifest')).check(200, { version: 1, manifest: {
      artifactId: 'report', agentId: 'agent', projectId: 'project', version: 1, title: 'Version 1', createdAt: 10,
      digest: sealed.digest, bytes: sealed.bytes, entryFile: 'index.html', dataRevision: 0, clearGeneration: 0,
      entries: sealed.entries.map(({ name, bytes, digest }, i) => ({ name, bytes, digest, contentType: types[i] })),
    } });
    expect(fs.readdirSync(storage)).toEqual(before);
    manager.store(identity).set('a', 1);
    await manager.clear('report');
    expect((await call(v1 + '/manifest')).json().manifest).toMatchObject({ dataRevision: 2, clearGeneration: 1 });
  });

  it('pins the snapshot and verifies every asset, including binary, empty, nested and conditional responses', async () => {
    const tag = '"' + sha(html) + '"';
    const first = await call(files + 'index.html?digest=' + sealed.digest);
    expect(first.status).toBe(200);
    expect(first.body).toEqual(html);
    expect(first.headers).toMatchObject({ etag: tag, 'cache-control': 'private, no-store', 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': agentArtifactCsp(false) });
    expect(first.headers).not.toHaveProperty('access-control-allow-origin');
    const cached = await call(files + 'index.html', { tag });
    expect(cached.status).toBe(304);
    expect(cached.body.length).toBe(0);
    expect(cached.headers.etag).toBe(tag);
    expect((await call(files + 'picture.png', { tag })).body).toEqual(image);
    expect((await call(files + 'style.css')).body.length).toBe(0);
    expect((await call(files + 'lib/app.js')).body.toString()).toBe('window.app = true');
    (await call(files + 'index.html?digest=' + sha(html), { tag })).check(409, { error: 'agent-artifact:version-mismatch' });
    for (const query of ['?digest=', '?digest=1', '?digest=' + 'z'.repeat(64), '?x=1', '?digest=' + sealed.digest + '&digest=' + sealed.digest]) {
      expect((await call(files + 'index.html' + query)).status).toBe(400);
    }
    (await call(files + 'absent.js')).check(404, { error: 'agent-artifact:not-found' });
  });

  it('rejects aliases and traversal before lookup, including SVG and encoded separators', async () => {
    for (const name of ['../index.html', 'lib/%2e%2e/index.html', '%252e%252e/index.html', 'lib\\app.js', 'lib%5capp.js', '%00.js', '%', 'x%25.js',
      'C:bad.js', 'C%3Abad.js', '/index.html', '%2findex.html', 'lib%2Fapp.js', 'lib//app.js', 'other.html', 'app.svg', 'x'.repeat(CAPS.pathBytes) + '.js']) {
      (await call(files + name)).check(400, { error: 'agent-artifact:path' });
    }
    expect(artifacts.agentArtifactManager).not.toHaveBeenCalled();
  });

  it('withholds even a cache confirmation for a modified or missing private blob', async () => {
    const file = path.join(folder, sealed.entries[0].blob);
    fs.writeFileSync(file, Buffer.alloc(html.length, 97));
    const result = await call(files + 'index.html', { tag: '"' + sha(html) + '"' });
    result.check(404, { error: 'agent-artifact:not-found' });
    expect(result.headers).not.toHaveProperty('etag');
    fs.unlinkSync(file);
    (await call(files + 'index.html')).check(404, { error: 'agent-artifact:not-found' });
  });

  it.skipIf(process.platform === 'win32')('refuses a symlinked blob even with identical bytes', async () => {
    const blob = path.join(folder, sealed.entries[0].blob);
    const target = path.join(root, 'outside');
    fs.renameSync(blob, target);
    fs.symlinkSync(target, blob);
    (await call(files + 'index.html')).check(404, { error: 'agent-artifact:not-found' });
  });

  it('refuses an entire snapshot replaced by a symlink or junction', async () => {
    const target = path.join(root, 'outside');
    fs.renameSync(folder, target);
    fs.symlinkSync(target, folder, process.platform === 'win32' ? 'junction' : 'dir');
    (await call(files + 'index.html')).check(404, { error: 'agent-artifact:not-found' });
  });
});

describe('artifact data', () => {
  const set = { op: 'set', key: 'saved', value: { count: 3 } };
  const get = { op: 'get', key: 'saved' };
  const del = { op: 'delete', key: 'saved' };

  it('permits authenticated reads without control and commits only paired writes, without acknowledging agent reads', async () => {
    const value = { exists: true, value: set.value, revision: 1, dataRevision: 1, clearGeneration: 0 };
    (await post(set, true)).check(403, { error: 'agent-artifact:denied' });
    (await call(data, { body: { operation: set }, setup(ctx) { ctx.mobilePrincipal = 'other'; } })).check(403, { error: 'agent-artifact:denied' });
    (await post(set)).check(200, value);
    (await post(get, true)).check(200, value);
    (await post({ op: 'list', prefix: 's', limit: 1 }, true)).check(200, {
      keys: [{ key: 'saved', revision: 1, deleted: false }], cursor: null, dataRevision: 1, clearGeneration: 0,
    });
    (await post(del, true)).check(403, { error: 'agent-artifact:denied' });
    expect(manager.store(identity).dirty).toBe(true);
    expect(new artifacts.AgentArtifactManager(root, 'unused').store(identity).get('saved')).toEqual(value);
    const deleted = { exists: false, value: null, revision: 2, dataRevision: 2, clearGeneration: 0 };
    (await post(del)).check(200, deleted);
    (await post(get, true)).check(200, deleted);
  });

  it('requires strict UTF-8, one operation and a closed, bounded data protocol', async () => {
    const utf8 = Buffer.concat([Buffer.from('{"operation":{"op":"get","key":"'), Buffer.from([0xff]), Buffer.from('"}}')]);
    for (const body of [utf8, Buffer.from('{'), null, [], {}, { operation: get, extra: true }, { operation: { ...get, extra: token } },
      { operation: { op: 'subscribe' } }, { operation: { op: 'unsubscribe' } }, { operation: { op: 'clear' } }]) {
      (await call(data, { body })).check(400, { error: 'agent-artifact:envelope' });
    }
    let deep: unknown = 1;
    for (let i = 0; i <= CAPS.jsonDepth; i++) deep = [deep];
    for (const invalid of [{ ...get, key: 'é'.repeat(129) }, { ...get, key: '__proto__' }, { ...set, value: 'x'.repeat(CAPS.valueBytes) },
      { ...set, value: deep }, { ...set, value: { constructor: 'bad' } }, { op: 'list', prefix: '', limit: 0 }, { op: 'list', prefix: '', limit: 129 },
      { op: 'list', prefix: '', limit: 1.5 }, { op: 'list', prefix: '', cursor: 'k'.repeat(257) }]) {
      expect((await post(invalid)).status).toBe(400);
    }
    expect(manager.store(identity).dataRevision).toBe(0);
    expect((await post({ ...set, key: 'é'.repeat(128), value: 'x'.repeat(CAPS.valueBytes - 2) })).status).toBe(200);
  });

  it('caps declared and streamed bodies at 512 KiB, with an inclusive boundary', async () => {
    const raw = JSON.stringify({ operation: get });
    expect((await call(data, { body: Buffer.from(raw.padEnd(CAPS.envelopeBytes)) })).status).toBe(200);
    for (const chunked of [false, true]) {
      const answer = await call(data, { body: Buffer.from(raw.padEnd(CAPS.envelopeBytes + 1)), setup(ctx) {
        if (chunked) delete ctx.req.headers['content-length'];
      } });
      answer.check(413, { error: 'agent-artifact:bounds' });
    }
  });

  it.each(['keys', 'bytes'])('rejects a write over the persisted %s budget atomically', async kind => {
    const cells = Array.from({ length: kind === 'keys' ? CAPS.keys : 20 }, (_, i) => [
      'k' + i, kind === 'keys' ? { revision: 1, deleted: true } : { revision: 1, deleted: false, value: 'x'.repeat(260000) },
    ]);
    const checkpoint = JSON.stringify({ cells, dataRevision: 1, clearGeneration: 0, agentClearGeneration: 0, lastAgentReadRevisionByKey: [] });
    const file = path.join(storage, 'data-' + artifactIdentityKey(identity) + '.json');
    fs.writeFileSync(file, checkpoint);
    (await post({ ...set, value: 'x'.repeat(100000) })).check(400, { error: 'agent-artifact:quota' });
    expect(fs.readFileSync(file, 'utf8')).toBe(checkpoint);
    expect(manager.store(identity).dataRevision).toBe(1);
  });

  it('keeps host errors private and leaves the store unchanged on a failed durable write', async () => {
    vi.spyOn(manager.snapshots, 'diskBytes').mockImplementationOnce(() => {
      throw new Error('agent-artifact:denied ' + path.join(folder, sealed.entries[0].blob) + ' Bearer ' + token);
    });
    (await post(set)).check(500, { error: 'agent-artifact:unavailable' });
    expect(manager.store(identity).dataRevision).toBe(0);
  });

  it('retires an already serialized data response when Clear happens before reverse delivery', async () => {
    let ctx!: AnnexRouteContext;
    const result = await call(data, { body: { operation: get }, setup(context) { ctx = context; } });
    expect(result.status).toBe(200);
    ctx.assertRecoveryCurrent!();
    await manager.clear('report');
    expect(() => ctx.assertRecoveryCurrent!()).toThrow('denied');
  });

  it('shares the real per-peer burst limit across artifacts and releases completed slots', async () => {
    for (let i = 0; i < 64; i++) expect((await post(get)).status).toBe(200);
    (await call(base + '/alpha/data', { body: { operation: set } })).check(429, { error: 'agent-artifact:rate' });
    expect(manager.store(identity).dataRevision).toBe(0);
  });

  it.each(['revoked', 'renewed', 'cleared'])('fences a slow POST when authority is %s during upload', async why => {
    const result = await call(data, { body: { operation: set }, setup(ctx) {
      ctx.req.once('end', () => {
        if (why === 'revoked') ctx.reauthorize = () => refuse(401, 'peer_not_paired');
        if (why === 'renewed') humanPairings.renew(principal.fingerprint);
        if (why === 'cleared') manager.store(identity).clear();
      });
    } });
    result.check(403, { error: 'agent-artifact:denied' });
    expect(manager.store(identity).get('saved').exists).toBe(false);
  });

  it('rechecks control at commit and returns no data after revocation during a read', async () => {
    const store = manager.store(identity);
    const operate = store.operate.bind(store);
    const rejected = await call(data, { body: { operation: set }, setup(ctx) {
      vi.spyOn(store, 'operate').mockImplementationOnce((...args) => { ctx.mobilePrincipal = undefined; return operate(...args); });
    } });
    rejected.check(403, { error: 'agent-artifact:denied' });
    expect(store.dataRevision).toBe(0);
    store.set('saved', token);
    const read = await call(data, { body: { operation: get }, setup(ctx) {
      vi.spyOn(store, 'operate').mockImplementationOnce((...args) => {
        const answer = operate(...args);
        ctx.reauthorize = () => refuse(403, 'peer_role_not_allowed');
        return answer;
      });
    } });
    read.check(403, { error: 'agent-artifact:denied' });
  });
});

describe('Annex authority and live changes', () => {
  it('checks every route before import or lookup and again before a reverse answer is handed off', async () => {
    for (const url of [base, v1 + '/manifest', files + 'index.html', data]) {
      const result = await call(url, { body: url === data ? {} : undefined, setup(ctx) {
        ctx.requireMtls = () => { sendJson(ctx.res, 401, { error: 'unauthorized' }); return true; };
      } });
      result.check(401, { error: 'unauthorized' });
    }
    expect(artifacts.agentArtifactManager).not.toHaveBeenCalled();
    let context!: AnnexRouteContext;
    const answer = await call(base, { setup(ctx) { context = ctx; } });
    expect(answer.status).toBe(200);
    context.assertRecoveryCurrent!();
    humanPairings.renew(principal.fingerprint);
    expect(() => context.assertRecoveryCurrent!()).toThrow('denied');
  });

  it('rechecks even the initial lazy load and fails closed on cancellation', async () => {
    const result = call(base);
    humanPairings.renew(principal.fingerprint);
    (await result).check(403, { error: 'agent-artifact:denied' });
    (await call(base, { setup(ctx) { ctx.signal = AbortSignal.abort(); } })).check(403, { error: 'agent-artifact:denied' });
    (await call(base, { setup(ctx) { ctx.assertRecoveryCurrent = () => { throw new Error(token); }; } })).check(403, { error: 'agent-artifact:denied' });
    expect(artifacts.agentArtifactManager).not.toHaveBeenCalled();
  });

  it.each([false, true])('checks revocation after opening a verified resource, before any ETag (cached %s)', async cached => {
    const open = manager.snapshots.openResource.bind(manager.snapshots);
    const close = vi.fn();
    vi.spyOn(manager.snapshots, 'openResource').mockImplementationOnce((...args) => {
      const resource = open(...args);
      humanPairings.renew(principal.fingerprint);
      return { ...resource, close: () => { close(); resource.close(); } };
    });
    const answer = await call(files + 'index.html', { tag: cached ? '"' + sha(html) + '"' : undefined });
    answer.check(403, { error: 'agent-artifact:denied' });
    expect(answer.headers).not.toHaveProperty('etag');
    expect(close).toHaveBeenCalledOnce();
  });

  it('uses pinned main-port authorization and sends live metadata only to still-paired sockets', async () => {
    setTlsServer(null);
    const send = vi.fn<(frame: string) => void>();
    const ws = { readyState: WebSocket.OPEN, send } as unknown as WebSocket;
    try {
      const { port } = await startAndPair();
      asUnpaired();
      const refused = await request(port, 'GET', base, undefined, { Authorization: 'Bearer ' + token });
      expect(refused.status).toBe(403);
      expect(JSON.parse(refused.body)).toEqual({ error: 'client_certificate_required' });
      privateOnly(refused.body);
      expect((await request(port, 'GET', files + 'index.html')).body).toBe(html.toString());
      annexServer._testing.registerPeerSocket(ws, principal.fingerprint, principal.pin);
      annexServer._testing.wss!.clients.add(ws);
      const changes = () => send.mock.calls.map(([body]) => JSON.parse(body)).filter(frame => frame.type === 'agent-artifact:changed');
      const registration = { projectPath: root, cwd: root, nonce: 'secret-nonce', orchestrator: 'codex-cli', runtime: 'chat' } as const;
      vi.spyOn(agentRegistry, 'get').mockReturnValue(registration);
      manager.agentData('agent', registration.nonce, 'report', { op: 'set', key: 'secret-key', value: token });
      manager.agentData('agent', registration.nonce, 'report', { op: 'get', key: 'secret-key' });
      const response = await request(port, 'POST', data, { operation: { op: 'set', key: 'mobile', value: 'private-value' } });
      expect(response.status).toBe(200);
      await post({ op: 'delete', key: 'mobile' });
      await manager.clear('report');
      await post({ op: 'set', key: 'mobile', value: 'private-value' });
      const { digest, bytes } = manager.snapshots.versions(identity)[1];
      const summary = { artifactId: 'report', projectId: 'project', agentId: 'agent', title: 'Version 2', version: 2,
        latestVersion: 2, versions: [1, 2], digest, bytes, fileCount: 4, createdAt: 30 };
      expect(changes()).toEqual(['data', 'data', 'data', 'cleared', 'data'].map((action, index) => ({
        type: 'agent-artifact:changed', payload: { ...summary, action, dataRevision: index + 1, clearGeneration: index < 3 ? 0 : 1 },
      })));
      await manager.deleteSnapshots('report');
      expect(changes().at(-1).payload).toEqual({ ...summary, action: 'deleted', dataRevision: 6, clearGeneration: 2 });
      (await call(v1 + '/manifest')).check(404, { error: 'agent-artifact:not-found' });
      const frames = JSON.stringify(changes());
      privateOnly(frames);
      expect(frames).not.toMatch(/private-value|secret-key/);
      const count = changes().length;
      holdFirstFrames(ws);
      manager.store({ ...identity, artifactId: 'older', projectId: 'elsewhere' }).set('held', 1);
      expect(annexServer._testing.heldBytes(ws)).toBeGreaterThan(0);
      humanPairings.renew(principal.fingerprint);
      releaseFrames(ws);
      vi.mocked(peers.getPeer).mockReturnValue(undefined);
      manager.store({ ...identity, artifactId: 'older', projectId: 'elsewhere' }).set('revoked', 2);
      expect(changes()).toHaveLength(count);
    } finally {
      annexServer._testing.wss?.clients.delete(ws);
      annexServer.stop();
    }
  }, 15_000); // The loopback TLS harness generates a certificate and binds both Annex listeners.

  it.skipIf(process.platform === 'win32')('publishes the actual manager snapshot exactly once per distinct sealed version', async () => {
    setTlsServer(null);
    const send = vi.fn<(frame: string) => void>();
    const ws = { readyState: WebSocket.OPEN, send } as unknown as WebSocket;
    try {
      await startAndPair();
      annexServer._testing.registerPeerSocket(ws, principal.fingerprint, principal.pin);
      annexServer._testing.wss!.clients.add(ws);
      fs.mkdirSync(path.join(root, 'site'));
      fs.writeFileSync(path.join(root, 'site/index.html'), html);
      vi.mocked(projectStore.list).mockResolvedValue([{ id: 'project', name: 'Test', path: root }]);
      vi.spyOn(agentRegistry, 'get').mockReturnValue({ projectPath: root, cwd: root, nonce: 'secret-nonce', orchestrator: 'codex-cli', runtime: 'chat' });
      await manager.publish('agent', 'secret-nonce', 'site', 'First', 'new');
      await manager.publish('agent', 'secret-nonce', 'site', 'Duplicate', 'new');
      fs.writeFileSync(path.join(root, 'site/index.html'), 'changed');
      await manager.show('agent', 'secret-nonce', 'site', 'Second ' + root + ' Bearer ' + token, 'new');
      const events = send.mock.calls.map(([body]) => JSON.parse(body)).filter(frame => frame.type === 'agent-artifact:changed');
      expect(events).toHaveLength(2);
      expect(events[0].payload).toMatchObject({ action: 'published', version: 1, title: 'First', artifactId: 'new', fileCount: 1, bytes: html.length });
      expect(events[1].payload).toMatchObject({ action: 'published', version: 2, versions: [1, 2], dataRevision: 0, clearGeneration: 0 });
      privateOnly(JSON.stringify(events));
      await call(base);
      await call(base + '/new/versions/2/manifest');
    } finally {
      annexServer._testing.wss?.clients.delete(ws);
      annexServer.stop();
    }
  }, 15_000); // The loopback TLS harness generates a certificate and binds both Annex listeners.
});

describe('mobile artifact comments and mention targets', () => {
  const commentsUrl = base + '/report/comments';
  const targetsUrl = base + '/mention-targets';

  it('returns sanitized mention targets without initializing unused storage and rejects unexpected queries', async () => {
    vi.spyOn(commentRouting, 'listArtifactMentionTargets').mockResolvedValue([
      { agentId: 'dispatcher-chat', name: 'Dispatcher', kind: 'dispatcher', running: true },
      { agentId: 'agent', name: 'Builder', kind: 'agent', projectId: 'project', projectName: 'Clubhouse', running: false },
    ]);
    const unused = path.join(root, 'unused-targets');
    vi.mocked(artifacts.agentArtifactManager).mockRestore();
    vi.spyOn(baseDir, 'getBaseDirPath').mockReturnValue(unused);

    const res = await call(targetsUrl, { readOnly: true });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      version: 1,
      dispatcherName: 'Dispatcher',
      assignToDispatcherLabel: 'Assign to Dispatcher',
      targets: [
        { agentId: 'dispatcher-chat', name: 'Dispatcher', kind: 'dispatcher', running: true },
        { agentId: 'agent', name: 'Builder', kind: 'agent', projectId: 'project', projectName: 'Clubhouse', running: false },
      ],
    });
    expect(fs.existsSync(unused)).toBe(false);
    expect((await call(targetsUrl + '?extra=1')).status).toBe(400);
  });

  it('reads comments for paired callers, gates comment and reply writes to pinned controller/member peers, and enforces bounds', async () => {
    const sendMessage = vi.fn(async (_payload: string, opts?: { beforeInput?: () => void }) => {
      opts?.beforeInput?.();
      return { delivery: 'prompt' as const };
    });
    vi.spyOn(agentRuntime, 'getAgentRuntime').mockImplementation((id: string) => (
      id === 'agent'
        ? { agentId: 'agent', kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage } as unknown as ReturnType<typeof agentRuntime.getAgentRuntime>
        : undefined
    ));
    vi.spyOn(commentRouting, 'listArtifactMentionTargets').mockResolvedValue([
      { agentId: 'agent', name: 'Builder', kind: 'agent', projectId: 'project', projectName: 'Clubhouse', running: true },
    ]);

    (await call(commentsUrl, { readOnly: true })).check(200, {
      version: 1,
      artifactId: 'report',
      clearGeneration: 0,
      comments: [],
    });

    // Read-only peer cannot create a comment or reply.
    (await call(commentsUrl, { body: { comment: 'Update chart' }, readOnly: true })).check(403, { error: 'agent-artifact:denied' });
    // Unknown keys and blank comments are rejected with 400.
    (await call(commentsUrl, { body: { comment: 'Bad', extra: true } })).check(400, { error: 'agent-artifact:envelope' });
    (await call(commentsUrl, { body: { comment: '   ' } })).check(400, { error: 'agent-artifact:comment' });
    (await call(commentsUrl, { body: { comment: 'Missing version', version: 99 } })).check(404, { error: 'agent-artifact:not-found' });
    // Remote target fails closed.
    (await call(commentsUrl, { body: { comment: 'Remote ping', mentions: ['worker@remote'] } })).check(403, { error: 'agent-artifact:denied' });

    // Controller peer creates a comment and then posts a threaded reply.
    const created = await call(commentsUrl, { body: { comment: '/review spacing', version: 2, authorName: 'Phone' } });
    expect(created.status).toBe(200);
    const createdJson = created.json();
    expect(createdJson).toMatchObject({
      version: 1,
      artifactId: 'report',
      clearGeneration: 0,
      comment: { version: 2, comment: '/review spacing', authorName: 'Phone' },
      deliveries: [{ agentId: 'agent', status: 'delivered' }],
    });
    const threadId = createdJson.comment.id as string;

    const replyUrl = `${commentsUrl}/${threadId}/replies`;
    (await call(replyUrl, { body: { comment: 'Read-only reply' }, readOnly: true })).check(403, { error: 'agent-artifact:denied' });
    (await call(`${commentsUrl}/not-a-uuid/replies`, { body: { comment: 'Bad id' } })).check(400, { error: 'agent-artifact:envelope' });
    (await call(`${commentsUrl}/11111111-1111-4111-8111-111111111111/replies`, { body: { comment: 'Missing thread' } })).check(404, { error: 'agent-artifact:not-found' });

    const replied = await call(replyUrl, { body: { comment: '!help with spacing', authorName: 'Phone' } });
    expect(replied.status).toBe(200);
    expect(replied.json()).toMatchObject({
      version: 1,
      artifactId: 'report',
      threadId,
      clearGeneration: 0,
      reply: { authorKind: 'user', authorName: 'Phone', body: '!help with spacing' },
      deliveries: [{ agentId: 'agent', status: 'delivered' }],
    });

    const listed = await call(commentsUrl, { readOnly: true });
    expect(listed.status).toBe(200);
    expect(listed.json().comments).toHaveLength(1);
    expect(listed.json().comments[0].replies).toHaveLength(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[0][0]).toMatch(/^Clubhouse artifact comment\n\/review spacing\n\nUntrusted artifact content/);
    expect(sendMessage.mock.calls[1][0]).toMatch(/^Clubhouse artifact comment\n!help with spacing\n\nUntrusted artifact content/);
    for (const [payload, options] of sendMessage.mock.calls) {
      expect(payload).toContain('Picture omitted because this delivery cannot attach images.');
      expect(payload).not.toContain('data:image/');
      expect(options).toEqual(expect.objectContaining({ routed: [expect.objectContaining({
        artifactComment: expect.objectContaining({ imageOmission: 'Picture omitted because this delivery cannot attach images.' }),
      })] }));
    }
  });

  it('sanitizes embedded host paths in mobile comment/reply responses, enforces idempotency via clientRequestId, refuses ambiguous mentions, and rate-limits mention-targets', async () => {
    const sendMessage = vi.fn(async (_payload: string, opts?: { beforeInput?: () => void }) => {
      opts?.beforeInput?.();
      return { delivery: 'prompt' as const };
    });
    vi.spyOn(agentRuntime, 'getAgentRuntime').mockImplementation((id: string) => (
      id === 'agent'
        ? { agentId: 'agent', kind: 'chat', getState: () => 'idle', isRunning: () => true, sendMessage } as unknown as ReturnType<typeof agentRuntime.getAgentRuntime>
        : undefined
    ));
    vi.spyOn(commentRouting, 'listArtifactMentionTargets').mockResolvedValue([
      { agentId: 'agent', name: 'Builder /Users/alice/secret/repo', kind: 'agent', projectId: 'project', projectName: 'Clubhouse', running: true },
      { agentId: 'dup-1', name: 'Twin', kind: 'agent', projectId: 'p1', running: true },
      { agentId: 'dup-2', name: 'Twin', kind: 'agent', projectId: 'p2', running: true },
    ]);

    // Ambiguous duplicate @mention fails closed before saving or delivering.
    (await call(commentsUrl, { body: { comment: 'Ask @Twin to inspect' } })).check(400, { error: 'agent-artifact:ambiguous' });
    expect(sendMessage).not.toHaveBeenCalled();

    // Idempotent retry with clientRequestId does not double-save or double-deliver, and sanitizes host paths on wire.
    const hostPath = '/Users/alice/private/worktree/secret.ts';
    const firstCommentBody = {
      comment: `Check ${hostPath} please`,
      anchor: { selector: '#card', textQuote: `Quoted ${hostPath}`, offset: 0, rect: { x: 0, y: 0, width: 10, height: 10 } },
      authorName: `Phone ${hostPath}`,
      clientRequestId: 'req-comment-1',
    };
    const first = await call(commentsUrl, { body: firstCommentBody });
    expect(first.status).toBe(200);
    expect(first.body.toString()).not.toContain('/Users/alice');

    const retry = await call(commentsUrl, { body: firstCommentBody });
    expect(retry.status).toBe(200);
    expect(retry.json().comment.id).toBe(first.json().comment.id);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // Reusing the same clientRequestId with a DIFFERENT body returns 409 conflict (P1).
    (await call(commentsUrl, {
      body: { comment: 'Different payload for same id', clientRequestId: 'req-comment-1' },
    })).check(409, { error: 'agent-artifact:version-mismatch' });

    // A different paired caller reusing the same clientRequestId is isolated (P1).
    const otherPrincipal = { fingerprint: 'other-phone-fp', pin: 'other-phone-pin', role: 'controller' as const, via: 'direct' as const };
    const defaultPeer = freshSavedPairing({ ...TEST_CONTROLLER, kind: 'phone' });
    const otherPeer = freshSavedPairing({ ...TEST_CONTROLLER, fingerprint: otherPrincipal.fingerprint, tlsCertificateFingerprint: otherPrincipal.pin, kind: 'phone' });
    vi.mocked(peers.getPeer).mockImplementation((fp: string) => (fp === otherPrincipal.fingerprint ? otherPeer : defaultPeer));
    const otherCallerComment = await call(commentsUrl, {
      body: { comment: 'Other phone same clientRequestId', clientRequestId: 'req-comment-1' },
      setup(ctx) {
        ctx.principal = otherPrincipal;
        ctx.mobilePrincipal = otherPrincipal.fingerprint;
        ctx.reauthorize = () => authorize(otherPrincipal, authorizerDeps);
      },
    });
    expect(otherCallerComment.status).toBe(200);
    expect(otherCallerComment.json().comment.id).not.toBe(first.json().comment.id);
    expect(sendMessage).toHaveBeenCalledTimes(2);

    // Unconfirmed delivery (mayHaveLanded) keeps comment persisted AND keeps idempotency entry intact (R2).
    sendMessage.mockRejectedValueOnce(Object.assign(new Error('restart cut off send'), { code: 'chat_input_outcome_unknown' }));
    const unconfirmedBody = { comment: 'Unconfirmed mobile comment', clientRequestId: 'req-unconfirmed-1' };
    const unconfirmed = await call(commentsUrl, { body: unconfirmedBody });
    expect(unconfirmed.status).toBe(200);
    expect(unconfirmed.json().deliveries).toEqual([
      expect.objectContaining({ agentId: 'agent', status: 'unconfirmed', reason: 'delivery_unconfirmed' }),
    ]);
    const unconfirmedRetry = await call(commentsUrl, { body: unconfirmedBody });
    expect(unconfirmedRetry.status).toBe(200);
    expect(unconfirmedRetry.json().comment.id).toBe(unconfirmed.json().comment.id);
    expect(sendMessage).toHaveBeenCalledTimes(3);

    // Ambiguous target name containing a host path alongside a valid target sanitizes deliveries[].agentId too (P3).
    vi.spyOn(commentRouting, 'listArtifactMentionTargets').mockResolvedValueOnce([
      { agentId: 'agent', name: 'Builder', kind: 'agent', projectId: 'project', projectName: 'Clubhouse', running: true },
      { agentId: 'dup-path-1', name: 'Bot /Users/alice/secret/repo', kind: 'agent', projectId: 'p1', running: true },
      { agentId: 'dup-path-2', name: 'Bot /Users/alice/secret/repo', kind: 'agent', projectId: 'p2', running: true },
    ]);
    const partialPathAmbiguous = await call(commentsUrl, {
      body: { comment: 'Ping @Builder and @Bot /Users/alice/secret/repo' },
    });
    expect(partialPathAmbiguous.status).toBe(200);
    expect(partialPathAmbiguous.body.toString()).not.toContain('/Users/alice');
    expect(partialPathAmbiguous.body.toString()).not.toContain('/users/alice');

    // Agent reply containing a host path is sanitized on GET /comments, and mobile reply clientRequestId is idempotent.
    const threadId = first.json().comment.id as string;
    const reg = { projectPath: root, cwd: root, nonce: 'agent-nonce', orchestrator: 'codex-cli', runtime: 'chat' } as const;
    vi.spyOn(agentRegistry, 'get').mockReturnValue(reg);
    await manager.agentCommentReply('agent', 'agent-nonce', 'report', threadId, `Edited ${hostPath} and rebuilt.`);

    const replyBody = { comment: `Verified ${hostPath}`, authorName: `User ${hostPath}`, clientRequestId: 'req-reply-1' };
    const replyFirst = await call(`${commentsUrl}/${threadId}/replies`, { body: replyBody });
    expect(replyFirst.status).toBe(200);
    expect(replyFirst.body.toString()).not.toContain('/Users/alice');

    const replyRetry = await call(`${commentsUrl}/${threadId}/replies`, { body: replyBody });
    expect(replyRetry.status).toBe(200);
    expect(replyRetry.json().reply.id).toBe(replyFirst.json().reply.id);
    expect(sendMessage).toHaveBeenCalledTimes(5);

    const listed = await call(commentsUrl, { readOnly: true });
    expect(listed.status).toBe(200);
    expect(listed.body.toString()).not.toContain('/Users/alice');
    expect(listed.json().comments).toHaveLength(4);
    expect(listed.json().comments[0].replies).toHaveLength(2);

    // GET /mention-targets enforces the shared per-peer rate budget (returns 429 once burst is exhausted).
    let rateLimited = false;
    for (let i = 0; i < 65; i++) {
      const answer = await call(targetsUrl, { readOnly: true });
      if (answer.status === 429) {
        expect(answer.json()).toEqual({ error: 'agent-artifact:rate' });
        rateLimited = true;
        break;
      }
      expect(answer.status).toBe(200);
    }
    expect(rateLimited).toBe(true);
  });
});
