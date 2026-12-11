/** Recipient-side Ask first uses the ordinary grant queue and one-shot scope, never an agent's claimed approval. */
import type { GrantAction, GrantCallTarget, GrantTarget } from '../../shared/agent-grants';
import { GRANT_REFUSAL_MESSAGES } from '../../shared/agent-grants';
import { canonical } from '../../shared/canonical';
import { parseAgentAddress } from '../../shared/agent-address';
import { GRANT_REQUEST_DETAILS_MAX, type RemoteGrantCallerContext } from '../../shared/grant-requests';
import { decideGrant } from './clubhouse-mcp/grant-check';
import { callKey, consumeCallApprovalScope, grantRequestKey, peekCallApprovalForRequest, peekGrantRequest, recordGrantRequest } from './grant-requests';
import { deliveryHash } from './annex-delivery-store';

export interface RemoteGrantInput {
  callerAddress: string;
  machine: string;
  recipient: { agentId: string; projectPath: string };
  action: GrantAction;
  /** Wake-with-message parity only; this is not a general action batching API. */
  additionalActions?: readonly ['agent.message'];
  /** Main-owned identity of that exact wake. Required only with additionalActions. */
  operationId?: string;
  /** Concrete call target is preferred; concrete saved group/project/action targets are accepted too. Host-resolved. */
  target: GrantCallTarget | GrantTarget;
  toolName: string;
  args: Record<string, unknown>;
  details: string;
  assertAuthorized(): void;
  requestId?: string;
  /** Optional main-derived metadata. A supplied value must match this exact authenticated call. */
  callerContext?: RemoteGrantCallerContext;
}
export type RemoteGrantOutcome =
  | { status: 'allow' }
  | { status: 'needs_approval'; requestId: string; expiresAt: string }
  | { status: 'refused'; code: 'grant_denied' | 'approval_expired' | 'approval_changed' | 'review_unavailable' | 'approval_unavailable'; reason: string };

export function remoteGrantCallerContext(address: string, toolName: string, args: Record<string, unknown>): RemoteGrantCallerContext {
  return Object.freeze({ address, toolName, argsDigest: deliveryHash(args) });
}

function callTarget(input: RemoteGrantInput): GrantCallTarget | null {
  const target = input.target;
  if (target.kind === 'group_project' && 'id' in target) return { kind: 'group_project', groupProjectId: target.id, groupRole: 'member' };
  if (target.kind === 'project' && 'project' in target) return typeof target.project === 'object' ? { kind: 'project', projectPath: target.project.path } : null;
  if (target.kind === 'group_project' && 'role' in target) return null;
  if (target.kind === 'action' && 'id' in target) return { kind: 'action', actionId: target.id };
  switch (target.kind) {
    case 'app': case 'library': return target;
    case 'agent': case 'browser': return typeof target.agentId === 'string' && !!target.agentId ? target : null;
    case 'project': return 'projectPath' in target && typeof target.projectPath === 'string' && !!target.projectPath
      ? { kind: 'project', projectPath: target.projectPath } : null;
    case 'group_project': return 'groupProjectId' in target && typeof target.groupProjectId === 'string' && !!target.groupProjectId
      ? { kind: 'group_project', groupProjectId: target.groupProjectId, groupRole: target.groupRole } : null;
    case 'action': return 'actionId' in target && typeof target.actionId === 'string' && !!target.actionId
      ? { kind: 'action', actionId: target.actionId, relations: target.relations } : null;
  }
  return null;
}

/** Returns immediately. After a human answer, retry identical inputs with the pending requestId. */
export async function authorizeRemoteGrant(input: RemoteGrantInput): Promise<RemoteGrantOutcome> {
  const refuse = (code: Extract<RemoteGrantOutcome, { status: 'refused' }>['code'], reason: string): RemoteGrantOutcome => ({ status: 'refused', code, reason });
  input.assertAuthorized();
  if (parseAgentAddress(input.callerAddress).machine !== input.machine.toLowerCase()) return refuse('grant_denied', 'The caller must belong to the authenticated computer.');
  const callerContext = input.callerContext === undefined ? undefined : remoteGrantCallerContext(input.callerAddress, input.toolName, input.args);
  if (callerContext && canonical(input.callerContext) !== canonical(callerContext)) return refuse('grant_denied', 'The caller context must match the authenticated exact operation.');
  const target = callTarget(input);
  if (!target) return refuse('review_unavailable', 'The host must resolve a concrete grant target.');
  const batch = input.additionalActions !== undefined;
  if (batch ? !Array.isArray(input.additionalActions) || input.additionalActions.length !== 1 || input.additionalActions[0] !== 'agent.message'
    || input.action !== 'agent.wake' || input.toolName !== 'wake_agent' || target.kind !== 'agent' || target.agentId !== input.recipient.agentId
    || typeof input.operationId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(input.operationId)
    : input.operationId !== undefined) return refuse('review_unavailable', 'The host must resolve one wake and its first message on the same concrete recipient for one exact operation.');
  const actions: GrantAction[] = batch ? ['agent.wake', 'agent.message'] : [input.action];
  const decisions = actions.map(action => decideGrant(input.callerAddress, action, target));
  const denied = decisions.find(decision => decision.outcome === 'refuse');
  if (denied?.outcome === 'refuse') return refuse('grant_denied', GRANT_REFUSAL_MESSAGES[denied.reason] ?? GRANT_REFUSAL_MESSAGES.no_grant);
  if (decisions.every(decision => decision.outcome === 'allow')) return { status: 'allow' };
  const identity = { machine: input.machine.toLowerCase(), recipient: input.recipient, action: input.action, target, args: input.args,
    // No field is added to the established single-action namespace. A batch can
    // never consume its approval, even when the peer repeats its exact arguments.
    ...(batch && { actionSet: { version: 1, operationId: input.operationId, actions } }),
    ...(callerContext && { callerContext }) };
  const key = callKey(input.callerAddress, input.toolName, identity);
  const context = canonical({ callerAddress: input.callerAddress, toolName: input.toolName, ...identity, details: input.details });
  const argumentsText = JSON.stringify(input.args, null, 2);
  const details = `${input.callerAddress} asks to run ${input.toolName}.\nRecipient: ${input.recipient.agentId} in ${input.recipient.projectPath}.\nGrant: ${actions.join(', ')} on ${canonical(target)}.\n${input.details}\n\n${argumentsText}`;
  if (Buffer.byteLength(details, 'utf8') > GRANT_REQUEST_DETAILS_MAX) return refuse('review_unavailable', 'The exact operation is too large to review.');
  const waiting = input.requestId ? peekGrantRequest(input.requestId) : null;
  if (waiting && (grantRequestKey(waiting.requestId) !== key || waiting.details !== details)) return refuse('approval_changed', 'The operation changed after review.');
  const previous = input.requestId ? peekCallApprovalForRequest(input.requestId) : null;
  if (previous && (previous.key !== key || previous.scope.context !== context)) return refuse('approval_changed', 'The operation changed after review.');
  input.assertAuthorized();
  const approval = consumeCallApprovalScope(key);
  if (approval) {
    if (approval.scope.context !== context || input.requestId && approval.requestId !== input.requestId) return refuse('approval_changed', 'The approval belongs to another exact operation.');
    return { status: 'allow' };
  }
  if (input.requestId && !waiting) return refuse('approval_expired', 'The approval expired, was declined, was withdrawn, or was already used.');
  const recorded = recordGrantRequest(key, {
    kind: 'call', agentId: input.recipient.agentId, agentName: input.callerAddress, projectPath: input.recipient.projectPath,
    actions, where: input.recipient.projectPath === '__app__' ? 'the app' : input.recipient.projectPath,
    toolName: input.toolName, details, argumentsText, detail: input.details,
    remoteCaller: { machine: input.machine.toLowerCase() },
    ...(callerContext && { callerContext }),
  }, Date.now(), { context, pendingOwner: `${parseAgentAddress(input.callerAddress).agentId}@${input.machine.toLowerCase()}`, asks: actions.map(action => ({ action, where: input.recipient.projectPath })), snapshot: identity });
  if (!recorded.ok) return refuse('approval_unavailable', 'Too many requests are waiting on this recipient.');
  return { status: 'needs_approval', requestId: recorded.request.requestId, expiresAt: recorded.request.expiresAt };
}
