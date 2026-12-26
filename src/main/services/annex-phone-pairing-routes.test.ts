import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NETWORK_MESSAGE_MAX_BYTES } from '../../shared/annex-network-protocol';
import {
  captureRecoveryPublication, handleMobileNetworkMembersRoute, handleMobileNetworkRoute,
  handleMobilePairingDeleteRoute, handleMobilePairingReviewRoute, handlePairingRecoveryRoute,
} from './annex-phone-pairing-routes';
import { reverseIncomingMessage, ReverseResponse } from './annex-reverse-io';
import type { AnnexRouteContext } from './annex-route';

const state = vi.hoisted(() => {
  const phone = { fingerprint: 'phone', kind: 'phone', role: 'member', tlsCertificateFingerprint: 'pin' };
  const saved = new Map<string, typeof phone>(), sessions = new Map<string, typeof phone>();
  const status = { pairingUrl: 'annex://fresh', pairingHosts: ['host'], privateData: 'not-for-phone' };
  return {
    phone, saved, sessions, status, getStatus: vi.fn(() => status), paused: false, generation: 1, key: 'original',
    server: { listening: true }, current: vi.fn(), paired: vi.fn(() => true), authorized: vi.fn(() => true),
    assertSaved: vi.fn(), writable: vi.fn(), note: vi.fn(), remove: vi.fn(() => { saved.delete('phone'); return 'removed'; }),
    leases: vi.fn(), changed: vi.fn(), forget: vi.fn(), shells: vi.fn(), sockets: vi.fn(), channel: vi.fn(), voice: vi.fn(),
    awaiting: new Map<string, number>(), logged: new Set<string>(),
    unlock: vi.fn(), rotate: vi.fn(), broadcast: vi.fn(), enabled: vi.fn(() => true), member: vi.fn(() => true),
    network: vi.fn(), vouch: vi.fn(),
  };
});
vi.mock('./annex-sockets', () => ({
  mobileCommands: { epoch: 'run' }, mobileSessionPeers: state.sessions, authorizerDeps: {},
  get tlsServer() { return state.server; }, get serverGeneration() { return state.generation; },
  findPairedPeer: (id: string) => state.sessions.get(id) ?? state.saved.get(id),
  humanPairings: { capture: () => ({ key: state.key, current: state.paired }) },
}));
vi.mock('./annex-authorizer', () => ({ stillAuthorized: state.authorized }));
vi.mock('./annex-peer-auth', () => ({
  pairingRequestFence: () => state.current, awaitingFirstConnection: state.awaiting, loggedRefusals: state.logged,
  readCallerOf: () => ({ waiting: state.authorized }),
}));
vi.mock('./annex-peers', () => ({
  getPeer: (id: string) => state.saved.get(id),
  trustOf: ({ fingerprint, tlsCertificateFingerprint, role }: typeof state.phone) => ({ fingerprint, tlsCertificateFingerprint, role }),
  assertSavedPairingCurrent: state.assertSaved, assertPairingStoreWritable: state.writable, removePeerIfCurrent: state.remove,
}));
vi.mock('./annex-advertise', () => ({ serverPort: 8443 }));
vi.mock('./annex-pairing-server', () => ({
  get pairingPaused() { return state.paused; }, currentPinIssuedAt: 1234, PIN_TTL_MS: 600_000,
  allowPairingAgain: state.unlock, regeneratePin: state.rotate, getStatus: state.getStatus,
  PAIR_MESSAGES: { removed_from_network: 'Removed' },
}));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: state.broadcast }));
vi.mock('./annex-network-channel', () => ({ closeFor: state.channel }));
vi.mock('./annex-network-membership', () => ({ vouchFromPhone: state.vouch, noteLocalRemoval: state.note }));
vi.mock('./annex-settings', () => ({ networkEnabled: state.enabled }));
vi.mock('./annex-phone-network', () => ({ networkForPhone: state.network, isPhoneMember: state.member }));
vi.mock('./annex-cut-off', () => ({ closePeerSockets: state.sockets }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: state.changed }));
vi.mock('./annex-full-events', () => ({ forgetReviewedBy: state.forget }));
vi.mock('./annex-parked-sockets', () => ({ endUnauthorizedBackgroundLeases: state.leases }));
vi.mock('./annex-terminals', () => ({ shells: { endForDevice: state.shells } }));
vi.mock('./annex-voice-calls', () => ({ voiceDeviceEnded: state.voice }));
vi.mock('./mobile-control', () => ({}));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 1 }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));

beforeEach(() => {
  state.saved.set('phone', { ...state.phone });
  state.server = { listening: true };
  state.generation = 1;
  state.paused = false;
  state.key = 'original';
  state.unlock.mockImplementation(() => { state.paused = false; });
});
afterEach(() => {
  state.saved.clear();
  state.sessions.clear();
  state.awaiting.clear();
  state.logged.clear();
  vi.restoreAllMocks();
});

function call(payload: unknown = '') {
  const abort = new AbortController(), deadline = new AbortController();
  const dispatch = { remoteAddress: 'host', signal: abort.signal, deadline: deadline.signal, linkOpen: vi.fn(() => true) };
  const req = reverseIncomingMessage({ method: 'POST', path: '/pairing' },
    Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)), dispatch);
  const res = new ReverseResponse();
  const ctx: AnnexRouteContext = {
    req, res: res as unknown as ServerResponse, method: 'POST', url: '/pairing', mobilePrincipal: 'phone',
    principal: { fingerprint: 'phone', pin: 'pin', role: 'member', via: 'direct' },
    requireMtls: vi.fn(() => false), reauthorize: vi.fn(),
  };
  const answer = (status: number) => {
    expect(res.statusCode).toBe(status);
    return JSON.parse(res.result().body.toString());
  };
  return { ctx, res, answer, abort, deadline, dispatch };
}
const show = { version: 1, action: 'show-code' };

describe('phone network', () => {
  it.each([
    ['network', handleMobileNetworkRoute], ['members', handleMobileNetworkMembersRoute],
  ] as const)('requires a principal for %s', async (_name, route) => {
    const { ctx, answer } = call();
    delete ctx.mobilePrincipal;
    await route(ctx);
    expect(answer(403)).toEqual({ error: 'client_certificate_required' });
    expect(state.network).not.toHaveBeenCalled();
    expect(state.vouch).not.toHaveBeenCalled();
  });

  it('refuses a retired network reader without a version or membership data', async () => {
    state.network.mockReturnValue({ members: ['private'] });
    state.authorized.mockReturnValue(false);
    const { ctx, answer, res } = call();
    await handleMobileNetworkRoute(ctx);
    expect(state.network).toHaveBeenCalledWith('phone');
    expect(answer(403)).toEqual({ error: 'authorization_revoked' });
    expect(res.hasHeader('etag')).toBe(false);
  });

  it('drains an over-limit membership upload without vouching', async () => {
    const { ctx, answer, res } = call(' '.repeat(NETWORK_MESSAGE_MAX_BYTES + 1));
    await handleMobileNetworkMembersRoute(ctx);
    if (!res.writableEnded) await once(res, 'finish');
    expect(res.getHeader('connection')).toBe('close');
    expect(answer(413)).toMatchObject({ error: 'too_large' });
    expect(state.vouch).not.toHaveBeenCalled();
  });

  it('rejects unknown member fields and maps a removal conflict without echoing data', async () => {
    const invalid = call({ members: [{ token: 'private' }] });
    await handleMobileNetworkMembersRoute(invalid.ctx);
    expect(invalid.answer(400)).toEqual({ error: 'invalid_members' });
    expect(state.vouch).not.toHaveBeenCalled();
    state.vouch.mockReturnValue({ refused: true, skipped: ['private'] });
    const conflict = call({ members: [] });
    await handleMobileNetworkMembersRoute(conflict.ctx);
    expect(conflict.answer(409)).toEqual({ error: 'removed_from_network', message: 'Removed' });
  });

  it.each(['network', 'membership'])('rechecks %s after upload before accepting any records', async reason => {
    const { ctx, answer } = call({ members: [] });
    state.vouch.mockReturnValue({ added: [], skipped: [] });
    const pending = handleMobileNetworkMembersRoute(ctx);
    if (reason === 'network') state.enabled.mockReturnValue(false);
    else state.member.mockReturnValue(false);
    await pending;
    expect(answer(403)).toMatchObject({ error: 'not_a_member' });
    expect(state.vouch).not.toHaveBeenCalled();
  });

  it('strips display metadata from validated records and scopes the vouch to the caller', async () => {
    const member = {
      fingerprint: Array(16).fill('aa').join(':'), certFingerprint: Array(32).fill('bb').join(':'),
      publicKey: 'key', kind: 'desktop', name: 'A', color: 'blue', icon: 'pc', hosts: [], joinedAt: '2026-01-01',
    };
    state.vouch.mockReturnValue({ refused: false, added: [member.fingerprint], skipped: [] });
    const { ctx, answer } = call({ members: [{ ...member, online: true, self: true, client: { app: 'desktop' } }] });
    await handleMobileNetworkMembersRoute(ctx);
    expect(state.vouch).toHaveBeenCalledWith('phone', [member]);
    expect(answer(200)).toEqual({ added: [member.fingerprint], skipped: [] });
  });
});

describe('private pairing operations', () => {
  it.each([
    ['review', handleMobilePairingReviewRoute], ['delete', handleMobilePairingDeleteRoute], ['recovery', handlePairingRecoveryRoute],
  ] as const)(
    'marks %s no-store and drains immediately on mTLS refusal', async (_name, route) => {
      const { ctx, res } = call(show);
      const resume = vi.spyOn(ctx.req, 'resume');
      ctx.requireMtls = vi.fn(() => true);
      await route(ctx);
      expect(res.getHeader('cache-control')).toBe('no-store');
      expect(ctx.requireMtls).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalled();
      expect(state.current).not.toHaveBeenCalled();
      expect(state.getStatus).not.toHaveBeenCalled();
      expect(res.headersSent).toBe(false);
    },
  );

  it('withholds a review when storage can no longer confirm the saved pairing', async () => {
    state.assertSaved.mockImplementation(() => { throw new Error('private'); });
    const { ctx, answer } = call();
    await handleMobilePairingReviewRoute(ctx);
    expect(answer(409)).toEqual({ error: 'pairing_review_unavailable' });
  });

  it.each(['session', 'saved', 'oversized'])('drains a stale or unreadable removal request (%s)', async reason => {
    if (reason === 'session') state.sessions.set('phone', { ...state.phone });
    const { ctx, answer, res } = call(reason === 'oversized' ? ' '.repeat(1025) : '');
    const pending = handleMobilePairingDeleteRoute(ctx);
    if (reason === 'session') state.sessions.set('phone', { ...state.phone });
    if (reason === 'saved') state.assertSaved.mockImplementation(() => { throw new Error('replaced'); });
    await pending;
    if (!res.writableEnded) await once(res, 'finish');
    expect(res.getHeader('connection')).toBe('close');
    expect(answer(409)).toEqual({ error: 'pairing_changed_reopen_required' });
    expect(state.sessions.size).toBe(reason === 'session' ? 1 : 0);
    expect(state.remove).not.toHaveBeenCalled();
    expect(state.note).not.toHaveBeenCalled();
  });

  it('stops cleanup when a new pairing appears while ending the old shells', async () => {
    state.shells.mockImplementation(() => { state.sessions.set('phone', { ...state.phone }); });
    const { ctx, answer } = call();
    await handleMobilePairingDeleteRoute(ctx);
    expect(answer(409)).toEqual({ version: 1, error: 'pairing_removal_unconfirmed', outcome: 'unconfirmed' });
    expect(state.voice).not.toHaveBeenCalled();
    expect(state.sockets).not.toHaveBeenCalled();
    expect(state.channel).not.toHaveBeenCalled();
  });

  it('cleans up a committed but unconfirmed non-member removal without claiming success', async () => {
    state.saved.set('phone', { ...state.phone, role: 'controller' });
    state.remove.mockImplementation(() => { state.saved.clear(); return 'removed-unconfirmed'; });
    const { ctx, answer } = call();
    await handleMobilePairingDeleteRoute(ctx);
    expect(state.note).not.toHaveBeenCalled();
    expect(state.sockets).toHaveBeenCalledOnce();
    expect(answer(409)).toEqual({ version: 1, error: 'pairing_removal_unconfirmed', outcome: 'unconfirmed' });
  });

  it('binds a single review attempt to this pairing and server run', async () => {
    const read = call();
    await handleMobilePairingReviewRoute(read.ctx);
    const body = read.answer(200);
    expect(body).toEqual({ version: 1, pairingMode: 'persistent', expiresInMs: 60_000, review: expect.any(String) });
    const intent = { version: 1, review: body.review };
    const attempt = async (payload: unknown) => {
      const { ctx, answer } = call(payload);
      await handleMobilePairingDeleteRoute(ctx);
      return answer(409);
    };
    const denied = { error: 'pairing_review_required' };
    state.generation++;
    expect(await attempt(intent)).toEqual(denied);
    state.generation--;
    state.key = 'replacement';
    expect(await attempt(intent)).toEqual(denied);
    state.key = 'original';
    expect(await attempt({ ...intent, version: 2 })).toEqual(denied);
    expect(await attempt({ ...intent, peer: 'other' })).toEqual(denied);
    expect(state.remove).not.toHaveBeenCalled();
    state.writable.mockImplementationOnce(() => { throw new Error('private path'); });
    expect(await attempt(intent)).toEqual({ version: 1, error: 'pairing_removal_refused', outcome: 'refused' });
    expect(await attempt(intent)).toEqual(denied);
    expect(state.note).not.toHaveBeenCalled();
  });

  it('tombstones a saved member before removal, then retires its connections and private state', async () => {
    state.awaiting.set('phone', 1);
    state.logged.add('phone');
    const { ctx, answer } = call();
    await handleMobilePairingDeleteRoute(ctx);
    expect(answer(200)).toEqual({ version: 1, epoch: 'run', pairingMode: 'persistent', revoked: true });
    expect(state.note).toHaveBeenCalledWith('phone');
    expect(state.note).toHaveBeenCalledBefore(state.remove);
    expect(state.remove).toHaveBeenCalledWith(state.phone, expect.any(Function));
    expect(state.awaiting.has('phone')).toBe(false);
    expect(state.logged.has('phone')).toBe(false);
    for (const cleanup of [state.forget, state.shells, state.voice, state.channel]) {
      expect(cleanup).toHaveBeenCalledWith('phone');
      expect(state.remove).toHaveBeenCalledBefore(cleanup);
    }
    expect(state.sockets).toHaveBeenCalledWith('phone', 4401, 'peer_not_paired', true);
  });

  it('removes only the effective session when the same identity has saved trust', async () => {
    state.sessions.set('phone', { ...state.phone, role: 'controller' });
    const { ctx, answer } = call();
    await handleMobilePairingDeleteRoute(ctx);
    expect(answer(200)).toMatchObject({ pairingMode: 'session', revoked: true });
    expect(state.sessions.size).toBe(0);
    expect(state.leases).toHaveBeenCalledWith('phone');
    expect(state.changed).toHaveBeenCalledOnce();
    for (const effect of [state.note, state.remove, state.sockets, state.voice, state.channel]) expect(effect).not.toHaveBeenCalled();
  });
});

describe('pairing code recovery', () => {
  it.each(['listener', 'url', 'count', 'length', 'empty'])('checks availability before rotation (%s)', async reason => {
    const status = { ...state.status };
    if (reason === 'listener') state.server.listening = false;
    if (reason === 'url') status.pairingUrl = 'x'.repeat(8193);
    if (reason === 'count') status.pairingHosts = Array(17).fill('a');
    if (reason === 'length') status.pairingHosts = ['a'.repeat(254)];
    if (reason === 'empty') status.pairingHosts = [''];
    state.getStatus.mockReturnValue(status);
    const { ctx, answer } = call(show);
    await handlePairingRecoveryRoute(ctx);
    expect(answer(409)).toEqual({ outcome: 'refused', reason: 'unavailable' });
    expect(state.rotate).not.toHaveBeenCalled();
    expect(state.broadcast).not.toHaveBeenCalled();
  });

  it.each(['before', 'during'])('honors a new failed-PIN pause %s rotation', async when => {
    const pause = () => { state.paused = true; };
    if (when === 'before') state.writable.mockImplementation(pause);
    else state.rotate.mockImplementation(pause);
    const { ctx, answer } = call(show);
    await handlePairingRecoveryRoute(ctx);
    expect(answer(409)).toEqual({ outcome: 'unconfirmed' });
    expect(state.rotate).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
    expect(state.unlock).not.toHaveBeenCalled();
    expect(state.broadcast).not.toHaveBeenCalled();
  });

  it('publishes only the newly issued code and checks the original principal at send time', async () => {
    state.getStatus.mockReturnValueOnce({ ...state.status, pairingUrl: 'annex://old' });
    const { ctx, dispatch, answer } = call(show);
    const publish = captureRecoveryPublication(ctx.principal, dispatch);
    await handlePairingRecoveryRoute(ctx);
    expect(state.rotate).toHaveBeenCalledBefore(state.broadcast);
    expect(answer(200)).toMatchObject({ outcome: 'ready', code: { pairingUrl: 'annex://fresh' } });
    ctx.principal.pin = 'new';
    publish();
    expect(state.authorized).toHaveBeenCalledWith(expect.objectContaining({ pin: 'pin' }), expect.anything());
  });

  it('respects the failed-PIN pause until explicitly unlocked', async () => {
    state.paused = true;
    const denied = call(show);
    await handlePairingRecoveryRoute(denied.ctx);
    expect(denied.answer(409)).toEqual({ outcome: 'refused', reason: 'paused' });
    expect(state.unlock).not.toHaveBeenCalled();
    expect(state.rotate).not.toHaveBeenCalled();
    expect(state.broadcast).not.toHaveBeenCalled();
    const allowed = call({ version: 1, action: 'allow-pairing' });
    await handlePairingRecoveryRoute(allowed.ctx);
    expect(state.unlock).toHaveBeenCalledOnce();
    expect(state.rotate).not.toHaveBeenCalled();
    expect(allowed.answer(200)).toEqual({
      outcome: 'ready', code: { version: 1, pairingUrl: 'annex://fresh', pairingHosts: ['host'], port: 8443, expiresAt: 601234 },
    });
    expect(allowed.res.getHeader('cache-control')).toBe('no-store');
  });

  it('refuses malformed or over-budget requests without rotating', async () => {
    for (const input of ['{', { ...show, pin: 'secret' }, JSON.stringify(show).padEnd(1025)]) {
      const { ctx, answer, res } = call(input);
      await handlePairingRecoveryRoute(ctx);
      if (!res.writableEnded) await once(res, 'finish');
      expect(answer(400)).toEqual({ error: 'invalid_pairing_recovery_request' });
    }
    expect(state.rotate).not.toHaveBeenCalled();
    expect(state.getStatus).not.toHaveBeenCalled();
  });

  it('withholds the code if the pairing retires just after issuance', async () => {
    const { ctx, answer } = call(show);
    state.broadcast.mockImplementation(() => {
      queueMicrotask(() => state.current.mockImplementation(() => { throw new Error('secret'); }));
    });
    await handlePairingRecoveryRoute(ctx);
    expect(state.rotate).toHaveBeenCalledOnce();
    expect(state.broadcast).toHaveBeenCalledOnce();
    expect(answer(409)).toEqual({ outcome: 'unconfirmed' });
  });

  it.each(['generation', 'server', 'pairing', 'authorization', 'abort', 'deadline', 'link'])(
    'rechecks %s at publication', reason => {
      const { ctx, dispatch, abort, deadline } = call();
      const publish = captureRecoveryPublication(ctx.principal, dispatch);
      publish();
      if (reason === 'generation') state.generation++;
      if (reason === 'server') state.server = { listening: true };
      if (reason === 'pairing') state.paired.mockReturnValue(false);
      if (reason === 'authorization') state.authorized.mockReturnValue(false);
      if (reason === 'abort') abort.abort();
      if (reason === 'deadline') deadline.abort();
      if (reason === 'link') dispatch.linkOpen.mockReturnValue(false);
      expect(publish).toThrow('pairing_request_retired');
    },
  );
});
