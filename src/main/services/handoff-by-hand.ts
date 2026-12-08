import { canonical } from '../../shared/canonical';
import { evaluateGrant, type GrantAction, type GrantCallTarget } from '../../shared/agent-grants';
import { HANDOFF_BY_HAND_REFUSED_MESSAGE, type HandoffByHandStage, type HandoffOfferStage } from '../../shared/handoff-stage-diagnostics';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type { MobileHandoffCommand } from '../../shared/mobile-control';
import type { DurableAgentConfig } from '../../shared/types';
import { getDurableConfig, readDurableRegistrationLease } from './agent-config';
import { effectiveAgentGrants } from './agent-grants-service';
import { getAgentGrantRevision } from './agent-grants-store';
import { callApprovalVersion, callKey } from './grant-requests';
import { askFirstForSavedActor } from './clubhouse-mcp/ask-first';
import { withHandoffAgreementCall, type HandoffApprovedCallWitness } from './clubhouse-mcp/handoff-permissions';
import type { McpToolResult } from './clubhouse-mcp/types';
import { withHandoffControlAuthority } from './handoff-control-authority';
import * as host from './handoff-host';
import { createReceivingHelperByHand } from './handoff-helper-by-hand';
import { appLog } from './log-service';
import { captureReadOnlyProjectWitness } from './read-only-agent-target-witness';
import { agentAccess } from './free-agent-settings';

export const handoffByHandResult = (value: unknown, isError = false): McpToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError && { isError: true }) });
class AwaitingHuman extends Error {
  constructor(readonly response: McpToolResult) { super('Awaiting human approval.'); }
}
const actorIdentity = (c: DurableAgentConfig) => canonical([c.id, c.createdAt, c.worktreePath, c.parentAgentId, c.parentProjectPath,
  c.orchestrator, c.access, c.freeAgentMode, c.sandbox, c.approvalPolicy, c.orchestration]);
export type HandoffByHandNeed = { action: GrantAction; target: GrantCallTarget };
export type HandoffByHandApproval = (name: string, exactArgs: Record<string, unknown>, needs: HandoffByHandNeed[], description: string) => Promise<boolean>;

/** A handoff-only host service, independent of running MCP callers. `owner` is
 * main-derived pairing lifetime/host epoch, never phone command content.
 */
export async function runHandoffByHand(command: MobileHandoffCommand, controller: () => void, owner: string): Promise<McpToolResult> {
  controller();
  try { return await runSavedHandoffByHand(command, controller, owner); }
  catch {
    controller();
    return handoffByHandResult({ code: 'handoff_unavailable' }, true);
  }
}

async function runSavedHandoffByHand(command: MobileHandoffCommand, controller: () => void, owner: string): Promise<McpToolResult> {
  controller();
  const { type, agentId, ...raw } = command;
  const { version: _v, epoch: _e, commandId: _c, ...args } = raw as typeof raw & { version?: number; epoch?: string; commandId?: string };
  const intent = structuredClone(args);
  const actor = await host.handoffSavedActor(agentId);
  const project = actor.project && captureReadOnlyProjectWitness(actor.project);
  const config = await getDurableConfig(actor.projectPath, agentId, { forLaunch: true });
  if (!config || isDisposedAgent(config)) return handoffByHandResult({ code: 'handoff_unavailable' }, true);
  const identity = actorIdentity(config), revision = getAgentGrantRevision(agentId), approvalVersion = callApprovalVersion(agentId);
  const access = agentAccess(config, actor.projectPath);
  const registration = await readDurableRegistrationLease(actor.projectPath, agentId, config.createdAt, saved => actorIdentity(saved) === identity);
  if (!registration) return handoffByHandResult({ code: 'handoff_unavailable' }, true);
  const current = () => {
    controller();
    if (project && !project.current() || !registration.isCurrent() || agentAccess(config, actor.projectPath) !== access
      || revision !== getAgentGrantRevision(agentId) || approvalVersion !== callApprovalVersion(agentId)) throw new Error('Handoff actor authority changed.');
  };
  const diagnostic: { stage: HandoffByHandStage; offerStage?: HandoffOfferStage } = { stage: 'authority' };
  try {
    return await withHandoffControlAuthority(current, async () => {
      current();
      const grants = await effectiveAgentGrants(actor.projectPath, agentId);
      current();
      const caller = { kind: 'agent' as const, agentId, projectPath: actor.projectPath, access };
      const approved = new Set<string>();
      const check: HandoffByHandApproval = async (name, exactArgs, needs, description) => {
        const liveGrants = await effectiveAgentGrants(actor.projectPath, agentId);
        current();
        if (canonical(liveGrants) !== canonical(grants)) throw new Error('Handoff grants changed.');
        const decisions = needs.map(need => ({ ...need, decision: evaluateGrant({ caller, ...need }, liveGrants) }));
        if (decisions.some(d => d.decision.outcome === 'refuse')) return false;
        const asks = decisions.filter(d => d.decision.outcome === 'ask').map(d => ({ action: d.action, where: canonical(d.target) }));
        if (!asks.length) return true;
        const context = callKey(agentId, name, { owner, actor: identity, access, grants, args: exactArgs, needs });
        if (approved.has(context)) return true;
        const answer = await askFirstForSavedActor({ agentId, projectPath: actor.projectPath }, name, exactArgs, asks, context, description, () => {
          current(); return undefined;
        });
        current();
        if (answer.kind === 'approved') { approved.add(context); return true; }
        if (answer.kind === 'refused') return false;
        throw new AwaitingHuman(handoffByHandResult({ code: 'ask_first', status: 'needs_approval', message: answer.text }, true));
      };
      const action = type === 'handoff.offer' ? 'handoff.offer' : 'handoff.accept';
      const name = type === 'handoff.offer' ? 'offer_handoff' : 'respond_to_handoff';
      let originalTarget: GrantCallTarget | undefined;
      const witness: HandoffApprovedCallWitness = {
        resolveTarget: async () => {
          const target = await host.resolveHandoffGrantTarget(agentId, intent);
          current();
          if (originalTarget && canonical(originalTarget) !== canonical(target)) throw new Error('Handoff target changed.');
          return target;
        },
        approved: async (requestedAction, target) => requestedAction === action && await check(`handoff.by_hand.${name}`, intent, [{ action, target }],
          type === 'handoff.offer' ? 'Offer this work as the saved host agent. The receiver must agree before transfer and apply.' : 'Accept this handoff as the saved host agent, including automatic verified transfer and fresh-worktree apply.'),
        current: () => { current(); return true; },
      };
      const create: host.HandoffHelperCreation = (project, helperName) => createReceivingHelperByHand({ agentId, projectPath: actor.projectPath, caller, grants,
        intent, owner, current, approve: check }, project, helperName);
      if (type === 'handoff.cancel') {
        diagnostic.stage = 'approval';
        if (!await check('handoff.by_hand.cancel_handoff', intent, [{ action: 'agent.read', target: { kind: 'agent', agentId, relations: ['self'] } }], 'Cancel this saved agent’s outgoing handoff before apply starts.')) return handoffByHandResult({ code: 'handoff_refused' }, true);
        diagnostic.stage = 'respond';
        const h = host.handoffHost();
        const record = await h.coordinator.cancel(command.id, host.localHandoffAgent(agentId), command.reason);
        current();
        return handoffByHandResult({ id: record.id, state: record.state, cancellation_pending: h.commands.list().some(c => c.id === record.id) });
      }
      diagnostic.stage = 'resolve_target';
      originalTarget = await witness.resolveTarget();
      diagnostic.stage = 'approval';
      if (!await witness.approved(action, originalTarget)) return handoffByHandResult({ code: 'handoff_refused' }, true);
      return withHandoffAgreementCall({ agentId, name, args: intent }, async () => {
        if (type === 'handoff.offer') {
          diagnostic.stage = 'offer';
          return handoffByHandResult(await host.offerCallerHandoff(agentId, { reference: command.to,
            task: { title: command.task, brief: command.brief }, mode: command.mode, manifest: command.manifest },
            (s) => { diagnostic.offerStage = s; }));
        }
        diagnostic.stage = 'respond_target';
        const target = command.target_agent === 'new_helper' ? await host.prepareNewHandoffHelper(agentId, command.id, command.target_project, create)
          : command.target_agent === undefined ? command.accept ? await host.defaultHandoffReceivingAgent(agentId, command.id, create) : undefined
            : await host.resolveHandoffTarget(command.target_agent);
        if (target && 'content' in target) return target;
        if (target && (!('agentId' in target) || target.machine !== host.localHandoffAgent(agentId).machine)) return handoffByHandResult({ code: 'handoff_refused' }, true);
        current();
        diagnostic.stage = 'respond';
        return handoffByHandResult(await host.handoffHost().coordinator.respond(command.id, host.localHandoffAgent(agentId), command.accept,
          target && 'agentId' in target ? target : undefined, command.reason));
      }, witness);
    });
  } catch (error) {
    // telemetry-exempt: bounded refusal stage is logged to local-only diag without error text or identifiers
    controller(); // Controller loss is an opaque transport refusal.
    if (error instanceof AwaitingHuman) return error.response;
    appLog('core:handoff', 'warn', HANDOFF_BY_HAND_REFUSED_MESSAGE, {
      meta: diagnostic.stage === 'offer' && diagnostic.offerStage
        ? { stage: diagnostic.stage, offerStage: diagnostic.offerStage }
        : { stage: diagnostic.stage },
    });
    return handoffByHandResult({ code: 'handoff_refused' }, true);
  } finally { await registration.close(); }
}
