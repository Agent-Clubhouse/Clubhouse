import { beforeEach, expect, it, vi } from 'vitest';
import { readAgentAccessForDisplay } from './free-agent-settings';
import { resolvedMobileExecutionPolicy } from './mobile-policy-evidence';
import type { DurableAgentConfig } from '../../shared/types';
vi.mock('./free-agent-settings', () => ({ readAgentAccessForDisplay: vi.fn() }));
const config = { id: 'a', access: 'full_access' } as DurableAgentConfig;
beforeEach(() => vi.mocked(readAgentAccessForDisplay).mockReturnValue({ state: 'ok', value: 'full_access', policySource: 'agent_access', inputs: [] }));
it('resolves reset-to-inherited through the launch mapping without claiming a running value', () => {
  const before = resolvedMobileExecutionPolicy({ ...config, sandbox: 'read-only' }, '/p', 'chat');
  expect(before.sandbox).toMatchObject({ state: 'known', value: 'read-only', source: 'agent_override', applies: 'next_start' });
  expect(resolvedMobileExecutionPolicy(config, '/p', 'chat')).toMatchObject({
    sandbox: { state: 'known', value: 'danger-full-access', source: 'agent_access', applies: 'next_start' },
    approvalPolicy: { state: 'known', value: 'never', source: 'agent_access', applies: 'next_start' }, runningSession: { state: 'unavailable' },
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
  expect(resolvedMobileExecutionPolicy(config, '/p', 'chat').sandbox).toMatchObject({ state: 'unavailable', value: null });
  expect(resolvedMobileExecutionPolicy({ ...config, sandbox: 'read-only' }, '/p', 'chat').sandbox).toMatchObject({ state: 'known', value: 'read-only' });
});
