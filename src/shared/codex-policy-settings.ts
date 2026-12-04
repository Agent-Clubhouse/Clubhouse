/** Pure launch policy mappings shared by host launch and read-only evidence. */
import type { PermissionLevel } from './chat/capabilities';
import type { FreeAgentPermissionMode } from './types';
import { hasExecutionPolicy, type ExecutionPolicy, type AgentApprovalPolicy, type AgentSandbox } from './execution-policy';

export function codexLevelSettings(level: PermissionLevel, overrides: ExecutionPolicy = {}): { approvalPolicy: AgentApprovalPolicy; sandbox: AgentSandbox } {
  if (hasExecutionPolicy(overrides)) return {
    ...codexLevelSettings(level),
    ...(overrides.sandbox !== undefined && { sandbox: overrides.sandbox }),
    ...(overrides.approvalPolicy !== undefined && { approvalPolicy: overrides.approvalPolicy }),
  };
  switch (level) {
    case 'plan':
      return { approvalPolicy: 'on-request', sandbox: 'read-only' };
    case 'ask':
      return { approvalPolicy: 'untrusted', sandbox: 'workspace-write' };
    case 'auto_edit':
      return { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
    case 'auto':
      return { approvalPolicy: 'never', sandbox: 'workspace-write' };
    case 'full_access':
      return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
  }
}


/** Unset terminal axes are owned by Codex configuration, not inferred by Clubhouse. */
export function codexTerminalSettings(opts: ExecutionPolicy & { freeAgentMode?: boolean; permissionMode?: FreeAgentPermissionMode }): ExecutionPolicy {
  return {
    sandbox: opts.sandbox ?? (opts.freeAgentMode ? (opts.permissionMode === 'skip-all' ? 'danger-full-access' : 'workspace-write') : undefined),
    approvalPolicy: opts.approvalPolicy ?? (opts.freeAgentMode ? 'never' : undefined),
  };
}
