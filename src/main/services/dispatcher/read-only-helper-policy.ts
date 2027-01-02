/**
 * The read-only, never-asking launch policy for a controller helper that reads
 * text nobody vetted (a call transcript, another agent's output): which CLIs
 * are verified to enforce it, and whether a caller's own access allows it.
 */
import type { AccessLevel } from '../../../shared/agent-access';
import { assertExecutionPolicy, helperExecutionPolicy, type ExecutionPolicy } from '../../../shared/execution-policy';
import { agentRegistry } from '../agent-registry';
import { callerRunningAccess } from '../clubhouse-mcp/access-ceiling';
import { errorText } from '../../../shared/error-text';

/** Providers verified in Clubhouse to enforce independent `sandbox: 'read-only'` + `approvalPolicy: 'never'`. */
const VERIFIED_READ_ONLY_SANDBOX_PROVIDERS: ReadonlySet<string> = new Set(['codex-cli']);

/** Read-only, never asking. */
export const READ_ONLY_POLICY: Readonly<ExecutionPolicy> = { sandbox: 'read-only', approvalPolicy: 'never' };

/** Whether this CLI is verified to enforce the read-only, never-asking policy here. */
export function enforcesReadOnly(provider: string | undefined): provider is string {
  if (!provider || !VERIFIED_READ_ONLY_SANDBOX_PROVIDERS.has(provider)) return false;
  try {
    assertExecutionPolicy(provider, 'chat', READ_ONLY_POLICY);
    return true;
  } catch {
    // telemetry-exempt: the CLI can't take the policy; the caller decides what that means
    return false;
  }
}

/**
 * The policy a helper that only reads starts with: a read-only sandbox where
 * its CLI has one, never asking unless its orchestrator's own limits rule that
 * out. On any other CLI, what the orchestrator passes on, as for every helper.
 */
export function readOnlyPolicyWhereEnforced(provider: string | undefined, parent: ExecutionPolicy | undefined, ceiling: AccessLevel): ExecutionPolicy {
  if (!enforcesReadOnly(provider)) return helperExecutionPolicy({}, parent, ceiling);
  try {
    return helperExecutionPolicy(READ_ONLY_POLICY, parent, ceiling);
  } catch {
    // telemetry-exempt: the orchestrator may not pass on "never ask"; the sandbox still holds
    return helperExecutionPolicy({ sandbox: READ_ONLY_POLICY.sandbox }, parent, ceiling);
  }
}

/**
 * Whether the caller's running access ceiling and explicit execution policy
 * permit launching a read-only helper with `approvalPolicy: 'never'`. Fails
 * closed without widening anything.
 */
export function checkReadOnlyHelperPolicy(callerAgentId: string): { ok: true } | { ok: false; message: string } {
  const ceiling = callerRunningAccess(callerAgentId);
  const launchCap = agentRegistry.get(callerAgentId)?.launchCap;
  const parentPolicy: ExecutionPolicy | undefined = launchCap
    ? {
        ...(launchCap.sandbox ? { sandbox: launchCap.sandbox } : {}),
        ...(launchCap.approvalPolicy ? { approvalPolicy: launchCap.approvalPolicy } : {}),
      }
    : undefined;
  try {
    helperExecutionPolicy(READ_ONLY_POLICY, parentPolicy, ceiling);
    return { ok: true };
  } catch (err) {
    // telemetry-exempt: execution policy refusal is returned to the caller as a structured refusal result
    const detail = errorText(err);
    return {
      ok: false,
      message: `Cannot launch a read-only helper with approvalPolicy "never" under the caller's current access ceiling (${ceiling}) or execution policy: ${detail}`,
    };
  }
}
