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
import { CHAT_CONTRACT_VERSION, type AgentRuntime, type ChatEvent } from '../../shared/chat';
import { IPC } from '../../shared/ipc-channels';
import * as ipcBroadcast from '../util/ipc-broadcast';
import { agentRegistry } from './agent-registry';
import { clearChatRuntimes, registerChatRuntime } from './agent-runtime';
import * as transcripts from './agent-runtime/chat-transcript';
import { onPtyData } from './annex-event-bus';
import { appendAnnexChatTail, clearAnnexChatTail, resetAnnexChatTail } from './annex-chat-tail';
import { CHAT_PAGE_MAX_BYTES } from './annex-chat-pages';
import { TEST_CONTROLLER } from './__fixtures__/annex-server-harness';
import { _testing, broadcastSnapshotRefresh, endConnectionsOfEndedPairing, resolveAnnexHttpRoute, start, stop } from './annex-server';
import { authorize, refuse } from './annex-authorizer';
import { freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import { CONDITIONAL_GET_CAPABILITY, WS_DEFLATE_OPTIONS } from './annex-wire';
import * as agentConfig from './agent-config';
import * as dispatcherSettings from './mobile-dispatcher-settings';
import * as groupProjects from './group-project-registry';
import * as helperRouting from './mobile-helper-routing';
import { recordStartRequest, takeStartRequest } from './helper-start-requests';
import { buildMobileHelperRequests } from './mobile-helper-requests';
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

function emitPtyData(agentId: string, data: string): void {
  vi.mocked(onPtyData).mock.calls.at(-1)![0](agentId, data);
}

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
  '/api/v1/mobile/agents/a/chat',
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

  function ask(client: ReturnType<typeof socket>, since: number, epoch: string = _testing.mobileEpoch()): Frame[] {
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

describe('chat delta', () => {
  const url = '/api/v1/mobile/agents/a/chat';
  const event = (seq: number, sessionId = 's1', text = 'hello'): ChatEvent => ({
    v: CHAT_CONTRACT_VERSION, agentId: 'a', sessionId, seq, ts: 1, type: 'agent_message', data: { messageId: 'm' + seq, text },
  });

  function liveChat() {
    const runtime = {
      kind: 'chat', agentId: 'a', isRunning: () => true, getState: (): ReturnType<AgentRuntime['getState']> => 'running',
      getSessionId: () => 's1', getNativeSessionId: () => undefined,
      readTranscriptPage: vi.fn<NonNullable<AgentRuntime['readTranscriptPage']>>(),
      readTranscript: vi.fn<AgentRuntime['readTranscript']>(),
    } satisfies Pick<AgentRuntime, 'kind' | 'agentId' | 'isRunning' | 'getState' | 'getSessionId' | 'getNativeSessionId' | 'readTranscriptPage' | 'readTranscript'>;
    agentRegistry.register('a', { runtime: 'chat', orchestrator: 'claude-code', projectPath: project.path, cwd: '/test/worktree', nonce: 'launch' });
    vi.mocked(projectStore.peekListedProject).mockReturnValue(project);
    registerChatRuntime(runtime as unknown as AgentRuntime);
    resetAnnexChatTail(runtime as unknown as AgentRuntime, 's1');
    return { runtime, append: (row: ChatEvent) => appendAnnexChatTail(runtime as unknown as AgentRuntime, row) };
  }

  afterEach(() => {
    clearChatRuntimes();
    agentRegistry.untrack('a');
  });

  it('streams ascending deltas from memory without reading the project or transcript', async () => {
    const { runtime, append } = liveChat();
    for (let seq = 1; seq <= 4; seq++) append(event(seq));
    append({ v: CHAT_CONTRACT_VERSION, agentId: 'a', sessionId: 's1', seq: 5, ts: 1, type: 'question',
      data: { requestId: 'q', questions: [{ id: '1', prompt: 'Which?', allowFreeText: true }] } });
    vi.mocked(projectStore.list).mockClear();
    const first = await get(url + '?afterSeq=1&limit=2&sessionId=s1');
    const page = JSON.parse(first.body);
    expect(first.status).toBe(200);
    expect(page).toMatchObject({ gap: false, delta: true, hasMore: true, truncated: false, afterSeq: 1, lastSeq: 5, sessionId: 's1', currentSessionId: 's1' });
    expect(page.events.map((row: ChatEvent) => row.seq)).toEqual([2, 3]);
    expect(page.pendingQuestions).toMatchObject([{ seq: 5, data: { requestId: 'q' } }]);
    const second = JSON.parse((await get(url + '?afterSeq=3')).body);
    expect(second.events.map((row: ChatEvent) => row.seq)).toEqual([4, 5]);
    expect(second).toMatchObject({ hasMore: false, truncated: false });
    expect(runtime.readTranscriptPage).not.toHaveBeenCalled();
    expect(runtime.readTranscript).not.toHaveBeenCalled();
    expect(projectStore.list).not.toHaveBeenCalled();
  });

  it('honors the byte cap, flags the next chunk, and never moves past an unsent row', async () => {
    const { append } = liveChat();
    append({ v: CHAT_CONTRACT_VERSION, agentId: 'a', sessionId: 's1', seq: 1, ts: 1, type: 'question',
      data: { requestId: 'q', questions: [{ id: '1', prompt: 'p'.repeat(850_000), allowFreeText: true }] } });
    for (let seq = 2; seq <= 8; seq++) append(event(seq, 's1', 'x'.repeat(1_000_000)));
    const first = await get(url + '?afterSeq=0');
    const body = JSON.parse(first.body);
    expect(first.status).toBe(200);
    expect(Buffer.byteLength(first.body)).toBeLessThanOrEqual(CHAT_PAGE_MAX_BYTES);
    expect(body).toMatchObject({ delta: true, hasMore: true, truncated: false, lastSeq: 8 });
    const seqs = body.events.map((row: ChatEvent) => row.seq) as number[];
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, idx) => idx + 1));
    const next = JSON.parse((await get(url + '?afterSeq=' + seqs.at(-1))).body);
    expect(next.events.map((row: ChatEvent) => row.seq)).toEqual([8]);
    expect(next.hasMore).toBe(false);
  });

  it('returns a validator only under current authorization and live-read fences', async () => {
    const { runtime, append } = liveChat();
    append(event(1));
    const first = await get(url + '?afterSeq=1');
    const etag = first.headers.ETag as string;
    const match = { 'if-none-match': etag };
    expect(JSON.parse(first.body)).toMatchObject({ delta: true, events: [], lastSeq: 1 });
    expect(await get(url + '?afterSeq=1', match)).toMatchObject({ status: 304, body: '', headers: { ETag: etag, 'Cache-Control': 'private, no-cache' } });
    const readState = runtime.getState;
    vi.spyOn(runtime, 'getState').mockReturnValue('sleeping');
    expect((await get(url + '?afterSeq=1', match)).status).toBe(409);
    vi.mocked(runtime.getState).mockImplementation(readState);
    paired.delete(PHONE);
    const refused = await get(url + '?afterSeq=1', match);
    expect(refused.status).toBe(403);
    expect(refused.headers).not.toHaveProperty('ETag');
  });

  it('checks the pairing again after a fallback transcript read', async () => {
    const { runtime, append } = liveChat();
    append(event(1));
    const etag = (await get(url + '?afterSeq=1')).headers.ETag as string;
    clearAnnexChatTail(runtime as unknown as AgentRuntime);
    runtime.readTranscriptPage.mockImplementation(async () => {
      pair(PHONE);
      return { sessionId: 's1', lastSeq: 1, events: [event(1)] };
    });
    const response = await get(url + '?afterSeq=1', { 'if-none-match': etag });
    expect(response.status).toBe(403);
    expect(response.headers).not.toHaveProperty('ETag');
  });

  it.each([
    ['sessionId=old&afterSeq=1', 'session_changed'],
    ['afterSeq=0', 'evicted'],
    ['afterSeq=802', 'out_of_range'],
  ])('replaces the transcript in the same response for %s', async (query, gapReason) => {
    const { append, runtime } = liveChat();
    for (let seq = 1; seq <= 501; seq++) append(event(seq));
    const answer = await get(url + '?' + query + '&limit=120');
    expect(answer.status).toBe(200);
    const page = JSON.parse(answer.body);
    expect(page).toMatchObject({ gap: true, delta: false, gapReason, truncated: true, hasMore: true, lastSeq: 501, sessionId: 's1' });
    expect(page.events.map((row: ChatEvent) => row.seq)).toEqual(Array.from({ length: 100 }, (_, i) => 402 + i));
    expect(runtime.readTranscriptPage).not.toHaveBeenCalled();
  });

  it('uses a bounded recent page when stopped, and still supports cold scroll-up', async () => {
    vi.spyOn(transcripts, 'readChatTranscriptPage').mockResolvedValue({ sessionId: 's1', lastSeq: 101,
      events: Array.from({ length: 101 }, (_, i) => event(i + 1)) });
    const stopped = await get(url + '?afterSeq=12&limit=120');
    expect(stopped.status).toBe(200);
    expect(JSON.parse(stopped.body)).toMatchObject({ delta: false, gap: true, gapReason: 'not_running', lastSeq: 101, hasMore: true, truncated: true });
    expect(JSON.parse(stopped.body).events).toHaveLength(100);
    const cold = JSON.parse((await get(url + '?limit=100')).body);
    expect(cold).toMatchObject({ truncated: true, nextBeforeSeq: 2 });
    expect(cold).not.toHaveProperty('delta');
  });

  it('reports a running runtime whose tail was retired as a gap', async () => {
    const { runtime, append } = liveChat();
    append(event(1));
    clearAnnexChatTail(runtime as unknown as AgentRuntime);
    runtime.readTranscriptPage.mockResolvedValue({ sessionId: 's1', lastSeq: 1, events: [event(1)] });
    expect(JSON.parse((await get(url + '?afterSeq=1')).body)).toMatchObject({ delta: false, gap: true, gapReason: 'not_running', hasMore: false, truncated: false });
  });

  it.each(['beforeSeq=2&afterSeq=1', 'afterSeq=', 'afterSeq=-1', 'afterSeq=1.5', 'afterSeq=1&limit=2001'])('refuses %s', async query => {
    const response = await get(url + '?' + query);
    expect(response.status).toBe(400);
    expect(response.body).toBe('{"error":"invalid_query"}');
  });
});

function resumedSocket(query: Record<string, string>, fingerprint = PHONE) {
  const client = socket('mobile', fingerprint);
  _testing.configureMobileResume(client.asSocket, new URLSearchParams(query));
  return client;
}

function connectSocket(client: ReturnType<typeof socket>): void {
  _testing.wss!.emit('connection', client.asSocket);
}

function dropSocket(client: ReturnType<typeof socket>): void {
  client.ws.readyState = 3;
  _testing.wss!.clients.delete(client.asSocket);
  client.ws.emit('close', 1006);
}

describe('delta-first WebSocket resume', () => {
  it.each(['weak', 'bare', 'stale', 'missing'])('replays before live frames and skips snapshot I/O with a %s tag', async tag => {
    const response = await get('/api/v1/mobile/capabilities');
    const etag = response.headers.ETag as string;
    const epoch = _testing.mobileEpoch();
    const since = replay.pushEvent('agent:status', { agentId: 'a' });
    replay.pushEvent('chat:event', null, undefined, undefined, 'observers');
    const last = replay.pushEvent('agent:status', { agentId: 'a', status: 'sleeping' });
    const matched = tag === 'weak' || tag === 'bare';
    const capsHash = tag === 'weak' ? etag : tag === 'bare' ? etag.slice(3, -1) : 'stale';
    const client = resumedSocket({ sinceSeq: String(since), epoch, sessionId: 'go:session-1', ...(tag !== 'missing' && { capsHash }) });
    client.ws.send.mockImplementationOnce(() => { emitPtyData('a', 'during replay'); });
    const metric = vi.spyOn(telemetry, 'recordReplay');
    vi.mocked(projectStore.list).mockClear();
    connectSocket(client);
    expect(client.frames()).toMatchObject([
      { type: 'resume:ok', payload: { version: 1, epoch, sessionId: 'go:session-1', reattachedLease: false,
        fromSeq: since + 1, toSeq: last, count: 2, capsMatched: matched, capsEtag: etag, ...(!matched && { capabilitiesChanged: true }) } },
      { type: 'replay:start', epoch, fromSeq: since + 1, toSeq: last, count: 2 },
      { type: 'seq:skipped', seq: since + 1, replayed: true },
      { type: 'agent:status', seq: last, replayed: true },
      { type: 'replay:end', epoch, lastSeq: last },
      { type: 'pty:data', seq: last + 1 },
    ]);
    if (matched) expect(client.frames()[0].payload).not.toHaveProperty('capabilitiesChanged');
    expect(projectStore.list).not.toHaveBeenCalled();
    expect(metric).toHaveBeenCalledWith('ok');
  });

  it.each(['epoch_mismatch', 'invalid_cursor', 'unreplayable', 'evicted'])('sends a %s gap followed by the first snapshot on the same socket', async reason => {
    const epoch = _testing.mobileEpoch();
    if (reason === 'unreplayable') replay.pushEvent('chat:event', null, undefined, undefined, 'controllers');
    if (reason === 'evicted') {
      replay.pushEvent('agent:status', { agentId: 'a' }, undefined, replay.MAX_BUFFER_BYTES);
      replay.pushEvent('agent:status', { agentId: 'a' });
    }
    const client = resumedSocket({ epoch: reason === 'epoch_mismatch' ? 'old' : epoch, sinceSeq: reason === 'invalid_cursor' ? '-1' : '0' });
    const metric = vi.spyOn(telemetry, 'recordReplay');
    connectSocket(client);
    expect(client.frames()).toEqual([{ type: 'replay:gap', epoch, reason, oldestAvailable: replay.getOldestSeq(), lastSeq: replay.getLastSeq() }]);
    await vi.waitFor(() => expect(client.frames()[1]?.type).toBe('snapshot'));
    expect(metric).toHaveBeenCalledWith('gap');
  });

  it('waits for a fresh catalog when a later delivered seq overlaps an older snapshot build', async () => {
    const original = await connected('mobile', PHONE);
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(projectStore.list).mockImplementationOnce(async () => {
      entered();
      await blocked;
      return [project];
    });
    broadcastSnapshotRefresh();
    _testing.flushSnapshotRefresh();
    await reading;
    const renamed = { ...project, name: 'Renamed while reading' };
    vi.mocked(projectStore.list).mockResolvedValue([renamed]);
    let newcomer: ReturnType<typeof socket>;
    try {
      vi.mocked(projectStore.onProjectsChanged).mock.calls.at(-1)![0]();
      emitPtyData('a', 'delivered after rename, before refreshed catalog');
      const delivered = original.frames().at(-1);
      expect(delivered).toMatchObject({ type: 'pty:data', seq: replay.getLastSeq() });
      dropSocket(original);
      newcomer = resumedSocket({ sinceSeq: String(delivered?.seq), epoch: _testing.mobileEpoch() });
      connectSocket(newcomer);
      expect(newcomer.frames()).toMatchObject([{ type: 'replay:gap', reason: 'unreplayable' }]);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(newcomer.frames()[1]).toMatchObject({ type: 'snapshot', payload: {
      projects: [expect.objectContaining({ id: project.id, name: renamed.name })],
    } }), { timeout: 2000 });
  });

  it.each(['x/y', 'x'.repeat(129), ''])('ignores invalid client session ids when resuming', sessionId => {
    const client = resumedSocket({ epoch: _testing.mobileEpoch(), sinceSeq: '0', sessionId });
    connectSocket(client);
    expect(client.frames()[0]).toMatchObject({ type: 'resume:ok', payload: { sessionId: null } });
  });
});

describe('background lease', () => {
  const sessionId = 'go-session';
  const startLease = (client: ReturnType<typeof socket>, duration: { leaseMs?: number; graceMs?: number } = {}) => {
    client.ws.emit('message', JSON.stringify({ type: 'client:backgrounding', payload: { sessionId, ...duration } }));
    return client.frames().filter(frame => frame.type === 'lease:ack').at(-1)!.payload!;
  };

  it('pauses a pending heartbeat, suppresses live updates, and replays on foreground', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const client = await connected('mobile', PHONE);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.ws.ping).toHaveBeenCalledTimes(1);
    const parkedAt = replay.getLastSeq();
    const expiresAt = new Date(Date.now() + 300_000).toISOString();
    expect(startLease(client, { graceMs: 800_000 })).toEqual({ version: 1, sessionId, leaseMs: 300_000, expiresAt, lastSeq: parkedAt });
    client.ws.send.mockClear();
    emitPtyData('a', 'during lease');
    _testing.broadcastForTest({ type: 'chat:event', seq: parkedAt + 1, payload: { agentId: 'a' } });
    _testing.broadcastForTest({ type: 'snapshot', payload: { helperRequests: [] } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.frames()).toEqual([]);
    expect(client.ws.ping).toHaveBeenCalledTimes(1);
    expect(client.ws.terminate).not.toHaveBeenCalled();
    client.ws.emit('message', JSON.stringify({ type: 'client:foreground', payload: { sessionId } }));
    expect(client.frames()).toMatchObject([
      { type: 'replay:start', fromSeq: parkedAt + 1, toSeq: parkedAt + 1, count: 1 },
      { type: 'pty:data', seq: parkedAt + 1, replayed: true, payload: { data: 'during lease' } },
      { type: 'replay:end', lastSeq: parkedAt + 1 },
    ]);
    emitPtyData('a', 'foreground');
    expect(client.frames().at(-1)).toMatchObject({ type: 'pty:data', seq: parkedAt + 2 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.ws.ping).toHaveBeenCalledTimes(2);
  });

  it.each(['foreground', 'reconnect'])('refreshes snapshot-only helper approvals on %s', async recovery => {
    const actual = await vi.importActual<typeof import('./mobile-helper-requests')>('./mobile-helper-requests');
    vi.mocked(buildMobileHelperRequests).mockImplementation(actual.buildMobileHelperRequests);
    const original = await connected('mobile', PHONE);
    const ack = startLease(original);
    original.ws.send.mockClear();
    if (recovery === 'reconnect') dropSocket(original);
    const result = recordStartRequest(project.path, durable.id, durable.name, { name: 'reviewer', task: 'Review the patch' });
    if (result.ok === false) throw new Error('Unable to record test approval');
    try {
      // A later live sequence exists even though the approval itself has no wire event.
      emitPtyData('a', 'after the approval');
      expect(original.frames()).toEqual([]);
      const client = recovery === 'foreground' ? original
        : resumedSocket({ sessionId, epoch: _testing.mobileEpoch(), sinceSeq: String(ack.lastSeq) });
      if (recovery === 'foreground') {
        client.ws.emit('message', JSON.stringify({ type: 'client:foreground', payload: { sessionId, sinceSeq: ack.lastSeq } }));
      } else connectSocket(client);
      expect(client.frames()[0]).toMatchObject({ type: 'replay:gap', reason: 'unreplayable' });
      await vi.waitFor(() => expect(client.frames()[1]).toMatchObject({ type: 'snapshot', payload: {
        helperRequests: [expect.objectContaining({ requestId: result.request.requestId, kind: 'start' })],
      } }));
    } finally {
      takeStartRequest(project.path, result.request.requestId);
    }
  });

  it.each(['foreground', 'reconnect'])('keeps missed events behind a renewed lease cursor on %s', async recovery => {
    const original = await connected('mobile', PHONE);
    emitPtyData('a', 'delivered before parking');
    const first = startLease(original);
    expect(first.lastSeq).toBe(replay.getLastSeq());
    emitPtyData('a', 'before renewal');
    const renewed = startLease(original, { leaseMs: 50_000 });
    expect(renewed).toMatchObject({ lastSeq: first.lastSeq, leaseMs: 50_000 });
    emitPtyData('a', 'after renewal');
    original.ws.send.mockClear();
    const client = recovery === 'foreground' ? original
      : resumedSocket({ sessionId, epoch: _testing.mobileEpoch(), sinceSeq: String(renewed.lastSeq) });
    if (recovery === 'foreground') {
      original.ws.emit('message', JSON.stringify({ type: 'client:foreground', payload: { sessionId, sinceSeq: renewed.lastSeq } }));
    } else {
      dropSocket(original);
      connectSocket(client);
    }
    expect(client.frames().filter(frame => frame.type === 'pty:data')).toMatchObject([
      { type: 'pty:data', replayed: true, payload: { data: 'before renewal' } },
      { type: 'pty:data', replayed: true, payload: { data: 'after renewal' } },
    ]);
    expect(client.frames().at(-1)).toMatchObject({ type: 'replay:end', lastSeq: replay.getLastSeq() });
  });

  it('does not give a newly parked socket a cursor for events it was never sent', async () => {
    const client = await connected('mobile', PHONE);
    const delivered = replay.getLastSeq();
    replay.pushEvent('chat:event', null, undefined, undefined, 'controllers');
    expect(startLease(client).lastSeq).toBe(delivered);
  });

  it('falls back to a snapshot in place on foreground after replay eviction', async () => {
    const client = await connected('mobile', PHONE);
    startLease(client);
    client.ws.send.mockClear();
    replay.pushEvent('agent:status', { agentId: 'a' }, undefined, replay.MAX_BUFFER_BYTES);
    replay.pushEvent('agent:status', { agentId: 'a' });
    client.ws.emit('message', JSON.stringify({ type: 'client:foreground', payload: { sessionId, sinceSeq: 0 } }));
    expect(client.frames()[0]).toMatchObject({ type: 'replay:gap', reason: 'evicted' });
    await vi.waitFor(() => expect(client.frames()[1]?.type).toBe('snapshot'));
  });

  it('keeps the lock across TCP drop and cancels the expiry on reattach without lock events', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const ipc = vi.spyOn(ipcBroadcast, 'broadcastToAllWindows');
    const locks = () => ipc.mock.calls.filter(([channel]) => channel === IPC.ANNEX.LOCK_STATE_CHANGED).map(([, payload]) => payload);
    const original = await connected('mobile', PHONE);
    const ack = startLease(original, { leaseMs: 2_000 });
    expect(ack.leaseMs).toBe(10_000);
    dropSocket(original);
    expect(_testing.sessionPauseOwner).toBe(PHONE);
    emitPtyData('a', 'after drop');
    const client = resumedSocket({ sessionId, epoch: _testing.mobileEpoch(), sinceSeq: String(ack.lastSeq) });
    connectSocket(client);
    expect(client.frames()[0]).toMatchObject({ type: 'resume:ok', payload: { reattachedLease: true, sessionId } });
    expect(client.frames()[2]).toMatchObject({ type: 'pty:data', replayed: true });
    expect(locks()).toEqual([expect.objectContaining({ locked: true })]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.ws.terminate).not.toHaveBeenCalled();
    dropSocket(client);
    expect(locks()).toEqual([expect.objectContaining({ locked: true }), { locked: false, remainingMs: 0 }]);
  });

  it('closes a superseded socket and releases an expired lease when no connection returns', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const first = await connected('mobile', PHONE);
    const old = startLease(first, { leaseMs: 10_000 });
    first.ws.terminate.mockImplementation(() => dropSocket(first));
    const client = resumedSocket({ sessionId, epoch: _testing.mobileEpoch(), sinceSeq: String(old.lastSeq) });
    connectSocket(client);
    expect(first.ws.terminate).toHaveBeenCalledOnce();
    expect(_testing.sessionPauseOwner).toBe(PHONE);
    startLease(client, { leaseMs: 10_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.ws.terminate).toHaveBeenCalledOnce();
    expect(_testing.sessionPauseOwner).toBeNull();
  });

  it('scopes the lease to the same peer and pairing incarnation', async () => {
    const peer = paired.get(PHONE)!;
    const original = await connected('mobile', PHONE);
    const ack = startLease(original);
    expect(ack.leaseMs).toBe(180_000);
    dropSocket(original);
    pair('other');
    const query = { sessionId, epoch: _testing.mobileEpoch(), sinceSeq: String(ack.lastSeq) };
    const other = resumedSocket(query, 'other');
    connectSocket(other);
    expect(other.frames()[0]).toMatchObject({ type: 'resume:ok', payload: { reattachedLease: false } });
    expect(original.ws.terminate).not.toHaveBeenCalled();
    dropSocket(other);
    expect(_testing.sessionPauseOwner).toBe(PHONE);

    pair(PHONE);
    const replacement = resumedSocket(query);
    connectSocket(replacement);
    expect(replacement.frames()[0]).toMatchObject({ type: 'resume:ok', payload: { reattachedLease: false } });
    endConnectionsOfEndedPairing(PHONE, savedPairingIncarnation(peer)!);
    expect(original.ws.terminate).toHaveBeenCalledOnce();
    expect(replacement.ws.terminate).not.toHaveBeenCalled();
    dropSocket(replacement);
    expect(_testing.sessionPauseOwner).toBeNull();
  });
});
