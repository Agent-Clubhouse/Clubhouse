/**
 * Hidden own-controller recovery MCP tool (#5187).
 *
 * Kept independently testable under the real `tool-registry` + `grant-check` +
 * `dispatcher-gate` + `mcp-call-gate` pipeline without editing the held shared
 * registration files (`register-all.ts`, `attributes.ts`, `tool-grants.test.ts`).
 *
 * Security boundaries:
 * - No target, agent_id, PID, process, shell, or force arguments exist.
 * - Uses existing `{ group: 'dispatcher', grant: { actions: ['agent.restart'], target: 'self' } }`
 *   with zero grant expansion.
 * - Re-verifies self identity inside `requestSelfControllerRecovery` from the
 *   trusted app boundary only.
 */

import { hasAsciiControl } from '../../../shared/ascii-control';
import { registerGlobalTool } from '../clubhouse-mcp/tool-registry';
import type { McpToolDefinition, McpToolResult } from '../clubhouse-mcp/types';
import {
  MAX_QUEUED_ID_CHARS,
  requestSelfControllerRecovery,
  type ControllerRecoveryDeps,
} from './controller-recovery-supervisor';

export const CONTROLLER_RECOVERY_TOOL_NAME = 'recover_own_controller' as const;

const ALLOWED_ARGS: ReadonlySet<string> = new Set(['idempotency_key', 'reason']);
const ALLOWED_REASONS: ReadonlySet<string> = new Set(['stalled', 'repeated_failures', 'degraded']);

export const CONTROLLER_RECOVERY_TOOL_DEF: Omit<McpToolDefinition, 'name'> = {
  description:
    'Request bounded application-owned recovery of your own Dispatcher controller session. ' +
    'Takes no target, process, or shell arguments. Refuses fail-closed if approvals, open questions, ' +
    'in-flight tools, unknown outcomes, or queued messages without a lossless durable fence are present.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      idempotency_key: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_QUEUED_ID_CHARS,
        description: 'Stable key so retries reuse the same recovery attempt.',
      },
      reason: {
        type: 'string',
        enum: ['stalled', 'repeated_failures', 'degraded'],
        description: 'Bounded category describing why recovery is requested.',
      },
    },
  },
};

export const CONTROLLER_RECOVERY_TOOL_OPTIONS = {
  group: 'dispatcher' as const,
  grant: { actions: ['agent.restart'] as const, target: 'self' as const },
};

function jsonResult(value: unknown, isError = false): McpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError && { isError }) };
}

/** Strict argument validation: refuses arbitrary targets, PIDs, shell controls, or unknown fields. */
export async function handleRecoverOwnController(
  callerId: string,
  args: Record<string, unknown>,
  deps?: ControllerRecoveryDeps,
): Promise<McpToolResult> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return jsonResult({ outcome: 'refused', reason: 'invalid_args' }, true);
  }
  const unknown = Object.keys(args).filter((k) => !ALLOWED_ARGS.has(k));
  if (unknown.length > 0) {
    return jsonResult({ outcome: 'refused', reason: 'unknown_field' }, true);
  }

  let idempotencyKey: string | undefined;
  if (args.idempotency_key !== undefined) {
    if (
      typeof args.idempotency_key !== 'string'
      || args.idempotency_key.trim().length === 0
      || args.idempotency_key.trim().length > MAX_QUEUED_ID_CHARS
      || hasAsciiControl(args.idempotency_key)
    ) {
      return jsonResult({ outcome: 'refused', reason: 'invalid_args' }, true);
    }
    idempotencyKey = args.idempotency_key.trim();
  }

  if (args.reason !== undefined && (typeof args.reason !== 'string' || !ALLOWED_REASONS.has(args.reason))) {
    return jsonResult({ outcome: 'refused', reason: 'invalid_args' }, true);
  }

  const result = await requestSelfControllerRecovery(callerId, { idempotencyKey }, deps);
  const isError = result.outcome === 'refused' || result.outcome === 'failed';
  return jsonResult({
    outcome: result.outcome,
    reason: result.reason,
    ...(result.attemptId && { attemptId: result.attemptId }),
    ...(result.deduplicated && { deduplicated: true }),
    ...(result.retryAfterMs !== undefined && { retryAfterMs: result.retryAfterMs }),
    ...(result.nextRetryAt !== undefined && { nextRetryAt: result.nextRetryAt }),
    ...(result.preservedQueuedIds && { preservedQueuedIds: result.preservedQueuedIds }),
    ...(result.blockedBy && { blockedBy: result.blockedBy }),
    phase: result.status.phase,
  }, isError);
}

/** Registers the hidden own-controller recovery tool into the MCP tool registry. */
export function registerControllerRecoveryTool(deps?: ControllerRecoveryDeps): void {
  registerGlobalTool(
    CONTROLLER_RECOVERY_TOOL_NAME,
    CONTROLLER_RECOVERY_TOOL_DEF,
    (agentId, args) => handleRecoverOwnController(agentId, args, deps),
    CONTROLLER_RECOVERY_TOOL_OPTIONS,
  );
}
