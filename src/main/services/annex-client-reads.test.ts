import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControllerChatPage } from '../../shared/controller-chat';
import type { RemoteAgentChanges } from '../../shared/remote-agent-changes';
import { REMOTE_DETAILS_CARD_IDS, type RemoteAgentDetails, type RemoteDetailsCard } from '../../shared/remote-agent-details';
import type { AnnexPeer } from '../../shared/types';
import { controllerReadObservations, controllerReads, setControllerReadsRunning } from './annex-client-reach';
import {
  requestAgentChanges, requestAgentDetails, requestChatPage, requestControllerChatPage,
  requestControllerChatSessions, requestDispatcherDetails,
} from './annex-client-reads';
import { newSatellite, satellites, type SatelliteConnectionInternal } from './annex-client-satellites';
import * as streams from './annex-client-streams';
import * as control from './annex-control';
import * as identity from './annex-identity';
import * as peers from './annex-peers';
import * as settings from './annex-settings';

const key = 'aa:bb';
const agent = 'a/b';
const chat = '/api/v1/network/dispatcher/controller/chat';
const connections = { card: 'connections', source: 'helpers' } as const;
let peer: AnnexPeer;
let sat: SatelliteConnectionInternal;
let epoch: number;

beforeEach(() => {
  peer = {
    fingerprint: key, alias: 'Studio', icon: 'computer', color: 'blue', role: 'member', kind: 'desktop',
    publicKey: 'key', pairedAt: '2026-01-01', lastSeen: '2026-01-02', tlsCertificateFingerprint: 'pin', tlsCertificatePem: 'pem',
  };
  sat = newSatellite(peer, 'connected');
  sat.snapshotReceipt = 'original';
  satellites.set(key, sat);
  epoch = 1;
  setControllerReadsRunning(true);
  vi.spyOn(identity, 'getIdentity').mockReturnValue(null);
  vi.spyOn(peers, 'getPeer').mockImplementation(fp => fp === key ? peer : undefined);
  vi.spyOn(settings, 'getSettings').mockReturnValue(settings.settingsFromPrimary({ enableClient: true }));
  vi.spyOn(control, 'getLinkReadiness').mockReturnValue({ acceptedHere: true, openedHere: false });
  vi.spyOn(control, 'getAcceptedLinkEpoch').mockImplementation(() => epoch);
  vi.spyOn(control, 'request').mockRejectedValue(new Error('remote conversation text'));
  vi.spyOn(streams, 'satelliteJson').mockRejectedValue(new Error('remote conversation text'));
  vi.spyOn(streams.commandClient, 'rememberEpoch').mockImplementation(() => {});
  vi.spyOn(streams, 'invalidateSnapshotAdmission').mockImplementation(() => {});
});

afterEach(() => {
  setControllerReadsRunning(false);
  satellites.clear();
  controllerReads.clear();
  controllerReadObservations.clear();
  vi.restoreAllMocks();
});

function respond(status: number, body: unknown = {}) {
  vi.mocked(streams.satelliteJson).mockResolvedValue({ status, body });
}

describe('mobile transcript and complete requests', () => {
  it('encodes the agent and pagination, remembering the epoch of a successful page', async () => {
    const body = { epoch: 9, events: [{ seq: 1 }] };
    respond(200, body);
    expect(await requestChatPage(key, agent, { beforeSeq: 0, limit: 0 })).toEqual(body);
    expect(streams.satelliteJson).toHaveBeenCalledExactlyOnceWith(key, 'GET', '/api/v1/mobile/agents/a%2Fb/chat?beforeSeq=0&limit=0');
    expect(streams.commandClient.rememberEpoch).toHaveBeenCalledExactlyOnceWith(key, body);
  });

  it('rejects partial responses for both reads without exposing text or remembering an epoch', async () => {
    respond(206, 'private');
    await expect(requestChatPage(key, agent)).rejects.toThrow(/^HTTP 206$/);
    expect(streams.satelliteJson).toHaveBeenCalledExactlyOnceWith(key, 'GET', '/api/v1/mobile/agents/a%2Fb/chat');
    await expect(requestChatPage(key, agent, { permissionRequestId: 'p' })).rejects.toThrow(
      /^The complete request is unavailable \(HTTP 206\)\.$/,
    );
    expect(streams.commandClient.rememberEpoch).not.toHaveBeenCalled();
  });

  const padding = 'x'.repeat(252);
  it.each([
    ['permission over event', { permissionRequestId: 'p/q?' + padding, fullEventSeq: 1, sessionId: 's' },
      '/api/v1/agents/a%2Fb/permissions/p%2Fq%3F' + padding],
    ['event', { fullEventSeq: 1, sessionId: 's &+' + padding },
      '/api/v1/mobile/agents/a%2Fb/chat/events/1?sessionId=s%20%26%2B' + padding],
  ] as const)('routes the %s request with a 256-character identifier and a separate size cap', async (_name, opts, path) => {
    const body = { text: 'complete' };
    respond(200, body);
    expect(await requestChatPage(key, agent, opts)).toEqual(body);
    expect(streams.satelliteJson).toHaveBeenCalledExactlyOnceWith(key, 'GET', path, undefined, { maxResponseBytes: 32 * 1024 * 1024 });
    expect(streams.commandClient.rememberEpoch).not.toHaveBeenCalled();
  });

  it.each([
    { fullEventSeq: 0, sessionId: 's' }, { fullEventSeq: 1.5, sessionId: 's' },
    { fullEventSeq: Number.MAX_SAFE_INTEGER + 1, sessionId: 's' },
    { fullEventSeq: 2, sessionId: '' }, { fullEventSeq: 2, sessionId: 's'.repeat(257) },
    { permissionRequestId: '' }, { permissionRequestId: 'p'.repeat(257) },
    // A caller outside TypeScript can supply a non-string with a plausible length.
    { permissionRequestId: ['p'] as unknown as string }, { fullEventSeq: 2, sessionId: ['s'] as unknown as string },
  ])('rejects invalid identifiers before sending (case %#)', async opts => {
    await expect(requestChatPage(key, agent, opts)).rejects.toThrow('Invalid full-event query');
    expect(streams.satelliteJson).not.toHaveBeenCalled();
  });
});

describe('desktop controller chat', () => {
  it('prefers a direct bounded GET with only the controller query fields', async () => {
    const body: ControllerChatPage = {
      version: 1, agentId: agent, sessionId: 's /', currentSessionId: 's /', events: [],
      lastSeq: 0, nextBeforeSeq: null, nextAfterSeq: null, readOnly: true,
    };
    respond(200, body);
    const opts = { sessionId: 's /', beforeSeq: 4, afterSeq: 0, limit: 20, extra: 'omit' };
    expect(await requestControllerChatPage('AA:BB', opts)).toEqual({ status: 'ok', value: body });
    expect(streams.satelliteJson).toHaveBeenCalledExactlyOnceWith(key, 'GET',
      chat + '?sessionId=s+%2F&beforeSeq=4&afterSeq=0&limit=20', undefined, { maxResponseBytes: 8 * 1024 * 1024 });
    expect(control.request).not.toHaveBeenCalled();
  });

  it.each([
    [200, 'private', 'error'], [200, null, 'error'], [403, {}, 'forbidden'], [404, {}, 'unavailable'],
  ] as const)('bounds a %i session response of %j to %s', async (code, body, status) => {
    respond(code, body);
    expect(await requestControllerChatSessions(key)).toEqual({ status });
  });

  it('returns offline without a route and sends nothing', async () => {
    sat.state = 'disconnected';
    setControllerReadsRunning(false);
    expect(await requestControllerChatSessions(key)).toEqual({ status: 'offline' });
    expect(streams.satelliteJson).not.toHaveBeenCalled();
    expect(control.request).not.toHaveBeenCalled();
  });

  it('redacts direct errors and distinguishes a lost connection without retrying over control', async () => {
    expect(await requestControllerChatSessions(key)).toEqual({ status: 'error' });
    const pending = requestControllerChatSessions(key);
    sat.state = 'disconnected';
    expect(await pending).toEqual({ status: 'offline' });
    expect(control.request).not.toHaveBeenCalled();
  });

  it('owns one cancellable reverse read until the session list is decoded', async () => {
    sat.state = 'disconnected';
    vi.mocked(control.request).mockResolvedValue({ status: 200, headers: {}, body: Buffer.from('{"sessions":[]}') });
    const pending = requestControllerChatSessions('AA:BB');
    const [lease] = controllerReads;
    expect(controllerReads.size).toBe(1);
    expect(control.request).toHaveBeenCalledExactlyOnceWith(key, { method: 'GET', path: chat + '/sessions' },
      { signal: expect.any(AbortSignal), timeoutMs: 30_000, maxResponseBytes: 8 * 1024 * 1024 });
    expect(vi.mocked(control.request).mock.calls[0][2].signal).toBe(lease.controller.signal);
    expect(await pending).toEqual({ status: 'ok', value: { sessions: [] } });
    expect(controllerReads.size).toBe(0);
  });

  it('discards an answer from a replaced reverse link', async () => {
    sat.state = 'disconnected';
    vi.mocked(control.request).mockResolvedValue({ status: 200, headers: {}, body: Buffer.from('{"sessions":[]}') });
    const pending = requestControllerChatSessions(key);
    epoch++;
    expect(await pending).toEqual({ status: 'offline' });
    expect(controllerReads.size).toBe(0);
  });

  it('redacts control failures and releases their leases', async () => {
    sat.state = 'disconnected';
    expect(await requestControllerChatSessions(key)).toEqual({ status: 'error' });
    expect(controllerReads.size).toBe(0);
    const pending = requestControllerChatSessions(key);
    const [lease] = controllerReads;
    lease.controller.abort();
    expect(await pending).toEqual({ status: 'offline' });
    expect(controllerReads.size).toBe(0);
  });
});

function details(): RemoteAgentDetails {
  return {
    version: 1, agentId: agent, readOnly: true, readAt: 1, providerId: 'codex', running: false, status: 'sleeping',
    spawnedAt: null, sessionId: null, nativeSessionId: null, settings: null,
    cards: REMOTE_DETAILS_CARD_IDS.map<RemoteDetailsCard>(id => ({
      id, title: id, state: 'ok', summary: '', rows: [], notes: [], omitted: 0, observedAt: 1,
    })),
  };
}

function connectionPage(offset: number, projectOffset: number): RemoteAgentDetails {
  const value = details();
  value.connectionPages = 1;
  value.connectionPageOnly = true;
  value.connectionPageEnvelope = 1;
  for (const card of value.cards) {
    if (card.id === 'connections') card.connectionPage = { source: 'helpers', offset, projectOffset, known: 0, next: null, complete: true };
    else card.requested = false;
  }
  return value;
}

describe('connection-bound metadata', () => {
  it('does not fall back to local reads when disconnected', async () => {
    satellites.clear();
    expect(await requestAgentChanges(key, agent, { scope: 'branch' })).toEqual({ status: 'offline' });
    expect(await requestAgentDetails(key, agent)).toEqual({ status: 'offline' });
    expect(await requestDispatcherDetails(key)).toEqual({ status: 'offline' });
    expect(streams.satelliteJson).not.toHaveBeenCalled();
  });

  it('rejects malformed or unreadable queries before transport', async () => {
    const invalid = { ...connections, offset: -1 };
    const unreadable = { ...connections, get offset(): number { throw new Error('unreadable'); } };
    for (const query of [invalid, unreadable]) {
      expect(await requestAgentDetails(key, agent, query)).toEqual({ status: 'error' });
      expect(await requestDispatcherDetails(key, query, agent)).toEqual({ status: 'error' });
    }
    for (const expected of [undefined, '', 42 as unknown as string]) {
      expect(await requestDispatcherDetails(key, connections, expected)).toEqual({ status: 'error' });
    }
    expect(await requestAgentChanges(key, agent, { scope: 'branch', fileKey: 'bad' })).toEqual({ status: 'error' });
    expect(streams.satelliteJson).not.toHaveBeenCalled();
  });

  it('binds a read-only patch to the requested file, scope and agent', async () => {
    const fileKey = 'a'.repeat(64);
    const query = { scope: 'branch', fileKey, offset: 0 };
    const body: RemoteAgentChanges = {
      version: 1, agentId: agent, readOnly: true, observedAt: 1, scope: 'branch', state: 'ok', live: true, shared: false,
      branch: 'topic', base: 'main', sessionId: null, turnId: null, offset: 0, nextOffset: null, files: [], totalFiles: 1,
      uncompared: 0, skippedLarge: [], skippedRepos: [], skippedOmitted: 0, patch: { fileKey, state: 'text', text: 'patch' },
    };
    respond(200, body);
    expect(await requestAgentChanges(key, agent, query)).toEqual({ status: 'ok', value: body });
    expect(streams.satelliteJson).toHaveBeenCalledExactlyOnceWith(key, 'GET',
      '/api/v1/agents/a%2Fb/changes?scope=branch&offset=0&fileKey=' + fileKey, undefined, { maxResponseBytes: 256 * 1024 });
    expect(await requestAgentChanges(key, agent, { ...query, fileKey: 'b'.repeat(64) })).toEqual({ status: 'error' });
    expect(await requestAgentChanges(key, agent, { ...query, scope: 'turn' })).toEqual({ status: 'error' });
    expect(await requestAgentChanges(key, 'another', query)).toEqual({ status: 'error' });
  });

  it('checks the agent page as requested before the caller changed the query', async () => {
    const page = connectionPage(6, 2);
    const query = { ...connections, offset: 6, projectOffset: 2 };
    respond(200, page);
    const pending = requestAgentDetails(key, agent, query);
    query.offset = 9;
    expect(await pending).toEqual({ status: 'ok', value: page });
    expect(streams.satelliteJson).toHaveBeenCalledExactlyOnceWith(key, 'GET',
      '/api/v1/agents/a%2Fb/details?card=connections&source=helpers&offset=6&projectOffset=2', undefined, { maxResponseBytes: 256 * 1024 });
  });

  it('revokes only the snapshot captured before an agent denial', async () => {
    respond(403);
    const pending = requestAgentDetails(key, agent);
    sat.snapshotReceipt = 'new';
    expect(await pending).toEqual({ status: 'forbidden' });
    expect(streams.invalidateSnapshotAdmission).toHaveBeenCalledExactlyOnceWith(sat, 'original');
  });

  it('redacts transport errors and ignores late failures after disconnect', async () => {
    expect(await requestAgentDetails(key, agent)).toEqual({ status: 'error' });
    const pending = requestAgentDetails(key, agent);
    sat.state = 'disconnected';
    expect(await pending).toEqual({ status: 'offline' });
  });

  it('treats HTTP 400 as an older agent host only on page requests', async () => {
    respond(400);
    expect(await requestAgentDetails(key, agent)).toEqual({ status: 'error' });
    expect(await requestAgentDetails(key, agent, connections)).toEqual({ status: 'unavailable' });
    expect(streams.invalidateSnapshotAdmission).not.toHaveBeenCalled();
  });
});

describe('selected Dispatcher', () => {
  it.each([
    { tlsCertificateFingerprint: '' }, { networkPending: true }, { role: 'controller' },
  ] as const)('rejects a peer with %j before sending', async patch => {
    Object.assign(peer, patch);
    expect(await requestDispatcherDetails(key)).toEqual({ status: 'forbidden' });
    expect(streams.satelliteJson).not.toHaveBeenCalled();
  });

  it('accepts the selected role but refuses private fields', async () => {
    const body = { version: 1, role: 'dispatcher', agentId: agent, details: details() };
    respond(200, body);
    expect(await requestDispatcherDetails(key)).toEqual({ status: 'ok', value: body });
    expect(streams.satelliteJson).toHaveBeenCalledExactlyOnceWith(key, 'GET', '/api/v1/dispatcher/details', undefined, { maxResponseBytes: 256 * 1024 });
    respond(200, { ...body, receipt: 'private' });
    expect(await requestDispatcherDetails(key)).toEqual({ status: 'error' });
  });

  it('requires a matching Connections page and the role agent from the first read', async () => {
    const body = { version: 1, role: 'dispatcher', agentId: agent, details: connectionPage(5, 2) };
    const query = { ...connections, offset: 5, projectOffset: 2 };
    respond(200, body);
    expect(await requestDispatcherDetails(key, query, agent)).toEqual({ status: 'ok', value: body });
    expect(streams.satelliteJson).toHaveBeenCalledExactlyOnceWith(key, 'GET',
      '/api/v1/dispatcher/details?card=connections&source=helpers&offset=5&projectOffset=2', undefined, { maxResponseBytes: 256 * 1024 });
    expect(await requestDispatcherDetails(key, query, 'former-role')).toEqual({ status: 'error' });
    expect(await requestDispatcherDetails(key, connections, agent)).toEqual({ status: 'error' });
    expect(streams.satelliteJson).toHaveBeenLastCalledWith(key, 'GET',
      '/api/v1/dispatcher/details?card=connections&source=helpers&offset=0&projectOffset=0', undefined, { maxResponseBytes: 256 * 1024 });
  });

  it('requests the first Actions page at offset zero and checks its selection on subsequent reads', async () => {
    const source = 'selected-action-relationships';
    const selection = 'b'.repeat(64);
    const page = details();
    page.inventoryPages = 1;
    page.inventoryPageOnly = true;
    page.inventorySources = [source];
    page.inventoryPage = {
      version: 1, source, state: 'recorded', offset: 0, selection, next: null,
      totalRelationships: 0, uniqueActions: 0, rows: [], observedAt: 1, notes: [],
    };
    for (const card of page.cards) if (card.id !== 'actions') card.requested = false;
    const body = { version: 1, role: 'dispatcher', agentId: agent, details: page };
    respond(200, body);
    expect(await requestDispatcherDetails(key, { card: 'actions', source }, agent)).toEqual({ status: 'ok', value: body });
    expect(streams.satelliteJson).toHaveBeenCalledExactlyOnceWith(key, 'GET',
      '/api/v1/dispatcher/details?card=actions&source=selected-action-relationships&offset=0', undefined, { maxResponseBytes: 256 * 1024 });
    expect(await requestDispatcherDetails(key, { card: 'actions', source, selection: 'c'.repeat(64) }, agent)).toEqual({ status: 'error' });
  });

  it('sends the Actions selection without a project offset', async () => {
    const selection = 'a'.repeat(64);
    respond(409);
    expect(await requestDispatcherDetails(key,
      { card: 'actions', source: 'selected-action-relationships', offset: 25, selection }, agent)).toEqual({ status: 'unavailable' });
    expect(streams.satelliteJson).toHaveBeenCalledExactlyOnceWith(key, 'GET',
      '/api/v1/dispatcher/details?card=actions&source=selected-action-relationships&offset=25&selection=' + selection,
      undefined, { maxResponseBytes: 256 * 1024 });
  });

  it('treats role conflicts and unsupported page requests as unavailable', async () => {
    respond(409);
    expect(await requestDispatcherDetails(key)).toEqual({ status: 'unavailable' });
    respond(400);
    expect(await requestDispatcherDetails(key)).toEqual({ status: 'error' });
    expect(await requestDispatcherDetails(key, connections, agent)).toEqual({ status: 'unavailable' });
  });

  it.each(['snapshot', 'connection'])('ignores a late denial after a change of %s', async change => {
    respond(401);
    const pending = requestDispatcherDetails(key);
    if (change === 'snapshot') sat.snapshotReceipt = 'new';
    else sat.state = 'disconnected';
    expect(await pending).toEqual({ status: 'offline' });
    expect(streams.invalidateSnapshotAdmission).not.toHaveBeenCalled();
  });

  it('revokes the current admission on a permission denial', async () => {
    respond(403);
    expect(await requestDispatcherDetails(key)).toEqual({ status: 'forbidden' });
    expect(streams.invalidateSnapshotAdmission).toHaveBeenCalledExactlyOnceWith(sat, 'original');
  });
});
