/** Sends one agent's call to an agent on another computer, after this computer's own checks. */
import { randomUUID } from 'crypto';
import { formatAgentAddress, parseAgentAddress } from '../../shared/agent-address';
import type { AnnexCallContext } from '../../shared/annex-delivery';
import type { AgentAddress as ConnectionEnd } from '../../shared/connection-grants';
import { federationRefusalText } from '../../shared/dispatcher-federation-requests';
import { peekCachedDurableConfig } from './agent-config-cache';
import { agentRegistry } from './agent-registry';
import { type AgentCallBody, isContext, payloadHash } from './annex-agent-call-body';
import { hit, isReadTool, LOOP_LIMIT, LOOP_MESSAGE, LOOP_TOOLS, pairKey, QUEUED_TOOLS } from './annex-agent-call-limits';
import { executeIdempotentForward } from './annex-agent-call-once';
import { flushOutbox, queue, queuedResult } from './annex-agent-call-outbox';
import {
  AGENT_CALL_MAX_BYTES, AGENT_CALL_VERSION, directEpoch, directMember, isNetworkComputer, offlineAnswer, outgoingEpoch, remoteMachineOf,
  selfFingerprint,
} from './annex-agent-call-peers';
import { deliveries, describe, lifecycle, logFlushError, service, transport } from './annex-agent-call-state';
import { deliveryHash, deliveryLane, readDeliveries } from './annex-delivery-store';
import type { DirectCallProvenance, DirectSenderDelivery } from './annex-direct-call-receipts';
import { captureTrust } from './annex-remote-caller';
import type { SourceWakeCall } from './annex-wake-calls';
import { isRemoteDispatcherNewsTool, outgoingRemoteToolRefusal } from './clubhouse-mcp/grant-check';
import { textResult } from './clubhouse-mcp/tool-result';
import type { McpToolResult } from './clubhouse-mcp/types';
import { connectionAuthority, connectionDirectionActive, getConnectionDirection } from './connection-grants-store';
import { FEDERATION_MANAGEMENT_TOOLS, federationDirection, federationMessageDirection, federationRequestRouter, federationStatus } from './dispatcher-federation-policy';
import { type HeldAgentIdentity, heldAgentIdentityKey, readHeldAgentIdentity } from './held-agent-identity';
import type { HeldMessageApprovalFactory } from './held-message-approval';
import { logFailure } from './log-failure';

/** A wake admitted here already, and what sends it: a wake keeps its own record and never joins the ordinary send. */
interface WakeForward {
  call: SourceWakeCall;
  dispatch(body: AgentCallBody): Promise<McpToolResult>;
}

/** Main-only transport entry. A model never supplies the causal context or prepared envelope. */
export async function forwardPreparedAgentCall(callerId: string, targetId: string, targetName: string, tool: string, args: Record<string, unknown>, now = Date.now(), context?: AnnexCallContext, prepared?: (id: string) => void,
  direct?: { authorization: { policyHash: string }; current(): boolean }, resolveCause?: (currentArgs?: Record<string, unknown>) => AnnexCallContext | undefined, authorize?: () => boolean, wake?: WakeForward, heldApproval?: HeldMessageApprovalFactory): Promise<McpToolResult> {
  const { agentId: to } = parseAgentAddress(targetId);
  const machine = remoteMachineOf(targetId);
  const heldOwner = transport, heldStore = deliveries, heldLifecycle = lifecycle;
  let heldSender: HeldAgentIdentity | undefined;
  if (args.hold_if_sleeping === true) {
    const projectPath = agentRegistry.get(callerId)?.projectPath;
    if (!projectPath) return textResult('Held delivery needs the sender’s existing saved identity.', true);
    try {
      const saved = readHeldAgentIdentity(projectPath, callerId), cached = peekCachedDurableConfig(projectPath, callerId);
      if (!saved || cached && heldAgentIdentityKey(cached) !== saved.identity) return textResult('The saved sender changed; no held message was admitted.', true);
      heldSender = saved;
    } catch { /* telemetry-exempt: a saved identity refusal never queues input. */ return textResult('The saved sender is unavailable; no held message was admitted.', true); }
  }
  const self = selfFingerprint();
  if (!machine || !self || !transport) return textResult('That agent is on another machine, which this one is not connected to.', true);
  const machineName = transport.machineName(machine) ?? 'the other computer';
  if (authorize) {
    const check = authorize;
    const sameTrust = captureTrust(machine);
    authorize = () => sameTrust() && check();
  }
  if (!isNetworkComputer(machine)) return textResult(`${machineName} is not in this computer's Annex Network, so its agents can't be reached from here.`, true);
  // A connection made under an earlier pairing with that computer sends nothing until the person turns it back on here.
  const saved = federationDirection({ agentId: callerId }, { agentId: to, machineId: machine }) ? undefined : getConnectionDirection({ agentId: callerId }, { agentId: to, machineId: machine });
  if (saved && !connectionDirectionActive(saved)) return textResult(`This connection was made before ${machineName} was removed or paired again, so it is off. Turn it back on in the Connections card.`, true);
  if (context !== undefined && !isContext(context)) return textResult('The trusted Annex causal context is invalid.', true);
  args = structuredClone(args);
  if (context) context = structuredClone(context);
  const controllerLink = federationDirection({ agentId: callerId }, { agentId: to, machineId: machine })
    ?? (direct && isRemoteDispatcherNewsTool(tool) ? federationMessageDirection({ agentId: callerId }, { agentId: to, machineId: machine }) : undefined);
  if (direct && (!controllerLink || !direct.current())) return textResult('The remote Dispatcher or sender permission changed before delivery.', true);
  const toolRefusal = outgoingRemoteToolRefusal(tool, !!controllerLink);
  if (toolRefusal) return textResult(toolRefusal, true);
  const controllerStatus = controllerLink && federationStatus({ agentId: callerId }, { agentId: to, machineId: machine });
  if (controllerStatus && controllerStatus.state === 'unavailable') return textResult(controllerStatus.reason, true);
  if (args.idempotency_key !== undefined && (typeof args.idempotency_key !== 'string' || !args.idempotency_key.trim() || args.idempotency_key.length > 200)) {
    return textResult('idempotency_key must be a non-empty string of at most 200 characters.', true);
  }
  const epoch = outgoingEpoch(machine);
  // The caller's key identifies admission before a new causal root is created.
  // Keep the legacy empty root slot so existing ordinary-agent keys retain their IDs.
  // Keep the first context in the ledger even after its outbox entry is removed.
  const sourceKey = QUEUED_TOOLS.has(tool) && (args.idempotency_key !== undefined || args.task_id !== undefined)
    ? deliveryHash([self, callerId, machine, to, tool, args.idempotency_key ?? args.task_id, undefined, epoch]) : undefined;
  // A keyed management call (#4011): scoped to sender, target, tool and epoch; never queued or replayed from an outbox.
  // It keeps one fixed root, so the same key in a later turn is the same call.
  const fixedRoot = FEDERATION_MANAGEMENT_TOOLS.has(tool) && args.idempotency_key !== undefined;
  let callId = wake?.call.callId ?? sourceKey ?? (fixedRoot
    ? deliveryHash(['federation-management', self, callerId, machine, to, tool, args.idempotency_key, epoch]) : randomUUID());
  const reads = readDeliveries(deliveries);
  const keyed = sourceKey ? reads.keyedCallId(sourceKey) : undefined;
  const heldIssuedAt = new Date().toISOString();
  if (keyed !== undefined) callId = keyed;
  else if (args.hold_if_sleeping === true) callId = `held_${Date.parse(heldIssuedAt).toString(36)}_${randomUUID()}`;
  const previous = QUEUED_TOOLS.has(tool) ? reads.sender(callId) : undefined;
  const retainedContext = wake?.call.body?.context ?? previous?.context ?? reads.queued(callId)?.body.context
    ?? (previous ? { rootId: callId, depth: 0 } : undefined);
  if (!retainedContext && !context && !fixedRoot) {
    try { context = resolveCause?.(args); }
    catch (err) { return textResult(federationRefusalText(err), true); /* telemetry-exempt: invalid ancestry selection is returned to the caller */ }
  }
  context = fixedRoot ? { rootId: callId, depth: 0 } : retainedContext ?? context ?? { rootId: callId, depth: 0 };
  delete args.caused_by; // Local selector is not remote task data or part of idempotent payload identity.
  const sender = await describe(callerId);
  const body: AgentCallBody = {
    v: AGENT_CALL_VERSION,
    callId,
    from: { agentId: callerId, name: service.nameOfLocalSender?.(callerId) ?? sender?.name ?? callerId, ...(sender?.projectName && { projectName: sender.projectName }) },
    to,
    tool,
    args,
    epoch,
    context,
  };
  if (args.hold_if_sleeping === true) {
    if (tool !== 'send_message' || controllerLink || !directEpoch(epoch)) return textResult('Held delivery is available only for an ordinary remote agent message.', true);
    body.heldMessage = previous?.heldMessage ?? { version: 1, issuedAt: heldIssuedAt };
  }

  if (wake) {
    body.wake = { version: 1, issuedAt: wake.call.issuedAt };
    if (wake.call.requestIds) body.wakeApproval = [...wake.call.requestIds];
  }
  if (Buffer.byteLength(JSON.stringify(body)) > AGENT_CALL_MAX_BYTES) return textResult('That is too large to send to another computer. Send a shorter message, or a file it can read there.', true);

  return executeIdempotentForward<{ online: boolean; behind: boolean } | undefined, McpToolResult | undefined>({
    replay: () => {
      if (!QUEUED_TOOLS.has(tool) || !previous) return undefined;
      if (previous.payloadHash !== payloadHash(body)) return textResult('idempotency_conflict: this delivery key already names different content. Use a new key for a new message.', true);
      prepared?.(previous.callId);
      return previous.result ?? queuedResult(body.callId, `Delivery is ${previous.state}${previous.state !== 'delivered' && previous.reason ? `: ${previous.reason}` : ''}.`);
    },
    admit: async () => {
      if (controllerLink && LOOP_TOOLS.has(tool)) {
        try { await federationRequestRouter()?.before(callerId, machine, to, context, args, tool); }
        catch (err) { return { result: textResult(federationRefusalText(err), true) }; /* telemetry-exempt: the federation refusal is returned to the caller */ }
      }
      // Counted here too, so the limit holds for messages both ways (D233).
      if (LOOP_TOOLS.has(tool) && !hit(pairKey({ machine: self, agentId: callerId }, { machine, agentId: to }), LOOP_LIMIT.windowMs, LOOP_LIMIT.messages, now)) return { result: textResult(LOOP_MESSAGE, true) };
      if (QUEUED_TOOLS.has(tool)) {
        // Keep FIFO within this sender-to-receiver lane; unrelated targets can proceed.
        const online = transport!.connected(machine);
        const behind = readDeliveries(deliveries).hasWaiting(machine, deliveryLane(body));
        const heldCurrent = body.heldMessage ? () => heldOwner === transport && heldStore === deliveries && heldLifecycle === lifecycle
          && directMember(machine) && deliveryHash(epoch) === deliveryHash(outgoingEpoch(machine)) && !!authorize?.()
          && !!heldSender && deliveryHash(readHeldAgentIdentity(heldSender.projectPath, callerId)) === deliveryHash(heldSender) : undefined;
        const admitted = await queue(machine, body, targetId, direct, heldCurrent, heldSender, heldApproval);
        if (admitted !== body.callId) {
          const joined = readDeliveries(deliveries).sender(admitted)!;
          prepared?.(admitted);
          return { result: joined.result ?? queuedResult(admitted, `Delivery is ${joined.state}.`) };
        }
        // A prepared id is useful only after durable admission actually exists.
        prepared?.(body.callId);
        return { admission: { online, behind } };
      } else if (!transport!.connected(machine)) {
        if (isReadTool(tool)) return { result: textResult(JSON.stringify({ status: 'offline', running: false, message: `${targetName} is on ${machineName}, which is offline.` }, null, 2)) };
        if (FEDERATION_MANAGEMENT_TOOLS.has(tool)) return { result: offlineAnswer(transport!, machine) };
        return { result: textResult(`${targetName} is on ${machineName}, which is offline, so this can't be done now.`, true) };
      }
      return { admission: undefined };
    },
    dispatch: async admission => {
      if (!admission) return wake ? wake.dispatch(body) : send(machine, body, machineName, authorize);
      if (admission.online && (!admission.behind || body.heldMessage)) {
        await flushOutbox(machine);
        const finished = readDeliveries(deliveries).sender(body.callId);
        if (finished?.result) return finished.result;
        if (finished?.reason === 'sleeping_held') return queuedResult(body.callId, `Held on ${machineName} until ${targetName} next wakes normally. It will not wake the agent and expires after 24 hours.`);
      } else if (admission.online) void flushOutbox(machine).catch(logFlushError);
      return undefined;
    },
    settle: (result, admission) => {
      if (result) return result;
      const taskId = typeof args.task_id === 'string' ? ` task_id=${args.task_id}.` : '';
      return admission!.online
        ? queuedResult(body.callId, `Queued for ${targetName} on ${machineName}, waiting for delivery.${taskId}`)
        : queuedResult(body.callId, `${targetName} is on ${machineName}, which is offline. The message waits here until ${machineName} is back.${taskId}`);
    },
  });
}

async function send(machine: string, body: AgentCallBody, machineName: string, authorize?: () => boolean): Promise<McpToolResult> {
  const allowed = () => {
    try { return !authorize || authorize(); }
    catch { return false; /* telemetry-exempt: an unreadable current grant cannot authorize dispatch. */ }
  };
  const revoked = () => textResult(JSON.stringify({ status: 'not_sent', callId: body.callId, error: 'authorization_changed' }), true);
  if (!allowed()) return revoked();
  if (!isReadTool(body.tool)) {
    const store = deliveries;
    const generation = lifecycle;
    const owner = transport;
    const self = selfFingerprint();
    if (!self || !directEpoch(body.epoch)) return textResult(JSON.stringify({ status: 'not_sent', callId: body.callId, error: 'pairing_unverified' }), true);
    const from: ConnectionEnd = { agentId: body.from.agentId };
    const to: ConnectionEnd = { agentId: body.to, machineId: machine };
    const direction = deliveryHash(connectionAuthority(from, to));
    const createdAt = new Date().toISOString();
    const directCall: DirectCallProvenance = { version: 1, localMachine: self, machine, callerId: body.from.agentId, targetId: body.to, tool: body.tool,
      epoch: { ...body.epoch }, createdAt };
    const prior = readDeliveries(store).sender(body.callId);
    if (prior && prior.payloadHash !== payloadHash(body)) {
      return textResult(JSON.stringify({ status: 'not_sent', callId: body.callId, error: 'idempotency_conflict', message: 'This key already names a different call. Use a new key for a new call.' }), true);
    }
    try {
      await store.update((file) => {
        // Only a keyed management retry reuses an id (#4011): keep one record, never a duplicate.
        const existing = file.deliveries.find((r) => r.callId === body.callId);
        if (existing) {
          if (existing.payloadHash !== payloadHash(body)) throw new Error('idempotency_conflict');
          existing.attempts += 1; existing.updatedAt = createdAt;
          return;
        }
        const record: DirectSenderDelivery = {
          callId: body.callId, callerId: body.from.agentId, targetId: formatAgentAddress({ agentId: body.to, machine }), tool: body.tool,
          state: 'indeterminate', queuedAt: createdAt, updatedAt: createdAt, attempts: 1, payloadHash: payloadHash(body), directCall,
        };
        file.deliveries.push(record);
      });
    } catch (error) {
      // telemetry-exempt: logged by logFlushError and returned as a not_sent result.
      logFlushError(error);
      return textResult(JSON.stringify({ status: 'not_sent', callId: body.callId, error: 'delivery_store_unavailable' }), true);
    }
    // Admission added an await. A stored observation never authorizes dispatch
    // under a replacement pairing, service, or connection permission.
    if (generation !== lifecycle || store !== deliveries || owner !== transport || self !== selfFingerprint() || !owner?.connected(machine)
      || !directMember(machine) || deliveryHash(body.epoch) !== deliveryHash(outgoingEpoch(machine))
      || direction !== deliveryHash(connectionAuthority(from, to)) || !allowed()) {
      return textResult(JSON.stringify({ status: 'not_sent', callId: body.callId, error: 'authorization_changed' }), true);
    }
  }
  try {
    const response = await transport!.post(machine, '/api/v1/network/agent-call', body as unknown as Record<string, unknown>);
    const result = (response.body as { result?: McpToolResult } | null)?.result;
    if (response.status === 200 && result && Array.isArray(result.content)) return result;
    const refusal = response.body as { error?: unknown; message?: unknown } | null;
    if ([400, 403, 404, 429].includes(response.status) && typeof refusal?.error === 'string' && typeof refusal.message === 'string') {
      return textResult(refusal.message, true);
    }
  } catch (err) {
    // telemetry-exempt: logged by logFailure; the caller gets an indeterminate or unusable-reply result.
    logFailure('core:annex', 'An agent call to another machine failed', err, { tool: body.tool });
  }
  if (isReadTool(body.tool)) return textResult(`No usable reply to the read from ${machineName}. Try again when the connection is available.`, true);
  return textResult(JSON.stringify({
    status: 'indeterminate', callId: body.callId,
    message: `No definitive receipt arrived from ${machineName}. The operation may have taken effect. Check the target before issuing another call.`,
  }), true);
}
