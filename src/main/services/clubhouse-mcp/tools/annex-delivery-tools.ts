import { cancelHeldDelivery, getDelivery, reconcileDirectCall } from '../../annex-agent-calls';
import { tel } from '../../../telemetry/facade';
import { appLog } from '../../log-service';
import { registerGlobalTool } from '../tool-registry';
import { agentRegistry } from '../../agent-registry';
import { mcpCallAccess } from '../mcp-call-gate';
import { isTrackedDispatcherChat } from '../dispatcher-gate';
import { compactResult, errorResult } from '../tool-result';
import { errorText } from '../../../../shared/error-text';

export function registerAnnexDeliveryTools(): void {
  registerGlobalTool('cancel_delivery', {
    description: 'Cancel your own waiting held message by delivery_id. Never wakes an agent. Cancellation cannot retract input already accepted by a runtime; the result distinguishes cancellation from an unconfirmed in-flight outcome.',
    inputSchema: { type: 'object', properties: { delivery_id: { type: 'string' } }, required: ['delivery_id'] },
  }, async (agentId, args) => {
    if (Object.keys(args).some(key => key !== 'delivery_id') || typeof args.delivery_id !== 'string' || !args.delivery_id || args.delivery_id.length > 200) {
      return errorResult('Give delivery_id only (1 to 200 characters).');
    }
    const registration = agentRegistry.get(agentId), nonce = registration?.nonce;
    try {
      return await cancelHeldDelivery(agentId, args.delivery_id, () => {
        if (!registration || isTrackedDispatcherChat(agentId) || agentRegistry.get(agentId) !== registration || registration.nonce !== nonce || mcpCallAccess(agentId, registration.projectPath) === 'closed') throw new Error('held_cancellation_retired');
      });
    } catch {
      // telemetry-exempt: retired or unconfirmed cancellation returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
      return errorResult('Cancellation is not confirmed. Read get_delivery before issuing new work.');
    }
  }, { group: 'agentDelivery', grant: { actions: ['agent.read'], target: 'self' } });
  registerGlobalTool('get_delivery', {
    description: 'Read your cross-machine delivery by delivery_id or check a direct call by its original callId in delivery_id. Delivered means the receiving tool/runtime accepted input, not that a model processed it. Indeterminate deliveries must not be blindly resent under a new key.',
    inputSchema: { type: 'object', properties: { delivery_id: { type: 'string' } }, required: ['delivery_id'] },
  }, async (agentId, args) => {
    if (Object.keys(args).some((k) => k !== 'delivery_id') || typeof args.delivery_id !== 'string' || !args.delivery_id || args.delivery_id.length > 200) {
      return errorResult('Give delivery_id only (1 to 200 characters).');
    }
    try {
      const direct = await reconcileDirectCall(agentId, args.delivery_id, async (machine, query) => {
        const { requestDirectCallReceipt } = await import('../../annex-client');
        return requestDirectCallReceipt(machine, query);
      });
      const status = direct ?? getDelivery(agentId, args.delivery_id);
      return status
        ? compactResult(status)
        : errorResult('No retained delivery with that id belongs to you.');
    } catch (err) {
      tel.exception(Object.assign(new Error('annex_delivery_status_read_failed'), { stack: undefined }), { origin: 'main', handled: true });
      appLog('core:annex', 'error', 'Could not read durable delivery', { meta: { agentId, error: errorText(err) } });
      return errorResult('The durable delivery store is unavailable. No delivery state can be confirmed.');
    }
  }, { grant: { actions: ['agent.read'], target: 'self' } });
}
