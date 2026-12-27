import { isChatAgentBusy } from '../../agent-runtime/chat-busy';
import { hasLocalCausalCall, localCausalInputs } from '../../dispatcher-federation-local-work';
import { captureFederationInputs, hasFederationInputScope, withFederationInputs } from '../../dispatcher-federation-context';
import type { FederatedRequest } from '../../../../shared/dispatcher-federation-requests';
/**
 * Helper updates to a parent, batched (#2414). message_parent reports and
 * Clubhouse's helper notices reach a busy parent as one message per short
 * window rather than one steer (Claude, Codex, Copilot) or terminal injection
 * each. Updates for an idle parent go at once, and the window closes early
 * when a chat parent goes idle. A chat parent that can't steer and queues
 * client-side skips the window: its runtime merges queued updates itself.
 *
 * A terminal's turn state is only known in the renderer, so a terminal parent
 * always waits out the window.
 *
 * Helper questions (#2366) don't wait: routeHelperQuestion flushes the
 * pending batch first, so the question still arrives after earlier updates.
 */

import { coalesceUpdateTexts, parseRoutedText, type RoutedMessagePart } from '../../../../shared/chat';
import { getAgentRuntime } from '../../agent-runtime/registry';
import { deliverToAgent, type AgentDeliveryOutcome } from '../../deliver-to-agent';

export type Delivery = 'delivered' | 'not_running' | 'stopping';

/** How long a busy parent's updates wait for company. */
export const HELPER_UPDATE_WINDOW_MS = 3000;

interface Batch {
  inputs: FederatedRequest[];
  texts: string[];
  routed: RoutedMessagePart[];
  timer: ReturnType<typeof setTimeout>;
  unsubscribe?: () => void;
  waiters: Array<{ resolve: (d: Delivery) => void; reject: (err: unknown) => void }>;
}

const batches = new Map<string, Batch>();


type Runtime = NonNullable<ReturnType<typeof getAgentRuntime>>;

/** A chat runtime that holds mid-turn messages in its own queue, merging MCP ones. */
function mergesItsQueue(runtime: Runtime): boolean {
  const caps = runtime.kind === 'chat' ? runtime.getCapabilities?.() : undefined;
  return !!caps && !caps.steer && caps.queue === 'client';
}

/**
 * Deliver text to a running agent's input now, as Clubhouse MCP send_message
 * does. A terminal agent that is shutting down refuses the text (its runtime
 * throws AgentStoppingError), which comes back as 'stopping'.
 */
export async function deliverNow(targetId: string, text: string, routed?: RoutedMessagePart[], taskId = `helper_${Date.now().toString(36)}`, beforeInput?: () => void): Promise<Delivery> {
  beforeInput?.();
  const outcome = await deliverToAgent(targetId, text, {
    asleep: 'refuse', busy: 'send',
    options: { source: 'mcp', taskId, ...(routed && { routed }) },
    ...(beforeInput && { beforeInput }),
  });
  return helperOutcome(outcome);
}

// Helper callers have always reported accepted sends as delivered, including
// runtimes that accepted the update into their own queue.
function helperOutcome(outcome: AgentDeliveryOutcome): Delivery {
  if (outcome.outcome === 'sent') return 'delivered';
  if (outcome.receipt.boundary !== 'local') return 'delivered';
  const status = outcome.receipt.status;
  return status === 'not_running' || status === 'stopping' ? status : 'delivered';
}

/** One update's display part; an update without one is parsed, so a batch stays in step. */
function routedFor(text: string, part?: RoutedMessagePart): RoutedMessagePart[] {
  return part ? [part] : parseRoutedText(text);
}

/**
 * Deliver an update to a parent: at once when it is idle, otherwise with the
 * others that arrive within the window. Resolves when the update is handed to
 * the parent's runtime.
 */
export function deliverHelperUpdate(targetId: string, text: string, part?: RoutedMessagePart): Promise<Delivery> {
  if (hasFederationInputScope()) return enqueueHelperUpdate(targetId, text, part, captureFederationInputs());
  if (!hasLocalCausalCall()) return enqueueHelperUpdate(targetId, text, part, []);
  return localCausalInputs(targetId, undefined, text).then((inputs) => enqueueHelperUpdate(targetId, text, part, inputs));
}

function enqueueHelperUpdate(targetId: string, text: string, part: RoutedMessagePart | undefined, inputs: readonly FederatedRequest[]): Promise<Delivery> {
  const runtime = getAgentRuntime(targetId);
  if (!runtime) return Promise.resolve('not_running');
  const pending = batches.get(targetId);
  const coalesce = (): Promise<Delivery> => new Promise<Delivery>((resolve, reject) => {
    if (pending) {
      pending.inputs.push(...inputs);
      pending.texts.push(text);
      pending.routed.push(...routedFor(text, part));
      pending.waiters.push({ resolve, reject });
      return;
    }
    const batch: Batch = {
      inputs: [...inputs],
      texts: [text],
      routed: routedFor(text, part),
      timer: setTimeout(() => { void flushHelperUpdates(targetId); }, HELPER_UPDATE_WINDOW_MS),
      waiters: [{ resolve, reject }],
    };
    if (runtime.kind === 'chat') {
      // Idle: the batch goes now. Stopped: the flush reports it. Starting
      // (a context clear) has no session to take it yet.
      batch.unsubscribe = runtime.onStateChange((state) => {
        if (!isChatAgentBusy(state)) void flushHelperUpdates(targetId);
      });
    }
    batches.set(targetId, batch);
  });
  // An existing batch retains ordering even if the runtime now appears idle.
  if (pending) return coalesce();
  return withFederationInputs(inputs, async () => helperOutcome(await deliverToAgent(runtime, text, {
    asleep: 'refuse',
    busy: mergesItsQueue(runtime) ? 'send' : {
      mode: 'coalesce',
      coalesce: async () => ({ boundary: 'local', status: await coalesce() }),
    },
    busyRule: 'midTurn',
    terminalBusy: true,
    options: { source: 'mcp', taskId: `helper_${Date.now().toString(36)}`, routed: routedFor(text, part) },
  })));
}

/** Send a parent's pending updates now, as one message. Never throws. */
export async function flushHelperUpdates(targetId: string): Promise<void> {
  const batch = batches.get(targetId);
  if (!batch) return;
  batches.delete(targetId);
  clearTimeout(batch.timer);
  batch.unsubscribe?.();
  try {
    const delivery = await withFederationInputs(batch.inputs, () => deliverNow(targetId, coalesceUpdateTexts(batch.texts), batch.routed));
    for (const w of batch.waiters) w.resolve(delivery);
  } catch (err) {
    // telemetry-exempt: every waiter gets the error, as an unbatched send would
    for (const w of batch.waiters) w.reject(err);
  }
}

export function _resetHelperDeliveryForTesting(): void {
  for (const batch of batches.values()) {
    clearTimeout(batch.timer);
    batch.unsubscribe?.();
  }
  batches.clear();
}
