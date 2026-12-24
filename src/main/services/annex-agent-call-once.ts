/** One attempt to send a call and one attempt to run it, with each step in a fixed order so a call never runs twice. */
import type { AgentCallBody, AgentCallOutcome, AgentCallRefusal } from './annex-agent-call-body';
import { logFlushError, runtimeQueueSession } from './annex-agent-call-state';
import type { AnnexDeliveryStore, ReceiverDelivery } from './annex-delivery-store';
import { textResult } from './clubhouse-mcp/tool-result';
import type { McpToolResult } from './clubhouse-mcp/types';

interface IdempotentForwardTemplate<Admission, Outcome> {
  replay(): McpToolResult | undefined;
  admit(): { admission: Admission } | { result: McpToolResult } | Promise<{ admission: Admission } | { result: McpToolResult }>;
  dispatch(admission: Admission): Promise<Outcome>;
  settle(outcome: Outcome, admission: Admission): McpToolResult | Promise<McpToolResult>;
  release?(): void;
}

/**
 * One forward attempt, after kind-specific target/envelope preparation. A replay
 * exits before admission or dispatch; an admission refusal exits before dispatch.
 * The adapter owns its persistence and authority fences at each I/O boundary,
 * including inside an outbox drain. Settlement receives the original admission
 * and outcome without reinterpretation: uncertainty never starts another attempt.
 * Wake/group adapters can retain their one-shot approval leases through release;
 * queued calls keep scheduling and durable-receipt handling in the outbox owner.
 * Synchronous admission and settlement add no microtask hop of their own.
 */
export async function executeIdempotentForward<Admission, Outcome>(plan: IdempotentForwardTemplate<Admission, Outcome>): Promise<McpToolResult> {
  try {
    const replay = plan.replay();
    if (replay) return replay;
    // Synchronous adapters must prepare their envelope before the caller can mutate its arguments.
    const admission = plan.admit();
    const admitted = admission instanceof Promise ? await admission : admission;
    if ('result' in admitted) return admitted.result;
    const outcome = await plan.dispatch(admitted.admission);
    const settled = plan.settle(outcome, admitted.admission);
    return settled instanceof Promise ? await settled : settled;
  } finally { plan.release?.(); }
}

/** Main-only route witnesses, captured before reading the HTTP body. */
export interface GroupCallRequestAuthority {
  key: string;
  assertOperation(): void;
  assertRequest(): void;
  /** Main-only original recipient admission for final response publication. */
  bindPublication?(assertCurrent: () => void): void;
}

/** Per-kind policy stays ordered: validation, saved authority/conflict, in-flight, admission.
 * Only an admitted execution enters the shared running registry. Replays never claim again.
 */
interface IdempotentReceiveTemplate<Admission> {
  key: string;
  hash: string;
  store: AnnexDeliveryStore;
  /** Held admission historically races through inspect/enqueue; only its queue deduplicates input. */
  shareInFlight?: false;
  validate?(): AgentCallOutcome | undefined;
  saved?(record: ReceiverDelivery): AgentCallOutcome | undefined;
  seen(call: { hash: string; outcome: Promise<AgentCallOutcome> }): AgentCallOutcome | Promise<AgentCallOutcome>;
  admit(record: ReceiverDelivery | undefined): { admission: Admission } | { outcome: AgentCallOutcome | Promise<AgentCallOutcome> }
    | { replay(): Promise<void>; outcome(): AgentCallOutcome };
  execute(admission: Admission): Promise<AgentCallOutcome>;
  lookupFailure?(error: unknown): AgentCallOutcome;
  failure?(error: unknown): AgentCallOutcome;
}

export async function executeIdempotentReceive<Admission>(template: IdempotentReceiveTemplate<Admission>): Promise<AgentCallOutcome> {
  try {
    const invalid = template.validate?.();
    if (invalid) return invalid;
    const { key, hash, store } = template;
    let saved: ReceiverDelivery | undefined;
    try { saved = store.get().inbox.find(record => record.key === key); }
    catch (error) {
      // telemetry-exempt: the per-kind boundary reports or classifies store failures.
      if (template.lookupFailure) return template.lookupFailure(error);
      throw error;
    }
    const refused = saved && template.saved?.(saved);
    if (refused) return refused;
    const seen = seenCalls.get(key);
    if (seen && seen.shareOutcome !== false) return template.seen(seen);
    const admitted = template.admit(saved);
    if ('replay' in admitted) { await admitted.replay(); return admitted.outcome(); }
    if ('outcome' in admitted) return admitted.outcome;
    const running = template.execute(admitted.admission);
    seenCalls.set(key, { hash, outcome: running, ...(template.shareInFlight === false && { shareOutcome: false as const }) });
    try { return await running; }
    finally { if (seenCalls.get(key)?.outcome === running) seenCalls.delete(key); }
  } catch (error) {
    // telemetry-exempt: held receipt classification is owned by its receiving boundary.
    if (template.failure) return template.failure(error);
    throw error;
  }
}

/** Call ids run here lately, running or done, so a sender's retry after a lost answer isn't run twice. */
export const seenCalls = new Map<string, { hash: string; outcome: Promise<AgentCallOutcome>; shareOutcome?: false }>();

export function receiverStoreFailure(err: unknown): AgentCallRefusal {
  logFlushError(err);
  return { status: 503, error: 'delivery_store_unavailable', message: 'The receiving computer could not persist a delivery receipt. Retry only with the same call id.' };
}

export function replayReceipt(body: AgentCallBody, record: ReceiverDelivery): AgentCallOutcome {
  const queueLost = record.state === 'delivered' && record.reason === 'runtime_queued' && record.runtimeQueueSession !== runtimeQueueSession;
  const state = record.state === 'claimed' || queueLost ? 'indeterminate' : record.state;
  const reason = queueLost ? 'runtime_queue_lost' : record.state === 'claimed' ? 'receiver_interrupted' : record.reason;
  const result = queueLost ? textResult('The receiver restarted after accepting input into its volatile runtime queue. Processing is unknown; this call will not be run again. Inspect the target before sending new work.', true) : record.result ?? textResult('The receiver restarted during this call. It will not run it again because input may already have been accepted. Inspect the target before sending new work.', true);
  return {
    result,
    delivery: { callId: body.callId, state, receiptAt: record.updatedAt, ...(reason && { reason }) },
  };
}
