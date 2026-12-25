import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_PROJECT_CHANGED_PATH, GROUP_PROJECT_CREATE_CAPABILITIES_PATH, GROUP_PROJECT_SYNC_PATH, GROUP_PROJECT_WRITE_PATH,
} from '../../shared/group-project-network';
import type { GroupProjectNetworkLink } from './group-project-host';
import type { GroupProjectRosterLink } from './group-project-roster';
import type { RemoteCreateLink } from './group-project-remote-create';
import type { PeerReconnectScheduler } from './peer-reconnect-scheduler';
import {
  groupProjectCreateCapabilities, groupWriteIncarnation, receiveGroupProjectChanged, receiveGroupProjectCreate,
  receiveGroupProjectRoster, receiveGroupProjectSync, receiveGroupProjectWrites, startGroupProjectNetwork,
} from './group-project-network';
import { logFailure } from './log-failure';

const { host, create, roster, grants } = vi.hoisted(() => ({
  host: {
    setNetworkLink: vi.fn<(link: GroupProjectNetworkLink | null) => void>(),
    networkSnapshot: vi.fn(), applyRemoteWrites: vi.fn(), writeAuthorityGeneration: vi.fn(),
    get: vi.fn(), onChange: vi.fn(), flushOutbox: vi.fn(), expireOutbox: vi.fn(), forgetHostSupport: vi.fn(),
    pendingViewPurges: vi.fn(), markViewsPurged: vi.fn(), machineRemoved: vi.fn(),
  },
  create: { setLink: vi.fn<(link: RemoteCreateLink | null) => void>(), receive: vi.fn(), capabilities: vi.fn(), forgetHostSupport: vi.fn() },
  roster: { setLink: vi.fn<(link: GroupProjectRosterLink | null) => void>(), receive: vi.fn() },
  grants: { listGrantRequests: vi.fn(), onGrantRequestsChanged: vi.fn() },
}));
vi.mock('./group-project-host', () => ({ groupProjectHost: host }));
vi.mock('./group-project-remote-create', () => ({ groupProjectRemoteCreate: create }));
vi.mock('./group-project-roster', () => ({ groupProjectRoster: roster }));
vi.mock('./grant-requests', () => grants);
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));

const sync = { v: 1, known: { g: 2 } } as const;
const write = {
  id: 'w', groupProjectId: 'g', queuedAt: 'today', author: { label: 'Agent' },
  write: { op: 'post' as const, sender: 'Agent', topic: 'news', body: 'text' },
};
const notice = { v: 1, ids: ['g'] };
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
let stop: (() => void) | undefined;

function start(initial: string[] = [], reconnect?: PeerReconnectScheduler, connectedAtStart: string[] = []) {
  const members = new Set(initial);
  const online = new Set(connectedAtStart);
  const connected = (machine: string) => online.has(machine.toLowerCase());
  const post = vi.fn().mockResolvedValue({ status: 200, body: {} });
  const peerAgreedFeature = vi.fn().mockReturnValue(false);
  const notifyAgent = vi.fn();
  const purgeViews = vi.fn().mockResolvedValue(undefined);
  const offConnected = vi.fn(), offMembers = vi.fn(), offChanged = vi.fn(), offGrants = vi.fn();
  const onConnected = vi.fn().mockReturnValue(offConnected);
  const onMembershipChanged = vi.fn().mockReturnValue(offMembers);
  host.onChange.mockReturnValue(offChanged);
  grants.onGrantRequestsChanged.mockReturnValue(offGrants);
  stop = startGroupProjectNetwork({
    members: () => [...members], isMember: machine => [...members].some(m => m.toLowerCase() === machine),
    transport: { connected, post, peerAgreedFeature, onConnected, machineName: m => 'Name ' + m },
    onMembershipChanged, notifyAgent, purgeViews, reconnect,
  });
  return {
    members, online, post, peerAgreedFeature, notifyAgent, purgeViews, stop,
    link: host.setNetworkLink.mock.calls[0][0]!, remote: create.setLink.mock.calls[0][0]!, pages: roster.setLink.mock.calls[0][0]!,
    change: host.onChange.mock.calls[0][0], approval: grants.onGrantRequestsChanged.mock.calls[0][0],
    connect: onConnected.mock.calls[0]?.[0], membershipChanged: onMembershipChanged.mock.calls[0][0],
    offConnected, offMembers, offChanged, offGrants,
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  host.pendingViewPurges.mockResolvedValue([]);
  host.machineRemoved.mockResolvedValue(undefined);
  host.flushOutbox.mockResolvedValue(undefined);
  host.expireOutbox.mockResolvedValue(undefined);
  host.markViewsPurged.mockResolvedValue(undefined);
  grants.listGrantRequests.mockReturnValue([]);
});
afterEach(async () => {
  stop?.();
  stop = undefined;
  await tick();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('authenticated route adapters', () => {
  it('validates incoming envelopes before invoking the host and strips untrusted author fields', async () => {
    await expect(receiveGroupProjectSync('peer', { v: 1, known: { g: -1 } })).rejects.toThrow(/sync request/);
    await expect(receiveGroupProjectWrites('peer', { v: 1, writes: [{ ...write, groupProjectId: '../g' }] })).rejects.toThrow(/write request/);
    expect(() => receiveGroupProjectChanged('peer', { v: 2, ids: [] })).toThrow(/changed notice/);
    expect(host.networkSnapshot).not.toHaveBeenCalled();
    expect(host.applyRemoteWrites).not.toHaveBeenCalled();

    await receiveGroupProjectSync('peer', { ...sync, machine: 'spoof' });
    expect(host.networkSnapshot).toHaveBeenCalledWith(sync);
    const request = { v: 1, writes: [{ ...write, author: { ...write.author, admin: true } }], authority: 'spoof' };
    await receiveGroupProjectWrites('peer', request);
    expect(host.applyRemoteWrites).toHaveBeenCalledWith('peer', { v: 1, writes: [write] });
  });

  it('checks live authority before parsing and passes that same authority to the write', async () => {
    const authority = { key: 'local', assertRequest: vi.fn(), assertOperation: vi.fn() };
    authority.assertRequest.mockImplementationOnce(() => { throw new Error('retired'); });
    await expect(receiveGroupProjectWrites('peer', null, authority)).rejects.toThrow('retired');
    expect(host.applyRemoteWrites).not.toHaveBeenCalled();
    const request = { v: 1, writes: [write] };
    const answer = { v: 1, results: [{ id: 'w', status: 'refused', reason: 'denied' }] };
    host.applyRemoteWrites.mockResolvedValue(answer);
    expect(await receiveGroupProjectWrites('peer', request, authority)).toEqual(answer);
    expect(authority.assertRequest).toHaveBeenCalledTimes(2);
    expect(host.applyRemoteWrites).toHaveBeenCalledWith('peer', request, authority);
  });

  it('routes roster and creation to their own services with the authenticated peer', async () => {
    create.receive.mockResolvedValue('created');
    roster.receive.mockResolvedValue('page');
    create.capabilities.mockReturnValue({ v: 1, remoteCreate: 1 });
    expect(groupProjectCreateCapabilities()).toEqual({ v: 1, remoteCreate: 1 });
    expect(await receiveGroupProjectCreate('peer', { name: 'new' })).toBe('created');
    expect(create.receive).toHaveBeenCalledWith('peer', { name: 'new' });
    expect(await receiveGroupProjectRoster('peer', { page: 1 })).toBe('page');
    expect(roster.receive).toHaveBeenCalledWith('peer', { page: 1 });
  });
});

describe('outgoing links', () => {
  it('passes through peer state and forwards the roster response limit only on roster requests', async () => {
    const { online, remote, pages, post } = start(['peer']);
    expect(remote.members()).toEqual(['peer']);
    expect(remote.machineName('peer')).toBe('Name peer');
    expect(remote.connected('peer')).toBe(false);
    online.add('peer');
    expect(pages.connected('peer')).toBe(true);
    expect(pages.isMember('outsider')).toBe(false);
    await remote.post('peer', '/create', { name: 'g' });
    await pages.post('peer', '/roster', { page: 2 }, { maxResponseBytes: 512 });
    expect(post.mock.calls).toEqual([
      ['peer', '/create', { name: 'g' }], ['peer', '/roster', { page: 2 }, { maxResponseBytes: 512 }],
    ]);
  });

  it('pins tombstones to the contacted host, validates writes and rejects HTTP errors', async () => {
    const { post, link } = start();
    const tombstone = { groupProjectId: 'g', seq: 3, deletedAt: 'today' };
    post.mockResolvedValueOnce({ status: 200, body: { v: 1, projects: [], unchanged: [], tombstones: [{ ...tombstone, host: { machine: 'fake' } }] } });
    expect((await link.sync('peer', sync)).tombstones).toEqual([{ ...tombstone, host: { machine: 'peer' }, state: 'deleted' }]);
    expect(post).toHaveBeenCalledWith('peer', GROUP_PROJECT_SYNC_PATH, sync);
    post.mockResolvedValueOnce({ status: 200, body: { v: 1, results: [{ id: 'w', status: 'refused' }] } });
    await expect(link.sendWrites('peer', [write])).rejects.toThrow(/write response/);
    expect(post).toHaveBeenCalledWith('peer', GROUP_PROJECT_WRITE_PATH, { v: 1, writes: [write] });
    const receipt = { v: 1, results: [{ id: 'w', status: 'applied', seq: 4 }] };
    post.mockResolvedValueOnce({ status: 200, body: receipt });
    expect(await link.sendWrites('peer', [write])).toEqual(receipt);
    post.mockResolvedValueOnce({ status: 403, body: {} });
    await expect(link.sync('peer', sync)).rejects.toThrow(/403/);
  });

  it('distinguishes live agreement, per-feature versions, old hosts and transient failures', async () => {
    const { peerAgreedFeature, post, link } = start();
    peerAgreedFeature.mockReturnValueOnce(true);
    expect(await link.memberToolsSupport('peer')).toBe(true);
    expect(peerAgreedFeature).toHaveBeenCalledWith('peer', 'group-remote-create-v1');
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ status: 200, body: { v: 1, memberTools: 1, defaultTools: 1 } })
      .mockResolvedValueOnce({ status: 404 }).mockResolvedValueOnce({ status: 503 }).mockRejectedValueOnce(new Error('offline'));
    expect(await link.defaultToolsSupport!('peer')).toBe(true);
    expect(post).toHaveBeenCalledWith('peer', GROUP_PROJECT_CREATE_CAPABILITIES_PATH, {});
    expect(await link.memberToolsSupport('peer')).toBe(false);
    expect(await link.memberToolsSupport('peer')).toBeNull();
    expect(await link.memberToolsSupport('peer')).toBeNull();
    expect(logFailure).toHaveBeenCalledOnce();
  });

  it('only tells an identified agent about its refused post or change', () => {
    const { link, notifyAgent } = start();
    const refusal = { id: 'w', groupProjectId: 'g', at: 'now', op: 'post', reason: 'revoked', author: { label: 'person' } };
    link.notifyRefusal!(refusal);
    const author = { agentId: 'a', label: 'Agent' };
    link.notifyRefusal!({ ...refusal, author });
    link.notifyRefusal!({ ...refusal, author, op: 'edit' });
    expect(notifyAgent.mock.calls).toEqual([
      ['a', '[Group project] Your post waited for its host and was refused: revoked'],
      ['a', '[Group project] Your change waited for its host and was refused: revoked'],
    ]);
  });
});

describe('network lifetime', () => {
  it('changes the write incarnation on host rotation, startup and shutdown', () => {
    host.writeAuthorityGeneration.mockReturnValue(1);
    const before = groupWriteIncarnation();
    const net = start();
    const active = groupWriteIncarnation();
    expect(active).not.toBe(before);
    host.writeAuthorityGeneration.mockReturnValue(2);
    const rotated = groupWriteIncarnation();
    expect(rotated).not.toBe(active);
    net.stop();
    expect(groupWriteIncarnation()).not.toBe(rotated);
  });

  it('catches up already connected peers and releases only its own shared scheduler subscription', async () => {
    const unsubscribe = vi.fn();
    const reconnect = { subscribe: vi.fn().mockReturnValue({ unsubscribe }), stop: vi.fn() };
    const net = start(['PEER', 'offline'], reconnect, ['peer']);
    await tick();
    expect(host.flushOutbox.mock.calls).toEqual([['peer', { onlyIfChanged: false }]]);
    net.stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(reconnect.stop).not.toHaveBeenCalled();
  });

  it('invalidates departed members once, regardless of case, and reports failed removal', async () => {
    const { members, membershipChanged } = start(['KEEP', 'Gone']);
    members.clear();
    members.add('keep').add('New');
    host.machineRemoved.mockRejectedValueOnce(new Error('busy'));
    membershipChanged();
    members.delete('New');
    membershipChanged();
    await tick();
    for (const fn of [host.forgetHostSupport, create.forgetHostSupport, host.machineRemoved]) {
      expect(fn.mock.calls).toEqual([['gone'], ['new']]);
    }
    expect(logFailure).toHaveBeenCalledWith('core:group-project', expect.stringContaining('removing a computer'),
      expect.any(Error), { machine: 'gone' });
  });

  it('notifies once for closed group approvals, including existing ones, without replaying old change ids', async () => {
    grants.listGrantRequests.mockReturnValue([{ requestId: 'old', toolName: 'group_project.post' }]);
    const { online, approval, change, post } = start(['peer']);
    online.add('peer');
    host.get.mockResolvedValue({ scope: { reach: 'network' } });
    change({ groupProjectId: 'g', part: 'board' });
    await tick(250);
    expect(post).toHaveBeenCalledWith('peer', GROUP_PROJECT_CHANGED_PATH, notice);
    approval({ kind: 'added', request: { requestId: 'new', toolName: 'group_project.edit' } });
    approval({ kind: 'added', request: { requestId: 'skip', toolName: 'other' } });
    const close = (...requestIds: string[]) => approval({ kind: 'closed', requestIds, reason: 'answered' });
    close('skip');
    await tick(250);
    expect(post).toHaveBeenCalledOnce();
    close('old', 'unrelated');
    await tick(250);
    expect(post).toHaveBeenLastCalledWith('peer', GROUP_PROJECT_CHANGED_PATH, { v: 1, ids: [] });
    close('new');
    await tick(250);
    expect(post).toHaveBeenCalledTimes(3);
    close('new', 'old');
    await tick(250);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('serializes catch-up per member, skips busy hosts on periodic passes and expires offline writes', async () => {
    const { online, connect } = start(['A', 'B', 'C']);
    online.add('a').add('b').add('outsider');
    let release!: () => void;
    host.flushOutbox.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    connect('A');
    connect('outsider');
    receiveGroupProjectChanged('A', notice);
    receiveGroupProjectChanged('b', notice);
    receiveGroupProjectChanged('outsider', notice);
    receiveGroupProjectChanged('c', notice);
    await tick();
    expect(create.forgetHostSupport.mock.calls).toEqual([['a']]);
    expect(host.forgetHostSupport.mock.calls).toEqual([['a']]);
    expect(host.flushOutbox.mock.calls).toEqual([['a', { onlyIfChanged: false }], ['b', { onlyIfChanged: false }]]);
    await tick(60_000);
    expect(host.expireOutbox).toHaveBeenCalledWith('c');
    expect(host.flushOutbox).toHaveBeenLastCalledWith('b', { onlyIfChanged: true });
    release();
    await tick();
    expect(host.flushOutbox).toHaveBeenCalledTimes(4);
    expect(host.flushOutbox).toHaveBeenLastCalledWith('a', { onlyIfChanged: false });
  });

  it('rechecks membership when a queued notice reaches the front of the host queue', async () => {
    const { members, online } = start(['peer']);
    online.add('peer');
    let release!: () => void;
    host.flushOutbox.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    receiveGroupProjectChanged('peer', notice);
    receiveGroupProjectChanged('peer', notice);
    await tick();
    members.clear();
    release();
    await tick();
    expect(host.flushOutbox.mock.calls).toEqual([['peer', { onlyIfChanged: false }]]);
  });

  it('logs periodic failures once until a successful catch-up', async () => {
    const { online } = start(['peer']);
    online.add('peer');
    host.flushOutbox.mockRejectedValue(new Error('down'));
    await tick(120_000);
    expect(logFailure).toHaveBeenCalledOnce();
    host.flushOutbox.mockResolvedValueOnce(undefined);
    await tick(120_000);
    expect(logFailure).toHaveBeenCalledTimes(2);
  });

  it('coalesces hosted changes, ignores local and replica edits, and retries a failed notice exactly once', async () => {
    const { change, post, online } = start(['peer', 'offline']);
    online.add('peer');
    post.mockRejectedValue(new Error('down'));
    const project = { scope: { reach: 'network' } };
    change({ part: 'record', groupProjectId: 'g', project });
    change({ part: 'board', groupProjectId: 'g', project });
    change({ part: 'record', groupProjectId: 'local', project: {} });
    change({ part: 'record', groupProjectId: 'copy', project: { ...project, network: { role: 'replica' } } });
    change({ part: 'deleted', groupProjectId: 'old', project: {} });
    await tick(249);
    expect(post).not.toHaveBeenCalled();
    await tick(1);
    const call = ['peer', GROUP_PROJECT_CHANGED_PATH, { v: 1, ids: ['g', 'old'] }];
    expect(post.mock.calls).toEqual([call]);
    await tick(1999);
    expect(post).toHaveBeenCalledOnce();
    await tick(1);
    expect(post.mock.calls).toEqual([call, call]);
    await tick(2000);
    expect(post).toHaveBeenCalledTimes(2);
    expect(logFailure).toHaveBeenCalledOnce();
  });

  it('retries interrupted purges and only acknowledges successful removal of replica views', async () => {
    host.pendingViewPurges.mockResolvedValue(['old']);
    const { purgeViews, change } = start();
    purgeViews.mockRejectedValueOnce(new Error('busy'));
    await tick(999);
    expect(purgeViews.mock.calls).toEqual([['old']]);
    expect(host.markViewsPurged).not.toHaveBeenCalled();
    await tick(1);
    expect(host.markViewsPurged).toHaveBeenCalledWith('old');
    change({ part: 'deleted', groupProjectId: 'copy', project: { network: { role: 'replica' } } });
    await tick();
    expect(purgeViews.mock.calls).toEqual([['old'], ['old'], ['copy']]);
    expect(host.markViewsPurged).toHaveBeenLastCalledWith('copy');
  });

  it('bounds purge attempts and cancels both purge waits and notice retries on stop', async () => {
    const net = start(['peer']);
    net.purgeViews.mockRejectedValue(new Error('busy'));
    const drop = () => net.change({ part: 'deleted', groupProjectId: 'copy', project: { network: { role: 'replica' } } });
    drop();
    await tick(70_999);
    expect(net.purgeViews).toHaveBeenCalledTimes(3);
    await tick(1);
    expect(net.purgeViews).toHaveBeenCalledTimes(4);
    expect(host.markViewsPurged).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1); // periodic pass only
    net.online.add('peer');
    net.post.mockRejectedValue(new Error('offline'));
    net.change({ part: 'deleted', groupProjectId: 'g', project: {} });
    drop();
    await tick(250);
    expect(vi.getTimerCount()).toBe(3);
    net.stop();
    expect(vi.getTimerCount()).toBe(0);
    await tick(2000);
    expect(net.post).toHaveBeenCalledOnce();
    expect(net.purgeViews).toHaveBeenCalledTimes(5);
  });

  it('stops scheduled traffic and detaches all links and listeners exactly once', async () => {
    const net = start(['peer']);
    net.online.add('peer');
    net.change({ groupProjectId: 'g', part: 'deleted', project: {} });
    net.stop();
    net.stop();
    expect(vi.getTimerCount()).toBe(0);
    await tick(61_000);
    expect(net.post).not.toHaveBeenCalled();
    for (const off of [net.offConnected, net.offChanged, net.offGrants, net.offMembers]) expect(off).toHaveBeenCalledOnce();
    for (const set of [host.setNetworkLink, create.setLink, roster.setLink]) expect(set).toHaveBeenLastCalledWith(null);
  });
});
