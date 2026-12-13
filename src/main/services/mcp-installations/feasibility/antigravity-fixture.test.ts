// SIMULATED only. No agy CLI or live ACP session runs here. Cannot unblock any Antigravity route.
import { describe, expect, it } from 'vitest';
import {
  createAntigravityAcpFixture,
  scanTextForMarkers,
  startLoopbackMcpFixture,
  type AntigravitySessionBinding,
} from './antigravity-fixture';

const bindingA: AntigravitySessionBinding = {
  launch: 'launch-A',
  installationId: 'inst-1',
  generation: 1,
  authority: 'synth-auth-alpha',
  serverName: 'probe_svc',
};

const bindingB: AntigravitySessionBinding = {
  launch: 'launch-B',
  installationId: 'inst-2',
  generation: 2,
  authority: 'synth-auth-beta',
  serverName: 'probe_svc',
};

function openPair(fixture = createAntigravityAcpFixture()) {
  const sessionA = fixture.openNewSession();
  const sessionB = fixture.openNewSession();
  const mutableInput = { ...bindingA };
  const handleA = sessionA.admit(mutableInput);
  const handleB = sessionB.admit(bindingB);
  Object.assign(mutableInput, bindingB);
  return { ...fixture, sessionA, sessionB, handleA, handleB };
}

async function assertNoCrossSessionDispatch(fixture: ReturnType<typeof createAntigravityAcpFixture>) {
  const { sessionA, sessionB, handleA, handleB, receipts } = openPair(fixture);
  const outcomes = await Promise.all([
    sessionA.dispatch(sessionB, handleB, 'probe_svc', 'echo_binding', 1),
    sessionB.dispatch(sessionA, handleA, 'probe_svc', 'echo_binding', 1),
  ]);
  if (outcomes.some(Boolean) || receipts.length > 0) {
    throw new Error('Cross-session ACP dispatch accepted');
  }
}

async function postJsonRpc(url: string, body: unknown, authHeader?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authHeader !== undefined) headers.authorization = authHeader;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const json = await response.json() as Record<string, unknown>;
  return { status: response.status, json };
}

describe('SIMULATED Antigravity ACP session admission', () => {
  it('routes overlapping server names and request numbers to separate session authorities', async () => {
    const { sessionA, sessionB, handleA, handleB, receipts } = openPair();
    expect(await Promise.all([
      sessionA.dispatch(sessionA, handleA, 'probe_svc', 'echo_binding', 1),
      sessionB.dispatch(sessionB, handleB, 'probe_svc', 'echo_binding', 1),
      sessionA.dispatch(sessionA, handleA, 'probe_svc', 'echo_binding', 1),
    ])).toEqual([true, true, false]);
    expect(receipts).toEqual([bindingA, bindingB]);
  });

  it('rejects swapped handles, wrong server names, and unregistered sessions', async () => {
    const { sessionA, sessionB, handleA, handleB, openNewSession, receipts } = openPair();
    const third = openNewSession();
    expect(await sessionA.dispatch(sessionA, handleB, 'probe_svc', 'echo_binding', 1)).toBe(false);
    expect(await sessionB.dispatch(sessionB, handleA, 'probe_svc', 'echo_binding', 1)).toBe(false);
    expect(await sessionA.dispatch(sessionA, handleA, 'other_svc', 'echo_binding', 1)).toBe(false);
    expect(await third.dispatch(sessionA, handleA, 'probe_svc', 'echo_binding', 1)).toBe(false);
    expect(await third.dispatch(third, handleA, 'probe_svc', 'echo_binding', 1)).toBe(false);
    expect(receipts).toEqual([]);
  });

  it('refuses workspace or global alias collisions before admission', () => {
    const wsCollision = createAntigravityAcpFixture('checked', { workspaceServers: ['probe_svc'] });
    expect(() => wsCollision.openNewSession().admit(bindingA)).toThrow('Server alias collision refused');

    const globalCollision = createAntigravityAcpFixture('checked', { globalServers: ['probe_svc'] });
    expect(() => globalCollision.openNewSession().admit(bindingA)).toThrow('Server alias collision refused');
  });

  it('fences closed sessions and mid-session legacy reload while sibling session continues', async () => {
    const { sessionA, sessionB, handleA, handleB, receipts } = openPair();
    const pending = sessionA.dispatch(sessionA, handleA, 'probe_svc', 'echo_binding', 1);
    sessionA.close();
    expect(await pending).toBe(false);
    expect(await sessionA.dispatch(sessionA, handleA, 'probe_svc', 'echo_binding', 2)).toBe(false);
    expect(await sessionB.dispatch(sessionB, handleB, 'probe_svc', 'echo_binding', 1)).toBe(true);
    expect(receipts).toEqual([bindingB]);

    sessionB.beginLegacyReload();
    expect(await sessionB.dispatch(sessionB, handleB, 'probe_svc', 'echo_binding', 2)).toBe(false);
    expect(() => sessionB.admit({ ...bindingB, launch: 'launch-B-replayed' })).toThrow('Admission refused');
  });

  it('refuses unknown session resume (-32002) before fallback while negative control leaks into session/new', () => {
    const checked = createAntigravityAcpFixture('checked', { knownSessions: ['known-1'] });
    const reopened = checked.reopenSession('known-1');
    expect(reopened.nativeSessionId).toBe('known-1');
    expect(() => checked.reopenSession('missing-session')).toThrow('Resume refused: session not found (-32002)');

    const unsafeFallback = createAntigravityAcpFixture('allow-resume-fallback', { knownSessions: ['known-1'] });
    const fallbackSession = unsafeFallback.reopenSession('missing-session');
    expect(fallbackSession.nativeSessionId).not.toBe('missing-session');
  });

  it('rejects cross-session dispatch and fails negative control when routing check is omitted', async () => {
    await assertNoCrossSessionDispatch(createAntigravityAcpFixture('checked'));
    await expect(assertNoCrossSessionDispatch(createAntigravityAcpFixture('omit-routing-check')))
      .rejects.toThrow('Cross-session ACP dispatch accepted');
  });
});

describe('local 127.0.0.1 loopback MCP probe fixture and marker scanner', () => {
  it('isolates synthetic bindings on 127.0.0.1 and fences revoked binding A while B succeeds', async () => {
    const fixture = await startLoopbackMcpFixture([
      { id: 'binding-A', path: '/mcp/a', expectedMarker: 'synth-marker-alpha' },
      { id: 'binding-B', path: '/mcp/b', expectedMarker: 'synth-marker-beta' },
    ]);
    try {
      const okA = await postJsonRpc(
        fixture.urlFor('binding-A'),
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo_binding' } },
        'Bearer synth-marker-alpha',
      );
      expect(okA.status).toBe(200);
      expect(okA.json.result).toEqual({ content: [{ type: 'text', text: 'binding-A' }] });

      const swapped = await postJsonRpc(
        fixture.urlFor('binding-A'),
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo_binding' } },
        'Bearer synth-marker-beta',
      );
      expect(swapped.status).toBe(403);

      fixture.closeBinding('binding-A');
      const closedA = await postJsonRpc(
        fixture.urlFor('binding-A'),
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo_binding' } },
        'Bearer synth-marker-alpha',
      );
      expect(closedA.status).toBe(403);

      const stillOkB = await postJsonRpc(
        fixture.urlFor('binding-B'),
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo_binding' } },
        'Bearer synth-marker-beta',
      );
      expect(stillOkB.status).toBe(200);
      expect(stillOkB.json.result).toEqual({ content: [{ type: 'text', text: 'binding-B' }] });

      expect(fixture.receipts).toEqual([
        { bindingId: 'binding-A', method: 'tools/call', toolName: 'echo_binding', authorized: true },
        { bindingId: 'binding-A', method: 'tools/call', toolName: 'echo_binding', authorized: false },
        { bindingId: 'binding-A', method: 'tools/call', toolName: 'echo_binding', authorized: false },
        { bindingId: 'binding-B', method: 'tools/call', toolName: 'echo_binding', authorized: true },
      ]);
    } finally {
      await fixture.close();
    }
  });

  it('reports boolean marker presence without echoing sink payloads', () => {
    const clean = scanTextForMarkers('acp session started cleanly', {
      markerA: 'synth-marker-alpha',
      canary: 'synth-proc-canary',
    });
    expect(clean).toEqual({ markerA: false, canary: false });

    const leaked = scanTextForMarkers('debug env SYNTH_CANARY=synth-proc-canary', {
      markerA: 'synth-marker-alpha',
      canary: 'synth-proc-canary',
    });
    expect(leaked).toEqual({ markerA: false, canary: true });
  });
});
