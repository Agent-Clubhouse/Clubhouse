import { useControllerAsks, useControllerSnapshot } from '../../features/dispatcher/controllerAsks';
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
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { useLiveChatPendingPermissions } from '../../stores/chatStore';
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
import { mergeQueueAndChatPermissions, permissionItem, isWaitingReason, needsAttentionKey, mergeNeedsAttention, selectNeedsAttention, selectRemoteNeedsAttention, type NeedsAttentionItem, type PendingPermissionAttention } from './treeModel';

type Pending = Record<string, { message: string; at: number }>;

/** Every permission request waiting on this computer's agents, or on the connected computers' agents. */
function usePendingPermissions(remote: boolean): PendingPermissionAttention[] {
  const byRequestId = usePendingPermissionStore((s) => s.byRequestId);
  const liveChat = useLiveChatPendingPermissions();
  return useMemo(() => mergeQueueAndChatPermissions(
    Object.values(byRequestId).filter((p) => isRemoteAgentId(p.agentId) === remote),
    Object.fromEntries(Object.entries(liveChat).filter(([agentId]) => isRemoteAgentId(agentId) === remote)),
    (agentId, chatId) => {
      const host = parseNamespacedId(agentId);
      return host ? namespacedAgentId(host.satelliteId, chatId) : chatId;
    },
  ), [byRequestId, liveChat, remote]);
}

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
  const localPendingPermissions = usePendingPermissions(false);
  const dispatcherHelpers = useDispatcherHelpers();
  const controllerAsks = useControllerAsks();
  const controllerSnapshot = useControllerSnapshot(dispatcherState?.agentId ?? '');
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
    for (const ask of controllerAsks) {
      if (ask.permission) {
        items.push({ ...permissionItem(controllerAgent, ask.permission), controllerHelper: true, runId: controllerSnapshot?.runId });
      } else if (ask.question) {
        const question = ask.question;
        items.push({ agent: controllerAgent, at: question.ts, reason: 'question', requestId: question.requestId, controllerHelper: true, runId: controllerSnapshot?.runId, message: 'Has a question for you' });
      }
    }
    // Controller helpers are isolated from agentStore (#4749). Listed as agents with an owner and no status, they
    // only surface concrete live permission requests, once each; never ghosts from polled summaries (#5261).
    const helpers = dispatcherHelpers.filter((helper) => !agents[helper.agentId] && helper.status.state !== 'asleep');
    const helperAgents = Object.fromEntries(helpers.map((helper) => [helper.agentId, {
      id: helper.agentId,
      projectId: DISPATCHER_PROJECT_ID,
      name: helper.name,
      kind: 'durable',
      status: 'running',
      color: 'indigo',
      parentAgentId: dispatcherState?.agentId ?? undefined,
    } as Agent]));
    const helperItems = selectNeedsAttention(helperAgents, {}, needsProjectIds, {}, {}, {}, localPendingPermissions);
    return mergeNeedsAttention(items, helperItems.map((item) => ({ ...item, controllerHelper: true })));
  }, [agents, detailed, needsProjectIds, disposeRequests, startRequests, grantRequests, localPendingPermissions, dispatcherAgentId, dispatcherHelpers, dispatcherState, controllerAsks, controllerSnapshot?.runId]);
}

/** `localNeeds` and the agents waiting on every connected computer, oldest first. */
export function useEveryHostNeedsAttention(localNeeds: NeedsAttentionItem[]): NeedsAttentionItem[] {
  const satellites = useAnnexClientStore((s) => s.satellites);
  const satelliteProjects = useRemoteProjectStore((s) => s.satelliteProjects);
  const remoteAgents = useRemoteProjectStore((s) => s.remoteAgents);
  const remoteDetailed = useRemoteProjectStore((s) => s.remoteAgentDetailedStatus);
  const remotePendingPermissions = usePendingPermissions(true);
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

/** Each project's name on this computer and every connected one, by id, added to `known`. */
export function useProjectNames(known: Record<string, string>): Record<string, string> {
  const projects = useProjectStore((s) => s.projects);
  const satelliteProjects = useRemoteProjectStore((s) => s.satelliteProjects);
  return useMemo(() => {
    const names = { ...known };
    for (const list of [projects, ...Object.values(satelliteProjects)]) for (const p of list) names[p.id] = p.displayName || p.name;
    return names;
  }, [known, projects, satelliteProjects]);
}

const DISPATCHER_NAME = { [DISPATCHER_PROJECT_ID]: 'Dispatcher' };

/** waitingEntries, reading the stores itself; with each project's name. */
export function useWaitingQueue(): { queue: WaitingEntry[]; projectNames: Record<string, string> } {
  const agents = useAgentStore(useOrderedShallow((s) => s.agents));
  const detailed = useAgentStatuses();
  const projects = useProjectStore((s) => s.projects);
  const dispatcherAgentId = useDispatcherAgentId();
  const localProjectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);
  const projectNames = useProjectNames(DISPATCHER_NAME);
  const items = useEveryHostNeedsAttention(useLocalNeedsAttention(agents, detailed, localProjectIds, dispatcherAgentId));
  const appRequests = useAppGrantRequests();
  const queue = useMemo(() => waitingEntries(items, appRequests), [items, appRequests]);
  return { queue, projectNames };
}

/** Concrete live controller asks, including safety checks in Full access. */
export function useControllerWaiting(): boolean {
  return useControllerAsks().length > 0;
}
