/** The production controller receiver, shared with the transport integration test. */
import { FederationRefusal } from '../../shared/dispatcher-federation-requests';
import { getAgentRuntime } from './agent-runtime';
import { federationTurnOpen, withFederationInput } from './dispatcher-federation-context';
import { countFederatedDuplicate, federatedRequests, receiveFederatedNewsCause, receiveFederatedRequest } from './dispatcher-federation-runtime';
import { captureControllerPublication, isNetworkComputer, remoteMachineOf, validDispatcherReadArgs, type AgentCallRefusal, type AgentToolRunResult, type AuthorizedProjectCatalog, type DispatcherAgentCallReceiver, type DispatcherReadRequest } from './annex-agent-calls';
import { onFederationControllersChanged, remoteFederationController } from './dispatcher-federation';
import { onDevicePresenceChanged } from './annex-device-signal';
import * as annexPeers from './annex-peers';
import { FEDERATION_DISPATCHER_RUN_TOOLS, FEDERATION_READ_TOOLS, federationDirection, federationMessageDirection, onFederationStatusChanged } from './dispatcher-federation-policy';
import { callerGrants } from './clubhouse-mcp/grant-check';
import { getAgentGrantRevision } from './agent-grants-store';
import { getDispatcherAgentId, isDispatcherEnabled, onDispatcherChanged, wakeDispatcherController } from './dispatcher/dispatcher-service';
import { buildToolName, callTool, preflightDispatcherTool, refusalReasonOf, runAgentToolForRemoteCaller } from './clubhouse-mcp/tool-registry';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { observeAskOutcomes } from './clubhouse-mcp/ask-outcome-observer';
import { runOwnDispatcherControl, type OwnControlTool } from './federation-own-control';
import { isValidDispatcherProviderArgs } from './dispatcher-provider-control';
import { agentRegistry } from './agent-registry';
import { runForRemoteOrigin } from './clubhouse-mcp/ask-origin';
import { assertRemoteManagementAuthority, RemoteManagementAuthorityError, withRemoteManagementAuthority } from './remote-management-authority';

/** A remote-supplied name on a card a person reads: one short line, no control characters (#4169 review). */
// eslint-disable-next-line no-control-regex -- Remote display names must remove control characters and remain a single readable line.
const cardName = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64) || 'unknown';

/** The calling controller as Needs you names it: its Dispatcher on its computer (#4138). */
function originOf(callerId: string, machine: string): { name: string; machineName: string } {
  const name = remoteFederationController(machine)?.displayName || 'Dispatcher';
  const machineName = annexPeers.listPeers().find((p) => p.fingerprint.toLowerCase() === machine.toLowerCase())?.alias || machine;
  return { name: cardName(`${cardName(name)} (${cardName(callerId)})`), machineName: cardName(machineName) };
}

/**
 * Existing not-ready replies (#4011). Off requires a person to enable it. Admitted remote demand attempts
 * a lazy wake first; asleep remains the fallback when preflight refuses, startup fails or registration retires.
 */
export const DISPATCHER_OFF_TEXT = 'That computer\'s Dispatcher is off. A person turns it on there. Nothing ran.';
export const DISPATCHER_ASLEEP_TEXT = 'That computer\'s Dispatcher is asleep. Wake it with its wake_agent tool, which works across computers, then call again. Nothing ran.';
function dispatcherNotReady(dispatcherId: string): 'dispatcher_off' | 'dispatcher_asleep' | undefined {
  if (!isDispatcherEnabled()) return 'dispatcher_off';
  return agentRegistry.get(dispatcherId) ? undefined : 'dispatcher_asleep';
}
const notReadyText = (reason: 'dispatcher_off' | 'dispatcher_asleep') => reason === 'dispatcher_off' ? DISPATCHER_OFF_TEXT : DISPATCHER_ASLEEP_TEXT;

/**
 * Lead is retired (#5646). An older build that still follows this computer
 * sends its news as `send_message` with a `news` field; it's refused as a
 * computer that isn't the lead always refused it, so that computer shows the
 * news in its own chat.
 */
const notLead = (): AgentToolRunResult => ({
  content: [{ type: 'text', text: 'This computer’s Dispatcher isn’t the lead, so news goes to its own computer’s chat.' }],
  isError: true, annexDelivery: { state: 'refused', reason: 'not_lead' },
});

const pendingWakes = new Map<string, Promise<void>>();
async function wakeForDemand(id: string): Promise<boolean> {
  let pending = pendingWakes.get(id);
  if (!pending) {
    pending = wakeDispatcherController();
    pendingWakes.set(id, pending);
    void pending.finally(() => { if (pendingWakes.get(id) === pending) pendingWakes.delete(id); }).catch(() => {}); // telemetry-exempt: caller returns the existing not-ready refusal
  }
  try { await pending; } catch {
    // telemetry-exempt: caller returns the existing not-ready refusal
    return false;
  }
  return !dispatcherNotReady(id);
}

export const federationReceiver: DispatcherAgentCallReceiver = {
  duplicate: countFederatedDuplicate,
  isTarget: (id) => id === getDispatcherAgentId(),
  isAvailable: () => isDispatcherEnabled(),
  receive: async (request) => {
    const caller = { agentId: request.origin.agentId, machineId: request.origin.machineId };
    const controller = federationDirection(caller, { agentId: request.targetId });
    const directNews = ['send_message', 'send_file'].includes(request.tool) && federationMessageDirection(caller, { agentId: request.targetId });
    // A member whose controller this computer hasn't learned yet, from a restart on either side (#3829):
    // nothing ran, so the sender retries until its own expiry instead of refusing for good.
    if (!controller && !directNews && request.targetId === getDispatcherAgentId() && isNetworkComputer(caller.machineId!)
      && !remoteFederationController(caller.machineId!)?.agentId) return {
      content: [{ type: 'text', text: 'This computer has not learned the sending controller yet.' }],
      isError: true, annexDelivery: { state: 'retry_later', reason: 'target_not_ready' },
    };
    if (!controller && (!directNews || request.args.news !== undefined)) return {
      content: [{ type: 'text', text: 'That controller is not connected through this computer’s Annex Network membership.' }],
      isError: true, annexDelivery: { state: 'refused', reason: 'not_connected' },
    };
    if ((['send_message', 'send_file', 'hand_off_request'].includes(request.tool) || FEDERATION_DISPATCHER_RUN_TOOLS.has(request.tool)) && federatedRequests()?.allowed(caller.machineId!, request.args, request.tool) === false) return {
      content: [{ type: 'text', text: 'This controller connection is paused after a fixed limit was reached.' }],
      isError: true, annexDelivery: { state: 'refused', reason: 'controller_link_paused' },
    };
    if (request.tool === 'hand_off_request') return receiveFederatedRequest(request);
    if (['send_message', 'send_file'].includes(request.tool) && (request.tool === 'send_file' || getAgentRuntime(request.targetId)?.kind !== 'chat') && federationTurnOpen(request.targetId)) return {
      content: [{ type: 'text', text: 'Waiting for the receiving controller to finish its current turn.' }],
      isError: true, annexDelivery: { state: 'retry_later', reason: 'target_not_ready' },
    };
    let input: Awaited<ReturnType<typeof receiveFederatedNewsCause>>;
    if (request.tool === 'send_message' || request.tool === 'send_file') {
      try { input = await receiveFederatedNewsCause(request); }
      catch (err) { return { content: [{ type: 'text', text: err instanceof FederationRefusal ? JSON.stringify({ error: err.details() }) : err instanceof Error ? err.message : String(err) }], isError: true, annexDelivery: { state: 'refused', reason: err instanceof FederationRefusal ? err.code : 'controller_limit' } }; }
    }
    if (FEDERATION_DISPATCHER_RUN_TOOLS.has(request.tool)) return runManagement(request.targetId, request.tool, request.args, caller as { agentId: string; machineId: string });
    const run = (args: Record<string, unknown>) => {
      const deliver = () => runAgentToolForRemoteCaller(request.tool, request.targetId, `${caller.agentId}@${caller.machineId}`, args);
      return input ? withFederationInput(input, deliver) : deliver();
    };
    const result: AgentToolRunResult = request.tool === 'send_message' && request.args.news !== undefined ? notLead() : await run(request.args);
    if (input && result.annexDelivery?.state !== 'retry_later') await federatedRequests()?.finishNews(request.origin.machineId, request.deliveryId);
    return result;
  },
};

/**
 * A controller's read on this computer (#4011): this Dispatcher runs its own read-only tool, through
 * the ordinary registry, under its own grants and Ask queue. Only the sending computer's federated
 * Dispatcher, over its authorized controller direction, while this Dispatcher is on.
 */
export async function readForController(request: DispatcherReadRequest, assertAuthorized: () => void): Promise<AuthorizedProjectCatalog | AgentCallRefusal> {
  const dispatcherId = getDispatcherAgentId();
  const caller = { agentId: request.callerId, machineId: request.machine };
  const admitted = () => FEDERATION_READ_TOOLS.has(request.tool) && validDispatcherReadArgs(request.tool, request.args)
    && !!dispatcherId && request.targetId === dispatcherId && getDispatcherAgentId() === dispatcherId && isDispatcherEnabled()
    && remoteFederationController(request.machine)?.agentId === request.callerId
    && !!federationDirection(caller, { agentId: dispatcherId });
  if (!FEDERATION_READ_TOOLS.has(request.tool)) return { status: 403, error: 'tool_not_allowed', message: 'That tool has no read on this computer.' };
  if (!dispatcherId || request.targetId !== dispatcherId) return { status: 404, error: 'wrong_target', message: 'That is not this computer\'s Dispatcher.' };
  if (!isDispatcherEnabled()) return { status: 403, error: 'dispatcher_off', message: DISPATCHER_OFF_TEXT };
  if (remoteFederationController(request.machine)?.agentId !== request.callerId) return { status: 403, error: 'not_dispatcher', message: 'Only the other computer\'s Dispatcher can read here.' };
  if (!federationDirection(caller, { agentId: dispatcherId })) return { status: 403, error: 'not_connected', message: 'That controller is not connected through this computer\'s Annex Network membership.' };
  if (!admitted()) return { status: 400, error: 'invalid_read', message: 'The read was not in a form this computer reads.' };
  assertAuthorized();
  if (dispatcherNotReady(dispatcherId) === 'dispatcher_asleep') {
    const revision = getAgentGrantRevision(dispatcherId);
    const allowed = await preflightDispatcherTool(dispatcherId, request.tool, structuredClone(request.args));
    assertAuthorized();
    if (!admitted() || getAgentGrantRevision(dispatcherId) !== revision) throw new Error('dispatcher_read_retired');
    if (!allowed || !await wakeForDemand(dispatcherId)) return { status: 503, error: 'dispatcher_asleep', message: DISPATCHER_ASLEEP_TEXT };
    assertAuthorized();
    if (!admitted() || getAgentGrantRevision(dispatcherId) !== revision) throw new Error('dispatcher_read_retired');
  }
  // A grant change after the read withholds its result: the final publication runs under the same policy.
  const policy = JSON.stringify(callerGrants(dispatcherId)), revision = getAgentGrantRevision(dispatcherId);
  const current = () => {
    assertAuthorized();
    if (!admitted() || getAgentGrantRevision(dispatcherId) !== revision || JSON.stringify(callerGrants(dispatcherId)) !== policy) throw new Error('dispatcher_read_retired');
  };
  current();
  if (dispatcherNotReady(dispatcherId) === 'dispatcher_asleep') return { status: 503, error: 'dispatcher_asleep', message: DISPATCHER_ASLEEP_TEXT };
  const result = await runForRemoteOrigin(originOf(request.callerId, request.machine), () => callTool(dispatcherId, request.tool, structuredClone(request.args)));
  current();
  // A sleeping Dispatcher is not a permission answer (#4138): say so.
  if (refusalReasonOf(result) === 'caller_unknown') return { status: 503, error: 'dispatcher_asleep', message: DISPATCHER_ASLEEP_TEXT };
  return { result, assertCurrent: current };
}

/**
 * A controller's management call on this computer (#4011): this computer's current Dispatcher runs the same
 * tool itself, through its ordinary registry, under its own grants, Ask first and human review. Only the
 * named tool runs, with the sender's arguments as given: machine and idempotency_key are removed before
 * the registry, so an approval here covers exactly what the same local call would ask.
 */
async function runManagement(targetId: string, tool: string, args: Record<string, unknown>, caller: { agentId: string; machineId: string }): Promise<AgentToolRunResult> {
  if (!FEDERATION_DISPATCHER_RUN_TOOLS.has(tool) || targetId !== getDispatcherAgentId()) return {
    content: [{ type: 'text', text: 'That is not available on this computer\'s Dispatcher.' }], isError: true, annexDelivery: { state: 'refused', reason: 'not_dispatcher' },
  };
  if (dispatcherNotReady(targetId) === 'dispatcher_asleep') {
    const publication = captureControllerPublication(caller.machineId), revision = getAgentGrantRevision(targetId);
    const current = () => publication.current() && targetId === getDispatcherAgentId() && isDispatcherEnabled()
      && getAgentGrantRevision(targetId) === revision
      && remoteFederationController(caller.machineId)?.agentId === caller.agentId
      && !!federationDirection(caller, { agentId: targetId })
      && federatedRequests()?.allowed(caller.machineId, args, tool) !== false;
    const { machine: _machine, idempotency_key: _key, ...local } = args;
    const own = OWN_CONTROLS[tool];
    let allowed = false;
    if (current()) {
      if (own) {
        const ref = typeof local.agent === 'string' ? local.agent.trim() : '';
        const wires = bindingManager.getBindingsForAgent(targetId).filter(b => b.targetKind === 'agent' && !remoteMachineOf(b.targetId));
        const exact = wires.filter(b => b.targetId === ref);
        const matches = exact.length ? exact : wires.filter(b => b.label === ref || b.targetName === ref);
        const { agent: _agent, ...toolArgs } = local;
        // Mirrors runOwnControl's denied set: provider controls also require sleep_agent to be enabled.
        if (ref && matches.length === 1 && !matches[0].disabledTools?.includes('sleep_agent')
          && own.validArgs(toolArgs)) {
          allowed = await preflightDispatcherTool(targetId, own.tool, toolArgs, matches[0]);
        }
      } else allowed = await preflightDispatcherTool(targetId, tool, local);
    }
    if (!current() || !allowed || !await wakeForDemand(targetId) || !current()) return {
      content: [{ type: 'text', text: DISPATCHER_ASLEEP_TEXT }], isError: true, annexDelivery: { state: 'refused', reason: 'dispatcher_asleep' },
    };
  }
  const notReady = dispatcherNotReady(targetId);
  if (notReady) return { content: [{ type: 'text', text: notReadyText(notReady) }], isError: true, annexDelivery: { state: 'refused', reason: notReady } };
  // The calling controller is checked again just before anything runs (#4149): admission came before awaits.
  if (remoteFederationController(caller.machineId)?.agentId !== caller.agentId
    || !federationDirection({ agentId: caller.agentId, machineId: caller.machineId }, { agentId: targetId })) return {
    content: [{ type: 'text', text: 'The calling Dispatcher changed before this call ran. Nothing ran.' }], isError: true, annexDelivery: { state: 'refused', reason: 'authorization_revoked' },
  };
  const { machine: _machine, idempotency_key: _key, ...local } = args;
  const origin = originOf(caller.agentId, caller.machineId);
  const publication = captureControllerPublication(caller.machineId);
  const dispatcher = agentRegistry.get(targetId);
  const nonce = dispatcher?.nonce;
  const router = federatedRequests();
  let revoked = false;
  const current = () => {
    if (revoked || getDispatcherAgentId() !== targetId || !isDispatcherEnabled()
      || !dispatcher || agentRegistry.get(targetId) !== dispatcher || dispatcher.nonce !== nonce
      || !publication.current() || remoteFederationController(caller.machineId)?.agentId !== caller.agentId
      || !federationDirection(caller, { agentId: targetId })
      || federatedRequests() !== router || router?.allowed(caller.machineId, args, tool) === false) {
      revoked = true;
      throw new RemoteManagementAuthorityError();
    }
  };
  try { current(); }
  catch { return { content: [{ type: 'text', text: 'The calling Dispatcher or its connection changed before this call ran. Nothing ran.' }], isError: true, annexDelivery: { state: 'refused', reason: 'authorization_revoked' } }; }
  // Observe every transition while any owned continuation lives. A revoke or
  // pause followed by reconnect/resume never re-authorizes the original call.
  const changed = () => { try { current(); } catch { /* refusal is latched for the next effect */ } };
  const stop = [onDevicePresenceChanged(changed), onFederationControllersChanged(changed),
    onFederationStatusChanged(changed), onDispatcherChanged(changed),
    agentRegistry.onAuthChange(id => { if (id === targetId) changed(); })];
  const dispose = () => { for (const unsubscribe of stop) unsubscribe(); };
  const own = OWN_CONTROLS[tool];
  if (own) return withRemoteManagementAuthority(current, () => runForRemoteOrigin(origin, () => runOwnControl(targetId, own, local, caller)), dispose);
  const { value: result, outcomes } = await observeAskOutcomes(() => withRemoteManagementAuthority(current, () => runForRemoteOrigin(origin, () => callTool(targetId, tool, local)), dispose));
  // Refused by the registry before any handler ran: nothing changed, so say refused, not unknown.
  const refused = refusalReasonOf(result);
  if (refused === 'caller_unknown') return { content: [{ type: 'text', text: DISPATCHER_ASLEEP_TEXT }], isError: true, annexDelivery: { state: 'refused', reason: 'dispatcher_asleep' } };
  if (refused) return { ...result, annexDelivery: { state: 'refused', reason: refused } };
  return stoppedAtAsk(tool, result, outcomes) ? { ...result, annexDelivery: { state: 'refused', reason: 'ask_first' } } : result;
}

/**
 * Tools that ask inside their handler, before any effect. Only a call that asked, was never approved,
 * and reports no created agent stopped at Ask first; anything else stays unknown.
 */
function stoppedAtAsk(tool: string, result: AgentToolRunResult, outcomes: ReadonlyArray<string>): boolean {
  if (!['set_agent_setup', 'create_managed_agent'].includes(tool) || !outcomes.includes('asked') || outcomes.includes('approved')) return false;
  if (tool === 'set_agent_setup') return result.isError === true;
  const first = result.content[0];
  try {
    const parsed = first?.type === 'text' ? JSON.parse(first.text) as { agentCreated?: unknown; status?: unknown } : undefined;
    return !!parsed && parsed.agentCreated !== true && (result.isError === true || parsed.status === 'needs_approval');
  } catch { /* telemetry-exempt: an unreadable result stays unknown. */ return false; }
}

/**
 * Dispatcher controls across computers (#4011): each remote tool runs exactly one of this Dispatcher's OWN
 * bound wire tools, with exactly the local tool's arguments plus `agent`. Nothing else is reachable this way.
 */
const OWN_CONTROLS: Readonly<Record<string, { tool: OwnControlTool; argNames: readonly string[]; validArgs: (toolArgs: Record<string, unknown>) => boolean }>> = {
  sleep_remote_agent: {
    tool: 'sleep_agent',
    argNames: ['force'],
    validArgs: (toolArgs) => Object.entries(toolArgs).every(([key, value]) => key === 'force' && typeof value === 'boolean'),
  },
  preview_remote_agent_provider: {
    tool: 'preview_provider',
    argNames: ['provider', 'contractVersion', 'model', 'effort', 'requireHandoff', 'handoffId'],
    validArgs: (toolArgs) => isValidDispatcherProviderArgs(false, toolArgs),
  },
  change_remote_agent_provider: {
    tool: 'change_provider',
    argNames: ['provider', 'expectedState', 'contractVersion', 'model', 'effort', 'requireHandoff', 'handoffId', 'reason', 'resetsAt', 'bootstrap'],
    validArgs: (toolArgs) => isValidDispatcherProviderArgs(true, toolArgs),
  },
};

/**
 * This Dispatcher runs its OWN bound wire tool (sleep_agent, preview_provider or change_provider) for one of its
 * local agents, under its own grant, Ask and disabled-tool switch, inside a one-use token for that exact tool.
 * No other wire tool, no binding to an agent on a third computer, no argument beyond the local tool's own.
 */
async function runOwnControl(dispatcherId: string, own: (typeof OWN_CONTROLS)[string], args: Record<string, unknown>, caller: { agentId: string; machineId: string }): Promise<AgentToolRunResult> {
  const refused = (reason: string, text: string): AgentToolRunResult => ({ content: [{ type: 'text', text }], isError: true, annexDelivery: { state: 'refused', reason } });
  const { agent, ...toolArgs } = args;
  if (typeof agent !== 'string' || !agent.trim() || !own.validArgs(toolArgs)) {
    return refused('invalid_args', `Give agent${own.argNames.length ? ` and ${own.argNames.join(', ')}` : ''} only.`);
  }
  const ref = agent.trim();
  const wires = bindingManager.getBindingsForAgent(dispatcherId).filter((b) => b.targetKind === 'agent' && !remoteMachineOf(b.targetId));
  const exact = wires.filter((b) => b.targetId === ref);
  const named = exact.length ? exact : wires.filter((b) => b.label === ref || b.targetName === ref);
  if (named.length > 1) return refused('ambiguous_agent', 'More than one agent connected to this computer\'s Dispatcher has that name. Use its id.');
  const binding = named[0];
  if (!binding) return refused('not_connected', 'That agent is not connected to this computer\'s Dispatcher.');
  const targetId = binding.targetId;
  // A denied sleep control cannot be bypassed by a provider control, as locally.
  const denied = own.tool === 'sleep_agent' ? ['sleep_agent'] : [own.tool, 'sleep_agent'];
  const publication = captureControllerPublication(caller.machineId);
  const grantRevision = getAgentGrantRevision(dispatcherId);
  const target = agentRegistry.get(targetId);
  const targetNonce = target?.nonce;
  // The same wire by its stable key (#4157), not object identity: a re-read binding is still this wire.
  const wire = () => bindingManager.getBindingsForAgent(dispatcherId).filter((b) => b.targetKind === 'agent' && b.targetId === targetId);
  const current = () => {
    const live = wire();
    try { assertRemoteManagementAuthority(); } catch { return false; }
    return getDispatcherAgentId() === dispatcherId && isDispatcherEnabled()
      && live.length === 1 && !live[0].disabledTools?.some((tool) => denied.includes(tool))
      && getAgentGrantRevision(dispatcherId) === grantRevision
      && agentRegistry.get(targetId) === target && agentRegistry.get(targetId)?.nonce === targetNonce
      && remoteFederationController(caller.machineId)?.agentId === caller.agentId
      && !!federationDirection({ agentId: caller.agentId, machineId: caller.machineId }, { agentId: dispatcherId }) && publication.current();
  };
  if (!current()) return refused('authorization_revoked', 'The connection changed before this call ran.');
  const result = await runOwnDispatcherControl({ tool: own.tool, dispatcherId, targetId, machine: caller.machineId, callerAgentId: caller.agentId, current },
    () => callTool(dispatcherId, buildToolName(binding, own.tool), toolArgs));
  const registryRefusal = refusalReasonOf(result);
  if (registryRefusal === 'caller_unknown') return { content: [{ type: 'text', text: DISPATCHER_ASLEEP_TEXT }], isError: true, annexDelivery: { state: 'refused', reason: 'dispatcher_asleep' } };
  return registryRefusal ? { ...result, annexDelivery: { state: 'refused', reason: registryRefusal } } : result;
}
