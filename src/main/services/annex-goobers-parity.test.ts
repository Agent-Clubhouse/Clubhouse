import { describe, expect, it, vi } from 'vitest';
import type { RunList } from '../../shared/goobers-api-types';
import type { GoobersConnectionState } from '../../shared/goobers-types';
import {
  isRemoteGoobersDaemonStartResponse,
  isRemoteGoobersDaemonStopResponse,
  isRemoteGoobersDisconnectResponse,
  isRemoteGoobersListRunsResponse,
  isRemoteGoobersStateResponse,
  isRemoteGoobersValidateRootResponse,
  isValidGoobersRootPathInput,
  isValidGoobersRunListQuery,
} from '../../shared/remote-goobers-parity';
import {
  createAnnexGoobersParityHost,
  createDefaultAnnexGoobersParityHost,
  type AnnexGoobersParityDeps,
} from './annex-goobers-parity';

const FAKE_TOKEN = 'sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz1234567890';

function makeState(overrides: Partial<GoobersConnectionState> = {}): GoobersConnectionState {
  return {
    configured: true,
    instanceRoot: '/Users/alice/private/goobers-root',
    rootIdentity: '0123456789abcdef0123456789abcdef',
    instanceName: 'demo-instance',
    instanceEnvironment: 'dev',
    daemon: {
      state: 'running',
      address: '127.0.0.1:4242',
      pid: 12345,
      version: '0.4.0',
      startedAt: '2026-12-06T00:00:00.000Z',
      lastTickAgeMillis: 150,
      draining: false,
    },
    connection: 'connected',
    stream: 'live',
    instance: {
      apiVersion: 'v1',
      schemaVersion: 'v1',
      name: 'demo-instance',
      environment: 'dev',
      instanceRoot: '/Users/alice/private/goobers-root',
      ready: true,
      status: 'ready',
      concurrency: { activeRuns: 1, maxConcurrentRuns: 4 },
      counts: { gaggles: 1, goobers: 2, workflows: 3, activeRuns: 1 },
      warnings: [{ code: 'CFG001', explanation: `Bad config at /Users/alice/private/cfg.yaml ${FAKE_TOKEN}` }],
      maintenance: {
        kind: 'gc',
        state: 'failed',
        trigger: 'manual',
        candidates: 1,
        removed: 0,
        failures: 1,
        errorSummary: `Failed cleaning /Users/alice/private/cache ${FAKE_TOKEN}`,
      },
      storageHealth: {
        tier: 'ok',
        path: '/Users/alice/private/goobers-root/data',
        freeBytes: 1000,
        totalBytes: 2000,
        warningFloorBytes: 100,
        warningFloorPercent: 5,
        criticalFloorBytes: 50,
        criticalFloorPercent: 2,
        measuredAt: '2026-12-06T00:00:00.000Z',
      },
      fleetEnrolled: false,
    },
    health: null,
    apiCompatible: true,
    lastError: {
      code: 'daemon-start-unknown',
      message: `Start timed out in /Users/alice/private/goobers-root ${FAKE_TOKEN}`,
      stderr: `fatal: token=${FAKE_TOKEN} at /Users/alice/private/secret.env`,
      logPathHint: '/Users/alice/private/goobers-root/scheduler',
    },
    lastUpdatedAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  };
}

function makeRuns(): RunList {
  return {
    runs: [{
      id: 'run_1',
      workflow: 'ci',
      workflowVersion: 1,
      gaggle: 'main-gaggle',
      trigger: { kind: 'manual' },
      phase: 'failed',
      terminal: true,
      startedAt: '2026-12-06T00:00:00.000Z',
      durationMillis: 500,
      lastActivityAt: '2026-12-06T00:00:00.500Z',
      stale: false,
      repassCount: 0,
      retryCount: 0,
      noWork: false,
      terminalReason: `Crash in /Users/alice/private/work ${FAKE_TOKEN}`,
      engineFallback: {
        gaggle: 'main-gaggle',
        workflow: 'ci',
        runId: 'run_1',
        at: '2026-12-06T00:00:00.000Z',
        reason: `Fallback at /etc/private/runner.conf ${FAKE_TOKEN}`,
        reasonClass: 'config',
        placementDeclared: false,
      },
      operator: {
        liveness: 'terminal',
        trajectory: 'failed',
        pullRequest: { provider: 'github', kind: 'pr', id: '42', url: 'https://github.com/org/repo/pull/42' },
        claim: { leaseStatus: 'released', providerMarker: 'm1' },
        latestError: { code: 'E_FAIL', message: `Denied /Users/alice/private/key ${FAKE_TOKEN}` },
        review: { verdict: 'changes', rationale: `See /Users/alice/private/log ${FAKE_TOKEN}` },
        potentialBlockers: [`Blocked by /Users/alice/private/lock ${FAKE_TOKEN}`],
        diagnosticsLimitations: [`Missing /Users/alice/private/diag ${FAKE_TOKEN}`],
      },
    }],
    nextCursor: 'cur_2',
  };
}

function makeDeps(overrides: Partial<AnnexGoobersParityDeps> = {}) {
  const deps: AnnexGoobersParityDeps = {
    isSupportedPlatform: vi.fn(async () => true),
    unsupportedPlatform: vi.fn(async () => ({ error: { code: 'unsupported-platform', message: 'Goobers is not supported on this platform' } })),
    subscribe: vi.fn(async (beforeSubscribe) => { beforeSubscribe?.(); }),
    getState: vi.fn(async () => makeState()),
    validateInstanceRoot: vi.fn(async (root, beforeRead) => {
      beforeRead?.();
      if (root === '/Users/alice/private/goobers-root') {
        return { ok: true, instanceId: '0123456789abcdef0123456789abcdef' };
      }
      return { ok: false, error: { code: 'not-a-goobers-instance-root', message: `No 'instance.yaml' found in ${root} — ${FAKE_TOKEN}` } };
    }),
    listRuns: vi.fn(async (_q, beforeRead) => { beforeRead?.(); return makeRuns(); }),
    connect: vi.fn(async (beforeConnect) => { beforeConnect?.(); return makeState(); }),
    disconnect: vi.fn(async (beforeDisconnect) => { beforeDisconnect?.(); }),
    daemonStart: vi.fn(async (beforeSpawn) => { beforeSpawn?.(); return { ok: true }; }),
    daemonStop: vi.fn(async (beforeSpawn) => { beforeSpawn?.(); return { ok: true }; }),
    ...overrides,
  };
  return { deps, host: createAnnexGoobersParityHost(deps) };
}

describe('annex-goobers-parity (#4685)', () => {
  it('constructs default host lazily without invoking goobersService until a route runs', async () => {
    const mod = await import('./goobers-service');
    const subSpy = vi.spyOn(mod.goobersService, 'subscribe');
    try {
      const defaultHost = createDefaultAnnexGoobersParityHost();
      expect(subSpy).not.toHaveBeenCalled();
      expect((await defaultHost.getState(() => false)).status).toBe(403);
      expect(subSpy).not.toHaveBeenCalled();
    } finally {
      subSpy.mockRestore();
    }
  });

  it('reads Goobers state with path/secret redaction and enforces the platform gate before subscribing', async () => {
    const { host, deps } = makeDeps();
    const res = await host.getState(() => true);
    expect(res.status).toBe(200);
    expect(deps.subscribe).toHaveBeenCalledTimes(1);
    const body = res.body as GoobersConnectionState;
    expect(body.instanceRoot).toBe('.../goobers-root');
    expect(body.daemon.address).toBe('127.0.0.1:4242');
    expect(body.rootIdentity).toBe('0123456789abcdef0123456789abcdef');
    expect(body.instance?.instanceRoot).toBe('.../goobers-root');
    expect(body.instance?.storageHealth?.path).toBe('.../data');
    expect(body.lastError?.logPathHint).toBe('.../scheduler');
    const raw = JSON.stringify(body);
    expect(raw).not.toContain('/Users/alice/private');
    expect(raw).not.toContain(FAKE_TOKEN);

    const unsupported = makeDeps({ isSupportedPlatform: vi.fn(async () => false) });
    const winRes = await unsupported.host.getState(() => true);
    expect(winRes).toEqual({
      status: 200,
      body: { error: { code: 'unsupported-platform', message: 'Goobers is not supported on this platform' } },
    });
    expect(unsupported.deps.subscribe).not.toHaveBeenCalled();

    // daemonStart and daemonStop return the same error envelope on unsupported platforms (matching local goobers-handlers.ts).
    expect(await unsupported.host.daemonStart({}, () => true)).toEqual({
      status: 200,
      body: { error: { code: 'unsupported-platform', message: 'Goobers is not supported on this platform' } },
    });
    expect(await unsupported.host.daemonStop({}, () => true)).toEqual({
      status: 200,
      body: { error: { code: 'unsupported-platform', message: 'Goobers is not supported on this platform' } },
    });
    expect(unsupported.deps.daemonStart).not.toHaveBeenCalled();
    expect(unsupported.deps.daemonStop).not.toHaveBeenCalled();
  });

  it('redacts exact home directories without leaking usernames and trims paths containing spaces', async () => {
    const placeholderHome = '/Users/example-user';
    const state = makeState({
      instanceRoot: placeholderHome,
      daemon: {
        state: 'running',
        address: `${placeholderHome}/Library/Application Support/Goobers App/daemon.sock`,
        pid: 12345,
        version: '0.4.0',
        startedAt: '2026-12-06T00:00:00.000Z',
        lastTickAgeMillis: 100,
        draining: false,
      },
      instance: {
        ...makeState().instance!,
        instanceRoot: `${placeholderHome}/My Workspace/Goobers Data`,
        warnings: [
          {
            code: 'CFG002',
            explanation: `Exact home ${placeholderHome} and spaced ${placeholderHome}/Application Support/Goobers Data/config.yaml failed`,
          },
          {
            code: 'CFG003',
            explanation: `Quoted "${placeholderHome}/My Dir/my file.yaml" and copied /opt/My Dir/a.txt to /var/Other Dir/b.txt`,
          },
          {
            code: 'CFG004',
            explanation: `Windows C:\\Program Files\\Goobers App\\state.db failed`,
          },
        ],
        storageHealth: {
          ...makeState().instance!.storageHealth!,
          path: `${placeholderHome}/`,
        },
      },
      lastError: {
        code: 'probe_failed',
        message: `Cannot read /opt/My Workspace/Goobers App/state.db: EACCES`,
        stderr: `home=${placeholderHome} path=/srv/App Support/Goobers Dir/`,
        logPathHint: placeholderHome,
      },
    });
    const { host } = makeDeps({
      homeDir: placeholderHome,
      getState: vi.fn(async () => state),
    });

    const res = await host.getState(() => true);
    expect(res.status).toBe(200);
    const body = res.body as GoobersConnectionState;
    expect(body.instanceRoot).toBe('<home>');
    expect(body.daemon.address).toBe('.../daemon.sock');
    expect(body.instance?.instanceRoot).toBe('.../Goobers Data');
    expect(body.instance?.storageHealth?.path).toBe('<home>/');
    expect(body.lastError?.logPathHint).toBe('<home>');
    expect(body.instance?.warnings[0].explanation).toBe('Exact home <home> and spaced .../config.yaml failed');
    expect(body.instance?.warnings[1].explanation).toBe('Quoted ".../my file.yaml" and copied .../a.txt to .../b.txt');
    expect(body.instance?.warnings[2].explanation).toBe('Windows .../state.db failed');
    expect(body.lastError?.message).toBe('Cannot read .../state.db: EACCES');
    expect(body.lastError?.stderr).toBe('home=<home> path=.../Goobers Dir/');
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('example-user');
    expect(serialized).not.toContain('Application Support');
    expect(serialized).not.toContain('My Workspace');
    expect(serialized).not.toContain('Program Files');
  });

  it('validates candidate instance roots with strict input rules, instanceId preservation, and path redaction', async () => {
    const { host } = makeDeps();
    expect(await host.validateRoot({ path: '/Users/alice/private/goobers-root' }, () => true)).toEqual({
      status: 200,
      body: { ok: true, instanceId: '0123456789abcdef0123456789abcdef' },
    });

    const badRoot = await host.validateRoot({ path: '/Users/alice/private/missing' }, () => true);
    expect(badRoot.status).toBe(200);
    expect(JSON.stringify(badRoot.body)).not.toContain('/Users/alice/private');
    expect(JSON.stringify(badRoot.body)).not.toContain(FAKE_TOKEN);

    expect((await host.validateRoot({ path: 'relative/path' }, () => true)).status).toBe(400);
    expect((await host.validateRoot({ path: '\\\\server\\share' }, () => true)).status).toBe(400);
    expect((await host.validateRoot({ path: '/bad\x00path' }, () => true)).status).toBe(400);
    expect((await host.validateRoot({ path: '/ok', actor: 'spoof' }, () => true)).status).toBe(400);
    expect((await host.validateRoot({ path: `/${'a'.repeat(4096)}` }, () => true)).status).toBe(400);
  });

  it('lists runs with strict query parsing, path/secret redaction, URL preservation, and response size cap', async () => {
    const { host, deps } = makeDeps();
    const res = await host.listRuns(
      new URLSearchParams('gaggle=main-gaggle&phase=running&limit=200&orderByActivity=true&showNoWork=false'),
      () => true,
    );
    expect(res.status).toBe(200);
    expect(deps.listRuns).toHaveBeenCalledWith(
      { gaggle: 'main-gaggle', phase: 'running', limit: 200, orderByActivity: true, showNoWork: false },
      expect.any(Function),
    );
    const body = res.body as RunList;
    expect(body.runs[0].operator?.pullRequest?.url).toBe('https://github.com/org/repo/pull/42');
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('/Users/alice/private');
    expect(serialized).not.toContain('/etc/private');
    expect(serialized).not.toContain(FAKE_TOKEN);

    expect((await host.listRuns(new URLSearchParams('unknown=1'), () => true)).status).toBe(400);
    expect((await host.listRuns(new URLSearchParams('phase=bogus'), () => true)).status).toBe(400);
    expect((await host.listRuns(new URLSearchParams('limit=0'), () => true)).status).toBe(400);
    expect((await host.listRuns(new URLSearchParams('limit=501'), () => true)).status).toBe(400);
    expect((await host.listRuns(new URLSearchParams('gaggle=../evil'), () => true)).status).toBe(400);
    expect((await host.listRuns(new URLSearchParams('orderByActivity=yes'), () => true)).status).toBe(400);

    const capped = createAnnexGoobersParityHost({ ...deps, maxResponseBytes: 64 });
    expect(await capped.listRuns(new URLSearchParams(), () => true)).toEqual({
      status: 413,
      body: { error: 'response_too_large' },
    });
  });

  it('rejects non-empty control payloads and enforces revocation before, mid-await, and post-commit with 409 committed', async () => {
    const { host } = makeDeps();
    expect((await host.connect({ author: 'spoof' }, () => true)).status).toBe(400);
    expect((await host.disconnect({ author: 'spoof' }, () => true)).status).toBe(400);
    expect((await host.daemonStart({ manageDaemon: true }, () => true)).status).toBe(400);
    expect((await host.daemonStop({ force: true }, () => true)).status).toBe(400);

    // 1. Revoked BEFORE action -> 403, zero side effects.
    const pre = makeDeps();
    expect(await pre.host.daemonStart({}, () => false)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(pre.deps.daemonStart).not.toHaveBeenCalled();

    // 2. Revoked MID-AWAIT before beforeSpawn runs -> 403, zero spawn!
    let midOk = true;
    let spawned = false;
    const mid = makeDeps({
      daemonStart: vi.fn(async (beforeSpawn) => {
        await Promise.resolve();
        midOk = false;
        beforeSpawn?.();
        spawned = true;
        return { ok: true };
      }),
    });
    expect(await mid.host.daemonStart({}, () => midOk)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(spawned).toBe(false);

    // 3. Revoked AFTER commit (during post-spawn follow-through) -> finishes follow-through, returns 409 committed!
    let postOk = true;
    let followThroughDone = false;
    const post = makeDeps({
      daemonStart: vi.fn(async (beforeSpawn) => {
        beforeSpawn?.();
        postOk = false;
        await Promise.resolve();
        followThroughDone = true;
        return { ok: true };
      }),
      daemonStop: vi.fn(async (beforeSpawn) => {
        beforeSpawn?.();
        postOk = false;
        await Promise.resolve();
        followThroughDone = true;
        return { ok: true };
      }),
      connect: vi.fn(async (beforeConnect) => {
        beforeConnect?.();
        postOk = false;
        await Promise.resolve();
        followThroughDone = true;
        return makeState();
      }),
      disconnect: vi.fn(async (beforeDisconnect) => {
        beforeDisconnect?.();
        postOk = false;
        followThroughDone = true;
      }),
    });

    postOk = true; followThroughDone = false;
    expect(await post.host.daemonStart({}, () => postOk)).toEqual({
      status: 409, body: { error: 'goobers_write_outcome_unknown', committed: true }, committed: true,
    });
    expect(followThroughDone).toBe(true);

    postOk = true; followThroughDone = false;
    expect(await post.host.daemonStop({}, () => postOk)).toEqual({
      status: 409, body: { error: 'goobers_write_outcome_unknown', committed: true }, committed: true,
    });
    expect(followThroughDone).toBe(true);

    postOk = true; followThroughDone = false;
    expect(await post.host.connect({}, () => postOk)).toEqual({
      status: 409, body: { error: 'goobers_write_outcome_unknown', committed: true }, committed: true,
    });
    expect(followThroughDone).toBe(true);

    postOk = true; followThroughDone = false;
    expect(await post.host.disconnect({}, () => postOk)).toEqual({
      status: 409, body: { error: 'goobers_write_outcome_unknown', committed: true }, committed: true,
    });
    expect(followThroughDone).toBe(true);

    // 4. Pre-spawn gate refusal (manageDaemon off) does NOT mark committed.
    const gated = makeDeps({
      daemonStart: vi.fn(async () => ({ ok: false, error: 'daemon-control-disabled' })),
    });
    expect(await gated.host.daemonStart({}, () => true)).toEqual({
      status: 200,
      body: { ok: false, error: 'daemon-control-disabled' },
    });
  });

  type Host = ReturnType<typeof makeDeps>['host'];
  type Ask = (host: Host, authorized: () => boolean) => Promise<{ status: number; body: unknown; committed?: boolean }>;
  const READS: Array<[string, string[], Ask]> = [
    ['getState', ['isSupportedPlatform', 'subscribe', 'getState'], (h, ok) => h.getState(ok)],
    ['validateRoot', ['isSupportedPlatform', 'validateInstanceRoot'], (h, ok) => h.validateRoot({ path: '/Users/alice/private/goobers-root' }, ok)],
    ['listRuns', ['isSupportedPlatform', 'listRuns'], (h, ok) => h.listRuns(new URLSearchParams(), ok)],
  ];
  const CHANGES: Array<['connect' | 'disconnect' | 'daemonStart' | 'daemonStop']> = [['connect'], ['disconnect'], ['daemonStart'], ['daemonStop']];
  const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
  const UNKNOWN = { status: 409, body: { error: 'goobers_write_outcome_unknown', committed: true }, committed: true };

  it.each([...READS, ...CHANGES.map(([name]): [string, string[], Ask] => [name, ['isSupportedPlatform', name], (h, ok) => h[name]({}, ok)])])(
    '%s asks nothing more of Goobers once access ends', async (_name, services, ask) => {
      for (let last = 0; last < services.length; last++) {
        let paired = true;
        const asked: string[] = [];
        const base = makeDeps().deps;
        const traced = Object.fromEntries(Object.entries(base).map(([name, service]) => [name, (...args: unknown[]) => {
          asked.push(name);
          if (name === services[last]) paired = false;
          return (service as (...a: unknown[]) => unknown)(...args);
        }]));
        expect(await ask(makeDeps(traced).host, () => paired)).toEqual(REVOKED);
        expect(asked).toEqual(services.slice(0, last + 1));
      }
    });

  it.each([...READS.map(([name, , ask]): [string, Ask] => [name, ask]), ...CHANGES.map(([name]): [string, Ask] => [name, (h, ok) => h[name](undefined, ok)])])(
    '%s says why where Goobers cannot run, unless access ended meanwhile', async (_name, ask) => {
      const error = { error: { code: 'unsupported-platform', message: 'Goobers is not supported on this platform' } };
      const unsupported = makeDeps({ isSupportedPlatform: vi.fn(async () => false) });
      expect(await ask(unsupported.host, () => true)).toEqual({ status: 200, body: error });
      let paired = true;
      const ended = makeDeps({ isSupportedPlatform: vi.fn(async () => false), unsupportedPlatform: vi.fn(async () => { paired = false; return error; }) });
      expect(await ask(ended.host, () => paired)).toEqual(REVOKED);
    });

  it.each(CHANGES)('%s: a failure is thrown on before the change, and leaves the outcome unknown after it', async (name) => {
    const before = makeDeps({ [name]: vi.fn(async () => { throw new Error('no service'); }) });
    await expect(before.host[name]({}, () => true)).rejects.toThrow('no service');
    const after = makeDeps({ [name]: vi.fn(async (begin?: () => void) => { begin?.(); throw new Error('lost'); }) });
    expect(await after.host[name]({}, () => true)).toEqual(UNKNOWN);
  });

  it.each(CHANGES)('%s says it changed something only once it began', async (name) => {
    expect((await makeDeps().host[name]({}, () => true)).committed).toBe(true);
    const refused = name === 'connect' || name === 'disconnect' ? { error: { code: 'busy', message: 'Busy' } } : { ok: false, error: 'Busy' };
    const gated = makeDeps({ [name]: vi.fn(async () => refused) as never });
    expect(await gated.host[name]({}, () => true)).toEqual({ status: 200, body: refused });
  });

  it.each([['subscribe', READS[0][2]], ['validateInstanceRoot', READS[1][2]], ['listRuns', READS[2][2]]] as const)(
    '%s asks once more about access when Goobers has loaded, before it does anything', async (name, ask) => {
      let paired = true;
      let did = false;
      const loading = makeDeps({ [name]: vi.fn(async (...args: unknown[]) => {
        paired = false;
        for (const check of args) if (typeof check === 'function') check();
        did = true;
      }) });
      expect(await ask(loading.host, () => paired)).toEqual(REVOKED);
      expect(did).toBe(false);
    });

  it('does not call a disconnect that Goobers refused a change', async () => {
    let paired = true;
    const refused = (end: boolean) => makeDeps({ disconnect: vi.fn(async (begin) => { begin?.(); if (end) paired = false; return { error: { code: 'busy', message: 'Busy' } }; }) as never });
    expect(await refused(false).host.disconnect({}, () => paired)).toEqual({ status: 200, body: { error: { code: 'busy', message: 'Busy' } } });
    expect(await refused(true).host.disconnect({}, () => paired)).toEqual(REVOKED);
  });

  it('keeps paths out of a daemon failure', async () => {
    const failed = makeDeps({ daemonStop: vi.fn(async () => ({ ok: false, error: `Locked by /Users/alice/private/lock ${FAKE_TOKEN}` })) });
    const body = JSON.stringify((await failed.host.daemonStop({}, () => true)).body);
    expect(body).toContain('.../lock');
    expect(body).not.toMatch(/alice|sk-ant/);
  });

  it('validates shared client request and response shapes', () => {
    expect(isValidGoobersRootPathInput('/valid/root')).toBe(true);
    expect(isValidGoobersRootPathInput('C:\\Users\\demo\\root')).toBe(true);
    expect(isValidGoobersRootPathInput('relative')).toBe(false);
    expect(isValidGoobersRootPathInput('\\\\server\\share')).toBe(false);
    expect(isValidGoobersRunListQuery({ phase: 'running', limit: 200, showNoWork: false })).toBe(true);
    expect(isValidGoobersRunListQuery({ phase: 'invalid' })).toBe(false);
    expect(isValidGoobersRunListQuery({ limit: 501 })).toBe(false);

    expect(isRemoteGoobersStateResponse(makeState())).toBe(true);
    expect(isRemoteGoobersStateResponse({ error: { code: 'unsupported-platform', message: 'no' } })).toBe(true);
    expect(isRemoteGoobersStateResponse({ bogus: true })).toBe(false);
    expect(isRemoteGoobersValidateRootResponse({ ok: true, instanceId: 'abc' })).toBe(true);
    expect(isRemoteGoobersValidateRootResponse({ ok: 'yes' })).toBe(false);
    expect(isRemoteGoobersListRunsResponse(makeRuns())).toBe(true);
    expect(isRemoteGoobersListRunsResponse({ runs: 'nope' })).toBe(false);
    expect(isRemoteGoobersDisconnectResponse({ ok: true })).toBe(true);
    expect(isRemoteGoobersDisconnectResponse({ ok: false })).toBe(false);
    expect(isRemoteGoobersDaemonStartResponse({ ok: true, holderKind: 'daemon' })).toBe(true);
    expect(isRemoteGoobersDaemonStartResponse({ error: { code: 'unsupported-platform', message: 'no' } })).toBe(true);
    expect(isRemoteGoobersDaemonStartResponse({ ok: true, holderKind: 'other' })).toBe(false);
    expect(isRemoteGoobersDaemonStopResponse({ ok: true, alreadyStopped: true })).toBe(true);
    expect(isRemoteGoobersDaemonStopResponse({ error: { code: 'unsupported-platform', message: 'no' } })).toBe(true);
    expect(isRemoteGoobersDaemonStopResponse({ ok: true, alreadyStopped: 'yes' })).toBe(false);
  });
});
