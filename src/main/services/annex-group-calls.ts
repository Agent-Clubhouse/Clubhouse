/** Calls about a group project between computers, on both ends: sent once, and never repeated once their outcome is unknown. */
import { randomUUID } from 'crypto';
import { formatAgentAddress, parseAgentAddress } from '../../shared/agent-address';
import { type AgentCallBody, type AgentCallOutcome, type AgentCallRefusal, isApproval, payloadHash, receiptOf } from './annex-agent-call-body';
import { hit, OUTBOX_MAX_TOTAL, RATE_LIMIT } from './annex-agent-call-limits';
import { executeIdempotentForward, executeIdempotentReceive, type GroupCallRequestAuthority, receiverStoreFailure, replayReceipt } from './annex-agent-call-once';
import {
  AGENT_CALL_MAX_BYTES, AGENT_CALL_VERSION, CLOCK_SKEW_MS, directEpoch, directMember, outgoingEpoch, peerOf, remoteMachineOf, selfFingerprint,
} from './annex-agent-call-peers';
import { type AgentCallTransport, captureControllerPublication, deliveries, lifecycle, savedMemberPairings, service, transport } from './annex-agent-call-state';
import {
  boundedDeliveryResult, DELIVERY_MAX_AGE_MS, deliveryHash, type GroupAgentCallIntent, type SenderDelivery, validGroupAgentCallIntent,
} from './annex-delivery-store';
import type { GroupCallAdmission } from './annex-group-agent-calls';
import * as annexPeers from './annex-peers';
import { type RemoteCaller, remoteCallers } from './annex-remote-caller';
import { textResult } from './clubhouse-mcp/tool-result';
import type { McpToolResult } from './clubhouse-mcp/types';
import { withSettingsSurface } from './settings-audit';

const pendingGroupCalls = new Map<string, { hash: string; admission: GroupCallAdmission; until: number }>();
const sourceGroupCalls = new Map<string, { hash: string; callerId: string; current(): boolean; authorize(): boolean | Promise<boolean>; dispose?(): void; busy: boolean; requestIds?: string[]; expiresAt?: string }>();

/** Refusal-only local liveness check; never grants, probes a peer or creates an Ask. */
export function groupCallFollowUpRefusal(callerId: string, callId: unknown): { refuse: true; code: string; message: string } | undefined {
  if (callId === undefined) return undefined;
  const held = typeof callId === 'string' ? sourceGroupCalls.get(callId) : undefined;
  try {
    const record = typeof callId === 'string' ? deliveries.get().deliveries.find(record => record.callId === callId && record.callerId === callerId) : undefined;
    if (held && held.callerId === callerId && held.current() && !held.busy && Date.parse(held.expiresAt ?? '') > Date.now()
      && record?.state === 'retry_later' && record.reason === 'group_approval_pending') return undefined;
  } catch { /* telemetry-exempt: failed original local admission is a generic refusal. */ }
  return { refuse: true, code: 'group_follow_up_unavailable', message: 'This group follow-up is unavailable or no longer current.' };
}

/** A prepared group call holding its source lease for one forward attempt. */
interface GroupForwardAdmission {
  original: NonNullable<ReturnType<typeof sourceGroupCalls.get>>;
  body: AgentCallBody;
  hash: string;
  machine: string;
  owner: AgentCallTransport;
  store: typeof deliveries;
  current(): boolean;
  authorized(): Promise<boolean>;
}

/** Either a settled local answer, or the peer's reply still to be interpreted. */
type GroupForwardOutcome = { result: McpToolResult } | { response: Awaited<ReturnType<AgentCallTransport['post']>> };

/** Explicit one-shot group dispatch. Pending human follow-up is never an outbox retry. */
export function forwardGroupAgentCall(callerId: string, targetId: string, group: GroupAgentCallIntent, tool: string,
  args: Record<string, unknown>, options: { authorize(): boolean | Promise<boolean>; current?(): boolean; dispose?(): void; callId?: string; requestIds?: string[] }): Promise<McpToolResult> {
  const callId = options.callId ?? randomUUID();
  const failure = (status: string, error: string) => textResult(JSON.stringify({ status, error, callId,
    ...(status === 'unknown' && { message: 'The original host outcome is unknown. Do not resubmit this call automatically; inspect the selected target before starting a new operation.' }),
  }), true);
  let admitted: GroupForwardAdmission | undefined, retainedSourceLifetime = false;
  return executeIdempotentForward<GroupForwardAdmission, GroupForwardOutcome>({
    // A persisted terminal replay is only trusted against the prepared envelope's
    // hash, so it stays in admission behind the ordered validations.
    replay: () => undefined,
    admit: () => {
      const machine = remoteMachineOf(targetId), owner = transport, store = deliveries, self = selfFingerprint();
      if (!self || !machine || !owner || !validGroupAgentCallIntent(group) || !/^[A-Za-z0-9_.:-]{1,200}$/.test(callId)
        || !/^[A-Za-z0-9_.:-]{1,200}$/.test(callerId)) return { result: failure('not_sent', 'invalid_group_call') };
      if (options.requestIds && (!isApproval(options.requestIds) || !options.requestIds.length)) return { result: failure('not_sent', 'invalid_group_approval') };
      const publication = captureControllerPublication(machine), generation = lifecycle;
      if (!directEpoch(publication.epoch)) return { result: failure('not_sent', 'pairing_unverified') };
      const pairing = savedMemberPairings.capture(machine);
      const trust = () => { const peer = peerOf(machine); return peer && deliveryHash(annexPeers.trustOf(peer)); };
      const originalTrust = trust();
      const previous = store.get().deliveries.find(record => record.callId === callId);
      const freshCurrent = () => self === selfFingerprint() && owner === transport && store === deliveries && generation === lifecycle && publication.current()
        && pairing.current() && !!originalTrust && trust() === originalTrust && directMember(machine) && owner.connected(machine) && (options.current?.() ?? true);
      const body: AgentCallBody = { v: AGENT_CALL_VERSION, callId, from: { agentId: callerId, name: service.nameOfLocalSender?.(callerId) ?? callerId },
        to: parseAgentAddress(targetId).agentId, tool, args: structuredClone(args), group: structuredClone(group), epoch: { ...publication.epoch }, groupIssuedAt: previous?.queuedAt ?? new Date().toISOString() };
      if (options.requestIds) body.groupApproval = [...options.requestIds];
      const hash = payloadHash(body);
      let held = sourceGroupCalls.get(callId);
      if (previous) {
        if (!previous.groupCall || previous.payloadHash !== hash || previous.callerId !== callerId || previous.groupCall.machine !== machine) return { result: failure('not_sent', 'idempotency_conflict') };
        if (previous.state !== 'retry_later' || previous.reason !== 'group_approval_pending') return { result: ['delivered', 'refused'].includes(previous.state) && previous.result ? previous.result : failure('unknown', 'group_call_not_replayed') };
        if (!held || held.hash !== hash || held.busy) return { result: failure('unknown', 'group_operation_retired') };
        if (!options.requestIds?.length) return { result: previous.result ?? failure('not_sent', 'approval_required') };
        if (groupCallFollowUpRefusal(callerId, callId) || deliveryHash([...options.requestIds].sort()) !== deliveryHash([...(held.requestIds ?? [])].sort())) return { result: failure('not_sent', 'group_follow_up_unavailable') };
      } else if (options.callId || options.requestIds) return { result: failure('not_sent', 'unknown_group_call') };
      if (Buffer.byteLength(JSON.stringify(body)) > AGENT_CALL_MAX_BYTES) return { result: failure('not_sent', 'too_large') };
      if (!held) {
        for (const [id, item] of sourceGroupCalls) if (!item.busy && item.expiresAt && Date.parse(item.expiresAt) <= Date.now()) { item.dispose?.(); sourceGroupCalls.delete(id); }
        if (sourceGroupCalls.size >= OUTBOX_MAX_TOTAL) return { result: failure('not_sent', 'group_call_capacity') };
        held = { hash, callerId, current: freshCurrent, authorize: options.authorize, dispose: options.dispose, busy: false };
        sourceGroupCalls.set(callId, held);
        retainedSourceLifetime = true;
      }
      const original = held;
      original.busy = true;
      const current = () => freshCurrent() && original.current();
      const authorized = async () => {
        try { return current() && await original.authorize() && (options.authorize === original.authorize || await options.authorize()) && current(); }
        catch { return false; /* telemetry-exempt: unreadable current authorization never permits a send. */ }
      };
      admitted = { original, body, hash, machine, owner, store, current, authorized };
      return { admission: admitted };
    },
    dispatch: async ({ body, hash, machine, owner, store, current, authorized }) => {
      try {
        if (!await authorized()) return { result: failure('not_sent', 'authorization_changed') };
        if (!await owner.supportsGroupCalls?.(machine)) return { result: failure('not_sent', 'group_calls_unsupported') };
        if (!await authorized()) return { result: failure('not_sent', 'authorization_changed') };
      } catch { return { result: failure('not_sent', 'group_negotiation_unavailable') }; /* telemetry-exempt: returned to the caller as a typed not_sent failure */ }
      try {
        await store.update(file => {
          const existing = file.deliveries.find(record => record.callId === callId);
          const at = new Date().toISOString();
          if (existing) Object.assign(existing, { state: 'indeterminate', reason: 'group_call_in_flight', updatedAt: at, attempts: existing.attempts + 1 });
          else file.deliveries.push({ callId, callerId, targetId, tool, state: 'indeterminate', queuedAt: body.groupIssuedAt!, updatedAt: at, attempts: 1, payloadHash: hash,
            groupCall: { intent: body.group!, machine } });
        }, Date.now(), { prepare: async () => { if (!await authorized()) throw new Error('group_call_retired'); }, check: () => { if (!current()) throw new Error('group_call_retired'); } });
      } catch { return { result: failure('not_sent', 'group_admission_unavailable') }; /* telemetry-exempt: returned to the caller as a typed not_sent failure */ }
      try {
        if (!await authorized()) {
          const result = failure('not_sent', 'authorization_changed');
          try {
            await store.update(file => {
              const record = file.deliveries.find(record => record.callId === callId && record.payloadHash === hash && record.callerId === callerId);
              if (record) Object.assign(record, { state: 'refused', reason: 'authorization_changed', result, updatedAt: new Date().toISOString() });
            });
          } catch { /* telemetry-exempt: failure to record a proven non-dispatch does not authorize retry. */ }
          return { result };
        }
        const response = await owner.post(machine, '/api/v1/network/agent-call', body as unknown as Record<string, unknown>);
        if (!current()) return { result: failure('unknown', 'authorization_changed') };
        return { response };
      } catch { return { result: failure('unknown', 'group_outcome_unconfirmed') }; /* telemetry-exempt: returned to the caller as a typed unknown-outcome failure */ }
    },
    settle: (outcome, { original, body, store }) => {
      if ('result' in outcome) return outcome.result;
      const { response } = outcome;
      return (async () => {
        try {
          const receipt = receiptOf(response.body, callId), result = (response.body as { result?: McpToolResult } | null)?.result;
          if (response.status !== 200 || !receipt || !result || !Array.isArray(result.content)) return failure('unknown', 'group_outcome_unconfirmed');
          const pending = receipt.state === 'retry_later' && receipt.reason === 'group_approval_pending';
          if (!pending && receipt.state !== 'delivered' && receipt.state !== 'refused') return failure('unknown', 'group_outcome_unconfirmed');
          if (pending) {
            let parsed: { status?: unknown; callId?: unknown; requestIds?: unknown; expiresAt?: unknown };
            try { parsed = JSON.parse((result.content[0] as { text: string }).text); } catch { return failure('unknown', 'invalid_group_approval_reply'); /* telemetry-exempt: returned to the caller as a typed invalid_group_approval_reply failure */ }
            if (!parsed || parsed.status !== 'needs_approval' || parsed.callId !== callId || !Array.isArray(parsed.requestIds) || !parsed.requestIds.length || parsed.requestIds.length > 2
              || parsed.requestIds.some(id => typeof id !== 'string' || !id || id.length > 200)
              || typeof parsed.expiresAt !== 'string' || !(Date.parse(parsed.expiresAt) > Date.now())) return failure('unknown', 'invalid_group_approval_reply');
            original.requestIds = [...parsed.requestIds];
            original.expiresAt = new Date(Math.min(Date.parse(parsed.expiresAt), Date.parse(body.groupIssuedAt!) + DELIVERY_MAX_AGE_MS)).toISOString();
          }
          await store.update(file => {
            const record = file.deliveries.find(record => record.callId === callId)!;
            const retained = pending ? boundedDeliveryResult(result) : textResult(JSON.stringify({ status: receipt.state, callId, error: 'group_result_not_replayed' }), receipt.state !== 'delivered');
            Object.assign(record, { state: receipt.state, reason: receipt.reason, result: retained, updatedAt: receipt.receiptAt });
          });
          return result;
        } catch { /* telemetry-exempt: an unusable or unretained reply stays unknown and is never resent. */ return failure('unknown', 'group_outcome_unconfirmed'); }
      })();
    },
    release: () => {
      try {
        if (admitted) {
          const { original, store } = admitted;
          original.busy = false;
          let state: SenderDelivery['state'] | undefined;
          try { state = store.get().deliveries.find(record => record.callId === callId)?.state; }
          catch { /* telemetry-exempt: unreadable settlement cannot turn uncertainty into another send. */ }
          if (state !== 'retry_later') { original.dispose?.(); sourceGroupCalls.delete(callId); }
        }
      } finally { if (!retainedSourceLifetime) options.dispose?.(); }
    },
  });
}

export function receiveGroupAgentCall(machine: string, body: AgentCallBody, authority?: GroupCallRequestAuthority): Promise<AgentCallOutcome> {
  try {
    const owner = service.groupReceiver, store = deliveries, generation = lifecycle;
    const refuse = (error: string): AgentCallRefusal => ({ status: 403, error, message: 'This group call is unavailable or no longer authorized.' });
    if (!owner || !authority?.key || !directEpoch(body.epoch)) return Promise.resolve(refuse('group_calls_unavailable'));
    const age = Date.now() - Date.parse(body.groupIssuedAt ?? '');
    if (!Number.isFinite(age) || age < -CLOCK_SKEW_MS || age >= DELIVERY_MAX_AGE_MS) return Promise.resolve(refuse('group_call_expired'));
    const key = `${machine}/${deliveryHash(outgoingEpoch(machine))}/${body.callId}`, hash = payloadHash(body);
    const check = () => { authority.assertRequest(); if (owner !== service.groupReceiver || store !== deliveries || generation !== lifecycle) throw new Error('group_call_service_retired'); };
    return executeIdempotentReceive<NonNullable<ReturnType<typeof pendingGroupCalls.get>>>({
      key, hash, store,
      validate: () => {
        try { check(); } catch { /* telemetry-exempt: authority refusal before admission. */ return refuse('authorization_revoked'); }
        return undefined;
      },
      saved: (saved) => {
        if (saved.groupCall?.authorityKey !== authority.key) return refuse('group_authority_changed');
        if (saved.payloadHash !== hash) return { status: 400, error: 'idempotency_conflict', message: 'This call id names different content.' };
        return undefined;
      },
      seen: (seen) => seen.hash === hash
        ? { result: textResult(JSON.stringify({ status: 'unknown', callId: body.callId, error: 'group_call_in_flight' }), true), delivery: { callId: body.callId, state: 'indeterminate', receiptAt: new Date().toISOString() } }
        : { status: 400, error: 'idempotency_conflict', message: 'This call id is already running with different content.' },
      admit: (saved) => {
        if (saved && saved.state !== 'retry_later') return { outcome: replayReceipt(body, saved) };
        let held = pendingGroupCalls.get(key);
        if (held && held.until <= Date.now()) { pendingGroupCalls.delete(key); held = undefined; }
        if (saved && (!held || held.hash !== hash)) return { outcome: { result: textResult(JSON.stringify({ status: 'unknown', callId: body.callId, error: 'group_operation_retired' }), true), delivery: { callId: body.callId, state: 'indeterminate', receiptAt: saved.updatedAt } } };
        if (!hit(`group-rate:${machine}/${body.from.agentId}>${body.to}`, RATE_LIMIT.windowMs, RATE_LIMIT.calls, Date.now())) return { outcome: { status: 429, error: 'rate_limited', message: 'Too many calls. Try again in a minute.' } };
        if (!held) {
          for (const [id, item] of pendingGroupCalls) if (item.until <= Date.now()) pendingGroupCalls.delete(id);
          if (pendingGroupCalls.size >= OUTBOX_MAX_TOTAL) return { outcome: refuse('group_call_capacity') };
          try { held = { hash, admission: owner.capture(machine, body, authority.assertOperation), until: Date.parse(body.groupIssuedAt!) + DELIVERY_MAX_AGE_MS }; held.admission.current(); }
          catch { /* telemetry-exempt: revoked authority is an explicit pre-effect refusal. */ return { outcome: refuse('authorization_revoked') }; }
          pendingGroupCalls.set(key, held);
        }
        const original = held;
        authority.bindPublication?.(() => { check(); original.admission.current(); });
        return { admission: original };
      },
      execute: async (original) => {
        const current = () => { check(); original.admission.current(); };
        const at = () => new Date().toISOString();
        let claimed = false;
        try {
          current();
          await store.update(file => {
            let record = file.inbox.find(record => record.key === key);
            if (!record) { record = { key, payloadHash: hash, state: 'claimed', createdAt: at(), updatedAt: at(), groupCall: { authorityKey: authority.key } }; file.inbox.push(record); }
            else { record.state = 'claimed'; record.updatedAt = at(); delete record.result; delete record.reason; }
          }, Date.now(), { prepare: async () => { current(); }, check: current });
          claimed = true;
          current();
          const caller: RemoteCaller = { name: body.from.name, machineName: peerOf(machine)?.alias ?? 'another computer',
            machineId: machine, agentId: body.from.agentId, deliveryId: body.callId, context: body.context ?? { rootId: body.callId, depth: 0 } };
          const result = await remoteCallers.run(caller, () => withSettingsSurface('mcp', formatAgentAddress({ agentId: body.from.agentId, machine }),
            () => original.admission.run(current, body.groupApproval)));
          const pending = result.kind === 'pending';
          if (pending) original.until = Math.min(original.until, Date.parse(result.expiresAt));
          const answer = result.kind === 'completed' ? result.result : textResult(JSON.stringify({ status: pending ? 'needs_approval' : 'refused', callId: body.callId,
            ...(pending ? { requestIds: result.requestIds, expiresAt: result.expiresAt,
              message: 'A person must answer on the receiving host. After that answer, use the same target and arguments with group_call_id and approval_request_ids once.' } : { error: result.code }) }), true);
          const state = pending ? 'retry_later' as const : result.kind === 'refused' || result.kind === 'completed' && result.refusedBeforeEffect
            ? 'refused' as const : answer.isError ? 'indeterminate' as const : 'delivered' as const;
          // Keep only the disposition, never a native private answer for a later duplicate.
          const retained = pending ? boundedDeliveryResult(answer) : textResult(JSON.stringify({ status: state, callId: body.callId, error: 'group_result_not_replayed' }), state !== 'delivered');
          await store.update(file => Object.assign(file.inbox.find(record => record.key === key)!, { state, result: retained, updatedAt: at(), ...(pending && { reason: 'group_approval_pending' }) }));
          return { result: answer, delivery: { callId: body.callId, state, receiptAt: at(), ...(pending && { reason: 'group_approval_pending' }) } };
        } catch (error) {
          // The durable claim never turns an interrupted native boundary into a replayable refusal.
          if (claimed) return { result: textResult(JSON.stringify({ status: 'unknown', callId: body.callId }), true), delivery: { callId: body.callId, state: 'indeterminate', receiptAt: at() } };
          try { current(); } catch { /* telemetry-exempt: revoked authority is an explicit pre-effect refusal. */ return refuse('authorization_revoked'); }
          return receiverStoreFailure(error);
        } finally {
          let pending = false;
          try { pending = store.get().inbox.find(record => record.key === key)?.state === 'retry_later'; }
          catch { /* telemetry-exempt: retain no runnable context after unreadable settlement. */ }
          if (!pending) pendingGroupCalls.delete(key);
        }
      },
    });
  } catch (error) {
    // telemetry-exempt: preserve the async entry point's rejected-promise contract.
    return Promise.reject(error);
  }
}

/** No group call can continue after this, on either end. */
export function clearGroupCalls(): void {
  pendingGroupCalls.clear();
  for (const held of sourceGroupCalls.values()) held.dispose?.(); sourceGroupCalls.clear();
}
