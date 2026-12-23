import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false }, ipcMain: { handle: vi.fn(), on: vi.fn() } }));

import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR, getAttributeSpec } from '../../shared/telemetry/attributes';
import {
  annexRestFlow,
  _resetAnnexTelemetryForTests,
  addrFamily,
  attemptBucket,
  connectAuthMode,
  connectErrorFor,
  connectFailed,
  connectStarted,
  connectSucceeded,
  resetConnectLoop,
  disconnectReasonFor,
  pairResultFor,
  recordBroadcast,
  recordDiscover,
  restTraceparent,
  routeTemplate,
  setAnnexRoutes,
  wsTraceparent,
} from './annex-telemetry';
import { setProducingRuntime } from './__test-utils__/producing-runtime';
import type { TelemetryRuntime } from './types';

let rt: TelemetryRuntime;
beforeEach(() => {
  rt = { level: 'standard', count: vi.fn(), replaySpan: vi.fn(), event: vi.fn() } as unknown as TelemetryRuntime;
  setProducingRuntime(rt);
});
afterEach(() => {
  setProducingRuntime(null);
  _resetAnnexTelemetryForTests();
});

const spans = () => (rt.replaySpan as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);

describe('helpers', () => {
  it.each([
    ['192.168.1.4', 'ipv4'],
    ['fe80::1%en0', 'ipv6'],
    ['fe80::1', 'ipv6'],
    ['[fe80::1]', 'ipv6'],
    ['desk.local', 'hostname'],
    [undefined, 'hostname'],
  ])('addrFamily(%s) → %s', (host, family) => {
    expect(addrFamily(host)).toBe(family);
  });

  it('buckets attempts', () => {
    expect([1, 2, 3, 5, 6, 10, 11].map(attemptBucket)).toEqual(['1', '2', '3-5', '3-5', '6-10', '6-10', '>10']);
  });

  it('maps pairing codes and disconnect text to enums only', () => {
    expect(pairResultFor('pairing_locked')).toBe('locked');
    expect(pairResultFor('Pairing failed (HTTP 500)')).toBe('other');
    expect(connectErrorFor('Peer certificate mismatch')).toBe('cert_mismatch');
    expect(connectErrorFor('Opening handshake has timed out')).toBe('handshake_timeout');
    expect(connectErrorFor('Unexpected server response: 401')).toBe('auth_rejected');
    expect(connectErrorFor('ECONNREFUSED 10.0.0.2:4433')).toBe('ws_error');
    expect(connectErrorFor(undefined)).toBeUndefined();
    expect(disconnectReasonFor('Heartbeat timeout')).toBe('heartbeat_timeout');
    expect(disconnectReasonFor(undefined)).toBe('user');
  });
});

describe('REST route templates', () => {
  it.each(['capabilities', 'manifest', 'chunk', 'data', 'subscribe'])('catalogs the fixed artifact %s route without target identity', async operation => {
    const { annexHttpRoutes } = await import('../services/annex-server');
    const route = annexHttpRoutes().find(row => row.method === 'POST' && row.pattern.test(`/api/v1/agents/agent-private/agent-artifacts/artifact-private/${operation}`));
    expect(route).toBeDefined();
    const template = routeTemplate(route!.method, route!.pattern);
    expect(template).toBe(`POST /api/v1/agents/:id/agent-artifacts/:id/${operation}`);
  });
  it.each([
    ['GET', /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))$/, 'GET /api/v1/projects/:id/agents/:id/managed-mcps/:part'],
    ['POST', /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))\/reviews$/, 'POST /api/v1/projects/:id/agents/:id/managed-mcps/:part/reviews'],
    ['GET', /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-mcps\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)\/chunks\?offset=([0-9]+)$/, 'GET /api/v1/projects/:id/agents/:id/managed-mcps/:part/stages/:id/chunks'],
  ])('templates the staged MCP %s route without part identity or offset query', (method, pattern, expected) => {
    const template = routeTemplate(method as string, pattern as RegExp);
    expect(template).toBe(expected);
  });

  it.each([
    ['GET', /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))$/, 'GET /api/v1/projects/:id/agents/:id/managed-skills/:part'],
    ['POST', /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))\/reviews$/, 'POST /api/v1/projects/:id/agents/:id/managed-skills/:part/reviews'],
    ['GET', /^\/api\/v1\/projects\/([^/?]+)\/agents\/([^/?]+)\/managed-skills\/(?:new|parts\/([^/?]+))\/stages\/([^/?]+)\/chunks\?offset=([0-9]+)$/, 'GET /api/v1/projects/:id/agents/:id/managed-skills/:part/stages/:id/chunks'],
  ])('templates the staged skill %s route without part identity or offset query', (method, pattern, expected) => {
    const template = routeTemplate(method as string, pattern as RegExp);
    expect(template).toBe(expected);
  });

  it('classifies the dedicated MCP Actions GET without retaining caller query or human-catalog identity', () => {
    const template = routeTemplate('GET', /^\/api\/v1\/network\/agent-actions-catalog(?:\?.*)?$/);
    expect(template).toBe('GET /api/v1/network/agent-actions-catalog');
  });
  it.each([
    ['GET', /^\/api\/v1\/projects\/([^/]+)\/git\/(branch-changes|branch-log|branch-file-patch|pull-request-info)(\?.*)?$/],
    ['POST', /^\/api\/v1\/projects\/([^/]+)\/git\/(discard|push-branch|open-pull-request|stage|unstage|stage-all|unstage-all|commit|push|pull|checkout|stash|stash-pop)$/],
  ])('maps the grouped %s Git route to its registered operation template', (method, pattern) => {
    const template = routeTemplate(method as string, pattern as RegExp);
    expect(template).toBe(`${method} /api/v1/projects/:id/git/:op`);
  });

  it('gives every satellite route a template of fixed words and placeholders, never a pattern or a concrete path', async () => {
    const { annexHttpRoutes } = await import('../services/annex-server');
    const templates = annexHttpRoutes().map((r) => routeTemplate(r.method, r.pattern));
    expect(templates.length).toBeGreaterThan(400);
    expect(templates.filter((t) => !/^(GET|POST|PUT|PATCH|DELETE) (\/(:id|:op|:part|[a-z0-9]+(-[a-z0-9]+)*))+$/.test(t))).toEqual([]);
    expect(routeTemplate('GET', /^\/api\/v1\/marketplace\/operations\/([^/?#]+)$/)).toBe('GET /api/v1/marketplace/operations/:id');
    expect(routeTemplate('GET', /^\/api\/v1\/agents\/([^/]+)\/sessions\/([^/]+)\/transcript(\?.*)?$/)).toBe('GET /api/v1/agents/:id/sessions/:id/transcript');
    expect(routeTemplate('GET', /^\/api\/v1\/agents\/([^/?]+)\/(details)(\?.*)?$/)).toBe('GET /api/v1/agents/:id/details');
    expect(routeTemplate('POST', /^\/api\/v1\/projects\/([^/]+)\/files\/operation$/)).toBe('POST /api/v1/projects/:id/files/operation');
  }, 30_000); // importing the satellite module is slow on a loaded machine

  it('knows every route from the server module alone, for requests and for recorded lines sent again after a restart', async () => {
    const { annexHttpRoutes } = await import('../services/annex-server');
    const { convertRecordLines } = await import('./replay');
    const templates = [...new Set(annexHttpRoutes().map((r) => routeTemplate(r.method, r.pattern)))];
    expect(getAttributeSpec('clubhouse.annex.route')?.values).toEqual(templates);

    const flow = vi.fn((_name: unknown, _opts: unknown, run: (span: { set(): void }) => unknown) => run({ set() {} }));
    setProducingRuntime({ ...rt, flow } as unknown as TelemetryRuntime);
    await annexRestFlow('GET', /^\/api\/v1\/agents\/([^/]+)\/buffer$/, () => 200, async () => {});
    expect(flow.mock.calls[0].slice(0, 2)).toEqual(['clubhouse.annex.rest', { attrs: [{ key: 'clubhouse.annex.route', kind: 'enum', value: 'GET /api/v1/agents/:id/buffer' }] }]);
    expect(ATTR.annexRoute('GET /api/v1/agents/private-name/buffer').value).toBe('other');

    const line = (route: string) => JSON.stringify({ t: 'span', ts: '2026-11-08T10:00:01.000Z', name: 'clubhouse.annex.rest', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), startMs: 0, durationMs: 1, outcome: 'ok', attrs: { 'clubhouse.annex.route': route } });
    const session = JSON.stringify({ t: 'session', v: 4, ts: '2026-11-08T10:00:00.000Z', scope: 'clubhouse', temporality: 'delta' });
    const { spans: sent } = convertRecordLines([session, line('GET /api/v1/icons/agent/:id'), line('GET /api/v1/icons/agent/private-name')], { resource: () => resourceFromAttributes({}), temporality: 'delta', scrub: (text) => text });
    expect(sent.map((span) => span.attributes['clubhouse.annex.route'])).toEqual(['GET /api/v1/icons/agent/:id', 'other']);
  }, 30_000); // importing the satellite module is slow on a loaded machine

  it('takes its routes once, so nothing can add a value while the app runs', async () => {
    await import('../services/annex-server');
    expect(() => setAnnexRoutes([{ method: 'GET', pattern: /^\/api\/v1\/agents\/private-name$/ }])).toThrow(/already set/);
    expect(ATTR.annexRoute('GET /api/v1/agents/private-name').value).toBe('other');
  }, 30_000); // importing the satellite module is slow on a loaded machine
});

describe('satellite trace context', () => {
  const tc = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
  it('takes tc only from remote spawn/wake messages', () => {
    expect(wsTraceparent('agent:spawn', tc)).toBe(tc);
    expect(wsTraceparent('agent:wake', tc)).toBe(tc);
    expect(wsTraceparent('pty:input', tc)).toBeUndefined();
    expect(wsTraceparent('some:new-type', tc)).toBeUndefined();
    expect(wsTraceparent('agent:spawn', 42)).toBeUndefined();
  });

  it('takes the REST traceparent header only from mTLS controllers', () => {
    expect(restTraceparent(tc, true)).toBe(tc);
    expect(restTraceparent(tc, false)).toBeUndefined();
    expect(restTraceparent([tc, tc], true)).toBeUndefined();
    expect(restTraceparent(undefined, true)).toBeUndefined();
  });
});

describe('controller connect', () => {
  it('replays a connect from start to the first snapshot with family and auth mode', () => {
    connectStarted('fp1', 'fe80::1', 1000);
    connectAuthMode('fp1', 'mtls');
    connectSucceeded('fp1', 1800);
    connectSucceeded('fp1', 1900); // later snapshots are no-ops
    expect(spans()).toEqual([{
      name: 'clubhouse.annex.connect', startMs: 1000, endMs: 1800,
      attrs: [ATTR.annexRole('controller'), ATTR.addrFamily('ipv6'), ATTR.annexAuthMode('mtls')],
      outcome: 'ok', errorType: undefined,
    }]);
  });

  it('records a failed connect by type and drops one the user abandoned', () => {
    connectStarted('fp2', '10.0.0.2', 0);
    connectFailed('fp2', 'cert_mismatch', 50);
    connectStarted('fp3', '10.0.0.3', 0);
    connectFailed('fp3', undefined, 50);
    connectSucceeded('fp3', 60);
    expect(spans().map((s) => [s.outcome, s.errorType])).toEqual([['error', 'cert_mismatch']]);
    expect(JSON.stringify(spans())).not.toContain('10.0.0');
  });

  it('bounds a stuck reconnect loop to the first failure and counted minute summaries', () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    try {
      for (let attempt = 0; attempt < 180; attempt++) {
        connectStarted('private-peer', '192.168.77.9');
        vi.advanceTimersByTime(1000); connectFailed('private-peer', 'handshake_timeout');
      }
      expect(spans().map(span => span.name)).toEqual([
        'clubhouse.annex.connect', 'clubhouse.annex.reconnect.summary', 'clubhouse.annex.reconnect.summary',
      ]);
      expect(spans().map(span => span.attrs.find((attr: { key: string }) => attr.key === 'clubhouse.annex.reconnect.failures')?.value)).toEqual([1, 60, 60]);
      expect(JSON.stringify(spans())).not.toContain('private-peer'); expect(JSON.stringify(spans())).not.toContain('192.168');
    } finally { vi.useRealTimers(); }
  });

  it('carries the last suppressed failures into success and starts a fresh loop afterwards', () => {
    connectStarted('fp', 'desk.local', 0); connectFailed('fp', 'handshake_timeout', 10);
    connectStarted('fp', 'desk.local', 20); connectFailed('fp', 'handshake_timeout', 30);
    connectStarted('fp', 'desk.local', 40); connectSucceeded('fp', 50);
    connectStarted('fp', 'desk.local', 60); connectFailed('fp', 'handshake_timeout', 70);
    expect(spans().map(span => [span.name, span.outcome])).toEqual([
      ['clubhouse.annex.connect', 'error'], ['clubhouse.annex.connect', 'ok'], ['clubhouse.annex.connect', 'error'],
    ]);
    expect(spans()[1].attrs).toContainEqual(ATTR.annexReconnectFailures(1));
  });

  it.each(['disconnect', 'retry'] as const)('resets the telemetry loop on explicit %s', action => {
    connectStarted('fp', 'desk.local', 0); connectFailed('fp', 'handshake_timeout', 10);
    connectStarted('fp', 'desk.local', 20); connectFailed('fp', 'handshake_timeout', 30);
    if (action === 'disconnect') connectFailed('fp', undefined, 40);
    else resetConnectLoop('fp');
    connectStarted('fp', 'desk.local', 50); connectFailed('fp', 'handshake_timeout', 60);
    expect(spans()).toHaveLength(2);
    expect(spans().map(span => span.attrs.find((attr: { key: string }) => attr.key === 'clubhouse.annex.reconnect.failures')?.value)).toEqual([1, 1]);
  });

  it('records discovery by address family without the host', () => {
    recordDiscover(0, '192.168.0.9', 'identity_unreachable', 20);
    expect(spans()[0]).toMatchObject({ name: 'clubhouse.annex.discover', outcome: 'error', attrs: [ATTR.annexRole('controller'), ATTR.addrFamily('ipv4')] });
    expect(JSON.stringify(spans())).not.toContain('192.168');
  });
});

describe('satellite broadcasts', () => {
  it('counts once per broadcast with bytes, buckets unknown types, and counts send failures', () => {
    recordBroadcast('pty:data', 120, 0);
    recordBroadcast('some:new-event', 10, 2);
    const calls = (rt.count as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls).toEqual([
      ['clubhouse.annex.events', 1, [ATTR.annexEventType('pty:data')]],
      ['clubhouse.annex.events.bytes', 120, [ATTR.annexEventType('pty:data')]],
      ['clubhouse.annex.events', 1, [ATTR.annexEventType('other')]],
      ['clubhouse.annex.events.bytes', 10, [ATTR.annexEventType('other')]],
      ['clubhouse.annex.send_failures', 2, [ATTR.annexEventType('other')]],
    ]);
  });
});
