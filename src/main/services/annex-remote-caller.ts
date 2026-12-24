/** The agent on another computer whose call runs here now, and what it was let in with. */
import { AsyncLocalStorage } from 'async_hooks';
import type { AnnexCallContext } from '../../shared/annex-delivery';
import { type AgentAddress as ConnectionEnd, WAKE_TOOL } from '../../shared/connection-grants';
import { peerOf } from './annex-agent-call-peers';
import { captureControllerPublication, service } from './annex-agent-call-state';
import { deliveryHash } from './annex-delivery-store';
import * as annexPeers from './annex-peers';
import { remoteDirectionPermits } from './clubhouse-mcp/grant-check';
import type { DurableAgentLocation } from './clubhouse-mcp/tools/agent-lifecycle';
import { connectionAuthority } from './connection-grants-store';
import { federationDirection } from './dispatcher-federation-policy';

/** The sender of a call that came from another machine, while its tool runs here. */
export interface RemoteCaller {
  name: string;
  machineName: string;
  projectName?: string;
  /** The name of the agent here it's calling, for the tool's answer. */
  targetName?: string;
  machineId: string;
  agentId: string;
  deliveryId: string;
  context: AnnexCallContext;
}

export interface RemoteCallAdmission {
  heldMessage?: true;
  targetId: string;
  tool: string;
  argsHash: string;
  current(location?: DurableAgentLocation): boolean;
  locate?(targetId: string): Promise<DurableAgentLocation | null>;
}
type RemoteWakeAdmissionCheck = ((location?: DurableAgentLocation) => boolean) & Pick<RemoteCallAdmission, 'locate'>;
export const remoteCallers = new AsyncLocalStorage<RemoteCaller & { admission?: RemoteCallAdmission }>();

/** The other machine's agent this call is for, if the call came from one. */
export function currentRemoteCaller(): RemoteCaller | undefined {
  return remoteCallers.getStore();
}

/** Only a receiver-owned held attempt may add the input fence to send_message. */
export function captureHeldMessageInput(targetId: string, args: Record<string, unknown>): (() => void) | undefined {
  if (!remoteCallers.getStore()?.admission?.heldMessage) return undefined;
  const check = captureRemoteCallAdmission(targetId, 'send_message', args);
  return () => { if (!check?.()) throw new Error('held_message_authority_retired'); };
}

/** Main-only recipient authority captured by receiveAgentCall before its first await. */
export function captureRemoteCallAdmission(targetId: string, tool: string, args: Record<string, unknown> = {}): RemoteWakeAdmissionCheck | undefined {
  const caller = remoteCallers.getStore();
  if (!caller) return undefined;
  const admission = caller.admission;
  // A handler cannot mint replacement authority after description/claim I/O,
  // nor reuse this witness for a different operation or target.
  const check: RemoteWakeAdmissionCheck = (location) => !!admission && admission.targetId === targetId && admission.tool === tool
    && admission.argsHash === deliveryHash(args) && admission.current(location);
  if (admission?.locate) check.locate = async (id) => {
    if (id !== targetId || !check()) throw new Error('wake_authorization_retired');
    return admission.locate!(id);
  };
  return check;
}

/** Whether `machine` is still paired under the keys, role, pairing and kind it has now. */
export function captureTrust(machine: string): () => boolean {
  const trust = () => {
    const peer = peerOf(machine);
    return peer && deliveryHash([annexPeers.trustOf(peer), peer.kind]);
  };
  const original = trust();
  return () => !!original && trust() === original;
}

export function receiveWakeAdmission(machine: string, agentId: string, targetId: string, args: Record<string, unknown>): RemoteCallAdmission {
  const publication = captureControllerPublication(machine);
  const sameTrust = captureTrust(machine);
  const needsMessage = args.message !== undefined && args.message !== null;
  const from: ConnectionEnd = { agentId, machineId: machine };
  const to: ConnectionEnd = { agentId: targetId };
  const direction = deliveryHash(connectionAuthority(from, to));
  return { targetId, tool: WAKE_TOOL, argsHash: deliveryHash(args), current: () => sameTrust() && publication.current()
    && direction === deliveryHash(connectionAuthority(from, to))
    && directPermission(machine, agentId, targetId, WAKE_TOOL, true)
    && (!needsMessage || directPermission(machine, agentId, targetId, 'send_message', true)) };
}

export function directPermission(machine: string, caller: string, target: string, tool: string, incoming: boolean): boolean {
  const from: ConnectionEnd = incoming ? { agentId: caller, machineId: machine } : { agentId: caller };
  const to: ConnectionEnd = incoming ? { agentId: target } : { agentId: target, machineId: machine };
  const direction = connectionAuthority(from, to);
  // A retained claim does not confer a link or permission. Unrepresented
  // Dispatcher policy cannot be inferred from its earlier successful call.
  if (!remoteDirectionPermits(direction, tool, () => !!federationDirection(from, to))) return false;
  if (incoming && service.remoteDispatcher?.isTarget(target) && !service.remoteDispatcher.isAvailable(target)) return false;
  return true;
}
