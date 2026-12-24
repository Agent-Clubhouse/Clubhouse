/** Actions observe pushed Annex snapshots and use its durable sender for remote messages. */
import { createHash } from 'crypto';
import { addressFromNamespacedId, formatAgentAddress, localizeAgentReference, parseAgentAddress } from '../../../shared/agent-address';
import type { Agent, AgentDetailedStatus, SatelliteSnapshot } from '../../../shared/types';
import type { ActionEventKind, ActionStepResult } from '../../../shared/actions';
import type { AnnexDeliveryStatus } from '../../../shared/annex-delivery';
import { activeAgentLinks } from '../../../shared/connection-grants';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { remoteFederationController } from '../dispatcher-federation';
import { getSatellite, getSatellites } from '../annex-client';
import { getIdentity } from '../annex-identity';
import { getPeer, peerNeedsPairing } from '../annex-peers';
import { savedPairingIncarnation } from '../annex-pairing-incarnation';
import { forwardPreparedAgentCall, getDelivery, isNetworkComputer } from '../annex-agent-calls';
import { connectionToolOff } from '../clubhouse-mcp/grant-check';
import { connectionAuthority } from '../connection-grants-store';
import type { StepContext } from './engine-ports';
import type { AppEvent } from '../app-event-bus';
import { subscribe as subscribeRemoteFeed } from '../remote-agent-event-feed';
import { sanitizeRemoteDeletionWitness, type RemoteDeletionWitness } from './remote-deletion-witness';

/** A wait copied to another host or a later pairing is never deletion evidence there. */
function deletionPairing(target: string): string | undefined {
  const { machine } = parseAgentAddress(target);
  const host = getIdentity()?.fingerprint;
  const peer = machine && getPeer(machine);
  const incarnation = peer && savedPairingIncarnation(peer);
  if (!host || !peer || !incarnation || peer.networkPending || peerNeedsPairing(peer)) return undefined;
  return createHash('sha256').update(JSON.stringify(['actions.remote-deletion.v1', host.toLowerCase(), target, incarnation])).digest('hex');
}

function deletionSnapshotComplete(snapshot: SatelliteSnapshot): boolean {
  return !snapshot.snapshotTruncated?.omitted?.some((field) => ['agents', 'quickAgents', 'dispatcher'].includes(field));
}

function snapshotContainsAgent(snapshot: SatelliteSnapshot, agentId: string): boolean {
  return [...Object.values(snapshot.agents), ...Object.values(snapshot.quickAgents ?? {})].some((rows) => rows.some((row) =>
    !!row && typeof row === 'object' && 'id' in row && row.id === agentId));
}

function ordinaryAgent(machine: string, snapshot: SatelliteSnapshot, agent: Agent, projectId: string): boolean {
  return !!agent && typeof agent.id === 'string' && !!agent.id && typeof agent.name === 'string'
    && agent.kind === 'durable' && !agent.id.includes('@') && projectId !== DISPATCHER_PROJECT_ID
    && agent.projectId !== DISPATCHER_PROJECT_ID && !(agent as Agent & { isDispatcher?: boolean }).isDispatcher
    && remoteFederationController(machine)?.agentId !== agent.id && snapshot.dispatcher?.agent?.id !== agent.id;
}

function snapshotAgents(machine: string, snapshot: SatelliteSnapshot): Agent[] {
  return Object.entries(snapshot.agents).flatMap(([projectId, agents]) => agents.filter((agent) => ordinaryAgent(machine, snapshot, agent, projectId)));
}

export interface RemoteActionState {
  status: Agent['status'];
  /** Only a pushed detailed state supplies turn state; never infer idle from a live process. */
  detailed?: AgentDetailedStatus['state'];
}

/** Receipt belongs to the current pinned stream, including snapshots from older peers. */
export function remoteSnapshotReady(machine: string): boolean {
  const satellite = getSatellite(machine);
  return isNetworkComputer(machine) && satellite?.state === 'connected' && !!satellite.snapshot && !!satellite.snapshotReceipt && !satellite.snapshotUnavailable && !satellite.snapshot.snapshotTruncated?.omitted?.includes('agents');
}

export function remoteActionState(id: string): RemoteActionState | undefined {
  const found = remoteActionAgent(id);
  if (!found) return undefined;
  const supplied = (found.agent as Agent & { detailedStatus?: AgentDetailedStatus }).detailedStatus?.state;
  const detailed = supplied && ['idle', 'working', 'needs_permission', 'waiting_input', 'tool_error'].includes(supplied) ? supplied : undefined;
  return { status: found.agent.status, ...(detailed && { detailed }) };
}

export function remoteActionConnected(sender: string, target: string): boolean {
  const { agentId, machine } = parseAgentAddress(target);
  if (!machine || parseAgentAddress(sender).machine) return false;
  const direction = connectionAuthority({ agentId: sender }, { agentId, machineId: machine });
  return !!direction && !!(direction.link || direction.cardLink || activeAgentLinks(direction).length);
}

/** Same read switch as a bound get_status call, independent of send_message. */
export function remoteSourceRefusal(sender: string | undefined, target: string, event: ActionEventKind, deletionWitness?: RemoteDeletionWitness): string | null {
  const { agentId, machine } = parseAgentAddress(target);
  if (!machine || !isNetworkComputer(machine)) return 'The target computer is unknown or no longer in the Annex Network.';
  const satellite = getSatellite(machine);
  if (!satellite || satellite.state !== 'connected' || !satellite.snapshot) return 'The target computer is offline. Reconnect it before starting this Action.';
  if (!remoteSnapshotReady(machine)) return 'The paired computer has not supplied a fresh snapshot on this connection yet.';
  const snapshot = satellite.snapshot as unknown as SatelliteSnapshot;
  if (remoteFederationController(machine)?.agentId === agentId || snapshot.dispatcher?.agent?.id === agentId
    || Object.entries(snapshot.agents).some(([projectId, agents]) => agents.some((agent) => agent.id === agentId && (projectId === DISPATCHER_PROJECT_ID || agent.projectId === DISPATCHER_PROJECT_ID || (agent as Agent & { isDispatcher?: boolean }).isDispatcher)))) return 'Remote Dispatcher or controller sources are unavailable for Actions.';
  if (event === 'agent.deleted' && !deletionPairing(target)) return 'The saved pairing is unavailable for witnessing remote agent deletions.';
  const witnessed = event === 'agent.deleted' && sanitizeRemoteDeletionWitness(deletionWitness, target, Date.now());
  const deleted = witnessed && deletionSnapshotComplete(snapshot) && !snapshotContainsAgent(snapshot, agentId) && witnessed.pairing === deletionPairing(target);
  if (deletionWitness !== undefined ? deleted !== true : !remoteActionAgent(target)) return 'The remote target is unknown or is not an ordinary durable agent.';
  if (sender) {
    if (parseAgentAddress(sender).machine || !remoteActionConnected(sender, target)) return 'This Action needs an active connection from its local owner to the remote agent.';
    const direction = connectionAuthority({ agentId: sender }, { agentId, machineId: machine });
    if (connectionToolOff(direction, 'get_status')) return 'Enable get_status on the owner’s connection to read the remote agent.';
  }
  if (!['agent.woke', 'agent.slept', 'agent.created', 'agent.deleted', 'agent.error', 'agent.idle', 'agent.waiting'].includes(event)) return `The paired computer’s pushed feed cannot supply ${event}. Choose a snapshot state event instead.`;
  if ((event === 'agent.idle' || event === 'agent.waiting') && !remoteActionState(target)?.detailed) return `This paired computer does not supply ${event} in its pushed snapshots. Older peers may omit turn state.`;
  return null;
}

/** No timers or remote calls: only accepted snapshot transitions from the shared feed. */
export function subscribeRemoteActionEvents(deliver: (event: AppEvent, deletionWitness?: RemoteDeletionWitness) => void, state: (agentId: string, value: RemoteActionState) => void, refreshed: () => void = () => {}): () => void {
  const previous = new Map<string, Map<string, RemoteActionState & { deletionPairing?: string }>>();
  const accept = (machine: string, emit: boolean) => {
    if (!isNetworkComputer(machine)) { previous.delete(machine); return; }
    const satellite = getSatellite(machine);
    if (!satellite || !remoteSnapshotReady(machine) || !satellite.snapshot) return;
    const snapshot = satellite.snapshot as unknown as SatelliteSnapshot;
    if (snapshot.snapshotTruncated?.omitted?.includes('agents')) return;
    const before = previous.get(machine);
    const next = new Map<string, RemoteActionState & { deletionPairing?: string }>();
    for (const agent of snapshotAgents(machine, snapshot)) {
      const id = `${agent.id}@${machine}`;
      const value = remoteActionState(id);
      if (!value) continue;
      next.set(id, { ...value, deletionPairing: deletionSnapshotComplete(snapshot) ? deletionPairing(id) : undefined });
      const old = before?.get(id);
      if (!emit || !before) continue; // Baseline and reconnect never invent activity.
      if (!old) deliver({ type: 'agent.created', agentId: id, projectPath: '', at: Date.now() });
      if (old && old.status !== value.status) {
        if (value.status === 'running') deliver({ type: 'agent.awake', agentId: id, at: Date.now() });
        else if (value.status === 'sleeping' || value.status === 'error') deliver({ type: 'agent.asleep', agentId: id, at: Date.now() });
      }
      if (value.status === 'error' && old?.status !== 'error') deliver({ type: 'agent.error', agentId: id, via: 'hook', message: 'The paired computer reports an agent error.', at: Date.now() });
      if (old?.detailed !== value.detailed || old?.status !== value.status) state(id, value);
    }
    // Deletion needs catalog absence, never a disconnect or omitted section.
    if (emit && before) for (const id of before.keys()) {
      const pairing = before.get(id)?.deletionPairing;
      if (!next.has(id) && deletionSnapshotComplete(snapshot) && !snapshotContainsAgent(snapshot, parseAgentAddress(id).agentId) && pairing && pairing === deletionPairing(id)) {
        const at = Date.now();
        deliver({ type: 'agent.deleted', agentId: id, projectPath: '', at }, { target: id, pairing, observedAt: at });
      }
    }
    previous.set(machine, next);
    if (emit) refreshed();
  };
  for (const satellite of getSatellites()) accept(satellite.fingerprint.toLowerCase(), false);
  const unsubscribe = subscribeRemoteFeed((event) => {
    if (event.kind === 'connection') { previous.delete(event.machineId); return; }
    // Hook/approval frames carry no trustworthy turn state; do not interpret their raw payloads.
    if (event.kind === 'snapshot') accept(event.machineId, true);
  });
  return () => { unsubscribe(); previous.clear(); };
}

export function canonicalActionReference(id: string): string {
  return localizeAgentReference(formatAgentAddress(addressFromNamespacedId(id) ?? parseAgentAddress(id)), getIdentity()?.fingerprint);
}

export function remoteActionAgent(id: string) {
  const address = parseAgentAddress(id);
  if (!address.machine || !isNetworkComputer(address.machine)) return undefined;
  const satellite = getSatellite(address.machine);
  if (!satellite || satellite.state !== 'connected' || !satellite.snapshot) return undefined;
  const snapshot = satellite.snapshot as unknown as SatelliteSnapshot;
  const agent = snapshotAgents(address.machine, snapshot).find((a) => a.id === address.agentId);
  if (!agent) return undefined;
  return { agent, name: `${agent.name} on ${satellite.alias || snapshot.machine?.name || address.machine}` };
}

/** Separate connection/tool checks from the owner's grant evaluation. */
export function remoteMessageRefusal(sender: string, target: string): string | null {
  const { agentId, machine } = parseAgentAddress(target);
  if (!machine || !isNetworkComputer(machine)) return 'The target computer is unknown or no longer in the Annex Network.';
  const satellite = getSatellite(machine);
  if (!satellite || satellite.state !== 'connected' || !satellite.snapshot) return 'The target computer is offline. Reconnect it before starting this Action; already queued Annex deliveries remain durable.';
  if (remoteFederationController(machine)?.agentId === agentId || (satellite.snapshot as unknown as SatelliteSnapshot).dispatcher?.agent?.id === agentId) return 'Remote Dispatcher targets are unavailable for Actions.';
  if (!remoteActionAgent(target)) return 'The remote target is unknown or is not an ordinary durable agent.';
  const direction = connectionAuthority({ agentId: sender }, { agentId, machineId: machine });
  if (!direction || (!direction.link && !direction.cardLink && !activeAgentLinks(direction).length)) return 'This Action needs an active connection from its owner to the remote agent.';
  if (connectionToolOff(direction, 'send_message')) return 'Enable send_message on the owner’s connection to the remote agent.';
  return null;
}

export function remoteReceiptResult(receipt: AnnexDeliveryStatus): Pick<ActionStepResult, 'outcome' | 'detail' | 'remoteDelivery'> {
  const failed = ['refused', 'expired', 'indeterminate'].includes(receipt.state);
  return { outcome: failed ? 'failed' : 'done', remoteDelivery: receipt,
    detail: receipt.state === 'delivered' ? 'Message accepted by the remote runtime (model processing is not confirmed)'
      : `Remote delivery ${receipt.state}${receipt.reason ? `: ${receipt.reason}` : ''}. delivery_id=${receipt.callId}` };
}

export async function sendRemoteActionMessage(target: string, message: string, ctx: StepContext): Promise<ActionStepResult> {
  const owner = ctx.action.owner;
  const sender = owner.kind === 'agent' ? owner.agentId : owner.kind === 'dispatcher' ? ctx.dispatcherAgentId : undefined;
  const fail = (detail: string): ActionStepResult => ({ kind: 'message', outcome: 'failed', agentId: target, detail });
  if (!sender) return fail('Remote messages require a real local agent or Dispatcher owner.');
  const refusal = remoteMessageRefusal(sender, target);
  if (refusal) return fail(refusal);
  if (ctx.stepIndex === undefined) return fail('Remote message delivery requires a stable step identity.');
  const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const key = `action:${hash([ctx.action.id, ctx.runId, ctx.stepIndex])}`;
  let callId: string | undefined;
  const result = await forwardPreparedAgentCall(sender, target, remoteActionAgent(target)!.name, 'send_message', {
    message, task_id: key, idempotency_key: key,
  }, Date.now(), { rootId: `action:${hash([ctx.runId, ctx.chain])}`, parentId: ctx.runId, depth: ctx.chain.length }, (id) => { callId = id; });
  const text = result.content.map((c) => c.type === 'text' ? c.text : '').join(' ');
  const receipt = callId ? getDelivery(sender, callId) : undefined;
  if (receipt) return { kind: 'message', agentId: target, ...remoteReceiptResult(receipt) };
  return fail(text || 'Annex did not return a durable delivery receipt.');
}

export function currentRemoteReceipt(owner: import('../../../shared/actions').ActionOwner | undefined, dispatcherId: string | undefined, receipt: AnnexDeliveryStatus): AnnexDeliveryStatus | undefined {
  const sender = owner?.kind === 'agent' ? owner.agentId : owner?.kind === 'dispatcher' ? dispatcherId : undefined;
  return sender ? getDelivery(sender, receipt.callId) : undefined;
}
