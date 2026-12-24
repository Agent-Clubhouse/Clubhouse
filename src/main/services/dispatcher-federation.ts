/** Membership owns controller links. The pinned computer publishes its controller,
 * never its visible chat. Offline metadata is retained, but revocation wins on
 * every lookup, including attempts already waiting in durable delivery. */
import { bindCreatedRecords, capturePairing, recordActive } from './pairing-bindings';
import { DEFAULT_DISPATCHER_NAME, DISPATCHER_CONTROLLER_NAME } from '../../shared/dispatcher-name';
import { cleanDispatcherName } from '../../shared/dispatcher-personality';
import { formatAgentAddress } from '../../shared/agent-address';
import type { AgentAddress, ConnectionDirection } from '../../shared/connection-grants';
import { createSettingsStore } from './settings-store';
import { ownPairing } from './annex-network-membership';
import { listPeers } from './annex-peers';
import { onDevicesChanged } from './annex-device-signal';
import { dispatcherDisplayName, getDispatcherAgentId, getDispatcherState, isDispatcherEnabled, onDispatcherChanged } from './dispatcher/dispatcher-service';
import { isPublishedDispatcherState, type PublishedDispatcherState } from '../../shared/dispatcher-presence';
import { FEDERATION_DISABLED_TOOLS, FEDERATION_SOURCE_ID, setFederationLookup, setFederationMessageLookup, setFederationStatus, type FederationPublicationGuard } from './dispatcher-federation-policy';
import type { PersistedBindingSource } from './persisted-bindings';

export interface FederationController {
  agentId: string | null;
  /** Legacy tool-addressing name. Never changes on a rename. */
  name: string;
  /** User-facing name, absent on older computers. */
  displayName?: string;
  enabled: boolean;
  /** Whether it is working or asleep, for presence (#3349). Older computers don't send it. */
  state?: PublishedDispatcherState;
  pairingId?: string;
  ownPairingId?: string;
}
const controllers = createSettingsStore<{ controllers: Record<string, FederationController> }>(
  'dispatcher-federation.json', { controllers: {} }, undefined,
  { atomic: true, audit: { key: 'dispatcher_federation' } },
);
const listeners = new Set<() => void>();
export function federationDisplayName(info: FederationController): string {
  const name = info.displayName ?? (info.name === DISPATCHER_CONTROLLER_NAME ? DEFAULT_DISPATCHER_NAME : info.name);
  return cleanDispatcherName(name) || DEFAULT_DISPATCHER_NAME;
}

export function localFederationController(): FederationController {
  const enabled = isDispatcherEnabled();
  return { agentId: getDispatcherAgentId(), name: DISPATCHER_CONTROLLER_NAME, displayName: dispatcherDisplayName(), enabled, ...(enabled && { state: localDispatcherState() }) };
}

/** As the Dispatcher's own badge judges it: asleep while its agent isn't running, working while requests are under way. */
function localDispatcherState(): PublishedDispatcherState {
  const state = getDispatcherState();
  if (!state.workRunning) return 'asleep';
  return state.requestsUnderWay > 0 ? 'working' : 'online';
}

/** Hear when a computer's published controller changes. */
export function onFederationControllersChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function remoteFederationController(machine: string): FederationController | undefined {
  const peer = listPeers().find((p) => p.fingerprint.toLowerCase() === machine.toLowerCase() && p.role === 'member' && p.kind !== 'phone');
  const saved = controllers.get().controllers[machine.toLowerCase()];
  if (!peer || !saved || saved.pairingId !== peer.pairingId || (saved.ownPairingId ?? 'legacy') !== (ownPairing()?.id ?? 'legacy')) return undefined;
  // A publication saved under a pairing that has since ended stays saved but does not act.
  if (!recordActive('federation', `controller:${machine.toLowerCase()}`, [machine.toLowerCase()])) return undefined;
  return { ...saved, displayName: typeof saved.displayName === 'string' ? cleanDispatcherName(saved.displayName) || DEFAULT_DISPATCHER_NAME : undefined };

}

export async function learnFederationController(machine: string, raw: unknown, publication?: FederationPublicationGuard): Promise<void> {
  const peer = listPeers().find((p) => p.fingerprint.toLowerCase() === machine.toLowerCase() && p.role === 'member' && p.kind !== 'phone');
  if (!peer) return;
  const pairing = publication?.epoch.receiver ?? peer.pairingId ?? 'legacy';
  const selfPairing = publication?.epoch.sender ?? ownPairing()?.id ?? 'legacy';
  const current = () => (!publication || publication.current()) && (ownPairing()?.id ?? 'legacy') === selfPairing && listPeers().some((p) => p.fingerprint.toLowerCase() === machine.toLowerCase()
    && p.role === 'member' && p.kind !== 'phone' && (p.pairingId ?? 'legacy') === pairing);
  if (!current()) return;
  const value = raw as FederationController | null;
  if (!value || typeof value !== 'object' || typeof value.enabled !== 'boolean'
    || typeof value.name !== 'string' || !value.name || value.name.length > 200
    || (value.displayName !== undefined && (typeof value.displayName !== 'string' || value.displayName.length > 200))
    || (value.agentId !== null && (typeof value.agentId !== 'string' || !value.agentId || value.agentId.length > 200 || value.agentId.includes('@')))
    || (value.state !== undefined && !isPublishedDispatcherState(value.state))) return;
  const info = { agentId: value.agentId, name: value.name, ...(value.displayName !== undefined && { displayName: cleanDispatcherName(value.displayName) || DEFAULT_DISPATCHER_NAME }), enabled: value.enabled, ...(value.state && { state: value.state }),
    ownPairingId: selfPairing, ...(peer.pairingId && { pairingId: peer.pairingId }) };
  const known = remoteFederationController(machine);
  if (JSON.stringify(known) === JSON.stringify(info)) return;
  // The same publication, kept off because no current pairing could take it: saving it again would change nothing.
  if (!known && !capturePairing(machine)() && JSON.stringify(controllers.get().controllers[machine.toLowerCase()]) === JSON.stringify(info)) return;
  // The pairing with that computer as the publication arrived: it is bound to this one only.
  const receivedUnder = capturePairing(machine);
  const stale = new Error('Controller publication belongs to an earlier network pairing or service.');
  try {
    await controllers.update((file) => (
      // Publications from computers no longer paired are kept, inactive, never erased here.
      { controllers: { ...file.controllers, [machine.toLowerCase()]: info } }
    ), { prepare: async () => {}, check: () => { if (!current() || !receivedUnder()) throw stale; } });
  } catch (err) {
    if (err === stale) return;
    throw err;
  }
  // Only once the publication is saved is it bound, to the pairing it arrived under; nothing is awaited in between.
  // Until then, or if that pairing ended meanwhile, it stays saved and inactive.
  if (!current() || !receivedUnder()) return;
  bindCreatedRecords('federation', [{ key: `controller:${machine.toLowerCase()}`, peers: [machine.toLowerCase()] }]);
  for (const listener of listeners) listener();
}

/** The receiving computer's own copy, derived from its own membership. */
export function controllerDirection(from: AgentAddress, to: AgentAddress): ConnectionDirection | undefined {
  if (!!from.machineId === !!to.machineId) return undefined;
  const remote = from.machineId ? from : to;
  const local = from.machineId ? to : from;
  if (local.agentId !== getDispatcherAgentId()) return undefined;
  const machine = remote.machineId!.toLowerCase();
  const peer = listPeers().find((p) => p.fingerprint.toLowerCase() === machine && p.role === 'member' && p.kind !== 'phone');
  if (!peer) return undefined;
  if (remoteFederationController(machine)?.agentId !== remote.agentId) return undefined;
  const joinedAt = peer.pairedAt || new Date(0).toISOString();
  return { from, to, disabledTools: [...FEDERATION_DISABLED_TOOLS], link: { createdAt: joinedAt }, updatedAt: joinedAt };
}

export const federationBindingSource: PersistedBindingSource = {
  id: FEDERATION_SOURCE_ID, prune: true, readOnlyCollect: true,
  async collect() {
    const local = localFederationController();
    if (!local.agentId || !local.enabled) return [];
    return listPeers().flatMap((peer) => {
      if (peer.role !== 'member' || peer.kind === 'phone') return [];
      const remote = remoteFederationController(peer.fingerprint);
      if (!remote?.agentId) return [];
      const address = formatAgentAddress({ agentId: remote.agentId, machine: peer.fingerprint.toLowerCase() });
      return [{ agentId: local.agentId!, targetId: address,
        targetKind: 'agent' as const, label: `${federationDisplayName(remote)} on ${peer.alias}`, agentName: federationDisplayName(local),
        targetName: remote.name, projectName: peer.alias, disabledTools: [...FEDERATION_DISABLED_TOOLS], enabledTools: [] as string[], startingTools: true as const }, {
          agentId: address, targetId: local.agentId!, targetKind: 'agent' as const,
          label: federationDisplayName(local), agentName: federationDisplayName(remote), targetName: local.name, projectName: peer.alias,
          disabledTools: [...FEDERATION_DISABLED_TOOLS], enabledTools: [] as string[], startingTools: true as const,
        }];
    });
  },
};

export function watchFederation(changed: () => void, connected: (machine: string) => boolean = () => true): () => void {
  const offLookup = setFederationLookup(controllerDirection);
  const offMessages = setFederationMessageLookup((from, to) => {
    if (!!from.machineId === !!to.machineId) return;
    const remote = from.machineId ? from : to;
    const peer = listPeers().find((p) => p.fingerprint.toLowerCase() === remote.machineId!.toLowerCase() && p.role === 'member' && p.kind !== 'phone');
    if (!peer) return;
    const published = remoteFederationController(remote.machineId!);
    // Outgoing direct news must target the published controller, never another remote agent.
    if (!from.machineId && (!published?.agentId || !published.enabled || to.agentId !== published.agentId)) return;
    // Incoming direct news must target our hidden controller, never the visible chat.
    if (from.machineId && to.agentId !== getDispatcherAgentId()) return;
    const at = peer.pairedAt || new Date(0).toISOString();
    return { from, to, link: { createdAt: at }, updatedAt: at, disabledTools: [...FEDERATION_DISABLED_TOOLS] };
  });
  const offStatus = setFederationStatus((from, to) => {
    if (!controllerDirection(from, to)) return undefined;
    const remote = from.machineId ? from : to;
    if (!isDispatcherEnabled()) return { state: 'unavailable', reason: 'This Dispatcher is off. Controller connections are unavailable.' };
    if (!remoteFederationController(remote.machineId!)?.enabled) return { state: 'unavailable', reason: 'The other Dispatcher is off. Controller connections are unavailable.' };
    if (!connected(remote.machineId!)) return { state: 'paused', reason: 'The other computer is offline. Controller connections are paused until it reconnects.' };
    return undefined;
  });
  listeners.add(changed);
  // Authenticated sync traffic refreshes lastSeen too. Echoing that refresh
  // would make idle peers continually resync and rebuild each other.
  const offDevices = onDevicesChanged((change) => {
    if (change !== 'last-seen') changed();
  });
  const offDispatcher = onDispatcherChanged(changed);
  return () => { offLookup(); offMessages(); offStatus(); listeners.delete(changed); offDevices(); offDispatcher(); };
}
