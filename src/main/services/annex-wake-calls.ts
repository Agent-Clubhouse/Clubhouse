/** Waking an agent on another computer, on both ends: one operation, never queued or repeated, that may wait for a person's answer. */
import { randomUUID } from 'crypto';
import { formatAgentAddress, parseAgentAddress } from '../../shared/agent-address';
import type { AnnexDeliveryReceipt } from '../../shared/annex-delivery';
import { WAKE_TOOL } from '../../shared/connection-grants';
import { GRANT_REQUEST_TTL_MS } from '../../shared/grant-requests';
import { type AgentCallBody, type AgentCallOutcome, type AgentCallRefusal, isApproval, payloadHash, receiptOf } from './annex-agent-call-body';
import { forwardPreparedAgentCall } from './annex-agent-call-forward';
import { executeIdempotentForward, executeIdempotentReceive, type GroupCallRequestAuthority, receiverStoreFailure, replayReceipt } from './annex-agent-call-once';
import { CLOCK_SKEW_MS, directEpoch, directMember, isNetworkComputer, outgoingEpoch, peerOf, remoteMachineOf, selfFingerprint } from './annex-agent-call-peers';
import {
  type AgentToolRunResult, captureControllerPublication, deliveries, describe, lifecycle, runTool, service, transport, wakePairings,
} from './annex-agent-call-state';
import type { WakeGrantAdmission } from './annex-agent-wake-grants';
import { boundedDeliveryResult, deliveryHash } from './annex-delivery-store';
import type { DirectReceiverDelivery, DirectSenderDelivery } from './annex-direct-call-receipts';
import { captureTrust, receiveWakeAdmission, type RemoteCallAdmission, type RemoteCaller, remoteCallers } from './annex-remote-caller';
import { textResult } from './clubhouse-mcp/tool-result';
import type { DurableAgentLocation } from './clubhouse-mcp/tools/agent-lifecycle';
import type { McpToolResult } from './clubhouse-mcp/types';
import { connectionAuthority } from './connection-grants-store';
import { federationRequestRouter } from './dispatcher-federation-policy';

export interface SourceWakeCall {
  callId: string; callerId: string; targetId: string; argsHash: string; issuedAt: string;
  current(): boolean; authorize(): boolean; dispose?(): void;
  body?: AgentCallBody; requestIds?: string[]; expiresAt: number; busy: boolean; pending: boolean;
}
export const sourceWakeCalls = new Map<string, SourceWakeCall>();
export const pendingWakeCalls = new Map<string, { hash: string; admission: WakeGrantAdmission; network: RemoteCallAdmission; current(location?: DurableAgentLocation): void; until: number; pending: boolean }>();
const WAKE_CALL_LIMIT = 200;
let wakeExpiryTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleWakeExpiry(): void {
  if (wakeExpiryTimer) clearTimeout(wakeExpiryTimer);
  wakeExpiryTimer = undefined;
  const deadlines = [...[...sourceWakeCalls.values()].filter(call => call.pending).map(call => call.expiresAt),
    ...[...pendingWakeCalls.values()].filter(call => call.pending).map(call => call.until)];
  if (!deadlines.length) return;
  wakeExpiryTimer = setTimeout(() => { wakeExpiryTimer = undefined; sweepWakeCalls(); }, Math.max(1, Math.min(...deadlines) - Date.now()));
  wakeExpiryTimer.unref?.();
}
export function sweepWakeCalls(all = false): void {
  for (const [id, call] of sourceWakeCalls) {
    let valid = false;
    try { valid = !all && call.expiresAt > Date.now() && call.current(); } catch { /* telemetry-exempt: retirement is fail closed. */ }
    if (!valid) { sourceWakeCalls.delete(id); call.dispose?.(); }
  }
  for (const [id, call] of pendingWakeCalls) {
    let valid = false;
    try { if (!all && call.until > Date.now()) { call.current(); valid = true; } } catch { /* telemetry-exempt: retirement is fail closed. */ }
    if (!valid) { pendingWakeCalls.delete(id); call.admission.dispose(); }
  }
  scheduleWakeExpiry();
}

/** Preflight only: never consumes an approval or starts a new operation. */
export function wakeCallFollowUpRefusal(callerId: string, targetId: string, args: Record<string, unknown>, callId: unknown): string | undefined {
  sweepWakeCalls();
  const held = typeof callId === 'string' ? sourceWakeCalls.get(callId) : undefined;
  if (held && held.callerId === callerId && held.targetId === targetId && held.pending && !held.busy
    && held.argsHash === deliveryHash(args) && held.current()) return undefined;
  return 'This wake follow-up is unavailable or no longer current. Nothing was sent.';
}

/** An explicit wake is never put in the message outbox or automatically retried. */
export async function forwardWakeAgentCall(callerId: string, targetId: string, targetName: string, args: Record<string, unknown>,
  options: { authorize?(): boolean; current?(): boolean; dispose?(): void; callId?: string; requestIds?: string[] }): Promise<McpToolResult> {
  sweepWakeCalls();
  const callId = options.callId ?? randomUUID();
  const failure = (error: string) => textResult(JSON.stringify({ status: 'not_sent', callId, error }), true);
  let held = sourceWakeCalls.get(callId), transferred = false;
  let admitted: SourceWakeCall | undefined;
  return executeIdempotentForward<SourceWakeCall, McpToolResult>({
    // Only a known pending approval can continue; terminal/unknown wakes never replay a POST.
    replay: () => undefined,
    admit: () => {
      const machine = remoteMachineOf(targetId), owner = transport, store = deliveries, self = selfFingerprint(), generation = lifecycle;
      if (!machine || !self || !owner || !/^[A-Za-z0-9_.:-]{1,200}$/.test(callId)) return { result: failure('invalid_wake_call') };
      if (options.requestIds && (!isApproval(options.requestIds) || !options.requestIds.length)) return { result: failure('invalid_wake_approval') };
      if (held) {
        if (wakeCallFollowUpRefusal(callerId, targetId, args, callId) || !options.requestIds
          || deliveryHash([...options.requestIds].sort()) !== deliveryHash([...(held.requestIds ?? [])].sort())) return { result: failure('wake_follow_up_unavailable') };
        // A continuation uses the original local one-shot permission, not a second Ask.
        held.requestIds = [...options.requestIds];
      } else {
        if (options.callId || options.requestIds || !options.authorize || !options.current) return { result: failure('wake_follow_up_unavailable') };
        if (sourceWakeCalls.size >= WAKE_CALL_LIMIT) return { result: failure('wake_call_capacity') };
        const publication = captureControllerPublication(machine), pairing = wakePairings.capture(machine);
        const sameTrust = captureTrust(machine), connectionGeneration = owner.connectionGeneration?.(machine), direction = deliveryHash(connectionAuthority({ agentId: callerId }, { agentId: parseAgentAddress(targetId).agentId, machineId: machine }));
        const originalCurrent = options.current;
        const current = () => self === selfFingerprint() && owner === transport && store === deliveries && generation === lifecycle
          && publication.current() && pairing.current() && sameTrust() && directMember(machine)
          && owner.connectionGeneration?.(machine) === connectionGeneration
          && direction === deliveryHash(connectionAuthority({ agentId: callerId }, { agentId: parseAgentAddress(targetId).agentId, machineId: machine }))
          && originalCurrent();
        if (!directEpoch(publication.epoch) || !current()) return { result: failure('authorization_changed') };
        held = { callId, callerId, targetId, argsHash: deliveryHash(args), issuedAt: new Date().toISOString(), current,
          authorize: options.authorize, dispose: options.dispose, expiresAt: Date.now() + GRANT_REQUEST_TTL_MS, busy: false, pending: false };
        sourceWakeCalls.set(callId, held); transferred = true;
      }
      admitted = held;
      admitted.busy = true;
      return { admission: admitted };
    },
    dispatch: async original => {
      const router = federationRequestRouter();
      return await forwardPreparedAgentCall(callerId, targetId, targetName, WAKE_TOOL, args, Date.now(), undefined, undefined, undefined,
        (currentArgs = args) => router?.cause(callerId, currentArgs), original.authorize, { call: original, dispatch: body => dispatchWakeCall(original, body) });
    },
    settle: result => result,
    release: () => {
      try {
        if (admitted) {
          admitted.busy = false;
          if (!admitted.pending && sourceWakeCalls.get(callId) === admitted) { sourceWakeCalls.delete(callId); admitted.dispose?.(); }
          scheduleWakeExpiry();
        }
      } finally { if (!transferred) options.dispose?.(); }
    },
  });
}

async function dispatchWakeCall(original: SourceWakeCall, body: AgentCallBody): Promise<McpToolResult> {
  const owner = transport, store = deliveries, machine = remoteMachineOf(original.targetId)!;
  const failure = (status: string, error: string) => textResult(JSON.stringify({ status, callId: body.callId, error,
    ...(status === 'unknown' && { message: 'The original wake outcome is unknown. Do not resubmit automatically; use the receipt GET and inspect the recipient before new work.' }),
  }), true);
  const current = () => sourceWakeCalls.get(original.callId) === original && original.current() && original.expiresAt > Date.now();
  const authorized = () => { try { return current() && original.authorize(); } catch { return false; /* telemetry-exempt: unreadable authorization refuses. */ } };
  if (!authorized() || !owner?.connected(machine)) return failure('not_sent', 'authorization_changed');
  try {
    if (!await owner.supportsWakeGrants?.(machine)) return failure('not_sent', 'wake_grants_unsupported');
    if (!authorized()) return failure('not_sent', 'authorization_changed');
  } catch { /* telemetry-exempt: returned as a closed not_sent failure. */ return failure('not_sent', 'wake_negotiation_unavailable'); }
  if (original.body && payloadHash(original.body) !== payloadHash(body)) return failure('not_sent', 'idempotency_conflict');
  original.pending = false;
  original.body ??= structuredClone(body);
  const hash = payloadHash(body), createdAt = original.issuedAt;
  try {
    await store.update(file => {
      const existing = file.deliveries.find(record => record.callId === body.callId);
      if (existing) {
        if (existing.payloadHash !== hash || existing.callerId !== original.callerId || existing.state !== 'retry_later' || existing.reason !== 'wake_approval_pending') throw new Error('wake_call_not_replayed');
        Object.assign(existing, { state: 'indeterminate', reason: 'wake_call_in_flight', attempts: existing.attempts + 1, updatedAt: new Date().toISOString() });
      } else {
        const record: DirectSenderDelivery = { callId: body.callId, callerId: original.callerId, targetId: original.targetId, tool: WAKE_TOOL,
          state: 'indeterminate', queuedAt: createdAt, updatedAt: createdAt, attempts: 1, payloadHash: hash,
          directCall: { version: 1, localMachine: selfFingerprint()!, machine, callerId: original.callerId, targetId: body.to, tool: WAKE_TOOL, epoch: body.epoch!, createdAt } };
        file.deliveries.push(record);
      }
    }, Date.now(), { prepare: async () => { if (!authorized()) throw new Error('wake_call_retired'); }, check: () => { if (!authorized()) throw new Error('wake_call_retired'); } });
  } catch { /* telemetry-exempt: returned as a closed not_sent failure. */ return failure('not_sent', 'wake_admission_unavailable'); }
  if (!authorized()) return failure('not_sent', 'authorization_changed');
  try {
    const response = await owner.post(machine, '/api/v1/network/agent-call', body as unknown as Record<string, unknown>);
    if (!current()) return failure('unknown', 'authorization_changed');
    const receipt = receiptOf(response.body, body.callId), result = (response.body as { result?: McpToolResult } | null)?.result;
    if (response.status !== 200 || !receipt || !result || !Array.isArray(result.content)) return failure('unknown', 'wake_outcome_unconfirmed');
    const pending = receipt.state === 'retry_later' && receipt.reason === 'wake_approval_pending';
    if (!pending && receipt.state !== 'delivered' && receipt.state !== 'refused') return failure('unknown', 'wake_outcome_unconfirmed');
    let requestIds: string[] | undefined, expiresAt = original.expiresAt;
    if (pending) {
      const data = JSON.parse((result.content[0] as { text: string }).text) as { status?: string; callId?: string; requestIds?: unknown; expiresAt?: string };
      if (data.status !== 'needs_approval' || data.callId !== body.callId || !Array.isArray(data.requestIds) || !data.requestIds.length || data.requestIds.length > 2
        || data.requestIds.some(id => typeof id !== 'string' || !id || id.length > 200) || !Number.isFinite(Date.parse(data.expiresAt ?? '')) || Date.parse(data.expiresAt!) <= Date.now()) return failure('unknown', 'invalid_wake_approval_reply');
      requestIds = data.requestIds as string[]; expiresAt = Math.min(expiresAt, Date.parse(data.expiresAt!));
    }
    await store.update(file => {
      const record = file.deliveries.find(record => record.callId === body.callId)!;
      Object.assign(record, { state: receipt.state, reason: receipt.reason, updatedAt: receipt.receiptAt ?? new Date().toISOString(),
        result: pending ? boundedDeliveryResult(result) : textResult(JSON.stringify({ status: receipt.state, callId: body.callId, error: 'wake_result_not_replayed' }), receipt.state !== 'delivered') });
    }, Date.now(), pending ? { prepare: async () => { if (!authorized()) throw new Error('wake_call_retired'); }, check: () => { if (!authorized()) throw new Error('wake_call_retired'); } } : undefined);
    if (pending && authorized()) { original.pending = true; original.requestIds = requestIds; original.expiresAt = expiresAt; }
    return result;
  } catch { /* telemetry-exempt: returned as a closed unknown failure: the outcome is unconfirmed. */ return failure('unknown', 'wake_outcome_unconfirmed'); }
}

/** A known pending Ask alone can continue; a missing in-memory lease never rebinds it. */
export function receiveWakeAgentCall(machine: string, body: AgentCallBody, authority?: GroupCallRequestAuthority): Promise<AgentCallOutcome> {
  try {
    const owner = service.wakeReceiver, store = deliveries, generation = lifecycle, run = runTool, self = selfFingerprint();
    const refusal = (error: string): AgentCallRefusal => ({ status: 403, error, message: 'This wake is unavailable or no longer authorized. Nothing was started.' });
    if (!owner || !run || !self || !authority?.key) return Promise.resolve(refusal('wake_grants_unavailable'));
    const issuedAt = body.wake?.issuedAt ?? new Date().toISOString();
    const until = Date.parse(issuedAt) + GRANT_REQUEST_TTL_MS;
    if (Date.parse(issuedAt) - Date.now() > CLOCK_SKEW_MS || until <= Date.now()) return Promise.resolve(refusal('wake_call_expired'));
    const key = `${machine}/${deliveryHash(outgoingEpoch(machine))}/${body.callId}`, hash = payloadHash(body);
    return executeIdempotentReceive<NonNullable<ReturnType<typeof pendingWakeCalls.get>>>({
      key, hash, store,
      saved: (saved) => {
        if (saved.payloadHash !== hash) return { status: 400, error: 'idempotency_conflict', message: 'This call id names different content.' };
        if (saved.wakeCall?.authorityKey && saved.wakeCall.authorityKey !== authority.key) return refusal('wake_authority_changed');
        return undefined;
      },
      seen: (seen) => seen.hash === hash ? seen.outcome : refusal('wake_call_in_flight'),
      admit: (saved) => {
        if (saved && saved.state !== 'retry_later') return { outcome: replayReceipt(body, saved) };
        sweepWakeCalls();
        let held = pendingWakeCalls.get(key);
        if (saved && (!held || held.hash !== hash)) return { outcome: { result: textResult(JSON.stringify({ status: 'unknown', callId: body.callId, error: 'wake_operation_retired' }), true),
          delivery: { callId: body.callId, state: 'indeterminate', receiptAt: saved.updatedAt } } };
        if (!saved && body.wakeApproval) return { outcome: refusal('unknown_wake_approval') };
        if (!held) {
          if (pendingWakeCalls.size >= WAKE_CALL_LIMIT) return { outcome: refusal('wake_call_capacity') };
          const network = receiveWakeAdmission(machine, body.from.agentId, body.to, body.args), pairing = wakePairings.capture(machine);
          const original = () => {
            authority.assertOperation();
            if (owner !== service.wakeReceiver || store !== deliveries || generation !== lifecycle || !pairing.current() || !isNetworkComputer(machine) || !network.current()) throw new Error('wake_authorization_retired');
          };
          try {
            const admission = owner.capture(machine, body, original);
            const current = (location?: DurableAgentLocation) => { original(); admission.current(location); };
            current(); held = { hash, admission, network, current, until, pending: false };
          } catch { /* telemetry-exempt: revoked authority is an explicit pre-effect refusal. */ return { outcome: refusal('authorization_revoked') }; }
          pendingWakeCalls.set(key, held);
        }
        const original = held;
        // The route's response fence retains the original human pairing and connection.
        authority.bindPublication?.(() => { authority.assertOperation(); if (!original.network.current()) throw new Error('wake_authorization_retired'); });
        return { admission: original };
      },
      execute: async (original) => {
        let claimed = false, started = false, execution = false, keep = false;
        const current = (location?: DurableAgentLocation) => { authority.assertRequest(); original.current(location); if (original.until <= Date.now()) throw new Error('wake_call_expired'); };
        const at = () => new Date().toISOString();
        let result: AgentToolRunResult, state: AnnexDeliveryReceipt['state'], reason: string | undefined;
        try {
          current();
          await store.update(file => {
            let record = file.inbox.find(record => record.key === key);
            if (!record) {
              const value: DirectReceiverDelivery = { key, payloadHash: hash, state: 'claimed', createdAt: at(), updatedAt: at(), wakeCall: { authorityKey: authority.key } };
              if (directEpoch(body.epoch)) value.directCall = { version: 1, localMachine: self, machine, callerId: body.from.agentId, targetId: body.to, tool: WAKE_TOOL, epoch: { ...body.epoch }, createdAt: at() };
              record = value; file.inbox.push(record);
            } else { record.state = 'claimed'; record.updatedAt = at(); delete record.result; delete record.reason; }
          }, Date.now(), { prepare: async () => { current(); }, check: current });
          claimed = true;
          current();
          const planned = await original.admission.prepare(body.wakeApproval);
          current();
          if (planned.kind === 'pending') {
            original.until = Math.min(original.until, Date.parse(planned.expiresAt));
            original.pending = true;
            state = 'retry_later'; reason = 'wake_approval_pending';
            result = textResult(JSON.stringify({ status: 'needs_approval', callId: body.callId, requestIds: planned.requestIds, expiresAt: new Date(original.until).toISOString(),
              message: 'Only a human on the receiving computer can answer this Ask. After that answer, repeat the same wake arguments with wake_call_id and these approval_request_ids. Nothing has started; timeout never approves.' }));
          } else if (planned.kind === 'refused') {
            state = 'refused'; reason = planned.code;
            result = textResult(JSON.stringify({ status: 'refused', callId: body.callId, error: planned.code,
              message: planned.code === 'wake_grants_upgrade_required' ? 'Update the calling desktop, then start a new wake so the receiver can review that exact operation. Ask first has not been approved; nothing was started.' : `${planned.reason ?? 'The receiving host refused this wake.'} Nothing was started.`,
            }), true);
          } else {
            current();
            original.pending = false;
            const target = await describe(body.to);
            current();
            execution = true; started = true;
            const caller: RemoteCaller & { admission: RemoteCallAdmission } = { name: body.from.name, machineName: peerOf(machine)?.alias ?? 'another computer',
              ...(body.from.projectName && { projectName: body.from.projectName }), ...(target?.name && { targetName: target.name }),
              machineId: machine, agentId: body.from.agentId, deliveryId: body.callId, context: body.context ?? { rootId: body.callId, depth: 0 },
              admission: { ...original.network,
                ...(original.admission.locate && { locate: async (targetId: string) => {
                  current(); if (!execution || targetId !== body.to) throw new Error('wake_authorization_retired');
                  const location = await original.admission.locate!(targetId); current(location ?? undefined); return location;
                } }),
                current: (location) => { try { if (!execution) return false; current(location); return true; } catch { /* telemetry-exempt: a retired wake witness cannot authorize input. */ return false; } },
              } };
            result = await remoteCallers.run(caller, () => run(WAKE_TOOL, body.to, formatAgentAddress({ agentId: body.from.agentId, machine }), body.args));
            execution = false;
            state = result.annexDelivery?.state ?? (result.isError ? 'indeterminate' : 'delivered');
            if (state === 'delivered' && result.isError) state = 'indeterminate';
            // A native wake is never an automatically repeatable readiness operation.
            if (state === 'retry_later') state = 'indeterminate';
            reason = result.annexDelivery?.reason ?? (result.isError ? 'wake_effect_unconfirmed' : undefined);
          }
        } catch {
          // telemetry-exempt: persist refusal before input or unknown after a possible effect.
          execution = false;
          state = started ? 'indeterminate' : 'refused'; reason = started ? 'wake_effect_unconfirmed' : 'authorization_revoked';
          result = textResult(JSON.stringify({ status: state === 'indeterminate' ? 'unknown' : 'refused', callId: body.callId, error: reason,
            message: started ? 'The wake outcome is unknown. Do not automatically resubmit it.' : 'The original wake authority changed. Nothing was started.' }), true);
        }
        try {
          if (!claimed) return refusal('wake_admission_unavailable');
          await store.update(file => {
            const record = file.inbox.find(record => record.key === key)!;
            Object.assign(record, { state, result: boundedDeliveryResult(result), updatedAt: at(), ...(reason && { reason }) });
          }, Date.now(), state === 'retry_later' ? { prepare: async () => { current(); }, check: current } : undefined);
          keep = state === 'retry_later' && reason === 'wake_approval_pending';
          return replayReceipt(body, store.get().inbox.find(record => record.key === key)!);
        } catch { /* telemetry-exempt: receiverStoreFailure reports the durable receipt failure. */ return receiverStoreFailure(new Error('wake_receipt_store_failed')); }
        finally {
          if (!keep || state !== 'retry_later') { pendingWakeCalls.delete(key); original.admission.dispose(); }
          scheduleWakeExpiry();
        }
      },
    });
  } catch (error) {
    // telemetry-exempt: preserve the async entry point's rejected-promise contract.
    return Promise.reject(error);
  }
}
