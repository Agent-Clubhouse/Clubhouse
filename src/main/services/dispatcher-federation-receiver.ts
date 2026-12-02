/** The production controller receiver, shared with the transport integration test. */
import { FederationRefusal } from '../../shared/dispatcher-federation-requests';
import { getAgentRuntime } from './agent-runtime';
import { federationTurnOpen, withFederationInput } from './dispatcher-federation-context';
import { countFederatedDuplicate, federatedRequests, receiveFederatedNewsCause, receiveFederatedRequest } from './dispatcher-federation-runtime';
import { isNetworkComputer, validDispatcherReadArgs, type AgentCallRefusal, type AgentToolRunResult, type AuthorizedProjectCatalog, type DispatcherAgentCallReceiver, type DispatcherReadRequest } from './annex-agent-calls';
import { remoteFederationController } from './dispatcher-federation';
import { FEDERATION_DISPATCHER_RUN_TOOLS, FEDERATION_MANAGEMENT_TOOLS, FEDERATION_READ_TOOLS, federationDirection, federationMessageDirection } from './dispatcher-federation-policy';
import { callerGrants } from './clubhouse-mcp/grant-check';
import { getAgentGrantRevision } from './agent-grants-store';
import { getDispatcherAgentId, isDispatcherEnabled } from './dispatcher/dispatcher-service';
import { callTool, refusalReasonOf, runAgentToolForRemoteCaller } from './clubhouse-mcp/tool-registry';
import { isForwardedNewsCall, receiveFollowerNews } from './dispatcher-follower-news';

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
    if (['send_message', 'send_file', 'hand_off_request'].includes(request.tool) && federatedRequests()?.allowed(caller.machineId!, request.args, request.tool) === false) return {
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
    if (FEDERATION_MANAGEMENT_TOOLS.has(request.tool)) return runManagement(request.targetId, request.tool, request.args);
    const run = (args: Record<string, unknown>) => {
      const deliver = () => FEDERATION_DISPATCHER_RUN_TOOLS.has(request.tool)
        ? callTool(request.targetId, request.tool, Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'machine')))
        : runAgentToolForRemoteCaller(request.tool, request.targetId, `${caller.agentId}@${caller.machineId}`, args);
      return input ? withFederationInput(input, deliver) : deliver();
    };
    // A follower's news (#3352): checked, named by the authenticated machine only, and told to this controller.
    const result: AgentToolRunResult = await (isForwardedNewsCall(request.tool, request.args)
      ? receiveFollowerNews(caller.machineId, request.args.news, (message) => run({ message })) : run(request.args));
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
  if (!isDispatcherEnabled()) return { status: 403, error: 'dispatcher_off', message: 'This computer\'s Dispatcher is off.' };
  if (remoteFederationController(request.machine)?.agentId !== request.callerId) return { status: 403, error: 'not_dispatcher', message: 'Only the other computer\'s Dispatcher can read here.' };
  if (!federationDirection(caller, { agentId: dispatcherId })) return { status: 403, error: 'not_connected', message: 'That controller is not connected through this computer\'s Annex Network membership.' };
  if (!admitted()) return { status: 400, error: 'invalid_read', message: 'The read was not in a form this computer reads.' };
  // A grant change after the read withholds its result: the final publication runs under the same policy.
  const policy = JSON.stringify(callerGrants(dispatcherId)), revision = getAgentGrantRevision(dispatcherId);
  const current = () => {
    assertAuthorized();
    if (!admitted() || getAgentGrantRevision(dispatcherId) !== revision || JSON.stringify(callerGrants(dispatcherId)) !== policy) throw new Error('dispatcher_read_retired');
  };
  current();
  const result = await callTool(dispatcherId, request.tool, structuredClone(request.args));
  current();
  return { result, assertCurrent: current };
}

/**
 * A controller's management call on this computer (#4011): this computer's current Dispatcher runs the same
 * tool itself, through its ordinary registry, under its own grants, Ask first and human review. Only the
 * named tool runs, with the sender's arguments as given: machine and idempotency_key are removed before
 * the registry, so an approval here covers exactly what the same local call would ask.
 */
async function runManagement(targetId: string, tool: string, args: Record<string, unknown>): Promise<AgentToolRunResult> {
  if (!FEDERATION_MANAGEMENT_TOOLS.has(tool) || targetId !== getDispatcherAgentId() || !isDispatcherEnabled()) return {
    content: [{ type: 'text', text: 'That is not available on this computer\'s Dispatcher.' }], isError: true, annexDelivery: { state: 'refused', reason: 'not_dispatcher' },
  };
  const { machine: _machine, idempotency_key: _key, ...local } = args;
  const result = await callTool(targetId, tool, local);
  // Refused by the registry before any handler ran: nothing changed, so say refused, not unknown.
  const refused = refusalReasonOf(result);
  return refused ? { ...result, annexDelivery: { state: 'refused', reason: refused } } : result;
}
