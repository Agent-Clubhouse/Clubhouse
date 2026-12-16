/**
 * The Needs you queue. This computer's part: every local agent waiting on the
 * person, oldest first (selectNeedsAttention), with the requests that live in their
 * own stores: helpers an orchestrator asked to dispose (#2229),
 * orchestrators waiting to start a helper (#2234) and Clubhouse permission
 * requests (#2970), the Dispatcher's under its chat (#3036).
 *
 * Needs you also lists agents on connected computers and Clubhouse's own
 * requests. The sidebar's Needs you and the voice call screen both read all of
 * it here, so the two can't drift.
 */
import { useMemo } from 'react';
import type { Agent, AgentDetailedStatus } from '../../../shared/types';
import type { GrantRequest } from '../../../shared/grant-requests';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { isQuestionStatus } from '../../../shared/chat-agent-status';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { useChatStore, useLiveChatPendingPermissions } from '../../stores/chatStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteProjectStore, isRemoteAgentId, namespacedAgentId, parseNamespacedId } from '../../stores/remoteProjectStore';
import { useHelperDisposeRequestStore, describeHelperDispose } from '../../stores/helperDisposeRequestStore';
import { useHelperStartRequestStore, startRequestsByOrchestrator, describeHelperStarts } from '../../stores/helperStartRequestStore';
import { describeGrantRequests, grantRequestsByAgent, useGrantRequestStore } from '../../stores/grantRequestStore';
import { useDispatcherAgentId, useDispatcherStore, visibleRequestAgentId } from '../../features/dispatcher/dispatcherStore';
import { useDispatcherHelpers } from '../../features/dispatcher/dispatcherHelpers';
import { dispatcherNeedsYouLine } from '../../features/dispatcher/RemoteApprovals';
import { useFollowerApprovals } from '../../features/dispatcher/remoteApprovalRows';
import { useAgentStatuses } from '../../features/agents/agent-status-store';
import { useOrderedShallow } from '../../hooks/useOrderedShallow';
import { mergeQueueAndChatPermissions, permissionRequestMessage, isWaitingReason, needsAttentionKey, mergeNeedsAttention, selectNeedsAttention, selectRemoteNeedsAttention, type NeedsAttentionItem, type PendingPermissionAttention } from './treeModel';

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
    const localQueue = Object.values(pendingPermissionsById).filter((p) => !isRemoteAgentId(p.agentId));
    const localChat: typeof liveChatPending = {};
    for (const [agentId, list] of Object.entries(liveChatPending)) {
      if (!isRemoteAgentId(agentId)) localChat[agentId] = list;
    }
    return mergeQueueAndChatPermissions(localQueue, localChat);
  }, [pendingPermissionsById, liveChatPending]);
  const dispatcherHelpers = useDispatcherHelpers();
  const controllerLive = useChatStore((s) => !!dispatcherState?.agentId && s.live[dispatcherState.agentId] === true);
  const controllerQuestions = useChatStore((s) => dispatcherState?.agentId ? s.agents[dispatcherState.agentId]?.pendingQuestions : undefined);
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
    if (!dispatcherAgentId) return items;
    const controllerId = dispatcherState?.agentId;
    const controllerAgent = { id: controllerId, projectId: DISPATCHER_PROJECT_ID, name: dispatcherState?.config?.name || 'Dispatcher', kind: 'durable', status: 'running', color: 'indigo' } as Agent;
    if (controllerId && dispatcherState?.workRunning) {
      for (const perm of localPendingPermissions.filter((p) => p.agentId === controllerId)) {
        items.push({ agent: controllerAgent, at: perm.createdAt, reason: 'permission', requestId: perm.requestId,
          chatRequestId: perm.chatRequestId, requestSource: perm.source ?? (perm.chatRequestId ? 'chat' : 'queue'),
          unlinkedQueueSource: perm.unlinkedQueueSource, controllerHelper: true, message: permissionRequestMessage(perm) });
      }
      for (const question of (controllerLive ? controllerQuestions : []) ?? []) {
        items.push({ agent: controllerAgent, at: question.ts, reason: 'question', requestId: question.requestId, controllerHelper: true, message: 'Has a question for you' });
      }
    }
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
          requestSource: perm.source ?? (perm.chatRequestId ? 'chat' : 'queue'),
          ...(perm.unlinkedQueueSource && { unlinkedQueueSource: true }),
          controllerHelper: true,
          message: permissionRequestMessage(perm),
        });
      }
    }
    return [...items, ...helperItems].sort((a, b) => a.at - b.at);
  }, [agents, detailed, needsProjectIds, disposeRequests, startRequests, grantRequests, localPendingPermissions, dispatcherAgentId, dispatcherHelpers, dispatcherState, controllerLive, controllerQuestions]);
}

/** `localNeeds` and the agents waiting on every connected computer, oldest first. */
export function useEveryHostNeedsAttention(localNeeds: NeedsAttentionItem[]): NeedsAttentionItem[] {
  const satellites = useAnnexClientStore((s) => s.satellites);
  const satelliteProjects = useRemoteProjectStore((s) => s.satelliteProjects);
  const remoteAgents = useRemoteProjectStore((s) => s.remoteAgents);
  const remoteDetailed = useRemoteProjectStore((s) => s.remoteAgentDetailedStatus);
  const pendingPermissionsById = usePendingPermissionStore((s) => s.byRequestId);
  const liveChatPending = useLiveChatPendingPermissions();
  const remotePendingPermissions = useMemo(() => {
    const remoteQueue = Object.values(pendingPermissionsById).filter((p) => isRemoteAgentId(p.agentId));
    const remoteChat: typeof liveChatPending = {};
    for (const [agentId, list] of Object.entries(liveChatPending)) {
      if (isRemoteAgentId(agentId)) remoteChat[agentId] = list;
    }
    return mergeQueueAndChatPermissions(remoteQueue, remoteChat, (nsAgentId, chatId) => {
      const parsed = parseNamespacedId(nsAgentId);
      return parsed ? namespacedAgentId(parsed.satelliteId, chatId) : chatId;
    });
  }, [pendingPermissionsById, liveChatPending]);
  return useMemo(() => mergeNeedsAttention(
    localNeeds,
    selectRemoteNeedsAttention(satellites, satelliteProjects, remoteAgents, remoteDetailed, remotePendingPermissions),
  ), [localNeeds, satellites, satelliteProjects, remoteAgents, remoteDetailed, remotePendingPermissions]);
}

/** Requests that are Clubhouse's own rather than any agent's: Needs you lists each one. */
export function useAppGrantRequests(): GrantRequest[] {
  const requests = useGrantRequestStore((s) => s.requests);
  return useMemo(() => Object.values(requests).filter((r) => r.agentId === '__app__' && r.projectPath === '__app__'), [requests]);
}

/** One thing waiting on the person: an agent's Needs you row, or one of Clubhouse's own requests. */
export type WaitingEntry = { key: string; at: number } & (
  | { item: NeedsAttentionItem; appRequest?: undefined }
  | { item?: undefined; appRequest: GrantRequest }
);

/** Everything in Needs you that asks something of the person (errors and failed tools don't), oldest first. */
export function waitingEntries(items: readonly NeedsAttentionItem[], appRequests: readonly GrantRequest[]): WaitingEntry[] {
  return [
    ...items.filter((item) => isWaitingReason(item.reason))
      .map((item): WaitingEntry => ({ key: needsAttentionKey(item), at: item.at, item })),
    ...appRequests.map((r): WaitingEntry => ({ key: `app:${r.requestId}`, at: Date.parse(r.createdAt) || 0, appRequest: r })),
  ].sort((a, b) => a.at - b.at);
}

/**
 * What Needs you shows for one connected computer, from the same queue: its
 * agents' prompts and questions (and anything else they wait on), and the
 * Clubhouse requests of this computer that name it (another computer asking to
 * create a group project here, a call it made, or a file it offers). Nothing
 * from any other computer or from this one's own agents.
 */
export function computerWaitingEntries(
  queue: readonly WaitingEntry[],
  computer: { id: string; fingerprint: string } | null | undefined,
): WaitingEntry[] {
  if (!computer) return [];
  const machine = computer.fingerprint.toLowerCase();
  return queue.filter((entry) => entry.item
    ? entry.item.hostId === computer.id
    : [entry.appRequest.remoteCaller?.machine, entry.appRequest.remoteCreateReview?.machine, entry.appRequest.fileOfferReview?.machine]
      .some((m) => m?.toLowerCase() === machine));
}

/** waitingEntries, reading the stores itself; with each project's name. */
export function useWaitingQueue(): { queue: WaitingEntry[]; projectNames: Record<string, string> } {
  const agents = useAgentStore(useOrderedShallow((s) => s.agents));
  const detailed = useAgentStatuses();
  const projects = useProjectStore((s) => s.projects);
  const satelliteProjects = useRemoteProjectStore((s) => s.satelliteProjects);
  const dispatcherAgentId = useDispatcherAgentId();
  const localProjectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);
  const projectNames = useMemo(() => {
    const names: Record<string, string> = { [DISPATCHER_PROJECT_ID]: 'Dispatcher' };
    for (const p of projects) names[p.id] = p.displayName || p.name;
    for (const list of Object.values(satelliteProjects)) for (const p of list) names[p.id] = p.displayName || p.name;
    return names;
  }, [projects, satelliteProjects]);
  const items = useEveryHostNeedsAttention(useLocalNeedsAttention(agents, detailed, localProjectIds, dispatcherAgentId));
  const appRequests = useAppGrantRequests();
  const queue = useMemo(() => waitingEntries(items, appRequests), [items, appRequests]);
  return { queue, projectNames };
}

/** Concrete live controller asks, including safety checks in Full access. */
export function useControllerWaiting(): boolean {
  const state = useDispatcherStore((s) => s.state);
  const chatWaiting = useChatStore((s) => {
    const id = state?.agentId;
    const chat = id ? s.agents[id] : undefined;
    return !!id && s.live[id] === true && !!chat && (chat.pendingPermissions.length > 0 || chat.pendingQuestions.length > 0);
  });
  const queueWaiting = usePendingPermissionStore((s) => Object.values(s.byRequestId).some((p) => p.agentId === state?.agentId));
  return !!state?.workRunning && (chatWaiting || queueWaiting);
}
