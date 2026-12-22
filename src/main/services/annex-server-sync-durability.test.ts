/**
 * What keeps a slow or changing connection cheap: kept connections, compression,
 * conditional GETs, warm settings, smaller phone snapshots, and replays without
 * false gaps. No listener is bound: routes and sockets are driven in process.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import './__fixtures__/annex-server-parent-mocks';
import { EventEmitter } from 'events';
import { brotliDecompressSync, gunzipSync } from 'zlib';
import type { WebSocket } from 'ws';
import type { AnnexPeer } from '../../shared/types';
import { TEST_CONTROLLER } from './__fixtures__/annex-server-harness';
import { _testing, broadcastSnapshotRefresh, resolveAnnexHttpRoute, start, stop } from './annex-server';
import { authorize, refuse } from './annex-authorizer';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { CONDITIONAL_GET_CAPABILITY, WS_DEFLATE_OPTIONS } from './annex-wire';
import * as agentConfig from './agent-config';
import * as dispatcherSettings from './mobile-dispatcher-settings';
import * as groupProjects from './group-project-registry';
import * as helperRouting from './mobile-helper-routing';
import * as mobileAgents from './mobile-agents';
import { mobileExecutionPolicies } from './mobile-execution-policy';
import * as peers from './annex-peers';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as pluginStorage from './plugin-storage';
import * as projectManagement from './remote-project-management';
import * as projectStore from './project-store';
import * as replay from './annex-event-replay';
import * as telemetry from '../telemetry/annex-telemetry';
import * as themeService from './theme-service';
import * as tls from './annex-tls';

vi.mock('./annex-listen', () => ({ listenPreferringPort: async () => 0 }));

const paired = new Map<string, AnnexPeer>();
const PHONE = TEST_CONTROLLER.fingerprint;
const project = { id: 'p', name: 'Project', path: '/test/project' };
const durable = { id: 'a', name: 'agent', color: 'indigo', createdAt: '2026-01-01' };

function pair(fingerprint: string, overrides: Partial<AnnexPeer> = {}): AnnexPeer {
  const peer = freshSavedPairing({ ...TEST_CONTROLLER, fingerprint, kind: 'phone', ...overrides } as AnnexPeer);
  paired.set(fingerprint, peer);
  return peer;
}

/** A quota whose next reading is due in `refreshAfterSeconds`. */
const routing = (refreshAfterSeconds: number, note = 'same') => ({
  revision: 'r1', serverTime: '2026-01-01T00:00:00.000Z', labels: [], auto: { note },
  providers: { example: { quota: { state: 'ok', source: 'reading', asOf: null, refreshAfterSeconds } } },
}) as never;

beforeEach(() => {
  paired.clear();
  pair(PHONE);
  vi.mocked(tls.createTlsServerOptions).mockReturnValue({});
  vi.mocked(peers.getPeer).mockImplementation((fingerprint) => paired.get(fingerprint));
  // mockReset clears these shared fixture defaults before every test.
  vi.mocked(groupProjects.groupProjectRegistry.list).mockResolvedValue([]);
  vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
  vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' });
  vi.mocked(projectStore.list).mockResolvedValue([project]);
  vi.mocked(agentConfig.listDurable).mockReturnValue([durable] as unknown as ReturnType<typeof agentConfig.listDurable>);
  vi.spyOn(projectManagement, 'manageRemoteProject').mockResolvedValue({ status: 'completed', computer: 'example', imports: [] } as never);
  vi.spyOn(dispatcherSettings, 'buildDispatcherSettings').mockResolvedValue({ behavior: 'example' } as never);
  vi.spyOn(helperRouting, 'mobileHelperRouting').mockResolvedValue(routing(900));
  replay.reset();
  start();
});

afterEach(() => {
  stop();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

interface Answer { status: number; headers: Record<string, unknown>; raw: Buffer; body: string }

/** One GET as an admitted phone. `reauthorize` stands in for the route's own check after its awaits. */
async function get(url: string, headers: Record<string, string> = {}, reauthorize?: () => ReturnType<typeof authorize>): Promise<Answer> {
  const route = resolveAnnexHttpRoute('GET', url)!;
  const principal = { fingerprint: PHONE, pin: TEST_CONTROLLER.tlsCertificateFingerprint, role: 'controller' as const, via: 'direct' as const };
  const set: Record<string, unknown> = {};
  const answer: Answer = { status: 0, headers: {}, raw: Buffer.alloc(0), body: '' };
  let ended!: () => void;
  const done = new Promise<void>((resolve) => { ended = resolve; });
  const res = {
    destroyed: false,
    setHeader: (name: string, value: unknown) => { set[name] = value; },
    getHeader: (name: string) => set[name],
    writeHead: (status: number, written: Record<string, unknown> = {}) => { answer.status = status; answer.headers = { ...set, ...written }; },
    end: (data?: string | Buffer) => { answer.raw = Buffer.from(data ?? ''); ended(); },
  };
  await route.handler({
    req: { url, method: 'GET', headers, aborted: false } as never, res: res as never, url, method: 'GET',
    requireMtls: () => false, principal, mobilePrincipal: PHONE,
    reauthorize: reauthorize ?? (() => authorize(principal, { findPeer: (fp) => paired.get(fp), isSessionOnly: () => false, networkEnabled: () => true })),
  }, url.match(route.pattern)!);
  await done;
  const encoding = answer.headers['Content-Encoding'];
  answer.body = (encoding === 'br' ? brotliDecompressSync(answer.raw) : encoding === 'gzip' ? gunzipSync(answer.raw) : answer.raw).toString();
  return answer;
}

const CONDITIONAL_ROUTES = [
  '/api/v1/mobile/capabilities',
  '/api/v1/mobile/network',
  '/api/v1/projects',
  '/api/v1/projects/p/agents',
  '/api/v1/mobile/projects/imports',
  '/api/v1/mobile/dispatcher/settings',
  '/api/v1/mobile/helper-routing',
  '/api/v1/mobile/agents/a/settings',
];

describe('conditional GET', () => {
  it('covers exactly the routes the capabilities list', async () => {
    const { conditionalGet, compression } = JSON.parse((await get('/api/v1/mobile/capabilities')).body);
    expect(conditionalGet).toEqual({ version: 1, routes: CONDITIONAL_GET_CAPABILITY.routes });
    expect(conditionalGet.routes.map((route: string) => route.replace('{projectId}', 'p').replace('{agentId}', 'a'))).toEqual(CONDITIONAL_ROUTES);
    expect(compression).toEqual({ version: 1, http: ['gzip', 'br'], ws: ['permessage-deflate'] });
  });

  it.each(CONDITIONAL_ROUTES)('%s answers 304 with no body to the version it just gave', async (url) => {
    const first = await get(url);
    expect(first.status).toBe(200);
    expect(first.headers).toMatchObject({ ETag: expect.stringMatching(/^W\/"[0-9a-f]{16}"$/), 'Cache-Control': 'private, no-cache' });
    const etag = first.headers.ETag as string;

    const again = await get(url, { 'if-none-match': etag, 'accept-encoding': 'br, gzip' });
    expect(again.status).toBe(304);
    expect(again.raw).toHaveLength(0);
    expect(again.headers).toMatchObject({ ETag: etag, 'Cache-Control': 'private, no-cache' });
    for (const header of ['Content-Encoding', 'Content-Length', 'Content-Type']) expect(again.headers).not.toHaveProperty(header);

    const other = await get(url, { 'if-none-match': 'W/"0000000000000000"' });
    expect(other.status).toBe(200);
    expect(other.body.length).toBeGreaterThan(0);
  });

  it.each(CONDITIONAL_ROUTES)('%s refuses a caller whose access ended, with no version and no 304', async (url) => {
    const etag = (await get(url)).headers.ETag as string;
    const refused = await get(url, { 'if-none-match': etag }, () => refuse(403, 'peer_not_paired', PHONE));
    expect(refused.status).toBe(403);
    expect(refused.headers).not.toHaveProperty('ETag');
    expect(refused.body).toContain('authorization_revoked');
    expect(refused.body).not.toContain(etag.slice(3, -1));
  });

  it.each(CONDITIONAL_ROUTES)('%s refuses a device removed since it was admitted', async (url) => {
    const etag = (await get(url)).headers.ETag as string;
    paired.delete(PHONE);
    // Even when the connection's own check would still pass, the pairing is what counts.
    const refused = await get(url, { 'if-none-match': etag }, () => ({ ok: true }) as never);
    expect(refused.status).toBe(403);
    expect(refused.headers).not.toHaveProperty('ETag');
  });

  it.each([
    ['the device is paired again', () => { pair(PHONE); }],
    ['the server restarts', () => { stop(); start(); }],
  ])('refuses the read when %s before it ends', async (_name, change) => {
    const etag = (await get('/api/v1/projects')).headers.ETag as string;
    vi.mocked(projectStore.list).mockImplementationOnce(async () => { change(); return [project]; });
    const refused = await get('/api/v1/projects', { 'if-none-match': etag });
    expect(refused.status).toBe(403);
    expect(refused.headers).not.toHaveProperty('ETag');
    expect(JSON.parse(refused.body)).toEqual({ error: 'authorization_revoked' });
  });

  it('gives a changed answer a new version', async () => {
    const etag = (await get('/api/v1/projects')).headers.ETag as string;
    vi.mocked(projectStore.list).mockResolvedValue([{ ...project, name: 'Renamed' }]);
    const changed = await get('/api/v1/projects', { 'if-none-match': etag });
    expect(changed.status).toBe(200);
    expect(changed.headers.ETag).not.toBe(etag);
    expect(changed.body).toContain('Renamed');
  });

  it('sends an agent’s settings with a one-use handle whole, never kept, versioned or compressed', async () => {
    const url = '/api/v1/mobile/agents/a/settings';
    const etag = (await get(url)).headers.ETag as string;
    vi.mocked(mobileAgents.buildAgentSettings).mockResolvedValue({ agentId: 'a', filler: 'x'.repeat(4_000), executionPolicy: { version: 1, provider: 'example', runtime: 'chat' } } as never);
    const issue = vi.spyOn(mobileExecutionPolicies, 'issue');
    for (const handle of ['1'.repeat(48), '2'.repeat(48)]) {
      issue.mockResolvedValueOnce(handle);
      const answer = await get(url, { 'if-none-match': etag, 'accept-encoding': 'br, gzip' });
      expect(answer.status).toBe(200);
      expect(answer.headers['Cache-Control']).toBe('no-store');
      for (const header of ['ETag', 'Content-Encoding']) expect(answer.headers).not.toHaveProperty(header);
      expect(JSON.parse(answer.raw.toString()).executionPolicy.expectedState).toBe(handle);
    }
  });

  it('keeps a one-use handle from a device removed while it was issued', async () => {
    vi.mocked(mobileAgents.buildAgentSettings).mockResolvedValue({ agentId: 'a', executionPolicy: { version: 1, provider: 'example', runtime: 'chat' } } as never);
    vi.spyOn(mobileExecutionPolicies, 'issue').mockImplementationOnce(async () => { paired.delete(PHONE); return '1'.repeat(48); });
    const refused = await get('/api/v1/mobile/agents/a/settings');
    expect(refused.status).toBe(403);
    expect(refused.body).not.toContain('1'.repeat(48));
  });

  describe('while the Dispatcher is off', () => {
    const url = '/api/v1/mobile/dispatcher/settings';
    const token = 'f'.repeat(64);
    let forget: MockInstance<typeof dispatcherSettings.buildForgetConfirmation>;
    beforeEach(() => {
      vi.mocked(dispatcherSettings.buildDispatcherSettings).mockResolvedValue(null);
      forget = vi.spyOn(dispatcherSettings, 'buildForgetConfirmation').mockResolvedValue({ expectedState: token });
    });

    it('still offers Forget everything', async () => {
      const off = await get(url);
      expect(off.status).toBe(404);
      expect(JSON.parse(off.body)).toEqual({ error: 'dispatcher_off', forgetEverything: { expectedState: token } });
    });

    it.each([
      ['the device is removed', () => { paired.delete(PHONE); }],
      ['the device is paired again', () => { pair(PHONE); }],
      ['the server restarts', () => { stop(); start(); }],
    ])('keeps its confirmation from the caller when %s during the read', async (_name, change) => {
      forget.mockImplementationOnce(async () => { change(); return { expectedState: token }; });
      const refused = await get(url);
      expect(refused.status).toBe(403);
      expect(refused.headers).not.toHaveProperty('ETag');
      expect(JSON.parse(refused.body)).toEqual({ error: 'authorization_revoked' });
    });

    it('keeps its confirmation from a caller refused during the read', async () => {
      let refusedNow = false;
      forget.mockImplementationOnce(async () => { refusedNow = true; return { expectedState: token }; });
      const answer = await get(url, {}, () => (refusedNow ? refuse(403, 'peer_not_paired', PHONE) : { ok: true } as never));
      expect(answer.status).toBe(403);
      expect(answer.body).not.toContain(token);
    });
  });

  it('leaves an error without a version', async () => {
    const missing = await get('/api/v1/mobile/agents/missing/settings', { 'if-none-match': 'W/"0000000000000000"' });
    expect(missing.status).toBe(404);
    expect(missing.headers).not.toHaveProperty('ETag');
  });
});

describe('compression', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ ...project, id: `p${i}`, name: `Project ${i}` }));

  it.each([['br, gzip', 'br'], ['gzip', 'gzip']])('answers `%s` with %s', async (accept, encoding) => {
    vi.mocked(projectStore.list).mockResolvedValue(many);
    const { headers, raw, body } = await get('/api/v1/projects', { 'accept-encoding': accept });
    expect(headers).toMatchObject({ 'Content-Encoding': encoding, Vary: 'Accept-Encoding', 'Content-Length': raw.length });
    expect(raw.length * 5).toBeLessThan(body.length);
    expect(JSON.parse(body)).toEqual(many);
  });

  it('gives compressed and plain answers one version', async () => {
    vi.mocked(projectStore.list).mockResolvedValue(many);
    const plain = await get('/api/v1/projects');
    expect(plain.headers).not.toHaveProperty('Content-Encoding');
    expect(plain.headers).toMatchObject({ Vary: 'Accept-Encoding', 'Content-Length': plain.raw.length });
    expect((await get('/api/v1/projects', { 'accept-encoding': 'br' })).headers.ETag).toBe(plain.headers.ETag);
  });

  it('leaves a small answer as it is', async () => {
    const { headers, raw } = await get('/api/v1/projects', { 'accept-encoding': 'br, gzip' });
    expect(raw.length).toBeLessThan(1024);
    expect(headers).not.toHaveProperty('Content-Encoding');
    expect(headers['Content-Length']).toBe(raw.length);
  });
});

describe('warm settings', () => {
  const url = '/api/v1/mobile/helper-routing';
  const reads = () => vi.mocked(helperRouting.mobileHelperRouting).mock.calls.length;

  it('serves helper routing again without a new read, with the time now', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-02-01T10:00:00.000Z') });
    expect(JSON.parse((await get(url)).body).serverTime).toBe('2026-02-01T10:00:00.000Z');
    vi.setSystemTime(Date.parse('2026-02-01T10:00:05.000Z'));
    expect(JSON.parse((await get(url)).body).serverTime).toBe('2026-02-01T10:00:05.000Z');
    expect(reads()).toBe(1);
  });

  it('reads it now for ?refresh=true, for another scope, and once a countdown is about to end', async () => {
    await get(url);
    await get(`${url}?refresh=true`);
    expect(reads()).toBe(2);
    expect(helperRouting.mobileHelperRouting).toHaveBeenLastCalledWith(expect.objectContaining({ refresh: true }));
    await get(`${url}?projectId=p`);
    expect(reads()).toBe(3);
    vi.mocked(helperRouting.mobileHelperRouting).mockResolvedValue(routing(30));
    await get(`${url}?refresh=true`);
    await get(url);
    expect(reads()).toBe(5);
  });

  it('keeps one version while only the clock and a distant countdown move', async () => {
    const etag = (await get(url)).headers.ETag;
    vi.mocked(helperRouting.mobileHelperRouting).mockResolvedValue(routing(800));
    expect((await get(`${url}?refresh=true`)).headers.ETag).toBe(etag);
    vi.mocked(helperRouting.mobileHelperRouting).mockResolvedValue(routing(30));
    expect((await get(`${url}?refresh=true`)).headers.ETag).not.toBe(etag);
    vi.mocked(helperRouting.mobileHelperRouting).mockResolvedValue(routing(900, 'changed'));
    expect((await get(`${url}?refresh=true`)).headers.ETag).not.toBe(etag);
  });

  it('still checks access for an answer it has ready', async () => {
    await get(url);
    const refused = await get(url, {}, () => refuse(403, 'peer_not_paired', PHONE));
    expect(refused.status).toBe(403);
    expect(refused.body).not.toContain('providers');
    expect(reads()).toBe(1);
  });

  it('starts cold after the server restarts', async () => {
    await get(url);
    stop();
    start();
    await get(url);
    expect(reads()).toBe(2);
  });

  it('passes ?refresh=true on for an agent’s settings, and refuses what it can’t read', async () => {
    const settings = '/api/v1/mobile/agents/a/settings';
    await get(settings);
    expect(mobileAgents.buildAgentSettingsOptions).toHaveBeenLastCalledWith(project.path, { refresh: false });
    await get(`${settings}?refresh=true`);
    expect(mobileAgents.buildAgentSettingsOptions).toHaveBeenLastCalledWith(project.path, { refresh: true });
    for (const query of ['refresh=maybe', 'refresh=true&refresh=true']) {
      const bad = await get(`${settings}?${query}`);
      expect(bad.status).toBe(400);
      expect(JSON.parse(bad.body)).toEqual({ error: 'invalid_query' });
    }
  });
});

// ---------------------------------------------------------------------------
// Sockets
// ---------------------------------------------------------------------------

type Frame = { type: string; seq?: number; payload?: Record<string, unknown> } & Record<string, unknown>;

/** A socket that hasn't connected yet. With no fingerprint it isn't a paired device. */
function socket(kind?: 'mobile' | 'desktop', fingerprint?: string) {
  const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn<(data: string) => void>(), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
  const asSocket = ws as unknown as WebSocket;
  if (fingerprint) _testing.registerPeerSocket(asSocket, fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
  if (kind) _testing.wsClientKinds.set(asSocket, kind);
  _testing.wss!.clients.add(asSocket);
  return {
    ws, asSocket,
    frames: () => ws.send.mock.calls.map(([data]) => JSON.parse(data) as Frame),
    snapshots: () => ws.send.mock.calls.filter(([data]) => data.startsWith('{"type":"snapshot"')).length,
  };
}

async function connected(...args: Parameters<typeof socket>) {
  const client = socket(...args);
  _testing.wss!.emit('connection', client.ws);
  await vi.waitFor(() => expect(client.snapshots()).toBe(1));
  client.ws.send.mockClear();
  return client;
}

describe('kept connections', () => {
  it('outlasts a phone’s pause between requests, and still bounds a request', () => {
    const server = _testing.tlsServer!;
    expect(server.keepAliveTimeout).toBe(90_000);
    // Below the keep-alive, Node could close a kept connection just as its next request arrives.
    expect(server.headersTimeout).toBe(95_000);
    expect(server.requestTimeout).toBe(120_000);
    expect(server.keepAliveTimeout).toBeLessThan(server.headersTimeout);
    expect(server.headersTimeout).toBeLessThanOrEqual(server.requestTimeout);
  });

  it('turns TCP keep-alive on for each accepted socket that has it', () => {
    // The TLS server's own listener comes first and needs a real socket: this is the one added here.
    const accept = _testing.tlsServer!.listeners('connection').at(-1)!;
    const accepted = Object.assign(new EventEmitter(), { setKeepAlive: vi.fn(), destroy: vi.fn() });
    accept(accepted);
    expect(accepted.setKeepAlive).toHaveBeenCalledWith(true, 15_000);
    const bare = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    expect(() => accept(bare)).not.toThrow();
    for (const each of [accepted, bare]) {
      expect(each.destroy).not.toHaveBeenCalled();
      each.emit('close');
    }
  });

  it('offers compression to WebSocket clients', () => {
    expect((_testing.wss as unknown as { options: object }).options).toMatchObject({ perMessageDeflate: WS_DEFLATE_OPTIONS });
  });

  it.each([['a message keeps it', true], ['silence ends it', false]])('a socket whose pong is overdue: %s', async (_name, speaks) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const client = await connected('mobile');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.ws.ping).toHaveBeenCalledTimes(1);
    if (speaks) client.ws.emit('message', JSON.stringify({ type: 'not:a:command' }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.ws.terminate).toHaveBeenCalledTimes(speaks ? 0 : 1);
    client.ws.emit('close', 1000);
  });
});

describe('snapshots', () => {
  const heavy = ['canvasState', 'appCanvasState', 'terminalColors'];
  const payloadFor = async (kind?: 'mobile' | 'desktop', fingerprint?: string) => {
    const client = socket(kind, fingerprint);
    _testing.wss!.emit('connection', client.ws);
    await vi.waitFor(() => expect(client.snapshots()).toBe(1));
    return client.frames().find((frame) => frame.type === 'snapshot')!.payload!;
  };

  it('leaves out of a phone’s only what desktops draw, and does not call that a truncation', async () => {
    vi.mocked(pluginStorage.readKey).mockImplementation(async ({ key }) => (key === 'canvas-instances' ? [{ id: 'board', views: [] }] : null));
    const desktop = await payloadFor('desktop'), phone = await payloadFor('mobile'), unknown = await payloadFor();
    for (const field of heavy) {
      expect(desktop).toHaveProperty(field);
      expect(unknown).toHaveProperty(field);
      expect(phone).not.toHaveProperty(field);
    }
    expect(phone).not.toHaveProperty('snapshotTruncated');
    expect(Object.keys(phone).sort()).toEqual(Object.keys(desktop).filter((key) => !heavy.includes(key)).sort());
  });

  it.each<[string, Partial<AnnexPeer>, 'mobile' | 'desktop' | undefined, boolean]>([
    ['a phone in the network that says nothing', { role: 'member', kind: 'phone' }, undefined, true],
    ['a phone paired one to one that says nothing', { kind: undefined, icon: 'iphone' }, undefined, true],
    ['a phone whatever it says', { kind: 'phone' }, 'desktop', true],
    ['a computer that says nothing', { role: 'member', kind: 'desktop', icon: 'iphone' }, undefined, false],
    ['a computer paired one to one that says nothing', { kind: undefined, icon: 'computer' }, undefined, false],
    ['a computer with a phone’s icon that says it is one', { kind: undefined, icon: 'iphone' }, 'desktop', false],
  ])('tells phones by their pairing too: %s', async (_name, peer, said, phone) => {
    vi.mocked(pluginStorage.readKey).mockImplementation(async ({ key }) => (key === 'canvas-instances' ? [{ id: 'board', views: [] }] : null));
    pair('device', peer);
    const payload = await payloadFor(said, 'device');
    for (const field of heavy) expect(Object.hasOwn(payload, field)).toBe(!phone);
  });

  it('gives a desktop that asks for iconRefs versions in place of images, and one that does not its images', () => {
    const image = 'data:image/png;base64,AAAA';
    const built: Parameters<typeof _testing.snapshotFrame>[0] = {
      payload: { protocolVersion: 2, projects: [], agents: {}, agentIcons: { a: image }, projectIcons: {}, canvasState: {} },
      icons: { iconCount: 1, iconBytes: image.length, iconsLeftOut: 0 }, iconRefs: { agents: { a: { version: 'v1' } }, projects: {} },
    } as never;
    const { asSocket } = socket('desktop');
    const send = (form: 'refs' | 'inline') => JSON.parse(_testing.snapshotFrame(built, 'connect', form, undefined, 2, [], asSocket)).payload;
    expect(send('refs')).toMatchObject({ agentIcons: {}, iconRefs: { agents: { a: { version: 'v1' } } }, canvasState: {} });
    expect(send('inline')).toMatchObject({ agentIcons: { a: image }, canvasState: {} });
    expect(send('inline')).not.toHaveProperty('iconRefs');
  });

  describe('refresh debounce', () => {
    const builds = () => vi.mocked(projectStore.list).mock.calls.length;
    const wait = _testing.SNAPSHOT_REFRESH_DEBOUNCE_MS;
    // With no project there's no git remote to look up, whose answer asks for a refresh of its own.
    beforeEach(() => { vi.mocked(projectStore.list).mockResolvedValue([]); });

    it('is one snapshot, 200 ms after the first change of a burst', async () => {
      const client = await connected('mobile');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      expect(wait).toBe(200);
      const before = builds();
      for (let i = 0; i < 10; i++) {
        broadcastSnapshotRefresh();
        await vi.advanceTimersByTimeAsync(10);
      }
      await vi.advanceTimersByTimeAsync(wait - 101);
      expect(builds()).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      vi.useRealTimers();
      await vi.waitFor(() => expect(client.snapshots()).toBe(1));
      expect(builds()).toBe(before + 1);
    });

    it('never holds back a first snapshot, which takes the waiting change with it', async () => {
      const client = await connected('mobile');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const before = builds();
      broadcastSnapshotRefresh();
      const newcomer = socket('mobile');
      _testing.wss!.emit('connection', newcomer.ws);
      // No timer has moved.
      expect(builds()).toBe(before + 1);
      vi.useRealTimers();
      await vi.waitFor(() => expect([newcomer.snapshots(), client.snapshots()]).toEqual([1, 1]));
      _testing.flushSnapshotRefresh();
      expect(builds()).toBe(before + 1);
    });

    it('is dropped when the server stops', async () => {
      await connected('mobile');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      broadcastSnapshotRefresh();
      const before = builds();
      stop();
      await vi.advanceTimersByTimeAsync(wait * 2);
      expect(builds()).toBe(before);
    });
  });
});

describe('mobile:replay', () => {
  const recorded = () => vi.mocked(telemetry.recordReplay).mock.calls.map(([result]) => result);
  beforeEach(() => { vi.spyOn(telemetry, 'recordReplay').mockImplementation(() => {}); });

  function ask(client: ReturnType<typeof socket>, since: number, epoch = _testing.mobileEpoch()): Frame[] {
    client.ws.send.mockClear();
    client.ws.emit('message', JSON.stringify({ type: 'mobile:replay', epoch, since }));
    return client.frames();
  }
  const types = (frames: Frame[]) => frames.map((frame) => frame.type);

  it('passes over what was for watching desktops with a frame per seq, holding none of its content', async () => {
    const phone = await connected('mobile', PHONE);
    const since = replay.pushEvent('agent:status', { agentId: 'a', status: 'running' });
    replay.pushEvent('chat:event', null, undefined, undefined, 'observers');
    replay.pushEvent('chat:event', null, undefined, undefined, 'observers');
    const last = replay.pushEvent('agent:status', { agentId: 'a', status: 'sleeping' });
    const frames = ask(phone, since);
    expect(types(frames)).toEqual(['replay:start', 'seq:skipped', 'seq:skipped', 'agent:status', 'replay:end']);
    expect(frames[0]).toMatchObject({ fromSeq: since + 1, toSeq: last, count: 3 });
    expect(frames.slice(1, -1).map((frame) => frame.seq)).toEqual([since + 1, since + 2, since + 3]);
    expect(frames[1]).toEqual({ type: 'seq:skipped', seq: since + 1, replayed: true });
    expect(recorded()).toEqual(['ok']);
  });

  it('starts inside a run of them without a gap', async () => {
    const phone = await connected('mobile', PHONE);
    const since = replay.pushEvent('chat:event', null, undefined, undefined, 'observers');
    replay.pushEvent('chat:event', null, undefined, undefined, 'observers');
    expect(types(ask(phone, since))).toEqual(['replay:start', 'seq:skipped', 'replay:end']);
  });

  it('is still a gap for a phone that may read the installation chat it missed', async () => {
    const phone = await connected('mobile', PHONE);
    const since = replay.pushEvent('agent:status', { agentId: 'a' });
    replay.pushEvent('chat:event', null, undefined, undefined, 'controllers');
    expect(types(ask(phone, since))).toEqual(['replay:gap']);
    // One that may not was never owed it, and isn't told what it was.
    const other = await connected('mobile');
    expect(types(ask(other, since))).toEqual(['replay:start', 'seq:skipped', 'replay:end']);
    expect(recorded()).toEqual(['gap', 'ok']);
  });

  it('is still a gap for a desktop that watches agents and missed one', async () => {
    pair('desktop', { kind: 'desktop' });
    const desktop = await connected('desktop', 'desktop');
    const since = replay.pushEvent('agent:status', { agentId: 'a' });
    replay.pushEvent('chat:event', null, undefined, undefined, 'observers');
    expect(types(ask(desktop, since))).toEqual(['replay:gap']);
  });

  it('goes on across an exited agent’s purged events', async () => {
    const phone = await connected('mobile', PHONE);
    const since = replay.pushEvent('agent:status', { agentId: 'kept' });
    replay.pushEvent('chat:event', { agentId: 'exited' });
    const kept = replay.pushEvent('agent:status', { agentId: 'kept' });
    replay.pushEvent('chat:event', { agentId: 'exited' });
    replay.clearForAgent('exited');
    const frames = ask(phone, since);
    expect(frames.slice(1, -1).map(({ type, seq }) => [type, seq])).toEqual([
      ['seq:skipped', since + 1], ['agent:status', kept], ['seq:skipped', kept + 1],
    ]);
    expect(recorded()).toEqual(['ok']);
  });

  it('counts a stale epoch and a cursor that never was as gaps, and an up-to-date one as done', async () => {
    const phone = await connected('mobile', PHONE);
    const last = replay.pushEvent('agent:status', { agentId: 'a' });
    expect(types(ask(phone, last, '11111111-1111-4111-8111-111111111111'))).toEqual(['replay:gap']);
    expect(types(ask(phone, last + 1))).toEqual(['replay:gap']);
    expect(types(ask(phone, last))).toEqual(['replay:start', 'replay:end']);
    expect(recorded()).toEqual(['gap', 'gap', 'ok']);
  });

  it('stops at a socket that closed on the way, and says so', async () => {
    const phone = await connected('mobile', PHONE);
    const since = replay.pushEvent('agent:status', { agentId: 'a' });
    replay.pushEvent('agent:status', { agentId: 'a' });
    replay.pushEvent('agent:status', { agentId: 'a' });
    phone.ws.send.mockImplementation(() => { if (phone.ws.send.mock.calls.length === 2) phone.ws.readyState = 3; });
    expect(types(ask(phone, since))).toEqual(['replay:start', 'agent:status']);
    expect(recorded()).toEqual(['send_failed']);
  });
});
