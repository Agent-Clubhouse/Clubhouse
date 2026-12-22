/** Controller-only replica. Connections still exchange controller + epoch with
 * older desktops. Both paths use the same guarded, idempotent durable writer.
 * Remote records are never relayed: only their authenticated owner publishes.
 */
import type { AnnexDeliveryEpoch } from '../../shared/annex-delivery';
import { isPublishedDispatcherState } from '../../shared/dispatcher-presence';
import { isNetworkMachine } from '../../shared/project-links';
import { captureControllerPublication } from './annex-agent-calls';
import { getIdentity } from './annex-identity';
import { capturePairing } from './pairing-bindings';
import { CONNECTION_DIRECTIONS_PAUSED, CONNECTION_DIRECTIONS_REPLICA } from './connection-directions-network';
import { learnFederationController, localFederationController, type FederationController } from './dispatcher-federation';
import type { FederationPublicationGuard } from './dispatcher-federation-policy';
import { onDispatcherChanged } from './dispatcher/dispatcher-service';
import { receiveReplica, replicaCapabilities, startReplicaNetwork, type ReplicaNetworkOptions, type ReplicaSpec, type ReplicaStore } from './replica-network';

export interface FederationControllerRecord { machine: string; controller: FederationController }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const identifier = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200 && !v.includes('@');

function parseControllers(raw: unknown, max: number): FederationControllerRecord[] {
  if (!Array.isArray(raw) || raw.length > max) throw new Error('Invalid federation controllers.');
  return raw.map((row) => {
    if (!object(row) || Object.keys(row).some(k => !['machine', 'controller'].includes(k))
      || !isNetworkMachine(row.machine)
      || !object(row.controller)) throw new Error('Invalid federation controller.');
    const c = row.controller;
    // Pairing fields belong to the reciprocal envelope, never peer-chosen saved metadata.
    if (Object.keys(c).some(k => !['agentId', 'name', 'displayName', 'enabled', 'state'].includes(k))
      || c.agentId !== null && !identifier(c.agentId) || !identifier(c.name) || typeof c.enabled !== 'boolean'
      || c.displayName !== undefined && (typeof c.displayName !== 'string' || c.displayName.length > 200)
      || c.state !== undefined && !isPublishedDispatcherState(c.state)) throw new Error('Invalid federation controller.');
    return { machine: row.machine.toLowerCase(), controller: c as unknown as FederationController };
  });
}

export const FEDERATION_CONTROLLER_REPLICA: ReplicaSpec<FederationControllerRecord> = {
  noun: 'federation controller', plural: 'federation controllers',
  capabilitiesPath: '/api/v1/network/federation-controller-capabilities', controlFeature: 'replicated-sets-v1', syncPath: '/api/v1/network/federation-controller',
  pageSize: 1, maxRecords: 1, parse: parseControllers, parseIncoming: parseControllers, keyOf: row => row.machine,
};
export const federationControllerCapabilities = () => replicaCapabilities(FEDERATION_CONTROLLER_REPLICA);
export function validateFederationControllerCapabilities(raw: unknown): void {
  if (!object(raw) || Object.keys(raw).length !== 0) throw new Error('Invalid federation controller capability request.');
}

export interface FederationControllerReplicaHost {
  self(): string | undefined;
  local(): FederationController;
  publication(machine: string): FederationPublicationGuard;
  learn(machine: string, controller: unknown, publication: FederationPublicationGuard): Promise<void>;
  onLocalChanged(listener: () => void): () => void;
}
const host: FederationControllerReplicaHost = {
  self: () => getIdentity()?.fingerprint.toLowerCase(), local: localFederationController,
  publication: machine => {
    const publication = captureControllerPublication(machine), paired = capturePairing(machine), self = getIdentity()?.fingerprint;
    return { epoch: publication.epoch, current: () => publication.current() && paired() && getIdentity()?.fingerprint === self };
  },
  learn: learnFederationController, onLocalChanged: onDispatcherChanged,
};

/** Capture before the HTTP body is awaited, so a new pairing cannot inherit an old request. */
export function captureFederationControllerReplicaCurrent(machine: string): () => boolean {
  return host.publication(machine).current;
}

function reciprocal(raw: unknown, expected: AnnexDeliveryEpoch): boolean {
  return object(raw) && Object.keys(raw).length === 2 && raw.sender === expected.receiver && raw.receiver === expected.sender;
}

function controllerStore(owner: FederationControllerReplicaHost, publications?: Map<string, FederationPublicationGuard>): ReplicaStore<FederationControllerRecord> {
  const records = () => { const machine = owner.self(); return machine ? [{ machine, controller: owner.local() }] : []; };
  return {
    // No migration or rewrite: today's { controllers: ... } file remains the sole durable store.
    migrate: async () => {}, records, publishable: records,
    page: after => ({ records: records().filter(row => after === undefined || row.machine > after) }),
    merge: async (raw, source, current = () => true) => {
      const rows = parseControllers(raw, 1), publication = publications?.get(source) ?? owner.publication(source);
      const guard = { epoch: publication.epoch, current: () => current() && publication.current() };
      if (!guard.current()) throw new Error('Federation controller pairing changed.');
      for (const row of rows) {
        if (row.machine !== source.toLowerCase()) throw new Error('Federation controller source mismatch.');
        await owner.learn(source, row.controller, guard);
        if (!guard.current()) throw new Error('Federation controller pairing changed.');
      }
    },
    // Learning remote metadata never republishes it or echoes changes to other peers.
    onChange: listener => owner.onLocalChanged(() => listener({ recordsChanged: true })),
  };
}

/** Called only through the pinned member desktop route. The envelope binds both
 * public pairing IDs; learn() independently fences the private saved pairing
 * incarnation and repeats current() at the atomic metadata commit.
 */
export async function receiveFederationController(source: string, raw: unknown, current: () => boolean, owner = host): Promise<Record<string, unknown>> {
  const publication = owner.publication(source);
  if (!object(raw) || !reciprocal(raw.epoch, publication.epoch)) throw new Error('Federation controller epoch mismatch.');
  const { epoch, ...request } = raw;
  const active = () => current() && publication.current() && reciprocal(epoch, publication.epoch);
  const result = await receiveReplica(FEDERATION_CONTROLLER_REPLICA, controllerStore(owner), source, request, active);
  if (!active()) throw new Error('Federation controller pairing changed.');
  return { ...result, epoch: publication.epoch };
}

export function startFederationControllerNetwork(options: Omit<ReplicaNetworkOptions, 'onUnsupported'> & {
  host?: FederationControllerReplicaHost;
  onLegacyPeer?(machine: string, current: () => boolean): Promise<void>;
}): () => void {
  const owner = options.host ?? host;
  const legacy = options.onLegacyPeer;
  const publications = new Map<string, FederationPublicationGuard>();
  const stop = startReplicaNetwork(FEDERATION_CONTROLLER_REPLICA, controllerStore(owner, publications), {
    ...options,
    onUnsupported: legacy,
    // The generic transport fence must also invalidate pulls when OUR pairing changes.
    pairing: machine => JSON.stringify([options.pairing(machine), owner.publication(machine).epoch]),
    transport: {
      ...options.transport,
      post: async (machine, path, body) => {
        const publication = owner.publication(machine);
        if (!publication.current()) throw new Error('Federation controller pairing changed.');
        const sync = path === FEDERATION_CONTROLLER_REPLICA.syncPath;
        const response = await options.transport.post(machine, path, sync ? { ...body, epoch: publication.epoch } : body);
        if (!publication.current()) throw new Error('Federation controller pairing changed.');
        if (legacy && response.status === 403 && object(response.body) && response.body.error === 'not_a_computer') {
          // Older controller routes use the same refusal for a direction pause and a missing pairing.
          return {
            ...response,
            handleRefusal: async (current: () => boolean) => {
              const active = () => current() && publication.current();
              if (!active()) return false;
              const probe = await options.transport.post(machine, CONNECTION_DIRECTIONS_REPLICA.capabilitiesPath, {});
              if (!active() || probe.status !== 403 || !object(probe.body) || probe.body.error !== CONNECTION_DIRECTIONS_PAUSED) return false;
              await legacy(machine, active);
              return true;
            },
          };
        }
        if (response.status !== 200) return response;
        const value = response.body;
        if (!object(value)) throw new Error('Invalid federation controller response.');
        if (!sync) {
          if (value.version !== 1 || typeof value.maxRecords !== 'number' || !Number.isSafeInteger(value.maxRecords) || value.maxRecords < 1
            || Object.keys(value).some(k => !['version', 'maxRecords'].includes(k))) throw new Error('Invalid federation controller capabilities.');
          return response;
        }
        const { epoch, ...result } = value;
        if (value.version !== 1 || !reciprocal(epoch, publication.epoch)
          || Object.keys(value).some(k => !['version', 'records', 'next', 'epoch'].includes(k))) throw new Error('Invalid federation controller response or epoch.');
        // Preserve the response's original private pairing fence until merge(),
        // including revocation/re-pairing between promise continuations.
        publications.set(machine, publication);
        return { status: response.status, body: result };
      },
    },
  });
  return () => { stop(); publications.clear(); };
}
