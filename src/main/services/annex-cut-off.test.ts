import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closePeerSockets, closeSocketsUnlessController, disconnectPeer, endConnectionsOfEndedPairing, revokePeer,
} from './annex-cut-off';

type Socket = { close: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> };
type Lease = { fingerprint: string; incarnation: string };

const state = vi.hoisted(() => ({
  clients: new Set<Socket>(), fingerprints: new WeakMap<Socket, string>(), incarnations: new WeakMap<Socket, string>(),
  sessions: new Set<string>(), awaiting: new Set<string>(), refusals: new Set<string>(), leases: new Set<Lease>(),
  control: vi.fn(), network: vi.fn(), endShells: vi.fn(), endVoice: vi.fn(), forget: vi.fn(),
  changed: vi.fn(), note: vi.fn(), tell: vi.fn(), phone: vi.fn(), remove: vi.fn(), saved: vi.fn(),
  find: vi.fn(), controls: vi.fn(),
}));
vi.mock('./annex-sockets', () => ({
  wss: { clients: state.clients }, wsPeerFingerprints: state.fingerprints, wsPeerIncarnations: state.incarnations,
  mobileSessionPeers: state.sessions, findPairedPeer: state.find,
}));
vi.mock('./annex-parked-sockets', () => ({
  backgroundLeases: state.leases, endBackgroundLease: (lease: Lease) => state.leases.delete(lease),
}));
vi.mock('./annex-control', () => ({ closeFor: state.control }));
vi.mock('./annex-network-channel', () => ({ closeFor: state.network }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: state.changed }));
vi.mock('./annex-full-events', () => ({ forgetReviewedBy: state.forget }));
vi.mock('./annex-network-membership', () => ({ noteLocalRemoval: state.note }));
vi.mock('./annex-peer-auth', () => ({ awaitingFirstConnection: state.awaiting, loggedRefusals: state.refusals }));
vi.mock('./annex-peers', () => ({ getPeer: state.saved, removePeer: state.remove, controlsThisMachine: state.controls }));
vi.mock('./annex-phone-network', () => ({ isPhoneMember: state.phone }));
vi.mock('./annex-phone-network-push', () => ({ tellPhoneNow: state.tell }));
vi.mock('./annex-terminals', () => ({ shells: { endForDevice: state.endShells } }));
vi.mock('./annex-voice-calls', () => ({ voiceDeviceEnded: state.endVoice }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

function connect(fingerprint: string, incarnation: string) {
  const socket = { close: vi.fn(), terminate: vi.fn() };
  state.clients.add(socket);
  state.fingerprints.set(socket, fingerprint);
  state.incarnations.set(socket, incarnation);
  state.leases.add({ fingerprint, incarnation });
  return socket;
}

describe('Annex peer cut-off', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    for (const set of [state.clients, state.leases, state.sessions, state.awaiting, state.refusals]) set.clear();
    vi.restoreAllMocks();
  });

  it('notifies a removed member phone before removing trust and cutting both directions', () => {
    state.phone.mockReturnValue(true);
    state.remove.mockReturnValue(true);
    state.awaiting.add('me');
    state.refusals.add('me');
    const socket = connect('me', 'one');
    const other = connect('other', 'one');
    expect(revokePeer('me')).toBe(true);
    expect(state.note).toHaveBeenCalledWith('me');
    expect(state.tell).toHaveBeenCalledWith('me');
    expect(state.remove).toHaveBeenCalledWith('me');
    expect(state.changed).not.toHaveBeenCalled();
    expect(state.note).toHaveBeenCalledBefore(state.tell);
    expect(state.tell).toHaveBeenCalledBefore(state.remove);
    expect(state.remove).toHaveBeenCalledBefore(socket.close);
    expect(state.awaiting.has('me')).toBe(false);
    expect(state.refusals.has('me')).toBe(false);
    expect(state.forget).toHaveBeenCalledWith('me');
    expect(state.endVoice).toHaveBeenCalledWith('me');
    expect(state.endShells).toHaveBeenCalledWith('me');
    expect(state.control).toHaveBeenCalledWith('me', 'both', true);
    expect(state.network).toHaveBeenCalledWith('me');
    expect(socket.close).toHaveBeenCalledWith(4401, 'peer_not_paired');
    expect([...state.leases]).toEqual([{ fingerprint: 'other', incarnation: 'one' }]);
    vi.advanceTimersByTime(249);
    expect(socket.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(socket.terminate).toHaveBeenCalledOnce();
    expect(other.close).not.toHaveBeenCalled();
    expect(other.terminate).not.toHaveBeenCalled();
  });

  it('ends only the temporary pairing on disconnect when a saved pairing also exists', () => {
    state.sessions.add('me');
    state.saved.mockReturnValue({});
    const socket = connect('me', 'one');
    disconnectPeer('me');
    expect(state.sessions.has('me')).toBe(false);
    expect(state.changed).toHaveBeenCalledOnce();
    expect(state.remove).not.toHaveBeenCalled();
    expect(state.endShells).toHaveBeenCalledWith('me');
    expect(state.control).toHaveBeenCalledWith('me', 'in', false);
    expect(state.network).toHaveBeenCalledWith('me', 'in');
    expect(socket.close).toHaveBeenCalledWith(1000, 'disconnected_by_satellite');
    vi.runAllTimers();
    expect(socket.terminate).not.toHaveBeenCalled();
  });

  it('spares sockets, shells and leases of the replacement pairing', () => {
    state.saved.mockReturnValue({});
    const old = connect('me', 'old');
    const fresh = connect('me', 'new');
    endConnectionsOfEndedPairing('me', 'old');
    expect(old.close).toHaveBeenCalledWith(4401, 'peer_not_paired');
    expect(state.endVoice).toHaveBeenCalledWith('me');
    expect(state.endShells).toHaveBeenCalledWith('me', 'old');
    expect(state.control.mock.calls).toEqual([['me', 'in', true]]);
    expect(state.network).not.toHaveBeenCalled();
    expect([...state.leases]).toEqual([{ fingerprint: 'me', incarnation: 'new' }]);
    vi.runAllTimers();
    expect(old.terminate).toHaveBeenCalledOnce();
    expect(fresh.close).not.toHaveBeenCalled();
    expect(fresh.terminate).not.toHaveBeenCalled();
  });

  it('leaves both forms of pairing and the live connection intact when recording removal fails', () => {
    state.sessions.add('me');
    state.saved.mockReturnValue({});
    state.note.mockImplementation(() => { throw new Error('pin not saved'); });
    const socket = connect('me', 'one');
    expect(() => revokePeer('me')).toThrow('pin not saved');
    expect(state.sessions.has('me')).toBe(true);
    expect(state.remove).not.toHaveBeenCalled();
    expect(state.endShells).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('disconnecting a session-only phone revokes it without a second, graceful close', () => {
    state.sessions.add('me');
    const socket = connect('me', 'one');
    disconnectPeer('me');
    expect(state.sessions.has('me')).toBe(false);
    expect(state.changed).toHaveBeenCalledOnce();
    expect(state.tell).not.toHaveBeenCalled();
    expect(socket.close.mock.calls).toEqual([[4401, 'peer_not_paired']]);
    expect(state.network.mock.calls).toEqual([['me']]);
    vi.runAllTimers();
    expect(socket.terminate).toHaveBeenCalledOnce();
  });

  it('reports removal of a session once and still cuts off stale connections on repeat', () => {
    state.sessions.add('me');
    state.remove.mockReturnValue(false);
    expect(revokePeer('me')).toBe(true);
    const stale = connect('me', 'stale');
    expect(revokePeer('me')).toBe(false);
    expect(state.changed).toHaveBeenCalledOnce();
    expect(state.tell).not.toHaveBeenCalled();
    expect(stale.close).toHaveBeenCalledWith(4401, 'peer_not_paired');
    expect(state.leases.size).toBe(0);
  });

  it('still terminates all matching sockets if closing one throws or another has already gone', () => {
    const broken = connect('me', 'one');
    broken.close.mockImplementation(() => { throw new Error('closed'); });
    broken.terminate.mockImplementation(() => { throw new Error('gone'); });
    const next = connect('me', 'two');
    closePeerSockets('me', 4401, 'revoked', true);
    expect(next.close).toHaveBeenCalledWith(4401, 'revoked');
    expect(state.leases.size).toBe(0);
    vi.advanceTimersByTime(250);
    expect(broken.terminate).toHaveBeenCalledOnce();
    expect(next.terminate).toHaveBeenCalledOnce();
  });

  it.each(['new pairing', 'remaining phone session'])('spares an independent %s', kind => {
    if (kind === 'new pairing') state.saved.mockReturnValue({});
    else state.sessions.add('me');
    const socket = connect('me', 'live');
    endConnectionsOfEndedPairing('me', kind === 'new pairing' ? '' : 'old');
    expect(state.endVoice).not.toHaveBeenCalled();
    expect(state.endShells).not.toHaveBeenCalled();
    expect(state.control).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    expect(state.leases.size).toBe(1);
  });

  it('ends all incarnations once the last pairing is gone', () => {
    state.awaiting.add('me');
    const socket = connect('me', 'another');
    endConnectionsOfEndedPairing('me', 'old');
    expect(state.awaiting.has('me')).toBe(false);
    expect(state.control).toHaveBeenCalledWith('me', 'both', true);
    expect(state.network).toHaveBeenCalledWith('me');
    expect(socket.close).toHaveBeenCalledWith(4401, 'peer_not_paired');
    expect(state.leases.size).toBe(0);
  });

  it.each([
    { controller: true, pin: 'cert', keep: true },
    { controller: true, pin: undefined, keep: false },
    { controller: false, pin: 'cert', keep: false },
  ])('requires both control and a pin (controller=$controller, pin=$pin)', ({ controller, pin, keep }) => {
    const peer = { tlsCertificateFingerprint: pin };
    state.find.mockReturnValue(peer);
    state.controls.mockReturnValue(controller);
    state.awaiting.add('me');
    const socket = connect('me', 'one');
    closeSocketsUnlessController('me');
    expect(state.find).toHaveBeenCalledWith('me');
    expect(state.controls).toHaveBeenCalledWith(peer);
    expect(state.awaiting.has('me')).toBe(keep);
    if (keep) {
      expect(socket.close).not.toHaveBeenCalled();
      expect(state.endVoice).not.toHaveBeenCalled();
      expect(state.control).not.toHaveBeenCalled();
    } else {
      expect(state.endVoice).toHaveBeenCalledWith('me');
      expect(state.endShells).toHaveBeenCalledWith('me');
      expect(state.control).toHaveBeenCalledWith('me', 'both', true);
      expect(socket.close).toHaveBeenCalledWith(4401, 'peer_not_paired');
    }
  });
});
