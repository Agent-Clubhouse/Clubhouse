/**
 * The read-only, never-asking launch policy for a controller helper that reads
 * text nobody vetted (a call transcript, another agent's output): which CLIs
 * are verified to enforce it, and whether a caller's own access allows it.
 */
import { assertExecutionPolicy, helperExecutionPolicy, type ExecutionPolicy } from '../../../shared/execution-policy';
import { agentRegistry } from '../agent-registry';
import { callerRunningAccess } from '../clubhouse-mcp/access-ceiling';

/** Providers verified in Clubhouse to enforce independent `sandbox: 'read-only'` + `approvalPolicy: 'never'`. */
export const VERIFIED_READ_ONLY_SANDBOX_PROVIDERS: ReadonlySet<string> = new Set(['codex-cli']);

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
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: `Cannot launch a read-only helper with approvalPolicy "never" under the caller's current access ceiling (${ceiling}) or execution policy: ${detail}`,
    };
  }
}
