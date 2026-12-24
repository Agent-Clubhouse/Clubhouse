// Keep first: the existing server suites retain their mocks and all their tests.
import { availabilityRoute, suiteTls } from './__fixtures__/annex-server-parent-mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { ANNEX_OPERATIONS, type AnnexOperationDefinition } from '../../shared/annex-operations-contract';
import {
  bindOperationIpc, deriveOperationCurrent, deriveOperationPreload, deriveOperationRequest,
  operationClientRefusal, operationIpcChannel, operationRefusalStatus, operationRequestMaxBytes,
  type HostAvailabilityPreload,
} from '../../shared/annex-operation-binding';
import { IPC } from '../../shared/ipc-channels';
import { REMOTE_PARITY_INVENTORY } from '../../../test/inventories/remote-parity-inventory';
import type { AnnexPeer } from '../../shared/types';
import * as annexServer from './annex-server';
import * as annexSettings from './annex-settings';
import * as annexTls from './annex-tls';
import * as annexPeers from './annex-peers';
import { authorize } from './annex-authorizer';
import { HostAvailabilityError, HostAvailabilityService } from './host-availability';
import { TEST_CONTROLLER, createAnnexServerTestHarness } from './__fixtures__/annex-server-harness';

const operations = ANNEX_OPERATIONS.filter(operation => operation.family === 'host-availability');
const changeOperation = operations.find(operation => operation.request)!;
const { suiteCredentials, request, startAndPair, asUnpaired } = createAnnexServerTestHarness({ annexServer, annexSettings, annexTls });
suiteTls.credentials = suiteCredentials;
let service: HostAvailabilityService;
let effect: ReturnType<typeof vi.fn<(type: 'prevent-app-suspension') => number>>;

function input() {
  return { version: 1, expectedRevision: service.read().revision, key: 'keepAwake', value: true };
}

/** A stream error is tested on the real route/body reader without closing a real client socket. */
async function failedBody(operation: AnnexOperationDefinition, raw?: string) {
  const route = annexServer.resolveAnnexHttpRoute(operation.method, operation.path)!;
  const req = new IncomingMessage(new Socket());
  req.method = operation.method; req.url = operation.path;
  const res = new ServerResponse(req), end = vi.spyOn(res, 'end');
  const auth = authorize({ fingerprint: TEST_CONTROLLER.fingerprint, pin: TEST_CONTROLLER.tlsCertificateFingerprint, via: 'direct' }, {
    findPeer: () => TEST_CONTROLLER, isSessionOnly: () => false, networkEnabled: () => true,
  });
  if (!auth.ok) throw new Error('Fixture controller refused');
  const pending: Promise<unknown>[] = [];
  try {
    await route.handler({ req, res, method: operation.method, url: operation.path, principal: auth.principal,
      requireMtls: () => false, reauthorize: () => auth, trackOperation: work => { pending.push(work); },
    }, operation.path.match(route.pattern)!);
    if (raw === undefined) req.emit('error', new Error('fixture body read failure'));
    else { req.push(Buffer.from(raw)); req.push(null); }
    await Promise.all(pending);
    return { status: res.statusCode, body: JSON.parse(String(end.mock.calls[0]?.[0])) };
  } finally { req.destroy(); res.destroy(); }
}

// Independent pre-pilot wire status/code baseline, retained alongside the hand-written suites.
const legacyRefusals: ReadonlyArray<readonly [number, string]> = [
  [401, 'unauthorized'], [401, 'peer_not_paired'], [401, 'needs_pairing'], [403, 'peer_role_not_allowed'],
  [500, 'internal_error'], [403, 'availability_authorization_changed'], [409, 'availability_changed'],
  [409, 'availability_unreadable'], [409, 'availability_outcome_unknown'], [422, 'availability_unsupported'],
  [400, 'invalid_availability_change'], [500, 'availability_unconfirmed'], [400, 'invalid_body'],
  [400, 'invalid_json'], [413, 'too_large'],
];
const generatedRefusals = new Set(operations.flatMap(operation => operation.refusals.map(refusal => `${refusal.status} ${refusal.code}`)));

beforeEach(() => {
  effect = vi.fn(() => 7);
  service = new HostAvailabilityService({ platform: 'linux',
    power: { start: effect, stop: vi.fn(() => true), isStarted: () => true }, login: { read: vi.fn(), set: vi.fn() } });
  availabilityRoute.read.mockImplementation(() => service.read());
  availabilityRoute.change.mockImplementation((body, current) => service.change(body, current));
});
afterEach(() => { annexServer.stop(); });

describe('host-availability pilot generated contract and refusal cases (#5476)', () => {
  it('generates a superset of the independent old wire status/code baseline and existing domain assertions', () => {
    expect(operations).toHaveLength(2);
    for (const [status, code] of legacyRefusals) expect(generatedRefusals.has(`${status} ${code}`), code).toBe(true);
    // These are test sources, not production snapshots: retain their independent domain evidence.
    const legacy = ['src/main/services/host-availability.test.ts', 'src/main/services/host-availability-pairing.test.ts',
      'src/main/services/host-availability-host.test.ts']
      .map(file => readFileSync(file, 'utf8')).join('\n');
    const codes = [...legacy.matchAll(/code: '(availability_[a-z_]+|invalid_availability_change)'/g)].map(match => match[1]);
    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) expect(generatedRefusals.has(`${operationRefusalStatus(changeOperation, code)} ${code}`), code).toBe(true);
    expect([...generatedRefusals].filter(row => /busy|503/.test(row))).toEqual([]); // The service queues; it has no busy wire refusal.
  });

  for (const operation of operations) {
    describe(operation.id, () => {
      it('registers exactly its declared method and anchored path and preserves client request bytes', () => {
        const route = annexServer.resolveAnnexHttpRoute(operation.method, operation.path);
        expect(route).toBeDefined();
        expect(route?.pattern.test(operation.path)).toBe(true);
        for (const suffix of ['/', '?x=1', '/extra', '#fragment']) expect(route?.pattern.test(operation.path + suffix)).toBe(false);
        for (const method of ['POST', 'DELETE', 'PUT']) expect(annexServer.resolveAnnexHttpRoute(method, operation.path)).toBeUndefined();
        const body = operation.request ? input() : undefined;
        expect(deriveOperationRequest(operation, body)).toEqual({ method: operation.method, path: operation.path,
          ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
        expect(operationClientRefusal(operation, operation.response.status)).toBeUndefined();
        expect(operationClientRefusal(operation, 404)?.message).toBe('availability_not_supported');
        expect(operationClientRefusal(operation, 409)?.message).toBe('availability_changed');
        expect(operationClientRefusal(operation, 500)?.message).toBe('availability_unconfirmed');
      });

      it('preserves exact success bytes through the registered route', async () => {
        const { port } = await startAndPair();
        const expected = operation.request
          ? { outcome: 'unchanged', availability: service.read() } : service.read();
        if (operation.request) availabilityRoute.change.mockResolvedValueOnce(expected);
        const response = await request(port, operation.method, operation.path, operation.request ? input() : undefined);
        expect(response).toEqual({ status: operation.response.status, body: JSON.stringify(expected) });
      });

      it('keeps the real direct controller/phone and reverse active desktop boundaries', () => {
        const member: AnnexPeer = { ...TEST_CONTROLLER, role: 'member', kind: 'desktop' };
        let peer = member;
        const deps = { findPeer: () => peer, isSessionOnly: () => false, networkEnabled: () => true };
        const caller = { fingerprint: peer.fingerprint, pin: peer.tlsCertificateFingerprint };
        expect(operation.auth).toEqual({ direct: 'paired-pinned-controller', reverse: 'active-desktop-network-member', revalidate: true });
        expect(authorize({ ...caller, via: 'reverse' }, deps).ok).toBe(true);
        peer = { ...member, kind: 'phone' };
        expect(authorize({ ...caller, via: 'direct' }, deps).ok).toBe(true);
        expect(authorize({ ...caller, via: 'reverse' }, deps)).toMatchObject({ ok: false, status: 403, error: 'peer_role_not_allowed' });
        peer = { ...member, networkPending: true };
        expect(authorize({ ...caller, via: 'reverse' }, deps).ok).toBe(false);
      });

      it('rechecks after the host import before looking up OS state', async () => {
        const { port } = await startAndPair();
        const route = annexServer.resolveAnnexHttpRoute(operation.method, operation.path)!, handler = route.handler;
        vi.spyOn(route, 'handler').mockImplementationOnce(async (ctx, match) => {
          const original = ctx.reauthorize; let calls = 0;
          ctx.reauthorize = () => ++calls === 2 ? { ok: false, status: 401, error: 'peer_not_paired', message: 'fixture retired' } : original();
          return handler(ctx, match);
        });
        const response = await request(port, operation.method, operation.path, operation.request ? input() : undefined);
        expect(response.status).toBe(403); expect(JSON.parse(response.body)).toEqual({ error: 'availability_authorization_changed' });
        expect(availabilityRoute.read).not.toHaveBeenCalled(); expect(availabilityRoute.change).not.toHaveBeenCalled();
      });

      for (const refusal of operation.refusals) {
        it(`refuses ${refusal.status} ${refusal.code} through the registered route`, async () => {
          const { port } = await startAndPair();
          let body: unknown = operation.request ? input() : undefined;
          if (refusal.code === 'unauthorized') asUnpaired();
          else if (refusal.code === 'peer_not_paired') vi.mocked(annexPeers.getPeer).mockReturnValue(undefined);
          else if (refusal.code === 'needs_pairing') vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, tlsCertificateFingerprint: undefined });
          else if (refusal.code === 'peer_role_not_allowed') vi.mocked(annexPeers.getPeer).mockReturnValue({ ...TEST_CONTROLLER, role: 'satellite' });
          else if (refusal.code === 'internal_error') {
            const route = annexServer.resolveAnnexHttpRoute(operation.method, operation.path)!;
            vi.spyOn(route, 'handler').mockRejectedValueOnce(new Error('fixture dispatch failure'));
          } else if (refusal.code === 'invalid_body' || refusal.code === 'invalid_json') {
            const result = await failedBody(operation, refusal.code === 'invalid_json' ? '{' : undefined);
            expect(result).toEqual({ status: refusal.status, body: { error: refusal.code } });
            expect(effect).not.toHaveBeenCalled(); return;
          } else if (refusal.code === 'too_large') body = 'x'.repeat(operationRequestMaxBytes(operation)! + 1);
          else if (refusal.code === 'invalid_availability_change') body = {};
          else {
            const error = refusal.code === 'availability_unconfirmed' ? new Error('fixture unavailable')
              : new HostAvailabilityError(refusal.code as ConstructorParameters<typeof HostAvailabilityError>[0]);
            if (operation.request) availabilityRoute.change.mockRejectedValueOnce(error);
            else availabilityRoute.read.mockImplementationOnce(() => { throw error; });
          }
          const response = await request(port, operation.method, operation.path, body);
          expect(response.status).toBe(refusal.status);
          expect(JSON.parse(response.body)).toMatchObject({ error: refusal.code });
          if (refusal.code === 'too_large') expect(JSON.parse(response.body).maxBytes).toBe(operationRequestMaxBytes(operation));
          expect(effect).not.toHaveBeenCalled();
        });
      }
    });
  }

  it.each(['body', 'before-writer', 'queued-writer', 'after-writer'] as const)('retains the %s revocation check', async stage => {
    const { port } = await startAndPair();
    const operation = changeOperation, body = input();
    if (stage === 'body' || stage === 'before-writer') {
      const route = annexServer.resolveAnnexHttpRoute(operation.method, operation.path)!, handler = route.handler;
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
    const response = await request(port, operation.method, operation.path, body);
    expect(response.status).toBe(stage === 'body' ? 401 : 403);
    expect(JSON.parse(response.body).error).toBe(stage === 'body' ? 'peer_not_paired' : 'availability_authorization_changed');
    expect(effect).not.toHaveBeenCalled();
  });

  it('keeps dead lifetimes from reauthorizing replacement connections', () => {
    const reauthorize = vi.fn(() => true);
    const current = deriveOperationCurrent(changeOperation, () => false, reauthorize,
      () => new HostAvailabilityError('availability_authorization_changed'));
    expect(current).toThrow('availability_authorization_changed'); expect(reauthorize).not.toHaveBeenCalled();
  });

  it('binds the same IPC registration, parity entry and exact preload argument lists from the family', async () => {
    const channel = operationIpcChannel('host-availability'), register = vi.fn(), handler = vi.fn();
    expect(channel).toBe(IPC.ANNEX_CLIENT.HOST_AVAILABILITY);
    expect(channel).toBe('annex-client:host-availability');
    expect(REMOTE_PARITY_INVENTORY[channel]).toMatchObject({ kind: 'remote', equivalent: { route: { method: changeOperation.method, path: changeOperation.path } } });
    bindOperationIpc('host-availability', register, handler, channel);
    expect(register).toHaveBeenCalledExactlyOnceWith(channel, handler);
    const invoke = vi.fn(async () => service.read());
    const preload = deriveOperationPreload<HostAvailabilityPreload>('host-availability', invoke, channel);
    expect(Object.keys(preload)).toEqual(operations.map(operation => operation.binding!.preloadMethod));
    const target = { kind: 'remote' as const, fingerprint: 'chosen-host' }, change = input();
    await preload.hostAvailability(target);
    await preload.changeHostAvailability(target, { ...change, version: 1, key: 'keepAwake' });
    expect(invoke.mock.calls).toEqual([[channel, target], [channel, target, change]]);
  });
});
