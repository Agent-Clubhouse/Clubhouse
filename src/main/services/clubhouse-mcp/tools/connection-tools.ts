/**
 * Connection tools (#2230, #3336): any durable agent may manage connections
 * covered by its connection.manage grants. The original group-project tools
 * retain their orchestration scope; join and leave use independent grants.
 *
 * Agent connections resolve registered durable agents, the Dispatcher, and
 * network addresses, and check grants on both ends. Legacy group-project
 * tools still name the caller and its live direct helpers, and projects the
 * caller created or belongs to.
 * Group projects created here record the caller as `metadata.createdByAgentId`.
 *
 * Connections are written to the caller's project store first
 * (services/orchestrator-connections.ts), then bound live through
 * {@link claimSourceBinding}, so they come back at startup through the
 * `orchestrator-connections` binding source. A join made here is announced
 * like a wire the user drew; the startup rebuild stays silent. Disconnecting
 * removes the stored entry and the live binding, unless a canvas wire, a zone
 * or a helper wire also holds the pair: those are never removed here.
 */

import { registerGroupProjectManagementTools } from './group-project-management-tools';
import { registerGlobalTool, type ToolRegistrationOptions } from '../tool-registry';
import { bindingManager } from '../binding-manager';
import type { McpToolDefinition, McpToolResult } from '../types';
import { booleanField, objectSchema, stringField } from '../input-schema';
import { McpArgError, optionalBoolean, requireString } from './validation';
import { agentRegistry, getAgentProjectPath } from '../../agent-registry';
import * as agentConfig from '../../agent-config';
import * as projectStore from '../../project-store';
import { listHelpersEverywhere } from '../../helper-index';
import { groupProjectRegistry } from '../../group-project-registry';
import { GroupProjectHostError, groupProjectHost } from '../../group-project-host';
import {
  addMember as addGroupMember, excludeMember as excludeGroupMember, isMember as isGroupMember, isMembershipManaged,
} from '../../group-project-membership';
import {
  claimSourceBinding,
  collectSourcesByPair,
  isBindingRemovedByUser,
  isSourceRemovedByUser,
  rebuildPersistedBindings,
  releaseSourceBinding,
  type PersistedBinding,
} from '../../persisted-bindings';
import {
  ORCHESTRATOR_CONNECTION_SOURCE_ID,
  addConnections,
  removeConnections,
  readConnections,
  type OrchestratorConnection,
} from '../../orchestrator-connections';
import { appLog } from '../../log-service';
import { getConnectionDirection, setConnectionDirections, listAllConnectionDirections, updateAgentNetworkLinks, type DirectionToolsChange } from '../../connection-grants-store';
import { activeAgentLinks, type ConnectionDirection, CONNECTION_SWITCHES, NEW_CONNECTION_DISABLED_TOOLS, NEW_CONNECTION_ENABLED_TOOLS, localToolsFromAllow, networkDirectionTools } from '../../../../shared/connection-grants';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import { isDispatcherAgent, isDispatcherCoordinatorId, isTrackedDispatcher } from '../dispatcher-gate';
import { resolvedAgentGrantTarget } from '../arg-targets';
import { holdsGrant } from '../grant-check';
import { mcpCallerKind } from '../mcp-call-gate';
import { bindingTargetOf, connectionEnd, readLocalDirectionTools } from '../../connection-grants';
import { DispatcherControlError, setConnectionToolsForLink } from '../../dispatcher-controls';
import { recordDispatcherControl } from '../../../telemetry/dispatcher-telemetry';
import type { DurableAgentConfig } from '../../../../shared/types';
import type { GroupProject } from '../../../../shared/group-project-types';
import type { GrantCallTarget } from '../../../../shared/agent-grants';
import * as annexIdentity from '../../annex-identity';
import { isNetworkComputer, syncDirectionsOutcome } from '../../annex-agent-calls';
import { errorText } from '../../../../shared/error-text';

/** Metadata key naming the agent that created a group project through these tools. */
export const GROUP_PROJECT_CREATOR_KEY = 'createdByAgentId';

const MAX_GROUP_PROJECT_NAME = 100;

export class ConnectionScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectionScopeError';
  }
}

function text(message: string, isError = false): McpToolResult {
  return { content: [{ type: 'text', text: message }], isError };
}

interface CallerScope {
  projectPath: string;
  caller: DurableAgentConfig;
  /** The caller and its live direct helpers, in every project. */
  agents: DurableAgentConfig[];
  /** agent id → the name of the project holding it. */
  projectNames: Map<string, string | undefined>;
  /** agent id → the project holding it, for helpers in other projects only. */
  otherProjects: Map<string, string>;
  registered?: boolean;
  helperIds: ReadonlySet<string>;
  ephemeralOwner: boolean;
}

async function callerScope(callerId: string, registered = false): Promise<CallerScope> {
  const projectPath = getAgentProjectPath(callerId);
  if (!projectPath) throw new ConnectionScopeError('Could not find your project. Connection tools need a running durable agent.');
  const ephemeralOwner = mcpCallerKind(callerId) === 'quick';
  const savedCaller = await agentConfig.getDurableConfig(projectPath, callerId);
  const caller = savedCaller ?? (ephemeralOwner ? { id: callerId, name: callerId, color: 'indigo', createdAt: new Date().toISOString() } as DurableAgentConfig : null);
  if (!caller || isDisposedAgent(caller)) throw new ConnectionScopeError('Could not find your agent.');
  const [helpers, projects, dispatcher] = await Promise.all([listHelpersEverywhere(projectPath, callerId), projectStore.list(), import('../../dispatcher/dispatcher-service').then((m) => m.getDispatcherState())]);
  const nameOf = (p: string) => {
    const project = projects.find((candidate) => candidate.path === p);
    return project ? project.displayName || project.name : undefined;
  };
  const projectName = nameOf(projectPath);
  const entries = registered
    ? (await Promise.all(projects.map(async (p) => (await agentConfig.listDurable(p.path))
      .filter((a) => !isDisposedAgent(a)).map((config) => ({ projectPath: p.path, config }))))).flat()
    : [{ projectPath, config: caller }, ...helpers];
  if (registered && !entries.some((e) => e.config.id === caller.id)) entries.push({ projectPath, config: caller });
  if (registered) {
    for (const [id, registration] of agentRegistry.getAllRegistrations()) {
      if (mcpCallerKind(id) === 'quick' && !entries.some((entry) => entry.config.id === id)) {
        entries.push({ projectPath: registration.projectPath, config: { id, name: id, color: 'indigo', createdAt: new Date().toISOString() } as DurableAgentConfig });
      }
    }
  }
  if (registered && dispatcher.config && !entries.some((e) => e.config.id === dispatcher.config!.id)) entries.push({ projectPath, config: dispatcher.config });
  return {
    projectPath,
    caller,
    agents: entries.map((h) => h.config),
    projectNames: new Map([[caller.id, projectName], ...entries.map((h) => [h.config.id, nameOf(h.projectPath)] as const)]),
    otherProjects: new Map(entries.filter((h) => h.projectPath !== projectPath).map((h) => [h.config.id, h.projectPath])),
    registered,
    ephemeralOwner,
    helperIds: new Set(helpers.map((h) => h.config.id)),
  };
}

/** Find `ref` (an id or a name) among the caller and its helpers. */
function resolveAgent(scope: CallerScope, ref: string, field: string): DurableAgentConfig {
  const wanted = ref.trim();
  const byId = scope.agents.find((a) => a.id === wanted);
  if (byId) return byId;
  const exact = scope.agents.filter((a) => a.name === wanted);
  const candidates = exact.length > 0 ? exact : scope.agents.filter((a) => a.name.toLowerCase() === wanted.toLowerCase());
  if (candidates.length > 1) {
    throw new ConnectionScopeError(`More than one ${scope.registered ? 'registered agent' : 'of you and your helpers'} is named "${ref}". Use an id: ${candidates.map((a) => a.id).join(', ')}.`);
  }
  if (candidates.length === 0) {
    throw new ConnectionScopeError(
      scope.registered ? `No available registered agent matches ${field} "${ref}". Use its id from a registered project.`
        : `${field} "${ref}" is not you or one of your helpers. These tools only connect you and your own helpers.`,
    );
  }
  return candidates[0];
}

function isMember(agentId: string, groupProjectId: string): boolean {
  return bindingManager.getBindingsForAgent(agentId).some((b) => b.targetKind === 'group-project' && b.targetId === groupProjectId);
}

/** Group projects the caller created through these tools or belongs to. */
async function groupProjectsInScope(callerId: string): Promise<GroupProject[]> {
  const all = await groupProjectRegistry.list();
  return all.filter((p) => p.metadata?.[GROUP_PROJECT_CREATOR_KEY] === callerId || isMember(callerId, p.id));
}

async function resolveGroupProject(callerId: string, ref: string, all = false): Promise<GroupProject> {
  const wanted = ref.trim();
  const projects = all ? await groupProjectRegistry.list() : await groupProjectsInScope(callerId);
  const byId = projects.find((p) => p.id === wanted);
  if (byId) return byId;
  // Grant-checked join/leave calls already carry a resolved id. Never reinterpret
  // that id as a name if the group disappeared between the check and this read.
  if (all) throw new ConnectionScopeError('Group project not found; name the group by id.');
  const byName = projects.filter((p) => p.name === wanted);
  const candidates = byName.length > 0 ? byName : projects.filter((p) => p.name.toLowerCase() === wanted.toLowerCase());
  if (candidates.length > 1) {
    throw new ConnectionScopeError(`More than one group project is named "${ref}". Use its id: ${candidates.map((p) => p.id).join(', ')}.`);
  }
  if (candidates.length === 0) {
    throw new ConnectionScopeError(all ? `No group project matches "${ref}".` : `No group project "${ref}" that you created or belong to.`);
  }
  return candidates[0];
}

/** A wire from one agent to another, labelled with the target's project as a canvas wire is. */
function agentWire(scope: CallerScope, from: DurableAgentConfig, to: DurableAgentConfig): PersistedBinding {
  const projectName = scope.projectNames.get(to.id);
  return {
    agentId: from.id, targetId: to.id, targetKind: 'agent', label: to.name,
    agentName: from.name, targetName: to.name, ...(projectName ? { projectName } : {}),
  };
}

function membership(agent: DurableAgentConfig, project: GroupProject): PersistedBinding {
  return { agentId: agent.id, targetId: project.id, targetKind: 'group-project', label: project.name, agentName: agent.name, targetName: project.name };
}

type JoinOutcome = 'created' | 'existing' | 'removed' | 'invalid' | 'out_of_scope';

/** Add an agent to a group project's membership record (#3357), the way a drawn wire does. */
async function joinRecord(agent: DurableAgentConfig, project: GroupProject, callerId: string): Promise<JoinOutcome> {
  if (isBindingRemovedByUser(agent.id, project.id)) return 'removed';
  const before = await isGroupMember(project.id, agent.id);
  try {
    await addGroupMember(project.id, agent.id, { author: { agentId: callerId, label: callerId } });
  } catch (err) {
    // telemetry-exempt: answered to the calling agent as an outcome
    if (err instanceof GroupProjectHostError && err.code === 'out_of_scope') return 'out_of_scope';
    throw err;
  }
  // No member leads by joining: lead and admin are explicit grants (#3360).
  return before ? 'existing' : 'created';
}

function entryFor(callerId: string, scope: CallerScope, binding: PersistedBinding): OrchestratorConnection {
  const agentProjectPath = scope.otherProjects.get(binding.agentId);
  const targetProjectPath = binding.targetKind === 'agent' ? scope.otherProjects.get(binding.targetId) : undefined;
  return {
    ownerId: callerId,
    agentId: binding.agentId,
    targetId: binding.targetId,
    targetKind: binding.targetKind as OrchestratorConnection['targetKind'],
    createdAt: new Date().toISOString(),
    // An end in another project is recorded, so its entry is only pruned once that project says it's gone.
    ...(agentProjectPath ? { agentProjectPath } : {}),
    ...(targetProjectPath ? { targetProjectPath } : {}),
    ...((scope.ephemeralOwner || (scope.registered && [binding.agentId, binding.targetId].some((id) => id !== callerId && !scope.helperIds.has(id)))) && { scope: 'granted' as const }),
    ...(scope.ephemeralOwner && { ephemeralOwner: true }),
  };
}

/**
 * Store the connections, then bind them live. Returns how each binding went.
 * A rebuild runs afterwards, so the source's view matches its store again.
 */
async function connect(callerId: string, scope: CallerScope, bindings: PersistedBinding[], allow?: readonly (readonly string[] | undefined)[]): Promise<Array<'created' | 'existing' | 'removed' | 'invalid'>> {
  // A pair the user removed this session stays removed: only the user can draw it again.
  // Or one whose orchestrator link the user removed from the Connections card (#2744).
  const refused = bindings.find((b) => isBindingRemovedByUser(b.agentId, b.targetId) || isSourceRemovedByUser(ORCHESTRATOR_CONNECTION_SOURCE_ID, b.agentId, b.targetId));
  if (refused) {
    throw new ConnectionScopeError(`The user removed this connection. ${refused.agentName} → ${refused.targetName} stays disconnected until the user connects it again.`);
  }
  const added = await addConnections(scope.projectPath, bindings.map((b) => entryFor(callerId, scope, b)));
  // A new link between two agents starts like any new connection: send and wake, no clear or compact (#3215, #3214).
  // A pair already bound (a canvas wire, a helper link) or with tools saved keeps what it has.
  const changes = bindings.flatMap((b, i): DirectionToolsChange[] => {
    if (b.targetKind !== 'agent' || bindingManager.getBindingsForAgent(b.agentId).some((x) => x.targetId === b.targetId)) return [];
    return [{
      from: { agentId: b.agentId }, to: { agentId: b.targetId },
      ...(allow?.[i] ? localToolsFromAllow(allow[i]) : { disabledTools: NEW_CONNECTION_DISABLED_TOOLS, enabledTools: NEW_CONNECTION_ENABLED_TOOLS }),
    }];
  });
  try {
    if (changes.length > 0) await setConnectionDirections(changes, (current, change) => {
      if (!current) return;
      if (bindings.some((b, i) => allow?.[i] && b.agentId === change.from.agentId && b.targetId === change.to.agentId)) {
        throw new ConnectionScopeError('That direction acquired saved switches meanwhile. Nothing was changed; inspect it before trying again.');
      }
      return false;
    }, { agentId: callerId });
  } catch (err) {
    await removeConnections(scope.projectPath, callerId, (c) => added.some((b) => b.agentId === c.agentId && b.targetId === c.targetId));
    throw err;
  }
  const outcomes = bindings.map((b) => {
    // No member leads by joining: lead and admin are explicit grants (#3360).
    return claimSourceBinding(ORCHESTRATOR_CONNECTION_SOURCE_ID, b);
  });
  // The user removed a pair between the check above and the claim: don't keep it.
  const refusedNow = bindings.filter((_, i) => outcomes[i] === 'removed');
  if (refusedNow.length > 0) {
    await removeConnections(scope.projectPath, callerId, (c) => refusedNow.some((b) => b.agentId === c.agentId && b.targetId === c.targetId));
  }
  await rebuildPersistedBindings();
  return outcomes;
}

/**
 * Remove the caller's stored connections, then their live bindings where this
 * source owns them and no other stored entry still lists the pair.
 */
async function disconnect(callerId: string, scope: CallerScope, pairs: Array<{ agentId: string; targetId: string }>): Promise<{
  stored: number;
  outcomes: Array<'unbound' | 'kept' | 'absent'>;
}> {
  const { removed, remaining } = await removeConnections(
    scope.projectPath,
    callerId,
    (c) => pairs.some((p) => p.agentId === c.agentId && p.targetId === c.targetId),
  );
  const outcomes = pairs.map((p) => {
    if (!removed.some((c) => c.agentId === p.agentId && c.targetId === p.targetId)) {
      return bindingManager.getBindingsForAgent(p.agentId).some((b) => b.targetId === p.targetId) ? 'kept' as const : 'absent' as const;
    }
    if (remaining.some((c) => c.agentId === p.agentId && c.targetId === p.targetId)) return 'kept' as const;
    return releaseSourceBinding(ORCHESTRATOR_CONNECTION_SOURCE_ID, p.agentId, p.targetId);
  });
  await rebuildPersistedBindings();
  return { stored: removed.length, outcomes };
}

/** The answer to a call that threw. With `args`, the call is also recorded. */
function errorResult(tool: string, callerId: string, err: unknown, args?: Record<string, unknown>): McpToolResult {
  const expected = err instanceof ConnectionScopeError || err instanceof McpArgError || err instanceof DispatcherControlError;
  if (args) {
    recordDispatcherControl({
      tool, actorId: callerId,
      targets: [args.from ?? args.agent, args.to ?? args.project].filter((v): v is string => typeof v === 'string'),
      outcome: expected ? 'refused' : 'error', code: expected ? err.name : 'error',
    });
  }
  if (expected) return text(err.message, true);
  const message = errorText(err);
  appLog('core:mcp', 'error', `${tool} failed`, { meta: { agentId: callerId, error: message } });
  return text(`${tool} failed: ${message}`, true);
}

type Handler = (callerId: string, args: Record<string, unknown>) => Promise<McpToolResult>;

/** `handler`, answering what it throws. With `audited`, a call that throws is recorded. */
function answered(tool: string, handler: Handler, audited = true): Handler {
  return async (callerId, args) => {
    try {
      return await handler(callerId, args);
    } catch (err) {
      // telemetry-exempt: errorResult logs unexpected failures and returns them to the calling agent
      return errorResult(tool, callerId, err, audited ? args : undefined);
    }
  };
}

const STAYS_NOTE = 'It stays connected because a canvas connection, zone or helper connection also connects it; change that on the canvas.';

function membershipMessage(agent: DurableAgentConfig, project: GroupProject, outcome: JoinOutcome): string {
  if (outcome === 'out_of_scope') return groupProjectHost.outOfScopeMessage(project, agent.name);
  if (outcome === 'created') return `${agent.name} joined "${project.name}".`;
  if (outcome === 'existing') return `${agent.name} was already in "${project.name}"; the membership is now saved.`;
  if (outcome === 'removed') return `The user removed this connection: ${agent.name} stays out of "${project.name}".`;
  return `${agent.name} could not join "${project.name}".`;
}

async function handleCreateGroupProject(callerId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const name = requireString(args, 'name').trim();
  if (!name) throw new McpArgError('name must not be empty');
  if (name.length > MAX_GROUP_PROJECT_NAME) throw new McpArgError(`name must be at most ${MAX_GROUP_PROJECT_NAME} characters`);
  const rawMembers = args.members ?? [];
  if (!Array.isArray(rawMembers) || rawMembers.some((m) => typeof m !== 'string')) {
    throw new McpArgError('members must be an array of agent names or ids');
  }
  const scope = await callerScope(callerId);
  // Resolve everyone before creating anything, so a bad name creates nothing.
  const members: DurableAgentConfig[] = [];
  for (const ref of rawMembers as string[]) {
    const agent = resolveAgent(scope, ref, 'Member');
    if (!members.some((m) => m.id === agent.id)) members.push(agent);
  }

  const callerProject = (await projectStore.list()).find((project) => project.path === scope.projectPath);
  if (!callerProject) {
    throw new ConnectionScopeError('Your project is not registered. Register it before creating a group project.');
  }
  const { createManagedGroupProject } = await import('../../group-project-management');
  const created = await createManagedGroupProject(name, { projectId: callerProject.id });
  const project = (await groupProjectHost.update(created.id, { metadata: { [GROUP_PROJECT_CREATOR_KEY]: callerId } }, { author: { agentId: callerId, label: callerId } })) ?? created;
  appLog('core:mcp', 'info', 'Orchestrator created a group project', {
    meta: { agentId: callerId, groupProjectId: project.id, members: members.length },
  });
  const lines = [`Created group project "${project.name}" (id ${project.id}).`];
  // Its members are a record (#3357): agents in scope join by themselves, the rest are added.
  for (const m of members) lines.push(membershipMessage(m, project, await joinRecord(m, project, callerId)));
  return text(lines.join('\n'));
}

function groupProjectRef(args: Record<string, unknown>): string {
  const canonical = args.group_project;
  const legacy = args.project;
  if (canonical !== undefined && legacy !== undefined && canonical !== legacy) {
    throw new McpArgError('group_project and project must identify the same group project');
  }
  return requireString(args, canonical !== undefined ? 'group_project' : 'project');
}

async function handleAddToGroupProject(callerId: string, args: Record<string, unknown>, granted = false): Promise<McpToolResult> {
  const projectRef = granted ? requireString(args, 'project') : groupProjectRef(args);
  const helperRef = requireString(args, granted ? 'agent' : 'helper');
  const scope = await callerScope(callerId, granted);
  const agent = resolveAgent(scope, helperRef, 'helper');
  const project = await resolveGroupProject(callerId, projectRef, granted);
  // Scope decides who can join (#3355), before a record or a connection is made. Fails closed.
  const [outcome]: JoinOutcome[] = !(await groupProjectHost.inScope(project.id, agent.id).catch(() => false))
    ? ['out_of_scope']
    : await isMembershipManaged(project.id)
      ? [await joinRecord(agent, project, callerId)]
      : await connect(callerId, scope, [membership(agent, project)]);
  if (granted) recordDispatcherControl({ tool: 'join_group_project', actorId: callerId, targets: [agent.id, project.id], outcome: outcome === 'created' || outcome === 'existing' ? 'ok' : 'refused' });
  return text(membershipMessage(agent, project, outcome), outcome === 'invalid' || outcome === 'removed' || outcome === 'out_of_scope');
}

async function handleRemoveFromGroupProject(callerId: string, args: Record<string, unknown>, granted = false): Promise<McpToolResult> {
  const projectRef = granted ? requireString(args, 'project') : groupProjectRef(args);
  const helperRef = requireString(args, granted ? 'agent' : 'helper');
  const scope = await callerScope(callerId, granted);
  const agent = resolveAgent(scope, helperRef, 'helper');
  const project = await resolveGroupProject(callerId, projectRef, granted);
  if (granted) {
    const owned = (await readConnections(scope.projectPath)).some((c) => c.ownerId === callerId && c.agentId === agent.id && c.targetId === project.id && c.targetKind === 'group-project');
    if (!owned && isMember(agent.id, project.id)) throw new ConnectionScopeError('You did not make that membership source.');
  }
  if (await isMembershipManaged(project.id)) {
    if (!(await isGroupMember(project.id, agent.id))) return text(`${agent.name} is not in "${project.name}".`);
    await excludeGroupMember(project.id, agent.id, { author: { agentId: callerId, label: callerId } });
    return text(`${agent.name} left "${project.name}".`);
  }
  const { stored, outcomes: [outcome] } = await disconnect(callerId, scope, [{ agentId: agent.id, targetId: project.id }]);
  if (granted) recordDispatcherControl({ tool: 'leave_group_project', actorId: callerId, targets: [agent.id, project.id], outcome: 'ok' });
  if (outcome === 'unbound') return text(`${agent.name} left "${project.name}".`);
  if (outcome === 'kept') {
    return text(`${stored > 0 ? 'Removed the saved membership. ' : ''}${agent.name} is still in "${project.name}". ${STAYS_NOTE}`);
  }
  return text(stored > 0 ? `Removed the saved membership; ${agent.name} was not in "${project.name}".` : `${agent.name} is not in "${project.name}".`);
}

function readPair(scope: CallerScope, args: Record<string, unknown>): { from: DurableAgentConfig; to: DurableAgentConfig; twoWay: boolean } {
  const from = resolveAgent(scope, requireString(args, 'from'), 'from');
  const to = resolveAgent(scope, requireString(args, 'to'), 'to');
  if (from.id === to.id) throw new McpArgError('from and to must be different agents');
  return { from, to, twoWay: optionalBoolean(args, 'twoWay') ?? optionalBoolean(args, 'two_way') ?? false };
}


function isRemotePair(args: Record<string, unknown>): boolean {
  return [args.from, args.to].some((ref) => typeof ref === 'string' && !!connectionEnd(ref).machineId);
}

type RemotePair = Pick<ConnectionDirection, 'from' | 'to'>;
type SourcesByPair = Awaited<ReturnType<typeof collectSourcesByPair>>;

/** Whether something besides saved agent connections also joins the pair. Then its switches are the user's to edit. */
function hasOtherSource(bySource: SourcesByPair['bySource'], pair: RemotePair): boolean {
  const key = `${bindingTargetOf(pair.from)}\u0000${bindingTargetOf(pair.to)}`;
  return [...bySource].some(([id, keys]) => id !== 'network-agent-connections' && keys.has(key));
}

/**
 * Whether set_connection_tools would change a direction with another computer
 * for the caller, without asking: the grant check on both ends, what
 * manageRemote refuses, and what updateAgentNetworkLinks refuses as it saves.
 * What it leaves out:
 * - Whether a sending computer is online is only known when the change is made.
 * - Turning on clear_agent or compact_agent also needs agent.reset on the receiver.
 * - A local Dispatcher counts as in the caller's project, as elsewhere in
 *   CallerScope, not in its own folder. Only a grant limited to one project
 *   can tell the difference.
 */
async function mayChangeRemote(callerId: string, scope: CallerScope, d: ConnectionDirection, { bySource, failed }: SourcesByPair): Promise<boolean> {
  const [remote, local] = d.from.machineId ? [d.from, d.to] : [d.to, d.from];
  if (!remote.machineId || local.machineId || !isNetworkComputer(remote.machineId)) return false;
  const makers = activeAgentLinks(d);
  if (d.link || d.cardLink || makers.length !== 1 || makers[0].agentId !== callerId || d.setByAgent !== callerId
    || makers[0].machineId !== annexIdentity.getIdentity()?.fingerprint?.toLowerCase()) return false;
  // The sender's computer says whether another source holds its direction; this one checks its own.
  if (failed.length > 0 || (d.from.machineId ? d.agentToolsProtected !== false : hasOtherSource(bySource, d))) return false;
  const config = scope.agents.find((a) => a.id === local.agentId);
  return !!config && holdsGrant(callerId, 'connection.manage', remoteGrantTarget(callerId, remote))
    && holdsGrant(callerId, 'connection.manage', await resolvedAgentGrantTarget(callerId, config, scope.otherProjects.get(config.id) ?? scope.projectPath));
}

async function manageRemote(callerId: string, scope: CallerScope, args: Record<string, unknown>, action: 'add' | 'remove' | 'tools'): Promise<McpToolResult> {
  const refs = [requireString(args, 'from'), requireString(args, 'to')];
  const ends = refs.map((ref) => {
    const address = connectionEnd(ref);
    if (address.machineId) {
      if (!isNetworkComputer(address.machineId)) throw new ConnectionScopeError('That computer is not in this Annex Network.');
      return address;
    }
    return { agentId: resolveAgent(scope, ref, 'agent').id };
  });
  if (ends.every((end) => !!end.machineId)) throw new ConnectionScopeError('One endpoint must be on this computer. Connections are not relayed between other computers.');
  if (ends[0].agentId === ends[1].agentId && ends[0].machineId === ends[1].machineId) throw new ConnectionScopeError('from and to must be different agents.');
  const machineId = annexIdentity.getIdentity()?.fingerprint?.toLowerCase();
  if (!machineId) throw new ConnectionScopeError('This computer has no Annex identity.');
  const twoWay = optionalBoolean(args, 'twoWay') ?? optionalBoolean(args, 'two_way') ?? false;
  const pairs = [{ from: ends[0], to: ends[1] }, ...(twoWay ? [{ from: ends[1], to: ends[0] }] : [])];
  const allow = action === 'remove' ? undefined : readAllow(args, 'allow');
  if (action === 'tools' && !allow) throw new McpArgError('allow is required');
  const back = action === 'remove' ? undefined : readAllow(args, 'allow_back') ?? allow;
  const allows = [allow, back];
  for (const [i, pair] of pairs.entries()) {
    const tools = allows[i];
    if (tools?.some((t) => t === 'clear_agent' || t === 'compact_agent')) {
      const receiver = pair.to.machineId
        ? remoteGrantTarget(callerId, pair.to)
        : agentGrantTarget(callerId, scope, resolveAgent(scope, pair.to.agentId, 'receiver'));
      if (!holdsGrant(callerId, 'agent.reset', receiver)) throw new ConnectionScopeError('Turning on clear_agent or compact_agent requires an allowed agent.reset grant on the receiver.');
    }
    if (action === 'add' && (isBindingRemovedByUser(bindingTargetOf(pair.from), bindingTargetOf(pair.to)) || isSourceRemovedByUser('network-agent-connections', bindingTargetOf(pair.from), bindingTargetOf(pair.to)))) {
      throw new ConnectionScopeError('The user removed this connection. Only the user can connect it again.');
    }
  }
  if (action === 'tools') {
    for (const machine of new Set(pairs.map((p) => p.from.machineId).filter((id): id is string => !!id))) {
      const outcome = await syncDirectionsOutcome(machine);
      if (outcome === 'paused') throw new ConnectionScopeError('Connection sync is paused while Annex Network membership is off on one of the computers.');
      if (outcome !== 'synced') throw new ConnectionScopeError('The sender computer must be online to check who owns its switches.');
    }
    const { bySource, failed } = await collectSourcesByPair();
    if (failed.length) throw new ConnectionScopeError('Connection sources could not be checked. Try again.');
    for (const pair of pairs.filter((p) => !p.from.machineId)) {
      if (hasOtherSource(bySource, pair)) {
        throw new ConnectionScopeError('Another source also owns that direction. Ask the user to edit its tools in Connections.');
      }
    }
  }
  const disabled = allows.map((tools) => tools ? CONNECTION_SWITCHES.filter((s) => !tools.includes(s.tool)).map((s) => s.tool) : undefined);
  const owner = { agentId: callerId, machineId, name: scope.caller.name };
  const result = action === 'remove'
    ? await updateAgentNetworkLinks(pairs, owner, action)
    : await updateAgentNetworkLinks(pairs, owner, action, disabled);
  await rebuildPersistedBindings();
  recordDispatcherControl({ tool: action === 'add' ? 'connect_agents' : action === 'remove' ? 'disconnect_agents' : 'set_connection_tools', actorId: callerId, targets: refs, outcome: 'ok' });
  return text(JSON.stringify({ connections: result.map((d) => ({ from: d.from, to: d.to, tools: { allowed: CONNECTION_SWITCHES.filter((s) => !d.disabledTools.includes(s.tool)).map((s) => s.tool), disabled: d.disabledTools }, made_by_agent: callerId })) }));
}

async function handleConnectAgents(callerId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const scope = await callerScope(callerId, true);
  if (isRemotePair(args)) return await manageRemote(callerId, scope, args, 'add');
  const { from, to, twoWay } = readPair(scope, args);
  const wires = [agentWire(scope, from, to), ...(twoWay ? [agentWire(scope, to, from)] : [])];
  const allow = readAllow(args, 'allow');
  const allowBack = readAllow(args, 'allow_back') ?? allow;
  for (const [i, wire] of wires.entries()) {
    const tools = i === 0 ? allow : allowBack;
    if (!tools) continue;
    assertResetGrant(callerId, scope, i === 0 ? to : from, tools);
    if (getConnectionDirection({ agentId: wire.agentId }, { agentId: wire.targetId })
      || bindingManager.getBindingsForAgent(wire.agentId).some((b) => b.targetId === wire.targetId)) {
      throw new ConnectionScopeError('Tools are already saved or another source connects that direction. Connect without allow to keep them, then edit only a direction you own.');
    }
  }
  const outcomes = await connect(callerId, scope, wires, [allow, allowBack]);
  const lines = wires.map((w, i) => {
    const label = `${w.agentName} → ${w.targetName}`;
    if (outcomes[i] === 'created') return `Connected ${label}.`;
    if (outcomes[i] === 'existing') return `${label} was already connected; the connection is now saved.`;
    if (outcomes[i] === 'removed') return `The user removed this connection (${label}).`;
    return `Could not connect ${label}.`;
  });
  recordDispatcherControl({ tool: 'connect_agents', actorId: callerId, targets: [from.id, to.id], outcome: outcomes.some((o) => o === 'invalid' || o === 'removed') ? 'refused' : 'ok' });
  return text([...lines, ...wires.map((w) => JSON.stringify({ from: { agentId: w.agentId }, to: { agentId: w.targetId }, tools: readLocalDirectionTools(w.agentId, w.targetId) }))].join('\n'), outcomes.some((o) => o === 'invalid' || o === 'removed'));
}

async function handleDisconnectAgents(callerId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  if (Object.keys(args).some((key) => !['from', 'to', 'twoWay', 'two_way'].includes(key))) {
    throw new McpArgError('Unknown disconnect_agents argument. Only from, to, twoWay and two_way are accepted.');
  }
  const scope = await callerScope(callerId, true);
  if (isRemotePair(args)) return await manageRemote(callerId, scope, args, 'remove');
  const { from, to, twoWay } = readPair(scope, args);
  const pairs = [{ agentId: from.id, targetId: to.id, label: `${from.name} → ${to.name}` }];
  if (twoWay) pairs.push({ agentId: to.id, targetId: from.id, label: `${to.name} → ${from.name}` });
  const owned = (await readConnections(scope.projectPath)).filter((c) => c.ownerId === callerId);
  if (pairs.some((p) => bindingManager.getBindingsForAgent(p.agentId).some((b) => b.targetId === p.targetId)
    && !owned.some((c) => c.agentId === p.agentId && c.targetId === p.targetId))) {
    throw new ConnectionScopeError('You did not make that connection source. Canvas, user, helper and other agents’ sources cannot be removed here.');
  }
  const { outcomes } = await disconnect(callerId, scope, pairs);
  recordDispatcherControl({ tool: 'disconnect_agents', actorId: callerId, targets: [from.id, to.id], outcome: 'ok' });
  const lines = pairs.map((p, i) => {
    if (outcomes[i] === 'unbound') return `Disconnected ${p.label}.`;
    if (outcomes[i] === 'kept') return `${p.label}: removed the saved connection. ${STAYS_NOTE}`;
    return `${p.label} was not connected.`;
  });
  return text(lines.join('\n'));
}

function readAllow(args: Record<string, unknown>, key: string): string[] | undefined {
  if (args[key] === undefined) return undefined;
  const value = args[key];
  if (!Array.isArray(value) || value.some((t) => typeof t !== 'string' || !CONNECTION_SWITCHES.some((s) => s.tool === t))) {
    throw new McpArgError(`${key} must list connection tools: ${CONNECTION_SWITCHES.map((s) => s.tool).join(', ')}.`);
  }
  return [...new Set(value as string[])];
}

function agentGrantTarget(callerId: string, scope: CallerScope, receiver: DurableAgentConfig): GrantCallTarget {
  const relations: Array<'self' | 'my_helper' | 'connected'> = [];
  if (receiver.id === callerId) relations.push('self');
  if (scope.helperIds.has(receiver.id)) relations.push('my_helper');
  if (bindingManager.getBindingsForAgent(callerId).some((b) => b.targetKind === 'agent' && b.targetId === receiver.id)) relations.push('connected');
  return {
    kind: 'agent', relations, projectPath: scope.otherProjects.get(receiver.id) ?? scope.projectPath,
    isDispatcher: isTrackedDispatcher(receiver.id) || isDispatcherCoordinatorId(receiver.id),
  };
}

function remoteGrantTarget(callerId: string, end: { agentId: string; machineId?: string }): GrantCallTarget {
  const connected = bindingManager.getBindingsForAgent(callerId).some((b) => b.targetKind === 'agent' && b.targetId === bindingTargetOf(end));
  return { kind: 'agent', agentId: bindingTargetOf(end), relations: connected ? ['connected'] : [] };
}

function assertResetGrant(callerId: string, scope: CallerScope, receiver: DurableAgentConfig, allow: readonly string[]): void {
  if (!allow.some((tool) => tool === 'clear_agent' || tool === 'compact_agent')) return;
  if (!holdsGrant(callerId, 'agent.reset', agentGrantTarget(callerId, scope, receiver))) {
    throw new ConnectionScopeError('Turning on clear_agent or compact_agent requires an allowed agent.reset grant on the receiver. Ask the user to grant it first.');
  }
}

async function handleSetConnectionTools(callerId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  let delegatedAudit = false;
  try {
    if (isDispatcherAgent(callerId) && !isRemotePair(args)) {
      const projectPath = getAgentProjectPath(callerId);
      const stored = projectPath ? (await readConnections(projectPath)).filter((c) => c.ownerId === callerId) : [];
      let own = false;
      if (stored.length > 0) {
        const pair = readPair(await callerScope(callerId, true), args);
        own = stored.some((c) => c.agentId === pair.from.id && c.targetId === pair.to.id);
      }
      if (!own) {
        const { twoWay, ...compat } = args;
        if (twoWay !== undefined) compat.two_way = optionalBoolean(args, 'twoWay');
        delegatedAudit = true;
        return text(JSON.stringify(await setConnectionToolsForLink(callerId, compat)));
      }
    }
    const scope = await callerScope(callerId, true);
    if (isRemotePair(args)) return await manageRemote(callerId, scope, args, 'tools');
    const { from, to, twoWay } = readPair(scope, args);
    const allow = readAllow(args, 'allow');
    if (!allow) throw new McpArgError('allow is required');
    const back = readAllow(args, 'allow_back') ?? allow;
    const pairs = [{ from, to, allow }, ...(twoWay ? [{ from: to, to: from, allow: back }] : [])];
    const stored = await readConnections(scope.projectPath);
    const owned = stored.filter((c) => c.ownerId === callerId);
    if (pairs.some((p) => !owned.some((c) => c.agentId === p.from.id && c.targetId === p.to.id && c.targetKind === 'agent'))) {
      throw new ConnectionScopeError('You did not make that connection, so you cannot change its tools.');
    }
    const { bySource, failed } = await collectSourcesByPair();
    if (failed.length > 0) throw new ConnectionScopeError('Connection ownership could not be read. Try again before changing its tools.');
    for (const p of pairs) {
      if ([...bySource].some(([id, keys]) => id !== ORCHESTRATOR_CONNECTION_SOURCE_ID && keys.has(`${p.from.id}\u0000${p.to.id}`))) {
        throw new ConnectionScopeError('Another source also owns that direction. Ask the user to edit its tools in Connections.');
      }
      assertResetGrant(callerId, scope, p.to, p.allow);
    }
    await setConnectionDirections(pairs.map((p) => ({
      from: { agentId: p.from.id }, to: { agentId: p.to.id }, ...localToolsFromAllow(p.allow),
    })), (current) => {
      if (current?.setByAgent !== callerId || current.link || current.cardLink) throw new ConnectionScopeError('The user owns those switches now. Ask them to edit the direction in Connections.');
    }, { agentId: callerId });
    recordDispatcherControl({ tool: 'set_connection_tools', actorId: callerId, targets: [from.id, to.id], outcome: 'ok' });
    return text(JSON.stringify({ connections: pairs.map((p) => ({ from: { agentId: p.from.id }, to: { agentId: p.to.id }, tools: readLocalDirectionTools(p.from.id, p.to.id) })) }));
  } catch (err) {
    // telemetry-exempt: unexpected failures are logged and surfaced by errorResult
    return errorResult('set_connection_tools', callerId, err, delegatedAudit ? undefined : args);
  }
}

/** What a saved direction with another computer says of itself. */
function networkDirection(d: ReturnType<typeof listAllConnectionDirections>[number]) {
  const makers = activeAgentLinks(d);
  return {
    from: d.from, to: d.to, target_kind: 'agent' as const,
    sources: [...(d.link ? ['network-connections'] : []), ...(d.cardLink ? ['connections-card'] : []), ...(makers.length ? ['network-agent-connections'] : [])],
    ...(makers[0] && { made_by_agent: makers[0].agentId, made_by_machine: makers[0].machineId }),
    tools: networkDirectionTools(d.disabledTools),
  };
}

async function handleListConnections(callerId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const scope = await callerScope(callerId, true);
  if (typeof args.agent === 'string' && connectionEnd(args.agent).machineId) {
    const target = connectionEnd(args.agent);
    if (!isNetworkComputer(target.machineId!)) throw new ConnectionScopeError('That computer is not in this Annex Network.');
    const same = (end: typeof target) => end.agentId === target.agentId && end.machineId === target.machineId;
    const directions = listAllConnectionDirections((d) => (same(d.from) || same(d.to)) && (!!d.link || !!d.cardLink || !!activeAgentLinks(d).length));
    const sourcesByPair = await collectSourcesByPair();
    const connections = await Promise.all(directions.map(async (d) => ({
      ...networkDirection(d), may_change: await mayChangeRemote(callerId, scope, d, sourcesByPair),
    })));
    return text(JSON.stringify({ connections, unreadable: sourcesByPair.failed }));
  }
  const agent = args.agent === undefined ? scope.caller : resolveAgent(scope, requireString(args, 'agent'), 'agent');
  const stored = await readConnections(scope.projectPath);
  const owned = stored.filter((c) => c.ownerId === callerId);
  const sourcesByPair = await collectSourcesByPair();
  const { bySource, failed } = sourcesByPair;
  const bindings = bindingManager.getAllBindings().filter((b) => b.agentId === agent.id || (b.targetKind === 'agent' && b.targetId === agent.id));
  const connections = await Promise.all(bindings.map(async (b) => {
    const key = `${b.agentId}\u0000${b.targetId}`;
    const sources = [...bySource].filter(([, keys]) => keys.has(key)).map(([id]) => id);
    const managedEnds = [b.agentId, b.targetId].map((id) => scope.agents.find((a) => a.id === id));
    const creator = stored.find((c) => c.agentId === b.agentId && c.targetId === b.targetId)?.ownerId;
    const from = connectionEnd(b.agentId);
    const to = connectionEnd(b.targetId);
    const direction = b.targetKind === 'agent' ? getConnectionDirection(from, to) : undefined;
    const makers = activeAgentLinks(direction);
    const disabled = direction?.disabledTools ?? b.disabledTools ?? [];
    const tools = from.machineId || to.machineId
      ? networkDirectionTools(disabled)
      : readLocalDirectionTools(b.agentId, b.targetId);
    return {
      from, to, target_kind: b.targetKind, sources,
      ...((creator || makers[0]) && { made_by_agent: creator ?? makers[0].agentId }),
      ...(makers[0] && { made_by_machine: makers[0].machineId }),
      ...(b.targetKind === 'agent' && { tools }),
      may_change: to.machineId ? !!direction && await mayChangeRemote(callerId, scope, direction, sourcesByPair) : b.targetKind === 'agent' && failed.length === 0 && direction?.setByAgent === callerId && !direction.link && !direction.cardLink
        && managedEnds.every((end) => end && holdsGrant(callerId, 'connection.manage', agentGrantTarget(callerId, scope, end)))
        && sources.length === 1 && sources[0] === ORCHESTRATOR_CONNECTION_SOURCE_ID
        && owned.some((c) => c.agentId === b.agentId && c.targetId === b.targetId),
    };
  }));
  // The incoming network direction is held by the remote sender, so it has no local binding.
  for (const d of listAllConnectionDirections((x) => !!x.from.machineId && !x.to.machineId && x.to.agentId === agent.id && (!!x.link || !!x.cardLink || !!activeAgentLinks(x).length))) {
    connections.push({ ...networkDirection(d), may_change: await mayChangeRemote(callerId, scope, d, sourcesByPair) });
  }
  return text(JSON.stringify({ connections, unreadable: failed }));
}

const AGENT_REF = 'An agent name or id: you or one of your helpers.';
const CONNECTION_AGENT_REF = 'Your id, a registered durable agent or Dispatcher id or unique name, or an agentId@machine address in this Annex Network. Requires connection.manage on the named agent.';
const PROJECT_REF = 'A group project name or id: one you created with create_group_project or already belong to.';

/** Register the orchestrator connection tools. */
export function registerConnectionTools(): void {
  const connectionOptions = { group: 'connections' as const };

  registerGroupProjectManagementTools(answered('create_group_project', handleCreateGroupProject, false));

  const helperMembershipOptions: ToolRegistrationOptions = {
    group: 'orchestration', grant: { actions: ['connection.manage'], target: 'agent_arg', from: { args: ['helper'], names: 'self_and_helpers' } },
  };
  const helperMembershipSchema: McpToolDefinition['inputSchema'] = objectSchema({
    group_project: stringField(PROJECT_REF),
    project: stringField('Legacy alias for group_project.'),
    helper: stringField(AGENT_REF),
  }, ['helper']);
  registerGlobalTool('add_to_group_project', {
    description: 'Add you or one of your helpers to a group project. Supply group_project, or its legacy alias project. The membership is saved and comes back when Clubhouse restarts.',
    inputSchema: helperMembershipSchema,
  }, answered('add_to_group_project', (caller, args) => handleAddToGroupProject(caller, args), false), helperMembershipOptions);

  registerGlobalTool('remove_from_group_project', {
    description: 'Exclude you or one of your helpers from a group project. Supply group_project, or its legacy alias project. The group project membership is updated.',
    inputSchema: helperMembershipSchema,
  }, answered('remove_from_group_project', (caller, args) => handleRemoveFromGroupProject(caller, args), false), helperMembershipOptions);

  const membershipGrant = [
    { actions: ['connection.manage'] as const, target: 'agent_arg' as const, strictTargets: true, from: { args: ['agent'], names: 'registered' as const } },
    { actions: ['connection.manage'] as const, target: 'group_project_arg' as const, from: { args: ['project'] } },
  ];
  const membershipSchema = objectSchema({
    project: stringField('Group project name or id.'),
    agent: stringField('A local durable agent or Dispatcher id or unique name.'),
  }, ['project', 'agent']);
  registerGlobalTool('join_group_project', {
    description: 'Add an agent you may manage to a group project you may manage.', inputSchema: membershipSchema,
  }, answered('join_group_project', (caller, args) => handleAddToGroupProject(caller, args, true)), { ...connectionOptions, grant: membershipGrant });
  registerGlobalTool('leave_group_project', {
    description: 'Remove a membership source you made for an agent and group project you may manage.', inputSchema: membershipSchema,
  }, answered('leave_group_project', (caller, args) => handleRemoveFromGroupProject(caller, args, true)), { ...connectionOptions, grant: membershipGrant });

  const pairOptions: ToolRegistrationOptions = {
    ...connectionOptions, grant: { actions: ['connection.manage'], target: 'agent_arg', allowRemote: true, from: { args: ['from', 'to'], names: 'registered' } },
  };
  registerGlobalTool('connect_agents', {
    description:
      'Connect two agents covered by your connection.manage grants. ' +
      'New directions allow status, output, reachability, messages, files and wake; clear and compact stay off. ' +
      'Set twoWay to connect both directions. Each direction is saved and read back; existing switches are kept.',
    inputSchema: objectSchema({
      from: stringField(CONNECTION_AGENT_REF),
      to: stringField(CONNECTION_AGENT_REF),
      twoWay: booleanField('Also connect `to` back to `from`. Default false.'),
      allow: { type: 'array', items: { type: 'string', enum: CONNECTION_SWITCHES.map((s) => s.tool) }, description: 'Optional tools to allow on a new outgoing direction. Reset tools require your agent.reset grant on the receiver.' },
      allow_back: { type: 'array', items: { type: 'string', enum: CONNECTION_SWITCHES.map((s) => s.tool) }, description: 'Optional tools for the reverse direction; defaults to allow when given.' },
    }, ['from', 'to']),
  }, answered('connect_agents', handleConnectAgents), pairOptions);

  registerGlobalTool('disconnect_agents', {
    description:
      'Remove a connection made with connect_agents. Set twoWay to remove both directions. ' +
      'Connections drawn on the canvas, and the connection between you and your helpers, stay.',
    inputSchema: objectSchema({
      from: stringField(CONNECTION_AGENT_REF),
      to: stringField(CONNECTION_AGENT_REF),
      twoWay: booleanField('Also remove `to` → `from`. Default false.'),
      two_way: booleanField('Compatibility spelling of twoWay.'),
    }, ['from', 'to']),
  }, answered('disconnect_agents', handleDisconnectAgents), pairOptions);

  registerGlobalTool('set_connection_tools', {
    description: 'Set one direction of a connection you made. Other sources and directions stay unchanged. Returns saved switches. Reset tools require your agent.reset grant on the receiver. Dispatcher-owned connections keep their existing ownership rules.',
    inputSchema: objectSchema({
      from: stringField(CONNECTION_AGENT_REF),
      to: stringField(CONNECTION_AGENT_REF),
      allow: { type: 'array', items: { type: 'string', enum: CONNECTION_SWITCHES.map((s) => s.tool) } },
      twoWay: booleanField('Also set the reverse direction. Default false.'),
      two_way: booleanField('Compatibility spelling of twoWay for Dispatcher connections.'),
      allow_back: { type: 'array', items: { type: 'string', enum: CONNECTION_SWITCHES.map((s) => s.tool) } },
    }, ['from', 'to', 'allow']),
  }, handleSetConnectionTools, pairOptions);

  registerGlobalTool('list_connections', {
    description: 'View saved connections, sources, switches and whether you may change each direction. Follows connection.manage until connection.read is set. Leave agent out or pass your exact id to view your own without asking by default. Saved choices still apply. Where the default would ask first, skipping that also needs agent.read on yourself to be allowed. Names and addresses keep their existing checks. Changes need connection.manage.',
    inputSchema: objectSchema({ agent: stringField('Leave out or pass your exact own id to read your connections without asking by default; saved choices still apply. Where the default would ask first, skipping that also needs agent.read on yourself to be allowed. Your own name is checked like any other name. Another agent id or unique name, or an agentId@machine network address, needs connection.read (which follows connection.manage until set) on it.') }),
  }, answered('list_connections', handleListConnections, false), { group: 'connectionReads', grant: { actions: ['connection.read'], target: 'agent_arg', allowRemote: true, from: { args: ['agent'], names: 'registered', missing: 'caller' } } });
}
