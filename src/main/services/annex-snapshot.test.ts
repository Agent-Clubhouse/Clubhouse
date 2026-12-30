import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { APP_UPDATE_CHANGED_EVENT } from '../../shared/app-update';
import { MOBILE_WS_FRAME_MAX_BYTES } from '../../shared/icon-limits';
import { recordSnapshotFailure } from '../telemetry/annex-telemetry';
import * as replay from './annex-event-replay';
import { resetFrameLogs } from './annex-frame-limits';
import * as live from './annex-live-frames';
import { tier2Receipts, tier2Waiters } from './annex-parked-sockets';
import * as snapshot from './annex-snapshot';
import { assembleSnapshot } from './annex-snapshot-assemble';
import { logFailure } from './log-failure';
import { deferred } from './timing';

// Keep the source reader, assembly, both tier encoders, patch diffs and socket queues real.
// The stores below can lag the in-memory catalog independently of an in-flight read.
const store = vi.hoisted(() => ({
  projects: vi.fn(), cachedProjects: vi.fn(), agents: vi.fn(), cachedAgents: vi.fn(),
  image: vi.fn(), update: vi.fn(), running: vi.fn(), runtime: vi.fn(), capture: vi.fn(),
  pluginList: vi.fn(() => [] as object[]), policy: vi.fn(async () => new Map()),
  experimental: vi.fn<() => Record<string, boolean>>(),
  durablePath: vi.fn(() => '/p'), listeners: new Map<string, () => void>(),
  revisions: new Map<string, number>(), paths: new Map<string, string>(), observationEpoch: 0,
}));
const server = vi.hoisted(() => ({
  replacement: null as { clients: Set<WebSocket> } | null,
  clients: new Set<WebSocket>(), phones: new WeakSet<WebSocket>(), revoked: new WeakSet<WebSocket>(),
  fingerprints: new WeakMap<WebSocket, string>(), auth: new WeakMap<WebSocket, string>(),
  mobileCommands: { epoch: 'epoch-1' }, generation: 1, tls: {} as object | null,
  same: vi.fn(() => true),
}));
const originalServer = vi.hoisted(() => ({ clients: server.clients }));
vi.mock('./annex-sockets', () => ({
  get wss() { return server.replacement ?? originalServer; },
  get tlsServer() { return server.tls; },
  get serverGeneration() { return server.generation; },
  mobileCommands: server.mobileCommands, wsPeerFingerprints: server.fingerprints, wsAuthTypes: server.auth,
  mobileSessionPeers: new Map(), streamScopeRequested: new WeakSet(),
  isPhoneSocket: (ws: WebSocket) => server.phones.has(ws),
  findPairedPeer: (id: string) => ({ kind: id.startsWith('desktop') ? 'desktop' : 'phone' }),
  controllerSurface: () => 'mobile', captureSocket: () => ({ same: server.same }),
  socketStillPaired: (ws: WebSocket) => !server.revoked.has(ws),
  controlStillAllowed: (ws: WebSocket) => !server.revoked.has(ws),
}));
vi.mock('./annex-agent-observation', () => ({
  captureAgentObservation: store.capture, observationDurablePath: store.durablePath, ptyObservationListeners: store.listeners,
  observationRevisions: store.revisions, observationProjectPaths: store.paths,
  get observationEpoch() { return store.observationEpoch; }, noteObservationPushed: () => { store.observationEpoch++; },
}));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: store.runtime }));
vi.mock('./annex-agent-status', () => ({
  isAgentRunning: store.running, getDetailedStatus: () => 'working', getAgentExecutionMode: () => 'pty', lastActivityAt: () => 123,
}));
vi.mock('./project-store', () => ({ list: store.projects, peekListedProjects: store.cachedProjects }));
vi.mock('./agent-config', () => ({
  listDurable: store.agents, peekCachedDurableConfigs: store.cachedAgents, agentIconFilePath: async (name: string) => name,
}));
vi.mock('./icon-images', () => ({ readIconImage: store.image, ICON_TEMPORARILY_UNAVAILABLE: 'busy', TEMPORARY_FAILURE_RETRY_MS: 30_000 }));
vi.mock('./project-repo-keys', () => ({ cachedRepoKeys: () => ({ p: 'repo-p', q: 'repo-q' }) }));
vi.mock('./project-state-store', () => ({
  isProjectStateReady: () => true,
  getProjectState: () => ({ projectActivity: {}, pinnedProjectIds: ['p'], inactiveProjectIds: [], idleDays: 14 }),
}));
vi.mock('./annex-quick-agents', () => ({ readLocalQuickProjects: () => [], reconcileLocalQuickAgents: vi.fn(), trackedQuickAgents: new Map() }));
vi.mock('./plugin-storage', () => ({ readKey: async ({ key }: { key: string }) => key === 'canvas-instances' ? [{ id: 'board' }] : null }));
vi.mock('./plugin-manifest-registry', () => ({ listAllManifests: store.pluginList }));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { list: async () => [] } }));
vi.mock('./group-project-host', () => ({}));
vi.mock('./group-project-member-status', () => ({}));
vi.mock('./project-links-store', () => ({ hydrateProjectLinks: async () => {} }));
vi.mock('./linked-project-state-service', () => ({ isLinkedProject: () => false }));
vi.mock('./mobile-project-links', () => ({ mobileProjectLinks: () => ({ projectLinks: [] }) }));
vi.mock('./mobile-helper-requests', () => ({ buildMobileHelperRequests: () => [] }));
vi.mock('./mobile-dispatcher', () => ({ DISPATCHER_PROJECT_ID: 'dispatcher', dispatcherRecord: () => null }));
vi.mock('./dispatcher/dispatcher-service', () => ({}));
vi.mock('./dispatcher-presence', () => ({ getDispatcherPresence: () => [] }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: () => [] } }));
vi.mock('./grant-request-places', () => ({ grantRequestPlaces: () => [] }));
// A deliberately viewer-sensitive projection makes a cached or misrouted frame observable.
vi.mock('./mobile-grant-requests', () => ({
  buildMobileGrantRequests: () => [{ owner: 'alice', detail: 'sensitive' }],
  grantSnapshotForPeer: (rows: { owner: string }[], viewer: { fingerprint: string; features: string[] }) => ({
    grantRequests: rows.filter(row => row.owner === viewer.fingerprint && viewer.features.includes('review')),
  }),
}));
vi.mock('./annex-permission-queue', () => ({ listPending: () => [] }));
vi.mock('./annex-control', () => ({}));
vi.mock('./annex-phone-network', () => ({}));
vi.mock('./annex-peers', () => ({ controlsThisMachine: () => true }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => true, getSettings: () => ({ alias: 'Studio' }) }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'ABCD' }) }));
vi.mock('./app-update-request', () => ({ getAppUpdateStatus: store.update }));
vi.mock('./theme-service', () => ({ getSettings: () => ({ themeId: 'custom' }) }));
vi.mock('./active-theme-store', async (original) => ({
  ...await original<typeof import('./active-theme-store')>(),
  getActiveTheme: () => ({ id: 'custom', colors: { accent: '#123456' }, gradients: { background: 'linear-gradient(red, blue)' } }),
}));
vi.mock('./agent-system', () => ({ getAvailableOrchestrators: () => [] }));
vi.mock('./free-agent-settings', () => ({ agentAccess: () => 'auto' }));
vi.mock('./provider-recovery', () => ({ getProviderRecovery: () => null }));
vi.mock('./orchestration-policy', () => ({ resolveOrchestrationPolicies: store.policy }));
vi.mock('./mobile-agents', () => ({ mobileOrchestration: (value: unknown) => value }));
vi.mock('./helper-routing', () => ({ helperRoutingRevision: () => 3 }));
vi.mock('./finished-quick-agents-store', () => ({ isFinishedQuickAgentsReady: () => false }));
vi.mock('./annex-controller-shells', () => ({}));
vi.mock('./pty-manager', () => ({}));
vi.mock('./remote-agent-event-feed', () => ({ REMOTE_AGENT_OBSERVATION_VERSION: 1 }));
vi.mock('../util/ipc-broadcast', () => ({}));
vi.mock('../util/windows-pty', () => ({ detectWindowsPty: () => undefined }));
vi.mock('../telemetry/facade', async (original) => ({
  ...await original<typeof import('../telemetry/facade')>(),
  currentRequestTraceparent: () => undefined,
}));
vi.mock('./experimental-settings', async (original) => ({
  ...await original<typeof import('./experimental-settings')>(),
  getSettings: store.experimental,
}));
vi.mock('../telemetry/annex-telemetry', () => ({
  recordSnapshotBuild: vi.fn(), recordSnapshotFailure: vi.fn(), recordSnapshot: vi.fn(),
  recordBroadcast: vi.fn(), recordFrameOverLimit: vi.fn(),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('../../shared/icon-limits', () => ({
  SNAPSHOT_ICONS_MAX_BYTES: 1024, SNAPSHOT_FRAME_MAX_BYTES: 8192, MOBILE_WS_FRAME_MAX_BYTES: 8192, ANNEX_FRAME_MAX_BYTES: 8192,
}));

const project = { id: 'p', name: 'Project', path: '/p' };
const active = { id: 'a', name: 'Active', icon: 'avatar' };
const sleeping = { id: 'b', name: 'Sleeper' };
const update = { status: 'downloading', downloadProgress: 10 };
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function connect(id = 'phone', progressive = false) {
  const send = vi.fn<(data: string, done?: (err?: Error) => void) => void>();
  const terminate = vi.fn();
  const socket = { readyState: Number(WebSocket.OPEN), send, terminate };
  const ws = socket as unknown as WebSocket;
  server.clients.add(ws);
  server.auth.set(ws, 'mtls');
  server.fingerprints.set(ws, id);
  if (!id.startsWith('desktop')) server.phones.add(ws);
  if (progressive) { live.wsProgressive.add(ws); live.setProgressiveSeen(true); }
  function start(fresh = false) {
    live.holdFirstFrames(ws);
    live.firstSnapshotWaiters.add(ws);
    live.heldFrames.get(ws)!.requireFreshSnapshot = fresh;
    snapshot.sendFirstSnapshot(ws);
  }
  return { ws, start, send, terminate, close: () => { socket.readyState = WebSocket.CLOSED; },
    frames: () => send.mock.calls.map(([data]) => JSON.parse(data)) };
}

beforeEach(() => {
  vi.useFakeTimers();
  store.projects.mockResolvedValue([project]);
  store.agents.mockResolvedValue([active, sleeping]);
  store.cachedAgents.mockReturnValue({ state: 'unloaded' });
  store.image.mockResolvedValue({ dataUrl: 'inline-image', version: 'v1' });
  store.capture.mockResolvedValue(null);
  store.running.mockImplementation(id => id === 'a');
  store.update.mockReturnValue(update);
  store.experimental.mockReturnValue({});
});

afterEach(() => {
  snapshot.stopSnapshots();
  replay.reset();
  resetFrameLogs();
  server.clients.clear();
  server.replacement = null;
  server.generation = 1;
  server.mobileCommands.epoch = 'epoch-1';
  server.tls = {};
  store.paths.clear();
  store.listeners.clear();
  store.revisions.clear();
  store.observationEpoch = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('first snapshot', () => {
  it('shares one read across arrivals but uses each connection’s own cursor and grants', async () => {
    const a = connect('alice');
    snapshot.wsApprovalFeatures.set(a.ws, ['review']);
    live.wsIconRefs.add(a.ws);
    store.agents.mockResolvedValue([active, { id: 'hidden', controllerHelper: true }, { id: 'gone', disposedAt: 'yesterday' }]);
    a.start();
    live.broadcastAndBuffer('pty:data', { text: 'x' });
    const b = connect('bob');
    b.start();
    await tick();
    expect(store.projects).toHaveBeenCalledOnce();
    const [first, held] = a.frames();
    expect(held).toMatchObject({ type: 'pty:data', seq: 1 });
    expect(first).toMatchObject({ type: 'snapshot', payload: {
      lastSeq: 0, machine: { name: 'Studio', fingerprint: 'abcd' }, idleDays: 14, projectState: { p: { pinned: true } },
      theme: { accent: '#123456', gradients: { background: 'linear-gradient(red, blue)' } }, appUpdate: update,
      grantRequests: [{ detail: 'sensitive' }], agentIcons: {}, iconRefs: { agents: { a: { version: 'v1' } } },
      agents: { p: [{ id: 'a', status: 'running' }] }, agentsMeta: { a: { executionMode: 'pty', detailedStatus: 'working' } },
    } });
    expect(first.payload).not.toHaveProperty('terminalColors');
    expect(first.payload).not.toHaveProperty('canvasState');
    expect(b.frames()).toMatchObject([{ payload: { lastSeq: 1, grantRequests: [], agentIcons: { a: 'inline-image' } } }]);
    expect(live.wsDeliveredSeq.get(a.ws)).toBe(1);
    expect(live.phoneVisibleAgents).toEqual(new Set([live.agentKey('p', 'a')]));
    expect(store.capture).not.toHaveBeenCalled();
  });

  it('omits a synced plugin gradient from both snapshot formats when the host turns it off', async () => {
    store.experimental.mockReturnValue({ themeGradients: false });
    const full = connect('alice');
    const progressive = connect('bob', true);
    full.start();
    progressive.start();
    await tick();

    expect(full.frames()[0]).toMatchObject({ type: 'snapshot', payload: { theme: { accent: '#123456' } } });
    expect(full.frames()[0].payload.theme).not.toHaveProperty('gradients');
    expect(progressive.frames()[1]).toMatchObject({ type: 'snapshot:tier2', payload: { theme: { accent: '#123456' } } });
    expect(progressive.frames()[1].payload.theme).not.toHaveProperty('gradients');
  });

  it('delivers matching cold tiers, with active rows first and a receipt only after write completion', async () => {
    const phone = connect('alice', true);
    snapshot.wsApprovalFeatures.set(phone.ws, ['review']);
    phone.start();
    await tick();
    const [one, two] = phone.frames();
    expect(one).toMatchObject({ type: 'snapshot:tier1', payload: {
      epoch: 'epoch-1', lastSeq: 0, activeAgents: { p: [{ id: 'a' }] }, grantRequests: [{ detail: 'sensitive' }],
    } });
    expect(two).toMatchObject({ type: 'snapshot:tier2', payload: {
      snapshotId: one.payload.snapshotId, lastSeq: 0, sleepingAgents: { p: [{ id: 'b' }] }, theme: { accent: '#123456' },
    } });
    expect(two.payload).not.toHaveProperty('iconRefs');
    expect(live.phoneVisibleAgents).toEqual(new Set([live.agentKey('p', 'a'), live.agentKey('p', 'b')]));
    expect(tier2Waiters.size).toBe(0);
    expect(tier2Receipts.get(phone.ws)).toEqual({ written: false, sentAtSeq: 0 });
    phone.send.mock.calls[1][1]!();
    expect(tier2Receipts.get(phone.ws)?.written).toBe(true);
  });

  it('shares failure backoff across reconnects, warns once and releases events after recovery', async () => {
    const a = connect('a');
    store.projects.mockRejectedValueOnce(new Error('disk'));
    a.start();
    await tick();
    const b = connect('b');
    b.start();
    live.broadcastAndBuffer('pty:data', {});
    snapshot.refreshSnapshotNow();
    await tick(1999);
    expect(store.projects).toHaveBeenCalledOnce();
    for (const phone of [a, b]) expect(phone.frames()).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);
    await tick(1);
    expect(store.projects).toHaveBeenCalledTimes(2);
    for (const phone of [a, b]) expect(phone.frames().map(f => f.type)).toEqual(['error', 'snapshot', 'pty:data']);
    expect(recordSnapshotFailure).toHaveBeenCalledWith('build_failed');
  });
});

describe('refresh sequencing', () => {
  it('coalesces changes without postponing the original debounce deadline', async () => {
    const phone = connect();
    snapshot.noteSnapshotChange();
    await tick(150);
    snapshot.noteSnapshotChange();
    await tick(49);
    expect(store.projects).not.toHaveBeenCalled();
    await tick(1);
    expect(store.projects).toHaveBeenCalledOnce();
    expect(snapshot.snapshotPublishedRevision).toBe(2);
    expect(phone.frames()).toHaveLength(1);
    expect(live.wsSnapshotCursor.get(phone.ws)).toEqual({ seq: 0, revision: 2 });
  });

  it('rolls back the cursor for a raced change and repairs it once', async () => {
    const phone = connect();
    replay.pushEvent('earlier', {});
    snapshot.refreshSnapshotNow();
    replay.pushEvent('project:updated', {});
    await tick();
    expect(phone.frames()[0].payload.lastSeq).toBe(1);
    await tick(249);
    expect(store.projects).toHaveBeenCalledOnce();
    await tick(1);
    expect(phone.frames().map(f => f.payload.lastSeq)).toEqual([1, 2]);
    await tick(1000);
    expect(store.projects).toHaveBeenCalledTimes(2);
  });
});

describe('read deadlines and host backoff', () => {
  it('quarantines a timed-out read until it settles, then accepts new work', async () => {
    const slow = deferred<typeof project[]>();
    store.projects.mockReturnValueOnce(slow.promise);
    const rejected = vi.fn();
    const result = snapshot.readSnapshotSources().catch(rejected);
    await tick(14_999);
    expect(rejected).not.toHaveBeenCalled();
    await tick(1);
    expect(rejected).toHaveBeenCalledWith(new Error('snapshot_build_timeout'));
    await result;
    await expect(snapshot.readSnapshotSources()).rejects.toThrow('snapshot_build_stuck');
    expect(store.projects).toHaveBeenCalledOnce();
    slow.resolve([]);
    await tick();
    await expect(snapshot.readSnapshotSources()).resolves.toMatchObject({ projects: [project] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['before', 'after'])('clears quarantine when the server stops %s the timeout', async when => {
    const slow = deferred<typeof project[]>();
    store.projects.mockReturnValueOnce(slow.promise);
    const result = expect(snapshot.readSnapshotSources()).rejects.toThrow('snapshot_build_timeout');
    if (when === 'before') snapshot.stopSnapshots();
    await tick(snapshot.SNAPSHOT_BUILD_TIMEOUT_MS);
    await result;
    if (when === 'after') snapshot.stopSnapshots();
    await expect(snapshot.readSnapshotSources()).resolves.toMatchObject({ projects: [project] });
    slow.resolve([]);
    await tick();
  });

  it('backs off repeated failures, notifies only once and resets the delay after a success', async () => {
    const phone = connect();
    const fail = () => store.projects.mockRejectedValueOnce(new Error('busy'));
    fail();
    fail();
    phone.start();
    await tick(2000);
    await tick(7999);
    expect(store.projects).toHaveBeenCalledTimes(2);
    expect(phone.frames()).toHaveLength(1);
    await tick(1);
    expect(phone.frames()[1]).toMatchObject({ type: 'snapshot' });
    fail();
    snapshot.refreshSnapshotNow();
    await tick(2000);
    expect(phone.frames().map(frame => frame.type)).toEqual(['error', 'snapshot', 'snapshot']);
  });

  it('holds a pending second tier behind disk failure backoff even on an explicit refresh', async () => {
    warmCache();
    const phone = connect('a', true);
    store.projects.mockRejectedValueOnce(new Error('disk'));
    phone.start();
    await tick();
    snapshot.refreshSnapshotNow();
    await tick(1999);
    expect(phone.frames().map(frame => frame.type)).toEqual(['snapshot:tier1']);
    expect(store.projects).toHaveBeenCalledOnce();
    await tick(1);
    expect(phone.frames()[1]).toMatchObject({ type: 'snapshot:tier2' });
  });

  it('leaves the next retry to a new arrival after the last client disconnects', async () => {
    store.projects.mockRejectedValueOnce(new Error('offline'));
    const phone = connect();
    phone.start();
    await tick();
    server.clients.clear();
    live.firstSnapshotWaiters.clear();
    await tick(2000);
    expect(store.projects).toHaveBeenCalledOnce();
    const next = connect();
    next.start();
    await tick();
    expect(next.frames()[0].type).toBe('snapshot');
  });

  it('limits retries for unavailable images and cancels outstanding retries on stop', async () => {
    connect();
    store.image.mockResolvedValue('busy');
    snapshot.refreshSnapshotNow();
    await tick(4 * 31_200);
    expect(store.image).toHaveBeenCalledTimes(4);
    store.image.mockResolvedValueOnce(null);
    snapshot.refreshSnapshotNow();
    await tick();
    snapshot.refreshSnapshotNow();
    await tick();
    expect(vi.getTimerCount()).toBe(1);
    snapshot.stopSnapshots();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('isolates a failed first send and never substitutes a newer encoder for an unknown version', async () => {
    const bad = connect('bad'), closed = connect('closed'), ok = connect('ok');
    snapshot.wsSnapshotVersions.set(bad.ws, 999);
    bad.start();
    closed.start();
    closed.close();
    ok.start();
    await tick();
    expect(bad.frames()).toEqual([]);
    expect(closed.frames()).toEqual([]);
    expect(ok.frames()).toMatchObject([{ type: 'snapshot' }]);
    expect(recordSnapshotFailure).toHaveBeenCalledWith('send_failed');
    expect(live.firstSnapshotWaiters.has(bad.ws)).toBe(true);
  });
});

function warmCache() {
  store.cachedProjects.mockReturnValue([project]);
  store.cachedAgents.mockReturnValue({ state: 'loaded', agents: [active, sleeping] });
}

describe('progressive delivery', () => {
  it('uses current rows to finish a memory tier, corrects stale policies and preserves intervening cursors', async () => {
    warmCache();
    const phone = connect('alice', true);
    store.policy.mockResolvedValue(new Map([['a', { enabled: true }]]));
    phone.start();
    const [one] = phone.frames();
    expect(one.payload.grantRequests).toEqual([]);
    expect(one.payload).not.toHaveProperty('iconRefs');
    expect(one.payload.tier2Hashes.groupProjects).toBe('');
    live.broadcastAndBuffer('pty:data', {});
    store.cachedAgents.mockReturnValue({ state: 'loaded', agents: [active, { ...sleeping, name: 'Now' }] });
    await tick();
    const [, , two, patch] = phone.frames();
    expect(two).toMatchObject({ type: 'snapshot:tier2', payload: {
      lastSeq: 0, snapshotId: one.payload.snapshotId, sleepingAgents: { p: [{ name: 'Now' }] }, iconRefs: { agents: { a: { version: 'v1' } } },
    } });
    expect(patch).toMatchObject({ type: 'agent:updated', seq: 2, payload: { agentId: 'a', agent: { orchestration: { enabled: true } } } });
    expect(live.wsDeliveredSeq.get(phone.ws)).toBe(2);
    expect(tier2Receipts.get(phone.ws)).toEqual({ written: false, sentAtSeq: 1 });
    phone.send.mock.calls[2][1]!(new Error('disconnected'));
    expect(tier2Receipts.get(phone.ws)?.written).toBe(false);
  });

  it.each(['revoked', 'removed', 'stopped'])('abandons tier two when %s during the read', async reason => {
    warmCache();
    const phone = connect('a', true);
    phone.start();
    expect(tier2Waiters.has(phone.ws)).toBe(true);
    if (reason === 'revoked') server.revoked.add(phone.ws);
    if (reason === 'removed') server.clients.delete(phone.ws);
    if (reason === 'stopped') snapshot.stopSnapshots();
    await tick();
    expect(phone.frames().map(f => f.type)).toEqual(['snapshot:tier1']);
    expect(phone.terminate).toHaveBeenCalledTimes(reason === 'revoked' ? 1 : 0);
    expect(tier2Waiters.size).toBe(0);
  });

  it('rejects a retired socket even when both tiers come from one disk read', async () => {
    const phone = connect('a', true);
    phone.start();
    server.revoked.add(phone.ws);
    await tick();
    expect(phone.terminate).toHaveBeenCalledOnce();
    expect(phone.frames()).toEqual([]);
  });

  it('waits for a build at least as recent as the memory tier', async () => {
    warmCache();
    snapshot.refreshSnapshotNow();
    snapshot.noteSnapshotChange();
    const phone = connect('a', true);
    phone.start();
    const next = deferred<typeof project[]>();
    store.projects.mockResolvedValueOnce([project]).mockReturnValueOnce(next.promise);
    await tick();
    expect(phone.frames().map(f => f.type)).toEqual(['snapshot:tier1']);
    expect(store.projects).toHaveBeenCalledTimes(2);
    next.resolve([project]);
    await tick();
    expect(phone.frames().map(f => f.type)).toEqual(['snapshot:tier1', 'snapshot:tier2']);
  });

  it('removes deleted rows even from a separately assembled second tier', async () => {
    warmCache();
    const phone = connect('a', true);
    phone.start();
    snapshot.fenceRemovedAgents({ projectId: 'p', agentIds: ['b'], removed: true });
    await tick();
    expect(phone.frames()[1].payload.sleepingAgents.p).toEqual([]);
    expect(live.phoneVisibleAgents.has(live.agentKey('p', 'b'))).toBe(false);
  });

  it('drops optional fields in order and reports original byte size without a false empty list', async () => {
    const phone = connect('a', true);
    const plugins = [{ id: 'big', name: '界'.repeat(3000), annexEnabled: false }];
    store.pluginList.mockReturnValue(plugins);
    phone.start();
    await tick();
    const two = phone.frames()[1];
    expect(two.payload.sleepingAgents.p[0].id).toBe('b');
    expect(two.payload).not.toHaveProperty('plugins');
    const { snapshotTruncated, ...rest } = two.payload;
    const original = { type: two.type, payload: { ...rest, plugins, bulletinDigests: {} } };
    expect(snapshotTruncated).toEqual({ version: 1, reason: 'frame_limit', omitted: ['bulletinDigests', 'plugins'],
      bytes: Buffer.byteLength(JSON.stringify(original)) });
    expect(Buffer.byteLength(phone.send.mock.calls[1][0])).toBeLessThanOrEqual(MOBILE_WS_FRAME_MAX_BYTES);
  });

  it('does not mark truncated sleepers as visible to phones', async () => {
    const phone = connect('a', true);
    store.agents.mockResolvedValue([active, { ...sleeping, name: 'x'.repeat(MOBILE_WS_FRAME_MAX_BYTES) }]);
    phone.start();
    await tick();
    const two = phone.frames()[1];
    expect(two.payload.snapshotTruncated.omitted.at(-1)).toBe('sleepingAgents');
    expect(two.payload).not.toHaveProperty('sleepingAgents');
    expect(live.phoneVisibleAgents).toEqual(new Set([live.agentKey('p', 'a')]));
  });

  it('holds an oversized baseline, lets a tiered phone through and rate-limits rechecks', async () => {
    const phone = connect();
    const bulky = [{ id: 'big', name: '界'.repeat(3000) }];
    store.pluginList.mockReturnValueOnce(bulky).mockReturnValueOnce(bulky);
    phone.start();
    await tick();
    expect(phone.frames()).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);
    const progressive = connect('b', true);
    progressive.start();
    await tick();
    expect(progressive.frames().map(f => f.type)).toEqual(['snapshot:tier1', 'snapshot:tier2']);
    expect(phone.frames()).toHaveLength(1);
    snapshot.refreshSnapshotNow();
    await tick(29_999);
    expect(store.projects).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(phone.frames()[1]).toMatchObject({ type: 'snapshot' });
    expect(store.projects).toHaveBeenCalledTimes(3);
  });

  it('falls back from an oversized tier one rather than sending a partial baseline', async () => {
    const phone = connect('a', true);
    store.agents.mockResolvedValue([{ ...active, name: '界'.repeat(3000) }]);
    phone.start();
    await tick();
    expect(phone.frames()).toEqual([{ type: 'error', payload: { message: 'snapshot_failed' } }]);
    expect(tier2Waiters.size).toBe(0);
    expect(live.wsSnapshotCursor.has(phone.ws)).toBe(false);
  });
});

describe('refresh and reconnect races', () => {
  it('projects grants separately even for clients using the same icon form', async () => {
    const alice = connect('alice'), bob = connect('bob'), legacy = connect('alice');
    for (const phone of [alice, bob]) snapshot.wsApprovalFeatures.set(phone.ws, ['review']);
    snapshot.refreshSnapshotNow();
    await tick();
    expect(alice.frames()).toMatchObject([{ payload: { grantRequests: [{ detail: 'sensitive' }] } }]);
    for (const peer of [bob, legacy]) expect(peer.frames()).toMatchObject([{ payload: { grantRequests: [] } }]);
  });

  it('does not publish a failed revision, and remembers a progressive client still owed a refresh', async () => {
    const phone = connect('a', true);
    const good = connect('b', true);
    snapshot.noteSnapshotChange();
    phone.send.mockImplementationOnce(() => { throw new Error('busy'); });
    await tick(200);
    expect(recordSnapshotFailure).toHaveBeenCalledWith('send_failed');
    expect(snapshot.snapshotPublishedRevision).toBe(0);
    expect(good.frames()).toHaveLength(1);
    // A patch can advance the cursor without repairing the failed catalog.
    live.wsSnapshotCursor.set(phone.ws, { seq: 1, revision: 1 });
    snapshot.refreshSnapshotNow();
    await tick();
    expect(good.frames()).toHaveLength(1);
    expect(phone.frames()).toHaveLength(2);
    expect(snapshot.snapshotPublishedRevision).toBe(1);
    expect(snapshot.refreshHasReader()).toBe(false);
  });

  it('reserves a fresh resume baseline for the follow-up build and rechecks pairing there', async () => {
    const good = connect('a'), revoked = connect('b');
    good.start(true);
    revoked.start(true);
    snapshot.noteSnapshotChange();
    server.revoked.add(revoked.ws);
    store.projects.mockResolvedValueOnce([project]).mockResolvedValueOnce([{ ...project, name: 'New' }]);
    await tick();
    expect(store.projects).toHaveBeenCalledTimes(2);
    expect(good.frames()).toMatchObject([{ payload: { projects: [{ name: 'New' }] } }]);
    expect(revoked.frames()).toEqual([]);
    expect(revoked.terminate).toHaveBeenCalledOnce();
  });

  it('counts output and progress as current but follows a real update change', async () => {
    const phone = connect();
    snapshot.refreshSnapshotNow();
    for (const type of ['network:updated', 'chat:event', 'pty:data', 'frame:omitted']) replay.pushEvent(type, {});
    store.update.mockReturnValue({ ...update, downloadProgress: 90 });
    replay.pushEvent(APP_UPDATE_CHANGED_EVENT, store.update());
    await tick(500);
    expect(phone.frames()).toMatchObject([{ payload: { lastSeq: 5, appUpdate: { downloadProgress: 90 } } }]);
    snapshot.refreshSnapshotNow();
    replay.pushEvent(APP_UPDATE_CHANGED_EVENT, { status: 'ready' });
    await tick();
    expect(phone.frames()[1].payload.lastSeq).toBe(5);
    snapshot.refreshSnapshotNow();
    await tick(500);
    expect(phone.frames().map(f => f.payload.lastSeq)).toEqual([5, 5, 6]);
  });

  it('treats an evicted replay window as a race', async () => {
    const phone = connect();
    snapshot.refreshSnapshotNow();
    replay.pushEvent('pty:data', {}, undefined, replay.MAX_BUFFER_BYTES);
    replay.pushEvent('pty:data', {});
    await tick(250);
    expect(phone.frames().map(f => f.payload.lastSeq)).toEqual([0, 2]);
  });

  it('merges changes during reads into one follow-up and only publishes a stable revision', async () => {
    connect();
    snapshot.noteSnapshotChange();
    snapshot.refreshSnapshotNow();
    snapshot.noteSnapshotChange();
    snapshot.noteSnapshotChange();
    replay.pushEvent('pty:data', {});
    await tick(199);
    expect(snapshot.snapshotPublishedRevision).toBe(0);
    expect(store.projects).toHaveBeenCalledOnce();
    await tick(1);
    expect(store.projects).toHaveBeenCalledTimes(2);
    expect(snapshot.snapshotPublishedRevision).toBe(3);
    expect(snapshot.snapshotDirtyThroughSeq).toBe(1);
    expect(snapshot.snapshotUnpatchedThroughSeq).toBe(1);
  });

  it.each(['resolve', 'reject'])('ignores a retired read on %s without unblocking or delaying the new one', async outcome => {
    const old = deferred<typeof project[]>(), current = deferred<typeof project[]>();
    store.projects.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    snapshot.refreshSnapshotNow();
    await tick();
    snapshot.stopSnapshots();
    const phone = connect('desktop');
    phone.start();
    if (outcome === 'reject') store.agents.mockRejectedValueOnce(new Error('retired'));
    old.resolve([project]);
    await tick();
    expect(phone.frames()).toEqual([]);
    expect(store.capture).not.toHaveBeenCalled();
    const late = connect();
    late.start();
    await tick();
    expect(late.frames()).toEqual([]);
    expect(store.projects).toHaveBeenCalledTimes(2);
    current.resolve([project]);
    await tick();
    expect(late.frames()).toMatchObject([{ type: 'snapshot' }]);
  });
});

describe('socket-specific observation leases', () => {
  it('keeps observations on the exact desktop socket with complete coverage', async () => {
    const a = connect('desktop'), b = connect('desktop'), phone = connect('phone');
    store.capture.mockImplementation(async id => ({
      state: { id }, audience: new Map((id === 'a' ? [a, b] : [a]).map(peer => [peer.ws, () => true])),
    }));
    snapshot.refreshSnapshotNow();
    await tick();
    expect(a.frames()[0].payload).toMatchObject({
      agentObservation: { states: { a: { id: 'a' }, b: { id: 'b' } } },
      terminalColors: expect.any(Object), canvasState: { p: { activeCanvasId: 'board' } },
    });
    for (const peer of [b, phone]) expect(peer.frames()[0].payload).not.toHaveProperty('agentObservation');
  });

  it.each([
    ['server replacement', () => { server.replacement = { clients: server.clients }; }],
    ['generation', () => { server.generation++; }],
    ['epoch', () => { server.mobileCommands.epoch = 'epoch-2'; }],
    ['TLS shutdown', () => { server.tls = null; }],
    ['socket reuse', () => server.same.mockReturnValue(false)],
    ['control loss', (ws: WebSocket) => server.revoked.add(ws)],
  ] as const)('invalidates prepared observations on %s', async (_, retire) => {
    const { ws } = connect('desktop');
    store.capture.mockResolvedValue({ state: {}, audience: new Map([[ws, () => true]]) });
    const built = assembleSnapshot(await snapshot.readSnapshotSources());
    await snapshot.prepareSnapshotObservations(built);
    const observation = built.observations!.get(ws)!;
    expect(observation.current()).toBe(true);
    retire(ws);
    expect(observation.current()).toBe(false);
  });

  it('checks even the last agent’s lease at send time and repairs a capture that raced an observation', async () => {
    const desktop = connect('desktop');
    let valid = true;
    store.capture.mockImplementation(async id => {
      if (id === 'b' && !valid) store.observationEpoch++;
      return { state: { id }, audience: new Map([[desktop.ws, () => id === 'a' || valid]]) };
    });
    snapshot.refreshSnapshotNow();
    replay.pushEvent('pty:data', {});
    valid = false;
    await tick();
    expect(desktop.frames()[0].payload).not.toHaveProperty('agentObservation');
    expect(desktop.frames()[0].payload.lastSeq).toBe(0);
    expect(live.phoneVisibleAgents.size).toBe(0);
    valid = true;
    await tick(250);
    expect(desktop.frames()[1].payload.agentObservation.states.b).toEqual({ id: 'b' });
  });

  it('does not send after shutdown or resurrect rows removed while observations were pending', async () => {
    const desktop = connect('desktop');
    const capture = deferred<null>();
    store.capture.mockReturnValue(capture.promise);
    snapshot.refreshSnapshotNow();
    await tick();
    expect(store.capture).toHaveBeenCalledTimes(2);
    snapshot.fenceRemovedAgents({ projectId: 'p', agentIds: ['a'], removed: true });
    capture.resolve(null);
    await tick();
    expect(desktop.frames()[0].payload.agents.p.map((r: typeof active) => r.id)).toEqual(['b']);
    const next = deferred<null>();
    store.capture.mockReturnValue(next.promise);
    snapshot.refreshSnapshotNow();
    await tick();
    snapshot.stopSnapshots();
    next.resolve(null);
    await tick();
    expect(desktop.frames()).toHaveLength(1);
  });

  it('attaches once to durable PTYs, publishes current state and refreshes after stale captures', async () => {
    const desktop = connect('desktop');
    const subscribe = vi.fn((_listener: () => void) => vi.fn());
    store.runtime.mockReturnValue({ kind: 'pty', onStateChange: subscribe });
    snapshot.observePtyAgent('a');
    snapshot.observePtyAgent('a');
    expect(subscribe).toHaveBeenCalledOnce();
    const notify = subscribe.mock.calls[0][0];
    const captured = { state: { running: true }, audience: new Map([[desktop.ws, () => true]]) };
    store.capture.mockResolvedValueOnce({ ...captured, current: () => true }).mockResolvedValueOnce({ ...captured, current: () => false });
    notify();
    await tick();
    expect(desktop.frames()).toMatchObject([{ type: 'agent:observation', payload: { agentId: 'a', state: captured.state } }]);
    notify();
    await tick();
    expect(store.revisions.get('a')).toBe(2);
    expect(desktop.frames()).toHaveLength(1);
    expect(snapshot.refreshDebounce.isPending()).toBe(true);
    store.durablePath.mockReturnValueOnce(undefined);
    snapshot.pushAgentObservation('hidden');
    expect(store.capture).toHaveBeenCalledTimes(2);
  });
});

describe('catalog changes and redaction', () => {
  it('fences removed rows, metadata and image data while preserving another project’s same-id agent', async () => {
    const inline = connect(), refs = connect('refs');
    live.wsIconRefs.add(refs.ws);
    const other = { id: 'q', path: '/q', name: 'Other' };
    store.projects.mockResolvedValue([project, other]);
    store.agents.mockImplementation(async path => path === '/p' ? [active, { ...active, id: 'gone' }] : [active]);
    store.running.mockReturnValue(true);
    snapshot.refreshSnapshotNow();
    snapshot.broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['a', 'gone'], removed: true });
    await tick();
    for (const peer of [inline, refs]) {
      const [frame] = peer.frames();
      expect(frame.payload.agents).toMatchObject({ p: [], q: [{ id: 'a' }] });
      expect(Object.keys(frame.payload.agentsMeta)).toEqual(['a']);
      expect(peer.send.mock.calls[0][0]).not.toContain('gone');
    }
    expect(inline.frames()[0].payload.agentIcons).toEqual({ a: 'inline-image' });
    expect(Object.keys(refs.frames()[0].payload.iconRefs.agents)).toEqual(['a']);
  });

  it('distinguishes an unloaded project from a removal and waits for a cold read', async () => {
    store.cachedProjects.mockReturnValue([project]);
    const phone = connect('a', true);
    phone.start();
    expect(phone.frames()).toEqual([]);
    expect(logFailure).not.toHaveBeenCalled(); // A cold cache is a normal miss.
    snapshot.fenceRemovedAgents({ projectPath: project.path, agentIds: ['a'] });
    await tick();
    expect(phone.frames()[0].payload.activeAgents.p).toMatchObject([{ id: 'a' }]);
  });

  it('reports a broken memory cache and still delivers both tiers from disk', async () => {
    const failure = new Error('cache unavailable');
    store.cachedProjects.mockImplementationOnce(() => { throw failure; });
    const phone = connect('a', true);
    phone.start();
    expect(logFailure).toHaveBeenCalledWith('core:annex', expect.any(String), failure);
    await tick();
    expect(phone.frames().map(frame => frame.type)).toEqual(['snapshot:tier1', 'snapshot:tier2']);
  });

  it('filters stale icon references from memory and forgets a removed identity even after reuse', async () => {
    const initial = connect();
    initial.start();
    await tick();
    warmCache();
    store.cachedAgents.mockReturnValue({ state: 'loaded', agents: [sleeping] });
    const missing = connect('missing', true);
    missing.start();
    expect(missing.frames()[0].payload.iconRefs.agents).toEqual({});
    snapshot.fenceRemovedAgents({ projectPath: project.path, agentIds: ['a'], removed: true });
    warmCache();
    const reused = connect('reused', true);
    reused.start();
    expect(reused.frames()[0].payload.iconRefs.agents).toEqual({});
    await tick();
  });

  it('invalidates cached image versions and board hashes even when the change had no connected readers', async () => {
    connect().start();
    await tick();
    server.clients.clear();
    snapshot.noteSnapshotChange();
    await tick(300);
    expect(store.projects).toHaveBeenCalledOnce();
    warmCache();
    const next = connect('next', true);
    next.start();
    const [one] = next.frames();
    expect(one.payload).not.toHaveProperty('iconRefs');
    expect(one.payload.tier2Hashes).toMatchObject({ groupProjects: '', bulletins: '' });
    await tick();
    expect(next.frames()[1].payload.iconRefs.agents.a.version).toBe('v1');
  });

  it('withdraws a never-seen patch before release without naming the hidden agent in a deletion', async () => {
    const phone = connect('a', true);
    live.holdFirstFrames(phone.ws);
    snapshot.broadcastAgentChange('p', 'a');
    await tick();
    const key = live.agentKey('p', 'a');
    expect(live.patchedAgents.get(key)).toBe(1);
    store.agents.mockResolvedValue([{ ...active, controllerHelper: true }]);
    snapshot.broadcastAgentChange('p', 'a');
    await tick();
    expect(live.withdrawnAgents.get(key)).toBe(1);
    expect(replay.getLastSeq()).toBe(1);
    live.releaseFrames(phone.ws);
    expect(phone.frames()).toEqual([{ type: 'seq:skipped', seq: 1 }]);
    expect(live.phoneVisibleAgents.has(key)).toBe(false);
  });

  it('keeps withdrawal fences through their oldest held patch even after replay eviction', () => {
    const phone = connect('a', true);
    live.holdFirstFrames(phone.ws);
    for (let i = 1; i <= 3; i++) replay.pushEvent('event', {}, undefined, replay.MAX_BUFFER_BYTES);
    live.handOffEntityPatch(phone.ws, 'agent:updated', { projectId: 'p', agentId: 'a' }, 2, {}, true);
    const key = live.agentKey('p', 'a');
    for (const map of [live.patchedAgents, live.withdrawnAgents]) {
      map.set('expired', 1);
      map.set(key, 2);
    }
    snapshot.prunePatchedAgents();
    for (const map of [live.patchedAgents, live.withdrawnAgents]) expect([...map]).toEqual([[key, 2]]);
    live.releaseFrames(phone.ws);
    expect(phone.frames()).toEqual([{ type: 'seq:skipped', seq: 2 }]);
    snapshot.prunePatchedAgents();
    expect(live.withdrawnAgents.size + live.patchedAgents.size).toBe(0);
  });

  it('prefers live rows, reports a known deletion once and refreshes only legacy readers', async () => {
    const phone = connect('a', true), legacy = connect();
    phone.start();
    await tick();
    store.cachedAgents.mockReturnValue({ state: 'loaded', agents: [{ ...active, name: 'Renamed' }] });
    snapshot.broadcastAgentChange('p', 'a');
    await tick();
    expect(phone.frames()[2]).toMatchObject({ type: 'agent:updated', payload: { agent: { name: 'Renamed' } } });
    store.cachedAgents.mockReturnValue({ state: 'loaded', agents: [] });
    snapshot.broadcastAgentChange('p', 'a');
    snapshot.broadcastAgentChange('p', 'a');
    await tick(200);
    expect(phone.frames().slice(3)).toMatchObject([{ type: 'agent:updated', payload: { agentId: 'a', deleted: true, agent: null } }]);
    expect(legacy.frames().map(f => f.type)).toEqual(['seq:skipped', 'seq:skipped', 'snapshot']);
    expect(snapshot.snapshotDirtyThroughSeq).toBe(2);
    expect(snapshot.snapshotUnpatchedThroughSeq).toBe(-1);
  });

  it('discards queued work from a retired generation and refreshes after a current patch failure', async () => {
    const phone = connect('a', true);
    const read = deferred<typeof active[]>();
    store.agents.mockReturnValueOnce(read.promise);
    snapshot.broadcastAgentChange('p', 'a');
    await tick();
    server.generation++;
    read.resolve([active]);
    await tick();
    expect(replay.getLastSeq()).toBe(0);
    store.agents.mockRejectedValueOnce(new Error('busy'));
    snapshot.broadcastAgentChange('p', 'a');
    await tick(200);
    expect(phone.frames()).toMatchObject([{ type: 'snapshot' }]);
    snapshot.broadcastAgentChange('dispatcher', 'd');
    await tick(200);
    expect(phone.frames().map(f => f.type)).toEqual(['snapshot', 'snapshot']);
  });

  it('orders project removal and addition before the new project’s visible agents', async () => {
    const phone = connect('a', true);
    phone.start();
    await tick();
    store.projects.mockResolvedValue([{ id: 'q', name: 'Other', path: '/q' }]);
    store.agents.mockResolvedValue([active, { id: 'hidden', controllerHelper: true }]);
    snapshot.noteProjectChange(true);
    await tick();
    const patches = phone.frames().slice(2);
    expect(patches).toMatchObject([
      { type: 'project:updated', payload: { projectId: 'p', deleted: true, project: null } },
      { type: 'project:updated', payload: { projectId: 'q', project: { repoKey: 'repo-q', pinned: false } } },
      { type: 'agent:updated', payload: { projectId: 'q', agentId: 'a' } },
    ]);
    expect(patches[1].payload.project).not.toHaveProperty('idle');
  });

  it('coalesces a pin notification with a list write and falls back for invisible or reordered changes', async () => {
    const phone = connect('a', true);
    const other = { id: 'q', name: 'Other', path: '/q' };
    store.projects.mockResolvedValue([project, other]);
    phone.start();
    await tick();
    snapshot.noteProjectChange(false);
    snapshot.noteProjectChange(true);
    await tick(200);
    expect(phone.frames().map(frame => frame.type)).toEqual(['snapshot:tier1', 'snapshot:tier2', 'snapshot']);
    store.projects.mockResolvedValue([other, project]);
    snapshot.noteProjectChange(false);
    await tick(200);
    expect(phone.frames()[3]).toMatchObject({ type: 'snapshot', payload: { projects: [{ id: 'q' }, { id: 'p' }] } });
  });
});
