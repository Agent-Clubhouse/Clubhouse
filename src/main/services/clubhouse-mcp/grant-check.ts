/**
 * The tool grant check (#2968, part of #2921). After the caller and tool group
 * gates, a wire's off switch can refuse the tool before argument resolution.
 * The tool list applies the same off switch and grant rules. A call needs a
 * grant for every action it declares (#2967), on the target the call reaches.
 *
 * Per-handler checks still run after these checks. A helper reaches its
 * orchestrator only to message it (not to read, clear or compact it), and
 * nothing connected to the Dispatcher can reset it.
 *
 * Targets named in a call's arguments (`agent_arg`, `project_arg`) are
 * resolved before the check at call time (arg-targets.ts, #2974), from the
 * arguments each declaration names. One that doesn't resolve is left to the
 * tool, which says it wasn't found. Plugin tools get no new access, and
 * call_wire_tool's inner call is checked as its own tool.
 *
 * Grants are a cooperative guardrail on the Clubhouse MCP, not a sandbox.
 */

import { evaluateGrant, GRANT_REFUSAL_MESSAGES, widerOrSame, type Grant, type GrantAction, type GrantCallTarget, type GrantCaller, type GrantDecision, type GrantRefusal } from '../../../shared/agent-grants';
import { parseAgentAddress, routeOf } from '../../../shared/agent-address';
import { activeAgentLinks, CONNECTION_TOOLS, WAKE_TOOL, type ConnectionDirection } from '../../../shared/connection-grants';
import { defaultGrants } from '../../../shared/default-grants';
import { panelBrowserOwner } from '../../../shared/panel-browser';
import { CROSS_PROJECT_OFF_MESSAGE, fiveLevelOf, ORCHESTRATION_OFF_MESSAGE } from '../../../shared/orchestration-policy';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { getProvider } from '../../orchestrators';
import { agentRegistry } from '../agent-registry';
import { getIdentity as getAnnexIdentity } from '../annex-identity';
import { bindingManager } from './binding-manager';
import { isDispatcherCoordinatorId, isDispatcherAgent, isDispatcherChatAgent, isTrackedDispatcher, isTrackedDispatcherChat } from './dispatcher-gate';
import { isMcpCallerScribe, mcpCallerKind, mcpCallerParent } from './mcp-call-gate';
import { getAgentGrantChanges, listAgentsWithGrantChanges, readAgentGrantChangesForDisplay } from '../agent-grants-store';
import { FEDERATION_MANAGEMENT_TOOLS, FEDERATION_READ_TOOLS, federationCallable } from '../dispatcher-federation-policy';
import { connectionAuthority, localConnectionWakeOn } from '../connection-grants-store';
import { applyGrantChanges, GRANT_MODE_RANK, connectionReadDecision as decideConnectionRead, connectionReadScope, hasConnectionRead as canViewConnections, type ConnectionReadEvidence, type TemplateGrant } from '../../../shared/agent-grant-changes';
import { isCrossProjectEnabled, isOrchestrationEnabled, orchestrationControl } from './orchestration-gate';
import { toolGrantDeclarations, type ToolGrant, type ToolGrantDeclaration, type ToolGrantTarget } from './tool-grants';
import type { ArgTargets } from './arg-targets';
import type { McpBinding } from './types';

/** The refusal a Dispatcher tool returns for any other agent. */
export const DISPATCHER_ONLY_MESSAGE = 'Only the Dispatcher can use this tool.';

/**
 * Whether the agent's CLI keeps the tool list it read at session start (#2603).
 * An agent that isn't tracked gets the listing of a CLI that refreshes.
 */
export function keepsFirstToolList(agentId: string): boolean {
  const orchestrator = agentRegistry.get(agentId)?.orchestrator;
  return !!orchestrator && !!getProvider(orchestrator)?.getCapabilities().ignoresToolListChanged;
}

/**
 * Whether the agent's CLI should be directed straight to `call_wire_tool`
 * instead of per-connection wire tools (`clubhouse__*`, `group__*`), because
 * the CLI does not enable per-connection wire tools (#5887).
 */
export function prefersCallWireTool(agentId: string): boolean {
  const orchestrator = agentRegistry.get(agentId)?.orchestrator;
  if (!orchestrator) return false;
  const caps = getProvider(orchestrator)?.getCapabilities();
  if (caps?.prefersCallWireTool !== undefined) return !!caps.prefersCallWireTool;
  return providerDescriptor(orchestrator)?.prefersCallWireTool === true;
}

/**
 * A tool group gates its tools per agent: they are listed only for agents the
 * group is on for, and callTool refuses them for any other agent, so a client
 * holding a stale tool list can't reach them either.
 * - `orchestration` (#2228): helper and connection tools, on when the agent's
 *   "Let this agent orchestrate" policy is on.
 * - `crossProject` (#2512): tools that reach other projects (list_projects),
 *   on when orchestration and the agent's "Cross-project helpers" are both on.
 * - `dispatcher` (#2536): the Dispatcher's tools, on only for the running
 *   Dispatcher while it is turned on. The Dispatcher controller also opens
 *   `orchestration` and `crossProject` while turned on (#4749); `dispatcherChat`
 *   stays strictly blocked from both groups, whatever its policy says.
 * - `agentConfiguration`: configuration writes for ordinary callers and the
 *   enabled controller, never Dispatcher chat, even with a retained grant.
 * - `dispatcherChat` (#3036): the tools of the Dispatcher's chat, on only for
 *   the running chat while the Dispatcher is turned on. Reading, and handing
 *   work to the Dispatcher; the chat never acts on agents itself.
 * - `fixedToolList` (#2603): the way to a wire added after the session started,
 *   on for agents whose CLI never re-reads its tool list.
 * - `actions` (#2952): the Actions tools, on for every agent that can own an
 *   action: not for quick agents, which end with their task, not for the
 *   Dispatcher while it is turned off, and never for its chat.
 * - `connections` (#3336): connection management for every caller, subject to grants.
 * - `connectionReads`: viewing connections, following management until explicitly set.
 * - `dispatcherConnected` (#3041): tools for agents connected to the
 *   Dispatcher (update_my_card), on while the agent has its wire to the
 *   Dispatcher. Also listed for agents whose CLI keeps its first tool list,
 *   which can't pick the tool up when they connect later; the tool itself
 *   refuses an agent that isn't connected. Never for the Dispatcher's agents.
 * - `scribe` (#4750): a Scribe's own tool, and only a Scribe's.
 *
 * A tool may name several groups; it is available when any of them is on.
 */
export type ToolGroup = 'agentPanel' | 'agentConfiguration' | 'orchestration' | 'crossProject' | 'dispatcher' | 'dispatcherChat' | 'fixedToolList' | 'actions' | 'groupProjects' | 'connections' | 'connectionReads' | 'dispatcherConnected' | 'handoffs' | 'annexPeerFetch' | 'agentDelivery' | 'agentMoveHandoff' | 'scribe';

/**
 * Whether an agent has its wire to the Dispatcher. Set by the agent card tools
 * when they register (the check needs the Dispatcher's id, which this module
 * can't import); until then nobody is connected, so the group fails closed.
 */
let connectedToDispatcher: (agentId: string) => boolean = () => false;

export function setDispatcherConnectionCheck(check: ((agentId: string) => boolean) | null): void {
  connectedToDispatcher = check ?? (() => false);
}

let handoffParticipantCheck: (agentId: string) => boolean = () => false;
export function setHandoffParticipantCheck(check: (agentId: string) => boolean): void {
  handoffParticipantCheck = check;
}

/** One group, or several (any one of them opens the tool). */
export type ToolGroups = ToolGroup | readonly ToolGroup[];

type PassiveDispatcherEvidence = { caller: GrantCaller; grants: Grant[] };
export type CallerEvidence = { caller?: GrantCaller; grants: Grant[] };

interface ToolGroupGate {
  isEnabled: (agentId: string, evidence?: CallerEvidence) => boolean;
  passiveDispatcher?: true | ((agentId: string, evidence: PassiveDispatcherEvidence) => boolean);
  refusal: string;
}

function hasHandoffAccess(agentId: string, grants: Grant[]): boolean {
  return grants.some((grant) => grant.action === 'handoff.offer' || grant.action === 'handoff.accept') || handoffParticipantCheck(agentId);
}

function hasConnectionManageGrant(grants: Grant[]): boolean {
  return grants.some((grant) => grant.action === 'connection.manage');
}

function hasFixedToolListAccess(agentId: string): boolean {
  return keepsFirstToolList(agentId) || prefersCallWireTool(agentId);
}

const toolGroupGates: Record<ToolGroup, ToolGroupGate> = {
  agentPanel: {
    isEnabled: agentId => !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isTrackedDispatcherChat(agentId)),
    refusal: 'This caller does not have an agent panel.',
  },
  agentDelivery: {
    isEnabled: agentId => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId),
    passiveDispatcher: true,
    refusal: 'Dispatcher chat reads delivery status only. Hand delivery changes to the controller.',
  },
  agentMoveHandoff: {
    isEnabled: (agentId) => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId) && mcpCallerKind(agentId) !== 'quick',
    refusal: 'Only durable agents can write a provider-move handoff.',
  },
  orchestration: {
    isEnabled: (agentId) => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId)
      && (isDispatcherAgent(agentId) || (!isTrackedDispatcher(agentId) && isOrchestrationEnabled(agentId))),
    passiveDispatcher: true,
    refusal: ORCHESTRATION_OFF_MESSAGE,
  },
  crossProject: {
    isEnabled: (agentId) => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId)
      && (isDispatcherAgent(agentId) || (!isTrackedDispatcher(agentId) && isCrossProjectEnabled(agentId))),
    passiveDispatcher: true,
    refusal: CROSS_PROJECT_OFF_MESSAGE,
  },
  dispatcher: {
    isEnabled: agentId => !isMcpCallerScribe(agentId) && isDispatcherAgent(agentId),
    passiveDispatcher: true,
    refusal: DISPATCHER_ONLY_MESSAGE,
  },
  agentConfiguration: {
    isEnabled: (agentId) => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isDispatcherAgent(agentId)),
    passiveDispatcher: true,
    refusal: 'Dispatcher chat cannot configure agents. Hand this change to the controller with start_work.',
  },
  annexPeerFetch: {
    isEnabled: (agentId) => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isDispatcherAgent(agentId)),
    passiveDispatcher: true,
    refusal: 'Dispatcher chat reads cached peer reports only. Hand fresh report requests to start_work.',
  },
  dispatcherChat: { isEnabled: agentId => !isMcpCallerScribe(agentId) && isDispatcherChatAgent(agentId), refusal: DISPATCHER_ONLY_MESSAGE },
  actions: {
    isEnabled: (agentId) => !isMcpCallerScribe(agentId) && (isTrackedDispatcher(agentId) ? isDispatcherAgent(agentId) : mcpCallerKind(agentId) !== 'quick'),
    passiveDispatcher: true,
    refusal: 'Actions aren’t available to you: quick agents can’t own actions, and the Dispatcher can’t use them while it is turned off.',
  },
  handoffs: {
    isEnabled: (agentId, evidence) => !isMcpCallerScribe(agentId) && hasHandoffAccess(agentId, evidence?.grants ?? callerGrants(agentId)),
    passiveDispatcher: (agentId, { grants }) => hasHandoffAccess(agentId, grants),
    refusal: 'Handoffs require handoff.offer or handoff.accept permissions, or a retained handoff you participate in.',
  },
  groupProjects: {
    isEnabled: (agentId) => !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isDispatcherAgent(agentId)),
    passiveDispatcher: true,
    refusal: 'Group Project management in Dispatcher chat must be handed off to the controller.',
  },
  connectionReads: {
    isEnabled: (agentId, evidence) => !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isDispatcherAgent(agentId) || isDispatcherChatAgent(agentId)) && hasConnectionRead(agentId, evidence),
    passiveDispatcher: hasConnectionRead,
    refusal: 'Viewing connections needs connection.read or a connection.manage permission it follows.',
  },
  connections: {
    isEnabled: (agentId, evidence) => !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isDispatcherAgent(agentId) || isDispatcherChatAgent(agentId))
      && hasConnectionManageGrant(evidence?.grants ?? callerGrants(agentId)),
    passiveDispatcher: (_agentId, { grants }) => hasConnectionManageGrant(grants),
    refusal: 'Connection management needs a connection.manage grant.',
  },
  dispatcherConnected: {
    isEnabled: (agentId) => !isTrackedDispatcher(agentId) && !isMcpCallerScribe(agentId) && (connectedToDispatcher(agentId) || keepsFirstToolList(agentId)),
    refusal: 'Only agents connected to the Dispatcher can use this tool.',
  },
  scribe: { isEnabled: (agentId) => isMcpCallerScribe(agentId), refusal: 'Only a Scribe can use this tool.' },
  fixedToolList: {
    isEnabled: hasFixedToolListAccess,
    passiveDispatcher: hasFixedToolListAccess,
    refusal: 'Your CLI refreshes its tool list, so call the connection\'s own tools instead.',
  },
};

function groupList(group: ToolGroups): readonly ToolGroup[] {
  return typeof group === 'string' ? [group] : group;
}

/** Passive preflight supplies evidence for the validated Dispatcher before its runtime exists. */
export function toolGroupAllows(agentId: string, group: ToolGroups | undefined, passiveDispatcher?: PassiveDispatcherEvidence, evidence?: CallerEvidence): boolean {
  return !group || groupList(group).some((name) => {
    const gate = toolGroupGates[name];
    if (!passiveDispatcher) return gate.isEnabled(agentId, evidence);
    const preflight = gate?.passiveDispatcher;
    return typeof preflight === 'function' ? preflight(agentId, passiveDispatcher) : preflight === true;
  });
}

/** After a group check refuses a tool, use the first group's refusal message. */
export function toolGroupRefusal(group: ToolGroups): { reason: 'group_off'; message: string } {
  return { reason: 'group_off', message: toolGroupGates[groupList(group)[0]].refusal };
}

/** Groups counted when offering grant abilities for the Dispatcher controller and chat. */
const DISPATCHER_TOOL_GROUPS: ReadonlySet<ToolGroup> = new Set(['agentConfiguration', 'dispatcher', 'dispatcherChat', 'orchestration', 'crossProject', 'actions', 'groupProjects', 'connectionReads', 'handoffs', 'annexPeerFetch', 'agentDelivery', 'agentMoveHandoff']);

export function groupOffersDispatcherActions(group: ToolGroups | undefined): boolean {
  return !group || groupList(group).some((name) => DISPATCHER_TOOL_GROUPS.has(name));
}

/** One action a call needs that is set to Ask first, and where (in the caller's terms). */
export interface AskedAction { action: GrantAction; where: string; requestTarget?: 'remote_dispatcher' }

type WireToolRefusal = { ok: false; reason: 'tool_denied'; message: string; action?: GrantAction };

export type GrantCheck =
  | { ok: true }
  | WireToolRefusal
  | { ok: false; reason: GrantRefusal; message: string; action?: GrantAction; targetKind?: GrantCallTarget['kind'] }
  /** Every action is allowed or Ask first, and at least one asks: the user decides (#2970). */
  | { ok: false; reason: 'ask_first'; message: string; asks: AskedAction[] };

/** Whether a tool is listed: allowed, or one the agent can ask for. */
export function isListable(check: GrantCheck): boolean {
  return check.ok === true || check.reason === 'ask_first';
}

const OK: GrantCheck = { ok: true };

/** A live wire, a saved direction or a group member's record, as far as its switches go. */
type Switched = { disabledTools?: readonly string[] };

/** Whether a connection's switch for a tool is off. No connection has no switch: callers check that first. */
export function connectionToolOff(connection: Switched | undefined, tool: string): boolean {
  return !!connection?.disabledTools?.includes(tool);
}

/** Whether a group's record switches a tool off for one member. */
export function groupMemberToolOff(membership: { disabledTools?: Readonly<Record<string, readonly string[]>> }, member: string, tool: string): boolean {
  return connectionToolOff({ disabledTools: membership.disabledTools?.[member] }, tool);
}

/** Whether a Dispatcher control (sleep or provider) is off. A denied sleep control can't be bypassed by a provider control. */
export function dispatcherControlOff(connection: Switched | undefined, tool: string): boolean {
  return connectionToolOff(connection, tool) || connectionToolOff(connection, 'sleep_agent');
}

/** What the check needs about the call's wire, when it has one. */
export interface GrantCheckWire {
  binding: Pick<McpBinding, 'targetId' | 'targetKind'> & { disabledTools?: readonly string[] };
  /** Supply the suffix when this check needs to apply the wire's switches. */
  toolSuffix?: string;
  /** For a group project wire: the project's metadata, for its admins. */
  groupMetadata?: Record<string, unknown>;
  /** Resolved remote switch state or a main-owned override for a preview or passive Dispatcher admission. */
  wakeOn?: boolean;
}

/** Effective Wake switch state, also used for the tool-list cache key. */
export function connectionWakeOn(agentId: string, binding: GrantCheckWire['binding']): boolean {
  const address = parseAgentAddress(binding.targetId);
  const route = routeOf(address, address.machine ? getAnnexIdentity()?.fingerprint : undefined);
  if (!('machine' in route)) return localConnectionWakeOn(agentId, binding.targetId);
  const direction = connectionAuthority({ agentId }, { agentId: address.agentId, machineId: route.machine });
  // Remote directions express Wake it through disabledTools (D232), with the binding as a fallback.
  return !(direction?.disabledTools ?? binding.disabledTools)?.includes(WAKE_TOOL);
}

function checkConnectionWakeGrant(agentId: string, wire?: GrantCheckWire): WireToolRefusal | undefined {
  if (wire?.toolSuffix !== WAKE_TOOL || wire.binding.targetKind !== 'agent' || isDispatcherAgent(agentId)
    || (wire.wakeOn ?? connectionWakeOn(agentId, wire.binding))) return undefined;
  return { ok: false, reason: 'tool_denied', action: 'agent.wake',
    message: 'wake_agent isn’t turned on for this connection. The user can turn on Wake it in the Connections card.' };
}

function checkDisabledWireToolGrant(wire?: GrantCheckWire): WireToolRefusal | undefined {
  if (!wire || wire.toolSuffix === undefined || !connectionToolOff(wire.binding, wire.toolSuffix)) return undefined;
  return { ok: false, reason: 'tool_denied', message: `${wire.toolSuffix} is turned off on this connection.` };
}

/**
 * The Dispatcher's chat reaches only the Browser tabs of its own panel. A canvas
 * browser or another agent's tab is refused whatever it is granted, `any` included.
 */
function checkChatBrowserTarget(agentId: string, wire?: GrantCheckWire): WireToolRefusal | undefined {
  if (wire?.binding.targetKind !== 'browser' || !isTrackedDispatcherChat(agentId)
    || panelBrowserOwner(wire.binding.targetId) === agentId) return undefined;
  return { ok: false, reason: 'tool_denied', message: 'Dispatcher chat can use only the Browser tabs in its own panel.' };
}

/** Calls check Wake it before disabledTools and before resolving arguments. */
export function checkWireToolGrant(agentId: string, wire?: GrantCheckWire): WireToolRefusal | undefined {
  return checkChatBrowserTarget(agentId, wire) ?? checkConnectionWakeGrant(agentId, wire) ?? checkDisabledWireToolGrant(wire);
}

// ── Tools across computers ─────────────────────────────────────────────────
// annex-agent-calls.ts owns membership, pairing, limits, receipts and transport.
// It passes what it knows here to decide which tool may cross. The controller's
// own tool sets are data in dispatcher-federation-policy.ts.

/** The tools another machine's agent may call here: what a connection carries, and wake (D232). */
export const AGENT_CALL_TOOLS: ReadonlySet<string> = new Set([...CONNECTION_TOOLS.map((t) => t.tool), WAKE_TOOL]);
const CONFIGURATION_READ_TOOLS: ReadonlySet<string> = new Set(['read_agent_config', 'read_settings', 'list_settings']);
const REMOTE_DISPATCHER_NEWS_TOOLS: ReadonlySet<string> = new Set(['send_message', 'send_file']);

/** Setup reads, which never use the input or delivery ledger. */
export function isConfigurationReadTool(tool: string): boolean {
  return CONFIGURATION_READ_TOOLS.has(tool);
}

/** The tools that carry news to another machine's Dispatcher. */
export function isRemoteDispatcherNewsTool(tool: string): boolean {
  return REMOTE_DISPATCHER_NEWS_TOOLS.has(tool);
}

/** An ordinary or news wire to another machine's Dispatcher offers only the news tools. */
export function wireToolEligible(toolSuffix: string, remoteDispatcherNewsWire: boolean): boolean {
  return !remoteDispatcherNewsWire || isRemoteDispatcherNewsTool(toolSuffix);
}

/** What the receiving computer answers a tool it doesn't allow. */
export interface RemoteToolRefusal {
  status: 403;
  error: 'tool_not_allowed' | 'tool_denied' | 'not_connected' | 'dispatcher_off';
  message: string;
}

type RemoteDirection = Pick<ConnectionDirection, 'link' | 'cardLink' | 'agentLinks' | 'disabledTools'>;

function remoteRefusal(error: RemoteToolRefusal['error'], message: string): RemoteToolRefusal {
  return { status: 403, error, message };
}

// The same answer whether or not the agent exists, as for local wires.
const remoteNotConnected = () => remoteRefusal('not_connected', 'That agent is not connected to you on its computer.');

function remoteDirectionConnected(direction: RemoteDirection | undefined): boolean {
  return !!(direction?.link || direction?.cardLink || activeAgentLinks(direction).length);
}

/** Whether a direction still carries a tool, for rechecking a call admitted earlier. */
export function remoteDirectionPermits(direction: RemoteDirection | undefined, tool: string, controllerLink?: () => boolean): boolean {
  return remoteDirectionConnected(direction) && !connectionToolOff(direction, tool)
    && (!controllerLink?.() || federationCallable(tool));
}

/** Refuses a tool sent as an agent call that has its own route, or that a group call can't carry. */
export function checkRemoteToolRoute(tool: string, groupCall: boolean): RemoteToolRefusal | undefined {
  if (tool === 'list_actions') return remoteRefusal('tool_not_allowed', 'Actions inventories require the dedicated read route.');
  if (FEDERATION_READ_TOOLS.has(tool)) return remoteRefusal('tool_not_allowed', 'Dispatcher reads require the dedicated read route.');
  if (groupCall) return FEDERATION_MANAGEMENT_TOOLS.has(tool) ? remoteRefusal('tool_not_allowed', 'Management calls are never group calls.') : undefined;
  // Dispatcher reads include list_projects today; this keeps it off the call route if that changes.
  if (tool === 'list_projects') return remoteRefusal('tool_not_allowed', 'Project catalogs require the dedicated read route.');
  return undefined;
}

/** A setup read needs the connection, or the other computer's verified Dispatcher; its switch applies to both. */
export function checkIncomingConfigurationRead(tool: string, direction: RemoteDirection | undefined, isDispatcher: () => boolean): RemoteToolRefusal | undefined {
  if (!remoteDirectionConnected(direction) && !isDispatcher()) return remoteNotConnected();
  if (connectionToolOff(direction, tool)) return remoteRefusal('tool_denied', 'Configuration reads are off on this connection.');
  return undefined;
}

/** What the receiving computer knows about a call. Each lookup runs only once the checks before it pass. */
export interface IncomingRemoteCall {
  tool: string;
  args: Readonly<Record<string, unknown>>;
  /** Set when the target is this computer's Dispatcher. */
  dispatcher?: { isAvailable: () => boolean };
  direction: () => RemoteDirection | undefined;
  /** Whether the sender reaches the target over its controller connection. */
  controllerLink: () => boolean;
}

/** The target's tools, its availability, the connection and its switches, then the controller's fixed tools. */
export function checkIncomingRemoteTool({ tool, args, dispatcher, ...lookup }: IncomingRemoteCall): RemoteToolRefusal | undefined {
  if (!(dispatcher ? federationCallable(tool) : AGENT_CALL_TOOLS.has(tool))) {
    return remoteRefusal('tool_not_allowed', `${tool} can't be used from another computer for that target.`);
  }
  if (dispatcher && !dispatcher.isAvailable()) {
    return remoteRefusal('dispatcher_off', 'That computer\'s Dispatcher is off. A person turns it on there. Nothing ran.');
  }
  const direction = lookup.direction();
  if (!dispatcher) {
    if (!remoteDirectionConnected(direction)) return remoteNotConnected();
    if (connectionToolOff(direction, tool)) return remoteRefusal('tool_denied', `${tool} is turned off on this connection.`);
    if (tool === WAKE_TOOL && args.message !== undefined && args.message !== null && connectionToolOff(direction, 'send_message')) {
      return remoteRefusal('tool_denied', 'Sending a first prompt is turned off on this connection.');
    }
  }
  const controllerLink = lookup.controllerLink();
  if (controllerLink && !federationCallable(tool)) return remoteRefusal('tool_denied', 'That tool is fixed off on controller connections.');
  if (FEDERATION_MANAGEMENT_TOOLS.has(tool) && (!dispatcher || !controllerLink)) {
    return remoteRefusal('tool_not_allowed', 'Management runs only on this computer\'s Dispatcher, over its controller connection.');
  }
  return undefined;
}

/** The sending computer's refusal of a tool, before anything is sent. */
export function outgoingRemoteToolRefusal(tool: string, controllerLink: boolean): string | undefined {
  if (controllerLink && !federationCallable(tool) && !isConfigurationReadTool(tool)) return 'That tool is fixed off on controller connections.';
  if (!controllerLink && FEDERATION_MANAGEMENT_TOOLS.has(tool)) return 'Management on another computer uses this Dispatcher\'s controller connection to it, which is not set up.';
  return undefined;
}

// ── Callers and targets a tool's own handler refuses ───────────────────────
// Each returns the refusal to show, or undefined. The handler keeps its place in
// its own checks and its error type. `remoteOrigin` is the handler's to work out:
// the modules that know it import this one.

/** request_grant changes the caller's own permissions: only from this computer, never a Scribe or the Dispatcher's chat. */
export function checkGrantRequestCaller(agentId: string, remoteOrigin: boolean): string | undefined {
  if (remoteOrigin) return 'Permission changes cannot be requested from a remote caller or remote management context.';
  if (isMcpCallerScribe(agentId)) return 'Scribes are observe-only and cannot request or change permissions.';
  if (isTrackedDispatcherChat(agentId)) return 'Dispatcher chat cannot request or change permissions.';
  return undefined;
}

const LOCAL_ONLY_REFUSALS = {
  write_helper_closeout: 'Helper closeouts can only be written locally by the helper or its direct parent.',
  write_move_handoff: 'Move handoffs can only be written by the local agent itself.',
  read_move_transcript: 'Move transcripts can only be read by the local agent itself.',
} as const;

/** Tools an agent runs only on its own computer. */
export function checkLocalOnlyTool(tool: keyof typeof LOCAL_ONLY_REFUSALS, remoteOrigin: boolean): string | undefined {
  return remoteOrigin ? LOCAL_ONLY_REFUSALS[tool] : undefined;
}

/** Who can't own or manage Actions: the Dispatcher's agents while it is off (its chat always), and quick agents. */
export function checkActionsCaller(agentId: string): string | undefined {
  if (isDispatcherAgent(agentId)) return undefined;
  if (isTrackedDispatcher(agentId)) return 'The Dispatcher is turned off, so it can’t manage actions.';
  if (mcpCallerKind(agentId) === 'quick') return 'Quick agents can’t own actions, because they end when their task does. Ask the person or the agent that started you to set one up.';
  return undefined;
}

/** Roles that never transfer a helper. */
export function checkHelperTransferCaller(agentId: string): string | undefined {
  if (isTrackedDispatcherChat(agentId)) return 'Dispatcher chat cannot transfer helpers. Hand this to the Dispatcher controller.';
  if (isMcpCallerScribe(agentId)) return 'Scribe agents are observe-only and cannot transfer helpers.';
  if (mcpCallerKind(agentId) === 'quick') return 'Quick agents cannot transfer helpers.';
  return undefined;
}

/** The surfaces the Dispatcher's chat can open in its panel. */
export function checkPaneSurface(agentId: string, surface: string): string | undefined {
  return isTrackedDispatcherChat(agentId) && !['browser', 'artifacts'].includes(surface) ? 'Dispatcher Chat supports only Browser and Artifacts' : undefined;
}

/** delete_agents never takes the caller or the Dispatcher, asleep or awake. */
export function checkDeleteAgentsTarget(callerId: string, targetId: string): string | undefined {
  return targetId === callerId || isDispatcherAgent(targetId) || isTrackedDispatcher(targetId) || isDispatcherCoordinatorId(targetId)
    ? 'Never yourself or the Dispatcher.' : undefined;
}

/** restart_agent and delete_agent never act on the caller. */
export function checkSelfTarget(operation: 'restart' | 'delete', callerId: string, targetId: string): string | undefined {
  return targetId === callerId ? `You can't ${operation} yourself.` : undefined;
}

/** How the wire's target stands to the caller. The caller's orchestrator is its parent, not a connection. */
function boundTarget(agentId: string, wire: GrantCheckWire): GrantCallTarget | null {
  const { binding } = wire;
  switch (binding.targetKind) {
    case 'agent': {
      // Dispatcher wake uses its own grant, as send_message does: a connection's
      // general Wake it grant must not override Dispatcher-specific Ask first or Off.
      const isDispatcher = isDispatcherCoordinatorId(binding.targetId) || isTrackedDispatcher(binding.targetId);
      if (binding.targetId === agentId) return { kind: 'agent', relations: ['self'], isDispatcher };
      if (mcpCallerParent(agentId) === binding.targetId) return { kind: 'agent', relations: ['parent'], isDispatcher };
      return { kind: 'agent', relations: ['connected'], isDispatcher, ...(!isDispatcher && (wire.wakeOn ?? localConnectionWakeOn(agentId, binding.targetId)) && { wakeOn: true }) };
    }
    case 'browser':
      return { kind: 'browser', relations: ['connected'] };
    case 'group-project':
      // Bound is a member. Lead and admin are grants on this group project by id (#3360).
      return { kind: 'group_project', groupRole: 'member', groupProjectId: binding.targetId };
    default:
      // Terminals and plugin targets: no grant action covers them yet.
      return null;
  }
}

/** The target a declaration names, resolved for this call. Null: not checked here (see the file comment). */
function resolveTargets(agentId: string, d: ToolGrantDeclaration, wire: GrantCheckWire | undefined, args: Record<string, unknown>, argTargets?: ArgTargets): GrantCallTarget[] {
  // Only the main-owned pre-check resolver supplies this map. A named member
  // on another computer must retain its concrete address and verified group
  // relation; an empty/unsafe result never turns this declaration into no check.
  if (d.target === 'group_members' && argTargets?.has(d)) {
    const members = argTargets.get(d);
    return members?.length && members.every((target) => target.kind === 'agent' && !!target.agentId
      && target.relations?.includes('group_member') && !target.notGroupMember)
      ? members : [{ kind: 'agent', relations: [], notGroupMember: true }];
  }
  // Named in the arguments: resolved before the check, at call time only (arg-targets.ts).
  if (d.target === 'handoff_peer' || d.target === 'agent_arg' || d.target === 'project_arg' || d.target === 'group_project_arg') return argTargets?.get(d) ?? [];
  const one = resolveTarget(agentId, d.target, wire, args);
  return one ? [one] : [];
}

function resolveTarget(agentId: string, target: ToolGrantTarget, wire: GrantCheckWire | undefined, args: Record<string, unknown>): GrantCallTarget | null {
  switch (target) {
    case 'remote_dispatcher': return { kind: 'agent', remoteDispatcher: true, isDispatcher: true };
    case 'bound': return wire ? boundTarget(agentId, wire) : null;
    // Members of the bound group project: an agent named in the call (target_agent_id) must be a
    // member of it (#2974). Broadcast names none. That the caller leads the group is its own
    // declaration, group_project.lead on the bound group project (#3360).
    case 'group_members': {
      if (!wire) return { kind: 'agent', relations: [] };
      // "all" taps every member, as broadcast does.
      const named = typeof args.target_agent_id === 'string' && args.target_agent_id !== 'all' ? args.target_agent_id : undefined;
      const member = !named || isGroupMember(wire.binding.targetId, named);
      return { kind: 'agent', relations: member ? ['group_member'] : [], ...(!member && { notGroupMember: true }) };
    }
    case 'self': return { kind: 'agent', relations: ['self'] };
    case 'parent': return { kind: 'agent', relations: ['parent'] };
    case 'my_helpers': return { kind: 'agent', relations: ['my_helper'] };
    case 'created_by_me': return { kind: 'agent', relations: ['created_by_me'] };
    case 'all_agents': return { kind: 'agent', relations: [] };
    case 'connected': return { kind: 'agent', relations: ['connected'] };
    case 'app': return { kind: 'app' };
    case 'library': return { kind: 'library' };
    case 'all_projects': return { kind: 'project' };
    case 'action_arg': {
      // Listing passes no arguments: which Action isn't known until the call,
      // which is checked then. Without this an agent couldn't see the tools for
      // its own Actions.
      if (!actionOwnerLookup || args.id === undefined) return null;
      const action = actionOwnerLookup(args);
      const groupAdmin = action?.groupProjectId && isGroupMember(action.groupProjectId, agentId) && decideGrant(agentId, 'group_project.admin', { kind: 'group_project', groupRole: 'member', groupProjectId: action.groupProjectId } as GrantCallTarget).outcome !== 'refuse';
      // An unknown id reads like someone else's: a refusal never says whether it exists.
      return { kind: 'action', actionId: action?.actionId, relations: action?.ownerAgentId === agentId || groupAdmin ? ['self'] : [] };
    }
    case 'action_group_project': {
      const groupProjectId = actionOwnerLookup?.(args)?.groupProjectId;
      return groupProjectId ? { kind: 'group_project', groupRole: isGroupMember(groupProjectId, agentId) ? 'member' : null, groupProjectId } as GrantCallTarget : null;
    }
    case 'handoff_peer':
    case 'agent_arg':
    case 'project_arg':
    case 'group_project_arg':
      return null; // resolveTargets takes these from the call's resolved arguments
  }
}

/** Whether an agent is bound to a group project: its member. */
export function isGroupMember(groupId: string, memberId: string): boolean {
  return bindingManager.getAllBindings().some((b) => b.targetKind === 'group-project' && b.targetId === groupId && b.agentId === memberId);
}

/** Who owns the Action a call names: an agent, or a person (no `ownerAgentId`). Undefined when the id is unknown. */
export type ActionOwnerLookup = (args: Record<string, unknown>) => { actionId: string; ownerAgentId?: string; groupProjectId?: string } | undefined;

let actionOwnerLookup: ActionOwnerLookup | null = null;

/** The Actions module registers how to find an Action's owner from a call's arguments (#2918). */
export function registerActionOwnerLookup(lookup: ActionOwnerLookup | null): void {
  actionOwnerLookup = lookup;
}

/** Where a refused call was aimed, in the caller's terms. Never says whether a target exists. */
export function whereText(target: GrantCallTarget): string {
  if (target.remoteDispatcher) return "another machine's Dispatcher";
  const rel = target.relations ?? [];
  if (target.isDispatcher && rel.includes('connected')) return 'the Dispatcher';
  if (rel.includes('parent')) return 'your orchestrator';
  if (rel.includes('my_helper')) return 'your helpers';
  if (rel.includes('created_by_me')) return 'the agent created by this call';
  if (rel.includes('connected')) return target.kind === 'browser' ? 'a canvas browser you are connected to' : 'an agent you are connected to';
  if (rel.includes('group_member')) return 'members of this group project';
  if (target.notGroupMember) return 'an agent that is not a member of this group project';
  if (target.kind === 'action') return rel.includes('self') ? 'your own Action' : 'an Action you don\'t own';
  if (rel.includes('self')) return 'yourself';
  switch (target.kind) {
    case 'group_project': return 'this group project';
    case 'project': return 'projects';
    case 'library': return 'the parts and templates library';
    case 'app': return 'the app';
    case 'agent': return 'that agent';
    default: return 'this target';
  }
}

/**
 * The refusal an agent gets: which permission it lacks, on what, and what to
 * do. Only the user grants Clubhouse permissions, and an agent can't give
 * itself one, so it says to ask the user.
 */
function refusalMessage(reason: GrantRefusal, action: string, target: GrantCallTarget): string {
  if (reason !== 'no_grant') return GRANT_REFUSAL_MESSAGES[reason];
  if (target.remoteDispatcher) return `You don't have the Clubhouse permission ${action} on another machine's Dispatcher. Request the exact grant with request_grant: action="${action}", target="remote_dispatcher", and your reason. Only the user can allow it.`;
  const where = whereText(target);
  const hint = (target.relations ?? []).includes('parent') ? ' To report to your orchestrator, use message_parent.'
    // Starting a helper in another project is what Cross-project helpers turns on (#2974).
    : action === 'agent.create' && target.kind === 'project' ? ` ${CROSS_PROJECT_OFF_MESSAGE} Starting helpers in other projects needs Cross-project helpers on, in your Helpers settings.`
      : '';
  return `You don't have the Clubhouse permission ${action} on ${where}.${hint} Only the user can grant it; ask them if you need it.`;
}

/**
 * The caller as the check sees it, with its running Access level for fixed
 * rule 2 ("no granting more than you hold"). Unknown reads as Ask first. The
 * Access a call would set is compared where the tool decides it, in
 * access-ceiling.ts (D126): creating an agent, a template push, a helper start.
 */
function callerOf(agentId: string): GrantCaller {
  const registration = agentRegistry.get(agentId);
  return {
    kind: 'agent', agentId, projectPath: registration?.projectPath,
    ...(registration?.launchAccess && { access: fiveLevelOf(registration.launchAccess) }),
  };
}

const isBrowserGrant = (g: { action: GrantAction }) => g.action === 'browser.read' || g.action === 'browser.act';

/**
 * The chat's Browser grants. The Dispatcher is one identity over two agents
 * (#3036) and its permissions page saves under the controller's id, so the two
 * Browser rows there decide for the chat too: Allow, Ask first or Off. Which
 * tabs they reach is checkChatBrowserTarget's to say. None while the
 * Dispatcher is turned off.
 */
function dispatcherChatBrowserGrants(agentId: string): Grant[] {
  if (!isDispatcherChatAgent(agentId)) return [];
  // The controller may be asleep, so it's found by id among saved changes. Not there: it has only its defaults.
  const controllerId = listAgentsWithGrantChanges().find(isDispatcherCoordinatorId);
  const facts = { dispatcher: true, helper: false, orchestrates: true, crossProject: true };
  return applyGrantChanges(defaultGrants(facts), controllerId === undefined ? undefined : getAgentGrantChanges(controllerId))
    .filter(isBrowserGrant);
}

/** A running agent's grants: its defaults, from what the gates know about it, with a person's changes (#2971). */
export function callerGrants(agentId: string, authenticatedDispatcherRead: boolean | 'agent.read' | 'agent.observe' = false): Grant[] {
  const tracked = isTrackedDispatcher(agentId);
  const dispatcher = isDispatcherAgent(agentId);
  const dispatcherChat = isTrackedDispatcherChat(agentId);
  const scribe = !tracked && isMcpCallerScribe(agentId);
  const facts = {
    dispatcher,
    dispatcherChat,
    ...(scribe && { scribe: true }),
    dispatcherConnected: !scribe && bindingManager.getBindingsForAgent(agentId).some((b) => b.targetKind === 'agent' && (isDispatcherCoordinatorId(b.targetId) || isTrackedDispatcher(b.targetId) && !isTrackedDispatcherChat(b.targetId))),
    helper: mcpCallerParent(agentId) !== undefined,
    orchestrates: dispatcher || (!tracked && !scribe && isOrchestrationEnabled(agentId)),
    crossProject: dispatcher || (!tracked && !scribe && isCrossProjectEnabled(agentId)),
    control: orchestrationControl(agentId),
  };
  const extraAction = authenticatedDispatcherRead === true ? 'agent.read' : authenticatedDispatcherRead || undefined;
  const grants = applyGrantChanges(
    defaultGrants(facts).concat(extraAction && !scribe ? [{ action: extraAction, target: { kind: 'any' }, mode: 'allow', source: 'structural' }] : []),
    getAgentGrantChanges(agentId),
    facts,
  );
  // The controller's rows alone decide: nothing saved under the chat's own id can widen them.
  return dispatcherChat ? grants.filter((g) => !isBrowserGrant(g)).concat(dispatcherChatBrowserGrants(agentId)) : grants;
}

function hasAnyAgentSource(args: Record<string, unknown>): boolean {
  const isAny = (source: unknown) => !!source && typeof source === 'object' && 'kind' in source && source.kind === 'any';
  const trigger = args.trigger;
  return isAny(args.source) || (!!trigger && typeof trigger === 'object' && 'source' in trigger && isAny(trigger.source));
}

/**
 * Whether `agentId` may make this call. `args` decides which conditional
 * declarations apply; a listing passes none, so it checks what every call
 * needs. A tool registered without a declaration (tests only; real tools
 * can't) is let through. `originalArgs` is the main-owned input before address
 * localization; without it the own-read exception never applies.
 */
export function checkToolGrant(agentId: string, grant: ToolGrant | undefined, args: Record<string, unknown>, wire?: GrantCheckWire, argTargets?: ArgTargets, listing = false, originalArgs?: Readonly<Record<string, unknown>>): GrantCheck {
  return checkToolGrantWithEvidence(agentId, grant, args, undefined, wire, argTargets, listing, originalArgs);
}

function resolveEvidence(agentId: string, evidence?: CallerEvidence): { caller: GrantCaller; grants: Grant[] } {
  if (!evidence) return { caller: callerOf(agentId), grants: callerGrants(agentId) };
  return { caller: (evidence.caller ??= callerOf(agentId)), grants: evidence.grants };
}

/** Shared viewing rule with the same saved evidence as the baseline own-read exception. */
export function connectionReadEvidence(agentId: string, evidence?: CallerEvidence) {
  const current = resolveEvidence(agentId, evidence);
  const saved = readAgentGrantChangesForDisplay(agentId);
  return { ...current, saved: saved.state === 'ok' ? saved.value : getAgentGrantChanges(agentId), verified: saved.state === 'ok',
    dispatcher: isDispatcherAgent(agentId), scribe: isMcpCallerScribe(agentId) };
}

export function hasConnectionRead(agentId: string, evidence?: CallerEvidence): boolean {
  return canViewConnections(connectionReadEvidence(agentId, evidence));
}

/** The same evaluator with main-owned caller evidence, for passive admission before a runtime exists. */
export function checkToolGrantWithEvidence(agentId: string, grant: ToolGrant | undefined, args: Record<string, unknown>, evidence: CallerEvidence | undefined, wire?: GrantCheckWire, argTargets?: ArgTargets, listing = false, originalArgs?: Readonly<Record<string, unknown>>): GrantCheck {
  const wireRefusal = listing ? checkChatBrowserTarget(agentId, wire) ?? checkDisabledWireToolGrant(wire) : checkWireToolGrant(agentId, wire);
  if (wireRefusal) return wireRefusal;
  const currentEvidence = resolveEvidence(agentId, evidence);
  const check = checkDeclaredToolGrant(agentId, grant, args, currentEvidence, wire, argTargets, listing, originalArgs);
  // The list checks Wake it once the wire and grants leave the tool eligible.
  return listing && isListable(check) ? checkConnectionWakeGrant(agentId, wire) ?? check : check;
}

function checkDeclaredToolGrant(agentId: string, grant: ToolGrant | undefined, args: Record<string, unknown>, currentEvidence: { caller: GrantCaller; grants: Grant[] }, wire: GrantCheckWire | undefined, argTargets: ArgTargets | undefined, listing: boolean, originalArgs?: Readonly<Record<string, unknown>>): GrantCheck {
  if (!grant) return OK;
  const declarations = toolGrantDeclarations(grant)
    .filter((d) => (!d.ifArgs || d.ifArgs.some((a) => args[a] !== undefined && args[a] !== null))
      && (!d.ifTrue || d.ifTrue.some((a) => args[a] === true)))
    .filter((d) => !d.ifAnyAgentSource || hasAnyAgentSource(args));
  if (declarations.length === 0) return OK;
  const { caller, grants } = currentEvidence;
  // A refusal wins over an ask: there's no point asking the user for a call that would fail anyway.
  const asks: AskedAction[] = [];
  for (const d of declarations) {
    if (listing && d.actions.includes('project.link')) {
      const matching = grants.filter((g) => g.action === 'project.link');
      if (!matching.length) return { ok: false, reason: 'no_grant', message: GRANT_REFUSAL_MESSAGES.no_grant, action: 'project.link', targetKind: 'project' };
      if (!matching.some((g) => g.mode === 'allow')) asks.push({ action: 'project.link', where: 'projects' });
      continue;
    }
    if (d.actions.includes('project.link') && argTargets?.has(d)
      && !argTargets.get(d)?.every((target) => 'projectLinkId' in target)) {
      return { ok: false, reason: 'no_grant', message: 'A project is unknown, unavailable or not paired. Use list_project_links for valid ids.', action: 'project.link', targetKind: 'project' };
    }
    if (d.target === 'handoff_peer' && listing) {
      // Listing: any target covered by this action makes the tool useful. The
      // actual peer is resolved and checked before an execution or an Ask-first request.
      for (const action of d.actions) {
        const matching = grants.filter((g) => g.action === action);
        if (!matching.length) return { ok: false, reason: 'no_grant', message: GRANT_REFUSAL_MESSAGES.no_grant, action, targetKind: 'agent' };
        if (!matching.some((g) => g.mode === 'allow')) asks.push({ action, where: 'a handoff participant' });
      }
      continue;
    }
    if (d.target === 'handoff_peer' && !argTargets?.get(d)?.length) {
      return { ok: false, reason: 'no_grant', message: 'This handoff target or metadata is unavailable or unsafe.' };
    }
    for (const target of resolveTargets(agentId, d, wire, args, argTargets)) {
      if (d.target === 'group_members' && argTargets?.has(d) && target.notGroupMember) {
        return { ok: false, reason: 'no_grant', message: 'The selected group member is unavailable or is not a current member.', action: d.actions[0], targetKind: 'agent' };
      }
      if ((d.target === 'action_group_project' || d.requiresGroupMembership) && target.groupRole !== 'member') {
        return { ok: false, reason: 'no_grant', message: 'You must be a current member of this group project to manage its Actions.', action: 'group_project.admin', targetKind: 'group_project' };
      }
      for (const action of d.actions) {
        const decision = action === 'connection.read' ? decideConnectionRead(connectionReadEvidence(agentId, currentEvidence), target, originalArgs).decision : evaluateGrant({ caller, action, target }, grants);
        if (decision.outcome === 'refuse') return { ok: false, reason: decision.reason, message: refusalMessage(decision.reason, action, target), action, targetKind: target.kind };
        if (decision.outcome === 'ask' && !d.askHandledByTool) asks.push({ action, where: whereText(target), ...(target.remoteDispatcher && { requestTarget: 'remote_dispatcher' as const }) });
      }
    }
  }
  if (asks.length > 0) {
    return { ok: false, reason: 'ask_first', asks, message: 'This call needs the user\'s approval first.' };
  }
  return OK;
}

/**
 * Whether a running agent holds a grant for this action on this target, as a
 * call would be checked. For work Clubhouse does on an agent's behalf outside
 * a tool call: routing a helper's question to its orchestrator, or polling a
 * group project's board.
 */
export function holdsGrant(agentId: string, action: GrantAction, target: GrantCallTarget): boolean {
  return decideGrant(agentId, action, target).outcome === 'allow';
}

/**
 * As holdsGrant, with the whole decision. authenticatedDispatcherRead is a
 * main-verified federation identity used for read-only agent setup and controller-chat reads. The host's
 * saved grant changes apply over that identity's read ANY default.
 */
export function decideGrant(agentId: string, action: GrantAction, target: GrantCallTarget, authenticatedDispatcherRead = false): GrantDecision {
  const extra = authenticatedDispatcherRead && (action === 'agent.read' || action === 'agent.observe') ? action : false;
  const evidence = { caller: callerOf(agentId), grants: callerGrants(agentId, extra) };
  return action === 'connection.read' ? decideConnectionRead(connectionReadEvidence(agentId, evidence), target).decision : evaluateGrant({ ...evidence, action, target }, evidence.grants);
}

/**
 * Permissions as an agent may pass them on, through a helper template or a
 * template it creates an agent from (#2971): never more than it holds (fixed
 * rule 2). Each entry is capped, not dropped, since dropping one would leave
 * the new agent at its default, which can be more: Allow becomes Ask first
 * where the holder only has Ask first, and Off where it has neither; Off always
 * passes. Passing on management also passes on viewing, so it is capped by both.
 * `elsewhere`: the new agent is in another project, so its own project
 * counts as one the holder needs on any project.
 */
export function capToHolder(
  holderId: string,
  grants: readonly TemplateGrant[],
  options: { elsewhere?: boolean } = {},
): TemplateGrant[] {
  const held = callerGrants(holderId);
  return capToHeld(held, () => connectionReadEvidence(holderId, { caller: callerOf(holderId), grants: held }), grants, options);
}

/** capToHolder for a holder whose grants were read already, such as an agent that isn't running. `evidenceOf`: what its viewing is decided from. */
export function capToHeld(
  held: readonly Grant[],
  evidenceOf: () => ConnectionReadEvidence,
  grants: readonly TemplateGrant[],
  options: { elsewhere?: boolean } = {},
): TemplateGrant[] {
  const targetOf = (g: { target: Grant['target'] }) => options.elsewhere && g.target.kind === 'project' && g.target.project === 'own' ? { kind: 'project' as const, project: 'any' as const } : g.target;
  let evidence: ConnectionReadEvidence | undefined;
  const viewOn = (target: Grant['target']) => {
    evidence ??= evidenceOf();
    return connectionReadScope(evidence, target);
  };
  const capped = grants.map((g) => {
    if (g.mode === 'off' || g.mode === null) return g;
    const target = targetOf(g);
    let best = g.action === 'connection.read' ? viewOn(target) : held
      .filter((h) => h.action === g.action && widerOrSame(h.target, target))
      .reduce<'off' | 'ask' | 'allow'>((m, h) => (GRANT_MODE_RANK[h.mode] > GRANT_MODE_RANK[m] ? h.mode : m), 'off');
    // Never propagate self-permission auto-apply (`grant.self.write = allow`) to created or templated agents (#5889).
    if (g.action === 'grant.self.write' && best === 'allow') best = 'ask';
    return GRANT_MODE_RANK[best] >= GRANT_MODE_RANK[g.mode] ? g : { ...g, mode: best };
  });
  const views = capped.filter(g => g.action === 'connection.read' && g.mode !== null);
  return capped.map(g => {
    if (g.action !== 'connection.manage' || g.mode === 'off' || g.mode === null
      || views.some(v => widerOrSame(v.target, g.target))) return g;
    const view = viewOn(targetOf(g));
    return GRANT_MODE_RANK[view] < GRANT_MODE_RANK[g.mode] ? { ...g, mode: view } : g;
  });
}
