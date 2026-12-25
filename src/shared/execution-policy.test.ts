import { describe, it, expect } from 'vitest';
import {
  APPROVAL_POLICIES,
  SANDBOX_MODES,
  accessWithExecutionPolicy,
  accessWithResolvedExecutionPolicy,
  assertExecutionPolicy,
  executionPolicyReason,
  hasExecutionPolicy,
  helperExecutionPolicy,
  supportsIndependentCodexPolicy,
  validateExecutionPolicy,
  validateStoredExecutionPolicy,
  type AgentApprovalPolicy,
  type AgentSandbox,
} from './execution-policy';

describe('independent execution policies', () => {
  it('exposes the exact supported sandbox and approval policy vocabularies', () => {
    expect(SANDBOX_MODES).toEqual(['read-only', 'workspace-write', 'danger-full-access']);
    expect(APPROVAL_POLICIES).toEqual(['untrusted', 'on-request', 'never']);
    expect(() => validateExecutionPolicy({ sandbox: 'workspace-write', approvalPolicy: 'on-request' })).not.toThrow();
  });

  it('preserves absent policies without migrating agents, templates or helper presets', () => {
    for (const record of [{}, { access: 'auto' }, { access: 'full_access' }, { freeAgentMode: true }]) {
      const before = JSON.stringify(record);
      for (const provider of ['codex-cli', 'claude-code', 'copilot-cli', 'custom']) assertExecutionPolicy(provider, 'chat', record);
      expect(hasExecutionPolicy(record)).toBe(false);
      expect(JSON.stringify(record)).toBe(before);
    }
  });

  it.each(APPROVAL_POLICIES.flatMap((approvalPolicy) => SANDBOX_MODES.map((sandbox) => ({ approvalPolicy, sandbox }))))('chat supports $approvalPolicy × $sandbox', (policy) => {
    expect(() => assertExecutionPolicy('codex-cli', 'chat', policy, true)).not.toThrow();
  });

  it.each(SANDBOX_MODES)('terminal start/resume supports both approval choices with %s', (sandbox) => {
    for (const approvalPolicy of ['on-request', 'never'] as const) {
      for (const resume of [false, true]) expect(() => assertExecutionPolicy('codex-cli', 'terminal', { sandbox, approvalPolicy }, resume)).not.toThrow();
    }
  });

  it('allows headless non-resume runs with never approval or sandbox-only policies', () => {
    expect(executionPolicyReason('codex-cli', 'headless', { sandbox: 'read-only' })).toBeUndefined();
    expect(executionPolicyReason('codex-cli', 'headless', { sandbox: 'workspace-write', approvalPolicy: 'never' })).toBeUndefined();
    expect(() => assertExecutionPolicy('codex-cli', 'headless', { sandbox: 'read-only', approvalPolicy: 'never' })).not.toThrow();
  });

  it('refuses unsupported pairs and fallback without dropping a restriction', () => {
    for (const provider of ['claude-code', 'copilot-cli', 'custom']) expect(() => assertExecutionPolicy(provider, 'chat', { sandbox: 'read-only' })).toThrow('No verified mapping');
    expect(() => assertExecutionPolicy('codex-cli', 'terminal', { approvalPolicy: 'untrusted' })).toThrow('requires chat');
    expect(() => assertExecutionPolicy('codex-cli', 'headless', { approvalPolicy: 'on-request' })).toThrow('cannot show');
    expect(() => assertExecutionPolicy('codex-cli', 'headless', { approvalPolicy: 'untrusted' })).toThrow('cannot show');
    expect(() => assertExecutionPolicy('codex-cli', 'headless', { sandbox: 'read-only' }, true)).toThrow('exec resume');
    expect(() => validateExecutionPolicy({ sandbox: 'full' })).toThrow();
    expect(() => validateExecutionPolicy({ approvalPolicy: 'on-failure' })).toThrow();
  });

  it('rejects null and unknown values in stored and launch policy validators', () => {
    expect(() => validateStoredExecutionPolicy({})).not.toThrow();
    expect(() => validateStoredExecutionPolicy({ sandbox: undefined, approvalPolicy: undefined })).not.toThrow();
    expect(() => validateStoredExecutionPolicy({ sandbox: 'read-only', approvalPolicy: 'never' })).not.toThrow();
    expect(() => validateStoredExecutionPolicy({ sandbox: 'invalid' })).toThrow('Unknown sandbox policy');
    expect(() => validateStoredExecutionPolicy({ approvalPolicy: 'invalid' })).toThrow('Unknown approval policy');
    expect(() => validateStoredExecutionPolicy({ sandbox: null })).toThrow('Saved execution policies cannot be null');
    expect(() => validateStoredExecutionPolicy({ approvalPolicy: null })).toThrow('Saved execution policies cannot be null');

    expect(() => assertExecutionPolicy('codex-cli', 'chat', { sandbox: 'invalid' as AgentSandbox })).toThrow('Unknown sandbox policy');
    expect(() => assertExecutionPolicy('codex-cli', 'chat', { approvalPolicy: 'invalid' as AgentApprovalPolicy })).toThrow('Unknown approval policy');
    expect(() => assertExecutionPolicy('codex-cli', 'chat', { sandbox: null as unknown as AgentSandbox })).toThrow('Launch policies cannot be null');
    expect(() => assertExecutionPolicy('codex-cli', 'chat', { approvalPolicy: null as unknown as AgentApprovalPolicy })).toThrow('Launch policies cannot be null');
  });

  it('keeps parent restrictions for helpers and never treats a level as permission to remove them', () => {
    expect(helperExecutionPolicy({}, { sandbox: 'read-only', approvalPolicy: 'never' }, 'ask')).toEqual({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect(helperExecutionPolicy({ sandbox: 'read-only', approvalPolicy: 'never' }, { sandbox: 'read-only', approvalPolicy: 'never' }, 'ask')).toEqual({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect(() => helperExecutionPolicy({ sandbox: 'danger-full-access' }, { sandbox: 'read-only' }, 'full_access')).toThrow('sandbox exceeds');
    expect(() => helperExecutionPolicy({ approvalPolicy: 'never' }, { approvalPolicy: 'untrusted' }, 'full_access')).toThrow('approval policy exceeds');
    expect(() => helperExecutionPolicy({ sandbox: 'danger-full-access' }, undefined, 'auto')).toThrow('access ceiling');
    expect(helperExecutionPolicy({}, undefined, 'ask')).toEqual({});
  });

  it('validates helper and parent policies and caps only axes unbound by the parent', () => {
    expect(() => helperExecutionPolicy({ sandbox: 'bogus' as AgentSandbox }, undefined, 'full_access')).toThrow('Unknown sandbox policy');
    expect(() => helperExecutionPolicy({}, { approvalPolicy: 'bogus' as AgentApprovalPolicy }, 'full_access')).toThrow('Unknown approval policy');
    // Parent explicitly bound sandbox to danger-full-access, so matching it is allowed even under a lower access ceiling.
    expect(helperExecutionPolicy({ sandbox: 'danger-full-access' }, { sandbox: 'danger-full-access' }, 'ask')).toEqual({ sandbox: 'danger-full-access' });
    // Parent only bound sandbox, so an unbound approvalPolicy must still stay within the access ceiling.
    expect(() => helperExecutionPolicy({ approvalPolicy: 'never' }, { sandbox: 'read-only' }, 'ask')).toThrow('access ceiling');
    // Parent explicitly bound approvalPolicy to never, so matching it stays within parent bounds under a lower ceiling.
    expect(helperExecutionPolicy({ approvalPolicy: 'never' }, { approvalPolicy: 'never' }, 'ask')).toEqual({ approvalPolicy: 'never' });
  });

  it('cannot smuggle higher access through an independent axis in tools', () => {
    expect(accessWithExecutionPolicy('plan', { sandbox: 'danger-full-access' })).toBe('full_access');
    expect(accessWithExecutionPolicy('ask', { approvalPolicy: 'never' })).toBe('auto');
    expect(accessWithExecutionPolicy('ask', { approvalPolicy: 'on-request' })).toBe('auto_edit');
    expect(accessWithExecutionPolicy('plan', { sandbox: 'workspace-write' })).toBe('auto_edit');
    expect(accessWithExecutionPolicy('plan', { sandbox: 'read-only', approvalPolicy: 'untrusted' })).toBe('plan');
    expect(accessWithExecutionPolicy('plan', {})).toBe('plan');
    expect(accessWithExecutionPolicy('full_access', { sandbox: 'read-only' })).toBe('full_access');
  });

  it('computes conservative access when an explicit axis leaves the other axis host-owned', () => {
    // Non-explicit policy preserves the base access level without applying upper bounds.
    expect(accessWithResolvedExecutionPolicy('plan', {})).toBe('plan');
    expect(accessWithResolvedExecutionPolicy('ask', { sandbox: 'danger-full-access' }, false)).toBe('ask');
    // Explicit sandbox only leaves approvalPolicy host-owned (upper bound: never -> auto).
    expect(accessWithResolvedExecutionPolicy('plan', { sandbox: 'read-only' })).toBe('auto');
    expect(accessWithResolvedExecutionPolicy('ask', { sandbox: 'workspace-write' })).toBe('auto');
    // Explicit approvalPolicy only leaves sandbox host-owned: auto defaults to workspace-write, others upper-bound to danger-full-access.
    expect(accessWithResolvedExecutionPolicy('auto', { approvalPolicy: 'on-request' })).toBe('auto');
    expect(accessWithResolvedExecutionPolicy('ask', { approvalPolicy: 'on-request' })).toBe('full_access');
    expect(accessWithResolvedExecutionPolicy('plan', { approvalPolicy: 'untrusted' })).toBe('full_access');
    // Null clears an axis and falls back to the same conservative resolved defaults.
    expect(accessWithResolvedExecutionPolicy('auto', { sandbox: null, approvalPolicy: 'on-request' })).toBe('auto');
    expect(accessWithResolvedExecutionPolicy('ask', { sandbox: null, approvalPolicy: 'on-request' })).toBe('full_access');
    // Both axes explicit: no host-owned upper bound needed.
    expect(accessWithResolvedExecutionPolicy('plan', { sandbox: 'read-only', approvalPolicy: 'untrusted' })).toBe('plan');
  });

  it('enforces the exact Codex app-server semver floor for independent policies', () => {
    expect(supportsIndependentCodexPolicy(undefined)).toBe(false);
    expect(supportsIndependentCodexPolicy('')).toBe(false);
    expect(supportsIndependentCodexPolicy('0.0.0')).toBe(false);
    expect(supportsIndependentCodexPolicy('0.162.99')).toBe(false);
    expect(supportsIndependentCodexPolicy('0.163.0')).toBe(true);
    expect(supportsIndependentCodexPolicy('0.164.0')).toBe(true);
    expect(supportsIndependentCodexPolicy('1.0.0')).toBe(true);
    expect(supportsIndependentCodexPolicy('v0.163.0')).toBe(false);
    expect(supportsIndependentCodexPolicy('0.163.0-beta.1')).toBe(false);
    expect(supportsIndependentCodexPolicy('0.163.0.1')).toBe(false);
  });
});
