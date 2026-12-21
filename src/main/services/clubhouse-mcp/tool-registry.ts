import { withLocalCausalCall } from '../dispatcher-federation-local-work';
import { isInstallationTool } from '../mcp-installations/review';
/**
 * Tool Registry — manages tool definitions and generates scoped tool lists
 * based on an agent's current bindings.
 */

import { randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { assertRemoteManagementAuthority } from '../remote-management-authority';
import { withSettingsSurface } from '../settings-audit';
import type { McpToolAnnotations, McpToolDefinition, McpToolResult, McpBinding, BindingTargetKind, ConnectionToolCatalog } from './types';
import { isToolGrantPassThrough, toolGrantDeclarations, type ToolGrant } from './tool-grants';
import type { GrantAction } from '../../../shared/agent-grants';
import type { GrantToolMap } from '../../../shared/agent-grant-changes';
import { bindingManager } from './binding-manager';
import { buildToolKey } from './binding-tool-key';
import { agentRegistry } from '../agent-registry';
import { groupProjectRegistry } from '../group-project-registry';
import { deniedGroupProjectTools } from '../../../shared/group-project-admin';
import { appLog } from '../log-service';
import { isCrossProjectEnabled, isOrchestrationEnabled, onOrchestrationGateChange } from './orchestration-gate';
import { dispatcherGateVersion, isDispatcherAgent, isDispatcherChatAgent, isTrackedDispatcher, isTrackedDispatcherChat } from './dispatcher-gate';
import { isMcpCallerScribe, mcpCallAccess, mcpCallerKind } from './mcp-call-gate';
import { CROSS_PROJECT_OFF_MESSAGE, MCP_CALLER_UNKNOWN_MESSAGE, ORCHESTRATION_OFF_MESSAGE } from '../../../shared/orchestration-policy';
import { callerGrants, hasConnectionRead, checkToolGrant, checkToolGrantWithEvidence, isListable, type GrantCheck, type GrantCheckWire } from './grant-check';
import { askFirst, type AskFirstRefusal } from './ask-first';
import { callKey, callApprovalVersion, type ConsumedCallApproval } from '../grant-requests';
import { resolveArgTargets, resolveGroupProjectArgs, type ArgTargets } from './arg-targets';
import { recordGrantDecision } from '../grant-telemetry';
import { recordDispatcherControl } from '../../telemetry/dispatcher-telemetry';
import { CONNECTION_TOOLS, WAKE_TOOL } from '../../../shared/connection-grants';
import { connectionAuthority, localConnectionWakeOn } from '../connection-grants-store';
import { localizeAgentArgs } from './agent-addresses';
import { forwardAgentCall, forwardDispatcherRead, forwardGroupAgentCall, groupCallFollowUpRefusal, forwardWakeAgentCall, wakeCallFollowUpRefusal, remoteMachineOf } from '../annex-agent-calls';
import { FEDERATION_MANAGEMENT_TOOLS, FEDERATION_READ_TOOLS, federationDirection } from '../dispatcher-federation-policy';
import { getProvider } from '../../orchestrators';
import { ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import { formatAgentAddress, parseAgentAddress } from '../../../shared/agent-address';
import { remoteFederationController } from '../dispatcher-federation';
import { getDispatcherPresence } from '../dispatcher-presence';
import { canonical } from '../../../shared/canonical';
import { getAgentGrantRevision } from '../agent-grants-store';
import { captureGroupCallRegistration, resetGroupCallRegistrationsForTesting } from '../group-call-registration';
import { heldMessageApprovalFactory } from '../held-message-approval';
import { effectiveAgentGrants } from '../agent-grants-service';
import { getIdentity as getAnnexIdentity } from '../annex-identity';

/** The refusal a Dispatcher tool returns for any other agent. */
export const DISPATCHER_ONLY_MESSAGE = 'Only the Dispatcher can use this tool.';
import type { McpRefusalReason } from '../../telemetry/agent-signals';

const approvedCall = new AsyncLocalStorage<{ key: string; approval?: ConsumedCallApproval }>();

export function approvedClosePreview(preview: unknown): boolean {
  return approvedCall.getStore()?.approval?.scope.context.endsWith(JSON.stringify(preview)) === true;
}

/** Main-only local context, not a durable or forwardable authorization token. */
export function grantApprovalContext(agentId: string, toolName: string, args: Record<string, unknown>, grant: ToolGrant | undefined, targets: ArgTargets, wire?: GrantCheckWire): string {
  const caller = agentRegistry.get(agentId);
  return callKey(agentId, toolName, {
    args,
    caller: { projectPath: caller?.projectPath, orchestrator: caller?.orchestrator, runtime: caller?.runtime, access: caller?.launchAccess },
    policy: callerGrants(agentId), declarations: grant,
    targets: [...targets].map(([declaration, resolved]) => ({ declaration, resolved })),
    wire: wire && { targetId: wire.binding.targetId, targetKind: wire.binding.targetKind, metadata: wire.groupMetadata },
  });
}

/** A fresh refusal always wins; only this exact call's consumed user approval can cover Ask first. */
export function callGrantIsApproved(agentId: string, toolName: string, args: Record<string, unknown>, check: GrantCheck, context?: string): boolean {
  if (check.ok === true) return true;
  const current = approvedCall.getStore();
  const approval = current?.approval;
  return check.reason === 'ask_first' && current?.key === callKey(agentId, toolName, args)
    && !!context && approval?.scope.context === context
    && check.asks.every((ask) => approval.scope.asks.some((approved) => approved.action === ask.action && approved.where === ask.where));
}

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
  return orchestrator === ANTIGRAVITY_PROVIDER_ID;
}

/** Check if a value matches a JSON Schema type (handles array vs object correctly). */
function matchesJsonSchemaType(value: unknown, schemaType: string): boolean {
  if (schemaType === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (schemaType === 'array') return Array.isArray(value);
  if (schemaType === 'object') return typeof value === 'object' && !Array.isArray(value) && value !== null;
  return typeof value === schemaType;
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
 *
 * A tool may name several groups; it is available when any of them is on.
 */
export type ToolGroup = 'agentPanel' | 'agentConfiguration' | 'orchestration' | 'crossProject' | 'dispatcher' | 'dispatcherChat' | 'fixedToolList' | 'actions' | 'groupProjects' | 'connections' | 'connectionReads' | 'dispatcherConnected' | 'handoffs' | 'annexPeerFetch' | 'agentDelivery' | 'agentMoveHandoff';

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
export function setHandoffParticipantCheck(check: (agentId: string) => boolean): void { handoffParticipantCheck = check; invalidateToolListCache(); }

/** One group, or several (any one of them opens the tool). */
export type ToolGroups = ToolGroup | readonly ToolGroup[];

interface ToolGroupGate {
  isEnabled: (agentId: string) => boolean;
  refusal: string;
}

const toolGroupGates: Record<ToolGroup, ToolGroupGate> = {
  agentPanel: {
    isEnabled: agentId => !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isTrackedDispatcherChat(agentId)),
    refusal: 'This caller does not have an agent panel.',
  },
  agentDelivery: {
    isEnabled: agentId => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId),
    refusal: 'Dispatcher chat reads delivery status only. Hand delivery changes to the controller.',
  },
  agentMoveHandoff: {
    isEnabled: (agentId) => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId) && mcpCallerKind(agentId) !== 'quick',
    refusal: 'Only durable agents can write a provider-move handoff.',
  },
  orchestration: {
    isEnabled: (agentId) => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId)
      && (isDispatcherAgent(agentId) || (!isTrackedDispatcher(agentId) && isOrchestrationEnabled(agentId))),
    refusal: ORCHESTRATION_OFF_MESSAGE,
  },
  crossProject: {
    isEnabled: (agentId) => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId)
      && (isDispatcherAgent(agentId) || (!isTrackedDispatcher(agentId) && isCrossProjectEnabled(agentId))),
    refusal: CROSS_PROJECT_OFF_MESSAGE,
  },
  dispatcher: { isEnabled: agentId => !isMcpCallerScribe(agentId) && isDispatcherAgent(agentId), refusal: DISPATCHER_ONLY_MESSAGE },
  agentConfiguration: {
    isEnabled: (agentId) => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isDispatcherAgent(agentId)),
    refusal: 'Dispatcher chat cannot configure agents. Hand this change to the controller with start_work.',
  },
  annexPeerFetch: {
    isEnabled: (agentId) => !isTrackedDispatcherChat(agentId) && !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isDispatcherAgent(agentId)),
    refusal: 'Dispatcher chat reads cached peer reports only. Hand fresh report requests to start_work.',
  },
  dispatcherChat: { isEnabled: agentId => !isMcpCallerScribe(agentId) && isDispatcherChatAgent(agentId), refusal: DISPATCHER_ONLY_MESSAGE },
  actions: {
    isEnabled: (agentId) => !isMcpCallerScribe(agentId) && (isTrackedDispatcher(agentId) ? isDispatcherAgent(agentId) : mcpCallerKind(agentId) !== 'quick'),
    refusal: 'Actions aren’t available to you: quick agents can’t own actions, and the Dispatcher can’t use them while it is turned off.',
  },
  handoffs: {
    isEnabled: (agentId) => !isMcpCallerScribe(agentId) && (callerGrants(agentId).some((grant) => grant.action === 'handoff.offer' || grant.action === 'handoff.accept') || handoffParticipantCheck(agentId)),
    refusal: 'Handoffs require handoff.offer or handoff.accept permissions, or a retained handoff you participate in.',
  },
  groupProjects: {
    isEnabled: (agentId) => !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isDispatcherAgent(agentId)),
    refusal: 'Group Project management in Dispatcher chat must be handed off to the controller.',
  },
  connectionReads: {
    isEnabled: (agentId) => !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isDispatcherAgent(agentId) || isDispatcherChatAgent(agentId)) && hasConnectionRead(agentId),
    refusal: 'Viewing connections needs connection.read or a connection.manage permission it follows.',
  },
  connections: {
    isEnabled: (agentId) => !isMcpCallerScribe(agentId) && (!isTrackedDispatcher(agentId) || isDispatcherAgent(agentId) || isDispatcherChatAgent(agentId))
      && callerGrants(agentId).some((grant) => grant.action === 'connection.manage'),
    refusal: 'Connection management needs a connection.manage grant.',
  },
  dispatcherConnected: {
    isEnabled: (agentId) => !isTrackedDispatcher(agentId) && !isMcpCallerScribe(agentId) && (connectedToDispatcher(agentId) || keepsFirstToolList(agentId)),
    refusal: 'Only agents connected to the Dispatcher can use this tool.',
  },
  fixedToolList: {
    isEnabled: (agentId) => keepsFirstToolList(agentId) || prefersCallWireTool(agentId),
    refusal: 'Your CLI refreshes its tool list, so call the connection\'s own tools instead.',
  },
};

function groupList(group: ToolGroups): readonly ToolGroup[] {
  return typeof group === 'string' ? [group] : group;
}

/** Whether a tool in `group` (or in no group) is available to an agent. */
function groupAllows(group: ToolGroups | undefined, agentId: string): boolean {
  return !group || groupList(group).some((g) => toolGroupGates[g].isEnabled(agentId));
}

/**
 * Results the registry refused before any handler ran, and why (#2308). Kept
 * beside the result rather than on it, so the reason never reaches the client.
 */
const refusals = new WeakMap<McpToolResult, McpRefusalReason>();

function refuse(reason: McpRefusalReason, text: string): McpToolResult {
  const result: McpToolResult = { content: [{ type: 'text', text }], isError: true };
  refusals.set(result, reason);
  return result;
}

/** Why `callTool` refused this result, or undefined when a handler produced it. */
export function refusalReasonOf(result: McpToolResult): McpRefusalReason | undefined {
  return refusals.get(result);
}

function groupRefusal(group: ToolGroups): McpToolResult {
  return refuse('group_off', toolGroupGates[groupList(group)[0]].refusal);
}

export interface ToolRegistrationOptions {
  /**
   * The grant actions a call needs and where its target comes from (#2967).
   * Required: a tool can't be registered without one. Declarations only for
   * now: nothing allows or refuses a call by it yet.
   */
  grant: ToolGrant;
  /** Gate the tool behind a tool group, or several. */
  group?: ToolGroups;
  /** Synchronous refusal only; it cannot grant or bypass ordinary authorization. Global tools only. */
  preGrantRefusal?: (args: Record<string, unknown>, caller: string) => AskFirstRefusal | undefined;
}

const INTERNAL_READ: Readonly<McpToolAnnotations> = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const INTERNAL_WRITE: Readonly<McpToolAnnotations> = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const INTERNAL_DESTRUCTIVE: Readonly<McpToolAnnotations> = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const OPEN_READ: Readonly<McpToolAnnotations> = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const OPEN_WRITE: Readonly<McpToolAnnotations> = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const OPEN_DESTRUCTIVE: Readonly<McpToolAnnotations> = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

/**
 * Explicit effects, not grant actions or name heuristics. The inventory test
 * registers the startup catalog so an added tool needs an annotation review.
 * Mixed tools describe their most capable call, not just their preview path.
 */
const TOOL_ANNOTATIONS: Partial<Record<'global' | BindingTargetKind, Readonly<Record<string, Readonly<McpToolAnnotations>>>>> = {
  agent: {
    change_provider: INTERNAL_WRITE,
    check_connectivity: INTERNAL_READ,
    clear_agent: INTERNAL_DESTRUCTIVE,
    compact_agent: INTERNAL_DESTRUCTIVE,
    get_status: INTERNAL_READ,
    hand_off_request: INTERNAL_WRITE,
    preview_provider: INTERNAL_READ,
    read_output: INTERNAL_READ,
    send_file: INTERNAL_WRITE,
    send_message: INTERNAL_WRITE,
    sleep_agent: INTERNAL_DESTRUCTIVE,
    wake_agent: INTERNAL_WRITE,
  },
  browser: {
    click: OPEN_DESTRUCTIVE,
    evaluate: OPEN_DESTRUCTIVE,
    get_accessibility_tree: OPEN_READ,
    get_console: OPEN_READ,
    get_page_content: OPEN_READ,
    navigate: OPEN_DESTRUCTIVE,
    screenshot: OPEN_READ,
    type: OPEN_DESTRUCTIVE,
  },
  'group-project': {
    clear_agent: INTERNAL_DESTRUCTIVE,
    clear_topic: INTERNAL_DESTRUCTIVE,
    compact_agent: INTERNAL_DESTRUCTIVE,
    delete_messages: INTERNAL_DESTRUCTIVE,
    get_project_info: INTERNAL_READ,
    list_members: INTERNAL_READ,
    post_bulletin: INTERNAL_WRITE,
    read_bulletin: INTERNAL_READ,
    read_message: INTERNAL_READ,
    read_topic: INTERNAL_READ,
    set_project_info: INTERNAL_WRITE,
    sleep_agent: INTERNAL_DESTRUCTIVE,
    subscribe_topic: INTERNAL_WRITE,
    wake_agent: INTERNAL_WRITE,
  },
  global: {
    action_history: INTERNAL_READ,
    add_group_project_member: INTERNAL_WRITE,
    add_project: INTERNAL_WRITE,
    add_to_group_project: INTERNAL_WRITE,
    answer_group_project_auto_join_offer: INTERNAL_WRITE,
    answer_helper_question: INTERNAL_WRITE,
    artifact_data_get: INTERNAL_READ,
    artifact_data_list: INTERNAL_READ,
    artifact_data_set: INTERNAL_WRITE,
    artifact_list: INTERNAL_READ,
    artifact_show: INTERNAL_WRITE,
    // Can call browser/plugin tools or destructive wire tools, with their gates intact.
    call_wire_tool: OPEN_DESTRUCTIVE,
    cancel_delivery: INTERNAL_WRITE,
    cancel_handoff: { ...OPEN_WRITE, destructiveHint: true },
    cancel_repository_import: INTERNAL_WRITE,
    change_remote_agent_provider: INTERNAL_WRITE,
    // Reaches the update feed and may start the download, as the person's Check for updates does.
    check_app_update: OPEN_WRITE,
    check_handoff: INTERNAL_READ,
    clear_group_project_board: INTERNAL_DESTRUCTIVE,
    close_project: INTERNAL_WRITE,
    confirm_group_project_unlinked_members: INTERNAL_WRITE,
    connect_agents: INTERNAL_WRITE,
    connect_orchestrators: INTERNAL_WRITE,
    create_action: INTERNAL_WRITE,
    create_agent_part: INTERNAL_WRITE,
    create_group_project: INTERNAL_WRITE,
    create_managed_agent: INTERNAL_WRITE,
    delete_action: INTERNAL_DESTRUCTIVE,
    delete_agent: INTERNAL_DESTRUCTIVE,
    delete_agent_part: INTERNAL_DESTRUCTIVE,
    delete_agent_template: INTERNAL_DESTRUCTIVE,
    delete_agents: INTERNAL_DESTRUCTIVE,
    delete_group_project: INTERNAL_DESTRUCTIVE,
    disconnect_agents: INTERNAL_DESTRUCTIVE,
    disconnect_orchestrators: INTERNAL_DESTRUCTIVE,
    discover_agent_assets: INTERNAL_READ,
    dismiss_group_project_refusals: INTERNAL_WRITE,
    dispose_helper: INTERNAL_DESTRUCTIVE,
    exclude_group_project_member: INTERNAL_DESTRUCTIVE,
    extend_scribe: INTERNAL_WRITE,
    fetch_annex_peer_report: OPEN_READ,
    fork_agent_part: INTERNAL_WRITE,
    get_agent_activation: INTERNAL_READ,
    get_agent_part: INTERNAL_READ,
    get_agent_setup: INTERNAL_READ,
    get_annex_link_health: INTERNAL_READ,
    get_annex_network_settings: INTERNAL_READ,
    get_annex_peer: INTERNAL_READ,
    get_annex_peer_report_cached: INTERNAL_READ,
    get_annex_status: INTERNAL_READ,
    get_annex_versions: INTERNAL_READ,
    get_delivery: INTERNAL_READ,
    get_group_project_management: INTERNAL_READ,
    get_handoff: INTERNAL_READ,
    get_repository_import: INTERNAL_READ,
    get_telemetry_export: INTERNAL_READ,
    get_voice_settings: INTERNAL_READ,
    // hand_off records a receipt; only dispose_helper removes files and branches.
    hand_off: INTERNAL_WRITE,
    import_agent_asset: INTERNAL_WRITE,
    import_repository: OPEN_WRITE,
    inspect_helper: INTERNAL_READ,
    join_group_project: INTERNAL_WRITE,
    keep_projects_separate: INTERNAL_DESTRUCTIVE,
    leave_group_project: INTERNAL_DESTRUCTIVE,
    link_projects: INTERNAL_WRITE,
    list_abilities: INTERNAL_READ,
    list_actions: INTERNAL_READ,
    list_agent_parts: INTERNAL_READ,
    list_agent_templates: INTERNAL_READ,
    list_agents: INTERNAL_READ,
    list_annex_discovered: INTERNAL_READ,
    list_annex_links: INTERNAL_READ,
    list_annex_peers: INTERNAL_READ,
    list_connections: INTERNAL_READ,
    list_devices: INTERNAL_READ,
    list_group_projects: INTERNAL_READ,
    list_handoffs: INTERNAL_READ,
    list_helpers: INTERNAL_READ,
    // Live model/limit reads may contact a provider, even if a cached call does not.
    list_models: OPEN_READ,
    list_orchestrator_controls: INTERNAL_READ,
    list_other_dispatchers: INTERNAL_READ,
    list_pending_approvals: INTERNAL_READ,
    list_project_links: INTERNAL_READ,
    list_projects: INTERNAL_READ,
    list_remote_requests: INTERNAL_READ,
    list_scribes: INTERNAL_READ,
    list_settings: INTERNAL_READ,
    message_parent: INTERNAL_WRITE,
    message_remote_dispatcher: INTERNAL_WRITE,
    notify_user: INTERNAL_WRITE,
    offer_handoff: OPEN_WRITE,
    offer_handoff_to_remote_dispatcher: INTERNAL_WRITE,
    open_group_project_directory: INTERNAL_WRITE,
    pane_close: INTERNAL_WRITE,
    pane_open: OPEN_WRITE,
    pane_state: INTERNAL_READ,
    prepare_handoff: INTERNAL_WRITE,
    present_to_dispatcher: INTERNAL_WRITE,
    preview_agent_setup: INTERNAL_READ,
    preview_close_project: INTERNAL_READ,
    preview_delete_group_project: INTERNAL_READ,
    preview_group_project_create: INTERNAL_READ,
    preview_group_project_retention: INTERNAL_READ,
    preview_group_project_scope: INTERNAL_READ,
    preview_remote_agent_provider: INTERNAL_WRITE,
    preview_repository_import: OPEN_READ,
    probe_capacity: OPEN_READ,
    push_agent_template: INTERNAL_WRITE,
    read_agent_config: INTERNAL_READ,
    read_helper_auto_rules: OPEN_READ,
    read_helper_presets: OPEN_READ,
    read_memory: INTERNAL_READ,
    read_provider_usage: OPEN_READ,
    read_settings: INTERNAL_READ,
    reconnect_device: INTERNAL_WRITE,
    remove_device: INTERNAL_DESTRUCTIVE,
    remove_from_group_project: INTERNAL_DESTRUCTIVE,
    rename_device: INTERNAL_WRITE,
    report_remote_request: INTERNAL_WRITE,
    request_app_update: INTERNAL_WRITE,
    request_grant: INTERNAL_WRITE,
    respond_to_handoff: OPEN_WRITE,
    restart_agent: INTERNAL_DESTRUCTIVE,
    run_action: INTERNAL_DESTRUCTIVE,
    save_agent_template: INTERNAL_WRITE,
    // Scribe Tier 2 zero-token calibration summary (#4758 PR A).
    scribe_calibration_summary: INTERNAL_READ,
    scribe_emit_finding: INTERNAL_WRITE,
    scribe_list_findings: INTERNAL_READ,
    scribe_read_episodes: INTERNAL_READ,
    scribe_read_raw: INTERNAL_READ,
    // Scribe storage and observation tools (#4754).
    scribe_record_episode: INTERNAL_WRITE,
    scribe_run_shadow: INTERNAL_WRITE,
    // Scribe Tier 2 opt-in token-spending synthesis judge & shadow comparison (#4758 PR B).
    scribe_run_synthesis: INTERNAL_WRITE,
    scribe_search: INTERNAL_READ,
    scribe_update_finding: INTERNAL_WRITE,
    search_memory: INTERNAL_READ,
    send_file_to_computer: OPEN_WRITE,
    send_file_to_remote_dispatcher: INTERNAL_WRITE,
    set_agent_context_window: INTERNAL_WRITE,
    set_agent_setup: INTERNAL_WRITE,
    set_connection_tools: INTERNAL_WRITE,
    set_group_project_automatic_membership: INTERNAL_WRITE,
    set_group_project_default_tools: INTERNAL_WRITE,
    set_group_project_member_settings: INTERNAL_WRITE,
    set_group_project_own_grant: INTERNAL_WRITE,
    set_group_project_retention: INTERNAL_DESTRUCTIVE,
    set_group_project_role: INTERNAL_WRITE,
    set_group_project_scope: INTERNAL_WRITE,
    set_group_project_topic_protection: INTERNAL_WRITE,
    set_helper_presets: OPEN_WRITE,
    set_orchestrator_helpers: INTERNAL_WRITE,
    set_theme: INTERNAL_WRITE,
    sleep_helper: INTERNAL_DESTRUCTIVE,
    sleep_remote_agent: INTERNAL_WRITE,
    start_adding_device: INTERNAL_WRITE,
    start_helper: OPEN_WRITE,
    // Scribe runtime lifecycle tools for the Dispatcher controller (#4755).
    start_scribe: INTERNAL_WRITE,
    start_work: INTERNAL_DESTRUCTIVE,
    stop_scribe: INTERNAL_WRITE,
    subscribe: INTERNAL_WRITE,
    switch_agent_to_managed: INTERNAL_WRITE,
    tell_user: INTERNAL_WRITE,
    transfer_helper: INTERNAL_WRITE,
    triage_remote_request: INTERNAL_WRITE,
    unlink_project: INTERNAL_DESTRUCTIVE,
    update_action: INTERNAL_WRITE,
    update_agent: INTERNAL_WRITE,
    update_agent_part: INTERNAL_WRITE,
    // Restricting to loopback interrupts existing remote connections.
    update_annex_network_settings: INTERNAL_DESTRUCTIVE,
    update_group_project: INTERNAL_WRITE,
    update_my_card: INTERNAL_WRITE,
    update_project: INTERNAL_WRITE,
    update_scribe: INTERNAL_WRITE,
    update_telemetry_export: OPEN_WRITE,
    update_voice_settings: INTERNAL_WRITE,
    voice_call_context: INTERNAL_WRITE,
    voice_offer_floor: INTERNAL_WRITE,
    wake_helper: INTERNAL_WRITE,
    // Optional sanitized helper closeout report (#5937).
    write_helper_closeout: INTERNAL_WRITE,
    write_memory: INTERNAL_WRITE,
    // Self-handoff for handoff-gated provider moves (#5886).
    write_move_handoff: INTERNAL_WRITE,
  },
};

function annotatedDefinition(
  kind: 'global' | BindingTargetKind,
  name: string,
  definition: Omit<McpToolDefinition, 'name'>,
): Omit<McpToolDefinition, 'name'> {
  // Plugin behavior is unknown; never borrow a built-in's hints by matching its name.
  const catalog = TOOL_ANNOTATIONS[kind];
  const annotations = kind === 'plugin' ? OPEN_DESTRUCTIVE
    : catalog && Object.prototype.hasOwnProperty.call(catalog, name) ? catalog[name] : undefined;
  return annotations ? { ...definition, annotations: { ...annotations } } : definition;
}

export interface ToolTemplate {
  nameSuffix: string;
  definition: Omit<McpToolDefinition, 'name'>;
  handler: (targetId: string, agentId: string, args: Record<string, unknown>) => Promise<McpToolResult>;
  /** What a call needs, as in {@link ToolRegistrationOptions.grant}. */
  grant: ToolGrant;
  group?: ToolGroups;
}

/**
 * Tool templates keyed by targetKind.
 * Each template generates tools for a specific bound target.
 */
const toolTemplates = new Map<BindingTargetKind, ToolTemplate[]>();

/**
 * The templates a binding exposes: its kind's. A `plugin` target has none since
 * plugin MCP tools were removed (Clubhouse 1.0), so its wires list no tools.
 */
function templatesFor(binding: McpBinding): ToolTemplate[] | undefined {
  return toolTemplates.get(binding.targetKind);
}

/**
 * The only tools a sleeping agent target lists, and wake_agent is listed for
 * nothing else, unless the caller's CLI never re-reads its list: then every
 * tool is listed whatever the target's state, and the handlers answer a target
 * in the wrong state (#2603).
 */
const SLEEPING_TARGET_TOOLS: ReadonlySet<string> = new Set(['send_message', 'get_status', 'wake_agent', 'preview_provider', 'change_provider']);

const REMOTE_DISPATCHER_WIRE_TOOLS: ReadonlySet<string> = new Set(['send_message', 'send_file']);

/** Identify the published controller by address, never by its display label. */
function isRemoteDispatcherWire(binding: Pick<McpBinding, 'targetKind' | 'targetId'>): boolean {
  if (binding.targetKind !== 'agent' || !remoteMachineOf(binding.targetId)) return false;
  const address = parseAgentAddress(binding.targetId);
  return !!address.machine && remoteFederationController(address.machine)?.agentId === address.agentId;
}

/** Ordinary/news wires get the news tools. Verified controller links retain main's federation template. */
function isRemoteDispatcherNewsWire(binding: McpBinding): boolean {
  if (!isRemoteDispatcherWire(binding)) return false;
  const address = parseAgentAddress(binding.targetId);
  // This lookup is installed by membership-owned federation, never by tool arguments or display names.
  return !federationDirection({ agentId: binding.agentId }, { agentId: address.agentId, machineId: address.machine! });
}

/** A cached get_status may still arrive. It reads only the same local presence as list_other_dispatchers. */
function remoteDispatcherWireStatus(targetId: string): McpToolResult {
  const address = parseAgentAddress(targetId);
  const presence = getDispatcherPresence().remotes.find((r) => r.machineId === address.machine && r.address === formatAgentAddress(address));
  return { content: [{ type: 'text', text: JSON.stringify({
    ...(presence ?? { state: 'unknown', link: { state: 'unavailable' } }),
    source: 'local_presence', stale: true,
    message: 'Last published presence; it may be stale. This is not a live remote status read.',
  }) }] };
}

/** The host-owned direction, with a remote target split into its actual agent and machine. */
function connectionWakeOn(binding: McpBinding): boolean {
  const machine = remoteMachineOf(binding.targetId);
  if (!machine) return localConnectionWakeOn(binding.agentId, binding.targetId);
  const address = parseAgentAddress(binding.targetId);
  const direction = connectionAuthority({ agentId: binding.agentId }, { agentId: address.agentId, machineId: machine });
  // Existing cross-computer directions express Wake it through disabledTools (D232).
  // A binding is only a fallback when no saved direction exists; arbitrary wakeOn fields are never authority.
  return !(direction?.disabledTools ?? binding.disabledTools ?? []).includes(WAKE_TOOL);
}

/** The same Wake switch offer for local and remote ordinary agents; caller grants are checked separately. */
function wakeOffered(agentId: string, binding: McpBinding): boolean {
  if (isDispatcherAgent(agentId)) return true;
  return connectionWakeOn(binding);
}

/**
 * Whether `agentId` can call wake_agent on its wire to `targetId` now: the
 * wire offers it and a grant covers it (or it can ask). For hints that point
 * at wake_agent.
 */
export function canCallWake(agentId: string, targetId: string): boolean {
  const binding = bindingManager.getBindingsForAgent(agentId).find((b) => b.targetKind === 'agent' && b.targetId === targetId);
  const template = toolTemplates.get('agent')?.find((t) => t.nameSuffix === WAKE_TOOL);
  if (!binding || !template || binding.disabledTools?.includes(WAKE_TOOL) || !wakeOffered(agentId, binding)) return false;
  return isListable(checkToolGrant(agentId, template.grant, {}, wireOf(binding), undefined, true));
}

/** wake_agent on an agent wire, which only some senders are offered. */
function isAgentWake(binding: McpBinding, suffix: string): boolean {
  return binding.targetKind === 'agent' && suffix === WAKE_TOOL;
}

const WAKE_OFF_MESSAGE = 'wake_agent isn\u2019t turned on for this connection. The user can turn on Wake it in the Connections card.';

/**
 * Global tools — available to ALL agents regardless of bindings.
 * Used for core platform capabilities like canvas operations.
 */
const globalTools = new Map<string, {
  definition: McpToolDefinition;
  handler: (agentId: string, args: Record<string, unknown>) => Promise<McpToolResult>;
  grant?: ToolGrant;
  group?: ToolGroups;
  preGrantRefusal?: ToolRegistrationOptions['preGrantRefusal'];
}>();

/** Passive admission only. Never runs a handler, creates an Ask, or consumes an approval. */
export async function preflightDispatcherTool(agentId: string, name: string, args: Record<string, unknown>, wire?: McpBinding): Promise<boolean> {
  if (isInstallationTool(name)) return false;
  const { getDispatcherState } = await import('../dispatcher/dispatcher-service');
  const state = getDispatcherState();
  if (!state.enabled || state.config?.id !== agentId || !state.path) return false;
  const tool = wire ? toolTemplates.get(wire.targetKind)?.find(t => t.nameSuffix === name) : globalTools.get(name);
  if (!tool || wire?.disabledTools?.includes(name)) return false;
  const { grantsFromFacts } = await import('../agent-grants-service');
  const grants = grantsFromFacts(agentId, { dispatcher: true, helper: false, orchestrates: true, crossProject: true });
  const groups = tool.group && groupList(tool.group);
  if (groups && !groups.some(g => ['dispatcher', 'orchestration', 'crossProject', 'agentConfiguration', 'annexPeerFetch', 'actions', 'agentDelivery', 'groupProjects'].includes(g)
    || g === 'handoffs' && (grants.some(grant => grant.action === 'handoff.offer' || grant.action === 'handoff.accept') || handoffParticipantCheck(agentId))
    || g === 'connectionReads' && hasConnectionRead(agentId, { caller: { kind: 'agent', agentId, projectPath: state.path }, grants })
    || g === 'connections' && grants.some(grant => grant.action === 'connection.manage')
    || g === 'fixedToolList' && (keepsFirstToolList(agentId) || prefersCallWireTool(agentId)))) return false;
  const schema = tool.definition.inputSchema;
  const properties = schema.properties as Record<string, { type?: string }> | undefined;
  if ((schema.required as string[] | undefined)?.some(key => args[key] === undefined || args[key] === null)
    || Object.entries(args).some(([key, value]) => properties?.[key]?.type && !matchesJsonSchemaType(value, properties[key].type!))) return false;
  const { agentAccess } = await import('../free-agent-settings');
  const { fiveLevelOf } = await import('../../../shared/orchestration-policy');
  if ('preGrantRefusal' in tool && tool.preGrantRefusal?.(args, agentId)?.refuse) return false;
  const groupsResolved = await resolveGroupProjectArgs(agentId, tool.grant, args);
  if ('message' in groupsResolved) return false;
  const targets = await resolveArgTargets(agentId, tool.grant, groupsResolved.args, groupsResolved.targets, { projectPath: state.path });
  const check = checkToolGrantWithEvidence(agentId, tool.grant, groupsResolved.args, {
    caller: { kind: 'agent', agentId, projectPath: state.path, access: fiveLevelOf({ access: agentAccess(state.config, state.path) }) },
    grants,
  }, wire && { binding: wire }, targets);
  return isListable(check);
}

/** Maximum length for wire instruction strings before truncation. */
const WIRE_INSTRUCTION_MAX_LENGTH = 500;

/**
 * Patterns that could be used to inject system prompt overrides via wire instructions.
 * Matches common jailbreak / override sequences.
 */
const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions?|prompts?|context)/gi,
  /<\s*system\s*>/gi,
  /<\/\s*system\s*>/gi,
  /\n{2,}[-=]{3,}/g,       // double-newline + horizontal rule (common delimiter attack)
  /\[\s*system\s*\]/gi,
  /\bACT\s+AS\b/gi,
  /\bDAN\b/gi,
  /\bJAILBREAK\b/gi,
];

/**
 * Sanitize a wire instruction string to prevent prompt injection.
 * Strips injection patterns and enforces a maximum length.
 */
export function sanitizeWireInstruction(instruction: string): string {
  let sanitized = instruction;
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, '[removed]');
  }
  if (sanitized.length > WIRE_INSTRUCTION_MAX_LENGTH) {
    sanitized = sanitized.slice(0, WIRE_INSTRUCTION_MAX_LENGTH);
  }
  return sanitized;
}

/**
 * Register a tool template for a target kind.
 * When an agent is bound to a target of this kind, a tool will be generated
 * using a human-readable name pattern.
 */
export function registerToolTemplate(
  targetKind: BindingTargetKind,
  nameSuffix: string,
  definition: Omit<McpToolDefinition, 'name'>,
  handler: (targetId: string, agentId: string, args: Record<string, unknown>) => Promise<McpToolResult>,
  options: ToolRegistrationOptions,
): void {
  let templates = toolTemplates.get(targetKind);
  if (!templates) {
    templates = [];
    toolTemplates.set(targetKind, templates);
  }
  if (templates.some(t => t.nameSuffix === nameSuffix)) {
    throw new Error(`Duplicate tool template nameSuffix "${nameSuffix}" for targetKind "${targetKind}"`);
  }
  // `options?.`: test-only tools may register without options; real tools can't (typecheck, tool-grants.test).
  templates.push({
    nameSuffix, definition: annotatedDefinition(targetKind, nameSuffix, definition), handler,
    grant: options?.grant,
    ...(options?.group && { group: options.group }),
  });
}

/**
 * Unregister a specific tool template (reverse of registerToolTemplate).
 * Used when plugin tools are removed or re-registered.
 */
export function unregisterToolTemplate(targetKind: BindingTargetKind, nameSuffix: string): void {
  const templates = toolTemplates.get(targetKind);
  if (!templates) return;
  const idx = templates.findIndex(t => t.nameSuffix === nameSuffix);
  if (idx !== -1) {
    templates.splice(idx, 1);
    if (templates.length === 0) {
      toolTemplates.delete(targetKind);
    }
  }
}

/**
 * Register a global tool available to all agents (no binding required).
 * Used for core platform capabilities like canvas management.
 */
export function registerGlobalTool(
  name: string,
  definition: Omit<McpToolDefinition, 'name'>,
  handler: (agentId: string, args: Record<string, unknown>) => Promise<McpToolResult>,
  options: ToolRegistrationOptions,
): void {
  // `options?.`: test-only tools may register without options; real tools can't (typecheck, tool-grants.test).
  globalTools.set(name, {
    definition: { ...annotatedDefinition('global', name, definition), name },
    handler,
    ...(options?.grant && { grant: options.grant }),
    ...(options?.group && { group: options.group }),
    ...(options?.preGrantRefusal && { preGrantRefusal: options.preGrantRefusal }),
  });
  invalidateToolListCache();
}

/** One registered tool and its grant declaration, for the declaration table and the evaluator. */
export interface RegisteredToolGrant {
  /** 'global', or the target kind of a template. */
  kind: 'global' | BindingTargetKind;
  /** The global tool's name, or the template's name suffix. */
  name: string;
  /** Undefined only for a tool registered without one (tests). */
  grant: ToolGrant | undefined;
  /** The tool group gating it, if any. */
  group?: ToolGroups;
  /** Effect hints, independent of the grant and group enforcing authorization. */
  annotations?: McpToolAnnotations;
}

/**
 * Every registered global tool and tool template with its grant declaration
 * (#2967), templates first by target kind.
 */
export function listToolGrants(): RegisteredToolGrant[] {
  const out: RegisteredToolGrant[] = [];
  for (const [kind, templates] of toolTemplates) {
    for (const t of templates) out.push({ kind, name: t.nameSuffix, grant: t.grant, ...(t.group && { group: t.group }), ...(t.definition.annotations && { annotations: { ...t.definition.annotations } }) });
  }
  for (const [name, tool] of globalTools) out.push({ kind: 'global', name, grant: tool.grant, ...(tool.group && { group: tool.group }), ...(tool.definition.annotations && { annotations: { ...tool.definition.annotations } }) });
  return out;
}

/** Read-only help for the permissions page, derived from the declarations used at runtime. */
export function grantToolMap(): GrantToolMap {
  const tools: GrantToolMap = {};
  for (const { name, grant } of listToolGrants()) {
    if (!grant) continue;
    for (const declaration of toolGrantDeclarations(grant)) {
      for (const action of declaration.actions) {
        const names = tools[action] ??= [];
        if (!names.includes(name)) names.push(name);
      }
    }
  }
  for (const names of Object.values(tools)) names.sort();
  return tools;
}

/** The groups whose tools the Dispatcher can call, through its controller or its chat, as toolGroupGates opens them. */
const DISPATCHER_TOOL_GROUPS: ReadonlySet<ToolGroup> = new Set(['agentConfiguration', 'dispatcher', 'dispatcherChat', 'orchestration', 'crossProject', 'actions', 'groupProjects', 'connectionReads', 'handoffs', 'annexPeerFetch', 'agentDelivery', 'agentMoveHandoff']);

/**
 * The grant actions a registered tool lets the running Dispatcher use (#3238):
 * global tools in no group or in one of its groups, and the tools on its wires
 * to agents. A grant no tool uses does nothing, so it isn't offered as an ability.
 */
export function dispatcherToolActions(): Set<GrantAction> {
  const out = new Set<GrantAction>();
  const add = (grant: ToolGrant | undefined, group: ToolGroups | undefined) => {
    if (!grant || isToolGrantPassThrough(grant)) return;
    if (group && !groupList(group).some((g) => DISPATCHER_TOOL_GROUPS.has(g))) return;
    for (const d of toolGrantDeclarations(grant)) for (const action of d.actions) out.add(action);
  };
  for (const t of toolTemplates.get('agent') ?? []) add(t.grant, t.group);
  for (const [, tool] of globalTools) add(tool.grant, tool.group);
  return out;
}

/** Part of the cache key: which agents are the Dispatcher, since a wire to it lists no reset tools (#2968). */
function conditionsKey(agentId: string): string {
  const connectionGrants = callerGrants(agentId).filter((grant) => grant.action === 'connection.manage' || grant.action === 'connection.read');
  return `d${dispatcherGateVersion()}s${isMcpCallerScribe(agentId) ? 1 : 0}c${JSON.stringify(connectionGrants)}r${getAgentGrantRevision(agentId)}`;
}

/** True if `name` is a registered global tool. */
export function isGlobalTool(name: string): boolean {
  return globalTools.has(name);
}

export { sanitizeId, shortHash, buildToolKey } from './binding-tool-key';

/**
 * Build the full tool name from a binding and action suffix.
 * Agent targets: `clubhouse__<readable>_<incarnation>_<generation>__<suffix>`
 * Other targets: `<targetKind>__<sanitizedId>__<suffix>`
 */
export function buildToolName(binding: McpBinding, suffix: string): string {
  const prefix = binding.targetKind === 'agent' ? 'clubhouse'
    : binding.targetKind === 'group-project' ? 'group'
    : binding.targetKind;
  return `${prefix}__${buildToolKey(binding)}__${suffix}`;
}

/** Parse a tool name back into its components. Returns null if format doesn't match. */
export function parseToolName(name: string): { prefix: string; toolKey: string; suffix: string } | null {
  const match = name.match(/^(clubhouse|browser|terminal|group)__([a-zA-Z0-9_]+)__([a-zA-Z_]+)$/);
  if (!match) return null;
  return { prefix: match[1], toolKey: match[2], suffix: match[3] };
}

// ── Tool list cache ─────────────────────────────────────────────────
// Caches getScopedToolList() results per agent. Uses the binding manager's
// internal version, plus which agent targets are awake, to detect when the
// cache is stale.

const toolListCache = new Map<string, { tools: McpToolDefinition[]; bindingVersion: number; wakeKey: string; conditionsKey: string }>();

/** Release the cached list when an agent is untracked. */
export function forgetAgentToolList(agentId: string): void {
  toolListCache.delete(agentId);
}

/** Invalidate all cached tool lists. */
export function invalidateToolListCache(): void {
  toolListCache.clear();
}

/**
 * The agents wired to the agent `targetId`. That target starting or stopping
 * changes their tool lists (a sleeping local target keeps send_message and get_status) without
 * changing any binding (#2564).
 */
export function agentsWiredTo(targetId: string): string[] {
  const agentIds = new Set<string>();
  for (const binding of bindingManager.getAllBindings()) {
    if (binding.targetKind === 'agent' && binding.targetId === targetId) agentIds.add(binding.agentId);
  }
  return [...agentIds];
}

/** Which agent targets are awake, one character per binding: part of the cache key (#2564). */
function wakeKey(bindings: McpBinding[]): string {
  return bindings.map((b) => b.targetKind !== 'agent' ? '-' : `${agentRegistry.get(b.targetId) ? '1' : '0'}${connectionWakeOn(b) ? 'w' : '-'}`).join('');
}

function templateListable(
  binding: McpBinding,
  template: ToolTemplate,
  deniedTools: ReadonlySet<string>,
  wire = wireOf(binding),
): boolean {
  return groupAllows(template.group, binding.agentId)
    && !deniedTools.has(template.nameSuffix)
    && isListable(checkToolGrant(binding.agentId, template.grant, {}, wire, undefined, true));
}

/**
 * Stable direction-editor choices from registered templates. Direction switches
 * and transient target/session state are separate from role/group/grant eligibility.
 */
export function getConnectionToolCatalog(
  agentId: string,
  targetId: string,
  targetKind: BindingTargetKind,
): ConnectionToolCatalog {
  const binding: McpBinding = { agentId, targetId, targetKind, label: targetId };
  const templates = templatesFor(binding);
  if (!templates) {
    return { state: 'unavailable', reason: 'tools_not_registered', tools: [] };
  }
  const deniedTools = targetKind === 'group-project'
    ? deniedGroupProjectTools(groupProjectRegistry.getSync(targetId)?.metadata, agentId)
    : new Set<string>();
  const wire: GrantCheckWire = { ...wireOf(binding), wakeOn: true };
  return {
    state: 'available',
    tools: templates.map((template) => ({
      suffix: template.nameSuffix,
      description: template.definition.description,
      available: (!isRemoteDispatcherNewsWire(binding) || REMOTE_DISPATCHER_WIRE_TOOLS.has(template.nameSuffix))
        && templateListable(binding, template, deniedTools, wire),
    })),
  };
}

/** Public binding display fields only; exclude controls and bound the disclosure. */
function targetDisplay(value: string, limit: number): string {
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

/** The same current target attribution and sanitized guidance for listing and preview. */
export function buildBindingToolDescription(
  binding: McpBinding,
  suffix: string,
  description: string,
  instructions: Record<string, string> | undefined = binding.instructions,
): string {
  if (binding.targetKind === 'agent' || binding.targetKind === 'group-project') {
    // Callable prefixes are frozen and shortened. Current metadata and the
    // complete address keep same-name targets distinguishable to the caller.
    description += `\n\nTarget: ${JSON.stringify({ name: targetDisplay(binding.targetName || binding.label, 128), project: targetDisplay(binding.projectName || '', 128), id: targetDisplay(binding.targetId, 256) })}`;
  }
  const raw = instructions?.[suffix] || instructions?.['*'];
  if (raw) {
    description += `\n\n[CONNECTION INSTRUCTIONS FROM THE USER]\n${sanitizeWireInstruction(raw)}\n[END CONNECTION INSTRUCTIONS]`;
  }
  return description;
}

/**
 * Get the scoped tool list for an agent based on its current bindings.
 * Results are cached and invalidated when bindings change or a target wakes or sleeps.
 * A target's state doesn't change the list of a CLI that keeps its first one.
 */
export function getScopedToolList(agentId: string): McpToolDefinition[] {
  const access = mcpCallAccess(agentId, agentRegistry.get(agentId)?.projectPath);
  if (access === 'closed') return [];
  const currentVersion = bindingManager.getVersion();
  const bindings = bindingManager.getBindingsForAgent(agentId);
  const remoteDispatcherNewsWires = new Set(bindings.filter(isRemoteDispatcherNewsWire).map((b) => b.targetId));
  const allWireTools = keepsFirstToolList(agentId);
  const currentWakeKey = (allWireTools ? 'all' : wakeKey(bindings)) + bindings.map((b) => remoteDispatcherNewsWires.has(b.targetId) ? 'd' : '-').join('');
  const currentConditions = conditionsKey(agentId);
  const cached = toolListCache.get(agentId);
  if (cached && cached.bindingVersion === currentVersion && cached.wakeKey === currentWakeKey && cached.conditionsKey === currentConditions) {
    return cached.tools;
  }
  const tools: McpToolDefinition[] = [];
  const seenNames = new Set<string>();

  for (const binding of bindings) {
    const templates = templatesFor(binding);
    if (!templates) continue;

    // Sleeping agents keep send_message: its handler gives the existing hint without waking them.
    // An agent on another machine is never in this registry: its machine knows its state and answers for it (#3064).
    const followsTargetState = binding.targetKind === 'agent' && !allWireTools && !remoteMachineOf(binding.targetId);
    const isTargetSleeping = followsTargetState && !agentRegistry.get(binding.targetId);

    // For group projects, the project's admin role governs the privileged
    // toolset (admins get them, non-admins don't), combined with any per-wire
    // disables. For all other targets, only per-wire disables apply.
    const deniedTools = binding.targetKind === 'group-project'
      ? deniedGroupProjectTools(
          groupProjectRegistry.getSync(binding.targetId)?.metadata,
          binding.agentId,
          binding.disabledTools,
        )
      : new Set<string>(binding.disabledTools ?? []);

    for (const template of templates) {
      if (remoteDispatcherNewsWires.has(binding.targetId) && !REMOTE_DISPATCHER_WIRE_TOOLS.has(template.nameSuffix)) continue;
      if (isTargetSleeping && !SLEEPING_TARGET_TOOLS.has(template.nameSuffix)) {
        continue;
      }
      if (followsTargetState && !isTargetSleeping && template.nameSuffix === 'wake_agent') {
        continue;
      }

      if (!templateListable(binding, template, deniedTools)) continue;
      if (isAgentWake(binding, template.nameSuffix) && !wakeOffered(agentId, binding)) continue;

      const description = buildBindingToolDescription(binding, template.nameSuffix, template.definition.description);

      // Two targets can build the same name (plugin ids 'a-b' and 'a_b'
      // sanitize alike): the first binding keeps it, as callTool resolves it.
      const name = buildToolName(binding, template.nameSuffix);
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      tools.push({
        ...template.definition,
        ...(binding.targetKind === 'agent' && remoteMachineOf(binding.targetId) && template.nameSuffix === 'send_message' && !isRemoteDispatcherWire(binding) && {
          inputSchema: { ...template.definition.inputSchema, properties: { ...template.definition.inputSchema.properties,
            hold_if_sleeping: { type: 'boolean', description: 'Optional: hold for the recipient’s next ordinary wake, without waking it. Expires after 24 hours; uses the same approval as an ordinary send. Use cancel_delivery with the returned deliveryId to cancel before delivery.' },
          } },
        }),
        ...(binding.targetKind === 'agent' && remoteMachineOf(binding.targetId) && template.nameSuffix === WAKE_TOOL && !isRemoteDispatcherWire(binding) && {
          inputSchema: { ...template.definition.inputSchema, properties: { ...template.definition.inputSchema.properties,
            wake_call_id: { type: 'string', description: 'Only after a known needs_approval reply and a human answer on the recipient: its original opaque callId. Never resubmit unknown outcomes.' },
            approval_request_ids: { type: 'array', items: { type: 'string' }, description: 'Exact requestIds from that reply. These identify the operation; they do not approve it.' },
          } },
        }),
        description,
        name,
      });
    }
  }

  // Append global tools (available regardless of bindings, unless gated by a group)
  const scribeCaller = isMcpCallerScribe(agentId);
  const scribeHeldActions = scribeCaller ? new Set(callerGrants(agentId).map((g) => g.action)) : undefined;
  for (const [, tool] of globalTools) {
    if (!groupAllows(tool.group, agentId)) continue;
    // Scribes never act (#4750): omit argument-targeted global tools whose actions the scribe does not hold.
    if (scribeHeldActions && tool.grant && !isToolGrantPassThrough(tool.grant)) {
      const unconditional = toolGrantDeclarations(tool.grant).filter((d) => !d.ifArgs && !d.ifTrue && !d.ifAnyAgentSource);
      if (unconditional.some((d) => d.actions.some((action) => !scribeHeldActions.has(action)))) continue;
    }
    // Management tools name their group at call time. Offer them only when
    // an effective grant covers some group; callTool resolves and checks the
    // actual id again. Argument-target listing otherwise has no target to check.
    if (tool.group === 'groupProjects' && tool.grant && !isToolGrantPassThrough(tool.grant)) {
      const grants = callerGrants(agentId);
      const groupActions = toolGrantDeclarations(tool.grant).filter((d) => d.target === 'group_project_arg').flatMap((d) => d.actions);
      if (groupActions.some((action) => !grants.some((g) => g.action === action && (g.target.kind === 'any' || g.target.kind === 'group_project')))) continue;
    }
    if (!isListable(checkToolGrant(agentId, tool.grant, {}, undefined, undefined, true))) continue;
    // Only a Dispatcher reaches another computer's Dispatcher (#4138); list_projects keeps its own catalog read for others.
    const remoteOnlyForDispatcher = FEDERATION_MANAGEMENT_TOOLS.has(tool.definition.name) || (FEDERATION_READ_TOOLS.has(tool.definition.name) && tool.definition.name !== 'list_projects');
    tools.push(remoteOnlyForDispatcher && !isDispatcherAgent(agentId) ? withoutRemoteArguments(tool.definition) : tool.definition);
  }

  // Cache the result
  toolListCache.set(agentId, { tools, bindingVersion: currentVersion, wakeKey: currentWakeKey, conditionsKey: currentConditions });

  return tools;
}

/** Only a Dispatcher reaches another computer (#4011): others are not offered machine or its key. */
function withoutRemoteArguments(definition: McpToolDefinition): McpToolDefinition {
  const properties = { ...(definition.inputSchema.properties as Record<string, unknown> | undefined) };
  delete properties.machine; delete properties.idempotency_key;
  return { ...definition, inputSchema: { ...definition.inputSchema, properties } };
}

/**
 * Resolve a tool call: find the handler for the given tool name and execute it.
 */
export async function callTool(
  agentId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  // Before everything else: a caller the gate doesn't know reaches no tool, whatever list the client holds.
  const originalCaller = agentRegistry.get(agentId);
  const originalNonce = originalCaller?.nonce;
  const access = mcpCallAccess(agentId, originalCaller?.projectPath);
  if (access === 'closed') return refuse('caller_unknown', MCP_CALLER_UNKNOWN_MESSAGE);

  // Check global tools first (no binding required)
  const globalTool = globalTools.get(toolName);
  if (globalTool) {
    // Preserve the raw agent reference for own-read authorization before localization.
    const originalArgs = { ...args };
    // Checked at call time too: the client's tool list may be stale.
    if (globalTool.group && !groupAllows(globalTool.group, agentId)) {
      appLog('core:mcp', 'info', 'Tool call refused: tool group is off for this agent', {
        meta: { agentId, toolName, group: globalTool.group },
      });
      return groupRefusal(globalTool.group);
    }
    // Installation handlers check exact grants and host review before any call key or generic Ask.
    if (isInstallationTool(toolName)) {
      if (access !== 'open' || !isDispatcherAgent(agentId)) return refuse('tool_denied', DISPATCHER_ONLY_MESSAGE);
      return globalTool.handler(agentId, args);
    }
    const schema = globalTool.definition.inputSchema;
    if (schema && typeof schema === 'object') {
      const required = (schema.required as string[]) || [];
      const properties = (schema.properties as Record<string, { type?: string }>) || {};
      for (const field of required) {
        if (args[field] === undefined || args[field] === null) {
          return refuse('invalid_args', `Missing required argument: ${field}`);
        }
      }
      for (const [key, value] of Object.entries(args)) {
        const propSchema = properties[key];
        if (propSchema?.type && !matchesJsonSchemaType(value, propSchema.type)) {
          return refuse('invalid_args', `Invalid type for argument "${key}": expected ${propSchema.type}, got ${typeof value}`);
        }
      }
    }
    // An agent named with this machine's address is the bare id from here on; another machine's is refused (#3063).
    if (['add_project', 'preview_close_project', 'close_project'].includes(toolName) && args.machine !== undefined) {
      const { resolveRemoteDispatcher } = await import('./tools/remote-dispatcher-tools');
      const peer = resolveRemoteDispatcher(args.machine);
      const { machine: _machine, ...remoteArgs } = args;
      return forwardAgentCall(agentId, peer.address!, peer.label, toolName, remoteArgs);
    }
    // Before any local resolution: another computer's Dispatcher runs its own read, under its own grants and Ask (#4011).
    // list_projects keeps its own catalog read for other callers and for an existing follow-up.
    if (FEDERATION_READ_TOOLS.has(toolName) && args.machine !== undefined
      && (toolName !== 'list_projects' || (isDispatcherAgent(agentId) && args.operationId === undefined && args.requestId === undefined))) {
      const { resolveRemoteDispatcher } = await import('./tools/remote-dispatcher-tools');
      let peer: ReturnType<typeof resolveRemoteDispatcher>;
      try { peer = resolveRemoteDispatcher(args.machine); }
      catch (err) { /* telemetry-exempt: the refusal is returned to the caller. */ return refuse('other_machine', err instanceof Error ? err.message : String(err)); }
      const tool = globalTool;
      const authorize = () => agentRegistry.get(agentId) === originalCaller && originalCaller?.nonce === originalNonce
        && mcpCallAccess(agentId, originalCaller?.projectPath) === 'open' && globalTools.get(toolName) === tool
        && (!tool.group || groupAllows(tool.group, agentId)) && getScopedToolList(agentId).some((t) => t.name === toolName);
      return forwardDispatcherRead(agentId, peer.address!, toolName, args, authorize);
    }
    // Before any local resolution: another computer's Dispatcher runs the same tool itself (#4011).
    if (FEDERATION_MANAGEMENT_TOOLS.has(toolName) && args.machine !== undefined) {
      const { resolveRemoteDispatcher } = await import('./tools/remote-dispatcher-tools');
      let peer: ReturnType<typeof resolveRemoteDispatcher>;
      try { peer = resolveRemoteDispatcher(args.machine); }
      catch (err) { /* telemetry-exempt: the refusal is returned to the caller. */ return refuse('other_machine', err instanceof Error ? err.message : String(err)); }
      const { machine: _machine, ...remoteArgs } = args;
      const tool = globalTool;
      const authorize = () => agentRegistry.get(agentId) === originalCaller && originalCaller?.nonce === originalNonce
        && mcpCallAccess(agentId, originalCaller?.projectPath) === 'open' && globalTools.get(toolName) === tool
        && (!tool.group || groupAllows(tool.group, agentId)) && getScopedToolList(agentId).some((t) => t.name === toolName);
      return forwardAgentCall(agentId, peer.address!, peer.label, toolName, remoteArgs, Date.now(), undefined, authorize);
    }
    if (FEDERATION_MANAGEMENT_TOOLS.has(toolName) && args.idempotency_key !== undefined) return refuse('invalid_args', 'idempotency_key applies only with machine.');
    const localized = localizeAgentArgs(globalTool.grant, args);
    if ('message' in localized) return refuse('other_machine', localized.message);
    args = localized.args;
    // After the argument checks, as for wire tools: the user is never asked about a call that would fail on its arguments.
    const groups = await resolveGroupProjectArgs(agentId, globalTool.grant, args);
    if ('message' in groups) return refuse('invalid_args', groups.message);
    args = groups.args;
    const targets = await resolveArgTargets(agentId, globalTool.grant, args, groups.targets);
    const finalCheck = globalTool.preGrantRefusal ? () => globalTool.preGrantRefusal!(args, agentId) : undefined;
    const earlyRefusal = finalCheck?.();
    if (earlyRefusal?.refuse) return { content: [{ type: 'text', text: JSON.stringify({ code: earlyRefusal.code, message: earlyRefusal.message }) }], isError: true };
    let granted = checkToolGrant(agentId, globalTool.grant, args, undefined, targets, false, originalArgs);
    let closePreview: Awaited<ReturnType<typeof import('./tools/project-close-tools').previewCloseProject>> | undefined;
    if (toolName === 'close_project' && (granted.ok === true || granted.reason === 'ask_first')) {
      const closeTools = await import('./tools/project-close-tools');
      try { closePreview = await closeTools.previewCloseProject(String(args.projectId)); }
      catch {
        // telemetry-exempt: the authenticated caller receives a bounded refusal without private project details.
        return refuse('invalid_args', 'Could not inspect the registered project. Nothing was closed.');
      }
      const closeRefusal = closeTools.closeRefusesAwake(closePreview.agents) ? 'agents_awake'
        : closeTools.closeRefusesRisk(closePreview.worktrees.some(w => !!(w.uncommittedFiles || w.unpushedCommits || w.inspectionError)), args.force === true) ? 'work_at_risk' : undefined;
      if (closeRefusal) return { content: [{ type: 'text', text: JSON.stringify(closeRefusal === 'agents_awake' ? closeTools.awakeCloseRefusal(closePreview) : { status: 'refused', reason: closeRefusal, preview: closePreview }) }], isError: true };
      if (args.force === true && granted.ok) granted = { ok: false, reason: 'ask_first', message: 'Force requires human approval of the warning.', asks: [{ action: 'project.remove', where: 'projects' }] };
    }
    let approval: ConsumedCallApproval | undefined;
    if (granted.ok === false) {
      const outcome = await grantRefusal(agentId, toolName, granted, args, grantApprovalContext(agentId, toolName, args, globalTool.grant, targets) + (closePreview ? JSON.stringify(closePreview) : ''), closePreview, finalCheck);
      if ('refusal' in outcome) return outcome.refusal;
      approval = outcome.approval;
    }
    assertRemoteManagementAuthority();
    return approvedCall.run({
      key: callKey(agentId, toolName, args),
      approval,
    }, () => withSettingsSurface('mcp', agentId, () => withLocalCausalCall(agentId, args, () => globalTool.handler(agentId, args))));
  }

  const bindings = bindingManager.getBindingsForAgent(agentId);

  const parsed = parseToolName(toolName);
  if (!parsed) {
    appLog('core:mcp', 'warn', 'Tool call: failed to parse tool name', {
      meta: { agentId, toolName },
    });
    return refuse('unparseable', `Unknown tool: ${toolName}`);
  }

  // Verify the agent has this binding
  const binding = bindings.find(b => {
    const expectedPrefix = b.targetKind === 'agent' ? 'clubhouse'
      : b.targetKind === 'group-project' ? 'group'
      : b.targetKind;
    return expectedPrefix === parsed.prefix && buildToolKey(b) === parsed.toolKey;
  });
  if (!binding) {
    appLog('core:mcp', 'warn', 'Tool call: no binding matches target', {
      meta: {
        agentId,
        parsedToolKey: parsed.toolKey,
        availableBindings: bindings.map(b => ({ targetId: b.targetId, toolKey: buildToolKey(b), targetKind: b.targetKind })),
      },
    });
    return refuse('no_binding', `No connection found for target: ${parsed.toolKey}`);
  }

  const templates = templatesFor(binding);
  if (!templates) {
    return refuse('unknown_tool', `No tools registered for kind: ${binding.targetKind}`);
  }

  const template = templates.find(t => t.nameSuffix === parsed.suffix);
  if (!template) {
    return refuse('unknown_tool', `Unknown tool action: ${parsed.suffix}`);
  }

  if (template.group && !groupAllows(template.group, agentId)) {
    appLog('core:mcp', 'info', 'Tool call refused: tool group is off for this agent', {
      meta: { agentId, toolName, group: template.group },
    });
    return groupRefusal(template.group);
  }

  if (isAgentWake(binding, parsed.suffix) && !wakeOffered(agentId, binding)) {
    recordGrantDecision({ agentId, toolName, decision: 'refused', reason: 'no_grant', actions: ['agent.wake'], targetKind: 'connection' });
    return refuse('tool_denied', WAKE_OFF_MESSAGE);
  }

  // Checked at call time too: the listing drops these, but a client may have a stale list or know the name.
  if (binding.disabledTools?.includes(parsed.suffix)) {
    // A connection's permissions (D129) refused it: recorded like any grant refusal (#2973).
    if (binding.targetKind === 'agent') {
      const action = CONNECTION_TOOLS.find((t) => t.tool === parsed.suffix)?.action;
      recordGrantDecision({ agentId, toolName, decision: 'refused', reason: 'no_grant', actions: action ? [action] : [], targetKind: 'connection' });
    }
    return refuse('tool_denied', `${parsed.suffix} is turned off on this connection.`);
  }

  // Validate arguments against the tool's declared inputSchema
  const schema = template.definition.inputSchema;
  if (schema && typeof schema === 'object') {
    const schemaObj = schema as Record<string, unknown>;
    const required = (schemaObj.required as string[]) || [];
    const properties = (schemaObj.properties as Record<string, { type?: string }>) || {};

    // Check required fields are present
    for (const field of required) {
      if (args[field] === undefined || args[field] === null) {
        return refuse('invalid_args', `Missing required argument: ${field}`);
      }
    }

    // Check types of provided fields
    for (const [key, value] of Object.entries(args)) {
      const propSchema = properties[key];
      if (propSchema?.type && !matchesJsonSchemaType(value, propSchema.type)) {
        return refuse('invalid_args', `Invalid type for argument "${key}": expected ${propSchema.type}, got ${typeof value}`);
      }
    }
  }

  // A group project's lead and admin tools are refused by the grant check below
  // (#3360); a tool switched off on this wire was refused above (#3176).

  const groupLifecycle = binding.targetKind === 'group-project' && ['sleep_agent', 'wake_agent', 'compact_agent', 'clear_agent'].includes(parsed.suffix);
  const remoteWake = binding.targetKind === 'agent' && parsed.suffix === WAKE_TOOL && !!remoteMachineOf(binding.targetId) && !isRemoteDispatcherWire(binding);
  if (remoteWake && (args.wake_call_id !== undefined || args.approval_request_ids !== undefined)) {
    const { wake_call_id: callId, approval_request_ids: requestIds, ...intentArgs } = args;
    if (typeof callId !== 'string' || !Array.isArray(requestIds) || !requestIds.length || requestIds.length > 2 || requestIds.some(id => typeof id !== 'string')) return refuse('invalid_args', 'A wake follow-up needs its original wake_call_id and exact approval_request_ids.');
    const denied = wakeCallFollowUpRefusal(agentId, binding.targetId, intentArgs, callId);
    if (denied) return refuse('tool_denied', denied);
    return forwardWakeAgentCall(agentId, binding.targetId, binding.targetName || binding.label, intentArgs, { callId, requestIds: requestIds as string[] });
  }
  if (!remoteWake && args.wake_call_id !== undefined) return refuse('invalid_args', 'wake_call_id belongs only to an ordinary remote wake continuation.');
  if (groupLifecycle && args.group_call_id !== undefined) {
    const refused = groupCallFollowUpRefusal(agentId, args.group_call_id);
    if (refused) return refuse('tool_denied', refused.message);
    if (typeof args.target_agent_id !== 'string' || !remoteMachineOf(args.target_agent_id)) return refuse('tool_denied', 'This group follow-up is unavailable or no longer current.');
  }
  const remoteGroup = groupLifecycle && typeof args.target_agent_id === 'string' && !!remoteMachineOf(args.target_agent_id)
    && !!template.grant && toolGrantDeclarations(template.grant).some(d => d.target === 'group_members' && d.allowRemote);
  const originalGroup = remoteGroup ? groupProjectRegistry.getSync(binding.targetId) : undefined;
  const groupRegistrationCurrent = remoteGroup ? captureGroupCallRegistration(binding.targetId) : () => false;
  const groupBasis = originalGroup && canonical([originalGroup.id, originalGroup.host, originalGroup.scope, originalGroup.createdAt]);
  const originalPolicy = remoteGroup && canonical(callerGrants(agentId)), originalRevision = remoteGroup && getAgentGrantRevision(agentId);
  const callerBasis = canonical([originalCaller?.projectPath, originalCaller?.orchestrator, originalCaller?.runtime, originalCaller?.launchAccess]);
  const bindingBasis = () => canonical([binding.agentId, binding.targetId, binding.targetKind, binding.disabledTools, binding.enabledTools]);
  const originalBinding = remoteGroup && bindingBasis();
  let bindingRetired = false, transferredGroupLifetime = false;
  let transferredWakeLifetime = false, wakeBindingRetired = false, wakeUsesApproval = false;
  const wakePolicy = remoteWake ? canonical(callerGrants(agentId)) : undefined, wakeRevision = remoteWake ? getAgentGrantRevision(agentId) : undefined;
  const wakeApprovalVersion = remoteWake ? callApprovalVersion(agentId) : undefined;
  const wakeBindingBasis = remoteWake ? bindingBasis() : undefined;
  const releaseWakeLifetime = remoteWake ? bindingManager.onChange(changed => {
    if (changed === agentId && (!bindingManager.getBindingsForAgent(agentId).includes(binding) || bindingBasis() !== wakeBindingBasis)) wakeBindingRetired = true;
  }) : () => {};
  const currentWakeSource = () => !wakeBindingRetired && agentRegistry.get(agentId) === originalCaller && originalCaller?.nonce === originalNonce
    && canonical([originalCaller?.projectPath, originalCaller?.orchestrator, originalCaller?.runtime, originalCaller?.launchAccess]) === callerBasis
    && mcpCallAccess(agentId, originalCaller?.projectPath) !== 'closed' && (!template.group || groupAllows(template.group, agentId))
    && bindingManager.getBindingsForAgent(agentId).includes(binding) && bindingBasis() === wakeBindingBasis && wakeOffered(agentId, binding)
    && canonical(callerGrants(agentId)) === wakePolicy && getAgentGrantRevision(agentId) === wakeRevision && (!wakeUsesApproval || callApprovalVersion(agentId) === wakeApprovalVersion);
  const releaseGroupLifetime = remoteGroup ? bindingManager.onChange(changed => {
    if (changed === agentId && (!bindingManager.getBindingsForAgent(agentId).includes(binding) || bindingBasis() !== originalBinding)) bindingRetired = true;
  }) : () => {};
  const currentGroupSource = () => !bindingRetired && groupRegistrationCurrent() && !!originalGroup
    && canonical([originalGroup.id, originalGroup.host, originalGroup.scope, originalGroup.createdAt]) === groupBasis
    && agentRegistry.get(agentId) === originalCaller && originalCaller?.nonce === originalNonce && mcpCallAccess(agentId, originalCaller?.projectPath) !== 'closed'
    && canonical([originalCaller?.projectPath, originalCaller?.orchestrator, originalCaller?.runtime, originalCaller?.launchAccess]) === callerBasis
    && bindingManager.getBindingsForAgent(agentId).includes(binding) && !binding.disabledTools?.includes(parsed.suffix)
    && canonical(callerGrants(agentId)) === originalPolicy && getAgentGrantRevision(agentId) === originalRevision;
  const groupFinalRefusal = () => currentGroupSource() && !groupCallFollowUpRefusal(agentId, args.group_call_id)
    ? undefined : { refuse: true as const, code: 'group_call_retired', message: 'The original group call is no longer current.' };
  try {
    if (remoteGroup) {
      const fields = ['target_agent_id', 'group_call_id', 'approval_request_ids', parsed.suffix === 'sleep_agent' ? 'force' : 'resume'];
      if (Object.keys(args).some(key => !fields.includes(key))) return refuse('invalid_args', 'This remote group call supports sleep or wake without a first prompt.');
    }

    const localized = localizeAgentArgs(template.grant, args);
    if ('message' in localized) return refuse('other_machine', localized.message);
    args = localized.args;
    const groups = await resolveGroupProjectArgs(agentId, template.grant, args);
    if ('message' in groups) return refuse('invalid_args', groups.message);
    args = groups.args;
    let targets = await resolveArgTargets(agentId, template.grant, args, groups.targets);
    if (binding.targetKind === 'group-project' && typeof args.target_agent_id === 'string' && remoteMachineOf(args.target_agent_id)
      && template.grant && toolGrantDeclarations(template.grant).some(d => d.target === 'group_members' && d.allowRemote)) {
      const { resolveGroupProjectMemberArgs } = await import('./tools/group-project-tools');
      const members = await resolveGroupProjectMemberArgs(binding.targetId, template.grant, args, targets);
      args = members.args; targets = members.targets;
    }
    const granted = checkToolGrant(agentId, template.grant, args, wireOf(binding), targets);
    if (args.hold_if_sleeping !== undefined) {
      if (parsed.suffix !== 'send_message' || binding.targetKind !== 'agent' || !remoteMachineOf(binding.targetId)
        || isRemoteDispatcherWire(binding) || typeof args.hold_if_sleeping !== 'boolean') return refuse('invalid_args', 'Held delivery is an optional boolean on an ordinary remote send_message.');
    }

    if (remoteGroup) { const refused = groupFinalRefusal(); if (refused) return refuse('tool_denied', refused.message); }
    let wireApproval: ConsumedCallApproval | undefined;
    if (granted.ok === false) {
      const context = grantApprovalContext(agentId, toolName, args, template.grant, targets, wireOf(binding));
      const outcome = remoteGroup ? await grantRefusal(agentId, toolName, granted, args, context, undefined, groupFinalRefusal)
        : await grantRefusal(agentId, toolName, granted, args, context);
      if ('refusal' in outcome) return outcome.refusal;
      wireApproval = outcome.approval;
    }
    wakeUsesApproval = !!wireApproval;

    if (remoteGroup && originalGroup && template.grant) {
      const stableArgs = structuredClone(args), grant = template.grant;
      const authorize = async () => {
        if (!currentGroupSource()) return false;
        const { resolveGroupProjectMemberArgs } = await import('./tools/group-project-tools');
        const members = await resolveGroupProjectMemberArgs(binding.targetId, grant, stableArgs, targets);
        if (!currentGroupSource() || members.args.target_agent_id !== stableArgs.target_agent_id) return false;
        const check = checkToolGrant(agentId, grant, stableArgs, wireOf(binding), members.targets);
        const context = grantApprovalContext(agentId, toolName, stableArgs, grant, members.targets, wireOf(binding));
        return approvedCall.run({ key: callKey(agentId, toolName, stableArgs), approval: wireApproval },
          () => callGrantIsApproved(agentId, toolName, stableArgs, check, context));
      };
      const wireArgs = parsed.suffix === 'sleep_agent' ? { force: stableArgs.force === true } : parsed.suffix === 'wake_agent' ? { resume: stableArgs.resume === true } : {};
      const host = originalGroup.host?.machine ?? getAnnexIdentity()?.fingerprint.toLowerCase();
      if (!host) return refuse('tool_denied', 'The original group host is unavailable.');
      transferredGroupLifetime = true;
      return forwardGroupAgentCall(agentId, stableArgs.target_agent_id as string, { version: 1, id: originalGroup.id, createdAt: originalGroup.createdAt, host }, parsed.suffix, wireArgs,
        { authorize, current: currentGroupSource, dispose: releaseGroupLifetime, ...(typeof stableArgs.group_call_id === 'string' && { callId: stableArgs.group_call_id }),
          ...(Array.isArray(stableArgs.approval_request_ids) && { requestIds: stableArgs.approval_request_ids as string[] }) });
    }

    // A wire to an agent on another machine runs there, which checks it again against its own store (#3064).
    if (binding.targetKind === 'agent' && remoteMachineOf(binding.targetId)) {
      if (isRemoteDispatcherWire(binding) && parsed.suffix === 'get_status') return remoteDispatcherWireStatus(binding.targetId);
      const address = parseAgentAddress(binding.targetId);
      const controller = address.machine ? (await import('../dispatcher-federation')).remoteFederationController(address.machine) : undefined;
      // Display metadata stays live independently of the binding’s callable key.
      const display = controller?.agentId === address.agentId ? binding.label : binding.targetName || binding.label || 'That agent';
      if (parsed.suffix === WAKE_TOOL) {
        const stableArgs = structuredClone(args);
        const authorize = () => {
          if (remoteWake && !currentWakeSource()) return false;
          const current = bindingManager.getBindingsForAgent(agentId).find(b => b.targetKind === 'agent' && b.targetId === binding.targetId);
          if (current !== binding || agentRegistry.get(agentId) !== originalCaller || originalCaller?.nonce !== originalNonce
            || mcpCallAccess(agentId, originalCaller?.projectPath) === 'closed'
            || (template.group && !groupAllows(template.group, agentId)) || current.disabledTools?.includes(WAKE_TOOL)
            || !wakeOffered(agentId, current)) return false;
          const check = checkToolGrant(agentId, template.grant, stableArgs, wireOf(current), targets);
          const context = grantApprovalContext(agentId, toolName, stableArgs, template.grant!, targets, wireOf(current));
          return approvedCall.run({ key: callKey(agentId, toolName, stableArgs), approval: wireApproval },
            () => callGrantIsApproved(agentId, toolName, stableArgs, check, context));
        };
        if (remoteWake) {
          transferredWakeLifetime = true;
          return forwardWakeAgentCall(agentId, binding.targetId, display, stableArgs, { authorize, current: currentWakeSource, dispose: releaseWakeLifetime });
        }
        return forwardAgentCall(agentId, binding.targetId, display, parsed.suffix, stableArgs, undefined, undefined, authorize);
      }
      if (args.hold_if_sleeping === true) {
        const policy = canonical(callerGrants(agentId)), revision = getAgentGrantRevision(agentId), approvalVersion = callApprovalVersion(agentId);
        const stableArgs = structuredClone(args);
        const context = grantApprovalContext(agentId, toolName, stableArgs, template.grant, targets, wireOf(binding));
        const connection = connectionAuthority({ agentId }, { agentId: address.agentId, machineId: address.machine });
        const connectionBasis = canonical(connection);
        const current = () => agentRegistry.get(agentId) === originalCaller && originalCaller?.nonce === originalNonce
          && getAgentGrantRevision(agentId) === revision && canonical(callerGrants(agentId)) === policy
          && mcpCallAccess(agentId, originalCaller?.projectPath) !== 'closed'
          && bindingManager.getBindingsForAgent(agentId).find(value => value.targetKind === binding.targetKind && value.targetId === binding.targetId) === binding
          && !binding.disabledTools?.includes('send_message')
          && callApprovalVersion(agentId) === approvalVersion
          && canonical(connectionAuthority({ agentId }, { agentId: address.agentId, machineId: address.machine })) === connectionBasis
          && approvedCall.run({ key: callKey(agentId, toolName, stableArgs), approval: wireApproval }, () =>
            callGrantIsApproved(agentId, toolName, stableArgs, checkToolGrant(agentId, template.grant, stableArgs, wireOf(binding), targets), context));
        const approval = wireApproval && await heldMessageApprovalFactory({ approval: wireApproval, context, callerId: agentId, projectPath: originalCaller!.projectPath,
          targetId: binding.targetId, args: stableArgs, current, policy: async () => ({
            grants: await effectiveAgentGrants(originalCaller!.projectPath, agentId), revision, connection,
          }) });
        return forwardAgentCall(agentId, binding.targetId, display, parsed.suffix, stableArgs, undefined, undefined, current, approval);
      }
      return forwardAgentCall(agentId, binding.targetId, display, parsed.suffix, args);
    }

    return withSettingsSurface('mcp', agentId, () => withLocalCausalCall(agentId, args, () => template.handler(binding.targetId, agentId, args)));
  } finally {
    if (!transferredGroupLifetime) releaseGroupLifetime();
    if (!transferredWakeLifetime) releaseWakeLifetime();
  }
}

/**
 * Runs one of this machine's agent wire tools for a caller on another machine
 * (#3064), once that machine and this one have both checked the call. The
 * caller has no binding here; the tool reads who it is from the call context.
 */
export async function runAgentToolForRemoteCaller(tool: string, targetId: string, callerId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const template = toolTemplates.get('agent')?.find((t) => t.nameSuffix === tool);
  if (!template) return refuse('unknown_tool', `Unknown tool action: ${tool}`);
  const schema = template.definition.inputSchema as Record<string, unknown> | undefined;
  const required = (schema?.required as string[]) || [];
  for (const field of required) {
    if (args[field] === undefined || args[field] === null) return refuse('invalid_args', `Missing required argument: ${field}`);
  }
  const properties = (schema?.properties as Record<string, { type?: string }>) || {};
  for (const [key, value] of Object.entries(args)) {
    const propSchema = properties[key];
    if (propSchema?.type && !matchesJsonSchemaType(value, propSchema.type)) {
      return refuse('invalid_args', `Invalid type for argument "${key}": expected ${propSchema.type}, got ${typeof value}`);
    }
  }
  return withSettingsSurface('mcp', callerId, () => template.handler(targetId, callerId, args));
}

/** What the grant check needs about a wire. */
function wireOf(binding: McpBinding): GrantCheckWire {
  return {
    binding,
    ...(binding.targetKind === 'agent' && remoteMachineOf(binding.targetId) && { wakeOn: connectionWakeOn(binding) }),
    ...(binding.targetKind === 'group-project' && { groupMetadata: groupProjectRegistry.getSync(binding.targetId)?.metadata }),
  };
}

/**
 * A call no grant covers (#2968), or one the user is asked about first
 * (#2970). An approval retains the user's original scope; a refusal never
 * says whether the target exists.
 */
async function grantRefusal(agentId: string, toolName: string, check: Extract<GrantCheck, { ok: false }>, args: Record<string, unknown>, context: string, closePreview?: unknown, finalCheck?: () => AskFirstRefusal | undefined): Promise<{ refusal: McpToolResult } | { approval: ConsumedCallApproval }> {
  if (check.reason === 'ask_first') {
    const description = closePreview
      ? `Close this registration only. Agents and files stay untouched; re-adding restores the project. ${args.force === true ? 'WARNING: force allows the work at risk below.' : ''}\n${JSON.stringify(closePreview, null, 2)}` : undefined;
    const outcome = finalCheck
      ? await askFirst(agentId, toolName, args, check.asks, context, undefined, description, finalCheck)
      : closePreview ? await askFirst(agentId, toolName, args, check.asks, context, undefined, description)
        : await askFirst(agentId, toolName, args, check.asks, context);
    if (outcome.kind === 'refused') return { refusal: { content: [{ type: 'text', text: JSON.stringify({ code: outcome.refusal.code, message: outcome.refusal.message }) }], isError: true } };
    if (outcome.kind === 'approved') return { approval: outcome.approval };
    // Only a new request is recorded: a retry while it waits, or a request that couldn't be placed, isn't an ask.
    if (outcome.created) recordGrantDecision({ agentId, toolName, decision: 'asked', reason: 'ask_first', actions: [...new Set(check.asks.map((a) => a.action))] });
    return { refusal: refuse('ask_first', outcome.text) };
  }
  appLog('core:mcp', 'info', 'Tool call refused: no Clubhouse permission covers it', { meta: { agentId, toolName, reason: check.reason } });
  recordGrantDecision({ agentId, toolName, decision: 'refused', reason: check.reason, actions: check.action ? [check.action] : [], ...(check.targetKind && { targetKind: check.targetKind }) });
  if (toolName === 'create_managed_agent' && args.connectToDispatcher === true) {
    const receiptId = randomUUID();
    const recorded = recordDispatcherControl({ tool: toolName, actorId: agentId, targets: [], requested: { receiptId }, outcome: 'refused', code: check.reason });
    return { refusal: refuse('no_grant', JSON.stringify({
      status: 'refused', connectedToDispatcher: false, receipt: { id: receiptId, outcome: 'refused' }, error: check.message,
      ...(!recorded && { audit_warning: 'Local telemetry recording is off, so this is not in the audit record.' }),
    })) };
  }
  return { refusal: refuse('no_grant', check.message) };
}

// Admin membership lives in group-project metadata (not in bindingManager, so
// its version counter doesn't change). Refresh scoped tool lists whenever a
// group project changes so role-based gating takes effect immediately.
groupProjectRegistry.onChange(() => invalidateToolListCache());

// Tool groups are not bindings either: drop the agent's cached list when its
// orchestration or crossProject gate flips. The bridge server sends tools/list_changed.
onOrchestrationGateChange((agentId) => { toolListCache.delete(agentId); });

/** For testing: every `kind:name` the annotation catalog classifies. */
export function _annotationCatalogKeysForTesting(): string[] {
  return Object.entries(TOOL_ANNOTATIONS).flatMap(([kind, byName]) => Object.keys(byName ?? {}).map((name) => `${kind}:${name}`));
}

/** For testing: clear all registered templates and global tools. */
export function _resetForTesting(): void {
  resetGroupCallRegistrationsForTesting();
  handoffParticipantCheck = () => false;
  connectedToDispatcher = () => false;
  toolTemplates.clear();
  globalTools.clear();
  toolListCache.clear();
}
