import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readAgentAccessForDisplay } from './free-agent-settings';
import { resolvedMobileExecutionPolicy } from './mobile-policy-evidence';
import type { DurableAgentConfig } from '../../shared/types';
vi.mock('./free-agent-settings', () => ({ readAgentAccessForDisplay: vi.fn() }));
const config = { id: 'a', access: 'full_access' } as DurableAgentConfig;
beforeEach(() => vi.mocked(readAgentAccessForDisplay).mockReturnValue({ state: 'ok', value: 'full_access', policySource: 'agent_access', inputs: [] }));
afterEach(() => { vi.restoreAllMocks(); });
it('resolves reset-to-inherited through the launch mapping without claiming a running value', () => {
  const before = resolvedMobileExecutionPolicy({ ...config, sandbox: 'read-only' }, '/p', 'chat');
  expect(before.sandbox).toMatchObject({ state: 'known', value: 'read-only', source: 'agent_override', applies: 'next_start' });
  expect(resolvedMobileExecutionPolicy(config, '/p', 'chat')).toMatchObject({
    version: 1,
    sandbox: { state: 'known', value: 'danger-full-access', source: 'agent_access', applies: 'next_start' },
    approvalPolicy: { state: 'known', value: 'never', source: 'agent_access', applies: 'next_start' },
    runningSession: { state: 'unavailable' },
  });
});
it('uses chat level settings rather than terminal defaults for non-free-agent access levels', () => {
  vi.mocked(readAgentAccessForDisplay).mockReturnValue({ state: 'ok', value: 'ask', policySource: 'agent_access', inputs: [] });
  expect(resolvedMobileExecutionPolicy(config, '/p', 'chat')).toMatchObject({
    sandbox: { state: 'known', value: 'workspace-write', source: 'agent_access', applies: 'next_start' },
    approvalPolicy: { state: 'known', value: 'untrusted', source: 'agent_access', applies: 'next_start' },
  });
});
it.each(['project_default', 'app_default'] as const)('retains inherited %s provenance', (policySource) => {
  vi.mocked(readAgentAccessForDisplay).mockReturnValue({ state: 'ok', value: 'auto', policySource, inputs: [] });
  expect(resolvedMobileExecutionPolicy(config, '/p', 'terminal').sandbox).toMatchObject({ value: 'workspace-write', source: policySource });
});
it('does not guess native terminal defaults or unreadable inherited inputs', () => {
  vi.mocked(readAgentAccessForDisplay).mockReturnValue({ state: 'ok', value: 'ask', policySource: 'agent_access', inputs: [] });
  expect(resolvedMobileExecutionPolicy(config, '/p', 'terminal').sandbox).toMatchObject({ state: 'unknown', value: null, source: 'provider_default' });
  vi.mocked(readAgentAccessForDisplay).mockReturnValue({ state: 'unavailable', inputs: [] });
  expect(resolvedMobileExecutionPolicy(config, '/p', 'chat').sandbox).toMatchObject({ state: 'unavailable', value: null, source: 'unavailable' });
  expect(resolvedMobileExecutionPolicy({ ...config, sandbox: 'read-only' }, '/p', 'chat').sandbox).toMatchObject({ state: 'known', value: 'read-only', source: 'agent_override' });
});
it('fails closed to unavailable when runtime is undefined or policy is unsupported, even with explicit overrides', () => {
  const unavailable = { state: 'unavailable', value: null, source: 'unavailable', applies: 'next_start' };
  const overridden = { ...config, sandbox: 'read-only' as const, approvalPolicy: 'never' as const };
  expect(resolvedMobileExecutionPolicy(overridden, '/p', undefined)).toMatchObject({
    sandbox: unavailable,
    approvalPolicy: unavailable,
  });
  const unsupportedTerminal = { ...config, sandbox: 'read-only' as const, approvalPolicy: 'untrusted' as const };
  expect(resolvedMobileExecutionPolicy(unsupportedTerminal, '/p', 'terminal')).toMatchObject({
    sandbox: unavailable,
    approvalPolicy: unavailable,
  });
});
it('fails closed to unavailable when inherited access has no policySource provenance', () => {
  vi.mocked(readAgentAccessForDisplay).mockReturnValue({ state: 'ok', value: 'full_access', inputs: [] });
  expect(resolvedMobileExecutionPolicy(config, '/p', 'chat')).toMatchObject({
    sandbox: { state: 'unavailable', value: null, source: 'unavailable', applies: 'next_start' },
    approvalPolicy: { state: 'unavailable', value: null, source: 'unavailable', applies: 'next_start' },
  });
});
