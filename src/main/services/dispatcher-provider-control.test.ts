import { beforeEach, describe, expect, it, vi } from 'vitest';
const w = vi.hoisted(() => ({ enabled: true, access: 'open', version: 1, removed: false, disabled: [] as string[], control: 'hands-off', connected: true, helper: false, commits: 0, revoke: false, revokeBinding: false, census: vi.fn(), afterCensus: undefined as undefined | (() => void) }));
vi.mock('./agent-provider-control', () => ({
  previewAgentProvider: async (_p: string, _t: string, _v: string, actor: any) => { await actor.assertAuthorized(); return { canSave: true }; },
  changeAgentProvider: async (_p: string, _t: string, _v: string, _s: string, actor: any) => { if (w.revoke) w.control = 'ask-everything'; if (w.revokeBinding) w.disabled = ['read_output']; await actor.assertAuthorized(); w.commits++; return { status: 'changed' }; },
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => ({ projectPath: '/dispatcher' }) } }));
vi.mock('./clubhouse-mcp/dispatcher-gate', () => ({ isDispatcherAgent: () => w.enabled }));
vi.mock('./clubhouse-mcp/mcp-call-gate', () => ({ mcpCallAccess: () => w.access }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getVersion: () => w.version, getBindingsForAgent: () => [{ targetId: 'target', targetKind: 'agent', disabledTools: w.disabled }] } }));
vi.mock('./persisted-bindings', () => ({ isBindingRemovedByUser: () => w.removed }));
vi.mock('./dispatcher-connections', () => ({ readAgentCensus: w.census, isConnectedOrchestrator: () => w.connected && !w.helper }));
vi.mock('../telemetry/dispatcher-telemetry', () => ({ recordDispatcherControl: vi.fn(() => true), auditString: (s: string) => s }));
vi.mock('./project-store', () => ({ list: async () => [{ path: '/project', id: 'project' }] }));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
import { dispatcherProviderControl } from './dispatcher-provider-control';
const run = () => dispatcherProviderControl('dispatcher', 'target', true, { provider: 'codex-cli', expectedState: 'token' });
beforeEach(() => {
  Object.assign(w, { enabled: true, access: 'open', version: 1, removed: false, disabled: [], control: 'hands-off', connected: true, helper: false, commits: 0, revoke: false, revokeBinding: false, afterCensus: undefined });
  w.census.mockReset().mockImplementation(async () => {
    await Promise.resolve(); w.afterCensus?.();
    return { registered: new Set(['/project']), unreadable: new Set(), agents: new Map([['target', { projectPath: '/project', agent: { id: 'target' }, policy: { control: w.control } }]]) };
  });
});
it.each(['hands-off', 'ask-before-start'])('saves under existing %s control without starting', async (control) => { w.control = control; expect(await run()).toMatchObject({ status: 'changed' }); expect(w.commits).toBe(1); });
it.each([
  ['enabled', false, 'not_dispatcher'], ['access', 'report_only', 'not_dispatcher'], ['removed', true, 'permission_revoked'],
  ['disabled', ['sleep_agent'], 'tool_denied'], ['disabled', ['change_provider'], 'tool_denied'], ['connected', false, 'not_connected_orchestrator'],
  ['helper', true, 'not_connected_orchestrator'], ['control', 'ask-everything', 'control_requires_user'],
] as const)('refuses %s=%s', async (key, value, code) => { Object.assign(w, { [key]: value }); await expect(run()).rejects.toMatchObject({ code }); expect(w.commits).toBe(0); });
it('rechecks the target policy at commit', async () => { w.revoke = true; await expect(run()).rejects.toMatchObject({ code: 'control_requires_user' }); expect(w.commits).toBe(0); });
it('does not expose arbitrary settings, self or unwired targets', async () => {
  await expect(dispatcherProviderControl('dispatcher', 'target', true, { provider: 'codex-cli', expectedState: 'x', model: 'anything' })).rejects.toMatchObject({ code: 'invalid_args' });
  await expect(dispatcherProviderControl('dispatcher', 'dispatcher', false, { provider: 'codex-cli' })).rejects.toMatchObject({ code: 'self_target' });
  await expect(dispatcherProviderControl('dispatcher', 'other', false, { provider: 'codex-cli' })).rejects.toMatchObject({ code: 'permission_revoked' });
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
    ['disabled', ['sleep_agent'], 'tool_denied'], ['disabled', ['change_provider'], 'tool_denied'], ['connected', false, 'not_connected_orchestrator'],
    ['control', 'ask-everything', 'control_requires_user'],
  ] as const)('still refuses %s=%s exactly as locally', async (key, value, code) => {
    Object.assign(w, { [key]: value });
    await expect(ownRun()).rejects.toMatchObject({ code });
    expect(w.commits).toBe(0);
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
