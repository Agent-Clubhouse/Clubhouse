/**
 * What a group project host takes, from its control connection or over HTTP (#5526):
 * remote create, per-member tools and default tools.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SELF = Array.from({ length: 32 }, () => 'aa').join(':');
const HOST = Array.from({ length: 32 }, () => 'bb').join(':');

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/tmp/group-project-network-capabilities-test' } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: SELF }) }));

import {
  GROUP_PROJECT_CREATE_CAPABILITIES_PATH, GROUP_REMOTE_CREATE_V1_CAPABILITIES, supportsDefaultTools, supportsMemberTools, supportsRemoteCreate,
} from '../../shared/group-project-network';
import { groupProjectHost } from './group-project-host';
import { startGroupProjectNetwork } from './group-project-network';
import { groupProjectRemoteCreate } from './group-project-remote-create';

const peer = { agreed: false, status: 200, body: {} as unknown };
const post = vi.fn(async (_machine: string, path: string) => {
  expect(path).toBe(GROUP_PROJECT_CREATE_CAPABILITIES_PATH);
  return { status: peer.status, body: peer.body };
});
let link: Parameters<typeof groupProjectHost.setNetworkLink>[0] = null;
let reachable = (_machine: string) => {}, membersChanged = () => {};
let members = [HOST];
let stop = () => {};

beforeEach(() => {
  Object.assign(peer, { agreed: false, status: 200, body: groupProjectRemoteCreate.capabilities() });
  members = [HOST];
  post.mockClear();
  // No catch-up here: only what the host is asked.
  vi.spyOn(groupProjectHost, 'setNetworkLink').mockImplementation((next) => { link = next; });
  vi.spyOn(groupProjectHost, 'flushOutbox').mockResolvedValue(undefined);
  vi.spyOn(groupProjectHost, 'pendingViewPurges').mockResolvedValue([]);
  vi.spyOn(groupProjectHost, 'machineRemoved').mockResolvedValue(undefined);
  vi.spyOn(groupProjectHost, 'scopeOptions').mockReturnValue({ network: { available: true } });
  stop = startGroupProjectNetwork({
    transport: {
      connected: () => true, machineName: () => 'Desk', post,
      onConnected: (listener) => { reachable = listener; return () => {}; },
      peerAgreedFeature: (_machine, feature) => peer.agreed && feature === 'group-remote-create-v1',
    },
    isMember: () => true, members: () => members,
    onMembershipChanged: (listener) => { membersChanged = listener; return () => {}; },
  });
});
afterEach(() => { stop(); vi.restoreAllMocks(); });

const tools = () => Promise.all([link!.memberToolsSupport(HOST), link!.defaultToolsSupport!(HOST)]);
const hostState = async () => (await groupProjectRemoteCreate.listHosts()).find((host) => host.machine === HOST)?.state;

describe('group project host capabilities (#5526)', () => {
  it('new with new: takes the agreed feature, with no capability request', async () => {
    Object.assign(peer, { agreed: true, status: 500 });
    expect(await tools()).toEqual([true, true]);
    expect(await hostState()).toBe('online');
    expect(post).not.toHaveBeenCalled();
  });

  it('new with old: a 404 is unsupported, and missing fields are too', async () => {
    peer.status = 404;
    expect(await tools()).toEqual([false, false]);
    expect(await hostState()).toBe('needs_update');
    expect(post).toHaveBeenCalledTimes(3);
    reachable(HOST);
    Object.assign(peer, { status: 200, body: { v: 1, remoteCreate: 1 } });
    expect(await tools()).toEqual([false, false]);
    expect(await hostState()).toBe('online');
  });

  it('a failed request is not known yet, and is asked again', async () => {
    peer.status = 503;
    expect(await tools()).toEqual([null, null]);
    expect(await hostState()).toBe('unavailable');
    peer.status = 200;
    expect(await tools()).toEqual([true, true]);
    expect(await hostState()).toBe('online');
  });

  it('a reconnect uses the new connection: downgrade, then upgrade', async () => {
    peer.agreed = true;
    expect(await hostState()).toBe('online');
    Object.assign(peer, { agreed: false, status: 404 });
    reachable(HOST);
    expect(await tools()).toEqual([false, false]);
    expect(await hostState()).toBe('needs_update');
    peer.agreed = true;
    reachable(HOST);
    expect(await tools()).toEqual([true, true]);
    expect(await hostState()).toBe('online');
  });

  it('forgets an HTTP answer when the computer reconnects or leaves', async () => {
    expect(await hostState()).toBe('online');
    expect(await hostState()).toBe('online');
    expect(post).toHaveBeenCalledTimes(1);
    peer.status = 404;
    reachable(HOST);
    expect(await hostState()).toBe('needs_update');
    members = [];
    membersChanged();
    members = [HOST];
    membersChanged();
    peer.status = 200;
    expect(await hostState()).toBe('online');
    expect(post).toHaveBeenCalledTimes(3);
  });

  // What `group-remote-create-v1` promises to peers already running it. A change here needs a new feature name.
  it('the feature promises what this build answers over HTTP', () => {
    expect(GROUP_REMOTE_CREATE_V1_CAPABILITIES).toEqual({ v: 1, remoteCreate: 1, memberTools: 2, defaultTools: 1 });
    const answer = groupProjectRemoteCreate.capabilities();
    for (const takes of [supportsRemoteCreate, supportsMemberTools, supportsDefaultTools]) {
      expect(takes(GROUP_REMOTE_CREATE_V1_CAPABILITIES)).toBe(true);
      expect(takes(answer)).toBe(true);
    }
  });
});
