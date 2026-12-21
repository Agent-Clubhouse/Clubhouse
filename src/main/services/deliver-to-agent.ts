import type { AgentRuntime, ContentBlock, RuntimeSendOptions, RuntimeSendResult } from '../../shared/chat';
import { getAgentRuntime } from './agent-runtime';
import { isAgentStoppingError } from './agent-runtime/agent-stopping';
import { isChatAgentBusy, isChatAgentMidTurn } from './agent-runtime/chat-busy';
import type { AgentDeliveryReceipt } from './agent-delivery-receipt';

/** The delivery surface only; callers may pin a runtime they already selected. */
export type DeliveryRuntime = Pick<AgentRuntime, 'agentId' | 'kind' | 'isRunning' | 'getState' | 'sendMessage'>;

export type AsleepPolicy =
  | 'refuse'
  // Wake only: this callback must not also submit the content. Use hold for a
  // wake/inbox service that already owns delivery (including mission-on-wake).
  | { mode: 'wake'; wake: () => Promise<boolean> }
  | { mode: 'hold'; hold: () => Promise<AgentDeliveryReceipt> };

export type BusyPolicy =
  | 'send'
  | 'steer'
  | 'queue'
  | { mode: 'coalesce'; coalesce: () => Promise<AgentDeliveryReceipt> };

export interface AgentDeliveryPolicy {
  asleep: AsleepPolicy;
  busy: BusyPolicy;
  /** Startup counts as busy by default; midTurn excludes startup. */
  busyRule?: 'busy' | 'midTurn';
  /** Terminal turn state is unknown to chat predicates; batching may opt in. */
  terminalBusy?: boolean;
  options: Omit<RuntimeSendOptions, 'beforeInput'>;
  /** Ordering barrier for direct sends, after hold/coalesce have been ruled out. */
  beforeSend?: () => Promise<void> | void;
  /** Passed to the runtime, which checks it at input/queue acceptance. */
  beforeInput?: () => void;
}

type LocalReceipt = Extract<AgentDeliveryReceipt, { boundary: 'local' }>;

export type AgentDeliveryOutcome =
  | { outcome: 'sent'; result: RuntimeSendResult; receipt: LocalReceipt }
  | { outcome: 'held' | 'coalesced'; receipt: AgentDeliveryReceipt }
  | { outcome: 'refused'; reason: 'not_running' | 'wake_failed'; receipt: LocalReceipt }
  | { outcome: 'stopping'; receipt: LocalReceipt };

export interface AgentDeliveryDependencies {
  getRuntime: (agentId: string) => DeliveryRuntime | undefined;
  isStoppingError: (error: unknown) => boolean;
}

/**
 * One local delivery attempt. Hold/coalesce transfer custody to the caller's
 * handler and return its actual receipt, without also sending. A wake is tried
 * once, then its runtime is selected once. After selection we never redirect to
 * a replacement runtime, retry a refusal, or reinterpret an accepted send when
 * the target stops. The runtime owns input fencing and restart queue custody;
 * callers retain their authorization checks and boundary-specific handlers.
 */
export async function deliverToAgent(
  target: string | DeliveryRuntime,
  content: string | ContentBlock[],
  policy: AgentDeliveryPolicy,
  dependencies: AgentDeliveryDependencies = { getRuntime: getAgentRuntime, isStoppingError: isAgentStoppingError },
): Promise<AgentDeliveryOutcome> {
  const refused = (reason: 'not_running' | 'wake_failed'): AgentDeliveryOutcome => ({
    outcome: 'refused', reason, receipt: { boundary: 'local', status: 'not_running' },
  });
  try {
    const agentId = typeof target === 'string' ? target : target.agentId;
    let runtime = typeof target === 'string' ? dependencies.getRuntime(target) : target;
    if (!runtime?.isRunning()) {
      if (policy.asleep === 'refuse') return refused('not_running');
      if (policy.asleep.mode === 'hold') return { outcome: 'held', receipt: await policy.asleep.hold() };
      if (!await policy.asleep.wake()) return refused('wake_failed');
      runtime = dependencies.getRuntime(agentId);
      if (!runtime?.isRunning()) return refused('not_running');
    }

    const busy = runtime.kind === 'chat'
      ? (policy.busyRule === 'midTurn' ? isChatAgentMidTurn : isChatAgentBusy)(runtime.getState())
      : policy.terminalBusy === true;
    if (busy && typeof policy.busy === 'object') {
      return { outcome: 'coalesced', receipt: await policy.busy.coalesce() };
    }

    await policy.beforeSend?.();
    // A stop while an ordering barrier was pending must not become an asleep
    // hold/wake, or send this message into a different agent run.
    if (!runtime.isRunning()) return { outcome: 'stopping', receipt: { boundary: 'local', status: 'stopping' } };
    const options: RuntimeSendOptions = {
      ...policy.options,
      ...(busy && policy.busy === 'steer' && { delivery: 'steer' as const }),
      ...(busy && policy.busy === 'queue' && { delivery: 'queued' as const }),
      ...(policy.beforeInput && { beforeInput: policy.beforeInput }),
    };
    const result = await runtime.sendMessage(content, options);
    return {
      outcome: 'sent', result,
      receipt: { boundary: 'local', status: result.delivery === 'queued' ? 'queued' : 'delivered' },
    };
  } catch (error) {
    // telemetry-exempt: stopping is explicit delivery evidence; every other
    // failure is rethrown to the caller's existing reporting boundary.
    if (dependencies.isStoppingError(error)) return { outcome: 'stopping', receipt: { boundary: 'local', status: 'stopping' } };
    throw error;
  }
}
