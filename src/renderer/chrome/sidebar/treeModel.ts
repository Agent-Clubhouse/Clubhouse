import type { Agent, AgentDetailedStatus } from '../../../shared/types';
import { agentDot } from '../../features/agents/agent-status';
import { isQuestionStatus } from '../../../shared/chat-agent-status';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';

/**
 * Pure helpers behind the sidebar tree (docs/chrome-redesign-spec.md §4.2).
 * Kept free of React and stores so ordering and grouping rules are unit-tested
 * on their own.
 */

/** What the status dot on a row shows; shared with every status surface (#2018). */
export { agentDot, type AgentDot } from '../../features/agents/agent-status';

/** Which authoritative store owns answering a concrete permission request (#5261). */
export type PermissionRequestSource = 'queue' | 'chat';

export interface NeedsAttentionItem {
  agent: Agent;
  /**
   * `dispose_request`: an orchestrator asked the user to approve disposing this helper (#2229).
   * `start_request`: this orchestrator is waiting for approval to start a helper (#2234).
   * `question` and `permission` are told apart so a question isn't read as a permission prompt (#2366).
   */
  reason: 'terminal_input' | 'question' | 'permission' | 'tool_error' | 'error' | 'dispose_request' | 'start_request' | 'grant_request';
  message: string;
  /** When the agent started waiting, for ordering across hosts. */
  at: number;
  /** Authoritative request id when backed by a concrete CLI permission request (#5261). */
  requestId?: string;
  /** Linked chat permission_request id when backed by a chat runtime (#5261). */
  chatRequestId?: string;
  /** Which authoritative source owns answering this permission request (#5261). */
  requestSource?: PermissionRequestSource;
  /** True when an unlinked queue entry coexists with open chat permissions and correspondence cannot be proven (#5261). */
  unlinkedQueueSource?: boolean;
  /** True when the item represents a local Dispatcher controller helper (routes to DispatcherHelperView). */
  controllerHelper?: boolean;
  runId?: string;
  /** The satellite the agent runs on; absent for the local host. */
  hostId?: string;
  hostLabel?: string;
}

/** Concrete live CLI permission record used to key Needs you entries by `(host, agentId, source, requestId)` (#5261). */
export interface PendingPermissionAttention {
  requestId: string;
  /** Linked chat permission_request id when mirrored from a chat runtime (#5261). */
  chatRequestId?: string;
  /** Which authoritative source owns answering this record ('chat' when chatRequestId is authoritative, else 'queue'). */
  source?: PermissionRequestSource;
  /** True when this unlinked queue entry coexists with live chat permissions on the same agent (#5261). */
  unlinkedQueueSource?: boolean;
  agentId: string;
  toolName: string;
  message?: string;
  createdAt: number;
}

/**
 * Canonical identity key for a Needs you item:
 * - `(host, agentId, 'chat', chatRequestId)` when explicitly linked to a chat permission;
 * - `(host, agentId, source, requestId)` when backed by a concrete queue-only request;
 * - `(host, agentId, reason)` otherwise.
 */
export function needsAttentionKey(
  item: Pick<NeedsAttentionItem, 'agent' | 'hostId' | 'reason' | 'requestId' | 'chatRequestId' | 'requestSource' | 'runId'>,
): string {
  const host = `${item.hostId ?? 'local'}${item.runId ? `:${item.runId}` : ''}`;
  if (item.chatRequestId) return `${host}::${item.agent.id}::chat::${item.chatRequestId}`;
  if (item.requestId) return `${host}::${item.agent.id}::${item.requestSource ?? 'queue'}::${item.requestId}`;
  return `${host}::${item.agent.id}::${item.reason}`;
}

/**
 * Merge concrete queue permissions with live chat permissions without ever
 * inferring correspondence by name/order/content or hiding distinct requests (#5261).
 *
 * - A queue entry carrying an explicit `chatRequestId` authoritatively covers
 *   that exact chat request (emitting one `'chat'` entry with both IDs).
 * - A queue entry without `chatRequestId` stays a `'queue'`-source entry; when
 *   the same agent also has live chat permissions, it is flagged
 *   `unlinkedQueueSource: true` so the UI surfaces the limitation rather than
 *   hiding chat prompts or forwarding an ambiguous tap.
 * - Every live chat permission not explicitly covered by a `chatRequestId`
 *   surfaces as its own `'chat'`-source entry.
 */
export function mergeQueueAndChatPermissions(
  queuePermissions: readonly PendingPermissionAttention[],
  liveChatPermissions: Readonly<Record<string, ReadonlyArray<{ requestId: string; toolName?: string; title: string; ts: number }>>>,
  formatChatRequestId: (agentId: string, chatRequestId: string) => string = (_agentId, chatRequestId) => chatRequestId,
): PendingPermissionAttention[] {
  const out: PendingPermissionAttention[] = [];
  const coveredChatIds = new Map<string, Set<string>>();

  for (const p of queuePermissions) {
    if (!p.requestId || !p.agentId) continue;
    if (p.chatRequestId) {
      let set = coveredChatIds.get(p.agentId);
      if (!set) { set = new Set(); coveredChatIds.set(p.agentId, set); }
      set.add(p.chatRequestId);
      out.push({ ...p, source: 'chat' });
    } else {
      const hasLiveChat = (liveChatPermissions[p.agentId]?.length ?? 0) > 0;
      out.push({
        ...p,
        source: 'queue',
        ...(hasLiveChat && { unlinkedQueueSource: true }),
      });
    }
  }

  for (const [agentId, list] of Object.entries(liveChatPermissions)) {
    const covered = coveredChatIds.get(agentId);
    for (const perm of list) {
      if (!perm.requestId || covered?.has(perm.requestId)) continue;
      out.push({
        requestId: formatChatRequestId(agentId, perm.requestId),
        chatRequestId: perm.requestId,
        source: 'chat',
        agentId,
        toolName: perm.toolName ?? perm.title,
        message: perm.title,
        createdAt: perm.ts,
      });
    }
  }

  return out;
}

/** A tool's own name, without an MCP server prefix (`mcp__clubhouse__message_parent` → `message_parent`). */
export function shortToolName(toolName: string): string {
  return toolName.startsWith('mcp__') ? toolName.slice(toolName.lastIndexOf('__') + 2) || toolName : toolName;
}

/** Whether a Needs you item waits on the user's answer (the rest are errors). */
export function isWaitingReason(reason: NeedsAttentionItem['reason']): boolean {
  return reason !== 'tool_error' && reason !== 'error';
}

/** A permission prompt's line: its own description, else the tool it wants. */
function permissionMessage(d: AgentDetailedStatus): string {
  if (d.message && d.message !== 'Needs permission') return d.message;
  return d.toolName ? `Needs permission to use ${shortToolName(d.toolName)}` : 'Needs permission';
}

/** Message line for a concrete queued CLI permission request (#5261). */
export function permissionRequestMessage(p: Pick<PendingPermissionAttention, 'toolName' | 'message'>): string {
  if (p.message && p.message !== 'Needs permission') return p.message;
  return p.toolName ? `Needs permission to use ${shortToolName(p.toolName)}` : 'Needs permission';
}

/**
 * Agents waiting on the user, across every given project. Mirrors the old Home
 * "Needs attention" rule: a question, a permission prompt, a failed tool, or an
 * errored agent, each labeled as what it is (#2366).
 * `disposeRequests` (keyed by helper id) adds helpers an orchestrator asked to
 * dispose (#2229), and `startRequests` (keyed by orchestrator id) adds
 * orchestrators waiting for approval to start a helper (#2234), and
 * `grantRequests` (keyed by agent id) agents asking for a Clubhouse permission
 * (#2970); an agent already listed for another reason keeps that one.
 * Concrete CLI permission requests (`pendingPermissions`) are keyed per
 * `(agentId, requestId)` so simultaneous distinct requests are preserved and
 * helper CLI approvals surface once while helper questions/errors stay with
 * their owner (#5261).
 */
export function selectNeedsAttention(
  agents: Record<string, Agent>,
  detailed: Record<string, AgentDetailedStatus>,
  projectIds: ReadonlySet<string>,
  disposeRequests: Readonly<Record<string, { message: string; at: number }>> = {},
  startRequests: Readonly<Record<string, { message: string; at: number }>> = {},
  grantRequests: Readonly<Record<string, { message: string; at: number }>> = {},
  pendingPermissions: readonly PendingPermissionAttention[] = [],
): NeedsAttentionItem[] {
  const permsByAgent = new Map<string, PendingPermissionAttention[]>();
  const seenRequestIds = new Map<string, Set<string>>();
  const seenChatRequestIds = new Map<string, Set<string>>();
  for (const p of pendingPermissions) {
    if (!p.requestId || !p.agentId) continue;
    // Provider question tools (e.g. AskUserQuestion) are not human-only CLI approvals.
    if (isQuestionStatus({ state: 'needs_permission', toolName: p.toolName, message: p.message ?? '' })) continue;
    let seen = seenRequestIds.get(p.agentId);
    if (!seen) {
      seen = new Set();
      seenRequestIds.set(p.agentId, seen);
    }
    let seenChat = seenChatRequestIds.get(p.agentId);
    if (!seenChat) {
      seenChat = new Set();
      seenChatRequestIds.set(p.agentId, seenChat);
    }
    const sourceKey = `${p.source ?? (p.chatRequestId ? 'chat' : 'queue')}::${p.requestId}`;
    if (seen.has(sourceKey) || (p.chatRequestId && seenChat.has(p.chatRequestId))) continue;
    seen.add(sourceKey);
    if (p.chatRequestId) seenChat.add(p.chatRequestId);
    let list = permsByAgent.get(p.agentId);
    if (!list) {
      list = [];
      permsByAgent.set(p.agentId, list);
    }
    list.push(p);
  }

  const items: NeedsAttentionItem[] = [];
  for (const agent of Object.values(agents)) {
    if (!projectIds.has(agent.projectId)) continue;
    const d = detailed[agent.id];
    const at = d?.timestamp ?? 0;
    // Helper ownership: an agent with a parent routes questions, tool errors,
    // terminal waits and crashes to its owner via shoulder taps (#5183), while
    // human-only CLI approvals surface in Needs you only when backed by a live
    // authoritative request record (never status-only ghosts) (#5261).
    const owned = !!agent.parentAgentId;
    const agentPerms = agent.status === 'running' ? (permsByAgent.get(agent.id) ?? []) : [];
    if (!owned && isQuestionStatus(d) && agent.status === 'running') {
      items.push({ agent, at, reason: 'question', message: 'Has a question for you' });
    } else if (!owned && d?.state === 'waiting_input' && agent.status === 'running') {
      items.push({ agent, at, reason: 'terminal_input', message: `Waiting for input in terminal · ${d.message}` });
    } else if (agentPerms.length > 0) {
      for (const perm of agentPerms) {
        items.push({
          agent,
          at: perm.createdAt,
          reason: 'permission',
          requestId: perm.requestId,
          ...(perm.chatRequestId && { chatRequestId: perm.chatRequestId }),
          requestSource: perm.source ?? (perm.chatRequestId ? 'chat' : 'queue'),
          ...(perm.unlinkedQueueSource && { unlinkedQueueSource: true }),
          message: permissionRequestMessage(perm),
        });
      }
    } else if (!owned && d?.state === 'needs_permission' && agent.status === 'running') {
      items.push({ agent, at, reason: 'permission', message: permissionMessage(d) });
    } else if (!owned && d?.state === 'tool_error') {
      // Named as a failure, never just the tool, so it isn't read as a permission prompt.
      const message = d.toolName ? `Tool call failed (${shortToolName(d.toolName)})` : d.message || 'Tool call failed';
      items.push({ agent, at, reason: 'tool_error', message });
    } else if (!owned && agent.status === 'error') {
      items.push({ agent, at, reason: 'error', message: agent.errorMessage || 'Stopped with an error' });
    } else if (disposeRequests[agent.id]) {
      const { message, at: requestedAt } = disposeRequests[agent.id];
      items.push({ agent, at: requestedAt, reason: 'dispose_request', message });
    } else if (startRequests[agent.id]) {
      const { message, at: requestedAt } = startRequests[agent.id];
      items.push({ agent, at: requestedAt, reason: 'start_request', message });
    } else if (grantRequests[agent.id]) {
      const { message, at: requestedAt } = grantRequests[agent.id];
      items.push({ agent, at: requestedAt, reason: 'grant_request', message });
    }
  }
  // Oldest request first, so the queue reads in the order things happened.
  return items.sort((a, b) => a.at - b.at);
}

/**
 * The same rule across every connected satellite (spec §2, hosts option 1), each
 * item tagged with its host. Remote agents, statuses and pending permissions are
 * keyed by namespaced id, and a satellite's projects by its id (remoteProjectStore).
 */
export function selectRemoteNeedsAttention(
  satellites: ReadonlyArray<{ id: string; alias: string; state: string }>,
  satelliteProjects: Record<string, ReadonlyArray<{ id: string }>>,
  remoteAgents: Record<string, Agent>,
  remoteDetailed: Record<string, AgentDetailedStatus>,
  remotePendingPermissions: readonly PendingPermissionAttention[] = [],
): NeedsAttentionItem[] {
  const items: NeedsAttentionItem[] = [];
  for (const sat of satellites) {
    if (sat.state !== 'connected') continue;
    const prefix = `remote||${sat.id}||`;
    const projectIds = new Set((satelliteProjects[sat.id] ?? []).map((p) => p.id));
    projectIds.add(`${prefix}${DISPATCHER_PROJECT_ID}`);
    // Enforce satellite ownership on both agentId and requestId so cross-host records never leak.
    const satPerms = remotePendingPermissions.filter(
      (p) => p.agentId.startsWith(prefix) && p.requestId.startsWith(prefix),
    );
    for (const item of selectNeedsAttention(remoteAgents, remoteDetailed, projectIds, {}, {}, {}, satPerms)) {
      items.push({ ...item, hostId: sat.id, hostLabel: sat.alias, ...(item.reason === 'terminal_input' && { message: `Waiting for input on ${sat.alias} · ${remoteDetailed[item.agent.id].message}` }) });
    }
  }
  return items;
}

/** Local and remote items in one queue, oldest first. */
export function mergeNeedsAttention(...lists: NeedsAttentionItem[][]): NeedsAttentionItem[] {
  return lists.flat().sort((a, b) => a.at - b.at);
}

/** Pinned projects first (in project order), then the rest (in project order). */
export function orderProjects<T extends { id: string }>(projects: T[], pinnedIds: readonly string[]): { pinned: T[]; rest: T[] } {
  const pinnedSet = new Set(pinnedIds);
  return {
    pinned: projects.filter((p) => pinnedSet.has(p.id)),
    rest: projects.filter((p) => !pinnedSet.has(p.id)),
  };
}

/**
 * `items` most recent first by `activity` (#2116). Items with no activity
 * yet go last, and ties keep their given (manual) order.
 */
export function sortByRecent<T extends { id: string }>(items: readonly T[], activity: Readonly<Record<string, number>>): T[] {
  return items
    .map((item, i) => ({ item, i, at: activity[item.id] ?? Number.NEGATIVE_INFINITY }))
    .sort((a, b) => (a.at === b.at ? a.i - b.i : b.at - a.at))
    .map((e) => e.item);
}

/**
 * Project rows most recent first, for the Recent order (#3542). A row can stand
 * for several projects: a linked group, or another machine's project. Project
 * activity is recorded only on this machine and under each project's own id,
 * so rows with a running agent on any machine come first, then the rest; in
 * each tier a row takes the newest of its members' activity and of its running
 * agents' spawns and turn starts here. Live status times aren't used: they
 * change with every tool call, and rows would trade places all the time.
 * Sleeping agents don't count, as in the idle rule. Ties keep the given order.
 */
export function sortProjectsByRecent<T extends { id: string }>(
  items: readonly T[],
  input: {
    projectActivity: Readonly<Record<string, number>>;
    /** The project ids each row stands for; a row missing here is just itself. */
    members?: Readonly<Record<string, readonly string[]>>;
    agentsByProject: Readonly<Record<string, readonly Agent[]>>;
    agentActivity?: Readonly<Record<string, number>>;
  },
): T[] {
  // Remote values are untrusted: only finite times count.
  const time = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : Number.NEGATIVE_INFINITY);
  return items
    .map((item, i) => {
      let at = Number.NEGATIVE_INFINITY, running = false;
      for (const id of input.members?.[item.id] ?? [item.id]) at = Math.max(at, time(input.projectActivity[id]));
      for (const agent of input.agentsByProject[item.id] ?? []) {
        if (agent.status !== 'running') continue;
        running = true;
        at = Math.max(at, time(input.agentActivity?.[agent.id]));
      }
      return { item, i, running, at };
    })
    .sort((a, b) => Number(b.running) - Number(a.running) || (a.at === b.at ? a.i - b.i : b.at - a.at))
    .map((e) => e.item);
}

/**
 * `items` in the order of `heldIds`, then any items that are new since, in
 * their own order. Keeps rows from moving under the pointer while the Recent
 * order changes (#2116).
 */
export function holdOrder<T extends { id: string }>(items: readonly T[], heldIds: readonly string[]): T[] {
  const rank = new Map(heldIds.map((id, i) => [id, i]));
  const held = items.filter((item) => rank.has(item.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  return [...held, ...items.filter((item) => !rank.has(item.id))];
}

/**
 * Move `draggedId` to sit before `targetId` in the full project order. Returns
 * null when nothing changes, so callers can skip a write.
 */
export function moveProject(orderedIds: readonly string[], draggedId: string, targetId: string): string[] | null {
  if (draggedId === targetId) return null;
  const from = orderedIds.indexOf(draggedId);
  const to = orderedIds.indexOf(targetId);
  if (from === -1 || to === -1) return null;
  const next = orderedIds.filter((id) => id !== draggedId);
  next.splice(next.indexOf(targetId), 0, draggedId);
  return next.every((id, i) => id === orderedIds[i]) ? null : next;
}

/**
 * Move `draggedId` onto `targetId` inside one group of agents (the awake ones,
 * or the sleeping ones), and write the group's new order back into the full
 * saved order at the same places, so agents outside the group keep theirs.
 * Moving down lands after the target and moving up lands before it, so either
 * end of the group can be reached. Returns null when nothing changes.
 */
export function moveWithinGroup(
  order: readonly string[],
  group: readonly string[],
  draggedId: string,
  targetId: string,
): string[] | null {
  const from = group.indexOf(draggedId);
  const to = group.indexOf(targetId);
  if (from === -1 || to === -1 || from === to) return null;
  // Every group member must have a slot in the order, or one would be lost.
  if (group.some((id) => !order.includes(id))) return null;
  const reordered = group.filter((id) => id !== draggedId);
  reordered.splice(to, 0, draggedId);
  const next = [...order];
  group.forEach((id, k) => {
    const slot = order.indexOf(id);
    if (slot !== -1) next[slot] = reordered[k];
  });
  return next.every((id, i) => id === order[i]) ? null : next;
}

export interface ProjectAgentGroups {
  /** Durable agents that are not asleep, in saved order. */
  durable: Agent[];
  /** Durable agents that are asleep; folded into one row. */
  sleeping: Agent[];
  /** Running quick agents. */
  quick: Agent[];
}

export function groupProjectAgents(agents: Agent[]): ProjectAgentGroups {
  const durable: Agent[] = [];
  const sleeping: Agent[] = [];
  const quick: Agent[] = [];
  for (const agent of agents) {
    if (agent.kind === 'quick') quick.push(agent);
    else if (agent.kind === 'durable' && agent.status === 'sleeping') sleeping.push(agent);
    else if (agent.kind === 'durable') durable.push(agent);
  }
  return { durable, sleeping, quick };
}

type NestableAgent = Pick<Agent, 'id' | 'kind' | 'status' | 'parentAgentId' | 'parentProjectPath'>;

/**
 * The parent an agent can nest under in its own project's list: a parent in
 * another project (#2514) never nests here, so the helper is a root.
 */
export function localParentId(agent: Pick<Agent, 'parentAgentId' | 'parentProjectPath'>): string | undefined {
  return agent.parentProjectPath ? undefined : agent.parentAgentId;
}

/** A durable agent and the helpers nested under it (#2231). */
export interface AgentNode<A extends NestableAgent = Agent> {
  agent: A;
  children: AgentNode<A>[];
}

export interface ProjectAgentTree<A extends NestableAgent = Agent> {
  /** Top-level durable agents with something awake in their subtree, in saved order. */
  awake: AgentNode<A>[];
  /** Top-level durable agents whose whole subtree is asleep; folded into one row. */
  sleeping: AgentNode<A>[];
  /** Running quick agents, not nested. */
  quick: A[];
}

/**
 * A project's durable agents as a forest (#2231): helpers nest under their
 * parent, at any depth, keeping the given order among siblings. A helper whose
 * parent isn't in the list, is in another project (#2514), or whose parent link
 * loops is a root. Roots come
 * back in the given order, awake and asleep together, as the legacy agent list
 * shows them; buildProjectTree splits them for the new sidebar.
 */
export function buildAgentForest<A extends NestableAgent>(agents: readonly A[]): AgentNode<A>[] {
  const durable = agents.filter((a) => a.kind === 'durable');
  const byId = new Map(durable.map((a) => [a.id, a]));
  // The parent each agent nests under, or undefined at the top level.
  const parentOf = new Map<string, string | undefined>();
  for (const agent of durable) {
    // Walk up the links; an agent the walk comes back to is in a loop, and shows at the top.
    const seen = new Set<string>();
    const own = localParentId(agent);
    let parent = own;
    while (parent && byId.has(parent) && !seen.has(parent) && parent !== agent.id) {
      seen.add(parent);
      parent = localParentId(byId.get(parent)!);
    }
    const inLoop = parent === agent.id;
    parentOf.set(agent.id, !inLoop && own && byId.has(own) ? own : undefined);
  }
  const childrenOf = new Map<string | undefined, A[]>();
  for (const agent of durable) {
    const parent = parentOf.get(agent.id);
    const siblings = childrenOf.get(parent);
    if (siblings) siblings.push(agent);
    else childrenOf.set(parent, [agent]);
  }
  const node = (agent: A): AgentNode<A> => ({ agent, children: (childrenOf.get(agent.id) ?? []).map(node) });
  return (childrenOf.get(undefined) ?? []).map(node);
}

/**
 * A project's agents as the sidebar tree shows them (#2231): the forest from
 * buildAgentForest, split so a top-level agent goes in the sleeping fold only
 * when it and every helper under it are asleep, so nothing working hides in
 * the fold. A helper stays under its parent whether it is awake or asleep.
 */
export function buildProjectTree<A extends NestableAgent>(agents: readonly A[]): ProjectAgentTree<A> {
  const roots = buildAgentForest(agents);
  const allAsleep = (n: AgentNode<A>): boolean => n.agent.status === 'sleeping' && n.children.every(allAsleep);
  return {
    awake: roots.filter((n) => !allAsleep(n)),
    sleeping: roots.filter(allAsleep),
    quick: agents.filter((a) => a.kind === 'quick'),
  };
}

/** Every agent under `node`, depth first, not counting the node itself. */
export function descendants<A extends NestableAgent>(node: AgentNode<A>, into: A[] = []): A[] {
  for (const child of node.children) {
    into.push(child.agent);
    descendants(child, into);
  }
  return into;
}

/** Whether an agent is in the project's sleeping fold, helpers included. */
export function isInSleepingFold<A extends NestableAgent>(tree: ProjectAgentTree<A>, agentId: string): boolean {
  return tree.sleeping.some((root) => root.agent.id === agentId || descendants(root).some((a) => a.id === agentId));
}

/** How many agents are under `node`, at any depth. */
export function countDescendants(node: AgentNode<NestableAgent>): number {
  let n = 0;
  for (const child of node.children) n += 1 + countDescendants(child);
  return n;
}

/**
 * The groups an agent can be reordered within (#2231): the awake top-level
 * agents, the sleeping top-level agents, and each agent's own helpers. A drag
 * or Move up / Move down never moves a helper to another parent.
 */
export function siblingGroups<A extends NestableAgent>(tree: ProjectAgentTree<A>): string[][] {
  return [...forestSiblingGroups(tree.awake), ...forestSiblingGroups(tree.sleeping)];
}

/** The reorder groups of a forest: its roots, then each agent's own helpers. */
export function forestSiblingGroups<A extends NestableAgent>(roots: readonly AgentNode<A>[]): string[][] {
  const groups: string[][] = [];
  const walk = (nodes: readonly AgentNode<A>[]) => {
    if (nodes.length > 0) groups.push(nodes.map((n) => n.agent.id));
    nodes.forEach((n) => walk(n.children));
  };
  walk(roots);
  return groups;
}

/** What a folded parent shows for its helpers (#2231): how many, and whether any wants you or is working. */
export interface HelperRollup {
  count: number;
  needs: number;
  working: number;
}

export function helperRollup(node: AgentNode, detailed: Record<string, AgentDetailedStatus>): HelperRollup {
  const all = descendants(node);
  let needs = 0;
  let working = 0;
  for (const agent of all) {
    const dot = agentDot(agent, detailed[agent.id]);
    if (dot === 'needs' || dot === 'error') needs++;
    else if (dot === 'working') working++;
  }
  return { count: all.length, needs, working };
}

export interface ProjectRollup { working: number; waiting: number }

export function projectRollup(agents: Agent[], detailed: Record<string, AgentDetailedStatus>): ProjectRollup {
  let working = 0;
  let waiting = 0;
  for (const agent of agents) {
    const dot = agentDot(agent, detailed[agent.id]);
    if (dot === 'working') working++;
    else if (dot === 'needs' || dot === 'error') waiting++;
  }
  return { working, waiting };
}

export interface FilteredProject<P> {
  project: P;
  /** The project's own name matches. */
  nameMatch: boolean;
  /** Its agents whose names match, awake first, then quick, then sleeping. */
  agents: Agent[];
}

/**
 * The sidebar filter (#2031): projects whose name matches, and agents whose
 * name matches, sleeping ones included, under their project. Case-insensitive
 * substring, in tree order. `count` is matched projects plus matched agents.
 */
export function filterTree<P extends { id: string; name: string; displayName?: string }>(
  query: string,
  projects: P[],
  agentsByProject: Record<string, Agent[]>,
): { groups: FilteredProject<P>[]; count: number } {
  const q = query.trim().toLowerCase();
  const groups: FilteredProject<P>[] = [];
  let count = 0;
  if (!q) return { groups, count };
  for (const project of projects) {
    const nameMatch = (project.displayName || project.name).toLowerCase().includes(q);
    const { durable, quick, sleeping } = groupProjectAgents(agentsByProject[project.id] ?? []);
    const agents = [...durable, ...quick, ...sleeping].filter((a) => a.name.toLowerCase().includes(q));
    if (!nameMatch && agents.length === 0) continue;
    groups.push({ project, nameMatch, agents });
    count += agents.length + (nameMatch ? 1 : 0);
  }
  return { groups, count };
}
