import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeHeldMessageRecipient as recipient } from './annex-held-recipient';
import { publishAgentInputReady } from './agent-input-ready';
import { heldAgentIdentityKey } from './held-agent-identity';

const store = vi.hoisted(() => ({
  projects: vi.fn(), configs: vi.fn(), cached: vi.fn(), registration: vi.fn(), primary: vi.fn(),
  readiness: vi.fn(), runtime: vi.fn(),
}));
vi.mock('./project-store', () => ({ peekProjects: store.projects }));
vi.mock('./agent-config', () => ({ peekDurableConfigs: store.configs, peekCachedDurableConfig: store.cached }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: store.registration } }));
vi.mock('./read-only-agent-target-witness', () => ({ readReadOnlyLaunchAgentPrimary: store.primary }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: store.runtime }));
vi.mock('./clubhouse-mcp/tools/agent-lifecycle', () => ({ agentInputReadiness: store.readiness }));
vi.mock('./clubhouse-mcp/tools/dispatcher-delivery', () => ({ isDispatcherTarget: (id: string) => id === 'dispatcher' }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const agent = { id: 'worker', name: 'Worker', createdAt: '2026-01-01', color: 'blue' };
const { id } = agent;
const projectPath = '/work';
const target = { namespace: 'root-1', identity: heldAgentIdentityKey(agent), projectPath };
const primary = { rootNamespace: target.namespace, raw: [agent] };

beforeEach(() => {
  store.projects.mockResolvedValue([{ path: projectPath }]);
  store.configs.mockResolvedValue([agent]);
  store.primary.mockReturnValue(primary);
  store.readiness.mockReturnValue('running');
  store.runtime.mockReturnValue({ kind: 'pty', isRunning: () => true });
});

describe('native held message recipient', () => {
  it('rejects Dispatcher before inspecting projects, checking identity or consulting a runtime', async () => {
    expect(await recipient.inspect('dispatcher')).toBeNull();
    expect(recipient.current('dispatcher', target)).toBe(false);
    expect(recipient.current('dispatcher', target, false)).toBe(false);
    expect(recipient.ready('dispatcher')).toBe(false);
    for (const peek of Object.values(store)) expect(peek).not.toHaveBeenCalled();
  });

  it('skips disposed and unrelated agents and reads only the first live match', async () => {
    store.projects.mockResolvedValue([{ path: '/old' }, { path: projectPath }, { path: '/last' }]);
    store.configs.mockResolvedValueOnce([{ ...agent, id: 'other' }, { ...agent, disposedAt: '2026-02-01' }]);
    expect(await recipient.inspect(id)).toStrictEqual(target);
    expect(store.configs.mock.calls).toEqual([['/old'], [projectPath]]);
    expect(store.primary).toHaveBeenCalledExactlyOnceWith(projectPath);
  });

  it('does not consult primary storage when no agent matches', async () => {
    expect(await recipient.inspect('absent')).toBeNull();
    expect(store.primary).not.toHaveBeenCalled();
  });

  it('does not trust the project listing when the primary identity is ambiguous', async () => {
    store.primary.mockReturnValue({ ...primary, raw: [agent, agent] });
    expect(await recipient.inspect(id)).toBeNull();
    expect(recipient.current(id, target)).toBe(false);
  });

  it('refuses an unreadable primary without retry or fallback to another project', async () => {
    store.projects.mockResolvedValue([{ path: projectPath }, { path: '/last' }]);
    store.primary.mockImplementationOnce(() => { throw new Error('unreadable'); });
    expect(await recipient.inspect(id)).toBeNull();
    expect(store.primary).toHaveBeenCalledExactlyOnceWith(projectPath);
    expect(store.configs).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('rejects a changed cached identity before reading (forInput=%s)', forInput => {
    store.cached.mockReturnValue({ ...agent, createdAt: '2026-02-01' });
    expect(recipient.current(id, target, forInput)).toBe(false);
    expect(store.cached).toHaveBeenCalledExactlyOnceWith(projectPath, id);
    expect(store.primary).not.toHaveBeenCalled();
  });

  it.each([true, false])('rejects a registration in another project (forInput=%s)', forInput => {
    store.registration.mockReturnValue({ projectPath: '/other' });
    expect(recipient.current(id, target, forInput)).toBe(false);
    expect(store.registration).toHaveBeenCalledExactlyOnceWith(id);
    expect(store.primary).not.toHaveBeenCalled();
  });

  it('allows a sleeping agent with no cached evidence to pass only the passive check', () => {
    store.primary.mockReturnValue({ ...primary, raw: [] });
    expect(recipient.current(id, target, false)).toBe(true);
    expect(store.primary).not.toHaveBeenCalled();
    expect(recipient.current(id, target)).toBe(false);
  });

  it('allows passive scans without a primary read and rechecks before input', () => {
    store.cached.mockReturnValue(agent);
    store.registration.mockReturnValue({ projectPath });
    expect(recipient.current(id, target, false)).toBe(true);
    expect(store.primary).not.toHaveBeenCalled();
    store.primary.mockReturnValue({ ...primary, rootNamespace: 'replaced' });
    expect(recipient.current(id, target, true)).toBe(false);
    expect(store.primary).toHaveBeenCalledExactlyOnceWith(projectPath);
  });

  it('defaults to checking the whole primary identity, independent of key order', () => {
    expect(recipient.current(id, target)).toBe(true);
    expect(store.primary).toHaveBeenCalledExactlyOnceWith(projectPath);
    store.primary.mockReturnValue({ ...primary, raw: [{ ...agent, createdAt: '2026-02-01' }] });
    expect(recipient.current(id, target)).toBe(false);
  });

  it('fails closed on a missing or unreadable identity', () => {
    store.primary.mockReturnValueOnce({ ...primary, raw: [] });
    expect(recipient.current(id, target)).toBe(false);
    store.primary.mockImplementationOnce(() => { throw new Error('unreadable'); });
    expect(recipient.current(id, target)).toBe(false);
  });

  it.each(['sleeping', 'starting', 'stopping'])('requires input readiness even for a running runtime (%s)', state => {
    store.readiness.mockReturnValue(state);
    expect(recipient.ready(id)).toBe(false);
  });

  it('requires a live runtime and does not check chat state for a terminal', () => {
    store.runtime.mockReturnValueOnce(undefined).mockReturnValueOnce({ kind: 'pty', isRunning: () => false });
    expect(recipient.ready(id)).toBe(false);
    expect(recipient.ready(id)).toBe(false);
    expect(recipient.ready(id)).toBe(true);
    expect(store.readiness).toHaveBeenCalledWith(id);
    expect(store.runtime).toHaveBeenCalledWith(id);
  });

  it.each([
    ['starting', false], ['sleeping', false], ['error', false],
    ['idle', true], ['running', true], ['active', true], ['waiting_input', true], ['waiting_permission', true],
  ] as const)('checks chat state %s', (state, ready) => {
    store.runtime.mockReturnValue({ kind: 'chat', isRunning: () => true, getState: () => state });
    expect(recipient.ready(id)).toBe(ready);
  });

  it('subscribes to native input readiness and returns its unsubscribe function', () => {
    const listener = vi.fn();
    const stop = recipient.onReady(listener);
    try { publishAgentInputReady(id); } finally { stop(); }
    publishAgentInputReady('later');
    expect(listener).toHaveBeenCalledExactlyOnceWith(id);
  });
});
