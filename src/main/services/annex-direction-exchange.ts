/**
 * Keeping both computers' copies of a connection direction the same.
 *
 * Each sends the other the directions they share and takes the newer copy of
 * each. The controller's presence travels with them, also while the directions
 * themselves are paused.
 */
import type { AnnexDeliveryEpoch } from '../../shared/annex-delivery';
import type { ConnectionDirection } from '../../shared/connection-grants';
import { AGENT_CALL_VERSION, isNetworkComputer, selfFingerprint } from './annex-agent-call-peers';
import type { AgentCallRefusal, AgentCallTransport, StartAgentCallsOptions } from './annex-agent-calls';
import { learnNames } from './annex-agent-names';
import { onDevicePresenceChanged } from './annex-device-signal';
import { isLinked, mergeRow, nameIn, pairOf, peersFor, sourcesOf, toWire, type RowOrigin } from './annex-direction-rows';
import type { HumanPairingLifetimes } from './annex-human-pairing';
import * as annexPeers from './annex-peers';
import { networkEnabled } from './annex-settings';
import { exchangeConnectionDirections, receiveConnectionDirections, type ConnectionDirectionsReplicaPeer, type WireDirection } from './connection-directions-network';
import { connectionDirectionActive, getConnectionDirection, putConnectionDirection, type ConnectionCommitPrecondition } from './connection-grants-store';
import { federationDirection, type FederationPublicationGuard } from './dispatcher-federation-policy';
import { appLog } from './log-service';
import { trackOperation } from './main-stall-monitor';
import { capturePairing } from './pairing-bindings';

/** Directions sent per request, and kept with any one other machine. */
export const DIRECTIONS_PER_REQUEST = 200;
const DIRECTIONS_PER_MACHINE = 1000;
const PAIRING_CHANGED = 'The network pairing changed during this connection exchange.';

/** What the exchange needs from the running agent-call service. */
export interface DirectionExchangeHost {
  transport(): AgentCallTransport | null;
  federation(): StartAgentCallsOptions['federation'];
  /** Changes each time the service starts or stops. */
  lifecycle(): number;
  /** Every direction in the store. */
  listDirections(): ConnectionDirection[];
  describe(agentId: string): Promise<{ name: string } | undefined>;
  pairings: HumanPairingLifetimes;
  capturePublication(machine: string): FederationPublicationGuard;
  /** Exchanges with a connected computer, then sends what waited for it. */
  catchUp(machine: string): void;
}

interface DirectionPublicationGuard extends FederationPublicationGuard {
  membershipCurrent?(): boolean;
}
type ReceivedDirections = { applied: number; directionsPaused?: true };

class DirectionSyncPausedError extends Error {}
class DirectionPairingChangedError extends Error {}

/**
 * Connection directions are exchanged only while Annex Network membership
 * (`networkEnabled`) is on here. Off, the exchange still runs for the
 * controller, with no directions either way; saved ones stay.
 */
export function directionSyncPaused(): boolean {
  return !networkEnabled();
}

/** How a pass went: directions exchanged, the exchange went through with directions paused at either end, or it didn't get through. */
export type DirectionSyncOutcome = 'synced' | 'paused' | 'failed';

function publicationEpochMatches(raw: unknown, expected: AnnexDeliveryEpoch): boolean {
  const epoch = raw as AnnexDeliveryEpoch | null;
  return !!epoch && epoch.sender === expected.receiver && epoch.receiver === expected.sender;
}

export function createDirectionExchange(host: DirectionExchangeHost) {
  let pauseGeneration = 0;
  /** One sync at a time per machine; a change during one sends again after it, and callers wait for the last pass. */
  const syncing = new Map<string, Promise<DirectionSyncOutcome>>();
  const syncAgain = new Set<string>();
  const connectionExchanges = new Map<string, Promise<DirectionSyncOutcome>>();

  const directionsWith = (machine: string, self: string) => host.listDirections().filter(direction => peersFor(direction, self).includes(machine));

  /** Capture before awaiting a legacy request body or issuing a direction exchange. */
  function captureConnectionDirectionsPublication(machine: string): Required<DirectionPublicationGuard> {
    machine = machine.toLowerCase();
    const publication = host.capturePublication(machine), paired = capturePairing(machine);
    const member = host.pairings.capture(machine);
    const self = selfFingerprint(), generation = pauseGeneration;
    return {
      epoch: publication.epoch,
      current: () => publication.current() && paired() && member.current() && selfFingerprint() === self,
      // A local pause can still exchange controller metadata under this pairing.
      membershipCurrent: () => generation === pauseGeneration,
    };
  }

  function captureDirectionReplicaPeer(machine: string): ConnectionDirectionsReplicaPeer {
    const self = selfFingerprint();
    if (!self) throw new Error('Connection direction identity unavailable.');
    machine = machine.toLowerCase();
    const publication = captureConnectionDirectionsPublication(machine);
    return {
      self, machine,
      publication,
      paused: () => directionSyncPaused() || !publication.membershipCurrent(),
      records: () => directionsWith(machine, self).filter(connectionDirectionActive),
      toWire: direction => toWire(direction, self, host.describe),
      merge: async (rows, guard) => {
        const result = await receiveDirections(machine, { v: AGENT_CALL_VERSION, directions: rows }, Date.now(), guard);
        if ('error' in result) throw new Error(result.message);
        return result;
      },
    };
  }

  /** Captured before awaiting the authenticated HTTP body. */
  function captureConnectionDirectionsReplicaCurrent(machine: string): () => boolean {
    const peer = captureDirectionReplicaPeer(machine);
    return () => peer.publication.current() && !peer.paused();
  }

  function receiveConnectionDirectionsReplica(machine: string, raw: unknown, current: () => boolean): Promise<Record<string, unknown>> {
    return receiveConnectionDirections(captureDirectionReplicaPeer(machine), raw, current);
  }

  function watchDirectionPause(): () => void {
    let paused = directionSyncPaused();
    return onDevicePresenceChanged(() => {
      const next = directionSyncPaused();
      if (next === paused) return;
      paused = next;
      pauseGeneration++;
      if (!paused) {
        for (const peer of annexPeers.listPeers()) {
          const machine = peer.fingerprint.toLowerCase();
          if (isNetworkComputer(machine) && host.transport()?.connected(machine)) host.catchUp(machine);
        }
      }
    });
  }

  /** Direction passes and presence-only legacy passes share one transport queue per peer. */
  function queueConnectionExchange(machine: string, share: () => Promise<DirectionSyncOutcome>): Promise<DirectionSyncOutcome> {
    const previous = connectionExchanges.get(machine) ?? Promise.resolve();
    const exchange = () => trackOperation('Annex connection exchange', share);
    const queued = previous.then(exchange, exchange).finally(() => {
      if (connectionExchanges.get(machine) === queued) connectionExchanges.delete(machine);
    });
    connectionExchanges.set(machine, queued);
    return queued;
  }

  /**
   * Sends `machine` every direction this one has with it, and takes the newer of
   * what it answers with: its own share, so both copies meet even when only one
   * of the two can reach the other. Resolves whether the last pass got through
   * with directions exchanged; a pass with directions paused resolves false.
   */
  async function syncDirectionsWith(machine: string): Promise<boolean> {
    return await syncDirectionsOutcome(machine) === 'synced';
  }

  /** `syncDirectionsWith`, telling a pass with directions paused from one that didn't get through. */
  function syncDirectionsOutcome(machine: string): Promise<DirectionSyncOutcome> {
    machine = machine.toLowerCase();
    const running = syncing.get(machine);
    if (running) { syncAgain.add(machine); return running; }
    const generation = host.lifecycle();
    const run = (async () => {
      let outcome: DirectionSyncOutcome = 'failed';
      // Bounded, so a route that keeps changing ends 'failed' and the caller's timed retry takes over.
      const MAX_GENERATION_RETRIES = 2;
      let generationRetries = 0;
      let retryGeneration = false;
      try {
        do {
          retryGeneration = false;
          syncAgain.delete(machine);
          outcome = await queueConnectionExchange(machine, async () => {
            if (generation !== host.lifecycle()) return 'failed';
            // Sampled here, not before queueing: a change while waiting in the queue doesn't retire this pass.
            const activeTransport = host.transport();
            const beforeGeneration = activeTransport?.connectionGeneration?.(machine);
            const result = await exchangeShare(machine);
            // A reconnect can answer over the reverse link first, then move to the direct connection mid-pass.
            // That retires the pass, and nothing else reconnects: send it again so waiting messages can go.
            if (result === 'failed' && generation === host.lifecycle() && generationRetries < MAX_GENERATION_RETRIES
              && activeTransport && host.transport() === activeTransport && activeTransport.connected(machine)
              && activeTransport.connectionGeneration?.(machine) !== beforeGeneration) {
              generationRetries++;
              retryGeneration = true;
            }
            return result;
          });
        } while (generation === host.lifecycle() && (retryGeneration || syncAgain.has(machine)));
        return outcome;
      } finally {
        if (generation === host.lifecycle()) syncing.delete(machine);
      }
    })();
    syncing.set(machine, run);
    return run;
  }

  /** This machine's directions with `machine`, as sent: the most recent first, at most one request's worth. */
  async function shareFor(machine: string, self: string): Promise<WireDirection[]> {
    if (directionSyncPaused()) return [];
    // A direction made under an earlier pairing with that computer stays here, unsent, until the person turns it back on.
    const share = directionsWith(machine, self).filter(connectionDirectionActive)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return Promise.all(share.slice(0, DIRECTIONS_PER_REQUEST).map((d) => toWire(d, self, host.describe)));
  }

  /** A peer without the controller replica still learns presence in the legacy exchange. */
  async function syncLegacyFederationController(machine: string, current: () => boolean): Promise<void> {
    machine = machine.toLowerCase();
    const pairing = captureConnectionDirectionsPublication(machine);
    const active = () => current() && pairing.current();
    const outcome = await queueConnectionExchange(machine, async () => active() ? exchangeShare(machine, active) : 'failed');
    if (outcome === 'failed' && active()) throw new Error('Legacy federation controller exchange failed.');
  }

  async function exchangeShare(machine: string, controllerOnlyCurrent?: () => boolean): Promise<DirectionSyncOutcome> {
    const self = selfFingerprint();
    const connection = host.transport();
    if (!self || !connection?.connected(machine) || !isNetworkComputer(machine)) return 'failed';
    const owner = host.federation();
    const connectionGeneration = connection.connectionGeneration?.(machine);
    const original = captureConnectionDirectionsPublication(machine);
    const current = () => original.current() && host.transport() === connection && connection.connected(machine)
      && connection.connectionGeneration?.(machine) === connectionGeneration && (controllerOnlyCurrent?.() ?? true);
    const publication = { ...original, current };
    try {
      let replicaPaused = false;
      if (!controllerOnlyCurrent && connection.postDirectionReplica && !directionSyncPaused()) {
        const peer = captureDirectionReplicaPeer(machine);
        const outcome = await exchangeConnectionDirections(peer, connection.postDirectionReplica, current);
        if (outcome === 'synced') return outcome;
        if (!publication.current()) return 'failed';
        replicaPaused = outcome === 'paused';
      }

      // Older peers still exchange directions and controller metadata together.
      // Both paused cases keep the legacy controller exchange without sending directions.
      const shared = controllerOnlyCurrent || replicaPaused ? [] : await shareFor(machine, self);
      if (!publication.current()) return 'failed';
      const pausedHere = directionSyncPaused();
      if (!controllerOnlyCurrent && !pausedHere && !publication.membershipCurrent()) return 'failed';
      const directions = replicaPaused || pausedHere ? [] : shared;
      const response = await connection.post(machine, '/api/v1/network/connections', { v: AGENT_CALL_VERSION, directions: directions as unknown as Record<string, unknown>[], ...(owner && { controller: owner.local(), epoch: publication.epoch }) });
      if (response.status !== 200 || !publication.current()) return 'failed';
      const answer = response.body as { controller?: unknown; epoch?: unknown; directionsPaused?: unknown } | null;
      if ((answer?.epoch !== undefined || (owner && answer?.controller !== undefined)) && !publicationEpochMatches(answer?.epoch, publication.epoch)) return 'failed';
      if (owner && answer?.controller !== undefined) {
        await owner.learn(machine, answer.controller, publication);
      }
      if (!publication.current()) return 'failed';
      if (controllerOnlyCurrent || answer?.directionsPaused === true) return 'paused';
      // An earlier replica refusal is no proof the peer is still paused. It received
      // an empty share, so an unmarked reply must leave the outbox waiting for a new pass.
      if (replicaPaused) return 'failed';
      const pausedHereCounts = (): DirectionSyncOutcome => (directionSyncPaused() && publicationEpochMatches(answer?.epoch, publication.epoch) ? 'paused' : 'failed');
      if (pausedHere || directionSyncPaused()) return pausedHereCounts();
      if (!publication.membershipCurrent()) return 'failed';
      const theirs = (response.body as { directions?: unknown } | null)?.directions;
      if (Array.isArray(theirs) && theirs.length > 0) {
        const taken = await receiveDirections(machine, { v: AGENT_CALL_VERSION, directions: theirs }, Date.now(), publication);
        if ('directionsPaused' in taken) return pausedHereCounts();
        if ('error' in taken && taken.error === 'pairing_changed') return 'failed';
      }
      return publication.current() && publication.membershipCurrent() ? 'synced' : 'failed';
    } catch (err) {
      // telemetry-exempt: logged; the next connect or change sends them again.
      appLog('core:annex', 'warn', 'Could not exchange connections with another machine', { meta: { error: err instanceof Error ? err.message : String(err) } });
      return 'failed';
    }
  }

  /** What this machine answers a sync from `machine` with: its own share, for the sender to take the newer of. */
  async function shareForAnswer(machine: string): Promise<WireDirection[]> {
    const self = selfFingerprint();
    return self && isNetworkComputer(machine) ? shareFor(machine.toLowerCase(), self) : [];
  }

  /**
   * Directions `senderMachine` (a computer in the network) says it has with this
   * one. Only directions between an agent here and one on the sender's machine
   * are taken, and only for agents here that exist; the newer copy wins.
   */
  async function receiveDirections(senderMachine: string, raw: unknown, now = Date.now(), authenticated?: DirectionPublicationGuard): Promise<ReceivedDirections | AgentCallRefusal> {
    const self = selfFingerprint();
    const machine = senderMachine.toLowerCase();
    const request = raw as { v?: unknown; directions?: unknown; controller?: unknown; epoch?: unknown } | null;
    if (!self || !request || request.v !== AGENT_CALL_VERSION || !Array.isArray(request.directions) || request.directions.length > DIRECTIONS_PER_REQUEST) {
      return { status: 400, error: 'invalid_connections', message: 'The connections were not in a form this computer reads.' };
    }
    const rows: unknown[] = request.directions;
    const publication = authenticated ?? captureConnectionDirectionsPublication(machine);
    if (!publication.current() || (publication.membershipCurrent?.() === false && !directionSyncPaused())
      || (request.epoch !== undefined && !publicationEpochMatches(request.epoch, publication.epoch))) {
      return { status: 403, error: 'pairing_changed', message: PAIRING_CHANGED };
    }
    const federation = host.federation();
    if (federation && request.controller !== undefined) {
      if (!publicationEpochMatches(request.epoch, publication.epoch)) return { status: 400, error: 'invalid_controller_epoch', message: 'Controller publication requires its authenticated network pairing.' };
      await federation.learn(machine, request.controller, publication);
      if (!publication.current()) return { status: 403, error: 'pairing_changed', message: 'The network pairing changed before controller publication committed.' };
    }
    // Lead is retired (#5646): an older build's `extra.lead` is ignored and never stored.
    // Membership off here: the controller above is taken, no direction is.
    if (directionSyncPaused()) return { applied: 0, directionsPaused: true };
    // Checked again before each write, and by the store once the write holds its lock and before it saves:
    // turned off meanwhile, what was written stays and nothing more is.
    const check = () => {
      if (!publication.current()) throw new DirectionPairingChangedError(PAIRING_CHANGED);
      if (directionSyncPaused()) throw new DirectionSyncPausedError('Connection direction sync is paused.');
      if (publication.membershipCurrent?.() === false) throw new DirectionPairingChangedError(PAIRING_CHANGED);
    };
    const precondition: ConnectionCommitPrecondition = { prepare: async () => {}, check };
    const origin: RowOrigin = { self, machine, now };
    let applied = 0;
    try {
      check();
      // Links count toward the cap; a link turned off (a deleted agent's, say) doesn't.
      let kept = directionsWith(machine, self).filter(isLinked).length;
      const learned: Record<string, string> = {};
      for (const row of rows as WireDirection[]) {
        check();
        const pair = pairOf(row, origin);
        if (!pair || federationDirection(pair.from, pair.to)) continue;
        const current = getConnectionDirection(pair.from, pair.to);
        const sources = sourcesOf(row, current, origin);
        if (!sources) continue;
        // A link only for an agent here that exists; a link turned off only matters where there's one to turn off.
        if (sources.active || sources.agentLinks.length > 0) {
          if (!await host.describe((pair.from.machineId ? pair.to : pair.from).agentId)) continue;
        } else if (!current) continue;
        const adds = sources.active && !isLinked(current);
        if (adds && kept >= DIRECTIONS_PER_MACHINE) continue;
        check();
        const merged = await mergeRow(row, pair, current, sources, origin);
        if (!merged) continue;
        check();
        if (!await putConnectionDirection(merged, { allowUserReconnect: true, precondition })) continue;
        applied++;
        if (adds) kept++;
        Object.assign(learned, nameIn(row, pair));
      }
      await learnNames(learned, precondition);
      check();
      return { applied };
    } catch (err) { // telemetry-exempt: return the expected authority refusal; the caller reports storage errors
      if (err instanceof DirectionPairingChangedError) return { status: 403, error: 'pairing_changed', message: err.message };
      if (err instanceof DirectionSyncPausedError) return { applied, directionsPaused: true };
      throw err;
    }
  }

  return {
    captureConnectionDirectionsPublication, captureConnectionDirectionsReplicaCurrent, receiveConnectionDirectionsReplica, receiveDirections, shareForAnswer,
    syncDirectionsWith, syncDirectionsOutcome, syncLegacyFederationController, watchDirectionPause,
    /** Forgets the running syncs. */
    clear: () => { syncing.clear(); syncAgain.clear(); },
  };
}
