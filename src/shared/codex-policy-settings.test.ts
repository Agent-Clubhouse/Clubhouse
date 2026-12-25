import { describe, expect, it } from 'vitest';
import { codexLevelSettings, codexTerminalSettings } from './codex-policy-settings';
import type { PermissionLevel } from './chat/capabilities';
import type { AgentApprovalPolicy, AgentSandbox } from './execution-policy';

describe('codexLevelSettings', () => {
  it.each<[PermissionLevel, { approvalPolicy: AgentApprovalPolicy; sandbox: AgentSandbox }]>([
    ['plan', { approvalPolicy: 'on-request', sandbox: 'read-only' }],
    ['ask', { approvalPolicy: 'untrusted', sandbox: 'workspace-write' }],
    ['auto_edit', { approvalPolicy: 'on-request', sandbox: 'workspace-write' }],
    ['auto', { approvalPolicy: 'never', sandbox: 'workspace-write' }],
    ['full_access', { approvalPolicy: 'never', sandbox: 'danger-full-access' }],
  ])('maps %s to its exact baseline sandbox and approval policy', (level, expected) => {
    expect(codexLevelSettings(level)).toEqual(expected);
    expect(codexLevelSettings(level, {})).toEqual(expected);
  });

  it('applies single-axis and dual-axis overrides without clobbering the unset axis', () => {
    expect(codexLevelSettings('full_access', { sandbox: 'read-only' })).toEqual({
      approvalPolicy: 'never',
      sandbox: 'read-only',
    });
    expect(codexLevelSettings('plan', { approvalPolicy: 'never' })).toEqual({
      approvalPolicy: 'never',
      sandbox: 'read-only',
    });
    expect(codexLevelSettings('ask', { sandbox: 'danger-full-access', approvalPolicy: 'on-request' })).toEqual({
      approvalPolicy: 'on-request',
      sandbox: 'danger-full-access',
    });
    expect(codexLevelSettings('ask', { sandbox: undefined, approvalPolicy: 'never' })).toEqual({
      approvalPolicy: 'never',
      sandbox: 'workspace-write',
    });
    expect(codexLevelSettings('plan', { sandbox: 'workspace-write', approvalPolicy: undefined })).toEqual({
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
    });
  });
});

describe('codexTerminalSettings', () => {
  it('leaves both axes undefined when neither explicit overrides nor freeAgentMode are set', () => {
    expect(codexTerminalSettings({})).toEqual({ sandbox: undefined, approvalPolicy: undefined });
    expect(codexTerminalSettings({ freeAgentMode: false })).toEqual({ sandbox: undefined, approvalPolicy: undefined });
    expect(codexTerminalSettings({ freeAgentMode: false, permissionMode: 'skip-all' })).toEqual({
      sandbox: undefined,
      approvalPolicy: undefined,
    });
  });

  it('derives free-agent terminal defaults from permissionMode', () => {
    expect(codexTerminalSettings({ freeAgentMode: true })).toEqual({
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    });
    expect(codexTerminalSettings({ freeAgentMode: true, permissionMode: 'auto' })).toEqual({
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    });
    expect(codexTerminalSettings({ freeAgentMode: true, permissionMode: 'skip-all' })).toEqual({
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    });
  });

  it('prefers explicit sandbox and approvalPolicy overrides over free-agent and unset defaults', () => {
    expect(codexTerminalSettings({ sandbox: 'read-only', freeAgentMode: true, permissionMode: 'skip-all' })).toEqual({
      sandbox: 'read-only',
      approvalPolicy: 'never',
    });
    expect(codexTerminalSettings({ approvalPolicy: 'on-request', freeAgentMode: true })).toEqual({
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
    });
    expect(codexTerminalSettings({ sandbox: 'read-only' })).toEqual({
      sandbox: 'read-only',
      approvalPolicy: undefined,
    });
    expect(codexTerminalSettings({ approvalPolicy: 'on-request' })).toEqual({
      sandbox: undefined,
      approvalPolicy: 'on-request',
    });
  });
});
