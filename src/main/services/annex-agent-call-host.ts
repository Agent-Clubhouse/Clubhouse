import { deliverToAgent } from './deliver-to-agent';
import { formatAgentAddress } from '../../shared/agent-address';
import type { McpToolResult } from './clubhouse-mcp/types';
import { callerGrants, decideGrant } from './clubhouse-mcp/grant-check';
import { remoteFederationController } from './dispatcher-federation';
import { isNetworkComputer, type AuthorizedProjectCatalog, type ProjectCatalogReadContext } from './annex-agent-calls';
import * as annexPeers from './annex-peers';
import { readAgentConfig } from './agent-config-reader';
import { activeAgentLinks } from '../../shared/connection-grants';
import { evaluateGrant, type GrantCallTarget, type GrantDecision } from '../../shared/agent-grants';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type { DeliveryOutboxItem } from './annex-delivery-store';
import { effectiveAgentGrants } from './agent-grants-service';
import { agentRegistry } from './agent-registry';
import { getDurableConfig, peekDurableConfigs } from './agent-config';
import { connectionAuthority } from './connection-grants-store';
import { getDispatcherPath, getDispatcherState, isDispatcherAgentId, isDispatcherChatAgentId } from './dispatcher/dispatcher-service';
import { peekProjects, peekProjectsChecked, projectRegistryMutationState } from './project-store';
import type { AnnexDeliveryFailure } from '../../shared/annex-delivery';
import { getAgentRuntime } from './agent-runtime';
import { actionsReady, recordExternalRun } from './actions';
import { federationMessageDirection, federationRequestRouter } from './dispatcher-federation-policy';
import { remoteDispatcherPermissionHash } from './dispatcher-remote-permissions';
import { federatedRequests } from './dispatcher-federation-runtime';
import { getDefaultBranch } from './git-service';
import { getIdentity } from './annex-identity';
import { peekStatusSettings } from './annex-settings';
import { captureReadOnlyProjectWitness } from './read-only-agent-target-witness';
import { ProjectReadApprovalStore, type ProjectReadApprovalHandle } from './annex-project-read-approval';
import { getAgentGrantRevision } from './agent-grants-store';
import { authorizeRemoteGrant } from './remote-grant-approval';
import { readHeldAgentIdentity } from './held-agent-identity';
import { heldMessageApprovalMatches } from './held-message-approval';
import { canonical } from '../../shared/canonical';
import { readScopedObservedEvents, type ReadScribeEventsOptions } from './scribe/event-collector';

/** Recovered work uses saved grants too: a sleeping sender is not revoked. */
export async function authorizeQueuedAnnexCall(item: DeliveryOutboxItem): Promise<{ allowed: true } | { allowed: false; reason: string; notReady?: true }> {
  const callerId = item.body.from.agentId;
  const refuse = (reason: string) => ({ allowed: false as const, reason });
  if (item.body.heldMessage) {
    try {
      if (!item.heldSender || canonical(readHeldAgentIdentity(item.heldSender.projectPath, callerId)) !== canonical(item.heldSender)) return refuse('The saved sender changed after this held message was admitted.');
    } catch { /* telemetry-exempt: unreadable saved identity refuses delivery without recovery. */ return refuse('The saved sender is unavailable.'); }
  }
  if (isDispatcherChatAgentId(callerId)) return refuse('The Dispatcher chat cannot deliver controller messages.');
  let projectPath = agentRegistry.get(callerId)?.projectPath;
  if (isDispatcherAgentId(callerId)) {
    const state = getDispatcherState();
    if (!state.enabled || !state.path) return refuse('The sending Dispatcher was turned off.');
    projectPath = state.path;
  }

  // The controller is outside projectStore. Its in-memory identity can be
  // absent during startup/reload even though its durable sender still exists.
  if (!projectPath) {
    const dispatcherPath = getDispatcherPath();
    if ((await peekDurableConfigs(dispatcherPath)).some((a) => a.id === callerId && !isDisposedAgent(a))) {
      if (!getDispatcherState().enabled) return refuse('The sending Dispatcher was turned off.');
      projectPath = dispatcherPath;
    }
  }
  if (!projectPath) {
    for (const project of await peekProjects()) {
      if ((await peekDurableConfigs(project.path)).some((a) => a.id === callerId && !isDisposedAgent(a))) {
        projectPath = project.path;
        break;
      }
    }
  }
  if (!projectPath) return refuse('The sending agent no longer has saved permissions.');
  if (item.body.heldMessage && projectPath !== item.heldSender?.projectPath) return refuse('The held message belongs to a different saved sender project.');
  const config = await getDurableConfig(projectPath, callerId);
  if (!config || isDisposedAgent(config)) return refuse('The sending agent was removed.');
  const grants = await effectiveAgentGrants(projectPath, callerId);
  if (item.body.heldMessage) {
    try {
      if (!item.heldSender || canonical(readHeldAgentIdentity(item.heldSender.projectPath, callerId)) !== canonical(item.heldSender)) return refuse('The saved sender changed while checking this held message.');
    } catch { /* telemetry-exempt: unreadable saved identity refuses delivery without recovery. */ return refuse('The saved sender is unavailable.'); }
  }
  if (item.remoteDispatcherAuthorization) {
    if (!['send_message', 'send_file'].includes(item.body.tool)
      || federationRequestRouter()?.allowed(item.machine, item.body.args, item.body.tool) === false) return refuse('The receiving Dispatcher or its controller connection is unavailable.');
    // The sender's own permission is final whatever the receiver's state, so it is checked first.
    const decision = evaluateGrant({ caller: { kind: 'agent', agentId: callerId, projectPath }, action: 'agent.message', target: { kind: 'agent', remoteDispatcher: true } }, grants);
    if (decision.outcome === 'refuse' || remoteDispatcherPermissionHash(callerId, grants) !== item.remoteDispatcherAuthorization.policyHash) {
      return refuse('The sender permission changed after this delivery was approved.');
    }
    if (federationMessageDirection({ agentId: callerId }, { agentId: item.body.to, machineId: item.machine })) return { allowed: true };
    // A member whose Dispatcher is restarting publishes no controller, or one not yet enabled (#3829).
    // Only that waits; a removed member or a different controller is final.
    const published = remoteFederationController(item.machine);
    if (isNetworkComputer(item.machine) && (!published?.agentId || published.agentId === item.body.to) && !published?.enabled) {
      return { allowed: false, reason: 'The receiving Dispatcher has not published its controller yet.', notReady: true };
    }
    return refuse('The receiving Dispatcher or its controller connection is unavailable.');
  }
  const direction = connectionAuthority({ agentId: callerId }, { agentId: item.body.to, machineId: item.machine });
  if (!direction && isDispatcherAgentId(callerId) && isNetworkComputer(item.machine) && !remoteFederationController(item.machine)?.agentId
    && !!federatedRequests()?.namesController(item.machine, item.body.to)) {
    // This Dispatcher's controller link to a member that hasn't published its controller yet: a restart (#3829).
    // Only work already addressed to that member's controller waits; a project agent target is final.
    // It waits only while the sender's own grant still allows it; anything else is final.
    const waiting = evaluateGrant({ caller: { kind: 'agent', agentId: callerId, projectPath }, action: 'agent.message', target: { kind: 'agent', relations: ['connected'] } }, grants);
    return waiting.outcome === 'allow'
      ? { allowed: false, reason: 'The receiving Dispatcher has not published its controller yet.', notReady: true }
      : refuse('The sender no longer has an Allow grant for agent.message on this connection.');
  }
  if ((!direction?.link && !direction?.cardLink && !activeAgentLinks(direction).length) || direction.disabledTools.includes(item.body.tool)) return refuse('The sender connection or its tool permission was removed.');
  const decision = evaluateGrant({
    caller: { kind: 'agent', agentId: callerId, projectPath },
    action: 'agent.message',
    target: { kind: 'agent', relations: config.parentAgentId === `${item.body.to}@${item.machine}` ? ['parent'] : ['connected'] },
  }, grants);
  if (item.heldApprovalReceipt || item.heldApprovalSpent) {
    return decision.outcome !== 'refuse' && heldMessageApprovalMatches(item, { grants, revision: getAgentGrantRevision(callerId), connection: direction })
      ? { allowed: true } : refuse('The held-message approval or its original permission changed or was already used.');
  }
  return decision.outcome === 'allow' ? { allowed: true } : refuse('The sender no longer has an Allow grant for agent.message on this connection.');
}

const FAILURE_REASONS: Record<string, string> = {
  held_message_expired: 'Not delivered: expired after 24 hours.',
  held_message_capacity: 'The held-message queue is full. No older message was dropped.',
  sender_cancelled: 'Not delivered: cancelled by the sender.',
  cancellation_unconfirmed: 'Cancellation could not confirm whether earlier input was accepted. No new attempt will be sent.',
  held_delivery_unconfirmed: 'Input acceptance is unknown; this held message will not be retried.',
  held_source_unavailable: 'Not delivered: current sender authorization could not be confirmed.',
  held_revocation_pending: 'Authorization was withdrawn. Cancellation is pending; prior input acceptance is not yet confirmed. No new input will be sent.',
  target_sleeping: 'The recipient is sleeping. Wake it first, then send new work. This delivery will not retry.',
  expired: 'No receiving-tool receipt arrived within seven days.',
  authorization_revoked: 'The sender connection or permission was revoked.',
  peer_revoked: 'The target computer was removed from the Annex Network.',
  receiver_interrupted: 'The receiver restarted during delivery; input acceptance is unknown.',
  runtime_queued: 'The receiving runtime queued input; final dispatch is unconfirmed.',
  durable_delivery_unsupported: 'The other computer needs an update before durable delivery can resume.',
  pairing_changed: 'The network pairing changed; this delivery was not sent under the new pairing.',
  legacy_delivery_unverified: 'This pending delivery predates durable receipts; earlier acceptance is unconfirmed.',
  missing_durable_receipt: 'The other computer answered without a durable receiving-tool receipt.',
};

/** Repeated callbacks replace one history row and reuse one native-chat correlation. */
export async function reportAnnexDeliveryFailure(notice: AnnexDeliveryFailure): Promise<boolean> {
  if (!actionsReady()) return false;
  const reason = FAILURE_REASONS[notice.reason ?? ''] ?? (notice.state === 'indeterminate'
    ? 'Input may have been accepted; automatic redelivery is disabled.'
    : 'The receiving computer refused this delivery.');
  const id = `annex-delivery:${notice.callId}`;
  const detail = `Annex delivery to ${notice.targetId}: ${reason}`;
  const at = Date.parse(notice.updatedAt);
  await recordExternalRun({
    id, actionId: id, externalSource: 'annex_delivery',
    owner: isDispatcherAgentId(notice.callerId) ? { kind: 'dispatcher' } : { kind: 'agent', agentId: notice.callerId },
    trigger: { kind: 'manual', at, detail: 'Annex delivery receipt' },
    chain: [], startedAt: at, endedAt: at,
    outcome: notice.state === 'expired' ? 'expired' : 'failed', reason: detail,
    steps: [{ kind: 'message', outcome: 'failed', agentId: notice.targetId, detail }],
  });
  const runtime = getAgentRuntime(notice.callerId);
  if (!runtime?.isRunning()) return false;
  if (runtime.kind === 'chat') {
    const transcript = await runtime.readTranscript();
    const previous = transcript.events?.find((e) => e.type === 'user_message' && e.data.clientCommandId === id);
    if (previous?.type === 'user_message') {
      if (previous.data.delivery !== 'queued') return true;
      const messageId = previous.data.queuedWith ?? previous.data.messageId;
      return !!messageId && !!transcript.events?.some((e) => e.type === 'queue_state'
        && e.data.transition.status === 'delivered' && e.data.transition.messageIds.includes(messageId));
    }
    if (runtime.getState() !== 'idle' || runtime.hasPendingWork?.()) return false;
  }
  const outcome = await deliverToAgent(runtime, `[Clubhouse] ${detail} delivery_id=${notice.callId}. ${notice.state === 'indeterminate' ? 'Inspect the target before sending new work under a new key.' : 'Use get_delivery for the retained state.'}`, {
    asleep: 'refuse', busy: 'send', options: { source: 'mcp', taskId: id, clientCommandId: id,
    routed: [{ fromClubhouse: true, text: detail }],
  } }, { getRuntime: () => runtime, isStoppingError: () => false });
  return outcome.outcome === 'sent' && outcome.result.delivery !== 'queued';
}

/** The identity published by this pinned member, never a model-supplied name or flag. */
export function isConfigDispatcher(machine: string, agentId: string): boolean {
  const controller = remoteFederationController(machine);
  return isNetworkComputer(machine) && controller?.enabled === true && controller.agentId === agentId;
}

/**
 * Host-side cross-computer authorization for `agent.observe` (#4750):
 * enforces the host's grants identically to local checks while refusing
 * unpaired, revoked, or pending peers before consulting any saved grants.
 */
export function decideRemoteObserveGrant(
  machine: string,
  agentId: string,
  target: GrantCallTarget,
): GrantDecision {
  const fp = machine.toLowerCase();
  const peer = annexPeers.listPeers().find((p) => p.fingerprint.toLowerCase() === fp);
  if (!isNetworkComputer(machine) || peer?.networkPending) return { outcome: 'refuse', reason: 'no_grant' };
  const address = formatAgentAddress({ agentId, machine });
  const dispatcher = isConfigDispatcher(machine, agentId);
  let resolvedTarget = target;
  if (target.kind === 'agent' && target.agentId) {
    const direction = connectionAuthority({ agentId, machineId: machine }, { agentId: target.agentId });
    const connected = !!(direction?.link || direction?.cardLink || activeAgentLinks(direction).length);
    const relations = (target.relations ?? []).filter((r) => r !== 'connected');
    resolvedTarget = { ...target, relations: connected ? [...relations, 'connected'] : relations };
  }
  return decideGrant(address, 'agent.observe', resolvedTarget, dispatcher);
}

/**
 * Strictly read-only remote observation under host-side `agent.observe` checks (#4752).
 * Uses the exact same scoped reader and grant semantics as local `readObservedEventsForCaller`
 * (no remote-only gates, never triggers token-spending work or state mutations).
 */
export function readObservedEventsForRemoteCaller(
  machine: string,
  agentId: string,
  target: GrantCallTarget,
  options: ReadScribeEventsOptions = {},
): McpToolResult {
  const refused = (): McpToolResult => ({
    content: [{ type: 'text', text: 'This host does not allow agent.observe on that target.' }],
    isError: true,
  });
  if (decideRemoteObserveGrant(machine, agentId, target).outcome !== 'allow') return refused();
  const result = readScopedObservedEvents(target, options);
  return decideRemoteObserveGrant(machine, agentId, target).outcome === 'allow'
    ? { content: [{ type: 'text', text: JSON.stringify(result) }] }
    : refused();
}

/** Recheck the host's own permission immediately before returning any configuration bytes. */
export async function readConfigForRemoteCaller(machine: string, agentId: string, targetId: string,
  tool: 'read_agent_config' | 'list_settings' | 'read_settings' = 'read_agent_config', args: Record<string, unknown> = {}): Promise<McpToolResult> {
  const address = formatAgentAddress({ agentId, machine });
  const settingsRead = tool !== 'read_agent_config';
  if (settingsRead && !isConfigDispatcher(machine, agentId)) return {
    content: [{ type: 'text', text: 'Only a Dispatcher can read another agent’s settings, the same as on this computer.' }], isError: true,
  };
  const allowed = () => {
    if (!isNetworkComputer(machine)) return false;
    const direction = connectionAuthority({ agentId, machineId: machine }, { agentId: targetId });
    const connected = !!(direction?.link || direction?.cardLink || activeAgentLinks(direction).length);
    const dispatcher = isConfigDispatcher(machine, agentId);
    if ((settingsRead && !dispatcher) || (!connected && !dispatcher) || direction?.disabledTools.includes(tool)) return false;
    return decideGrant(address, 'agent.read', { kind: 'agent', agentId: targetId, relations: connected ? ['connected'] : [] }, dispatcher).outcome === 'allow';
  };
  const refused = (): McpToolResult => ({ content: [{ type: 'text', text: 'The receiving host does not allow agent.read on that target.' }], isError: true });
  if (!allowed()) return refused();
  try {
    const result = tool === 'read_agent_config' ? await readAgentConfig(targetId)
      : await (await import('./remote-settings-reader')).readRemoteSettings(targetId, tool, args);
    return allowed() ? { content: [{ type: 'text', text: JSON.stringify(result) }] } : refused();
  } catch {
    // telemetry-exempt: read failure returned without configuration content or source paths
    return { content: [{ type: 'text', text: 'The target configuration could not be read on its computer.' }], isError: true };
  }
}

const projectReadApprovals = new ProjectReadApprovalStore(authorizeRemoteGrant);

/** Only primitives/one target witness survive the human wait, never catalog/result arrays. */
function projectReadApprovalAuthority(machine: string, address: string, identity: string, policy: string, revision: string, generation: number,
  project: { id: string; path: string }, assertOperationCurrent: () => void): () => void {
  const witness = captureReadOnlyProjectWitness({ id: project.id, path: project.path, name: '' }); // Receipt selects by ID/path; no private display fields are retained.
  return () => {
    assertOperationCurrent();
    const registry = projectRegistryMutationState();
    if (registry.pending || registry.generation !== generation || getIdentity()?.fingerprint.toLowerCase() !== identity
      || !isNetworkComputer(machine) || getAgentGrantRevision(address) !== revision || JSON.stringify(callerGrants(address)) !== policy || !witness.current()) throw new Error('project_read_operation_retired');
  };
}

/** Project catalog for an authenticated foreign principal; never a human snapshot. */
export async function readProjectsForRemoteCaller(machine: string, agentId: string, assertAuthorized: () => void, context?: ProjectCatalogReadContext): Promise<AuthorizedProjectCatalog> {
  const address = formatAgentAddress({ agentId, machine });
  const refused = (): AuthorizedProjectCatalog => ({ result: { content: [{ type: 'text', text: 'The original authority or registered project catalog changed while reading.' }], isError: true }, assertCurrent: assertAuthorized });
  const unavailable = (): AuthorizedProjectCatalog => ({ result: { content: [{ type: 'text', text: 'The current registered project catalog is unavailable. No project data was returned.' }], isError: true }, assertCurrent: assertAuthorized });
  try {
    assertAuthorized();
    const identity = getIdentity()?.fingerprint.toLowerCase();
    if (!identity || !isNetworkComputer(machine)) return refused();
    const originalPolicy = JSON.stringify(callerGrants(address)), originalRevision = getAgentGrantRevision(address);
    const registry = projectRegistryMutationState();
    if (registry.pending) return unavailable();
    const current = () => {
      assertAuthorized();
      const now = projectRegistryMutationState();
      if (getIdentity()?.fingerprint.toLowerCase() !== identity || !isNetworkComputer(machine)
        || now.pending || now.generation !== registry.generation || getAgentGrantRevision(address) !== originalRevision || JSON.stringify(callerGrants(address)) !== originalPolicy) throw new Error('project_read_policy_changed');
    };
    const initial = await peekProjectsChecked({ strict: true });
    current();
    if (!initial.readable) return unavailable();
    const registered = initial.projects;
    const decisions = () => registered.map(project => decideGrant(address, 'project.read', { kind: 'project', projectPath: project.path }));
    const originalDecisions = decisions();
    const originalCatalog = JSON.stringify(registered.map(({ id, path, name, displayName }) => ({ id, path, name, displayName })));
    const projects: Array<{ id: string; name: string; path: string; defaultBranch: string | null }> = [];
    const scope = context && { machine, callerId: agentId, epoch: context.epoch };
    const approvals: ProjectReadApprovalHandle[] = [];
    let approvedId: string | undefined, approvalCurrent = () => {};
    if (context?.followUp && scope) {
      const target = projectReadApprovals.target(scope, context.followUp);
      const row = target && registered.find(project => project.id === target.id && project.path === target.path);
      if (!row) return refused();
      const resumed = await projectReadApprovals.resume(scope, context.followUp, row, current);
      current(); approvalCurrent = resumed.assertCurrent;
      if (resumed.pending) approvals.push(resumed.pending);
      else if (resumed.allowed) approvedId = row.id;
      else return refused();
    }

    for (let i = 0; i < registered.length; i++) {
      const project = registered[i];
      if (originalDecisions[i].outcome === 'ask' && context && !context.followUp) {
        const handle = await projectReadApprovals.begin({ machine, callerId: agentId, epoch: context.epoch,
          project: { id: project.id, path: project.path, name: project.name },
          assertAuthorized: projectReadApprovalAuthority(machine, address, identity, originalPolicy, originalRevision, registry.generation, project, context.assertOperationCurrent) });
        current(); if (handle) approvals.push(handle);
      }
      if (originalDecisions[i].outcome !== 'allow' && approvedId !== project.id) continue;
      current(); approvalCurrent();
      if (approvedId !== project.id && decideGrant(address, 'project.read', { kind: 'project', projectPath: project.path }).outcome !== 'allow') return refused();
      let defaultBranch: string | null;
      try { defaultBranch = await getDefaultBranch(project.path); }
      catch { defaultBranch = null; /* telemetry-exempt: unavailable read-only Git metadata is represented as unknown. */ }
      current();
      projects.push({ id: project.id, name: project.displayName || project.name, path: project.path, defaultBranch });
    }
    const final = await peekProjectsChecked({ strict: true });
    current();
    if (!final.readable) return unavailable();
    const currentCatalog = final.projects;
    if (getIdentity()?.fingerprint.toLowerCase() !== identity || !isNetworkComputer(machine)
      || JSON.stringify(currentCatalog.map(({ id, path, name, displayName }) => ({ id, path, name, displayName }))) !== originalCatalog
      || decisions().some((decision, i) => decision.outcome !== originalDecisions[i].outcome)) return refused();
    const denied = originalDecisions.some(decision => decision.outcome === 'refuse');
    const askFirst = originalDecisions.some((decision, i) => decision.outcome === 'ask' && registered[i].id !== approvedId);
    return { result: { content: [{ type: 'text', text: JSON.stringify({
      machine: { fingerprint: identity, name: peekStatusSettings()?.alias || identity }, observedAt: new Date().toISOString(),
      projects, hiddenCount: registered.length - projects.length,
      access: { denied, askFirst, approvalRequested: approvals.length > 0, ...(context && { approvals }),
        ...(context?.followUp && { followUp: { ...context.followUp, status: approvals.length ? 'needs_approval' : 'consumed' } }) },
    }) }] }, assertCurrent: () => { current(); approvalCurrent(); } };
  } catch {
    // telemetry-exempt: authority/read errors return no project identities or native details.
    return refused();
  }
}
