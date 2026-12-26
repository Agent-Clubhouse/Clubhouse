import { describe, expect, it } from 'vitest';
import { spawnAccess, withAutoWakeReroute, withDispatcherStartModel, type SpawnAgentParams } from './agent-spawn-request';

describe('spawnAccess', () => {
  it('honors an explicit restrictive level over both saved access and restart flags', () => {
    expect(spawnAccess({ access: 'plan', freeAgentMode: true, permissionMode: 'skip-all' },
      { access: 'auto', freeAgentMode: true }, 'auto')).toBe('plan');
  });

  it('defaults quick starts to Ask and retains a durable saved level', () => {
    expect(spawnAccess({}, null, 'skip-all')).toBe('ask');
    expect(spawnAccess({}, { access: 'auto_edit' }, 'auto')).toBe('auto_edit');
  });

  it('replays the actual restart mode over an agreeing legacy toggle', () => {
    expect(spawnAccess({ freeAgentMode: true, permissionMode: 'auto' },
      { access: 'full_access', freeAgentMode: true }, 'skip-all')).toBe('auto');
  });
});

const wake: SpawnAgentParams = Object.freeze({
  agentId: 'agent', projectPath: '/project', cwd: '/work', kind: 'durable',
  orchestrator: 'claude-code', model: 'old', effort: 'low', mission: 'continue testing',
  resume: true, sessionId: 'old-session', access: 'plan',
});

describe('launch routing', () => {
  it('drops a caller session on a different Dispatcher CLI', () => {
    expect(withDispatcherStartModel(wake, { model: 'new', orchestrator: 'codex-cli' })).toStrictEqual({
      ...wake, model: 'new', orchestrator: 'codex-cli', resume: false, sessionId: undefined,
    });
  });

  it('carries the mission across an Auto CLI switch without stale overrides or session', () => {
    expect(withAutoWakeReroute(wake, { provider: 'codex-cli', model: 'default', cliChanged: true })).toStrictEqual({
      ...wake, orchestrator: 'codex-cli', resume: false, sessionId: undefined, model: undefined, effort: undefined,
    });
  });
});

describe('legacy start requests', () => {
  it('falls back to the saved level on an unrecognized access value', () => {
    const invalid = { access: 'bypass' } as unknown as SpawnAgentParams;
    expect(spawnAccess(invalid, { access: 'plan' }, 'skip-all')).toBe('plan');
  });

  it('turns access off even when a prior permission mode is present', () => {
    expect(spawnAccess({ freeAgentMode: false, permissionMode: 'skip-all' },
      { access: 'auto', freeAgentMode: true }, 'auto')).toBe('ask');
  });

  it('keeps an agreeing level and uses the project mode only when turning on', () => {
    expect(spawnAccess({ freeAgentMode: false }, { access: 'auto_edit' }, 'auto')).toBe('auto_edit');
    expect(spawnAccess({ freeAgentMode: true }, { access: 'auto', freeAgentMode: true }, 'skip-all')).toBe('auto');
    expect(spawnAccess({ freeAgentMode: true }, undefined, 'skip-all')).toBe('full_access');
  });
});

describe('resume provenance', () => {
  it('leaves an unconfigured Dispatcher unchanged and preserves the session on a model-only choice', () => {
    expect(withDispatcherStartModel(wake, null)).toBe(wake);
    expect(withDispatcherStartModel(wake, { model: 'new' })).toStrictEqual({ ...wake, model: 'new' });
  });

  it('honors a provider change on the record even when the caller already names the new CLI', () => {
    const choice = { model: 'new', orchestrator: 'claude-code' };
    expect(withDispatcherStartModel(wake, { ...choice, providerChanged: true })).toStrictEqual({
      ...wake, ...choice, resume: false, sessionId: undefined,
    });
    expect(withDispatcherStartModel(wake, choice)).toStrictEqual({ ...wake, ...choice });
  });

  it('does not infer a CLI change from a caller without a provider', () => {
    const choice = { model: 'new', orchestrator: 'codex-cli' };
    expect(withDispatcherStartModel({ ...wake, orchestrator: undefined }, choice)).toStrictEqual({ ...wake, ...choice });
  });

  it('applies Auto overrides without resetting the session on the same CLI', () => {
    expect(withAutoWakeReroute(wake, { provider: 'claude-code', model: 'new', effort: 'high' }))
      .toStrictEqual({ ...wake, model: 'new', effort: 'high' });
    expect(withAutoWakeReroute(wake, { provider: 'claude-code', model: null, effort: '' }))
      .toStrictEqual({ ...wake, model: undefined, effort: undefined });
  });
});
