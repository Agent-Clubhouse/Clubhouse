import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { AnnexRouteContext } from './annex-route';
import { weakEtag } from './annex-wire';
import {
  cannotBeReplayed, configureMobileResume, foregroundMobileSocket, handleMobileCapabilitiesRoute,
  parseCursor, replayToMobile, resumeMobileSocket, wsResumeOffers,
} from './annex-phone-sync';

const frames = vi.hoisted(() => ({
  FRAME_ENVELOPE_BYTES: 24, SEQ_SKIPPED_EVENT: 'seq:skipped',
  canObserveAgentState: vi.fn(), safeSend: vi.fn(), handOffEntityPatch: vi.fn(),
  holdFirstFrames: vi.fn(), releaseFrames: vi.fn(), issuePrivateStreamScope: vi.fn(), setProgressiveSeen: vi.fn(),
  firstSnapshotWaiters: new WeakSet(), wsProgressive: new WeakSet(), heldFrames: new WeakMap(), parkedSockets: new WeakMap(),
}));
const leases = vi.hoisted(() => ({
  DEFAULT_LEASE_MS: 180000, MAX_LEASE_MS: 300000,
  wsSessionIds: new WeakMap(), wsLiveness: new WeakMap(), tier2Owed: new Set<string>(),
  validSessionId: vi.fn(), sessionKey: vi.fn(), owesTier2: vi.fn(), endBackgroundLease: vi.fn(), forgetBackgroundLease: vi.fn(),
}));
const snapshot = vi.hoisted(() => ({
  snapshotDirtyRevision: 4, snapshotPublishedRevision: 4, snapshotDirtyThroughSeq: -1,
  snapshotUnpatchedRevision: 2, snapshotUnpatchedThroughSeq: -1, sendFirstSnapshot: vi.fn(),
}));
const sockets = vi.hoisted(() => ({
  mobileCommands: { epoch: 'e' }, tlsServer: {} as object | null, wsPeerFingerprints: new WeakMap(),
  controlStillAllowed: vi.fn(), isPhoneSocket: vi.fn(), socketStillPaired: vi.fn(),
}));
const replay = vi.hoisted(() => ({
  getLastSeq: vi.fn(), getOldestSeq: () => 1, getEventsKeptSince: vi.fn(), recordReplay: vi.fn(),
}));
const host = vi.hoisted(() => ({
  serverPort: 1234, advertisedHosts: vi.fn(), networkEnabled: vi.fn(), waiting: vi.fn(),
  handoffControlAvailable: vi.fn(), sendConditionalJson: vi.fn(), resume: vi.fn(),
}));

// Scale down the transport budget so the UTF-8 boundary is cheap to exercise.
vi.mock('../../shared/icon-limits', () => ({ MOBILE_WS_FRAME_MAX_BYTES: 128 }));
vi.mock('./annex-live-frames', () => frames);
vi.mock('./annex-parked-sockets', () => leases);
vi.mock('./annex-sockets', () => sockets);
vi.mock('./annex-snapshot', () => snapshot);
vi.mock('./annex-event-replay', () => replay);
vi.mock('../telemetry/annex-telemetry', () => replay);
vi.mock('./annex-advertise', () => host);
vi.mock('./annex-settings', () => host);
vi.mock('./annex-phone-handoff-routes', () => host);
vi.mock('./annex-http', () => host);
vi.mock('./annex-peer-auth', () => ({ readCallerOf: () => host }));
vi.mock('./annex-terminals', () => ({ MAX_PTY_INPUT_SIZE: 100, shells: host }));
vi.mock('./annex-controller-shells', () => ({ MAX_SHELLS_PER_CONNECTION: 2, SHELL_REATTACH_GRACE_MS: 30000 }));
vi.mock('./annex-phone-network', () => ({ NETWORK_CAPABILITY: { version: 1 } }));
vi.mock('./annex-client-info', () => ({ localAnnexClientInfo: () => ({ version: 'test' }) }));
vi.mock('./annex-snapshot-fields', () => ({ dispatcherAgentView: {} }));
vi.mock('./annex-chat-content-routes', () => ({ receivedArtifactPreviewsEnabled: () => false }));
vi.mock('./annex-chat-links', () => ({ MOBILE_LINK_MAX_ENTRIES: 10 }));
vi.mock('./annex-full-events', () => ({ FULL_EVENT_MAX_BYTES: 1024 }));
vi.mock('./agent-runtime/chat-files', () => ({ MAX_STAT_PATHS: 10 }));
vi.mock('./experimental-settings', () => ({ isGraduatedFeatureOn: () => true }));
vi.mock('./managed-provider-platform', () => ({ managedProviderPlatformCapability: () => ({}) }));
vi.mock('./mobile-attachments', () => ({ MOBILE_ATTACHMENTS_CAPABILITY: {} }));
vi.mock('./mobile-control', () => ({ MOBILE_COMMAND_MAX_ENTRIES: 10, MOBILE_COMMAND_TTL_MS: 5000 }));
vi.mock('./mobile-dispatcher', () => ({ dispatcherCapability: () => ({}) }));
vi.mock('./mobile-grant-requests', () => ({ GRANT_REQUEST_OPENED_EVENT: 'open', GRANT_REQUEST_RESOLVED_EVENT: 'resolved' }));
vi.mock('./mobile-helper-routing', () => ({ helperRoutingCapability: () => ({}) }));
vi.mock('./mobile-project-links', () => ({ MOBILE_PROJECT_LINKS_EVENT: 'links' }));

let ws: WebSocket;
const sent = () => frames.safeSend.mock.calls.map(([, json]) => JSON.parse(json));

beforeEach(() => {
  ws = { terminate: vi.fn() } as unknown as WebSocket;
  sockets.socketStillPaired.mockReturnValue(true);
  sockets.isPhoneSocket.mockReturnValue(true);
  frames.safeSend.mockReturnValue(true);
  frames.handOffEntityPatch.mockReturnValue(true);
  frames.holdFirstFrames.mockImplementation(socket => frames.heldFrames.set(socket, {}));
  leases.sessionKey.mockReturnValue('key');
  replay.getLastSeq.mockReturnValue(3);
  replay.getEventsKeptSince.mockReturnValue([]);
  host.advertisedHosts.mockReturnValue(['lan', 'vpn']);
});

afterEach(() => {
  leases.tier2Owed.clear();
  snapshot.snapshotDirtyThroughSeq = snapshot.snapshotUnpatchedThroughSeq = -1;
  snapshot.snapshotPublishedRevision = 4;
  sockets.tlsServer = {};
  host.serverPort = 1234;
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('resume negotiation', () => {
  it('accepts only unsigned decimal cursors and keeps invalid offers distinct from absent ones', () => {
    for (const input of [null, '', '-1', '1.0', '1e2', ' 1', '1x']) expect(parseCursor(input)).toBeUndefined();
    expect(parseCursor('000')).toBe(0);
    configureMobileResume(ws, new URLSearchParams('sessionId=bad&progressive=0'));
    expect(wsResumeOffers.has(ws)).toBe(false);
    expect(leases.wsSessionIds.has(ws)).toBe(false);
    expect(frames.wsProgressive.has(ws)).toBe(false);
    leases.validSessionId.mockReturnValue(true);
    configureMobileResume(ws, new URLSearchParams('sessionId=s&sinceSeq=&epoch=e&capsHash=h&progressive=1'));
    expect(wsResumeOffers.get(ws)).toStrictEqual({ since: undefined, epoch: 'e', sessionId: 's', capsHash: 'h' });
    expect(frames.wsProgressive.has(ws)).toBe(true);
    expect(frames.setProgressiveSeen).toHaveBeenCalledWith(true);
  });

  it('does not grant progressive snapshots to desktops', () => {
    sockets.isPhoneSocket.mockReturnValue(false);
    configureMobileResume(ws, new URLSearchParams('progressive=1&sinceSeq=42'));
    expect(wsResumeOffers.get(ws)?.since).toBe(42);
    expect(frames.wsProgressive.has(ws)).toBe(false);
    expect(frames.setProgressiveSeen).not.toHaveBeenCalled();
  });

  it('binds the advertised capabilities and network hints to the paired caller and live TLS endpoints', async () => {
    const ctx = { mobilePrincipal: 'phone' } as AnnexRouteContext;
    host.handoffControlAvailable.mockReturnValue(true);
    host.networkEnabled.mockReturnValue(true);
    await handleMobileCapabilitiesRoute(ctx);
    expect(host.handoffControlAvailable).toHaveBeenCalledWith('phone');
    expect(host.sendConditionalJson).toHaveBeenCalledWith(ctx, host.waiting, expect.objectContaining({
      controlAvailable: true, controlAuth: 'mtls-pinned-client', network: { version: 1 },
      routes: { hosts: ['lan', 'vpn'], port: 1234 }, handoffs: expect.objectContaining({ enabled: true }),
      idempotency: { scope: 'peer-and-epoch', maxEntries: 10, ttlMs: 5000 },
      richContent: expect.objectContaining({ enabled: true, maximumBytes: 8388608 }),
      agentArtifacts: {
        version: 1, enabled: true, listPath: '/api/v1/mobile/agent-artifacts',
        manifestPath: '/api/v1/mobile/agent-artifacts/{artifactId}/versions/{version}/manifest',
        assetPath: '/api/v1/mobile/agent-artifacts/{artifactId}/versions/{version}/files/{path}',
        dataPath: '/api/v1/mobile/agent-artifacts/{artifactId}/data',
        commentsPath: '/api/v1/mobile/agent-artifacts/{artifactId}/comments',
        commentReplyPath: '/api/v1/mobile/agent-artifacts/{artifactId}/comments/{threadId}/replies',
        mentionTargetsPath: '/api/v1/mobile/agent-artifacts/mention-targets',
        wsEvent: 'agent-artifact:changed',
        presentation: {
          version: 1,
          snapshotField: 'artifactPresentations',
          event: 'agent-artifact:presented',
        },
        caps: { snapshotBytes: 33554432, files: 500, pathBytes: 240, keyBytes: 256, valueBytes: 262144, envelopeBytes: 524288, storeBytes: 5242880, keys: 1024 },
      },
    }));
    host.networkEnabled.mockReturnValue(false);
    for (const [tls, port, hosts] of [[null, 1234, ['lan']], [{}, 0, ['lan']], [{}, 1234, []]] as const) {
      sockets.tlsServer = tls;
      host.serverPort = port;
      host.advertisedHosts.mockReturnValue(hosts);
      await handleMobileCapabilitiesRoute({} as AnnexRouteContext);
      const caps = host.sendConditionalJson.mock.lastCall![2];
      expect(caps.controlAvailable).toBe(false);
      expect(caps).not.toHaveProperty('routes');
      expect(caps).not.toHaveProperty('network');
    }
  });

  it.each(['etag', 'hash', 'stale'])('compares the offered %s against the phone-specific capabilities', async mode => {
    sockets.wsPeerFingerprints.set(ws, 'phone');
    await handleMobileCapabilitiesRoute({ mobilePrincipal: 'phone' } as AnnexRouteContext);
    const capsEtag = weakEtag(JSON.stringify(host.sendConditionalJson.mock.lastCall![2]));
    const capsHash = mode === 'etag' ? capsEtag : mode === 'hash' ? capsEtag.slice(3, -1) : null;
    expect(replayToMobile(ws, 'e', 3, { offer: { epoch: 'e', sessionId: 's', capsHash }, reattachedLease: true })).toBe('ok');
    expect(sent()[0]).toEqual({ type: 'resume:ok', payload: {
      version: 1, epoch: 'e', sessionId: 's', reattachedLease: true, fromSeq: 3, toSeq: 3, count: 0,
      capsMatched: mode !== 'stale', capsEtag, ...(mode === 'stale' && { capabilitiesChanged: true }),
    } });
  });
});

describe('replay integrity', () => {
  it('counts serialized UTF-8 bytes and envelope overhead, including the exact limit', () => {
    const blocked = (payload: unknown) => cannotBeReplayed({ type: 'chat:event', payload });
    expect(blocked('界'.repeat(34))).toBe(false);
    expect(blocked('界'.repeat(34) + 'a')).toBe(true);
    expect(blocked('a'.repeat(102))).toBe(false);
    expect(blocked('a'.repeat(103))).toBe(true);
    expect(blocked(null)).toBe(true);
    expect(cannotBeReplayed({ type: 'other', payload: null })).toBe(false);
  });

  it.each([-1, 4, 1.5, NaN, '1', null])('rejects cursor %j before fetching events', since => {
    expect(replayToMobile(ws, 'e', since, {})).toBe('gap');
    expect(sent()).toEqual([{ type: 'replay:gap', epoch: 'e', reason: 'invalid_cursor', oldestAvailable: 1, lastSeq: 3 }]);
    expect(replay.getEventsKeptSince).not.toHaveBeenCalled();
  });

  it('distinguishes stale epoch, evicted history and legacy gap framing', () => {
    replay.getEventsKeptSince.mockReturnValue(null);
    replayToMobile(ws, 'old', 1, {});
    expect(replay.getEventsKeptSince).not.toHaveBeenCalled();
    replayToMobile(ws, 'e', 1, {});
    replayToMobile(ws, 'e', 1);
    expect(sent().map(f => f.reason)).toEqual(['epoch_mismatch', 'evicted', undefined]);
    expect(sent()[2]).toEqual({ type: 'replay:gap', epoch: 'e', oldestAvailable: 1, lastSeq: 3 });
  });

  it.each(['controllers', 'observers'])('skips withheld %s events but requires a gap for their intended audience', audience => {
    const controller = audience === 'controllers';
    frames.canObserveAgentState.mockReturnValue(controller);
    sockets.controlStillAllowed.mockReturnValue(!controller);
    replay.getEventsKeptSince.mockReturnValue([
      { seq: 1, type: 'chat:event', payload: null, audience },
      { seq: 3, type: 'notice', payload: { message: 'ok' }, tc: 'trace', audience },
    ]);
    expect(replayToMobile(ws, 'e', 0)).toBe('ok');
    expect(sent()).toEqual([
      { type: 'replay:start', epoch: 'e', fromSeq: 1, toSeq: 3, count: 3 },
      { type: 'seq:skipped', seq: 1, replayed: true }, { type: 'seq:skipped', seq: 2, replayed: true },
      { type: 'notice', seq: 3, payload: { message: 'ok' }, tc: 'trace', replayed: true },
      { type: 'replay:end', epoch: 'e' },
    ]);
    expect(frames.safeSend.mock.calls.map(c => c[2].seq)).toEqual([undefined, 1, 2, 3, undefined]);
    frames.canObserveAgentState.mockReturnValue(true);
    sockets.controlStillAllowed.mockReturnValue(true);
    expect(replayToMobile(ws, 'e', 0, {})).toBe('gap');
    expect(sent().slice(5)).toEqual([expect.objectContaining({ reason: 'unreplayable' })]);
  });

  it('limits missing sequences, discounting retained events', () => {
    replay.getLastSeq.mockReturnValue(2001);
    replay.getEventsKeptSince.mockReturnValue([{ seq: 1, type: 'notice', payload: {} }]);
    expect(replayToMobile(ws, 'e', 0)).toBe('ok');
    expect(frames.safeSend).toHaveBeenCalledTimes(2003);
    replay.getLastSeq.mockReturnValue(2002);
    expect(replayToMobile(ws, 'e', 0)).toBe('gap');
    expect(frames.safeSend).toHaveBeenCalledTimes(2004);
  });

  it.each(['legacy', 'retry', 'resume'])('hands entity patches off once with trace and %s delivery rules', mode => {
    frames.heldFrames.set(ws, { retrying: mode === 'retry' });
    replay.getEventsKeptSince.mockReturnValue([{ seq: 3, type: 'agent:updated', payload: { id: 'a' }, tc: 't' }]);
    expect(replayToMobile(ws, 'e', 2, mode === 'resume' ? {} : undefined)).toBe('ok');
    expect(frames.handOffEntityPatch).toHaveBeenCalledWith(ws, 'agent:updated', { id: 'a' }, 3,
      { tc: 't', replayed: true }, mode === 'legacy');
    expect(sent().map(f => f.type)).toEqual(['replay:start', 'replay:end']);
  });

  it('requires both a current revision and a covered cursor at the dirty frontier', () => {
    snapshot.snapshotDirtyThroughSeq = 2;
    expect(replayToMobile(ws, 'e', 2, {})).toBe('gap');
    expect(replayToMobile(ws, 'e', 3, {})).toBe('ok');
    const cursor = { revision: 4, seq: 2 };
    expect(replayToMobile(ws, 'e', 2, { snapshot: { ...cursor, revision: 3 } })).toBe('gap');
    expect(replayToMobile(ws, 'e', 1, { snapshot: cursor })).toBe('gap');
    expect(replayToMobile(ws, 'e', 2, { snapshot: cursor })).toBe('ok');
    expect(replayToMobile(ws, 'e', 2, { snapshot: cursor, needsSnapshot: true })).toBe('gap');
    expect(replayToMobile(ws, 'e', 1)).toBe('ok');
  });

  it('lets progressive sockets cover published patches but not unpatched changes', () => {
    snapshot.snapshotPublishedRevision = 2;
    snapshot.snapshotDirtyThroughSeq = 3;
    snapshot.snapshotUnpatchedThroughSeq = 1;
    expect(replayToMobile(ws, 'e', 3, {})).toBe('gap');
    frames.wsProgressive.add(ws);
    expect(replayToMobile(ws, 'e', 2, {})).toBe('ok');
    expect(replayToMobile(ws, 'e', 1, {})).toBe('gap');
    expect(replayToMobile(ws, 'e', 1, { snapshot: { revision: 2, seq: 1 } })).toBe('ok');
    snapshot.snapshotPublishedRevision = 1;
    expect(replayToMobile(ws, 'e', 2, {})).toBe('gap');
  });
});

describe('resume and foreground lifecycle', () => {
  it.each([1, 2, 3, 4])('terminates at failed frame %i without issuing a cursor or releasing live traffic', failAt => {
    let count = 0;
    frames.safeSend.mockImplementation(() => ++count !== failAt);
    resumeMobileSocket(ws, 'e', 2, { offer: { epoch: 'e', capsHash: null } });
    expect(count).toBe(failAt);
    expect(replay.recordReplay).toHaveBeenCalledWith('send_failed');
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(frames.releaseFrames).not.toHaveBeenCalled();
    expect(frames.issuePrivateStreamScope).not.toHaveBeenCalled();
  });

  it.each(['throw', 'unpaired', 'patch'])('stops resume on %s without sending a successful end', failure => {
    replay.getEventsKeptSince.mockReturnValue([{ seq: 3, type: 'agent:updated', payload: {} }]);
    if (failure === 'throw') frames.safeSend.mockImplementation(() => { throw Error('closed'); });
    if (failure === 'unpaired') sockets.socketStillPaired.mockReturnValueOnce(true).mockReturnValue(false);
    if (failure === 'patch') frames.handOffEntityPatch.mockReturnValue(false);
    resumeMobileSocket(ws, 'e', 2, {});
    expect(sent().map(f => f.type)).toEqual(['replay:start']);
    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(replay.recordReplay).toHaveBeenCalledWith('send_failed');
  });

  it('holds a gap for the first snapshot only while still paired', () => {
    resumeMobileSocket(ws, 'old', 1, {});
    expect(frames.heldFrames.get(ws).requireFreshSnapshot).toBe(true);
    expect(frames.firstSnapshotWaiters.has(ws)).toBe(true);
    expect(snapshot.sendFirstSnapshot).toHaveBeenCalledWith(ws);
    expect(frames.releaseFrames).not.toHaveBeenCalled();
    sockets.socketStillPaired.mockReturnValue(false);
    resumeMobileSocket(ws, 'old', 1, {});
    expect(snapshot.sendFirstSnapshot).toHaveBeenCalledOnce();
    expect(frames.safeSend).toHaveBeenCalledOnce();
    expect(ws.terminate).toHaveBeenCalledOnce();
  });

  it.each([true, false])('commits the cursor before releasing live frames, preserving tier two debt when owed=%s', owed => {
    leases.tier2Owed.add('key');
    leases.owesTier2.mockReturnValue(owed);
    resumeMobileSocket(ws, 'e', 2, {});
    expect(frames.safeSend).toHaveBeenLastCalledWith(ws, JSON.stringify({ type: 'replay:end', epoch: 'e', lastSeq: 3 }),
      { duringResume: true, seq: 3, snapshotRevision: 4 });
    expect(leases.owesTier2).toHaveBeenCalledWith(ws, 2);
    expect(leases.tier2Owed.has('key')).toBe(owed);
    expect(frames.releaseFrames).toHaveBeenCalledWith(ws);
    expect(frames.issuePrivateStreamScope).toHaveBeenCalledWith(ws);
    expect(frames.releaseFrames.mock.invocationCallOrder[0]).toBeGreaterThan(frames.safeSend.mock.invocationCallOrder.at(-1)!);
    expect(frames.releaseFrames).toHaveBeenCalledBefore(frames.issuePrivateStreamScope);
  });

  it('ignores unknown sessions and expires a lease exactly at its deadline', () => {
    vi.spyOn(Date, 'now').mockReturnValue(100);
    const lease = { expiresAt: 100, parkedAtSeq: 1 };
    leases.wsSessionIds.set(ws, 's');
    foregroundMobileSocket(ws, { sessionId: 's' });
    frames.parkedSockets.set(ws, lease);
    foregroundMobileSocket(ws, { sessionId: 'other' });
    expect(leases.endBackgroundLease).not.toHaveBeenCalled();
    foregroundMobileSocket(ws, { sessionId: 's' });
    expect(leases.endBackgroundLease).toHaveBeenCalledWith(lease);
    expect(leases.forgetBackgroundLease).not.toHaveBeenCalled();
    expect(host.resume).not.toHaveBeenCalled();
  });

  it.each([undefined, 0])('resumes shells and replays from %s or the parked cursor with its snapshot', sinceSeq => {
    snapshot.snapshotDirtyThroughSeq = 3;
    const lease = { expiresAt: Infinity, parkedAtSeq: 2, snapshot: { seq: 0, revision: 4 } };
    const start = vi.fn();
    leases.wsSessionIds.set(ws, 's');
    leases.wsLiveness.set(ws, { start });
    frames.parkedSockets.set(ws, lease);
    foregroundMobileSocket(ws, { sessionId: 's', sinceSeq });
    expect(leases.forgetBackgroundLease).toHaveBeenCalledWith(lease);
    expect(start).toHaveBeenCalledOnce();
    expect(replay.getEventsKeptSince).toHaveBeenCalledWith(sinceSeq ?? 2);
    expect(replay.recordReplay).toHaveBeenCalledWith('ok');
    expect(host.resume).toHaveBeenCalledWith(ws);
  });
});
