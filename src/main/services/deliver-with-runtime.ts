import type { ContentBlock, RuntimeSendResult } from '../../shared/chat';
import { deliverToAgent, type AgentDeliveryPolicy, type DeliveryRuntime } from './deliver-to-agent';

/** Preserve callers' existing error boundaries, including the original stopping error. */
export async function deliverWithRuntime(
  runtime: DeliveryRuntime,
  content: string | ContentBlock[],
  policy: AgentDeliveryPolicy,
  unavailable: () => Error,
): Promise<RuntimeSendResult> {
  const outcome = await deliverToAgent(runtime, content, policy, {
    getRuntime: () => runtime,
    // These boundaries already classify/report the original exception.
    isStoppingError: () => false,
  });
  if (outcome.outcome === 'sent') return outcome.result;
  throw unavailable();
}
