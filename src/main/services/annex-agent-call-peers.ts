/** Which paired computers agent calls and remote reads may use, and how a call names them. */
import type { AnnexDeliveryEpoch } from '../../shared/annex-delivery';
import { parseAgentAddress, routeOf } from '../../shared/agent-address';
import type { AnnexPeer } from '../../shared/types';
import type { AgentCallTransport } from './annex-agent-calls';
import { HumanPairingLifetimes } from './annex-human-pairing';
import * as annexIdentity from './annex-identity';
import { ownPairing } from './annex-network-membership';
import * as annexPeers from './annex-peers';
import { textResult } from './clubhouse-mcp/tool-result';
import type { McpToolResult } from './clubhouse-mcp/types';

export const AGENT_CALL_VERSION = 1;
/** A copy dated further ahead than this is taken as made now: another machine's clock can't pin it forever. */
export const CLOCK_SKEW_MS = 5 * 60_000;
export const AGENT_CALL_MAX_BYTES = 512 * 1024;

export const selfFingerprint = (): string | undefined => annexIdentity.getIdentity()?.fingerprint.toLowerCase();

export function peerOf(machine: string): AnnexPeer | undefined {
  return annexPeers.listPeers().find(peer => peer.fingerprint.toLowerCase() === machine);
}

/** A computer in this machine's network: a member that isn't a phone (D238). */
export function isNetworkComputer(machine: string): boolean {
  const peer = peerOf(machine.toLowerCase());
  return !!peer && peer.role === 'member' && peer.kind !== 'phone';
}

/** The machine a wire's target is on, when it isn't this one. */
export function remoteMachineOf(targetId: string): string | null {
  const route = routeOf(parseAgentAddress(targetId), selfFingerprint());
  return 'machine' in route ? route.machine : null;
}

export function outgoingEpoch(machine: string): AnnexDeliveryEpoch {
  return {
    sender: ownPairing()?.id ?? 'legacy',
    receiver: peerOf(machine)?.pairingId ?? 'legacy',
  };
}

export function directMember(machine: string): boolean {
  const peer = peerOf(machine);
  return isNetworkComputer(machine) && peer?.kind === 'desktop' && !peer.networkPending;
}

export function directEpoch(epoch: AnnexDeliveryEpoch | undefined): epoch is AnnexDeliveryEpoch {
  return !!epoch && typeof epoch.sender === 'string' && typeof epoch.receiver === 'string'
    && !!epoch.sender && !!epoch.receiver && epoch.sender.length <= 200 && epoch.receiver.length <= 200
    && epoch.sender !== 'legacy' && epoch.receiver !== 'legacy';
}

/** Lifetimes of the saved pairings: one ends when its computer is paired again or removed. */
export function pairedPeerLifetimes(): HumanPairingLifetimes {
  return new HumanPairingLifetimes(fingerprint => {
    const peer = peerOf(fingerprint);
    return peer ? { peer, session: false } : undefined;
  }, annexPeers.trustOf);
}

/** An offline computer, answered at once with how long ago it was last heard from (#4011, #3961). Nothing was sent. */
export function offlineAnswer(owner: AgentCallTransport, machine: string, now = Date.now()): McpToolResult {
  const at = owner.lastHeardAt?.(machine);
  const age = typeof at === 'number' && Number.isFinite(at) && at <= now ? Math.round((now - at) / 1000) : null;
  return textResult(JSON.stringify({ status: 'offline', machine: { fingerprint: machine, name: owner.machineName(machine) ?? machine },
    last_heard: { as_of: age === null ? null : new Date(at!).toISOString(), age_seconds: age }, message: 'That computer is offline. Nothing was sent or queued.' }), true);
}
