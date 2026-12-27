/**
 * Phones that connect with `?progressive=1`: a cold snapshot in two tiers, and one
 * agent, project or network in place of a whole snapshot. No listener is bound:
 * sockets are driven in process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Keep first: registers the shared mocks before any other import loads.
import './__fixtures__/annex-server-parent-mocks';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import type { WebSocket } from 'ws';
import type { AnnexPeer } from '../../shared/types';
import { TEST_CONTROLLER } from './__fixtures__/annex-server-harness';
import { _testing, broadcastSnapshotRefresh, broadcastThemeChanged, start, stop } from './annex-server';
import * as activeTheme from './active-theme-store';
import { deleteAgent } from './agent-delete';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { freshSavedPairing } from './annex-pairing-incarnation';
import * as agentConfig from './agent-config';
import * as groupProjects from './group-project-registry';
import * as orchestrationPolicy from './orchestration-policy';
import * as membership from './annex-network-membership';
import * as peers from './annex-peers';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import * as projectStore from './project-store';
import * as ptyManager from './pty-manager';
import * as replay from './annex-event-replay';
import * as themeService from './theme-service';
import * as tls from './annex-tls';

vi.mock('./annex-listen', () => ({ listenPreferringPort: async () => 0 }));

type Frame = { type: string; seq?: number; payload?: Record<string, unknown> } & Record<string, unknown>;
type Agent = { id: string; name: string; color: string; createdAt: string; icon?: string; disposedAt?: string; controllerHelper?: unknown };

const PHONE = TEST_CONTROLLER.fingerprint;
const agent = (id: string, more: Partial<Agent> = {}): Agent => ({ id, name: id, color: 'indigo', createdAt: '2026-01-01', ...more });
const paired = new Map<string, AnnexPeer>();
let projects: Array<{ id: string; name: string; path: string; icon?: string }> = [];
let agents: Agent[] = [];
/** Whether the app has read the projects and agents already, as it has once its window is open. */
let loaded = true;

function pair(fingerprint: string, overrides: Partial<AnnexPeer> = {}): void {
  paired.set(fingerprint, freshSavedPairing({ ...TEST_CONTROLLER, fingerprint, kind: 'phone', ...overrides } as AnnexPeer));
}

beforeEach(() => {
  loaded = true;
  projects = [{ id: 'p', name: 'Project', path: '/test/project' }];
  agents = [agent('awake'), agent('asleep'), agent('gone', { disposedAt: '2026-01-02' }), agent('private', { controllerHelper: { fingerprint: 'x' } })];
  paired.clear();
  pair(PHONE);
  vi.mocked(tls.createTlsServerOptions).mockReturnValue({});
  vi.mocked(peers.getPeer).mockImplementation((fingerprint) => paired.get(fingerprint));
  // mockReset clears these shared fixture defaults before every test.
  vi.mocked(groupProjects.groupProjectRegistry.list).mockResolvedValue([]);
  vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
  vi.mocked(themeService.getSettings).mockReturnValue({ themeId: 'catppuccin-mocha' });
  vi.mocked(projectStore.list).mockImplementation(async () => structuredClone(projects));
  vi.mocked(projectStore.peekListedProjects).mockImplementation(() => (loaded ? structuredClone(projects) : undefined));
  vi.mocked(agentConfig.listDurable).mockImplementation((() => structuredClone(agents)) as never);
  vi.mocked(agentConfig.peekCachedDurableConfigs).mockImplementation((() => (loaded
    ? { state: 'loaded', agents: structuredClone(agents), current: () => true } : { state: 'unloaded', current: () => true })) as never);
  vi.mocked(ptyManager.isRunning).mockImplementation((id) => id === 'awake');
  replay.reset();
  start();
});

afterEach(() => {
  stop();
  vi.useRealTimers();
});

function socket(query: Record<string, string> = { progressive: '1' }, fingerprint = PHONE, kind: 'mobile' | 'desktop' = 'mobile') {
  const ws = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn((_data: string, written?: (err?: Error) => void) => { written?.(); }), ping: vi.fn(), close: vi.fn(), terminate: vi.fn() });
  const asSocket = ws as unknown as WebSocket;
  _testing.registerPeerSocket(asSocket, fingerprint, TEST_CONTROLLER.tlsCertificateFingerprint);
  _testing.wsClientKinds.set(asSocket, kind);
  _testing.configureMobileResume(asSocket, new URLSearchParams(query));
  _testing.wss!.clients.add(asSocket);
  const frames = () => ws.send.mock.calls.map(([data]) => JSON.parse(data) as Frame);
  return {
    ws, frames,
    types: () => frames().map((frame) => frame.type),
    /** All but the seqs it was told to pass over, such as the network's on a phone that isn't in one. */
    changes: () => frames().filter((frame) => frame.type !== 'seq:skipped'),
    of: (type: string) => frames().filter((frame) => frame.type === type),
    connect: () => { _testing.wss!.emit('connection', asSocket); },
    drop: () => { ws.readyState = 3; _testing.wss!.clients.delete(asSocket); ws.emit('close', 1006); },
  };
}
type Client = ReturnType<typeof socket>;

/** Connected, with everything it is owed: both tiers, or the one snapshot. */
async function settled(...args: Parameters<typeof socket>): Promise<Client> {
  const client = socket(...args);
  client.connect();
  const last = args[0] && !args[0].progressive ? 'snapshot' : 'snapshot:tier2';
  await vi.waitFor(() => expect(client.of(last)).toHaveLength(1));
  client.ws.send.mockClear();
  return client;
}

/** A build has been done, so a first snapshot can have all there is. */
async function warm(): Promise<void> {
  (await settled({})).drop();
}

/** Holds the next project read until released. */
function holdRead(): () => void {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(projectStore.list).mockImplementationOnce(async () => { const read = structuredClone(projects); await held; return read; });
  return release;
}

const projectsChanged = () => vi.mocked(projectStore.onProjectsChanged).mock.calls.at(-1)![0]();
const rowIds = (value: unknown) => Object.values(value as Record<string, Array<{ id: string }>>).flat().map((row) => row.id);

describe('paired phone chat colours', () => {
  const id = 'plugin:phone:rose';
  const colors = { base: '#ffffff', text: '#222222', accent: '#be5e77' };
  const sync = (emphasis?: unknown) => activeTheme.syncActiveTheme({ id, type: 'light', colors: { ...colors, emphasis } });

  beforeEach(() => {
    vi.mocked(themeService.getSettings).mockReturnValue({ themeId: id });
    sync('#a02461');
  });
  afterEach(() => activeTheme._reset());

  it('replaces the previous colour in both snapshot formats and live updates from legacy palettes', async () => {
    const plain = socket({});
    const progressive = socket();
    plain.connect();
    progressive.connect();
    await vi.waitFor(() => expect(progressive.of('snapshot:tier2')).toHaveLength(1));
    await vi.waitFor(() => expect(plain.of('snapshot')).toHaveLength(1));
    const first = plain.of('snapshot')[0].payload!;
    const second = progressive.of('snapshot:tier2')[0].payload!;
    expect(first.theme).toMatchObject({ ...colors, emphasis: '#a02461' });
    expect(second.theme).toEqual(first.theme);
    expect(first).not.toHaveProperty('terminalColors');
    expect(second).not.toHaveProperty('terminalColors');
    expect(progressive.of('snapshot:tier1')[0].payload).not.toHaveProperty('theme');
    // Model an older consumer that knows the original flat fields only.
    const { emphasis: _old, ...legacy } = first.theme as Record<string, unknown>;
    for (const missing of [undefined, '', 'plum', 42]) {
      sync(missing);
      broadcastThemeChanged();
      for (const client of [plain, progressive]) {
        const { terminalColors, emphasis, ...rest } = client.of('theme:changed').at(-1)!.payload!;
        expect(emphasis).toBe('#9a4c61');
        expect(rest).toEqual(legacy);
        expect(terminalColors).toMatchObject({ foreground: colors.text });
      }
    }
    const fresh = socket({});
    fresh.connect();
    await vi.waitFor(() => expect(fresh.of('snapshot')[0]?.payload?.theme).toEqual({ ...legacy, emphasis: '#9a4c61' }));
  });

  it('refreshes the palette when a phone missed a theme-only change while disconnected', async () => {
    const phone = await settled();
    const sinceSeq = String(replay.getLastSeq());
    phone.drop();
    sync();
    broadcastThemeChanged();
    const resumed = socket({ progressive: '1', epoch: _testing.mobileEpoch(), sinceSeq });
    resumed.connect();
    expect(resumed.frames()[0]).toMatchObject({ type: 'replay:gap', reason: 'unreplayable' });
    await vi.waitFor(() => expect(resumed.of('snapshot:tier2')[0]?.payload?.theme).toMatchObject({ ...colors, emphasis: '#9a4c61' }));
  });
});

describe('two-tier snapshot', () => {
  it('sends Tier 1 as it connects, before any read, and Tier 2 when the build is done', async () => {
    const release = holdRead();
    const client = socket();
    client.connect();
    // Nothing has been awaited yet.
    expect(client.types()).toEqual(['snapshot:tier1']);
    const tier1 = client.frames()[0].payload!;
    expect(tier1).toMatchObject({ tier: 1, epoch: _testing.mobileEpoch(), lastSeq: 0, protocolVersion: 2, agentCounts: { totalCount: 2, activeCount: 1, sleepingCount: 1 } });
    expect(rowIds(tier1.activeAgents)).toEqual(['awake']);
    expect(Object.keys(tier1.agentsMeta as object)).toEqual(['awake']);
    expect(Object.keys(tier1.tier2Hashes as object).sort()).toEqual(['bulletins', 'finishedQuickAgents', 'groupProjects', 'plugins', 'sleepingAgents']);
    for (const field of ['canvasState', 'appCanvasState', 'terminalColors', 'agents', 'plugins']) expect(tier1).not.toHaveProperty(field);

    release();
    await vi.waitFor(() => expect(client.of('snapshot:tier2')).toHaveLength(1));
    const tier2 = client.of('snapshot:tier2')[0].payload!;
    expect(tier2).toMatchObject({ tier: 2, snapshotId: tier1.snapshotId, lastSeq: tier1.lastSeq, plugins: [], groupProjects: [] });
    expect(rowIds(tier2.sleepingAgents)).toEqual(['asleep']);
    for (const field of ['canvasState', 'appCanvasState', 'terminalColors']) expect(tier2).not.toHaveProperty(field);
    expect(client.of('snapshot')).toEqual([]);
    // Neither a disposed helper nor another computer's is in either.
    expect(JSON.stringify(client.frames())).not.toMatch(/"(gone|private)"/);
  });

  it('gives any other client the one standard snapshot, with the same agents', async () => {
    const progressive = socket();
    const plain = socket({});
    pair('computer', { kind: 'desktop' });
    const computer = socket({ progressive: '1' }, 'computer', 'desktop');
    for (const client of [progressive, plain, computer]) client.connect();
    await vi.waitFor(() => expect(progressive.of('snapshot:tier2')).toHaveLength(1));
    await vi.waitFor(() => expect([plain, computer].map((client) => client.of('snapshot').length)).toEqual([1, 1]));
    expect(plain.types().filter((type) => type.startsWith('snapshot:'))).toEqual([]);
    expect(computer.types().filter((type) => type.startsWith('snapshot:'))).toEqual([]);
    const standard = plain.of('snapshot')[0].payload!;
    const [tier1, tier2] = ['snapshot:tier1', 'snapshot:tier2'].map((type) => progressive.of(type)[0].payload!);
    expect([...rowIds(tier1.activeAgents), ...rowIds(tier2.sleepingAgents)].sort()).toEqual(rowIds(standard.agents).sort());
  });

  it('sends both tiers from the build when nothing has been read yet', async () => {
    loaded = false;
    const client = socket();
    client.connect();
    expect(client.frames()).toEqual([]);
    await vi.waitFor(() => expect(client.changes().map((frame) => frame.type)).toEqual(['snapshot:tier1', 'snapshot:tier2']));
  });

  it('lists an agent that woke between the tiers', async () => {
    const release = holdRead();
    const client = socket();
    client.connect();
    vi.mocked(ptyManager.isRunning).mockReturnValue(true);
    release();
    await vi.waitFor(() => expect(client.of('snapshot:tier2')).toHaveLength(1));
    const { sleepingAgents } = client.of('snapshot:tier2')[0].payload!;
    expect((sleepingAgents as Record<string, Array<{ id: string; status: string }>>).p).toMatchObject([{ id: 'asleep', status: 'running' }]);
  });

  it.each([
    ['its device was removed', () => { paired.delete(PHONE); }],
    ['its device was paired again', () => { pair(PHONE); }],
  ])('keeps Tier 2 from a socket when %s after Tier 1', async (_name, change) => {
    const release = holdRead();
    const client = socket();
    client.connect();
    expect(client.types()).toEqual(['snapshot:tier1']);
    change();
    release();
    await vi.waitFor(() => expect(client.ws.terminate).toHaveBeenCalled());
    expect(client.of('snapshot:tier2')).toEqual([]);
  });

  it('sends nothing more to a socket that closed after Tier 1', async () => {
    const release = holdRead();
    const client = socket();
    client.connect();
    client.drop();
    const other = socket({});
    other.connect();
    release();
    await vi.waitFor(() => expect(other.of('snapshot')).toHaveLength(1));
    expect(client.types()).toEqual(['snapshot:tier1']);
  });

  it('starts over for a session that dropped between the tiers, rather than resume without the rest', async () => {
    await warm();
    const release = holdRead();
    const client = socket({ progressive: '1', sessionId: 'go:1' });
    client.connect();
    const { lastSeq } = client.frames()[0].payload!;
    client.drop();
    const resume = { progressive: '1', sessionId: 'go:1', epoch: _testing.mobileEpoch(), sinceSeq: String(lastSeq) };
    const again = socket(resume);
    again.connect();
    expect(again.frames()[0]).toMatchObject({ type: 'replay:gap', reason: 'unreplayable' });
    release();
    await vi.waitFor(() => expect(again.of('snapshot:tier2')).toHaveLength(1));
  });

  describe('a session that drops around Tier 2', () => {
    const query = (sinceSeq?: number) => ({ progressive: '1', sessionId: 'go:1', epoch: _testing.mobileEpoch(), ...(sinceSeq !== undefined && { sinceSeq: String(sinceSeq) }) });
    /** Reconnects from a cursor, and says whether it resumed or got both tiers again. */
    async function reconnect(sinceSeq?: number): Promise<'resumed' | 'cold'> {
      const back = socket(query(sinceSeq));
      back.connect();
      if (back.types().includes('resume:ok')) { back.drop(); return 'resumed'; }
      await vi.waitFor(() => expect(back.of('snapshot:tier2')).toHaveLength(1));
      expect(back.of('snapshot:tier1')).toHaveLength(1);
      back.drop();
      return 'cold';
    }
    /** One Tier 2 handed to the socket, whose write ends as `written` has it. */
    async function sentTier2(written: (done?: (err?: Error) => void) => void): Promise<Client> {
      const client = socket(query());
      client.ws.send.mockImplementation((_data, done) => { written(done); });
      client.connect();
      await vi.waitFor(() => expect(client.of('snapshot:tier2')).toHaveLength(1));
      return client;
    }
    beforeEach(warm);

    it.each([
      ['its write never finished', () => {}],
      ['its write failed', (done?: (err?: Error) => void) => done?.(new Error('write EPIPE'))],
    ])('gets both tiers again when %s, whatever its cursor', async (_name, written) => {
      const client = await sentTier2(written);
      const last = replay.pushEvent('agent:status', { agentId: 'awake', status: 'running' });
      client.drop();
      expect(await reconnect(last)).toBe('cold');
    });

    it('gets both tiers again until its cursor is past an event sent after Tier 2', async () => {
      const client = await sentTier2((done) => done?.());
      const { lastSeq } = client.of('snapshot:tier1')[0].payload as { lastSeq: number };
      client.drop();
      // Written out here, but it may have been lost on the way: the phone's cursor doesn't say otherwise.
      expect(await reconnect(lastSeq)).toBe('cold');
      // Something has happened since, but this phone's cursor doesn't show it got any of it.
      replay.pushEvent('agent:status', { agentId: 'awake', status: 'running' });
      expect(await reconnect(lastSeq)).toBe('cold');
    });

    it.each([
      ['another epoch', { epoch: 'another' }],
      ['a cursor past the last seq', { sinceSeq: '999999' }],
    ])('still gets both tiers after an offer that was refused: %s', async (_name, refused) => {
      const client = await sentTier2((done) => done?.());
      const { lastSeq } = client.of('snapshot:tier1')[0].payload as { lastSeq: number };
      const after = replay.pushEvent('agent:status', { agentId: 'awake', status: 'running' });
      client.drop();
      // Refused, and gone again before anything replaced what it was owed.
      loaded = false;
      const release = holdRead();
      const between = socket({ ...query(after), ...refused });
      between.connect();
      expect(between.types()).toEqual(['replay:gap']);
      between.drop();
      loaded = true;
      release();
      expect(await reconnect(lastSeq)).toBe('cold');
    });

    it.each([
      ['written', (done?: (err?: Error) => void) => done?.()],
      ['not written', () => {}],
    ])('is not taken to have a Tier 2 that was forgotten to make room: %s', async (name, written) => {
      const client = await sentTier2(written);
      const { lastSeq } = client.of('snapshot:tier1')[0].payload as { lastSeq: number };
      const after = replay.pushEvent('agent:status', { agentId: 'awake', status: 'running' });
      client.drop();
      // As many as are remembered at once.
      const others = Array.from({ length: 1000 }, (_, i) => {
        const other = socket({ progressive: '1', sessionId: `go:other-${i}` });
        other.ws.send.mockImplementation((_data, done) => { written(done); });
        other.connect();
        return other;
      });
      await vi.waitFor(() => expect(others.every((other) => other.ws.send.mock.calls.some(([data]) => data.includes('"snapshot:tier2"')))).toBe(true), { timeout: 4000 });
      for (const other of others) other.drop();
      // Written, and past it: that much a cursor still says for itself.
      expect(await reconnect(after)).toBe(name === 'written' ? 'resumed' : 'cold');
      expect(await reconnect(lastSeq)).toBe('cold');
    });

    it.each([
      ['its write is not confirmed', () => {}, true],
      ['its cursor is not past it', (done?: (err?: Error) => void) => done?.(), false],
    ])('still gets both tiers after its socket was parked and came back, while %s', async (_name, written, later) => {
      const client = await sentTier2(written);
      const say = (type: string, more: object = {}) => client.ws.emit('message', JSON.stringify({ type, payload: { sessionId: 'go:1', ...more } }));
      say('client:backgrounding');
      expect(client.of('lease:ack')).toHaveLength(1);
      // Tier 2's own seq, not the last one: the network's first event is on a timer, and can come after Tier 2.
      const { lastSeq } = client.of('snapshot:tier1')[0].payload as { lastSeq: number };
      const cursor = later ? replay.pushEvent('agent:status', { agentId: 'awake', status: 'running' }) : lastSeq;
      client.ws.send.mockClear();
      say('client:foreground', { sinceSeq: cursor });
      // The same socket, so what it was sent is still on its way: no need to send it all again.
      expect(client.changes().map((frame) => frame.type)).toEqual(['replay:start', 'replay:end']);
      client.drop();
      expect(await reconnect(cursor)).toBe('cold');
    });

    it('resumes once its cursor is past one', async () => {
      const client = await sentTier2((done) => done?.());
      const after = replay.pushEvent('agent:status', { agentId: 'awake', status: 'running' });
      client.drop();
      expect(await reconnect(after)).toBe('resumed');
      expect(await reconnect(after)).toBe('resumed');
    });
  });

  it('corrects an agent whose policy changed since the last build, which its Tier 1 came from', async () => {
    const policy = (maxHelpers: number) => async (_path: string, rows: Array<{ id: string }>) => new Map(rows.map((row) => [row.id, { maxHelpers }])) as never;
    const resolve = vi.spyOn(orchestrationPolicy, 'resolveOrchestrationPolicies').mockImplementation(policy(1) as never);
    await warm();
    resolve.mockImplementation(policy(2) as never);
    // Of no one agent, so no patch tells it.
    broadcastSnapshotRefresh();
    const client = socket();
    client.connect();
    const [row] = (client.of('snapshot:tier1')[0].payload!.activeAgents as Record<string, unknown[]>).p;
    await vi.waitFor(() => expect(client.of('agent:updated')).toHaveLength(1));
    expect(client.types().indexOf('agent:updated')).toBeGreaterThan(client.types().indexOf('snapshot:tier2'));
    const told = client.of('agent:updated')[0].payload as { agentId: string; agent: { orchestration: unknown } };
    expect(told.agentId).toBe('awake');
    expect(told.agent.orchestration).not.toEqual((row as { orchestration: unknown }).orchestration);
    expect(told.agent.orchestration).toMatchObject({ maxHelpers: 2 });
  });

  describe('too large for a frame', () => {
    const HUGE = 'x'.repeat(17 * 1024 * 1024);

    it('sends Tier 2 without what does not fit, and the next standard snapshot is not held back', async () => {
      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([{ id: 'big', name: HUGE, version: '1' }] as never);
      const client = await (async () => { const next = socket(); next.connect(); await vi.waitFor(() => expect(next.of('snapshot:tier2')).toHaveLength(1), { timeout: 5000 }); return next; })();
      const tier2 = client.of('snapshot:tier2')[0].payload!;
      expect(tier2).not.toHaveProperty('plugins');
      expect(tier2.snapshotTruncated).toMatchObject({ version: 1, reason: 'frame_limit', omitted: expect.arrayContaining(['plugins']) });
      expect(rowIds(tier2.sleepingAgents)).toEqual(['asleep']);

      vi.mocked(pluginManifestRegistry.listAllManifests).mockReturnValue([]);
      const plain = socket({});
      plain.connect();
      await vi.waitFor(() => expect(plain.of('snapshot')).toHaveLength(1));
      expect(plain.of('error')).toEqual([]);
    });

    it('completes a phone while the standard snapshot is too large to send', async () => {
      agents[1].name = HUGE;
      const plain = socket({});
      plain.connect();
      await vi.waitFor(() => expect(plain.of('error')).toMatchObject([{ payload: { message: 'snapshot_failed' } }]), { timeout: 5000 });
      const client = socket();
      client.connect();
      await vi.waitFor(() => expect(client.of('snapshot:tier2')).toHaveLength(1), { timeout: 5000 });
      expect(client.of('error')).toEqual([]);
      expect(client.of('snapshot:tier2')[0].payload!.snapshotTruncated).toMatchObject({ omitted: expect.arrayContaining(['sleepingAgents']) });
      // The others still wait as they did.
      const late = socket({});
      late.connect();
      expect(late.types()).toEqual(['error']);
    });
  });
});

describe('patches', () => {
  const patch = (projectId: string, agentId: string, more: object) => ({ patchVersion: 1, projectId, agentId, ...more });
  beforeEach(warm);

  it('sends one changed agent, not a snapshot, and replays it', async () => {
    const client = await settled();
    const builds = vi.mocked(groupProjects.groupProjectRegistry.list).mock.calls.length;
    const since = replay.getLastSeq();
    agents[1].name = 'renamed';
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['asleep'] });
    await vi.waitFor(() => expect(client.changes()).toHaveLength(1));
    expect(client.changes()[0]).toEqual({ type: 'agent:updated', seq: expect.any(Number),
      payload: patch('p', 'asleep', { deleted: false, agent: expect.objectContaining({ id: 'asleep', name: 'renamed', status: 'sleeping' }) }) });
    _testing.flushSnapshotRefresh();
    expect(vi.mocked(groupProjects.groupProjectRegistry.list).mock.calls).toHaveLength(builds);

    client.drop();
    const resumed = socket({ progressive: '1', epoch: _testing.mobileEpoch(), sinceSeq: String(since) });
    resumed.connect();
    expect(resumed.changes().map((frame) => frame.type)).toEqual(['resume:ok', 'replay:start', 'agent:updated', 'replay:end']);
    expect(resumed.changes()[2]).toEqual({ ...client.changes()[0], replayed: true });
  });

  it('finds the project by its path, too', async () => {
    const client = await settled();
    broadcastSnapshotRefresh({ projectPath: '/test/project', agentIds: ['asleep'] });
    await vi.waitFor(() => expect(client.changes().map((frame) => frame.type)).toEqual(['agent:updated']));
  });

  it('sends a whole snapshot when it cannot tell which project changed', async () => {
    const client = await settled();
    broadcastSnapshotRefresh({ projectPath: '/elsewhere', agentIds: ['asleep'] });
    await vi.waitFor(() => expect(client.changes().map((frame) => frame.type)).toEqual(['snapshot']), { timeout: 2000 });
  });

  it.each([
    ['deleted', () => { agents = agents.filter((entry) => entry.id !== 'asleep'); }],
    ['disposed', () => { agents[1].disposedAt = '2026-01-03'; }],
  ])('says once that an agent phones could see was removed: %s', async (_name, remove) => {
    const client = await settled();
    remove();
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['asleep'] });
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['asleep'] });
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['awake'] });
    await vi.waitFor(() => expect(client.changes()).toHaveLength(2));
    expect(client.changes().map((frame) => frame.payload)).toEqual([
      patch('p', 'asleep', { agent: null, deleted: true }), expect.objectContaining({ agentId: 'awake', deleted: false })]);
  });

  it.each(['gone', 'private', 'unknown'])('never names an agent phones could not see: %s', async (id) => {
    const client = await settled();
    const since = replay.getLastSeq();
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: [id] });
    agents = agents.filter((entry) => entry.id !== id);
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: [id] });
    // Patches go one at a time, so this one says the others are done.
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['awake'] });
    await vi.waitFor(() => expect(client.of('agent:updated')).toHaveLength(1));
    expect(JSON.stringify([client.frames(), replay.getEventsSince(since)])).not.toContain(`"${id}"`);
    expect(patchedSince(since)).toMatchObject([{ agentId: 'awake' }]);
  });

  /** The agents named by patches since a seq. Every seq has its event, so none was taken for nothing. */
  function patchedSince(since: number): Array<{ seq: number; agentId: unknown; deleted: unknown }> {
    const events = replay.getEventsSince(since)!;
    expect(events).toHaveLength(replay.getLastSeq() - since);
    return events.filter((event) => event.type === 'agent:updated').map(({ seq, payload }) => {
      const { agentId, deleted } = payload as { agentId: string; deleted: boolean };
      return { seq, agentId, deleted };
    });
  }

  /** `warm` listed every agent to a phone, so start as if none had been. */
  function restart(): void {
    stop();
    replay.reset();
    start();
  }

  it.each<[string, (client: Client) => Promise<unknown>]>([
    ['Tier 2', async () => {}],
    ['a patch', async (client) => {
      agents.push(agent('new'));
      broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['new'] });
      await vi.waitFor(() => expect(client.of('agent:updated')).toHaveLength(1));
    }],
    ['a first standard snapshot', async () => { agents.push(agent('new')); await settled({}); }],
    ['a refresh', async (client) => {
      agents.push(agent('new'));
      broadcastSnapshotRefresh();
      await vi.waitFor(() => expect(client.of('snapshot')).toHaveLength(1), { timeout: 2000 });
    }],
  ])('says an agent was removed when only %s had listed it', async (_name, list) => {
    restart();
    const client = await settled();
    await list(client);
    const id = agents.some((entry) => entry.id === 'new') ? 'new' : 'asleep';
    agents = agents.filter((entry) => entry.id !== id);
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: [id] });
    await vi.waitFor(() => expect(client.of('agent:updated').at(-1)?.payload).toEqual(patch('p', id, { agent: null, deleted: true })));
  });

  /** An image for each agent phones can see. */
  function giveIcons(): void {
    const icon = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-progressive-icon-')), 'icon.png');
    fs.writeFileSync(icon, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64'));
    vi.mocked(agentConfig.agentIconFilePath).mockResolvedValue(icon);
    for (const entry of agents.slice(0, 2)) entry.icon = 'icon.png';
  }
  function nextTier1Icons(): string[] {
    const next = socket();
    next.connect();
    return Object.keys((next.of('snapshot:tier1')[0].payload!.iconRefs as { agents: object }).agents);
  }

  it('leaves a removed agent’s icon out of the next Tier 1, which has the last build’s', async () => {
    giveIcons();
    restart();
    const client = await settled();
    agents = agents.filter((entry) => entry.id !== 'asleep');
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['asleep'] });
    await vi.waitFor(() => expect(client.of('agent:updated')).toHaveLength(1));
    expect(nextTier1Icons()).toEqual(['awake']);
  });

  it.each([
    ['its patch first', { patchFirst: true }],
    ['the build first', {}],
    ['the build first, with no agents loaded', { removed: true as const }],
  ])('leaves an agent phones had been sent out of a build it was removed during, but not an icon another project still has: %s', async (_name, { patchFirst, removed }: { patchFirst?: boolean; removed?: true }) => {
    projects.push({ id: 'q', name: 'Second', path: '/test/second' });
    agents.push(agent('both'));
    giveIcons();
    agents.at(-1)!.icon = 'icon.png';
    const inQ = [agent('both', { icon: 'icon.png' })];
    const rowsOf = (projectPath: string) => structuredClone(projectPath === '/test/second' ? inQ : agents);
    vi.mocked(agentConfig.listDurable).mockImplementation(((projectPath: string) => rowsOf(projectPath)) as never);
    vi.mocked(agentConfig.peekCachedDurableConfigs).mockImplementation(((projectPath: string) => (loaded
      ? { state: 'loaded', agents: rowsOf(projectPath), current: () => true } : { state: 'unloaded', current: () => true })) as never);
    restart();
    const client = await settled();

    const release = holdRead();
    const plain = socket({}), refs = socket({});
    _testing.wsIconRefs.add(refs.ws as unknown as WebSocket);
    for (const other of [plain, refs]) other.connect();
    let read!: () => void;
    const listed = new Promise<void>((resolve) => { read = resolve; });
    const before = structuredClone(agents);
    const reads = vi.mocked(agentConfig.listDurable).mock.calls.length;
    vi.mocked(agentConfig.listDurable).mockImplementationOnce((async () => { await listed; return before; }) as never);
    release();
    await vi.waitFor(() => expect(vi.mocked(agentConfig.listDurable).mock.calls.length).toBeGreaterThan(reads));
    agents = agents.filter((entry) => entry.id !== 'asleep' && entry.id !== 'both');
    loaded = !removed;
    // The patch's own first read. The build has had its read of the projects.
    const releasePatch = patchFirst ? () => {} : holdRead();
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['asleep', 'both'], removed });
    // Phones had both, so both removals are told.
    const told = () => vi.waitFor(() => expect(client.of('agent:updated').map(({ payload }) => [payload!.agentId, payload!.deleted])).toEqual([['asleep', true], ['both', true]]));
    if (patchFirst) await told();
    read();
    await vi.waitFor(() => expect([plain.of('snapshot').length, refs.of('snapshot').length]).toEqual([1, 1]));
    loaded = true;
    const icons = nextTier1Icons();
    if (!patchFirst) expect(client.of('agent:updated')).toEqual([]);
    releasePatch();
    await told();
    const [inline, byRef] = [plain, refs].map((other) => other.of('snapshot')[0].payload!);
    for (const { agents: rows } of [inline, byRef]) {
      expect(Object.entries(rows as Record<string, Array<{ id: string }>>).map(([id, list]) => [id, list.map((row) => row.id)])).toEqual([['p', ['awake']], ['q', ['both']]]);
    }
    expect(Object.keys(inline.agentIcons as object).sort()).toEqual(['awake', 'both']);
    expect(Object.keys((byRef.iconRefs as { agents: object }).agents).sort()).toEqual(['awake', 'both']);
    expect(icons.sort()).toEqual(['awake', 'both']);
  });

  describe('a removal that only a whole snapshot tells', () => {
    let inQ: Agent[];
    /** A phone's first snapshot waiting on a build that has read every agent, in both projects. */
    async function heldBuild(second = [agent('far')]) {
      projects.push({ id: 'q', name: 'Second', path: '/test/second' });
      agents = [agent('awake'), agent('asleep'), agent('helper')];
      inQ = second;
      giveIcons();
      for (const entry of [...agents, ...inQ]) entry.icon = 'icon.png';
      const rowsOf = (projectPath: string) => structuredClone(projectPath === '/test/second' ? inQ : agents);
      vi.mocked(agentConfig.listDurable).mockImplementation(((projectPath: string) => rowsOf(projectPath)) as never);
      vi.mocked(agentConfig.peekCachedDurableConfigs).mockImplementation(((projectPath: string) => (loaded
        ? { state: 'loaded', agents: rowsOf(projectPath), current: () => true } : { state: 'unloaded', current: () => true })) as never);
      restart();
      // The build's last read, so it already has the agents.
      let read!: () => void;
      const last = new Promise<never[]>((resolve) => { read = () => resolve([]); });
      const before = vi.mocked(groupProjects.groupProjectRegistry.list).mock.calls.length;
      vi.mocked(groupProjects.groupProjectRegistry.list).mockImplementationOnce(() => last);
      const plain = socket({}), refs = socket({});
      _testing.wsIconRefs.add(refs.ws as unknown as WebSocket);
      for (const client of [plain, refs]) client.connect();
      await vi.waitFor(() => expect(vi.mocked(groupProjects.groupProjectRegistry.list).mock.calls.length).toBeGreaterThan(before));
      return async (byProject = false) => {
        const ids = (rows: unknown) => (byProject
          ? Object.entries(rows as Record<string, Array<{ id: string }>>).flatMap(([id, list]) => list.map((row) => `${id}/${row.id}`)) : rowIds(rows as never));
        read();
        await vi.waitFor(() => expect([plain, refs].every((client) => client.of('snapshot').length > 0)).toBe(true));
        const [inline, byRef] = [plain, refs].map((client) => client.of('snapshot')[0].payload!);
        const listed = [ids(inline.agents), ids(byRef.agents), Object.keys(inline.agentIcons as object), Object.keys((byRef.iconRefs as { agents: object }).agents)];
        return listed.map((list) => list.sort());
      };
    }
    /** What the build lists, in rows and icons alike. */
    const everywhere = (...ids: string[]) => Array(4).fill(ids);

    async function deleteOverAnnex(body: object): Promise<string> {
      const res = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() };
      await _testing.handleDurableDeleteRoute({
        req: Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, complete: true }), res, url: '/api/v1/projects/p/agents/asleep/delete', method: 'POST',
        principal: { fingerprint: PHONE }, requireMtls: () => false, reauthorize: () => ({ ok: true, peer: paired.get(PHONE) }),
      } as never, ['', 'p', 'asleep'] as never);
      await vi.waitFor(() => expect(res.end).toHaveBeenCalled());
      expect(res.writeHead.mock.calls[0]?.[0], String(res.end.mock.calls[0]?.[0])).toBe(200);
      expect(deleteAgent).toHaveBeenCalledOnce();
      return String(res.end.mock.calls[0]?.[0]);
    }

    it.each([
      ['in a group', {}, undefined, ['awake', 'far', 'helper']],
      ['with its helpers, in any project', { helpers: 'dispose' }, { ok: true, message: '', helperIds: ['helper', 'far'], disposedAgents: [{ projectPath: '/test/project', agentId: 'helper' }, { projectPath: '/test/second', agentId: 'far' }] }, ['awake']],
      ['with its helpers kept', { helpers: 'keep' }, { ok: true, message: '', helperIds: ['helper', 'far'] }, ['awake', 'far', 'helper']],
    ])('leaves an agent deleted over Annex out of the running build, with no agents loaded: %s', async (_name, body, helpers, left) => {
      const finish = await heldBuild();
      loaded = false;
      vi.mocked(bindingManager.getAllBindings).mockReturnValue([{ agentId: 'asleep', targetKind: 'group-project' }] as never);
      vi.mocked(deleteAgent).mockResolvedValue({ ok: true, message: 'Deleted', deleted: true, helpers });
      await deleteOverAnnex({ mode: 'force', ...body });
      expect(await finish()).toEqual(everywhere(...left));
    });

    it('leaves its helpers out when the agent itself stayed', async () => {
      const finish = await heldBuild();
      loaded = false;
      vi.mocked(deleteAgent).mockResolvedValue({ ok: false, message: 'Not stopped', stopFailed: 'stop_failed', helpers: { ok: true, message: '', helperIds: ['helper'], disposedAgents: [{ projectPath: '/test/project', agentId: 'helper' }] } });
      await deleteOverAnnex({ mode: 'force', helpers: 'dispose' });
      expect(await finish()).toEqual(everywhere('asleep', 'awake', 'far'));
    });

    it.each([
      ['with the projects of the disposed ones, and no agents loaded', true],
      ['without them, by the agents loaded now', false],
    ])('keeps a live agent whose id a disposed helper in another project had: %s', async (_name, told) => {
      const finish = await heldBuild([agent('far'), agent('helper')]);
      loaded = !told;
      vi.mocked(deleteAgent).mockImplementation(async () => {
        agents = agents.filter(({ id }) => id === 'awake');
        const helpers = { ok: true, message: '', helperIds: ['helper'], ...(told && { disposedAgents: [{ projectPath: '/test/project', agentId: 'helper' }] }) };
        return { ok: true, message: 'Deleted', deleted: true, helpers };
      });
      const reply = JSON.parse(await deleteOverAnnex({ mode: 'force', helpers: 'dispose' }));
      expect(reply.helpers).toEqual({ ok: true, message: '', helperIds: ['helper'] }); // No local paths.
      const [rows, refRows, icons, refIcons] = await finish(true);
      expect([rows, refRows]).toEqual(Array(2).fill(['p/awake', 'q/far', 'q/helper']));
      expect([icons, refIcons]).toEqual(Array(2).fill(['awake', 'far', 'helper']));
    });
  });

  describe('an agent removed before any phone was sent it', () => {
    /** Removes it, and waits for a later patch, which says the removal has been dealt with. */
    async function remove(watcher: Client): Promise<void> {
      agents = agents.filter((entry) => entry.id !== 'asleep' && entry.id !== 'new');
      watcher.ws.send.mockClear();
      for (const id of ['asleep', 'new', 'awake']) broadcastSnapshotRefresh({ projectId: 'p', agentIds: [id] });
      await vi.waitFor(() => expect(watcher.of('agent:updated').some((frame) => frame.payload!.agentId === 'awake')).toBe(true));
    }
    /** Only Tier 1 has gone out, which counts the sleeping agent and doesn't list it. */
    async function tier1Only() {
      restart();
      const release = holdRead();
      const client = socket();
      client.connect();
      expect(client.types()).toEqual(['snapshot:tier1']);
      return { client, release };
    }

    it('is not named when Tier 1 left it out', async () => {
      const { client, release } = await tier1Only();
      const since = replay.getLastSeq();
      await remove(client);
      expect(patchedSince(since)).toMatchObject([{ agentId: 'awake', deleted: false }]);
      release();
      await vi.waitFor(() => expect(client.of('snapshot:tier2')).toHaveLength(1));
      expect(JSON.stringify(client.frames())).not.toContain('"asleep"');
    });

    it.each([
      ['its rows too', false],
      ['its icon only', true],
    ])('is not in what a build that had already read it sends: %s', async (_name, rowsLoaded) => {
      giveIcons();
      const { client, release } = await tier1Only();
      const plain = socket({});
      const refs = socket({});
      _testing.wsIconRefs.add(refs.ws as unknown as WebSocket);
      for (const other of [plain, refs]) other.connect();
      // Read before the removal, and not loaded, so the build has only what it read.
      let read!: () => void;
      const listed = new Promise<void>((resolve) => { read = resolve; });
      const before = structuredClone(agents);
      vi.mocked(agentConfig.listDurable).mockImplementationOnce((async () => { await listed; return before; }) as never);
      release();
      await vi.waitFor(() => expect(vi.mocked(agentConfig.listDurable).mock.calls.length).toBeGreaterThan(0));
      loaded = rowsLoaded;
      await remove(client);
      read();
      await vi.waitFor(() => expect([client.of('snapshot:tier2'), plain.of('snapshot'), refs.of('snapshot')].map((sent) => sent.length)).toEqual([1, 1, 1]));
      const [tier2, inline, byRef] = [client.of('snapshot:tier2'), plain.of('snapshot'), refs.of('snapshot')].map(([sent]) => sent.payload!);
      // The other agent's icon is there, so icons were read.
      expect(Object.keys(inline.agentIcons as object)).toEqual(['awake']);
      for (const { iconRefs } of [tier2, byRef]) expect(Object.keys((iconRefs as { agents: object }).agents)).toEqual(['awake']);
      expect(JSON.stringify([client.frames(), inline, byRef])).not.toContain('"asleep"');

      // Nor in the next Tier 1, which takes its icons from that build.
      loaded = true;
      expect(nextTier1Icons()).toEqual(['awake']);
    });

    it('is not in a patch that waited in the replay buffer', async () => {
      const { client, release } = await tier1Only();
      release();
      await vi.waitFor(() => expect(client.of('snapshot:tier2')).toHaveLength(1));
      const since = replay.getLastSeq();
      client.drop();
      agents.push(agent('new'));
      broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['new'] });
      await vi.waitFor(() => expect(patchedSince(since)).toHaveLength(1));
      agents = agents.filter((entry) => entry.id !== 'new');
      for (const id of ['new', 'awake']) broadcastSnapshotRefresh({ projectId: 'p', agentIds: [id] });
      await vi.waitFor(() => expect(patchedSince(since)).toHaveLength(2));
      const [added, still] = patchedSince(since);
      expect([added, still]).toMatchObject([{ agentId: 'new', deleted: false }, { agentId: 'awake', deleted: false }]);
      const back = socket({ progressive: '1', epoch: _testing.mobileEpoch(), sinceSeq: String(since) });
      back.connect();
      expect(back.of('seq:skipped')).toContainEqual({ type: 'seq:skipped', seq: added.seq, replayed: true });
      expect(back.of('agent:updated')).toMatchObject([{ seq: still.seq, payload: { agentId: 'awake' } }]);
      expect(JSON.stringify(back.frames())).not.toContain('"new"');
    });
  });

  describe('what it remembers of patches', () => {
    const key = (id: string) => JSON.stringify(['p', id]);
    const { patchedAgents, withdrawnAgents } = _testing;
    /** Fills the replay buffer, so that nothing from before is left in it. */
    const fillBuffer = () => { for (let i = 0; i < 10_000; i++) replay.pushEvent('agent:status', { agentId: 'awake', status: 'running' }); };
    /** Something to patch, after which what is no longer needed is forgotten. */
    async function patchAwake(): Promise<void> {
      const since = replay.getLastSeq();
      broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['awake'] });
      await vi.waitFor(() => expect(patchedSince(since)).toHaveLength(1));
    }
    async function addAndRemove(): Promise<void> {
      const since = replay.getLastSeq();
      agents.push(agent('new'));
      broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['new'] });
      await vi.waitFor(() => expect(patchedSince(since)).toHaveLength(1));
      agents = agents.filter((entry) => entry.id !== 'new');
      broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['new'] });
      await patchAwake();
    }

    it('forgets a withdrawn agent once the replay buffer has none of its patches', async () => {
      (await settled()).drop();
      await addAndRemove();
      expect([patchedAgents.has(key('new')), withdrawnAgents.has(key('new'))]).toEqual([true, true]);
      fillBuffer();
      await patchAwake();
      expect([...patchedAgents.keys()]).toEqual([key('awake')]);
      expect(withdrawnAgents.size).toBe(0);
    });

    it('remembers it for as long as a socket holds one', async () => {
      (await settled()).drop();
      loaded = false;
      const release = holdRead();
      const waiting = socket();
      waiting.connect();
      await addAndRemove();
      fillBuffer();
      await patchAwake();
      expect(withdrawnAgents.has(key('new'))).toBe(true);
      release();
      await vi.waitFor(() => expect(waiting.of('snapshot:tier2')).toHaveLength(1));
      expect(JSON.stringify(waiting.frames())).not.toContain('"new"');
      await patchAwake();
      expect(withdrawnAgents.size).toBe(0);
    });
  });

  it('keeps a removal for a phone that was away, though the agent’s other events go with it', async () => {
    const client = await settled();
    const since = replay.getLastSeq();
    agents = [agents[0]];
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['asleep'] });
    await vi.waitFor(() => expect(client.changes()).toHaveLength(1));
    replay.clearForAgent('asleep');
    const resumed = socket({ progressive: '1', epoch: _testing.mobileEpoch(), sinceSeq: String(since) });
    resumed.connect();
    expect(resumed.of('agent:updated')).toMatchObject([{ payload: { agentId: 'asleep', deleted: true }, replayed: true }]);
  });

  it('gives a phone without patches the snapshot, and only the seq of the patch', async () => {
    const plain = await settled({});
    const progressive = await settled();
    plain.ws.send.mockClear();
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['asleep'] });
    await vi.waitFor(() => expect(plain.of('snapshot')).toHaveLength(1), { timeout: 2000 });
    const [patched] = progressive.changes();
    expect(progressive.changes()).toMatchObject([{ type: 'agent:updated' }]);
    expect(plain.changes()).toMatchObject([{ type: 'snapshot' }]);
    expect(plain.of('seq:skipped').map((frame) => frame.seq)).toContain(patched.seq);
  });

  it('takes no seq while no phone uses patches', async () => {
    const plain = await settled({});
    const before = replay.getLastSeq();
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['asleep'] });
    await vi.waitFor(() => expect(plain.types()).toEqual(['snapshot']), { timeout: 2000 });
    expect(replay.getLastSeq()).toBe(before);
  });

  it('keeps patches from a device removed since it connected', async () => {
    const client = await settled();
    pair('other');
    const other = await settled({ progressive: '1' }, 'other');
    client.ws.send.mockClear();
    paired.delete(PHONE);
    broadcastSnapshotRefresh({ projectId: 'p', agentIds: ['asleep'] });
    await vi.waitFor(() => expect(other.of('agent:updated')).toHaveLength(1));
    expect(client.of('agent:updated')).toEqual([]);
  });

  it('is a gap after a change that only a snapshot tells', async () => {
    const client = await settled();
    const since = replay.getLastSeq();
    client.drop();
    broadcastSnapshotRefresh();
    const resumed = socket({ progressive: '1', epoch: _testing.mobileEpoch(), sinceSeq: String(since) });
    resumed.connect();
    expect(resumed.frames()[0]).toMatchObject({ type: 'replay:gap', reason: 'unreplayable' });
    await vi.waitFor(() => expect(resumed.of('snapshot:tier2')).toHaveLength(1));
  });

  it('tells a project’s edit, addition with its agents, and removal', async () => {
    const client = await settled();
    projects = [{ ...projects[0], name: 'Renamed' }, { id: 'q', name: 'Second', path: '/test/second' }];
    projectsChanged();
    await vi.waitFor(() => expect(client.changes()).toHaveLength(4));
    expect(client.changes().map(({ type, payload }) => [type, payload!.projectId, payload!.agentId, payload!.deleted])).toEqual([
      ['project:updated', 'p', undefined, false], ['project:updated', 'q', undefined, false],
      ['agent:updated', 'q', 'awake', false], ['agent:updated', 'q', 'asleep', false],
    ]);
    expect(client.changes()[0].payload!.project).toMatchObject({ id: 'p', name: 'Renamed' });

    client.ws.send.mockClear();
    projects = [projects[0]];
    projectsChanged();
    await vi.waitFor(() => expect(client.changes()).toHaveLength(1));
    expect(client.changes()[0]).toMatchObject({ type: 'project:updated', payload: { patchVersion: 1, projectId: 'q', project: null, deleted: true } });
  });

  it('sends a whole snapshot for a new project order', async () => {
    projects.push({ id: 'q', name: 'Second', path: '/test/second' });
    const client = await settled();
    projects.reverse();
    projectsChanged();
    await vi.waitFor(() => expect(client.changes().map((frame) => frame.type)).toEqual(['snapshot']), { timeout: 2000 });
  });
});

describe('network:updated', () => {
  const changed = () => vi.mocked(membership.onMembershipChanged).mock.calls.at(-1)![0]();
  const view = (name: string) => ({ members: [{ fingerprint: 'm', name }], removals: [] }) as never;

  it('gives each member phone its own network, and others only the seq', async () => {
    pair('member', { role: 'member', kind: 'phone' });
    const member = await settled({ progressive: '1' }, 'member');
    const outsider = await settled();
    member.ws.send.mockClear();
    const since = replay.getLastSeq();
    vi.mocked(membership.currentView).mockReturnValue(view('secret-name'));
    changed();
    await vi.waitFor(() => expect(member.of('network:updated')).toHaveLength(1));
    const live = member.of('network:updated')[0];
    expect(live).toMatchObject({ seq: since + 1, payload: { patchVersion: 1, revision: expect.stringMatching(/^[0-9a-f]{16}$/), summary: expect.any(Object) } });
    expect(outsider.frames()).toEqual([{ type: 'seq:skipped', seq: since + 1 }]);
    // The shared buffer says only that it changed.
    expect(JSON.stringify(replay.getEventsSince(since))).not.toContain('secret-name');
    expect(replay.getEventsSince(since)).toMatchObject([{ type: 'network:updated', payload: { patchVersion: 1 } }]);

    const query = { progressive: '1', epoch: _testing.mobileEpoch(), sinceSeq: String(since) };
    const back = socket(query, 'member');
    back.connect();
    expect(back.of('network:updated')).toMatchObject([{ seq: since + 1, replayed: true, payload: { summary: live.payload!.summary } }]);
    const outside = socket(query);
    outside.connect();
    expect(outside.of('network:updated')).toEqual([]);
    expect(outside.of('seq:skipped')).toEqual([{ type: 'seq:skipped', seq: since + 1, replayed: true }]);
  });

  describe('a frame held for the first snapshot', () => {
    /** A member phone waiting for its first snapshot, with a network change already held for it. */
    async function holding() {
      pair('member', { role: 'member', kind: 'phone' });
      pair('other', { role: 'member', kind: 'phone' });
      const other = await settled({ progressive: '1' }, 'other');
      loaded = false;
      const release = holdRead();
      const waiting = socket({ progressive: '1' }, 'member');
      waiting.connect();
      vi.mocked(membership.currentView).mockReturnValue(view('secret-name'));
      changed();
      await vi.waitFor(() => expect(other.of('network:updated')).toHaveLength(1));
      expect(waiting.of('network:updated')).toEqual([]);
      // `network:changed` has no seq, and was sent at once, while it was a member.
      waiting.ws.send.mockClear();
      return { waiting, release, seq: other.of('network:updated')[0].seq };
    }

    it('has the network for a phone still in it', async () => {
      const { waiting, release, seq } = await holding();
      release();
      await vi.waitFor(() => expect(waiting.of('network:updated')).toMatchObject([{ seq }]));
    });

    it('is only a seq for one that left the network while it was held', async () => {
      const { waiting, release, seq } = await holding();
      // Still paired, as the same device: only its membership ended.
      paired.get('member')!.role = 'controller' as never;
      release();
      await vi.waitFor(() => expect(waiting.of('snapshot:tier2')).toHaveLength(1));
      expect(waiting.of('network:updated')).toEqual([]);
      expect(waiting.of('seq:skipped')).toContainEqual({ type: 'seq:skipped', seq });
      expect(JSON.stringify(waiting.frames())).not.toContain('secret-name');
    });

    it.each(['before', 'as'])('never goes to one revoked %s it is let go', async (when) => {
      const { waiting, release } = await holding();
      if (when === 'before') paired.delete('member');
      // The first frame out is Tier 1; what was held follows in the same tick.
      else waiting.ws.send.mockImplementationOnce(() => { paired.delete('member'); });
      release();
      await vi.waitFor(() => expect(waiting.ws.terminate).toHaveBeenCalled());
      expect(waiting.types()).toEqual(when === 'before' ? [] : ['snapshot:tier1']);
      expect(JSON.stringify(waiting.frames())).not.toContain('secret-name');
    });
  });
});
