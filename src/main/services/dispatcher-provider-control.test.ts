import { beforeEach, describe, expect, it, vi } from 'vitest';
const w = vi.hoisted(() => ({ enabled: true, access: 'open', version: 1, removed: false, disabled: [] as string[], control: 'hands-off', connected: true, orchestrate: true, helper: false, commits: 0, revoke: false, revokeBinding: false, census: vi.fn(), afterCensus: undefined as undefined | (() => void), lastSelection: undefined as unknown, lastActor: undefined as any, lastMoveOptions: undefined as unknown, lastHandoffOptions: undefined as unknown }));
vi.mock('./agent-provider-control', () => ({
  previewAgentProvider: async (_p: string, _t: string, _v: string, actor: any, _g?: number, selection?: unknown, _w?: unknown, handoffOptions?: unknown) => { w.lastActor = actor; w.lastSelection = selection; w.lastHandoffOptions = handoffOptions; await actor.assertAuthorized(); return { canSave: true }; },
  changeAgentProvider: async (_p: string, _t: string, _v: string, _s: string, actor: any, selection?: unknown, moveOptions?: unknown) => { w.lastActor = actor; w.lastSelection = selection; w.lastMoveOptions = moveOptions; if (w.revoke) w.control = 'ask-everything'; if (w.revokeBinding) w.disabled = ['read_output']; await actor.assertAuthorized(); actor.assertCommitAuthorized?.(); w.commits++; return { status: 'changed', savedProvider: _v }; },
}));
vi.mock('./agent-runtime/chat-transcript', () => ({ chatTranscriptHead: async () => ({ sessionId: 'sess-prev', lastSeq: 4 }) }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => ({ projectPath: '/dispatcher' }) } }));
vi.mock('./clubhouse-mcp/dispatcher-gate', () => ({ isDispatcherAgent: () => w.enabled, setDispatcherIdLookup: vi.fn() }));
vi.mock('./clubhouse-mcp/mcp-call-gate', () => ({ mcpCallAccess: () => w.access }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getVersion: () => w.version, getBindingsForAgent: () => [{ targetId: 'target', targetKind: 'agent', disabledTools: w.disabled }] } }));
vi.mock('./persisted-bindings', () => ({ isBindingRemovedByUser: () => w.removed }));
vi.mock('./dispatcher-connections', () => ({
  readAgentCensus: w.census,
  isLinkableAgent: () => w.connected && !w.helper,
  isConnectedOrchestrator: () => w.connected && !w.helper && w.orchestrate,
}));
vi.mock('../telemetry/dispatcher-telemetry', () => ({ recordDispatcherControl: vi.fn(() => true), auditString: (s: string) => s }));
vi.mock('./project-store', () => ({ list: async () => [{ path: '/project', id: 'project' }] }));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
import { dispatcherProviderControl } from './dispatcher-provider-control';
const run = () => dispatcherProviderControl('dispatcher', 'target', true, { provider: 'codex-cli', expectedState: 'token' });
beforeEach(() => {
  Object.assign(w, { enabled: true, access: 'open', version: 1, removed: false, disabled: [], control: 'hands-off', connected: true, orchestrate: true, helper: false, commits: 0, revoke: false, revokeBinding: false, afterCensus: undefined, lastSelection: undefined, lastActor: undefined, lastMoveOptions: undefined, lastHandoffOptions: undefined });
  w.census.mockReset().mockImplementation(async () => {
    await Promise.resolve(); w.afterCensus?.();
    return { registered: new Set(['/project']), unreadable: new Set(), agents: new Map([['target', { projectPath: '/project', agent: { id: 'target' }, policy: { control: w.control, orchestrate: w.orchestrate, connectToDispatcher: w.connected } }]]) };
  });
});
it.each(['hands-off', 'ask-before-start'])('saves under existing %s control without starting', async (control) => { w.control = control; expect(await run()).toMatchObject({ status: 'changed' }); expect(w.commits).toBe(1); });
it('allows a connected non-orchestrator durable agent (isLinkableAgent, #4765)', async () => {
  w.orchestrate = false;
  expect(await dispatcherProviderControl('dispatcher', 'target', false, { provider: 'codex-cli' })).toMatchObject({ canSave: true });
  expect(await run()).toMatchObject({ status: 'changed' });
  expect(w.commits).toBe(1);
});
it.each([
  ['enabled', false, 'not_dispatcher'], ['access', 'report_only', 'not_dispatcher'], ['removed', true, 'permission_revoked'],
  ['disabled', ['sleep_agent'], 'tool_denied'], ['disabled', ['change_provider'], 'tool_denied'], ['connected', false, 'not_connected_to_dispatcher'],
  ['helper', true, 'not_connected_to_dispatcher'], ['control', 'ask-everything', 'control_requires_user'],
] as const)('refuses %s=%s', async (key, value, code) => { Object.assign(w, { [key]: value }); await expect(run()).rejects.toMatchObject({ code }); expect(w.commits).toBe(0); });
it('rechecks the target policy at commit', async () => { w.revoke = true; await expect(run()).rejects.toMatchObject({ code: 'control_requires_user' }); expect(w.commits).toBe(0); });
it('does not expose arbitrary settings, self or unwired targets', async () => {
  await expect(dispatcherProviderControl('dispatcher', 'target', true, { provider: 'codex-cli', expectedState: 'x', access: 'full_access' })).rejects.toMatchObject({ code: 'invalid_args' });
  await expect(dispatcherProviderControl('dispatcher', 'target', true, { provider: 'codex-cli', expectedState: 'x', freeAgentMode: true })).rejects.toMatchObject({ code: 'invalid_args' });
  await expect(dispatcherProviderControl('dispatcher', 'dispatcher', false, { provider: 'codex-cli' })).rejects.toMatchObject({ code: 'self_target' });
  await expect(dispatcherProviderControl('dispatcher', 'other', false, { provider: 'codex-cli' })).rejects.toMatchObject({ code: 'permission_revoked' });
});
it('maps optional v2 contractVersion, model and effort to ProviderSelection while keeping v1 when omitted (#4765)', async () => {
  await dispatcherProviderControl('dispatcher', 'target', false, { provider: 'codex-cli' });
  expect(w.lastSelection).toBeUndefined();
  await dispatcherProviderControl('dispatcher', 'target', false, { provider: 'codex-cli', contractVersion: 2 });
  expect(w.lastSelection).toEqual({ contractVersion: 2 });
  expect(typeof w.lastActor.assertCommitAuthorized).toBe('function');
  await dispatcherProviderControl('dispatcher', 'target', true, { provider: 'codex-cli', expectedState: 'tok', model: 'gpt-5.4', effort: 'high' });
  expect(w.lastSelection).toEqual({ contractVersion: 2, model: { kind: 'selected', id: 'gpt-5.4' }, effort: 'high' });
  await dispatcherProviderControl('dispatcher', 'target', true, { provider: 'codex-cli', expectedState: 'tok', model: null, effort: null });
  expect(w.lastSelection).toEqual({ contractVersion: 2, model: { kind: 'provider_default' }, effort: null });
});
it.each([
  { provider: 'codex-cli', contractVersion: 1 },
  { provider: 'codex-cli', contractVersion: 3 },
  { provider: 'codex-cli', contractVersion: '2' },
  { provider: 'codex-cli', model: '' },
  { provider: 'codex-cli', model: 'default' },
  { provider: 'codex-cli', model: 'a'.repeat(257) },
  { provider: 'codex-cli', model: 'bad\nmodel' },
  { provider: 'codex-cli', model: 7 },
  { provider: 'codex-cli', effort: '' },
  { provider: 'codex-cli', effort: 'a'.repeat(65) },
  { provider: 'codex-cli', effort: 'high\x00' },
  { provider: 'codex-cli', effort: true },
  { provider: 'bad\nprovider' },
  { provider: 'codex-cli', reason: 'quota_exhausted' },
  { provider: 'codex-cli', resetsAt: '2026-12-06T05:00:00Z' },
  { provider: 'codex-cli', bootstrap: true },
])('refuses invalid v2/selection arguments %j', async (args) => {
  await expect(dispatcherProviderControl('dispatcher', 'target', false, args)).rejects.toMatchObject({ code: 'invalid_args' });
  expect(w.commits).toBe(0);
});
it('forwards move provenance (reason, resetsAt, bootstrap, transcriptSessionId) on change and audits without secrets (#4765)', async () => {
  const telemetry = await import('../telemetry/dispatcher-telemetry');
  vi.mocked(telemetry.recordDispatcherControl).mockClear();
  await dispatcherProviderControl('dispatcher', 'target', true, {
    provider: 'codex-cli',
    expectedState: 'tok',
    reason: 'quota_exhausted',
    resetsAt: '2026-12-06T05:00:00Z',
    bootstrap: true,
  });
  expect(w.lastMoveOptions).toEqual({
    reason: 'quota_exhausted',
    resetsAt: '2026-12-06T05:00:00Z',
    bootstrap: true,
    transcriptSessionId: 'sess-prev',
  });
  expect(telemetry.recordDispatcherControl).toHaveBeenCalledWith(expect.objectContaining({
    tool: 'change_provider',
    actorId: 'dispatcher',
    targets: ['target'],
    outcome: 'ok',
    requested: expect.objectContaining({
      provider: 'codex-cli',
      reason: 'quota_exhausted',
      resetsAt: '2026-12-06T05:00:00Z',
      bootstrap: true,
    }),
  }));
});
it.each([
  { provider: 'codex-cli', expectedState: 'tok', reason: '' },
  { provider: 'codex-cli', expectedState: 'tok', reason: 'a'.repeat(129) },
  { provider: 'codex-cli', expectedState: 'tok', reason: 'bad\nreason' },
  { provider: 'codex-cli', expectedState: 'tok', resetsAt: 'not-a-timestamp' },
  { provider: 'codex-cli', expectedState: 'tok', resetsAt: '2026-12-06' },
  { provider: 'codex-cli', expectedState: 'tok', bootstrap: 'yes' },
  { provider: 'codex-cli', expectedState: 'tok', requireHandoff: 'yes' },
  { provider: 'codex-cli', expectedState: 'tok', handoffId: '' },
  { provider: 'codex-cli', expectedState: 'tok', handoffId: 'a'.repeat(129) },
  { provider: 'codex-cli', expectedState: 'tok', handoffId: 'bad\nid' },
])('refuses invalid change provenance arguments %j', async (args) => {
  await expect(dispatcherProviderControl('dispatcher', 'target', true, args)).rejects.toMatchObject({ code: 'invalid_args' });
  expect(w.commits).toBe(0);
});

it('passes the explicit choice to both operations without attaching the default transcript', async () => {
  const args = { provider: 'codex-cli', withoutContext: true };
  await dispatcherProviderControl('dispatcher', 'target', false, args);
  expect(w.lastActor.defaultMoveContext).toBe(true);
  expect(w.lastHandoffOptions).toEqual({ withoutContext: true });
  await dispatcherProviderControl('dispatcher', 'target', true, { ...args, expectedState: 'tok' });
  expect(w.lastActor.defaultMoveContext).toBe(true);
  expect(w.lastMoveOptions).toEqual({ withoutContext: true });
});

it.each([{ requireHandoff: true }, { handoffId: 'one' }, { bootstrap: true }, { withoutContext: 'yes' }])(
  'refuses an ambiguous context choice %j', async (invalid) => {
    const args = { provider: 'codex-cli', withoutContext: true, ...invalid };
    await expect(dispatcherProviderControl('dispatcher', 'target', false, args)).rejects.toMatchObject({ code: 'invalid_args' });
    await expect(dispatcherProviderControl('dispatcher', 'target', true, { ...args, expectedState: 'tok' }))
      .rejects.toMatchObject({ code: 'invalid_args' });
    expect(w.commits).toBe(0);
  },
);

it('forwards optional requireHandoff and handoffId on preview and change (#5886)', async () => {
  const bare = await dispatcherProviderControl('dispatcher', 'target', false, { provider: 'codex-cli' });
  expect(bare).toMatchObject({ canSave: true, moveHandoff: { present: false } });

  await dispatcherProviderControl('dispatcher', 'target', false, {
    provider: 'codex-cli',
    requireHandoff: true,
    handoffId: 'handoff-42',
  });
  expect(w.lastHandoffOptions).toEqual({ requireHandoff: true, handoffId: 'handoff-42' });

  await dispatcherProviderControl('dispatcher', 'target', true, {
    provider: 'codex-cli',
    expectedState: 'tok',
    requireHandoff: true,
    handoffId: 'handoff-42',
  });
  expect(w.lastMoveOptions).toEqual({
    bootstrap: true,
    transcriptSessionId: 'sess-prev',
    requireHandoff: true,
    handoffId: 'handoff-42',
  });
});

it('rejects a change to this wire at commit', async () => { w.revokeBinding = true; await expect(run()).rejects.toMatchObject({ code: 'permission_revoked' }); expect(w.commits).toBe(0); });

it('keeps the native census invocation unchanged without a recipient hook', async () => {
  await run();
  expect(w.census.mock.calls.every(args => args.length === 0)).toBe(true);
});

it('isn\'t refused when some other wire in the app changes (#3109)', async () => {
  const keys: string[] = [];
  const control = await import('./agent-provider-control');
  const spy = vi.spyOn(control, 'previewAgentProvider').mockImplementation(async (_p, _t, _v, actor: any) => { keys.push(actor.key); await actor.assertAuthorized(); return { canSave: true } as never; });
  await dispatcherProviderControl('dispatcher', 'target', false, { provider: 'codex-cli' });
  w.version += 5;
  await dispatcherProviderControl('dispatcher', 'target', false, { provider: 'codex-cli' });
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  spy.mockRestore();
});

it('uses the verified recipient group while keeping the native orchestrator control policy', async () => {
  w.enabled = false; // The foreign Dispatcher is not registered as this computer's Dispatcher.
  const assertAuthorized = vi.fn();
  const control = await import('./agent-provider-control');
  const spy = vi.spyOn(control, 'changeAgentProvider').mockImplementation(async (_p, _t, _v, _s, actor) => {
    await actor.assertAuthorized(); actor.assertLegacyCommitAuthorized!({ id: 'target' } as never); w.commits++;
    return { status: 'changed' } as never;
  });
  try {
    await expect(dispatcherProviderControl('dispatcher@peer', 'target', true, { provider: 'codex-cli', expectedState: 'token' },
      { key: 'original', assertAuthorized })).resolves.toMatchObject({ status: 'changed' });
    expect(w.census).toHaveBeenCalledWith({ strict: true });
    expect(w.commits).toBe(1);
    expect(assertAuthorized).toHaveBeenCalled();
  } finally { spy.mockRestore(); }
});

it('refuses a retired recipient after deferred native target discovery', async () => {
  let admitted = true;
  const recipient = { key: 'original', assertAuthorized: () => { if (!admitted) throw new Error('retired'); } };
  w.afterCensus = () => { admitted = false; };
  await expect(dispatcherProviderControl('dispatcher@peer', 'target', true, { provider: 'codex-cli', expectedState: 'token' }, recipient)).rejects.toThrow('retired');
  expect(w.commits).toBe(0);
});

it('refuses a stale native cache snapshot at the recipient commit boundary', async () => {
  const control = await import('./agent-provider-control');
  const spy = vi.spyOn(control, 'changeAgentProvider').mockImplementation(async (_p, _t, _v, _s, actor) => {
    await actor.assertAuthorized();
    actor.assertLegacyCommitAuthorized!({ id: 'target', orchestration: { control: 'ask-everything' } } as never);
    w.commits++; return { status: 'changed' } as never;
  });
  try {
    await expect(dispatcherProviderControl('dispatcher@peer', 'target', true, { provider: 'codex-cli', expectedState: 'token' },
      { key: 'original', assertAuthorized: () => {} })).rejects.toMatchObject({ code: 'stale_state' });
    expect(w.commits).toBe(0);
  } finally { spy.mockRestore(); }
});

it.each(['unregistered', 'unreadable', 'ask-everything', 'helper'] as const)('preserves native recipient refusal for %s', async (reason) => {
  if (reason === 'ask-everything') w.control = reason;
  else if (reason === 'helper') w.helper = true;
  else w.census.mockResolvedValueOnce({ registered: new Set(reason === 'unregistered' ? [] : ['/project']),
    unreadable: new Set(reason === 'unreadable' ? ['/project'] : []), agents: new Map([['target', { projectPath: '/project' }]]) });
  await expect(dispatcherProviderControl('dispatcher@peer', 'target', true, { provider: 'codex-cli', expectedState: 'token' },
    { key: 'original', assertAuthorized: () => {} })).rejects.toBeDefined();
  expect(w.commits).toBe(0);
});

// #4011: this computer's own Dispatcher acting for another computer passes its fence AND every local check.
describe('own Dispatcher control for another computer', () => {
  const ownRun = (assertAuthorized = vi.fn(), change = true) => dispatcherProviderControl('dispatcher', 'target', change,
    change ? { provider: 'codex-cli', expectedState: 'token' } : { provider: 'codex-cli' }, { key: 'own', assertAuthorized, ownDispatcher: true });
  it.each([true, false])('runs with the fence and the local checks (change=%s)', async (change) => {
    const fence = vi.fn();
    await expect(ownRun(fence, change)).resolves.toBeDefined();
    expect(fence).toHaveBeenCalled();
  });
  it.each([
    ['enabled', false, 'not_dispatcher'], ['access', 'report_only', 'not_dispatcher'], ['removed', true, 'permission_revoked'],
    ['disabled', ['sleep_agent'], 'tool_denied'], ['disabled', ['change_provider'], 'tool_denied'], ['connected', false, 'not_connected_to_dispatcher'],
    ['control', 'ask-everything', 'control_requires_user'],
  ] as const)('still refuses %s=%s exactly as locally', async (key, value, code) => {
    Object.assign(w, { [key]: value });
    await expect(ownRun()).rejects.toMatchObject({ code });
    expect(w.commits).toBe(0);
  });
  it('allows non-orchestrator connected agents and v2 model/effort remotely (#4765)', async () => {
    w.orchestrate = false;
    await expect(dispatcherProviderControl('dispatcher', 'target', true,
      { provider: 'codex-cli', expectedState: 'token', contractVersion: 2, model: 'gpt-5.4', effort: 'high' },
      { key: 'own', assertAuthorized: vi.fn(), ownDispatcher: true })).resolves.toMatchObject({ status: 'changed' });
    expect(w.lastSelection).toEqual({ contractVersion: 2, model: { kind: 'selected', id: 'gpt-5.4' }, effort: 'high' });
    expect(w.commits).toBe(1);
  });
  it('refuses when the fence closes before the commit', async () => {
    w.revoke = false;
    let open = true;
    const control = await import('./agent-provider-control');
    const spy = vi.spyOn(control, 'changeAgentProvider').mockImplementation(async (_p, _t, _v, _s, actor) => { open = false; await actor.assertAuthorized(); w.commits++; return { status: 'changed' } as never; });
    try {
      await expect(ownRun(vi.fn(() => { if (!open) throw Object.assign(new Error('permission_revoked'), { code: 'permission_revoked' }); }))).rejects.toThrow('permission_revoked');
      expect(w.commits).toBe(0);
    } finally { spy.mockRestore(); }
  });
});
