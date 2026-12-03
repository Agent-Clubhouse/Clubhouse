import { expect, it } from 'vitest';
import { requiredTemplateConsumerPolicy } from './template-consumer-policy';
import type { DurableAgentConfig } from '../../../shared/types';
const base = { id: 'one', name: 'One', color: 'indigo', createdAt: '2026-01-01', access: 'ask', sandbox: 'read-only', approvalPolicy: 'on-request' } as DurableAgentConfig;
it('checks retained axes against each resulting consumer rather than the lower template Access', () => {
  expect(requiredTemplateConsumerPolicy({ ...base, sandbox: 'danger-full-access' }, { approvalPolicy: 'never' }, 'ask')).toBe('full_access');
  expect(requiredTemplateConsumerPolicy(base, {}, 'full_access')).toBe('full_access');
});
it('charges resets to their conservative host-owned defaults on both independent axes', () => {
  expect(requiredTemplateConsumerPolicy(base, { sandbox: null }, 'ask')).toBe('full_access');
  expect(requiredTemplateConsumerPolicy(base, { approvalPolicy: null }, 'ask')).toBe('auto');
  expect(requiredTemplateConsumerPolicy(base, { sandbox: 'workspace-write', approvalPolicy: 'on-request' }, 'ask')).toBe('auto_edit');
});
it.each([null, 'corrupt'])('refuses invalid persisted policy %s even if the edit would overwrite it', value => {
  expect(() => requiredTemplateConsumerPolicy({ ...base, sandbox: value } as DurableAgentConfig, { sandbox: 'read-only' }, 'ask')).toThrow();
});
