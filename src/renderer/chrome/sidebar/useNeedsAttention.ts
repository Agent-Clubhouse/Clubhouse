/**
 * This computer's Needs you queue: every local agent waiting on the person,
 * oldest first (selectNeedsAttention), with the requests that live in their
 * own stores: helpers an orchestrator asked to dispose (#2229),
 * orchestrators waiting to start a helper (#2234) and Clubhouse permission
 * requests (#2970), the Dispatcher's under its chat (#3036).
 *
 * The sidebar's Needs you and the voice call screen both read it here, so
 * the two can't drift.
 */
import { useMemo } from 'react';
import type { Agent, AgentDetailedStatus } from '../../../shared/types';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { isQuestionStatus } from '../../../shared/chat-agent-status';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { useLiveChatPendingPermissions } from '../../stores/chatStore';
import { isRemoteAgentId } from '../../stores/remoteProjectStore';
import { useHelperDisposeRequestStore, describeHelperDispose } from '../../stores/helperDisposeRequestStore';
import { useHelperStartRequestStore, startRequestsByOrchestrator, describeHelperStarts } from '../../stores/helperStartRequestStore';
import { describeGrantRequests, grantRequestsByAgent, useGrantRequestStore } from '../../stores/grantRequestStore';
import { useDispatcherAgentId, useDispatcherStore, visibleRequestAgentId } from '../../features/dispatcher/dispatcherStore';
import { useDispatcherHelpers } from '../../features/dispatcher/dispatcherHelpers';
import { dispatcherNeedsYouLine } from '../../features/dispatcher/RemoteApprovals';
import { useFollowerApprovals } from '../../features/dispatcher/leadStore';
import { useAgentStatuses } from '../../features/agents/agent-status-store';
import { useOrderedShallow } from '../../hooks/useOrderedShallow';
import { permissionRequestMessage, selectNeedsAttention, type NeedsAttentionItem, type PendingPermissionAttention } from './treeModel';

type Pending = Record<string, { message: string; at: number }>;

/** Local Needs you items from the given agents and statuses, across these projects and the Dispatcher's. */
export function useLocalNeedsAttention(
  agents: Record<string, Agent>,
  detailed: Record<string, AgentDetailedStatus>,
  localProjectIds: ReadonlySet<string>,
  dispatcherAgentId: string | null,
): NeedsAttentionItem[] {
  const pendingDisposes = useHelperDisposeRequestStore((s) => s.requests);
  const disposeRequests = useMemo(() => {
    const out: Pending = {};
    for (const [helperId, pending] of Object.entries(pendingDisposes)) {
      out[helperId] = { message: describeHelperDispose(pending), at: pending.at };
    }
    return out;
  }, [pendingDisposes]);
  const pendingStarts = useHelperStartRequestStore((s) => s.requests);
  const startRequests = useMemo(() => {
    const out: Pending = {};
    for (const [orchestratorId, list] of Object.entries(startRequestsByOrchestrator(pendingStarts))) {
      out[orchestratorId] = { message: describeHelperStarts(list), at: Date.parse(list[0].createdAt) || 0 };
    }
    return out;
  }, [pendingStarts]);
  const pendingGrants = useGrantRequestStore((s) => s.requests);
  // The Dispatcher asks under the id that holds its grants; it shows on its own row (#3036).
  const dispatcherState = useDispatcherStore((s) => s.state);
  // Other computers' requests this computer may answer show on its Dispatcher row (#3654).
  const followerApprovals = useFollowerApprovals();
  const grantRequests = useMemo(() => {
    const out: Pending = {};
    const byAgent = grantRequestsByAgent(pendingGrants, (id) => visibleRequestAgentId(id, dispatcherState));
    for (const [shownId, list] of Object.entries(byAgent)) {
      out[shownId] = { message: describeGrantRequests(list), at: Date.parse(list[0].createdAt) || 0 };
    }
    const chatId = dispatcherState?.chatAgentId;
    const line = chatId ? dispatcherNeedsYouLine(byAgent[chatId] ?? [], followerApprovals) : null;
    if (chatId && line) out[chatId] = line;
    return out;
  }, [pendingGrants, dispatcherState, followerApprovals]);
  const pendingPermissionsById = usePendingPermissionStore((s) => s.byRequestId);
  const liveChatPending = useLiveChatPendingPermissions();
  const localPendingPermissions = useMemo<PendingPermissionAttention[]>(() => {
    const out: PendingPermissionAttention[] = [];
    const coveredChatIds = new Map<string, Set<string>>();
    const hasUncorrelatedQueue = new Set<string>();
    for (const p of Object.values(pendingPermissionsById)) {
      if (isRemoteAgentId(p.agentId)) continue;
      out.push(p);
      if (p.chatRequestId) {
        let set = coveredChatIds.get(p.agentId);
        if (!set) { set = new Set(); coveredChatIds.set(p.agentId, set); }
        set.add(p.chatRequestId);
      } else {
        hasUncorrelatedQueue.add(p.agentId);
      }
    }
    // Correlate live chatStore pending permissions without double-counting mirrored queue entries (#5261).
    for (const [agentId, list] of Object.entries(liveChatPending)) {
      if (isRemoteAgentId(agentId) || hasUncorrelatedQueue.has(agentId)) continue;
      const covered = coveredChatIds.get(agentId);
      for (const perm of list) {
        if (!perm.requestId || covered?.has(perm.requestId)) continue;
        out.push({
          requestId: perm.requestId,
          chatRequestId: perm.requestId,
          agentId,
          toolName: perm.toolName ?? perm.title,
          message: perm.title,
          createdAt: perm.ts,
        });
      }
    }
    return out;
  }, [pendingPermissionsById, liveChatPending]);
  const dispatcherHelpers = useDispatcherHelpers();
  // The Dispatcher is in no project, so its synthetic id is let in on its own (#2538).
  const needsProjectIds = useMemo(
    () => (dispatcherAgentId ? new Set([...localProjectIds, DISPATCHER_PROJECT_ID]) : localProjectIds),
    [localProjectIds, dispatcherAgentId],
  );
  return useMemo(() => {
    const items = selectNeedsAttention(
      agents,
      detailed,
      needsProjectIds,
      disposeRequests,
      startRequests,
      grantRequests,
      localPendingPermissions,
    );
    if (!dispatcherAgentId || dispatcherHelpers.length === 0) return items;
    // Controller helpers are isolated from agentStore (#4749); surface their live CLI approvals once per request (#5261).
    const helperItems: NeedsAttentionItem[] = [];
    const seenHelperIds = new Set<string>();
    for (const helper of dispatcherHelpers) {
      if (agents[helper.agentId] || seenHelperIds.has(helper.agentId)) continue;
      seenHelperIds.add(helper.agentId);
      if (helper.status.state === 'asleep') continue;
      const syntheticAgent = {
        id: helper.agentId,
        projectId: DISPATCHER_PROJECT_ID,
        name: helper.name,
        kind: 'durable',
        status: 'running',
        color: 'indigo',
        parentAgentId: dispatcherState?.agentId ?? undefined,
      } as Agent;
      const seenReq = new Set<string>();
      const seenChat = new Set<string>();
      const helperPerms: PendingPermissionAttention[] = [];
      for (const perm of localPendingPermissions) {
        if (perm.agentId !== helper.agentId || !perm.requestId) continue;
        if (seenReq.has(perm.requestId) || (perm.chatRequestId && seenChat.has(perm.chatRequestId))) continue;
        if (isQuestionStatus({ state: 'needs_permission', toolName: perm.toolName, message: perm.message ?? '' })) continue;
        seenReq.add(perm.requestId);
        if (perm.chatRequestId) seenChat.add(perm.chatRequestId);
        helperPerms.push(perm);
      }
      // Controller helpers only surface concrete live permission requests; never emit status-only ghosts from polled summaries (#5261).
      for (const perm of helperPerms) {
        helperItems.push({
          agent: syntheticAgent,
          at: perm.createdAt,
          reason: 'permission',
          requestId: perm.requestId,
          ...(perm.chatRequestId && { chatRequestId: perm.chatRequestId }),
          controllerHelper: true,
          message: permissionRequestMessage(perm),
        });
      }
    }
    return helperItems.length > 0 ? [...items, ...helperItems].sort((a, b) => a.at - b.at) : items;
  }, [agents, detailed, needsProjectIds, disposeRequests, startRequests, grantRequests, localPendingPermissions, dispatcherAgentId, dispatcherHelpers, dispatcherState?.agentId]);
}

/** The same queue, reading the agent, status and project stores itself; with each project's name. */
export function useNeedsAttentionHere(): { items: NeedsAttentionItem[]; projectNames: Record<string, string> } {
  const agents = useAgentStore(useOrderedShallow((s) => s.agents));
  const detailed = useAgentStatuses();
  const projects = useProjectStore((s) => s.projects);
  const dispatcherAgentId = useDispatcherAgentId();
  const localProjectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);
  const projectNames = useMemo(() => {
    const names: Record<string, string> = { [DISPATCHER_PROJECT_ID]: 'Dispatcher' };
    for (const p of projects) names[p.id] = p.displayName || p.name;
    return names;
  }, [projects]);
  const items = useLocalNeedsAttention(agents, detailed, localProjectIds, dispatcherAgentId);
  return { items, projectNames };
}
