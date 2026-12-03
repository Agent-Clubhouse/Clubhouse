import { AsyncLocalStorage } from 'async_hooks';
import * as path from 'path';
import { resolveArgTargets } from './arg-targets';
import { checkToolGrant } from './grant-check';
import { callGrantIsApproved, grantApprovalContext } from './tool-registry';
import { callApprovalVersion } from '../grant-requests';
import type { ToolGrantDeclaration } from './tool-grants';
import type { GrantCallTarget } from '../../../shared/agent-grants';

export const HANDOFF_OFFER_GRANT: ToolGrantDeclaration = { actions: ['handoff.offer'], target: 'handoff_peer' };
export const HANDOFF_ACCEPT_GRANT: ToolGrantDeclaration = { actions: ['handoff.accept'], target: 'handoff_peer' };
type AgreementCall = { agentId: string; name: 'offer_handoff' | 'respond_to_handoff'; args: Record<string, unknown> };
/** Main-only, call-local evidence from the handoff-only human service. Never a tool argument. */
export interface HandoffApprovedCallWitness {
  resolveTarget(): Promise<GrantCallTarget>;
  approved(action: 'handoff.offer' | 'handoff.accept', target: GrantCallTarget): Promise<boolean>;
  current(): boolean;
}
const agreementCalls = new AsyncLocalStorage<AgreementCall & {
  approvalVersion: number; offerCurrent?: () => boolean; recipient?: Readonly<{ agentId: string; projectPath: string }>;
  witness?: HandoffApprovedCallWitness;
}>();

export function withHandoffAgreementCall<T>(call: AgreementCall, work: () => Promise<T>, witness?: HandoffApprovedCallWitness): Promise<T> {
  return agreementCalls.run({ ...call, approvalVersion: callApprovalVersion(call.agentId), witness }, work);
}

export function bindHandoffAgreementRecipient(agentId: string, recipientId: string, projectPath: string): boolean {
  const call = agreementCalls.getStore();
  if (!call || call.agentId !== agentId || call.name !== 'offer_handoff' || call.recipient) return false;
  call.recipient = Object.freeze({ agentId: recipientId, projectPath });
  return true;
}

/** Complete the queued positive check for the exact target, live policy and consumed approval. */
export async function handoffAgreementCallApproved(agentId: string, action: 'handoff.offer' | 'handoff.accept', expectedRecipient?: string): Promise<boolean> {
  const call = agreementCalls.getStore();
  if (!call || call.agentId !== agentId || (action === 'handoff.offer') !== (call.name === 'offer_handoff')) return false;
  const grant = action === 'handoff.offer' ? HANDOFF_OFFER_GRANT : HANDOFF_ACCEPT_GRANT;
  const targets = call.witness ? new Map([[grant, [await call.witness.resolveTarget()]]]) : await resolveArgTargets(agentId, grant, call.args);
  if (expectedRecipient !== undefined) {
    const resolved = targets?.get(grant);
    if (resolved?.length !== 1 || resolved[0].kind !== 'agent' || resolved[0].agentId !== expectedRecipient) return false;
  }
  if (action === 'handoff.offer' && call.recipient) {
    const resolved = targets.get(grant);
    if (resolved?.length !== 1 || resolved[0].kind !== 'agent'
      || resolved[0].agentId !== call.recipient.agentId || !resolved[0].projectPath
      || path.resolve(resolved[0].projectPath) !== call.recipient.projectPath) return false;
  }
  if (call.witness) {
    const target = targets.get(grant);
    const approved = target?.length === 1 && await call.witness.approved(action, target[0]);
    if (action === 'handoff.offer') call.offerCurrent = approved ? () => call.witness!.current() : undefined;
    return approved === true;
  }
  const check = checkToolGrant(agentId, grant, call.args, undefined, targets);
  if (action === 'handoff.offer' && check.ok === false && check.reason === 'ask_first'
    && callApprovalVersion(agentId) !== call.approvalVersion) return false;
  const context = grantApprovalContext(agentId, call.name, call.args, grant, targets);
  const approved = callGrantIsApproved(agentId, call.name, call.args, check, context);
  if (action === 'handoff.offer') {
    call.offerCurrent = approved ? () => check.ok === true || callApprovalVersion(agentId) === call.approvalVersion
      && grantApprovalContext(agentId, call.name, call.args, grant, targets) === context : undefined;
  }
  return approved;
}

/** Continuity of the completed positive check, not a new grant evaluation or approval consumption. */
export function handoffAgreementCallCurrent(agentId: string): boolean {
  const call = agreementCalls.getStore();
  return call?.agentId === agentId && call.name === 'offer_handoff' && call.offerCurrent?.() === true;
}
