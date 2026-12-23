import { describe, expect, it } from 'vitest';
import { agentRegistry } from '../agent-registry';
import { checkReadOnlyHelperPolicy, enforcesReadOnly, readOnlyPolicyWhereEnforced } from './read-only-helper-policy';

describe('the read-only launch policy of a controller helper', () => {
  it('checks helperExecutionPolicy against approvalPolicy never and fails closed for callers below auto or with on-request (#4897 review #8)', () => {
    const testIds = ['disp-ask', 'disp-plan', 'disp-onreq', 'disp-auto', 'disp-full'];
    try {
      agentRegistry.register('disp-ask', { projectPath: '/tmp/disp', orchestrator: 'codex-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap('disp-ask', { freeAgentMode: false, permissionMode: 'auto', access: 'ask' });
      const askCheck = checkReadOnlyHelperPolicy('disp-ask');
      expect(askCheck.ok).toBe(false);

      agentRegistry.register('disp-plan', { projectPath: '/tmp/disp', orchestrator: 'codex-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap('disp-plan', { freeAgentMode: false, permissionMode: 'auto', access: 'plan' });
      const planCheck = checkReadOnlyHelperPolicy('disp-plan');
      expect(planCheck.ok).toBe(false);

      agentRegistry.register('disp-onreq', { projectPath: '/tmp/disp', orchestrator: 'codex-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap('disp-onreq', {
        freeAgentMode: true,
        permissionMode: 'auto',
        access: 'full_access',
        approvalPolicy: 'on-request',
      });
      const onReqCheck = checkReadOnlyHelperPolicy('disp-onreq');
      expect(onReqCheck.ok).toBe(false);

      agentRegistry.register('disp-auto', { projectPath: '/tmp/disp', orchestrator: 'codex-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap('disp-auto', { freeAgentMode: false, permissionMode: 'auto', access: 'auto' });
      expect(checkReadOnlyHelperPolicy('disp-auto')).toEqual({ ok: true });

      agentRegistry.register('disp-full', { projectPath: '/tmp/disp', orchestrator: 'codex-cli', runtime: 'chat' });
      agentRegistry.setLaunchCap('disp-full', {
        freeAgentMode: true,
        permissionMode: 'auto',
        access: 'full_access',
        approvalPolicy: 'never',
      });
      expect(checkReadOnlyHelperPolicy('disp-full')).toEqual({ ok: true });
    } finally {
      for (const id of testIds) agentRegistry.untrack(id);
    }
  });

  it('counts only the CLIs verified to enforce a read-only sandbox', () => {
    expect(enforcesReadOnly('codex-cli')).toBe(true);
    for (const provider of ['claude-code', 'copilot-cli', undefined]) expect(enforcesReadOnly(provider)).toBe(false);
  });

  it('gives a helper that only reads the sandbox where its CLI has one, and never more than its orchestrator passes on', () => {
    const readOnly = { sandbox: 'read-only', approvalPolicy: 'never' };
    expect(readOnlyPolicyWhereEnforced('codex-cli', undefined, 'auto')).toEqual(readOnly);
    expect(readOnlyPolicyWhereEnforced('codex-cli', { sandbox: 'danger-full-access', approvalPolicy: 'never' }, 'full_access')).toEqual(readOnly);
    // An orchestrator that must ask can't pass on "never ask"; the sandbox still holds.
    expect(readOnlyPolicyWhereEnforced('codex-cli', { approvalPolicy: 'on-request' }, 'auto')).toEqual({ sandbox: 'read-only', approvalPolicy: 'on-request' });
    expect(readOnlyPolicyWhereEnforced('codex-cli', undefined, 'ask')).toEqual({ sandbox: 'read-only' });
    // Elsewhere: what any helper gets.
    expect(readOnlyPolicyWhereEnforced('claude-code', undefined, 'auto')).toEqual({});
  });
});
