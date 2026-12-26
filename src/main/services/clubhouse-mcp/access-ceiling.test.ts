import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_LEVELS, type AccessLevel } from '../../../shared/agent-access';
import { agentRegistry, type AgentRegistration, type LaunchAccess } from '../agent-registry';
import { accessAbove, accessCeilingRefusal, callerRunningAccess } from './access-ceiling';

vi.mock('../agent-registry', () => ({ agentRegistry: { get: vi.fn() } }));

const get = vi.mocked(agentRegistry.get);
const registration: AgentRegistration = { projectPath: 'project', orchestrator: 'claude-code', runtime: 'chat' };

function running(launchAccess: LaunchAccess) {
  get.mockImplementation(id => id === 'caller' ? { ...registration, launchAccess } : undefined);
}

afterEach(() => { get.mockReset(); });

describe('callerRunningAccess', () => {
  it('defaults to Ask first for unknown agents and registrations without running access', () => {
    expect(callerRunningAccess('unknown')).toBe('ask');
    get.mockReturnValue({ ...registration, launchCap: { freeAgentMode: true, permissionMode: 'skip-all' } });
    expect(callerRunningAccess('stopped')).toBe('ask');
  });

  it('converts legacy launches, including a missing permission mode', () => {
    running({ freeAgentMode: false, permissionMode: 'skip-all' });
    expect(callerRunningAccess('caller')).toBe('ask');
    running({ freeAgentMode: true });
    expect(callerRunningAccess('caller')).toBe('auto');
    running({ freeAgentMode: true, permissionMode: 'auto' });
    expect(callerRunningAccess('caller')).toBe('auto');
    running({ freeAgentMode: true, permissionMode: 'skip-all' });
    expect(callerRunningAccess('caller')).toBe('full_access');
  });

  it.each(ACCESS_LEVELS)('uses the caller’s explicit %s level ahead of legacy flags', access => {
    running({ freeAgentMode: true, permissionMode: 'skip-all', access });
    expect(callerRunningAccess('caller')).toBe(access);
    expect(callerRunningAccess('someone-else')).toBe('ask');
  });
});

describe('accessAbove', () => {
  const above: Record<AccessLevel, AccessLevel[]> = {
    plan: ['ask', 'auto_edit', 'auto', 'full_access'],
    ask: ['auto_edit', 'auto', 'full_access'],
    auto_edit: ['auto', 'full_access'],
    auto: ['full_access'],
    full_access: [],
  };

  it.each(ACCESS_LEVELS)('compares every requested level against %s', ceiling => {
    for (const level of ACCESS_LEVELS) {
      expect(accessAbove(level, ceiling), level).toBe(above[ceiling].includes(level));
    }
  });
});

describe('accessCeilingRefusal', () => {
  it('skips the lookup when the call sets no level', () => {
    expect(accessCeilingRefusal('caller', undefined, 'start a helper')).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('allows the current level and lower levels even when a template sets them', () => {
    running({ access: 'auto_edit', freeAgentMode: false });
    for (const level of ['plan', 'ask', 'auto_edit'] as const) {
      expect(accessCeilingRefusal('caller', level, 'push settings', { from: 'The template' })).toBeNull();
    }
  });

  it('names both levels, the operation and the default way forward', () => {
    running({ access: 'plan', freeAgentMode: false });
    expect(accessCeilingRefusal('caller', 'ask', 'create an agent')).toBe(
      "You run at Plan, so you can't create an agent at Ask first: an agent never sets Access above its own. "
      + 'Use Plan or lower, or ask the user to set it.',
    );
  });

  it('attributes an inherited level and replaces the advice when given a fix', () => {
    running({ freeAgentMode: true, permissionMode: 'auto' });
    expect(accessCeilingRefusal('caller', 'full_access', 'push settings', {
      from: 'The template', fix: 'Choose another template.',
    })).toBe(
      "You run at Auto, so you can't push settings at Full access: an agent never sets Access above its own. "
      + 'The template sets Full access. Choose another template.',
    );
  });

  it('keeps the default advice when only a source is supplied', () => {
    running({ freeAgentMode: false, access: 'auto_edit' });
    expect(accessCeilingRefusal('caller', 'auto', 'create an agent', { from: 'The project default' })).toBe(
      "You run at Auto-accept edits, so you can't create an agent at Auto: an agent never sets Access above its own. "
      + 'The project default sets Auto. Use Auto-accept edits or lower, or ask the user to set it.',
    );
  });

  it('omits an empty source and honors an explicitly empty fix for an unknown caller', () => {
    expect(accessCeilingRefusal('unknown', 'auto_edit', 'start a helper', { from: '', fix: '' })).toBe(
      "You run at Ask first, so you can't start a helper at Auto-accept edits: an agent never sets Access above its own. ",
    );
  });
});
