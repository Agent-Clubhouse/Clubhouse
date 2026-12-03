/** Recipient grants for one ordinary remote wake. No identity or approval is supplied by the peer. */
import { canonical } from '../../shared/canonical';
import { formatAgentAddress } from '../../shared/agent-address';
import type { GrantAction, GrantCallTarget } from '../../shared/agent-grants';
import type { DurableAgentCall } from './annex-delivery-store';
import { callerGrants, decideGrant } from './clubhouse-mcp/grant-check';
import { getAgentGrantRevision } from './agent-grants-store';
import { agentRegistry } from './agent-registry';
import { peekCachedDurableConfig, peekDurableConfigs, getDurableConfig, onAgentConfigChanged } from './agent-config';
import type { DurableAgentConfig } from '../../shared/types';
import type { DurableAgentLocation } from './clubhouse-mcp/tools/agent-lifecycle';
import { peekProjects, projectRegistryMutationState, onProjectsChanged } from './project-store';
import { authorizeRemoteGrant, remoteGrantCallerContext } from './remote-grant-approval';
import { retireGrantRequest, callApprovalVersion, onGrantRequestsChanged } from './grant-requests';
import { createReadOnlyMetadataBudget, readReadOnlyPrimaryMetadata } from './read-only-agent-target-witness';

export type WakeGrantResult = { kind: 'approved' }
  | { kind: 'pending'; requestIds: string[]; expiresAt: string }
  | { kind: 'refused'; code: string; reason?: string };
export interface WakeGrantAdmission {
  current(location?: DurableAgentLocation): void;
  prepare(requestIds?: readonly string[]): Promise<WakeGrantResult>;
  locate?(targetId: string): Promise<DurableAgentLocation | null>;
  dispose(): void;
}
export interface WakeGrantReceiver {
  capture(machine: string, body: DurableAgentCall, assertOperation: () => void): WakeGrantAdmission;
  onChange?(listener: () => void): () => void;
}

export const nativeWakeGrantReceiver: WakeGrantReceiver = {
  onChange(listener) {
    const offConfig = onAgentConfigChanged(listener), offProjects = onProjectsChanged(listener), offRequests = onGrantRequestsChanged(listener);
    return () => { offConfig(); offProjects(); offRequests(); };
  },
  capture(machine, body, assertOperation) {
    const address = formatAgentAddress({ agentId: body.from.agentId, machine });
    const policy = canonical(callerGrants(address)), revision = getAgentGrantRevision(address), approvalVersion = callApprovalVersion(address);
    const registration = { ...projectRegistryMutationState() };
    let pending: { id: string; expiresAt: string } | undefined, approved = false;
    let recipientPath: string | undefined, identity: string | undefined, primaryNamespace: string | undefined, quickRegistration: ReturnType<typeof agentRegistry.get>, live = true, needsApproval = false;
    const savedIdentity = (config: Readonly<DurableAgentConfig>) => canonical([config.id, config.createdAt, config.worktreePath, config.creation, config.disposedAt]);
    const current = (location?: DurableAgentLocation) => {
      assertOperation();
      const cached = recipientPath ? peekCachedDurableConfig(recipientPath, body.to) : null;
      const registered = agentRegistry.get(body.to);
      if (!live || registration.pending || projectRegistryMutationState().pending
        || registration.generation !== projectRegistryMutationState().generation
        || revision !== getAgentGrantRevision(address) || policy !== canonical(callerGrants(address))
        || needsApproval && callApprovalVersion(address) !== approvalVersion
        || cached && identity !== undefined && savedIdentity(cached) !== identity
        || quickRegistration && registered !== quickRegistration
        || location && (location.projectPath !== recipientPath || savedIdentity(location.agentConfig) !== identity)
        || recipientPath && registered?.projectPath && registered.projectPath !== recipientPath) {
        live = false;
        throw new Error('wake_authorization_retired');
      }
      // The scoped native fence must observe the saved primary itself. Cache
      // invalidation is asynchronous, and the supplied launch location is an
      // earlier snapshot. This read never repairs or prepares a launch.
      if (recipientPath && identity !== undefined) {
        try {
          const read = readReadOnlyPrimaryMetadata(recipientPath, '.clubhouse/agents.json', { budget: createReadOnlyMetadataBudget() });
          const rows = read.raw;
          if (read.missing || !read.rootNamespace || !Array.isArray(rows)
            || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string' || typeof row.name !== 'string')
            || new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('wake_target_unavailable');
          const selected = rows.filter(row => row.id === body.to);
          if (selected.length !== 1 || selected[0].disposedAt || savedIdentity(selected[0]) !== identity
            || primaryNamespace !== undefined && primaryNamespace !== read.rootNamespace) throw new Error('wake_target_retired');
          primaryNamespace ??= read.rootNamespace;
        } catch { live = false; throw new Error('wake_authorization_retired'); }
      }
    };
    current();
    return {
      current,
      dispose() { live = false; if (pending) retireGrantRequest(pending.id); pending = undefined; },
      async locate(targetId) {
        current();
        if (!approved || targetId !== body.to || !recipientPath) throw new Error('wake_target_not_approved');
        // Only this already-approved registered scope may prepare a launch.
        const config = await getDurableConfig(recipientPath, targetId, { forLaunch: true });
        current();
        const location = config ? { projectPath: recipientPath, agentConfig: config } : null;
        if (location) current(location);
        return location;
      },
      async prepare(requestIds) {
        current();
        if (Object.keys(body.args).some(key => key !== 'message') || body.args.message !== undefined && typeof body.args.message !== 'string') return { kind: 'refused', code: 'invalid_wake_args' };
        if (requestIds && (!pending || requestIds.length !== 1 || requestIds[0] !== pending.id)) return { kind: 'refused', code: 'approval_changed' };
        // The captured incoming connection has Wake on. This is a host-derived relation,
        // matching the local bound-target grant, not a peer's wakeOn assertion.
        const target: GrantCallTarget = { kind: 'agent', agentId: body.to, relations: ['connected'], wakeOn: true };
        const requirements: GrantAction[] = ['agent.wake', ...(body.args.message !== undefined ? ['agent.message' as const] : [])];
        // As in checkToolGrant, a refusal wins over asking for any other action.
        const decisions = requirements.map(action => decideGrant(address, action, target));
        needsApproval ||= decisions.some(decision => decision.outcome === 'ask');
        if (decisions.some(decision => decision.outcome === 'refuse')) return { kind: 'refused', code: 'grant_denied' };
        // A legacy caller has no bound continuation. It may use Allow, but cannot
        // turn Ask into an unbound second wake or leave an unusable approval behind.
        if (!body.wake && decisions.some(decision => decision.outcome === 'ask')) return { kind: 'refused', code: 'wake_grants_upgrade_required' };
        // Review planning is passive: launch preparation belongs after the human answer.
        const registered = agentRegistry.get(body.to);
        const projects = registered?.projectPath ? [{ path: registered.projectPath }] : await peekProjects();
        current();
        let durable: DurableAgentLocation | undefined;
        for (const project of projects) {
          const configs = await peekDurableConfigs(project.path);
          current();
          const config = configs.find(config => config.id === body.to);
          if (config) { durable = { projectPath: project.path, agentConfig: config }; break; }
        }
        const path = durable?.projectPath ?? registered?.projectPath;
        if (!path) return { kind: 'refused', code: 'wake_target_unavailable' };
        if (recipientPath && (recipientPath !== path || (durable ? savedIdentity(durable.agentConfig) : undefined) !== identity)) throw new Error('wake_target_retired');
        recipientPath ??= path;
        identity ??= durable ? savedIdentity(durable.agentConfig) : undefined;
        if (!durable) quickRegistration ??= registered;
        current();
        if (approved) return { kind: 'approved' };
        if (pending && !requestIds) return { kind: 'pending', requestIds: [pending.id], expiresAt: pending.expiresAt };
        const args = { operation: { id: body.callId, intent: body.wake }, target: body.to, args: body.args, epoch: body.epoch };
        const result = await authorizeRemoteGrant({ callerAddress: address, machine,
          recipient: { agentId: body.to, projectPath: recipientPath }, action: 'agent.wake', target,
          ...(body.args.message !== undefined && { additionalActions: ['agent.message'] as const, operationId: body.callId }),
          toolName: 'wake_agent', args, callerContext: remoteGrantCallerContext(address, 'wake_agent', args),
          details: `Wake agent ${body.to}${body.args.message !== undefined ? ' and deliver the supplied first prompt' : ''}.`,
          assertAuthorized: current, ...(pending && { requestId: pending.id }),
        });
        current();
        if (result.status === 'refused') return { kind: 'refused', code: result.code, reason: result.reason };
        if (result.status === 'needs_approval') {
          pending = { id: result.requestId, expiresAt: result.expiresAt };
          return { kind: 'pending', requestIds: [pending.id], expiresAt: pending.expiresAt };
        }
        approved = true; pending = undefined;
        return { kind: 'approved' };
      },
    };
  },
};
