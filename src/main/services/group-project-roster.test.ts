import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupProject } from '../../shared/group-project-types';
import {
  GROUP_PROJECT_ROSTER_PATH, ROSTER_RESPONSE_MAX_BYTES, type RosterMember, type RosterPage,
} from '../../shared/group-project-roster';
import { groupProjectRoster as roster, ROSTER_CACHE_MAX_BYTES } from './group-project-roster';

const fx = vi.hoisted(() => ({
  host: {
    get: vi.fn(), isReplica: vi.fn(), selfMachine: vi.fn(), isNetworkMember: vi.fn(),
    getMembership: vi.fn(), inboxFor: vi.fn(), hostNameOf: vi.fn(),
  },
  describe: vi.fn(), partial: vi.fn(), roles: vi.fn(), local: vi.fn(), remote: vi.fn(),
  satellites: vi.fn(), groups: vi.fn(), changed: vi.fn(), stat: vi.fn(), read: vi.fn(), save: vi.fn(),
}));
vi.mock('./group-project-host', () => ({ groupProjectHost: fx.host }));
vi.mock('./group-project-membership', () => ({ describeMembership: fx.describe, hostInventoryPartial: fx.partial }));
vi.mock('./group-project-roles', () => ({ listGroupProjectRoles: fx.roles }));
vi.mock('./group-project-member-status', () => ({ localMemberObservation: fx.local, remoteMemberObservation: fx.remote }));
vi.mock('./annex-settings', () => ({ getSettings: () => ({ alias: 'Desk' }) }));
vi.mock('./project-links-store', () => ({ projectLinksStore: () => ({ groups: fx.groups }) }));
vi.mock('./annex-client', () => ({ getSatellites: fx.satellites }));
vi.mock('./group-change-signal', () => ({ markRosterChanged: fx.changed }));
vi.mock('./group-project-paths', () => ({ rosterCachePath: (id: string) => id }));
vi.mock('fs/promises', () => ({ stat: fx.stat }));
vi.mock('./group-project-json-file', () => ({ readJsonFile: fx.read, writeJsonFile: fx.save }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));

const { host } = fx;
const link = { isMember: vi.fn(), connected: vi.fn(), machineName: vi.fn(), post: vi.fn() };
const self = Array(16).fill('aa').join(':');
const peer = Array(16).fill('bb').join(':');
const other = Array(16).fill('cc').join(':');
const id = 'gp_work';
const now = Date.parse('2026-06-01T00:00:00Z');
const stamp = new Date(now).toISOString();
const ask = { v: 1, groupProjectId: id };
const member = (agentId = 'bot', machine = peer): RosterMember => ({
  agentId, machine, label: agentId, kind: 'durable', provenance: 'explicit', inventory: 'verified', lead: 'ask', admin: 'off',
});
const page = (changes: Partial<RosterPage> = {}): RosterPage => ({
  v: 1, roster: 1, groupProjectId: id, status: 'ok', host: { machine: peer }, seq: 7, generatedAt: stamp,
  members: [member()], etag: 'a'.repeat(64), hostInventory: 'complete', machines: [], copies: [],
  page: { offset: 0, total: 1 }, ...changes,
});
const reply = (body: unknown) => ({ status: 200, body });
const show = () => roster.describe(id);
let gp: GroupProject;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  gp = {
    id, name: 'Work', description: '', instructions: '', createdAt: stamp, metadata: {}, host: { machine: peer },
    seq: 7, scope: { level: 'project', projectId: 'local', reach: 'network' },
  };
  host.get.mockResolvedValue(gp);
  host.selfMachine.mockReturnValue(self);
  host.isReplica.mockImplementation(() => gp.host.machine !== self);
  host.hostNameOf.mockReturnValue('Studio');
  host.getMembership.mockResolvedValue({ explicit: [] });
  host.isNetworkMember.mockReturnValue(true);
  host.inboxFor.mockResolvedValue('inbox-work');
  fx.groups.mockReturnValue([]);
  fx.satellites.mockReturnValue([]);
  fx.roles.mockReturnValue([]);
  fx.describe.mockResolvedValue({ members: [] });
  fx.local.mockReturnValue({ status: 'awake', lastSeen: stamp });
  fx.remote.mockReturnValue({ status: 'unknown' });
  fx.stat.mockRejectedValue(Object.assign(new Error(), { code: 'ENOENT' }));
  link.isMember.mockReturnValue(true);
  link.connected.mockReturnValue(true);
  link.post.mockResolvedValue(reply(page()));
  roster.setLink(link);
});
afterEach(() => {
  roster._resetForTesting();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('roster authority', () => {
  it('does not disclose a host roster to a nonmember', async () => {
    gp.host.machine = self;
    host.isNetworkMember.mockReturnValue(false);
    expect(await roster.receive(peer, ask)).toEqual({ v: 1, status: 'not_found' });
    expect(fx.describe).not.toHaveBeenCalled();
  });

  it('keeps equal agent ids on different computers distinct and never uses local roles on a copy', async () => {
    link.post.mockResolvedValue(reply(page({
      members: [member(), member('bot', self)], page: { offset: 0, total: 2 },
    })));
    expect(await show()).toMatchObject({
      source: 'live', complete: true, members: [
        { key: `bot@${peer}`, thisComputer: false, machineLabel: 'Studio', lead: 'ask' },
        { key: `bot@${self}`, thisComputer: true, machineLabel: 'This computer' },
      ],
    });
    expect(link.post).toHaveBeenCalledExactlyOnceWith(peer, GROUP_PROJECT_ROSTER_PATH, { ...ask, limit: 200, offset: 0 },
      { maxResponseBytes: ROSTER_RESPONSE_MAX_BYTES });
    expect(fx.roles).not.toHaveBeenCalled();
    expect(fx.describe).not.toHaveBeenCalled();
  });

  it('labels even a recent saved roster incomplete while offline', async () => {
    expect(await show()).toMatchObject({ source: 'live', complete: true });
    link.connected.mockReturnValue(false);
    expect(await show()).toMatchObject({ source: 'cache', stale: 'offline', complete: false, fetchedAt: stamp });
    expect(link.post).toHaveBeenCalledTimes(1);
  });
});

describe('serving a host roster', () => {
  beforeEach(() => { gp.host.machine = self; });
  const local = { machine: self, projectId: 'local' };
  const remote = { machine: peer, projectId: 'remote' };
  const bot = { agentId: 'bot', name: 'Same', kind: 'durable', via: 'auto' };

  it('resolves roles, observations and automatic provenance by machine even for identical labels', async () => {
    const address = `bot@${peer}`;
    const seen = { agentId: 'bot', runtimeStatus: 'busy', lastSeen: stamp };
    fx.groups.mockReturnValue([[local, remote]]);
    fx.satellites.mockReturnValue([{
      fingerprint: peer.toUpperCase(), alias: 'Studio', state: 'connected',
      snapshot: {
        projects: [{ id: 'remote', name: 'Remote' }], agents: { remote: [{ id: 'bot', name: 'Same' }] },
        groupProjectMembers: { [id]: [{ agentId: 'wrong' }, seen] },
      },
    }, { fingerprint: other, alias: 'Unused' }]);
    fx.remote.mockReturnValue({ status: 'busy', lastSeen: stamp });
    host.getMembership.mockResolvedValue({ explicit: [{ address, autoProject: remote }] });
    fx.describe.mockResolvedValue({ members: [
      { ...bot, agentId: address, via: 'explicit', projectName: '  Remote\nProject ' },
      { ...bot, agentId: 'zed' }, bot,
    ] });
    fx.roles.mockReturnValue([
      { agentId: 'bot', lead: 'allow', admin: 'unexpected' }, { agentId: address, lead: 'off', admin: 'ask' },
    ]);
    const result = await show();
    expect(result).toMatchObject({
      source: 'host', complete: true, copies: [{ machine: peer, state: 'verified', thisComputer: false }],
      members: [
        { key: `bot@${self}`, status: 'awake', provenance: 'auto', lead: 'allow', admin: 'off' },
        { key: `zed@${self}`, lead: 'off', admin: 'off' },
        { key: address, status: 'busy', machineLabel: 'Studio', projectLabel: 'Remote Project', provenance: 'linked',
          inventory: 'verified', lead: 'off', admin: 'ask', inbox: 'inbox-work' },
      ],
    });
    expect(fx.remote).toHaveBeenCalledExactlyOnceWith(seen);
    expect(host.inboxFor).toHaveBeenCalledWith(id, 'Same', address);
    expect(link.post).not.toHaveBeenCalled();
    const served = await roster.receive(peer, { ...ask, offset: 1, limit: 1 });
    expect(served).toMatchObject({
      page: { offset: 1, total: 3 }, members: [{ agentId: 'zed' }],
      machines: [{ machine: peer, label: 'Studio' }, { machine: self, label: 'Desk' }],
    });
  });

  it.each([
    ['disconnected', true, [], 'offline'], ['connected', false, [], 'offline'],
    ['connected', true, ['projects'], 'truncated'], ['connected', true, ['agents'], 'truncated'],
    ['connected', true, [], 'unknown'],
  ] as const)('retains unverified members when %s, paired=%s, omitted=%j', async (state, paired, omitted, expected) => {
    fx.groups.mockReturnValue([[local, remote]]);
    fx.satellites.mockReturnValue([{
      fingerprint: peer, state, snapshot: { snapshotTruncated: { omitted }, projects: [], agents: {} },
    }]);
    host.isNetworkMember.mockReturnValue(paired);
    fx.describe.mockResolvedValue({ members: [{ ...bot, name: '\n ', agentId: `bot@${peer}`, via: 'explicit' }] });
    expect(await show()).toMatchObject({
      complete: false, copies: [{ state: expected }],
      members: [{ agentId: 'bot', label: 'bot', inventory: 'unknown', provenance: 'explicit' }],
    });
  });

  it('reports a partial host inventory and flags only copies beyond the page cap', async () => {
    fx.partial.mockResolvedValue(true);
    const copies = Array.from({ length: 33 }, (_, i) => ({ machine: Array(16).fill(i.toString(16).padStart(2, '0')).join(':'), projectId: 'p' }));
    fx.groups.mockReturnValue([[local, ...copies.slice(0, 32)]]);
    expect(await show()).toMatchObject({ copiesCut: false, hostInventory: 'partial', complete: false });
    fx.groups.mockReturnValue([[local, ...copies]]);
    expect(await show()).toMatchObject({ copiesCut: true, copies: copies.slice(0, 32).map(({ machine }) => ({ machine })) });
  });

  it.each(['identity', 'lookup', 'replica', 'local'])('does not disclose why a roster is inaccessible (%s)', async missing => {
    if (missing === 'identity') host.selfMachine.mockReturnValue(null);
    if (missing === 'lookup') host.get.mockRejectedValue(new Error('registry'));
    if (missing === 'replica') gp.host.machine = other;
    if (missing === 'local') gp.scope.reach = 'local';
    expect(await roster.receive(peer, ask)).toEqual({ v: 1, status: 'not_found' });
    expect(fx.describe).not.toHaveBeenCalled();
  });

  it('limits pages by authenticated fingerprint and releases the window exactly at a minute', async () => {
    host.isNetworkMember.mockReturnValue(false);
    for (let i = 0; i < 25; i++) expect((await roster.receive(peer, ask)).status).toBe('not_found');
    expect((await roster.receive(peer.toUpperCase(), ask)).status).toBe('busy');
    expect((await roster.receive(other, ask)).status).toBe('not_found');
    vi.setSystemTime(now + 60_000);
    expect((await roster.receive(peer, ask)).status).toBe('not_found');
  });

  it('notifies readers of displayed changes, ignoring runtime churn, unseen groups and repeat removals', async () => {
    fx.describe.mockResolvedValue({ members: [bot] });
    await roster.receive(peer, ask);
    fx.local.mockReturnValue({ status: 'busy', lastSeen: new Date(now + 1).toISOString() });
    await roster.receive(peer, ask);
    expect(fx.changed).not.toHaveBeenCalled();
    expect(await roster.changedForReaders([id, 'unread'])).toEqual([]);
    fx.roles.mockReturnValue([{ agentId: 'bot', lead: 'allow' }]);
    await roster.receive(peer, ask);
    expect(fx.changed).toHaveBeenCalledExactlyOnceWith([id]);
    expect(await roster.changedForReaders(null)).toEqual([id]);
    expect(await roster.changedForReaders(null)).toEqual([]);
    host.get.mockRejectedValueOnce(new Error('registry error'));
    expect(await roster.changedForReaders(null)).toEqual([id]);
    host.get.mockResolvedValue(null);
    expect(await roster.changedForReaders(null)).toEqual([id]);
    expect(await roster.changedForReaders(null)).toEqual([]);
  });
});

describe('replica paging', () => {
  const first = page({ members: [member('old')], page: { offset: 0, total: 2 } });
  it.each(['etag', 'seq', 'total'])('discards the entire prefix after a %s change and starts from zero', async field => {
    const last = page({
      etag: field === 'etag' ? 'b'.repeat(64) : first.etag, seq: field === 'seq' ? 8 : 7,
      page: { offset: 1, total: field === 'total' ? 1 : 2 },
    });
    link.post.mockResolvedValueOnce(reply(first)).mockResolvedValueOnce(reply(last));
    expect(await show()).toMatchObject({ source: 'live', members: [{ agentId: 'bot' }], complete: true });
    expect(link.post.mock.calls.map(([, , req]) => req.offset)).toEqual([0, 1, 0]);
    expect(fx.save).toHaveBeenCalledTimes(1);
  });

  it('gives up after three unstable reads without saving a mixed roster', async () => {
    link.post.mockImplementation(async (_peer, _path, { offset }) =>
      reply(offset ? page({ seq: 8, page: { offset, total: 2 } }) : first));
    expect(await show()).toMatchObject({ status: 'unavailable', reason: 'failed' });
    expect(link.post).toHaveBeenCalledTimes(6);
    expect(fx.save).not.toHaveBeenCalled();
  });

  it('deduplicates case-normalized identities across pages without replacing the first role', async () => {
    link.post.mockResolvedValueOnce(reply(first)).mockResolvedValueOnce(reply(page({
      members: [{ ...member('old', peer.toUpperCase()), admin: 'allow' }], page: { offset: 1, total: 2 },
    })));
    expect(await show()).toMatchObject({ members: [{ agentId: 'old', admin: 'off' }], truncated: true, complete: false });
  });

  it('stops on an empty page even when the advertised total is larger', async () => {
    link.post.mockResolvedValueOnce(reply(page({ members: [] })));
    expect(await show()).toMatchObject({ members: [], truncated: true, complete: false });
    expect(link.post).toHaveBeenCalledTimes(1);
  });

  it('caps a large roster at 1000 members without requesting an extra page', async () => {
    link.post.mockImplementation(async (_peer, _path, { offset }) => reply(page({
      members: Array.from({ length: 200 }, (_, i) => member(`a${i + offset}`)), page: { offset, total: 1001 },
    })));
    const view = await show();
    expect(view).toMatchObject({ source: 'live', truncated: true, complete: false });
    if (view.status === 'available') expect(view.members).toHaveLength(1000);
    expect(link.post.mock.calls.map(([, , req]) => req.offset)).toEqual([0, 200, 400, 600, 800]);
  });

  it.each([
    ['wrong machine', reply(page({ host: { machine: other } }))],
    ['wrong project', reply(page({ groupProjectId: 'gp_other' }))],
    ['wrong offset', reply(page({ page: { offset: 1, total: 1 } }))],
    ['error response', { status: 500, body: page() }],
    ['invalid role', reply({ ...page(), members: [{ ...member(), lead: 'super' }] })],
  ] as const)('never publishes or saves a page with %s', async (_case, response) => {
    link.post.mockResolvedValue(response);
    expect(await show()).toMatchObject({ status: 'unavailable', reason: 'failed' });
    expect(fx.save).not.toHaveBeenCalled();
  });

  it.each([
    page({ copiesCut: true }), page({ hostInventory: 'partial' }),
    page({ copies: [{ machine: self, label: 'Desk', state: 'offline' }] }),
    page({ members: [{ ...member(), inventory: 'unknown' }] }),
  ])('does not claim completeness when inventory evidence is missing (case %#)', async body => {
    link.post.mockResolvedValue(reply(body));
    expect(await show()).toMatchObject({ source: 'live', complete: false, truncated: false });
  });
});

describe('replica freshness and storage', () => {
  it('ignores board-only sequence increases but refetches exactly at the freshness deadline', async () => {
    await show();
    gp.seq++;
    vi.setSystemTime(now + 14_999);
    const cached = await show();
    expect(cached).toMatchObject({ source: 'cache', complete: true });
    expect(cached).not.toHaveProperty('stale');
    vi.setSystemTime(now + 15_000);
    expect(await show()).toMatchObject({ source: 'live' });
    expect(link.post).toHaveBeenCalledTimes(2);
  });

  it('marks changed membership stale only after a sequence advance and throttles refetches for three seconds', async () => {
    await show();
    host.getMembership.mockResolvedValue({ explicit: [{ address: 'new' }] });
    vi.setSystemTime(now + 2_999);
    expect(await show()).toMatchObject({ source: 'cache', complete: true });
    gp.seq++;
    expect(await show()).toMatchObject({ source: 'cache', stale: 'changed', complete: false });
    vi.setSystemTime(now + 3_000);
    link.post.mockResolvedValueOnce(reply({ v: 1, status: 'busy' }));
    expect(await show()).toMatchObject({ source: 'cache', stale: 'changed', complete: false });
    expect(link.post).toHaveBeenCalledTimes(2);
    host.getMembership.mockRejectedValueOnce(new Error('unreadable'));
    expect(await show()).toMatchObject({ source: 'live' });
  });

  it('does not trust a future cache timestamp after a clock rollback', async () => {
    await show();
    vi.setSystemTime(now - 1);
    link.post.mockRejectedValueOnce(new Error('offline'));
    expect(await show()).toMatchObject({ source: 'cache', stale: 'failed', complete: false });
    expect(link.post).toHaveBeenCalledTimes(2);
  });

  it('shares reads but starts another for a caller arriving after a host change mid-flight', async () => {
    let release: (value: ReturnType<typeof reply>) => void;
    const blocked = new Promise<ReturnType<typeof reply>>(resolve => { release = resolve; });
    let started: () => void;
    const sent = new Promise<void>(resolve => { started = resolve; });
    link.post.mockImplementationOnce(() => { started(); return blocked; });
    const first = show();
    const concurrent = show();
    await sent;
    roster.hostChanged(peer.toUpperCase(), [id]);
    const subsequent = show();
    release(reply(page({ members: [member('old')] })));
    const [a, b, c] = await Promise.all([first, concurrent, subsequent]);
    expect(a).toMatchObject({ members: [{ agentId: 'old' }] });
    expect(b).toEqual(a);
    expect(c).toMatchObject({ source: 'live', members: [{ agentId: 'bot' }] });
    expect(await show()).toMatchObject({ source: 'cache', complete: true });
    expect(link.post).toHaveBeenCalledTimes(2);
  });

  it('invalidates only rosters named by this host, including a host-wide notice', async () => {
    await show();
    roster.hostChanged(other, [id]);
    roster.hostChanged(peer, ['other']);
    expect(await show()).toMatchObject({ source: 'cache' });
    roster.hostChanged(peer, null);
    expect(await show()).toMatchObject({ source: 'live' });
    expect(await show()).toMatchObject({ source: 'cache' });
    expect(link.post).toHaveBeenCalledTimes(2);
  });

  it('honors a host 404 for one minute, then probes again', async () => {
    link.post.mockResolvedValueOnce({ status: 404 });
    expect(await show()).toMatchObject({ status: 'unavailable', reason: 'unsupported' });
    vi.setSystemTime(now + 59_999);
    expect(await show()).toMatchObject({ status: 'unavailable', reason: 'unsupported' });
    vi.setSystemTime(now + 60_000);
    expect(await show()).toMatchObject({ source: 'live' });
    expect(link.post).toHaveBeenCalledTimes(2);
  });

  it('does not fall back to a saved roster on explicit host refusal or a host change', async () => {
    await show();
    roster.hostChanged(peer, [id]);
    link.post.mockResolvedValueOnce(reply({ v: 1, status: 'not_found' }));
    expect(await show()).toMatchObject({ status: 'unavailable', reason: 'not_found' });
    gp.host.machine = other;
    link.connected.mockReturnValue(false);
    expect(await show()).toMatchObject({ status: 'unavailable', reason: 'offline' });
  });

  it.each(['not_network', 'host_removed', 'offline'])('does not contact a host when %s', async reason => {
    if (reason === 'not_network') gp.scope.reach = 'local';
    if (reason === 'host_removed') gp.network = { role: 'replica', state: 'host-removed', waitingWrites: 0, refusals: [] };
    if (reason === 'offline') link.isMember.mockReturnValue(false);
    expect(await show()).toMatchObject({ status: 'unavailable', reason });
    expect(link.post).not.toHaveBeenCalled();
  });

  const saved = { version: 1, fetchedAt: stamp, truncated: false, page: page() };
  function disk(value: unknown, size = 512) {
    fx.stat.mockResolvedValue({ size });
    fx.read.mockImplementation(async (_file, _missing, validate) => validate(value));
    link.connected.mockReturnValue(false);
  }

  it.each([
    { version: 2 }, { fetchedAt: 'not a date' }, { truncated: 'no' },
    { page: page({ host: { machine: other } }) }, { page: page({ groupProjectId: 'other' }) },
    { page: { v: 1, status: 'busy' } },
  ])('validates saved data as strictly as a wire answer (case %#)', async invalid => {
    disk({ ...saved, ...invalid });
    expect(await show()).toMatchObject({ status: 'unavailable', reason: 'offline' });
    expect(fx.save).not.toHaveBeenCalled();
  });

  it('bounds disk reads before parsing and accepts the exact maximum', async () => {
    disk(saved, ROSTER_CACHE_MAX_BYTES + 1);
    expect(await show()).toMatchObject({ status: 'unavailable', reason: 'offline' });
    expect(fx.read).not.toHaveBeenCalled();
    disk(saved, ROSTER_CACHE_MAX_BYTES);
    expect(await show()).toMatchObject({ source: 'cache', stale: 'offline', complete: false, members: [{ key: `bot@${peer}` }] });
  });

  it('does not recreate a copy that disappeared while the request was in flight', async () => {
    host.get.mockResolvedValueOnce(gp).mockResolvedValueOnce(null);
    expect(await show()).toMatchObject({ source: 'live' });
    expect(fx.save).not.toHaveBeenCalled();
  });

  it('does not write replica state over a newly promoted host', async () => {
    host.isReplica.mockReturnValueOnce(true).mockReturnValueOnce(false);
    await show();
    expect(fx.save).not.toHaveBeenCalled();
  });

  it('retains a successful read in memory when persistence fails', async () => {
    fx.save.mockRejectedValueOnce(new Error('disk full'));
    expect(await show()).toMatchObject({ source: 'live' });
    expect(fx.save).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining(saved), { createDir: false, compact: true });
    expect(await show()).toMatchObject({ source: 'cache', complete: true });
    expect(link.post).toHaveBeenCalledTimes(1);
  });
});
