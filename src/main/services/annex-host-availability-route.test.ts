// Keep first: the existing server suites retain their mocks and all their tests.
import { availabilityRoute, suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { AnnexPeer } from '../../shared/types';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import * as annexPeers from './annex-peers';
import { authorize } from './annex-authorizer';
import { HostAvailabilityError, HostAvailabilityService } from './host-availability';
import { TEST_CONTROLLER, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';

const PATH = '/api/v1/app/availability', MAX_BODY_BYTES = 1048576;
const EITHER_REFUSES: ReadonlyArray<readonly [number, string]> = [
  [401, 'unauthorized'], [401, 'peer_not_paired'], [401, 'needs_pairing'], [403, 'peer_role_not_allowed'],
  [500, 'internal_error'], [403, 'availability_authorization_changed'], [500, 'availability_unconfirmed'],
];
/** Every status and code a paired computer may be answered with. Older computers read these, so they never change. */
const operations = [
  { method: 'GET', refusals: EITHER_REFUSES },
  { method: 'PATCH', refusals: [
    ...EITHER_REFUSES, [409, 'availability_changed'], [409, 'availability_unreadable'], [409, 'availability_outcome_unknown'],
    [422, 'availability_unsupported'], [400, 'invalid_availability_change'], [400, 'invalid_body'], [400, 'invalid_json'], [413, 'too_large'],
  ] as ReadonlyArray<readonly [number, string]> },
];
const { suiteCredentials, request, startAndPair, asUnpaired } = createAnnexServerTestHarness({ annexServer, annexSettings, annexTls });
suiteTls.credentials = suiteCredentials;
let service: HostAvailabilityService;
let effect: ReturnType<typeof vi.fn<(type: 'prevent-app-suspension') => number>>;

function input() {
  return { version: 1, expectedRevision: service.read().revision, key: 'keepAwake', value: true };
}

/** A stream error is tested on the real route/body reader without closing a real client socket. */
async function failedBody(raw?: string) {
  const route = annexServer.resolveAnnexHttpRoute('PATCH', PATH)!;
  const req = new IncomingMessage(new Socket());
  req.method = 'PATCH'; req.url = PATH;
  const res = new ServerResponse(req), end = vi.spyOn(res, 'end');
  const auth = authorize({ fingerprint: TEST_CONTROLLER.fingerprint, pin: TEST_CONTROLLER.tlsCertificateFingerprint, via: 'direct' }, {
    findPeer: () => TEST_CONTROLLER, isSessionOnly: () => false, networkEnabled: () => true,
  });
  if (!auth.ok) throw new Error('Fixture controller refused');
  const pending: Promise<unknown>[] = [];
  try {
    await route.handler({ req, res, method: 'PATCH', url: PATH, principal: auth.principal,
      requireMtls: () => false, reauthorize: () => auth, trackOperation: work => { pending.push(work); },
    }, PATH.match(route.pattern)!);
    if (raw === undefined) req.emit('error', new Error('fixture body read failure'));
    else { req.push(Buffer.from(raw)); req.push(null); }
    await Promise.all(pending);
    return { status: res.statusCode, body: JSON.parse(String(end.mock.calls[0]?.[0])) };
  } finally { req.destroy(); res.destroy(); }
}

beforeEach(() => {
  effect = vi.fn(() => 7);
  service = new HostAvailabilityService({ platform: 'linux',
    power: { start: effect, stop: vi.fn(() => true), isStarted: () => true }, login: { read: vi.fn(), set: vi.fn() } });
  availabilityRoute.read.mockImplementation(() => service.read());
  availabilityRoute.change.mockImplementation((body, current) => service.change(body, current));
});
afterEach(() => { annexServer.stop(); });

describe('host availability route', () => {
  for (const { method, refusals } of operations) {
    const body = () => method === 'PATCH' ? input() : undefined;
    describe(method, () => {
      it('is registered for exactly its path', () => {
        const route = annexServer.resolveAnnexHttpRoute(method, PATH);
        expect(route).toBeDefined();
        expect(route?.pattern.test(PATH)).toBe(true);
        for (const suffix of ['/', '?x=1', '/extra', '#fragment']) expect(route?.pattern.test(PATH + suffix)).toBe(false);
        for (const other of ['POST', 'DELETE', 'PUT']) expect(annexServer.resolveAnnexHttpRoute(other, PATH)).toBeUndefined();
      });

      it('preserves exact success bytes through the registered route', async () => {
        const { port } = await startAndPair();
        const expected = method === 'PATCH'
          ? { outcome: 'unchanged', availability: service.read() } : service.read();
        if (method === 'PATCH') availabilityRoute.change.mockResolvedValueOnce(expected);
        const response = await request(port, method, PATH, body());
        expect(response).toEqual({ status: 200, body: JSON.stringify(expected) });
      });

      it('keeps the real direct controller/phone and reverse active desktop boundaries', () => {
        const member: AnnexPeer = { ...TEST_CONTROLLER, role: 'member', kind: 'desktop' };
        let peer = member;
        const deps = { findPeer: () => peer, isSessionOnly: () => false, networkEnabled: () => true };
        const caller = { fingerprint: peer.fingerprint, pin: peer.tlsCertificateFingerprint };
        expect(authorize({ ...caller, via: 'reverse' }, deps).ok).toBe(true);
        peer = { ...member, kind: 'phone' };
        expect(authorize({ ...caller, via: 'direct' }, deps).ok).toBe(true);
        expect(authorize({ ...caller, via: 'reverse' }, deps)).toMatchObject({ ok: false, status: 403, error: 'peer_role_not_allowed' });
        peer = { ...member, networkPending: true };
        expect(authorize({ ...caller, via: 'reverse' }, deps).ok).toBe(false);
      });

      it('rechecks after the host import before looking up OS state', async () => {
        const { port } = await startAndPair();
        const route = annexServer.resolveAnnexHttpRoute(method, PATH)!, handler = route.handler;
        vi.spyOn(route, 'handler').mockImplementationOnce(async (ctx, match) => {
          const original = ctx.reauthorize; let calls = 0;
          ctx.reauthorize = () => ++calls === 2 ? { ok: false, status: 401, error: 'peer_not_paired', message: 'fixture retired' } : original();
          return handler(ctx, match);
        });
        const response = await request(port, method, PATH, body());
        expect(response.status).toBe(403); expect(JSON.parse(response.body)).toEqual({ error: 'availability_authorization_changed' });
        expect(availabilityRoute.read).not.toHaveBeenCalled(); expect(availabilityRoute.change).not.toHaveBeenCalled();
      });

      for (const [status, code] of refusals) {
        it(`refuses ${status} ${code} through the registered route`, async () => {
          const { port } = await startAndPair();
          let sent: unknown = body();
          if (code === 'unauthorized') asUnpaired();
          else if (code === 'peer_not_paired') vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          else if (code === 'needs_pairing') vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, tlsCertificateFingerprint: undefined });
          else if (code === 'peer_role_not_allowed') vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' });
          else if (code === 'internal_error') {
            const route = annexServer.resolveAnnexHttpRoute(method, PATH)!;
            vi.spyOn(route, 'handler').mockRejectedValueOnce(new Error('fixture dispatch failure'));
          } else if (code === 'invalid_body' || code === 'invalid_json') {
            const result = await failedBody(code === 'invalid_json' ? '{' : undefined);
            expect(result).toEqual({ status, body: { error: code } });
            expect(effect).not.toHaveBeenCalled(); return;
          } else if (code === 'too_large') sent = 'x'.repeat(MAX_BODY_BYTES + 1);
          else if (code === 'invalid_availability_change') sent = {};
          else {
            const error = code === 'availability_unconfirmed' ? new Error('fixture unavailable')
              : new HostAvailabilityError(code as ConstructorParameters<typeof HostAvailabilityError>[0]);
            if (method === 'PATCH') availabilityRoute.change.mockRejectedValueOnce(error);
            else availabilityRoute.read.mockImplementationOnce(() => { throw error; });
          }
          const response = await request(port, method, PATH, sent);
          expect(response.status).toBe(status);
          expect(JSON.parse(response.body)).toMatchObject({ error: code });
          if (code === 'too_large') expect(JSON.parse(response.body).maxBytes).toBe(MAX_BODY_BYTES);
          expect(effect).not.toHaveBeenCalled();
        });
      }
    });
  }

  it.each(['body', 'before-writer', 'queued-writer', 'after-writer'] as const)('retains the %s revocation check', async stage => {
    const { port } = await startAndPair();
    const body = input();
    if (stage === 'body' || stage === 'before-writer') {
      const route = annexServer.resolveAnnexHttpRoute('PATCH', PATH)!, handler = route.handler;
      vi.spyOn(route, 'handler').mockImplementationOnce(async (ctx, match) => {
        const original = ctx.reauthorize; let calls = 0;
        ctx.reauthorize = () => ++calls === (stage === 'body' ? 3 : 4)
          ? { ok: false, status: 401, error: 'peer_not_paired', message: 'fixture retired' } : original();
        return handler(ctx, match);
      });
    } else {
      availabilityRoute.change.mockImplementationOnce(async (_body, current) => {
        await Promise.resolve();
        vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, pairedAt: 'replacement lifetime' });
        if (stage === 'queued-writer') current();
        return { outcome: 'unchanged', availability: service.read() };
      });
    }
    const response = await request(port, 'PATCH', PATH, body);
    expect(response.status).toBe(stage === 'body' ? 401 : 403);
    expect(JSON.parse(response.body).error).toBe(stage === 'body' ? 'peer_not_paired' : 'availability_authorization_changed');
    expect(effect).not.toHaveBeenCalled();
  });
});
