import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ANNEX_STREAM_SCOPE_FRAME } from '../../shared/annex-stream-scope';
import { GROUP_CHANGE_EVENTS_FEATURE, ROSTER_CHANGED_EVENT } from '../../shared/group-change-events';
import { IMPORT_CHANGE_EVENTS_FEATURE, PROJECT_IMPORTS_CHANGED_EVENT } from '../../shared/import-change-events';
import { ANNEX_FRAME_MAX_BYTES } from '../../shared/icon-limits';
import { recordBroadcast } from '../telemetry/annex-telemetry';
import { currentRequestTraceparent } from '../telemetry/facade';
import { _forgetSentPermissionsForTest } from './annex-chat-bounds';
import * as replay from './annex-event-replay';
import { resetFrameLogs } from './annex-frame-limits';
import * as live from './annex-live-frames';
import { agentPatch, networkPatch } from './annex-progressive-snapshot';
import { privateStreamScopes } from './annex-sockets';
import { logFailure } from './log-failure';

const host = vi.hoisted(() => ({
  wss: { clients: new Set<WebSocket>() }, serverGeneration: 1, tlsServer: {},
  wsAuthTypes: new WeakMap<WebSocket, string>(), wsPeerFingerprints: new WeakMap<WebSocket, string>(),
  wsPeerPins: new WeakMap<WebSocket, string>(), mobileSessionPeers: new Set<string>(),
  streamScopeRequested: new WeakSet<WebSocket>(), reverseSockets: new WeakSet<WebSocket>(),
  phones: new WeakSet<WebSocket>(), revoked: new WeakSet<WebSocket>(),
  findPairedPeer: vi.fn(() => ({ kind: 'desktop', networkPending: false })),
  pairingCurrent: vi.fn(() => true), controls: vi.fn(() => true),
  member: vi.fn(() => true), network: vi.fn(() => true),
  follows: vi.fn<(fingerprint: string, feature: string) => boolean>(),
  changed: vi.fn<() => Promise<string[]>>(),
}));
vi.mock('./annex-sockets', async () => {
  const { AnnexStreamScopes } = await import('./annex-stream-scope');
  return {
    ...host, get serverGeneration() { return host.serverGeneration; }, get tlsServer() { return host.tlsServer; },
    humanPairings: { capture: () => ({ current: host.pairingCurrent }) },
    privateStreamScopes: new AnnexStreamScopes<WebSocket>(),
    streamScopeOwner: (...args: string[]) => JSON.stringify(args),
    isPhoneSocket: (ws: WebSocket) => host.phones.has(ws),
    controlStillAllowed: (ws: WebSocket) => !host.revoked.has(ws),
    socketStillPaired: (ws: WebSocket) => !host.revoked.has(ws),
  };
});
vi.mock('./annex-settings', () => ({ networkEnabled: host.network }));
vi.mock('./annex-peers', () => ({ controlsThisMachine: host.controls }));
vi.mock('./annex-phone-network', () => ({ isPhoneMember: host.member, networkForPhone: (id: string) => ({ id }) }));
vi.mock('./annex-control', () => ({ peerAgreedFeature: host.follows }));
vi.mock('./group-project-roster', () => ({ groupProjectRoster: { changedForReaders: host.changed } }));
vi.mock('./annex-controller-shells', () => ({ TERMINAL_UNAVAILABLE: 'unavailable' }));
vi.mock('./pty-manager', () => ({}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ currentRequestTraceparent: vi.fn() }));
vi.mock('../telemetry/annex-telemetry', () => ({
  recordBroadcast: vi.fn(), recordToolInputSize: vi.fn(), recordFrameOverLimit: vi.fn(),
}));
// Keep the real encoding, replay and size checks with a small wire budget.
vi.mock('../../shared/icon-limits', () => ({ ANNEX_FRAME_MAX_BYTES: 4096, MOBILE_WS_FRAME_MAX_BYTES: 8192, SNAPSHOT_FRAME_MAX_BYTES: 4096 }));

const trace = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';

function connect(id: string, kind: 'desktop' | 'phone' | 'progressive' = 'desktop') {
  const send = vi.fn<(data: string) => void>();
  const terminate = vi.fn();
  const socket = Object.assign(new EventEmitter(), { readyState: Number(WebSocket.OPEN), send, terminate });
  const ws = socket as unknown as WebSocket;
  host.wss.clients.add(ws);
  host.wsPeerFingerprints.set(ws, id);
  host.wsAuthTypes.set(ws, 'mtls');
  host.wsPeerPins.set(ws, 'pin');
  if (kind !== 'desktop') host.phones.add(ws);
  if (kind === 'progressive') live.wsProgressive.add(ws);
  return { ws, send, terminate, close: () => { socket.readyState = WebSocket.CLOSED; },
    frames: () => send.mock.calls.map(([data]) => JSON.parse(data)) };
}

afterEach(() => {
  privateStreamScopes.clear();
  host.wss.clients.clear();
  host.mobileSessionPeers.clear();
  host.serverGeneration = 1;
  host.tlsServer = {};
  live.firstSnapshotWaiters.clear();
  live.phoneVisibleAgents.clear();
  live.withdrawnAgents.clear();
  replay.reset();
  resetFrameLogs();
  _forgetSentPermissionsForTest();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('only encodes canvas snapshots while there is an audience, once for all followers', () => {
  const encode = vi.fn(() => ({ canvasId: 'board', views: [] }));
  const message = { type: 'canvas:state', payload: { projectId: 'p', state: { toJSON: encode } } };
  live.broadcastWs(message);
  expect(encode).not.toHaveBeenCalled();

  const a = connect('a');
  const b = connect('b');
  live.broadcastWs(message);
  expect(encode).toHaveBeenCalledTimes(1);
  expect(a.frames()).toEqual([{ type: 'canvas:state', payload: { projectId: 'p', state: { canvasId: 'board', views: [] } } }]);
  expect(b.frames()).toEqual(a.frames());

  host.wss.clients.clear();
  live.broadcastWs({ type: 'canvas:state', payload: { ...message.payload, scope: 'global', projectId: null } });
  expect(encode).toHaveBeenCalledTimes(1);
});

describe('baseline and replay cursors', () => {
  it('holds sequenced events in order behind the baseline, but lets replies through', () => {
    const { ws, frames } = connect('a');
    replay.pushEvent('first', {});
    live.holdFirstFrames(ws);
    live.firstSnapshotWaiters.add(ws);
    live.broadcastAndBuffer('next', { n: 2 });
    live.broadcastWs({ type: 'snapshot' });
    live.safeSend(ws, '{"type":"ack"}');
    expect(frames()).toEqual([{ type: 'ack' }]);
    const { cursor } = live.heldFrames.get(ws)!;
    expect(cursor).toBe(1);
    live.sendWithCursor(ws, '{"type":"snapshot"}', cursor, 0);
    live.releaseFrames(ws);
    expect(frames()).toEqual([{ type: 'ack' }, { type: 'snapshot' }, { type: 'next', payload: { n: 2 }, seq: 2 }]);
    expect(live.wsSnapshotCursor.get(ws)).toEqual({ seq: 1, revision: 0 });
    expect(live.wsDeliveredSeq.get(ws)).toBe(2);
    expect(live.heldFrames.has(ws)).toBe(false);
    expect(live.firstSnapshotWaiters.has(ws)).toBe(false);
  });

  it('does not advance past a failed handoff or gap until a fresh snapshot', () => {
    const { ws, send } = connect('a');
    live.sendWithCursor(ws, '{}', 2, 3);
    send.mockImplementationOnce(() => { throw new Error('closed'); });
    expect(live.broadcastFrame('update', '{}', undefined, undefined, undefined, 3)).toBe(1);
    live.sendWithCursor(ws, '{}', 4);
    expect(live.wsDeliveredSeq.get(ws)).toBe(2);
    live.sendWithCursor(ws, '{}', 6, 5);
    expect(live.wsDeliveredSeq.get(ws)).toBe(6);
    expect(live.wsSnapshotCursor.get(ws)).toEqual({ seq: 6, revision: 5 });
  });

  it('drops the whole backlog on count overflow without hiding the replay gap', () => {
    const { ws, frames } = connect('a');
    live.holdFirstFrames(ws);
    const held = live.heldFrames.get(ws)!;
    for (let i = 1; i <= 10_000; i++) live.holdFrame(held, '{}', undefined, i);
    expect(held.frames).toHaveLength(10_000);
    live.holdFrame(held, '{}', undefined, 10_001);
    expect(held).toMatchObject({ frames: [], bytes: 0, cursor: 0 });
    live.holdFrame(held, '{"seq":10002}', undefined, 10_002);
    live.sendWithCursor(ws, '{}', held.cursor, 1);
    live.releaseFrames(ws);
    expect(frames()).toEqual([{}, { seq: 10_002 }]);
    expect(live.wsDeliveredSeq.get(ws)).toBe(0);
  });
});

describe('private streams', () => {
  it('issues one socket-bound scope after the baseline and retires it on server restart', () => {
    const { ws, frames } = connect('peer');
    const other = connect('other');
    host.streamScopeRequested.add(ws);
    live.issuePrivateStreamScope(ws);
    expect(frames()).toEqual([]);
    live.holdFirstFrames(ws);
    live.sendWithCursor(ws, '{}', 0, 0);
    live.issuePrivateStreamScope(ws);
    expect(frames()).toEqual([{}]);
    live.releaseFrames(ws);
    live.issuePrivateStreamScope(ws);
    live.issuePrivateStreamScope(ws);
    const token = privateStreamScopes.tokenFor(ws);
    expect(token).toBeTruthy();
    expect(frames()).toEqual([{}, { type: ANNEX_STREAM_SCOPE_FRAME, payload: { version: 1, token } }]);
    expect(other.frames()).toEqual([]);
    expect(replay.getLastSeq()).toBe(0);
    const lease = privateStreamScopes.capture(token, JSON.stringify(['peer', 'pin', 'direct']));
    host.serverGeneration++;
    expect(() => lease.current()).toThrow('annex_stream_scope_retired');
  });

  it('keeps observations out of shared replay and sends only a cursor to phones', () => {
    const a = connect('a'), b = connect('b'), phone = connect('m', 'phone');
    live.broadcastAndBuffer('agent:observation', { private: true }, trace, new Map([[a.ws, () => true]]));
    expect(a.frames()).toEqual([{ type: 'agent:observation', seq: 1, payload: { private: true }, tc: trace }]);
    expect(b.frames()).toEqual([]);
    expect(phone.frames()).toEqual([{ type: 'seq:skipped', seq: 1 }]);
    expect(replay.getEventsSince(0)).toEqual([expect.objectContaining({ payload: null, audience: 'observers', seq: 1 })]);
    expect(replay.getEventsSince(0)![0]).not.toHaveProperty('tc');
  });
});

describe('phone patches', () => {
  it('renders network membership on release and never buffers a device view', () => {
    const a = connect('a', 'progressive'), b = connect('b', 'progressive');
    const legacy = connect('c', 'phone'), desktop = connect('d');
    live.holdFirstFrames(b.ws);
    live.broadcastAndBuffer('network:updated', {}, trace);
    expect(a.frames()).toEqual([{ type: 'network:updated', seq: 1, payload: networkPatch({ id: 'a' }), tc: trace }]);
    expect(desktop.frames()).toEqual([]);
    expect(legacy.frames()).toEqual([{ type: 'seq:skipped', seq: 1 }]);
    expect(b.frames()).toEqual([]);
    host.member.mockReturnValue(false);
    live.releaseFrames(b.ws);
    expect(b.frames()).toEqual([{ type: 'seq:skipped', seq: 1 }]);
    expect(replay.getEventsSince(0)![0].payload).toEqual({});
  });

  it('withholds unseen rows through withdrawal, then tracks re-added and removed rows', () => {
    const { ws, frames } = connect('a', 'progressive');
    const key = live.agentKey('p', 'a');
    const row = agentPatch('p', 'a', { name: 'private' });
    live.withdrawnAgents.set(key, 7);
    const deliver = (seq: number, payload = row) => live.handOffEntityPatch(ws, 'agent:updated', payload, seq, { replayed: true, tc: trace }, false);
    expect(deliver(7)).toBe(true);
    expect(frames()).toEqual([{ type: 'seq:skipped', seq: 7, replayed: true }]);
    expect(live.phoneVisibleAgents.has(key)).toBe(false);
    deliver(8);
    expect(live.phoneVisibleAgents.has(key)).toBe(true);
    expect(frames()[1]).toEqual({ type: 'agent:updated', seq: 8, payload: row, replayed: true, tc: trace });
    deliver(9, agentPatch('p', 'a', null));
    expect(live.phoneVisibleAgents.has(key)).toBe(false);
    expect(frames()[2].payload.deleted).toBe(true);
  });
});

describe('revocation at handoff', () => {
  it.each([
    ['bearer', (ws: WebSocket) => host.wsAuthTypes.set(ws, 'bearer')],
    ['missing identity', (ws: WebSocket) => host.wsPeerFingerprints.delete(ws)],
    ['not requested', (ws: WebSocket) => host.streamScopeRequested.delete(ws)],
  ] as const)('does not issue a private scope for %s', (_, deny) => {
    const { ws, frames } = connect('peer');
    live.sendWithCursor(ws, '{}', 0, 1);
    host.streamScopeRequested.add(ws);
    deny(ws);
    live.issuePrivateStreamScope(ws);
    expect(frames()).toEqual([{}]);
    expect(privateStreamScopes.tokenFor(ws)).toBeUndefined();
  });

  it.each([
    ['TLS replacement', () => { host.tlsServer = {}; }],
    ['re-pairing', () => host.pairingCurrent.mockReturnValue(false)],
    ['revocation', ({ ws }: ReturnType<typeof connect>) => host.revoked.add(ws)],
    ['disconnect', ({ close }: ReturnType<typeof connect>) => close()],
  ] as const)('invalidates a reverse subscription after %s', (_, retire) => {
    const peer = connect('peer');
    host.reverseSockets.add(peer.ws);
    host.streamScopeRequested.add(peer.ws);
    live.sendWithCursor(peer.ws, '{}', 7, 3);
    live.issuePrivateStreamScope(peer.ws);
    const lease = privateStreamScopes.capture(peer.frames()[1].payload.token, JSON.stringify(['peer', 'pin', 'reverse']));
    const retired = vi.fn();
    lease.onRetired(retired);
    retire(peer);
    expect(() => lease.current()).toThrow('annex_stream_scope_retired');
    expect(retired).toHaveBeenCalledOnce();
  });

  it.each([
    ['closed', ({ close }: ReturnType<typeof connect>) => close()],
    ['bearer', ({ ws }: ReturnType<typeof connect>) => host.wsAuthTypes.set(ws, 'bearer')],
    ['unidentified', ({ ws }: ReturnType<typeof connect>) => host.wsPeerFingerprints.delete(ws)],
    ['phone', () => host.findPairedPeer.mockReturnValue({ kind: 'phone', networkPending: false })],
    ['pending', () => host.findPairedPeer.mockReturnValue({ kind: 'desktop', networkPending: true })],
    ['session only', () => host.mobileSessionPeers.add('peer')],
    ['wrong direction', () => host.controls.mockReturnValue(false)],
    ['retired', ({ ws }: ReturnType<typeof connect>) => host.revoked.add(ws)],
  ] as const)('denies an otherwise eligible observation reader when %s', (_, deny) => {
    const peer = connect('peer');
    expect(live.canObserveAgentState(peer.ws)).toBe(true);
    deny(peer);
    expect(live.canObserveAgentState(peer.ws)).toBe(false);
    live.broadcastAndBuffer('agent:observation', {}, undefined, new Map([[peer.ws, () => true]]));
    expect(replay.getLastSeq()).toBe(0);
    expect(peer.frames()).toEqual([]);
  });

  it('requires an explicit live audience even with another eligible desktop', () => {
    const { ws, frames } = connect('desktop');
    live.broadcastAndBuffer('agent:observation', {});
    live.broadcastAndBuffer('agent:observation', {}, undefined, new Map([[ws, () => false]]));
    expect(replay.getLastSeq()).toBe(0);
    live.broadcastAndBuffer('chat:event', { secret: true }, trace, new Map([[ws, () => false]]));
    expect(replay.getEventsSince(0)).toMatchObject([{ type: 'chat:event', payload: null, audience: 'controllers' }]);
    expect(frames()).toEqual([]);
  });

  it('rechecks each viewer after a synchronous retirement and again when releasing held bytes', () => {
    const a = connect('a'), b = connect('b'), c = connect('c');
    let valid = true, delayed = true;
    live.holdFirstFrames(c.ws);
    a.send.mockImplementationOnce(() => { valid = false; });
    const audience = new Map([[a.ws, () => true], [b.ws, () => valid], [c.ws, () => delayed]]);
    live.broadcastAndBuffer('chat:event', { text: 'private' }, trace, audience);
    expect(a.frames()).toEqual([{ type: 'chat:event', seq: 1, payload: { text: 'private' }, tc: trace }]);
    expect(b.frames()).toEqual([]);
    expect(live.heldFrames.get(c.ws)?.frames).toHaveLength(1);
    delayed = false;
    live.holdFrame(live.heldFrames.get(c.ws)!, '{}', () => { throw new Error('expired'); });
    live.broadcastWs({ type: 'public' });
    live.releaseFrames(c.ws);
    expect(c.frames()).toEqual([{ type: 'public' }]);
    expect(replay.getEventsSince(0)).toMatchObject([{ payload: null, audience: 'controllers' }]);
  });

  it('isolates private transport failures without logging the error or skipping the next viewer', () => {
    const a = connect('a'), b = connect('b');
    a.send.mockImplementationOnce(() => { throw new Error('private bytes'); });
    const audience = new Map([[a.ws, () => true], [b.ws, () => true]]);
    expect(live.broadcastFrame('private', '{}', undefined, undefined, audience)).toBe(1);
    expect(logFailure).not.toHaveBeenCalled();
    expect(b.frames()).toEqual([{}]);
  });

  it.each([true, false])('terminates an unpaired patch recipient (held = %s)', (held) => {
    const { ws, terminate, frames } = connect('a', 'progressive');
    if (held) live.holdFirstFrames(ws);
    else host.revoked.add(ws);
    expect(live.handOffEntityPatch(ws, 'project:updated', {}, 1, {}, true)).toBe(held);
    host.revoked.add(ws);
    live.releaseFrames(ws);
    expect(terminate).toHaveBeenCalledOnce();
    expect(frames()).toEqual([]);
  });

  it('counts patch failures without marking an unseen agent visible', () => {
    const { send } = connect('a', 'progressive');
    send.mockImplementationOnce(() => { throw new Error('closed'); });
    live.broadcastAndBuffer('agent:updated', agentPatch('p', 'a', {}));
    expect(live.phoneVisibleAgents.size).toBe(0);
    expect(recordBroadcast).toHaveBeenCalledWith('agent:updated', expect.any(Number), 1);
  });

  it('renders replay immediately during resume, honoring a disabled network', () => {
    const { ws, frames } = connect('a', 'progressive');
    live.holdFirstFrames(ws);
    host.network.mockReturnValue(false);
    expect(live.handOffEntityPatch(ws, 'network:updated', {}, 4, { replayed: true }, false)).toBe(true);
    expect(frames()).toEqual([{ type: 'seq:skipped', seq: 4, replayed: true }]);
  });
});

describe('subscriptions and backpressure', () => {
  it('sends a refresh only to open recipients of the right form and reports actual deliveries', () => {
    const a = connect('a'), b = connect('b'), closed = connect('closed'), inline = connect('inline');
    for (const peer of [a, b, closed]) live.wsIconRefs.add(peer.ws);
    closed.close();
    const sent = vi.fn();
    live.broadcastFrame('snapshot', '{}', 'refs', ws => ws !== b.ws, undefined, 9, 4, sent);
    expect(sent.mock.calls).toEqual([[a.ws]]);
    expect(a.frames()).toEqual([{}]);
    expect([...b.frames(), ...closed.frames(), ...inline.frames()]).toEqual([]);
    expect(live.wsSnapshotCursor.get(a.ws)).toEqual({ seq: 9, revision: 4 });
  });

  it('routes changes by negotiated feature and falls back to requested IDs on a failed comparison', async () => {
    const group = connect('group'), imports = connect('imports');
    await live.sendRosterChange(null);
    expect(host.changed).not.toHaveBeenCalled();
    host.follows.mockImplementation((id, feature) =>
      id === 'group' ? feature === GROUP_CHANGE_EVENTS_FEATURE : feature === IMPORT_CHANGE_EVENTS_FEATURE);
    host.changed.mockResolvedValueOnce([]).mockResolvedValueOnce(['b']).mockRejectedValueOnce(new Error('busy'));
    live.sendImportsChanged();
    await live.sendRosterChange(['a']);
    await live.sendRosterChange(['a', 'b']);
    await live.sendRosterChange(null);
    expect(group.frames()).toEqual([
      { type: ROSTER_CHANGED_EVENT, payload: { projectIds: ['b'] } },
      { type: ROSTER_CHANGED_EVENT, payload: { projectIds: null } },
    ]);
    expect(imports.frames()).toEqual([{ type: PROJECT_IMPORTS_CHANGED_EVENT, payload: {} }]);
  });

  it('suppresses parked traffic including replay boundaries but still answers commands', () => {
    const { ws, frames } = connect('a', 'progressive');
    live.parkedSockets.set(ws, { ws } as live.BackgroundLease);
    for (const message of [
      { type: 'snapshot' }, { type: 'chat:event' }, { type: 'pty:data' },
      { type: 'replay:start' }, { type: 'replay:end' }, { type: 'other', seq: 0 },
    ]) {
      live.broadcastWs(message);
      expect(live.safeSend(ws, JSON.stringify(message))).toBe(false);
    }
    expect(live.handOffEntityPatch(ws, 'network:updated', {}, 1, {}, false)).toBe(false);
    expect(live.safeSend(ws, '{"type":"ack"}')).toBe(true);
    expect(frames()).toEqual([{ type: 'ack' }]);
  });

  it('preserves replay trace context and bypasses holding only for resume or snapshot retry', () => {
    const { ws, frames } = connect('a');
    vi.mocked(currentRequestTraceparent).mockReturnValue(trace);
    live.holdFirstFrames(ws);
    const data = '{"type":"event","seq":1,"replayed":true,"tc":"original"}';
    live.safeSend(ws, data, { seq: 1 });
    expect(frames()).toEqual([]);
    live.safeSend(ws, data, { duringResume: true, seq: 1 });
    live.heldFrames.get(ws)!.retrying = true;
    live.safeSend(ws, '{"type":"replay:end"}');
    expect(frames()).toEqual([JSON.parse(data), { type: 'replay:end', tc: trace }]);
    expect(live.heldFrames.get(ws)?.frames).toHaveLength(1);
    live.broadcastAndBuffer('chat:event', { event: { type: 'status' } });
    expect(replay.getEventsSince(0)![0]).not.toHaveProperty('tc');
  });

  it('clears waiters even when the connection closes before release', () => {
    const { ws, close, frames } = connect('peer');
    live.holdFirstFrames(ws);
    live.firstSnapshotWaiters.add(ws);
    live.broadcastWs({ type: 'pending' });
    close();
    live.releaseFrames(ws);
    expect(live.safeSend(ws, '{}')).toBe(false);
    expect(frames()).toEqual([]);
    expect(live.firstSnapshotWaiters.has(ws)).toBe(false);
    expect(live.heldFrames.has(ws)).toBe(false);
  });

  it('accepts exactly 32 MiB held and drops the backlog one encoded byte later', () => {
    const { ws } = connect('a');
    live.holdFirstFrames(ws);
    const held = live.heldFrames.get(ws)!;
    const chunk = 'é'.repeat(512 * 1024);
    for (let i = 0; i < 32; i++) live.holdFrame(held, chunk);
    expect(held.bytes).toBe(32 * 1024 * 1024);
    live.holdFrame(held, 'x');
    expect(held).toMatchObject({ frames: [], bytes: 0, cursor: 0 });
  });
});

describe('wire and replay budgets', () => {
  it('uses the same canvas fallback for direct and broadcast sends', () => {
    const { ws, frames } = connect('a');
    const frame = JSON.stringify({ type: 'canvas:state', payload: { projectId: 'p', state: '界'.repeat(2000) } });
    live.safeSend(ws, frame);
    live.broadcastFrame('canvas:state', frame);
    const marker = { type: 'canvas:state', payload: { projectId: 'p', stateOmitted: { version: 1, reason: 'frame_limit', bytes: 6002 } } };
    expect(frames()).toEqual([marker, marker]);
  });

  it('reserves 1 KiB for the envelope and omits only stateless chat over the byte limit', () => {
    const { frames } = connect('a');
    const payload = { agentId: 'a', event: { sessionId: 's', seq: 88, type: 'agent_message', data: '界' } };
    const limit = ANNEX_FRAME_MAX_BYTES - 1024;
    payload.event.data += 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(payload)));
    live.broadcastAndBuffer('chat:event', payload);
    live.broadcastAndBuffer('chat:event', { ...payload, event: { ...payload.event, data: payload.event.data + '!' } });
    const status = { ...payload, event: { ...payload.event, type: 'status', data: 'x'.repeat(limit) } };
    live.broadcastAndBuffer('chat:event', status);
    const marker = { version: 1, originalType: 'chat:event', eventType: 'agent_message', agentId: 'a', sessionId: 's', eventSeq: 88, bytes: limit + 1 };
    expect(frames()).toEqual([
      { type: 'chat:event', payload, seq: 1 }, { type: 'frame:omitted', payload: marker, seq: 2 },
      { type: 'chat:event', payload: status, seq: 3 },
    ]);
    expect(replay.getEventsSince(0)?.map(({ payload }) => payload)).toEqual([payload, marker, status]);
  });

  it('bounds tool inputs before replay and delivery, leaving the original request untouched', () => {
    const { frames } = connect('a');
    const toolInput = { file: 'a', body: 'x'.repeat(70_000) };
    const request = { id: 'q', toolInput };
    live.broadcastAndBuffer('permission:request', request);
    live.broadcastAndBuffer('hook:event', { event: request });
    const bounded = { id: 'q', toolInput: { file: 'a' }, toolInputTruncated: { originalBytes: Buffer.byteLength(JSON.stringify(toolInput)) } };
    expect(frames().map(frame => frame.payload)).toEqual([bounded, { event: bounded }]);
    expect(replay.getEventsSince(0)?.map(({ payload }) => payload)).toEqual([bounded, { event: bounded }]);
    expect(request.toolInput.body.length).toBe(70_000);
  });

  it('preserves a permission card and its warning when the full input cannot be reviewed', () => {
    const { frames } = connect('a');
    const event = { type: 'permission_request', agentId: 'a', sessionId: 's',
      data: { requestId: 'q', title: 'Edit', rawInput: { file: 'a', body: 'x'.repeat(270_000) }, options: [] } };
    const payload = { agentId: 'a', event };
    live.broadcastAndBuffer('chat:event', payload);
    const [frame] = frames();
    expect(frame.type).toBe('chat:event');
    expect(frame.payload.event.data).toMatchObject({ requestId: 'q', description: expect.stringContaining('Incomplete input'),
      truncated: { originalBytes: Buffer.byteLength(JSON.stringify(payload)) } });
    expect(frame.payload.event.data.rawInput).toEqual({ file: 'a' });
    expect(replay.getEventsSince(0)![0].payload).toEqual(frame.payload);
  });

  it('skips live encoding and broadcast work when no socket is connected, while keeping replay buffering (#4481)', () => {
    const encode = vi.fn(() => ({ detail: 'live' }));
    live.broadcastWs({ type: 'status:ping', payload: { toJSON: encode } });
    expect(encode).not.toHaveBeenCalled();
    expect(live.broadcastFrame('pty:data', '{"type":"pty:data"}')).toBe(0);
    expect(recordBroadcast).not.toHaveBeenCalled();

    live.broadcastAndBuffer('pty:data', { agentId: 'a', data: 'chunk', outputSeq: 1 });
    live.broadcastAndBuffer('agent:updated', agentPatch('p', 'a', {}));
    expect(replay.getEventsSince(0)).toHaveLength(2);
    expect(recordBroadcast).not.toHaveBeenCalled();

    const { frames } = connect('a');
    live.broadcastAndBuffer('pty:data', { agentId: 'a', data: 'live', outputSeq: 2 });
    expect(frames()).toEqual([{ type: 'pty:data', payload: { agentId: 'a', data: 'live', outputSeq: 2 }, seq: 3 }]);
    expect(recordBroadcast).toHaveBeenCalledTimes(1);
  });

  it('pauses pty:data for a socket over PTY_SEND_BUFFER_MAX_BYTES until drained and re-synced with a snapshot (#4481)', () => {
    const slow = connect('slow');
    const fast = connect('fast');
    const slowSock = slow.ws as unknown as { bufferedAmount: number };
    const fastSock = fast.ws as unknown as { bufferedAmount: number };
    slowSock.bufferedAmount = 0;
    fastSock.bufferedAmount = 0;

    // Establish initial snapshot cursor on both sockets.
    live.sendWithCursor(slow.ws, '{"type":"snapshot","seq":0}', 0, 1);
    live.sendWithCursor(fast.ws, '{"type":"snapshot","seq":0}', 0, 1);
    slow.send.mockClear();
    fast.send.mockClear();

    // Slow socket exceeds backpressure limit: pty:data is skipped for slow only, state frames still go through.
    slowSock.bufferedAmount = live.PTY_SEND_BUFFER_MAX_BYTES;
    live.broadcastAndBuffer('pty:data', { agentId: 'a', data: 'burst-1', outputSeq: 1 });
    expect(live.ptyBackpressuredSockets.has(slow.ws)).toBe(true);
    expect(live.ptyBackpressuredSockets.has(fast.ws)).toBe(false);
    expect(slow.frames()).toEqual([]);
    expect(fast.frames()).toEqual([{ type: 'pty:data', payload: { agentId: 'a', data: 'burst-1', outputSeq: 1 }, seq: 1 }]);
    // Delivered cursor on slow socket stays at 0 (does not advance past skipped pty:data).
    expect(live.wsDeliveredSeq.get(slow.ws)).toBe(0);

    // State frames still reach the slow socket, and pty:data remains paused even after draining until re-synced.
    slowSock.bufferedAmount = 0;
    live.broadcastAndBuffer('permission:request', { id: 'p1', toolName: 'Bash' });
    live.broadcastAndBuffer('pty:data', { agentId: 'a', data: 'burst-2', outputSeq: 2 });
    expect(slow.frames()).toEqual([{ type: 'permission:request', payload: { id: 'p1', toolName: 'Bash' }, seq: 2 }]);
    expect(fast.frames().map(f => f.type)).toEqual(['pty:data', 'permission:request', 'pty:data']);

    // A snapshot while still over the limit does not unpause backpressure.
    slowSock.bufferedAmount = live.PTY_SEND_BUFFER_MAX_BYTES + 1;
    live.sendWithCursor(slow.ws, '{"type":"snapshot","seq":3}', 3, 2);
    expect(live.ptyBackpressuredSockets.has(slow.ws)).toBe(true);

    // Once drained AND re-synced with a fresh snapshot, pty:data resumes.
    slowSock.bufferedAmount = 0;
    live.sendWithCursor(slow.ws, '{"type":"snapshot","seq":3}', 3, 3);
    expect(live.ptyBackpressuredSockets.has(slow.ws)).toBe(false);
    slow.send.mockClear();
    live.broadcastAndBuffer('pty:data', { agentId: 'a', data: 'resumed', outputSeq: 3 });
    expect(slow.frames()).toEqual([{ type: 'pty:data', payload: { agentId: 'a', data: 'resumed', outputSeq: 3 }, seq: 4 }]);
  });
});
